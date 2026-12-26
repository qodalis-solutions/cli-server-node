/** Helpers of the tasks tests: the two stores, a connection that counts its statements, and small builders of records. */
import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { sqliteConnection, type CliSqlConnection, type CliSqlSession } from '@qodalis/cli-server-plugin-databases';
import { MemoryTasksStore } from '../../plugins/tasks/memory-store';
import { SqlTasksStore } from '../../plugins/tasks/sql-store';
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

export interface TestStore {
    store: TasksStore;
    statements: string[];
    close(): void;
}

export async function makeStore(kind: 'memory' | 'sql'): Promise<TestStore> {
    if (kind === 'memory') return { store: new MemoryTasksStore(), statements: [], close: () => undefined };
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
