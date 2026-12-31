/**
 * The flows stores: one suite run against the memory store, SQLite (and PostgreSQL, MySQL and SQL Server when QD_TEST_POSTGRES, QD_TEST_MYSQL and QD_TEST_MSSQL are set), then the
 * counted tests of contract section 9a on a connection that records its statements, and two stores on one database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sqliteConnection, type QdSqlConnection, type QdSqlSession } from '@qodalis/server-plugin-databases';
import { REAL_KINDS, openPool } from './tasks-test-helpers';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { FLOWS_TABLES, SqlFlowsStore } from '../../plugins/flows/sql-store';
import type { FlowTaskRecord } from '../../plugins/flows/tasks/model';
import { FlowNameTakenError, type FlowActionRecord, type FlowRecord, type FlowRunRecord, type FlowRunState, type FlowRunStepRecord, type FlowsStore } from '../../plugins/flows/store';
import type { FlowDefinition } from '../../plugins/flows/model';

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures

const T0 = Date.UTC(2026, 11, 24, 10, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const paging = (page = 1, size = 20) => ({ page, size, skip: (page - 1) * size });
const definition = (event = 'a:b'): FlowDefinition => ({ schema: 1, nodes: [{ id: 'trigger', type: 'trigger.event', config: { event } }], edges: [] });
const emptyState = (): FlowRunState => ({ tokens: [], vars: {}, steps: {}, visits: {}, stepCount: 0 });

let counter = 0;
const uid = (prefix: string) => `${prefix}${String(++counter).padStart(6, '0')}`;

function flow(over: Partial<FlowRecord> = {}): FlowRecord {
    const id = over.id ?? uid('f');
    return {
        id,
        name: `flow-${id}`,
        title: `Flow ${id}`,
        description: '',
        enabled: false,
        publishedVersion: null,
        hasDraftChanges: true,
        trigger: { type: 'trigger.manual' },
        limits: { maxConcurrentRuns: 10, overlap: 'queue', maxQueued: 1000 },
        runners: null,
        scope: null,
        origin: 'ui',
        originSource: null,
        originDetail: null,
        contentHash: null,
        missing: false,
        enabledBySource: false,
        lastRun: null,
        createdAt: at(0),
        createdBy: 'root',
        updatedAt: at(0),
        updatedBy: 'root',
        draft: definition(),
        draftRevision: 1,
        ...over,
    };
}

function run(flowId: string, over: Partial<FlowRunRecord> = {}): FlowRunRecord {
    const id = over.id ?? uid('r');
    return {
        id,
        flowId,
        flowName: `flow-${flowId}`,
        flowVersion: 1,
        status: 'queued',
        error: null,
        correlationId: `c-${id}`,
        hops: 0,
        cancelRequested: false,
        startedBy: null,
        createdAt: at(1),
        startedAt: null,
        completedAt: null,
        trigger: { kind: 'manual', input: { a: 1 } },
        input: { a: 1 },
        state: emptyState(),
        output: null,
        draftDefinition: null,
        dedupKey: null,
        wakeAt: null,
        claimToken: null,
        leaseUntil: null,
        ...over,
    };
}

const step = (runId: string, seq: number, over: Partial<FlowRunStepRecord> = {}): FlowRunStepRecord => ({
    runId,
    seq,
    nodeId: `n${seq}`,
    type: 'control.set',
    status: 'running',
    visit: 1,
    attempt: 1,
    port: null,
    input: { seq },
    output: null,
    error: null,
    startedAt: at(2),
    completedAt: null,
    ...over,
});

const claim = (token = 'tok1', leaseUntil = at(1000)) => ({ token, leaseUntil });
const unlimited = () => 100;

// ---------------------------------------------------------------------------------------------------------------------
// The shared suite

interface Harness {
    store: FlowsStore;
    cleanup(): Promise<void>;
}

function sharedSuite(label: string, make: () => Promise<Harness>) {
    describe(`flows store: ${label}`, () => {
        let h: Harness;
        let store: FlowsStore;
        // A fresh store per test keeps the cases independent
        const fresh = async () => {
            h = await make();
            store = h.store;
            await store.ready();
        };
        const done = async () => h?.cleanup();

        it('getFlow finds a flow by id and by name, and answers undefined for neither', async () => {
            await fresh();
            const f = flow({ name: 'big-orders' });
            await store.insertFlow(f);
            expect((await store.getFlow(f.id))?.name).toBe('big-orders');
            expect((await store.getFlow('big-orders'))?.id).toBe(f.id);
            expect(await store.getFlow('nope')).toBeUndefined();
            expect(await store.getFlow(f.id)).toEqual(f);
            await done();
        });

        it('insertFlow with a taken name throws name_taken, also when updateFlow renames into it', async () => {
            await fresh();
            await store.insertFlow(flow({ name: 'taken' }));
            await expect(store.insertFlow(flow({ name: 'taken' }))).rejects.toBeInstanceOf(FlowNameTakenError);
            const other = flow({ name: 'other' });
            await store.insertFlow(other);
            await expect(store.updateFlow({ ...other, name: 'taken' }, 1)).rejects.toBeInstanceOf(FlowNameTakenError);
            expect((await store.getFlow(other.id))?.name).toBe('other');
            await done();
        });

        it('updateFlow with a stale revision returns false and changes nothing', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            expect(await store.updateFlow({ ...f, title: 'Changed' }, 5)).toBe(false);
            expect((await store.getFlow(f.id))?.title).toBe(f.title);
            expect((await store.getFlow(f.id))?.draftRevision).toBe(1);
            await done();
        });

        it('updateFlow bumps the revision and keeps the versions', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            await store.insertVersion({ flowId: f.id, version: 1, definition: definition(), note: 'first', publishedAt: at(5), publishedBy: 'root' });
            expect(await store.updateFlow({ ...f, title: 'Second', draft: definition('x:y'), updatedAt: at(10) }, 1)).toBe(true);
            expect(await store.updateFlow({ ...f, title: 'Third', updatedAt: at(11) }, 1)).toBe(false);
            const read = (await store.getFlow(f.id))!;
            expect(read).toMatchObject({ title: 'Second', draftRevision: 2, updatedAt: at(10), createdAt: at(0), createdBy: 'root' });
            expect(read.draft).toEqual(definition('x:y'));
            expect((await store.getVersion(f.id, 1))?.note).toBe('first');
            await done();
        });

        it('actions: insert, get by id and name, list by name with q and paging, stale update refused, delete, stamp moves', async () => {
            await fresh();
            const action = (name: string, extra: Partial<FlowActionRecord> = {}): FlowActionRecord => ({
                id: `id-${name}`,
                name,
                title: `Title of ${name}`,
                group: 'Custom',
                definition: { name, run: { type: 'command', commands: ['echo hi'] }, inputs: [{ name: 'x', type: 'string' }] },
                revision: 1,
                createdAt: at(1),
                createdBy: 'ann',
                updatedAt: at(1),
                updatedBy: 'ann',
                ...extra,
            });
            expect(await store.actionStamp()).toEqual({ count: 0, latest: null });
            await store.insertAction(action('b_two'));
            await store.insertAction(action('a_one', { updatedAt: at(5) }));
            await expect(store.insertAction(action('a_one', { id: 'other' }))).rejects.toBeInstanceOf(FlowNameTakenError);
            expect(await store.actionStamp()).toEqual({ count: 2, latest: expect.stringMatching(new RegExp(`^${at(5)}(#\\d+)?$`)) });
            expect((await store.getAction('id-b_two'))?.name).toBe('b_two');
            expect(await store.getAction('a_one')).toEqual(action('a_one', { updatedAt: at(5) }));
            expect(await store.getAction('nope')).toBeUndefined();
            expect((await store.listActions({ paging: paging(1, 10) })).items.map((a) => a.name)).toEqual(['a_one', 'b_two']);
            expect((await store.listActions({ paging: paging(1, 1) })).total).toBe(2);
            expect((await store.listActions({ q: 'TWO', paging: paging(1, 10) })).items.map((a) => a.name)).toEqual(['b_two']);
            expect((await store.allActions()).map((a) => a.name)).toEqual(['a_one', 'b_two']);
            const changed = action('a_one', { title: 'New', updatedAt: at(9), definition: { name: 'a_one', run: { type: 'command', commands: ['echo changed'] } }, createdBy: 'ignored' });
            expect(await store.updateAction(changed, 7)).toBe(false);
            expect(await store.updateAction(changed, 1)).toBe(true);
            expect(await store.updateAction(changed, 1)).toBe(false);
            expect(await store.getAction('a_one')).toMatchObject({ title: 'New', revision: 2, updatedAt: at(9), createdBy: 'ann', createdAt: at(1) });
            expect((await store.getAction('a_one'))?.definition).toEqual(changed.definition);
            expect(await store.actionStamp()).toEqual({ count: 2, latest: expect.stringMatching(new RegExp(`^${at(9)}(#\\d+)?$`)) });
            await store.deleteAction('id-b_two');
            expect(await store.getAction('b_two')).toBeUndefined();
            expect((await store.actionStamp()).count).toBe(1);
            await done();
        });

        it('reads at a time: an open task past its due time is not open, is expired in the mapping, and nothing is written', async () => {
            await fresh();
            const task = (id: string, over: Partial<FlowTaskRecord> = {}): FlowTaskRecord => ({
                id, runId: `run-${id}`, flowId: 'f', flowName: 'refunds', nodeId: 'approve', visit: 1, title: `Task ${id}`, description: null, form: [], outcomes: [{ name: 'approve' }],
                actors: { users: ['ann'] }, status: 'open', claimedBy: null, claimedAt: null, completedBy: null, completedAt: null, outcome: null, values: null, comment: null, dueAt: null, remindAt: null, createdAt: at(1), ...over,
            } as FlowTaskRecord);
            await store.insertTask(task('t1', { dueAt: at(10) }));
            await store.insertTask(task('t2', { dueAt: at(50) }));
            await store.insertTask(task('t3'));
            await store.insertTask(task('t4', { status: 'expired', dueAt: at(5) }));
            const mine = { userId: 'u-ann', keys: [{ kind: 'user' as const, value: 'ann' }] };
            const ids = async (status: string[], now?: string) => (await store.listTasks({ mine, status: status as never, now, paging: paging() })).items.map((t) => [t.id, t.status].join(':')).sort();
            // at 20: t1 is past due (the stored row is still open), t2 and t3 are open
            expect(await ids(['open'], at(20))).toEqual(['t2:open', 't3:open']);
            expect(await ids(['expired'], at(20))).toEqual(['t1:expired', 't4:expired']);
            expect(await ids(['open', 'expired'], at(20))).toEqual(['t1:expired', 't2:open', 't3:open', 't4:expired']);
            expect((await store.listTasks({ mine, status: ['open'], now: at(20), paging: paging() })).total).toBe(2);
            expect(await store.countTasks(mine, at(20))).toEqual({ open: 2, claimedByMe: 0, claimedByOthers: 0 });
            expect(await store.countTasks(mine, at(60))).toEqual({ open: 1, claimedByMe: 0, claimedByOthers: 0 });
            expect(await store.countTasks(mine)).toEqual({ open: 3, claimedByMe: 0, claimedByOthers: 0 });
            expect((await store.getTask('t1'))?.status).toBe('open');
            await done();
        });

        it('signalRun keeps a signal for a step that is still executing; saveRun hands it over as the run parks (or drops it with a finished run)', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const running = (id: string) => run(f.id, { id, status: 'running', claimToken: `c-${id}`, leaseUntil: at(100), state: { tokens: [{ id: 't', nodeId: 'ask', visit: 1, attempt: 1 }], vars: {}, steps: {}, visits: { ask: 1 }, stepCount: 1 } });
            await store.insertRun(running('k1'));
            await store.insertRun(running('k2'));
            // the token is on the step but not parked: kept, once per visit; another node or visit is not kept
            expect(await store.signalRun('k1', 'ask', 1, { port: 'approve', output: { by: 'ann' } }, at(50))).toBe('recorded');
            expect(await store.signalRun('k1', 'ask', 1, { port: 'reject' }, at(51))).toBe('recorded');
            expect(await store.signalRun('k1', 'other', 1, { port: 'approve' }, at(50))).toBe('not_waiting');
            expect(await store.signalRun('k1', 'ask', 2, { port: 'approve' }, at(50))).toBe('not_waiting');
            expect((await store.getRun('k1'))!.status).toBe('running');
            // the park: the kept signal (the first one) is in the token and the run is due at once
            const read = (await store.getRun('k1'))!;
            const parkedRun = { ...read, status: 'waiting' as const, wakeAt: '9999-12-31T23:59:59.999Z', claimToken: null, leaseUntil: null, state: { ...read.state, tokens: [{ id: 't', nodeId: 'ask', visit: 1, attempt: 1, wait: true as const, signal: true as const }] } };
            expect(await store.saveRun(parkedRun, 'c-k1')).toBe(true);
            const after = (await store.getRun('k1'))!;
            expect(after.status).toBe('waiting');
            expect(after.state.tokens[0].result).toEqual({ port: 'approve', output: { by: 'ann' } });
            expect(new Date(after.wakeAt!).getTime()).toBeLessThan(Date.parse(at(1)));
            // taken once: a second signal finds the token with its result
            expect(await store.signalRun('k1', 'ask', 1, { port: 'reject' }, at(60))).toBe('not_waiting');
            // a run that ends with a kept signal drops it with the run
            expect(await store.signalRun('k2', 'ask', 1, { port: 'approve' }, at(50))).toBe('recorded');
            const k2 = (await store.getRun('k2'))!;
            expect(await store.saveRun({ ...k2, status: 'failed', claimToken: null, leaseUntil: null, completedAt: at(70) }, 'c-k2')).toBe(true);
            expect(await store.signalRun('k2', 'ask', 1, { port: 'approve' }, at(80))).toBe('not_waiting');
            await done();
        });

        it('signalRun delivers a result to a run parked for a signal, once, and makes it due', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const parked = (id: string, signal: boolean) => run(f.id, { id, status: 'waiting', wakeAt: '9999-12-31T23:59:59.999Z', state: { tokens: [{ id: 't', nodeId: 'ask', visit: 2, attempt: 1, wait: true, ...(signal ? { signal: true as const } : {}) }], vars: {}, steps: {}, visits: { ask: 2 }, stepCount: 1 } });
            await store.insertRun(parked('r1', true));
            await store.insertRun(parked('r2', false));
            await store.insertRun(run(f.id, { id: 'r3' }));
            expect(await store.signalRun('r1', 'ask', 1, { port: 'yes' }, at(50))).toBe('not_waiting');
            expect(await store.signalRun('r1', 'x', 2, { port: 'yes' }, at(50))).toBe('not_waiting');
            expect(await store.signalRun('r2', 'ask', 2, { port: 'yes' }, at(50))).toBe('not_waiting');
            expect(await store.signalRun('r3', 'ask', 2, { port: 'yes' }, at(50))).toBe('not_waiting');
            expect(await store.signalRun('nope', 'ask', 2, { port: 'yes' }, at(50))).toBe('not_waiting');
            expect(await store.signalRun('r1', 'ask', 2, { port: 'yes', output: { a: 1 } }, at(50))).toBe('delivered');
            expect(await store.signalRun('r1', 'ask', 2, { port: 'no' }, at(60))).toBe('not_waiting');
            const read = (await store.getRun('r1'))!;
            expect(read.status).toBe('waiting');
            expect(read.wakeAt).toBe(at(50));
            expect(read.state.tokens[0].result).toEqual({ port: 'yes', output: { a: 1 } });
            await done();
        });

        it('tasks: insert once per visit, list mine by actor keys or claim, count, claim, release, complete, close, reassign, due and reminders', async () => {
            await fresh();
            const task = (id: string, over: Partial<FlowTaskRecord> = {}): FlowTaskRecord => ({
                id, runId: `run-${id}`, flowId: 'f', flowName: 'refunds', nodeId: 'approve', visit: 1, title: `Task ${id}`, description: null, form: [{ name: 'note', type: 'text' }], outcomes: [{ name: 'approve' }, { name: 'reject' }],
                actors: { groups: ['finance'] }, status: 'open', claimedBy: null, claimedAt: null, completedBy: null, completedAt: null, outcome: null, values: null, comment: null, dueAt: null, remindAt: null, createdAt: at(Number(id.replace(/\D/g, '')) || 1), ...over,
            });
            const ann = { id: 'u-ann', name: 'ann' };
            const bob = { id: 'u-bob', name: 'bob' };
            expect(await store.insertTask(task('t1'))).toBe(true);
            expect(await store.insertTask({ ...task('t1x'), runId: 'run-t1' })).toBe(false);
            await store.insertTask(task('t2', { actors: { users: ['Ann'] } }));
            await store.insertTask(task('t3', { actors: { permission: 'flows:admin' }, dueAt: at(10), remindAt: at(5) }));
            await store.insertTask(task('t4', { actors: { groups: ['ops'] } }));
            expect((await store.getTask('t1'))).toEqual(task('t1'));
            expect((await store.getTaskByVisit('run-t2', 'approve', 1))?.id).toBe('t2');
            const mine = { userId: ann.id, keys: [{ kind: 'group' as const, value: 'finance' }, { kind: 'user' as const, value: 'ann' }, { kind: 'permission' as const, value: 'flows:admin' }] };
            expect((await store.listTasks({ mine, paging: paging() })).items.map((t) => t.id)).toEqual(['t3', 't2', 't1']);
            expect((await store.listTasks({ paging: paging() })).total).toBe(4);
            expect((await store.listTasks({ mine, flow: 'refunds', status: 'open', paging: paging(1, 2) })).items.map((t) => t.id)).toEqual(['t3', 't2']);
            expect((await store.listTasks({ flow: 'other', paging: paging() })).total).toBe(0);
            // by run: only that run's tasks, and the total follows
            const byRun = await store.listTasks({ run: 'run-t2', paging: paging() });
            expect([byRun.items.map((t) => t.id), byRun.total]).toEqual([['t2'], 1]);
            expect((await store.listTasks({ run: 'run-t2', mine, status: 'open', paging: paging() })).total).toBe(1);
            expect((await store.listTasks({ run: 'run-t4', mine, paging: paging() })).total).toBe(0);
            expect((await store.listTasks({ run: 'nope', paging: paging() })).total).toBe(0);
            expect(await store.countTasks(mine)).toEqual({ open: 3, claimedByMe: 0, claimedByOthers: 0 });
            expect((await store.openTaskPermissions()).sort()).toEqual(['flows:admin']);
            expect(await store.claimTask('t1', ann, at(20))).toBe(true);
            expect(await store.claimTask('t1', bob, at(21))).toBe(false);
            expect(await store.claimTask('t1', ann, at(22))).toBe(true);
            expect((await store.getTask('t1'))?.claimedBy).toEqual(ann);
            expect(await store.countTasks(mine)).toEqual({ open: 3, claimedByMe: 1, claimedByOthers: 0 });
            // a claim shows the task to its claimer even when the actors no longer match
            expect((await store.listTasks({ mine: { userId: bob.id, keys: [] }, paging: paging() })).total).toBe(0);
            expect(await store.releaseTask('t1', bob.id)).toBe(false);
            expect(await store.releaseTask('t1', ann.id)).toBe(true);
            expect(await store.releaseTask('t1', null)).toBe(false);
            await store.claimTask('t1', ann, at(23));
            expect(await store.completeTask('t1', bob, { outcome: 'approve', values: null, comment: null }, at(24))).toBe(false);
            expect(await store.completeTask('t1', ann, { outcome: 'approve', values: { note: 'ok' }, comment: 'fine' }, at(25))).toBe(true);
            expect(await store.completeTask('t1', ann, { outcome: 'reject', values: null, comment: null }, at(26))).toBe(false);
            expect(await store.getTask('t1')).toMatchObject({ status: 'completed', outcome: 'approve', values: { note: 'ok' }, comment: 'fine', completedBy: ann, completedAt: at(25) });
            expect(await store.countTasks(mine)).toEqual({ open: 2, claimedByMe: 0, claimedByOthers: 0 });
            expect(await store.reassignTask('t4', { users: ['bob'] })).toBe(true);
            expect((await store.listTasks({ mine: { userId: bob.id, keys: [{ kind: 'user', value: 'bob' }] }, paging: paging() })).items.map((t) => t.id)).toEqual(['t4']);
            expect((await store.listTasks({ mine: { userId: ann.id, keys: [{ kind: 'group', value: 'ops' }] }, status: 'open', paging: paging() })).total).toBe(0);
            expect((await store.dueTasks(at(9), 10)).length).toBe(0);
            expect((await store.dueTasks(at(10), 10)).map((t) => t.id)).toEqual(['t3']);
            expect((await store.remindableTasks(at(6), 10)).map((t) => t.id)).toEqual(['t3']);
            await store.clearRemind('t3');
            expect((await store.remindableTasks(at(6), 10)).length).toBe(0);
            expect(await store.closeTask('t3', 'expired', at(11))).toBe(true);
            expect(await store.closeTask('t3', 'cancelled', at(12))).toBe(false);
            expect((await store.getTask('t3'))?.status).toBe('expired');
            expect((await store.closeTasksOfRun('run-t2', at(30))).map((t) => [t.id, t.status])).toEqual([['t2', 'cancelled']]);
            expect(await store.closeTasksOfRun('run-t2', at(31))).toEqual([]);
            expect(await store.reassignTask('t2', { users: ['x'] })).toBe(false);
            await done();
        });

        it('tasks go with their runs: pruning runs and deleting a flow delete them; a task made for a run that ended is closed at once', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const task = (id: string, runId: string): FlowTaskRecord => ({
                id, runId, flowId: f.id, flowName: f.name, nodeId: 'approve', visit: 1, title: id, description: null, form: [], outcomes: [{ name: 'approve' }],
                actors: { users: ['ann'] }, status: 'open', claimedBy: null, claimedAt: null, completedBy: null, completedAt: null, outcome: null, values: null, comment: null, dueAt: null, remindAt: null, createdAt: at(1),
            } as FlowTaskRecord);
            const old = run(f.id, { status: 'completed', completedAt: at(2), createdAt: at(1) });
            const live = run(f.id, { createdAt: at(3) });
            await store.insertRuns([old, live]);
            // the run `old` ended: a task made for it afterwards is closed on arrival
            expect(await store.insertTask(task('late', old.id))).toBe(true);
            expect(await store.getTask('late')).toMatchObject({ status: 'cancelled', completedAt: at(1) });
            await store.insertTask(task('mine', live.id));
            expect(await store.getTask('mine')).toMatchObject({ status: 'open' });
            // pruning the finished run takes its tasks
            expect(await store.pruneRuns(at(100))).toBe(1);
            expect(await store.getTask('late')).toBeUndefined();
            expect(await store.getTask('mine')).toBeDefined();
            expect((await store.listTasks({ mine: { userId: 'u', keys: [{ kind: 'user', value: 'ann' }] }, paging: paging() })).total).toBe(1);
            // deleting the flow takes the rest
            await store.deleteFlow(f.id);
            expect(await store.getTask('mine')).toBeUndefined();
            expect((await store.listTasks({ paging: paging() })).total).toBe(0);
            await done();
        });

        it('searching with q treats % _ ! and a backslash as plain characters, for flows and actions', async () => {
            await fresh();
            const specials = ['50%off', 'a_b', 'wow!', 'back\\slash'];
            for (const [i, title] of specials.entries()) {
                await store.insertFlow(flow({ name: `f${i}`, title }));
                await store.insertAction({ id: `a${i}`, name: `act${i}`, title, group: 'Custom', definition: { name: `act${i}`, run: { type: 'command', commands: ['echo'] } }, revision: 1, createdAt: at(1), createdBy: null, updatedAt: at(1), updatedBy: null });
            }
            await store.insertFlow(flow({ name: 'plain', title: 'plain title' }));
            await store.insertAction({ id: 'ap', name: 'plain', title: 'axb', group: 'Custom', definition: { name: 'plain', run: { type: 'command', commands: ['echo'] } }, revision: 1, createdAt: at(1), createdBy: null, updatedAt: at(1), updatedBy: null });
            const flows = async (q: string) => (await store.listFlows({ q, paging: paging() })).items.map((f) => f.title);
            const actions = async (q: string) => (await store.listActions({ q, paging: paging() })).items.map((a) => a.title);
            for (const [q, title] of [['%', '50%off'], ['_', 'a_b'], ['!', 'wow!'], ['\\', 'back\\slash'], ['0%o', '50%off'], ['a_b', 'a_b']] as const) {
                expect(await flows(q), `flows ${q}`).toEqual([title]);
                expect(await actions(q), `actions ${q}`).toEqual([title]);
            }
            expect(await flows('a_c')).toEqual([]);
            await done();
        });

        it('versions: getVersion, and listVersions newest first without the definition, paged', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            for (let v = 1; v <= 5; v++) await store.insertVersion({ flowId: f.id, version: v, definition: definition(`e:${v}`), note: v === 2 ? null : `v${v}`, publishedAt: at(v), publishedBy: 'root' });
            expect((await store.getVersion(f.id, 3))?.definition).toEqual(definition('e:3'));
            expect(await store.getVersion(f.id, 9)).toBeUndefined();
            const page = await store.listVersions(f.id, paging(2, 2));
            expect(page.total).toBe(5);
            expect(page.items.map((v) => v.version)).toEqual([3, 2]);
            expect(page.items[1]).toEqual({ flowId: f.id, version: 2, note: null, publishedAt: at(2), publishedBy: 'root' });
            expect(Object.keys(page.items[0])).not.toContain('definition');
            await expect(store.insertVersion({ flowId: f.id, version: 5, definition: definition(), note: null, publishedAt: at(9), publishedBy: null })).rejects.toThrow();
            await done();
        });

        it('listFlows filters by scope (plugin and id), setFlowState sets and clears it, and the row carries it', async () => {
            await fresh();
            await store.insertFlow(flow({ name: 'a', scope: { plugin: 'site', id: 's1' } }));
            await store.insertFlow(flow({ name: 'b', scope: { plugin: 'site', id: 's1' }, enabled: true }));
            await store.insertFlow(flow({ name: 'c', scope: { plugin: 'site', id: 's2' } }));
            await store.insertFlow(flow({ name: 'd', scope: { plugin: 'other', id: 's1' } }));
            await store.insertFlow(flow({ name: 'e' }));
            const names = async (q: Partial<Parameters<FlowsStore['listFlows']>[0]>) => (await store.listFlows({ paging: paging(), ...q })).items.map((f) => f.name);
            expect(await names({ scope: { plugin: 'site', id: 's1' } })).toEqual(['a', 'b']);
            expect(await names({ scope: { plugin: 'site', id: 's1' }, enabled: true })).toEqual(['b']);
            expect(await names({ scope: { plugin: 'other', id: 's1' } })).toEqual(['d']);
            expect(await names({ scope: { plugin: 'site', id: 'nope' } })).toEqual([]);
            const page = await store.listFlows({ scope: { plugin: 'site', id: 's1' }, paging: paging(2, 1) });
            expect([page.total, page.items.map((f) => f.name)]).toEqual([2, ['b']]);
            const all = (await store.listFlows({ paging: paging() })).items;
            expect(all.find((f) => f.name === 'e')?.scope).toBeNull();
            expect(all.find((f) => f.name === 'c')?.scope).toEqual({ plugin: 'site', id: 's2' });
            const c = all.find((f) => f.name === 'c')!;
            await store.setFlowState(c.id, { scope: null }, { updatedAt: at(5) });
            expect((await store.getFlow(c.id))?.scope).toBeNull();
            await store.setFlowState(c.id, { scope: { plugin: 'site', id: 's1' } }, { updatedAt: at(6) });
            expect(await names({ scope: { plugin: 'site', id: 's1' } })).toEqual(['a', 'b', 'c']);
            await done();
        });

        it('listFlows filters by q on name and title, enabled and origin, pages with totals, and carries no draft', async () => {
            await fresh();
            await store.insertFlow(flow({ name: 'alpha-sync', title: 'Sync the stock', enabled: true }));
            await store.insertFlow(flow({ name: 'beta', title: 'Nightly ALPHA report', enabled: false }));
            await store.insertFlow(flow({ name: 'gamma', title: 'Other', enabled: true, origin: 'code', originSource: 'files', originDetail: 'flows/gamma.flow.yaml' }));
            await store.insertFlow(flow({ name: 'delta_x%', title: '100% sure', origin: 'code', originSource: 'embedded' }));
            const names = async (q: Partial<Parameters<FlowsStore['listFlows']>[0]>) => (await store.listFlows({ paging: paging(), ...q })).items.map((f) => f.name);
            expect(await names({})).toEqual(['alpha-sync', 'beta', 'delta_x%', 'gamma']);
            expect(await names({ q: 'alpha' })).toEqual(['alpha-sync', 'beta']);
            expect(await names({ q: 'ALPHA' })).toEqual(['alpha-sync', 'beta']);
            expect(await names({ q: 'stock' })).toEqual(['alpha-sync']);
            expect(await names({ q: '%' })).toEqual(['delta_x%']);
            expect(await names({ q: '_x' })).toEqual(['delta_x%']);
            expect(await names({ enabled: true })).toEqual(['alpha-sync', 'gamma']);
            expect(await names({ enabled: false })).toEqual(['beta', 'delta_x%']);
            expect(await names({ origin: 'ui' })).toEqual(['alpha-sync', 'beta']);
            expect(await names({ origin: 'code' })).toEqual(['delta_x%', 'gamma']);
            expect(await names({ origin: 'files' })).toEqual(['gamma']);
            expect(await names({ q: 'alpha', enabled: true })).toEqual(['alpha-sync']);
            const second = await store.listFlows({ paging: paging(2, 3) });
            expect(second.total).toBe(4);
            expect(second.items.map((f) => f.name)).toEqual(['gamma']);
            const row = (await store.listFlows({ paging: paging() })).items[0] as unknown as Record<string, unknown>;
            expect(row.draft).toBeUndefined();
            expect(row.draftRevision).toBeUndefined();
            await done();
        });

        it('setFlowState changes state columns, not the draft or its revision, and moves updatedAt', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            expect(await store.setFlowState(f.id, { enabled: true, publishedVersion: 3, draftChanged: false, trigger: { type: 'trigger.event', event: 'a:*' }, missing: true, contentHash: 'abc', originSource: 'files' }, { updatedAt: at(20), updatedBy: 'bob' })).toBe(true);
            const read = (await store.getFlow(f.id))!;
            expect(read).toMatchObject({ enabled: true, publishedVersion: 3, hasDraftChanges: false, trigger: { type: 'trigger.event', event: 'a:*' }, missing: true, contentHash: 'abc', originSource: 'files', updatedAt: at(20), updatedBy: 'bob', draftRevision: 1 });
            expect(read.draft).toEqual(f.draft);
            expect(await store.setFlowState('nope', { enabled: true }, { updatedAt: at(21) })).toBe(false);
            await done();
        });

        it('listTriggerFlows answers enabled flows with a published version, trigger columns only', async () => {
            await fresh();
            const lim = { maxConcurrentRuns: 3, overlap: 'skip' as const, maxQueued: 50 };
            const a = flow({ name: 'a', enabled: true, publishedVersion: 2, trigger: { type: 'trigger.event', event: 'x:y', filter: 'data.n > 1' }, limits: lim });
            await store.insertFlow(a);
            await store.insertFlow(flow({ name: 'b', enabled: false, publishedVersion: 1 }));
            await store.insertFlow(flow({ name: 'c', enabled: true, publishedVersion: null }));
            await store.insertFlow(flow({ name: 'd', enabled: true, publishedVersion: 1, trigger: { type: 'trigger.schedule', cron: '*/5 * * * *', timeZone: 'UTC' } }));
            const rows = await store.listTriggerFlows();
            expect(rows.sort((x, y) => x.name.localeCompare(y.name))).toEqual([
                { id: a.id, name: 'a', publishedVersion: 2, trigger: { type: 'trigger.event', event: 'x:y', filter: 'data.n > 1' }, limits: lim, hasTriggerError: false },
                { id: rows[1].id, name: 'd', publishedVersion: 1, trigger: { type: 'trigger.schedule', cron: '*/5 * * * *', timeZone: 'UTC' }, limits: { maxConcurrentRuns: 10, overlap: 'queue', maxQueued: 1000 }, hasTriggerError: false },
            ]);
            await done();
        });

        it('the change stamp moves on every write that matters to triggers, and not on run activity', async () => {
            await fresh();
            const empty = await store.changeStamp();
            expect(empty).toEqual({ count: 0, latest: null });
            const f = flow({ updatedAt: at(1) });
            await store.insertFlow(f);
            const s1 = await store.changeStamp();
            expect(s1).toEqual({ count: 1, latest: at(1) });
            await store.updateFlow({ ...f, updatedAt: at(2) }, 1);
            const s2 = await store.changeStamp();
            expect(s2.latest).toBe(at(2));
            await store.setFlowState(f.id, { enabled: true }, { updatedAt: at(3) });
            const s3 = await store.changeStamp();
            expect(s3.latest).toBe(at(3));
            const r = run(f.id);
            await store.insertRun(r);
            await store.claimRuns(at(5), 5, claim(), unlimited);
            expect(await store.changeStamp()).toEqual(s3);
            await store.insertFlow(flow({ updatedAt: at(1) }));
            expect((await store.changeStamp()).count).toBe(2);
            await store.deleteFlow(f.id);
            expect(await store.changeStamp()).toEqual({ count: 1, latest: at(1) });
            await done();
        });

        it('insertRun with an existing dedupKey returns false', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            expect(await store.insertRun(run(f.id, { dedupKey: 'event:f:1' }))).toBe(true);
            expect(await store.insertRun(run(f.id, { dedupKey: 'event:f:1' }))).toBe(false);
            expect(await store.insertRun(run(f.id, { dedupKey: null }))).toBe(true);
            expect(await store.insertRun(run(f.id, { dedupKey: null }))).toBe(true);
            expect((await store.listRuns({ paging: paging() })).total).toBe(3);
            await done();
        });

        it('insertRuns skips existing dedup keys and repeats in the batch, and counts the new ones', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            await store.insertRun(run(f.id, { dedupKey: 'k1' }));
            const added = await store.insertRuns([run(f.id, { dedupKey: 'k1' }), run(f.id, { dedupKey: 'k2' }), run(f.id, { dedupKey: 'k2' }), run(f.id), run(f.id, { dedupKey: 'k3' })]);
            expect(added).toBe(3);
            expect((await store.listRuns({ paging: paging() })).total).toBe(4);
            expect(await store.insertRuns([])).toBe(0);
            await done();
        });

        it('claimRuns takes queued, due waiting and lease-expired running runs, not future waits', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const queued = run(f.id, { createdAt: at(1) });
            const dueWait = run(f.id, { createdAt: at(2), status: 'waiting', wakeAt: at(40) });
            const futureWait = run(f.id, { createdAt: at(3), status: 'waiting', wakeAt: at(500) });
            const stale = run(f.id, { createdAt: at(4), status: 'running', claimToken: 'old', leaseUntil: at(30) });
            const live = run(f.id, { createdAt: at(5), status: 'running', claimToken: 'live', leaseUntil: at(900) });
            const released = run(f.id, { createdAt: at(6), status: 'running', claimToken: null, leaseUntil: null });
            const done1 = run(f.id, { createdAt: at(7), status: 'completed', completedAt: at(8) });
            await store.insertRuns([queued, dueWait, futureWait, stale, live, released, done1]);
            const claimed = await store.claimRuns(at(100), 10, claim('tok', at(160)), unlimited);
            expect(claimed.map((r) => r.id)).toEqual([queued.id, dueWait.id, stale.id, released.id]);
            for (const r of claimed) expect(r).toMatchObject({ status: 'running', claimToken: 'tok', leaseUntil: at(160) });
            expect(claimed[0].state).toEqual(emptyState());
            expect(claimed[0].trigger).toEqual({ kind: 'manual', input: { a: 1 } });
            expect(await store.claimRuns(at(100), 10, claim('tok2'), unlimited)).toEqual([]);
            expect((await store.getRun(futureWait.id))?.status).toBe('waiting');
            await done();
        });

        it('a run with a cancel requested is claimed at once, a waiting one whatever its wakeAt, and needs no slot', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const busy = run(f.id, { createdAt: at(1), status: 'running', claimToken: 'x', leaseUntil: at(900) });
            const waiting = run(f.id, { createdAt: at(2), status: 'waiting', wakeAt: at(9_000_000) });
            const queued = run(f.id, { createdAt: at(3) });
            const queued2 = run(f.id, { createdAt: at(4) });
            const farWait = run(f.id, { createdAt: at(5), status: 'waiting', wakeAt: at(9_000_000) });
            await store.insertRuns([busy, waiting, queued, queued2, farWait]);
            await store.requestCancel(waiting.id);
            await store.requestCancel(queued2.id);
            // The flow allows one run and holds one: queued waits for a slot, the cancelled ones do not
            const claimed = await store.claimRuns(at(100), 10, claim(), () => 1);
            expect(claimed.map((r) => r.id)).toEqual([waiting.id, queued2.id]);
            expect(claimed.every((r) => r.cancelRequested)).toBe(true);
            expect(await store.claimRuns(at(100), 10, claim('t2'), () => 1)).toEqual([]);
            await done();
        });

        it('a run parked as waiting while its cancel is requested is due at once (the cancel is never lost)', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id);
            await store.insertRun(r);
            const [mine] = await store.claimRuns(at(10), 5, claim('mine'), unlimited);
            await store.requestCancel(r.id);
            // The step parks (a signal wait with no deadline) after the cancel was asked for
            expect(await store.saveRun({ ...mine, status: 'waiting', wakeAt: '9999-12-31T00:00:00.000Z', claimToken: null, leaseUntil: null }, 'mine')).toBe(true);
            expect((await store.getRun(r.id))?.wakeAt).toBe('1970-01-01T00:00:00.000Z');
            const claimed = await store.claimRuns(at(20), 5, claim('next'), unlimited);
            expect(claimed.map((c) => c.id)).toEqual([r.id]);
            await done();
        });

        it('runCounts answers queued and held runs of the given flows only, finished ones not', async () => {
            await fresh();
            const a = flow({ name: 'a' });
            const b = flow({ name: 'b' });
            await store.insertFlow(a);
            await store.insertFlow(b);
            await store.insertRuns([
                run(a.id),
                run(a.id),
                run(a.id, { status: 'running', claimToken: 'x', leaseUntil: at(900) }),
                run(a.id, { status: 'waiting', wakeAt: at(900) }),
                run(a.id, { status: 'completed', completedAt: at(3) }),
                run(b.id),
            ]);
            expect(await store.runCounts([a.id])).toEqual(new Map([[a.id, { queued: 2, active: 2 }]]));
            expect((await store.runCounts([a.id, b.id])).get(b.id)).toEqual({ queued: 1, active: 0 });
            expect((await store.runCounts([])).size).toBe(0);
            await done();
        });

        it('claimRuns takes the oldest first and no more than the limit', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const runs = [3, 1, 4, 2, 5].map((s) => run(f.id, { createdAt: at(s) }));
            await store.insertRuns(runs);
            const first = await store.claimRuns(at(100), 2, claim('a'), unlimited);
            expect(first.map((r) => r.createdAt)).toEqual([at(1), at(2)]);
            const second = await store.claimRuns(at(100), 10, claim('b'), unlimited);
            expect(second.map((r) => r.createdAt)).toEqual([at(3), at(4), at(5)]);
            await done();
        });

        it('claimRuns respects the free slots of each flow (running and waiting count, a queued run needs a slot)', async () => {
            await fresh();
            const a = flow({ name: 'a' });
            const b = flow({ name: 'b' });
            await store.insertFlow(a);
            await store.insertFlow(b);
            await store.insertRuns([
                run(a.id, { createdAt: at(1), status: 'running', claimToken: 'x', leaseUntil: at(900) }),
                run(a.id, { createdAt: at(2), status: 'waiting', wakeAt: at(900) }),
                run(a.id, { createdAt: at(3) }),
                run(a.id, { createdAt: at(4) }),
                run(b.id, { createdAt: at(5) }),
                run(b.id, { createdAt: at(6) }),
                run(b.id, { createdAt: at(7) }),
            ]);
            // a allows 3 (2 held, 1 free); b allows 2
            const claimed = await store.claimRuns(at(100), 10, claim(), (id) => (id === a.id ? 3 : 2));
            expect(claimed.map((r) => r.createdAt)).toEqual([at(3), at(5), at(6)]);
            expect(await store.activeRunCounts()).toEqual(
                new Map([
                    [a.id, 3],
                    [b.id, 2],
                ]),
            );
            expect((await store.activeRunCounts([b.id])).get(b.id)).toBe(2);
            expect((await store.activeRunCounts([])).size).toBe(0);
            // Nothing frees up until a slot does: the capped flows' queued runs stay queued
            expect(await store.claimRuns(at(100), 10, claim('t2'), (id) => (id === a.id ? 3 : 2))).toEqual([]);
            expect(await store.queuedRunCount(a.id)).toBe(1);
            expect(await store.queuedRunCount(b.id)).toBe(1);
            expect(await store.unfinishedRunCount(a.id)).toBe(4);
            await done();
        });

        it('a flow at its limit does not starve the others (older queued runs behind it are looked past)', async () => {
            await fresh();
            const a = flow({ name: 'a' });
            const b = flow({ name: 'b' });
            await store.insertFlow(a);
            await store.insertFlow(b);
            await store.insertRuns([run(a.id, { createdAt: at(1), status: 'running', claimToken: 'x', leaseUntil: at(900) }), ...[2, 3, 4].map((s) => run(a.id, { createdAt: at(s) })), run(b.id, { createdAt: at(5) })]);
            const claimed = await store.claimRuns(at(100), 1, claim(), (id) => (id === a.id ? 1 : 5));
            expect(claimed.map((r) => r.flowId)).toEqual([b.id]);
            await done();
        });

        it('a claimed run is reclaimed once its lease expires, and at once after releaseClaim', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id);
            await store.insertRun(r);
            expect(await store.claimRuns(at(10), 5, claim('t1', at(70)), unlimited)).toHaveLength(1);
            expect(await store.claimRuns(at(69), 5, claim('t2', at(130)), unlimited)).toEqual([]);
            const again = await store.claimRuns(at(71), 5, claim('t2', at(130)), unlimited);
            expect(again.map((x) => [x.id, x.claimToken])).toEqual([[r.id, 't2']]);
            expect(await store.releaseClaim(r.id, 't1')).toBe(false);
            expect(await store.releaseClaim(r.id, 't2')).toBe(true);
            expect((await store.getRun(r.id))).toMatchObject({ claimToken: null, leaseUntil: null, status: 'running' });
            expect((await store.claimRuns(at(72), 5, claim('t3', at(140)), unlimited)).map((x) => x.claimToken)).toEqual(['t3']);
            await done();
        });

        it('renewLease needs the claim and a running run', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id);
            await store.insertRun(r);
            await store.claimRuns(at(10), 5, claim('t1', at(70)), unlimited);
            expect(await store.renewLease(r.id, 'other', at(200))).toBe(false);
            expect(await store.renewLease(r.id, 't1', at(200))).toBe(true);
            expect((await store.getRun(r.id))?.leaseUntil).toBe(at(200));
            expect(await store.claimRuns(at(100), 5, claim('t2'), unlimited)).toEqual([]);
            expect(await store.renewLease('nope', 't1', at(200))).toBe(false);
            await done();
        });

        it('saveRun with a lost claim returns false and writes neither the run nor any step', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id);
            await store.insertRun(r);
            const [mine] = await store.claimRuns(at(10), 5, claim('mine'), unlimited);
            const changed: FlowRunRecord = { ...mine, status: 'completed', output: { done: true }, completedAt: at(20), claimToken: null, leaseUntil: null };
            expect(await store.saveRun(changed, 'someone-else', { insert: [step(r.id, 1)] })).toBe(false);
            expect(await store.getRun(r.id)).toMatchObject({ status: 'running', output: null });
            expect((await store.listSteps(r.id, paging())).total).toBe(0);
            expect((await store.getFlow(f.id))?.lastRun?.status).toBe('queued');
            await done();
        });

        it('saveRun is one checkpoint: the run, step inserts and updates (an inserted seq that exists is replaced), and the last run', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id);
            await store.insertRun(r);
            const [mine] = await store.claimRuns(at(10), 5, claim('mine'), unlimited);
            const state: FlowRunState = { tokens: [{ id: 't', nodeId: 'a', visit: 1, attempt: 1 }], vars: { n: 1 }, steps: { a: { output: { ok: true } } }, visits: { a: 1 }, stepCount: 1 };
            expect(await store.saveRun({ ...mine, state, startedAt: at(10) }, 'mine', { insert: [step(r.id, 1), step(r.id, 2)] })).toBe(true);
            expect(await store.saveRun({ ...mine, state, startedAt: at(10) }, 'mine', { insert: [step(r.id, 2, { status: 'running', input: { replaced: true } }), step(r.id, 3)], update: [step(r.id, 1, { status: 'completed', port: 'out', output: { ok: true }, completedAt: at(11) })] })).toBe(true);
            const steps = await store.listSteps(r.id, paging());
            expect(steps.items.map((s) => [s.seq, s.status])).toEqual([[1, 'completed'], [2, 'running'], [3, 'running']]);
            expect(steps.items[0]).toMatchObject({ port: 'out', output: { ok: true }, completedAt: at(11) });
            expect(steps.items[1].input).toEqual({ replaced: true });
            expect((await store.getRun(r.id))?.state).toEqual(state);
            expect((await store.getFlow(f.id))?.lastRun).toEqual({ id: r.id, status: 'running', startedAt: at(10) });
            await done();
        });

        it('listSteps pages by seq', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id);
            await store.insertRun(r);
            const [mine] = await store.claimRuns(at(10), 5, claim('mine'), unlimited);
            await store.saveRun(mine, 'mine', { insert: [5, 1, 3, 2, 4].map((s) => step(r.id, s)) });
            const page = await store.listSteps(r.id, paging(2, 2));
            expect(page.total).toBe(5);
            expect(page.items.map((s) => s.seq)).toEqual([3, 4]);
            await done();
        });

        it('event waits: written once per run, step and token; read by exact type or namespace in one query; deleted by id, run or age; pruning a run drops its waits', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id, { status: 'completed', completedAt: at(10) });
            await store.insertRun(r);
            const wait = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, runId: r.id, stepId: 'w', tokenId: '1', type, matchJson: '{"until":1}', createdAt: at(1), ...extra });
            await store.insertEventWait(wait('a', 'acme:go'));
            await store.insertEventWait(wait('b', 'acme:go'));
            expect((await store.eventWaitsOfTypes(['acme:go'])).map((w) => w.id)).toEqual(['b']);
            await store.insertEventWait(wait('c', 'acme:*', { tokenId: '2' }));
            expect((await store.eventWaitsOfTypes(['acme:go', 'acme:*'])).map((w) => w.id).sort()).toEqual(['b', 'c']);
            expect(await store.eventWaitsOfTypes([])).toEqual([]);
            await store.deleteEventWaits({ ids: ['b'] });
            await store.insertEventWait(wait('d', 'x:y', { createdAt: '2000-01-01T00:00:00.000Z' }));
            await store.deleteEventWaits({ createdBefore: '2001-01-01T00:00:00.000Z' });
            expect((await store.eventWaitsOfTypes(['x:y', 'acme:*'])).map((w) => w.id)).toEqual(['c']);
            await store.pruneRuns(at(100));
            expect(await store.eventWaitsOfTypes(['acme:*'])).toEqual([]);
            await store.insertEventWait(wait('e', 'acme:*'));
            await store.deleteEventWaits({ runId: r.id });
            expect(await store.eventWaitsOfTypes(['acme:*'])).toEqual([]);
            await done();
        });

        it('stepsWithStatus answers every row of the run in those statuses, in seq order, past the first hundred', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id);
            await store.insertRun(r);
            const [mine] = await store.claimRuns(at(10), 5, claim('mine'), unlimited);
            const rows = Array.from({ length: 250 }, (_, i) => step(r.id, i + 1, { status: i === 149 || i === 249 ? 'waiting' : i === 3 ? 'failed' : 'completed' }));
            await store.saveRun(mine, 'mine', { insert: rows });
            expect((await store.stepsWithStatus(r.id, ['waiting'])).map((x) => x.seq)).toEqual([150, 250]);
            expect((await store.stepsWithStatus(r.id, ['waiting', 'failed'])).map((x) => x.seq)).toEqual([4, 150, 250]);
            expect(await store.stepsWithStatus(r.id, [])).toEqual([]);
            expect(await store.stepsWithStatus(r.id, ['cancelled'])).toEqual([]);
            expect(await store.stepsWithStatus('nope', ['waiting'])).toEqual([]);
            await done();
        });

        it('runIdOfDedupKey answers the run that holds the key, and nothing for another', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id, { dedupKey: 'parent:step:1' });
            expect(await store.insertRun(r)).toBe(true);
            expect(await store.runIdOfDedupKey('parent:step:1')).toBe(r.id);
            expect(await store.runIdOfDedupKey('parent:step:2')).toBeUndefined();
            expect(await store.insertRun(run(f.id, { dedupKey: 'parent:step:1' }))).toBe(false);
            await done();
        });

        it('what a run waits for is a column set when it parks and cleared by the claim that resumes it; the list filters and sorts by it', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const a = run(f.id, { createdAt: at(1) });
            const b = run(f.id, { createdAt: at(2) });
            const c = run(f.id, { createdAt: at(3), debug: true });
            await store.insertRuns([a, b, c]);
            const all = await store.claimRuns(at(10), 10, claim('tk'), unlimited);
            const park = async (id: string, kind: 'task' | 'timer', since: number) => {
                const claimed = all.find((r) => r.id === id)!;
                await store.saveRun({ ...claimed, status: 'waiting', wakeAt: at(5000), claimToken: null, leaseUntil: null, waitKind: kind, waitNodeId: 'review', waitSince: at(since) }, 'tk');
            };
            await park(a.id, 'task', 100);
            await park(b.id, 'timer', 50);
            await park(c.id, 'timer', 70);
            expect((await store.getRun(a.id))).toMatchObject({ status: 'waiting', waitKind: 'task', waitNodeId: 'review', waitSince: at(100) });
            const ids = async (q: object) => (await store.listRuns({ paging: paging(), ...q })).items.map((r) => r.id);
            expect(await ids({ waitingFor: ['timer'], sort: 'waiting' })).toEqual([b.id, c.id]);
            expect(await ids({ waitingFor: ['task', 'timer'], sort: 'waiting' })).toEqual([b.id, c.id, a.id]);
            expect(await ids({ waitingBefore: at(70), sort: 'waiting' })).toEqual([b.id, c.id]);
            expect(await ids({ debug: true })).toEqual([c.id]);
            expect(await ids({ debug: false, waitingFor: ['timer'] })).toEqual([b.id]);
            expect((await store.listRuns({ paging: paging() })).items.find((r) => r.id === a.id)).toMatchObject({ waitKind: 'task', wakeAt: at(5000), debug: false });
            // the claim that resumes it clears the columns
            const [again] = await store.claimRuns(at(6000), 10, claim('resume'), unlimited);
            expect(again.waitKind ?? null).toBeNull();
            expect(await store.getRun(again.id)).toMatchObject({ waitKind: null, waitNodeId: null, waitSince: null });
            await done();
        });

        it('waitingFor=queue and worker are filtered in the query, with a right total for paging; ref and detail come with the row', async () => {
            await fresh();
            const full = flow({ id: 'full', name: 'full', limits: { maxConcurrentRuns: 1, overlap: 'queue', maxQueued: 100 } });
            const roomy = flow({ id: 'roomy', name: 'roomy' });
            await store.insertFlow(full);
            await store.insertFlow(roomy);
            const busy = run(full.id, { createdAt: at(1) });
            const q1 = run(full.id, { createdAt: at(2) });
            const q2 = run(full.id, { createdAt: at(3) });
            const old = run(roomy.id, { createdAt: at(4) });
            const fresh1 = run(roomy.id, { createdAt: at(90) });
            await store.insertRuns([busy, q1, q2, old, fresh1]);
            // `busy` takes the only slot of `full`
            const [got] = (await store.claimRuns(at(5), 1, claim('k'), (id) => (id === 'full' ? 1 : 0))).filter((r) => r.id === busy.id);
            await store.saveRun({ ...got, status: 'waiting', wakeAt: at(5000), claimToken: null, leaseUntil: null, waitKind: 'task', waitNodeId: 'review', waitSince: at(6), waitRef: 'task-1', waitDetail: 'Finance reviews: groups finance', waitData: { title: 'Finance reviews', actors: { users: [], groups: ['finance'] } } }, 'k');
            const ids = async (kinds: string[], p = paging()) => store.listRuns({ waitingFor: kinds as never, workerBefore: at(60), sort: undefined, paging: p });
            const queue = await ids(['queue']);
            expect(queue.items.map((r) => r.id).sort()).toEqual([q1.id, q2.id].sort());
            expect(queue.total).toBe(2);
            const paged = await ids(['queue'], paging(2, 1));
            expect([paged.items.length, paged.total]).toEqual([1, 2]);
            expect((await ids(['worker'])).items.map((r) => r.id)).toEqual([old.id]);
            const both = await ids(['worker', 'queue', 'task']);
            expect(both.total).toBe(4);
            expect((await store.getRun(busy.id))).toMatchObject({ waitRef: 'task-1', waitDetail: 'Finance reviews: groups finance', waitData: { title: 'Finance reviews', actors: { users: [], groups: ['finance'] } } });
            expect((await store.listRuns({ waitingFor: ['task'], paging: paging() })).items[0]).toMatchObject({ waitRef: 'task-1', waitDetail: 'Finance reviews: groups finance' });
            // the claim that resumes it clears them
            const [again] = await store.claimRuns(at(6000), 1, claim('r'), () => 5);
            expect(await store.getRun(again.id)).toMatchObject({ waitRef: null, waitDetail: null });
            await done();
        });

        it('a step row keeps its trace', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id);
            await store.insertRun(r);
            const [claimed] = await store.claimRuns(at(10), 1, claim('t'), unlimited);
            const trace = { evaluations: [{ path: 'url', source: '{{ a }}', value: 1 }], mocked: false, events: [{ at: at(1), what: 'started' }] };
            const step = { runId: r.id, seq: 1, nodeId: 'n', type: 'control.set', status: 'completed' as const, visit: 1, attempt: 1, port: 'out', input: null, output: null, error: null, startedAt: at(1), completedAt: at(2), trace };
            await store.saveRun(claimed, 't', { insert: [step] });
            expect((await store.listSteps(r.id, paging())).items[0].trace).toEqual(trace);
            await store.saveRun(claimed, 't', { update: [{ ...step, trace: { ...trace, mocked: true } }] });
            expect((await store.listSteps(r.id, paging())).items[0].trace?.mocked).toBe(true);
            await done();
        });

        it('the flow row is written when a run starts and when it ends, not at every checkpoint', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id, { createdAt: at(1) });
            await store.insertRun(r);
            const [mine] = await store.claimRuns(at(10), 5, claim('mine'), unlimited);
            expect((await store.getFlow(f.id))?.lastRun).toMatchObject({ id: r.id, status: 'queued' });
            // the first checkpoint sets startedAt: that is the start
            await store.saveRun({ ...mine, startedAt: at(11) }, 'mine');
            expect((await store.getFlow(f.id))?.lastRun).toMatchObject({ id: r.id, status: 'running', startedAt: at(11) });
            // a wait and a later checkpoint leave the row alone
            await store.saveRun({ ...mine, startedAt: at(11), status: 'waiting', wakeAt: at(500), claimToken: null, leaseUntil: null }, 'mine');
            expect((await store.getFlow(f.id))?.lastRun).toMatchObject({ id: r.id, status: 'running' });
            const [again] = await store.claimRuns(at(600), 5, claim('again'), unlimited);
            await store.saveRun({ ...again, startedAt: at(11), status: 'completed', completedAt: at(601), claimToken: null, leaseUntil: null }, 'again');
            expect((await store.getFlow(f.id))?.lastRun).toMatchObject({ id: r.id, status: 'completed' });
            await done();
        });

        it('the last-run columns follow the newest run of a flow', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            expect((await store.getFlow(f.id))?.lastRun).toBeNull();
            const old = run(f.id, { createdAt: at(1) });
            const newer = run(f.id, { createdAt: at(5) });
            await store.insertRun(newer);
            await store.insertRun(old);
            expect((await store.listFlows({ paging: paging() })).items[0].lastRun).toEqual({ id: newer.id, status: 'queued', startedAt: at(5) });
            await done();
        });

        it('listRuns filters by flow, status and dates, pages, newest first, and carries no state, trigger, input or output', async () => {
            await fresh();
            const a = flow({ name: 'a' });
            const b = flow({ name: 'b' });
            await store.insertFlow(a);
            await store.insertFlow(b);
            const runs = [
                run(a.id, { createdAt: at(1), status: 'completed', completedAt: at(2), output: { big: true } }),
                run(a.id, { createdAt: at(10), status: 'failed', completedAt: at(11), error: { code: 'step_error', message: 'boom', nodeId: 'x' } }),
                run(a.id, { createdAt: at(20) }),
                run(b.id, { createdAt: at(30), status: 'completed', completedAt: at(31) }),
            ];
            await store.insertRuns(runs);
            const ids = async (q: Parameters<FlowsStore['listRuns']>[0]) => (await store.listRuns(q)).items.map((r) => r.id);
            expect(await ids({ paging: paging() })).toEqual([runs[3].id, runs[2].id, runs[1].id, runs[0].id]);
            expect(await ids({ flowId: a.id, paging: paging() })).toEqual([runs[2].id, runs[1].id, runs[0].id]);
            expect(await ids({ status: 'completed', paging: paging() })).toEqual([runs[3].id, runs[0].id]);
            expect(await ids({ status: ['failed', 'queued'], paging: paging() })).toEqual([runs[2].id, runs[1].id]);
            expect(await ids({ from: at(10), to: at(30), paging: paging() })).toEqual([runs[2].id, runs[1].id]);
            const page = await store.listRuns({ paging: paging(2, 3) });
            expect(page.total).toBe(4);
            expect(page.items.map((r) => r.id)).toEqual([runs[0].id]);
            const row = (await store.listRuns({ flowId: a.id, status: 'failed', paging: paging() })).items[0] as unknown as Record<string, unknown>;
            expect(row.error).toEqual({ code: 'step_error', message: 'boom', nodeId: 'x' });
            for (const key of ['state', 'trigger', 'input', 'output', 'draftDefinition']) expect(row[key], key).toBeUndefined();
            await done();
        });

        it('requestCancel sets the flag on an unfinished run and is false for a finished or unknown one', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const queued = run(f.id);
            const finished = run(f.id, { status: 'completed', completedAt: at(3) });
            await store.insertRuns([queued, finished]);
            expect(await store.requestCancel(queued.id)).toBe(true);
            expect((await store.getRun(queued.id))?.cancelRequested).toBe(true);
            expect(await store.requestCancel(finished.id)).toBe(false);
            expect((await store.getRun(finished.id))?.cancelRequested).toBe(false);
            expect(await store.requestCancel('nope')).toBe(false);
            await done();
        });

        it('saveRun never overwrites a cancel requested meanwhile, and isCancelRequested reads it', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const r = run(f.id);
            await store.insertRun(r);
            const [mine] = await store.claimRuns(at(10), 5, claim('mine'), unlimited);
            expect(await store.isCancelRequested(r.id)).toBe(false);
            await store.requestCancel(r.id);
            expect(await store.isCancelRequested(r.id)).toBe(true);
            expect(await store.saveRun({ ...mine, cancelRequested: false, state: { ...mine.state, stepCount: 3 } }, 'mine')).toBe(true);
            expect(await store.isCancelRequested(r.id)).toBe(true);
            expect((await store.getRun(r.id))?.state.stepCount).toBe(3);
            expect(await store.isCancelRequested('nope')).toBe(false);
            await done();
        });

        it('retryRun puts a failed or timed_out run back to queued with a new state, and nothing else', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const failed = run(f.id, { status: 'failed', completedAt: at(5), error: { code: 'x', message: 'y' }, output: { a: 1 }, cancelRequested: true, wakeAt: at(9), claimToken: 'old', leaseUntil: at(1) });
            const timedOut = run(f.id, { status: 'timed_out', completedAt: at(5), error: { code: 'run_timeout', message: 't' } });
            const others = (['completed', 'cancelled', 'queued', 'running', 'waiting'] as const).map((status) => run(f.id, { status, completedAt: status === 'completed' || status === 'cancelled' ? at(5) : null }));
            await store.insertRuns([failed, timedOut, ...others]);
            const state: FlowRunState = { tokens: [{ id: 't1', nodeId: 'bad', visit: 2, attempt: 1 }], vars: { v: 1 }, steps: {}, visits: { bad: 2 }, stepCount: 4 };
            const back = (await store.retryRun(failed.id, state))!;
            expect(back).toMatchObject({ id: failed.id, status: 'queued', state, error: null, output: null, completedAt: null, wakeAt: null, claimToken: null, leaseUntil: null, cancelRequested: false });
            expect((await store.retryRun(timedOut.id, state))?.status).toBe('queued');
            for (const other of others) expect(await store.retryRun(other.id, state), other.status).toBeUndefined();
            expect(await store.retryRun('nope', state)).toBeUndefined();
            expect((await store.getRun(others[0].id))?.status).toBe('completed');
            await done();
        });

        it('pruneRuns removes finished runs and their steps older than the cutoff, in batches, and leaves active runs', async () => {
            await fresh();
            const f = flow();
            await store.insertFlow(f);
            const oldRuns = [1, 2, 3, 4, 5].map((s) => run(f.id, { createdAt: at(s), status: s === 5 ? 'failed' : s === 4 ? 'cancelled' : 'completed', completedAt: at(s + 1) }));
            const recent = run(f.id, { createdAt: at(100), status: 'completed', completedAt: at(101) });
            const active = [run(f.id, { createdAt: at(1) }), run(f.id, { createdAt: at(1), status: 'waiting', wakeAt: at(999) })];
            await store.insertRuns([...oldRuns, recent, ...active]);
            // Steps of the old runs go with them: write one through a claim of a throwaway run first
            const holder = run(f.id, { createdAt: at(1) });
            await store.insertRun(holder);
            const [mine] = await store.claimRuns(at(1000), 50, claim('mine'), unlimited).then((claimed) => claimed.filter((r) => r.id === holder.id));
            await store.saveRun({ ...mine, status: 'completed', completedAt: at(2), claimToken: null, leaseUntil: null }, 'mine', { insert: [step(holder.id, 1), step(holder.id, 2)] });
            const removed = await store.pruneRuns(at(50), 2);
            expect(removed).toBe(6);
            expect((await store.listSteps(holder.id, paging())).total).toBe(0);
            expect(await store.getRun(oldRuns[0].id)).toBeUndefined();
            expect(await store.getRun(recent.id)).toBeDefined();
            expect(await store.getRun(active[0].id)).toBeDefined();
            expect(await store.getRun(active[1].id)).toBeDefined();
            expect(await store.pruneRuns(at(50))).toBe(0);
            await done();
        });

        it('deleteFlow removes its versions, runs and steps, and no other flow\'s', async () => {
            await fresh();
            const a = flow({ name: 'a' });
            const b = flow({ name: 'b' });
            await store.insertFlow(a);
            await store.insertFlow(b);
            await store.insertVersion({ flowId: a.id, version: 1, definition: definition(), note: null, publishedAt: at(1), publishedBy: null });
            await store.insertVersion({ flowId: b.id, version: 1, definition: definition(), note: null, publishedAt: at(1), publishedBy: null });
            const ra = run(a.id, { dedupKey: 'ka' });
            const rb = run(b.id, { dedupKey: 'kb' });
            await store.insertRuns([ra, rb]);
            const claimed = await store.claimRuns(at(10), 5, claim('t'), unlimited);
            for (const r of claimed) await store.saveRun(r, 't', { insert: [step(r.id, 1)] });
            await store.deleteFlow(a.id);
            expect(await store.getFlow(a.id)).toBeUndefined();
            expect(await store.getVersion(a.id, 1)).toBeUndefined();
            expect(await store.getRun(ra.id)).toBeUndefined();
            expect((await store.listSteps(ra.id, paging())).total).toBe(0);
            expect(await store.getFlow(b.id)).toBeDefined();
            expect(await store.getVersion(b.id, 1)).toBeDefined();
            expect((await store.listSteps(rb.id, paging())).total).toBe(1);
            // The dedup key is free again
            expect(await store.insertRun(run(b.id, { dedupKey: 'ka' }))).toBe(true);
            await done();
        });

        it('keeps the filter and the limits with the flow: setFlowState and updateFlow write them, lists read them', async () => {
            await fresh();
            const f = flow({ enabled: true, publishedVersion: 1 });
            await store.insertFlow(f);
            await store.setFlowState(f.id, { trigger: { type: 'trigger.event', event: 'a:b', filter: 'data.x == 1' }, limits: { maxConcurrentRuns: 2, overlap: 'skip', maxQueued: 7 }, runners: { groups: ['ops'] } }, { updatedAt: at(5) });
            expect((await store.getFlow(f.id))?.runners).toEqual({ groups: ['ops'] });
            await store.setFlowState(f.id, { runners: null }, { updatedAt: at(6) });
            expect((await store.getFlow(f.id))?.runners).toBeNull();
            await store.setFlowState(f.id, { runners: { groups: ['ops'] } }, { updatedAt: at(7) });
            expect(await store.getFlow(f.id)).toMatchObject({ trigger: { type: 'trigger.event', event: 'a:b', filter: 'data.x == 1' }, limits: { maxConcurrentRuns: 2, overlap: 'skip', maxQueued: 7 } });
            const [row] = await store.listTriggerFlows();
            expect(row.limits).toEqual({ maxConcurrentRuns: 2, overlap: 'skip', maxQueued: 7 });
            expect(await store.updateFlow({ ...(await store.getFlow(f.id))!, limits: { maxConcurrentRuns: 9, overlap: 'queue', maxQueued: 8 } }, 1)).toBe(true);
            expect((await store.listFlows({ paging: paging() })).items[0].limits).toEqual({ maxConcurrentRuns: 9, overlap: 'queue', maxQueued: 8 });
            await done();
        });

        it('survives documents of every shape (unicode, nested, large)', async () => {
            await fresh();
            const f = flow({ title: 'Ünïcode ✓ 日本語', draft: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: { text: 'a "quoted" \\ back\nslash', list: [1, { z: null }] } }], edges: [] } });
            await store.insertFlow(f);
            expect(await store.getFlow(f.id)).toEqual(f);
            const big = { text: 'x'.repeat(300_000) };
            const r = run(f.id, { input: big, trigger: { kind: 'event', data: big } });
            await store.insertRun(r);
            expect((await store.getRun(r.id))?.input).toEqual(big);
            await done();
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------------
// Harnesses

const sqliteHarness = async (): Promise<Harness> => {
    const db = new Database(':memory:');
    return { store: new SqlFlowsStore({ connection: sqliteConnection(db) }), cleanup: async () => void db.close() };
};

sharedSuite('memory', async () => ({ store: new MemoryFlowsStore(), cleanup: async () => undefined }));
sharedSuite('sqlite', sqliteHarness);

// The real databases, from the variables the other SQL tests use: QD_TEST_POSTGRES, QD_TEST_MYSQL, QD_TEST_MSSQL (a kind is skipped when its variable is not set)
const PG = process.env.QD_TEST_POSTGRES;
for (const kind of REAL_KINDS) {
    sharedSuite(kind, async () => {
        const { connection, close } = await openPool(kind);
        const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
        const store = new SqlFlowsStore({ connection, tablePrefix: prefix });
        return {
            store,
            cleanup: async () => {
                await store.ready();
                const quote = (n: string) => (kind === 'mysql' ? `\`${n}\`` : `"${n}"`);
                for (const table of [...FLOWS_TABLES].reverse().concat(['MigrationRuns', 'Migrations'] as never)) await connection.session((x) => x.exec(`DROP TABLE IF EXISTS ${quote(`${prefix}${table}`)}`));
                await close();
            },
        };
    });
}

if (PG) {
    describe('flows store: two instances on one PostgreSQL database (real concurrent connections)', () => {
        const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Pool } = require('pg') as typeof import('pg');
        const pools = [new Pool({ connectionString: PG, max: 6 }), new Pool({ connectionString: PG, max: 6 })];
        let stores: SqlFlowsStore[];
        beforeAll(async () => {
            const { postgresConnection } = await import('@qodalis/server-plugin-databases');
            stores = pools.map((pool) => new SqlFlowsStore({ connection: postgresConnection(pool as never), tablePrefix: prefix }));
            await stores[0].ready();
            await stores[1].ready();
        });
        afterAll(async () => {
            for (const table of [...FLOWS_TABLES].reverse().concat(['MigrationRuns', 'Migrations'] as never)) await pools[0].query(`DROP TABLE IF EXISTS "${prefix}${table}"`);
            await Promise.all(pools.map((p) => p.end()));
        });

        it('20 rounds of 20 queued runs, two workers claiming at once: every run is claimed exactly once', async () => {
            for (let round = 0; round < 20; round++) {
                const f = flow();
                await stores[0].insertFlow(f);
                const runs = Array.from({ length: 20 }, (_, i) => run(f.id, { createdAt: at(i) }));
                await stores[0].insertRuns(runs);
                const taken: string[][] = [[], []];
                const worker = async (n: number) => {
                    for (;;) {
                        const got = await stores[n].claimRuns(at(1000), 3, claim(`W${n}-${round}`, at(5000)), unlimited);
                        if (!got.length) return;
                        taken[n].push(...got.map((r) => r.id));
                    }
                };
                await Promise.all([worker(0), worker(1)]);
                const all = [...taken[0], ...taken[1]];
                expect(all.length).toBe(20);
                expect(new Set(all).size).toBe(20);
                expect(new Set(all)).toEqual(new Set(runs.map((r) => r.id)));
            }
        }, 60_000);

        it('maxConcurrentRuns holds across instances: eight claims at once on two instances, on a flow with one slot, take one run, 30 rounds', async () => {
            for (let round = 0; round < 30; round++) {
                const f = flow();
                await stores[0].insertFlow(f);
                await stores[0].insertRuns([1, 2, 3, 4, 5, 6, 7, 8].map((i) => run(f.id, { createdAt: at(i) })));
                const got = await Promise.all(Array.from({ length: 8 }, (_, i) => stores[i % 2].claimRuns(at(1000), 3, claim(`S${i}-${round}`, at(5000)), () => 1)));
                expect(got.flat().length).toBe(1);
                expect(await stores[0].activeRunCounts([f.id])).toEqual(new Map([[f.id, 1]]));
            }
        }, 60_000);

        it('a dedup key inserted from both instances at once makes one run', async () => {
            const f = flow();
            await stores[0].insertFlow(f);
            const results = await Promise.all([0, 1, 0, 1].map((n) => stores[n].insertRun(run(f.id, { dedupKey: 'sched:1' }))));
            expect((await stores[0].listRuns({ paging: paging(1, 50), flowId: f.id } as never)).total).toBe(1);
            expect(results.filter(Boolean)).toHaveLength(1);
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------------
// Memory only

describe('flows store: memory', () => {
    it('keeps the 1,000 newest finished runs and their steps', async () => {
        const store = new MemoryFlowsStore();
        const f = flow();
        await store.insertFlow(f);
        const runs = Array.from({ length: 1010 }, (_, i) => run(f.id, { createdAt: at(i), status: 'completed', completedAt: at(i + 1) }));
        for (let i = 0; i < runs.length; i += 100) await store.insertRuns(runs.slice(i, i + 100));
        expect((await store.listRuns({ paging: paging(1, 1) })).total).toBe(1000);
        expect(await store.getRun(runs[0].id)).toBeUndefined();
        expect(await store.getRun(runs[9].id)).toBeUndefined();
        expect(await store.getRun(runs[10].id)).toBeDefined();
        // Unfinished runs are never trimmed
        const queued = run(f.id, { createdAt: at(0) });
        await store.insertRun(queued);
        expect(await store.getRun(queued.id)).toBeDefined();
    });

    it('does not share objects with its callers', async () => {
        const store = new MemoryFlowsStore();
        const f = flow();
        await store.insertFlow(f);
        f.title = 'mutated';
        const read = (await store.getFlow(f.id))!;
        read.draft.nodes.length = 0;
        expect((await store.getFlow(f.id))?.title).not.toBe('mutated');
        expect((await store.getFlow(f.id))?.draft.nodes).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// The SQL store: counted statements (section 9a) and two instances on one database

/** A connection that records every statement a store sends. */
function recording(
    inner: QdSqlConnection,
    /** Runs after a statement answered; may replace its rows (to let another store act, or to hide a row). */
    after?: (sql: string, rows: unknown[]) => Promise<unknown[] | void>,
): { connection: QdSqlConnection; statements: string[]; reset(): void } {
    const statements: string[] = [];
    const wrap = (session: QdSqlSession): QdSqlSession => ({
        dialect: session.dialect,
        query: async (sql, params) => {
            statements.push(sql);
            const rows = await session.query(sql, params);
            return ((await after?.(sql, rows)) ?? rows) as never;
        },
        exec: async (script) => {
            statements.push(script);
            return session.exec(script);
        },
    });
    return {
        connection: { dialect: inner.dialect, database: inner.database, session: (fn) => inner.session((s) => fn(wrap(s))) },
        statements,
        reset: () => void statements.splice(0, statements.length),
    };
}

describe('flows store: statements of the SQL store (contract section 9a)', () => {
    const setup = async () => {
        const db = new Database(':memory:');
        const rec = recording(sqliteConnection(db));
        const store = new SqlFlowsStore({ connection: rec.connection });
        await store.ready();
        const f = flow();
        await store.insertFlow(f);
        rec.reset();
        return { db, rec, store, f };
    };

    it('listing flows and runs reads no document column', async () => {
        const { db, rec, store, f } = await setup();
        await store.insertRun(run(f.id));
        rec.reset();
        await store.listFlows({ paging: paging() });
        await store.listFlows({ q: 'x', enabled: true, origin: 'files', paging: paging() });
        await store.listRuns({ paging: paging() });
        await store.listRuns({ flowId: f.id, status: 'queued', paging: paging() });
        await store.listVersions(f.id, paging());
        await store.listTriggerFlows();
        await store.changeStamp();
        const reads = rec.statements.filter((s) => /^\s*SELECT/i.test(s));
        expect(reads.length).toBeGreaterThanOrEqual(10);
        for (const sql of reads) {
            expect(sql, sql).not.toMatch(/SELECT\s+\*/i);
            for (const document of ['DraftJson', 'DefinitionJson', 'TriggerJson', 'InputJson', 'StateJson', 'OutputJson', 'DraftDefinitionJson']) expect(sql, `${document} in ${sql}`).not.toContain(document);
        }
        db.close();
    });

    it('a runs list filtered by statuses is a UNION of one indexed query per status: no scan of the runs table, same answers', async () => {
        const db = new Database(':memory:');
        const seen: Array<{ sql: string; params: unknown[] }> = [];
        const inner = sqliteConnection(db);
        const connection = { dialect: inner.dialect, database: inner.database, session: <T>(fn: (s: any) => Promise<T>) => inner.session((s) => fn({ dialect: s.dialect, query: async (sql: string, params?: unknown[]) => (seen.push({ sql, params: params ?? [] }), s.query(sql, params)), exec: (x: string) => s.exec(x) })) };
        const store = new SqlFlowsStore({ connection: connection as never });
        await store.ready();
        const f = flow();
        const g = flow({ name: 'other' });
        await store.insertFlow(f);
        await store.insertFlow(g);
        const statuses = ['queued', 'completed', 'failed', 'cancelled'] as const;
        for (let i = 0; i < 120; i++) await store.insertRun({ ...run(i % 2 ? f.id : g.id), id: `r${String(i).padStart(3, '0')}`, status: statuses[i % 4], createdAt: at(i) } as never);
        const memory = new MemoryFlowsStore();
        await memory.insertFlow(f);
        await memory.insertFlow(g);
        for (let i = 0; i < 120; i++) await memory.insertRun({ ...run(i % 2 ? f.id : g.id), id: `r${String(i).padStart(3, '0')}`, status: statuses[i % 4], createdAt: at(i) } as never);
        seen.length = 0;
        for (const query of [
            { status: ['queued', 'failed'], paging: paging(1, 10) },
            { status: ['completed', 'failed', 'cancelled'], paging: paging(3, 7) },
            { status: ['queued', 'failed'], flowId: f.id, paging: paging(1, 50) },
            { status: ['queued', 'cancelled'], from: at(20), to: at(100), paging: paging(2, 5) },
        ] as const) {
            const a = await store.listRuns(query as never);
            const b = await memory.listRuns(query as never);
            expect(a.total).toBe(b.total);
            expect(a.items.map((r) => r.id)).toEqual(b.items.map((r) => r.id));
        }
        const lists = seen.filter((s) => /UNION ALL/.test(s.sql) && /ORDER BY/.test(s.sql));
        expect(lists.length).toBeGreaterThanOrEqual(4);
        for (const { sql, params } of seen.filter((s) => /UNION ALL/.test(s.sql))) {
            // The statement is a union (one branch per status), and the plan never walks the whole runs table
            expect(sql.match(/UNION ALL/g)!.length).toBeGreaterThanOrEqual(1);
            const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{ detail: string }>;
            for (const step of plan) expect(step.detail, `${step.detail} in ${sql}`).not.toMatch(/^SCAN (QdFlowRuns|"QdFlowRuns")\b(?! USING)/);
            // every branch searches the runs table by an index (the status index; with a flow filter the planner may take the flow's)
            const searches = plan.filter((s) => /^SEARCH QdFlowRuns USING (COVERING )?INDEX/.test(s.detail));
            expect(searches.length, JSON.stringify(plan)).toBeGreaterThanOrEqual(sql.match(/UNION ALL/g)!.length + 1);
        }
        db.close();
    });

    it('my tasks is two statements (a count and a page) read through indexes, never a scan of every task, and the badge is one', async () => {
        const db = new Database(':memory:');
        const seen: Array<{ sql: string; params: unknown[] }> = [];
        const inner = sqliteConnection(db);
        const connection = { dialect: inner.dialect, database: inner.database, session: <T>(fn: (s: any) => Promise<T>) => inner.session((s) => fn({ dialect: s.dialect, query: async (sql: string, params?: unknown[]) => (seen.push({ sql, params: params ?? [] }), s.query(sql, params)), exec: (x: string) => s.exec(x) })) };
        const store = new SqlFlowsStore({ connection: connection as never });
        await store.ready();
        const groups = ['finance', 'ops', 'hr', 'legal'];
        for (let i = 0; i < 400; i++) {
            await store.insertTask({
                id: `t${i}`, runId: `r${i}`, flowId: 'f', flowName: 'x', nodeId: 'ask', visit: 1, title: 'T', description: null, form: [], outcomes: [{ name: 'ok' }], actors: { groups: [groups[i % 4]] }, status: i % 5 === 0 ? 'completed' : 'open',
                claimedBy: null, claimedAt: null, completedBy: null, completedAt: null, outcome: null, values: null, comment: null, dueAt: null, remindAt: null, createdAt: at(i),
            });
        }
        const mine = { userId: 'u1', keys: [{ kind: 'group' as const, value: 'finance' }, { kind: 'user' as const, value: 'ann' }] };
        seen.length = 0;
        const listed = await store.listTasks({ mine, status: 'open', paging: paging(1, 20) });
        const listStatements = [...seen];
        seen.length = 0;
        const counted = await store.countTasks(mine);
        const countStatements = [...seen];
        expect(listed.total).toBe(counted.open);
        expect(listStatements).toHaveLength(2);
        expect(countStatements).toHaveLength(1);
        for (const { sql, params } of [...listStatements, ...countStatements]) {
            const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{ detail: string }>;
            for (const step of plan) expect(step.detail, `${step.detail} in ${sql}`).not.toMatch(/^SCAN QdFlowTasks$/);
        }
        db.close();
    });

    it('the action stamp is one statement', async () => {
        const { db, rec, store } = await setup();
        rec.reset();
        await store.actionStamp();
        expect(rec.statements).toHaveLength(1);
        db.close();
    });

    it('a claim tick with nothing due makes one query', async () => {
        const { db, rec, store, f } = await setup();
        await store.insertRun(run(f.id, { status: 'waiting', wakeAt: at(999) }));
        await store.insertRun(run(f.id, { status: 'running', claimToken: 'x', leaseUntil: at(999) }));
        rec.reset();
        expect(await store.claimRuns(at(10), 10, claim(), unlimited)).toEqual([]);
        expect(rec.statements).toHaveLength(1);
        rec.reset();
        expect(await new SqlFlowsStore({ connection: rec.connection }).changeStamp()).toBeDefined();
        db.close();
    });

    it('a claim tick with work takes one candidate query, one grouped count and one transaction', async () => {
        const { db, rec, store, f } = await setup();
        await store.insertRuns([1, 2, 3].map((s) => run(f.id, { createdAt: at(s) })));
        rec.reset();
        const claimed = await store.claimRuns(at(10), 10, claim(), unlimited);
        expect(claimed).toHaveLength(3);
        const kinds = rec.statements.map((s) => s.trim().split(/\s+/)[0].toUpperCase());
        expect(kinds).toEqual(['SELECT', 'SELECT', 'BEGIN', 'UPDATE', 'SELECT', 'COMMIT']);
        expect(rec.statements[1]).toMatch(/GROUP BY/i);
        db.close();
    });

    it('a checkpoint is one transaction', async () => {
        const { db, rec, store, f } = await setup();
        const r = run(f.id);
        await store.insertRun(r);
        const [mine] = await store.claimRuns(at(10), 5, claim('mine'), unlimited);
        rec.reset();
        expect(await store.saveRun({ ...mine, startedAt: at(10) }, 'mine', { insert: [step(r.id, 1), step(r.id, 2)], update: [step(r.id, 1, { status: 'completed', completedAt: at(11) })] })).toBe(true);
        const begins = rec.statements.filter((s) => /^BEGIN/i.test(s.trim()));
        const commits = rec.statements.filter((s) => /^COMMIT/i.test(s.trim()));
        expect(begins).toHaveLength(1);
        expect(commits).toHaveLength(1);
        expect(rec.statements[0]).toMatch(/^BEGIN/i);
        expect(rec.statements[rec.statements.length - 1]).toMatch(/^COMMIT/i);
        expect(rec.statements.some((s) => /ROLLBACK/i.test(s))).toBe(false);
        // A lost claim is also one transaction, rolled back or committed empty, and writes nothing
        rec.reset();
        expect(await store.saveRun({ ...mine, status: 'completed' }, 'lost', { insert: [step(r.id, 3)] })).toBe(false);
        expect(rec.statements.filter((s) => /^(INSERT|UPDATE|DELETE)/i.test(s.trim()))).toEqual([]);
        db.close();
    });

    it('the active-run count is one grouped query', async () => {
        const { db, rec, store, f } = await setup();
        const g = flow({ name: 'g' });
        await store.insertFlow(g);
        await store.insertRuns([run(f.id, { status: 'running', claimToken: 'x', leaseUntil: at(900) }), run(g.id, { status: 'waiting', wakeAt: at(900) }), run(g.id, { status: 'waiting', wakeAt: at(900) })]);
        rec.reset();
        const counts = await store.activeRunCounts([f.id, g.id]);
        expect(rec.statements).toHaveLength(1);
        expect(rec.statements[0]).toMatch(/GROUP BY/i);
        expect(counts).toEqual(
            new Map([
                [f.id, 1],
                [g.id, 2],
            ]),
        );
        db.close();
    });

    it('the runs table has the indexes of the contract, including CreatedAt for the newest-first listing', async () => {
        const { db } = await setup();
        const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'QdFlowRuns' AND name LIKE 'IX_%'").all() as Array<{ name: string }>).map((i) => i.name).sort();
        expect(indexes).toEqual(['IX_QdFlowRuns_CompletedAt', 'IX_QdFlowRuns_CreatedAt', 'IX_QdFlowRuns_FlowId_CreatedAt', 'IX_QdFlowRuns_Status_CreatedAt', 'IX_QdFlowRuns_Status_FlowId', 'IX_QdFlowRuns_Status_WakeAt']);
        const plan = db.prepare("EXPLAIN QUERY PLAN SELECT \"Id\" FROM \"QdFlowRuns\" ORDER BY \"CreatedAt\" DESC, \"Id\" DESC LIMIT 20").all() as Array<{ detail: string }>;
        expect(plan.map((r) => r.detail).join(' ')).toContain('IX_QdFlowRuns_CreatedAt');
        db.close();
    });

    it('a batch of runs is one transaction and a new flow is a single statement', async () => {
        const { db, rec, store, f } = await setup();
        rec.reset();
        await store.insertRuns([1, 2, 3, 4].map((s) => run(f.id, { createdAt: at(s), dedupKey: `k${s}` })));
        expect(rec.statements.filter((s) => /^BEGIN/i.test(s.trim()))).toHaveLength(1);
        rec.reset();
        await store.insertFlow(flow());
        expect(rec.statements).toHaveLength(1);
        db.close();
    });
});

describe('flows store: two stores on one SQLite file', () => {
    let dir: string;
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'flows-store-'));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    // One thread drives both handles, so a statement of one cannot wait for the other: the races below are
    // interleaved at the statement where another instance would act, which is what the conditional updates guard.
    const open = async (name: string, after?: Parameters<typeof recording>[1]) => {
        const db = new Database(join(dir, name));
        const rec = recording(sqliteConnection(db), after);
        const store = new SqlFlowsStore({ connection: rec.connection });
        await store.ready();
        return { db, store };
    };

    it('a run is claimed by exactly one', async () => {
        const a = await open('one.db');
        const b = await open('one.db');
        const f = flow();
        await a.store.insertFlow(f);
        await a.store.insertRuns(Array.from({ length: 30 }, (_, i) => run(f.id, { createdAt: at(i) })));
        const fromA = await a.store.claimRuns(at(100), 20, claim('A', at(200)), unlimited);
        const fromB = await b.store.claimRuns(at(100), 20, claim('B', at(200)), unlimited);
        expect(fromA).toHaveLength(20);
        expect(fromB).toHaveLength(10);
        const all = [...fromA, ...fromB].map((r) => r.id);
        expect(new Set(all).size).toBe(30);
        // What A holds, B cannot save, and the reverse
        expect(await b.store.saveRun({ ...fromA[0], status: 'completed' }, 'B')).toBe(false);
        expect(await b.store.saveRun({ ...fromA[0], status: 'completed' }, 'A')).toBe(true);
        a.db.close();
        b.db.close();
    });

    it('a run another instance claims between the candidate query and the update is not claimed twice', async () => {
        let other: SqlFlowsStore | undefined;
        let acted = false;
        const a = await open('race.db', async (sql) => {
            // After A has read its candidates, B claims them all
            if (!acted && /UNION ALL/.test(sql)) {
                acted = true;
                await other!.claimRuns(at(100), 50, claim('B', at(200)), unlimited);
            }
        });
        const b = await open('race.db');
        other = b.store;
        const f = flow();
        await a.store.insertFlow(f);
        await a.store.insertRuns(Array.from({ length: 5 }, (_, i) => run(f.id, { createdAt: at(i) })));
        const fromA = await a.store.claimRuns(at(100), 50, claim('A', at(200)), unlimited);
        expect(acted).toBe(true);
        expect(fromA).toEqual([]);
        expect((await b.store.getRun((await a.store.listRuns({ paging: paging() })).items[0].id))?.claimToken).toBe('B');
        a.db.close();
        b.db.close();
    });

    it('a schedule that fires on both instances creates one run (the dedup key)', async () => {
        const a = await open('two.db');
        const b = await open('two.db');
        const f = flow();
        await a.store.insertFlow(f);
        const key = `schedule:${f.id}:2026-12-24T10:00`;
        expect(await a.store.insertRun(run(f.id, { dedupKey: key }))).toBe(true);
        expect(await b.store.insertRun(run(f.id, { dedupKey: key }))).toBe(false);
        expect(await b.store.insertRuns([run(f.id, { dedupKey: key })])).toBe(0);
        expect((await a.store.listRuns({ paging: paging() })).total).toBe(1);
        a.db.close();
        b.db.close();
    });

    it('a unique violation on a dedup key (a race the check missed) is the same as an existing key', async () => {
        // The check of A is blind: it sees no key, so the insert meets the unique index
        const blind = async (sql: string) => (/SELECT "DedupKey"/.test(sql) ? [] : undefined);
        const a = await open('blind.db', blind);
        const f = flow();
        await a.store.insertFlow(f);
        const key = 'event:f:1';
        expect(await a.store.insertRun(run(f.id, { dedupKey: key }))).toBe(true);
        expect(await a.store.insertRun(run(f.id, { dedupKey: key }))).toBe(false);
        expect(await a.store.insertRuns([run(f.id, { dedupKey: key }), run(f.id, { dedupKey: 'event:f:2' }), run(f.id)])).toBe(2);
        expect((await a.store.listRuns({ paging: paging() })).total).toBe(3);
        a.db.close();
    });
});
