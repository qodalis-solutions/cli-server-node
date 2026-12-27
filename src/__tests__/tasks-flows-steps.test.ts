/**
 * The steps `tasks.create`, `tasks.update`, `tasks.move`, `tasks.comment`, `tasks.wait` and the trigger `trigger.task` (spec section 19) with both
 * plugins mounted, in either order: the catalog, a flow that works through three projects, the failure codes, the one retry on a conflict, the wait
 * (already there, timeout, deleted, after a restart), the trigger (kinds, filters, membership, input, no self-trigger, depth 5) and the cost of a step.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCliEvent, type FlowStepContext, type FlowStepType } from '@qodalis/cli-server-abstractions';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { EventWaiters } from '../../plugins/flows/wait-for-event';
import { TasksError } from '../../plugins/tasks/errors';
import { ORDERS, addFlowMember, disposeBoth, finishedRun, newProject, newTask, publishFlow, runsOf, startBoth, statusId, until, waitingRun, type Both } from './tasks-flows-helpers';

afterEach(disposeBoth);

const USERS = { ann: ['tasks:use', 'flows:read'], bob: ['tasks:use'] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What the engine hands a step, for a test that runs one step by itself. */
function stepContext(w: Both, flowId: string, flowName: string, permissions: string[], config: Record<string, unknown>, extra: Partial<FlowStepContext> = {}): FlowStepContext {
    return {
        config,
        context: { trigger: {}, steps: {}, vars: {}, run: { id: 'run-1', correlationId: 'corr-1', hops: 0 }, flow: { id: flowId, name: flowName, version: 1 } },
        idempotencyKey: 'run-1:s:1',
        signal: new AbortController().signal,
        caller: { userId: `flow:${flowName}`, userName: `flow:${flowName}`, permissions },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        now: () => new Date(),
        flow: { id: flowId, name: flowName, version: 1 },
        runId: 'run-1',
        nodeId: 's',
        visit: 1,
        ...extra,
    } as FlowStepContext;
}
const step = (w: Both, type: string): FlowStepType => w.flows.registry.get(type)!;
const run = (w: Both, type: string, flowId: string, config: Record<string, unknown>, permissions = ['tasks:use'], extra: Partial<FlowStepContext> = {}) => step(w, type).execute!(stepContext(w, flowId, 'unit', permissions, config, extra));

describe.each(ORDERS)('the tasks steps and trigger with both plugins (%s)', (order) => {
    it('the catalog lists the steps in the group Tasks and the trigger, with schemas the builder can draw; validation asks for tasks:use and checks the config', async () => {
        const w = await startBoth({ order, users: USERS });
        const catalog = w.flows.service.stepCatalog(SYSTEM_CALLER);
        const byType = (t: string) => catalog.find((e) => e.type === t)!;
        for (const type of ['tasks.create', 'tasks.update', 'tasks.move', 'tasks.comment', 'tasks.wait']) {
            expect(byType(type), type).toMatchObject({ group: 'Tasks', plugin: 'tasks', available: true, requiredPermissions: ['tasks:use'] });
            expect(byType(type).configSchema).toMatchObject({ type: 'object' });
        }
        expect(byType('tasks.wait').ports).toEqual(['out', 'timeout', 'deleted']);
        expect(byType('tasks.create')).toMatchObject({ ports: ['out'] });
        expect(byType('trigger.task')).toMatchObject({ group: 'trigger', plugin: 'tasks', ports: ['out'] });
        expect((byType('tasks.create').configSchema as any).properties.project.format).toBe('task-project');
        expect((byType('tasks.move').configSchema as any).properties.status.format).toBe('task-status');
        expect((byType('trigger.task').configSchema as any).required).toEqual(['on', 'project']);

        const nodes = (trigger: object, config: object) => [{ id: 'trigger', ...trigger }, { id: 's', type: 'tasks.move', config }, { id: 'end', type: 'control.end', config: {} }];
        const edges = [{ id: 'e1', from: 'trigger', to: 's', port: 'out' }, { id: 'e2', from: 's', to: 'end', port: 'out' }];
        const made = (name: string, permissions: string[], trigger: object, config: object) => w.flows.service.create(SYSTEM_CALLER, { name, definition: { schema: 1, permissions, nodes: nodes(trigger, config), edges } });
        const plain = { type: 'trigger.manual', config: {} };
        const noPermission = await made('no-permission', [], plain, { ref: 'RB-1', status: 'Done' });
        expect(noPermission.issues.map((i: any) => i.code)).toContain('missing_permission');
        const badTrigger = await made('bad-trigger', ['tasks:use'], { type: 'trigger.task', config: { on: ['deleted'], toStatus: 'Done' } }, { ref: 'RB-1', status: 'Done' });
        expect([...new Set(badTrigger.issues.filter((i: any) => i.nodeId === 'trigger').map((i: any) => String(i.field).split('.')[0]))].sort()).toEqual(['on', 'project', 'toStatus']);
        const good = await made('good', ['tasks:use'], { type: 'trigger.task', config: { on: ['moved'], project: 'RB', toCategory: 'done' } }, { ref: '{{ trigger.input.task.ref }}', status: 'Done' });
        // create answers the guard warnings too: the flow is no member of RB
        expect(good.issues.filter((i: any) => i.severity === 'error')).toEqual([]);
        expect(good.issues.map((i: any) => i.code)).toEqual(['not_a_member']);
        const badWait = await w.flows.service.create(SYSTEM_CALLER, { name: 'bad-wait', definition: { schema: 1, permissions: ['tasks:use'], nodes: [{ id: 'trigger', ...plain }, { id: 's', type: 'tasks.wait', config: { ref: 'RB-1', status: 'Done', category: 'done' } }, { id: 'end', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 's', port: 'out' }, { id: 'e2', from: 's', to: 'end', port: 'out' }] } });
        expect(badWait.issues.map((i: any) => `${i.nodeId}.${i.field}`)).toContain('s.category');
    });

    it('a flow that works through three projects: a task in A makes a follow-up in B, comments on the first, waits for the follow-up to be done and moves the first to Done', async () => {
        const w = await startBoth({ order, store: 'sql', users: USERS });
        const a = await newProject(w, 'ann', 'AAA');
        const b = await newProject(w, 'ann', 'BBB');
        const flowId = await publishFlow(
            w,
            'follow-up',
            { type: 'trigger.task', config: { on: ['created'], project: 'AAA' } },
            [
                { id: 'make', type: 'tasks.create', config: { project: 'BBB', title: 'Follow up: {{ trigger.input.task.title }}', description: 'From {{ trigger.input.task.ref }}', priority: 'high', due: '+3d' } },
                { id: 'note', type: 'tasks.comment', config: { ref: '{{ trigger.input.task.ref }}', body: 'Follow-up {{ steps.make.output.ref }} created' } },
                { id: 'hold', type: 'tasks.wait', config: { ref: '{{ steps.make.output.ref }}', category: 'done', timeout: '1m' } },
                { id: 'close', type: 'tasks.move', config: { ref: '{{ trigger.input.task.ref }}', status: 'done' } },
            ],
            ['tasks:use'],
            [{ id: 'e90', from: 'hold', to: 'late', port: 'timeout' }, { id: 'e91', from: 'hold', to: 'late', port: 'deleted' }],
            [{ id: 'late', type: 'control.fail', config: { message: 'the follow-up did not finish' } }],
        );
        await addFlowMember(w, 'AAA', flowId, 'member');
        await addFlowMember(w, 'BBB', flowId, 'member');

        const first = await newTask(w, 'ann', 'AAA', { title: 'Ship it' });
        const runId = (await until(async () => (await runsOf(w, 'follow-up'))[0], 'a run of the flow')).id;
        await waitingRun(w, runId);
        // the follow-up exists in B, made by the flow, with the run as its source; the first task has the flow's comment
        const second = (await w.api('get', '/tasks/BBB-1', 'ann')).body;
        expect(second).toMatchObject({ title: 'Follow up: Ship it', description: 'From AAA-1', priority: 'high', source: 'flows', sourceRef: `${runId}:make:1`, reporter: { name: 'Flow: follow-up' } });
        expect(second.dueAt).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00.000Z$/);
        const comments = (await w.api('get', '/tasks/AAA-1/comments', 'ann')).body.items;
        expect(comments.map((c: any) => [c.author.name, c.body])).toEqual([['Flow: follow-up', 'Follow-up BBB-1 created']]);
        expect((await w.api('get', '/tasks/AAA-1', 'ann')).body.status.name).not.toBe('Done');

        // the follow-up is done: the run goes on and moves the first task to Done
        await w.api('post', '/tasks/BBB-1/move', 'ann', { statusId: statusId(b, 'Done') }).expect(200);
        const finished = await finishedRun(w, runId);
        expect(finished.status).toBe('completed');
        const after = (await w.api('get', '/tasks/AAA-1', 'ann')).body;
        expect(after.status).toMatchObject({ name: 'Done', category: 'done' });
        const history = (await w.api('get', '/tasks/AAA-1/activity', 'ann')).body.items;
        expect(history.filter((h: any) => h.kind === 'changed' && h.field === 'status').map((h: any) => h.actor.name)).toEqual(['Flow: follow-up']);
        expect(a.key).toBe('AAA');
        // the flow's events were one level deeper than the person's, and the flow did not start itself from them
        expect(w.events.filter((e) => e.type === 'task:created').map((e) => [e.data.ref, e.hops])).toEqual([['AAA-1', 0], ['BBB-1', 1]]);
        expect(await runsOf(w, 'follow-up')).toHaveLength(1);
        expect(first.ref).toBe('AAA-1');
    });

    it('failures leave the step with the error code of the cause, so the flow\'s own error handling applies: not found, forbidden, invalid field, archived', async () => {
        const w = await startBoth({ order, users: USERS });
        const p = await newProject(w, 'ann', 'RB');
        const flowId = 'f-unit';
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }] });
        // the flow is not a member yet (and does not exist as a flow: the members list refuses it, so the member is added through a real flow)
        const real = await publishFlow(w, 'unit', { type: 'trigger.manual', config: {} }, [{ id: 'noop', type: 'control.set', config: { values: {} } }]);
        await expect(run(w, 'tasks.create', real, { project: 'RB', title: 'x' })).rejects.toMatchObject({ code: 'not_found' });
        await addFlowMember(w, 'RB', real, 'member', []);
        const made = (await run(w, 'tasks.create', real, { project: 'RB', title: 'Made by a step' })) as { port: string; output: any };
        expect(made.port).toBe('out');
        expect(made.output).toMatchObject({ ref: 'RB-1', title: 'Made by a step', status: { name: 'Backlog' }, source: 'flows' });
        await expect(run(w, 'tasks.create', real, { project: 'RB', title: 'x' }, ['flows:read'])).rejects.toMatchObject({ code: 'forbidden', message: 'requires tasks:use' });
        await expect(run(w, 'tasks.move', real, { ref: 'RB-99', status: 'Done' })).rejects.toMatchObject({ code: 'not_found' });
        await expect(run(w, 'tasks.move', real, { ref: 'RB-1', status: 'Nowhere' })).rejects.toMatchObject({ code: 'invalid_field' });
        await expect(run(w, 'tasks.create', real, { project: 'RB', title: 'x', priority: 'huge' })).rejects.toMatchObject({ code: 'invalid_field' });
        await expect(run(w, 'tasks.update', real, { ref: 'RB-1' })).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(run(w, 'tasks.comment', real, { ref: 'RB-1', body: '   ' })).rejects.toMatchObject({ code: 'invalid_field' });
        await expect(run(w, 'tasks.update', real, { ref: 'RB-1', due: 'someday' })).rejects.toMatchObject({ code: 'invalid_field' });
        // not visible to the flow: another project, and one it only views
        await newProject(w, 'ann', 'PRV', { private: true });
        await expect(run(w, 'tasks.create', real, { project: 'PRV', title: 'x' })).rejects.toMatchObject({ code: 'not_found' });
        await addFlowMember(w, 'RB', real, 'viewer', []);
        await expect(run(w, 'tasks.comment', real, { ref: 'RB-1', body: 'hi' })).rejects.toMatchObject({ code: 'forbidden' });
        expect((await run(w, 'tasks.wait', real, { ref: 'RB-1', category: 'todo' })) as any).toMatchObject({ port: 'out' });
        await addFlowMember(w, 'RB', real, 'member', []);
        await w.api('post', '/projects/RB/archive', 'ann').expect(200);
        await expect(run(w, 'tasks.comment', real, { ref: 'RB-1', body: 'hi' })).rejects.toMatchObject({ code: 'project_archived' });
        expect(p.key).toBe('RB');
        expect(flowId).toBe('f-unit');
    });

    it('update and move apply to the current version and retry once on a conflict: one conflict is absorbed, two fail with conflict', async () => {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'RB');
        const real = await publishFlow(w, 'unit', { type: 'trigger.manual', config: {} }, [{ id: 'noop', type: 'control.set', config: { values: {} } }]);
        await addFlowMember(w, 'RB', real, 'member');
        await newTask(w, 'ann', 'RB', { title: 'one' });
        const conflict = () => TasksError.conflict({ task: {} });
        const spy = vi.spyOn(w.tasks.service, 'updateTaskLatest');
        spy.mockRejectedValueOnce(conflict());
        const ok = (await run(w, 'tasks.update', real, { ref: 'RB-1', title: 'two' })) as { output: any };
        expect(ok.output.title).toBe('two');
        expect(spy).toHaveBeenCalledTimes(2);
        spy.mockReset();
        spy.mockRejectedValueOnce(conflict()).mockRejectedValueOnce(conflict());
        await expect(run(w, 'tasks.update', real, { ref: 'RB-1', title: 'three' })).rejects.toMatchObject({ code: 'conflict' });
        expect(spy).toHaveBeenCalledTimes(2);
        spy.mockRestore();
        const move = vi.spyOn(w.tasks.service, 'moveTask');
        move.mockRejectedValueOnce(conflict());
        expect(((await run(w, 'tasks.move', real, { ref: 'RB-1', status: 'In progress' })) as any).output.status.name).toBe('In progress');
        expect(move).toHaveBeenCalledTimes(2);
        move.mockRestore();
        // the due and start words and clearing them
        const dated = (await run(w, 'tasks.update', real, { ref: 'RB-1', due: 'tomorrow', start: 'today', priority: 'urgent', addLabels: [], assignees: ['ann'] })) as any;
        expect(dated.output).toMatchObject({ priority: 'urgent', assignees: [{ name: 'ann' }] });
        expect(dated.output.dueAt).toMatch(/T00:00:00.000Z$/);
        const cleared = (await run(w, 'tasks.update', real, { ref: 'RB-1', clearDue: true, clearStart: true })) as any;
        expect(cleared.output).toMatchObject({ dueAt: null, startAt: null });
    });

    it('tasks.wait: a task already there resolves at once; a wait that passes its time leaves by timeout; a deleted task leaves by deleted; and nothing is polled', async () => {
        const w = await startBoth({ order, users: USERS });
        const b = await newProject(w, 'ann', 'RB');
        const flowId = await publishFlow(
            w,
            'waiter',
            { type: 'trigger.manual', config: { params: [{ name: 'ref', title: 'Task', type: 'string' }, { name: 'timeout', title: 'Time', type: 'string' }] } },
            [{ id: 'hold', type: 'tasks.wait', config: { ref: '{{ trigger.input.ref }}', status: 'review', timeout: '{{ trigger.input.timeout }}' } }],
            ['tasks:use'],
            [{ id: 'e90', from: 'hold', to: 'late', port: 'timeout' }, { id: 'e91', from: 'hold', to: 'gone', port: 'deleted' }],
            [{ id: 'late', type: 'control.end', config: { output: { left: 'timeout' } } }, { id: 'gone', type: 'control.end', config: { output: { left: 'deleted' } } }],
        );
        await addFlowMember(w, 'RB', flowId, 'member');
        const start = async (ref: string, timeout = '1m') => (await w.flows.service.startRun('waiter', { input: { ref, timeout } }, SYSTEM_CALLER)).runId;

        const there = await newTask(w, 'ann', 'RB', { title: 'already', statusId: statusId(b, 'Review') });
        const quick = await finishedRun(w, await start(there.ref));
        expect(quick.error).toBeNull();
        expect(quick.output).toMatchObject({ ok: true });

        const slow = await newTask(w, 'ann', 'RB', { title: 'slow' });
        const late = await finishedRun(w, await start(slow.ref, '1s'));
        expect(late.output).toMatchObject({ left: 'timeout' });
        expect(await w.flows.store.eventWaitsOfTypes(['task:moved', 'task:updated', 'task:deleted'])).toEqual([]);

        const doomed = await newTask(w, 'ann', 'RB', { title: 'doomed' });
        const runId = await start(doomed.ref);
        await waitingRun(w, runId);
        const rows = await w.flows.store.eventWaitsOfTypes(['task:moved', 'task:updated', 'task:deleted']);
        expect(rows.map((r) => r.type).sort()).toEqual(['task:deleted', 'task:moved', 'task:updated']);
        expect(JSON.parse(rows[0].matchJson).step).toMatchObject({ type: 'tasks.wait', flow: { name: 'waiter' } });
        await w.api('delete', `/tasks/${doomed.ref}`, 'ann', { expectedVersion: 1 });
        expect((await finishedRun(w, runId)).output).toMatchObject({ left: 'deleted' });
        expect(await w.flows.store.eventWaitsOfTypes(['task:moved', 'task:updated', 'task:deleted'])).toEqual([]);
    });

    it('a wait is rows of the store: a copy of the server that never saw the step delivers the event, and an event for another task or status keeps the run waiting', async () => {
        const w = await startBoth({ order, users: USERS });
        const b = await newProject(w, 'ann', 'RB');
        const flowId = await publishFlow(w, 'waiter', { type: 'trigger.manual', config: {} }, [{ id: 'hold', type: 'tasks.wait', config: { ref: 'RB-1', status: 'Review', timeout: '1m' } }]);
        await addFlowMember(w, 'RB', flowId, 'member');
        await newTask(w, 'ann', 'RB', { title: 'one' });
        await newTask(w, 'ann', 'RB', { title: 'two' });
        const { runId } = await w.flows.service.startRun('waiter', {}, SYSTEM_CALLER);
        await waitingRun(w, runId);
        // other task, other status: still waiting
        await w.api('post', '/tasks/RB-2/move', 'ann', { statusId: statusId(b, 'Review') }).expect(200);
        await w.api('post', '/tasks/RB-1/move', 'ann', { statusId: statusId(b, 'In progress') }).expect(200);
        await sleep(400);
        expect((await w.flows.service.run(SYSTEM_CALLER, runId)).status).toBe('waiting');
        // a fresh waiter over the same store (a restarted server) judges the event
        const fresh = new EventWaiters({ service: () => w.flows.service, store: w.flows.store, eventBus: w.cli.eventBus, clock: () => new Date(), registry: w.flows.registry });
        await w.api('post', '/tasks/RB-1/move', 'ann', { statusId: statusId(b, 'Review') }).expect(200);
        await (fresh as unknown as { process(e: unknown[]): Promise<void> }).process([createCliEvent('task:moved', { taskId: (await w.api('get', '/tasks/RB-1', 'ann')).body.id })]);
        expect((await finishedRun(w, runId)).status).toBe('completed');
    });
});

describe.each(ORDERS)('the members editor offers the flows the person may read (%s)', (order) => {
    it('the picker is the flows list (GET /flows?q=, flows:read): a person without flows:read gets none and cannot add a flow; deleting the flow takes it out of the project', async () => {
        const w = await startBoth({ order, users: { ...USERS, cy: ['tasks:use'] } });
        await newProject(w, 'ann', 'RB');
        const id = await publishFlow(w, 'nightly-sync', { type: 'trigger.manual', config: {} }, [{ id: 'noop', type: 'control.set', config: { values: {} } }]);
        await publishFlow(w, 'other-thing', { type: 'trigger.manual', config: {} }, [{ id: 'noop', type: 'control.set', config: { values: {} } }]);
        const found = (await w.flowApi('get', '?q=nightly&size=10', 'ann')).body;
        expect(found.items.map((f: any) => f.name)).toEqual(['nightly-sync']);
        expect((await w.flowApi('get', '?q=nightly', 'cy')).status).toBe(403);
        const members = [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'flow', subjectId: found.items[0].id, role: 'member' }];
        expect((await w.api('put', '/projects/RB/members', 'ann', { members })).status).toBe(200);
        await w.api('put', '/projects/RB/members', 'ann', { members: [...members.slice(0, 1), { kind: 'user', subjectId: 'cy', role: 'admin' }] }).expect(200);
        expect((await w.api('put', '/projects/RB/members', 'cy', { members })).status).toBe(400);
        await w.api('put', '/projects/RB/members', 'ann', { members }).expect(200);
        expect((await w.api('get', '/projects/RB/members', 'ann')).body.items).toContainEqual({ kind: 'flow', subjectId: id, name: 'nightly-sync', role: 'member' });
        await w.flows.service.remove(SYSTEM_CALLER, id, { force: true });
        await until(async () => (await w.api('get', '/projects/RB/members', 'ann')).body.items.every((m: any) => m.kind !== 'flow'), 'the membership to go with the flow');
    });
});

describe('the steps in YAML', () => {
    it('a flow with the trigger and tasks.wait writes and reads back in YAML: the trigger settings flat, the step settings under with, the ports as on_timeout and on_deleted', async () => {
        const w = await startBoth({ users: USERS });
        await publishFlow(
            w,
            'yamlish',
            { type: 'trigger.task', config: { on: ['moved'], project: 'RB', toCategory: 'done' } },
            [
                { id: 'hold', type: 'tasks.wait', config: { ref: '{{ trigger.input.task.ref }}', status: 'Review', timeout: '1m' } },
                { id: 'go', type: 'tasks.move', config: { ref: '{{ trigger.input.task.ref }}', status: 'Done' } },
            ],
            ['tasks:use'],
            [{ id: 'e90', from: 'hold', to: 'late', port: 'timeout' }, { id: 'e91', from: 'hold', to: 'go', port: 'deleted' }],
            [{ id: 'late', type: 'control.end', config: {} }],
        );
        const yaml = (await w.flows.service.toYaml(SYSTEM_CALLER, { ids: ['yamlish'] })).yaml;
        expect(yaml).toContain('type: trigger.task');
        expect(yaml).toMatch(/on_timeout: late\n\s+on_deleted: go/);
        const back = await w.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(back.errors).toEqual([]);
        const definition = back.flows[0].definition;
        expect(definition.nodes.find((n: any) => n.id === 'trigger')).toMatchObject({ type: 'trigger.task', config: { on: ['moved'], project: 'RB', toCategory: 'done' } });
        expect(definition.edges.filter((e: any) => e.from === 'hold').map((e: any) => [e.port, e.to]).sort()).toEqual([['deleted', 'go'], ['out', 'go'], ['timeout', 'late']]);
    });
});
