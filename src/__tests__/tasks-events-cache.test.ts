/** The events of the tasks plugin (audience per recipient, field names only) and its use of the server cache (boards and lists, ten seconds, tag per project). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { audienceAllows, hasCliPermission, type CliEvent, type CliEventPrincipal } from '@qodalis/cli-server-abstractions';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

const USERS = { ann: ['tasks:use'], bob: ['tasks:use'], cy: ['tasks:use'], dee: [] as string[], boss: ['tasks:admin'], onlyadmin: ['tasks:admin'] };

/** A principal as the events socket builds one for a signed-in account. */
const principal = (w: TasksWorld, name: string): CliEventPrincipal => {
    const permissions = name === 'root' ? ['*'] : (USERS as Record<string, string[]>)[name] ?? [];
    return { userId: w.ids[name], can: (p) => hasCliPermission(permissions, p) };
};
const receivers = (w: TasksWorld, event: CliEvent): string[] => Object.keys(w.ids).filter((name) => audienceAllows(event.audience, principal(w, name))).sort();

describe.each(['memory', 'sql'] as const)('tasks events (%s)', (store) => {
    const world = () => startWorld({ store, users: USERS });
    async function privateTeam(w: TasksWorld) {
        const p = await makeProject(w, 'ann', { private: true });
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }] }).expect(200);
        return p;
    }

    it('every event reaches only the accounts that can see the project: members, tasks:admin, never an outsider with tasks:use or an account without it', async () => {
        const w = await world();
        const p = await privateTeam(w);
        w.events.length = 0;
        await makeTask(w, 'bob', 'RB', { title: 'secret' });
        await w.api('put', '/tasks/RB-1', 'bob', { expectedVersion: 1, title: 'still secret' }).expect(200);
        await w.api('post', '/tasks/RB-1/move', 'bob', { statusId: statusOf(p, 'Done') }).expect(200);
        await w.api('post', '/tasks/RB-1/comments', 'bob', { body: 'hi' }).expect(201);
        await w.api('post', '/projects/RB/labels', 'ann', { name: 'x' }).expect(201);
        await w.api('delete', '/tasks/RB-1?expectedVersion=3', 'ann').expect(204);
        expect(w.events.map((e) => e.type)).toEqual(['task:created', 'task:updated', 'task:moved', 'task:commented', 'task:project-changed', 'task:deleted']);
        for (const event of w.events) {
            // ann, bob (members), root and the two tasks:admin accounts: not cy (tasks:use, outside), not dee (no permission)
            expect(receivers(w, event), event.type).toEqual(['ann', 'bob', 'boss', 'onlyadmin', 'root']);
            expect(event.audience.authenticated).toBe(true);
            expect(event.audience.narrow?.userIds).toBeDefined();
        }
    });

    it('a public project: every account with tasks:use or tasks:admin; an account without either still gets nothing', async () => {
        const w = await world();
        await makeProject(w, 'ann');
        w.events.length = 0;
        await makeTask(w, 'ann', 'RB');
        expect(receivers(w, w.events[0])).toEqual(['ann', 'bob', 'boss', 'cy', 'onlyadmin', 'root']);
    });

    it('people who lose a project stop receiving its events; people who join start', async () => {
        const w = await world();
        await privateTeam(w);
        await makeTask(w, 'bob', 'RB');
        w.events.length = 0;
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'cy', role: 'viewer' }] }).expect(200);
        // the change itself already goes to the new list
        expect(receivers(w, w.events.at(-1)!)).toContain('cy');
        expect(receivers(w, w.events.at(-1)!)).not.toContain('bob');
        await makeTask(w, 'ann', 'RB');
        expect(receivers(w, w.events.at(-1)!)).toEqual(['ann', 'boss', 'cy', 'onlyadmin', 'root']);
    });

    it('a group member receives the events of a project their group is in', async () => {
        const w = await world();
        await makeProject(w, 'ann', { private: true });
        // the group of cy is named cys (see the helper): its members are in the project
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'group', subjectId: 'cys', role: 'member' }] }).expect(200);
        w.events.length = 0;
        await makeTask(w, 'ann', 'RB');
        expect(receivers(w, w.events[0])).toEqual(['ann', 'boss', 'cy', 'onlyadmin', 'root']);
    });

    it('carries the project, the ref, the task id, the actor and the version, and for an update the names of the fields, never values', async () => {
        const w = await world();
        const p = await privateTeam(w);
        await makeTask(w, 'bob', 'RB', { title: 'Plan the launch', description: 'quiet launch notes' });
        await w.api('put', '/tasks/RB-1', 'bob', { expectedVersion: 1, title: 'Plan the secret launch', description: 'noisy launch notes', priority: 'urgent', statusId: statusOf(p, 'Review') }).expect(200);
        const created = w.events.find((e) => e.type === 'task:created')!;
        const updated = w.events.find((e) => e.type === 'task:updated')!;
        expect(created.data).toMatchObject({ projectKey: 'RB', projectId: p.id, ref: 'RB-1', taskId: expect.any(String), actor: { id: w.ids.bob, name: 'bob' }, version: 1 });
        expect(updated.data).toMatchObject({ ref: 'RB-1', version: 2, actor: { name: 'bob' } });
        expect((updated.data.fields as string[]).sort()).toEqual(['description', 'priority', 'title']);
        // the status change of the same write is a move
        const moved = w.events.find((e) => e.type === 'task:moved')!;
        expect(moved.data).toMatchObject({ ref: 'RB-1', fields: ['status'], fromCategory: 'todo', toCategory: 'active' });
        const text = JSON.stringify([created.data, updated.data, moved.data]);
        for (const secret of ['Plan the', 'launch', 'notes', 'urgent', 'Review']) expect(text).not.toContain(secret);
        // the data schema in the catalog agrees
        const catalog = await request(w.cli.app).get('/api/v1/qcli/events/catalog?size=100&q=task').set({ Authorization: `Bearer ${w.tokens.root}` });
        const declared = (catalog.body.items ?? catalog.body.types ?? catalog.body) as Array<{ type: string; source?: string; audience?: unknown }>;
        expect(declared.find((d) => d.type === 'task:updated')).toMatchObject({ audience: 'authenticated', group: 'Tasks' });
    });

    it('a failing event bus never fails the write', async () => {
        const w = await world();
        await makeProject(w, 'ann');
        vi.spyOn(w.cli.eventBus, 'publish').mockRejectedValue(new Error('bus down'));
        const made = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'still made' });
        expect(made.status).toBe(201);
    });

    it('without the users plugin (a server without sign-in) the events are not narrowed', async () => {
        const w = await startWorld({ store, anonymous: true });
        const made = await w.api('post', '/projects', undefined, { key: 'RB', name: 'x' });
        expect(made.status).toBe(201);
        expect(w.events[0].audience).toEqual({ authenticated: true });
    });
});

describe.each(['memory', 'sql'] as const)('tasks cache (%s)', (store) => {
    const world = () => startWorld({ store, users: USERS });

    it('the board is cached ten seconds under the tag of its project, and dropped by the plugin\'s own writes', async () => {
        const w = await world();
        const p = await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB', { title: 'one' });
        const board = vi.spyOn(w.tasks.store, 'board');
        const spy = vi.spyOn(w.tasks.service.cache!, 'getOrCreate');
        const read = async () => (await w.api('get', '/projects/RB/board', 'bob')).body.statuses[0];
        expect((await read()).total).toBe(1);
        expect((await read()).total).toBe(1);
        expect(board).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).toBe(`board:${p.id}`);
        expect(spy.mock.calls[0][2]).toMatchObject({ ttl: 10, tags: [`project:${p.id}`] });
        // a write drops it: the next read is new
        await makeTask(w, 'ann', 'RB', { title: 'two' });
        expect((await read()).total).toBe(2);
        expect(board).toHaveBeenCalledTimes(2);
        await w.api('post', '/tasks/RB-2/move', 'ann', { statusId: statusOf(p, 'Done') }).expect(200);
        expect((await read()).total).toBe(1);
        await w.api('post', '/projects/RB/labels', 'ann', { name: 'l' }).expect(201);
        await read();
        expect(board).toHaveBeenCalledTimes(4);
    });

    it('the cached answers carry the tag tasks:project:<id>: dropping that tag drops them, another project\'s tag does not', async () => {
        const w = await world();
        const a = await makeProject(w, 'ann', { key: 'AA', name: 'A' });
        const b = await makeProject(w, 'ann', { key: 'BB', name: 'B' });
        const board = vi.spyOn(w.tasks.store, 'board');
        await w.api('get', '/projects/AA/board', 'ann');
        await w.api('get', '/projects/BB/board', 'ann');
        expect(board).toHaveBeenCalledTimes(2);
        await w.cli.cache.deleteByTag(`tasks:project:${b.id}`);
        await w.api('get', '/projects/AA/board', 'ann');
        await w.api('get', '/projects/BB/board', 'ann');
        expect(board).toHaveBeenCalledTimes(3);
        // a write in AA leaves BB cached
        await makeTask(w, 'ann', 'AA');
        await w.api('get', '/projects/BB/board', 'ann');
        expect(board).toHaveBeenCalledTimes(3);
        await w.api('get', '/projects/AA/board', 'ann');
        expect(board).toHaveBeenCalledTimes(4);
        void a;
    });

    it('lists are cached per caller and query; a write in a project drops the lists of that project and the cross-project ones', async () => {
        const w = await world();
        await makeProject(w, 'ann', { key: 'AA', name: 'A' });
        await makeProject(w, 'ann', { key: 'PV', name: 'Private', private: true });
        await makeTask(w, 'ann', 'AA', { title: 'open one' });
        await makeTask(w, 'ann', 'PV', { title: 'private one' });
        const list = vi.spyOn(w.tasks.store, 'listTasks');
        const get = (who: string, query = '') => w.api('get', `/tasks${query}`, who);
        expect((await get('ann')).body.total).toBe(2);
        expect((await get('ann')).body.total).toBe(2);
        expect(list).toHaveBeenCalledTimes(1);
        // another caller does not get ann's answer
        expect((await get('cy')).body.total).toBe(1);
        expect(list).toHaveBeenCalledTimes(2);
        expect((await get('ann', '?project=AA')).body.total).toBe(1);
        expect((await get('ann', '?assignee=me')).body.total).toBe(0);
        expect((await get('cy', '?assignee=me')).body.total).toBe(0);
        expect(list).toHaveBeenCalledTimes(5);
        // the answer of one caller is never served to another, even for the same query
        await makeTask(w, 'ann', 'PV', { title: 'another private one', assignees: ['ann'] });
        expect((await get('ann', '?assignee=me')).body.total).toBe(1);
        expect((await get('cy', '?assignee=me')).body.total).toBe(0);
        expect((await get('cy')).body.total).toBe(1);
        // a write in AA: the AA list and the cross-project lists are new, a PV list is not touched
        await get('ann', '?project=PV');
        const before = list.mock.calls.length;
        await makeTask(w, 'ann', 'AA', { title: 'second open one' });
        await get('ann', '?project=PV');
        expect(list.mock.calls.length).toBe(before);
        expect((await get('ann', '?project=AA')).body.total).toBe(2);
        expect((await get('cy')).body.total).toBe(2);
        expect(list.mock.calls.length).toBe(before + 2);
        const spy = vi.spyOn(w.tasks.service.cache!, 'getOrCreate');
        await get('ann', '?project=AA');
        await get('ann');
        expect(spy.mock.calls[0][2]).toMatchObject({ ttl: 10, tags: [expect.stringMatching(/^project:/)] });
        expect(spy.mock.calls[1][2]).toMatchObject({ ttl: 10, tags: ['lists'] });
    });

    it('a person who may not see a project never gets its cached board: the access check comes first', async () => {
        const w = await world();
        await makeProject(w, 'ann', { private: true });
        await makeTask(w, 'ann', 'RB', { title: 'secret' });
        expect((await w.api('get', '/projects/RB/board', 'ann')).status).toBe(200);
        expect((await w.api('get', '/projects/RB/board', 'cy')).status).toBe(404);
        expect((await w.api('get', '/tasks?project=RB', 'cy')).status).toBe(404);
        expect((await w.api('get', '/tasks', 'cy')).body.total).toBe(0);
    });

    it('the cache is invalidated on events too: an event of another copy drops the tag', async () => {
        const w = await world();
        const p = await makeProject(w, 'ann');
        const board = vi.spyOn(w.tasks.store, 'board');
        await w.api('get', '/projects/RB/board', 'ann');
        await w.cli.eventBus.publish('task:updated', { projectId: p.id, projectKey: 'RB', version: 1, actor: { id: 'x', name: 'x' }, fields: [] }, {});
        await new Promise((r) => setTimeout(r, 20));
        await w.api('get', '/projects/RB/board', 'ann');
        expect(board).toHaveBeenCalledTimes(2);
    });
});
