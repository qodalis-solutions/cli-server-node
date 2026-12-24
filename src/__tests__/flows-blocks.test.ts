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
