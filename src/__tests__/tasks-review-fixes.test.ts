/** Fixes from the review of the Python port that also held for this code: My work count per account, a category change bumps versions, a move into a deleted status, a private cache namespace. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { sqliteConnection, type CliSqlConnection, type CliSqlSession } from '@qodalis/cli-server-plugin-databases';
import { SqlTasksStore } from '../../plugins/tasks/sql-store';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf } from './tasks-api-helpers';
import { at, makeStore, newTask, paging, seed, uuid, type TestStore } from './tasks-test-helpers';
import { StatusGoneError } from '../../plugins/tasks/store';

afterEach(disposeWorlds);
const open: TestStore[] = [];
afterEach(() => {
    for (const s of open.splice(0)) s.close();
});

describe.each(['memory', 'sql'] as const)('review fixes (%s)', (kind) => {
    it('the My work count of an account with tasks:admin is its own: another administrator asking first does not give its numbers', async () => {
        const w = await startWorld({ store: kind, users: { ann: ['tasks:use'], boss1: ['tasks:admin'], boss2: ['tasks:admin'] } });
        await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB', { title: 'For boss1', assignees: ['boss1'] });
        expect((await w.api('get', '/my-work/count', 'boss2')).body.totals.assigned).toBe(0);
        expect((await w.api('get', '/my-work/count', 'boss1')).body.totals.assigned).toBe(1);
        expect((await w.api('get', '/my-work/count', 'boss2')).body.totals.assigned).toBe(0);
    });

    it('a change of category that is not into or out of done bumps the versions of the status tasks (spec 16) and leaves completedAt', async () => {
        const w = await startWorld({ store: kind, users: { ann: ['tasks:use'] } });
        const p = await makeProject(w, 'ann');
        const t = await makeTask(w, 'ann', 'RB', { title: 'x', statusId: statusOf(p, 'Backlog') });
        expect(t.version).toBe(1);
        await w.api('put', `/projects/RB/statuses/${statusOf(p, 'Backlog')}`, 'ann', { category: 'active' }).expect(200);
        const after = (await w.api('get', `/tasks/${t.ref}`, 'ann')).body;
        expect(after.version).toBe(2);
        expect(after.completedAt ?? null).toBeNull();
        // a rename alone does not
        await w.api('put', `/projects/RB/statuses/${statusOf(p, 'Backlog')}`, 'ann', { name: 'Ideas' }).expect(200);
        expect((await w.api('get', `/tasks/${t.ref}`, 'ann')).body.version).toBe(2);
    });

    it('a move inside a column whose status was deleted meanwhile is refused, as a move into it is', async () => {
        const ts = await makeStore(kind);
        open.push(ts);
        const s = await seed(ts.store);
        const [backlog, , , done] = s.statuses;
        const a = await ts.store.createTask(newTask({ projectId: s.project.id, statusId: backlog.id, rank: 'a' }), at(1));
        const b = await ts.store.createTask(newTask({ projectId: s.project.id, statusId: backlog.id, rank: 'b' }), at(1));
        await ts.store.deleteStatus(s.project.id, backlog.id, done.id, 'keep', at(2));
        // the service planned a same-column move (no statusId in set) from a read made before the delete
        await expect(ts.store.updateTask(a.id, { set: {}, place: { statusId: backlog.id, after: b.id }, activity: [], watchers: [], mentions: [], now: at(3), projectId: s.project.id })).rejects.toBeInstanceOf(StatusGoneError);
        void paging;
        void uuid;
    });
});

describe('the tasks cache namespace is private', () => {
    it('the Cache routes show the keys of cached lists and boards of a private project, never their values', async () => {
        const w = await startWorld({ users: { ann: ['tasks:use'], cm: ['cache:read', 'cache:manage'] } });
        await makeProject(w, 'ann', { key: 'SEC', name: 'Secret roadmap', private: true });
        await makeTask(w, 'ann', 'SEC', { title: 'Hidden launch plan' });
        await w.api('get', '/tasks?project=SEC', 'ann').expect(200);
        await w.api('get', '/projects/SEC/board', 'ann').expect(200);
        const bearer = { Authorization: `Bearer ${w.tokens.cm}` };
        const keys = (await request(w.cli.app).get('/api/v1/qcli/cache/keys').set(bearer).expect(200)).body.items as Array<{ key: string; private?: boolean }>;
        const mine = keys.filter((k) => k.key.startsWith('tasks:'));
        expect(mine.length).toBeGreaterThan(0);
        for (const k of mine) {
            expect(k.private, k.key).toBe(true);
            const entry = (await request(w.cli.app).get(`/api/v1/qcli/cache/entry?key=${encodeURIComponent(k.key)}`).set(bearer).expect(200)).body;
            expect(entry.private).toBe(true);
            expect(JSON.stringify(entry)).not.toContain('Hidden launch plan');
            expect(JSON.stringify(entry)).not.toContain('Secret roadmap');
        }
    });
});

/** A SQLite connection that runs `before` ahead of a statement and `after` once it answered: a second writer that committed in between. */
function interfering(db: Database.Database, hooks: { before?: (sql: string, run: (sql: string, params: unknown[]) => Promise<unknown>) => Promise<void>; after?: (sql: string, run: (sql: string, params: unknown[]) => Promise<unknown>) => Promise<void> }) {
    const inner = sqliteConnection(db);
    const statements: string[] = [];
    const connection: CliSqlConnection = {
        dialect: inner.dialect,
        database: inner.database,
        session: (fn) =>
            inner.session((session) => {
                const run = (sql: string, params: unknown[]) => session.query(sql, params as never);
                const wrapped: CliSqlSession = {
                    dialect: session.dialect,
                    query: async (sql, params, options) => {
                        statements.push(sql);
                        await hooks.before?.(sql, run);
                        const rows = await session.query(sql, params, options);
                        await hooks.after?.(sql, run);
                        return rows;
                    },
                    exec: (script) => session.exec(script),
                };
                return fn(wrapped);
            }),
    };
    return { connection, statements };
}

describe('SQL store races (SQLite, a second writer simulated between two statements)', () => {
    const dbs: Database.Database[] = [];
    afterEach(() => {
        for (const d of dbs.splice(0)) d.close();
    });
    async function rig(hooks: Parameters<typeof interfering>[1]) {
        const db = new Database(':memory:');
        dbs.push(db);
        const made = interfering(db, hooks);
        const store = new SqlTasksStore({ connection: made.connection });
        await store.ready();
        return { store, statements: made.statements, db };
    }

    it('a task written into a status takes the status row lock as its first statement, before any plain read', async () => {
        const r = await rig({});
        const s = await seed(r.store);
        const [backlog, todo] = s.statuses;
        const a = await r.store.createTask(newTask({ projectId: s.project.id, statusId: backlog.id, rank: 'a' }), at(1));
        r.statements.length = 0;
        const res = await r.store.updateTask(a.id, { projectId: s.project.id, set: { statusId: todo.id }, place: { statusId: todo.id }, activity: [], watchers: [], mentions: [], now: at(2) });
        expect(res.ok).toBe(true);
        expect(r.statements[0]).toMatch(/Statuses/);
        expect(r.statements.findIndex((q) => /Statuses/.test(q))).toBeLessThan(r.statements.findIndex((q) => /FROM "?QcliTasksTasks\b/.test(q)));
    });

    it('deleting a status does not overwrite a task that was moved out meanwhile, and reports only the tasks it moved', async () => {
        let armed: { status: string; task: string } | undefined;
        const r = await rig({
            after: async (sql, run) => {
                // the rows of the status were read: another writer commits the move of one of them to another status
                if (armed && /^SELECT/.test(sql) && /ORDER BY/.test(sql) && /ProjectId/.test(sql) && /FROM "?QcliTasksTasks\b/.test(sql)) {
                    const { status, task } = armed;
                    armed = undefined;
                    await run(`UPDATE "QcliTasksTasks" SET "StatusId" = ?, "Version" = "Version" + 1 WHERE "Id" = ?`, [status, task]);
                }
            },
        });
        const s = await seed(r.store);
        const [backlog, todo, , done] = s.statuses;
        const a = await r.store.createTask(newTask({ projectId: s.project.id, statusId: todo.id, rank: 'a' }), at(1));
        const b = await r.store.createTask(newTask({ projectId: s.project.id, statusId: todo.id, rank: 'b' }), at(1));
        armed = { status: backlog.id, task: a.id };
        const moved = await r.store.deleteStatus(s.project.id, todo.id, done.id, 'keep', at(5));
        expect(moved.map((m) => m.id)).toEqual([b.id]);
        expect((await r.store.getTask({ id: a.id }))?.statusId).toBe(backlog.id);
        expect((await r.store.getTask({ id: b.id }))?.statusId).toBe(done.id);
    });

    it('two writers adding the same watcher or the same assignee both succeed', async () => {
        let collide = false;
        const r = await rig({
            before: async (sql, run) => {
                const m = /^INSERT INTO "?\w*(Watchers|Assignees)"? /.exec(sql);
                if (collide && m) {
                    collide = false;
                    // the identical row, committed by the other writer a moment earlier
                    await run(`INSERT INTO "${/INSERT INTO "?(\w+)"?/.exec(sql)![1]}" ("TaskId", "UserId", "CreatedAt", "UpdatedAt") VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`, [pending.task, pending.user, 'x', 'x']);
                }
            },
        });
        const pending = { task: '', user: 'u1' };
        const s = await seed(r.store);
        const a = await r.store.createTask(newTask({ projectId: s.project.id, statusId: s.statuses[0].id, rank: 'a' }), at(1));
        pending.task = a.id;
        collide = true;
        await r.store.addWatchers(a.id, ['u1'], at(2));
        expect(await r.store.listWatchers(a.id)).toEqual(['u1']);
        collide = true;
        const res = await r.store.updateTask(a.id, { set: {}, assignees: ['u1'], activity: [], watchers: [], mentions: [], now: at(3) });
        expect(res.ok).toBe(true);
        expect((await r.store.getTask({ id: a.id }))?.assignees).toEqual(['u1']);
    });
});
