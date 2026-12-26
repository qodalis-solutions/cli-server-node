/** SQL Server column widths, LIKE escaping, indexes of a re-run migration, and unknown body fields that are ignored. */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { sqliteConnection, type CliSqlDialect, type CliSqlSession } from '@qodalis/cli-server-plugin-databases';
import { likeEscape, tasksMigrations } from '../../plugins/tasks/sql-store';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf } from './tasks-api-helpers';

afterEach(disposeWorlds);

/** A session that records the DDL it is given and finds no table or index. */
function recorder(dialect: CliSqlDialect): { db: CliSqlSession; ddl: string[] } {
    const ddl: string[] = [];
    const db: CliSqlSession = { dialect, query: async () => [], exec: async (sql: string) => void ddl.push(sql) } as unknown as CliSqlSession;
    return { db, ddl };
}

describe('SQL Server column widths', () => {
    it('sizes source and sourceRef for the UTF-16 units of their code-point limits (64 and 200)', async () => {
        const [migration] = await tasksMigrations().load();
        const { db, ddl } = recorder('mssql');
        await migration.up(db);
        const tasks = ddl.find((s) => s.startsWith('CREATE TABLE') && s.includes('QcliTasksTasks'))!;
        expect(tasks).toMatch(/\[Source\] nvarchar\((\d+)\)/);
        expect(tasks).toMatch(/\[SourceRef\] nvarchar\((\d+)\)/);
        expect(Number(/\[Source\] nvarchar\((\d+)\)/.exec(tasks)![1])).toBeGreaterThanOrEqual(128);
        expect(Number(/\[SourceRef\] nvarchar\((\d+)\)/.exec(tasks)![1])).toBeGreaterThanOrEqual(400);
    });
});

describe('LIKE escaping', () => {
    it('escapes ! % _ and [ with the escape character', () => {
        expect(likeEscape('50%_[ab]!')).toBe('50!%!_![ab]!!');
    });

    it('a query with a bracket finds the literal text', async () => {
        const w = await startWorld({ store: 'sql', users: { ann: ['tasks:use'] } });
        await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB', { title: '[ab] literal' });
        await makeTask(w, 'ann', 'RB', { title: 'a plain one' });
        const res = await w.api('get', '/tasks?project=RB&q=%5Bab%5D', 'ann').expect(200);
        expect(res.body.items.map((t: { title: string }) => t.title)).toEqual(['[ab] literal']);
    });
});

describe('indexes of a migration that runs again', () => {
    it('creates the indexes that are missing when the tables exist', async () => {
        const raw = new Database(':memory:');
        const connection = sqliteConnection(raw);
        const [migration] = await tasksMigrations().load();
        await connection.session((db) => migration.up(db));
        const names = () => (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%QcliTasks%'").all() as Array<{ name: string }>).map((r) => r.name).sort();
        const all = names();
        expect(all).toContain('UX_QcliTasksTasks_ProjectId_Number');
        raw.exec('DROP INDEX UX_QcliTasksTasks_ProjectId_Number');
        raw.exec('DROP INDEX IX_QcliTasksMentions_TaskId');
        expect(names()).not.toContain('UX_QcliTasksTasks_ProjectId_Number');
        await connection.session((db) => migration.up(db));
        expect(names()).toEqual(all);
        raw.close();
    });
});

describe.each(['memory', 'sql'] as const)('unknown body fields are ignored (%s)', (store) => {
    const world = () => startWorld({ store, users: { ann: ['tasks:use'] } });

    it('create, update, move, bulk and the project writes ignore what they do not know', async () => {
        const w = await world();
        const p = await w.api('post', '/projects', 'ann', { key: 'RB', name: 'RateBell', color: 'red', extra: { a: 1 } });
        expect(p.status).toBe(201);
        const t = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'one', whatever: true });
        expect(t.status).toBe(201);
        // a client that puts back what it read
        const back = await w.api('put', `/tasks/${t.body.ref}`, 'ann', { ...t.body, expectedVersion: t.body.version, title: 'two' });
        expect(back.status).toBe(200);
        expect(back.body.title).toBe('two');
        const moved = await w.api('post', `/tasks/${t.body.ref}/move`, 'ann', { statusId: statusOf(p.body, 'Done'), place: 1 });
        expect(moved.status).toBe(200);
        const bulk = await w.api('post', '/tasks/bulk', 'ann', { refs: [t.body.ref], note: 'x', set: { priority: 'high', mystery: 1 } });
        expect(bulk.status).toBe(200);
        expect(bulk.body.succeeded).toBe(1);
        const none = await w.api('post', '/tasks/bulk', 'ann', { refs: [t.body.ref], set: { mystery: 1 } });
        expect(none.status).toBe(400);
        expect(none.body).toMatchObject({ error: 'invalid_field', field: 'set' });
        expect((await w.api('put', '/projects/RB', 'ann', { expectedVersion: p.body.version, name: 'Renamed', nonsense: 1 })).status).toBe(200);
        expect((await w.api('post', '/projects/RB/labels', 'ann', { name: 'bug', size: 3 })).status).toBe(201);
        expect((await w.api('post', `/tasks/${t.body.ref}/comments`, 'ann', { body: 'hi', mood: 'ok' })).status).toBe(201);
    });
});
