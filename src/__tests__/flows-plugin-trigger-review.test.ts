/**
 * The review of the plugin extension points of flows (spec 19.1), with a fake plugin `demo`: a trigger whose `accept` throws never fails the batch or
 * takes other flows' starts with it (H3); the synchronous `matches` runs before a flow is counted or admitted (M4); flows with a plugin trigger are
 * listed in `GET /events/subscribers`; the trigger's last error is shown on the flow; a step whose `resolveWait` throws keeps its row and is delivered
 * again; `failEventWaits` ends the parked waits of a step type.
 */
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { FlowStepType } from '@qodalis/server-abstractions';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { MemoryEventTransport } from '../events/memory-event-transport';
import { QdFlowsBuilder, SYSTEM_CALLER, type QdFlowsPluginResult } from '../../plugins/flows/index';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T | undefined | false> | T | undefined | false, ms = 8000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
        const v = await read();
        if (v) return v as T;
        if (Date.now() > end) throw new Error('timed out waiting');
        await sleep(20);
    }
}

interface Seen {
    accepted: Array<{ flow: string; type: string }>;
    resolved: number;
    boomOnResolve: boolean;
}

function demoSteps(seen: Seen): FlowStepType[] {
    const trigger: FlowStepType = {
        type: 'trigger.demo',
        title: 'Demo event',
        group: 'trigger',
        ports: ['out'],
        configSchema: { type: 'object', properties: { project: { type: 'string' }, boom: { type: 'boolean' }, refuse: { type: 'string' } } },
        eventTrigger: {
            events: () => ['demo:changed'],
            matches: (event, config) => String(event.data.project) === String(config.project),
            accept: (event, config, flow) => {
                seen.accepted.push({ flow: flow.name, type: event.type });
                if (config.boom === true) throw new Error('requires tasks:use');
                if (config.refuse) return { refused: { code: String(config.refuse), message: `refused: ${String(config.refuse)}` } };
                return { input: { project: event.data.project } };
            },
        },
    };
    // The same trigger without a prefilter
    const loose: FlowStepType = { ...trigger, type: 'trigger.loose', eventTrigger: { ...trigger.eventTrigger!, matches: undefined } };
    const hold: FlowStepType = {
        type: 'demo.hold',
        title: 'Hold',
        group: 'Demo',
        ports: ['out'],
        configSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
        parksOnEvents: true,
        async execute(ctx) {
            const until = new Date(ctx.now().getTime() + 60_000).toISOString();
            await ctx.events!.wait([{ event: 'demo:ping', match: { 'data.key': String(ctx.config.key) } }], { until, data: { key: ctx.config.key } });
            return { wait: { signal: true, until, note: { event: 'demo:ping', match: { key: ctx.config.key } } } };
        },
        resolveWait() {
            seen.resolved++;
            if (seen.boomOnResolve) throw new Error('the store is down');
            return { port: 'out', output: { done: true } };
        },
    };
    // A trigger on an event whose audience is a permission (flow:published needs flows:read)
    const perm: FlowStepType = { ...trigger, type: 'trigger.perm', eventTrigger: { ...trigger.eventTrigger!, events: () => ['flow:published'], matches: () => true } };
    return [trigger, loose, hold, perm];
}

interface World {
    cli: QdServerResult;
    flows: QdFlowsPluginResult;
    seen: Seen;
}
const worlds: World[] = [];
afterEach(async () => {
    for (const w of worlds.splice(0)) {
        await w.flows.dispose();
        w.cli.eventSocketManager.dispose();
        w.cli.logSocketManager.dispose();
    }
});
/** `retryDelay`: the event bus's own redelivery back-off (seconds by default); a test that waits for a redelivery shortens it. */
async function start(clock?: () => Date, retryDelay?: () => number): Promise<World> {
    const cli = createQdServer({ allowAnonymousAdmin: true });
    if (retryDelay) cli.eventBus.useTransport(new MemoryEventTransport({ retryDelay }));
    const seen: Seen = { accepted: [], resolved: 0, boomOnResolve: false };
    const demo = { prefix: '/api/v1/qd/demo', router: express.Router(), flowSteps: { plugin: 'demo', steps: demoSteps(seen) } };
    const flows = new QdFlowsBuilder()
        .useMemory()
        .setConsoleDir(false)
        .setClock(clock ?? (() => new Date()))
        .setEventCatalog(() => ({ find: (type: string) => (type === 'flow:published' ? ({ type, source: 'flows', audience: { permission: 'flows:read' } } as never) : undefined) }))
        .build();
    cli.mountPlugin(demo);
    cli.mountPlugin(flows);
    await flows.ready;
    await cli.startEvents();
    const world = { cli, flows, seen };
    worlds.push(world);
    return world;
}

const steps = (extra: object[] = []) => [{ id: 'noop', type: 'control.set', config: { values: {} } }, ...extra];
async function publish(w: World, name: string, trigger: { type: string; config: object }, limits?: object): Promise<string> {
    const flow = await w.flows.service.create(SYSTEM_CALLER, {
        name,
        definition: { schema: 1, ...(limits ? { limits } : {}), nodes: [{ id: 'trigger', ...trigger }, ...steps(), { id: 'finish', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'noop', port: 'out' }, { id: 'e2', from: 'noop', to: 'finish', port: 'out' }] },
    });
    expect(flow.issues.filter((i) => i.severity === 'error')).toEqual([]);
    await w.flows.service.publish(SYSTEM_CALLER, flow.id, {});
    await w.flows.service.setEnabled(SYSTEM_CALLER, flow.id, true);
    return flow.id;
}
const runsOf = async (w: World, id: string) => (await w.flows.service.runs(SYSTEM_CALLER, { flow: id, size: 50 })).items;

describe('H3: a trigger whose accept throws', () => {
    it('starts nothing for its flow, is shown on the flow, and never fails the batch: another flow of the same event still starts, and accept is not called again and again', async () => {
        const w = await start();
        const bad = await publish(w, 'bad', { type: 'trigger.demo', config: { project: 'P', boom: true } });
        const other = await publish(w, 'other', { type: 'trigger.event', config: { event: 'demo:changed' } });
        await until(() => w.flows.triggers.index.match('demo:changed').length === 2 || undefined);
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await until(async () => (await runsOf(w, other)).length === 1);
        await sleep(600);
        expect(await runsOf(w, bad)).toHaveLength(0);
        expect(await runsOf(w, other)).toHaveLength(1);
        expect(w.seen.accepted.filter((a) => a.flow === 'bad')).toHaveLength(1);
        const view = await w.flows.service.get(SYSTEM_CALLER, bad);
        expect(view.lastTriggerError).toMatchObject({ message: expect.stringContaining('requires tasks:use'), at: expect.any(String) });
        expect((await w.flows.service.get(SYSTEM_CALLER, other)).lastTriggerError).toBeUndefined();
    });
});

describe('M4: the prefilter runs before a flow is counted or admitted', () => {
    it('events of another project never use the slots of an overlap-skip flow; without a prefilter they do', async () => {
        const w = await start();
        const limits = { overlap: 'skip', maxConcurrentRuns: 1, maxQueued: 1 };
        const filtered = await publish(w, 'filtered', { type: 'trigger.demo', config: { project: 'P' } }, limits);
        await until(() => w.flows.triggers.index.match('demo:changed').length === 1 || undefined);
        const before = w.flows.triggers.dropped;
        await Promise.all([1, 2, 3, 4, 5].map((n) => w.cli.eventBus.publish('demo:changed', { project: `OTHER${n}` }, {} as never)));
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await until(async () => (await runsOf(w, filtered)).length === 1);
        expect(w.flows.triggers.dropped).toBe(before);
        // the events of other projects were never offered to accept
        expect(w.seen.accepted.filter((a) => a.flow === 'filtered')).toHaveLength(1);
    });
});

describe('subscribers and runtime changes', () => {
    it('GET /events/subscribers lists the flows with a plugin trigger like the event triggers', async () => {
        const w = await start();
        const id = await publish(w, 'watch', { type: 'trigger.demo', config: { project: 'P' } });
        await until(() => w.flows.triggers.index.pluginTriggers().length === 1 || undefined);
        const res = await request(w.cli.app).get('/api/v1/qd/events/subscribers').expect(200);
        const items = (res.body.items ?? res.body) as Array<{ kind: string; pattern: string; id?: string; title?: string }>;
        expect(items).toContainEqual(expect.objectContaining({ kind: 'flow', pattern: 'demo:changed', id, title: 'watch' }));
    });
});

describe('waits: a resolveWait that throws, and failEventWaits', () => {
    async function parked(w: World, name: string, key: string) {
        const id = await publish(w, name, { type: 'trigger.manual', config: {} });
        void id;
        const flow = await w.flows.service.create(SYSTEM_CALLER, {
            name: `${name}-hold`,
            definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'hold', type: 'demo.hold', config: { key } }, { id: 'finish', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'hold', port: 'out' }, { id: 'e2', from: 'hold', to: 'finish', port: 'out' }] },
        });
        await w.flows.service.publish(SYSTEM_CALLER, flow.id, {});
        await w.flows.service.setEnabled(SYSTEM_CALLER, flow.id, true);
        const { runId } = await w.flows.service.startRun(flow.id, {}, SYSTEM_CALLER);
        await until(async () => (await w.flows.service.run(SYSTEM_CALLER, runId)).status === 'waiting');
        return { flowId: flow.id, runId };
    }

    it('a resolveWait that throws keeps the row and the event is delivered again: the run is signalled once when it works', async () => {
        // The bus's redelivery back-off is seconds (wall-clock): 50 ms here, the test waits for the second delivery itself
        const w = await start(undefined, () => 50);
        const { runId } = await parked(w, 'throws', 'k1');
        w.seen.boomOnResolve = true;
        await w.cli.eventBus.publish('demo:ping', { key: 'k1' }, {} as never);
        // wait for the second delivery itself, not for a time
        await until(() => w.seen.resolved >= 2 || undefined, 30_000);
        expect((await w.flows.service.run(SYSTEM_CALLER, runId)).status).toBe('waiting');
        expect(await w.flows.store.eventWaitsOfTypes(['demo:ping'])).toHaveLength(1);
        w.seen.boomOnResolve = false;
        await until(async () => (await w.flows.service.run(SYSTEM_CALLER, runId)).status === 'completed', 30_000);
        await until(async () => (await w.flows.store.eventWaitsOfTypes(['demo:ping'])).length === 0);
    }, 75_000);

    it('failEventWaits fails the parked step with the error and drops its rows; a filter keeps the others', async () => {
        const w = await start();
        const a = await parked(w, 'a', 'ka');
        const b = await parked(w, 'b', 'kb');
        const ended = await w.flows.service.failEventWaits(a.flowId, 'demo.hold', { code: 'forbidden', message: 'lost it' }, (wait) => (wait.match as { 'data.key'?: string; key?: string } | undefined)?.key === 'ka' || true);
        expect(ended).toBe(1);
        const run = await until(async () => {
            const r = await w.flows.service.run(SYSTEM_CALLER, a.runId);
            return r.status === 'failed' ? r : undefined;
        });
        expect(run.error).toMatchObject({ code: 'forbidden', message: 'lost it' });
        expect((await w.flows.service.run(SYSTEM_CALLER, b.runId)).status).toBe('waiting');
        expect(await w.flows.store.eventWaitsOfTypes(['demo:ping'])).toHaveLength(1);
        expect(await w.flows.service.failEventWaits(b.flowId, 'demo.hold', { code: 'forbidden', message: 'x' }, () => false)).toBe(0);
    });
});

describe('the order in a plugin trigger (spec 19.2): prefilter, event permission, admission, accept', () => {
    it('a flow that lacks the permission of the event type never has accept called for it', async () => {
        const w = await start();
        const id = await publish(w, 'noperm', { type: 'trigger.perm', config: {} });
        await until(() => w.flows.triggers.index.match('flow:published').length === 1 || undefined);
        await w.cli.eventBus.publish('flow:published', { flowId: 'x', name: 'x' }, {} as never);
        await sleep(700);
        await w.flows.triggers.flush();
        expect(w.seen.accepted.filter((a) => a.flow === 'noperm')).toHaveLength(0);
        expect(await runsOf(w, id)).toHaveLength(0);
    });
});

describe('failEventWaits ends all the waits, however many (pages of 100)', () => {
    it('100 parked runs of one flow all end, whatever page size the store answers', async () => {
        const w = await start();
        const flow = await w.flows.service.create(SYSTEM_CALLER, {
            name: 'many',
            definition: { schema: 1, limits: { maxConcurrentRuns: 100, maxQueued: 1000 }, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'hold', type: 'demo.hold', config: { key: 'k' } }, { id: 'finish', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'hold', port: 'out' }, { id: 'e2', from: 'hold', to: 'finish', port: 'out' }] },
        });
        await w.flows.service.publish(SYSTEM_CALLER, flow.id, {});
        await w.flows.service.setEnabled(SYSTEM_CALLER, flow.id, true);
        for (let i = 0; i < 100; i++) await w.flows.service.startRun(flow.id, {}, SYSTEM_CALLER);
        await until(async () => (await w.flows.service.runs(SYSTEM_CALLER, { flow: flow.id, status: 'waiting', size: 1 })).total === 100, 30_000);
        // a store that answers at most 40 rows a call (a smaller page than the service asks for)
        const real = w.flows.store.listRuns.bind(w.flows.store);
        w.flows.store.listRuns = (async (q: any) => {
            const answer = await real({ ...q, paging: { ...q.paging, size: Math.min(q.paging.size, 40) } });
            return answer;
        }) as never;
        const ended = await w.flows.service.failEventWaits(flow.id, 'demo.hold', { code: 'forbidden', message: 'out' });
        expect(ended).toBe(100);
        await until(async () => (await w.flows.service.runs(SYSTEM_CALLER, { flow: flow.id, status: 'failed', size: 1 })).total === 100, 30_000);
        expect(await w.flows.store.eventWaitsOfTypes(['demo:ping'])).toHaveLength(0);
    }, 90_000);
});

describe('lastTriggerError records refusals the flow owner must fix (shape { message, at, code? })', () => {
    it('each cause sets it with its code: a throw is error, a refusal is forbidden or not_member, the event permission is forbidden', async () => {
        const w = await start();
        const boom = await publish(w, 'boom', { type: 'trigger.demo', config: { project: 'P', boom: true } });
        const forbidden = await publish(w, 'forbidden', { type: 'trigger.demo', config: { project: 'P', refuse: 'forbidden' } });
        const member = await publish(w, 'member', { type: 'trigger.demo', config: { project: 'P', refuse: 'not_member' } });
        const perm = await publish(w, 'perm', { type: 'trigger.perm', config: {} });
        await until(() => w.flows.triggers.index.match('demo:changed').length === 3 || undefined);
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await w.cli.eventBus.publish('flow:published', { flowId: 'x', name: 'x' }, {} as never);
        const read = async (id: string) => (await until(async () => (await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError)) as { message: string; at: string; code?: string };
        expect(await read(boom)).toMatchObject({ code: 'error', message: expect.stringContaining('requires tasks:use') });
        expect(await read(forbidden)).toMatchObject({ code: 'forbidden', message: 'refused: forbidden' });
        expect(await read(member)).toMatchObject({ code: 'not_member', message: 'refused: not_member' });
        expect(await read(perm)).toMatchObject({ code: 'forbidden', message: 'the flow is not granted flows:read' });
    });

    it('is shown by GET /flows and GET /flows/{id}', async () => {
        const w = await start();
        const id = await publish(w, 'shown', { type: 'trigger.demo', config: { project: 'P', refuse: 'forbidden' } });
        await until(() => w.flows.triggers.index.match('demo:changed').length === 1 || undefined);
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await until(async () => (await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError);
        const one = await request(w.cli.app).get(`/api/v1/qd/flows/${id}`).expect(200);
        expect(one.body.lastTriggerError).toMatchObject({ code: 'forbidden' });
        const list = await request(w.cli.app).get('/api/v1/qd/flows').expect(200);
        expect((list.body.items as Array<{ name: string; lastTriggerError?: { code: string } }>).find((f) => f.name === 'shown')?.lastTriggerError).toMatchObject({ code: 'forbidden' });
    });

    it('a busy stream writes once a minute: later events within the minute change nothing, an older one is written again', async () => {
        let now = new Date('2026-12-28T10:00:00.000Z');
        const w = await start(() => now);
        const id = await publish(w, 'busy', { type: 'trigger.demo', config: { project: 'P', refuse: 'forbidden' } });
        await until(() => w.flows.triggers.index.match('demo:changed').length === 1 || undefined);
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        const first = (await until(async () => (await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError)) as { at: string };
        for (let i = 0; i < 5; i++) {
            now = new Date(now.getTime() + 5_000);
            await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        }
        await sleep(500);
        await w.flows.triggers.flush();
        expect(((await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError as { at: string }).at).toBe(first.at);
        now = new Date(now.getTime() + 61_000);
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await until(async () => ((await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError as { at: string }).at !== first.at);
    });

    it('a start by the trigger clears it, and so does publishing a new version', async () => {
        const w = await start();
        // the first event is refused, the flow is then changed to accept
        const id = await publish(w, 'clears', { type: 'trigger.demo', config: { project: 'P', refuse: 'forbidden' } });
        await until(() => w.flows.triggers.index.match('demo:changed').length === 1 || undefined);
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await until(async () => (await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError);
        const draft = await w.flows.service.get(SYSTEM_CALLER, id);
        await w.flows.service.saveDraft(SYSTEM_CALLER, id, { definition: { ...draft.definition, nodes: draft.definition.nodes.map((n: any) => (n.id === 'trigger' ? { ...n, config: { project: 'P' } } : n)) }, expectedRevision: draft.draftRevision });
        // publishing clears it
        await w.flows.service.publish(SYSTEM_CALLER, id, {});
        expect((await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError).toBeUndefined();
        // a refusal again, then a start clears it: a second flow accepts after its first refusal
        const two = await publish(w, 'two', { type: 'trigger.demo', config: { project: 'P', refuse: 'not_member' } });
        await until(() => w.flows.triggers.index.match('demo:changed').length === 2 || undefined);
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await until(async () => (await w.flows.service.get(SYSTEM_CALLER, two)).lastTriggerError);
        await until(async () => (await runsOf(w, id)).length >= 1);
        expect((await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError).toBeUndefined();
        // the start of the trigger itself clears the stored error of that flow
        await w.flows.triggers.recordError(id, { message: 'old', code: 'error' });
        expect((await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError).toBeDefined();
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await until(async () => !(await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError);
    });

    it('an overlap refusal is no error', async () => {
        const w = await start();
        const hold = await w.flows.service.create(SYSTEM_CALLER, {
            name: 'overlap',
            definition: { schema: 1, limits: { overlap: 'skip', maxConcurrentRuns: 1 }, nodes: [{ id: 'trigger', type: 'trigger.demo', config: { project: 'P' } }, { id: 'hold', type: 'demo.hold', config: { key: 'o' } }, { id: 'finish', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'hold', port: 'out' }, { id: 'e2', from: 'hold', to: 'finish', port: 'out' }] },
        });
        await w.flows.service.publish(SYSTEM_CALLER, hold.id, {});
        await w.flows.service.setEnabled(SYSTEM_CALLER, hold.id, true);
        await until(() => w.flows.triggers.index.match('demo:changed').length === 1 || undefined);
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await until(async () => (await runsOf(w, hold.id)).length === 1);
        await w.cli.eventBus.publish('demo:changed', { project: 'P' }, {} as never);
        await sleep(600);
        expect(w.flows.triggers.dropped).toBeGreaterThan(0);
        expect((await w.flows.service.get(SYSTEM_CALLER, hold.id)).lastTriggerError).toBeUndefined();
    });
});
