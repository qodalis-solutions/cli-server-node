import http from 'http';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    FlowStepError,
    cliEventBusFromBroadcast,
    getCliCaller,
    guardedFetch,
    COMMANDS_EXECUTOR_SERVICE,
    type CliCaller,
    type CliEvent,
    type CliNotificationInput,
    type CliPluginCommandExecutor,
    type FlowStepContext,
    type GuardedFetchFn,
    type ICliNotifications,
} from '@qodalis/cli-server-abstractions';
import { DefaultLibraryAuthor } from '../abstractions/cli-command-author';
import { ICliCommandProcessor } from '../abstractions';
import { createCliServer } from '../create-cli-server';
import { CompiledCache } from '../../plugins/flows/compile';
import { FlowEngine } from '../../plugins/flows/engine';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import type { FlowDefinition } from '../../plugins/flows/model';
import { FlowsService, SYSTEM_CALLER } from '../../plugins/flows/service';
import { createCommandStep } from '../../plugins/flows/steps/command';
import { createHttpStep } from '../../plugins/flows/steps/http';
import { createNotifyStep } from '../../plugins/flows/steps/notify';
import { createPublishEventStep } from '../../plugins/flows/steps/publish-event';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { FlowTriggers } from '../../plugins/flows/triggers';
import { FlowWorker } from '../../plugins/flows/worker';

const proc = (command: string, opts: Partial<ICliCommandProcessor> = {}): ICliCommandProcessor => ({ command, description: command, author: DefaultLibraryAuthor, version: '1.0.0', handleAsync: async () => `${command} ok`, ...opts });

function commandServer() {
    const ran: string[] = [];
    const cli = createCliServer({
        configure: (b) => {
            b.addProcessor(proc('echo', { acceptsValue: true, handleAsync: async (c) => (ran.push(`echo ${c.value ?? ''}`), String(c.value ?? '')) }));
            b.addProcessor(proc('who', { handleAsync: async () => (ran.push('who'), getCliCaller()?.userId ?? 'nobody') }));
            b.addProcessor(proc('secret', { requiredPermissions: ['secret:read'], handleAsync: async () => (ran.push('secret'), 'the secret') }));
            b.addProcessor(
                proc('boom', {
                    handleAsync: async () => {
                        ran.push('boom');
                        throw new Error('it broke: ' + 'x'.repeat(3000));
                    },
                }),
            );
        },
    });
    return { executor: cli.builder.pluginServices.get(COMMANDS_EXECUTOR_SERVICE) as CliPluginCommandExecutor, ran };
}

const stepCtx = (config: Record<string, unknown>, over: Partial<FlowStepContext> & { permissions?: string[]; trigger?: unknown; correlationId?: string; hops?: number; flowName?: string } = {}): FlowStepContext => {
    const name = over.flowName ?? 'my-flow';
    return {
        config,
        context: { trigger: over.trigger ?? { kind: 'manual', input: {}, data: {} }, steps: {}, vars: {}, run: { id: 'run-1', correlationId: over.correlationId ?? 'corr-1', hops: over.hops ?? 0 }, flow: { id: 'flow-1', name, version: 1 } },
        idempotencyKey: 'run-1:n:1',
        signal: new AbortController().signal,
        timeoutMs: over.timeoutMs,
        caller: { userId: `flow:${name}`, userName: `flow:${name}`, permissions: over.permissions ?? [] },
        logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
        now: () => new Date('2026-12-24T10:00:00.000Z'),
        flow: { id: 'flow-1', name, version: 1 },
        runId: 'run-1',
        nodeId: 'n',
    };
};

const fails = async (promise: Promise<unknown>): Promise<FlowStepError> => {
    const err = await promise.then(
        () => undefined,
        (e) => e,
    );
    expect(err).toBeInstanceOf(FlowStepError);
    return err as FlowStepError;
};

// ---------------------------------------------------------------------------------------------------------------------

describe('action.command', () => {
    it('returns exitCode, outputs and text', async () => {
        const { executor } = commandServer();
        const result = await createCommandStep({ executor })(stepCtx({ command: 'echo hello' }, { permissions: ['commands:execute'] }));
        expect(result).toMatchObject({ port: 'out', output: { exitCode: 0, text: 'hello' } });
        expect(Array.isArray((result as { output: { outputs: unknown[] } }).output.outputs)).toBe(true);
    });

    it('fails with permission_denied when the flow lacks the command\'s permission, and the command does not run', async () => {
        const { executor, ran } = commandServer();
        const step = createCommandStep({ executor });
        const err = await fails(step(stepCtx({ command: 'secret' }, { permissions: ['commands:execute'] })));
        expect(err.code).toBe('permission_denied');
        expect(err.message).toContain('secret:read');
        const none = await fails(step(stepCtx({ command: 'echo x' }, { permissions: [] })));
        expect(none).toMatchObject({ code: 'permission_denied' });
        expect(none.message).toContain('commands:execute');
        expect(ran).toEqual([]);
        expect(await step(stepCtx({ command: 'secret' }, { permissions: ['commands:execute', 'secret:*'] }))).toMatchObject({ output: { text: 'the secret' } });
    });

    it('a non-zero exit is command_failed with the text (first 2000 characters) and keeps the output', async () => {
        const { executor } = commandServer();
        const err = await fails(createCommandStep({ executor })(stepCtx({ command: 'boom' }, { permissions: ['commands:execute'] })));
        expect(err.code).toBe('command_failed');
        expect(err.message.length).toBe(2000);
        expect(err.message).toContain('it broke');
        expect(err.output).toMatchObject({ exitCode: 1 });
        expect((err.output as { text: string }).text.length).toBeGreaterThan(2000);
    });

    it('an unknown command is command_failed too (a refusal is never taken for the output of a command)', async () => {
        const { executor } = commandServer();
        const err = await fails(createCommandStep({ executor })(stepCtx({ command: 'nonesuch' }, { permissions: ['commands:execute'] })));
        expect(err.code).toBe('command_failed');
    });

    it('the command sees the flow as its caller', async () => {
        const { executor } = commandServer();
        const result = await createCommandStep({ executor })(stepCtx({ command: 'who' }, { permissions: ['commands:execute'], flowName: 'nightly' }));
        expect(result).toMatchObject({ output: { text: 'flow:nightly' } });
    });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('action.http', () => {
    let server: http.Server;
    let base: string;
    let seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string } | undefined;
    const local: GuardedFetchFn = (url, options) => guardedFetch(url, { ...options, allowPrivate: true });
    const step = (allowedHosts: string[] = [], fetch: GuardedFetchFn | undefined = local) => createHttpStep({ fetch, allowedHosts: () => allowedHosts });

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
                const path = req.url ?? '/';
                if (path === '/json') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ kind: 'ok', n: 1 }));
                } else if (path === '/slow') {
                    setTimeout(() => {
                        res.writeHead(200);
                        res.end('late');
                    }, 400);
                } else if (path === '/big') {
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    res.end('x'.repeat(300 * 1024));
                } else if (path === '/fail') {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'down' }));
                } else {
                    res.writeHead(404);
                    res.end('no');
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    });

    it('refuses a private address through the real guard, and a host outside httpAllowedHosts', async () => {
        const real = createHttpStep({ allowedHosts: () => [] });
        expect(await fails(real(stepCtx({ url: `${base}/json` })))).toMatchObject({ code: 'http_blocked' });
        expect(await fails(real(stepCtx({ url: 'http://169.254.169.254/latest' })))).toMatchObject({ code: 'http_blocked' });
        expect(await fails(real(stepCtx({ url: 'file:///etc/passwd' })))).toMatchObject({ code: 'http_blocked' });
        expect(await fails(step(['api.example.com'])(stepCtx({ url: `${base}/json` })))).toMatchObject({ code: 'http_blocked', message: expect.stringContaining('not allowed') });
        expect(await fails(step(['*.example.com'])(stepCtx({ url: 'https://example.com/' })))).toMatchObject({ code: 'http_blocked' });
    });

    it('sends the method, headers, the idempotency key and a JSON body', async () => {
        const result = await step()(stepCtx({ method: 'post', url: `${base}/json`, headers: { 'X-One': 'a', 'X-Num': 5 }, body: { a: [1, 2] } }));
        expect(seen).toMatchObject({ method: 'POST', body: '{"a":[1,2]}' });
        expect(seen?.headers['idempotency-key']).toBe('run-1:n:1');
        expect(seen?.headers['content-type']).toBe('application/json');
        expect(seen?.headers['x-one']).toBe('a');
        expect(seen?.headers['x-num']).toBe('5');
        expect(result).toMatchObject({ port: 'out', output: { status: 200, body: { kind: 'ok', n: 1 } } });
    });

    it('sends a text body as it is and no body for null', async () => {
        await step()(stepCtx({ method: 'PUT', url: `${base}/json`, body: 'plain text' }));
        expect(seen).toMatchObject({ method: 'PUT', body: 'plain text' });
        await step()(stepCtx({ method: 'POST', url: `${base}/json`, body: null }));
        expect(seen?.body).toBe('');
    });

    it('parses a JSON answer and fails on a status outside expectStatus, keeping the answer as the error output', async () => {
        const ok = await step()(stepCtx({ url: `${base}/json` }));
        expect((ok as { output: { headers: Record<string, string> } }).output.headers['content-type']).toContain('json');
        const err = await fails(step()(stepCtx({ url: `${base}/fail` })));
        expect(err).toMatchObject({ code: 'http_status', message: 'HTTP 500', output: { status: 500, body: { error: 'down' } } });
        expect(await step()(stepCtx({ url: `${base}/fail`, expectStatus: ['5xx'] }))).toMatchObject({ output: { status: 500 } });
        expect(await step()(stepCtx({ url: `${base}/nope`, expectStatus: [404] }))).toMatchObject({ output: { status: 404 } });
    });

    it('marks a long answer truncated', async () => {
        const result = (await step()(stepCtx({ url: `${base}/big` }))) as { output: { truncated?: boolean; body: string } };
        expect(result.output.truncated).toBe(true);
        expect(result.output.body.length).toBeLessThanOrEqual(256 * 1024);
    });

    it('the policy timeout of the node reaches the call', async () => {
        const err = await fails(step()(stepCtx({ url: `${base}/slow` }, { timeoutMs: 50 })));
        expect(err).toMatchObject({ code: 'http_error', message: expect.stringContaining('timed out') });
        expect(await step()(stepCtx({ url: `${base}/slow` }, { timeoutMs: 5000 }))).toMatchObject({ output: { body: 'late' } });
    });

    it('a network failure is http_error', async () => {
        const dead = `http://127.0.0.1:${(server.address() as AddressInfo).port + 1}/`;
        expect(await fails(step()(stepCtx({ url: dead })))).toMatchObject({ code: 'http_error' });
    });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('action.publishEvent', () => {
    function setup(declared: Record<string, { permission?: string; publishable?: boolean }> = {}) {
        const bus = cliEventBusFromBroadcast(() => undefined);
        const seen: CliEvent[] = [];
        bus.subscribe('*', (e) => void seen.push(e));
        return { seen, step: createPublishEventStep({ eventBus: bus, catalog: { find: (type) => declared[type] } }) };
    }

    it('publishes with source flows, the correlation of the run and hops + 1; the cause is the trigger event of an event-started run', async () => {
        const { seen, step } = setup();
        const result = await step(stepCtx({ event: 'shop:checked', data: { id: 7 } }, { correlationId: 'chain-9', hops: 2, trigger: { kind: 'event', event: 'shop:order', id: 'ev-1', data: {} } }));
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ type: 'shop:checked', source: 'flows', correlationId: 'chain-9', causationId: 'ev-1', hops: 3, data: { id: 7 }, audience: {} });
        expect(result).toEqual({ port: 'out', output: { id: seen[0].id } });
    });

    it('has no cause for a manual or schedule run and defaults data to {}', async () => {
        const { seen, step } = setup();
        await step(stepCtx({ event: 'a:b' }));
        await step(stepCtx({ event: 'a:b' }, { trigger: { kind: 'schedule', scheduledAt: 'x' } }));
        expect(seen.map((e) => e.causationId)).toEqual([undefined, undefined]);
        expect(seen[0]).toMatchObject({ data: {}, hops: 1 });
    });

    it('passes no audience: the bus takes it from the catalog entry (an undeclared type is internal)', async () => {
        const { seen, step } = setup({ 'demo:done': { publishable: true } });
        await step(stepCtx({ event: 'demo:done' }));
        await step(stepCtx({ event: 'free:event' }));
        expect(seen[0].audience).toEqual({});
        expect(seen[1].audience).toEqual({});
    });

    it('an event the bus would refuse (data over 256 KB) fails the step with invalid_event and publishes nothing (contract 22)', async () => {
        const { seen, step } = setup();
        expect(await fails(step(stepCtx({ event: 'a:big', data: { blob: 'x'.repeat(300 * 1024) } })))).toMatchObject({ code: 'invalid_event', message: expect.stringContaining('256 KB') });
        expect(seen).toEqual([]);
    });

    it('refuses a declared type that is not publishable (it belongs to its plugin) with config_error, also when the type comes from a template', async () => {
        const { seen, step } = setup({ 'jobs:done': { permission: 'jobs:read' }, 'user:deleted': {} });
        for (const event of ['jobs:done', 'user:deleted']) expect(await fails(step(stepCtx({ event })))).toMatchObject({ code: 'config_error', message: expect.stringContaining('reserved') });
        expect(seen).toEqual([]);
    });

    it('refuses a type that is not namespace:name with config_error and publishes nothing', async () => {
        const { seen, step } = setup();
        for (const event of ['nocolon', ':x', 'a b:c', '']) expect(await fails(step(stepCtx({ event })))).toMatchObject({ code: 'config_error' });
        expect(seen).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('action.notify', () => {
    function fakeNotifications() {
        const byKey = new Map<string, CliNotificationInput>();
        const calls: CliNotificationInput[] = [];
        const notifications = {
            notify: (input: CliNotificationInput) => {
                calls.push(input);
                byKey.set(input.key, input);
                return input as never;
            },
        } as unknown as ICliNotifications;
        return { byKey, calls, notifications };
    }

    it('creates the notification with the key flows:<flowId>:<nodeId> and the run in its data, and a second run updates the same key', async () => {
        const n = fakeNotifications();
        const step = createNotifyStep({ notifications: () => n.notifications });
        const first = await step(stepCtx({ title: 'T', message: 'M', link: '/x', requiredPermission: 'jobs:read', severity: 'warning' }));
        expect(first).toEqual({ port: 'out', output: { key: 'flows:flow-1:n' } });
        expect(n.calls[0]).toEqual({ key: 'flows:flow-1:n', kind: 'flows.notify', severity: 'warning', title: 'T', message: 'M', link: '/x', requiredPermission: 'jobs:read', data: { flowId: 'flow-1', flowName: 'my-flow', runId: 'run-1', nodeId: 'n' } });
        await step({ ...stepCtx({ title: 'T2', message: 'M2' }), runId: 'run-2' });
        expect(n.byKey.size).toBe(1);
        expect(n.byKey.get('flows:flow-1:n')).toMatchObject({ title: 'T2', severity: 'info', data: { runId: 'run-2' } });
        expect(n.byKey.get('flows:flow-1:n')).not.toHaveProperty('link');
    });

    it('a refusal of the notifications service is step_error; without a service it is step_unavailable', async () => {
        const bad = { notify: () => { throw new Error('title is too long'); } } as unknown as ICliNotifications;
        expect(await fails(createNotifyStep({ notifications: () => bad })(stepCtx({ title: 'T', message: 'M' })))).toMatchObject({ code: 'step_error', message: 'title is too long' });
        expect(await fails(createNotifyStep({ notifications: () => undefined })(stepCtx({ title: 'T', message: 'M' })))).toMatchObject({ code: 'step_unavailable' });
    });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('registerBuiltInSteps with dependencies', () => {
    it('attaches an executor where the dependency is there and marks the other types unavailable with the reason', () => {
        const { executor } = commandServer();
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry, { deps: { executor } });
        const catalog = Object.fromEntries(registry.catalog().map((e) => [e.type, e]));
        expect(registry.get('action.command')?.execute).toBeTypeOf('function');
        expect(catalog['action.command'].available).toBe(true);
        for (const type of ['action.http', 'action.publishEvent', 'action.notify']) {
            expect(catalog[type].available, type).toBe(false);
            expect(catalog[type].unavailableReason, type).toBeTruthy();
            expect(registry.isAvailable(type)).toBe(false);
        }
        expect(catalog['control.set'].available).toBe(true);
        expect(catalog['control.set'].unavailableReason).toBeUndefined();
    });

    it('the notify type follows the notifications service as it comes and goes', () => {
        let service: ICliNotifications | undefined;
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry, { deps: { notifications: () => service } });
        expect(registry.isAvailable('action.notify')).toBe(false);
        expect(registry.catalog().find((e) => e.type === 'action.notify')?.unavailableReason).toContain('notifications');
        service = { notify: () => ({}) as never } as unknown as ICliNotifications;
        expect(registry.isAvailable('action.notify')).toBe(true);
    });

    it('a registry without dependencies (made to validate definitions) keeps the action types as available metadata', () => {
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry);
        expect(registry.isAvailable('action.http')).toBe(true);
        expect(registry.get('action.http')?.execute).toBeUndefined();
    });

    it('publishing a flow that uses an unavailable type answers invalid_definition (unknown_type)', async () => {
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry, { deps: {} });
        const service = new FlowsService({ store: new MemoryFlowsStore(), registry, eventBus: cliEventBusFromBroadcast(() => undefined), permissions: { has: () => true } });
        const def: FlowDefinition = { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'n', type: 'action.notify', config: { title: 'T', message: 'M' } }], edges: [{ id: 'e1', from: 'trigger', to: 'n', port: 'out' }] };
        const flow = await service.create(SYSTEM_CALLER, { name: 'x', definition: def });
        await expect(service.publish(SYSTEM_CALLER, flow.id)).rejects.toMatchObject({ code: 'invalid_definition' });
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// End to end: service, triggers, worker, engine and the real steps on the memory store

class FakeScheduler {
    jobs = new Map<string, { executeAsync(c: { properties: Record<string, unknown>; logger: { info(m: string): void } }): Promise<void> }>();
    register(job: any, options: Record<string, unknown>): string {
        this.jobs.set(String(options.id), job);
        return String(options.id);
    }
    unregister(id: string): boolean {
        return this.jobs.delete(id);
    }
    async fire(flowId: string): Promise<Record<string, unknown>> {
        // The job appears when the triggers have synced after the publish
        for (let i = 0; i < 200 && !this.jobs.has(`flows:${flowId}`); i++) await new Promise((resolve) => setTimeout(resolve, 5));
        const properties: Record<string, unknown> = {};
        await this.jobs.get(`flows:${flowId}`)!.executeAsync({ properties, logger: { info: () => undefined } });
        return properties;
    }
}

async function e2e(extra: { local?: GuardedFetchFn } = {}) {
    const { executor, ran } = commandServer();
    const store = new MemoryFlowsStore();
    const bus = cliEventBusFromBroadcast(() => undefined);
    const events: CliEvent[] = [];
    bus.subscribe('*', (e) => void events.push(e));
    const byKey = new Map<string, CliNotificationInput>();
    const notifications = { notify: (i: CliNotificationInput) => (byKey.set(i.key, i), i as never) } as unknown as ICliNotifications;
    const registry = new FlowStepRegistry();
    registerBuiltInSteps(registry, { deps: { executor, http: { fetch: extra.local, allowedHosts: () => [] }, eventBus: bus, catalog: { find: () => undefined }, notifications: () => notifications } });
    const compiled = new CompiledCache(registry);
    const audits: Array<Record<string, any>> = [];
    const scheduler = new FakeScheduler();
    const clock = () => new Date();
    const holder: { worker?: FlowWorker; triggers?: FlowTriggers } = {};
    const engine = new FlowEngine({ store, registry, compiled, clock, eventBus: bus, settings: { maxRunSeconds: 600, workerIntervalMs: 20 }, wake: (ms) => holder.worker?.wake(ms) });
    holder.worker = new FlowWorker({ store, engine, clock, settings: { workerIntervalMs: 20, maxParallelRuns: 10 }, limits: (id) => holder.triggers?.index.limits(id) ?? compiled.maxConcurrentRuns(id) });
    holder.triggers = new FlowTriggers({ store, eventBus: bus, clock, scheduler: scheduler as never, audit: async (a) => void audits.push(a), wake: () => holder.worker?.wake() });
    const service = new FlowsService({ store, registry, eventBus: bus, permissions: { has: () => true }, onRunQueued: () => holder.worker?.wake() });
    await holder.triggers.start();
    holder.worker.start();
    const waitFor = async <T>(read: () => Promise<T | undefined>, ms = 5000): Promise<T> => {
        const end = Date.now() + ms;
        for (;;) {
            const value = await read();
            if (value !== undefined) return value;
            if (Date.now() > end) throw new Error('timed out waiting');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    };
    const finished = (runId: string) => waitFor(async () => {
        const run = await store.getRun(runId);
        return run && ['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status) ? run : undefined;
    });
    const publish = async (name: string, definition: FlowDefinition, enable = true) => {
        const flow = await service.create(SYSTEM_CALLER, { name, definition });
        await service.publish(SYSTEM_CALLER, flow.id).catch((err) => {
            throw new Error(`${name}: ${JSON.stringify(err.details?.issues ?? err.message)}`);
        });
        if (enable) {
            await service.setEnabled(SYSTEM_CALLER, flow.id, true);
            // The index follows the local flow events a moment later
            await waitFor(async () => (holder.triggers!.index.get(flow.id) ? true : undefined));
        }
        return flow;
    };
    return {
        store, bus, events, byKey, ran, service, scheduler, audits, finished, waitFor, publish, triggers: holder.triggers, worker: holder.worker,
        async stop() {
            holder.triggers!.dispose();
            await holder.worker!.drain();
        },
    };
}

describe('flows end to end (memory store, real worker, triggers, service and steps)', () => {
    it('hello: manual, set, notify, end with an output', async () => {
        const e = await e2e();
        const def: FlowDefinition = {
            schema: 1,
            nodes: [
                { id: 'trigger', type: 'trigger.manual', config: { inputSchema: { type: 'object', properties: { name: { type: 'string' } } } } },
                { id: 'greeting', type: 'control.set', config: { values: { text: "Hello, {{ coalesce(trigger.input.name, 'world') }}!" } } },
                { id: 'tell', type: 'action.notify', config: { title: 'Flows demo', message: '{{ vars.text }}' } },
                { id: 'done', type: 'control.end', config: { output: { greeting: '{{ vars.text }}' } } },
            ],
            edges: [
                { id: 'e1', from: 'trigger', to: 'greeting', port: 'out' },
                { id: 'e2', from: 'greeting', to: 'tell', port: 'out' },
                { id: 'e3', from: 'tell', to: 'done', port: 'out' },
            ],
        };
        const flow = await e.publish('hello', def, false);
        const { runId } = await e.service.startRun('hello', { input: { name: 'Ana' } }, SYSTEM_CALLER);
        const run = await e.finished(runId);
        expect(run).toMatchObject({ status: 'completed', output: { greeting: 'Hello, Ana!' } });
        expect(e.byKey.get(`flows:${flow.id}:tell`)).toMatchObject({ kind: 'flows.notify', message: 'Hello, Ana!', title: 'Flows demo', severity: 'info' });
        const second = await e.finished((await e.service.startRun('hello', {}, SYSTEM_CALLER)).runId);
        expect(second.output).toEqual({ greeting: 'Hello, world!' });
        expect(e.byKey.size).toBe(1);
        expect(e.byKey.get(`flows:${flow.id}:tell`)?.message).toBe('Hello, world!');
        expect((await e.store.listSteps(runId, { page: 1, size: 10, skip: 0 })).items.map((r) => [r.nodeId, r.status])).toEqual([['greeting', 'completed'], ['tell', 'completed'], ['done', 'completed']]);
        await e.stop();
    });

    it('an event flow with if, command and publishEvent: the published event carries the chain', async () => {
        const e = await e2e();
        const def: FlowDefinition = {
            schema: 1,
            permissions: ['commands:execute', 'events:publish'],
            nodes: [
                { id: 'trigger', type: 'trigger.event', config: { event: 'shop:order', filter: 'data.total > 100' } },
                { id: 'size', type: 'control.if', config: { condition: 'trigger.data.total > 500' } },
                { id: 'big', type: 'action.command', config: { command: 'echo big {{ trigger.data.id }}' } },
                { id: 'small', type: 'action.command', config: { command: 'echo small {{ trigger.data.id }}' } },
                { id: 'announce', type: 'action.publishEvent', config: { event: 'shop:checked', data: { id: '{{ trigger.data.id }}', said: '{{ coalesce(steps.small.output.text, steps.big.output.text) }}' } } },
                { id: 'done', type: 'control.end', config: {} },
            ],
            edges: [
                { id: 'e1', from: 'trigger', to: 'size', port: 'out' },
                { id: 'e2', from: 'size', to: 'big', port: 'true' },
                { id: 'e3', from: 'size', to: 'small', port: 'false' },
                { id: 'e4', from: 'big', to: 'announce', port: 'out' },
                { id: 'e5', from: 'small', to: 'announce', port: 'out' },
                { id: 'e6', from: 'announce', to: 'done', port: 'out' },
            ],
        };
        const flow = await e.publish('check-order', def);
        await e.bus.publish('shop:order', { id: 'A1', total: 50 }, undefined, { source: 'shop' });
        await e.bus.publish('shop:order', { id: 'B2', total: 250 }, undefined, { source: 'shop', correlationId: 'chain-7', hops: 2 });
        await e.bus.publish('shop:order', { id: 'C3', total: 900 }, undefined, { source: 'shop' });
        const checked = await e.waitFor(async () => (e.events.filter((x) => x.type === 'shop:checked').length === 2 ? e.events.filter((x) => x.type === 'shop:checked') : undefined));
        expect(e.ran.filter((r) => r.startsWith('echo'))).toEqual(expect.arrayContaining(['echo small B2', 'echo big C3']));
        expect(e.ran.filter((r) => r.startsWith('echo'))).toHaveLength(2);
        const chained = checked.find((x) => x.data.id === 'B2')!;
        expect(chained).toMatchObject({ source: 'flows', correlationId: 'chain-7', hops: 3, data: { said: 'small B2' } });
        const cause = e.events.find((x) => x.type === 'shop:order' && x.data.id === 'B2')!;
        expect(chained.causationId).toBe(cause.id);
        const runs = (await e.store.listRuns({ flowId: flow.id, paging: { page: 1, size: 10, skip: 0 } })).items;
        await Promise.all(runs.map((r) => e.finished(r.id)));
        expect(runs).toHaveLength(2);
        await e.stop();
    });

    it('a flow that listens to its own published event is stopped by the hops limit after 8 rounds', async () => {
        const e = await e2e();
        const def: FlowDefinition = {
            schema: 1,
            permissions: ['events:publish'],
            nodes: [
                { id: 'trigger', type: 'trigger.event', config: { event: 'loop:ping' } },
                { id: 'again', type: 'action.publishEvent', config: { event: 'loop:ping', data: { round: '{{ trigger.data.round + 1 }}' } } },
            ],
            edges: [{ id: 'e1', from: 'trigger', to: 'again', port: 'out' }],
        };
        const flow = await e.publish('echo-loop', def);
        await e.bus.publish('loop:ping', { round: 0 }, undefined, { source: 'test' });
        await e.waitFor(async () => (e.audits.some((a) => a.event === 'flows.trigger.refused') ? true : undefined));
        await e.triggers.flush();
        const runs = (await e.store.listRuns({ flowId: flow.id, paging: { page: 1, size: 50, skip: 0 } })).items;
        await Promise.all(runs.map((r) => e.finished(r.id)));
        expect(runs).toHaveLength(8);
        expect(e.events.filter((x) => x.type === 'loop:ping').map((x) => x.hops)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
        expect(e.audits.filter((a) => a.event === 'flows.trigger.refused')).toHaveLength(1);
        expect(runs.every((r) => r.status === 'completed')).toBe(true);
        await e.stop();
    });

    describe('a schedule flow with http, switch and an error branch', () => {
        let server: http.Server;
        let base: string;
        beforeAll(async () => {
            server = http.createServer((req, res) => {
                if (req.url === '/warn') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ level: 'warn' }));
                } else {
                    res.writeHead(503);
                    res.end('down');
                }
            });
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
            base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        });
        afterAll(async () => {
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
        });

        const weather = (path: string, retries = 0): FlowDefinition => ({
            schema: 1,
            permissions: ['http:request'],
            variables: { path },
            nodes: [
                { id: 'trigger', type: 'trigger.schedule', config: { cron: '0 7 * * *', timeZone: 'Europe/Chisinau' } },
                { id: 'forecast', type: 'action.http', config: { url: `${base}{{ vars.path }}` }, policy: { retries, retryDelay: '1s' } },
                { id: 'level', type: 'control.switch', config: { value: 'steps.forecast.output.body.level', cases: ['ok', 'warn'] } },
                { id: 'fine', type: 'control.set', config: { values: { verdict: 'fine' } } },
                { id: 'watch', type: 'control.set', config: { values: { verdict: 'watch out' } } },
                { id: 'other', type: 'control.set', config: { values: { verdict: 'unknown' } } },
                { id: 'failed', type: 'control.set', config: { values: { verdict: 'no data: {{ steps.forecast.error.code }}' } } },
            ],
            edges: [
                { id: 'e1', from: 'trigger', to: 'forecast', port: 'out' },
                { id: 'e2', from: 'forecast', to: 'level', port: 'out' },
                { id: 'e3', from: 'forecast', to: 'failed', port: 'error' },
                { id: 'e4', from: 'level', to: 'fine', port: 'case:ok' },
                { id: 'e5', from: 'level', to: 'watch', port: 'case:warn' },
                { id: 'e6', from: 'level', to: 'other', port: 'default' },
            ],
        });
        const local: GuardedFetchFn = (url, options) => guardedFetch(url, { ...options, allowPrivate: true });

        it('the schedule fires, the answer is switched on, a failing call takes the error branch', async () => {
            const e = await e2e({ local });
            const good = await e.publish('weather-good', weather('/warn'));
            const bad = await e.publish('weather-bad', weather('/down'));
            const goodRun = await e.finished(String((await e.scheduler.fire(good.id)).runId));
            expect(goodRun).toMatchObject({ status: 'completed', state: { vars: { verdict: 'watch out' } }, trigger: { kind: 'schedule' } });
            const badRun = await e.finished(String((await e.scheduler.fire(bad.id)).runId));
            expect(badRun.status).toBe('completed');
            expect(badRun.state.vars.verdict).toBe('no data: http_status');
            // The answer of a failed call is in the state too, so the error branch can read it
            expect(badRun.state.steps.forecast).toEqual({ error: { code: 'http_status', message: 'HTTP 503' }, output: { status: 503, headers: expect.any(Object), body: 'down' } });
            const rows = (await e.store.listSteps(badRun.id, { page: 1, size: 10, skip: 0 })).items;
            expect(rows[0]).toMatchObject({ nodeId: 'forecast', status: 'failed', output: { status: 503, body: 'down' } });
            await e.stop();
        });

        it('an error branch reads the body of the failed answer', async () => {
            const e = await e2e({ local });
            const def = weather('/down');
            def.nodes.push({ id: 'peek', type: 'control.if', config: { condition: "steps.forecast.output.status == 503 && steps.forecast.output.body == 'down'" } }, { id: 'seen', type: 'control.set', config: { values: { saw: 'the body' } } });
            def.edges = def.edges.map((x) => (x.id === 'e3' ? { ...x, to: 'peek' } : x));
            def.edges.push({ id: 'e7', from: 'peek', to: 'seen', port: 'true' });
            const flow = await e.publish('weather-peek', def);
            const run = await e.finished(String((await e.scheduler.fire(flow.id)).runId));
            expect(run).toMatchObject({ status: 'completed', state: { vars: { saw: 'the body' } } });
            await e.stop();
        });

        it('retries a failing call and gives up with the error branch', async () => {
            const e = await e2e({ local });
            const flow = await e.publish('weather-retry', weather('/down', 1));
            const run = await e.finished(String((await e.scheduler.fire(flow.id)).runId));
            expect(run.state.vars.verdict).toBe('no data: http_status');
            const rows = (await e.store.listSteps(run.id, { page: 1, size: 10, skip: 0 })).items;
            expect(rows[0]).toMatchObject({ status: 'failed', attempt: 2 });
            await e.stop();
        });
    });

    it('a flow that does not grant what a step needs fails with permission_denied and is not retried', async () => {
        const e = await e2e();
        const def: FlowDefinition = {
            schema: 1,
            nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'say', type: 'action.command', config: { command: 'echo hi' }, policy: { retries: 2, retryDelay: '1s' } }],
            edges: [{ id: 'e1', from: 'trigger', to: 'say', port: 'out' }],
        };
        const flow = await e.service.create(SYSTEM_CALLER, { name: 'no-perm', definition: def });
        // Publishing refuses it (the definition must grant commands:execute); a version that predates the rule is simulated
        await expect(e.service.publish(SYSTEM_CALLER, flow.id)).rejects.toMatchObject({ code: 'invalid_definition' });
        await e.store.insertVersion({ flowId: flow.id, version: 1, definition: def, note: null, publishedAt: new Date().toISOString(), publishedBy: null });
        await e.store.setFlowState(flow.id, { publishedVersion: 1 }, { updatedAt: new Date().toISOString() });
        const run = await e.finished((await e.service.startRun('no-perm', {}, SYSTEM_CALLER)).runId);
        expect(run).toMatchObject({ status: 'failed', error: { code: 'permission_denied', nodeId: 'say' } });
        expect(e.ran).toEqual([]);
        expect((await e.store.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items[0]).toMatchObject({ status: 'failed', attempt: 1 });
        await e.stop();
    });
});

export type _Unused = CliCaller | FlowsService | FlowEngine;
