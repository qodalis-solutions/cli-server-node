import { describe, expect, it } from 'vitest';
import { cliEventBusFromBroadcast, createCliEvent, type CliEvent, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import { FlowEngine, type FlowTimer } from '../../plugins/flows/engine';
import { CompiledCache } from '../../plugins/flows/compile';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import type { FlowDefinition } from '../../plugins/flows/model';
import { FlowsService, SYSTEM_CALLER, limitsOf, triggerOf } from '../../plugins/flows/service';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import type { FlowRecord, FlowRunRecord, FlowsStore } from '../../plugins/flows/store';
import { FlowTriggerIndex, FlowTriggers, type FlowsJobScheduler } from '../../plugins/flows/triggers';
import { FlowWorker } from '../../plugins/flows/worker';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

class FakeTime {
    ms = Date.parse('2026-12-24T10:00:30.000Z');
    private timers: Array<{ id: number; at: number; fn: () => void }> = [];
    private next = 1;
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
    /** Moves the clock by `ms`, firing the timers that fall due (in order), letting promises settle between them. */
    async advance(ms: number): Promise<void> {
        const until = this.ms + ms;
        for (;;) {
            this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
            const t = this.timers[0];
            if (!t || t.at > until) break;
            this.timers.shift();
            this.ms = Math.max(this.ms, t.at);
            t.fn();
            await flush();
            await flush();
        }
        this.ms = until;
        await flush();
    }
}

function counting(store: FlowsStore): { store: FlowsStore; calls: string[] } {
    const calls: string[] = [];
    return {
        calls,
        store: new Proxy(store, {
            get(target, key, receiver) {
                const value = Reflect.get(target, key, receiver);
                if (typeof value !== 'function' || typeof key !== 'string' || key === 'kind') return value;
                return (...args: unknown[]) => {
                    calls.push(key);
                    return value.apply(target, args);
                };
            },
        }),
    };
}

class FakeScheduler implements FlowsJobScheduler {
    jobs = new Map<string, { job: { executeAsync(c: { properties: Record<string, unknown>; logger: { info(m: string): void } }): Promise<void> }; options: Record<string, any> }>();
    log: string[] = [];
    register(job: any, options: Record<string, unknown>): string {
        this.log.push(`register ${options.id}`);
        this.jobs.set(String(options.id), { job, options });
        return String(options.id);
    }
    unregister(id: string): boolean {
        this.log.push(`unregister ${id}`);
        return this.jobs.delete(id);
    }
    async updateOptionsAsync(id: string, updates: Record<string, unknown>): Promise<void> {
        this.log.push(`update ${id}`);
        Object.assign(this.jobs.get(id)!.options, updates);
    }
    async fire(flowId: string): Promise<Record<string, unknown>> {
        const properties: Record<string, unknown> = {};
        await this.jobs.get(`flows:${flowId}`)!.job.executeAsync({ properties, logger: { info: () => undefined } });
        return properties;
    }
}

interface EnvOptions {
    scheduler?: boolean;
    store?: MemoryFlowsStore;
    maxPending?: number;
    scheduleAvailable?: boolean;
    permissionsOf?: (flowId: string, version: number) => Promise<string[]>;
    events?: { find(type: string): unknown };
}

async function env(options: EnvOptions = {}) {
    const time = new FakeTime();
    const raw = options.store ?? new MemoryFlowsStore();
    const { store, calls } = counting(raw);
    const registry = new FlowStepRegistry();
    registerBuiltInSteps(registry, { scheduleAvailable: () => options.scheduleAvailable ?? options.scheduler !== false });
    const plain: ICliEventBus = cliEventBusFromBroadcast(() => undefined);
    // The group `flows.triggers` is a batch group on a real bus: the handler it registers is kept to be called with a list of events, as a transport does
    let batchHandler: ((events: CliEvent[]) => unknown) | undefined;
    const bus: ICliEventBus = {
        ...plain,
        // A publish reaches the group as a one-event delivery that the publisher waits for (a test bus: no transport between them)
        publish: async (type, data, audience, options) => {
            await plain.publish(type, data, audience, options);
            await batchHandler?.([createCliEvent(type, data, audience, options)]);
        },
        subscribeBatch: (_pattern, handler) => ((batchHandler = handler), () => undefined),
    };
    const eventOf = (type: string, data: Record<string, unknown> = {}, id?: string): CliEvent => createCliEvent(type, data, undefined, id ? { id } : undefined);
    const scheduler = options.scheduler === false ? undefined : new FakeScheduler();
    const audits: Array<Record<string, any>> = [];
    let wakes = 0;
    const triggers = new FlowTriggers({
        store,
        eventBus: bus,
        clock: time.now,
        scheduler,
        audit: async (e) => void audits.push(e),
        wake: () => void wakes++,
        timer: time.timer,
        maxPending: options.maxPending,
        permissionsOf: options.permissionsOf as never,
        ...(options.events ? { events: options.events as never } : {}),
    });
    const service = new FlowsService({ store: raw, registry, eventBus: bus, permissions: { has: () => true }, clock: time.now });
    let seq = 0;
    /** A flow with an event trigger, published and enabled through the service. */
    const eventFlow = async (event: string, config: { filter?: string; limits?: FlowDefinition['limits']; name?: string; enabled?: boolean; publish?: boolean } = {}) => {
        const name = config.name ?? `flow-${++seq}`;
        const def: FlowDefinition = {
            schema: 1,
            nodes: [{ id: 'trigger', type: 'trigger.event', config: { event, ...(config.filter ? { filter: config.filter } : {}) } }, { id: 'done', type: 'control.end', config: {} }],
            edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }],
            ...(config.limits ? { limits: config.limits } : {}),
        };
        const flow = await service.create(SYSTEM_CALLER, { name, definition: def });
        if (config.publish !== false) await service.publish(SYSTEM_CALLER, flow.id);
        if (config.enabled !== false && config.publish !== false) await service.setEnabled(SYSTEM_CALLER, flow.id, true);
        return flow;
    };
    const scheduleFlow = async (cron: string, timeZone?: string, name = `sched-${++seq}`) => {
        const def: FlowDefinition = { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.schedule', config: { cron, ...(timeZone ? { timeZone } : {}) } }], edges: [] };
        const flow = await service.create(SYSTEM_CALLER, { name, definition: def });
        await service.publish(SYSTEM_CALLER, flow.id);
        await service.setEnabled(SYSTEM_CALLER, flow.id, true);
        return flow;
    };
    const runs = async (flowId?: string) => (await raw.listRuns({ flowId, paging: { page: 1, size: 100, skip: 0 } })).items;
    /** Publishes an event and lets the writer put its starts into the store. */
    const emit = async (type: string, data: Record<string, unknown> = {}, opts: Record<string, unknown> = {}) => {
        await bus.publish(type, data, undefined, opts as never);
    };
    /** One delivery of a batch to the group (rejects when the handler throws, as the transport sees it). */
    const deliver = async (events: CliEvent[]) => {
        await batchHandler?.(events);
    };
    const settle = async () => {
        await time.advance(0);
        await triggers.flush();
    };
    return { time, raw, store, calls, registry, bus, deliver, eventOf, scheduler, audits, triggers, service, eventFlow, scheduleFlow, runs, emit, settle, wakes: () => wakes };
}

describe('flows triggers: events', () => {
    it('an enabled flow with an event trigger starts a run for a matching event and not for another type', async () => {
        const e = await env();
        const flow = await e.eventFlow('store:order.created');
        await e.triggers.start();
        await e.emit('store:order.created', { id: 7 });
        await e.emit('store:order.updated', { id: 7 });
        await e.settle();
        const runs = await e.runs();
        expect(runs).toHaveLength(1);
        const run = (await e.raw.getRun(runs[0].id))!;
        expect(run).toMatchObject({ flowId: flow.id, flowName: flow.name, flowVersion: 1, status: 'queued', hops: 0, input: { id: 7 } });
        expect(run.trigger).toMatchObject({ kind: 'event', event: 'store:order.created', data: { id: 7 }, source: 'core' });
        expect(run.state.tokens[0].nodeId).toBe('trigger');
        expect(e.wakes()).toBeGreaterThan(0);
        e.triggers.dispose();
    });

    it('matches exact types, namespaces (ns:*) and both at once', async () => {
        const e = await env();
        const exact = await e.eventFlow('a:b');
        const ns = await e.eventFlow('a:*');
        const other = await e.eventFlow('c:*');
        await e.triggers.start();
        await e.emit('a:b');
        await e.emit('a:z');
        await e.emit('c:x');
        await e.emit('nocolon');
        await e.settle();
        const by = async (id: string) => (await e.runs(id)).length;
        expect([await by(exact.id), await by(ns.id), await by(other.id)]).toEqual([1, 2, 1]);
        e.triggers.dispose();
    });

    it('the filter expression is applied to the event: data, event, source, id', async () => {
        const e = await env();
        const big = await e.eventFlow('store:order', { filter: 'data.total > 100 && event == "store:order" && source == "store" && len(id) > 10' });
        await e.triggers.start();
        await e.emit('store:order', { total: 50 }, { source: 'store' });
        await e.emit('store:order', { total: 150 }, { source: 'other' });
        await e.emit('store:order', { total: 150 }, { source: 'store' });
        await e.emit('store:order', { missing: true }, { source: 'store' });
        await e.settle();
        expect(await e.runs(big.id)).toHaveLength(1);
        e.triggers.dispose();
    });

    it('a filter that does not parse switches that trigger off and raises an attention item, without throwing in the bus', async () => {
        const e = await env();
        const bad = await e.eventFlow('a:b');
        // The column was written by a version that predates a syntax rule: put a broken filter in it
        await e.raw.setFlowState(bad.id, { trigger: { type: 'trigger.event', event: 'a:b', filter: 'data.x >' } }, { updatedAt: '2026-12-24T11:00:00.000Z' });
        const good = await e.eventFlow('a:b');
        await e.triggers.start();
        await expect(e.emit('a:b')).resolves.toBeUndefined();
        await e.settle();
        expect(await e.runs(bad.id)).toHaveLength(0);
        expect(await e.runs(good.id)).toHaveLength(1);
        const items = e.triggers.attentionItems();
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ id: `flows.filter:${bad.id}`, level: 'error' });
        e.triggers.dispose();
    });

    it('a disabled or unpublished flow does not start', async () => {
        const e = await env();
        const disabled = await e.eventFlow('a:b', { enabled: false });
        const unpublished = await e.eventFlow('a:b', { publish: false });
        const live = await e.eventFlow('a:b');
        await e.triggers.start();
        await e.emit('a:b');
        await e.settle();
        expect((await e.runs(disabled.id)).length + (await e.runs(unpublished.id)).length).toBe(0);
        expect(await e.runs(live.id)).toHaveLength(1);
        // Disabling is seen at once, through the local flow:disabled event
        await e.service.setEnabled(SYSTEM_CALLER, live.id, false);
        await e.time.advance(0);
        await e.triggers.flush();
        await e.emit('a:b');
        await e.settle();
        expect(await e.runs(live.id)).toHaveLength(1);
        e.triggers.dispose();
    });

    it('the run takes the correlationId and the hops of the event, or a new correlationId', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b');
        await e.triggers.start();
        await e.emit('a:b', {}, { correlationId: 'chain-1', hops: 3 });
        await e.emit('a:b');
        await e.settle();
        const runs = await Promise.all((await e.runs(flow.id)).map((r) => e.raw.getRun(r.id)));
        const chained = runs.find((r) => r!.correlationId === 'chain-1')!;
        expect(chained.hops).toBe(3);
        const fresh = runs.find((r) => r!.correlationId !== 'chain-1')!;
        expect(fresh.correlationId).toMatch(/^[0-9a-f-]{36}$/);
        expect(fresh.hops).toBe(0);
        e.triggers.dispose();
    });

    it('refuses an event 8 hops deep with one audit entry per flow and minute, and accepts 7', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b');
        const other = await e.eventFlow('a:b');
        await e.triggers.start();
        await e.emit('a:b', {}, { hops: 7 });
        for (let i = 0; i < 5; i++) await e.emit('a:b', {}, { hops: 8 });
        await e.emit('a:b', {}, { hops: 12 });
        await e.settle();
        expect(await e.runs(flow.id)).toHaveLength(1);
        expect((await e.raw.getRun((await e.runs(flow.id))[0].id))?.hops).toBe(7);
        await flush();
        const refused = e.audits.filter((a) => a.event === 'flows.trigger.refused');
        expect(refused.map((a) => a.target).sort()).toEqual([`flow:${flow.name}`, `flow:${other.name}`].sort());
        await e.time.advance(61_000);
        await e.emit('a:b', {}, { hops: 9 });
        await e.settle();
        await flush();
        expect(e.audits.filter((a) => a.event === 'flows.trigger.refused')).toHaveLength(4);
        expect(e.audits.find((a) => a.event === 'flows.trigger.refused')?.properties).toMatchObject({ flowId: expect.any(String), event: 'a:b', hops: 8 });
        e.triggers.dispose();
    });

    it('flows never trigger on flow:run-* events of the same flow, but do on those of another', async () => {
        const e = await env();
        const watcher = await e.eventFlow('flow:*');
        await e.triggers.start();
        await e.emit('flow:run-failed', { flowId: watcher.id, name: watcher.name, runId: 'r1' });
        await e.emit('flow:run-failed', { flowId: 'some-other-flow', name: 'x', runId: 'r2' });
        await e.settle();
        const runs = await Promise.all((await e.runs(watcher.id)).map((r) => e.raw.getRun(r.id)));
        expect(runs).toHaveLength(1);
        expect((runs[0]!.trigger as { data: { runId: string } }).data.runId).toBe('r2');
        e.triggers.dispose();
    });

    it('one event delivered twice creates one run (the dedup key event:<flowId>:<eventId>)', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b');
        await e.triggers.start();
        await e.emit('a:b', {}, { id: 'same-event' });
        await e.emit('a:b', {}, { id: 'same-event' });
        await e.settle();
        const runs = await e.runs(flow.id);
        expect(runs).toHaveLength(1);
        expect((await e.raw.getRun(runs[0].id))?.dedupKey).toBe(`event:${flow.id}:same-event`);
        e.triggers.dispose();
    });

    it('overlap skip drops a start while a run is unfinished, queue keeps it; maxQueued drops past its limit', async () => {
        const e = await env();
        const skip = await e.eventFlow('a:skip', { limits: { maxConcurrentRuns: 1, overlap: 'skip' } });
        const queue = await e.eventFlow('a:queue', { limits: { maxConcurrentRuns: 1 } });
        const capped = await e.eventFlow('a:capped', { limits: { maxQueued: 2 } });
        await e.triggers.start();
        for (let i = 0; i < 4; i++) {
            await e.emit('a:skip');
            await e.emit('a:queue');
            await e.emit('a:capped');
        }
        await e.settle();
        // Within one burst the pending starts count, so the limits hold before the first insert
        expect(await e.runs(skip.id)).toHaveLength(1);
        expect(await e.runs(queue.id)).toHaveLength(4);
        expect(await e.runs(capped.id)).toHaveLength(2);
        // And later bursts see the counters refreshed from the store by the writer
        await e.emit('a:skip');
        await e.emit('a:capped');
        await e.settle();
        expect(await e.runs(skip.id)).toHaveLength(1);
        expect(await e.runs(capped.id)).toHaveLength(2);
        expect(e.triggers.dropped).toBe(3 + 2 + 2);
        e.triggers.dispose();
    });

    it('once a run finishes the counters let the next start through', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b', { limits: { maxConcurrentRuns: 1, overlap: 'skip' } });
        await e.triggers.start();
        await e.emit('a:b');
        await e.settle();
        const [first] = await e.runs(flow.id);
        const [claimed] = await e.raw.claimRuns('2026-12-24T10:01:00.000Z', 5, { token: 't', leaseUntil: '2026-12-24T10:02:00.000Z' }, () => 5);
        await e.raw.saveRun({ ...claimed, status: 'completed', completedAt: '2026-12-24T10:01:00.000Z', claimToken: null, leaseUntil: null }, 't');
        expect(first.id).toBe(claimed.id);
        // The counters are stale: this start is dropped, and the drop makes the triggers look at the store again soon
        await e.emit('a:b');
        await e.settle();
        expect((await e.runs(flow.id)).length).toBe(1);
        await e.time.advance(1000);
        await e.emit('a:b');
        await e.settle();
        expect((await e.runs(flow.id)).length).toBe(2);
        e.triggers.dispose();
    });
});

describe('flows triggers: the hot path (contract section 9a)', () => {
    it('an event that matches no flow makes no store call', async () => {
        const e = await env();
        await e.eventFlow('a:b');
        await e.eventFlow('c:*');
        await e.triggers.start();
        e.calls.length = 0;
        for (let i = 0; i < 200; i++) await e.emit(i % 2 ? 'x:y' : 'nocolon', { i });
        await e.settle();
        expect(e.calls).toEqual([]);
        e.triggers.dispose();
    });

    it('1,000 matching events in one delivery make at most 10 insert batches, and the handler returns when they are stored (contract 21.4)', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b', { limits: { maxQueued: 100_000 } });
        await e.triggers.start();
        const realInsert = e.raw.insertRuns.bind(e.raw);
        const sizes: number[] = [];
        e.raw.insertRuns = async (runs) => {
            sizes.push(runs.length);
            return realInsert(runs);
        };
        e.calls.length = 0;
        await e.deliver(Array.from({ length: 1000 }, (_, i) => e.eventOf('a:b', { i })));
        // stored when the handler returned: nothing is left to a background writer
        expect((await e.raw.listRuns({ flowId: flow.id, paging: { page: 1, size: 1, skip: 0 } })).total).toBe(1000);
        expect(sizes.length).toBeLessThanOrEqual(10);
        expect(sizes.every((n) => n <= 100)).toBe(true);
        expect(sizes.reduce((a, b) => a + b, 0)).toBe(1000);
        e.triggers.dispose();
    });

    it('a delivery that overflows the start limit drops and counts the rest, and raises one attention item', async () => {
        const e = await env({ maxPending: 50 });
        const flow = await e.eventFlow('a:b', { name: 'big-orders', limits: { maxQueued: 100_000 } });
        await e.triggers.start();
        await e.deliver(Array.from({ length: 1240 }, (_, i) => e.eventOf('a:b', { i })));
        expect(e.triggers.dropped).toBe(1190);
        const items = e.triggers.attentionItems();
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ id: `flows.dropped:${flow.id}`, level: 'warning', count: 1190, title: 'big-orders dropped 1,190 starts in the last hour' });
        expect((await e.raw.listRuns({ flowId: flow.id, paging: { page: 1, size: 1, skip: 0 } })).total).toBe(50);
        // The item fades after an hour
        await e.time.advance(61 * 60_000);
        expect(e.triggers.attentionItems()).toEqual([]);
        e.triggers.dispose();
    });

    it('a failing insert makes the handler throw (the event is delivered again), counts no drop, and the repeat starts the run once', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b');
        await e.triggers.start();
        const realInsert = e.raw.insertRuns.bind(e.raw);
        e.raw.insertRuns = async () => {
            throw new Error('database away');
        };
        const event = e.eventOf('a:b', {}, 'delivered-twice');
        await expect(e.deliver([event])).rejects.toThrow('database away');
        expect(await e.runs(flow.id)).toHaveLength(0);
        expect(e.triggers.dropped).toBe(0);
        // The store is back: the transport delivers it again, and once more after a crash between the write and the acknowledgement
        e.raw.insertRuns = realInsert;
        await e.deliver([event]);
        await e.deliver([event]);
        expect(await e.runs(flow.id)).toHaveLength(1);
        e.triggers.dispose();
    });

    it('a failed read of a flow\'s permissions is not remembered: the handler throws, and the next delivery asks again', async () => {
        let reads = 0;
        let failing = true;
        const e = await env({
            permissionsOf: async () => (reads++, failing ? Promise.reject(new Error('read failed')) : ['jobs:read']),
            events: { find: (type: string) => (type === 'job:failed' ? { type, source: 'jobs', audience: { permission: 'jobs:read' } } : undefined) },
        });
        const flow = await e.eventFlow('job:failed');
        await e.triggers.start();
        const event = e.eventOf('job:failed', { jobId: 'j' }, 'job-1');
        await expect(e.deliver([event])).rejects.toThrow('read failed');
        failing = false;
        await e.deliver([event]);
        expect(reads).toBe(2);
        expect(await e.runs(flow.id)).toHaveLength(1);
        e.triggers.dispose();
    });

    it('the index answers by two lookups and keeps filters parsed', () => {
        const index = new FlowTriggerIndex();
        const row = (id: string, event: string, filter?: string) => ({ id, name: id, publishedVersion: 1, trigger: { type: 'trigger.event', event, ...(filter ? { filter } : {}) }, limits: { maxConcurrentRuns: 4, overlap: 'queue' as const, maxQueued: 1000 } });
        index.rebuild([row('x', 'a:b'), row('y', 'a:*', 'data.n > 1'), row('z', 'c:d'), { ...row('m', 'ignored'), trigger: { type: 'trigger.manual' } }]);
        expect(index.match('a:b').map((m) => m.id)).toEqual(['x', 'y']);
        expect(index.match('a:q').map((m) => m.id)).toEqual(['y']);
        expect(index.match('c:d').map((m) => m.id)).toEqual(['z']);
        expect(index.match('none')).toEqual([]);
        expect(index.match('a:b')[1].filter).toBeDefined();
        expect(index.limits('m')).toBe(4);
        expect(index.limits('nope')).toBeUndefined();
        expect(index.size).toBe(4);
    });

    it('the worker limits come from the trigger index, the compiled cache only as a fallback', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b', { limits: { maxConcurrentRuns: 2 } });
        await e.triggers.start();
        expect(e.triggers.index.limits(flow.id)).toBe(2);
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry);
        const compiled = new CompiledCache(registry);
        const engine = new FlowEngine({ store: e.store, registry, compiled, clock: e.time.now, eventBus: e.bus, settings: { maxRunSeconds: 1000 }, timer: e.time.timer });
        const worker = new FlowWorker({ store: e.store, engine, clock: e.time.now, settings: { workerIntervalMs: 2000, maxParallelRuns: 10 }, limits: (id) => e.triggers.index.limits(id) ?? compiled.maxConcurrentRuns(id), timer: e.time.timer });
        for (let i = 0; i < 5; i++) await e.emit('a:b', { i });
        await e.settle();
        expect(await worker.tick()).toBeGreaterThan(0);
        await worker.settle();
        e.triggers.dispose();
    });
});

describe('flows triggers: keeping the index current', () => {
    it('a local publish, enable, disable and delete re-sync at once', async () => {
        const e = await env();
        await e.triggers.start();
        expect(e.triggers.index.size).toBe(0);
        const flow = await e.eventFlow('a:b');
        await e.time.advance(0);
        expect(e.triggers.index.size).toBe(1);
        await e.service.setEnabled(SYSTEM_CALLER, flow.id, false);
        await e.time.advance(0);
        expect(e.triggers.index.size).toBe(0);
        await e.service.setEnabled(SYSTEM_CALLER, flow.id, true);
        await e.time.advance(0);
        expect(e.triggers.index.size).toBe(1);
        await e.service.remove(SYSTEM_CALLER, flow.id);
        await e.time.advance(0);
        expect(e.triggers.index.size).toBe(0);
        e.triggers.dispose();
    });

    it('a change made through another store instance is picked up within 15 seconds by the change stamp', async () => {
        const raw = new MemoryFlowsStore();
        const a = await env({ store: raw });
        const b = await env({ store: raw });
        await a.triggers.start();
        // B publishes: A's local events never see it
        await b.eventFlow('a:b');
        await a.time.advance(5_000);
        expect(a.triggers.index.size).toBe(0);
        a.calls.length = 0;
        await a.time.advance(11_000);
        expect(a.triggers.index.size).toBe(1);
        expect(a.calls[0]).toBe('changeStamp');
        // Nothing changed since: the next check is the single stamp query
        a.calls.length = 0;
        await a.time.advance(15_000);
        expect(a.calls).toEqual(['changeStamp']);
        a.triggers.dispose();
        b.triggers.dispose();
    });

    it('a full reconcile runs every 5 minutes whatever the stamp says', async () => {
        const e = await env();
        await e.eventFlow('a:b');
        await e.triggers.start();
        e.calls.length = 0;
        await e.time.advance(300_000);
        expect(e.calls.filter((c) => c === 'listTriggerFlows').length).toBe(1);
        e.triggers.dispose();
    });

    it('dispose unsubscribes, drops what is queued and leaves no timer', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b');
        await e.triggers.start();
        await e.emit('a:b');
        e.triggers.dispose();
        expect(e.time.pending).toBe(0);
        await e.emit('a:b');
        await e.time.advance(60_000);
        // the first was stored with its delivery; nothing starts after dispose
        expect(await e.runs(flow.id)).toHaveLength(1);
        expect(e.time.pending).toBe(0);
        expect(e.scheduler!.jobs.size).toBe(0);
    });
});

describe('flows triggers: schedules', () => {
    it('a schedule trigger registers the job flows:<flowId> with its cron and time zone, and unregisters it on disable', async () => {
        const e = await env();
        const flow = await e.scheduleFlow('0 3 * * *', 'Europe/Berlin', 'nightly');
        await e.triggers.start();
        const job = e.scheduler!.jobs.get(`flows:${flow.id}`)!;
        expect(job.options).toMatchObject({ id: `flows:${flow.id}`, name: 'Flows: nightly', group: 'flows', schedule: '0 3 * * *', timeZone: 'Europe/Berlin', overlapPolicy: 'skip', maxRetries: 0, enabled: true });
        expect(job.options.tags).toEqual(['flows', 'flow:nightly']);
        await e.service.setEnabled(SYSTEM_CALLER, flow.id, false);
        await e.time.advance(0);
        expect(e.scheduler!.jobs.size).toBe(0);
        await e.service.setEnabled(SYSTEM_CALLER, flow.id, true);
        await e.time.advance(0);
        expect(e.scheduler!.jobs.size).toBe(1);
        await e.service.remove(SYSTEM_CALLER, flow.id);
        await e.time.advance(0);
        expect(e.scheduler!.jobs.size).toBe(0);
        e.triggers.dispose();
    });

    it('only the jobs that changed are touched: a new published cron updates the job, an unrelated change does not', async () => {
        const e = await env();
        const flow = await e.scheduleFlow('0 3 * * *');
        await e.eventFlow('a:b');
        await e.triggers.start();
        expect(e.scheduler!.log).toEqual([`register flows:${flow.id}`]);
        await e.eventFlow('c:d');
        await e.time.advance(0);
        expect(e.scheduler!.log).toEqual([`register flows:${flow.id}`]);
        await e.service.saveDraft(SYSTEM_CALLER, flow.id, { definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.schedule', config: { cron: '*/5 * * * *' } }], edges: [] }, expectedRevision: 1 });
        await e.time.advance(0);
        // Not published yet: the published cron still counts
        expect(e.scheduler!.jobs.get(`flows:${flow.id}`)!.options.schedule).toBe('0 3 * * *');
        await e.service.publish(SYSTEM_CALLER, flow.id);
        await e.time.advance(0);
        expect(e.scheduler!.log).toEqual([`register flows:${flow.id}`, `update flows:${flow.id}`]);
        expect(e.scheduler!.jobs.get(`flows:${flow.id}`)!.options.schedule).toBe('*/5 * * * *');
        e.triggers.dispose();
    });

    it('a firing queues a run of the published version with the schedule trigger payload', async () => {
        const e = await env();
        const flow = await e.scheduleFlow('* * * * *');
        await e.triggers.start();
        const properties = await e.scheduler!.fire(flow.id);
        const run = (await e.raw.getRun(String(properties.runId)))!;
        expect(run).toMatchObject({ flowId: flow.id, flowVersion: 1, status: 'queued', trigger: { kind: 'schedule', scheduledAt: '2026-12-24T10:00:00.000Z' }, dedupKey: `schedule:${flow.id}:2026-12-24T10:00:00.000Z` });
        expect(e.wakes()).toBeGreaterThan(0);
        e.triggers.dispose();
    });

    it('two schedule firings for the same occurrence create one run', async () => {
        const e = await env();
        const flow = await e.scheduleFlow('* * * * *');
        await e.triggers.start();
        await e.scheduler!.fire(flow.id);
        e.time.ms += 20_000; // a second instance fires a few seconds later in the same minute
        const second = await e.scheduler!.fire(flow.id);
        expect(second.runId).toBeUndefined();
        expect(await e.runs(flow.id)).toHaveLength(1);
        e.time.ms += 60_000;
        await e.scheduler!.fire(flow.id);
        expect(await e.runs(flow.id)).toHaveLength(2);
        e.triggers.dispose();
    });

    it('a scheduled start respects overlap skip', async () => {
        const e = await env();
        const def: FlowDefinition = { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.schedule', config: { cron: '* * * * *' } }], edges: [], limits: { maxConcurrentRuns: 1, overlap: 'skip' } };
        const flow = await e.service.create(SYSTEM_CALLER, { name: 'tick', definition: def });
        await e.service.publish(SYSTEM_CALLER, flow.id);
        await e.service.setEnabled(SYSTEM_CALLER, flow.id, true);
        await e.triggers.start();
        await e.scheduler!.fire(flow.id);
        e.time.ms += 60_000;
        expect((await e.scheduler!.fire(flow.id)).runId).toBeUndefined();
        expect(await e.runs(flow.id)).toHaveLength(1);
        expect(e.triggers.dropped).toBe(1);
        e.triggers.dispose();
    });

    it('without the jobs plugin the schedule trigger is unavailable: publish answers invalid_definition, a published one is ignored with an attention item', async () => {
        const e = await env({ scheduler: false });
        const def: FlowDefinition = { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.schedule', config: { cron: '0 3 * * *' } }], edges: [] };
        const flow = await e.service.create(SYSTEM_CALLER, { name: 'nightly', definition: def });
        const err = await e.service.publish(SYSTEM_CALLER, flow.id).then(
            () => undefined,
            (x) => x,
        );
        expect(err).toMatchObject({ status: 400, code: 'invalid_definition' });
        expect((err.details.issues as Array<{ code: string }>).map((i) => i.code)).toContain('unknown_type');
        // One that was published while the jobs plugin was there
        const published = await e.service.create(SYSTEM_CALLER, { name: 'older', definition: def });
        await e.raw.setFlowState(published.id, { publishedVersion: 1, enabled: true, trigger: triggerOf(def), limits: limitsOf(def) }, { updatedAt: '2026-12-24T11:00:00.000Z' });
        await e.triggers.start();
        const items = e.triggers.attentionItems();
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ id: `flows.schedule:${published.id}`, level: 'warning' });
        expect(await e.runs()).toHaveLength(0);
        e.triggers.dispose();
    });
});

describe('flows triggers: manual runs and the service', () => {
    it('a manual run keeps working for a flow of any trigger type, enabled or not', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b', { enabled: false });
        const { runId } = await e.service.startRun(flow.id, { input: { x: 1 } }, SYSTEM_CALLER);
        expect(await e.raw.getRun(runId)).toMatchObject({ status: 'queued', trigger: { kind: 'manual' } });
    });

    it('the service reads the limits from the flow columns (overlap skip answers flow_busy)', async () => {
        const e = await env();
        const flow = await e.eventFlow('a:b', { limits: { maxConcurrentRuns: 1, overlap: 'skip' } });
        await e.service.startRun(flow.id, {}, SYSTEM_CALLER);
        await expect(e.service.startRun(flow.id, {}, SYSTEM_CALLER)).rejects.toMatchObject({ status: 409, code: 'flow_busy' });
    });
});

// A run record helper kept for readability of the types above
export type _Unused = FlowRecord | FlowRunRecord;
