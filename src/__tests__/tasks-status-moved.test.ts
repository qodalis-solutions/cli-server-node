/** Every status change is a move: task:moved with where from and to, and a version bump, whichever way the status changed. */
import { afterEach, describe, expect, it } from 'vitest';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';
import { STORE_KINDS } from './tasks-test-helpers';

afterEach(disposeWorlds);

describe.each(STORE_KINDS)('status changes are moves (%s)', (store) => {
    const world = () => startWorld({ store, users: { ann: ['tasks:use'], bob: ['tasks:use'] } });
    const moved = (w: TasksWorld) => w.events.filter((e) => e.type === 'task:moved');

    async function setup() {
        const w = await world();
        const p = await makeProject(w, 'ann');
        const t = await makeTask(w, 'ann', 'RB', { title: 'one' });
        w.events.length = 0;
        return { w, p, t, todo: statusOf(p, 'Backlog'), review: statusOf(p, 'Review'), done: statusOf(p, 'Done') };
    }

    it('the move route names the statuses and categories and bumps the version', async () => {
        const { w, t, todo, review } = await setup();
        const res = await w.api('post', `/tasks/${t.ref}/move`, 'ann', { statusId: review }).expect(200);
        expect(res.body.version).toBe(t.version + 1);
        expect(moved(w)).toHaveLength(1);
        expect(moved(w)[0].data).toMatchObject({ ref: t.ref, taskId: t.id, version: t.version + 1, fields: ['status'], fromStatusId: todo, toStatusId: review, fromCategory: 'todo', toCategory: 'active' });
    });

    it('a PUT with statusId is a move and not an update of the status field', async () => {
        const { w, t, todo, done } = await setup();
        const res = await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: t.version, statusId: done }).expect(200);
        expect(res.body.version).toBe(t.version + 1);
        expect(moved(w)).toHaveLength(1);
        expect(moved(w)[0].data).toMatchObject({ fields: ['status'], fromStatusId: todo, toStatusId: done, fromCategory: 'todo', toCategory: 'done', version: t.version + 1 });
        expect(w.events.filter((e) => e.type === 'task:updated')).toHaveLength(0);
    });

    it('a PUT of the status and other fields publishes the move and an update of the other fields', async () => {
        const { w, t, review } = await setup();
        await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: t.version, statusId: review, title: 'renamed' }).expect(200);
        expect(moved(w)).toHaveLength(1);
        const updated = w.events.filter((e) => e.type === 'task:updated');
        expect(updated).toHaveLength(1);
        expect(updated[0].data.fields).toEqual(['title']);
    });

    it('a bulk status change moves each task and publishes a move for each', async () => {
        const { w, t, p, todo, done } = await setup();
        const b = await makeTask(w, 'ann', 'RB', { title: 'two' });
        w.events.length = 0;
        const res = await w.api('post', '/tasks/bulk', 'ann', { refs: [t.ref, b.ref], set: { statusId: done } }).expect(200);
        expect(res.body.succeeded).toBe(2);
        expect(moved(w).map((e) => e.data.ref).sort()).toEqual([t.ref, b.ref]);
        for (const e of moved(w)) expect(e.data).toMatchObject({ fromStatusId: todo, toStatusId: done, fromCategory: 'todo', toCategory: 'done', version: 2 });
        void p;
    });

    it('deleting a status with moveTo moves its tasks: a move and a new version for each, then the project change', async () => {
        const { w, t, review, done } = await setup();
        await w.api('post', `/tasks/${t.ref}/move`, 'ann', { statusId: review }).expect(200);
        const inReview = (await w.api('get', `/tasks/${t.ref}`, 'ann')).body;
        w.events.length = 0;
        await w.api('delete', `/projects/RB/statuses/${review}?moveTo=${done}`, 'ann').expect(204);
        expect(moved(w)).toHaveLength(1);
        expect(moved(w)[0].data).toMatchObject({ ref: t.ref, taskId: t.id, version: inReview.version + 1, fields: ['status'], fromStatusId: review, toStatusId: done, fromCategory: 'active', toCategory: 'done' });
        const after = (await w.api('get', `/tasks/${t.ref}`, 'ann')).body;
        expect(after.version).toBe(inReview.version + 1);
        expect(after.completedAt).toBeTruthy();
        expect(w.events.filter((e) => e.type === 'task:project-changed')).toHaveLength(1);
    });

    it('changing the category of a status sets or clears completedAt and bumps the versions, with a move for no task', async () => {
        const { w, t, review } = await setup();
        await w.api('post', `/tasks/${t.ref}/move`, 'ann', { statusId: review }).expect(200);
        const before = (await w.api('get', `/tasks/${t.ref}`, 'ann')).body;
        expect(before.completedAt).toBeNull();
        w.events.length = 0;
        await w.api('put', `/projects/RB/statuses/${review}`, 'ann', { category: 'done' }).expect(200);
        const done = (await w.api('get', `/tasks/${t.ref}`, 'ann')).body;
        expect(done.completedAt).toBeTruthy();
        expect(done.version).toBe(before.version + 1);
        await w.api('put', `/projects/RB/statuses/${review}`, 'ann', { category: 'active' }).expect(200);
        const again = (await w.api('get', `/tasks/${t.ref}`, 'ann')).body;
        expect(again.completedAt).toBeNull();
        expect(again.version).toBe(before.version + 2);
        expect(moved(w)).toHaveLength(0);
        expect(w.events.filter((e) => e.type === 'task:project-changed')).toHaveLength(2);
    });
});
