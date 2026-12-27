/**
 * The two store calls of the second review round (spec section 17), on both stores: the claim of a reminder day (one run per day per
 * deployment, rows older than 30 days removed) and marking mentions read (only the caller's own unread rows, only on tasks they see).
 */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqlTasksStore } from '../../plugins/tasks/sql-store';
import { at, countingConnection, makeStore, newTask, seed, uuid, type TestStore } from './tasks-test-helpers';

const open: TestStore[] = [];
afterEach(() => {
    for (const s of open.splice(0)) s.close();
});

describe.each(['memory', 'sql'] as const)('the reminder runs (%s)', (kind) => {
    it('the first claim of a day wins, the second (another copy, or a second call) does not', async () => {
        const ts = await makeStore(kind);
        open.push(ts);
        expect(await ts.store.claimReminderRun('2026-12-28', at(0))).toBe(true);
        expect(await ts.store.claimReminderRun('2026-12-28', at(1))).toBe(false);
        expect(await ts.store.claimReminderRun('2026-12-29', at(2))).toBe(true);
    });

    it('two claims at once: exactly one wins', async () => {
        const ts = await makeStore(kind);
        open.push(ts);
        const got = await Promise.all(Array.from({ length: 6 }, () => ts.store.claimReminderRun('2026-12-28', at(0))));
        expect(got.filter(Boolean)).toHaveLength(1);
    });

    it('rows started before a time are removed; the others stay claimed', async () => {
        const ts = await makeStore(kind);
        open.push(ts);
        await ts.store.claimReminderRun('2026-11-01', '2026-11-01T08:00:00.000Z');
        await ts.store.claimReminderRun('2026-12-20', '2026-12-20T08:00:00.000Z');
        expect(await ts.store.pruneReminderRuns('2026-12-01T00:00:00.000Z')).toBe(1);
        expect(await ts.store.claimReminderRun('2026-11-01', at(0))).toBe(true);
        expect(await ts.store.claimReminderRun('2026-12-20', at(0))).toBe(false);
    });
});

describe('the reminder runs table (SQL)', () => {
    it('is QcliTasksReminderRuns with Day and StartedAt, created by its own migration, and a database of the first migration gets it', async () => {
        const db = new Database(':memory:');
        const store = new SqlTasksStore({ connection: countingConnection(db).connection });
        await store.ready();
        const columns = (db.prepare('PRAGMA table_info(QcliTasksReminderRuns)').all() as Array<{ name: string; pk: number }>);
        expect(columns.map((c) => c.name)).toEqual(expect.arrayContaining(['Day', 'StartedAt']));
        expect(columns.find((c) => c.name === 'Day')?.pk).toBe(1);
        // A database made by the first migration only (before this table existed) is completed on start
        db.exec('DROP TABLE QcliTasksReminderRuns');
        db.prepare("DELETE FROM QcliMigrations WHERE Id = '2'").run();
        const again = new SqlTasksStore({ connection: countingConnection(db).connection });
        await again.ready();
        expect(await again.claimReminderRun('2026-12-28', at(0))).toBe(true);
        db.close();
    });
});

describe.each(['memory', 'sql'] as const)('marking mentions read (%s)', (kind) => {
    async function world() {
        const ts = await makeStore(kind);
        open.push(ts);
        const pub = await seed(ts.store, { key: 'PU' });
        const priv = await seed(ts.store, { key: 'PR', private: true }, [{ kind: 'user', subjectId: 'ann', role: 'member' }]);
        const mention = (taskId: string, userId: string) => ({ id: uuid(), taskId, commentId: null, userId, byId: 'bob', at: at(5), readAt: null });
        const a = await ts.store.createTask(newTask({ projectId: pub.project.id, statusId: pub.statuses[0].id }), at(1));
        const b = await ts.store.createTask(newTask({ projectId: pub.project.id, statusId: pub.statuses[0].id }), at(1));
        const hidden = await ts.store.createTask(newTask({ projectId: priv.project.id, statusId: priv.statuses[0].id }), at(1));
        // mentions are written with the task; give ann two on b, one on the private task, bob one on a
        for (const [task, user] of [[b, 'ann'], [b, 'ann'], [hidden, 'ann'], [a, 'bob']] as const) {
            await ts.store.updateTask(task.id, { set: {}, activity: [], watchers: [], mentions: [mention(task.id, user)], now: at(6) });
        }
        return { ts, a, b, hidden };
    }

    it('answers the number of mention rows that changed, only the caller\'s, and a second call changes none', async () => {
        const { ts, b, a } = await world();
        const everyone = { all: true } as const;
        expect(await ts.store.markMentionsRead('ann', everyone, at(10), [b.id])).toBe(2);
        expect(await ts.store.markMentionsRead('ann', everyone, at(11), [b.id])).toBe(0);
        // bob's mention on a is untouched by ann's call
        expect(await ts.store.markMentionsRead('ann', everyone, at(12), [a.id])).toBe(0);
        expect(await ts.store.markMentionsRead('bob', everyone, at(13), [a.id])).toBe(1);
    });

    it('without task ids it marks every unread mention of the caller in the tasks the scope sees, and not the ones of tasks it does not see', async () => {
        const { ts, hidden } = await world();
        // ann is a member of the private project; a person who is not sees no mention there
        const outsider = { userId: 'zed', groups: [] };
        await ts.store.updateTask(hidden.id, { set: {}, activity: [], watchers: [], mentions: [{ id: uuid(), taskId: hidden.id, commentId: null, userId: 'zed', byId: 'bob', at: at(7), readAt: null }], now: at(7) });
        expect(await ts.store.markMentionsRead('zed', outsider, at(20))).toBe(0);
        expect(await ts.store.markMentionsRead('ann', { userId: 'ann', groups: [] }, at(21))).toBe(3);
        expect(await ts.store.markMentionsRead('ann', { userId: 'ann', groups: [] }, at(22))).toBe(0);
        // zed's row on the private task is still unread: zed saw nothing, so nothing changed
        expect(await ts.store.markMentionsRead('zed', { all: true }, at(23))).toBe(1);
    });

    it('a deleted task is not counted', async () => {
        const { ts, b } = await world();
        await ts.store.softDeleteTask(b.id, undefined, { id: uuid(), taskId: b.id, actorId: 'x', at: at(30), kind: 'deleted', field: null, from: null, to: null }, at(30));
        expect(await ts.store.markMentionsRead('ann', { all: true }, at(31))).toBe(1);
    });
});
