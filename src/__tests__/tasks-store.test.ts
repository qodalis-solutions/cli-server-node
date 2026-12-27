/**
 * The tasks stores: one suite against the memory store and the SQL store (SQLite), then the counted tests (a list costs a fixed number of
 * statements, whatever its size) and the numbers of tasks under concurrent creates.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { KeyTakenError, type TaskQuery, type TasksStore } from '../../plugins/tasks/store';
import { isRank } from '../../plugins/tasks/ranks';
import { ids, makeStore, newTask, paging, at, project, seed, statuses, uuid, type TestStore } from './tasks-test-helpers';

const open: TestStore[] = [];
afterEach(() => {
    for (const s of open.splice(0)) s.close();
});

const query = (over: Partial<TaskQuery> = {}): TaskQuery => ({
    scope: { all: true },
    sort: { field: 'created', desc: false },
    paging: paging(1, 100),
    // Today is 26 December 2026 (the days are stored as `YYYY-MM-DDT00:00:00.000Z`)
    startOfToday: '2026-12-26T00:00:00.000Z',
    endOfToday: '2026-12-27T00:00:00.000Z',
    endOfWeek: '2027-01-02T00:00:00.000Z',
    ...over,
});

describe.each(['memory', 'sql'] as const)('tasks store (%s)', (kind) => {
    async function setup() {
        const ts = await makeStore(kind);
        open.push(ts);
        return ts;
    }

    it('keeps a project with its statuses and members; a taken key is refused', async () => {
        const { store } = await setup();
        const s = await seed(store, { key: 'AB' }, [{ kind: 'user', subjectId: 'u1', role: 'admin' }]);
        expect(await store.getProject({ key: 'AB' })).toMatchObject({ id: s.project.id, name: 'RateBell', private: false, nextNumber: 1, version: 1 });
        expect((await store.getProject({ id: s.project.id }))?.key).toBe('AB');
        expect(await store.getProject({ key: 'ZZ' })).toBeUndefined();
        expect((await store.listStatuses(s.project.id)).map((x) => x.name)).toEqual(['Backlog', 'To do', 'In progress', 'Done']);
        expect(await store.getMembers(s.project.id)).toEqual([{ projectId: s.project.id, kind: 'user', subjectId: 'u1', role: 'admin' }]);
        const other = project({ key: 'AB' });
        await expect(store.createProject(other, statuses(other.id), [])).rejects.toBeInstanceOf(KeyTakenError);
        // nothing of the refused project stays
        expect(await store.listStatuses(other.id)).toEqual([]);
    });

    it('numbers tasks from 1 and never reuses or skips a number after a failed insert', async () => {
        const { store } = await setup();
        const s = await seed(store);
        const base = { projectId: s.project.id, statusId: s.statuses[0].id };
        const a = await store.createTask(newTask(base), at(1));
        const b = await store.createTask(newTask(base), at(2));
        expect([a.number, b.number]).toEqual([1, 2]);
        // an insert that fails (a task id in use) takes no number
        await expect(store.createTask(newTask({ ...base, id: a.id }), at(3))).rejects.toThrow();
        await expect(store.createTask(newTask({ ...base, id: a.id }), at(3))).rejects.toThrow();
        const c = await store.createTask(newTask(base), at(4));
        expect(c.number).toBe(3);
        expect((await store.getProject({ id: s.project.id }))?.nextNumber).toBe(4);
        // a deleted task's number is not given again
        const deleted = await store.softDeleteTask(c.id, undefined, { id: uuid(), taskId: c.id, actorId: 'u', at: at(5), kind: 'deleted', field: null, from: null, to: null }, at(5));
        expect(deleted.ok).toBe(true);
        expect((await store.createTask(newTask(base), at(6))).number).toBe(4);
    });

    it('concurrent creates in one project get distinct consecutive numbers; other projects count on their own', async () => {
        const { store } = await setup();
        const s = await seed(store);
        const other = await seed(store, { key: 'XY' });
        const made = await Promise.all([
            ...Array.from({ length: 30 }, () => store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id }), at(1))),
            ...Array.from({ length: 5 }, () => store.createTask(newTask({ projectId: other.project.id, statusId: other.statuses[0].id }), at(1))),
        ]);
        const numbers = made.filter((t) => t.projectId === s.project.id).map((t) => t.number).sort((x, y) => x - y);
        expect(numbers).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
        expect(made.filter((t) => t.projectId === other.project.id).map((t) => t.number).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5]);
        expect((await store.getTask({ projectId: s.project.id, number: 17 }))?.id).toBe(made.find((t) => t.projectId === s.project.id && t.number === 17)!.id);
    });

    it('a task keeps its people and labels, and is read by id or number', async () => {
        const { store } = await setup();
        const s = await seed(store);
        const label = { id: uuid(), projectId: s.project.id, name: 'bug', color: '#ff0000' };
        await store.insertLabel(label, at(0));
        const t = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[1].id, title: 'Fix', description: 'long text', assignees: ['u2', 'u1'], labels: [label.id], reporterId: 'u1', watchers: ['u1', 'u2'], priority: 'high' }), at(1));
        expect(t).toMatchObject({ number: 1, version: 1, assignees: ['u1', 'u2'], labels: [label.id], priority: 'high', deletedAt: null });
        expect(await store.getTask({ id: t.id })).toEqual(t);
        expect(await store.getTask({ projectId: s.project.id, number: 1 })).toEqual(t);
        expect(await store.getTask({ projectId: s.project.id, number: 2 })).toBeUndefined();
        expect(await store.listWatchers(t.id)).toEqual(['u1', 'u2']);
    });

    it('updates a task guarded by its version, with its people, activity and mentions, and answers the current task on a conflict', async () => {
        const { store } = await setup();
        const s = await seed(store);
        const t = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, assignees: ['u1'] }), at(1));
        const activity = [{ id: uuid(), taskId: t.id, actorId: 'u1', at: at(2), kind: 'changed' as const, field: 'title', from: 'a', to: 'b' }];
        const mention = { id: uuid(), taskId: t.id, commentId: null, userId: 'u3', byId: 'u1', at: at(2), readAt: null };
        const done = await store.updateTask(t.id, { expectedVersion: 1, set: { title: 'new', dueAt: at(50) }, assignees: ['u2'], labels: [], activity, watchers: ['u2'], mentions: [mention], now: at(2) });
        expect(done).toMatchObject({ ok: true, value: { title: 'new', version: 2, assignees: ['u2'], dueAt: at(50), updatedAt: at(2) } });
        const stale = await store.updateTask(t.id, { expectedVersion: 1, set: { title: 'late' }, activity: [], watchers: [], mentions: [], now: at(3) });
        expect(stale).toMatchObject({ ok: false, reason: 'conflict', current: { title: 'new', version: 2 } });
        expect((await store.getTask({ id: t.id }))?.title).toBe('new');
        // without an expected version (a move) the write goes through
        expect(await store.updateTask(t.id, { set: { title: 'moved' }, activity: [], watchers: [], mentions: [], now: at(4) })).toMatchObject({ ok: true, value: { version: 3 } });
        expect((await store.listActivity(t.id, paging())).items).toEqual(activity);
        expect(await store.updateTask(uuid(), { set: {}, activity: [], watchers: [], mentions: [], now: at(5) })).toEqual({ ok: false, reason: 'not_found' });
        expect((await store.myWork('mentioned', { userId: 'u3', scope: { all: true }, limit: 10, dueBefore: at(100) })).map((r) => r.task.id)).toEqual([t.id]);
    });

    describe('lists', () => {
        async function world() {
            const ts = await setup();
            const store = ts.store;
            const a = await seed(store, { key: 'AA', name: 'Alpha' }, [{ kind: 'user', subjectId: 'u1', role: 'admin' }]);
            const b = await seed(store, { key: 'BB', name: 'Beta', private: true }, [{ kind: 'group', subjectId: 'Team', role: 'member' }]);
            const bug = { id: uuid(), projectId: a.project.id, name: 'Bug', color: null };
            await store.insertLabel(bug, at(0));
            const mk = (p: typeof a, status: number, over: Record<string, unknown>) =>
                store.createTask(newTask({ projectId: p.project.id, statusId: p.statuses[status].id, ...over }), at(1));
            const t1 = await mk(a, 1, { title: 'Write docs', description: 'about the API', assignees: ['u1'], priority: 'low', createdAt: at(10), dueAt: '2026-12-25T00:00:00.000Z' });
            const t2 = await mk(a, 2, { title: 'Fix login', assignees: ['u1', 'u2'], labels: [bug.id], priority: 'urgent', createdAt: at(20), dueAt: '2026-12-26T00:00:00.000Z', reporterId: 'u2' });
            const t3 = await mk(a, 3, { title: 'Ship it', priority: 'medium', createdAt: at(30), completedAt: at(30), dueAt: '2026-12-24T00:00:00.000Z' });
            const t4 = await mk(a, 1, { title: 'Sub of docs', parentId: t1.id, createdAt: at(40), rank: 'W' });
            const t5 = await mk(b, 1, { title: 'Secret plan', createdAt: at(50), priority: 'high', assignees: ['u1'] });
            return { store, a, b, bug, t1, t2, t3, t4, t5, statements: ts.statements };
        }

        it('lists the tasks of the projects a scope sees, newest or oldest first, with paging and total', async () => {
            const { store, t1, t2, t3, t4, t5 } = await world();
            expect(ids((await store.listTasks(query())).items)).toEqual([t1.id, t2.id, t3.id, t4.id, t5.id]);
            const desc = await store.listTasks(query({ sort: { field: 'created', desc: true }, paging: paging(2, 2) }));
            expect(ids(desc.items)).toEqual([t3.id, t2.id]);
            expect(desc.total).toBe(5);
            // not a member, not private
            expect(ids((await store.listTasks(query({ scope: { userId: 'nobody', groups: [] } }))).items)).toEqual([t1.id, t2.id, t3.id, t4.id]);
            // a member by user id, and by group (case-insensitive)
            expect(ids((await store.listTasks(query({ scope: { userId: 'u9', groups: ['team'] } }))).items)).toContain(t5.id);
            expect(ids((await store.listTasks(query({ scope: { userId: 'u9', groups: ['other'] } }))).items)).not.toContain(t5.id);
        });

        it('filters by project, status (id or name), category, people, label, priority, parent', async () => {
            const { store, a, b, bug, t1, t2, t3, t4, t5 } = await world();
            const f = async (over: Partial<TaskQuery>) => ids((await store.listTasks(query(over))).items);
            expect(await f({ projectId: b.project.id })).toEqual([t5.id]);
            expect(await f({ statusId: a.statuses[1].id })).toEqual([t1.id, t4.id]);
            expect(await f({ statusName: 'to do' })).toEqual([t1.id, t4.id, t5.id]);
            expect(await f({ category: 'done' })).toEqual([t3.id]);
            expect(await f({ category: 'active' })).toEqual([t2.id]);
            expect(await f({ assigneeId: 'u1' })).toEqual([t1.id, t2.id, t5.id]);
            expect(await f({ assigneeId: 'u2' })).toEqual([t2.id]);
            expect(await f({ reporterId: 'u2' })).toEqual([t2.id]);
            expect(await f({ labelId: bug.id })).toEqual([t2.id]);
            expect(await f({ labelName: 'BUG' })).toEqual([t2.id]);
            expect(await f({ priority: 'urgent' })).toEqual([t2.id]);
            expect(await f({ parentId: t1.id })).toEqual([t4.id]);
            expect(await f({ parentId: 'none' })).toEqual([t1.id, t2.id, t3.id, t5.id]);
            expect(await f({ projectId: a.project.id, category: 'todo', assigneeId: 'u1' })).toEqual([t1.id]);
        });

        it('filters by due day: overdue (a day before today, not done), today, this week (today to today plus 6), none', async () => {
            const { store, t1, t2, t3, t4, t5 } = await world();
            const f = async (due: TaskQuery['due']) => ids((await store.listTasks(query({ due }))).items);
            // today is 26 December: t1 is due yesterday (overdue), t2 today (not overdue), t3 the day before but done
            expect(await f('overdue')).toEqual([t1.id]);
            expect(await f('today')).toEqual([t2.id]);
            expect(await f('week')).toEqual([t2.id]);
            expect(await f('none')).toEqual([t4.id, t5.id]);
            void t3;
            // the week ends 1 January (today plus 6): 2 January is not in it
            await store.updateTask(t4.id, { set: { dueAt: '2027-01-01T00:00:00.000Z' }, activity: [], watchers: [], mentions: [], now: at(2) });
            await store.updateTask(t5.id, { set: { dueAt: '2027-01-02T00:00:00.000Z' }, activity: [], watchers: [], mentions: [], now: at(2) });
            expect(await f('week')).toEqual([t2.id, t4.id]);
            expect(await f('overdue')).toEqual([t1.id]);
        });

        it('searches the title, the description and the ref, case-insensitively, and escapes wildcards', async () => {
            const { store, t1, t2 } = await world();
            const f = async (over: Partial<TaskQuery>) => ids((await store.listTasks(query(over))).items);
            expect(await f({ q: 'LOGIN' })).toEqual([t2.id]);
            expect(await f({ q: 'api' })).toEqual([t1.id]);
            expect(await f({ q: 'AA-2', qRef: { key: 'AA', number: 2 } })).toEqual([t2.id]);
            expect(await f({ q: '100%' })).toEqual([]);
            expect(await f({ q: '_' })).toEqual([]);
        });

        it('sorts by created, updated, due (no due last in both directions), priority, title and number, ties by id', async () => {
            const { store, t1, t2, t3, t4, t5 } = await world();
            const f = async (field: TaskQuery['sort']['field'], desc: boolean) => ids((await store.listTasks(query({ sort: { field, desc } }))).items);
            expect(await f('priority', true)).toEqual([t2.id, t5.id, t3.id, t1.id, t4.id]);
            expect(await f('due', false)).toEqual([t3.id, t1.id, t2.id, ...[t4.id, t5.id].sort()]);
            expect(await f('due', true)).toEqual([t2.id, t1.id, t3.id, ...[t4.id, t5.id].sort()]);
            expect(await f('title', false)).toEqual([t2.id, t5.id, t3.id, t4.id, t1.id]);
            expect(await f('number', false)).toEqual([t1.id, t2.id, t3.id, t4.id, t5.id]);
            expect(await f('number', true)).toEqual([t5.id, t4.id, t3.id, t2.id, t1.id]);
        });

        it('a task row has its subtask count and the number of its parent', async () => {
            const { store, t1, t4 } = await world();
            const rows = (await store.listTasks(query())).items;
            expect(rows.find((r) => r.id === t1.id)).toMatchObject({ subtaskCount: 1, parentNumber: null });
            expect(rows.find((r) => r.id === t4.id)).toMatchObject({ subtaskCount: 0, parentNumber: t1.number });
            expect(rows.find((r) => r.id === t1.id)).not.toHaveProperty('description');
        });

        it('does not list deleted tasks, and a deleted parent takes its subtasks with it', async () => {
            const { store, t1, t2, t3, t5, t4 } = await world();
            const gone = await store.softDeleteTask(t1.id, 1, { id: uuid(), taskId: t1.id, actorId: 'u', at: at(60), kind: 'deleted', field: null, from: null, to: null }, at(60));
            expect(gone).toMatchObject({ ok: true, value: { deletedAt: at(60), version: 2 } });
            expect(ids((await store.listTasks(query())).items)).toEqual([t2.id, t3.id, t5.id]);
            expect(await store.getTask({ id: t4.id })).toBeUndefined();
            expect(await store.softDeleteTask(t1.id, undefined, { id: uuid(), taskId: t1.id, actorId: 'u', at: at(61), kind: 'deleted', field: null, from: null, to: null }, at(61))).toEqual({ ok: false, reason: 'not_found' });
            // the cleanup removes them for good, with their rows
            expect(await store.purgeDeleted(at(59))).toBe(0);
            expect(await store.purgeDeleted(at(100))).toBe(2);
            expect(await store.listActivity(t1.id, paging())).toEqual({ items: [], total: 0 });
        });

        it('paginates in SQL: a list is a fixed number of statements whatever its size', async () => {
            if (kind !== 'sql') return;
            const { store, a, statements } = await world();
            for (let i = 0; i < 40; i++) await store.createTask(newTask({ projectId: a.project.id, statusId: a.statuses[1].id, assignees: ['u1', 'u2'], labels: [] }), at(100 + i));
            statements.length = 0;
            const one = await store.listTasks(query({ paging: paging(1, 5) }));
            const afterSmall = statements.length;
            statements.length = 0;
            const many = await store.listTasks(query({ paging: paging(1, 100) }));
            expect(one.items).toHaveLength(5);
            expect(many.items.length).toBeGreaterThan(40);
            expect(statements.length).toBe(afterSmall);
            // count, page, assignees, labels
            expect(afterSmall).toBeLessThanOrEqual(5);
            // the board is one query for the windows plus a fixed few
            statements.length = 0;
            await store.board(a.project.id, 50);
            expect(statements.length).toBeLessThanOrEqual(6);
        });
    });

    describe('the board and the columns', () => {
        it('gives the first tasks of each status by rank (ties by id) with the totals, and pages the rest', async () => {
            const { store } = await setup();
            const s = await seed(store);
            const [backlog, todo] = s.statuses;
            const made: string[] = [];
            for (let i = 0; i < 7; i++) made.push((await store.createTask(newTask({ projectId: s.project.id, statusId: todo.id, rank: String.fromCharCode(97 + (6 - i)) }), at(i))).id);
            await store.createTask(newTask({ projectId: s.project.id, statusId: backlog.id, rank: 'V' }), at(8));
            const board = await store.board(s.project.id, 3);
            expect(board.map((c) => [c.statusId, c.total, c.items.length])).toEqual([[backlog.id, 1, 1], [todo.id, 7, 3], [s.statuses[2].id, 0, 0], [s.statuses[3].id, 0, 0]]);
            // ranks g..a: by rank the last made comes first
            expect(ids(board[1].items)).toEqual([made[6], made[5], made[4]]);
            const next = await store.boardPage(s.project.id, todo.id, paging(2, 3));
            expect(ids(next.items)).toEqual([made[3], made[2], made[1]]);
            expect(next.total).toBe(7);
            expect((await store.boardPage(s.project.id, uuid(), paging())).total).toBe(0);
        });

        it('equal ranks order by id', async () => {
            const { store } = await setup();
            const s = await seed(store);
            const made = [];
            for (let i = 0; i < 4; i++) made.push((await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, rank: 'V' }), at(i))).id);
            expect(ids((await store.boardPage(s.project.id, s.statuses[0].id, paging())).items)).toEqual([...made].sort());
        });

        it('reads the neighbours of a place without the moving task, and renumbers a column', async () => {
            const { store } = await setup();
            const s = await seed(store);
            const col = s.statuses[0].id;
            const make = async (rank: string) => (await store.createTask(newTask({ projectId: s.project.id, statusId: col, rank }), at(1))).id;
            const [a, b, c] = [await make('E'), await make('K'), await make('X')];
            expect(await store.columnWindow(col, undefined, undefined, undefined)).toEqual({ last: { id: c, rank: 'X' } });
            expect(await store.columnWindow(col, undefined, b, undefined)).toEqual({ last: { id: c, rank: 'X' }, before: { anchor: { id: b, rank: 'K' }, prev: { id: a, rank: 'E' } } });
            expect(await store.columnWindow(col, undefined, a, undefined)).toMatchObject({ before: { anchor: { id: a }, prev: null } });
            expect(await store.columnWindow(col, undefined, undefined, b)).toMatchObject({ after: { anchor: { id: b }, next: { id: c } } });
            expect(await store.columnWindow(col, undefined, undefined, c)).toMatchObject({ after: { anchor: { id: c }, next: null } });
            // the moving task is not a neighbour; an anchor that is not in the column is absent
            expect(await store.columnWindow(col, c, undefined, undefined)).toEqual({ last: { id: b, rank: 'K' } });
            expect(await store.columnWindow(col, b, a, undefined)).toMatchObject({ before: { anchor: { id: a } }, last: { id: c } });
            expect(await store.columnWindow(col, a, a, uuid())).toEqual({ last: { id: c, rank: 'X' } });
            expect(await store.columnWindow(s.statuses[1].id, undefined, a, undefined)).toEqual({ last: null });
            expect(await store.lastRank(col)).toEqual({ id: c, rank: 'X' });
            expect(await store.lastRank(s.statuses[1].id)).toBeNull();
            await store.renumberColumn(col, at(9));
            const ranks = (await store.boardPage(s.project.id, col, paging())).items;
            expect(ids(ranks)).toEqual([a, b, c]);
            expect(ranks.every((r) => isRank(r.rank))).toBe(true);
            expect(ranks[0].rank < ranks[1].rank && ranks[1].rank < ranks[2].rank).toBe(true);
            // a renumbering is not a change a person made
            expect(ranks.map((r) => r.version)).toEqual([1, 1, 1]);
        });

        it('a move that asks for the renumbering does it in the same write', async () => {
            const { store } = await setup();
            const s = await seed(store);
            const col = s.statuses[0].id;
            const a = await store.createTask(newTask({ projectId: s.project.id, statusId: col, rank: 'a' }), at(1));
            const b = await store.createTask(newTask({ projectId: s.project.id, statusId: col, rank: 'a' }), at(2));
            const r = await store.updateTask(b.id, { set: { rank: 'a'.repeat(65) }, activity: [], watchers: [], mentions: [], renumberColumn: true, now: at(3) });
            expect(r.ok && r.value.rank.length).toBeLessThan(10);
            expect((await store.boardPage(s.project.id, col, paging())).items.every((t) => t.rank.length < 10)).toBe(true);
            void a;
        });
    });

    describe('workflow and labels', () => {
        it('adds, saves, reorders and deletes statuses; deleting moves the tasks after the last of the target and sets completedAt as told', async () => {
            const { store } = await setup();
            const s = await seed(store);
            const [backlog, todo, progress, done] = s.statuses;
            const extra = { id: uuid(), projectId: s.project.id, name: 'Review', category: 'active' as const, position: 4, color: '#aaaaaa' };
            await store.insertStatus(extra, at(1));
            expect((await store.listStatuses(s.project.id)).map((x) => x.name)).toEqual(['Backlog', 'To do', 'In progress', 'Done', 'Review']);
            await store.reorderStatuses(s.project.id, [backlog.id, todo.id, progress.id, extra.id, done.id], at(2));
            expect((await store.listStatuses(s.project.id)).map((x) => x.name)).toEqual(['Backlog', 'To do', 'In progress', 'Review', 'Done']);
            const t1 = await store.createTask(newTask({ projectId: s.project.id, statusId: extra.id, rank: 'c' }), at(3));
            const t2 = await store.createTask(newTask({ projectId: s.project.id, statusId: extra.id, rank: 'a' }), at(3));
            const t3 = await store.createTask(newTask({ projectId: s.project.id, statusId: done.id, rank: 'm', completedAt: at(3) }), at(3));
            expect(await store.deleteStatus(s.project.id, extra.id, done.id, 'set', at(10))).toHaveLength(2);
            expect((await store.listStatuses(s.project.id)).map((x) => [x.name, x.position])).toEqual([['Backlog', 0], ['To do', 1], ['In progress', 2], ['Done', 3]]);
            const col = (await store.boardPage(s.project.id, done.id, paging())).items;
            expect(ids(col)).toEqual([t3.id, t2.id, t1.id]);
            expect(col.map((t) => t.completedAt)).toEqual([at(3), at(10), at(10)]);
            // a category change clears or sets completedAt of the tasks it holds
            await store.updateStatus({ ...done, name: 'Closed', category: 'active' }, 'clear', at(11));
            expect((await store.boardPage(s.project.id, done.id, paging())).items.map((t) => t.completedAt)).toEqual([null, null, null]);
            expect((await store.getStatuses([done.id]))[0]).toMatchObject({ name: 'Closed', category: 'active', position: 3 });
            await store.updateStatus({ ...done, name: 'Done', category: 'done' }, 'set', at(12));
            expect((await store.boardPage(s.project.id, done.id, paging())).items.map((t) => t.completedAt)).toEqual([at(12), at(12), at(12)]);
        });

        it('keeps labels per project and unlinks a deleted label from its tasks', async () => {
            const { store } = await setup();
            const s = await seed(store);
            const l1 = { id: uuid(), projectId: s.project.id, name: 'Bug', color: null };
            const l2 = { id: uuid(), projectId: s.project.id, name: 'api', color: '#112233' };
            await store.insertLabel(l1, at(1));
            await store.insertLabel(l2, at(1));
            expect((await store.listLabels(s.project.id)).map((l) => l.name)).toEqual(['api', 'Bug']);
            await store.updateLabel({ ...l2, name: 'API', color: null }, at(2));
            expect((await store.getLabels([l2.id]))[0]).toMatchObject({ name: 'API', color: null });
            const t = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, labels: [l1.id, l2.id] }), at(3));
            await store.deleteLabel(s.project.id, l1.id);
            expect((await store.getTask({ id: t.id }))?.labels).toEqual([l2.id]);
            expect((await store.listLabels(s.project.id)).map((l) => l.id)).toEqual([l2.id]);
        });

        it('updates a project guarded by its version and replaces its members', async () => {
            const { store } = await setup();
            const s = await seed(store, {}, [{ kind: 'user', subjectId: 'u1', role: 'admin' }]);
            expect(await store.updateProject(s.project.id, 1, { name: 'New', private: true }, at(5))).toMatchObject({ ok: true, value: { name: 'New', private: true, version: 2 } });
            expect(await store.updateProject(s.project.id, 1, { name: 'Late' }, at(6))).toMatchObject({ ok: false, reason: 'conflict', current: { name: 'New' } });
            expect(await store.updateProject(s.project.id, undefined, { archivedAt: at(7) }, at(7))).toMatchObject({ ok: true, value: { archivedAt: at(7), version: 3 } });
            expect(await store.updateProject(uuid(), 1, {}, at(8))).toEqual({ ok: false, reason: 'not_found' });
            await store.replaceMembers(s.project.id, [{ projectId: s.project.id, kind: 'group', subjectId: 'Ops', role: 'viewer' }], at(9));
            expect(await store.getMembers(s.project.id)).toEqual([{ projectId: s.project.id, kind: 'group', subjectId: 'Ops', role: 'viewer' }]);
            expect((await store.getMembersOf([s.project.id, uuid()])).length).toBe(1);
        });

        it('lists projects of a scope with their counts, by archived state and text', async () => {
            const { store } = await setup();
            const a = await seed(store, { key: 'AA', name: 'Alpha' });
            const b = await seed(store, { key: 'BB', name: 'Beta', private: true });
            const c = await seed(store, { key: 'CC', name: 'Gamma', archivedAt: at(1) });
            await store.createTask(newTask({ projectId: a.project.id, statusId: a.statuses[0].id }), at(1));
            await store.createTask(newTask({ projectId: a.project.id, statusId: a.statuses[3].id }), at(1));
            const list = async (over: object) => store.listProjects({ scope: { all: true }, archived: 'false', paging: paging(), ...over });
            expect((await list({})).items.map((p) => [p.key, p.taskCount, p.openCount])).toEqual([['AA', 2, 1], ['BB', 0, 0]]);
            expect((await list({ archived: 'true' })).items.map((p) => p.key)).toEqual(['CC']);
            expect((await list({ archived: 'all' })).total).toBe(3);
            expect((await list({ scope: { userId: 'x', groups: [] } })).items.map((p) => p.key)).toEqual(['AA']);
            expect((await list({ q: 'bet' })).items.map((p) => p.key)).toEqual(['BB']);
            expect((await list({ archived: 'all', paging: paging(2, 2) })).items.map((p) => p.key)).toEqual(['CC']);
            void b;
            void c;
        });

        it('deletes a project with everything in it', async () => {
            const { store } = await setup();
            const s = await seed(store, {}, [{ kind: 'user', subjectId: 'u1', role: 'admin' }]);
            const keep = await seed(store, { key: 'KP' });
            const t = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, assignees: ['u1'], watchers: ['u1'] }), at(1));
            const kept = await store.createTask(newTask({ projectId: keep.project.id, statusId: keep.statuses[0].id }), at(1));
            await store.deleteProject(s.project.id);
            expect(await store.getProject({ id: s.project.id })).toBeUndefined();
            expect(await store.getTask({ id: t.id })).toBeUndefined();
            expect(await store.listStatuses(s.project.id)).toEqual([]);
            expect(await store.getMembers(s.project.id)).toEqual([]);
            expect(await store.getTask({ id: kept.id })).toBeDefined();
        });
    });

    describe('comments, activity, watchers, mentions', () => {
        it('keeps comments in order, soft-deletes them, and lists the activity newest first', async () => {
            const { store } = await setup();
            const s = await seed(store);
            const t = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id }), at(1));
            const mk = (n: number): { c: Parameters<TasksStore['insertComment']>[0]; a: Parameters<TasksStore['insertComment']>[1] } => {
                const id = uuid();
                return { c: { id, taskId: t.id, authorId: 'u1', body: `body ${n}`, editedAt: null, deletedAt: null, createdAt: at(10 + n), updatedAt: at(10 + n) }, a: { id: uuid(), taskId: t.id, actorId: 'u1', at: at(10 + n), kind: 'commented', field: null, from: null, to: null } };
            };
            const [c1, c2] = [mk(1), mk(2)];
            await store.insertComment(c1.c, c1.a, [], ['u1']);
            await store.insertComment(c2.c, c2.a, [{ id: uuid(), taskId: t.id, commentId: c2.c.id, userId: 'u2', byId: 'u1', at: at(12), readAt: null }], ['u1']);
            expect(ids((await store.listComments(t.id, paging())).items)).toEqual([c1.c.id, c2.c.id]);
            const edited = await store.updateComment(c1.c.id, { body: 'changed', editedAt: at(20) }, { id: uuid(), taskId: t.id, actorId: 'u1', at: at(20), kind: 'comment_edited', field: null, from: null, to: null }, [], at(20));
            expect(edited).toMatchObject({ body: 'changed', editedAt: at(20), deletedAt: null });
            const removed = await store.updateComment(c2.c.id, { deletedAt: at(21) }, { id: uuid(), taskId: t.id, actorId: 'u1', at: at(21), kind: 'comment_deleted', field: null, from: null, to: null }, [], at(21));
            expect(removed).toMatchObject({ deletedAt: at(21) });
            expect((await store.getComment(c2.c.id))?.deletedAt).toBe(at(21));
            expect(await store.getComment(uuid())).toBeUndefined();
            expect(await store.updateComment(uuid(), { body: 'x' }, c1.a, [], at(22))).toBeUndefined();
            const log = await store.listActivity(t.id, paging());
            expect(log.items.map((a) => a.kind)).toEqual(['comment_deleted', 'comment_edited', 'commented', 'commented']);
            expect(log.total).toBe(4);
            expect((await store.listActivity(t.id, paging(2, 3))).items).toHaveLength(1);
        });

        it('watchers are added once and removed; mentions are read when asked', async () => {
            const { store } = await setup();
            const s = await seed(store);
            const t = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, watchers: ['u1'] }), at(1));
            await store.addWatchers(t.id, ['u1', 'u2', 'u2'], at(2));
            expect(await store.listWatchers(t.id)).toEqual(['u1', 'u2']);
            await store.removeWatcher(t.id, 'u1');
            await store.removeWatcher(t.id, 'u7');
            expect(await store.listWatchers(t.id)).toEqual(['u2']);
            await store.updateTask(t.id, { set: {}, activity: [], watchers: [], mentions: [{ id: uuid(), taskId: t.id, commentId: null, userId: 'u2', byId: 'u1', at: at(3), readAt: null }], now: at(3) });
            const q = { userId: 'u2', scope: { all: true } as const, limit: 10, dueBefore: at(100) };
            expect((await store.myWork('mentioned', q)).map((r) => [r.task.id, r.at])).toEqual([[t.id, at(3)]]);
            expect(await store.markMentionsRead('u2', { all: true }, at(4), [t.id])).toBe(1);
            expect(await store.myWork('mentioned', q)).toEqual([]);
        });
    });

    describe('my work', () => {
        it('assigned (open, not archived), due (within the window, assigned), watching and mentioned, most urgent first, with counts', async () => {
            const { store } = await setup();
            const s = await seed(store, { key: 'AA' });
            const archived = await seed(store, { key: 'ZZ', archivedAt: at(1) });
            const priv = await seed(store, { key: 'PP', private: true });
            const mk = (p: typeof s, status: number, over: Record<string, unknown>) => store.createTask(newTask({ projectId: p.project.id, statusId: p.statuses[status].id, ...over }), at(1));
            const low = await mk(s, 1, { assignees: ['me'], priority: 'low', createdAt: at(5), dueAt: at(100), watchers: ['me'] });
            const urgent = await mk(s, 2, { assignees: ['me', 'you'], priority: 'urgent', createdAt: at(6) });
            const newer = await mk(s, 1, { assignees: ['me'], priority: 'low', createdAt: at(9) });
            await mk(s, 3, { assignees: ['me'], dueAt: at(10), completedAt: at(2) }); // done: not open work
            await mk(archived, 1, { assignees: ['me'] }); // archived project
            await mk(priv, 1, { assignees: ['me'] }); // a private project the scope does not see
            await mk(s, 1, { assignees: ['you'], watchers: ['you'] });
            const watched = await mk(s, 1, { watchers: ['me'], priority: 'high', createdAt: at(7) });
            const q = { userId: 'me', scope: { userId: 'me', groups: [] }, limit: 10, dueBefore: at(200) };
            expect((await store.myWork('assigned', q)).map((r) => r.task.id)).toEqual([urgent.id, newer.id, low.id]);
            expect((await store.myWork('due', q)).map((r) => r.task.id)).toEqual([low.id]);
            expect((await store.myWork('watching', q)).map((r) => r.task.id)).toEqual([watched.id, low.id]);
            expect((await store.myWork('assigned', { ...q, limit: 2 })).map((r) => r.task.id)).toEqual([urgent.id, newer.id]);
            expect(await store.myWorkCounts(q)).toEqual({ assigned: 3, due: 1, mentioned: 0, watching: 2 });
        });
    });
});
