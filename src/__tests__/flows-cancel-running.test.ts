/** Cancelling a run aborts the signal of the step that is executing (contract section 9): the step ends cancelled, the run cancelled, within seconds. */
import { afterEach, describe, expect, it } from 'vitest';
import { startFlowsRig, type FlowsRig } from '../../scripts/flows-harness';
import { SYSTEM_CALLER } from '../../plugins/flows/index';

const open: FlowsRig[] = [];
afterEach(async () => {
    for (const r of open.splice(0)) await r.close();
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('cancel of a running run', () => {
    const def = { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'hang', type: 'demo.hang', config: {} }, { id: 'after', type: 'control.set', config: { values: { x: 1 } } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'hang', port: 'out' }, { id: 'e2', from: 'hang', to: 'after', port: 'out' }, { id: 'e3', from: 'after', to: 'done', port: 'out' }] };

    for (const obeys of [true, false]) {
        it(`a step that ${obeys ? 'waits on its signal is aborted' : 'ignores its signal is left to finish but its result is discarded'}; the step row and the run end cancelled`, async () => {
            const seen = { started: false, aborted: false, finishedAfterCancel: false };
            const r = await startFlowsRig({
                configure: (b: any) => b.addStep({
                    type: 'demo.hang', title: 'Hang', group: 'demo', ports: ['out'], configSchema: { type: 'object', properties: {} },
                    execute: (ctx: any) => new Promise((resolve, reject) => {
                        seen.started = true;
                        if (obeys) ctx.signal.addEventListener('abort', () => { seen.aborted = true; reject(new Error('aborted')); });
                        else setTimeout(() => { seen.finishedAfterCancel = true; resolve({ port: 'out', output: 'late' }); }, 3500);
                    }),
                }),
            });
            open.push(r);
            await r.publish('hanger', def, false);
            const { runId } = await r.flows.service.startRun('hanger', {}, SYSTEM_CALLER);
            for (let i = 0; i < 400 && !seen.started; i++) await wait(10);
            expect(seen.started).toBe(true);
            const asked = Date.now();
            await r.flows.service.cancel(SYSTEM_CALLER, runId);
            let run = await r.flows.service.run(SYSTEM_CALLER, runId);
            for (let i = 0; i < 800 && run.status !== 'cancelled'; i++) {
                await wait(10);
                run = await r.flows.service.run(SYSTEM_CALLER, runId);
            }
            expect(run.status).toBe('cancelled');
            expect(Date.now() - asked).toBeLessThan(5000);
            const steps = (await r.flows.service.steps(SYSTEM_CALLER, runId, {})).items.map((s) => [s.nodeId, s.status]);
            expect(steps).toEqual([['hang', 'cancelled']]);
            if (obeys) expect(seen.aborted).toBe(true);
            else {
                await wait(1500);
                expect(seen.finishedAfterCancel).toBe(true);
                expect((await r.flows.service.run(SYSTEM_CALLER, runId)).status).toBe('cancelled');
                expect((await r.flows.service.steps(SYSTEM_CALLER, runId, {})).items.map((s) => s.nodeId)).toEqual(['hang']);
            }
        }, 30_000);
    }
});
