/** Parameters on flows (contract section 7b): the manual trigger's `params`, the schedule trigger's `input`, their YAML. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { startFlowsRig, type FlowsRig } from '../../scripts/flows-harness';
import { SYSTEM_CALLER } from '../../plugins/flows/index';

const V1 = '/api/v1/qcli/flows';
const open: FlowsRig[] = [];
afterEach(async () => {
    for (const r of open.splice(0)) await r.close();
});
const rig = async () => {
    // A scheduler that only keeps the jobs: schedule triggers are then available (the test fires them itself)
    const jobs = new Map<string, unknown>();
    const scheduler = { register: (_job: unknown, options: Record<string, unknown>) => (jobs.set(String(options.id), options), String(options.id)), unregister: (id: string) => jobs.delete(id), updateOptionsAsync: async () => undefined };
    const r = await startFlowsRig({ configure: (b) => b.setScheduler(scheduler as never) });
    open.push(r);
    return r;
};

const params = [
    { name: 'amount', type: 'number', required: true },
    { name: 'order', title: 'Order', type: 'string', default: 'none' },
    { name: 'level', type: 'select', options: ['low', 'high'], default: 'low' },
];
const manual = (config: object) => ({
    schema: 1,
    nodes: [{ id: 'trigger', type: 'trigger.manual', config }, { id: 'done', type: 'control.end', config: { output: { got: '{{ trigger.input }}' } } }],
    edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }],
});

describe('the manual trigger takes params', () => {
    it('both params and an input schema is an issue; a bad list is reported at its field on the trigger', async () => {
        const r = await rig();
        const issues = async (config: object) => (await r.flows.service.validate(SYSTEM_CALLER, (await r.flows.service.create(SYSTEM_CALLER, { name: `f${Math.random().toString(36).slice(2, 8)}`, definition: manual(config) })).id, {})).issues.map((i) => [i.nodeId, i.field]);
        expect(await issues({ params })).toEqual([]);
        expect(await issues({ params, inputSchema: { type: 'object' } })).toEqual([['trigger', 'inputSchema']]);
        expect(await issues({ params: [{ name: 'Bad', type: 'string' }] })).toEqual([['trigger', 'params.0.name']]);
        expect(await issues({ params: [{ name: 'a', type: 'select' }] })).toEqual([['trigger', 'params.0.options']]);
    });

    it('a run gets the checked values with the defaults as trigger.input; wrong values are 400 invalid_input with the field', async () => {
        const r = await rig();
        const flow = await r.publish('ask', manual({ params }), false);
        const started = await request(r.cli.app).post(`${V1}/ask/run`).send({ input: { amount: 12 } });
        expect(started.status).toBe(202);
        const run = await r.flows.service.waitForRun(SYSTEM_CALLER, started.body.runId, { pollMs: 10, timeoutMs: 10_000 });
        expect(run.status).toBe('completed');
        expect(run.input).toEqual({ amount: 12, order: 'none', level: 'low' });
        expect(run.output).toEqual({ got: { amount: 12, order: 'none', level: 'low' } });
        const bad = async (input: unknown) => {
            const res = await request(r.cli.app).post(`${V1}/ask/run`).send({ input });
            return [res.status, res.body.error, res.body.field];
        };
        expect(await bad({})).toEqual([400, 'invalid_input', 'amount']);
        expect(await bad({ amount: 'x' })).toEqual([400, 'invalid_input', 'amount']);
        expect(await bad({ amount: 1, level: 'mid' })).toEqual([400, 'invalid_input', 'level']);
        expect(await bad({ amount: 1, extra: true })).toEqual([400, 'invalid_input', 'extra']);
        void flow;
    });

    it('the flow detail carries inputSchema: built from params, or the written schema; absent when the trigger asks for nothing', async () => {
        const r = await rig();
        await r.publish('with-params', manual({ params }), false);
        await r.publish('with-schema', manual({ inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }), false);
        await r.publish('with-nothing', manual({}), false);
        const detail = async (name: string) => (await request(r.cli.app).get(`${V1}/${name}`)).body;
        expect((await detail('with-params')).inputSchema).toEqual({
            type: 'object',
            properties: { amount: { type: 'number', title: 'amount' }, order: { type: 'string', title: 'Order', default: 'none' }, level: { type: 'string', enum: ['low', 'high'], title: 'level', default: 'low' } },
            required: ['amount'],
        });
        expect((await detail('with-schema')).inputSchema).toEqual({ type: 'object', properties: { a: { type: 'string' } } });
        expect('inputSchema' in (await detail('with-nothing'))).toBe(false);
    });

    it('the raw input schema still works as before', async () => {
        const r = await rig();
        await r.publish('raw', manual({ inputSchema: { type: 'object', required: ['a'], properties: { a: { type: 'string' } } } }), false);
        expect((await request(r.cli.app).post(`${V1}/raw/run`).send({ input: {} })).status).toBe(400);
        expect((await request(r.cli.app).post(`${V1}/raw/run`).send({ input: { a: 'x' } })).status).toBe(202);
    });
});

describe('the schedule trigger takes input', () => {
    it('every run gets the fixed values as trigger.input, with scheduledAt', async () => {
        const r = await rig();
        const flow = await r.publish('nightly', {
            schema: 1,
            nodes: [{ id: 'trigger', type: 'trigger.schedule', config: { cron: '0 3 * * *', input: { target: 'reports', limit: 5 } } }, { id: 'done', type: 'control.end', config: { output: { target: '{{ trigger.input.target }}', limit: '{{ trigger.input.limit }}' } } }],
            edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }],
        });
        await r.flows.triggers.sync();
        const runId = await r.flows.triggers.fire(flow.id);
        expect(runId).toBeTruthy();
        const run = await r.flows.service.waitForRun(SYSTEM_CALLER, runId!, { pollMs: 10, timeoutMs: 10_000 });
        expect(run.input).toMatchObject({ target: 'reports', limit: 5, scheduledAt: expect.any(String) });
        expect(run.output).toEqual({ target: 'reports', limit: 5 });
    });
});

describe('YAML', () => {
    const yaml = (flow: string) => `name: ${flow}\ntrigger:\n  type: manual\n  params:\n    - name: amount\n      title: Amount\n      type: number\n      required: true\n    - name: note\n      type: text\nsteps:\n  - id: end\n    type: set\n    with:\n      values:\n        a: 1\n`;
    it('trigger.params and trigger.input are read, and written back in the order params then input_schema / cron, time_zone, input', async () => {
        const r = await rig();
        const text = `name: p\ntrigger:\n  type: manual\n  params:\n    - name: amount\n      title: Amount\n      type: number\n      required: true\n    - name: note\n      type: text\nsteps:\n  - id: s\n    type: set\n    with:\n      values: { a: 1 }\n`;
        void yaml;
        const read = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: text });
        expect(read.errors).toEqual([]);
        expect(read.flows[0].definition.nodes[0].config).toEqual({ params: [{ name: 'amount', title: 'Amount', type: 'number', required: true }, { name: 'note', type: 'text' }] });
        await r.flows.service.importYaml(SYSTEM_CALLER, { yaml: text });
        const out = (await r.flows.service.toYaml(SYSTEM_CALLER, { ids: ['p'] })).yaml;
        expect(out).toContain('trigger:\n  type: manual\n  params:\n    - name: amount\n      title: Amount\n      type: number\n      required: true\n    - name: note\n      type: text\n');
        const again = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: out });
        expect(again.errors).toEqual([]);

        const sched = `name: s\ntrigger:\n  type: schedule\n  cron: "0 3 * * *"\n  time_zone: Europe/Bucharest\n  input:\n    target: reports\nsteps:\n  - id: s\n    type: set\n    with:\n      values: { a: 1 }\n`;
        const sRead = await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: sched });
        expect(sRead.errors).toEqual([]);
        expect(sRead.flows[0].definition.nodes[0].config).toEqual({ cron: '0 3 * * *', timeZone: 'Europe/Bucharest', input: { target: 'reports' } });
        await r.flows.service.importYaml(SYSTEM_CALLER, { yaml: sched });
        const sOut = (await r.flows.service.toYaml(SYSTEM_CALLER, { ids: ['s'] })).yaml;
        expect(sOut).toContain('trigger:\n  type: schedule\n  cron: 0 3 * * *\n  time_zone: Europe/Bucharest\n  input:\n    target: reports\n');
        expect((await r.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: sOut })).errors).toEqual([]);
    });
});
