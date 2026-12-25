/** Rebuilding the event waits and cancelling subflows read the waiting rows of a run, however many rows it has. */
import { describe, expect, it } from 'vitest';
import type { ICliEventBus } from '@qodalis/cli-server-abstractions';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { EventWaiters } from '../../plugins/flows/wait-for-event';
import { SubflowService } from '../../plugins/flows/subflow';
import type { FlowRecord, FlowRunRecord, FlowRunStepRecord } from '../../plugins/flows/store';

const T = '2026-12-25T10:00:00.000Z';
const bus: ICliEventBus = { publish: async () => undefined, subscribe: () => () => undefined };

async function seeded(rows: number, waitingAt: number): Promise<MemoryFlowsStore> {
    const store = new MemoryFlowsStore();
    const flow = { id: 'f1', name: 'f', title: 'f', description: '', enabled: true, publishedVersion: 1, hasDraftChanges: false, trigger: { type: 'trigger.manual' }, limits: { maxConcurrentRuns: 10, overlap: 'queue', maxQueued: 1000 }, runners: null, origin: 'ui', originSource: null, originDetail: null, contentHash: null, missing: false, enabledBySource: false, lastRun: null, createdAt: T, createdBy: null, updatedAt: T, updatedBy: null, draft: { schema: 1, nodes: [], edges: [] }, draftRevision: 1 } as FlowRecord;
    await store.insertFlow(flow);
    const run = { id: 'r1', flowId: 'f1', flowName: 'f', flowVersion: 1, status: 'waiting', error: null, correlationId: 'c', hops: 0, cancelRequested: false, startedBy: null, createdAt: T, startedAt: T, completedAt: null, trigger: { kind: 'manual' }, input: {}, state: { tokens: [], vars: {}, steps: {}, visits: {}, stepCount: rows }, output: null, draftDefinition: null, dedupKey: null, wakeAt: '2026-12-26T10:00:00.000Z', claimToken: null, leaseUntil: null } as FlowRunRecord;
    await store.insertRun(run);
    const steps: FlowRunStepRecord[] = Array.from({ length: rows }, (_, i) => ({ runId: 'r1', seq: i + 1, nodeId: i + 1 === waitingAt ? 'w' : `n${i}`, type: i + 1 === waitingAt ? 'control.waitForEvent' : 'control.set', status: i + 1 === waitingAt ? 'waiting' : 'completed', visit: 1, attempt: 1, port: null, input: null, output: i + 1 === waitingAt ? { event: 'acme:go' } : null, error: null, startedAt: T, completedAt: null }));
    const [claimed] = await store.claimRuns('2999-01-01T00:00:00.000Z', 1, { token: 't', leaseUntil: '2999-01-01T00:00:00.000Z' }, () => 1);
    await store.saveRun({ ...claimed, status: 'waiting', wakeAt: '2026-12-26T10:00:00.000Z', claimToken: null, leaseUntil: null }, 't', { insert: steps });
    return store;
}

describe('event waits rebuilt at start', () => {
    it('a wait_for_event row past the first hundred rows is registered again', async () => {
        const store = await seeded(300, 250);
        const waiters = new EventWaiters({ service: () => ({}) as never, store, eventBus: bus, clock: () => new Date(T) });
        await waiters.start();
        expect(waiters.size).toBe(1);
        waiters.dispose();
    });
});

describe('subflows cancelled with their parent', () => {
    it('a run_flow step row past the first hundred rows still cancels its child when the parent ends', async () => {
        const store = await seeded(300, 250);
        // the waiting row of the step is a subflow step whose output names the child
        const [row] = await store.stepsWithStatus('r1', ['waiting']);
        const [claimed] = await store.claimRuns('2999-01-01T00:00:00.000Z', 1, { token: 't2', leaseUntil: '2999-01-01T00:00:00.000Z' }, () => 1);
        await store.saveRun({ ...claimed, status: 'waiting', wakeAt: '2999-01-01T00:00:00.000Z', claimToken: null, leaseUntil: null }, 't2', { update: [{ ...row, type: 'control.subflow', output: { runId: 'child-1' } }] });
        const cancelled: string[] = [];
        const subflows = new SubflowService(() => ({ cancel: async (_c: unknown, id: string) => void cancelled.push(id) }) as never, store);
        const parent = (await store.getRun('r1'))!;
        await subflows.onRunEnd({ ...parent, status: 'cancelled' }, { subflow: true });
        expect(cancelled).toEqual(['child-1']);
    });
});

describe('a parent that waits on a child that ended unseen', () => {
    it('is signalled by the sweep with the result of the child, once it has ended (a running child is left alone, a missing one fails the wait)', async () => {
        const store = await seeded(3, 3);
        await store.insertVersion({ flowId: 'f1', version: 1, definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'w', type: 'control.subflow', config: { flow: 'child' } }], edges: [] }, note: null, publishedAt: T, publishedBy: null });
        const [row] = await store.stepsWithStatus('r1', ['waiting']);
        const [claimed] = await store.claimRuns('2999-01-01T00:00:00.000Z', 1, { token: 't2', leaseUntil: '2999-01-01T00:00:00.000Z' }, () => 1);
        const park = (output: unknown) => store.saveRun({ ...claimed, status: 'waiting', wakeAt: '2999-01-01T00:00:00.000Z', claimToken: null, leaseUntil: null }, 't2', { update: [{ ...row, type: 'control.subflow', output }] });
        await park({ runId: 'child-1' });
        const child = { id: 'child-1', flowId: 'f1', flowName: 'child', flowVersion: 1, status: 'running', error: null, correlationId: 'c', hops: 1, cancelRequested: false, startedBy: null, createdAt: T, startedAt: T, completedAt: null, trigger: { kind: 'flow', parent: { runId: 'r1', nodeId: row.nodeId, visit: 1 }, wait: true }, input: {}, state: { tokens: [], vars: {}, steps: {}, visits: {}, stepCount: 0 }, output: null, draftDefinition: null, dedupKey: null, wakeAt: null, claimToken: null, leaseUntil: null } as FlowRunRecord;
        await store.insertRun(child);
        const told: Array<{ runId: string; result: unknown }> = [];
        const subflows = new SubflowService(() => ({ signal: async (runId: string, _n: string, _v: number, result: unknown) => (told.push({ runId, result }), true) }) as never, store);
        expect(await subflows.sweep()).toBe(0);
        const [c2] = await store.claimRuns('2999-01-01T00:00:00.000Z', 1, { token: 'c', leaseUntil: '2999-01-01T00:00:00.000Z' }, () => 5);
        await store.saveRun({ ...c2, status: 'completed', output: { ok: 1 }, completedAt: T, claimToken: null, leaseUntil: null }, 'c');
        expect(await subflows.sweep()).toBe(1);
        expect(told).toEqual([{ runId: 'r1', result: { port: 'out', output: { ok: 1 } } }]);
    });
});
