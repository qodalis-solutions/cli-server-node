/** The demo's example flows and jobs (demo/flows, demo/jobs, demo/src/demo-flows.ts) running on a server built like the demo's. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { COMMANDS_EXECUTOR_SERVICE, type CliPluginCommandExecutor, type GuardedFetchFn, type GuardedResponse } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliJobsBuilder, SYSTEM_JOBS_CALLER, type CliJobsPluginResult } from '../../plugins/jobs/index';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { helloFromCodeFlow, rollDiceStep } from '../../demo/src/demo-flows';
import { waitUntil } from './jobs-test-helpers';

const ROOT = resolve(__dirname, '..', '..');
const DEMO = join(ROOT, 'demo');

interface Demo {
    cli: CliServerResult;
    jobs: CliJobsPluginResult;
    flows: CliFlowsPluginResult;
    notes: Array<{ key: string; title: string; message: string; severity?: string; link?: string }>;
    requests: string[];
    dispose(): Promise<void>;
}
const open: Demo[] = [];
afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of open.splice(0)) await d.dispose();
});

let skew = 0;
async function startDemo(answer: unknown = { current: { temperature_2m: 12 } }): Promise<Demo> {
    skew = 0;
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const notes: Demo['notes'] = [];
    const requests: string[] = [];
    const notifications = { notify: (n: Demo['notes'][number]) => (notes.push(n), n as never), resolve: () => undefined, resolveMissing: () => 0, get: () => undefined } as never;
    const fetch: GuardedFetchFn = async (url): Promise<GuardedResponse> => {
        requests.push(url);
        const text = JSON.stringify(answer);
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, headerValues: { 'content-type': 'application/json' }, text };
    };
    const executor = () => cli.builder.pluginServices.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE);
    const jobs = new CliJobsBuilder()
        .addJobDirectory(join(DEMO, 'jobs'), { baseDir: DEMO, id: 'demo-jobs', title: 'demo/jobs' })
        .setHttpAllowedHosts(() => ['api.open-meteo.com', 'cli.qodalis.com'])
        .setCommandExecutor(executor)
        .setNotifications(() => notifications)
        .build(cli.eventBus);
    cli.mountPlugin(jobs);
    const flows = new CliFlowsBuilder()
        .useMemory()
        .setConsoleDir(false)
        .addStep(rollDiceStep)
        .addFlow(helloFromCodeFlow)
        .addFlowDirectory(join(DEMO, 'flows'), { baseDir: DEMO, id: 'demo-flows', title: 'demo/flows' })
        .setHttpClient(fetch)
        .setSettings(() => ({ httpAllowedHosts: ['api.open-meteo.com', 'cli.qodalis.com'], maxRunSeconds: 7 * 86_400 }))
        .setScheduler(jobs.scheduler)
        .setClock(() => new Date(Date.now() + skew))
        .setTaskDirectory(() => ({ groupsOf: async (id) => (id === 'ana' ? ['admin'] : []) }))
        .setExecutor(executor)
        .setNotifications(() => notifications)
        .build();
    cli.mountPlugin(flows);
    await flows.ready;
    await jobs.ready;
    await jobs.scheduler.start();
    const demo: Demo = {
        cli,
        jobs,
        flows,
        notes,
        requests,
        async dispose() {
            await jobs.scheduler.stop();
            await jobs.dispose();
            await flows.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        },
    };
    open.push(demo);
    return demo;
}

const finished = (d: Demo, flow: string, count = 1) =>
    waitUntil(async () => {
        const runs = (await d.flows.service.runs(SYSTEM_CALLER, { flow })).items.filter((r) => ['completed', 'failed', 'cancelled', 'timed_out'].includes(r.status));
        return runs.length >= count ? runs : undefined;
    });
const run = async (d: Demo, flow: string, input?: object) => {
    const { runId } = await d.flows.service.startRun(flow, { input }, SYSTEM_CALLER);
    return d.flows.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 20, timeoutMs: 10_000 });
};

describe('the demo examples', () => {
    it('every demo flow and job file is valid: every flow file, the code flow and the four jobs load without errors', async () => {
        const d = await startDemo();
        const flows = (await d.flows.service.list(SYSTEM_CALLER, { size: 100 })).items;
        expect(flows.map((f) => [f.name, f.origin]).sort()).toEqual([
            ['failed-job-alert', 'code'],
            ['hello', 'code'],
            ['hello-from-code', 'code'],
            ['incident-response', 'code'],
            ['nightly-report', 'code'],
            ['notify-on-call', 'code'],
            ['refund-approval', 'code'],
            ['roll-dice', 'code'],
            ['weather-check', 'code'],
            ['welcome-user', 'code'],
        ]);
        expect(flows.find((f) => f.name === 'hello-from-code')!.originSource).toBe('code');
        expect(flows.find((f) => f.name === 'hello')!.originSource).toBe('demo-flows');
        for (const s of d.flows.sources.list()) expect(s.error, s.id).toBeUndefined();
        for (const s of d.jobs.sources.list()) expect(s.error, s.id).toBeUndefined();
        const list = await d.jobs.definitions.list(SYSTEM_JOBS_CALLER, {});
        expect(list.items.map((j: { name: string; origin: string }) => [j.name, j.origin]).sort()).toEqual([['daily-hello', 'file'], ['greet', 'file'], ['ping-site', 'file'], ['prune-flow-runs', 'file']]);
    });

    it('each job file is registered with its schedule', async () => {
        const d = await startDemo();
        expect(d.jobs.scheduler.get('def:prune-flow-runs')).toMatchObject({ origin: 'file', kind: 'command', schedule: '0 3 * * *', timeZone: 'Europe/Bucharest', maxRetries: 2, group: 'maintenance' });
        expect(d.jobs.scheduler.get('def:ping-site')).toMatchObject({ origin: 'file', kind: 'http', interval: '15m' });
        expect(d.jobs.scheduler.get('def:daily-hello')).toMatchObject({ origin: 'file', kind: 'flow', schedule: '0 9 * * *', group: 'demo' });
    });

    it('hello runs to completed and raises its notification', async () => {
        const d = await startDemo();
        const result = await run(d, 'hello', { name: 'Ana' });
        expect(result.status).toBe('completed');
        expect(result.output).toEqual({ greeting: 'Hello, Ana!' });
        expect(d.notes.find((n) => n.title === 'Flows demo')).toMatchObject({ message: 'Hello, Ana!' });
        expect((await run(d, 'hello-from-code')).status).toBe('completed');
    });

    it('roll-dice follows the branch of the dice', async () => {
        const d = await startDemo();
        vi.spyOn(Math, 'random').mockReturnValue(0.99);
        const won = await run(d, 'roll-dice');
        expect(won.status).toBe('completed');
        expect(d.notes.at(-1)).toMatchObject({ title: 'Dice', message: 'You rolled 6: you win.' });
        vi.spyOn(Math, 'random').mockReturnValue(0);
        expect((await run(d, 'roll-dice')).status).toBe('completed');
        expect(d.notes.at(-1)).toMatchObject({ title: 'Dice', message: 'You rolled 1: try again.' });
    });

    it('failed-job-alert starts when a job fails', async () => {
        const d = await startDemo();
        d.jobs.scheduler.register(
            {
                executeAsync: async () => {
                    throw new Error('the database is gone');
                },
            },
            { id: 'nightly-export', name: 'Nightly export', interval: '1h', maxRetries: 0 },
        );
        await d.jobs.scheduler.triggerAsync('nightly-export');
        const [alert] = await finished(d, 'failed-job-alert');
        expect(alert.status).toBe('completed');
        expect(d.notes.find((n) => n.title === 'Job nightly-export failed')).toMatchObject({ message: 'the database is gone', severity: 'error', link: '/x/jobs/nightly-export' });
    });

    it('welcome-user is started by the event it listens to', async () => {
        const d = await startDemo();
        await d.cli.eventBus.publish('user:created', { userName: 'ana' });
        const started = await waitUntil(async () => (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'welcome-user' })).items[0]);
        expect(started.status).toMatch(/^(queued|running|waiting)$/);
        const waiting = await waitUntil(async () => {
            const r = (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'welcome-user' })).items[0];
            return r.status === 'waiting' ? r : undefined;
        });
        expect(waiting.id).toBe(started.id);
        await d.flows.service.cancel(SYSTEM_CALLER, started.id);
    });

    it('weather-check runs through its scheduler job, calls the forecast and branches on the answer', async () => {
        const d = await startDemo({ current: { temperature_2m: -5 } });
        const job = d.jobs.scheduler.getAll().find((j) => /weather-check/.test(`${j.id} ${j.name}`));
        expect(job).toBeDefined();
        expect(job).toMatchObject({ schedule: '0 7 * * *', timeZone: 'Europe/Chisinau' });
        await d.jobs.scheduler.triggerAsync(job!.id);
        const [weather] = await finished(d, 'weather-check');
        expect(weather.status).toBe('completed');
        expect(d.requests[0]).toBe('https://api.open-meteo.com/v1/forecast?latitude=47.01&longitude=28.86&current=temperature_2m');
        expect(d.notes.find((n) => n.title === 'Freezing in Chisinau')).toMatchObject({ message: '-5 °C this morning.', severity: 'warning' });
    });

    it('daily-hello starts the hello flow with its input', async () => {
        const d = await startDemo();
        await d.jobs.scheduler.triggerAsync('def:daily-hello');
        const [hello] = await finished(d, 'hello');
        expect(hello.status).toBe('completed');
        expect(d.notes.find((n) => n.title === 'Flows demo')).toMatchObject({ message: 'Hello, the daily job!' });
        const done = await waitUntil(async () => (await d.jobs.scheduler.queryExecutions({ jobIds: ['def:daily-hello'], limit: 5 })).items.find((e) => e.status === 'completed'));
        expect(done.status).toBe('completed');
    });

    const person = (userId: string, permissions: string[] = ['flows:tasks']) => ({ userId, userName: userId, permissions, can: (p: string) => permissions.includes(p) });
    const openTask = (d: Demo) => waitUntil(async () => (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'refund-approval' })).items[0] && (await d.flows.tasks.list(person('ana'), {})).items[0]);

    it('refund-approval waits at a task for the group admin: approving pays, rejecting refuses, and each says so in a notification', async () => {
        const d = await startDemo();
        const started = await d.flows.service.startRun('refund-approval', { input: { amount: 120, order: 'A-17', customer: 'Dana' } }, SYSTEM_CALLER);
        const task = await openTask(d);
        expect(task).toMatchObject({ title: 'Refund 120 for order A-17?', actors: { groups: ['admin'] }, outcomes: [{ name: 'approve' }, { name: 'reject' }], form: [{ name: 'note', type: 'text' }] });
        expect(new Date(task.dueAt!).getTime() - new Date(task.createdAt).getTime()).toBe(2 * 86_400_000);
        expect((await d.flows.tasks.list(person('bob'), {})).total).toBe(0);
        await d.flows.tasks.complete(person('ana'), task.id, { outcome: 'approve', values: { note: 'ok, small amount' } });
        const done = await d.flows.service.waitForRun(SYSTEM_CALLER, started.runId, { pollMs: 20, timeoutMs: 10_000 });
        expect(done.output).toEqual({ result: 'approved', order: 'A-17', by: 'ana' });
        expect(d.notes.find((n) => n.title === 'Refund approved: order A-17')).toMatchObject({ message: '120 goes back to Dana. ok, small amount' });

        const second = await d.flows.service.startRun('refund-approval', { input: { amount: 9000, order: 'B-2' } }, SYSTEM_CALLER);
        const t2 = await waitUntil(async () => (await d.flows.tasks.list(person('ana'), {})).items.find((t) => t.runId === second.runId));
        await d.flows.tasks.complete(person('ana'), t2.id, { outcome: 'reject', values: { note: 'too much' } });
        expect((await d.flows.service.waitForRun(SYSTEM_CALLER, second.runId, { pollMs: 20, timeoutMs: 10_000 })).output).toEqual({ result: 'rejected', order: 'B-2' });
        expect(d.notes.find((n) => n.title === 'Refund rejected: order B-2')).toMatchObject({ message: 'ana says: too much', severity: 'warning' });
    });

    it('refund-approval: nobody answers, the run leaves by the timeout branch (the clock is moved past the due time)', async () => {
        const d = await startDemo();
        const started = await d.flows.service.startRun('refund-approval', { input: { amount: 5, order: 'C-3' } }, SYSTEM_CALLER);
        const task = await openTask(d);
        // a reminder a day in, the due time two days in; the missing amount is refused
        expect(new Date(task.remindAt!).getTime() - new Date(task.createdAt).getTime()).toBe(86_400_000);
        expect(await d.flows.service.startRun('refund-approval', { input: { order: 'x' } }, SYSTEM_CALLER).catch((e: { code?: string }) => e.code)).toBe('invalid_input');
        // 2.5 days later: past the due time, inside maxRunSeconds (the demo raises it to 7 days; the default of one day would time the run out first)
        skew = 2.5 * 86_400_000;
        d.flows.service['options'].onRunQueued?.();
        const done = await d.flows.service.waitForRun(SYSTEM_CALLER, started.runId, { pollMs: 20, timeoutMs: 10_000 });
        expect(done.status).toBe('completed');
        expect(done.output).toEqual({ result: 'expired', order: 'C-3' });
        expect(d.notes.find((n) => n.title === 'Nobody answered the refund of order C-3')).toMatchObject({ severity: 'error' });
        expect((await d.flows.tasks.list(person('ana'), { status: 'expired' })).items.map((t) => t.runId)).toContain(started.runId);
    });

    it('nightly-report goes through the list with a loop, starts hello for each name and checks the count', async () => {
        const d = await startDemo();
        const result = await run(d, 'nightly-report');
        expect(result.status).toBe('completed');
        expect(result.output).toEqual({ greeted: 3 });
        const hellos = await finished(d, 'hello', 3);
        expect(hellos.length).toBe(3);
        expect(d.notes.filter((n) => n.title === 'Flows demo').map((n) => n.message).sort()).toEqual(['Hello, Ana!', 'Hello, Elena!', 'Hello, Mihai!']);
    });

    const until = <T>(read: () => Promise<T | undefined>) => waitUntil(read);
    const nudge = async (d: Demo, ms: number) => {
        skew += ms;
        d.flows.service['options'].onRunQueued?.();
    };
    const runOf = async (d: Demo, flow: string, index = 0) => (await d.flows.service.runs(SYSTEM_CALLER, { flow })).items[index];
    const registerJob = (d: Demo, fails: { value: boolean }) =>
        d.jobs.scheduler.register(
            {
                executeAsync: async () => {
                    if (fails.value) throw new Error('still broken');
                },
            },
            { id: 'nightly-export', name: 'Nightly export', interval: '1h', maxRetries: 0 },
        );
    const fail = (d: Demo) => d.cli.eventBus.publish('job:failed', { jobId: 'nightly-export', error: 'the database is gone' });

    it('incident-response: a job that recovers by itself ends the flow quietly; another job completing changes nothing', async () => {
        const d = await startDemo();
        await fail(d);
        const waiting = await until(async () => {
            const r = await runOf(d, 'incident-response');
            return r?.status === 'waiting' ? r : undefined;
        });
        await d.cli.eventBus.publish('job:completed', { jobId: 'some-other-job' });
        await new Promise((r) => setTimeout(r, 150));
        expect((await runOf(d, 'incident-response')).status).toBe('waiting');
        await d.cli.eventBus.publish('job:completed', { jobId: 'nightly-export' });
        const done = await d.flows.service.waitForRun(SYSTEM_CALLER, waiting.id, { pollMs: 20, timeoutMs: 10_000 });
        expect(done.output).toEqual({ result: 'recovered' });
    });

    it('incident-response: no recovery in ten minutes, an admin chooses to retry, the job runs again and the flow ends fixed', async () => {
        const d = await startDemo();
        registerJob(d, { value: false });
        await fail(d);
        await until(async () => ((await runOf(d, 'incident-response'))?.status === 'waiting' ? true : undefined));
        await new Promise((r) => setTimeout(r, 100));
        await nudge(d, 11 * 60_000);
        const task = await until(async () => (await d.flows.tasks.list(person('ana'), {})).items[0]);
        expect(task).toMatchObject({ title: 'Job nightly-export is still failing', outcomes: [{ name: 'rerun' }, { name: 'ignore' }, { name: 'escalate', style: 'danger' }] });
        await d.flows.tasks.complete(person('ana'), task.id, { outcome: 'rerun' });
        const run = await runOf(d, 'incident-response');
        expect((await d.flows.service.waitForRun(SYSTEM_CALLER, run.id, { pollMs: 20, timeoutMs: 15_000 })).output).toEqual({ result: 'retried' });
    });

    it('incident-response: ignore ends quietly; escalate and a retry that keeps failing both call notify-on-call and publish incident:escalated', async () => {
        const d = await startDemo();
        const escalated: unknown[] = [];
        d.cli.eventBus.subscribe('incident:escalated', (e) => void escalated.push(e.data));
        const askFor = async (nth: number) => {
            await fail(d);
            const run = await until(async () => {
                const items = (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'incident-response' })).items;
                return items.length >= nth ? items[0] : undefined;
            });
            await until(async () => ((await d.flows.service.run(SYSTEM_CALLER, run.id)).status === 'waiting' ? true : undefined));
            await new Promise((r) => setTimeout(r, 100));
            await nudge(d, 11 * 60_000);
            const task = await until(async () => (await d.flows.tasks.list(person('ana'), {})).items.find((t) => t.runId === run.id));
            return { run, task };
        };
        const a = await askFor(1);
        await d.flows.tasks.complete(person('ana'), a.task.id, { outcome: 'ignore' });
        expect((await d.flows.service.waitForRun(SYSTEM_CALLER, a.run.id, { pollMs: 20, timeoutMs: 10_000 })).output).toEqual({ result: 'ignored' });
        const b = await askFor(2);
        await d.flows.tasks.complete(person('ana'), b.task.id, { outcome: 'escalate' });
        expect((await d.flows.service.waitForRun(SYSTEM_CALLER, b.run.id, { pollMs: 20, timeoutMs: 10_000 })).output).toEqual({ result: 'escalated' });
        expect(escalated).toEqual([{ job: 'nightly-export' }]);
        expect(d.notes.find((n) => n.title === 'On call: incident-response')).toMatchObject({ severity: 'error', message: 'Job nightly-export is down and nobody fixed it.' });
        const sub = (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'notify-on-call' })).items;
        expect(sub.length).toBe(1);

        // a retry that fails twice more ends in the error branch: the same escalation
        registerJob(d, { value: true });
        const c = await askFor(3);
        await d.flows.tasks.complete(person('ana'), c.task.id, { outcome: 'rerun' });
        for (let i = 0; i < 60; i++) {
            if (['completed', 'failed'].includes((await d.flows.service.run(SYSTEM_CALLER, c.run.id)).status)) break;
            await nudge(d, 60_000);
            await new Promise((r) => setTimeout(r, 60));
        }
        expect((await d.flows.service.run(SYSTEM_CALLER, c.run.id)).output).toEqual({ result: 'escalated' });
        expect(escalated.length).toBe(2);
    });

    it('the demo copies equal the canonical fixtures byte for byte', () => {
        const same = (demoDir: string, fixtureDir: string, ext: string) => {
            const files = readdirSync(join(ROOT, fixtureDir)).filter((f) => f.endsWith(ext)).sort();
            expect(files.length).toBeGreaterThan(0);
            expect(readdirSync(join(ROOT, demoDir)).filter((f) => f.endsWith(ext)).sort()).toEqual(files);
            for (const f of files) expect(readFileSync(join(ROOT, demoDir, f), 'utf8'), f).toBe(readFileSync(join(ROOT, fixtureDir, f), 'utf8'));
        };
        same('demo/flows', 'plugins/flows/test/fixtures/flows-examples', '.flow.yaml');
        same('demo/jobs', 'plugins/jobs/test/fixtures/jobs-examples', '.job.yaml');
    });
});
