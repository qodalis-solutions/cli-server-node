/**
 * The extension points a plugin uses to add a step that parks on events (`ctx.events.wait`, `resolveWait`, `parksOnEvents`) and a trigger type
 * that starts runs from events (`eventTrigger`, also named `trigger.<name>`), with a fake plugin `demo`; and the My work provider flows registers
 * with a service named `tasks`, in either mounting order.
 */
import Database from 'better-sqlite3';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import type { FlowStepType, MyWorkProvider } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { SqlFlowsStore } from '../../plugins/flows/sql-store';
import { stepNameProblem } from '../../plugins/flows/plugin-steps';
import type { FlowEventWaitRow } from '../../plugins/flows/store';

const T = '2026-12-27T10:00:00.000Z';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T | undefined> | T | undefined, ms = 8000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
        const v = await read();
        if (v) return v;
        if (Date.now() > end) throw new Error('timed out waiting');
        await sleep(20);
    }
}

describe('stepNameProblem for a trigger type of a plugin', () => {
    it('allows trigger.<name> only for a trigger step with an event trigger; other plugins keep their own prefix', () => {
        const trigger = { type: 'trigger.demo', group: 'trigger', eventTrigger: { events: () => [], accept: () => undefined } } as unknown as FlowStepType;
        expect(stepNameProblem('trigger.demo', 'demo')).toMatch(/reserved prefix/);
        expect(stepNameProblem('trigger.demo', 'demo', trigger)).toBeUndefined();
        expect(stepNameProblem('trigger.demo', 'demo', { ...trigger, group: 'Demo' })).toMatch(/reserved prefix/);
        expect(stepNameProblem('trigger.event', 'demo', trigger)).toMatch(/built-in/);
        expect(stepNameProblem('demo.hold', 'demo')).toBeUndefined();
    });
});

describe.each([
    ['memory', () => ({ store: new MemoryFlowsStore(), close: () => undefined })],
    [
        'sql',
        () => {
            const db = new Database(':memory:');
            return { store: new SqlFlowsStore({ connection: sqliteConnection(db) }), close: () => db.close() };
        },
    ],
])('event wait rows (%s)', (_name, make) => {
    it('insertEventWaits replaces every wait of the visit with the given set; deleteEventWaits drops a visit by run, step and token', async () => {
        const { store, close } = make();
        await store.ready();
        const row = (id: string, type: string, token = '1', step = 'w'): FlowEventWaitRow => ({ id, runId: 'r1', stepId: step, tokenId: token, type, matchJson: '{}', createdAt: T });
        await store.insertEventWaits([row('a', 'x:one'), row('b', 'x:two')]);
        await store.insertEventWaits([row('c', 'x:two'), row('d', 'x:three'), row('o', 'x:two', '1', 'other')]);
        expect((await store.eventWaitsOfTypes(['x:one', 'x:two', 'x:three'])).map((w) => w.id).sort()).toEqual(['c', 'd', 'o']);
        expect(await store.deleteEventWaits({ runId: 'r1', stepId: 'w', tokenId: '1' })).toBeGreaterThanOrEqual(0);
        expect((await store.eventWaitsOfTypes(['x:one', 'x:two', 'x:three'])).map((w) => w.id)).toEqual(['o']);
        await store.insertEventWaits([]);
        close();
    });
});

const plain = { trigger: { type: 'trigger.manual', config: {} } };
const nodesFor = (type: string, config: object, trigger: object = plain.trigger) => [
    { id: 'trigger', ...trigger },
    { id: 'step', type, config },
    { id: 'ok', type: 'control.end', config: { output: { port: 'out', got: '{{ steps.step.output }}' } } },
    { id: 'late', type: 'control.end', config: { output: { port: 'timeout' } } },
    { id: 'gone', type: 'control.end', config: { output: { port: 'deleted' } } },
];
const edges = [
    { id: 'e1', from: 'trigger', to: 'step', port: 'out' },
    { id: 'e2', from: 'step', to: 'ok', port: 'out' },
    { id: 'e3', from: 'step', to: 'late', port: 'timeout' },
    { id: 'e4', from: 'step', to: 'gone', port: 'deleted' },
];

/** A fake plugin `demo` with the step `demo.hold` (parks on demo:ping / demo:gone) and the trigger `trigger.demo` (starts on demo:started with data.ok). */
function demoSteps(seen: { accepted: unknown[] }): FlowStepType[] {
    const hold: FlowStepType = {
        type: 'demo.hold',
        title: 'Hold',
        group: 'Demo',
        ports: ['out', 'timeout', 'deleted'],
        configSchema: { type: 'object', properties: { key: { type: 'string' }, timeout: { type: 'string' } }, required: ['key'] },
        parksOnEvents: true,
        async execute(ctx) {
            const key = String(ctx.config.key);
            const ms = ctx.config.timeout === '1s' ? 1000 : 60_000;
            const until = new Date(ctx.now().getTime() + ms).toISOString();
            await ctx.events!.wait(
                [
                    { event: 'demo:ping', match: { 'data.key': key } },
                    { event: 'demo:gone', match: { 'data.key': key } },
                ],
                { until, data: { key } },
            );
            return { wait: { signal: true, until, note: { event: 'demo:ping', match: { key } } } };
        },
        resolveWait(event, wait) {
            if (event.type === 'demo:gone') return { port: 'deleted', output: { key: (wait.data as { key: string }).key } };
            return (event.data.value as number) > 1 ? { port: 'out', output: { value: event.data.value, flow: wait.flow.name, permissions: wait.permissions } } : undefined;
        },
    };
    const trigger: FlowStepType = {
        type: 'trigger.demo',
        title: 'Demo event',
        group: 'trigger',
        ports: ['out'],
        configSchema: { type: 'object', properties: { kind: { type: 'string' } } },
        eventTrigger: {
            events: (config) => [`demo:${String(config.kind ?? 'started')}`],
            maxHops: 2,
            accept: (event, config, flow) => {
                seen.accepted.push({ type: event.type, flow: flow.name });
                return event.data.ok === true ? { input: { x: event.data.x, kind: config.kind ?? 'started' } } : undefined;
            },
        },
    };
    return [hold, trigger];
}

interface World {
    cli: CliServerResult;
    flows: CliFlowsPluginResult;
    seen: { accepted: unknown[] };
}
const worlds: World[] = [];
afterEach(async () => {
    for (const w of worlds.splice(0)) {
        await w.flows.dispose();
        w.cli.eventSocketManager.dispose();
        w.cli.logSocketManager.dispose();
    }
});

async function start(order: Array<'demo' | 'flows'> = ['demo', 'flows']): Promise<World> {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const seen = { accepted: [] as unknown[] };
    const demo = { prefix: '/api/v1/qcli/demo', router: express.Router(), flowSteps: { plugin: 'demo', steps: demoSteps(seen) } };
    const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).build();
    for (const name of order) cli.mountPlugin(name === 'demo' ? demo : flows);
    await flows.ready;
    await cli.startEvents();
    const world = { cli, flows, seen };
    worlds.push(world);
    return world;
}

async function publish(w: World, name: string, nodes: object[], permissions: string[] = [], wires: object[] = edges): Promise<string> {
    const flow = await w.flows.service.create(SYSTEM_CALLER, { name, definition: { schema: 1, permissions, nodes, edges: wires } });
    expect(flow.issues.filter((i) => i.severity === 'error')).toEqual([]);
    await w.flows.service.publish(SYSTEM_CALLER, flow.id, {});
    await w.flows.service.setEnabled(SYSTEM_CALLER, flow.id, true);
    return flow.id;
}

const runsOf = async (w: World, flowId: string) => (await w.flows.service.runs(SYSTEM_CALLER, { flow: flowId, size: 50 })).items;
async function finished(w: World, runId: string) {
    return until(async () => {
        const run = await w.flows.service.run(SYSTEM_CALLER, runId);
        return ['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status) ? run : undefined;
    });
}

describe.each([
    ['plugin first', ['demo', 'flows'] as Array<'demo' | 'flows'>],
    ['flows first', ['flows', 'demo'] as Array<'demo' | 'flows'>],
])('a step that parks on events (%s)', (_label, order) => {
    it('an event that resolves leaves by its port with its output; one that does not keeps the run waiting; the visit leaves no row behind', async () => {
        const w = await start(order);
        const id = await publish(w, 'holder', nodesFor('demo.hold', { key: 'k1' }), []);
        const { runId } = await w.flows.service.startRun('holder', {}, SYSTEM_CALLER);
        await until(async () => (await w.flows.service.run(SYSTEM_CALLER, runId)).status === 'waiting');
        expect(await w.flows.store.eventWaitsOfTypes(['demo:ping', 'demo:gone'])).toHaveLength(2);
        await w.cli.eventBus.publish('demo:ping', { key: 'k1', value: 1 }, {} as never);
        await w.cli.eventBus.publish('demo:ping', { key: 'other', value: 5 }, {} as never);
        await sleep(300);
        expect((await w.flows.service.run(SYSTEM_CALLER, runId)).status).toBe('waiting');
        await w.cli.eventBus.publish('demo:ping', { key: 'k1', value: 2 }, {} as never);
        const run = await finished(w, runId);
        expect(run.status).toBe('completed');
        expect(run.output).toMatchObject({ port: 'out', got: { value: 2, flow: 'holder' } });
        await until(async () => (await w.flows.store.eventWaitsOfTypes(['demo:ping', 'demo:gone'])).length === 0);
        expect(await runsOf(w, id)).toHaveLength(1);
    });

    it('a second event type of the same wait leaves by another port; a wait that passes its time leaves by timeout', async () => {
        const w = await start(order);
        await publish(w, 'holder', nodesFor('demo.hold', { key: 'k2' }));
        const a = (await w.flows.service.startRun('holder', {}, SYSTEM_CALLER)).runId;
        await until(async () => (await w.flows.service.run(SYSTEM_CALLER, a)).status === 'waiting');
        await w.cli.eventBus.publish('demo:gone', { key: 'k2' }, {} as never);
        expect((await finished(w, a)).output).toMatchObject({ port: 'deleted' });
        await publish(w, 'short', nodesFor('demo.hold', { key: 'k3', timeout: '1s' }));
        const b = (await w.flows.service.startRun('short', {}, SYSTEM_CALLER)).runId;
        expect((await finished(w, b)).output).toMatchObject({ port: 'timeout' });
    });

    it('a trigger type of a plugin starts a run with the input accept gave, only for events accept takes, and drops an event as deep as maxHops', async () => {
        const w = await start(order);
        const id = await publish(w, 'starter', nodesFor('control.set', { values: {} }, { type: 'trigger.demo', config: { kind: 'started' } }).slice(0, 3), [], edges.slice(0, 2));
        await until(() => w.flows.triggers.index.match('demo:started').length > 0 || undefined);
        await w.cli.eventBus.publish('demo:started', { ok: false, x: 0 }, {} as never);
        await w.cli.eventBus.publish('demo:started', { ok: true, x: 7 }, {} as never);
        await w.cli.eventBus.publish('demo:other', { ok: true, x: 8 }, {} as never);
        await w.cli.eventBus.publish('demo:started', { ok: true, x: 9 }, {} as never, { hops: 2 } as never);
        await until(async () => (await runsOf(w, id)).length >= 1);
        await sleep(300);
        const runs = await runsOf(w, id);
        expect(runs).toHaveLength(1);
        const run = await w.flows.service.run(SYSTEM_CALLER, runs[0].id);
        expect(run.input).toEqual({ x: 7, kind: 'started' });
        expect(w.seen.accepted.map((a: any) => a.type)).toEqual(['demo:started', 'demo:started']);
        // the flow list shows the trigger's type
        expect((await w.flows.service.get(SYSTEM_CALLER, id)).trigger.type).toBe('trigger.demo');
    });
});

describe('the My work provider flows registers with the service tasks', () => {
    const provider = (registered: MyWorkProvider[]) => ({ myWork: { register: (p: MyWorkProvider) => (registered.push(p), () => void registered.splice(registered.indexOf(p), 1)) } });
    const tasksPlugin = (registered: MyWorkProvider[]) => ({ prefix: '/api/v1/qcli/tasks-fake', router: express.Router(), shared: [{ name: 'tasks', value: provider(registered) }] });

    it.each([
        ['tasks first', ['tasks', 'flows']],
        ['flows first', ['flows', 'tasks']],
    ])('registers once, in either mounting order (%s), with kind approval and source flows', async (_label, order) => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const registered: MyWorkProvider[] = [];
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).build();
        for (const name of order) cli.mountPlugin(name === 'tasks' ? tasksPlugin(registered) : flows);
        await flows.ready;
        worlds.push({ cli, flows, seen: { accepted: [] } });
        expect(registered).toHaveLength(1);
        expect(registered[0]).toMatchObject({ source: 'flows', kinds: ['approval'] });
        expect(registered[0].invalidateOn).toEqual(['flow:task-created', 'flow:task-completed', 'flow:task-cancelled', 'flow:task-expired', 'flow:task-claimed']);
    });

    it('registers nothing when there is no tasks service', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).build();
        cli.mountPlugin(flows);
        await flows.ready;
        worlds.push({ cli, flows, seen: { accepted: [] } });
        expect(flows.service.stepCatalog(SYSTEM_CALLER).some((s) => s.group === 'Tasks')).toBe(false);
    });
});
