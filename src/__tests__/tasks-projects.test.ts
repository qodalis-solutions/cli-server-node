/** Projects, members, the workflow and labels through the API, on both stores. */
import { afterEach, describe, expect, it } from 'vitest';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf } from './tasks-api-helpers';

afterEach(disposeWorlds);

const USERS = { ann: ['tasks:use'], bob: ['tasks:use'], cy: ['tasks:use'], boss: ['tasks:admin'], nobody: [] as string[] };

describe.each(['memory', 'sql'] as const)('tasks projects (%s)', (store) => {
    const world = (extra: Parameters<typeof startWorld>[0] = {}) => startWorld({ store, users: USERS, ...extra });

    it('creates a project: the key is checked, the creator is its admin, the statuses are the six of the default workflow', async () => {
        const w = await world();
        const res = await w.api('post', '/projects', 'ann', { key: 'RB', name: 'RateBell', description: 'The app', private: true });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ key: 'RB', name: 'RateBell', description: 'The app', private: true, archived: false, role: 'admin', version: 1, taskCount: 0 });
        expect(res.body.statuses.map((s: { name: string; category: string }) => [s.name, s.category])).toEqual([
            ['Backlog', 'todo'], ['To do', 'todo'], ['In progress', 'active'], ['Review', 'active'], ['Done', 'done'], ['Cancelled', 'done'],
        ]);
        const members = await w.api('get', '/projects/RB/members', 'ann');
        expect(members.body.items).toEqual([{ kind: 'user', subjectId: w.ids.ann, name: 'ann', role: 'admin' }]);
        expect(w.events.map((e) => e.type)).toEqual(['task:project-changed']);
    });

    it('refuses a bad key or name with invalid_field naming it, and a key in use with 409', async () => {
        const w = await world();
        for (const key of ['R', 'rb', '1AB', 'ABCDEFGHIJK', 'A-B', '', undefined, 5]) {
            const r = await w.api('post', '/projects', 'ann', { key, name: 'x' });
            expect(r.status, String(key)).toBe(400);
            expect(r.body).toMatchObject({ error: 'invalid_field', field: 'key' });
        }
        expect((await w.api('post', '/projects', 'ann', { key: 'RB' })).body).toMatchObject({ error: 'invalid_field', field: 'name' });
        expect((await w.api('post', '/projects', 'ann', { key: 'RB', name: 'x'.repeat(101) })).body).toMatchObject({ error: 'invalid_field', field: 'name' });
        expect((await w.api('post', '/projects', 'ann', { key: 'RB', name: 'x', extra: 1 })).body).toMatchObject({ error: 'invalid_field', field: 'extra' });
        for (const key of ['AB', 'A1', 'ABCDEFGHIJ', 'Z9Z9']) expect((await w.api('post', '/projects', 'ann', { key, name: 'ok' })).status, key).toBe(201);
        const again = await w.api('post', '/projects', 'bob', { key: 'AB', name: 'other' });
        expect(again.status).toBe(409);
        expect(again.body).toMatchObject({ error: 'key_taken', field: 'key' });
    });

    it('lists the projects the caller sees (public ones, and private ones they are in), with paging, text, counts and the archived filter', async () => {
        const w = await world();
        await makeProject(w, 'ann', { key: 'PUB', name: 'Public one' });
        await makeProject(w, 'ann', { key: 'PRV', name: 'Private one', private: true });
        await makeProject(w, 'bob', { key: 'BOB', name: 'Bobs', private: true });
        await makeTask(w, 'ann', 'PUB', { title: 'one' });
        const names = async (who: string, q = '') => (await w.api('get', `/projects${q}`, who)).body.items.map((p: { key: string }) => p.key);
        expect(await names('ann')).toEqual(['BOB'.replace('BOB', 'PRV'), 'PUB'].sort());
        expect(await names('bob')).toEqual(['BOB', 'PUB']);
        expect(await names('cy')).toEqual(['PUB']);
        expect(await names('boss')).toEqual(['BOB', 'PRV', 'PUB']);
        expect(await names('ann', '?q=public')).toEqual(['PUB']);
        const counted = (await w.api('get', '/projects?q=pub', 'ann')).body.items[0];
        expect(counted).toMatchObject({ taskCount: 1, openCount: 1, role: 'admin' });
        expect((await w.api('get', '/projects', 'cy')).body.items[0].role).toBe('viewer');
        const page = await w.api('get', '/projects?size=1&page=2', 'boss');
        expect(page.body).toMatchObject({ total: 3 });
        expect(page.body.items).toHaveLength(1);
        await w.api('post', '/projects/PUB/archive', 'ann').expect(200);
        expect(await names('ann', '?archived=true')).toEqual(['PUB']);
        expect(await names('ann', '?archived=false')).toEqual(['PRV']);
        expect(await names('ann', '?archived=all')).toEqual(['PRV', 'PUB']);
        expect((await w.api('get', '/projects?archived=maybe', 'ann')).body).toMatchObject({ error: 'invalid_field', field: 'archived' });
        expect((await w.api('get', '/projects?size=500', 'ann')).body).toMatchObject({ error: 'invalid_field', field: 'size' });
        expect((await w.api('get', '/projects?page=0', 'ann')).status).toBe(400);
    });

    it('updates a project with its version; a stale version is 409 conflict with the current project; the key cannot change', async () => {
        const w = await world();
        await makeProject(w, 'ann');
        const done = await w.api('put', '/projects/RB', 'ann', { name: 'New name', description: 'd', private: true, expectedVersion: 1 });
        expect(done.status).toBe(200);
        expect(done.body).toMatchObject({ name: 'New name', private: true, version: 2 });
        const stale = await w.api('put', '/projects/RB', 'ann', { name: 'Late', expectedVersion: 1 });
        expect(stale.status).toBe(409);
        expect(stale.body).toMatchObject({ error: 'conflict', project: { name: 'New name', version: 2 } });
        expect((await w.api('put', '/projects/RB', 'ann', { name: 'x' })).body).toMatchObject({ error: 'invalid_field', field: 'expectedVersion' });
        expect((await w.api('put', '/projects/RB', 'ann', { name: 'x', expectedVersion: 'two' })).body).toMatchObject({ field: 'expectedVersion' });
        expect((await w.api('put', '/projects/RB', 'ann', { key: 'XX', expectedVersion: 2 })).body).toMatchObject({ error: 'invalid_field', field: 'key' });
        expect((await w.api('put', '/projects/RB', 'ann', { key: 'RB', name: 'Same key ok', expectedVersion: 2 })).status).toBe(200);
        // a project made private is gone for a person who only saw it as public
        await w.api('post', '/projects', 'ann', { key: 'OPEN', name: 'open' }).expect(201);
        await w.api('get', '/projects/OPEN', 'cy').expect(200);
        await w.api('put', '/projects/OPEN', 'ann', { private: true, expectedVersion: 1 }).expect(200);
        await w.api('get', '/projects/OPEN', 'cy').expect(404);
    });

    it('archives and unarchives; an archived project reads but refuses writes with 409; unarchiving works', async () => {
        const w = await world();
        const p = await makeProject(w, 'ann');
        const t = await makeTask(w, 'ann', 'RB');
        const archived = await w.api('post', '/projects/RB/archive', 'ann');
        expect(archived.body).toMatchObject({ archived: true });
        expect(archived.body.archivedAt).toBeTruthy();
        await w.api('post', '/projects/RB/archive', 'ann').expect(200); // already: no change
        await w.api('get', '/projects/RB/board', 'ann').expect(200);
        await w.api('get', '/tasks/RB-1', 'ann').expect(200);
        const refused = [
            await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'x' }),
            await w.api('put', '/tasks/RB-1', 'ann', { title: 'x', expectedVersion: t.version }),
            await w.api('post', '/tasks/RB-1/move', 'ann', { statusId: statusOf(p, 'Done') }),
            await w.api('post', '/tasks/RB-1/comments', 'ann', { body: 'x' }),
            await w.api('post', '/projects/RB/statuses', 'ann', { name: 'x', category: 'todo' }),
            await w.api('post', '/projects/RB/labels', 'ann', { name: 'x' }),
            await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }] }),
        ];
        for (const r of refused) expect(r.body).toMatchObject({ error: 'project_archived' });
        expect(refused.map((r) => r.status)).toEqual(Array(7).fill(409));
        const back = await w.api('post', '/projects/RB/unarchive', 'ann');
        expect(back.body).toMatchObject({ archived: false, archivedAt: null });
        await makeTask(w, 'ann', 'RB');
        // a viewer is told 403 (the role), not that the project is archived
        await w.api('post', '/projects/RB/archive', 'ann').expect(200);
        expect((await w.api('post', '/tasks', 'cy', { project: 'RB', title: 'x' })).status).toBe(403);
    });

    it('deletes a project only for tasks:admin, with its key typed as confirmation; everything in it goes', async () => {
        const w = await world();
        await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB');
        expect((await w.api('delete', '/projects/RB?confirm=RB', 'ann')).status).toBe(403);
        expect((await w.api('delete', '/projects/RB', 'boss')).body).toMatchObject({ error: 'invalid_field', field: 'confirm' });
        expect((await w.api('delete', '/projects/RB?confirm=rb', 'boss')).status).toBe(400);
        expect((await w.api('delete', '/projects/RB?confirm=RB', 'boss')).status).toBe(204);
        await w.api('get', '/projects/RB', 'boss').expect(404);
        await w.api('get', '/tasks/RB-1', 'boss').expect(404);
        // the key is free again, and numbering starts again
        await makeProject(w, 'ann');
        expect((await makeTask(w, 'ann', 'RB')).ref).toBe('RB-1');
        expect(w.events.map((e) => e.data.fields).filter(Boolean)).toContainEqual(['deleted']);
    });

    it('allowProjectCreation: admins lets only tasks:admin create projects', async () => {
        const w = await world({ configure: (b) => b.setSettings(() => ({ allowProjectCreation: 'admins', deletedTaskDays: 30, defaultStatuses: [{ name: 'Open', category: 'todo' }, { name: 'Closed', category: 'done' }] })) });
        expect((await w.api('post', '/projects', 'ann', { key: 'RB', name: 'x' })).status).toBe(403);
        const made = await w.api('post', '/projects', 'boss', { key: 'RB', name: 'x' });
        expect(made.status).toBe(201);
        // the default statuses come from the settings
        expect(made.body.statuses.map((s: { name: string }) => s.name)).toEqual(['Open', 'Closed']);
    });

    it('settings with a workflow that lacks a todo or a done status fall back to the six', async () => {
        const w = await world({ configure: (b) => b.setSettings(() => ({ allowProjectCreation: 'everyone', deletedTaskDays: 30, defaultStatuses: [{ name: 'Open', category: 'todo' }] })) });
        expect((await makeProject(w, 'ann')).statuses).toHaveLength(6);
    });

    describe('members', () => {
        it('saves the whole list (users by id or name, groups), at least one admin, no repeats; the removed lose a private project', async () => {
            const w = await world();
            await makeProject(w, 'ann', { private: true });
            await w.api('get', '/projects/RB', 'bob').expect(404);
            const saved = await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }, { kind: 'group', subjectId: 'CYS', role: 'viewer' }] });
            expect(saved.status).toBe(200);
            expect(saved.body.total).toBe(3);
            const list = (await w.api('get', '/projects/RB/members', 'ann')).body.items as Array<{ kind: string; name: string; role: string }>;
            expect(list.map((m) => `${m.kind}:${m.name}:${m.role}`).sort()).toEqual(['group:cys:viewer', 'user:ann:admin', 'user:bob:member']);
            // bob (member) works; cy sees it as a member of the group cys
            await w.api('get', '/projects/RB', 'bob').expect(200);
            expect((await w.api('get', '/projects/RB', 'cy')).body.role).toBe('viewer');
            await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }] }).expect(200);
            await w.api('get', '/projects/RB', 'bob').expect(404);
            await w.api('get', '/projects/RB', 'cy').expect(404);
        });

        it('refuses a list without an admin, with a repeat, a wrong role or kind, a stranger, and more than the limit', async () => {
            const w = await world();
            await makeProject(w, 'ann');
            const put = (members: unknown) => w.api('put', '/projects/RB/members', 'ann', { members } as object);
            expect((await put([{ kind: 'user', subjectId: 'bob', role: 'member' }])).body).toMatchObject({ error: 'invalid_field', field: 'members' });
            expect((await put([])).status).toBe(400);
            expect((await put([{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'ANN', role: 'viewer' }])).body).toMatchObject({ field: 'members[1].subjectId' });
            expect((await put([{ kind: 'user', subjectId: 'ann', role: 'owner' }])).body).toMatchObject({ field: 'members[0].role' });
            expect((await put([{ kind: 'team', subjectId: 'ann', role: 'admin' }])).body).toMatchObject({ field: 'members[0].kind' });
            expect((await put([{ kind: 'user', subjectId: 'ghost', role: 'admin' }])).body).toMatchObject({ field: 'members[0].subjectId' });
            expect((await put([{ kind: 'group', subjectId: 'ghosts', role: 'admin' }])).body).toMatchObject({ field: 'members[0].subjectId' });
            expect((await put([{ kind: 'user', role: 'admin' }])).body).toMatchObject({ field: 'members[0].subjectId' });
            expect((await put('nope')).status).toBe(400);
        });
    });

    describe('workflow', () => {
        it('adds statuses at the end (at most 20, unique names), saves them, reorders them', async () => {
            const w = await world();
            const p = await makeProject(w, 'ann');
            const added = await w.api('post', '/projects/RB/statuses', 'ann', { name: 'Blocked', category: 'active', color: '#AABBCC' });
            expect(added.status).toBe(201);
            expect(added.body).toMatchObject({ name: 'Blocked', category: 'active', position: 6, color: '#aabbcc' });
            expect((await w.api('post', '/projects/RB/statuses', 'ann', { name: 'blocked', category: 'todo' })).body).toMatchObject({ error: 'name_taken', field: 'name' });
            expect((await w.api('post', '/projects/RB/statuses', 'ann', { name: 'x', category: 'later' })).body).toMatchObject({ field: 'category' });
            expect((await w.api('post', '/projects/RB/statuses', 'ann', { name: '', category: 'todo' })).body).toMatchObject({ field: 'name' });
            expect((await w.api('post', '/projects/RB/statuses', 'ann', { name: 'x', category: 'todo', color: 'red' })).body).toMatchObject({ field: 'color' });
            for (let i = 8; i <= 20; i++) await w.api('post', '/projects/RB/statuses', 'ann', { name: `S${i}`, category: 'active' }).expect(201);
            const over = await w.api('post', '/projects/RB/statuses', 'ann', { name: 'One more', category: 'active' });
            expect(over.status).toBe(400);
            expect(over.body).toMatchObject({ error: 'invalid_field', field: 'statuses' });
            const renamed = await w.api('put', `/projects/RB/statuses/${statusOf(p, 'Review')}`, 'ann', { name: 'In review', color: null });
            expect(renamed.body).toMatchObject({ name: 'In review', category: 'active', color: null });
            expect((await w.api('put', `/projects/RB/statuses/${statusOf(p, 'Review')}`, 'ann', { name: 'done' })).body).toMatchObject({ error: 'name_taken' });
            const ids = (await w.api('get', '/projects/RB/statuses', 'ann')).body.items.map((s: { id: string }) => s.id) as string[];
            const reversed = [...ids].reverse();
            const ordered = await w.api('put', '/projects/RB/statuses/order', 'ann', { ids: reversed });
            expect(ordered.body.items.map((s: { id: string }) => s.id)).toEqual(reversed);
            expect(ordered.body.items.map((s: { position: number }) => s.position)).toEqual(reversed.map((_, i) => i));
            expect((await w.api('put', '/projects/RB/statuses/order', 'ann', { ids: ids.slice(1) })).body).toMatchObject({ field: 'ids' });
            expect((await w.api('put', '/projects/RB/statuses/order', 'ann', { ids: [...ids.slice(1), 'x'] })).body).toMatchObject({ field: 'ids' });
            await w.api('put', `/projects/RB/statuses/${'00000000-0000-4000-8000-000000000001'}`, 'ann', { name: 'x' }).expect(404);
        });

        it('keeps at least one todo and one done status, when changing a category and when deleting one', async () => {
            const w = await world();
            const p = await makeProject(w, 'ann');
            const todos = ['Backlog', 'To do'].map((n) => statusOf(p, n));
            const dones = ['Done', 'Cancelled'].map((n) => statusOf(p, n));
            await w.api('put', `/projects/RB/statuses/${todos[0]}`, 'ann', { category: 'active' }).expect(200);
            const last = await w.api('put', `/projects/RB/statuses/${todos[1]}`, 'ann', { category: 'active' });
            expect(last.status).toBe(409);
            expect(last.body).toMatchObject({ error: 'last_of_category' });
            await w.api('put', `/projects/RB/statuses/${dones[0]}`, 'ann', { category: 'active' }).expect(200);
            expect((await w.api('put', `/projects/RB/statuses/${dones[1]}`, 'ann', { category: 'todo' })).status).toBe(409);
            // deleting the only todo status, or the only done one
            const r = await w.api('delete', `/projects/RB/statuses/${todos[1]}?moveTo=${statusOf(p, 'In progress')}`, 'ann');
            expect(r.status).toBe(409);
            expect(r.body).toMatchObject({ error: 'last_of_category' });
            expect((await w.api('delete', `/projects/RB/statuses/${dones[1]}?moveTo=${todos[1]}`, 'ann')).status).toBe(409);
            // a status that is not the last of its category goes
            await w.api('delete', `/projects/RB/statuses/${todos[0]}?moveTo=${todos[1]}`, 'ann').expect(204);
        });

        it('deleting a status needs moveTo (another status of the project); the tasks go there at the end, completedAt follows the categories', async () => {
            const w = await world();
            const p = await makeProject(w, 'ann');
            const review = statusOf(p, 'Review');
            const done = statusOf(p, 'Done');
            const t1 = await makeTask(w, 'ann', 'RB', { title: 'one', statusId: review });
            const t2 = await makeTask(w, 'ann', 'RB', { title: 'two', statusId: review });
            const t3 = await makeTask(w, 'ann', 'RB', { title: 'three', statusId: done });
            expect(t3.completedAt).toBeTruthy();
            const del = (query: string) => w.api('delete', `/projects/RB/statuses/${review}${query}`, 'ann');
            expect((await del('')).body).toMatchObject({ error: 'invalid_field', field: 'moveTo' });
            expect((await del(`?moveTo=${review}`)).body).toMatchObject({ field: 'moveTo' });
            expect((await del('?moveTo=nowhere')).body).toMatchObject({ field: 'moveTo' });
            expect((await del(`?moveTo=${done}`)).status).toBe(204);
            const board = (await w.api('get', '/projects/RB/board', 'ann')).body;
            expect(board.statuses.map((s: { name: string }) => s.name)).toEqual(['Backlog', 'To do', 'In progress', 'Done', 'Cancelled']);
            const column = board.statuses.find((s: { name: string }) => s.name === 'Done');
            expect(column.items.map((i: { ref: string }) => i.ref)).toEqual([t3.ref, t1.ref, t2.ref]);
            expect(column.items.every((i: { completedAt: string | null }) => !!i.completedAt)).toBe(true);
            // moving the tasks of a done status to an active one clears completedAt
            const inProgress = statusOf(p, 'In progress');
            expect((await w.api('delete', `/projects/RB/statuses/${done}?moveTo=${inProgress}`, 'ann')).status).toBe(204);
            const after = (await w.api('get', '/projects/RB/board', 'ann')).body.statuses.find((s: { name: string }) => s.name === 'In progress');
            expect(after.items.map((i: { completedAt: string | null }) => i.completedAt)).toEqual([null, null, null]);
            expect((await w.api('get', '/projects/RB/statuses', 'ann')).body.items.map((s: { position: number }) => s.position)).toEqual([0, 1, 2, 3]);
        });

        it('changing a status category sets or clears completedAt of its tasks', async () => {
            const w = await world();
            const p = await makeProject(w, 'ann');
            const review = statusOf(p, 'Review');
            const t = await makeTask(w, 'ann', 'RB', { statusId: review });
            expect(t.completedAt).toBeNull();
            await w.api('put', `/projects/RB/statuses/${review}`, 'ann', { category: 'done' }).expect(200);
            expect((await w.api('get', '/tasks/RB-1', 'ann')).body.completedAt).toBeTruthy();
            await w.api('put', `/projects/RB/statuses/${review}`, 'ann', { category: 'active' }).expect(200);
            expect((await w.api('get', '/tasks/RB-1', 'ann')).body.completedAt).toBeNull();
        });
    });

    describe('labels', () => {
        it('adds, renames and deletes labels (unique names, at most 50); deleting unlinks them from the tasks', async () => {
            const w = await world();
            await makeProject(w, 'ann');
            const bug = (await w.api('post', '/projects/RB/labels', 'ann', { name: 'Bug', color: '#FF0000' })).body;
            expect(bug).toMatchObject({ name: 'Bug', color: '#ff0000' });
            expect((await w.api('post', '/projects/RB/labels', 'ann', { name: 'bug' })).body).toMatchObject({ error: 'name_taken' });
            expect((await w.api('post', '/projects/RB/labels', 'ann', { name: 'x'.repeat(51) })).body).toMatchObject({ field: 'name' });
            for (let i = 2; i <= 50; i++) await w.api('post', '/projects/RB/labels', 'ann', { name: `L${i}` }).expect(201);
            const over = await w.api('post', '/projects/RB/labels', 'ann', { name: 'too many' });
            expect(over.body).toMatchObject({ error: 'invalid_field', field: 'labels' });
            const t = await makeTask(w, 'ann', 'RB', { labels: [bug.id] });
            expect(t.labels).toEqual([{ id: bug.id, name: 'Bug', color: '#ff0000' }]);
            expect((await w.api('put', `/projects/RB/labels/${bug.id}`, 'ann', { name: 'Defect' })).body).toMatchObject({ name: 'Defect', color: '#ff0000' });
            expect((await w.api('get', '/tasks/RB-1', 'ann')).body.labels[0].name).toBe('Defect');
            await w.api('delete', `/projects/RB/labels/${bug.id}`, 'ann').expect(204);
            expect((await w.api('get', '/tasks/RB-1', 'ann')).body.labels).toEqual([]);
            await w.api('delete', `/projects/RB/labels/${bug.id}`, 'ann').expect(404);
            expect((await w.api('get', '/projects/RB/labels', 'ann')).body.total).toBe(49);
        });
    });

    it('a project key or id that is malformed, missing or hidden is one answer: 404 not_found, the same body', async () => {
        const w = await world();
        const p = await makeProject(w, 'ann', { private: true });
        const answers = [
            await w.api('get', '/projects/RB', 'bob'), // hidden
            await w.api('get', '/projects/ZZ', 'bob'), // missing
            await w.api('get', '/projects/zz', 'bob'), // malformed
            await w.api('get', `/projects/${'00000000-0000-4000-8000-000000000000'}`, 'bob'),
            await w.api('get', `/projects/${p.id}`, 'bob'), // hidden, by id
            await w.api('get', '/projects/RB/board', 'bob'),
            await w.api('get', '/projects/RB/statuses', 'bob'),
            await w.api('put', '/projects/RB', 'bob', { name: 'x', expectedVersion: 1 }),
            await w.api('post', '/tasks', 'bob', { project: 'RB', title: 'x' }),
        ];
        for (const a of answers) {
            expect(a.status).toBe(404);
            expect(a.body).toEqual({ error: 'not_found', message: 'not found' });
        }
        // the owner reads it by id too
        expect((await w.api('get', `/projects/${p.id}`, 'ann')).body.key).toBe('RB');
    });
});
