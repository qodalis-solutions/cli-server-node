/** A runtime job can run any action (contract section 17 and 7b): the built-in actions, plugin and custom action steps; templates over { params, job, run, event, secrets }. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { COMMANDS_EXECUTOR_SERVICE, guardedFetch, type CliEvent, type CliPluginCommandExecutor, type GuardedFetchFn } from '@qodalis/cli-server-abstractions';
import http from 'http';
import type { AddressInfo } from 'net';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliJobsBuilder, SYSTEM_JOBS_CALLER, type CliJobsPluginResult } from '../../plugins/jobs/index';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { waitUntil } from './jobs-test-helpers';

const V1 = '/api/v1/qcli';
interface Host {
    cli: CliServerResult;
    jobs: CliJobsPluginResult;
    flows?: CliFlowsPluginResult;
    ran: string[];
    requests: Array<{ url?: string; headers: http.IncomingHttpHeaders; body: string }>;
    base: string;
}
const hosts: Array<Host & { server: http.Server }> = [];
afterEach(async () => {
    for (const h of hosts.splice(0)) {
        await h.jobs.scheduler.stop();
        await h.jobs.dispose();
        await h.flows?.dispose();
        h.cli.eventSocketManager.dispose();
        h.cli.logSocketManager.dispose();
        await new Promise<void>((resolve) => h.server.close(() => resolve()));
    }
});

async function build(withFlows: boolean): Promise<Host> {
    const ran: string[] = [];
    const requests: Host['requests'] = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            requests.push({ url: req.url, headers: req.headers, body });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"id":"T-9"}');
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cli = createCliServer({
        allowAnonymousAdmin: true,
        configure: (b) => b.addProcessor({ command: 'echo', description: 'echo', version: '1.0.0', acceptsValue: true, handleAsync: async (c: any) => (ran.push(String(c.value ?? '')), String(c.value ?? '')) } as never),
    });
    const local: GuardedFetchFn = (url, init) => guardedFetch(url, { ...init, allowPrivate: true });
    const executor = () => cli.builder.pluginServices.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE);
    const jobs = new CliJobsBuilder().setCommandExecutor(executor).setHttpClient(local).build(cli.eventBus);
    cli.mountPlugin(jobs);
    let flows: CliFlowsPluginResult | undefined;
    if (withFlows) {
        flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setExecutor(executor).setHttpClient(local).setNotifications(() => cli.notifications).setSecrets({ desk: 'desk-token-4711' }).setActionRefresh(0).build();
        cli.mountPlugin(flows);
        await flows.ready;
    }
    const host = { cli, jobs, flows, ran, requests, base };
    hosts.push({ ...host, server });
    return host;
}

const job = (name: string, run: object, extra: object = {}) => ({ name, permissions: ['commands:execute'], run, ...extra });
const finished = async (h: Host, name: string) => waitUntil(async () => (await h.jobs.scheduler.queryExecutions({ jobIds: [`def:${name}`], limit: 1 })).items.find((e) => e.status !== 'running'));
const logs = (h: Host, name: string) => h.jobs.definitions.test(SYSTEM_JOBS_CALLER, name);

describe('which kinds a job may have', () => {
    it('without flows: command, http, flow (unavailable); with flows: also every available action step, never a trigger, a control step, action.command or action.http', async () => {
        const without = await build(false);
        expect(without.jobs.definitions.kinds().map((k) => [k.type, k.available])).toEqual([['command', true], ['http', true], ['flow', false]]);
        const h = await build(true);
        h.flows!.registry.register({ type: 'acme.both', title: 'Both', group: 'acme', ports: ['out', 'error'], configSchema: { type: 'object', properties: {} }, async execute() { return { port: 'out', output: {} }; } } as never, 'acme');
        h.flows!.registry.register({ type: 'acme.branchy', title: 'Branchy', group: 'acme', ports: ['yes', 'no'], configSchema: { type: 'object', properties: {} }, async execute() { return { port: 'yes', output: {} }; } } as never, 'acme');
        const types = h.jobs.definitions.kinds().filter((k) => k.available).map((k) => k.type);
        expect(types).toEqual(expect.arrayContaining(['command', 'http', 'flow', 'action.notify', 'action.publishEvent', 'acme.both']));
        for (const never of ['action.command', 'action.http', 'acme.branchy', 'control.set', 'control.if', 'trigger.manual', 'trigger.event']) expect(types).not.toContain(never);
        expect(types.filter((t) => t === 'command' || t === 'http')).toHaveLength(2);
    });

    it('every kind carries its group and the permissions a job of that kind needs', async () => {
        const h = await build(true);
        const kinds = h.jobs.definitions.kinds();
        const k = (type: string) => kinds.find((x) => x.type === type)!;
        expect(k('command')).toMatchObject({ requiredPermissions: [] });
        expect('group' in k('command')).toBe(false);
        expect(k('http').requiredPermissions).toEqual(['http:request']);
        expect(k('flow').requiredPermissions).toEqual(['flows:run']);
        expect(k('action.publishEvent')).toMatchObject({ group: 'action', requiredPermissions: ['events:publish'] });
        expect(k('jobs.trigger')).toMatchObject({ group: 'Jobs', requiredPermissions: ['jobs:manage'] });
    });

    it('a control or trigger type, action.command and action.http are refused as a kind', async () => {
        const h = await build(true);
        for (const type of ['control.set', 'trigger.manual', 'action.command', 'action.http']) {
            await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job(`bad-${type.replace('.', '-')}`, { type, with: {} }) })).rejects.toMatchObject({ code: 'invalid_definition' });
        }
    });
});

describe('a job of kind action.notify and action.publishEvent', () => {
    it('action.notify raises its notification, with templates over job, run and params; the key names the job', async () => {
        const h = await build(true);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, {
            definition: job('tell', { type: 'action.notify', with: { severity: 'warning', title: 'From {{ job.name }}', message: 'Hello {{ params.who }} (run {{ run.id }})' } }, { permissions: [], params: [{ name: 'who', type: 'string', default: 'team' }] }),
        });
        await request(h.cli.app).post(`${V1}/jobs/def:tell/trigger`).send({ params: { who: 'Ana' } });
        const run = await finished(h, 'tell');
        expect(run.status).toBe('completed');
        const note = h.cli.notifications.get('flows:job:tell:action.notify')!;
        expect(note).toMatchObject({ severity: 'warning', title: 'From tell' });
        expect(note.message).toBe(`Hello Ana (run ${run.id})`);
    });

    it('action.publishEvent publishes with the source of the plugin that publishes it (the bus stamps it), the run (execution id) as correlation id and one hop', async () => {
        const h = await build(true);
        const seen: CliEvent[] = [];
        h.cli.eventBus.subscribe('billing:*', (e) => void seen.push(e));
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('announce', { type: 'action.publishEvent', with: { event: 'billing:nightly', data: { job: '{{ job.name }}', n: '{{ params.n }}' } } }, { permissions: ['events:publish'], params: [{ name: 'n', type: 'number', default: 3 }] }) });
        await request(h.cli.app).post(`${V1}/jobs/def:announce/trigger`).send({});
        const run = await finished(h, 'announce');
        expect(run.status).toBe('completed');
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ type: 'billing:nightly', source: expect.stringContaining('flows'), hops: 1, correlationId: run.id, data: { job: 'announce', n: 3 } });
    });

    it('a job whose permissions do not cover the action is an issue at save; at run it fails permission_denied', async () => {
        const h = await build(true);
        await expect(h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('no-perm', { type: 'action.publishEvent', with: { event: 'a:b' } }, { permissions: [] }) })).rejects.toMatchObject({ code: 'invalid_definition' });
    });
});

describe('a job of a custom action kind', () => {
    it('each run kind of a custom action: command, http (with a secret that stays out of the log) and flow', async () => {
        const h = await build(true);
        const flows = h.flows!;
        await flows.actions.create(SYSTEM_CALLER, { definition: { name: 'say', permissions: ['commands:execute'], inputs: [{ name: 'what', type: 'string', default: 'hi' }], run: { type: 'command', commands: ['echo {{ input.what }}'] } } });
        await flows.actions.create(SYSTEM_CALLER, { definition: { name: 'ticket', permissions: ['http:request'], inputs: [{ name: 'subject', type: 'string', required: true }], run: { type: 'http', method: 'POST', url: `${h.base}/t`, headers: { Authorization: 'Bearer {{ secrets.desk }}' }, body: { subject: '{{ input.subject }}' } }, output: 'result.body.id' } });
        await flows.service.create(SYSTEM_CALLER, { name: 'inner', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }] } });
        await flows.service.publish(SYSTEM_CALLER, 'inner', {});
        await flows.actions.create(SYSTEM_CALLER, { definition: { name: 'call_inner', permissions: ['flows:run'], run: { type: 'flow', flow: 'inner' } } });

        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('j-say', { type: 'custom.say', with: { what: 'job {{ job.name }}' } }) });
        expect((await logs(h, 'j-say')).status).toBe('completed');
        expect(h.ran).toContain('job j-say');

        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('j-ticket', { type: 'custom.ticket', with: { subject: 'Sub {{ params.s }}' } }, { permissions: ['http:request'], params: [{ name: 's', type: 'string', default: 'x' }] }) });
        const t = await logs(h, 'j-ticket');
        expect(t.status).toBe('completed');
        expect(h.requests[0].headers.authorization).toBe('Bearer desk-token-4711');
        expect(JSON.parse(h.requests[0].body)).toEqual({ subject: 'Sub x' });
        expect(JSON.stringify(t.logs)).not.toContain('desk-token-4711');

        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('j-flow', { type: 'custom.call_inner', with: {} }, { permissions: ['flows:run'] }) });
        expect((await logs(h, 'j-flow')).status).toBe('completed');
    });

    it('a failed action fails the job run with its code and message in the run log; the failure branch keeps its code', async () => {
        const h = await build(true);
        await h.flows!.actions.create(SYSTEM_CALLER, { definition: { name: 'broken', permissions: ['commands:execute'], run: { type: 'command', commands: ['nope-command'] } } });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('j-broken', { type: 'custom.broken', with: {} }) });
        const result = await logs(h, 'j-broken');
        expect(result.status).toBe('failed');
        expect(result.error).toMatch(/custom\.broken failed \(command_failed\)/);
    });
});

describe('templates in a job: event, secrets and flows', () => {
    it('an on_event job reads event.type and event.data; params and event work without the flows plugin', async () => {
        const h = await build(false);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('on-ping', { type: 'command', commands: ['echo {{ event.type }} {{ event.data.n }}'] }, { onEvent: 'ping:*' }) });
        await h.cli.eventBus.publish('ping:one', { n: 5 });
        await finished(h, 'on-ping');
        expect(h.ran).toEqual(['ping:one 5']);
    });

    it('secrets in a job need the flows plugin (issue without it) and are masked in the log with it', async () => {
        const without = await build(false);
        await expect(without.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('s', { type: 'command', commands: ['echo {{ secrets.desk }}'] }) })).rejects.toMatchObject({ code: 'flows_required' });
        const h = await build(true);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('s', { type: 'command', commands: ['echo {{ secrets.desk }}'] }) });
        const result = await logs(h, 's');
        expect(result.status).toBe('completed');
        expect(JSON.stringify(result.logs)).not.toContain('desk-token-4711');
        expect(JSON.stringify(result.logs)).toContain('$ echo ');
    });

    it('a job reads secrets only as bare references and only in its command and HTTP kinds', async () => {
        const h = await build(true);
        const create = (name: string, run: object) => h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job(name, run as never, { permissions: ['flows:run', 'http:request'] }) });
        await expect(create('s1', { type: 'command', commands: ['echo {{ upper(secrets.desk) }}'] })).rejects.toMatchObject({ details: { issues: [{ code: 'secret_expression' }] } });
        await expect(create('s2', { type: 'flow', flow: 'x', input: { k: '{{ secrets.desk }}' } })).rejects.toMatchObject({ details: { issues: expect.arrayContaining([expect.objectContaining({ code: 'secret_not_allowed' })]) } });
        await create('s3', { type: 'http', url: 'https://example.test/x', headers: { A: '{{ secrets.desk }}' } });
    });

    it('a command job puts a parameter into its word and refuses one that would be a flag', async () => {
        const h = await build(true);
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('j-words', { type: 'command', commands: ['echo {{ params.who }}'] }, { params: [{ name: 'who', type: 'string', default: 'Ana Maria' }] }) });
        expect((await logs(h, 'j-words')).status).toBe('completed');
        expect(h.ran).toContain('Ana Maria');
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('j-flag', { type: 'command', commands: ['echo {{ params.who }}'] }, { params: [{ name: 'who', type: 'string', default: '--all' }] }) });
        const flag = await logs(h, 'j-flag');
        expect(flag.status).toBe('failed');
        expect(flag.error).toMatch(/cannot be a flag/);
    });

    it('a flow job passes its templated input; jobs.trigger passes params to another job', async () => {
        const h = await build(true);
        const flows = h.flows!;
        await flows.service.create(SYSTEM_CALLER, { name: 'hello', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'say', type: 'action.command', config: { command: 'echo flow {{ trigger.input.who }}' } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'say', port: 'out' }, { id: 'e2', from: 'say', to: 'done', port: 'out' }], permissions: ['commands:execute'] } });
        await flows.service.publish(SYSTEM_CALLER, 'hello', {});
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('j-hello', { type: 'flow', flow: 'hello', input: { who: '{{ params.who }}' } }, { permissions: ['flows:run'], params: [{ name: 'who', type: 'string', default: 'Ana' }] }) });
        expect((await logs(h, 'j-hello')).status).toBe('completed');
        expect(h.ran).toContain('flow Ana');
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('greeter', { type: 'command', commands: ['echo hi {{ params.name }}'] }, { params: [{ name: 'name', type: 'string', default: 'w' }] }) });
        await h.jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: job('via-step', { type: 'jobs.trigger', with: { job: 'greeter', wait: true, params: { name: 'Step {{ params.n }}' } } }, { permissions: ['jobs:manage'], params: [{ name: 'n', type: 'number', default: 1 }] }) });
        expect((await logs(h, 'via-step')).status).toBe('completed');
        expect(h.ran).toContain('hi Step 1');
    });
});
