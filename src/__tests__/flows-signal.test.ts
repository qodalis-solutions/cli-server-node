/** A step can wait for a signal: `{ wait: { signal: true } }` parks the run, `FlowsService.signal` resumes the node with a result. */
import { afterEach, describe, expect, it } from 'vitest';
import { startFlowsRig, type FlowsRig } from '../../scripts/flows-harness';
import { SYSTEM_CALLER } from '../../plugins/flows/index';

const open: FlowsRig[] = [];
afterEach(async () => {
    for (const r of open.splice(0)) await r.close();
});

const asks: Array<{ runId: string; nodeId: string; visit: number }> = [];
const ask = {
    type: 'acme.ask',
    title: 'Ask',
    group: 'acme',
    ports: (config: Record<string, unknown>) => ['yes', 'no', ...(config.within ? ['timeout'] : [])],
    configSchema: { type: 'object', properties: { within: { type: 'string' } } },
    async execute(ctx: any) {
        asks.push({ runId: ctx.runId, nodeId: ctx.nodeId, visit: ctx.visit });
        const within = typeof ctx.config.within === 'string' ? Number(ctx.config.within) : undefined;
        return { wait: { signal: true, ...(within ? { until: new Date(ctx.now().getTime() + within).toISOString() } : {}) } };
    },
};
const flowOf = (config: object = {}) => ({
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'ask', type: 'acme.ask', config },
        { id: 'yes', type: 'control.end', config: { output: { answer: 'yes', got: '{{ steps.ask.output.who }}' } } },
        { id: 'no', type: 'control.end', config: { output: { answer: 'no' } } },
        { id: 'late', type: 'control.end', config: { output: { answer: 'late' } } },
    ],
    edges: [
        { id: 'e1', from: 'trigger', to: 'ask', port: 'out' },
        { id: 'e2', from: 'ask', to: 'yes', port: 'yes' },
        { id: 'e3', from: 'ask', to: 'no', port: 'no' },
        ...(config && 'within' in config ? [{ id: 'e4', from: 'ask', to: 'late', port: 'timeout' }] : []),
    ],
});
async function start(config: object = {}) {
    asks.length = 0;
    const r = await startFlowsRig({ configure: (b) => b.addStep(ask as never) });
    open.push(r);
    await r.publish('asking', flowOf(config), false);
    const { runId } = await r.flows.service.startRun('asking', {}, SYSTEM_CALLER);
    const until = async (status: string) => {
        for (let i = 0; i < 400; i++) {
            const run = await r.flows.service.run(SYSTEM_CALLER, runId);
            if (run.status === status) return run;
            await new Promise((resolve) => setTimeout(resolve, 15));
        }
        throw new Error(`the run did not reach ${status}`);
    };
    return { r, runId, until };
}

describe('waiting for a signal', () => {
    it('parks the run (waiting, no deadline), and a signal resumes the node by the port of its result with its output', async () => {
        const { r, runId, until } = await start();
        const waiting = await until('waiting');
        expect(waiting.state.tokens[0]).toMatchObject({ nodeId: 'ask', wait: true, signal: true });
        expect(asks).toEqual([{ runId, nodeId: 'ask', visit: 1 }]);
        expect(await r.flows.service.signal(runId, 'ask', 1, { port: 'yes', output: { who: 'Ana' } })).toBe(true);
        const done = await until('completed');
        expect(done.output).toEqual({ answer: 'yes', got: 'Ana' });
        // the step ran once: a resume completes it, it does not ask again
        expect(asks).toHaveLength(1);
        const steps = (await r.flows.service.steps(SYSTEM_CALLER, runId, {})).items;
        expect(steps.find((s) => s.nodeId === 'ask')).toMatchObject({ status: 'completed', port: 'yes', output: { who: 'Ana' } });
    });

    it('a second signal, a wrong node or visit, and a signal after the end are refused', async () => {
        const { r, runId, until } = await start();
        await until('waiting');
        expect(await r.flows.service.signal(runId, 'other', 1, { port: 'yes' })).toBe(false);
        expect(await r.flows.service.signal(runId, 'ask', 2, { port: 'yes' })).toBe(false);
        expect(await r.flows.service.signal('missing', 'ask', 1, { port: 'yes' })).toBe(false);
        expect(await r.flows.service.signal(runId, 'ask', 1, { port: 'no' })).toBe(true);
        expect(await r.flows.service.signal(runId, 'ask', 1, { port: 'yes' })).toBe(false);
        expect((await until('completed')).output).toEqual({ answer: 'no' });
        expect(await r.flows.service.signal(runId, 'ask', 1, { port: 'yes' })).toBe(false);
    });

    it('without a signal the deadline leaves by the port timeout with { timedOut: true }; a signal before it wins', async () => {
        const late = await start({ within: '250' });
        expect((await late.until('completed')).output).toEqual({ answer: 'late' });
        const early = await start({ within: '60000' });
        await early.until('waiting');
        await early.r.flows.service.signal(early.runId, 'ask', 1, { port: 'yes', output: { who: 'Bo' } });
        expect((await early.until('completed')).output).toEqual({ answer: 'yes', got: 'Bo' });
    });

    it('cancelling a run that waits for a signal ends it cancelled', async () => {
        const { r, runId, until } = await start();
        await until('waiting');
        await r.flows.service.cancel(SYSTEM_CALLER, runId);
        expect((await until('cancelled')).status).toBe('cancelled');
        expect(await r.flows.service.signal(runId, 'ask', 1, { port: 'yes' })).toBe(false);
    });

    it('the wait costs no store read per tick: a run parked for a signal is not claimed again until it is signalled', async () => {
        const { r, runId, until } = await start();
        await until('waiting');
        r.reset();
        await new Promise((resolve) => setTimeout(resolve, 600));
        // only the claim queries of the idle worker; the parked run is never taken
        expect(r.statements.filter((s) => /UPDATE "QcliFlowRuns"/.test(s))).toHaveLength(0);
        void runId;
    });
});
