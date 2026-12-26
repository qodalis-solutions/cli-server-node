/** Ranks are planned inside the write transaction: a column renumbered meanwhile does not misplace the card, and a tie that survives a renumbering puts the card at the end instead of failing. */
import { afterEach, describe, expect, it } from 'vitest';
import { planPlacement, planPlacementAsync, type MoveWindow } from '../../plugins/tasks/model';
import type { TasksStore } from '../../plugins/tasks/store';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf } from './tasks-api-helpers';
import { makeStore, newTask, seed, at, paging } from './tasks-test-helpers';

afterEach(disposeWorlds);

const tied: MoveWindow = { last: { id: 'z', rank: 'c' }, before: { anchor: { id: 'b', rank: 'b' }, prev: { id: 'a', rank: 'b' } } };

describe('planPlacement', () => {
    it('plans from the window, renumbers once on a tie and plans again', () => {
        let renumbered = 0;
        const ok: MoveWindow = { last: { id: 'z', rank: 'c' }, before: { anchor: { id: 'b', rank: 'b' }, prev: { id: 'a', rank: 'a' } } };
        const plan = planPlacement(
            () => (renumbered ? ok : tied),
            () => void renumbered++,
        );
        expect(renumbered).toBe(1);
        expect(plan.rank > 'a' && plan.rank < 'b').toBe(true);
    });

    it('a tie that survives the renumbering puts the card at the end and never throws', async () => {
        let renumbered = 0;
        const plan = planPlacement(() => tied, () => void renumbered++);
        expect(renumbered).toBe(1);
        expect(plan.rank > 'c').toBe(true);
        const later = await planPlacementAsync(async () => tied, async () => void renumbered++);
        expect(renumbered).toBe(2);
        expect(later.rank > 'c').toBe(true);
    });
});

describe.each(['memory', 'sql'] as const)('rank planned in the write (%s)', (kind) => {
    it('the store plans the place of a move itself, even when the neighbours tie', async () => {
        const { store, close } = await makeStore(kind);
        const s = await seed(store);
        const col = s.statuses[0].id;
        const a = await store.createTask(newTask({ projectId: s.project.id, statusId: col, rank: 'b' }), at(1));
        const b = await store.createTask(newTask({ projectId: s.project.id, statusId: col, rank: 'b' }), at(1));
        const x = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[1].id, rank: 'm' }), at(1));
        // Equal ranks order by id: the card goes before the later of the two, so its neighbours are the tied pair
        const [, later] = [a, b].sort((p, q) => (p.id < q.id ? -1 : 1));
        const moved = await (store as TasksStore).updateTask(x.id, { set: { statusId: col }, place: { statusId: col, before: later.id }, activity: [], watchers: [], mentions: [], now: at(2) });
        expect(moved.ok).toBe(true);
        const order = (await store.boardPage(s.project.id, col, paging())).items.map((t) => t.id);
        expect(order).toHaveLength(3);
        expect(order.indexOf(x.id)).toBe(order.indexOf(later.id) - 1);
        expect(new Set((await store.boardPage(s.project.id, col, paging())).items.map((t) => t.rank)).size).toBe(3);
        close();
    });

    it('a column renumbered between the plan and the write does not misplace the card', async () => {
        const made = await makeStore(kind);
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let armed = false;
        let reached!: () => void;
        const hit = new Promise<void>((r) => (reached = r));
        const store = new Proxy(made.store, {
            get(target, prop) {
                const v = (target as unknown as Record<string | symbol, unknown>)[prop];
                if (prop === 'updateTask')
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
        }) as TasksStore;
        const w = await startWorld({ users: { ann: ['tasks:use'] }, configure: (b) => b.useStore(store) });
        const p = await makeProject(w, 'ann');
        const backlog = statusOf(p, 'Backlog');
        const [a, b, c] = [await makeTask(w, 'ann', 'RB', { title: 'a' }), await makeTask(w, 'ann', 'RB', { title: 'b' }), await makeTask(w, 'ann', 'RB', { title: 'c' })];
        const x = await makeTask(w, 'ann', 'RB', { title: 'x' });
        await w.api('post', `/tasks/${x.ref}/move`, 'ann', { statusId: statusOf(p, 'Review') }).expect(200);
        armed = true;
        const move = w.api('post', `/tasks/${x.ref}/move`, 'ann', { statusId: backlog, after: a.id, before: b.id }).then((r) => r);
        await hit;
        // Meanwhile the column is renumbered: every rank changes
        await made.store.renumberColumn(backlog, at(5));
        release();
        expect((await move).status).toBe(200);
        const order = (await w.api('get', `/projects/RB/board/${backlog}`, 'ann')).body.items.map((t: { ref: string }) => t.ref);
        expect(order).toEqual([a.ref, x.ref, b.ref, c.ref]);
        made.close();
    });
});
