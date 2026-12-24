/** The built-in blocks of section 7d: log, check, loop, wait for an event, run a flow, webhook. */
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
    await r.publish(name, definition, false);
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
