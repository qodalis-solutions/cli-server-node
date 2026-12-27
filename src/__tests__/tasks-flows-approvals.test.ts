/**
 * Approvals in My work (spec sections 8 and 19): the flows plugin registers a provider with the tasks plugin; one item per open task for people the
 * person may act on, in the totals and the count, dropped from the cached count when a task opens or closes. And each plugin alone: nothing
 * registered, nothing broken, flows' own Approvals unchanged.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { ORDERS, disposeBoth, newProject, newTask, startBoth, until, waitingRun, type Both } from './tasks-flows-helpers';

afterEach(disposeBoth);

const USERS = {
    ann: ['tasks:use', 'flows:tasks'],
    bob: ['tasks:use', 'flows:tasks'],
    cy: ['tasks:use'],
    dan: ['tasks:use', 'flows:tasks', 'ops:approve'],
};

const approvalFlow = (name: string, actors: object, title = 'Approve {{ trigger.input.what }}', due?: string) => ({
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: { params: [{ name: 'what', type: 'string', default: 'a refund' }] } },
        { id: 'ask', type: 'human.task', config: { title, actors, ...(due ? { due } : {}) } },
        { id: 'yes', type: 'control.end', config: { output: { result: 'approved' } } },
        { id: 'no', type: 'control.end', config: { output: { result: 'rejected' } } },
    ],
    edges: [{ id: 'e1', from: 'trigger', to: 'ask', port: 'out' }, { id: 'e2', from: 'ask', to: 'yes', port: 'approve' }, { id: 'e3', from: 'ask', to: 'no', port: 'reject' }],
});

async function openApproval(w: Both, name: string, actors: object, what = 'a refund') {
    const flow = await w.flows.service.create(SYSTEM_CALLER, { name, definition: approvalFlow(name, actors) });
    await w.flows.service.publish(SYSTEM_CALLER, flow.id, {});
    const { runId } = await w.flows.service.startRun(name, { input: { what } }, SYSTEM_CALLER);
    await waitingRun(w, runId);
    const task = (await w.flows.store.listTasks({ run: runId, paging: { page: 1, size: 5, skip: 0 } } as never)).items[0];
    return { runId, taskId: task.id };
}

describe.each(ORDERS)('Approvals in My work (%s)', (order) => {
    it('one item per open task the person may act on, in the totals and the count; nobody else sees it', async () => {
        const w = await startBoth({ order, users: USERS });
        const mine = await openApproval(w, 'for-ann', { users: ['ann'] }, 'Q4');
        await openApproval(w, 'for-ops', { permission: 'ops:approve' }, 'the server');
        const annWork = (await w.api('get', '/my-work', 'ann')).body;
        expect(annWork.unavailable).toEqual([]);
        expect(annWork.totals).toMatchObject({ assigned: 0, approval: 1 });
        expect(annWork.total).toBe(1);
        expect(annWork.items).toHaveLength(1);
        expect(annWork.items[0]).toEqual({ kind: 'approval', id: mine.taskId, title: 'Approve Q4', subtitle: 'for-ann', url: `/x/flows/tasks/${mine.taskId}`, dueAt: null, priority: null, state: 'open', source: 'flows', createdAt: expect.any(String) });
        // only the kind asked for; another kind keeps the item out
        expect((await w.api('get', '/my-work?kind=approval', 'ann')).body.items).toHaveLength(1);
        expect((await w.api('get', '/my-work?kind=assigned', 'ann')).body.items).toHaveLength(0);
        // the people it was not for, and a person without flows:tasks
        expect((await w.api('get', '/my-work', 'bob')).body).toMatchObject({ total: 0, totals: { approval: 0 }, items: [] });
        expect((await w.api('get', '/my-work', 'cy')).body).toMatchObject({ total: 0, totals: { approval: 0 }, items: [] });
        // a permission actor
        const dan = (await w.api('get', '/my-work', 'dan')).body;
        expect(dan.items.map((i: any) => i.subtitle)).toEqual(['for-ops']);
        expect((await w.api('get', '/my-work/count', 'dan')).body).toMatchObject({ total: 1, totals: { approval: 1 } });
    });

    it('a task someone else claimed is no longer an item or a count for the other actors', async () => {
        const w = await startBoth({ order, users: USERS });
        const t = await openApproval(w, 'shared', { users: ['ann', 'bob'] });
        expect((await w.api('get', '/my-work/count', 'bob')).body.totals.approval).toBe(1);
        await w.flowApi('post', `/tasks/${t.taskId}/claim`, 'ann').expect(200);
        await until(async () => (await w.api('get', '/my-work/count', 'bob')).body.totals.approval === 0, 'the count of bob to drop', 2000);
        expect((await w.api('get', '/my-work?kind=approval', 'bob')).body.items).toHaveLength(0);
        const ann = (await w.api('get', '/my-work?kind=approval', 'ann')).body;
        expect(ann.items.map((i: any) => i.state)).toEqual(['claimed']);
        expect((await w.api('get', '/my-work/count', 'ann')).body.totals.approval).toBe(1);
    });

    it('a claimed and a finished task: the count follows at once although it is cached, and the item goes when the task is decided', async () => {
        const w = await startBoth({ order, users: USERS });
        const a = await openApproval(w, 'for-ann', { users: ['ann'] });
        // the count is cached for ten seconds; the events that open and close a task drop it
        expect((await w.api('get', '/my-work/count', 'ann')).body).toMatchObject({ total: 1, totals: { approval: 1 } });
        const b = await openApproval(w, 'for-ann-too', { users: ['ann'] }, 'another');
        await until(async () => (await w.api('get', '/my-work/count', 'ann')).body.totals.approval === 2, 'the count to follow the new task', 2000);
        await w.flowApi('post', `/tasks/${a.taskId}/claim`, 'ann').expect(200);
        const claimed = (await w.api('get', '/my-work?kind=approval', 'ann')).body.items.find((i: any) => i.id === a.taskId);
        expect(claimed.state).toBe('claimed');
        await w.flowApi('post', `/tasks/${a.taskId}/complete`, 'ann', { outcome: 'approve' }).expect(200);
        await until(async () => (await w.api('get', '/my-work/count', 'ann')).body.totals.approval === 1, 'the count to follow the decision', 2000);
        expect((await w.api('get', '/my-work', 'ann')).body.items.map((i: any) => i.id)).toEqual([b.taskId]);
        await w.flowApi('post', `/tasks/${b.taskId}/complete`, 'ann', { outcome: 'reject' }).expect(200);
        await until(async () => (await w.api('get', '/my-work/count', 'ann')).body.total === 0, 'the count to reach zero', 2000);
        expect((await w.api('get', '/my-work', 'ann')).body.items).toEqual([]);
        expect((await w.flows.service.run(SYSTEM_CALLER, a.runId)).status).toBe('completed');
        // Approvals of flows is as before
        expect((await w.flowApi('get', '/tasks?status=completed', 'ann')).body.total).toBe(2);
    });

    it('a task with a deadline shows it as dueAt; items sit with the tasks of the person in the order of My work', async () => {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'RB');
        await newTask(w, 'ann', 'RB', { title: 'mine', assignees: ['ann'], priority: 'low' });
        const flow = await w.flows.service.create(SYSTEM_CALLER, { name: 'dated', definition: approvalFlow('dated', { users: ['ann'] }, 'Approve it', '2d') });
        await w.flows.service.publish(SYSTEM_CALLER, flow.id, {});
        const { runId } = await w.flows.service.startRun('dated', {}, SYSTEM_CALLER);
        await waitingRun(w, runId);
        const work = (await w.api('get', '/my-work', 'ann')).body;
        expect(work.totals).toMatchObject({ assigned: 1, approval: 1 });
        // the total of the list is every kind's count, the approvals among them (the person also watches the task they made)
        expect(work.total).toBe(Object.values(work.totals as Record<string, number>).reduce((n, v) => n + v, 0));
        const approval = work.items.find((i: any) => i.kind === 'approval');
        expect(approval.dueAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(work.items.map((i: any) => i.kind).sort()).toEqual(['approval', 'assigned', 'watching']);
    });
});

describe('each plugin alone', () => {
    it('tasks alone: My work has no approvals, asking for the kind is refused, and no step or trigger exists', async () => {
        const w = await startBoth({ only: 'tasks', users: USERS });
        await newProject(w, 'ann', 'RB');
        const work = (await w.api('get', '/my-work', 'ann')).body;
        expect(work.totals.approval).toBeUndefined();
        expect(work.unavailable).toEqual([]);
        expect((await w.api('get', '/my-work?kind=approval', 'ann')).status).toBe(400);
        expect(w.tasks.service.myWork.sources()).toEqual([]);
        expect((await w.api('get', '/my-work/count', 'ann')).body.totals.approval).toBeUndefined();
    });

    it('flows alone: Approvals work as before, the catalog has no Tasks steps or trigger, and nothing was registered', async () => {
        const w = await startBoth({ only: 'flows', users: USERS });
        const catalog = w.flows.service.stepCatalog(SYSTEM_CALLER);
        expect(catalog.some((e) => e.group === 'Tasks' || e.type === 'trigger.task')).toBe(false);
        const mine = await openApproval(w, 'for-ann', { users: ['ann'] });
        expect((await w.flowApi('get', '/tasks', 'ann')).body).toMatchObject({ total: 1, items: [{ id: mine.taskId }] });
        expect((await w.flowApi('get', '/tasks/count', 'ann')).body).toMatchObject({ open: 1 });
        // a flow that uses a Tasks step does not validate
        const flow = await w.flows.service.create(SYSTEM_CALLER, { name: 'uses-tasks', definition: { schema: 1, permissions: ['tasks:use'], nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 's', type: 'tasks.create', config: { project: 'RB', title: 'x' } }], edges: [{ id: 'e1', from: 'trigger', to: 's', port: 'out' }] } });
        expect(flow.issues.map((i: any) => i.code)).toContain('unknown_type');
    });
});
