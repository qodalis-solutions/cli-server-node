/**
 * The tasks store on the cases a database can get wrong that SQLite hides. The first suite runs on every store (memory, SQLite and, when
 * QCLI_TEST_POSTGRES / QCLI_TEST_MYSQL / QCLI_TEST_MSSQL are set, the real databases): ranks that mix upper and lower case sort by code unit
 * (a case-insensitive or locale collation would put `a` between `Z` and `z`), and link rows are inserted once however often and however
 * concurrently they are added. The second suite runs only on the real databases, on two connection pools at once (two copies of the server):
 * cards moved into one column, and a status deleted while a card is moved into or out of it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { SqlTasksStore } from '../../plugins/tasks/sql-store';
import { StatusGoneError, type TasksStore } from '../../plugins/tasks/store';
import { REAL_KINDS, STORE_KINDS, at, ids, makeStore, newTask, paging, realDatabase, seed, uuid, type RealKind, type TestStore } from './tasks-test-helpers';

const open: TestStore[] = [];
afterEach(async () => {
    for (const s of open.splice(0)) await s.close();
});

const change = (set: Record<string, unknown>, place?: { statusId: string; before?: string; after?: string }, now = at(50)) => ({ set, place, activity: [], watchers: [], mentions: [], now });

/** Ranks in the order of their code units: digits, upper case, lower case. */
const MIXED = ['0', '9', 'A', 'V', 'Z', 'ZA', 'Zz', 'a', 'a0', 'aV', 'b', 'z'];
const byCodeUnit = (list: string[]) => [...list].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));

describe.each(STORE_KINDS)('tasks store: ranks and link rows (%s)', (kind) => {
    async function setup() {
        const ts = await makeStore(kind);
        open.push(ts);
        return ts;
    }

    it('orders a column by rank in code-unit order, upper case before lower case, in the board, its pages and the windows', async () => {
        const { store } = await setup();
        const s = await seed(store);
        const col = s.statuses[0].id;
        // Made in a shuffled order, so that neither the insert order nor the id order is the rank order
        const shuffled = ['aV', 'Z', '0', 'z', 'a', 'Zz', 'V', 'b', 'A', '9', 'ZA', 'a0'];
        const made = new Map<string, string>();
        for (const rank of shuffled) made.set(rank, (await store.createTask(newTask({ projectId: s.project.id, statusId: col, rank }), at(1))).id);
        const expected = byCodeUnit(shuffled);
        expect(expected).toEqual(MIXED);
        const page = await store.boardPage(s.project.id, col, paging(1, 100));
        expect(page.items.map((t) => t.rank)).toEqual(expected);
        expect(ids(page.items)).toEqual(expected.map((r) => made.get(r)));
        // A page of the column is a slice of that order
        expect((await store.boardPage(s.project.id, col, paging(2, 5))).items.map((t) => t.rank)).toEqual(expected.slice(5, 10));
        // The board reads the same order (window function)
        const board = (await store.board(s.project.id, 100)).find((c) => c.statusId === col)!;
        expect(board.items.map((t) => t.rank)).toEqual(expected);
        expect(board.total).toBe(expected.length);
        // The last card is the greatest rank
        expect(await store.lastRank(col)).toEqual({ id: made.get('z'), rank: 'z' });
        // Neighbours: below `a` is `Zz`, not `z` or `A`; above `Z` is `ZA`, above `Zz` is `a`
        expect(await store.columnWindow(col, undefined, made.get('a'), undefined)).toMatchObject({ before: { anchor: { rank: 'a' }, prev: { rank: 'Zz' } } });
        expect(await store.columnWindow(col, undefined, undefined, made.get('Zz'))).toMatchObject({ after: { anchor: { rank: 'Zz' }, next: { rank: 'a' } } });
        expect(await store.columnWindow(col, undefined, undefined, made.get('Z'))).toMatchObject({ after: { anchor: { rank: 'Z' }, next: { rank: 'ZA' } } });
        expect(await store.columnWindow(col, undefined, made.get('A'), undefined)).toMatchObject({ before: { anchor: { rank: 'A' }, prev: { rank: '9' } } });
    });

    it('places a card between mixed-case neighbours, and appends after the greatest', async () => {
        const { store } = await setup();
        const s = await seed(store);
        const col = s.statuses[0].id;
        const made = new Map<string, string>();
        for (const rank of ['Zz', 'a', 'z']) made.set(rank, (await store.createTask(newTask({ projectId: s.project.id, statusId: col, rank }), at(1))).id);
        const x = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[1].id, rank: 'V' }), at(2));
        const moved = await store.updateTask(x.id, change({ statusId: col }, { statusId: col, before: made.get('a'), after: made.get('Zz') }));
        expect(moved.ok).toBe(true);
        const y = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[1].id, rank: 'V' }), at(3));
        expect((await store.updateTask(y.id, change({ statusId: col }, { statusId: col }))).ok).toBe(true);
        const order = (await store.boardPage(s.project.id, col, paging())).items;
        expect(ids(order)).toEqual([made.get('Zz'), x.id, made.get('a'), made.get('z'), y.id]);
        const ranks = order.map((t) => t.rank);
        expect(ranks).toEqual(byCodeUnit(ranks));
        expect(new Set(ranks).size).toBe(ranks.length);
    });

    it('a status deleted into a column whose last rank is lower case puts the moved cards after it, in code-unit order', async () => {
        const { store } = await setup();
        const s = await seed(store);
        const [from, to] = [s.statuses[0].id, s.statuses[1].id];
        for (const rank of ['Zz', 'z']) await store.createTask(newTask({ projectId: s.project.id, statusId: to, rank }), at(1));
        const moving: string[] = [];
        for (const rank of ['B', 'a', 'c']) moving.push((await store.createTask(newTask({ projectId: s.project.id, statusId: from, rank }), at(2))).id);
        const moved = await store.deleteStatus(s.project.id, from, to, 'keep', at(3));
        expect(moved.map((m) => m.id)).toEqual([moving[0], moving[1], moving[2]]);
        const column = (await store.boardPage(s.project.id, to, paging())).items;
        expect(column).toHaveLength(5);
        expect(column.slice(2).map((t) => t.id)).toEqual(moving);
        const ranks = column.map((t) => t.rank);
        expect(ranks).toEqual(byCodeUnit(ranks));
        expect(new Set(ranks).size).toBe(5);
    });

    it('watchers, assignees and labels are inserted once: repeated, duplicated and concurrent adds all succeed and leave one row', async () => {
        const { store } = await setup();
        const s = await seed(store);
        const col = s.statuses[0].id;
        const label = { id: uuid(), projectId: s.project.id, name: 'bug', color: null };
        await store.insertLabel(label, at(1));
        const t = await store.createTask(newTask({ projectId: s.project.id, statusId: col, assignees: ['u1', 'u1', 'u2'], labels: [label.id, label.id], watchers: ['w1', 'w1'] }), at(2));
        expect([...new Set(t.assignees)].sort()).toEqual(['u1', 'u2']);
        expect([...new Set(t.labels)]).toEqual([label.id]);
        expect(await store.listWatchers(t.id)).toEqual(['w1']);
        await store.addWatchers(t.id, ['w1', 'w2', 'w2'], at(3));
        await store.addWatchers(t.id, ['w2'], at(4));
        expect(await store.listWatchers(t.id)).toEqual(['w1', 'w2']);
        // The same lists written again (an update that changes nothing in them) keep one row each
        expect((await store.updateTask(t.id, { ...change({ title: 'again' }), assignees: ['u2', 'u1', 'u1'], labels: [label.id] })).ok).toBe(true);
        const read = (await store.getTask({ id: t.id }))!;
        expect([...new Set(read.assignees)].sort()).toEqual(['u1', 'u2']);
        expect([...new Set(read.labels)]).toEqual([label.id]);
        if (kind !== 'memory') expect(read.assignees).toHaveLength(2);
        // Twelve adds of the same watchers at once
        await Promise.all(Array.from({ length: 12 }, (_, i) => store.addWatchers(t.id, ['w3', i % 2 ? 'w4' : 'w3'], at(5))));
        expect(await store.listWatchers(t.id)).toEqual(['w1', 'w2', 'w3', 'w4']);
    });

    it('the reminder of a day is claimed by exactly one of several callers at once', async () => {
        const { store } = await setup();
        const results = await Promise.all(Array.from({ length: 8 }, () => store.claimReminderRun('2026-12-26', at(1))));
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await store.claimReminderRun('2026-12-26', at(2))).toBe(false);
        expect(await store.claimReminderRun('2026-12-27', at(2))).toBe(true);
    });

    it('the tasks of a run are those whose sourceRef is the run id or starts with `<runId>:`; a run id that begins another is not it, and LIKE wildcards in an id are literal', async () => {
        const { store } = await setup();
        const s = await seed(store);
        const make = (sourceRef: string, n: number) => store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, source: 'flows', sourceRef }), at(n));
        // `ab` is a prefix of `abc`; `a_b` and `a%b` would match `aXb` and `aXXb` as LIKE patterns; `[a]` is a MSSQL character class
        const refs = ['ab:n1:1', 'ab:n2:1', 'ab', 'abc:n1:1', 'abc:n1:2', 'abc', 'aXb:n1:1', 'aXXb:n1:1', 'a_b:n1:1', 'a%b:n1:1', 'a!b:n1:1', 'a:n1:1', '[a]:n1:1'];
        for (const [i, r] of refs.entries()) await make(r, i + 1);
        const count = (runId: string) => store.countFlowTasks({ runId });
        expect(await count('ab')).toBe(3);
        expect(await count('abc')).toBe(3);
        expect(await count('a')).toBe(1);
        expect(await count('a_b')).toBe(1);
        expect(await count('a%b')).toBe(1);
        expect(await count('a!b')).toBe(1);
        expect(await count('[a]')).toBe(1);
        expect(await count('a%')).toBe(0);
        expect(await count('nothing')).toBe(0);
    });

    it('one task key is counted exactly: visit 1 of a step is not visit 10', async () => {
        const { store } = await setup();
        const s = await seed(store);
        // a loop reached visit 10 (and 11): the keys `r:n:1`, `r:n:10`, `r:n:11` all begin with `r:n:1`
        for (const [i, v] of [10, 11, 100].entries()) await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, source: 'flows', sourceRef: `r:n:${v}` }), at(i + 1));
        expect(await store.countFlowTasks({ sourceRef: 'r:n:1' })).toBe(0);
        await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, source: 'flows', sourceRef: 'r:n:1' }), at(9));
        expect(await store.countFlowTasks({ sourceRef: 'r:n:1' })).toBe(1);
        expect(await store.countFlowTasks({ sourceRef: 'r:n:10' })).toBe(1);
        // the create of visit 1 is its own task, not an `existed` answer for visit 10
        const again = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, source: 'flows', sourceRef: 'r:n:1', dedupe: true }), at(10));
        // without `dedupe` (a command or a tool of the run) the same ref makes another task
        const plain = await store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, source: 'flows', sourceRef: 'r:n:1' }), at(11));
        expect('existed' in plain).toBe(false);
        expect('existed' in again && again.existed).toBe(true);
        expect(await store.countFlowTasks({ runId: 'r' })).toBe(5);
    });

    it('a project key is compared exactly: `rb` is not `RB`', async () => {
        const { store } = await setup();
        const s = await seed(store, { key: 'RB' });
        expect(await store.getProject({ key: 'RB' })).toMatchObject({ id: s.project.id });
        expect(await store.getProject({ key: 'rb' })).toBeUndefined();
        expect(await store.getProject({ key: 'Rb' })).toBeUndefined();
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// Two copies of the server on one real database

if (!REAL_KINDS.length) describe.skip('tasks store: two copies on one real database (set QCLI_TEST_POSTGRES, QCLI_TEST_MYSQL or QCLI_TEST_MSSQL)', () => it('needs a database', () => undefined));

describe.each(REAL_KINDS)('tasks store: two copies of the server on one database (%s)', (kind: RealKind) => {
    const pools: Array<{ close(): Promise<void> }> = [];
    afterEach(async () => {
        for (const p of pools.splice(0)) await p.close().catch(() => undefined);
    });

    /** Two stores on two connection pools over the same tables. */
    async function twoCopies(): Promise<{ a: TasksStore; b: TasksStore }> {
        const made = await makeStore(kind);
        const real = made.real!;
        const other = await real.another();
        pools.push(other);
        const b = new SqlTasksStore({ connection: other.connection, tablePrefix: real.prefix });
        await b.ready();
        return { a: made.store, b };
    }

    const assertColumn = async (store: TasksStore, projectId: string, statusId: string, expectedCount?: number) => {
        const items = (await store.boardPage(projectId, statusId, paging(1, 500))).items;
        if (expectedCount !== undefined) expect(items).toHaveLength(expectedCount);
        const ranks = items.map((t) => t.rank);
        expect(new Set(ranks).size, `ranks are unique: ${ranks.join(',')}`).toBe(ranks.length);
        expect(ranks, 'ranks are in code-unit order').toEqual(byCodeUnit(ranks));
        return items;
    };

    it('cards moved into one column from two copies at once all land, with unique ranks in order, and no write answers a deadlock', async () => {
        const { a, b } = await twoCopies();
        const s = await seed(a);
        const [backlog, todo] = [s.statuses[0].id, s.statuses[1].id];
        const anchors: string[] = [];
        for (const rank of ['G', 'a', 'z']) anchors.push((await a.createTask(newTask({ projectId: s.project.id, statusId: todo, rank }), at(1))).id);
        const cards: string[] = [];
        for (let i = 0; i < 24; i++) cards.push((await a.createTask(newTask({ projectId: s.project.id, statusId: backlog }), at(2))).id);
        // Even cards from copy A, odd cards from copy B: some to the end, some always right before the same anchor, some after another
        const moves = cards.map((id, i) => {
            const store = i % 2 ? b : a;
            const place = i % 3 === 0 ? { statusId: todo } : i % 3 === 1 ? { statusId: todo, before: anchors[1] } : { statusId: todo, after: anchors[0] };
            return store.updateTask(id, { ...change({ statusId: todo }, place), projectId: s.project.id });
        });
        const results = await Promise.all(moves);
        for (const r of results) expect(r.ok).toBe(true);
        const column = await assertColumn(a, s.project.id, todo, 3 + 24);
        expect(new Set(ids(column))).toEqual(new Set([...anchors, ...cards]));
        // The anchors keep their order, and nothing was lost from the backlog
        const at3 = column.map((t) => t.id).filter((id) => anchors.includes(id));
        expect(at3).toEqual(anchors);
        expect((await a.boardPage(s.project.id, backlog, paging())).total).toBe(0);
        // A card moved once has version 2: no move was applied twice or lost
        for (const t of column.filter((c) => cards.includes(c.id))) expect(t.version).toBe(2);
    });

    it('creates from two copies at once number the tasks 1..n without gaps and put every card at the end of its column in order', async () => {
        const { a, b } = await twoCopies();
        const s = await seed(a);
        const col = s.statuses[0].id;
        const made = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? b : a).createTask(newTask({ projectId: s.project.id, statusId: col, rank: undefined }), at(i))));
        expect(made.map((t) => t.number).sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        await assertColumn(a, s.project.id, col, 20);
    });

    it('a status deleted from one copy while a card is moved into it from the other: the card ends in the target or stays out, never in the deleted status', async () => {
        const { a, b } = await twoCopies();
        const s = await seed(a);
        const backlog = s.statuses[0].id;
        const target = s.statuses[1].id;
        for (const rank of ['Zz', 'a']) await a.createTask(newTask({ projectId: s.project.id, statusId: target, rank }), at(1));
        let deletedFirst = 0;
        let movedFirst = 0;
        for (let round = 0; round < 12; round++) {
            const doomed = { id: uuid(), projectId: s.project.id, name: `Doomed ${round}`, category: 'active' as const, position: 9, color: null };
            await a.insertStatus(doomed, at(2));
            const inside = await a.createTask(newTask({ projectId: s.project.id, statusId: doomed.id, rank: 'm' }), at(2));
            const card = await a.createTask(newTask({ projectId: s.project.id, statusId: backlog }), at(2));
            const [deleted, move] = await Promise.allSettled([
                (round % 2 ? a : b).deleteStatus(s.project.id, doomed.id, target, 'keep', at(3)),
                (round % 2 ? b : a).updateTask(card.id, { ...change({ statusId: doomed.id }, { statusId: doomed.id }), projectId: s.project.id }),
            ]);
            expect(deleted.status, deleted.status === 'rejected' ? String((deleted as PromiseRejectedResult).reason) : '').toBe('fulfilled');
            const statusIds = new Set((await a.listStatuses(s.project.id)).map((x) => x.id));
            expect(statusIds.has(doomed.id)).toBe(false);
            const now = (await a.getTask({ id: card.id }))!;
            const innerNow = (await a.getTask({ id: inside.id }))!;
            expect(statusIds.has(now.statusId), 'the card is in a status that exists').toBe(true);
            expect(statusIds.has(innerNow.statusId), 'the card of the deleted status is in a status that exists').toBe(true);
            expect(innerNow.statusId).toBe(target);
            if (move.status === 'fulfilled') {
                expect((move.value as { ok: boolean }).ok).toBe(true);
                // The move came first: the delete then moved the card with the others (version 1, moved into the status 2, out of it 3)
                expect(now.statusId).toBe(target);
                expect(now.version).toBe(3);
                expect((deleted as PromiseFulfilledResult<unknown[]>).value.map((m) => (m as { id: string }).id)).toContain(card.id);
                movedFirst++;
            } else {
                // The delete came first: the move was refused as a gone status and the card stayed where it was
                expect((move as PromiseRejectedResult).reason).toBeInstanceOf(StatusGoneError);
                expect(now.statusId).toBe(backlog);
                expect(now.version).toBe(1);
                expect((deleted as PromiseFulfilledResult<unknown[]>).value.map((m) => (m as { id: string }).id)).not.toContain(card.id);
                deletedFirst++;
            }
            // Positions of the statuses stay gapless and the target column has unique ranks in order
            expect((await a.listStatuses(s.project.id)).map((x) => x.position)).toEqual(Array.from({ length: statusIds.size }, (_, i) => i));
            await assertColumn(a, s.project.id, target);
            // The next rounds start from a clean backlog and target
            await a.softDeleteTask(card.id, undefined, { id: uuid(), taskId: card.id, actorId: 'u', at: at(4), kind: 'deleted', field: null, from: null, to: null }, at(4));
            await a.softDeleteTask(inside.id, undefined, { id: uuid(), taskId: inside.id, actorId: 'u', at: at(4), kind: 'deleted', field: null, from: null, to: null }, at(4));
        }
        // Both orders happen or at least one of them did; the invariants held either way
        expect(movedFirst + deletedFirst).toBe(12);
    });

    it('a card moved out of a status that is deleted at the same time ends in the status it was moved to', async () => {
        const { a, b } = await twoCopies();
        const s = await seed(a);
        const target = s.statuses[1].id;
        const destination = s.statuses[2].id;
        for (let round = 0; round < 12; round++) {
            const doomed = { id: uuid(), projectId: s.project.id, name: `Doomed ${round}`, category: 'active' as const, position: 9, color: null };
            await a.insertStatus(doomed, at(2));
            const card = await a.createTask(newTask({ projectId: s.project.id, statusId: doomed.id }), at(2));
            const other = await a.createTask(newTask({ projectId: s.project.id, statusId: doomed.id }), at(2));
            const [deleted, move] = await Promise.allSettled([
                (round % 2 ? a : b).deleteStatus(s.project.id, doomed.id, target, 'keep', at(3)),
                (round % 2 ? b : a).updateTask(card.id, { ...change({ statusId: destination }, { statusId: destination }), projectId: s.project.id }),
            ]);
            expect(deleted.status, deleted.status === 'rejected' ? String((deleted as PromiseRejectedResult).reason) : '').toBe('fulfilled');
            expect(move.status, move.status === 'rejected' ? String((move as PromiseRejectedResult).reason) : '').toBe('fulfilled');
            expect((move as PromiseFulfilledResult<{ ok: boolean }>).value.ok).toBe(true);
            const now = (await a.getTask({ id: card.id }))!;
            // No lost update: the card is where the move put it, whichever came first (its version 2 when the move came first, 3 when the delete did)
            expect(now.statusId).toBe(destination);
            expect([2, 3]).toContain(now.version);
            expect((await a.getTask({ id: other.id }))!.statusId).toBe(target);
            await assertColumn(a, s.project.id, destination, round + 1);
            await a.softDeleteTask(other.id, undefined, { id: uuid(), taskId: other.id, actorId: 'u', at: at(4), kind: 'deleted', field: null, from: null, to: null }, at(4));
        }
    });

    it('moves of one column from both copies and a renumbering of it at once leave unique ranks in order', async () => {
        const { a, b } = await twoCopies();
        const s = await seed(a);
        const col = s.statuses[0].id;
        const first = (await a.createTask(newTask({ projectId: s.project.id, statusId: col, rank: 'V' }), at(1))).id;
        const second = (await a.createTask(newTask({ projectId: s.project.id, statusId: col, rank: 'W' }), at(1))).id;
        const cards: string[] = [];
        for (let i = 0; i < 10; i++) cards.push((await a.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[1].id }), at(2))).id);
        // Every card goes right before the same neighbour: ranks deepen (and tie), and the renumberings in between must not corrupt them
        const work: Array<Promise<unknown>> = cards.map((id, i) => (i % 2 ? b : a).updateTask(id, { ...change({ statusId: col }, { statusId: col, before: second }), projectId: s.project.id }));
        work.push(a.renumberColumn(col, at(60)), b.renumberColumn(col, at(60)));
        await Promise.all(work);
        const column = await assertColumn(a, s.project.id, col, 12);
        expect(column[0].id).toBe(first);
        expect(column[column.length - 1].id).toBe(second);
    });
});
