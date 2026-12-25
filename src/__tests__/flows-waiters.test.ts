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

describe('event waits are rows of the store', () => {
    it('a wait is written once per run, step and token, read by exact type or namespace, and deleted by id, run or age', async () => {
        const store = await seeded(3, 3);
        const row = (id: string, type: string, extra: Partial<{ runId: string; tokenId: string; createdAt: string }> = {}) => ({ id, runId: 'r1', stepId: 'w', tokenId: '1', type, matchJson: '{"until":9999999999999}', createdAt: T, ...extra });
        await store.insertEventWait(row('a', 'acme:go'));
        await store.insertEventWait(row('b', 'acme:go'));
        expect((await store.eventWaitsOfTypes(['acme:go'])).map((w) => w.id)).toEqual(['b']);
        await store.insertEventWait(row('c', 'acme:*', { tokenId: '2' }));
        expect((await store.eventWaitsOfTypes(['acme:go', 'acme:*'])).map((w) => w.id).sort()).toEqual(['b', 'c']);
        expect(await store.eventWaitsOfTypes([])).toEqual([]);
        expect(await store.deleteEventWaits({ ids: ['b'] })).toBe(1);
        await store.insertEventWait(row('d', 'x:y', { createdAt: '2020-01-01T00:00:00.000Z' }));
        await store.deleteEventWaits({ createdBefore: '2021-01-01T00:00:00.000Z' });
        expect((await store.eventWaitsOfTypes(['x:y', 'acme:*'])).map((w) => w.id)).toEqual(['c']);
        await store.deleteEventWaits({ runId: 'r1' });
        expect(await store.eventWaitsOfTypes(['acme:*'])).toEqual([]);
    });

    it('the events of a batch are matched against the waits read once; match and filter decide; expired waits are dropped', async () => {
        const store = await seeded(3, 3);
        const signals: Array<[string, string, number]> = [];
        const waiters = new EventWaiters({ service: () => ({ signal: async (r: string, n: string, v: number) => void signals.push([r, n, v]) }) as never, store, eventBus: bus, clock: () => new Date(T) });
        const until = Date.parse(T) + 3600_000;
        const put = (id: string, type: string, stored: object, stepId = 'w') => store.insertEventWait({ id, runId: 'r1', stepId, tokenId: '1', type, matchJson: JSON.stringify({ until, ...stored }), createdAt: T });
        await put('plain', 'acme:go', {}, 'a');
        await put('match-no', 'acme:go', { match: { 'data.shop': 'south' } }, 'b');
        await put('match-yes', 'acme:go', { match: { 'data.shop': 'north' } }, 'c');
        await put('filter-yes', 'acme:go', { filter: 'data.n > 1' }, 'd');
        await put('expired', 'acme:go', { until: Date.parse(T) - 1 }, 'e');
        const event = { id: 'e1', type: 'acme:go', timestamp: T, data: { shop: 'north', n: 2 }, audience: {}, source: 'x', hops: 0 };
        await (waiters as unknown as { process(e: unknown[]): Promise<void> }).process([event]);
        expect(signals.map((s) => s[1]).sort()).toEqual(['a', 'c', 'd']);
        // the delivered and the expired are gone; the one that did not match stays
        expect((await store.eventWaitsOfTypes(['acme:go', 'acme:*'])).map((w) => w.id)).toEqual(['match-no']);
    });

    it('a signal that fails on a store blip keeps the wait and fails the delivery so the event is delivered again', async () => {
        const store = await seeded(3, 3);
        const until = Date.parse(T) + 3600_000;
        const put = (id: string, stepId: string) => store.insertEventWait({ id, runId: 'r1', stepId, tokenId: '1', type: 'acme:go', matchJson: JSON.stringify({ until }), createdAt: T });
        await put('w1', 'a');
        await put('w2', 'b');
        const event = { id: 'e1', type: 'acme:go', timestamp: T, data: {}, audience: {}, source: 'x', hops: 0 };
        const sick = new EventWaiters({ service: () => ({ signal: async (_r: string, n: string) => { if (n === 'a') throw new Error('store blip'); return true; } }) as never, store, eventBus: bus, clock: () => new Date(T) });
        await expect((sick as unknown as { process(e: unknown[]): Promise<void> }).process([event])).rejects.toThrow('store blip');
        expect((await store.eventWaitsOfTypes(['acme:go'])).map((w) => w.id)).toEqual(['w1']);
        const healthy = new EventWaiters({ service: () => ({ signal: async () => true }) as never, store, eventBus: bus, clock: () => new Date(T) });
        await (healthy as unknown as { process(e: unknown[]): Promise<void> }).process([event]);
        expect(await store.eventWaitsOfTypes(['acme:go'])).toEqual([]);
    });

    it('a row is deleted by whichever process ends the run (by run id), also one that never wrote it', async () => {
        const store = await seeded(3, 3);
        const writer = new EventWaiters({ service: () => ({}) as never, store, eventBus: bus, clock: () => new Date(T) });
        const other = new EventWaiters({ service: () => ({}) as never, store, eventBus: bus, clock: () => new Date(T) });
        await store.insertEventWait({ id: 'w1', runId: 'r1', stepId: 'a', tokenId: '1', type: 'acme:go', matchJson: JSON.stringify({ until: Date.parse(T) + 3600_000 }), createdAt: T });
        await store.insertEventWait({ id: 'w2', runId: 'r2', stepId: 'a', tokenId: '1', type: 'acme:go', matchJson: JSON.stringify({ until: Date.parse(T) + 3600_000 }), createdAt: T });
        void writer;
        await other.runEnded('r1');
        expect((await store.eventWaitsOfTypes(['acme:go'])).map((w) => w.id)).toEqual(['w2']);
    });
});

describe('event waits and permission-scoped types', () => {
    it('a wait of a run that lacks the type permission is skipped and stays; one that holds it is delivered; internal types need events:admin', async () => {
        const store = await seeded(3, 3);
        const signals: string[] = [];
        const decl = (type: string, audience: unknown) => ({ type, audience, source: 'x' }) as never;
        const catalog = { find: (t: string) => (t === 'acme:secret' ? decl(t, { permission: 'acme:read' }) : t === 'acme:inner' ? decl(t, 'internal') : undefined) };
        const waiters = new EventWaiters({ service: () => ({ signal: async (_r: string, n: string) => void signals.push(n) }) as never, store, eventBus: bus, clock: () => new Date(T), events: catalog });
        const until = Date.parse(T) + 3600_000;
        const put = (id: string, type: string, permissions: string[], stepId: string) => store.insertEventWait({ id, runId: 'r1', stepId, tokenId: '1', type, matchJson: JSON.stringify({ until, permissions }), createdAt: T });
        await put('no', 'acme:secret', [], 'a');
        await put('yes', 'acme:secret', ['acme:read'], 'b');
        await put('inner-no', 'acme:inner', ['acme:read'], 'c');
        await put('inner-yes', 'acme:inner', ['events:admin'], 'd');
        for (const type of ['acme:secret', 'acme:inner']) await (waiters as unknown as { process(e: unknown[]): Promise<void> }).process([{ id: type, type, timestamp: T, data: {}, audience: {}, source: 'x', hops: 0 }]);
        expect(signals.sort()).toEqual(['b', 'd']);
        expect((waiters as unknown as { skipped: number }).skipped).toBe(2);
        expect((await store.eventWaitsOfTypes(['acme:secret', 'acme:inner'])).map((w) => w.id).sort()).toEqual(['inner-no', 'no']);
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

describe('waitingFor.data', () => {
    it('describeWait gives the facts as fields; a long match or actors list is replaced by {truncated:true}, the rest stays; the error is cut at 200', async () => {
        const { describeWait, capWaitData } = await import('../../plugins/flows/waiting');
        expect(describeWait('task', { row: { output: { taskId: 't1', title: 'Approve', actors: { users: ['ann'], groups: [], permission: 'finance:approve' } } }, wakeAt: T, stepName: 's' }).data).toEqual({ title: 'Approve', actors: { users: ['ann'], groups: [], permission: 'finance:approve' } });
        expect(describeWait('event', { row: { output: { event: 'a:b', match: { 'data.x': 1 } } }, wakeAt: T, stepName: 's' }).data).toEqual({ type: 'a:b', match: { 'data.x': 1 } });
        expect(describeWait('retry', { row: { error: { message: 'e'.repeat(500) } }, attempt: 2, retries: 4, wakeAt: T, stepName: 's' }).data).toMatchObject({ attempt: 2, maxAttempts: 5 });
        expect((describeWait('retry', { row: { error: { message: 'e'.repeat(500) } }, attempt: 2, retries: 4, wakeAt: T, stepName: 's' }).data!.error as string).length).toBe(200);
        expect(describeWait('subflow', { row: { output: { runId: 'r2', flow: 'child' } }, wakeAt: T, stepName: 's' }).data).toEqual({ flow: 'child' });
        expect(describeWait('debugger', { wakeAt: T, stepName: 'Set total' }).data).toEqual({ step: 'Set total' });
        expect(describeWait('timer', { wakeAt: T, stepName: 's' }).data).toBeUndefined();
        const big = capWaitData({ type: 'a:b', match: { k: 'x'.repeat(3000) } });
        expect(big).toEqual({ type: 'a:b', match: { truncated: true } });
        const bigActors = capWaitData({ title: 't', actors: { users: Array.from({ length: 500 }, (_, i) => `user-number-${i}`), groups: [] } });
        expect(bigActors).toEqual({ title: 't', actors: { truncated: true } });
    });
});
