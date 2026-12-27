/**
 * The trigger `trigger.task` with both plugins mounted, in either order: the kinds it listens to, its filters, the membership rule, the shape of the
 * run's input, no self-trigger, and a chain of flows that stops at depth 5.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ORDERS, addFlowMember, disposeBoth, finishedRun, newProject, newTask, publishFlow, runsOf, startBoth, statusId, until, type Both } from './tasks-flows-helpers';

afterEach(disposeBoth);

const USERS = { ann: ['tasks:use', 'flows:read'], bob: ['tasks:use'] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const noop = [{ id: 'noop', type: 'control.set', config: { values: {} } }];

async function inputOf(w: Both, flow: string, index = 0) {
    const run = (await runsOf(w, flow))[index];
    return (await w.flows.service.run({ userName: 'system', can: () => true }, run.id)).input as any;
}
async function quiet(w: Both): Promise<void> {
    await sleep(500);
    await w.flows.triggers.flush();
}

describe.each(ORDERS)('trigger.task (%s)', (order) => {
    it('starts on created, moved (to a status by name, to a category) and commented, with { event, task, comment?, actor } as the input', async () => {
        const w = await startBoth({ order, users: USERS });
        const p = await newProject(w, 'ann', 'RB');
        const on = async (name: string, config: object) => {
            const id = await publishFlow(w, name, { type: 'trigger.task', config: { project: 'RB', ...config } }, noop);
            await addFlowMember(w, 'RB', id, 'member');
            return id;
        };
        await on('on-created', { on: ['created'] });
        await on('on-review', { on: ['moved'], toStatus: 'REVIEW' });
        await on('on-done', { on: ['moved'], toCategory: 'done' });
        await on('on-comment', { on: ['commented'] });
        await until(() => w.flows.triggers.index.match('task:moved').length === 2 || undefined, 'the index');

        const task = await newTask(w, 'ann', 'RB', { title: 'Plan' });
        await until(async () => (await runsOf(w, 'on-created')).length === 1, 'the created run');
        const created = await inputOf(w, 'on-created');
        expect(created).toMatchObject({ event: 'created', task: { ref: 'RB-1', title: 'Plan', status: { name: 'Backlog' }, reporter: { name: 'ann' }, projectKey: 'RB' }, actor: { name: 'ann', kind: 'user' } });
        expect(created.task.watching).toBeUndefined();
        expect(created.comment).toBeUndefined();

        await w.api('post', `/tasks/${task.ref}/move`, 'ann', { statusId: statusId(p, 'Review') }).expect(200);
        await until(async () => (await runsOf(w, 'on-review')).length === 1, 'the review run');
        expect(await inputOf(w, 'on-review')).toMatchObject({ event: 'moved', task: { status: { name: 'Review' } } });
        await w.api('post', `/tasks/${task.ref}/move`, 'ann', { statusId: statusId(p, 'Done') }).expect(200);
        await until(async () => (await runsOf(w, 'on-done')).length === 1, 'the done run');
        await w.api('post', `/tasks/${task.ref}/move`, 'ann', { statusId: statusId(p, 'Cancelled') }).expect(200);
        await until(async () => (await runsOf(w, 'on-done')).length === 2, 'the second done run (Cancelled is done too)');
        await w.api('post', `/tasks/${task.ref}/comments`, 'bob', { body: 'looks good' }).expect(403);
        const comment = await w.api('post', `/tasks/${task.ref}/comments`, 'ann', { body: 'looks good' });
        expect(comment.status).toBe(201);
        await until(async () => (await runsOf(w, 'on-comment')).length === 1, 'the comment run');
        expect(await inputOf(w, 'on-comment')).toMatchObject({ event: 'commented', comment: { id: comment.body.id, body: 'looks good', author: { name: 'ann' } }, task: { ref: 'RB-1' } });
        await quiet(w);
        // an edited comment is not a new one; the moves to Review and the created event did not start the other flows
        await w.api('put', `/tasks/${task.ref}/comments/${comment.body.id}`, 'ann', { body: 'looks great' }).expect(200);
        await quiet(w);
        expect((await runsOf(w, 'on-comment')).length).toBe(1);
        expect((await runsOf(w, 'on-created')).length).toBe(1);
        expect((await runsOf(w, 'on-review')).length).toBe(1);
        // the trigger payload carries the same input for the templates of the flow
        const run = (await runsOf(w, 'on-created'))[0];
        expect(((await w.flows.service.run({ userName: 's', can: () => true }, run.id)).trigger as any).input.task.ref).toBe('RB-1');
    });

    it('fires only for a project the flow is a member of (any role), and only for the project it names', async () => {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'RB');
        await newProject(w, 'ann', 'OPS');
        const id = await publishFlow(w, 'watcher', { type: 'trigger.task', config: { on: ['created'], project: 'RB' } }, noop);
        await until(() => w.flows.triggers.index.match('task:created').length === 1 || undefined, 'the index');
        await newTask(w, 'ann', 'RB', { title: 'before the membership' });
        await quiet(w);
        expect(await runsOf(w, 'watcher')).toHaveLength(0);
        await addFlowMember(w, 'RB', id, 'viewer');
        await addFlowMember(w, 'OPS', id, 'member');
        await newTask(w, 'ann', 'OPS', { title: 'another project' });
        await newTask(w, 'ann', 'RB', { title: 'after, as a viewer' });
        await until(async () => (await runsOf(w, 'watcher')).length === 1, 'the run of a viewer flow');
        await quiet(w);
        expect(await runsOf(w, 'watcher')).toHaveLength(1);
        expect((await inputOf(w, 'watcher')).task.title).toBe('after, as a viewer');
        // removing it from the project stops it
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }] }).expect(200);
        await newTask(w, 'ann', 'RB', { title: 'after it left' });
        await quiet(w);
        expect(await runsOf(w, 'watcher')).toHaveLength(1);
        // tasks:admin granted to the flow does not make it a member
        const admin = await publishFlow(w, 'admin-watcher', { type: 'trigger.task', config: { on: ['created'], project: 'RB' } }, noop, ['tasks:use', 'tasks:admin']);
        void admin;
        await sleep(300);
        await newTask(w, 'ann', 'RB', { title: 'the admin flow is not a member' });
        await quiet(w);
        expect(await runsOf(w, 'admin-watcher')).toHaveLength(0);
    });

    it('a flow never starts itself with its own change, and a chain of flows stops at depth 5 (the sixth event is dropped)', async () => {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'AAA');
        await newProject(w, 'ann', 'BBB');
        // a flow that creates a task in the project it listens to: it must not run twice
        const self = await publishFlow(w, 'selfish', { type: 'trigger.task', config: { on: ['created'], project: 'AAA' } }, [{ id: 'again', type: 'tasks.create', config: { project: 'AAA', title: 'made by the flow' } }]);
        await addFlowMember(w, 'AAA', self, 'member');
        await newTask(w, 'ann', 'AAA', { title: 'by a person' });
        await until(async () => (await runsOf(w, 'selfish')).length >= 1 && (await w.api('get', '/tasks/AAA-2', 'ann')).status === 200, 'the flow made its task');
        await quiet(w);
        expect(await runsOf(w, 'selfish')).toHaveLength(1);
        expect((await w.api('get', '/tasks?project=AAA', 'ann')).body.total).toBe(2);
        await w.flows.service.setEnabled({ userName: 's', can: () => true }, self, false);
        await sleep(200);

        // two flows that answer each other: A makes a task in BBB for each task of AAA, B one in AAA for each task of BBB
        const a = await publishFlow(w, 'ping', { type: 'trigger.task', config: { on: ['created'], project: 'AAA' } }, [{ id: 'make', type: 'tasks.create', config: { project: 'BBB', title: 'ping from {{ trigger.input.task.ref }}' } }]);
        const b = await publishFlow(w, 'pong', { type: 'trigger.task', config: { on: ['created'], project: 'BBB' } }, [{ id: 'make', type: 'tasks.create', config: { project: 'AAA', title: 'pong from {{ trigger.input.task.ref }}' } }]);
        await addFlowMember(w, 'AAA', a, 'member');
        await addFlowMember(w, 'BBB', a, 'member');
        await addFlowMember(w, 'AAA', b, 'member');
        await addFlowMember(w, 'BBB', b, 'member');
        await until(() => w.flows.triggers.index.match('task:created').length === 2 || undefined, 'the index');
        w.events.length = 0;
        const dropped = w.flows.triggers.dropped;
        await newTask(w, 'ann', 'BBB', { title: 'the first of the chain' });
        // events at depth 0 to 4 start runs (b, a, b, a, b); the sixth, at depth 5, is dropped
        await until(async () => (await runsOf(w, 'ping')).length + (await runsOf(w, 'pong')).length >= 5, 'five runs');
        await quiet(w);
        const pings = await runsOf(w, 'ping');
        const pongs = await runsOf(w, 'pong');
        expect(pongs.length + pings.length).toBe(5);
        expect(pongs.map((r) => r.hops).sort()).toEqual([0, 2, 4]);
        expect(pings.map((r) => r.hops).sort()).toEqual([1, 3]);
        for (const r of [...pings, ...pongs]) expect((await finishedRun(w, r.id)).status).toBe('completed');
        const hops = w.events.filter((e) => e.type === 'task:created').map((e) => e.hops);
        expect(hops).toEqual([0, 1, 2, 3, 4, 5]);
        expect(w.flows.triggers.dropped).toBeGreaterThan(dropped);
        // pong ran three times (three tasks in AAA, the last one made by the run at depth 4 and its own event is the sixth), ping twice
        expect((await w.api('get', '/tasks?project=AAA', 'ann')).body.total).toBe(2 + 3);
        expect((await w.api('get', '/tasks?project=BBB', 'ann')).body.total).toBe(1 + 2);
    });
});
