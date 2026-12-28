import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { FlowStepError, type FlowStepContext, type FlowStepResult, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import { CompiledCache } from '../../plugins/flows/compile';
import { FlowEngine, retryDelayMs, type FlowStepExecutor, type FlowTimer } from '../../plugins/flows/engine';
import Database from 'better-sqlite3';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { SqlFlowsStore } from '../../plugins/flows/sql-store';
import { waitingFor } from '../../plugins/flows/waiting';
import type { FlowDefinition } from '../../plugins/flows/model';
import { validateDefinition } from '../../plugins/flows/validate';
import { FlowsService, SYSTEM_CALLER } from '../../plugins/flows/service';
import { SecretMasker, createSecretResolver } from '../../plugins/flows/secrets';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import type { FlowDebugState, FlowRecord, FlowRunRecord, FlowRunState, FlowsStore } from '../../plugins/flows/store';
import { FlowWorker } from '../../plugins/flows/worker';

const VECTORS = JSON.parse(readFileSync(join(__dirname, '../../plugins/flows/test/fixtures/2026-12-24-flows-engine-vectors.json'), 'utf8')) as {
    cases: Array<{
        name: string;
        definition: FlowDefinition;
        trigger: Record<string, unknown>;
        clock: string;
        script?: Record<string, Array<{ output?: unknown; error?: { code: string; message: string }; hang?: true }>>;
        cancelAfterSteps?: number;
        expect: { status: string; error?: { code: string; message?: string; nodeId?: string }; output?: unknown; vars?: unknown; steps: Array<{ nodeId: string; status: string; attempt: number; port?: string }> };
    }>;
};

// ---------------------------------------------------------------------------------------------------------------------
// Harness: a fake clock with fake timers, a store that counts its calls, a recording bus

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

class FakeTime {
    ms: number;
    private timers: Array<{ id: number; at: number; fn: () => void }> = [];
    private next = 1;
    constructor(start: string) {
        this.ms = Date.parse(start);
    }
    now = () => new Date(this.ms);
    timer: FlowTimer = {
        set: (fn, ms) => {
            const id = this.next++;
            this.timers.push({ id, at: this.ms + ms, fn });
            return id;
        },
        clear: (handle) => void (this.timers = this.timers.filter((t) => t.id !== handle)),
    };
    get pending(): number {
        return this.timers.length;
    }
    /** Fires the earliest timer (moving the clock to it); false when there is none. */
    fireNext(): boolean {
        if (!this.timers.length) return false;
        this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const [t] = this.timers.splice(0, 1);
        this.ms = Math.max(this.ms, t.at);
        t.fn();
        return true;
    }
    /** Lets the promise settle, firing timers when everything else is idle. */
    async drive(promise: Promise<unknown>): Promise<void> {
        let done = false;
        promise.then(
            () => (done = true),
            () => (done = true),
        );
        for (let i = 0; i < 20000 && !done; i++) {
            await flush();
            if (done) break;
            await flush();
            if (done) break;
            if (!this.fireNext()) await flush();
        }
        if (!done) throw new Error('stuck: the promise did not settle');
        await promise;
    }
}

function counting(store: FlowsStore): { store: FlowsStore; calls: string[] } {
    const calls: string[] = [];
    const proxy = new Proxy(store, {
        get(target, key, receiver) {
            const value = Reflect.get(target, key, receiver);
            if (typeof value !== 'function' || typeof key !== 'string' || key === 'kind') return value;
            return (...args: unknown[]) => {
                calls.push(key);
                return value.apply(target, args);
            };
        },
    });
    return { store: proxy, calls };
}

interface EnvOptions {
    start?: string;
    maxRunSeconds?: number;
    maxRunDays?: number;
    maxRunSteps?: number;
    maxParallelRuns?: number;
    secrets?: Record<string, string>;
    /** The plugin service `flows.secrets` (the vault): called with the flow that reads. */
    secretService?: { get(name: string, flow?: { id: string; name?: string }): string | null | undefined };
    executors?: Record<string, FlowStepExecutor>;
    store?: FlowsStore;
    onRunEnd?: (run: FlowRunRecord, flags: { task: boolean; subflow: boolean }) => Promise<void> | void;
    register?: (registry: FlowStepRegistry) => void;
}

function env(options: EnvOptions = {}) {
    const time = new FakeTime(options.start ?? '2026-12-24T10:00:00.000Z');
    const raw = options.store ?? new MemoryFlowsStore();
    const { store, calls } = counting(raw);
    const registry = new FlowStepRegistry();
    registerBuiltInSteps(registry);
    options.register?.(registry);
    const compiled = new CompiledCache(registry);
    const events: Array<{ type: string; data: Record<string, any>; audience?: unknown; options?: Record<string, any> }> = [];
    const bus: ICliEventBus = {
        async publish(type, data, audience, opts) {
            events.push({ type, data: data ?? {}, audience, options: opts as Record<string, any> });
        },
        subscribe: () => () => undefined,
    };
    const executors: Record<string, FlowStepExecutor> = options.executors ?? {};
    let worker: FlowWorker;
    const engine = new FlowEngine({
        store,
        registry,
        compiled,
        clock: time.now,
        eventBus: bus,
        settings: { maxRunSeconds: options.maxRunSeconds ?? 86_400, maxRunDays: options.maxRunDays, maxRunSteps: options.maxRunSteps, workerIntervalMs: 2000 },
        secrets: options.secrets || options.secretService ? createSecretResolver({ host: options.secrets, env: {}, service: options.secretService }) : undefined,
        executors,
        timer: time.timer,
        wake: (ms) => worker.wake(ms),
        onRunEnd: options.onRunEnd,
    });
    worker = new FlowWorker({ store, engine, clock: time.now, settings: { workerIntervalMs: 2000, maxParallelRuns: options.maxParallelRuns ?? 10 }, limits: (id) => compiled.maxConcurrentRuns(id), timer: time.timer });
    let seq = 0;
    const addFlow = async (definition: FlowDefinition, name = `flow${++seq}`): Promise<FlowRecord> => {
        const flow: FlowRecord = {
            id: `id-${name}`,
            name,
            title: name,
            description: '',
            enabled: true,
            publishedVersion: 1,
            hasDraftChanges: false,
            trigger: { type: definition.nodes[0].type },
            origin: 'ui',
            originSource: null,
            originDetail: null,
            contentHash: null,
            missing: false,
            enabledBySource: false,
            lastRun: null,
            limits: { maxConcurrentRuns: 10, overlap: 'queue', maxQueued: 1000 },
            createdAt: time.now().toISOString(),
            createdBy: null,
            updatedAt: time.now().toISOString(),
            updatedBy: null,
            draft: definition,
            draftRevision: 1,
        };
        await raw.insertFlow(flow);
        await raw.insertVersion({ flowId: flow.id, version: 1, definition, note: null, publishedAt: flow.createdAt, publishedBy: null });
        return flow;
    };
    const addRun = async (flow: FlowRecord, over: Partial<FlowRunRecord> = {}): Promise<FlowRunRecord> => {
        const definition = (await raw.getVersion(flow.id, over.flowVersion ?? 1))?.definition ?? flow.draft;
        const state: FlowRunState = { tokens: [{ id: 't1', nodeId: 'trigger', visit: 1, attempt: 1 }], vars: JSON.parse(JSON.stringify(definition.variables ?? {})), steps: {}, visits: {}, stepCount: 0 };
        const run: FlowRunRecord = {
            id: `run-${++seq}`,
            flowId: flow.id,
            flowName: flow.name,
            flowVersion: 1,
            status: 'queued',
            error: null,
            correlationId: `corr-${seq}`,
            hops: 0,
            cancelRequested: false,
            startedBy: null,
            createdAt: time.now().toISOString(),
            startedAt: null,
            completedAt: null,
            trigger: { kind: 'manual', input: {}, data: {} },
            input: {},
            state,
            output: null,
            draftDefinition: null,
            dedupKey: null,
            wakeAt: null,
            claimToken: null,
            leaseUntil: null,
            ...over,
        };
        await raw.insertRun(run);
        return run;
    };
    /** Ticks and lets the run advance until it is finished (advancing the clock to each wake-up). */
    const runToEnd = async (runId: string, max = 200): Promise<FlowRunRecord> => {
        for (let i = 0; i < max; i++) {
            await worker.tick();
            await time.drive(worker.settle());
            const run = (await raw.getRun(runId))!;
            if (['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return run;
            if (run.status === 'waiting' && run.wakeAt) time.ms = Math.max(time.ms, Date.parse(run.wakeAt));
        }
        throw new Error('the run did not finish');
    };
    return { time, raw, store, calls, registry, compiled, events, executors, engine, worker, addFlow, addRun, runToEnd };
}

const cmd = (output: unknown = { exitCode: 0, outputs: [], text: 'ok' }): FlowStepExecutor => async () => ({ port: 'out', output });
const chain = (types: Array<[string, string, Record<string, unknown>?]>, extra: Partial<FlowDefinition> = {}): FlowDefinition => ({
    schema: 1,
    nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, ...types.map(([id, type, config]) => ({ id, type, config: config ?? {} }))],
    edges: types.map(([id], i) => ({ id: `e${i + 1}`, from: i === 0 ? 'trigger' : types[i - 1][0], to: id, port: 'out' })),
    ...extra,
});
const hang = (): FlowStepExecutor => (ctx) => new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('aborted'))));

// ---------------------------------------------------------------------------------------------------------------------
// The shared vectors

describe('flows engine: vectors', () => {
    it('has the 34 cases of the contract', () => {
        expect(VECTORS.cases).toHaveLength(34);
    });

    it.each(VECTORS.cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
        const e = env({ start: c.clock });
        const calls: Record<string, number> = {};
        let completedScripted = 0;
        let runId = '';
        for (const [nodeId, script] of Object.entries(c.script ?? {})) {
            e.executors[nodeId] = async (ctx) => {
                const n = calls[nodeId] ?? 0;
                calls[nodeId] = n + 1;
                const entry = script[Math.min(n, script.length - 1)];
                if (entry.hang) return hang()(ctx);
                if (entry.error) throw new FlowStepError(entry.error.code, entry.error.message);
                completedScripted++;
                if (c.cancelAfterSteps !== undefined && completedScripted === c.cancelAfterSteps) await e.raw.requestCancel(runId);
                return { port: 'out', output: entry.output };
            };
        }
        const flow = await e.addFlow(c.definition);
        const run = await e.addRun(flow, { trigger: c.trigger, input: (c.trigger as { input?: unknown }).input ?? {} });
        runId = run.id;
        const done = await e.runToEnd(run.id);
        const want = c.expect;
        expect(done.status).toBe(want.status);
        if (want.error) expect(done.error).toMatchObject(want.error);
        if ('output' in want) expect(done.output).toEqual(want.output);
        if ('vars' in want) expect(done.state.vars).toEqual(want.vars);
        const rows = (await e.raw.listSteps(run.id, { page: 1, size: 100, skip: 0 })).items;
        expect(rows.map((r) => ({ nodeId: r.nodeId, status: r.status, attempt: r.attempt, port: r.port }))).toEqual(want.steps.map((s) => ({ nodeId: s.nodeId, status: s.status, attempt: s.attempt, port: s.port ?? null })));
        expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
    });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('flows engine: durability', () => {
    it('a run keeps the version it started with after a newer publish', async () => {
        const e = env();
        const v1 = chain([['s', 'control.set', { values: { v: 1 } }]]);
        const flow = await e.addFlow(v1);
        const run = await e.addRun(flow);
        const v2 = chain([['s', 'control.set', { values: { v: 2 } }]]);
        await e.raw.insertVersion({ flowId: flow.id, version: 2, definition: v2, note: null, publishedAt: '2026-12-24T10:00:00.000Z', publishedBy: null });
        await e.raw.setFlowState(flow.id, { publishedVersion: 2 }, { updatedAt: '2026-12-24T10:00:01.000Z' });
        const later = await e.addRun(flow, { flowVersion: 2 });
        expect((await e.runToEnd(run.id)).state.vars).toEqual({ v: 1 });
        expect((await e.runToEnd(later.id)).state.vars).toEqual({ v: 2 });
    });

    it('a draft run executes its copy of the draft and its graph is dropped when it ends', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['s', 'control.set', { values: { v: 'published' } }]]));
        const draft = chain([['s', 'control.set', { values: { v: 'draft' } }]]);
        const run = await e.addRun(flow, { flowVersion: 0, draftDefinition: draft });
        expect((await e.runToEnd(run.id)).state.vars).toEqual({ v: 'draft' });
        expect(e.compiled.peek(`draft:${run.id}`)).toBeUndefined();
        expect(e.compiled.size).toBe(0);
    });

    it('resumes a run whose lease expired and passes the same idempotency key', async () => {
        const e = env();
        const keys: string[] = [];
        let first = true;
        e.executors.a = async (ctx) => {
            keys.push(ctx.idempotencyKey);
            if (first) {
                first = false;
                return new Promise(() => undefined); // the instance "crashes" here
            }
            return { port: 'out', output: { text: 'ok' } };
        };
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'echo' }], ['done', 'control.end']], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow);
        const [claimed] = await e.raw.claimRuns(e.time.now().toISOString(), 5, { token: 'dead', leaseUntil: new Date(e.time.ms + 60_000).toISOString() }, () => 10);
        const ctrl = new AbortController();
        const crashed = e.engine.advance(claimed, 'dead', ctrl.signal);
        await flush();
        expect((await e.raw.getRun(run.id))?.status).toBe('running');
        e.time.ms += 61_000;
        const done = await e.runToEnd(run.id);
        expect(done.status).toBe('completed');
        expect(keys).toEqual([`${run.id}:a:1`, `${run.id}:a:1`]);
        ctrl.abort();
        await crashed;
        expect((await e.raw.listSteps(run.id, { page: 1, size: 50, skip: 0 })).items.map((r) => [r.nodeId, r.status])).toEqual([['a', 'completed'], ['done', 'completed']]);
    });

    it('a wait due while the worker was stopped resumes on the next tick', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['w', 'control.wait', { duration: '5m' }], ['done', 'control.end', { output: '{{ steps.w.output.resumedAt }}' }]]));
        const run = await e.addRun(flow);
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        const waiting = (await e.raw.getRun(run.id))!;
        expect(waiting).toMatchObject({ status: 'waiting', wakeAt: '2026-12-24T10:05:00.000Z', claimToken: null, leaseUntil: null });
        e.time.ms += 3600_000;
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        expect(await e.raw.getRun(run.id)).toMatchObject({ status: 'completed', output: '2026-12-24T11:00:00.000Z' });
    });

    it('cancel stops before the next step and writes no row for it', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'x' }], ['b', 'action.command', { command: 'y' }]], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow);
        e.executors.a = async () => {
            await e.raw.requestCancel(run.id);
            return { port: 'out', output: {} };
        };
        e.executors.b = cmd();
        const done = await e.runToEnd(run.id);
        expect(done.status).toBe('cancelled');
        expect((await e.raw.listSteps(run.id, { page: 1, size: 50, skip: 0 })).items.map((r) => r.nodeId)).toEqual(['a']);
        expect(e.events.map((x) => x.type)).toEqual(['flow:run-started', 'flow:run-cancelled']);
    });

    it('a run cancelled while queued ends cancelled without a row', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['s', 'control.set', { values: { a: 1 } }]]));
        const run = await e.addRun(flow);
        await e.raw.requestCancel(run.id);
        const done = await e.runToEnd(run.id);
        expect(done.status).toBe('cancelled');
        expect((await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).total).toBe(0);
    });

    it('a run that was active past maxRunSeconds ends timed_out and is announced as failed', async () => {
        const e = env({ maxRunSeconds: 100 });
        e.executors.slow = async () => {
            e.time.ms += 200_000;
            return { port: 'out', output: {} };
        };
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'x' }], ['s', 'control.set', { values: { a: 1 } }]], { permissions: ['commands:execute'] }));
        e.executors.a = e.executors.slow;
        const run = await e.addRun(flow);
        const done = await e.runToEnd(run.id);
        expect(done).toMatchObject({ status: 'timed_out', error: { code: 'run_timeout', message: 'the run was active for more than 100 seconds' } });
        expect(e.events.at(-1)).toMatchObject({ type: 'flow:run-failed', data: { status: 'timed_out', error: { code: 'run_timeout' } } });
    });

    it('a wait does not use up maxRunSeconds: a run that waited 3 days with a 1 day limit completes', async () => {
        const e = env({ maxRunSeconds: 86_400 });
        const flow = await e.addFlow(chain([['w', 'control.wait', { duration: '3d' }], ['s', 'control.set', { values: { a: 1 } }]]));
        const done = await e.runToEnd((await e.addRun(flow)).id);
        expect(done.status).toBe('completed');
        expect(Date.parse(done.completedAt!) - Date.parse(done.startedAt!)).toBeGreaterThanOrEqual(3 * 86_400_000);
    });

    it('maxRunSeconds counts the active time across claims: 70 s, a wait, then 50 s with a limit of 100 s ends timed_out; with 70 s and 20 s it completes', async () => {
        const make = async (second: number) => {
            const e = env({ maxRunSeconds: 100 });
            e.executors.a = async () => (e.time.ms += 70_000, { port: 'out', output: {} });
            e.executors.b = async () => (e.time.ms += second * 1000, { port: 'out', output: {} });
            const flow = await e.addFlow(chain([['a', 'action.command', { command: 'x' }], ['w', 'control.wait', { duration: '1h' }], ['b', 'action.command', { command: 'y' }], ['c', 'control.set', { values: { done: true } }]], { permissions: ['commands:execute'] }));
            return e.runToEnd((await e.addRun(flow)).id);
        };
        expect(await make(50)).toMatchObject({ status: 'timed_out', error: { code: 'run_timeout', message: 'the run was active for more than 100 seconds' } });
        expect((await make(20)).status).toBe('completed');
    });

    it('maxRunDays bounds the whole life, waits included: a run alive 31 days ends timed_out', async () => {
        const e = env({ maxRunDays: 30 });
        const flow = await e.addFlow(chain([['w1', 'control.wait', { duration: '16d' }], ['w2', 'control.wait', { duration: '16d' }], ['s', 'control.set', { values: { a: 1 } }]]));
        const done = await e.runToEnd((await e.addRun(flow)).id);
        expect(done).toMatchObject({ status: 'timed_out', error: { code: 'run_timeout', message: 'the run is older than 30 days' } });
        const ok = env({ maxRunDays: 30 });
        const fine = await ok.addFlow(chain([['w1', 'control.wait', { duration: '14d' }], ['w2', 'control.wait', { duration: '14d' }], ['s', 'control.set', { values: { a: 1 } }]]));
        expect((await ok.runToEnd((await ok.addRun(fine)).id)).status).toBe('completed');
    });

    it('an inline step a plugin added has the step timeout and the abort signal like any other', async () => {
        const e = env({
            register: (r) =>
                r.register({ type: 'demo.hang', title: 'Hang', group: 'demo', ports: ['out'], configSchema: { type: 'object' }, inline: true, execute: (ctx) => new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('aborted')))) }, 'demo'),
        });
        const def = chain([['h', 'demo.hang', {}], ['s', 'control.set', { values: { a: 1 } }]]);
        def.nodes[1].policy = { timeout: '5s' };
        const flow = await e.addFlow(def);
        const done = await e.runToEnd((await e.addRun(flow)).id);
        expect(done).toMatchObject({ status: 'failed', error: { code: 'step_timeout', nodeId: 'h' } });
    });

    it('what the end of a run owes others (tasks, children, parent) is done before the final save and repeated when a crash interrupted it', async () => {
        const seen: Array<{ saved: string; status: string }> = [];
        let fail = true;
        // eslint-disable-next-line prefer-const
        let e: ReturnType<typeof env>;
        e = env({
            onRunEnd: async (run) => {
                seen.push({ saved: ((await e.raw.getRun(run.id))!).status, status: run.status });
                if (fail) throw new Error('the database went away');
            },
        });
        const def = chain([['s', 'control.set', { values: { a: 1 } }]]);
        // the end is owed to a parent: the run was started by a flow
        const flow = await e.addFlow(def);
        const run = await e.addRun(flow, { trigger: { kind: 'flow', parent: { runId: 'p', nodeId: 'n', visit: 1 }, wait: true } });
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        // the first end failed before the final save: the run is still running, claimed, and nothing was told as final
        expect(((await e.raw.getRun(run.id))!).status).toBe('running');
        expect(seen).toEqual([{ saved: 'running', status: 'completed' }]);
        fail = false;
        e.time.ms += 120_000;
        const done = await e.runToEnd(run.id);
        expect(done.status).toBe('completed');
        expect(seen).toEqual([{ saved: 'running', status: 'completed' }, { saved: 'running', status: 'completed' }]);
    });

    it('a step waiting for its next attempt is closed with its run: cancelled for a cancel, timed_out for a limit', async () => {
        const e = env({ maxRunDays: 30 });
        e.executors.a = async () => {
            throw new FlowStepError('http_status', 'no');
        };
        const def = chain([['a', 'action.command', { command: 'x' }], ['s', 'control.set', { values: { a: 1 } }]], { permissions: ['commands:execute'] });
        def.nodes[1].policy = { retries: 2, retryDelay: '10m' };
        const flow = await e.addFlow(def);
        const run = await e.addRun(flow);
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        expect(((await e.raw.getRun(run.id))!).status).toBe('waiting');
        expect((await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items.map((r) => r.status)).toEqual(['waiting']);
        await e.raw.requestCancel(run.id);
        const done = await e.runToEnd(run.id);
        expect(done.status).toBe('cancelled');
        expect((await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items.map((r) => r.status)).toEqual(['cancelled']);
    });

    it('maxRunDays bounds a signal wait with no deadline: the run ends timed_out when the days are up, and closes its waiting row', async () => {
        const e = env({
            maxRunDays: 30,
            register: (r) => r.register({ type: 'demo.ask', title: 'Ask', group: 'demo', ports: ['out', 'timeout'], configSchema: { type: 'object' } }, 'demo'),
            executors: { ask: async () => ({ wait: { signal: true } }) },
        });
        const flow = await e.addFlow(chain([['ask', 'demo.ask', {}], ['s', 'control.set', { values: { a: 1 } }]]));
        const run = await e.addRun(flow);
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        const parked = (await e.raw.getRun(run.id))!;
        // Parked until the signal, but never past the days the run may live
        expect(parked.status).toBe('waiting');
        expect(parked.wakeAt).toBe(new Date(Date.parse(parked.startedAt!) + 30 * 86_400_000 + 1).toISOString());
        const done = await e.runToEnd(run.id);
        expect(done).toMatchObject({ status: 'timed_out', error: { code: 'run_timeout', message: 'the run is older than 30 days' } });
        expect(Date.parse(done.completedAt!) - Date.parse(done.startedAt!)).toBeLessThan(31 * 86_400_000);
        expect((await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items.map((r) => r.status)).toEqual(['timed_out']);
    });

    it('run.error is the failure that led to an error branch and stays the last failure of the run', async () => {
        const e = env();
        e.executors.a = async () => {
            throw new FlowStepError('http_status', 'the server said 500');
        };
        const def: FlowDefinition = {
            schema: 1,
            nodes: [
                { id: 'trigger', type: 'trigger.manual', config: {} },
                { id: 'before', type: 'control.set', config: { values: { seen: '{{ run.error }}' } } },
                { id: 'a', type: 'action.command', config: { command: 'x' } },
                { id: 'alert', type: 'control.set', config: { values: { says: '{{ run.error.step }}: {{ run.error.code }}: {{ run.error.message }}' } } },
                { id: 'done', type: 'control.end', config: { output: { says: '{{ vars.says }}', later: '{{ run.error.step }}' } } },
            ],
            edges: [
                { id: 'e1', from: 'trigger', to: 'before', port: 'out' },
                { id: 'e2', from: 'before', to: 'a', port: 'out' },
                { id: 'e3', from: 'a', to: 'alert', port: 'error' },
                { id: 'e4', from: 'alert', to: 'done', port: 'out' },
            ],
            permissions: ['commands:execute'],
        } as FlowDefinition;
        const done = await e.runToEnd((await e.addRun(await e.addFlow(def))).id);
        expect(done.status).toBe('completed');
        expect(done.output).toEqual({ says: 'a: http_status: the server said 500', later: 'a' });
    });

    it('step_limit fails a loop at maxRunSteps (default 10,000)', async () => {
        const e = env({ maxRunSteps: 1000 });
        const def: FlowDefinition = {
            schema: 1,
            variables: { n: 0 },
            nodes: [
                { id: 'trigger', type: 'trigger.manual', config: {} },
                { id: 'a', type: 'control.set', config: { values: { n: '{{ vars.n + 1 }}' } } },
                { id: 'b', type: 'control.set', config: { values: { m: 1 } } },
            ],
            edges: [
                { id: 'e1', from: 'trigger', to: 'a', port: 'out' },
                { id: 'e2', from: 'a', to: 'b', port: 'out' },
                { id: 'e3', from: 'b', to: 'a', port: 'out' },
            ],
        };
        const flow = await e.addFlow(def);
        const run = await e.addRun(flow);
        const done = await e.runToEnd(run.id);
        expect(done).toMatchObject({ status: 'failed', error: { code: 'step_limit' }, state: { stepCount: 1000 } });
        expect((await e.raw.listSteps(run.id, { page: 1, size: 1, skip: 0 })).total).toBe(1000);
        expect(done.error!.message).toBe('a run may enter at most 1000 steps');
    });

    it('inline steps buffered before a crash are written again on resume without duplicating rows', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['s1', 'control.set', { values: { a: 1 } }], ['s2', 'control.set', { values: { b: 2 } }], ['c', 'action.command', { command: 'x' }], ['done', 'control.end']], { permissions: ['commands:execute'] }));
        e.executors.c = cmd();
        const run = await e.addRun(flow);
        // The first checkpoint (before c) fails: s1 and s2 only existed in memory
        const real = e.raw.saveRun.bind(e.raw);
        let failures = 1;
        e.raw.saveRun = async (...args) => {
            if (failures-- > 0) throw new Error('database went away');
            return real(...args);
        };
        const [claimed] = await e.raw.claimRuns(e.time.now().toISOString(), 5, { token: 't1', leaseUntil: new Date(e.time.ms + 60_000).toISOString() }, () => 10);
        await expect(e.engine.advance(claimed, 't1', new AbortController().signal)).rejects.toThrow('database went away');
        expect((await e.raw.getRun(run.id))?.state.stepCount).toBe(0);
        expect((await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).total).toBe(0);
        e.time.ms += 61_000;
        const done = await e.runToEnd(run.id);
        expect(done.status).toBe('completed');
        const rows = (await e.raw.listSteps(run.id, { page: 1, size: 50, skip: 0 })).items;
        expect(rows.map((r) => [r.seq, r.nodeId, r.status])).toEqual([[1, 's1', 'completed'], [2, 's2', 'completed'], [3, 'c', 'completed'], [4, 'done', 'completed']]);
    });

    it('a step interrupted after its running row was saved is run again on the same row', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['s', 'control.set', { values: { a: 1 } }], ['c', 'action.command', { command: 'x' }], ['done', 'control.end']], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow);
        let calls = 0;
        e.executors.c = async (ctx) => {
            calls++;
            if (calls === 1) {
                // The server stops while the step runs
                e.worker.drain();
                return hang()(ctx);
            }
            return { port: 'out', output: { text: 'ok' } };
        };
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        expect(await e.raw.getRun(run.id)).toMatchObject({ status: 'running', claimToken: null, leaseUntil: null });
        expect((await e.raw.listSteps(run.id, { page: 1, size: 9, skip: 0 })).items.map((r) => [r.nodeId, r.status])).toEqual([['s', 'completed'], ['c', 'running']]);
        const fresh = env({ store: e.raw, executors: { c: e.executors.c }, start: e.time.now().toISOString() });
        const done = await fresh.runToEnd(run.id);
        expect(done.status).toBe('completed');
        expect(calls).toBe(2);
        expect((await e.raw.listSteps(run.id, { page: 1, size: 9, skip: 0 })).items.map((r) => [r.seq, r.nodeId, r.status, r.attempt])).toEqual([[1, 's', 'completed', 1], [2, 'c', 'completed', 1], [3, 'done', 'completed', 1]]);
    });
});

describe('flows engine: checkpoints and counted calls', () => {
    it('a run of trigger, if, set, command, end makes three transactions', async () => {
        const e = env();
        const def: FlowDefinition = {
            schema: 1,
            nodes: [
                { id: 'trigger', type: 'trigger.manual', config: {} },
                { id: 'check', type: 'control.if', config: { condition: 'true' } },
                { id: 'set', type: 'control.set', config: { values: { a: 1 } } },
                { id: 'run', type: 'action.command', config: { command: 'echo hi' } },
                { id: 'end', type: 'control.end', config: {} },
            ],
            edges: [
                { id: 'e1', from: 'trigger', to: 'check', port: 'out' },
                { id: 'e2', from: 'check', to: 'set', port: 'true' },
                { id: 'e3', from: 'set', to: 'run', port: 'out' },
                { id: 'e4', from: 'run', to: 'end', port: 'out' },
            ],
            permissions: ['commands:execute'],
        };
        e.executors.run = cmd();
        const flow = await e.addFlow(def);
        const run = await e.addRun(flow);
        e.calls.length = 0;
        const done = await e.runToEnd(run.id);
        expect(done.status).toBe('completed');
        expect(e.calls.filter((c) => c === 'saveRun')).toHaveLength(3);
        expect((await e.raw.listSteps(run.id, { page: 1, size: 9, skip: 0 })).items.map((r) => [r.nodeId, r.status])).toEqual([['check', 'completed'], ['set', 'completed'], ['run', 'completed'], ['end', 'completed']]);
    });

    it('a run of only pure steps is one transaction', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['a', 'control.set', { values: { a: 1 } }], ['b', 'control.set', { values: { b: 2 } }], ['done', 'control.end']]));
        const run = await e.addRun(flow);
        e.calls.length = 0;
        await e.runToEnd(run.id);
        expect(e.calls.filter((c) => c === 'saveRun')).toHaveLength(1);
    });

    it('a step type declared inline runs in memory like the control steps', async () => {
        const e = env({
            register: (r) => r.register({ type: 'demo.pure', title: 'Pure', group: 'demo', ports: ['out'], configSchema: { type: 'object' }, inline: true, execute: async () => ({ port: 'out', output: { pure: true } }) }, 'demo'),
        });
        const flow = await e.addFlow(chain([['p', 'demo.pure'], ['done', 'control.end']]));
        const run = await e.addRun(flow);
        e.calls.length = 0;
        const done = await e.runToEnd(run.id);
        expect(done.state.steps.p).toEqual({ output: { pure: true } });
        expect(e.calls.filter((c) => c === 'saveRun')).toHaveLength(1);
    });

    it('a claim tick with nothing due makes one claim call and nothing else', async () => {
        const e = env();
        e.calls.length = 0;
        expect(await e.worker.tick()).toBe(0);
        expect(e.calls).toEqual(['claimRuns']);
    });

    it('a compiled version is parsed once for 100 runs', async () => {
        const e = env({ maxParallelRuns: 100 });
        const flow = await e.addFlow(chain([['s', 'control.set', { values: { a: '{{ trigger.input.n * 2 }}' } }], ['done', 'control.end', { output: '{{ vars.a }}' }]], { limits: { maxConcurrentRuns: 100 } }));
        const runs: FlowRunRecord[] = [];
        for (let i = 0; i < 100; i++) runs.push(await e.addRun(flow, { trigger: { kind: 'manual', input: { n: i }, data: { n: i } } }));
        for (let i = 0; i < 40 && (await e.worker.tick()) >= 0; i++) {
            await e.time.drive(e.worker.settle());
            if ((await e.raw.listRuns({ status: ['queued', 'running'], paging: { page: 1, size: 1, skip: 0 } })).total === 0) break;
        }
        expect(e.compiled.compiles).toBe(1);
        expect((await e.raw.getRun(runs[7].id))?.output).toBe(14);
        expect((await e.raw.listRuns({ status: 'completed', paging: { page: 1, size: 1, skip: 0 } })).total).toBe(100);
    });
});

describe('flows engine: timing, retries and leases', () => {
    it('retry delays: fixed d, linear d x attempt, exponential d x 2^(attempt-1), at most one hour', () => {
        expect([1, 2, 3].map((a) => retryDelayMs('fixed', 30_000, a))).toEqual([30_000, 30_000, 30_000]);
        expect([1, 2, 3].map((a) => retryDelayMs('linear', 10_000, a))).toEqual([10_000, 20_000, 30_000]);
        expect([1, 2, 3, 4].map((a) => retryDelayMs('exponential', 10_000, a))).toEqual([10_000, 20_000, 40_000, 80_000]);
        expect(retryDelayMs('exponential', 3_600_000, 3)).toBe(3_600_000);
        expect(retryDelayMs('linear', 1_800_000, 3)).toBe(3_600_000);
    });

    it.each([
        ['fixed', undefined, [30_000, 30_000, 30_000]],
        ['linear', '10s', [10_000, 20_000, 30_000]],
        ['exponential', '10s', [10_000, 20_000, 40_000]],
        ['exponential', '1h', [3_600_000, 3_600_000, 3_600_000]],
    ] as const)('the %s strategy with delay %s waits %j between attempts (asserted through wakeAt)', async (strategy, delay, expected) => {
        const e = env();
        const wakes: number[] = [];
        e.executors.a = async () => {
            throw new FlowStepError('command_failed', 'nope');
        };
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'] }));
        flow.draft.nodes[1].policy = { retries: 3, retryStrategy: strategy, ...(delay ? { retryDelay: delay } : {}) };
        await e.raw.insertVersion({ flowId: flow.id, version: 2, definition: flow.draft, note: null, publishedAt: e.time.now().toISOString(), publishedBy: null });
        const run = await e.addRun(flow, { flowVersion: 2 });
        for (let i = 0; i < 4; i++) {
            await e.worker.tick();
            await e.time.drive(e.worker.settle());
            const current = (await e.raw.getRun(run.id))!;
            if (current.status !== 'waiting') break;
            wakes.push(Date.parse(current.wakeAt!) - e.time.ms);
            const row = (await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items[0];
            expect(row).toMatchObject({ status: 'waiting', attempt: i + 1 });
            e.time.ms = Date.parse(current.wakeAt!);
        }
        expect(wakes).toEqual([...expected]);
        const done = (await e.raw.getRun(run.id))!;
        expect(done).toMatchObject({ status: 'failed', error: { code: 'command_failed', nodeId: 'a' } });
        expect((await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items).toHaveLength(1);
        expect((await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items[0]).toMatchObject({ status: 'failed', attempt: 4 });
    });

    it('a step that outlives its timeout gets the abort signal and fails with step_timeout', async () => {
        const e = env();
        let signal: AbortSignal | undefined;
        e.executors.a = (ctx) => {
            signal = ctx.signal;
            return hang()(ctx);
        };
        const def = chain([['a', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'] });
        def.nodes[1].policy = { timeout: '5s' };
        const flow = await e.addFlow(def);
        const run = await e.addRun(flow);
        const done = await e.runToEnd(run.id);
        expect(signal?.aborted).toBe(true);
        expect(done).toMatchObject({ status: 'failed', error: { code: 'step_timeout', nodeId: 'a' } });
    });

    it('the lease is renewed every 20 seconds while a long step runs, and the timers are cleared afterwards', async () => {
        const e = env();
        let release!: () => void;
        e.executors.a = () => new Promise((resolve) => (release = () => resolve({ port: 'out', output: {} })));
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow);
        await e.worker.tick();
        await flush();
        await flush();
        expect(e.calls.filter((c) => c === 'renewLease')).toHaveLength(0);
        const startedAt = e.time.ms;
        // The cancel look-out (every 2 seconds) ticks in between: fire timers until the lease was renewed twice
        for (let i = 0; i < 100 && e.calls.filter((c) => c === 'renewLease').length < 2; i++) {
            e.time.fireNext();
            await flush();
        }
        await flush();
        expect(e.calls.filter((c) => c === 'renewLease')).toHaveLength(2);
        expect((await e.raw.getRun(run.id))?.leaseUntil).toBe(new Date(startedAt + 40_000 + 60_000).toISOString());
        release();
        await e.time.drive(e.worker.settle());
        expect((await e.raw.getRun(run.id))?.status).toBe('completed');
        expect(e.time.pending).toBe(0);
    });

    it('a lost claim stops without writing: the next step does not run and nothing is saved', async () => {
        const e = env();
        const ran: string[] = [];
        e.executors.a = async () => {
            ran.push('a');
            // Another instance took the run over
            await e.raw.releaseClaim(run.id, (await e.raw.getRun(run.id))!.claimToken!);
            return { port: 'out', output: { text: 'a' } };
        };
        e.executors.b = async () => {
            ran.push('b');
            return { port: 'out', output: {} };
        };
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'x' }], ['b', 'action.command', { command: 'y' }]], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow);
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        expect(ran).toEqual(['a']);
        const after = (await e.raw.getRun(run.id))!;
        expect(after.status).toBe('running');
        expect(after.state.steps.a).toBeUndefined();
        expect((await e.raw.listSteps(run.id, { page: 1, size: 9, skip: 0 })).items.map((r) => [r.nodeId, r.status])).toEqual([['a', 'running']]);
        expect(e.events.map((x) => x.type)).toEqual(['flow:run-started']);
    });

    it('two workers on one store never advance the same run at once', async () => {
        const raw = new MemoryFlowsStore();
        const a = env({ store: raw, maxParallelRuns: 7 });
        const b = env({ store: raw, maxParallelRuns: 7 });
        const active = new Set<string>();
        const seen: Record<string, number> = {};
        let overlap = 0;
        const make = (): FlowStepExecutor => async (ctx) => {
            if (active.has(ctx.runId)) overlap++;
            active.add(ctx.runId);
            seen[ctx.runId] = (seen[ctx.runId] ?? 0) + 1;
            await flush();
            active.delete(ctx.runId);
            return { port: 'out', output: {} };
        };
        a.executors.c = make();
        b.executors.c = make();
        const flow = await a.addFlow(chain([['c', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'], limits: { maxConcurrentRuns: 100 } }));
        const runs: FlowRunRecord[] = [];
        for (let i = 0; i < 40; i++) runs.push(await a.addRun(flow));
        for (let i = 0; i < 20; i++) {
            await Promise.all([a.worker.tick(), b.worker.tick()]);
            await Promise.all([a.time.drive(a.worker.settle()), b.time.drive(b.worker.settle())]);
        }
        expect(overlap).toBe(0);
        expect(Object.keys(seen)).toHaveLength(40);
        expect(Object.values(seen).every((n) => n === 1)).toBe(true);
        expect((await raw.listRuns({ status: 'completed', paging: { page: 1, size: 1, skip: 0 } })).total).toBe(40);
    });

    it('maxParallelRuns bounds the runs advanced at once', async () => {
        const e = env({ maxParallelRuns: 3 });
        let now = 0;
        let peak = 0;
        e.executors.c = async () => {
            peak = Math.max(peak, ++now);
            for (let i = 0; i < 3; i++) await flush();
            now--;
            return { port: 'out', output: {} };
        };
        const flow = await e.addFlow(chain([['c', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'], limits: { maxConcurrentRuns: 100 } }));
        for (let i = 0; i < 12; i++) await e.addRun(flow);
        for (let i = 0; i < 60; i++) {
            await e.worker.tick();
            expect(e.worker.running).toBeLessThanOrEqual(3);
            await flush();
        }
        await e.time.drive(e.worker.settle());
        expect(peak).toBe(3);
        expect((await e.raw.listRuns({ status: 'completed', paging: { page: 1, size: 1, skip: 0 } })).total).toBe(12);
    });

    it('the limits of a flow bound its concurrent runs, each tick claims only the free slots', async () => {
        const e = env();
        e.executors.c = hang();
        const flow = await e.addFlow(chain([['c', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'], limits: { maxConcurrentRuns: 2 } }));
        for (let i = 0; i < 5; i++) await e.addRun(flow);
        // The first claim does not know the limit yet (nothing compiled), the next ones do
        expect(await e.worker.tick()).toBe(5);
        await flush();
        await e.worker.drain();
        expect(e.compiled.maxConcurrentRuns(flow.id)).toBe(2);
    });

    it('drain aborts running steps, releases the claims and leaves no timer', async () => {
        const e = env();
        let aborted = false;
        e.executors.c = (ctx) => {
            ctx.signal.addEventListener('abort', () => (aborted = true));
            return hang()(ctx);
        };
        const flow = await e.addFlow(chain([['c', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow);
        e.worker.start();
        await e.worker.tick();
        await flush();
        expect((await e.raw.getRun(run.id))?.claimToken).not.toBeNull();
        await e.worker.drain();
        expect(aborted).toBe(true);
        expect(await e.raw.getRun(run.id)).toMatchObject({ status: 'running', claimToken: null, leaseUntil: null });
        expect(e.time.pending).toBe(0);
        expect(await e.worker.tick()).toBe(0);
    });

    it('start polls every workerIntervalMs and wake looks at once', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['s', 'control.set', { values: { a: 1 } }]]));
        const run = await e.addRun(flow);
        e.worker.start();
        e.worker.wake();
        e.time.fireNext(); // the wake-up (0 ms)
        await e.time.drive(e.worker.settle());
        await flush();
        expect((await e.raw.getRun(run.id))?.status).toBe('completed');
        await e.worker.drain();
        expect(e.time.pending).toBe(0);
    });

    it('a run queued by the service wakes the worker', async () => {
        const e = env();
        const service = new FlowsService({ store: e.raw, registry: e.registry, eventBus: { publish: async () => undefined, subscribe: () => () => undefined }, permissions: { has: () => true }, clock: e.time.now, onRunQueued: () => e.worker.wake() });
        const created = await service.create(SYSTEM_CALLER, { name: 'hello', definition: chain([['s', 'control.set', { values: { a: 1 } }], ['done', 'control.end', { output: 'ok' }]]) });
        await service.publish(SYSTEM_CALLER, created.id);
        e.worker.start();
        const { runId } = await service.startRun('hello', {}, SYSTEM_CALLER);
        expect((await e.raw.getRun(runId))?.status).toBe('queued');
        e.time.fireNext();
        await e.time.drive(e.worker.settle());
        await flush();
        expect(await e.raw.getRun(runId)).toMatchObject({ status: 'completed', output: 'ok' });
        await e.worker.drain();
    });

    it('a wait due within the interval wakes the worker without waiting for the poll', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['w', 'control.wait', { duration: '1s' }], ['done', 'control.end', { output: 'x' }]]));
        const run = await e.addRun(flow);
        e.worker.start();
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        expect((await e.raw.getRun(run.id))?.status).toBe('waiting');
        // The engine scheduled a wake-up at the due time (1 s), before the 2 s poll
        e.time.fireNext();
        await flush();
        await e.time.drive(e.worker.settle());
        expect((await e.raw.getRun(run.id))?.status).toBe('completed');
        await e.worker.drain();
    });
});

describe('flows engine: configs, errors and sizes', () => {
    it('a config that fails after rendering is config_error with the problem named, and the step does not run', async () => {
        const e = env();
        let ran = false;
        e.executors.a = async () => ((ran = true), { port: 'out' as const, output: {} });
        const flow = await e.addFlow(chain([['a', 'action.command', { command: '{{ vars.missing }}' }]], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow);
        const done = await e.runToEnd(run.id);
        expect(ran).toBe(false);
        expect(done.error).toMatchObject({ code: 'config_error', nodeId: 'a' });
        expect(done.error?.message).toContain('command');
    });

    it('a step type without an executor, or gone, fails with step_unavailable', async () => {
        const e = env({ register: (r) => r.register({ type: 'demo.noexec', title: 'N', group: 'demo', ports: ['out'], configSchema: { type: 'object' } }, 'demo') });
        const flow = await e.addFlow(chain([['n', 'demo.noexec']]));
        const done = await e.runToEnd((await e.addRun(flow)).id);
        expect(done.error).toMatchObject({ code: 'step_unavailable', nodeId: 'n' });
        const gone = await e.addFlow(chain([['x', 'nope.missing']]));
        expect((await e.runToEnd((await e.addRun(gone)).id)).error).toMatchObject({ code: 'step_unavailable', nodeId: 'x' });
    });

    it('a thrown plain error is step_error, a FlowStepError keeps its code', async () => {
        const e = env();
        e.executors.a = async () => {
            throw new Error('kaput');
        };
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'] }));
        expect((await e.runToEnd((await e.addRun(flow)).id)).error).toMatchObject({ code: 'step_error', message: 'kaput', nodeId: 'a' });
    });

    it('control.wait: a time in the past resumes at once, a time over 30 days or a bad time is config_error, both or neither of duration and until too', async () => {
        const e = env({ maxRunSeconds: 100 * 86_400 });
        const check = async (config: Record<string, unknown>) => {
            const flow = await e.addFlow(chain([['w', 'control.wait', config], ['done', 'control.end', { output: '{{ steps.w.output.resumedAt }}' }]]));
            return e.runToEnd((await e.addRun(flow)).id);
        };
        expect(await check({ until: '2020-01-01T00:00:00Z' })).toMatchObject({ status: 'completed', output: '2026-12-24T10:00:00.000Z' });
        expect(await check({ duration: '31d' })).toMatchObject({ status: 'failed', error: { code: 'config_error' } });
        expect(await check({ until: 'not a time' })).toMatchObject({ status: 'failed', error: { code: 'config_error' } });
        expect(await check({ duration: '1m', until: '2030-01-01T00:00:00Z' })).toMatchObject({ status: 'failed', error: { code: 'config_error' } });
        expect(await check({})).toMatchObject({ status: 'failed', error: { code: 'config_error' } });
        expect(await check({ duration: '30d' })).toMatchObject({ status: 'completed' });
    });

    it('step input and output over 256 KB are truncated with truncated: true, the full output feeds the state', async () => {
        const e = env();
        const big = 'x'.repeat(300_000);
        e.executors.a = async () => ({ port: 'out', output: { text: big } });
        const flow = await e.addFlow(chain([['a', 'action.command', { command: '{{ trigger.input.big }}' }], ['done', 'control.end', { output: '{{ len(steps.a.output.text) }}' }]], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow, { trigger: { kind: 'manual', input: { big }, data: { big } } });
        const done = await e.runToEnd(run.id);
        expect(done.output).toBe(300_000);
        const [row] = (await e.raw.listSteps(run.id, { page: 1, size: 1, skip: 0 })).items;
        expect(row.output).toMatchObject({ truncated: true });
        expect(row.input).toMatchObject({ truncated: true });
        expect(String((row.output as { preview: string }).preview)).toHaveLength(4096);
        expect(done.state.steps.a.output).toEqual({ text: big });
    });

    it('an output over 1 MB fails the step with step_error', async () => {
        const e = env();
        e.executors.a = async () => ({ port: 'out', output: { text: 'x'.repeat(1_100_000) } });
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'] }));
        expect((await e.runToEnd((await e.addRun(flow)).id)).error).toMatchObject({ code: 'step_error', nodeId: 'a' });
    });

    it('a state over 4 MB fails the run with state_too_large', async () => {
        const e = env();
        const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
        for (const id of ids) e.executors[id] = async () => ({ port: 'out', output: { text: 'y'.repeat(900_000) } });
        const flow = await e.addFlow(chain(ids.map((id) => [id, 'action.command', { command: 'x' }] as [string, string, Record<string, unknown>]), { permissions: ['commands:execute'] }));
        const done = await e.runToEnd((await e.addRun(flow)).id);
        expect(done).toMatchObject({ status: 'failed', error: { code: 'state_too_large' } });
    });

    it('control.if cannot read secrets: validation says secret_not_allowed, and the root is absent when the condition is rendered', async () => {
        const e = env({ secrets: { TOKEN: 'xyz12' } });
        const definition: FlowDefinition = {
            schema: 1,
            nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'c', type: 'control.if', config: { condition: 'secrets.TOKEN' } }, { id: 't', type: 'control.set', config: { values: { ok: true } } }],
            edges: [{ id: 'e1', from: 'trigger', to: 'c', port: 'out' }, { id: 'e2', from: 'c', to: 't', port: 'true' }],
        };
        const issues = validateDefinition(definition, e.registry, { hasPermission: () => true });
        expect(issues.map((i) => [i.code, i.nodeId, i.field])).toEqual([['secret_not_allowed', 'c', 'condition']]);
        const flow = await e.addFlow(definition);
        const done = await e.runToEnd((await e.addRun(flow)).id);
        // the secret was never read: the condition saw null
        expect(done.state.vars).toEqual({});
        // anything but a bare reference is secret_expression, here and at run time
        const wrapped: FlowDefinition = { ...definition, nodes: definition.nodes.map((n) => (n.id === 'c' ? { ...n, config: { condition: "upper(secrets.TOKEN) == 'XYZ12'" } } : n)) };
        expect(validateDefinition(wrapped, e.registry, { hasPermission: () => true }).map((i) => i.code)).toEqual(['secret_expression']);
    });

    it('the flow that reads a secret is handed to the secrets service (its id and name), so the vault counts the use as flow:<id>', async () => {
        const seen: Array<{ name: string; flow?: { id: string; name?: string } }> = [];
        const e = env({ secretService: { get: (name, flow) => (seen.push({ name, flow }), name === 'API_KEY' ? 'sekret-value-123' : null) } });
        e.executors.a = async (ctx) => {
            expect(ctx.config.command).toBe('curl sekret-value-123');
            return { output: {} } as never;
        };
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'curl {{ secrets.API_KEY }}' }]], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow);
        await e.runToEnd(run.id);
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((s) => s.flow?.id === flow.id && s.flow?.name === flow.name)).toBe(true);
    });

    it('secrets are rendered into the config and masked as *** in step rows and run errors; a 3-character secret is not masked', async () => {
        const e = env({ secrets: { API_KEY: 'sekret-value-123', PIN: 'abc' } });
        e.executors.a = async (ctx) => {
            // The step really received the secret
            expect(ctx.config.command).toBe('curl sekret-value-123 abc');
            ctx.logger.info('using sekret-value-123');
            throw new FlowStepError('command_failed', 'denied for sekret-value-123 and abc');
        };
        const logs: string[] = [];
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'curl {{ secrets.API_KEY }} {{ secrets.PIN }}' }]], { permissions: ['commands:execute'] }));
        (e.engine as unknown as { options: { logger: unknown } }).options.logger = { debug: () => undefined, info: (m: string) => void logs.push(m), warn: () => undefined, error: () => undefined };
        const run = await e.addRun(flow);
        const done = await e.runToEnd(run.id);
        expect(done.error).toEqual({ code: 'command_failed', message: 'denied for *** and abc', nodeId: 'a' });
        const [row] = (await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items;
        expect(row.input).toEqual({ command: 'curl *** abc' });
        expect(row.error).toEqual({ code: 'command_failed', message: 'denied for *** and abc' });
        expect(logs).toEqual(['using ***']);
        expect(JSON.stringify(done.error)).not.toContain('sekret');
    });

    it('a secret in a step output is masked in the row', async () => {
        const e = env({ secrets: { API_KEY: 'sekret-value-123' } });
        e.executors.a = async (ctx) => ({ port: 'out', output: { text: `echo ${String(ctx.config.command)}` } });
        const flow = await e.addFlow(chain([['a', 'action.command', { command: '{{ secrets.API_KEY }}' }]], { permissions: ['commands:execute'] }));
        const run = await e.addRun(flow);
        await e.runToEnd(run.id);
        expect((await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items[0].output).toEqual({ text: 'echo ***' });
    });

    it('a step receives the identity of the flow with the permissions it grants, and the same context shape', async () => {
        const e = env();
        let seen: FlowStepContext | undefined;
        e.executors.a = async (ctx) => {
            seen = ctx;
            return { port: 'out', output: {} };
        };
        const flow = await e.addFlow(chain([['a', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'], variables: { k: 1 } }), 'my-flow');
        const run = await e.addRun(flow);
        await e.runToEnd(run.id);
        // `flow` lets a command or a tool the step runs act as the flow (spec 19.1)
        expect(seen?.caller).toEqual({ userId: 'flow:my-flow', userName: 'flow:my-flow', permissions: ['commands:execute'], flow: { id: expect.any(String), name: 'my-flow', runId: expect.any(String), hops: 0, correlationId: expect.any(String) } });
        expect(seen?.flow).toEqual({ id: flow.id, name: 'my-flow', version: 1 });
        expect(seen?.runId).toBe(run.id);
        expect(seen?.nodeId).toBe('a');
        expect(seen?.context.vars).toEqual({ k: 1 });
        expect(seen?.context.secrets).toBeUndefined();
    });

    it('run events carry the correlationId of the run on the envelope and the data of the contract', async () => {
        const e = env();
        e.executors.a = async () => {
            throw new FlowStepError('command_failed', 'bad');
        };
        const flow = await e.addFlow(chain([['w', 'control.wait', { duration: '1m' }], ['a', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'] }), 'evt');
        const run = await e.addRun(flow, { hops: 2 });
        await e.runToEnd(run.id);
        expect(e.events.map((x) => x.type)).toEqual(['flow:run-started', 'flow:run-waiting', 'flow:run-failed']);
        for (const event of e.events) {
            expect(event.options).toMatchObject({ correlationId: run.correlationId, hops: 2 });
            expect(event.audience).toEqual({ permission: 'flows:read' });
            expect(event.data).toMatchObject({ flowId: flow.id, name: 'evt', runId: run.id });
        }
        expect(e.events.map((x) => x.data.status)).toEqual(['running', 'waiting', 'failed']);
        expect(e.events[2].data.error).toMatchObject({ code: 'command_failed', nodeId: 'a' });
        expect(e.events[0].data.error).toBeUndefined();
    });

    it('completed and cancelled runs announce themselves', async () => {
        const e = env();
        const flow = await e.addFlow(chain([['s', 'control.set', { values: { a: 1 } }]]));
        await e.runToEnd((await e.addRun(flow)).id);
        expect(e.events.map((x) => x.type)).toEqual(['flow:run-started', 'flow:run-completed']);
    });
});

describe('flows engine: cancel, masked state, limits kept with the flow', () => {
    it('a run waiting 30 days ends cancelled on the next tick after cancel', async () => {
        const e = env({ maxRunSeconds: 100 * 86_400 });
        const flow = await e.addFlow(chain([['w', 'control.wait', { duration: '30d' }], ['s', 'control.set', { values: { a: 1 } }]]));
        const run = await e.addRun(flow);
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        expect((await e.raw.getRun(run.id))?.status).toBe('waiting');
        await e.raw.requestCancel(run.id);
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
        const done = (await e.raw.getRun(run.id))!;
        expect(done.status).toBe('cancelled');
        expect(e.time.ms).toBe(Date.parse('2026-12-24T10:00:00.000Z'));
        expect((await e.raw.listSteps(run.id, { page: 1, size: 5, skip: 0 })).items.map((r) => [r.nodeId, r.status])).toEqual([['w', 'cancelled']]);
    });

    it('a queued run behind a full flow ends cancelled without waiting for a slot', async () => {
        const e = env();
        e.executors.c = hang();
        const flow = await e.addFlow(chain([['c', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'], limits: { maxConcurrentRuns: 1 } }));
        const worker = new FlowWorker({ store: e.store, engine: e.engine, clock: e.time.now, settings: { workerIntervalMs: 2000, maxParallelRuns: 10 }, limits: () => 1, timer: e.time.timer });
        const first = await e.addRun(flow);
        const second = await e.addRun(flow);
        expect(await worker.tick()).toBe(1);
        await flush();
        expect((await e.raw.getRun(second.id))?.status).toBe('queued');
        await e.raw.requestCancel(second.id);
        expect(await worker.tick()).toBe(1);
        await flush();
        await flush();
        expect((await e.raw.getRun(second.id))?.status).toBe('cancelled');
        expect((await e.raw.getRun(first.id))?.status).toBe('running');
        await worker.drain();
    });

    it('secret values leave the saved state (vars, step outputs and errors) and the output, and later steps see ***', async () => {
        const e = env({ secrets: { API_KEY: 'sekret-value-123' } });
        e.executors.a = async (ctx) => ({ port: 'out', output: { echoed: String(ctx.config.command) } });
        const def = chain([
            ['s', 'control.set', { values: { note: 'x' } }],
            ['a', 'action.command', { command: 'use {{ secrets.API_KEY }}' }],
            ['done', 'control.end', { output: 'out {{ steps.a.output.echoed }}' }],
        ], { permissions: ['commands:execute'] });
        const flow = await e.addFlow(def);
        const run = await e.addRun(flow);
        const done = await e.runToEnd(run.id);
        const text = JSON.stringify(done);
        expect(text).not.toContain('sekret-value-123');
        expect(done.state.vars).toEqual({ note: 'x' });
        expect(done.state.steps.a).toEqual({ output: { echoed: 'use ***' } });
        expect(done.output).toBe('out use ***');
    });

    it('a failed step error with a secret in it is masked in the saved state', async () => {
        const e = env({ secrets: { API_KEY: 'sekret-value-123' } });
        e.executors.a = async () => {
            throw new FlowStepError('command_failed', 'bad sekret-value-123');
        };
        const def = chain([['a', 'action.command', { command: '{{ secrets.API_KEY }}' }], ['b', 'control.set', { values: { m: '{{ steps.a.error.message }}' } }]], { permissions: ['commands:execute'] });
        def.nodes[1].policy = { onError: 'continue' };
        const flow = await e.addFlow(def);
        const done = await e.runToEnd((await e.addRun(flow)).id);
        expect(JSON.stringify(done)).not.toContain('sekret');
        expect(done.state.steps.a).toEqual({ error: { code: 'command_failed', message: 'bad ***' } });
    });

    it('cold start: five queued runs of a never-compiled flow limited to two start only two (the limits come from the trigger columns)', async () => {
        const e = env();
        e.executors.c = hang();
        const flow = await e.addFlow(chain([['c', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'], limits: { maxConcurrentRuns: 2 } }));
        await e.raw.setFlowState(flow.id, { limits: { maxConcurrentRuns: 2, overlap: 'queue', maxQueued: 1000 } }, { updatedAt: e.time.now().toISOString() });
        const columns = new Map((await e.raw.listTriggerFlows()).map((r) => [r.id, r.limits.maxConcurrentRuns]));
        const worker = new FlowWorker({ store: e.store, engine: e.engine, clock: e.time.now, settings: { workerIntervalMs: 2000, maxParallelRuns: 10 }, limits: (id) => columns.get(id) ?? e.compiled.maxConcurrentRuns(id), timer: e.time.timer });
        expect(e.compiled.compiles).toBe(0);
        for (let i = 0; i < 5; i++) await e.addRun(flow);
        expect(await worker.tick()).toBe(2);
        await flush();
        expect(await worker.tick()).toBe(0);
        await worker.drain();
    });
});

describe('flows secrets', () => {
    it('resolves from the host (map or function), then the environment, then the service; a missing one is null', () => {
        const resolve = createSecretResolver({ host: { A: 'from-host' }, env: { QCLI_FLOW_SECRET_B: 'from-env', QCLI_FLOW_SECRET_A: 'env-a' }, service: { get: (n) => (n === 'C' ? 'from-service' : null) } });
        expect([resolve('A'), resolve('B'), resolve('C'), resolve('D')]).toEqual(['from-host', 'from-env', 'from-service', null]);
        expect(createSecretResolver({ host: (n) => (n === 'X' ? 'fn' : undefined), env: {} })('X')).toBe('fn');
        expect(createSecretResolver({ env: {}, service: (n) => `svc-${n}` })('Q')).toBe('svc-Q');
        expect(createSecretResolver({ host: {}, env: {} })('constructor')).toBeNull();
    });

    it('the masker replaces values of 4 or more characters, longest first, deep', () => {
        const masker = new SecretMasker();
        masker.add('abc');
        masker.add('pass');
        masker.add('password1');
        expect(masker.value({ a: 'my password1 and pass and abc', b: ['pass'], c: 5, d: null })).toEqual({ a: 'my *** and *** and abc', b: ['***'], c: 5, d: null });
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// Why a run waits (contract 23.1), on the memory store and on SQL

describe.each(['memory', 'sqlite'] as const)('flows engine: why a run waits (%s)', (kind) => {
    const open = (): { store: FlowsStore; close: () => void } => {
        if (kind === 'memory') return { store: new MemoryFlowsStore(), close: () => undefined };
        const db = new Database(':memory:');
        return { store: new SqlFlowsStore({ connection: sqliteConnection(db) }), close: () => db.close() };
    };

    it('a wait, a retry and an event wait say what they wait for when they park; the claim that resumes the run clears it', async () => {
        const { store, close } = open();
        try {
            const e = env({ store });
            let fails = 0;
            e.executors.flaky = async () => {
                if (fails++ === 0) throw new FlowStepError('boom', 'it broke');
                return { port: 'out', output: {} };
            };
            e.executors.ev = async (ctx) => ({ wait: { signal: true, until: new Date(ctx.now().getTime() + 3_600_000).toISOString(), note: { event: 'order:paid' } } });
            const flow = await e.addFlow({
                schema: 1,
                nodes: [
                    { id: 'trigger', type: 'trigger.manual', config: {} },
                    { id: 'flaky', type: 'action.command', config: { command: 'x' }, policy: { retries: 2, retryDelay: '1m' } },
                    { id: 'nap', type: 'control.wait', config: { duration: '10m' } },
                    { id: 'ev', type: 'control.waitForEvent', config: { event: 'order:paid', timeout: '1h' } },
                    { id: 'done', type: 'control.end', config: {} },
                ],
                edges: [
                    { id: 'e1', from: 'trigger', to: 'flaky', port: 'out' },
                    { id: 'e2', from: 'flaky', to: 'nap', port: 'out' },
                    { id: 'e3', from: 'nap', to: 'ev', port: 'out' },
                    { id: 'e4', from: 'ev', to: 'done', port: 'out' },
                ],
                permissions: ['commands:execute'],
            });
            const run = await e.addRun(flow);
            const waitsAt = async () => {
                await e.worker.tick();
                await e.time.drive(e.worker.settle());
                const r = (await e.raw.getRun(run.id))!;
                return { kind: r.waitKind, node: r.waitNodeId, since: r.waitSince, status: r.status, wakeAt: r.wakeAt };
            };
            const t0 = e.time.now().toISOString();
            expect(await waitsAt()).toMatchObject({ status: 'waiting', kind: 'retry', node: 'flaky', since: t0 });
            expect((await e.raw.getRun(run.id))!.waitDetail).toBe('attempt 1 of 3: it broke');
            expect((await e.raw.getRun(run.id))!.waitData).toEqual({ attempt: 1, maxAttempts: 3, error: 'it broke' });
            e.time.ms = Date.parse((await e.raw.getRun(run.id))!.wakeAt!);
            expect(await waitsAt()).toMatchObject({ status: 'waiting', kind: 'timer', node: 'nap' });
            e.time.ms = Date.parse((await e.raw.getRun(run.id))!.wakeAt!);
            const atEvent = await waitsAt();
            expect(atEvent).toMatchObject({ status: 'waiting', kind: 'event', node: 'ev' });
            // the answer for a record with its row: the event type and where it ends
            const rec = (await e.raw.getRun(run.id))!;
            const answer = await waitingFor(rec, { store: e.raw, now: e.time.now });
            expect(answer).toMatchObject({ kind: 'event', nodeId: 'ev', ref: 'order:paid', detail: 'order:paid', until: atEvent.wakeAt });
            // the list needs no lookup: the retry and the timer parked with their lines
            expect(rec.waitDetail).toBe('order:paid');
            expect(rec.waitData).toEqual({ type: 'order:paid', match: {} });
            expect(answer).toMatchObject({ data: { type: 'order:paid', match: {} } });
            // resuming (the timeout wakes it) clears the columns on the claim
            e.time.ms = Date.parse(atEvent.wakeAt!);
            const [claimed] = await e.raw.claimRuns(e.time.now().toISOString(), 1, { token: 'x', leaseUntil: '2999-01-01T00:00:00.000Z' }, () => 5);
            expect(claimed.waitKind ?? null).toBeNull();
            expect((await e.raw.getRun(run.id))!.waitKind ?? null).toBeNull();
        } finally {
            close();
        }
    });

    it('queue and worker are worked out, not stored; a retry says the attempt and the error', async () => {
        const { store, close } = open();
        try {
            const e = env({ store });
            const flow = await e.addFlow(chain([['s', 'control.set', { values: { a: 1 } }]]));
            const queued = await e.addRun(flow);
            const ctx = (active: number, max: number) => ({ store: e.raw, now: e.time.now, active: new Map([[flow.id, active]]), maxConcurrent: () => max });
            expect(await waitingFor(queued, ctx(0, 5))).toBeUndefined();
            expect(await waitingFor(queued, ctx(3, 3))).toMatchObject({ kind: 'queue', detail: '3 of 3 runs of this flow are active' });
            e.time.ms += 11_000;
            expect(await waitingFor(queued, ctx(0, 5))).toMatchObject({ kind: 'worker', detail: 'no worker picked it up' });
            expect(await waitingFor({ ...queued, status: 'completed' }, ctx(0, 5))).toBeUndefined();
        } finally {
            close();
        }
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// Tracing and debugging a run (contract 23.2, 23.3), on the memory store and on SQL

describe.each(['memory', 'sqlite'] as const)('flows engine: debug runs (%s)', (kind) => {
    const open = (): { store: FlowsStore; close: () => void } => {
        if (kind === 'memory') return { store: new MemoryFlowsStore(), close: () => undefined };
        const db = new Database(':memory:');
        return { store: new SqlFlowsStore({ connection: sqliteConnection(db) }), close: () => db.close() };
    };
    const def = (): FlowDefinition => ({
        schema: 1,
        nodes: [
            { id: 'trigger', type: 'trigger.manual', config: {} },
            { id: 'prep', type: 'control.set', config: { values: { total: 1400, url: 'https://api/{{ trigger.data.id }}' } } },
            { id: 'big', type: 'control.if', config: { condition: 'vars.total > 1000' } },
            { id: 'nap', type: 'control.wait', config: { duration: '1m' } },
            { id: 'small', type: 'control.set', config: { values: { small: true } } },
            { id: 'done', type: 'control.end', config: {} },
        ],
        edges: [
            { id: 'e1', from: 'trigger', to: 'prep', port: 'out' },
            { id: 'e2', from: 'prep', to: 'big', port: 'out' },
            { id: 'e3', from: 'big', to: 'nap', port: 'true' },
            { id: 'e4', from: 'big', to: 'small', port: 'false' },
            { id: 'e5', from: 'nap', to: 'done', port: 'out' },
            { id: 'e6', from: 'small', to: 'done', port: 'out' },
        ],
    });
    const debugState = (over: Partial<FlowDebugState> = {}): FlowDebugState => ({ breakpoints: [], mocks: {}, ...over });
    const start = async (e: ReturnType<typeof env>, dbg: FlowDebugState | undefined, definition = def()) => {
        const flow = await e.addFlow(definition);
        const base = { tokens: [{ id: 't1', nodeId: 'trigger', visit: 1, attempt: 1 }], vars: {}, steps: {}, visits: {}, stepCount: 0 };
        return e.addRun(flow, { trigger: { kind: 'manual', input: { id: 42 }, data: { id: 42 } }, input: { id: 42 }, state: { ...base, ...(dbg ? { debug: dbg } : {}) } as FlowRunState, ...(dbg ? { debug: true } : {}) });
    };
    const tick = async (e: ReturnType<typeof env>) => {
        await e.worker.tick();
        await e.time.drive(e.worker.settle());
    };
    const answer = async (e: ReturnType<typeof env>, runId: string, output: Record<string, unknown>) => {
        const r = (await e.raw.getRun(runId))!;
        const tok = r.state.tokens[0];
        return e.raw.signalRun(runId, tok.nodeId, tok.visit, { port: 'out', output }, e.time.now().toISOString());
    };
    const steps = async (e: ReturnType<typeof env>, runId: string) => (await e.raw.listSteps(runId, { page: 1, size: 100, skip: 0 })).items;

    it('records evaluations, variables, the decision and the events; an ordinary run records nothing', async () => {
        const { store, close } = open();
        try {
            const e = env({ store });
            const run = await start(e, debugState());
            const ordinary = await start(e, undefined);
            await e.runToEnd(run.id);
            await e.runToEnd(ordinary.id);
            const rows = await steps(e, run.id);
            const prep = rows.find((r) => r.nodeId === 'prep')!;
            expect(prep.trace?.evaluations).toEqual([{ path: 'values.url', source: 'https://api/{{ trigger.data.id }}', value: 'https://api/42' }]);
            expect(prep.trace?.events.map((x) => x.what)).toEqual(['started']);
            const big = rows.find((r) => r.nodeId === 'big')!;
            expect(big.trace?.decision).toEqual({ expression: 'vars.total > 1000', value: true, port: 'true' });
            expect(big.trace?.evaluations).toEqual([{ path: 'condition', source: 'vars.total > 1000', value: true }]);
            expect(big.trace?.vars).toMatchObject({ total: 1400 });
            expect(rows.find((r) => r.nodeId === 'nap')!.trace?.events.map((x) => x.what)).toEqual(['started', 'parked', 'resumed']);
            expect((await e.raw.getRun(run.id))!.debug).toBe(true);
            for (const row of await steps(e, ordinary.id)) expect(row.trace ?? null).toBeNull();
            expect((await e.raw.getRun(ordinary.id))!.debug ?? false).toBe(false);
        } finally {
            close();
        }
    });

    it('records a retry, with the error and the time of the next attempt', async () => {
        const { store, close } = open();
        try {
            const e = env({ store });
            let n = 0;
            e.executors.flaky = async () => {
                if (n++ === 0) throw new FlowStepError('boom', 'it broke');
                return { port: 'out', output: {} };
            };
            const run = await start(e, debugState(), { ...chain([['flaky', 'action.command', { command: 'x' }]], { permissions: ['commands:execute'] }), nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'flaky', type: 'action.command', config: { command: 'x' }, policy: { retries: 1, retryDelay: '30s' } }] });
            await e.runToEnd(run.id);
            const flaky = (await steps(e, run.id)).find((r) => r.nodeId === 'flaky')!;
            expect(flaky.trace?.events.map((x) => x.what)).toEqual(['started', 'retry scheduled', 'started']);
            expect(flaky.trace?.events[1].detail).toMatch(/^it broke; next attempt at 2026-12-24T10:00:30/);
        } finally {
            close();
        }
    });

    it('pause first, step, continue and stop; the pause is a signal wait that says it is the debugger', async () => {
        const { store, close } = open();
        try {
            const e = env({ store });
            const run = await start(e, debugState({ pause: 'first' }));
            await tick(e);
            let r = (await e.raw.getRun(run.id))!;
            expect(r).toMatchObject({ status: 'waiting', waitKind: 'debugger', waitNodeId: 'prep' });
            expect(await steps(e, run.id)).toEqual([]);
            // step: runs `prep`, pauses before `big`
            expect(await answer(e, run.id, { action: 'step' })).toBe('delivered');
            await tick(e);
            r = (await e.raw.getRun(run.id))!;
            expect(r).toMatchObject({ status: 'waiting', waitKind: 'debugger', waitNodeId: 'big' });
            expect((await steps(e, run.id)).map((x) => x.nodeId)).toEqual(['prep']);
            // continue: to the end through the timer wait
            await answer(e, run.id, { action: 'continue' });
            expect((await e.runToEnd(run.id)).status).toBe('completed');
            // stop
            const other = await start(e, debugState({ pause: 'each' }));
            await tick(e);
            await answer(e, other.id, { action: 'stop' });
            expect((await e.runToEnd(other.id)).status).toBe('cancelled');
        } finally {
            close();
        }
    });

    it('pause each stops before every step; a breakpoint only before its step; breakpoints and mocks sent with an answer replace the run\'s', async () => {
        const { store, close } = open();
        try {
            const e = env({ store });
            const run = await start(e, debugState({ pause: 'each' }));
            const stops: string[] = [];
            for (let i = 0; i < 10; i++) {
                await tick(e);
                const r = (await e.raw.getRun(run.id))!;
                if (r.status !== 'waiting' || r.waitKind !== 'debugger') {
                    if (r.status === 'waiting') e.time.ms = Date.parse(r.wakeAt!);
                    if (r.status === 'completed') break;
                    continue;
                }
                stops.push(r.waitNodeId!);
                await answer(e, run.id, { action: 'step' });
            }
            expect(stops).toEqual(['prep', 'big', 'nap', 'done']);
            const bp = await start(e, debugState({ breakpoints: ['nap'] }));
            await tick(e);
            expect(await e.raw.getRun(bp.id)).toMatchObject({ waitKind: 'debugger', waitNodeId: 'nap' });
            // the answer replaces the breakpoints (none) and mocks `nap` out of the way
            await answer(e, bp.id, { action: 'continue', breakpoints: [], mocks: { done: { port: 'out', output: { fake: 1 } } } });
            const end = await e.runToEnd(bp.id);
            expect(end.status).toBe('completed');
            expect((end.state.debug as FlowDebugState).breakpoints).toEqual([]);
        } finally {
            close();
        }
    });

    it('a pause survives a restart of the engine; an hour without an answer cancels the run with debug_timeout', async () => {
        const { store, close } = open();
        try {
            const e = env({ store });
            const run = await start(e, debugState({ pause: 'first' }));
            await tick(e);
            // a second engine over the same store (a restart, or another server copy) is the one that answers
            const again = env({ store, start: e.time.now().toISOString() });
            await answer(again, run.id, { action: 'continue' });
            expect((await again.runToEnd(run.id)).status).toBe('completed');
            const late = await start(e, debugState({ pause: 'first' }));
            await tick(e);
            e.time.ms += 3_600_001;
            const ended = await e.runToEnd(late.id);
            expect(ended).toMatchObject({ status: 'cancelled', error: { code: 'debug_timeout' } });
        } finally {
            close();
        }
    });

    it('a mocked step is not executed: its port and output are used and the trace says mocked', async () => {
        const { store, close } = open();
        try {
            const e = env({ store });
            let ran = 0;
            e.executors.cmd = async () => (ran++, { port: 'out', output: { real: true } });
            const definition: FlowDefinition = { ...chain([['cmd', 'action.command', { command: 'x' }], ['after', 'control.set', { values: { got: '{{ steps.cmd.output.fake }}' } }]], { permissions: ['commands:execute'] }) };
            const run = await start(e, debugState({ mocks: { cmd: { port: 'out', output: { fake: 7 } } } }), definition);
            const done = await e.runToEnd(run.id);
            expect(done.status).toBe('completed');
            expect(ran).toBe(0);
            expect(done.state.vars.got).toBe(7);
            const cmd = (await steps(e, run.id)).find((r) => r.nodeId === 'cmd')!;
            expect(cmd.trace).toMatchObject({ mocked: true });
            expect(cmd.trace!.events.map((x) => x.what)).toEqual(['started', 'mocked']);
            expect(cmd.output).toEqual({ fake: 7 });
        } finally {
            close();
        }
    });
});
