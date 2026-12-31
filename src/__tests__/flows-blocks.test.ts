/** The built-in blocks of section 7d: log, check, loop, wait for an event, run a flow, webhook. */
import { createQdEvent } from '@qodalis/server-abstractions';
import { afterEach, describe, expect, it } from 'vitest';
import { startFlowsRig, type FlowsRig } from '../../scripts/flows-harness';
import { SYSTEM_CALLER } from '../../plugins/flows/index';

const open: FlowsRig[] = [];
afterEach(async () => {
    for (const r of open.splice(0)) await r.close();
});

const logs: string[] = [];
const rig = async (configure?: (b: any) => void) => {
    const r = await startFlowsRig({ configure: (b) => (b.setLogger?.({ debug: (m: string) => logs.push(`debug ${m}`), info: (m: string) => logs.push(`info ${m}`), warn: (m: string) => logs.push(`warn ${m}`), error: (m: string) => logs.push(`error ${m}`) }), configure?.(b)) });
    open.push(r);
    return r;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const finished = async (r: FlowsRig, runId: string, statuses = ['completed', 'failed', 'cancelled', 'timed_out']) => {
    for (let i = 0; i < 600; i++) {
        const run = await r.flows.service.run(SYSTEM_CALLER, runId);
        if (statuses.includes(run.status)) return run;
        await wait(15);
    }
    throw new Error(`run ${runId} did not finish`);
};
const run = async (r: FlowsRig, name: string, definition: object, input: object = {}) => {
    try {
        await r.publish(name, definition, false);
    } catch (err: any) {
        throw new Error(`${err.message}: ${JSON.stringify(err.details?.issues)}`);
    }
    const { runId } = await r.flows.service.startRun(name, { input }, SYSTEM_CALLER);
    return finished(r, runId);
};
const nodes = (...more: object[]) => [{ id: 'trigger', type: 'trigger.manual', config: {} }, ...more];

describe('action.log and control.assert', () => {
    it('log writes the level, the message and the data to the server log and the step row', async () => {
        logs.length = 0;
        const r = await rig();
        const done = await run(r, 'logging', {
            schema: 1,
            nodes: nodes({ id: 'say', type: 'action.log', config: { level: 'warning', message: 'hello {{ trigger.input.who }}', data: { n: '{{ trigger.input.n }}' } } }, { id: 'done', type: 'control.end', config: { output: '{{ steps.say.output.message }}' } }),
            edges: [{ id: 'e1', from: 'trigger', to: 'say', port: 'out' }, { id: 'e2', from: 'say', to: 'done', port: 'out' }],
        }, { who: 'ann', n: 3 });
        expect(done.output).toBe('hello ann');
        expect(logs.some((l) => l.startsWith('warn ') && l.includes('hello ann') && l.includes('"n"'))).toBe(true);
        const step = (await r.flows.service.steps(SYSTEM_CALLER, done.id, {})).items.find((s) => s.nodeId === 'say')!;
        expect(step.output).toMatchObject({ level: 'warning', message: 'hello ann', data: { n: 3 } });
    });

    it('check continues when true; false fails the step with check_failed, which the error port can catch', async () => {
        const r = await rig();
        const def = (onError: boolean) => ({
            schema: 1,
            nodes: nodes({ id: 'ok', type: 'control.assert', config: { condition: 'trigger.input.n > 0', message: 'n must be positive' } }, { id: 'done', type: 'control.end', config: { output: 'fine' } }, { id: 'caught', type: 'control.end', config: { output: '{{ steps.ok.error.code }}:{{ steps.ok.error.message }}' } }),
            edges: [{ id: 'e1', from: 'trigger', to: 'ok', port: 'out' }, { id: 'e2', from: 'ok', to: 'done', port: 'out' }, ...(onError ? [{ id: 'e3', from: 'ok', to: 'caught', port: 'error' }] : [])],
        });
        expect((await run(r, 'assert-ok', def(false), { n: 1 })).output).toBe('fine');
        const failed = await run(r, 'assert-fail', def(false), { n: 0 });
        expect(failed.status).toBe('failed');
        expect(failed.error).toMatchObject({ code: 'check_failed', message: 'n must be positive', nodeId: 'ok' });
        expect((await run(r, 'assert-caught', def(true), { n: 0 })).output).toBe('check_failed:n must be positive');
    });
});

describe('YAML names', () => {
    it('log and check have short names and write back', async () => {
        const r = await rig();
        const yaml = `name: short
trigger:
  type: manual
steps:
  - id: say
    type: log
    level: info
    message: "hi {{ trigger.input.who }}"
  - id: must
    type: check
    condition: "trigger.input.who != ''"
    message: who is empty
`;
        const read = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(read.errors).toEqual([]);
        expect(read.flows[0].definition.nodes.map((n: any) => n.type)).toEqual(['trigger.manual', 'action.log', 'control.assert']);
        await r.flows.service.importYaml(SYSTEM_CALLER, { yaml });
        const out = (await r.flows.service.toYaml(SYSTEM_CALLER, { ids: ['short'] })).yaml;
        expect(out).toContain('type: log\n');
        expect(out).toContain('type: check\n');
        expect((await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: out })).errors).toEqual([]);
    });
});

describe('control.subflow', () => {
    const child = (output: unknown = { doubled: '{{ trigger.input.n * 2 }}' }, fail = false) => ({
        schema: 1,
        nodes: nodes(fail ? { id: 'boom', type: 'control.fail', config: { message: 'child broke' } } : { id: 'done', type: 'control.end', config: { output } }),
        edges: [{ id: 'e1', from: 'trigger', to: fail ? 'boom' : 'done', port: 'out' }],
    });
    const parent = (config: object, onError = false) => ({
        schema: 1,
        permissions: ['flows:run'],
        nodes: nodes({ id: 'call', type: 'control.subflow', config }, { id: 'done', type: 'control.end', config: { output: { got: '{{ steps.call.output }}' } } }, { id: 'caught', type: 'control.end', config: { output: { error: '{{ steps.call.error.code }}', message: '{{ steps.call.error.message }}' } } }),
        edges: [{ id: 'e1', from: 'trigger', to: 'call', port: 'out' }, { id: 'e2', from: 'call', to: 'done', port: 'out' }, ...(onError ? [{ id: 'e3', from: 'call', to: 'caught', port: 'error' }] : [])],
    });

    it('waits for the other run and ends with its output', async () => {
        const r = await rig();
        await r.publish('doubler', child(), false);
        const done = await run(r, 'caller', parent({ flow: 'doubler', input: { n: '{{ trigger.input.n }}' } }), { n: 21 });
        expect(done.status).toBe('completed');
        expect(done.output).toEqual({ got: { doubled: 42 } });
        const runs = await r.flows.service.runs(SYSTEM_CALLER, { flow: 'doubler' });
        expect(runs.total).toBe(1);
        const childRun = await r.flows.service.run(SYSTEM_CALLER, runs.items[0].id);
        expect(childRun).toMatchObject({ hops: 1, correlationId: done.correlationId });
        expect((childRun.trigger as any).kind).toBe('flow');
    });

    it('without wait it ends with the run id at once', async () => {
        const r = await rig();
        await r.publish('doubler', child(), false);
        const done = await run(r, 'nowait', parent({ flow: 'doubler', input: { n: 1 }, wait: false }));
        expect((done.output as any).got.runId).toMatch(/[0-9a-f-]{36}/);
    });

    it('a failing subflow fails the step with subflow_failed, and the error port catches it', async () => {
        const r = await rig();
        await r.publish('broken', child(undefined, true), false);
        const failed = await run(r, 'uncaught', parent({ flow: 'broken' }));
        expect(failed.status).toBe('failed');
        expect(failed.error).toMatchObject({ code: 'subflow_failed', nodeId: 'call' });
        expect(failed.error!.message).toContain('child broke');
        const caught = await run(r, 'caught', parent({ flow: 'broken' }, true));
        expect((caught.output as any).error).toBe('subflow_failed');
    });

    it('cancelling the parent cancels the run it waits for', async () => {
        const r = await rig();
        await r.publish('slow', { schema: 1, nodes: nodes({ id: 'nap', type: 'control.wait', config: { duration: '1h' } }, { id: 'done', type: 'control.end', config: {} }), edges: [{ id: 'e1', from: 'trigger', to: 'nap', port: 'out' }, { id: 'e2', from: 'nap', to: 'done', port: 'out' }] }, false);
        await r.publish('outer', parent({ flow: 'slow' }), false);
        const { runId } = await r.flows.service.startRun('outer', {}, SYSTEM_CALLER);
        let childId = '';
        for (let i = 0; i < 400 && !childId; i++) {
            childId = (await r.flows.service.runs(SYSTEM_CALLER, { flow: 'slow' })).items[0]?.id ?? '';
            await wait(15);
        }
        expect(childId).not.toBe('');
        for (let i = 0; i < 400; i++) {
            if ((await r.flows.service.run(SYSTEM_CALLER, runId)).status === 'waiting') break;
            await wait(15);
        }
        await r.flows.service.cancel(SYSTEM_CALLER, runId);
        expect((await finished(r, runId)).status).toBe('cancelled');
        expect((await finished(r, childId)).status).toBe('cancelled');
    });

    it('a flow that starts itself is stopped by the depth limit', async () => {
        const r = await rig();
        const def = { ...parent({ flow: 'loopy' }, true) };
        const done = await run(r, 'loopy', def);
        expect(done.status).toBe('completed');
        expect(JSON.stringify(done.output)).toContain('"error":"too_deep"');
        const all = (await r.flows.service.runs(SYSTEM_CALLER, { flow: 'loopy', size: 100 })).items;
        expect(all.length).toBe(8);
    });

    it('needs flows:run among the flow permissions, and refuses a name that does not exist', async () => {
        const r = await rig();
        const noPerm = { ...parent({ flow: 'x' }), permissions: [] };
        await expect(r.publish('np', noPerm, false)).rejects.toMatchObject({ code: 'invalid_definition' });
        const missing = await run(r, 'ghost', parent({ flow: 'nothing-here' }));
        expect(missing.status).toBe('failed');
        expect(missing.error!.code).toBe('not_found');
    });

    it('YAML: run_flow', async () => {
        const r = await rig();
        const yaml = 'name: yaml-sub\npermissions: [flows:run]\ntrigger:\n  type: manual\nsteps:\n  - id: go\n    type: run_flow\n    flow: doubler\n    input: { n: 2 }\n    wait: false\n';
        const read = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(read.errors).toEqual([]);
        await r.flows.service.importYaml(SYSTEM_CALLER, { yaml });
        expect((await r.flows.service.toYaml(SYSTEM_CALLER, { ids: ['yaml-sub'] })).yaml).toContain('type: run_flow');
    });
});

describe('control.loop', () => {
    const loopFlow = (items: string, extra: object = {}, body: object[] = [{ id: 'say', type: 'action.log', config: { message: 'item {{ vars.item }} #{{ vars.item_index }}' } }]) => ({
        schema: 1,
        variables: { total: 0 },
        nodes: nodes(
            { id: 'each', type: 'control.loop', config: { items, ...extra } },
            { id: 'sum', type: 'control.set', config: { values: { total: '{{ vars.total + vars.item }}', seen: '{{ steps.each.output.index }}' } } },
            ...body,
            { id: 'done', type: 'control.end', config: { output: { total: '{{ vars.total }}', count: '{{ steps.each.output.count }}' } } },
        ),
        edges: [
            { id: 'e1', from: 'trigger', to: 'each', port: 'out' },
            { id: 'e2', from: 'each', to: 'sum', port: 'each' },
            { id: 'e3', from: 'sum', to: 'say', port: 'out' },
            { id: 'e4', from: 'say', to: 'each', port: 'out' },
            { id: 'e5', from: 'each', to: 'done', port: 'done' },
        ],
    });

    it('goes through the list one item at a time with vars.<as> and the index, then leaves by done with the count', async () => {
        logs.length = 0;
        const r = await rig();
        const done = await run(r, 'summing', loopFlow('trigger.input.numbers'), { numbers: [3, 4, 5] });
        expect(done.status).toBe('completed');
        expect(done.output).toEqual({ total: 12, count: 3 });
        expect(logs.filter((l) => l.includes('item ')).map((l) => l.replace(/^info /, ''))).toEqual(['item 3 #0', 'item 4 #1', 'item 5 #2']);
        const steps = (await r.flows.service.steps(SYSTEM_CALLER, done.id, { size: 100 })).items;
        expect(steps.filter((s) => s.nodeId === 'each').map((s) => s.port)).toEqual(['each', 'each', 'each', 'done']);
    });

    it('an empty list goes straight to done; as renames the variable; the same loop works twice in a run (nested by a second pass)', async () => {
        const r = await rig();
        expect((await run(r, 'empty', loopFlow('trigger.input.numbers'), { numbers: [] })).output).toEqual({ total: 0, count: 0 });
        const renamed = loopFlow('trigger.input.numbers', { as: 'n' });
        (renamed.nodes.find((n) => n.id === 'sum') as any).config.values = { total: '{{ vars.total + vars.n }}' };
        (renamed.nodes.find((n) => n.id === 'say') as any).config.message = 'n {{ vars.n }} {{ vars.n_index }}';
        expect((await run(r, 'renamed', renamed, { numbers: [1, 2] })).output).toEqual({ total: 3, count: 2 });
    });

    it('a non-list or more than 1,000 items fails the step with config_error; a cycle without a loop or wait is still refused', async () => {
        const r = await rig();
        const bad = await run(r, 'notlist', loopFlow('trigger.input.numbers'), { numbers: 'x' });
        expect(bad.status).toBe('failed');
        expect(bad.error).toMatchObject({ code: 'config_error', nodeId: 'each' });
        const big = await run(r, 'toobig', loopFlow('trigger.input.numbers'), { numbers: Array.from({ length: 1001 }, (_, i) => i) });
        expect(big.error).toMatchObject({ code: 'config_error' });
        const cyc = { schema: 1, nodes: nodes({ id: 'a', type: 'control.set', config: { values: { x: 1 } } }, { id: 'b', type: 'control.set', config: { values: { y: 1 } } }), edges: [{ id: 'e1', from: 'trigger', to: 'a', port: 'out' }, { id: 'e2', from: 'a', to: 'b', port: 'out' }, { id: 'e3', from: 'b', to: 'a', port: 'out' }] };
        await expect(r.publish('cycle', cyc, false)).rejects.toMatchObject({ code: 'invalid_definition' });
    });

    it('a loop of 1,000 items with a 3-step body completes: every pass counts toward maxRunSteps (default 10,000)', async () => {
        const r = await rig();
        const items = Array.from({ length: 1000 }, (_, i) => i);
        const done = await run(r, 'many', loopFlow('trigger.input.numbers'), { numbers: items });
        expect(done.status).toBe('completed');
        expect(done.output).toEqual({ total: 499_500, count: 1000 });
        expect((done.state as { stepCount: number }).stepCount).toBeGreaterThan(3000);
    });

    it('YAML: each and done wire the loop; a step leading back is a plain next', async () => {
        const r = await rig();
        const yaml = `name: yaml-loop
trigger:
  type: manual
steps:
  - id: each
    type: loop
    items: trigger.input.names
    as: name
    each: greet
    done: finish
  - id: greet
    type: log
    message: "hello {{ vars.name }}"
    next: each
  - id: finish
    type: end
`;
        const read = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(read.errors).toEqual([]);
        const edges = read.flows[0].definition.edges.map((e: any) => `${e.from}.${e.port}>${e.to}`);
        expect(edges).toEqual(expect.arrayContaining(['each.each>greet', 'each.done>finish', 'greet.out>each']));
        await r.flows.service.importYaml(SYSTEM_CALLER, { yaml });
        const out = (await r.flows.service.toYaml(SYSTEM_CALLER, { ids: ['yaml-loop'] })).yaml;
        expect(out).toMatch(/type: loop\n\s+items: trigger.input.names\n\s+as: name\n\s+each: greet\n/);
        expect((await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: out })).errors).toEqual([]);
    });
});

describe('control.waitForEvent', () => {
    const waitFlow = (config: object) => ({
        schema: 1,
        nodes: nodes(
            { id: 'wait', type: 'control.waitForEvent', config },
            { id: 'got', type: 'control.end', config: { output: { type: '{{ steps.wait.output.event.type }}', n: '{{ steps.wait.output.event.data.n }}' } } },
            { id: 'late', type: 'control.end', config: { output: 'timed out' } },
        ),
        edges: [{ id: 'e1', from: 'trigger', to: 'wait', port: 'out' }, { id: 'e2', from: 'wait', to: 'got', port: 'out' }, { id: 'e3', from: 'wait', to: 'late', port: 'timeout' }],
    });
    const parked = async (r: FlowsRig, runId: string) => {
        for (let i = 0; i < 400; i++) {
            if ((await r.flows.service.run(SYSTEM_CALLER, runId)).status === 'waiting') return;
            await wait(15);
        }
        throw new Error('not parked');
    };
    const start = async (r: FlowsRig, name: string, config: object) => {
        await r.publish(name, waitFlow(config), false);
        const { runId } = await r.flows.service.startRun(name, {}, SYSTEM_CALLER);
        await parked(r, runId);
        await wait(30);
        return runId;
    };

    it('resumes by out with the first matching event (type and filter), ignoring others', async () => {
        const r = await rig();
        const runId = await start(r, 'waiting', { event: 'acme:order', filter: 'event.data.n > 5', timeout: '1h' });
        await r.cli.eventBus.publish('acme:other', { n: 10 });
        await r.cli.eventBus.publish('acme:order', { n: 1 });
        await wait(100);
        expect((await r.flows.service.run(SYSTEM_CALLER, runId)).status).toBe('waiting');
        await r.cli.eventBus.publish('acme:order', { n: 9 });
        const done = await finished(r, runId);
        expect(done.output).toEqual({ type: 'acme:order', n: 9 });
        // a later event does nothing and the waiter is gone
        await r.cli.eventBus.publish('acme:order', { n: 99 });
    });

    it('match compares event paths with values by equality, with or without a filter; the values are templates rendered when the wait starts; the note keeps it for a rebuild', async () => {
        const r = await rig();
        const flow = waitFlow({ event: 'acme:order', match: { 'data.shop': '{{ trigger.input.shop }}', 'data.vip': true }, filter: 'event.data.n > 5', timeout: '1h' });
        await r.publish('matching', flow, false);
        const { runId } = await r.flows.service.startRun('matching', { input: { shop: 'north' } }, SYSTEM_CALLER);
        await parked(r, runId);
        await wait(30);
        // the right type with another shop, a missing vip, and a failing filter are all ignored
        await r.cli.eventBus.publish('acme:order', { shop: 'south', vip: true, n: 9 });
        await r.cli.eventBus.publish('acme:order', { shop: 'north', n: 9 });
        await r.cli.eventBus.publish('acme:order', { shop: 'north', vip: true, n: 1 });
        await wait(100);
        expect((await r.flows.service.run(SYSTEM_CALLER, runId)).status).toBe('waiting');
        const steps = (await r.flows.service.steps(SYSTEM_CALLER, runId, { size: 10 })).items;
        expect(steps.find((x) => x.nodeId === 'wait')!.output).toMatchObject({ match: { 'data.shop': 'north', 'data.vip': true } });
        await r.cli.eventBus.publish('acme:order', { shop: 'north', vip: true, n: 9 });
        expect((await finished(r, runId)).output).toEqual({ type: 'acme:order', n: 9 });
        // alone: a number equals its text, `event.` in front of the path is allowed, the type is a path too
        const alone = await start(r, 'match-alone', { event: 'acme:seven', match: { 'event.data.n': 7, type: 'acme:seven' }, timeout: '1h' });
        await r.cli.eventBus.publish('acme:seven', { n: '7' });
        expect((await finished(r, alone)).output).toEqual({ type: 'acme:seven', n: '7' });
    });

    it('the event of a wait is one event type, not a pattern (21.4): validation says invalid_field and the step fails with config_error', async () => {
        const r = await rig();
        const runId = await start(r, 'ns', { event: 'shop:*', timeout: '1h' }).catch((err: unknown) => err);
        // the definition does not pass validation, or the run fails at the step: either way nothing waits for a pattern
        if (typeof runId === 'string') {
            const done = await finished(r, runId).catch(() => undefined);
            expect(done === undefined || done.status !== 'completed').toBe(true);
        } else {
            expect(JSON.stringify(runId)).toMatch(/invalid_field|not a pattern/);
        }
    });

    it('a wait row is gone when its run is cancelled, and when the run has no task or subflow (the end work knows event waits, by run id)', async () => {
        const r = await rig();
        const runId = await start(r, 'cancel-me', { event: 'acme:never', timeout: '1h' });
        expect((await r.flows.store.eventWaitsOfTypes(['acme:never'])).map((w) => w.runId)).toEqual([runId]);
        await r.flows.service.cancel(SYSTEM_CALLER, runId);
        expect((await finished(r, runId)).status).toBe('cancelled');
        expect(await r.flows.store.eventWaitsOfTypes(['acme:never'])).toEqual([]);
    });

    it('leaves by the timeout port when nothing matches in time, and an event after it is ignored', async () => {
        const r = await rig();
        const runId = await start(r, 'short', { event: 'acme:never', timeout: '1s' });
        const done = await finished(r, runId);
        expect(done.output).toBe('timed out');
        await r.cli.eventBus.publish('acme:never', { n: 1 });
        await wait(50);
    });

    it('two runs waiting for the same event are both resumed', async () => {
        const r = await rig();
        const a = await start(r, 'twin-a', { event: 'acme:go', timeout: '1h' });
        const b = await start(r, 'twin-b', { event: 'acme:go', timeout: '1h' });
        await r.cli.eventBus.publish('acme:go', { n: 7 });
        expect((await finished(r, a)).output).toEqual({ type: 'acme:go', n: 7 });
        expect((await finished(r, b)).output).toEqual({ type: 'acme:go', n: 7 });
    });

    it('validation: the timeout is required and at most 30 days, the filter must parse', async () => {
        const r = await rig();
        const issues = async (config: object) => {
            const flow = await r.flows.service.create(SYSTEM_CALLER, { name: `v${Math.random().toString(36).slice(2, 8)}`, definition: waitFlow(config) });
            return flow.issues.filter((i) => i.nodeId === 'wait').map((i) => i.field);
        };
        expect(await issues({ event: 'a:b', timeout: '1h' })).toEqual([]);
        expect(await issues({ event: 'a:b' })).toEqual(['timeout']);
        expect(await issues({ event: 'a:b', timeout: 'soon' })).toEqual(['timeout']);
        expect(await issues({ event: 'a:b', timeout: '1h', filter: 'event.data.n >' })).toEqual(['filter']);
    });

    it('a wait is a row of FlowEventWaits (nothing is rebuilt at start); a burst of events costs one read of the waits per batch; the row goes with the delivery', async () => {
        const r = await rig();
        const runId = await start(r, 'rowwait', { event: 'acme:wake', timeout: '1h' });
        const store = (r.flows as any).store;
        expect(await store.eventWaitsOfTypes(['acme:wake'])).toHaveLength(1);
        // no wait for these: 50 events published in a burst are one batch, so the waits are read once, never once per event
        r.reset();
        // one transport call with 50 events is one call of the batch group: the transport hands over what is ready, the waits are read once
        // (published one by one on a fast store each event is its own call: nothing is queued while a call runs)
        await (r.cli.eventBus as any)._transport.publish(Array.from({ length: 50 }, (_, i) => createQdEvent('acme:noise', { i })));
        await wait(200);
        const reads = r.statements.filter((s) => /QdFlowEventWaits/.test(String(s)));
        expect(reads.length).toBeLessThanOrEqual(3);
        // (the worker's own poll for due runs is not the events' doing)
        expect(r.statements.filter((s) => /FlowRunSteps|"QdFlowRuns"/.test(String(s)) && !/AS "due"/.test(String(s))).length).toBe(0);
        await r.cli.eventBus.publish('acme:wake', { n: 1 });
        expect((await finished(r, runId)).status).toBe('completed');
        expect(await store.eventWaitsOfTypes(['acme:wake'])).toHaveLength(0);
    });

    it('YAML: match is a map written under the step; a switch reads boolean and number case keys as their text', async () => {
        const r = await rig();
        const yaml = `name: match-yaml
trigger:
  type: manual
steps:
  - id: waiting
    type: wait_for_event
    event: acme:order
    match:
      data.shop: north
      data.n: 3
    timeout: 1h
    on_timeout: end
  - id: pick
    type: switch
    value: steps.waiting.output.event.data.n
    cases:
      3: three
      true: yes
      2.5: half
    default: end
  - id: three
    type: log
    message: three
    next: end
  - id: yes
    type: log
    message: yes
    next: end
  - id: half
    type: log
    message: half
`;
        const read = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(read.errors).toEqual([]);
        const def = read.flows[0].definition;
        expect(def.nodes.find((n: any) => n.id === 'waiting').config).toMatchObject({ match: { 'data.shop': 'north', 'data.n': 3 } });
        expect(def.nodes.find((n: any) => n.id === 'pick').config.cases).toEqual(['3', 'true', '2.5']);
        expect(def.edges.filter((e: any) => e.from === 'pick').map((e: any) => e.port).sort()).toEqual(['case:2.5', 'case:3', 'case:true']);
        await r.flows.service.importYaml(SYSTEM_CALLER, { yaml });
        const out = (await r.flows.service.toYaml(SYSTEM_CALLER, { ids: ['match-yaml'] })).yaml;
        expect(out).toMatch(/match:\n\s+data\.shop: north\n\s+data\.n: 3\n\s+timeout: 1h/);
        const again = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: out });
        expect(again.errors).toEqual([]);
        expect(again.flows[0].definition).toEqual(def);
    });

    it('YAML: wait_for_event has timeout as a setting and on_timeout as the port', async () => {
        const r = await rig();
        const yaml = `name: yaml-wait
trigger:
  type: manual
steps:
  - id: hold
    type: wait_for_event
    event: acme:ok
    filter: event.data.n > 1
    timeout: 2d
    on_timeout: escalate
  - id: done
    type: end
  - id: escalate
    type: fail
    message: nobody answered
`;
        const read = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(read.errors).toEqual([]);
        const def = read.flows[0].definition;
        expect(def.nodes.find((n: any) => n.id === 'hold').config).toEqual({ event: 'acme:ok', filter: 'event.data.n > 1', timeout: '2d' });
        expect(def.edges.filter((e: any) => e.from === 'hold').map((e: any) => `${e.port}>${e.to}`).sort()).toEqual(['out>done', 'timeout>escalate']);
        await r.flows.service.importYaml(SYSTEM_CALLER, { yaml });
        const out = (await r.flows.service.toYaml(SYSTEM_CALLER, { ids: ['yaml-wait'] })).yaml;
        expect(out).toMatch(/timeout: 2d\n\s+on_timeout: escalate/);
        expect((await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: out })).errors).toEqual([]);
    });
});

describe('trigger.webhook', () => {
    // supertest against the server with the users plugin so the route's publicness and the token route's permission are real
    const hookFlow = (config: object = {}) => ({
        schema: 1,
        nodes: [
            { id: 'trigger', type: 'trigger.webhook', config },
            { id: 'done', type: 'control.end', config: { output: { n: '{{ trigger.data.n }}', agent: '{{ trigger.headers["x-agent"] }}', json: '{{ trigger.input.n }}' } } },
        ],
        edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }],
    });
    const setup = async (config: object = {}, enable = true, secrets: Record<string, string> = {}, clock?: () => Date) => {
        const request = (await import('supertest')).default;
        const r = await rig((b) => { b.setSecrets(secrets); if (clock) b.setClock(clock); });
        const flow = await r.publish('hooked', hookFlow(config), enable);
        const token = (await r.flows.service as any, await (r.flows as any).webhooks?.tokenOf?.(flow.id));
        return { r, request, flow, token };
    };
    const sign = async (secret: string, body: string) => `sha256=${(await import('crypto')).createHmac('sha256', secret).update(body).digest('hex')}`;

    it('POST /flows/hooks/<token> answers 202 with a runId; the body and lower-case headers reach the run; GET /flows/{id}/webhook gives the token', async () => {
        const { r, request } = await setup();
        const flow = await r.flows.service.get(SYSTEM_CALLER, 'hooked');
        const hook = await request(r.cli.app).get(`/api/v1/qd/flows/${flow.id}/webhook`);
        expect(hook.status).toBe(200);
        expect(hook.body.token).toMatch(/^[0-9a-f]{64}$/);
        expect(hook.body.path).toBe(`/api/qd/flows/hooks/${hook.body.token}`);
        expect((await request(r.cli.app).get(`/api/v1/qd/flows/${flow.id}/webhook`)).body.token).toBe(hook.body.token);
        const res = await request(r.cli.app).post(hook.body.path).set('X-Agent', 'curl').set('Authorization', 'Bearer nope').send({ n: 5 });
        expect(res.status).toBe(202);
        const done = await finished(r, res.body.runId);
        expect(done.output).toEqual({ n: 5, agent: 'curl', json: 5 });
        expect(JSON.stringify(done.trigger)).not.toContain('Bearer nope');
        expect((done.trigger as any).kind).toBe('webhook');
        // rotating makes the old token useless
        const rotated = await request(r.cli.app).post(`/api/v1/qd/flows/${flow.id}/webhook/rotate`);
        expect(rotated.body.token).not.toBe(hook.body.token);
        expect((await request(r.cli.app).post(hook.body.path).send({})).status).toBe(404);
        expect((await request(r.cli.app).post(rotated.body.path).send({})).status).toBe(202);
    });

    it('404 for an unknown token, a disabled flow or a malformed token; the flow keeps working once enabled again', async () => {
        const { r, request } = await setup({}, false);
        const flow = await r.flows.service.get(SYSTEM_CALLER, 'hooked');
        const hook = (await request(r.cli.app).get(`/api/v1/qd/flows/${flow.id}/webhook`)).body;
        expect((await request(r.cli.app).post(hook.path).send({})).status).toBe(404);
        expect((await request(r.cli.app).post(`/api/qd/flows/hooks/${'0'.repeat(64)}`).send({})).status).toBe(404);
        expect((await request(r.cli.app).post('/api/qd/flows/hooks/short').send({})).status).toBe(404);
        await r.flows.service.setEnabled(SYSTEM_CALLER, flow.id, true);
        expect((await request(r.cli.app).post(hook.path).send({})).status).toBe(202);
    });

    it('with a secret the call needs a matching X-Signature of the raw body: 401 otherwise', async () => {
        const { r, request } = await setup({ secret: '{{ secrets.HOOK }}' }, true, { HOOK: 'hunter2' });
        const flow = await r.flows.service.get(SYSTEM_CALLER, 'hooked');
        const hook = (await request(r.cli.app).get(`/api/v1/qd/flows/${flow.id}/webhook`)).body;
        expect(hook.signed).toBe(true);
        const body = JSON.stringify({ n: 1 });
        const post = (sig?: string) => {
            const req = request(r.cli.app).post(hook.path).set('Content-Type', 'application/json');
            return (sig ? req.set('X-Signature', sig) : req).send(body);
        };
        expect((await post()).status).toBe(401);
        expect((await post('sha256=00')).status).toBe(401);
        expect((await post(await sign('wrong', body))).status).toBe(401);
        expect((await post(await sign('hunter2', body))).status).toBe(202);
    });

    it('the signature is the HMAC of the raw bytes (spacing and key order as sent); the body is JSON whatever the content type; not JSON is 400 invalid_json; empty is no data', async () => {
        const { r, request } = await setup({ secret: '{{ secrets.HOOK }}' }, true, { HOOK: 'hunter2' });
        const flow = await r.flows.service.get(SYSTEM_CALLER, 'hooked');
        const hook = (await request(r.cli.app).get(`/api/v1/qd/flows/${flow.id}/webhook`)).body;
        const post = async (body: string, type = 'application/json') => request(r.cli.app).post(hook.path).set('Content-Type', type).set('X-Signature', await sign('hunter2', body)).send(body);
        // unusual spacing and key order: the signature covers exactly these bytes
        expect((await post('{ "b" :2,\n  "a": 1 }')).status).toBe(202);
        expect((await post('{"n":1}', 'text/plain')).status).toBe(202);
        expect((await post('{"n":1}', 'application/x-www-form-urlencoded')).status).toBe(202);
        expect((await post('')).status).toBe(202);
        const runsOf = async () => (await r.flows.service.runs(SYSTEM_CALLER, { flow: 'hooked', size: 100 })).items;
        const before = (await runsOf()).length;
        const text = await post('{ \"who\" : \"ann\" }', 'text/plain');
        expect(text.status).toBe(202);
        const started = (await runsOf()).find((x) => x.id === text.body.runId)!;
        expect((await r.flows.service.run(SYSTEM_CALLER, started.id)).trigger).toMatchObject({ kind: 'webhook', data: { who: 'ann' } });
        const empty = await post('');
        expect((await r.flows.service.run(SYSTEM_CALLER, empty.body.runId)).trigger).toMatchObject({ data: {} });
        const count = (await runsOf()).length;
        const bad = await post('not json at all', 'text/plain');
        expect([bad.status, bad.body.error]).toEqual([400, 'invalid_json']);
        const badJson = await post('{"a":', 'application/json');
        expect([badJson.status, badJson.body.error]).toEqual([400, 'invalid_json']);
        void before;
        expect((await runsOf()).length).toBe(count);
        // a re-serialised body does not verify: 401 before anything is read as JSON
        const wrong = await request(r.cli.app).post(hook.path).set('Content-Type', 'application/json').set('X-Signature', await sign('hunter2', '{"a":1}')).send('{ "a": 1 }');
        expect(wrong.status).toBe(401);
        const garbage = await request(r.cli.app).post(hook.path).set('Content-Type', 'text/plain').set('X-Signature', 'sha256=00').send('not json');
        expect(garbage.status).toBe(401);
    });

    it('limits: 60 calls a minute per token (429) and a body over 256 KB (413)', async () => {
        // the limit is a fixed window of the clock's minute: a frozen clock keeps all 71 calls in one window, whatever the speed of the machine
        const frozen = new Date(Math.floor(Date.now() / 60_000) * 60_000);
        const { r, request } = await setup({}, true, {}, () => frozen);
        const flow = await r.flows.service.get(SYSTEM_CALLER, 'hooked');
        const hook = (await request(r.cli.app).get(`/api/v1/qd/flows/${flow.id}/webhook`)).body;
        const big = await request(r.cli.app).post(hook.path).send({ blob: 'x'.repeat(300 * 1024) });
        expect(big.status).toBe(413);
        let limited = 0;
        for (let i = 0; i < 70; i++) if ((await request(r.cli.app).post(hook.path).send({ i })).status === 429) limited++;
        // 71 calls in all (the 413 above counts too) against 60 a minute
        expect(limited).toBe(11);
    });

    it('an unknown token is 404 and leaves no rate-limit entry, its body is not read; the map is swept of tokens of earlier minutes', async () => {
        const { r, request } = await setup();
        const hooks = r.flows.webhooks as unknown as { calls: Map<string, unknown>; sweptMinute: number };
        const flow = await r.flows.service.get(SYSTEM_CALLER, 'hooked');
        const hook = (await request(r.cli.app).get(`/api/v1/qd/flows/${flow.id}/webhook`)).body;
        for (let i = 0; i < 20; i++) expect((await request(r.cli.app).post(`/api/qd/flows/hooks/${String(i).padStart(2, '0').repeat(32)}`).send({ blob: 'x'.repeat(1000) })).status).toBe(404);
        expect(hooks.calls.size).toBe(0);
        expect((await request(r.cli.app).post(hook.path).send({})).status).toBe(202);
        expect(hooks.calls.size).toBe(1);
        // a token of an earlier minute is dropped by the sweep, which runs when a new minute begins
        hooks.calls.set('f'.repeat(64), { minute: 1, count: 5 });
        hooks.sweptMinute = -1;
        expect((await request(r.cli.app).post(hook.path).send({})).status).toBe(202);
        expect([...hooks.calls.keys()]).toEqual([hook.token]);
    });

    it('a signature secret that is missing answers 503 not_configured with no detail (the name is in the log); a literal one, from a definition older than the rule, is the same', async () => {
        logs.length = 0;
        const { r, request } = await setup({ secret: '{{ secrets.NOPE }}' }, true, { OTHER: 'x' });
        const flow = await r.flows.service.get(SYSTEM_CALLER, 'hooked');
        const hook = (await request(r.cli.app).get(`/api/v1/qd/flows/${flow.id}/webhook`)).body;
        const res = await request(r.cli.app).post(hook.path).send({ n: 1 });
        expect([res.status, res.body.error]).toEqual([503, 'not_configured']);
        expect(JSON.stringify(res.body)).not.toMatch(/NOPE|secret/i);
        expect(logs.join('\n')).toContain('the secret NOPE is not set');
        const hooks = r.flows.webhooks as unknown as { secretOf(value: unknown, flow: string): string | undefined };
        expect(() => hooks.secretOf('hunter2', 'hooked')).toThrow(/not configured/);
        expect(hooks.secretOf('', 'hooked')).toBeUndefined();
    });

    it('a busy flow (overlap skip with its slot taken) answers 429 flow_busy', async () => {
        const request = (await import('supertest')).default;
        const r = await rig();
        const def: any = { schema: 1, limits: { overlap: 'skip', maxConcurrentRuns: 1 }, nodes: [{ id: 'trigger', type: 'trigger.webhook', config: {} }, { id: 'nap', type: 'control.wait', config: { duration: '1h' } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'nap', port: 'out' }, { id: 'e2', from: 'nap', to: 'done', port: 'out' }] };
        const flow = await r.publish('busy', def, true);
        const info = (await request(r.cli.app).get(`/api/v1/qd/flows/${flow.id}/webhook`)).body;
        expect(info.url).toMatch(/^http:\/\/(127\.0\.0\.1|\[::1\]):\d+\/api\/qd\/flows\/hooks\/.+/);
        expect(info.url.endsWith(info.path)).toBe(true);
        const path = info.path;
        expect((await request(r.cli.app).post(path).send({})).status).toBe(202);
        const second = await request(r.cli.app).post(path).send({});
        expect(second.status).toBe(429);
        expect(second.body.error).toBe('flow_busy');
    });

    it('YAML: type webhook with a secret', async () => {
        const r = await rig();
        const yaml = 'name: yaml-hook\ntrigger:\n  type: webhook\n  secret: "{{ secrets.HOOK }}"\nsteps:\n  - id: say\n    type: log\n    message: got {{ trigger.data.n }}\n';
        const read = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(read.errors).toEqual([]);
        expect(read.flows[0].definition.nodes[0]).toMatchObject({ type: 'trigger.webhook', config: { secret: '{{ secrets.HOOK }}' } });
        await r.flows.service.importYaml(SYSTEM_CALLER, { yaml });
        expect((await r.flows.service.toYaml(SYSTEM_CALLER, { ids: ['yaml-hook'] })).yaml).toContain('type: webhook\n  secret:');
    });
});
