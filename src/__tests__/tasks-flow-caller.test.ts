/**
 * The caller kind `flow` of the tasks service (spec section 19): a step of a flow acts with the permissions the flow was granted, sees a project
 * only as a member of kind `flow`, is shown as "Flow: <name>" as reporter, comment author and actor of the history, creates tasks with
 * `source: flows` and the run id, and publishes events that carry its identity and one more event of depth. Members of kind `flow` are saved and
 * listed like the others and go when the flow is deleted.
 */
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { hasCliPermission } from '@qodalis/cli-server-abstractions';
import type { TasksCaller } from '../../plugins/tasks/service';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

const FLOWS: Record<string, string> = { 'f-nightly': 'nightly', 'f-other': 'other' };
const flowsPlugin = { prefix: '/api/v1/qcli/flows-fake', router: express.Router(), shared: [{ name: 'flows', value: { flowNames: async (ids: string[]) => Object.fromEntries(ids.filter((id) => FLOWS[id]).map((id) => [id, FLOWS[id]])) } }] };

const USERS = { ann: ['tasks:use'], bob: ['tasks:use'], eve: ['tasks:use', 'flows:read'] };

/** The caller a step of a run builds: the permissions the flow was granted, the flow, its run and how deep the run is. */
export const flowCaller = (id: string, permissions: string[], extra: Partial<NonNullable<TasksCaller['flow']>> = {}): TasksCaller => ({
    userName: `flow:${FLOWS[id] ?? id}`,
    permissions,
    can: (p) => hasCliPermission(permissions, p),
    flow: { id, name: FLOWS[id] ?? id, runId: `run-${id}`, hops: 0, correlationId: 'corr-1', ...extra },
});

async function start(store: 'memory' | 'sql'): Promise<TasksWorld> {
    const w = await startWorld({ store, users: USERS });
    w.cli.mountPlugin(flowsPlugin);
    return w;
}

const asMember = (w: TasksWorld, flowId: string, role: string, projectKey = 'RB', extra: object[] = []) =>
    w.api('put', `/projects/${projectKey}/members`, 'root', { members: [{ kind: 'user', subjectId: 'root', role: 'admin' }, { kind: 'flow', subjectId: flowId, role }, ...extra] });

describe.each(['memory', 'sql'] as const)('a flow as a caller of the tasks service (%s)', (store) => {
    it('a flow that is a member creates a task shown as made by the flow: reporter, history, source flows and the run id', async () => {
        const w = await start(store);
        await makeProject(w, 'root');
        expect((await asMember(w, 'f-nightly', 'member')).status).toBe(200);
        const caller = flowCaller('f-nightly', ['tasks:use']);
        const created = await w.tasks.service.createTask(caller, { project: 'RB', title: 'From a flow', source: 'ignored', sourceRef: 'ignored' });
        expect(created).toMatchObject({ title: 'From a flow', source: 'flows', sourceRef: 'run-f-nightly', reporter: { id: 'flow:f-nightly', name: 'Flow: nightly' } });
        const history = (await w.api('get', `/tasks/${created.ref}/activity`, 'root')).body.items;
        expect(history.map((a: any) => a.actor)).toEqual([{ id: 'flow:f-nightly', name: 'Flow: nightly' }]);
        const comment = await w.tasks.service.addComment(caller, created.ref, { body: 'done by the flow' });
        expect(comment.author).toMatchObject({ name: 'Flow: nightly' });
        const comments = (await w.api('get', `/tasks/${created.ref}/comments`, 'root')).body.items;
        expect(comments[0].author).toMatchObject({ id: 'flow:f-nightly', name: 'Flow: nightly' });
    });

    it('a flow whose id the flows plugin no longer knows reads as a deleted flow', async () => {
        const w = await start(store);
        await makeProject(w, 'root');
        await asMember(w, 'f-nightly', 'member');
        const made = await w.tasks.service.createTask(flowCaller('f-nightly', ['tasks:use']), { project: 'RB', title: 'x' });
        delete FLOWS['f-nightly'];
        try {
            const read = (await w.api('get', `/tasks/${made.ref}`, 'root')).body;
            expect(read.reporter.name).toBe('Flow: (deleted)');
        } finally {
            FLOWS['f-nightly'] = 'nightly';
        }
    });

    it('the events of a step carry the flow, the run, the correlation id and one more level of depth; a move names the status it went to by id', async () => {
        const w = await start(store);
        const project = await makeProject(w, 'root');
        await asMember(w, 'f-nightly', 'member');
        const task = await makeTask(w, 'root', 'RB');
        w.events.length = 0;
        const caller = flowCaller('f-nightly', ['tasks:use'], { hops: 2 });
        await w.tasks.service.moveTask(caller, task.ref, { statusId: statusOf(project, 'Done') });
        const moved = w.events.find((e) => e.type === 'task:moved')!;
        expect(moved.hops).toBe(3);
        expect(moved.correlationId).toBe('corr-1');
        expect(moved.data).toMatchObject({ actor: { id: 'flow:f-nightly', name: 'Flow: nightly', flowId: 'f-nightly', runId: 'run-f-nightly' }, toStatusId: statusOf(project, 'Done'), toCategory: 'done' });
        // a person's change starts the chain at depth 0 and has no flow in its actor
        w.events.length = 0;
        await w.api('post', `/tasks/${task.ref}/comments`, 'root', { body: 'hello' });
        const commented = w.events.find((e) => e.type === 'task:commented')!;
        expect(commented.hops).toBe(0);
        expect((commented.data as any).actor.flowId).toBeUndefined();
    });

    it('permissions: no tasks:use is forbidden; not a member is not found (public or private); a viewer reads and cannot write; tasks:admin needs no membership', async () => {
        const w = await start(store);
        const project = await makeProject(w, 'root');
        await makeProject(w, 'root', { key: 'SEC', name: 'Secret', private: true });
        const task = await makeTask(w, 'root', 'RB');
        const secret = await makeTask(w, 'root', 'SEC');
        await asMember(w, 'f-nightly', 'viewer');
        await asMember(w, 'f-nightly', 'viewer', 'SEC');
        const todo = statusOf(project, 'Done');

        const none = flowCaller('f-nightly', ['flows:read']);
        await expect(w.tasks.service.getTask(none, task.ref)).rejects.toMatchObject({ status: 403, code: 'forbidden', message: 'requires tasks:use' });

        const other = flowCaller('f-other', ['tasks:use']);
        await expect(w.tasks.service.getTask(other, task.ref)).rejects.toMatchObject({ status: 404 });
        await expect(w.tasks.service.getTask(other, secret.ref)).rejects.toMatchObject({ status: 404 });
        await expect(w.tasks.service.createTask(other, { project: 'RB', title: 'x' })).rejects.toMatchObject({ status: 404 });

        const viewer = flowCaller('f-nightly', ['tasks:use']);
        expect(await w.tasks.service.getTask(viewer, task.ref)).toMatchObject({ ref: task.ref });
        expect(await w.tasks.service.getTask(viewer, secret.ref)).toMatchObject({ ref: secret.ref });
        await expect(w.tasks.service.moveTask(viewer, task.ref, { statusId: todo })).rejects.toMatchObject({ status: 403 });
        await expect(w.tasks.service.addComment(viewer, task.ref, { body: 'x' })).rejects.toMatchObject({ status: 403 });
        await expect(w.tasks.service.updateTaskLatest(viewer, task.ref, { title: 'x' })).rejects.toMatchObject({ status: 403 });
        await expect(w.tasks.service.createTask(viewer, { project: 'RB', title: 'x' })).rejects.toMatchObject({ status: 403 });

        const admin = flowCaller('f-other', ['tasks:admin']);
        expect(await w.tasks.service.getTask(admin, secret.ref)).toMatchObject({ ref: secret.ref });
        expect(await w.tasks.service.addComment(admin, secret.ref, { body: 'as admin' })).toMatchObject({ body: 'as admin' });
    });

    it('members of kind flow are saved, listed with the flow\'s name, need an existing flow, and need flows:read to be added by a person', async () => {
        const w = await start(store);
        await makeProject(w, 'root');
        await w.api('put', '/projects/RB/members', 'root', { members: [{ kind: 'user', subjectId: 'root', role: 'admin' }, { kind: 'user', subjectId: 'eve', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'admin' }] }).expect(200);
        const flowMember = { kind: 'flow', subjectId: 'f-nightly', role: 'member' };
        const bob = await w.api('put', '/projects/RB/members', 'bob', { members: [{ kind: 'user', subjectId: 'bob', role: 'admin' }, flowMember] });
        expect(bob.status).toBe(400);
        expect(bob.body).toMatchObject({ error: 'invalid_field', field: 'members[1].subjectId' });
        const unknown = await w.api('put', '/projects/RB/members', 'eve', { members: [{ kind: 'user', subjectId: 'eve', role: 'admin' }, { kind: 'flow', subjectId: 'f-nope', role: 'member' }] });
        expect(unknown.status).toBe(400);
        const ok = await w.api('put', '/projects/RB/members', 'eve', { members: [{ kind: 'user', subjectId: 'eve', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'admin' }, flowMember] });
        expect(ok.status).toBe(200);
        expect(ok.body.items).toContainEqual({ kind: 'flow', subjectId: 'f-nightly', name: 'nightly', role: 'member' });
        // a person without flows:read keeps the flow members that were already there when saving the list again
        const again = await w.api('put', '/projects/RB/members', 'bob', { members: [{ kind: 'user', subjectId: 'bob', role: 'admin' }, { kind: 'user', subjectId: 'eve', role: 'admin' }, flowMember] });
        expect(again.status).toBe(200);
        // a flow cannot be the only admin
        const lonely = await w.api('put', '/projects/RB/members', 'eve', { members: [{ kind: 'flow', subjectId: 'f-nightly', role: 'admin' }] });
        expect(lonely.status).toBe(400);
        // the project view and the people list know nothing of flows
        expect((await w.api('get', '/people?project=RB', 'root')).body.items.map((p: any) => p.name).sort()).toEqual(['ann', 'bob', 'eve', 'root']);
    });

    it('deleting a flow removes its memberships and tells the boards', async () => {
        const w = await start(store);
        await makeProject(w, 'root');
        await makeProject(w, 'root', { key: 'OPS', name: 'Ops' });
        await asMember(w, 'f-nightly', 'member');
        await asMember(w, 'f-nightly', 'admin', 'OPS');
        await asMember(w, 'f-other', 'member', 'OPS', [{ kind: 'flow', subjectId: 'f-nightly', role: 'member' }]);
        w.events.length = 0;
        await w.tasks.service.onFlowDeleted('f-nightly');
        for (const key of ['RB', 'OPS']) expect((await w.api('get', `/projects/${key}/members`, 'root')).body.items.filter((m: any) => m.kind === 'flow').map((m: any) => m.subjectId)).toEqual(key === 'OPS' ? ['f-other'] : []);
        expect(w.events.filter((e) => e.type === 'task:project-changed').map((e) => (e.data as any).projectKey).sort()).toEqual(['OPS', 'RB']);
        await expect(w.tasks.service.getTask(flowCaller('f-nightly', ['tasks:use']), 'RB-1')).rejects.toMatchObject({ status: 404 });
    });
});
