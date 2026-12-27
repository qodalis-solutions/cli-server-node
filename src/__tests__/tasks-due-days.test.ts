/**
 * A due date is a calendar day (spec section 17): every input keeps only its date part, the value is `YYYY-MM-DDT00:00:00.000Z` for everyone, and
 * overdue, the due filters and My work judge it by "today" in the tasks time zone (a task due today is not overdue). Four time zones: New York
 * (west of UTC), Chisinau, UTC and Kiritimati (UTC+14).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf } from './tasks-api-helpers';

afterEach(disposeWorlds);

const PEOPLE = { ann: ['tasks:use'], bob: ['tasks:use'] };
const members = { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }] };

describe.each(['memory', 'sql'] as const)('a due date is a calendar day (%s)', (store) => {
    async function start(now: string, zone = 'UTC') {
        const clock = { now };
        const w = await startWorld({ store, users: PEOPLE, configure: (b) => b.setClock(() => new Date(clock.now)).setTimeZone(zone) });
        await makeProject(w, 'ann');
        await w.api('put', '/projects/RB/members', 'ann', members).expect(200);
        return { w, clock };
    }

    it.each([
        ['2026-12-30', '2026-12-30T00:00:00.000Z'],
        ['2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'],
        ['2026-12-30T23:15-08:00', '2026-12-30T00:00:00.000Z'],
        ['2026-12-30T00:30:00+14:00', '2026-12-30T00:00:00.000Z'],
        ['2026-12-30 08:15:30', '2026-12-30T00:00:00.000Z'],
        ['2026-12-30T23:59:59.999Z', '2026-12-30T00:00:00.000Z'],
    ])('creating, updating and bulk-changing with %s stores %s', async (input, stored) => {
        const { w } = await start('2026-12-28T10:00:00.000Z');
        const created = await makeTask(w, 'ann', 'RB', { title: 'a', dueAt: input });
        expect(created.dueAt).toBe(stored);
        const other = await makeTask(w, 'ann', 'RB', { title: 'b' });
        const put = await w.api('put', `/tasks/${other.ref}`, 'ann', { expectedVersion: other.version, dueAt: input }).expect(200);
        expect(put.body.dueAt).toBe(stored);
        const third = await makeTask(w, 'ann', 'RB', { title: 'c' });
        const bulk = await w.api('post', '/tasks/bulk', 'ann', { refs: [third.ref], set: { dueAt: input } }).expect(200);
        expect(bulk.body.results[0].task.dueAt).toBe(stored);
        // the same answer wherever it is read
        expect((await w.api('get', `/tasks/${third.ref}`, 'bob')).body.dueAt).toBe(stored);
        expect((await w.api('get', '/tasks?sort=due', 'bob')).body.items.map((t: { dueAt: string }) => t.dueAt)).toEqual([stored, stored, stored]);
    });

    it('a date that is not real, or a word, is refused by the routes; null clears; startAt after the due day is refused by day', async () => {
        const { w } = await start('2026-12-28T10:00:00.000Z');
        for (const dueAt of ['2026-02-31', '2026-12-30T24:00', 'tomorrow', '30/12/2026', 5]) {
            const res = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'x', dueAt });
            expect(res.status, String(dueAt)).toBe(400);
            expect(res.body).toMatchObject({ error: 'invalid_field', field: 'dueAt' });
        }
        expect((await w.api('post', '/tasks/bulk', 'ann', { refs: ['RB-1'], set: { dueAt: 'tomorrow' } })).body).toMatchObject({ error: 'invalid_field', field: 'set.dueAt' });
        const t = await makeTask(w, 'ann', 'RB', { title: 'x', dueAt: '2026-12-30' });
        expect((await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: t.version, dueAt: null }).expect(200)).body.dueAt).toBeNull();
        // the start of the 30th (any time of it) is not after the 30th
        const same = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'same day', startAt: '2026-12-30T18:00:00Z', dueAt: '2026-12-30' });
        expect(same.status).toBe(201);
        const after = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'after', startAt: '2026-12-31T00:00:00Z', dueAt: '2026-12-30' });
        expect(after.status).toBe(400);
        expect(after.body.field).toBe('startAt');
    });

    // The same stored day and the same instant, judged in four zones. [zone, instant, the day in that zone]
    const MOMENTS: Array<[string, string, string]> = [
        ['America/New_York', '2026-12-29T03:00:00.000Z', '2026-12-28'],
        ['America/New_York', '2026-12-29T06:00:00.000Z', '2026-12-29'],
        ['Europe/Chisinau', '2026-12-28T21:30:00.000Z', '2026-12-28'],
        ['Europe/Chisinau', '2026-12-28T22:30:00.000Z', '2026-12-29'],
        ['UTC', '2026-12-28T23:59:59.000Z', '2026-12-28'],
        ['UTC', '2026-12-29T00:00:00.000Z', '2026-12-29'],
        ['Pacific/Kiritimati', '2026-12-28T09:59:00.000Z', '2026-12-28'],
        ['Pacific/Kiritimati', '2026-12-28T10:00:00.000Z', '2026-12-29'],
    ];

    it.each(MOMENTS)('%s at %s (the day there is %s): overdue, today, this week and My work count the day of the zone, not the day in UTC', async (zone, now, today) => {
        const { w } = await start(now, zone);
        const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00.000Z`) + offset * 86_400_000).toISOString().slice(0, 10);
        const refs: Record<number, string> = {};
        for (const offset of [-1, 0, 1, 3, 4, 6, 7]) {
            refs[offset] = (await makeTask(w, 'ann', 'RB', { title: `day ${offset}`, dueAt: day(offset), assignees: ['bob'] })).ref;
        }
        const done = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'Done');
        const doneOne = await makeTask(w, 'ann', 'RB', { title: 'done and late', dueAt: day(-1), assignees: ['bob'], statusId: done });
        const refsOf = async (query: string) => ((await w.api('get', `/tasks?${query}&sort=number`, 'bob')).body.items as Array<{ ref: string }>).map((t) => t.ref);
        // a day before today and not done; a task due today is not overdue
        expect(await refsOf('due=overdue')).toEqual([refs[-1]]);
        expect(await refsOf('due=today')).toEqual([refs[0]]);
        // today up to today plus 6
        expect(await refsOf('due=week')).toEqual([refs[0], refs[1], refs[3], refs[4], refs[6]]);
        // My work's "due": today plus 3 and every overdue one (not the done task)
        const mine = (await w.api('get', '/my-work?kind=due', 'bob')).body;
        expect(mine.items.map((i: { id: string }) => i.id).sort()).toEqual([refs[-1], refs[0], refs[1], refs[3]].sort());
        expect(mine.totals.due).toBe(4);
        expect((await w.api('get', '/my-work/count', 'bob')).body.totals.due).toBe(4);
        void doneOne;
    });

    it('the day rolls over in the tasks zone: the answers of the lists follow the clock', async () => {
        const { w, clock } = await start('2026-12-29T03:00:00.000Z', 'America/New_York');
        await makeTask(w, 'ann', 'RB', { title: 'edge', dueAt: '2026-12-28', assignees: ['bob'] });
        // 22:00 on the 28th in New York: due today, not overdue (it was "overdue" for everyone west of UTC before)
        expect((await w.api('get', '/tasks?due=today', 'bob')).body.total).toBe(1);
        expect((await w.api('get', '/tasks?due=overdue', 'bob')).body.total).toBe(0);
        // 01:00 on the 29th: the same question has another answer at once (the cached answer is for the other day)
        clock.now = '2026-12-29T06:00:00.000Z';
        expect((await w.api('get', '/tasks?due=today', 'bob')).body.total).toBe(0);
        expect((await w.api('get', '/tasks?due=overdue', 'bob')).body.total).toBe(1);
    });

    it('the tasks time zone is the option, else the zone of the server', async () => {
        const { w } = await start('2026-12-28T10:00:00.000Z', 'Europe/Chisinau');
        expect(w.tasks.service.timeZone).toBe('Europe/Chisinau');
        const plain = await startWorld({ store, users: PEOPLE });
        expect(plain.tasks.service.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    });
});
