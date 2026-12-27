/** A status deleted while a task is written into it: the write is refused (409 conflict) on both stores, and no task points at a missing status. */
import { afterEach, describe, expect, it } from 'vitest';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf } from './tasks-api-helpers';
import { STORE_KINDS, makeStore } from './tasks-test-helpers';
import type { TasksStore } from '../../plugins/tasks/store';

afterEach(disposeWorlds);

/** A store whose next task write (`createTask` or `updateTask`) is held just before it runs, until `release()`: everything the service checked before stays as it was. */
function gated(inner: TasksStore) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let armed = false;
    let reached!: () => void;
    const hit = new Promise<void>((r) => (reached = r));
    const store = new Proxy(inner, {
        get(target, prop) {
            const v = (target as unknown as Record<string | symbol, unknown>)[prop];
            if (prop === 'createTask' || prop === 'updateTask')
                return async (...a: unknown[]) => {
                    if (armed) {
                        armed = false;
                        reached();
                        await gate;
                    }
                    return (v as (...x: unknown[]) => Promise<unknown>).apply(target, a);
                };
            return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(target) : v;
        },
    });
    return { store, arm: () => void (armed = true), hit, release: () => release() };
}

describe.each(STORE_KINDS)('a status deleted during a write (%s)', (kind) => {
    async function setup() {
        const made = await makeStore(kind);
        const g = gated(made.store);
        const w = await startWorld({ users: { ann: ['tasks:use'] }, configure: (b) => b.useStore(g.store) });
        const p = await makeProject(w, 'ann');
        const review = statusOf(p, 'Review');
        const done = statusOf(p, 'Done');
        const task = await makeTask(w, 'ann', 'RB');
        /** Deletes Review (moving its tasks to Done) while the held write waits. */
        const deleteReview = async () => {
            await g.hit;
            await w.api('delete', `/projects/RB/statuses/${review}?moveTo=${done}`, 'ann').expect(204);
        };
        const consistent = async (expected: number) => {
            const list = (await w.api('get', '/tasks?project=RB', 'ann')).body;
            expect(list.total).toBe(expected);
            const board = (await w.api('get', '/projects/RB/board', 'ann')).body;
            const onBoard = board.statuses.reduce((n: number, s: { items: unknown[] }) => n + s.items.length, 0);
            expect(onBoard).toBe(expected);
            const project = (await w.api('get', '/projects', 'ann')).body.items[0];
            expect(project.taskCount).toBe(expected);
            for (const item of list.items) expect(item.status.name).not.toBe('');
        };
        return { w, g, made, review, done, task, deleteReview, consistent };
    }

    it('refuses a move into it with 409 conflict and leaves the task where it was', async () => {
        const s = await setup();
        s.g.arm();
        const move = s.w.api('post', `/tasks/${s.task.ref}/move`, 'ann', { statusId: s.review });
        const pending = move.then((r) => r);
        await s.deleteReview();
        s.g.release();
        const res = await pending;
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('conflict');
        await s.consistent(1);
        expect((await s.w.api('get', `/tasks/${s.task.ref}`, 'ann')).body.status.id).not.toBe(s.review);
        s.made.close();
    });

    it('refuses a PUT with statusId into it with 409 conflict', async () => {
        const s = await setup();
        s.g.arm();
        const put = s.w.api('put', `/tasks/${s.task.ref}`, 'ann', { expectedVersion: s.task.version, statusId: s.review }).then((r) => r);
        await s.deleteReview();
        s.g.release();
        const res = await put;
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('conflict');
        await s.consistent(1);
        s.made.close();
    });

    it('refuses a create into it with 409 conflict and creates nothing', async () => {
        const s = await setup();
        s.g.arm();
        const post = s.w.api('post', '/tasks', 'ann', { project: 'RB', title: 'late', statusId: s.review }).then((r) => r);
        await s.deleteReview();
        s.g.release();
        const res = await post;
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('conflict');
        await s.consistent(1);
        s.made.close();
    });

    it('a bulk status change into it is read again and refused as the status it is now: gone (invalid_field on statusId)', async () => {
        const s = await setup();
        s.g.arm();
        const bulk = s.w.api('post', '/tasks/bulk', 'ann', { refs: [s.task.ref], set: { statusId: s.review } }).then((r) => r);
        await s.deleteReview();
        s.g.release();
        const res = await bulk;
        expect(res.status).toBe(200);
        // the conflict is absorbed by the second read, which no longer finds the status
        expect(res.body.results[0]).toMatchObject({ ok: false, error: 'invalid_field', field: 'statusId' });
        await s.consistent(1);
        s.made.close();
    });
});
