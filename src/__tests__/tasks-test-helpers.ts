/** Helpers of the tasks tests: the two stores, a connection that counts its statements, and small builders of records. */
import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { afterAll } from 'vitest';
import { mssqlConnection, mysqlConnection, postgresConnection, sqliteConnection, type CliSqlConnection, type CliSqlSession } from '@qodalis/cli-server-plugin-databases';
import { MemoryTasksStore } from '../../plugins/tasks/memory-store';
import { SqlTasksStore, TASKS_TABLES } from '../../plugins/tasks/sql-store';
import type { MemberRecord, ProjectRecord, StatusRecord, TaskRecord } from '../../plugins/tasks/model';
import type { NewTask, TasksStore } from '../../plugins/tasks/store';

export const T0 = Date.UTC(2026, 11, 26, 10, 0, 0);
export const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
export const paging = (page = 1, size = 20) => ({ page, size, skip: (page - 1) * size });

/** A SQLite connection that records every statement it runs. */
export function countingConnection(db: Database.Database): { connection: CliSqlConnection; statements: string[] } {
    const inner = sqliteConnection(db);
    const statements: string[] = [];
    const connection: CliSqlConnection = {
        dialect: inner.dialect,
        database: inner.database,
        session: (fn) =>
            inner.session((session) => {
                const counted: CliSqlSession = {
                    dialect: session.dialect,
                    query: (sql, params, options) => (statements.push(sql), session.query(sql, params, options)),
                    exec: (script) => session.exec(script),
                };
                return fn(counted);
            }),
    };
    return { connection, statements };
}

/** The real databases the store tests also run on, from the variables the other SQL tests use (a kind is skipped when its variable is not set). */
export const REAL_KINDS = [
    ['postgres', process.env.QCLI_TEST_POSTGRES],
    ['mysql', process.env.QCLI_TEST_MYSQL],
    ['mssql', process.env.QCLI_TEST_MSSQL],
].flatMap(([kind, url]) => (url ? [kind as 'postgres' | 'mysql' | 'mssql'] : []));

/** Every kind of store the shared suites run on: memory, SQLite and the real databases that are configured. */
export const STORE_KINDS = ['memory', 'sql', ...REAL_KINDS] as const;
export type StoreKind = (typeof STORE_KINDS)[number];
export type RealKind = (typeof REAL_KINDS)[number];

export interface RealDatabase {
    kind: RealKind;
    connection: CliSqlConnection;
    prefix: string;
    /** Opens a second connection pool on the same database (a second server copy). */
    another(): Promise<{ connection: CliSqlConnection; close(): Promise<void> }>;
    /** Empties the tasks tables (the schema stays: one per kind and test file). */
    clear(): Promise<void>;
}

const realDatabases = new Map<RealKind, Promise<RealDatabase>>();
const closers: Array<() => Promise<void>> = [];

export async function openPool(kind: RealKind): Promise<{ connection: CliSqlConnection; close(): Promise<void> }> {
    if (kind === 'postgres') {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Pool } = require('pg') as typeof import('pg');
        const pool = new Pool({ connectionString: process.env.QCLI_TEST_POSTGRES, max: 10 });
        return { connection: postgresConnection(pool as never), close: () => pool.end() };
    }
    if (kind === 'mysql') {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const mysql = require('mysql2/promise') as typeof import('mysql2/promise');
        const pool = mysql.createPool({ uri: process.env.QCLI_TEST_MYSQL, multipleStatements: true, connectionLimit: 10 });
        return { connection: mysqlConnection(pool as never), close: () => pool.end() };
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mssql = require('mssql') as typeof import('mssql');
    const pool = await new mssql.ConnectionPool(process.env.QCLI_TEST_MSSQL!).connect();
    const inner = mssqlConnection(pool as never);
    // SQL Server under emulation (a container of another architecture) drops some of the many connections a run opens (one per session): a session that
    // could not connect is opened again. A session that failed after it ran something is not repeated.
    const connection: CliSqlConnection = {
        dialect: inner.dialect,
        database: inner.database,
        async session(fn) {
            for (let attempt = 1; ; attempt++) {
                let started = false;
                try {
                    return await inner.session((s) => ((started = true), fn(s)));
                } catch (err) {
                    if (started || attempt >= 10 || !/socket hang up|ECONNRESET|ESOCKET|Failed to connect|Connection lost/i.test(String((err as Error)?.message))) throw err;
                    await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
                }
            }
        },
    };
    return { connection, close: () => pool.close() };
}

/** The real database of a kind for this test file: one schema of tables with a prefix of its own, dropped after the file. */
export function realDatabase(kind: RealKind): Promise<RealDatabase> {
    let found = realDatabases.get(kind);
    if (!found) {
        found = (async () => {
            const opened = await openPool(kind);
            closers.push(opened.close);
            const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
            const names = [...TASKS_TABLES].map((b) => `${prefix}Tasks${b}`);
            const quote = (n: string) => (kind === 'mysql' ? `\`${n}\`` : `"${n}"`);
            const everything = [...names, `${prefix}MigrationRuns`, `${prefix}Migrations`];
            const run = (sql: string) => opened.connection.session((s) => s.exec(sql));
            const dropAll = async () => {
                for (const n of everything) await run(`DROP TABLE IF EXISTS ${quote(n)}`).catch(() => undefined);
            };
            closers.unshift(dropAll);
            return {
                kind,
                connection: opened.connection,
                prefix,
                another: () => openPool(kind),
                clear: async () => {
                    const present = new Set<string>();
                    for (const n of names) {
                        const rows = await opened.connection.session((s) =>
                            s.query(kind === 'mssql' ? 'SELECT 1 AS x FROM sys.tables WHERE name = ?' : kind === 'mysql' ? 'SELECT 1 AS x FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?' : 'SELECT 1 AS x FROM pg_tables WHERE tablename = ?', [n]),
                        );
                        if (rows.length) present.add(n);
                    }
                    for (const n of present) await run(`DELETE FROM ${quote(n)}`);
                },
            } satisfies RealDatabase;
        })();
        realDatabases.set(kind, found);
    }
    return found;
}

// The tables of a real database are dropped and its pools closed when the test file that opened them is done
afterAll(async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
    realDatabases.clear();
}, 120_000);

export interface TestStore {
    store: TasksStore;
    statements: string[];
    close(): void | Promise<void>;
    /** The database of a real kind (undefined for memory and SQLite). */
    real?: RealDatabase;
}

export async function makeStore(kind: StoreKind): Promise<TestStore> {
    if (kind === 'memory') return { store: new MemoryTasksStore(), statements: [], close: () => undefined };
    if (kind !== 'sql') {
        const real = await realDatabase(kind);
        await real.clear().catch(() => undefined);
        const store = new SqlTasksStore({ connection: real.connection, tablePrefix: real.prefix });
        await store.ready();
        await real.clear();
        return { store, statements: [], close: () => undefined, real };
    }
    const db = new Database(':memory:');
    const { connection, statements } = countingConnection(db);
    const store = new SqlTasksStore({ connection });
    await store.ready();
    return { store, statements, close: () => db.close() };
}

export const uuid = (): string => randomUUID();

export function project(over: Partial<ProjectRecord> = {}): ProjectRecord {
    return { id: uuid(), key: 'RB', name: 'RateBell', description: '', private: false, archivedAt: null, nextNumber: 1, version: 1, createdAt: at(0), updatedAt: at(0), ...over };
}

export function statuses(projectId: string): StatusRecord[] {
    const list: Array<[string, StatusRecord['category']]> = [
        ['Backlog', 'todo'],
        ['To do', 'todo'],
        ['In progress', 'active'],
        ['Done', 'done'],
    ];
    return list.map(([name, category], position) => ({ id: uuid(), projectId, name, category, position, color: null }));
}

export interface Seed {
    project: ProjectRecord;
    statuses: StatusRecord[];
}

export async function seed(store: TasksStore, over: Partial<ProjectRecord> = {}, members: Array<Omit<MemberRecord, 'projectId'>> = []): Promise<Seed> {
    const p = project(over);
    const s = statuses(p.id);
    await store.createProject(p, s, members.map((m) => ({ ...m, projectId: p.id })));
    return { project: p, statuses: s };
}

let seq = 0;
export function newTask(over: Partial<NewTask> & { projectId: string; statusId: string }): NewTask {
    const id = over.id ?? uuid();
    seq++;
    return {
        id,
        title: `Task ${seq}`,
        description: '',
        priority: 'none',
        reporterId: null,
        parentId: null,
        dueAt: null,
        startAt: null,
        rank: 'V',
        completedAt: null,
        source: null,
        sourceRef: null,
        createdAt: at(seq),
        assignees: [],
        labels: [],
        activity: [],
        watchers: [],
        mentions: [],
        ...over,
    };
}

export const ids = (rows: Array<{ id: string }>): string[] => rows.map((r) => r.id);

export type { TaskRecord };
