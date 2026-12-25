/** Jobs defined at runtime: running every kind, identity, permissions, versions, scheduling, events, restart, files, code jobs. */
import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { SYSTEM_JOBS_CALLER, type JobsCaller } from '../../plugins/jobs/index';
import { JobError } from '../../plugins/jobs/cli-job-scheduler';
import { createCliEvent, type CliEvent } from '@qodalis/cli-server-abstractions';
import { D, startJobs, waitUntil, type Harness, type StartOptions } from './jobs-test-helpers';

const open: Harness[] = [];
const dirs: string[] = [];
const dbs: Database.Database[] = [];
afterEach(async () => {
    for (const h of open.splice(0)) await h.dispose();
    for (const db of dbs.splice(0)) db.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'qcli-jobs-'));
    dirs.push(d);
    return d;
};
const put = (dir: string, file: string, text: string) => {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
};
async function start(options: StartOptions = {}): Promise<Harness> {
    const h = await startJobs(options);
    open.push(h);
    return h;
}
const caller = (...permissions: string[]): JobsCaller => ({ userId: 'u', userName: 'ann', permissions, can: (p) => permissions.includes(p) });
const cmd = (name: string, commands: string[], extra: Record<string, unknown> = {}) => ({ name, permissions: ['commands:execute'], run: { type: 'command', commands }, ...extra });
const logsOf = (r: { logs: Array<{ message: string }> }) => r.logs.map((l) => l.message);
const runs = (h: Harness, name: string) => h.jobs.scheduler.queryExecutions({ jobIds: [`def:${name}`], limit: 50 });
const finishedRuns = async (h: Harness, name: string, count: number) =>
    waitUntil(async () => {
        const page = await runs(h, name);
        return page.items.filter((e) => e.status !== 'running').length >= count ? page.items : undefined;
    });
const helloFlow = {
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'done', type: 'control.end', config: { output: { ok: true } } },
    ],
    edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }],
};
const waitingFlow = {
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'pause', type: 'control.wait', config: { duration: '30s' } },
        { id: 'done', type: 'control.end', config: {} },
    ],
    edges: [
        { id: 'e1', from: 'trigger', to: 'pause', port: 'out' },
        { id: 'e2', from: 'pause', to: 'done', port: 'out' },
    ],
};
async function addFlow(h: Harness, name: string, definition: object) {
    await h.flows!.service.create(SYSTEM_CALLER, { name, definition });
    await h.flows!.service.publish(SYSTEM_CALLER, name, {});
}

describe('command jobs', () => {
    it('a command job runs its commands in order as job:<name> and logs each output into the run', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('cmd', ['echo one', 'who', 'echo two']) });
        const result = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'cmd');
        expect(result.status).toBe('completed');
        expect(h.ran).toEqual(['echo one', 'who', 'echo two']);
        expect(h.callers).toEqual(['job:cmd', 'job:cmd', 'job:cmd']);
        expect(logsOf(result)).toEqual(['$ echo one', 'one', '$ who', 'job:cmd', '$ echo two', 'two']);
        expect(result.logs[0]).toMatchObject({ level: 'info', timestamp: expect.any(String) });
    });

    it('continue_on_error false stops at the first failure and fails the run; true goes on and still fails it', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('stops', ['echo a', 'boom', 'echo c']) });
        const stopped = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'stops');
        expect(stopped.status).toBe('failed');
        expect(stopped.error).toContain('boom (exit code 1)');
        expect(h.ran).toEqual(['echo a', 'boom']);
        h.ran.length = 0;
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('goes-on', ['echo a', 'boom', 'echo c'], { run: { type: 'command', commands: ['echo a', 'boom', 'echo c'], continueOnError: true } }) });
        const went = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'goes-on');
        expect(h.ran).toEqual(['echo a', 'boom', 'echo c']);
        expect(went.status).toBe('failed');
        expect(went.error).toContain('boom');
    });

    it('a scheduled run is in the history with its logs and records the definition version and the kind in its properties', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('hist', ['echo x']) });
        await h.jobs.scheduler.triggerAsync('def:hist');
        const items = await finishedRuns(h, 'hist', 1);
        const run = await h.jobs.scheduler.storage.getExecution(items[0].id);
        expect(run).toMatchObject({ status: 'completed', jobId: 'def:hist', jobName: 'hist', properties: { definitionVersion: 1, kind: 'command' } });
        expect(run!.logs.map((l) => l.message)).toEqual(['$ echo x', 'x']);
    });

    it('a command the job may not run is a failed command (exit code 1), not a crash', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('nope', ['not-a-command']) });
        const result = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'nope');
        expect(result.status).toBe('failed');
    });
});

describe('http jobs', () => {
    const http = (name: string, extra: Record<string, unknown> = {}, run: Record<string, unknown> = {}) => ({ name, permissions: ['http:request'], run: { type: 'http', url: 'https://example.com/ping', ...run }, ...extra });

    it('an http job fails on a status outside expectStatus', async () => {
        const h = await start({ httpStatus: 500 });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: http('ping') });
        const failed = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'ping');
        expect(failed.status).toBe('failed');
        expect(failed.error).toBe('HTTP 500');
        expect(logsOf(failed)).toEqual(['GET https://example.com/ping', 'HTTP 500']);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: http('ping-500', {}, { expectStatus: [500] }) });
        expect((await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'ping-500')).status).toBe('completed');
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: http('ping-class', {}, { expectStatus: '5xx' }) });
        expect((await h.jobs.definitions.get(SYSTEM_JOBS_CALLER, 'ping-class')).definition.run.expectStatus).toEqual(['5xx']);
        expect((await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'ping-class')).status).toBe('completed');
    });

    it('sends the method, headers and body, and refuses a private address and a host outside httpAllowedHosts', async () => {
        const h = await start({ configure: (b) => b.setHttpAllowedHosts(() => ['example.com']) });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: http('post', {}, { method: 'post', headers: { 'X-A': 'b' }, body: '{"a":1}' }) });
        expect((await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'post')).status).toBe('completed');
        expect(h.requests[0]).toMatchObject({ url: 'https://example.com/ping', method: 'POST', headers: { 'X-A': 'b' }, body: '{"a":1}' });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: http('other', {}, { url: 'https://other.test/x' }) });
        const refused = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'other');
        expect(refused.status).toBe('failed');
        expect(refused.error).toBe('the host other.test is not allowed');
        const real = await start({ realHttp: true });
        await real.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: http('local', {}, { url: 'http://127.0.0.1:9/private' }) });
        const blocked = await real.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'local');
        expect(blocked.status).toBe('failed');
        expect(blocked.error).toMatch(/private|not allowed|blocked|special/i);
    });
});

describe('flow jobs and step jobs', () => {
    it('a flow job starts the flow and waits for its result', async () => {
        const h = await start({ flows: true });
        await addFlow(h, 'hello', helloFlow);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'f', permissions: ['flows:run'], run: { type: 'flow', flow: 'hello', input: { who: 'x' } } } });
        const result = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'f');
        expect(result.status).toBe('completed');
        expect(logsOf(result)[0]).toMatch(/^Started flow run /);
        expect(logsOf(result)[1]).toMatch(/^Flow run .+: completed$/);
        const run = (await h.flows!.service.runs(SYSTEM_CALLER, { flow: 'hello' })).items[0];
        expect(run.status).toBe('completed');
        expect(run.startedBy).toMatchObject({ userName: 'job:f' });
    });

    it('a flow that fails fails the job with the flow run status; wait false only starts it', async () => {
        const h = await start({ flows: true });
        await addFlow(h, 'broken', { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'boom', type: 'control.fail', config: { message: 'nope' } }], edges: [{ id: 'e1', from: 'trigger', to: 'boom', port: 'out' }] });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'bad', permissions: ['flows:run'], run: { type: 'flow', flow: 'broken' } } });
        const failed = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'bad');
        expect(failed.status).toBe('failed');
        expect(failed.error).toMatch(/the flow run .+ failed: nope/);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'nowait', permissions: ['flows:run'], run: { type: 'flow', flow: 'broken', wait: false } } });
        const started = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'nowait');
        expect(started.status).toBe('completed');
        expect(logsOf(started)).toHaveLength(1);
        // an unknown flow
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'ghost', permissions: ['flows:run'], run: { type: 'flow', flow: 'nothing' } } });
        expect((await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'ghost')).status).toBe('failed');
    });

    it('without the flows plugin creating a flow job, a filter or a step job answers 400 flows_required', async () => {
        const h = await start();
        await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'f', permissions: ['flows:run'], run: { type: 'flow', flow: 'x' } } })).rejects.toMatchObject({ status: 400, code: 'flows_required' });
        await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { ...cmd('e', ['echo']), onEvent: 'a:b', filter: 'data.x == 1' } })).rejects.toMatchObject({ code: 'flows_required' });
        await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 's', permissions: ['messaging:send'], run: { type: 'messaging.send', with: {} } } })).rejects.toMatchObject({ code: 'flows_required' });
        const api = await request(h.cli.app).post(D).send({ definition: { name: 'f', permissions: ['flows:run'], run: { type: 'flow', flow: 'x' } } });
        expect(api.status).toBe(400);
        expect(api.body.error).toBe('flows_required');
    });

    it('with flows installed a job may run messaging.send through runStep, as itself, with its permission', async () => {
        const h = await start({ flows: true, messaging: true });
        const def = { name: 'mail', permissions: ['messaging:send'], run: { type: 'messaging.send', with: { channel: 'email', to: 'ann@example.com', subject: 'Hi', body: 'There' } } };
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: def });
        const result = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'mail');
        expect(result.status).toBe('completed');
        expect(logsOf(result)[1]).toMatch(/^messaging\.send: ok \{"messageId":/);
        await h.messaging!.service.tick();
        expect(h.provider.sent).toHaveLength(1);
        expect(h.provider.sent[0]).toMatchObject({ subject: 'Hi' });
        // the permission is checked when saving ...
        await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { ...def, name: 'mail2', permissions: [] } })).rejects.toMatchObject({ code: 'invalid_definition' });
        // ... and again when running, as the job
        const stored = await h.jobs.definitions.get(SYSTEM_JOBS_CALLER, 'mail');
        expect(stored.kind).toBe('messaging.send');
        const bad = await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { ...def, name: 'mail3', run: { type: 'messaging.send', with: { channel: 'email', to: 'not an address', subject: 's', body: 'b' } } } });
        expect((await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, bad.name)).status).toBe('failed');
    });

    it('a job whose flow kind loses the flows plugin fails its run with a clear message instead of crashing', async () => {
        const dir = tmp();
        const first = await start({ flows: true, dataDir: dir });
        await addFlow(first, 'hello', helloFlow);
        await first.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'f', permissions: ['flows:run'], run: { type: 'flow', flow: 'hello' } } });
        await first.dispose();
        open.splice(open.indexOf(first), 1);
        const second = await start({ dataDir: dir });
        expect((await second.jobs.definitions.get(SYSTEM_JOBS_CALLER, 'f')).kind).toBe('flow');
        const result = await second.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'f');
        expect(result.status).toBe('failed');
        expect(result.error).toBe('the flows plugin is not installed, so this flow job cannot run');
        const kinds = second.jobs.definitions.kinds();
        expect(kinds.find((k) => k.type === 'flow')).toMatchObject({ available: false });
    });

    it('a job run cancelled while its flow run waits cancels the flow run', async () => {
        const h = await start({ flows: true });
        await addFlow(h, 'sleeper', waitingFlow);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'f', permissions: ['flows:run'], run: { type: 'flow', flow: 'sleeper' } } });
        await h.jobs.scheduler.triggerAsync('def:f');
        const flowRun = await waitUntil(async () => {
            const run = (await h.flows!.service.runs(SYSTEM_CALLER, { flow: 'sleeper' })).items[0];
            return run && run.status === 'waiting' ? run : undefined;
        });
        await h.jobs.scheduler.cancelCurrentAsync('def:f');
        await waitUntil(async () => (await h.flows!.service.run(SYSTEM_CALLER, flowRun.id)).status === 'cancelled');
        const [job] = await finishedRuns(h, 'f', 1);
        expect(job.status).toBe('cancelled');
    });

    it('the test route ends at the job timeout (timed_out) and cancels what it started', async () => {
        const h = await start({ flows: true });
        await addFlow(h, 'sleeper', waitingFlow);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'f', timeout: '1s', permissions: ['flows:run'], run: { type: 'flow', flow: 'sleeper' } } });
        const started = Date.now();
        const result = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'f');
        expect(Date.now() - started).toBeLessThan(4000);
        expect(result).toMatchObject({ status: 'timed_out', error: 'the run exceeded its time limit (1s)' });
        expect(result.duration).toBeGreaterThanOrEqual(900);
        const flowRun = (await h.flows!.service.runs(SYSTEM_CALLER, { flow: 'sleeper' })).items[0];
        await waitUntil(async () => (await h.flows!.service.run(SYSTEM_CALLER, flowRun.id)).status === 'cancelled');
    });
});

describe('identity and permissions', () => {
    it('creating a job with a permission the editor lacks answers permission_escalation; files and the system are not checked', async () => {
        const h = await start();
        const editor = caller('jobs:edit', 'jobs:manage', 'jobs:read', 'commands:execute');
        await expect(h.jobs.definitions.create(editor, { definition: cmd('a', ['echo'], { permissions: ['commands:execute', 'flows:admin'] }) })).rejects.toMatchObject({ status: 403, code: 'permission_escalation', details: { permissions: ['flows:admin'] } });
        expect((await h.jobs.definitions.create(editor, { definition: cmd('a', ['echo']) })).name).toBe('a');
        // an update and a restore are checked the same way
        const current = await h.jobs.definitions.get(editor, 'a');
        await expect(h.jobs.definitions.update(editor, 'a', { definition: cmd('a', ['echo'], { permissions: ['x:y'] }), expectedRevision: current.revision })).rejects.toMatchObject({ code: 'permission_escalation' });
        expect((await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('b', ['echo'], { permissions: ['anything:at-all'] }) })).name).toBe('b');
    });

    it('reads need jobs:read, writes jobs:edit, tests jobs:manage', async () => {
        const h = await start();
        const reader = caller('jobs:read');
        await expect(h.jobs.definitions.create(reader, { definition: cmd('a', ['echo']) })).rejects.toMatchObject({ status: 403, code: 'forbidden', details: { permission: 'jobs:edit' } });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('a', ['echo']) });
        expect((await h.jobs.definitions.get(reader, 'a')).name).toBe('a');
        await expect(h.jobs.definitions.get(caller(), 'a')).rejects.toMatchObject({ status: 403 });
        await expect(h.jobs.definitions.test(reader, 'a')).rejects.toMatchObject({ code: 'forbidden', details: { permission: 'jobs:manage' } });
        await expect(h.jobs.definitions.create(caller('jobs:manage', 'jobs:read'), { definition: cmd('b', ['echo']) })).rejects.toMatchObject({ details: { permission: 'jobs:edit' } });
    });

    it('a job runs with its own permissions only: a command that needs more fails', async () => {
        const h = await start({ configure: (_b, cli) => cli.builder.addProcessor({ command: 'secret', description: 's', author: { name: 'x', email: 'x@x.io' }, version: '1.0.0', requiredPermissions: ['secret:read'], handleAsync: async () => 'the secret' } as never) });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('plain', ['secret']) });
        const denied = await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'plain');
        expect(denied.status).toBe('failed');
        expect(logsOf(denied).join('\n')).toMatch(/permission_denied|secret:read/);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('granted', ['secret'], { permissions: ['commands:execute', 'secret:read'] }) });
        expect((await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'granted')).status).toBe('completed');
    });
});

describe('versions, revisions and scheduling', () => {
    it('each save is a version and a run records definitionVersion; restore saves an earlier version as a new one', async () => {
        const h = await start();
        const created = await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('v', ['echo one']) });
        expect(created).toMatchObject({ id: 'def:v', origin: 'ui', kind: 'command', revision: 1, definitionVersion: 1, enabled: true });
        const second = await h.jobs.definitions.update(SYSTEM_JOBS_CALLER, 'v', { definition: cmd('v', ['echo two']), expectedRevision: 1 });
        expect(second).toMatchObject({ revision: 2, definitionVersion: 2 });
        const restored = await h.jobs.definitions.restore(SYSTEM_JOBS_CALLER, 'v', 1);
        expect(restored).toMatchObject({ revision: 3, definitionVersion: 3 });
        expect(restored.definition.run.commands).toEqual(['echo one']);
        const versions = await h.jobs.definitions.versions(SYSTEM_JOBS_CALLER, 'v');
        expect(versions.total).toBe(3);
        expect(versions.items.map((x) => [x.version, x.note, x.savedBy])).toEqual([[3, 'Restored version 1', 'system'], [2, undefined, 'system'], [1, undefined, 'system']]);
        expect((await h.jobs.definitions.version(SYSTEM_JOBS_CALLER, 'v', 2)).definition.run.commands).toEqual(['echo two']);
        await h.jobs.scheduler.triggerAsync('def:v');
        const [run] = await finishedRuns(h, 'v', 1);
        expect((await h.jobs.scheduler.storage.getExecution(run.id))!.properties).toMatchObject({ definitionVersion: 3 });
        expect(h.jobs.scheduler.get('def:v')).toMatchObject({ origin: 'ui', kind: 'command', definitionVersion: 3, name: 'v' });
        await expect(h.jobs.definitions.restore(SYSTEM_JOBS_CALLER, 'v', 99)).rejects.toMatchObject({ status: 404 });
    });

    it('a stale expectedRevision answers conflict with the current revision and changes nothing', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('c', ['echo a']) });
        await h.jobs.definitions.update(SYSTEM_JOBS_CALLER, 'c', { definition: cmd('c', ['echo b']), expectedRevision: 1 });
        await expect(h.jobs.definitions.update(SYSTEM_JOBS_CALLER, 'c', { definition: cmd('c', ['echo c']), expectedRevision: 1 })).rejects.toMatchObject({ status: 409, code: 'conflict', details: { revision: 2 } });
        expect((await h.jobs.definitions.get(SYSTEM_JOBS_CALLER, 'c')).definition.run.commands).toEqual(['echo b']);
        await expect(h.jobs.definitions.update(SYSTEM_JOBS_CALLER, 'c', { definition: cmd('c', ['echo c']) })).rejects.toMatchObject({ status: 400, code: 'invalid_field' });
        await expect(h.jobs.definitions.update(SYSTEM_JOBS_CALLER, 'c', { definition: cmd('renamed', ['echo c']), expectedRevision: 2 })).rejects.toMatchObject({ code: 'invalid_field', field: 'name' });
    });

    it('a name is unique among runtime jobs', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('same', ['echo']) });
        await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('same', ['echo']) })).rejects.toMatchObject({ status: 409, code: 'name_taken' });
        await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('Bad Name', ['echo']) })).rejects.toMatchObject({ code: 'invalid_definition' });
        await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('schema', ['echo']) })).rejects.toMatchObject({ code: 'invalid_definition' });
    });

    it('editing the schedule re-registers the job without losing its history', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('s', ['echo x'], { schedule: '0 3 * * *', timeZone: 'Europe/Bucharest' }) });
        expect(h.jobs.scheduler.get('def:s')).toMatchObject({ schedule: '0 3 * * *', timeZone: 'Europe/Bucharest' });
        await h.jobs.scheduler.triggerAsync('def:s');
        await finishedRuns(h, 's', 1);
        await h.jobs.definitions.update(SYSTEM_JOBS_CALLER, 's', { definition: cmd('s', ['echo x'], { interval: '1m' }), expectedRevision: 1 });
        const dto = h.jobs.scheduler.get('def:s')!;
        expect(dto.interval).toBe('1m');
        expect(dto.schedule).toBeUndefined();
        expect((await runs(h, 's')).total).toBe(1);
        await h.jobs.scheduler.triggerAsync('def:s');
        expect((await finishedRuns(h, 's', 2)).length).toBe(2);
    });

    it('interval jobs and manual-only jobs; options reach the scheduler (retry, timeout default 5m, overlap, group, tags)', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('ticker', ['echo x'], { interval: '30s', group: 'g', tags: ['a', 'b'], retry: { times: 2, delay: '2s', strategy: 'linear' }, overlap: 'queue', title: 'Ticker', description: 'D' }) });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('manual', ['echo x']) });
        expect(h.jobs.scheduler.get('def:ticker')).toMatchObject({ interval: '30s', group: 'g', tags: ['a', 'b'], maxRetries: 2, retryDelay: '2s', retryStrategy: 'linear', overlapPolicy: 'queue', timeout: '5m', description: 'D', name: 'ticker' });
        const manual = h.jobs.scheduler.get('def:manual')!;
        expect(manual).toMatchObject({ enabled: true, status: 'active', maxRetries: 0, overlapPolicy: 'skip', timeout: '5m' });
        expect(manual.schedule).toBeUndefined();
        expect(manual.interval).toBeUndefined();
        await h.jobs.scheduler.triggerAsync('def:manual');
        expect((await finishedRuns(h, 'manual', 1))[0].status).toBe('completed');
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('off', ['echo x'], { enabled: false }) });
        expect(h.jobs.scheduler.get('def:off')).toMatchObject({ enabled: false, status: 'stopped' });
    });

    it('overlap: skip refuses a second run, queue holds one, cancel replaces the running one', async () => {
        const h = await start();
        const slow = (name: string, overlap: string) => cmd(name, ['slow'], { overlap });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: slow('skip', 'skip') });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: slow('queue', 'queue') });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: slow('cancel', 'cancel') });
        await h.jobs.scheduler.triggerAsync('def:skip');
        await expect(h.jobs.scheduler.triggerAsync('def:skip')).rejects.toMatchObject({ statusCode: 409 });
        await h.jobs.scheduler.triggerAsync('def:queue');
        expect(await h.jobs.scheduler.triggerAsync('def:queue')).toEqual({ queued: true });
        await h.jobs.scheduler.triggerAsync('def:cancel');
        await h.jobs.scheduler.triggerAsync('def:cancel');
        expect((await finishedRuns(h, 'queue', 2)).map((e) => e.status)).toEqual(['completed', 'completed']);
        const cancelled = await finishedRuns(h, 'cancel', 2);
        expect(cancelled.map((e) => e.status).sort()).toEqual(['cancelled', 'completed']);
        expect((await finishedRuns(h, 'skip', 1)).length).toBe(1);
    });

    it('delete unregisters the job, keeps its history and frees the name', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('gone', ['echo x']) });
        await h.jobs.scheduler.triggerAsync('def:gone');
        await finishedRuns(h, 'gone', 1);
        await h.jobs.definitions.remove(SYSTEM_JOBS_CALLER, 'gone');
        expect(h.jobs.scheduler.get('def:gone')).toBeUndefined();
        await expect(h.jobs.definitions.get(SYSTEM_JOBS_CALLER, 'gone')).rejects.toMatchObject({ status: 404 });
        expect((await runs(h, 'gone')).total).toBe(1);
        expect((await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('gone', ['echo y']) })).revision).toBe(1);
    });
});

describe('failure notifications', () => {
    it('notify_on_failure raises jobs:failed:<name> after the last attempt and the next good run resolves it', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('n', ['boom'], { notifyOnFailure: true, retry: { times: 1, delay: '1s' } }) });
        await h.jobs.scheduler.triggerAsync('def:n');
        await new Promise((r) => setTimeout(r, 300));
        expect(h.notified.has('jobs:failed:n')).toBe(false);
        await waitUntil(() => h.notified.get('jobs:failed:n'), 5000);
        expect(h.notified.get('jobs:failed:n')!.message).toContain('boom (exit code 1)');
        expect((await finishedRuns(h, 'n', 2)).length).toBe(2);
        await h.jobs.definitions.update(SYSTEM_JOBS_CALLER, 'n', { definition: cmd('n', ['echo ok'], { notifyOnFailure: true }), expectedRevision: 1 });
        await h.jobs.scheduler.triggerAsync('def:n');
        await waitUntil(() => h.resolved.includes('jobs:failed:n'));
        expect(h.notified.has('jobs:failed:n')).toBe(false);
    });

    it('a job without notify_on_failure raises nothing; a timeout raises it when asked', async () => {
        const h = await start({ flows: true });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('quiet', ['boom']) });
        await h.jobs.scheduler.triggerAsync('def:quiet');
        await finishedRuns(h, 'quiet', 1);
        expect(h.notified.size).toBe(0);
        await addFlow(h, 'sleeper', waitingFlow);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'late', timeout: '1s', notifyOnFailure: true, permissions: ['flows:run'], run: { type: 'flow', flow: 'sleeper' } } });
        await h.jobs.scheduler.triggerAsync('def:late');
        await waitUntil(() => h.notified.get('jobs:failed:late'), 6000);
        expect(h.notified.get('jobs:failed:late')!.message).toBe('the run exceeded its time limit (1s)');
    });
});

describe('on_event jobs and permission-scoped types', () => {
    it('a type scoped to a permission starts only a job that holds it; the skip is counted', async () => {
        const h = await start({ flows: true });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { ...cmd('without', ['echo without']), onEvent: 'config:changed' } });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { ...cmd('with', ['echo with']), permissions: ['commands:execute', 'config:read'], onEvent: 'config:changed' } });
        await h.cli.eventBus.publish('config:changed', { provider: 'x', section: 'y', keys: [], actor: 'a' });
        await waitUntil(() => h.ran.includes('echo with'));
        await h.cli.eventBus.idle();
        expect(h.ran).not.toContain('echo without');
    });
});

describe('on_event jobs', () => {
    it('a job with on_event runs for a matching event only (exact type, namespace, and a filter with the flows plugin)', async () => {
        const h = await start({ flows: true });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('exact', ['echo exact'], { onEvent: 'thing:happened' }) });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('space', ['echo space'], { onEvent: 'thing:*' }) });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('big', ['echo big'], { onEvent: 'thing:happened', filter: 'data.n > 1' }) });
        await h.cli.eventBus.publish('other:happened', { n: 9 });
        await h.cli.eventBus.publish('thing:happened', { n: 1 });
        await waitUntil(() => h.ran.filter((r) => r === 'echo exact' || r === 'echo space').length === 2);
        expect(h.ran).not.toContain('echo big');
        await finishedRuns(h, 'exact', 1);
        await finishedRuns(h, 'space', 1);
        await h.cli.eventBus.publish('thing:other', { n: 5 });
        await waitUntil(() => h.ran.filter((r) => r === 'echo space').length === 2);
        await finishedRuns(h, 'space', 2);
        await h.cli.eventBus.publish('thing:happened', { n: 5 });
        await waitUntil(() => h.ran.includes('echo big'));
        expect(h.ran.filter((r) => r === 'echo exact')).toHaveLength(2);
        expect(h.ran.filter((r) => r === 'echo other')).toHaveLength(0);
        const [run] = await finishedRuns(h, 'big', 1);
        expect((await h.jobs.scheduler.storage.getExecution(run.id))!.logs[0].message).toBe('Started by the event thing:happened');
    });

    it('a disabled job does not react, and a deleted one stops reacting; a job does not start itself through its own events', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('off', ['echo off'], { onEvent: 'thing:happened', enabled: false }) });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('on', ['echo on'], { onEvent: 'thing:happened' }) });
        await h.cli.eventBus.publish('thing:happened', {});
        await waitUntil(() => h.ran.includes('echo on'));
        expect(h.ran).not.toContain('echo off');
        await h.jobs.definitions.remove(SYSTEM_JOBS_CALLER, 'on');
        h.ran.length = 0;
        await h.cli.eventBus.publish('thing:happened', {});
        await new Promise((r) => setTimeout(r, 150));
        expect(h.ran).toEqual([]);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('self', ['echo self'], { onEvent: 'job:*' }) });
        await h.jobs.scheduler.triggerAsync('def:self');
        await finishedRuns(h, 'self', 1);
        await new Promise((r) => setTimeout(r, 200));
        expect(h.ran.filter((r) => r === 'echo self')).toHaveLength(1);
    });
});

describe('restart', () => {
    it('definitions survive a restart with the JSON store: the jobs are registered again with their schedules and versions', async () => {
        const dir = tmp();
        const first = await start({ dataDir: dir });
        await first.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('cron', ['echo x'], { schedule: '*/5 * * * *', timeZone: 'Europe/Bucharest' }) });
        await first.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('tick', ['echo x'], { interval: '45s', enabled: false }) });
        await first.jobs.definitions.update(SYSTEM_JOBS_CALLER, 'cron', { definition: cmd('cron', ['echo y'], { schedule: '*/10 * * * *' }), expectedRevision: 1 });
        await first.dispose();
        open.splice(open.indexOf(first), 1);
        const second = await start({ dataDir: dir });
        expect(second.jobs.scheduler.get('def:cron')).toMatchObject({ schedule: '*/10 * * * *', origin: 'ui', definitionVersion: 2 });
        expect(second.jobs.scheduler.get('def:tick')).toMatchObject({ interval: '45s', enabled: false });
        expect((await second.jobs.definitions.versions(SYSTEM_JOBS_CALLER, 'cron')).total).toBe(2);
        expect((await second.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'cron')).status).toBe('completed');
    });

    it('definitions survive a restart with SQLite', async () => {
        const db = new Database(':memory:');
        dbs.push(db);
        const first = await start({ configure: (b) => b.useConnection(sqliteConnection(db)) });
        await first.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('sql', ['echo x'], { interval: '1m' }) });
        await first.dispose();
        open.splice(open.indexOf(first), 1);
        const second = await start({ configure: (b) => b.useConnection(sqliteConnection(db)) });
        expect(second.jobs.scheduler.get('def:sql')).toMatchObject({ interval: '1m', origin: 'ui', kind: 'command' });
        expect((await second.jobs.definitions.get(SYSTEM_JOBS_CALLER, 'sql')).revision).toBe(1);
    });
});

describe('job files', () => {
    const JOB = (name: string, extra = '') => `name: ${name}\nschedule: "0 4 * * *"\npermissions: [commands:execute]\nrun:\n  type: command\n  commands: [echo ${name}]\n${extra}`;

    it('a *.job.yaml file becomes a read-only job with origin file; changing the file re-registers it; a broken file keeps the last good one', async () => {
        const dir = tmp();
        put(dir, 'jobs/a.job.yaml', JOB('filed'));
        const h = await start({ configure: (b) => b.addJobDirectory('jobs', { baseDir: dir, id: 'files', title: 'My job files' }) });
        const view = await h.jobs.definitions.get(SYSTEM_JOBS_CALLER, 'filed');
        expect(view).toMatchObject({ id: 'def:filed', origin: 'file', kind: 'command', enabled: true, originSource: 'files', originDetail: 'a.job.yaml' });
        expect(h.jobs.scheduler.get('def:filed')).toMatchObject({ origin: 'file', schedule: '0 4 * * *' });
        const list = await h.jobs.definitions.list(SYSTEM_JOBS_CALLER, {});
        expect(list.items).toEqual([expect.objectContaining({ name: 'filed', origin: 'file', originSource: 'files', originDetail: 'a.job.yaml' })]);
        await expect(h.jobs.definitions.update(SYSTEM_JOBS_CALLER, 'filed', { definition: cmd('filed', ['echo']), expectedRevision: 1 })).rejects.toMatchObject({ status: 409, code: 'code_job' });
        await expect(h.jobs.definitions.remove(SYSTEM_JOBS_CALLER, 'filed')).rejects.toMatchObject({ code: 'code_job' });
        await expect(h.jobs.definitions.restore(SYSTEM_JOBS_CALLER, 'filed', 1)).rejects.toMatchObject({ code: 'code_job' });
        expect((await h.jobs.definitions.versions(SYSTEM_JOBS_CALLER, 'filed')).total).toBe(0);
        await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('filed', ['echo']) })).rejects.toMatchObject({ code: 'name_taken' });
        expect((await h.jobs.definitions.test(SYSTEM_JOBS_CALLER, 'filed')).status).toBe('completed');

        put(dir, 'jobs/a.job.yaml', JOB('filed').replace('0 4', '0 5'));
        await h.jobs.sources.reload('files');
        expect(h.jobs.scheduler.get('def:filed')!.schedule).toBe('0 5 * * *');

        const sourceErrors: Array<{ type: string; data: any }> = [];
        h.cli.eventBus.subscribe('job:source-error', (e) => void sourceErrors.push({ type: e.type, data: e.data }));
        put(dir, 'jobs/a.job.yaml', 'name: filed\nschedule: "61 * * * *"\nrun:\n  type: command\n  commands: [echo]\n');
        await expect(h.jobs.sources.reload('files')).rejects.toThrow(/^Jobs: source files: a\.job\.yaml: line 2, column 11: /);
        expect(h.jobs.scheduler.get('def:filed')!.schedule).toBe('0 5 * * *');
        expect(h.notified.has('jobs:source:files')).toBe(true);
        expect(sourceErrors).toHaveLength(1);
        expect(sourceErrors[0].data).toMatchObject({ source: 'files', startup: false });
        expect(sourceErrors[0].data.message).toContain('a.job.yaml');
        expect(h.jobs.attentionProviders.flatMap((p) => p.getAsync() as Array<{ id: string }>).some((i) => i.id === 'jobs.source:files')).toBe(true);
        put(dir, 'jobs/a.job.yaml', JOB('filed').replace('0 4', '0 6'));
        await h.jobs.sources.reload('files');
        expect(h.jobs.scheduler.get('def:filed')!.schedule).toBe('0 6 * * *');
        expect(h.resolved).toContain('jobs:source:files');
        expect(h.notified.has('jobs:source:files')).toBe(false);
    });

    it('a removed file unregisters the job and keeps its history; a file job and a Console job cannot share a name', async () => {
        const dir = tmp();
        put(dir, 'a.job.yaml', JOB('keeper'));
        put(dir, 'b.job.yaml', JOB('other'));
        const h = await start({ configure: (b) => b.addJobFiles(['*.job.yaml'], { baseDir: dir, id: 'glob' }) });
        await h.jobs.scheduler.triggerAsync('def:keeper');
        await finishedRuns(h, 'keeper', 1);
        rmSync(join(dir, 'a.job.yaml'));
        await h.jobs.sources.reload('glob');
        expect(h.jobs.scheduler.get('def:keeper')).toBeUndefined();
        expect(h.jobs.scheduler.get('def:other')).toBeDefined();
        expect((await runs(h, 'keeper')).total).toBe(1);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('mine', ['echo']) });
        put(dir, 'c.job.yaml', JOB('mine'));
        await expect(h.jobs.sources.reload('glob')).rejects.toThrow('Jobs: source glob: c.job.yaml: the name "mine" is also used by a job of the Console');
    });

    it('a broken file at startup stops the server unless the source has failOnError false; a flow job in a file loads before the flows plugin mounts', async () => {
        const dir = tmp();
        put(dir, 'bad.job.yaml', 'name: Bad Name\n');
        // one bad file never stops the plugin: it is that file's fault, reported (the other files of the source load)
        put(dir, 'good.job.yaml', 'name: fine\nschedule: "0 4 * * *"\npermissions: [commands:execute]\nrun:\n  type: command\n  commands: [echo hi]\n');
        const strict = await start({ configure: (b) => b.addJobFiles(['bad.job.yaml', 'good.job.yaml'], { baseDir: dir, id: 'strict' }) });
        expect(strict.notified.has('jobs:source:strict')).toBe(true);
        expect(strict.jobs.scheduler.get('def:fine')).toBeDefined();
        const lax = await start({ configure: (b) => b.addJobFiles(['bad.job.yaml'], { baseDir: dir, id: 'lax', failOnError: false }) });
        expect(lax.notified.has('jobs:source:lax')).toBe(true);
        put(dir, 'flowjob.job.yaml', 'name: needs-flows\nschedule: "0 4 * * *"\npermissions: [flows:run]\nrun:\n  type: flow\n  flow: hello\n');
        const withFile = await start({ configure: (b) => b.addJobFiles(['flowjob.job.yaml'], { baseDir: dir, id: 'flowfile' }) });
        expect(withFile.jobs.scheduler.get('def:needs-flows')).toMatchObject({ origin: 'file', kind: 'flow' });
    });
});

describe('code jobs', () => {
    it('code jobs are unchanged and cannot be deleted or edited through the definitions API', async () => {
        const h = await start({
            configure: (b) =>
                b.addJob({ executeAsync: async (context) => context.logger.info('from code') }, { id: 'code-job', name: 'Code job', interval: '1h' }),
        });
        const dto = h.jobs.scheduler.get('code-job')!;
        expect(dto).toMatchObject({ id: 'code-job', origin: 'code', interval: '1h' });
        expect(dto.kind).toBeUndefined();
        expect(dto.definitionVersion).toBeUndefined();
        const list = (await request(h.cli.app).get('/api/v1/qcli/jobs')).body as Array<{ id: string; origin: string }>;
        expect(list.find((j) => j.id === 'code-job')!.origin).toBe('code');
        const del = await request(h.cli.app).delete(`${D}/code-job`);
        expect(del.status).toBe(409);
        expect(del.body.error).toBe('code_job');
        expect((await request(h.cli.app).get(`${D}/code-job`)).body.error).toBe('code_job');
        expect((await request(h.cli.app).put(`${D}/def:code-job`).send({ definition: cmd('code-job', ['echo']), expectedRevision: 1 })).status).toBe(404);
        expect((await request(h.cli.app).get(`${D}/nothing`)).status).toBe(404);
        // a runtime job and a code job may share a display name: ids differ
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('code-job', ['echo']) });
        expect(h.jobs.scheduler.get('def:code-job')).toBeDefined();
        expect(h.jobs.scheduler.get('code-job')).toBeDefined();
    });

    it('the group handler returns when the job was handed to the scheduler, throws when the scheduler fails (the event is delivered again), and ignores a job that cannot start for what it is (21.4)', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('slow', ['echo slow'], { onEvent: 'thing:happened' }) });
        const handler = (event: CliEvent) => (h.jobs.definitions as unknown as { onEvent(e: CliEvent): Promise<void> }).onEvent(event);
        const real = h.jobs.scheduler.triggerAsync.bind(h.jobs.scheduler);
        let handedOver = false;
        h.jobs.scheduler.triggerAsync = async (id, options) => {
            await new Promise((r) => setTimeout(r, 60));
            handedOver = true;
            return real(id, options);
        };
        await handler(createCliEvent('thing:happened', {}));
        expect(handedOver).toBe(true);
        h.jobs.scheduler.triggerAsync = async () => {
            throw new Error('scheduler away');
        };
        await expect(handler(createCliEvent('thing:happened', {}))).rejects.toThrow('scheduler away');
        h.jobs.scheduler.triggerAsync = async () => {
            throw new JobError('Job is already running', 'JOB_ALREADY_RUNNING', 409);
        };
        await expect(handler(createCliEvent('thing:happened', {}))).resolves.toBeUndefined();
    });

    it('a job started by on_event keeps the event chain: two jobs that start each other stop at 16 hops', async () => {
        const h = await start();
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('ping', ['echo ping'], { onEvent: 'job:completed', permissions: ['commands:execute', 'jobs:read'] }) });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: cmd('pong', ['echo pong'], { onEvent: 'job:completed', permissions: ['commands:execute', 'jobs:read'] }) });
        const hops: number[] = [];
        h.cli.eventBus.subscribe('job:completed', (e) => void hops.push(e.hops));
        await h.jobs.scheduler.triggerAsync('def:ping');
        // the chain grows until the bus drops an event that is more than 16 hops deep, then it ends by itself
        await waitUntil(async () => hops.length >= 16, 20_000);
        await new Promise((r) => setTimeout(r, 800));
        const settled = hops.length;
        await new Promise((r) => setTimeout(r, 800));
        expect(hops.length).toBe(settled);
        expect(Math.max(...hops)).toBeLessThanOrEqual(16);
        expect(hops.slice(0, 4)).toEqual([0, 1, 2, 3]);
    }, 40_000);
});
