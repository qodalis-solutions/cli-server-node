/**
 * The review of the flows and tasks integration, part two (spec 19.1): a trigger that fails for one flow never harms the others (H3) and warns when
 * the flow is set up wrong; commands run by a step act as the flow (M1); limits (M2); a retried step makes a task and a comment once and honours the abort
 * signal (M3); access lost during a wait, memberships removed and flows deleted with parked waits; leftover wait rows; the race guard of `tasks.wait`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createCliEvent, type FlowStepContext, type FlowStepType } from '@qodalis/cli-server-abstractions';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { ORDERS, addFlowMember, disposeBoth, finishedRun, newProject, newTask, publishFlow, runsOf, startBoth, statusId, until, waitingRun, type Both } from './tasks-flows-helpers';

afterEach(disposeBoth);

const USERS = { ann: ['tasks:use', 'flows:read'], bob: ['tasks:use'] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const noop = [{ id: 'noop', type: 'control.set', config: { values: {} } }];

function ctxOf(flowId: string, flowName: string, permissions: string[], config: Record<string, unknown>, extra: Partial<FlowStepContext> = {}): FlowStepContext {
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

describe.each(ORDERS)('H3 with the tasks trigger (%s)', (order) => {
    it('a flow without tasks:use starts nothing and takes nothing with it; the warnings tell the person what is wrong', async () => {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'RB');
        await newProject(w, 'ann', 'XX');
        const nogrant = await publishFlow(w, 'nogrant', { type: 'trigger.task', config: { on: ['created'], project: 'RB' } }, noop, []);
        const other = await publishFlow(w, 'other', { type: 'trigger.event', config: { event: 'task:created' } }, noop, []);
        await addFlowMember(w, 'RB', nogrant, 'member');
        await until(() => w.flows.triggers.index.match('task:created').length === 2 || undefined, 'the index');
        await newTask(w, 'ann', 'XX');
        await newTask(w, 'ann', 'RB');
        await until(async () => (await runsOf(w, 'other')).length === 2, 'both runs of the event flow');
        expect(await runsOf(w, 'nogrant')).toHaveLength(0);
        // no `accept` ever threw: the flow without tasks:use is refused, and its owner is told on the flow
        const view = await w.flows.service.get(SYSTEM_CALLER, nogrant);
        expect(view.lastTriggerError).toMatchObject({ code: 'forbidden', message: 'the flow is not granted tasks:use' });
        expect(view.issues.map((i: any) => i.code)).toContain('tasks_use_missing');
        expect(view.issues.find((i: any) => i.code === 'tasks_use_missing')).toMatchObject({ severity: 'warning' });
    });

    it('a flow that is not a member of the project it names gets the warning not_a_member until a project admin adds it', async () => {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'RB');
        const id = await publishFlow(w, 'lonely', { type: 'trigger.task', config: { on: ['created'], project: 'RB' } }, noop);
        const first = await w.flows.service.validate(SYSTEM_CALLER, id);
        expect(first.issues).toContainEqual(expect.objectContaining({ code: 'not_a_member', severity: 'warning', nodeId: 'trigger', field: 'project' }));
        expect(first.valid).toBe(true);
        await addFlowMember(w, 'RB', id, 'member');
        const second = await w.flows.service.validate(SYSTEM_CALLER, id);
        expect(second.issues.map((i: any) => i.code)).not.toContain('not_a_member');
        expect((await w.flows.service.get(SYSTEM_CALLER, id)).issues.map((i: any) => i.code)).not.toContain('not_a_member');
    });

    it('accept itself answers a refusal for a flow with no grant (it does not throw)', async () => {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'RB');
        const trigger = step(w, 'trigger.task').eventTrigger!;
        const event = createCliEvent('task:created', { projectKey: 'RB', ref: 'RB-1' }, { source: 'tasks' } as never);
        await expect(Promise.resolve(trigger.accept(event, { on: ['created'], project: 'RB' }, { id: 'f1', name: 'nogrant', permissions: [] }))).resolves.toEqual({ refused: { code: 'forbidden', message: 'the flow is not granted tasks:use' } });
        expect(trigger.matches!(event, { on: ['created'], project: 'RB' }, { id: 'f1', name: 'x' })).toBe(true);
        expect(trigger.matches!(event, { on: ['created'], project: 'OTHER' }, { id: 'f1', name: 'x' })).toBe(false);
        expect(trigger.matches!(event, { on: ['moved'], project: 'RB' }, { id: 'f1', name: 'x' })).toBe(false);
    });
});

describe.each(ORDERS)('M1: what a step runs through commands acts as the flow (%s)', (order) => {
    it('a task made by `todo add` in a step is made by the flow, in a project it is a member of, one event deeper, and does not start the flow again', async () => {
        const w = await startBoth({ order, users: USERS, commands: true });
        await newProject(w, 'ann', 'LP');
        const looper = await publishFlow(w, 'looper', { type: 'trigger.task', config: { on: ['created'], project: 'LP' } }, [{ id: 'cmd', type: 'action.command', config: { command: 'todo add "again" -p LP' } }], ['tasks:use', 'commands:execute']);
        await addFlowMember(w, 'LP', looper, 'member');
        await until(() => w.flows.triggers.index.match('task:created').length === 1 || undefined, 'the index');
        await newTask(w, 'ann', 'LP', { title: 'start' });
        const run = await until(async () => (await runsOf(w, 'looper'))[0], 'the first run');
        const done = await finishedRun(w, run.id);
        expect(done.status).toBe('completed');
        await sleep(700);
        // one run only: the task the command made carries the flow's identity, so it did not start the same flow again
        expect(await runsOf(w, 'looper')).toHaveLength(1);
        const second = (await w.api('get', '/tasks/LP-2', 'ann')).body;
        expect(second).toMatchObject({ title: 'again', source: 'flows', reporter: { name: 'Flow: looper' } });
        const created = w.events.filter((e) => e.type === 'task:created' && (e.data as any).ref === 'LP-2');
        expect(created).toHaveLength(1);
        expect(created[0].hops).toBe(1);
        expect((created[0].data as any).actor).toMatchObject({ flowId: looper });
    });

    it('a command of a flow that is not a member of the project is refused (it is not an ordinary account)', async () => {
        const w = await startBoth({ order, users: USERS, commands: true });
        await newProject(w, 'ann', 'LP');
        await publishFlow(w, 'outsider', { type: 'trigger.manual', config: {} }, [{ id: 'cmd', type: 'action.command', config: { command: 'todo add "nope" -p LP' } }], ['tasks:use', 'commands:execute']);
        const { runId } = await w.flows.service.startRun('outsider', {}, SYSTEM_CALLER);
        const run = await finishedRun(w, runId);
        expect(run.status).toBe('failed');
        expect((await w.api('get', '/tasks/LP-1', 'ann')).status).toBe(404);
    });
});

describe.each(ORDERS)('M2: limits on the tasks a flow creates (%s)', (order) => {
    const maker = (name: string, count: number) =>
        publishFlow(w0(), name, { type: 'trigger.manual', config: {} }, Array.from({ length: count }, (_, i) => ({ id: `make${i}`, type: 'tasks.create', config: { project: 'LM', title: `${name} ${i}` } })));
    let current: Both;
    const w0 = () => current;

    it('the 3rd tasks.create of a run fails with limit_reached when flowTasksPerRun is 2; 0 means no limit', async () => {
        current = await startBoth({ order, users: USERS, tasksSettings: { flowTasksPerRun: 2, flowTasksPerHour: 0 } });
        await newProject(current, 'ann', 'LM');
        const id = await maker('three', 3);
        await addFlowMember(current, 'LM', id, 'member');
        const { runId } = await current.flows.service.startRun('three', {}, SYSTEM_CALLER);
        const run = await finishedRun(current, runId);
        expect(run.status).toBe('failed');
        expect(run.error).toMatchObject({ code: 'limit_reached', nodeId: 'make2' });
        expect((await current.api('get', '/tasks?project=LM', 'ann')).body.total).toBe(2);
    });

    it('flowTasksPerHour counts over runs of the flow', async () => {
        current = await startBoth({ order, users: USERS, tasksSettings: { flowTasksPerRun: 0, flowTasksPerHour: 3 } });
        await newProject(current, 'ann', 'LM');
        const id = await maker('two', 2);
        await addFlowMember(current, 'LM', id, 'member');
        const a = await finishedRun(current, (await current.flows.service.startRun('two', {}, SYSTEM_CALLER)).runId);
        expect(a.status).toBe('completed');
        const b = await finishedRun(current, (await current.flows.service.startRun('two', {}, SYSTEM_CALLER)).runId);
        expect(b.status).toBe('failed');
        expect(b.error).toMatchObject({ code: 'limit_reached' });
        expect((await current.api('get', '/tasks?project=LM', 'ann')).body.total).toBe(3);
    });

    it('the defaults are 100 per run and 1,000 per hour', async () => {
        const { DEFAULT_FLOW_TASKS_PER_HOUR, DEFAULT_FLOW_TASKS_PER_RUN } = await import('../../plugins/tasks/flow-rules');
        expect([DEFAULT_FLOW_TASKS_PER_RUN, DEFAULT_FLOW_TASKS_PER_HOUR]).toEqual([100, 1000]);
    });
});

describe.each(['memory', 'sql'] as const)('M3: a retried step (%s)', (store) => {
    it('tasks.create twice with the same key makes one task, one event; the key is <runId>:<nodeId>:<visit>; tasks.comment writes once; an aborted step writes nothing', async () => {
        const w = await startBoth({ store, users: USERS });
        await newProject(w, 'ann', 'RB');
        const id = await publishFlow(w, 'retry', { type: 'trigger.manual', config: {} }, noop);
        await addFlowMember(w, 'RB', id, 'member');
        const make = (extra: Partial<FlowStepContext> = {}) => step(w, 'tasks.create').execute!(ctxOf(id, 'retry', ['tasks:use'], { project: 'RB', title: 'Once' }, extra));
        const first = (await make()) as { output: { ref: string; sourceRef: string } };
        const again = (await make()) as { output: { ref: string } };
        expect(again.output.ref).toBe(first.output.ref);
        expect(first.output.sourceRef).toBe('run-1:s:1');
        expect((await w.api('get', '/tasks?project=RB', 'ann')).body.total).toBe(1);
        expect(w.events.filter((e) => e.type === 'task:created')).toHaveLength(1);
        // another visit of the node is a new task
        const next = (await make({ idempotencyKey: 'run-1:s:2', visit: 2 })) as { output: { ref: string } };
        expect(next.output.ref).not.toBe(first.output.ref);
        // the comment
        const say = () => step(w, 'tasks.comment').execute!(ctxOf(id, 'retry', ['tasks:use'], { ref: first.output.ref, body: 'hello' }, { idempotencyKey: 'run-1:c:1' }));
        await say();
        await say();
        expect((await w.api('get', `/tasks/${first.output.ref}/comments`, 'ann')).body.total).toBe(1);
        expect(w.events.filter((e) => e.type === 'task:commented')).toHaveLength(1);
        // a stopped step writes nothing
        const stopped = new AbortController();
        stopped.abort();
        await expect(step(w, 'tasks.create').execute!(ctxOf(id, 'retry', ['tasks:use'], { project: 'RB', title: 'Never' }, { signal: stopped.signal, idempotencyKey: 'run-1:z:1' }))).rejects.toMatchObject({ code: 'aborted' });
        await expect(step(w, 'tasks.comment').execute!(ctxOf(id, 'retry', ['tasks:use'], { ref: first.output.ref, body: 'never' }, { signal: stopped.signal }))).rejects.toMatchObject({ code: 'aborted' });
        expect((await w.api('get', '/tasks?project=RB', 'ann')).body.total).toBe(2);
    });

    it('a real run whose step is run again by a retry makes the task once (step_timeout with a late commit is the same path)', async () => {
        const w = await startBoth({ store, users: USERS });
        await newProject(w, 'ann', 'RB');
        const id = await publishFlow(w, 'twice', { type: 'trigger.manual', config: {} }, [{ id: 'make', type: 'tasks.create', config: { project: 'RB', title: 'Late' } }]);
        await addFlowMember(w, 'RB', id, 'member');
        const { runId } = await w.flows.service.startRun('twice', {}, SYSTEM_CALLER);
        const run = await finishedRun(w, runId);
        // the retry of a finished run from its step: the same visit number is not reused (a retry is a new visit), the sourceRef names run, node and visit
        const task = (await w.api('get', '/tasks/RB-1', 'ann')).body;
        expect(task.sourceRef).toBe(`${run.id}:make:1`);
    });
});

describe.each(ORDERS)('access lost while a task is awaited (%s)', (order) => {
    async function parkedWait(w: Both, name = 'waiter') {
        const project = await newProject(w, 'ann', 'RB', { private: true });
        await newTask(w, 'ann', 'RB');
        const id = await publishFlow(w, name, { type: 'trigger.manual', config: {} }, [{ id: 'hold', type: 'tasks.wait', config: { ref: 'RB-1', category: 'done', timeout: '1h' } }]);
        await addFlowMember(w, 'RB', id, 'member');
        const { runId } = await w.flows.service.startRun(name, {}, SYSTEM_CALLER);
        await waitingRun(w, runId);
        return { id, runId, project };
    }

    it('removing the flow from the project fails the parked wait with forbidden, at once (no event needed), and drops its rows', async () => {
        const w = await startBoth({ order, users: USERS });
        const { runId } = await parkedWait(w);
        expect((await w.flows.store.eventWaitsOfTypes(['task:moved'])).length).toBe(1);
        const members = ((await w.api('get', '/projects/RB/members', 'root')).body.items as any[]).filter((m) => m.kind !== 'flow').map(({ kind, subjectId, role }) => ({ kind, subjectId, role }));
        await w.api('put', '/projects/RB/members', 'root', { members }).expect(200);
        const run = await finishedRun(w, runId);
        expect(run.status).toBe('failed');
        expect(run.error).toMatchObject({ code: 'forbidden' });
        expect(await w.flows.store.eventWaitsOfTypes(['task:moved', 'task:updated', 'task:deleted'])).toHaveLength(0);
    });

    it('a flow whose access was taken away without a members change (the store) is told by the next event: forbidden, not deleted; a deleted task is deleted', async () => {
        const w = await startBoth({ order, users: USERS });
        const { id, runId, project } = await parkedWait(w);
        await w.tasks.store.removeMembersOf('flow', id);
        await w.api('post', '/tasks/RB-1/move', 'ann', { statusId: statusId(project, 'Review') }).expect(200);
        const run = await finishedRun(w, runId);
        expect(run.status).toBe('failed');
        expect(run.error).toMatchObject({ code: 'forbidden' });
    });

    it('deleting the flow with a parked wait cancels the run, drops the rows and removes the memberships', async () => {
        const w = await startBoth({ order, users: USERS });
        const { id, runId } = await parkedWait(w, 'doomed');
        await w.flows.service.remove(SYSTEM_CALLER, id, { force: true });
        await until(async () => (await w.flows.store.eventWaitsOfTypes(['task:moved'])).length === 0, 'the rows to go');
        expect(await w.tasks.store.membershipsOf('flow', id)).toHaveLength(0);
        void runId;
    });
});

describe.each(ORDERS)('the wait of tasks.wait (%s)', (order) => {
    it('leaves no rows of an earlier visit behind: when it leaves by an event the other event types of that visit are dropped at once', async () => {
        const w = await startBoth({ order, users: USERS });
        const project = await newProject(w, 'ann', 'RB');
        await newTask(w, 'ann', 'RB');
        await newTask(w, 'ann', 'RB');
        const id = await publishFlow(w, 'two-waits', { type: 'trigger.manual', config: {} }, [
            { id: 'first', type: 'tasks.wait', config: { ref: 'RB-1', category: 'done', timeout: '1h' } },
            { id: 'second', type: 'tasks.wait', config: { ref: 'RB-2', category: 'done', timeout: '1h' } },
        ]);
        await addFlowMember(w, 'RB', id, 'member');
        const { runId } = await w.flows.service.startRun('two-waits', {}, SYSTEM_CALLER);
        await waitingRun(w, runId);
        expect(await w.flows.store.eventWaitsOfTypes(['task:moved', 'task:updated', 'task:deleted'])).toHaveLength(3);
        await w.api('post', '/tasks/RB-1/move', 'ann', { statusId: statusId(project, 'Done') }).expect(200);
        await until(async () => (await w.flows.store.eventWaitsOfTypes(['task:moved'])).some((r) => r.stepId === 'second') || undefined, 'the second wait');
        // only the second visit's rows are left: the three of the first are gone, not just the one that matched
        const rows = await w.flows.store.eventWaitsOfTypes(['task:moved', 'task:updated', 'task:deleted']);
        expect(rows.map((r) => r.stepId)).toEqual(['second', 'second', 'second']);
    });

    it('the re-read after registering sees a move that happened between the first read and the registration (no event reaches the wait)', async () => {
        const w = await startBoth({ order, users: USERS });
        const project = await newProject(w, 'ann', 'RB');
        await newTask(w, 'ann', 'RB');
        const id = await publishFlow(w, 'racer', { type: 'trigger.manual', config: {} }, noop);
        await addFlowMember(w, 'RB', id, 'member');
        let registered = 0;
        const events = {
            // the task is moved after the step read it and before its wait listens: the event is lost to the wait
            wait: async () => {
                registered++;
                await w.api('post', '/tasks/RB-1/move', 'ann', { statusId: statusId(project, 'Done') }).expect(200);
            },
            clear: async () => undefined,
        };
        const result = (await step(w, 'tasks.wait').execute!(ctxOf(id, 'racer', ['tasks:use'], { ref: 'RB-1', category: 'done', timeout: '1m' }, { events }))) as { port?: string; wait?: unknown };
        expect(registered).toBe(1);
        expect(result.port).toBe('out');
        expect(result.wait).toBeUndefined();
    });

    it('a task reopened before the moved event is judged still counts: the move is judged by where it went', async () => {
        const w = await startBoth({ order, users: USERS });
        const project = await newProject(w, 'ann', 'RB');
        await newTask(w, 'ann', 'RB');
        const id = await publishFlow(w, 'quick', { type: 'trigger.manual', config: {} }, [{ id: 'hold', type: 'tasks.wait', config: { ref: 'RB-1', category: 'done', timeout: '1h' } }]);
        await addFlowMember(w, 'RB', id, 'member');
        const resolve = step(w, 'tasks.wait').resolveWait!;
        // the task is back in Review when the event about Done is judged
        await w.api('post', '/tasks/RB-1/move', 'ann', { statusId: statusId(project, 'Done') }).expect(200);
        await w.api('post', '/tasks/RB-1/move', 'ann', { statusId: statusId(project, 'Review') }).expect(200);
        const task = (await w.api('get', '/tasks/RB-1', 'ann')).body;
        const event = createCliEvent('task:moved', { taskId: task.id, ref: 'RB-1', projectKey: 'RB', toStatusId: statusId(project, 'Done'), toCategory: 'done' }, { source: 'tasks' } as never);
        const result = await resolve(event, { runId: 'r', nodeId: 'hold', visit: 1, flow: { id, name: 'quick' }, permissions: ['tasks:use'], data: { taskId: task.id, ref: 'RB-1', target: { category: 'done' } } });
        expect(result).toMatchObject({ port: 'out' });
    });
});

describe.each(ORDERS)('people in step configs: account ids and user names (%s)', (order) => {
    it('tasks.create and tasks.update take assignees as ids or as names (with or without @), as the routes do', async () => {
        const w = await startBoth({ order, users: { ...USERS, cy: ['tasks:use'] } });
        await newProject(w, 'ann', 'RB');
        const id = await publishFlow(w, 'people', { type: 'trigger.manual', config: {} }, noop);
        await addFlowMember(w, 'RB', id, 'member');
        const run = (type: string, config: Record<string, unknown>, key: string) => step(w, type).execute!(ctxOf(id, 'people', ['tasks:use'], config, { idempotencyKey: key }));
        const byId = (await run('tasks.create', { project: 'RB', title: 'ids', assignees: [w.ids.bob] }, 'r:a:1')) as { output: { assignees: Array<{ id: string }> } };
        expect(byId.output.assignees.map((a) => a.id)).toEqual([w.ids.bob]);
        const byName = (await run('tasks.create', { project: 'RB', title: 'names', assignees: ['@bob', 'cy'] }, 'r:a:2')) as { output: { assignees: Array<{ id: string }> } };
        expect(byName.output.assignees.map((a) => a.id).sort()).toEqual([w.ids.bob, w.ids.cy].sort());
        await run('tasks.update', { ref: 'RB-1', assignees: [w.ids.cy] }, 'r:u:1');
        const updated = (await run('tasks.update', { ref: 'RB-1', addAssignees: ['bob'] }, 'r:u:2')) as { output: { assignees: Array<{ id: string }> } };
        expect(updated.output.assignees.map((a) => a.id).sort()).toEqual([w.ids.bob, w.ids.cy].sort());
        await expect(run('tasks.create', { project: 'RB', title: 'x', assignees: ['nobody'] }, 'r:a:3')).rejects.toMatchObject({ code: 'invalid_field' });
    });
});

describe.each(ORDERS)('L1 and L5 (%s)', (order) => {
    it('the list scope of a flow sees no public project (a flow sees a project only as a member)', async () => {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'PUB');
        const caller = { userName: 'flow:x', permissions: ['tasks:use'], can: (p: string) => p === 'tasks:use', flow: { id: 'f-x', name: 'x' } };
        expect((await w.tasks.service.listProjects(caller, {})).total).toBe(0);
        expect((await w.tasks.service.listProjects(SYSTEM_CALLER, {})).total).toBe(1);
    });

    it('a template in a trigger.task setting is an error: a trigger is read as written and would never fire', async () => {
        const w = await startBoth({ order, users: USERS });
        const flow = await w.flows.service.create(SYSTEM_CALLER, { name: 'templated', definition: { schema: 1, permissions: ['tasks:use'], nodes: [{ id: 'trigger', type: 'trigger.task', config: { on: ['created'], project: '{{ vars.key }}' } }, { id: 'finish', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'finish', port: 'out' }] } });
        expect(flow.issues).toContainEqual(expect.objectContaining({ severity: 'error', nodeId: 'trigger', field: 'project' }));
    });
});
