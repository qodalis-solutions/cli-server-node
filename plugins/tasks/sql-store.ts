import { qcliTableName, type CliTableNameOptions, type PageRequest } from '@qodalis/cli-server-abstractions';
import {
    CliMigrationRunner,
    codeSource,
    isUniqueViolation,
    quoteIdent,
    quoteTable,
    tableExists,
    type CliMigrationSource,
    type CliSqlConnection,
    type CliSqlDialect,
    type CliSqlSession,
} from '@qodalis/cli-server-plugin-databases';
import type {
    ActivityRecord,
    Anchor,
    CommentRecord,
    LabelRecord,
    MemberRecord,
    MentionRecord,
    MoveWindow,
    Priority,
    ProjectRecord,
    StatusRecord,
    TaskRecord,
} from './model';
import { looseName, planPlacementAsync } from './model';
import { rankAfter, spreadRanks } from './ranks';
import {
    KeyTakenError,
    StatusGoneError,
    type MovedTask,
    type AccessScope,
    type BoardColumn,
    type CompletedEffect,
    type MyWorkKind,
    type MyWorkQuery,
    type MyWorkRow,
    type CreatedTask,
    type NewTask,
    type Page,
    type ProjectListQuery,
    type ProjectRow,
    type TaskChange,
    type TaskQuery,
    type TaskRow,
    type TasksStore,
    type Updated,
} from './store';

/** The migration source of the tasks tables (`qcli-tasks`). */
export const TASKS_MIGRATION_SOURCE = 'qcli-tasks';

/** Base names of the tables; the full name is the prefix (default `Qcli`) + `Tasks` + this: `QcliTasksProjects`, ... */
export const TASKS_TABLES = ['Projects', 'Members', 'Statuses', 'Labels', 'Tasks', 'Assignees', 'TaskLabels', 'Comments', 'Activity', 'Watchers', 'Mentions', 'ReminderRuns'] as const;
type TableBase = (typeof TASKS_TABLES)[number];

export interface TasksTableOptions extends Pick<CliTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

interface Types {
    key: string;
    short: string;
    name: string;
    title: string;
    long: string;
    time: string;
    int: string;
    /** `Tasks.Source` and `Tasks.SourceRef`: limits of 64 and 200 code points; SQL Server counts UTF-16 units, so twice as wide there. */
    source: string;
    sourceRef: string;
    /** Compared and sorted by code unit in every database (a ranks' order is ASCII order). */
    rank: string;
}

const TYPES: Record<CliSqlDialect, Types> = {
    postgres: { key: 'varchar(64)', short: 'varchar(64)', name: 'varchar(200)', source: 'varchar(64)', sourceRef: 'varchar(200)', title: 'varchar(1200)', long: 'text', time: 'varchar(30)', int: 'integer', rank: 'varchar(100) COLLATE "C"' },
    mysql: { key: 'varchar(64)', short: 'varchar(64)', name: 'varchar(200)', source: 'varchar(64)', sourceRef: 'varchar(200)', title: 'varchar(1200)', long: 'longtext', time: 'varchar(30)', int: 'int', rank: 'varchar(100) CHARACTER SET ascii COLLATE ascii_bin' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(64)', name: 'nvarchar(200)', source: 'nvarchar(128)', sourceRef: 'nvarchar(400)', title: 'nvarchar(1200)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int', rank: 'varchar(100) COLLATE Latin1_General_BIN2' },
    sqlite: { key: 'TEXT', short: 'TEXT', name: 'TEXT', source: 'TEXT', sourceRef: 'TEXT', title: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER', rank: 'TEXT' },
};

function tableNames(options: TasksTableOptions): Record<TableBase, string> {
    return Object.fromEntries(TASKS_TABLES.map((base) => [base, qcliTableName(`Tasks${base}`, options)])) as Record<TableBase, string>;
}

interface TableIndex {
    base: TableBase;
    name: string;
    sql: string;
}

/** True when the table has an index of this name. */
async function indexExists(db: CliSqlSession, table: string, index: string, schema?: string): Promise<boolean> {
    switch (db.dialect) {
        case 'postgres':
            return (await db.query('SELECT 1 FROM pg_indexes WHERE indexname = ? AND tablename = ? AND schemaname = COALESCE(?, current_schema())', [index, table, schema ?? null])).length > 0;
        case 'mysql':
            return (await db.query('SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?', [table, index])).length > 0;
        case 'mssql':
            return (
                (await db.query(
                    'SELECT 1 AS x FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE i.name = ? AND t.name = ? AND s.name = COALESCE(?, SCHEMA_NAME())',
                    [index, table, schema ?? null],
                )).length > 0
            );
        case 'sqlite':
            return (await db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = ?", [index, table])).length > 0;
    }
}

/** What the migrations share: the column types of the dialect, and a `create` that makes a table and its indexes one by one (a run that stopped halfway is completed by the next). */
function tableKit(db: CliSqlSession, names: Record<TableBase, string>, schema: string | undefined) {
    const d = db.dialect;
    const t = TYPES[d];
    const q = (name: string) => quoteIdent(d, name);
    const qt = (base: TableBase) => quoteTable(d, names[base], schema);
    const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
    const stamps = [col('CreatedAt', t.time), col('UpdatedAt', t.time)];
    const index = (base: TableBase, name: string, columns: string[], unique = false): TableIndex => ({
        base,
        name: `${unique ? 'UX' : 'IX'}_${names[base]}_${name}`,
        sql: `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${q(`${unique ? 'UX' : 'IX'}_${names[base]}_${name}`)} ON ${qt(base)} (${columns.map(q).join(', ')})`,
    });
    const create = async (base: TableBase, columns: string[], primaryKey: string[], indexes: TableIndex[] = []) => {
        const table = names[base];
        if (!(await tableExists(db, table, schema))) {
            await db.exec(`CREATE TABLE ${qt(base)} (${[...columns, ...stamps, `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${primaryKey.map(q).join(', ')})`].join(', ')})`);
        }
        for (const idx of indexes) if (!(await indexExists(db, table, idx.name, schema))) await db.exec(idx.sql);
    };
    return { t, col, index, create };
}

/** The tasks tables as migrations (source `qcli-tasks`: `1` the tables of projects and tasks, `2` the reminder runs, `3` source references of tasks and comments and memberships by subject). */
export function tasksMigrations(options: TasksTableOptions = {}): CliMigrationSource {
    const names = tableNames(options);
    const schema = options.schema;
    const dropTables = (bases: readonly TableBase[]) => async (db: CliSqlSession) => {
        for (const base of [...bases].reverse()) {
            if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names[base], schema)}`);
        }
    };
    return codeSource(TASKS_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'tasks tables',
            up: async (db) => {
                const { t, col, index, create } = tableKit(db, names, schema);
                await create(
                    'Projects',
                    [col('Id', t.key), col('Key', t.short), col('Name', t.name), col('Description', t.long), col('Private', t.int), col('ArchivedAt', t.time, true), col('NextNumber', t.int), col('Version', t.int)],
                    ['Id'],
                    [index('Projects', 'Key', ['Key'], true)],
                );
                await create('Members', [col('ProjectId', t.key), col('Kind', t.short), col('SubjectId', t.name), col('Role', t.short)], ['ProjectId', 'Kind', 'SubjectId']);
                await create(
                    'Statuses',
                    [col('Id', t.key), col('ProjectId', t.key), col('Name', t.name), col('Category', t.short), col('Position', t.int), col('Color', t.short, true)],
                    ['Id'],
                    [index('Statuses', 'ProjectId_Position', ['ProjectId', 'Position'])],
                );
                await create(
                    'Labels',
                    [col('Id', t.key), col('ProjectId', t.key), col('Name', t.name), col('Color', t.short, true)],
                    ['Id'],
                    [index('Labels', 'ProjectId_Name', ['ProjectId', 'Name'], true)],
                );
                await create(
                    'Tasks',
                    [
                        col('Id', t.key), col('ProjectId', t.key), col('Number', t.int), col('Title', t.title), col('Description', t.long), col('StatusId', t.key), col('Priority', t.short), col('ReporterId', t.key, true),
                        col('ParentId', t.key, true), col('DueAt', t.time, true), col('StartAt', t.time, true), col('Rank', t.rank), col('CompletedAt', t.time, true), col('Version', t.int), col('Source', t.source, true),
                        col('SourceRef', t.sourceRef, true), col('DeletedAt', t.time, true),
                    ],
                    ['Id'],
                    [
                        index('Tasks', 'ProjectId_Number', ['ProjectId', 'Number'], true),
                        index('Tasks', 'StatusId_Rank', ['StatusId', 'Rank']),
                        index('Tasks', 'ProjectId_StatusId', ['ProjectId', 'StatusId']),
                        index('Tasks', 'ParentId', ['ParentId']),
                        index('Tasks', 'DeletedAt', ['DeletedAt']),
                        index('Tasks', 'ReporterId', ['ReporterId']),
                        index('Tasks', 'DueAt', ['DueAt']),
                    ],
                );
                await create('Assignees', [col('TaskId', t.key), col('UserId', t.key)], ['TaskId', 'UserId'], [index('Assignees', 'UserId', ['UserId'])]);
                await create('TaskLabels', [col('TaskId', t.key), col('LabelId', t.key)], ['TaskId', 'LabelId'], [index('TaskLabels', 'LabelId', ['LabelId'])]);
                await create(
                    'Comments',
                    [col('Id', t.key), col('TaskId', t.key), col('AuthorId', t.key), col('Body', t.long), col('EditedAt', t.time, true), col('DeletedAt', t.time, true)],
                    ['Id'],
                    [index('Comments', 'TaskId_CreatedAt', ['TaskId', 'CreatedAt'])],
                );
                await create(
                    'Activity',
                    [col('Id', t.key), col('TaskId', t.key), col('ActorId', t.key), col('At', t.time), col('Kind', t.short), col('Field', t.short, true), col('From', t.long, true), col('To', t.long, true)],
                    ['Id'],
                    [index('Activity', 'TaskId_At', ['TaskId', 'At'])],
                );
                await create('Watchers', [col('TaskId', t.key), col('UserId', t.key)], ['TaskId', 'UserId'], [index('Watchers', 'UserId', ['UserId'])]);
                await create(
                    'Mentions',
                    [col('Id', t.key), col('TaskId', t.key), col('CommentId', t.key, true), col('UserId', t.key), col('ById', t.key), col('At', t.time), col('ReadAt', t.time, true)],
                    ['Id'],
                    [index('Mentions', 'UserId_ReadAt', ['UserId', 'ReadAt']), index('Mentions', 'TaskId', ['TaskId'])],
                );
            },
            down: dropTables(TASKS_TABLES.filter((base) => base !== 'ReminderRuns')),
        },
        {
            // One row per day the daily reminders ran (spec section 17): the copy of the server whose insert succeeds sends them
            id: '2',
            name: 'reminder runs',
            up: async (db) => {
                const { t, col, create } = tableKit(db, names, schema);
                await create('ReminderRuns', [col('Day', t.short), col('StartedAt', t.time)], ['Day']);
            },
            down: dropTables(['ReminderRuns']),
        },
        {
            // Flows and tasks together (spec section 19.1): a task a step of a flow made is found again by `(Source, SourceRef)` so a retried step makes it once;
            // the comment of a step carries the same key; the memberships of a flow are read by subject (a flow's projects)
            id: '3',
            name: 'flow steps: source references and memberships by subject',
            up: async (db) => {
                const d = db.dialect;
                const { t, index } = tableKit(db, names, schema);
                // SQL Server has no COLUMN keyword in ADD
                await db.exec(`ALTER TABLE ${quoteTable(d, names.Comments, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, 'SourceRef')} ${t.sourceRef} NULL`);
                for (const idx of [index('Tasks', 'Source_SourceRef', ['Source', 'SourceRef']), index('Comments', 'TaskId_SourceRef', ['TaskId', 'SourceRef']), index('Members', 'Kind_SubjectId', ['Kind', 'SubjectId'])]) {
                    if (!(await indexExists(db, names[idx.base], idx.name, schema))) await db.exec(idx.sql);
                }
            },
            down: async (db) => {
                const d = db.dialect;
                const drop = async (base: TableBase, name: string) => {
                    const idx = `IX_${names[base]}_${name}`;
                    if (await indexExists(db, names[base], idx, schema)) await db.exec(d === 'mysql' || d === 'mssql' ? `DROP INDEX ${quoteIdent(d, idx)} ON ${quoteTable(d, names[base], schema)}` : `DROP INDEX ${quoteIdent(d, idx)}`);
                };
                await drop('Tasks', 'Source_SourceRef');
                await drop('Comments', 'TaskId_SourceRef');
                await drop('Members', 'Kind_SubjectId');
                await db.exec(`ALTER TABLE ${quoteTable(d, names.Comments, schema)} DROP COLUMN ${quoteIdent(d, 'SourceRef')}`);
            },
        },
    ]);
}

/** How often a transaction that a database ended as the victim of a deadlock is run. */
const DEADLOCK_ATTEMPTS = 6;

/**
 * True for the error of a transaction that the database rolled back to resolve a deadlock or a serialization failure: PostgreSQL `40P01` / `40001`,
 * MySQL `ER_LOCK_DEADLOCK` (1213), SQL Server 1205 ("was deadlocked ... chosen as the deadlock victim"). A MySQL lock wait timeout (1205 there) is not one.
 */
export function isDeadlock(err: unknown): boolean {
    const e = err as { code?: unknown; errno?: unknown; number?: unknown; originalError?: { number?: unknown; info?: { number?: unknown } }; message?: unknown } | null;
    if (!e || typeof e !== 'object') return false;
    if (e.code === '40P01' || e.code === '40001' || e.code === 'ER_LOCK_DEADLOCK' || e.errno === 1213) return true;
    const number = e.number ?? e.originalError?.number ?? e.originalError?.info?.number;
    if (number === 1205 && typeof e.errno !== 'number') return true;
    return /deadlock(ed)? (victim|on lock|found)|was deadlocked|deadlock found|deadlock detected/i.test(String(e.message ?? ''));
}

const TX: Record<CliSqlDialect, { begin: string; commit: string; rollback: string }> = {
    postgres: { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mysql: { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mssql: { begin: 'BEGIN TRANSACTION', commit: 'COMMIT TRANSACTION', rollback: 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' },
    sqlite: { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' },
};

type Row = Record<string, unknown>;
type Table = (base: TableBase) => string;
type Quote = (name: string) => string;
interface Ctx {
    db: CliSqlSession;
    t: Table;
    q: Quote;
}

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => Number(v) || 0;
const bit = (v: boolean): number => (v ? 1 : 0);
const json = (v: unknown): unknown => {
    try {
        return v === null || v === undefined ? null : JSON.parse(String(v));
    } catch {
        return null;
    }
};
const stringify = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));
const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
/** `!` is the escape character in every dialect (a backslash is one in some and a literal in others); `[` too, for SQL Server, where it opens a character class. */
export const likeEscape = (text: string) => text.replace(/[!%_[]/g, (c) => `!${c}`);
const chunks = <T>(list: T[], size = 400): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
};

const weightOf = (q: Quote): string => `CASE t.${q('Priority')} WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END`;

const PROJECT_COLUMNS = ['Id', 'Key', 'Name', 'Description', 'Private', 'ArchivedAt', 'NextNumber', 'Version', 'CreatedAt', 'UpdatedAt'] as const;
const TASK_ROW_COLUMNS = ['Id', 'ProjectId', 'Number', 'Title', 'StatusId', 'Priority', 'ReporterId', 'ParentId', 'DueAt', 'StartAt', 'Rank', 'CompletedAt', 'Version', 'Source', 'SourceRef', 'DeletedAt', 'CreatedAt', 'UpdatedAt'] as const;

export interface SqlTasksStoreOptions extends TasksTableOptions {
    connection: CliSqlConnection;
    /** The migration history tables when they are not named like the tasks tables: the databases plugin's. */
    history?: TasksTableOptions;
}

/**
 * Projects and tasks in a database (PostgreSQL, MySQL, SQL Server, SQLite): `QcliTasksProjects` and its siblings, created by the
 * migration source `qcli-tasks` when the store is created. Dates are ISO 8601 UTC text, documents JSON text. A list filters, orders and
 * pages in SQL, then reads the people and labels of its page in two more queries; the number of a new task is taken in its transaction.
 */
export class SqlTasksStore implements TasksStore {
    readonly kind = 'sql' as const;
    readonly migrationSource: CliMigrationSource;
    readonly connection: CliSqlConnection;
    private readonly names: Record<TableBase, string>;
    private readonly schema?: string;
    private readonly _ready: Promise<void>;

    constructor(options: SqlTasksStoreOptions) {
        this.connection = options.connection;
        this.schema = options.schema;
        this.names = tableNames(options);
        this.migrationSource = tasksMigrations(options);
        const history = options.history ?? options;
        const runner = new CliMigrationRunner('tasks', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this._ready = SqlTasksStore.migrate(runner);
        this._ready.catch(() => undefined);
    }

    /**
     * Runs the migrations. SQL Server picks one of two sessions that lock each other's catalog rows as the victim of a deadlock when
     * several databases of one server create tables at once (several servers starting together); the migration steps are idempotent,
     * so the run is repeated, as the error says.
     */
    private static async migrate(runner: CliMigrationRunner): Promise<void> {
        for (let attempt = 1; ; attempt++) {
            const run = await runner.up({ trigger: 'startup', wait: true });
            if (!('status' in run) || run.status !== 'failed') return;
            if (attempt >= 5 || !/deadlock/i.test(String(run.error))) throw new Error(`tasks schema: ${run.error}`);
            await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        }
    }

    ready(): Promise<void> {
        return this._ready;
    }

    async close(): Promise<void> {}

    private async session<T>(fn: (c: Ctx) => Promise<T>): Promise<T> {
        await this._ready;
        return this.connection.session((db) => fn({ db, t: (base) => quoteTable(db.dialect, this.names[base], this.schema), q: (name) => quoteIdent(db.dialect, name) }));
    }

    /**
     * A transaction. When the database picks it as the victim of a deadlock (or of a serialization failure) it was rolled back whole, so it is run again on a
     * new connection, as the error says to: two writers that lock the same rows in different orders (a status delete and a move out of that status) then
     * both succeed, one after the other. A write that fails any other way, or keeps losing, answers its error.
     */
    private async tx<T>(fn: (c: Ctx) => Promise<T>): Promise<T> {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.session(async (c) => {
                    const tx = TX[c.db.dialect];
                    await c.db.exec(tx.begin);
                    try {
                        const result = await fn(c);
                        await c.db.exec(tx.commit);
                        return result;
                    } catch (err) {
                        await c.db.exec(tx.rollback).catch(() => undefined);
                        throw err;
                    }
                });
            } catch (err) {
                if (attempt >= DEADLOCK_ATTEMPTS || !isDeadlock(err)) throw err;
                // A pause of a few milliseconds, different for each writer, so that the two do not meet again at the same place
                await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
            }
        }
    }

    private static paging(dialect: CliSqlDialect, paging: PageRequest): { sql: string; params: number[] } {
        if (dialect === 'mssql') return { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [paging.skip, paging.size] };
        return { sql: ' LIMIT ? OFFSET ?', params: [paging.size, paging.skip] };
    }

    /** A row lock for a statement that reads before it writes. */
    private static lock(dialect: CliSqlDialect): { hint: string; suffix: string } {
        return { hint: dialect === 'mssql' ? ' WITH (UPDLOCK, HOLDLOCK)' : '', suffix: dialect === 'postgres' || dialect === 'mysql' ? ' FOR UPDATE' : '' };
    }

    /** Whether the status exists in the project, read with its row locked until the transaction ends (a delete of the status waits for this write, and the other way round). */
    private static async lockStatus(c: Ctx, statusId: string, projectId: string): Promise<boolean> {
        const { hint, suffix } = SqlTasksStore.lock(c.db.dialect);
        const rows = await c.db.query<Row>(`SELECT ${c.q('Id')} FROM ${c.t('Statuses')}${hint} WHERE ${c.q('Id')} = ? AND ${c.q('ProjectId')} = ?${suffix}`, [statusId, projectId]);
        return rows.length > 0;
    }

    private static limit(dialect: CliSqlDialect, n: number): { sql: string; params: number[] } {
        return SqlTasksStore.paging(dialect, { page: 1, size: n, skip: 0 });
    }

    private static cols(c: Ctx, names: readonly string[], alias?: string): string {
        return names.map((n) => (alias ? `${alias}.${c.q(n)}` : c.q(n))).join(', ');
    }

    /** The scope as a condition on the project aliased `p`. */
    private static scope(c: Ctx, scope: AccessScope, p = 'p'): { sql: string; params: unknown[] } {
        if ('all' in scope) return { sql: '1 = 1', params: [] };
        const groups = scope.groups.map((g) => g.toLowerCase());
        const member = `(m.${c.q('Kind')} = 'user' AND m.${c.q('SubjectId')} = ?)${groups.length ? ` OR (m.${c.q('Kind')} = 'group' AND LOWER(m.${c.q('SubjectId')}) IN (${marks(groups.length)}))` : ''}`;
        return {
            sql: `(${'all' in scope || !scope.membersOnly ? `${p}.${c.q('Private')} = 0 OR ` : ''}EXISTS (SELECT 1 FROM ${c.t('Members')} m WHERE m.${c.q('ProjectId')} = ${p}.${c.q('Id')} AND (${member})))`,
            params: [scope.userId, ...groups],
        };
    }

    // ------------------------------------------------------------------ mapping

    private static project(r: Row): ProjectRecord {
        return {
            id: String(r.Id), key: String(r.Key), name: String(r.Name), description: String(r.Description ?? ''), private: num(r.Private) === 1, archivedAt: str(r.ArchivedAt),
            nextNumber: num(r.NextNumber), version: num(r.Version), createdAt: String(r.CreatedAt), updatedAt: String(r.UpdatedAt),
        };
    }

    private static status(r: Row): StatusRecord {
        return { id: String(r.Id), projectId: String(r.ProjectId), name: String(r.Name), category: String(r.Category) as StatusRecord['category'], position: num(r.Position), color: str(r.Color) };
    }

    private static label(r: Row): LabelRecord {
        return { id: String(r.Id), projectId: String(r.ProjectId), name: String(r.Name), color: str(r.Color) };
    }

    private static member(r: Row): MemberRecord {
        return { projectId: String(r.ProjectId), kind: String(r.Kind) as MemberRecord['kind'], subjectId: String(r.SubjectId), role: String(r.Role) as MemberRecord['role'] };
    }

    private static taskRow(r: Row): Omit<TaskRecord, 'description'> {
        return {
            id: String(r.Id), projectId: String(r.ProjectId), number: num(r.Number), title: String(r.Title), statusId: String(r.StatusId), priority: String(r.Priority) as Priority, reporterId: str(r.ReporterId),
            parentId: str(r.ParentId), dueAt: str(r.DueAt), startAt: str(r.StartAt), rank: String(r.Rank), completedAt: str(r.CompletedAt), version: num(r.Version), source: str(r.Source), sourceRef: str(r.SourceRef),
            deletedAt: str(r.DeletedAt), createdAt: String(r.CreatedAt), updatedAt: String(r.UpdatedAt), assignees: [], labels: [],
        };
    }

    /** Fills the assignees and labels of the tasks: two queries for all of them. */
    private static async hydrate<T extends { id: string; assignees: string[]; labels: string[] }>(c: Ctx, tasks: T[]): Promise<T[]> {
        if (!tasks.length) return tasks;
        const byId = new Map(tasks.map((t) => [t.id, t]));
        for (const ids of chunks([...byId.keys()])) {
            for (const r of await c.db.query<Row>(`SELECT ${c.q('TaskId')}, ${c.q('UserId')} FROM ${c.t('Assignees')} WHERE ${c.q('TaskId')} IN (${marks(ids.length)}) ORDER BY ${c.q('CreatedAt')}, ${c.q('UserId')}`, ids)) byId.get(String(r.TaskId))?.assignees.push(String(r.UserId));
            for (const r of await c.db.query<Row>(`SELECT ${c.q('TaskId')}, ${c.q('LabelId')} FROM ${c.t('TaskLabels')} WHERE ${c.q('TaskId')} IN (${marks(ids.length)}) ORDER BY ${c.q('CreatedAt')}, ${c.q('LabelId')}`, ids)) byId.get(String(r.TaskId))?.labels.push(String(r.LabelId));
        }
        return tasks;
    }

    private static async rows(c: Ctx, sql: string, params: unknown[]): Promise<TaskRow[]> {
        const rows = await c.db.query<Row>(sql, params);
        const tasks: TaskRow[] = rows.map((r) => ({ ...SqlTasksStore.taskRow(r), subtaskCount: num(r.SubtaskCount), parentNumber: r.ParentNumber === null || r.ParentNumber === undefined ? null : num(r.ParentNumber) }));
        return SqlTasksStore.hydrate(c, tasks);
    }

    private static rowSelect(c: Ctx): string {
        return `${SqlTasksStore.cols(c, TASK_ROW_COLUMNS, 't')}, (SELECT COUNT(*) FROM ${c.t('Tasks')} s WHERE s.${c.q('ParentId')} = t.${c.q('Id')} AND s.${c.q('DeletedAt')} IS NULL) AS ${c.q('SubtaskCount')}, (SELECT pt.${c.q('Number')} FROM ${c.t('Tasks')} pt WHERE pt.${c.q('Id')} = t.${c.q('ParentId')}) AS ${c.q('ParentNumber')}`;
    }

    private static async fullTask(c: Ctx, where: string, params: unknown[]): Promise<TaskRecord | undefined> {
        const rows = await c.db.query<Row>(`SELECT ${SqlTasksStore.cols(c, [...TASK_ROW_COLUMNS, 'Description'], 't')} FROM ${c.t('Tasks')} t WHERE ${where}`, params);
        if (!rows.length) return undefined;
        const [task] = await SqlTasksStore.hydrate(c, [{ ...SqlTasksStore.taskRow(rows[0]), description: String(rows[0].Description ?? '') }]);
        return task;
    }

    // ------------------------------------------------------------------ projects

    async createProject(project: ProjectRecord, statuses: StatusRecord[], members: MemberRecord[]): Promise<void> {
        try {
            await this.tx(async ({ db, t, q }) => {
                const cols = [...PROJECT_COLUMNS];
                await db.query(`INSERT INTO ${t('Projects')} (${cols.map(q).join(', ')}) VALUES (${marks(cols.length)})`, [
                    project.id, project.key, project.name, project.description, bit(project.private), project.archivedAt, project.nextNumber, project.version, project.createdAt, project.updatedAt,
                ]);
                for (const s of statuses) {
                    await db.query(`INSERT INTO ${t('Statuses')} (${['Id', 'ProjectId', 'Name', 'Category', 'Position', 'Color', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
                        s.id, s.projectId, s.name, s.category, s.position, s.color, project.createdAt, project.createdAt,
                    ]);
                }
                for (const m of members) {
                    await db.query(`INSERT INTO ${t('Members')} (${['ProjectId', 'Kind', 'SubjectId', 'Role', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?)`, [m.projectId, m.kind, m.subjectId, m.role, project.createdAt, project.createdAt]);
                }
            });
        } catch (err) {
            if (isUniqueViolation(err)) {
                // A key taken is the one unique index that a caller can hit; a repeated id is a bug and stays an error
                const taken = await this.getProject({ key: project.key });
                if (taken && taken.id !== project.id) throw new KeyTakenError(project.key);
            }
            throw err;
        }
    }

    async getProject(by: { id: string } | { key: string }): Promise<ProjectRecord | undefined> {
        return this.session(async ({ db, t, q }) => {
            const rows = await db.query<Row>(`SELECT ${PROJECT_COLUMNS.map(q).join(', ')} FROM ${t('Projects')} WHERE ${'id' in by ? q('Id') : q('Key')} = ?`, ['id' in by ? by.id : by.key]);
            // A key is compared exactly: SQL Server and MySQL compare text case-insensitively by default, so `demo` would find `DEMO`
            const found = rows.find((r) => 'id' in by || String(r.Key) === by.key);
            return found ? SqlTasksStore.project(found) : undefined;
        });
    }

    async getProjects(ids: string[]): Promise<ProjectRecord[]> {
        if (!ids.length) return [];
        return this.session(async ({ db, t, q }) => {
            const out: ProjectRecord[] = [];
            for (const part of chunks([...new Set(ids)])) out.push(...(await db.query<Row>(`SELECT ${PROJECT_COLUMNS.map(q).join(', ')} FROM ${t('Projects')} WHERE ${q('Id')} IN (${marks(part.length)})`, part)).map(SqlTasksStore.project));
            return out;
        });
    }

    async listProjects(query: ProjectListQuery): Promise<Page<ProjectRow>> {
        return this.session(async (c) => {
            const { db, t, q } = c;
            const where: string[] = [];
            const params: unknown[] = [];
            if (query.archived === 'true') where.push(`p.${q('ArchivedAt')} IS NOT NULL`);
            else if (query.archived === 'false') where.push(`p.${q('ArchivedAt')} IS NULL`);
            const scope = SqlTasksStore.scope(c, query.scope);
            where.push(scope.sql);
            params.push(...scope.params);
            if (query.q?.trim()) {
                const like = `%${likeEscape(query.q.trim().toLowerCase())}%`;
                where.push(`(LOWER(p.${q('Name')}) LIKE ? ESCAPE '!' OR LOWER(p.${q('Key')}) LIKE ? ESCAPE '!' OR LOWER(p.${q('Description')}) LIKE ? ESCAPE '!')`);
                params.push(like, like, like);
            }
            const clause = ` WHERE ${where.join(' AND ')}`;
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Projects')} p${clause}`, params))[0]?.N);
            const p = SqlTasksStore.paging(db.dialect, query.paging);
            const rows = await db.query<Row>(
                `SELECT ${SqlTasksStore.cols(c, PROJECT_COLUMNS, 'p')}, (SELECT COUNT(*) FROM ${t('Tasks')} x WHERE x.${q('ProjectId')} = p.${q('Id')} AND x.${q('DeletedAt')} IS NULL) AS ${q('TaskCount')}, ` +
                    `(SELECT COUNT(*) FROM ${t('Tasks')} x JOIN ${t('Statuses')} s ON s.${q('Id')} = x.${q('StatusId')} WHERE x.${q('ProjectId')} = p.${q('Id')} AND x.${q('DeletedAt')} IS NULL AND s.${q('Category')} <> 'done') AS ${q('OpenCount')} ` +
                    `FROM ${t('Projects')} p${clause} ORDER BY LOWER(p.${q('Name')}), p.${q('Id')}${p.sql}`,
                [...params, ...p.params],
            );
            return { total, items: rows.map((r) => ({ ...SqlTasksStore.project(r), taskCount: num(r.TaskCount), openCount: num(r.OpenCount) })) };
        });
    }

    async updateProject(id: string, expectedVersion: number | undefined, patch: Partial<Pick<ProjectRecord, 'name' | 'description' | 'private' | 'archivedAt'>>, now: string): Promise<Updated<ProjectRecord>> {
        return this.tx(async ({ db, t, q }) => {
            const { hint, suffix } = SqlTasksStore.lock(db.dialect);
            const rows = await db.query<Row>(`SELECT ${PROJECT_COLUMNS.map(q).join(', ')} FROM ${t('Projects')}${hint} WHERE ${q('Id')} = ?${suffix}`, [id]);
            if (!rows.length) return { ok: false, reason: 'not_found' } as const;
            const current = SqlTasksStore.project(rows[0]);
            if (expectedVersion !== undefined && current.version !== expectedVersion) return { ok: false, reason: 'conflict', current } as const;
            const next = { ...current, ...patch, version: current.version + 1, updatedAt: now };
            await db.query(`UPDATE ${t('Projects')} SET ${q('Name')} = ?, ${q('Description')} = ?, ${q('Private')} = ?, ${q('ArchivedAt')} = ?, ${q('Version')} = ?, ${q('UpdatedAt')} = ? WHERE ${q('Id')} = ?`, [
                next.name, next.description, bit(next.private), next.archivedAt, next.version, next.updatedAt, id,
            ]);
            return { ok: true, value: next } as const;
        });
    }

    async deleteProject(id: string): Promise<void> {
        await this.tx(async ({ db, t, q }) => {
            const inProject = `(SELECT ${q('Id')} FROM ${t('Tasks')} WHERE ${q('ProjectId')} = ?)`;
            for (const table of ['Assignees', 'TaskLabels', 'Comments', 'Activity', 'Watchers', 'Mentions'] as const) await db.query(`DELETE FROM ${t(table)} WHERE ${q('TaskId')} IN ${inProject}`, [id]);
            for (const table of ['Tasks', 'Statuses', 'Labels', 'Members'] as const) await db.query(`DELETE FROM ${t(table)} WHERE ${q('ProjectId')} = ?`, [id]);
            await db.query(`DELETE FROM ${t('Projects')} WHERE ${q('Id')} = ?`, [id]);
        });
    }

    async getMembers(projectId: string): Promise<MemberRecord[]> {
        return this.getMembersOf([projectId]);
    }

    async getMembersOf(projectIds: string[]): Promise<MemberRecord[]> {
        if (!projectIds.length) return [];
        return this.session(async ({ db, t, q }) => {
            const out: MemberRecord[] = [];
            for (const part of chunks(projectIds)) {
                out.push(...(await db.query<Row>(`SELECT ${['ProjectId', 'Kind', 'SubjectId', 'Role'].map(q).join(', ')} FROM ${t('Members')} WHERE ${q('ProjectId')} IN (${marks(part.length)}) ORDER BY ${q('Kind')}, ${q('SubjectId')}`, part)).map(SqlTasksStore.member));
            }
            return out;
        });
    }

    async replaceMembers(projectId: string, members: MemberRecord[], now: string): Promise<void> {
        await this.tx(async ({ db, t, q }) => {
            await db.query(`DELETE FROM ${t('Members')} WHERE ${q('ProjectId')} = ?`, [projectId]);
            for (const m of members) {
                await db.query(`INSERT INTO ${t('Members')} (${['ProjectId', 'Kind', 'SubjectId', 'Role', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?)`, [projectId, m.kind, m.subjectId, m.role, now, now]);
            }
        });
    }

    async memberSubjects(kind: MemberRecord['kind']): Promise<string[]> {
        return this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT DISTINCT ${q('SubjectId')} FROM ${t('Members')} WHERE ${q('Kind')} = ? ORDER BY ${q('SubjectId')}`, [kind])).map((r) => String(r.SubjectId)));
    }

    async membershipsOf(kind: MemberRecord['kind'], subjectId: string): Promise<MemberRecord[]> {
        return this.session(async ({ db, t, q }) =>
            (await db.query<Row>(`SELECT ${q('ProjectId')}, ${q('Kind')}, ${q('SubjectId')}, ${q('Role')} FROM ${t('Members')} WHERE ${q('Kind')} = ? AND ${q('SubjectId')} = ?`, [kind, subjectId])).map((r) => ({ projectId: String(r.ProjectId), kind: String(r.Kind) as MemberRecord['kind'], subjectId: String(r.SubjectId), role: String(r.Role) as MemberRecord['role'] })),
        );
    }

    async removeMembersOf(kind: MemberRecord['kind'], subjectId: string): Promise<string[]> {
        return this.tx(async ({ db, t, q }) => {
            const rows = await db.query<Row>(`SELECT ${q('ProjectId')} FROM ${t('Members')} WHERE ${q('Kind')} = ? AND ${q('SubjectId')} = ?`, [kind, subjectId]);
            if (rows.length) await db.query(`DELETE FROM ${t('Members')} WHERE ${q('Kind')} = ? AND ${q('SubjectId')} = ?`, [kind, subjectId]);
            return [...new Set(rows.map((r) => String(r.ProjectId)))];
        });
    }

    // ------------------------------------------------------------------ workflow

    private static readonly STATUS_COLUMNS = ['Id', 'ProjectId', 'Name', 'Category', 'Position', 'Color'] as const;

    async listStatuses(projectId: string): Promise<StatusRecord[]> {
        return this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT ${SqlTasksStore.STATUS_COLUMNS.map(q).join(', ')} FROM ${t('Statuses')} WHERE ${q('ProjectId')} = ? ORDER BY ${q('Position')}, ${q('Id')}`, [projectId])).map(SqlTasksStore.status));
    }

    async getStatuses(ids: string[]): Promise<StatusRecord[]> {
        if (!ids.length) return [];
        return this.session(async ({ db, t, q }) => {
            const out: StatusRecord[] = [];
            for (const part of chunks([...new Set(ids)])) out.push(...(await db.query<Row>(`SELECT ${SqlTasksStore.STATUS_COLUMNS.map(q).join(', ')} FROM ${t('Statuses')} WHERE ${q('Id')} IN (${marks(part.length)})`, part)).map(SqlTasksStore.status));
            return out;
        });
    }

    async insertStatus(s: StatusRecord, now: string): Promise<void> {
        await this.session(({ db, t, q }) =>
            db.query(`INSERT INTO ${t('Statuses')} (${[...SqlTasksStore.STATUS_COLUMNS, 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [s.id, s.projectId, s.name, s.category, s.position, s.color, now, now]),
        );
    }

    async updateStatus(s: StatusRecord, completed: CompletedEffect, now: string): Promise<void> {
        await this.tx(async ({ db, t, q }) => {
            await db.query(`UPDATE ${t('Statuses')} SET ${q('Name')} = ?, ${q('Category')} = ?, ${q('Color')} = ?, ${q('UpdatedAt')} = ? WHERE ${q('Id')} = ?`, [s.name, s.category, s.color, now, s.id]);
            if (completed === 'set') await db.query(`UPDATE ${t('Tasks')} SET ${q('CompletedAt')} = COALESCE(${q('CompletedAt')}, ?), ${q('Version')} = ${q('Version')} + 1, ${q('UpdatedAt')} = ? WHERE ${q('StatusId')} = ? AND ${q('DeletedAt')} IS NULL`, [now, now, s.id]);
            else if (completed === 'clear') await db.query(`UPDATE ${t('Tasks')} SET ${q('CompletedAt')} = NULL, ${q('Version')} = ${q('Version')} + 1, ${q('UpdatedAt')} = ? WHERE ${q('StatusId')} = ? AND ${q('DeletedAt')} IS NULL`, [now, s.id]);
            else if (completed === 'bump') await db.query(`UPDATE ${t('Tasks')} SET ${q('Version')} = ${q('Version')} + 1, ${q('UpdatedAt')} = ? WHERE ${q('StatusId')} = ? AND ${q('DeletedAt')} IS NULL`, [now, s.id]);
        });
    }

    async reorderStatuses(projectId: string, ids: string[], now: string): Promise<void> {
        await this.tx(async ({ db, t, q }) => {
            for (let i = 0; i < ids.length; i++) await db.query(`UPDATE ${t('Statuses')} SET ${q('Position')} = ?, ${q('UpdatedAt')} = ? WHERE ${q('Id')} = ? AND ${q('ProjectId')} = ?`, [i, now, ids[i], projectId]);
        });
    }

    async deleteStatus(projectId: string, id: string, moveTo: string, completed: CompletedEffect, now: string): Promise<MovedTask[]> {
        return this.tx(async (c) => {
            const { db, t, q } = c;
            // Both statuses are locked first, in one order: a write into either waits for this delete (or it for the write), and a target that is gone refuses it
            for (const sid of [id, moveTo].sort()) {
                if (!(await SqlTasksStore.lockStatus(c, sid, projectId))) throw new StatusGoneError(sid);
            }
            // Every task of the status, deleted ones too (they keep a status), in their order
            // (locked: a task that is being moved out meanwhile waits, and the UPDATE below is guarded by the status it leaves)
            const { hint, suffix } = SqlTasksStore.lock(db.dialect);
            const moving = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Tasks')}${hint} WHERE ${q('StatusId')} = ? AND ${q('ProjectId')} = ? ORDER BY ${q('Rank')}, ${q('Id')}${suffix}`, [id, projectId]);
            const lastRows = await db.query<Row>(`SELECT ${q('Rank')} FROM ${t('Tasks')} WHERE ${q('StatusId')} = ? AND ${q('DeletedAt')} IS NULL ORDER BY ${q('Rank')} DESC, ${q('Id')} DESC${SqlTasksStore.limit(db.dialect, 1).sql}`, [moveTo, ...SqlTasksStore.limit(db.dialect, 1).params]);
            let last: string | null = lastRows.length ? String(lastRows[0].Rank) : null;
            let long = false;
            for (const r of moving) {
                last = rankAfter(last);
                if (last.length > 64) long = true;
                const completedSql = completed === 'set' ? `, ${q('CompletedAt')} = COALESCE(${q('CompletedAt')}, ?)` : completed === 'clear' ? `, ${q('CompletedAt')} = NULL` : '';
                await db.query(`UPDATE ${t('Tasks')} SET ${q('StatusId')} = ?, ${q('Rank')} = ?, ${q('Version')} = ${q('Version')} + 1, ${q('UpdatedAt')} = ?${completedSql} WHERE ${q('Id')} = ? AND ${q('StatusId')} = ?`, [moveTo, last, now, ...(completed === 'set' ? [now] : []), String(r.Id), id]);
            }
            await db.query(`DELETE FROM ${t('Statuses')} WHERE ${q('Id')} = ? AND ${q('ProjectId')} = ?`, [id, projectId]);
            // Positions stay a gapless order
            const rest = await db.query<Row>(`SELECT ${q('Id')}, ${q('Position')} FROM ${t('Statuses')} WHERE ${q('ProjectId')} = ? ORDER BY ${q('Position')}, ${q('Id')}`, [projectId]);
            for (let i = 0; i < rest.length; i++) if (num(rest[i].Position) !== i) await db.query(`UPDATE ${t('Statuses')} SET ${q('Position')} = ?, ${q('UpdatedAt')} = ? WHERE ${q('Id')} = ?`, [i, now, String(rest[i].Id)]);
            if (long) await SqlTasksStore.renumber(c, moveTo, now);
            const found = new Map<string, MovedTask>();
            for (const part of chunks(moving.map((r) => String(r.Id)))) {
                // Only the tasks that really went to the target: one that left the status meanwhile was not touched
                for (const r of await db.query<Row>(`SELECT ${q('Id')}, ${q('Number')}, ${q('Version')} FROM ${t('Tasks')} WHERE ${q('Id')} IN (${marks(part.length)}) AND ${q('StatusId')} = ? AND ${q('DeletedAt')} IS NULL`, [...part, moveTo])) found.set(String(r.Id), { id: String(r.Id), number: num(r.Number), version: num(r.Version) });
            }
            // In the order the tasks were moved (their rank in the deleted status): the database returns an IN list in the order of its own index
            return moving.flatMap((r) => found.get(String(r.Id)) ?? []);
        });
    }

    // ------------------------------------------------------------------ labels

    async listLabels(projectId: string): Promise<LabelRecord[]> {
        return this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT ${['Id', 'ProjectId', 'Name', 'Color'].map(q).join(', ')} FROM ${t('Labels')} WHERE ${q('ProjectId')} = ? ORDER BY LOWER(${q('Name')}), ${q('Id')}`, [projectId])).map(SqlTasksStore.label));
    }

    async getLabels(ids: string[]): Promise<LabelRecord[]> {
        if (!ids.length) return [];
        return this.session(async ({ db, t, q }) => {
            const out: LabelRecord[] = [];
            for (const part of chunks([...new Set(ids)])) out.push(...(await db.query<Row>(`SELECT ${['Id', 'ProjectId', 'Name', 'Color'].map(q).join(', ')} FROM ${t('Labels')} WHERE ${q('Id')} IN (${marks(part.length)})`, part)).map(SqlTasksStore.label));
            return out;
        });
    }

    async insertLabel(l: LabelRecord, now: string): Promise<void> {
        await this.session(({ db, t, q }) => db.query(`INSERT INTO ${t('Labels')} (${['Id', 'ProjectId', 'Name', 'Color', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?)`, [l.id, l.projectId, l.name, l.color, now, now]));
    }

    async updateLabel(l: LabelRecord, now: string): Promise<void> {
        await this.session(({ db, t, q }) => db.query(`UPDATE ${t('Labels')} SET ${q('Name')} = ?, ${q('Color')} = ?, ${q('UpdatedAt')} = ? WHERE ${q('Id')} = ?`, [l.name, l.color, now, l.id]));
    }

    async deleteLabel(projectId: string, id: string): Promise<void> {
        await this.tx(async ({ db, t, q }) => {
            await db.query(`DELETE FROM ${t('TaskLabels')} WHERE ${q('LabelId')} = ?`, [id]);
            await db.query(`DELETE FROM ${t('Labels')} WHERE ${q('Id')} = ? AND ${q('ProjectId')} = ?`, [id, projectId]);
        });
    }

    // ------------------------------------------------------------------ tasks

    private static async writeActivity(c: Ctx, list: ActivityRecord[], now: string): Promise<void> {
        for (const a of list) {
            await c.db.query(`INSERT INTO ${c.t('Activity')} (${['Id', 'TaskId', 'ActorId', 'At', 'Kind', 'Field', 'From', 'To', 'CreatedAt', 'UpdatedAt'].map(c.q).join(', ')}) VALUES (${marks(10)})`, [
                a.id, a.taskId, a.actorId, a.at, a.kind, a.field, stringify(a.from), stringify(a.to), now, now,
            ]);
        }
    }

    private static async writeMentions(c: Ctx, list: MentionRecord[], now: string): Promise<void> {
        for (const m of list) {
            await c.db.query(`INSERT INTO ${c.t('Mentions')} (${['Id', 'TaskId', 'CommentId', 'UserId', 'ById', 'At', 'ReadAt', 'CreatedAt', 'UpdatedAt'].map(c.q).join(', ')}) VALUES (${marks(9)})`, [
                m.id, m.taskId, m.commentId, m.userId, m.byId, m.at, m.readAt, now, now,
            ]);
        }
    }

    /**
     * Inserts a row of a link table (primary key `keys`) unless it is there: one statement, so two writers adding the same row both succeed and no primary
     * key error aborts a PostgreSQL transaction (SQLite and PostgreSQL `ON CONFLICT DO NOTHING`, MySQL `ON DUPLICATE KEY UPDATE` that changes nothing, SQL Server
     * `WHERE NOT EXISTS` under `UPDLOCK, HOLDLOCK`).
     */
    private static async insertOnce(c: Ctx, table: 'Watchers' | 'Assignees' | 'TaskLabels', columns: string[], values: unknown[], keys: string[]): Promise<void> {
        const { q, db } = c;
        const list = columns.map(q).join(', ');
        if (db.dialect === 'mssql') {
            const keyValues = keys.map((k) => values[columns.indexOf(k)]);
            await db.query(
                `INSERT INTO ${c.t(table)} (${list}) SELECT ${marks(columns.length)} WHERE NOT EXISTS (SELECT 1 FROM ${c.t(table)} WITH (UPDLOCK, HOLDLOCK) WHERE ${keys.map((k) => `${q(k)} = ?`).join(' AND ')})`,
                [...values, ...keyValues],
            );
        } else if (db.dialect === 'mysql') {
            await db.query(`INSERT INTO ${c.t(table)} (${list}) VALUES (${marks(columns.length)}) ON DUPLICATE KEY UPDATE ${q(keys[0])} = ${q(keys[0])}`, values);
        } else {
            await db.query(`INSERT INTO ${c.t(table)} (${list}) VALUES (${marks(columns.length)}) ON CONFLICT DO NOTHING`, values);
        }
    }

    private static async writeWatchers(c: Ctx, taskId: string, userIds: string[], now: string): Promise<void> {
        for (const userId of new Set(userIds)) await SqlTasksStore.insertOnce(c, 'Watchers', ['TaskId', 'UserId', 'CreatedAt', 'UpdatedAt'], [taskId, userId, now, now], ['TaskId', 'UserId']);
    }

    private static async writeLinks(c: Ctx, table: 'Assignees' | 'TaskLabels', column: 'UserId' | 'LabelId', taskId: string, ids: string[], now: string): Promise<void> {
        await c.db.query(`DELETE FROM ${c.t(table)} WHERE ${c.q('TaskId')} = ?`, [taskId]);
        for (const id of new Set(ids)) await SqlTasksStore.insertOnce(c, table, ['TaskId', column, 'CreatedAt', 'UpdatedAt'], [taskId, id, now, now], ['TaskId', column]);
    }

    async countFlowTasks(by: { sourceRef: string } | { runId: string } | { reporterId: string; since: string }): Promise<number> {
        return this.session(async ({ db, t, q }) => {
            const rows =
                'sourceRef' in by
                    ? await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Tasks')} WHERE ${q('Source')} = ? AND ${q('SourceRef')} = ?`, ['flows', by.sourceRef])
                    : 'runId' in by
                      ? await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Tasks')} WHERE ${q('Source')} = ? AND (${q('SourceRef')} = ? OR ${q('SourceRef')} LIKE ? ESCAPE '!')`, ['flows', by.runId, `${likeEscape(by.runId)}:%`])
                      : await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Tasks')} WHERE ${q('Source')} = ? AND ${q('ReporterId')} = ? AND ${q('CreatedAt')} >= ?`, ['flows', by.reporterId, by.since]);
            return num(rows[0]?.N);
        });
    }

    async createTask(input: NewTask, now: string): Promise<CreatedTask> {
        return this.tx(async (c) => {
            const { db, t, q } = c;
            // The status is locked first (a delete of it waits for this write); one that is gone refuses the create
            if (!(await SqlTasksStore.lockStatus(c, input.statusId, input.projectId))) throw new StatusGoneError(input.statusId);
            // A step of a flow that runs again (on this copy or another) finds the task it made: its key is `<runId>:<nodeId>:<visit>`. Only a step's own create asks
            // (`dedupe`); the project row is locked first, so two copies retrying the same step queue here and the second finds the first's task
            if (input.dedupe && input.source === 'flows' && input.sourceRef) {
                await db.query(`UPDATE ${t('Projects')} SET ${q('NextNumber')} = ${q('NextNumber')} WHERE ${q('Id')} = ?`, [input.projectId]);
                const there = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Tasks')} WHERE ${q('Source')} = ? AND ${q('SourceRef')} = ? AND ${q('ProjectId')} = ? AND ${q('DeletedAt')} IS NULL`, ['flows', input.sourceRef, input.projectId]);
                if (there.length) {
                    const found = await SqlTasksStore.fullTask(c, `t.${q('Id')} = ?`, [String(there[0].Id)]);
                    if (found) return { ...found, existed: true as const };
                }
            }
            // The UPDATE takes the project's row lock first: concurrent creates in one project queue here, and a rollback gives the number back
            await db.query(`UPDATE ${t('Projects')} SET ${q('NextNumber')} = ${q('NextNumber')} + 1 WHERE ${q('Id')} = ?`, [input.projectId]);
            const next = await db.query<Row>(`SELECT ${q('NextNumber')} FROM ${t('Projects')} WHERE ${q('Id')} = ?`, [input.projectId]);
            if (!next.length) throw new Error('unknown project');
            const number = num(next[0].NextNumber) - 1;
            // Without a rank the task goes to the end of its column, read now under the lock of the status
            const rank = input.rank ?? rankAfter((await SqlTasksStore.windowOf(c, input.statusId, undefined, undefined, undefined)).last?.rank ?? null);
            const cols = ['Id', 'ProjectId', 'Number', 'Title', 'Description', 'StatusId', 'Priority', 'ReporterId', 'ParentId', 'DueAt', 'StartAt', 'Rank', 'CompletedAt', 'Version', 'Source', 'SourceRef', 'DeletedAt', 'CreatedAt', 'UpdatedAt'];
            await db.query(`INSERT INTO ${t('Tasks')} (${cols.map(q).join(', ')}) VALUES (${marks(cols.length)})`, [
                input.id, input.projectId, number, input.title, input.description, input.statusId, input.priority, input.reporterId, input.parentId, input.dueAt, input.startAt, rank, input.completedAt, 1, input.source, input.sourceRef,
                null, input.createdAt, input.createdAt,
            ]);
            await SqlTasksStore.writeLinks(c, 'Assignees', 'UserId', input.id, input.assignees, now);
            await SqlTasksStore.writeLinks(c, 'TaskLabels', 'LabelId', input.id, input.labels, now);
            await SqlTasksStore.writeActivity(c, input.activity, now);
            await SqlTasksStore.writeWatchers(c, input.id, input.watchers, now);
            await SqlTasksStore.writeMentions(c, input.mentions, now);
            if (input.rank === undefined && rank.length > 64) await SqlTasksStore.renumber(c, input.statusId, now);
            const { activity: _a, watchers: _w, mentions: _m, ...rest } = input;
            return { ...rest, rank: input.rank === undefined && rank.length > 64 ? ((await SqlTasksStore.fullTask(c, `t.${q('Id')} = ?`, [input.id]))!).rank : rank, number, version: 1, deletedAt: null, updatedAt: input.createdAt, assignees: [...input.assignees].sort(), labels: [...input.labels].sort() };
        });
    }

    async getTask(by: { id: string } | { projectId: string; number: number }): Promise<TaskRecord | undefined> {
        return this.session((c) => {
            const q = c.q;
            return 'id' in by
                ? SqlTasksStore.fullTask(c, `t.${q('Id')} = ? AND t.${q('DeletedAt')} IS NULL`, [by.id])
                : SqlTasksStore.fullTask(c, `t.${q('ProjectId')} = ? AND t.${q('Number')} = ? AND t.${q('DeletedAt')} IS NULL`, [by.projectId, by.number]);
        });
    }

    async listTasks(query: TaskQuery): Promise<Page<TaskRow>> {
        return this.session(async (c) => {
            const { db, t, q } = c;
            const where: string[] = [`t.${q('DeletedAt')} IS NULL`];
            const params: unknown[] = [];
            const scope = SqlTasksStore.scope(c, query.scope);
            where.push(scope.sql);
            params.push(...scope.params);
            const add = (sql: string, ...values: unknown[]) => {
                where.push(sql);
                params.push(...values);
            };
            if (query.projectId) add(`t.${q('ProjectId')} = ?`, query.projectId);
            if (query.statusId) add(`t.${q('StatusId')} = ?`, query.statusId);
            // The name matches like `looseName` (the commands' matcher): case ignored, spaces, dashes and underscores one separator, runs collapsed (the stored name: five halving passes, enough for runs up to 32)
            if (query.statusName) add(`REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(st.${q('Name')}), '-', ' '), '_', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' ') = ?`, looseName(query.statusName));
            if (query.category === 'open') add(`st.${q('Category')} <> 'done'`);
            else if (query.category) add(`st.${q('Category')} = ?`, query.category);
            if (query.assigneeId) add(`EXISTS (SELECT 1 FROM ${t('Assignees')} a WHERE a.${q('TaskId')} = t.${q('Id')} AND a.${q('UserId')} = ?)`, query.assigneeId);
            if (query.reporterId) add(`t.${q('ReporterId')} = ?`, query.reporterId);
            if (query.labelId) add(`EXISTS (SELECT 1 FROM ${t('TaskLabels')} tl WHERE tl.${q('TaskId')} = t.${q('Id')} AND tl.${q('LabelId')} = ?)`, query.labelId);
            if (query.labelName) add(`EXISTS (SELECT 1 FROM ${t('TaskLabels')} tl JOIN ${t('Labels')} l ON l.${q('Id')} = tl.${q('LabelId')} WHERE tl.${q('TaskId')} = t.${q('Id')} AND LOWER(l.${q('Name')}) = ?)`, query.labelName.toLowerCase());
            if (query.priority) add(`t.${q('Priority')} = ?`, query.priority);
            if (query.parentId === 'none') add(`t.${q('ParentId')} IS NULL`);
            else if (query.parentId) add(`t.${q('ParentId')} = ?`, query.parentId);
            if (query.due === 'none') add(`t.${q('DueAt')} IS NULL`);
            else if (query.due === 'overdue') add(`t.${q('DueAt')} < ? AND st.${q('Category')} <> 'done'`, query.startOfToday);
            else if (query.due === 'today') add(`t.${q('DueAt')} >= ? AND t.${q('DueAt')} < ?`, query.startOfToday, query.endOfToday);
            else if (query.due === 'week') add(`t.${q('DueAt')} >= ? AND t.${q('DueAt')} < ?`, query.startOfToday, query.endOfWeek);
            if (query.dueFrom !== undefined) add(`t.${q('DueAt')} >= ?`, query.dueFrom);
            if (query.dueTo !== undefined) add(`t.${q('DueAt')} < ?`, query.dueTo);
            if (query.q?.trim()) {
                const like = `%${likeEscape(query.q.trim().toLowerCase())}%`;
                const ref = query.qRef ? ` OR (p.${q('Key')} = ? AND t.${q('Number')} = ?)` : '';
                add(`(LOWER(t.${q('Title')}) LIKE ? ESCAPE '!' OR LOWER(t.${q('Description')}) LIKE ? ESCAPE '!'${ref})`, like, like, ...(query.qRef ? [query.qRef.key, query.qRef.number] : []));
            }
            const from = `FROM ${t('Tasks')} t JOIN ${t('Projects')} p ON p.${q('Id')} = t.${q('ProjectId')} JOIN ${t('Statuses')} st ON st.${q('Id')} = t.${q('StatusId')} WHERE ${where.join(' AND ')}`;
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} ${from}`, params))[0]?.N);
            const dir = query.sort.desc ? 'DESC' : 'ASC';
            const order = {
                created: `t.${q('CreatedAt')} ${dir}`,
                updated: `t.${q('UpdatedAt')} ${dir}`,
                due: `CASE WHEN t.${q('DueAt')} IS NULL THEN 1 ELSE 0 END, t.${q('DueAt')} ${dir}`,
                priority: `CASE t.${q('Priority')} WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END ${dir}`,
                title: `LOWER(t.${q('Title')}) ${dir}`,
                number: `p.${q('Key')} ${dir}, t.${q('Number')} ${dir}`,
            }[query.sort.field];
            const p = SqlTasksStore.paging(db.dialect, query.paging);
            const items = await SqlTasksStore.rows(c, `SELECT ${SqlTasksStore.rowSelect(c)} ${from} ORDER BY ${order}, t.${q('Id')} ASC${p.sql}`, [...params, ...p.params]);
            return { items, total };
        });
    }

    async board(projectId: string, perStatus: number): Promise<BoardColumn[]> {
        return this.session(async (c) => {
            const { db, t, q } = c;
            const statuses = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Statuses')} WHERE ${q('ProjectId')} = ? ORDER BY ${q('Position')}, ${q('Id')}`, [projectId]);
            const totals = new Map<string, number>();
            for (const r of await db.query<Row>(`SELECT ${q('StatusId')}, COUNT(*) AS ${q('N')} FROM ${t('Tasks')} WHERE ${q('ProjectId')} = ? AND ${q('DeletedAt')} IS NULL GROUP BY ${q('StatusId')}`, [projectId])) totals.set(String(r.StatusId), num(r.N));
            // The first tasks of every column in one query (a window per status), not one query per column
            const inner = `SELECT ${SqlTasksStore.rowSelect(c)}, ROW_NUMBER() OVER (PARTITION BY t.${q('StatusId')} ORDER BY t.${q('Rank')}, t.${q('Id')}) AS ${q('Rn')} FROM ${t('Tasks')} t WHERE t.${q('ProjectId')} = ? AND t.${q('DeletedAt')} IS NULL`;
            const rows = await SqlTasksStore.rows(c, `SELECT * FROM (${inner}) x WHERE x.${q('Rn')} <= ? ORDER BY x.${q('StatusId')}, x.${q('Rn')}`, [projectId, perStatus]);
            const byStatus = new Map<string, TaskRow[]>();
            for (const r of rows) (byStatus.get(r.statusId) ?? byStatus.set(r.statusId, []).get(r.statusId)!).push(r);
            return statuses.map((s) => ({ statusId: String(s.Id), total: totals.get(String(s.Id)) ?? 0, items: byStatus.get(String(s.Id)) ?? [] }));
        });
    }

    async boardPage(projectId: string, statusId: string, paging: PageRequest): Promise<Page<TaskRow>> {
        return this.session(async (c) => {
            const { db, t, q } = c;
            const where = `t.${q('ProjectId')} = ? AND t.${q('StatusId')} = ? AND t.${q('DeletedAt')} IS NULL`;
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Tasks')} t WHERE ${where}`, [projectId, statusId]))[0]?.N);
            const p = SqlTasksStore.paging(db.dialect, paging);
            const items = await SqlTasksStore.rows(c, `SELECT ${SqlTasksStore.rowSelect(c)} FROM ${t('Tasks')} t WHERE ${where} ORDER BY t.${q('Rank')}, t.${q('Id')}${p.sql}`, [projectId, statusId, ...p.params]);
            return { items, total };
        });
    }

    async updateTask(id: string, change: TaskChange): Promise<Updated<TaskRecord>> {
        return this.tx(async (c) => {
            const { db, t, q } = c;
            const { hint, suffix } = SqlTasksStore.lock(db.dialect);
            // A task written into a status: that status row is locked FIRST, before any plain read (a plain read fixes the snapshot of a MySQL REPEATABLE READ
            // transaction, and the neighbours read afterwards must be the committed ones), as in a status delete; it must still be one of the task's project.
            // The service gives the project; without it the task's project is read (a plain read, so only for callers that cannot say).
            const target = change.place?.statusId ?? change.set.statusId;
            if (target !== undefined) {
                let projectId = change.projectId;
                if (projectId === undefined) {
                    const owner = await db.query<Row>(`SELECT ${q('ProjectId')} FROM ${t('Tasks')} WHERE ${q('Id')} = ?`, [id]);
                    projectId = owner.length ? String(owner[0].ProjectId) : undefined;
                }
                if (projectId !== undefined && !(await SqlTasksStore.lockStatus(c, target, projectId))) throw new StatusGoneError(target);
            }
            const locked = await db.query<Row>(`SELECT ${q('Version')}, ${q('DeletedAt')}, ${q('StatusId')} FROM ${t('Tasks')}${hint} WHERE ${q('Id')} = ?${suffix}`, [id]);
            if (!locked.length || locked[0].DeletedAt !== null) return { ok: false, reason: 'not_found' } as const;
            if (change.expectedVersion !== undefined && num(locked[0].Version) !== change.expectedVersion) {
                const current = (await SqlTasksStore.fullTask(c, `t.${q('Id')} = ?`, [id]))!;
                return { ok: false, reason: 'conflict', current } as const;
            }
            // A move inside the column (`place` without a status in `set`): the task must still be in it
            if (change.place && change.set.statusId === undefined && String(locked[0].StatusId) !== change.place.statusId) throw new StatusGoneError(change.place.statusId);
            const set = { ...change.set };
            let renumberAfter = !!change.renumberColumn;
            if (change.place) {
                // The column is locked (its status row): the neighbours are read now, in this transaction, and a renumbering is done in it too
                const place = change.place;
                const plan = await planPlacementAsync(
                    () => SqlTasksStore.windowOf(c, place.statusId, id, place.before, place.after),
                    () => SqlTasksStore.renumber(c, place.statusId, change.now),
                );
                set.rank = plan.rank;
                renumberAfter = renumberAfter || plan.renumber;
            }
            const sets: string[] = [`${q('Version')} = ${q('Version')} + 1`, `${q('UpdatedAt')} = ?`];
            const values: unknown[] = [change.now];
            const columns: Record<string, string> = { title: 'Title', description: 'Description', statusId: 'StatusId', priority: 'Priority', parentId: 'ParentId', dueAt: 'DueAt', startAt: 'StartAt', rank: 'Rank', completedAt: 'CompletedAt' };
            for (const [key, value] of Object.entries(set)) {
                if (value === undefined || !columns[key]) continue;
                sets.push(`${q(columns[key])} = ?`);
                values.push(value);
            }
            await db.query(`UPDATE ${t('Tasks')} SET ${sets.join(', ')} WHERE ${q('Id')} = ?`, [...values, id]);
            if (change.assignees) await SqlTasksStore.writeLinks(c, 'Assignees', 'UserId', id, change.assignees, change.now);
            if (change.labels) await SqlTasksStore.writeLinks(c, 'TaskLabels', 'LabelId', id, change.labels, change.now);
            await SqlTasksStore.writeActivity(c, change.activity, change.now);
            await SqlTasksStore.writeWatchers(c, id, change.watchers, change.now);
            await SqlTasksStore.writeMentions(c, change.mentions, change.now);
            const task = (await SqlTasksStore.fullTask(c, `t.${q('Id')} = ?`, [id]))!;
            if (renumberAfter) await SqlTasksStore.renumber(c, task.statusId, change.now);
            return { ok: true, value: renumberAfter ? (await SqlTasksStore.fullTask(c, `t.${q('Id')} = ?`, [id]))! : task } as const;
        });
    }

    async countSubtasks(taskId: string): Promise<number> {
        return this.session(async ({ db, t, q }) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Tasks')} WHERE ${q('ParentId')} = ? AND ${q('DeletedAt')} IS NULL`, [taskId]))[0]?.N));
    }

    async softDeleteTask(id: string, expectedVersion: number | undefined, activity: ActivityRecord, now: string): Promise<Updated<TaskRecord>> {
        return this.tx(async (c) => {
            const { db, t, q } = c;
            const { hint, suffix } = SqlTasksStore.lock(db.dialect);
            const locked = await db.query<Row>(`SELECT ${q('Version')}, ${q('DeletedAt')} FROM ${t('Tasks')}${hint} WHERE ${q('Id')} = ?${suffix}`, [id]);
            if (!locked.length || locked[0].DeletedAt !== null) return { ok: false, reason: 'not_found' } as const;
            if (expectedVersion !== undefined && num(locked[0].Version) !== expectedVersion) return { ok: false, reason: 'conflict', current: (await SqlTasksStore.fullTask(c, `t.${q('Id')} = ?`, [id]))! } as const;
            await db.query(`UPDATE ${t('Tasks')} SET ${q('DeletedAt')} = ?, ${q('Version')} = ${q('Version')} + 1, ${q('UpdatedAt')} = ? WHERE (${q('Id')} = ? OR ${q('ParentId')} = ?) AND ${q('DeletedAt')} IS NULL`, [now, now, id, id]);
            await SqlTasksStore.writeActivity(c, [activity], now);
            return { ok: true, value: (await SqlTasksStore.fullTask(c, `t.${q('Id')} = ?`, [id]))! } as const;
        });
    }

    async purgeDeleted(before: string): Promise<number> {
        let removed = 0;
        for (;;) {
            const done = await this.tx(async ({ db, t, q }) => {
                const lim = SqlTasksStore.limit(db.dialect, 200);
                const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Tasks')} WHERE ${q('DeletedAt')} IS NOT NULL AND ${q('DeletedAt')} < ? ORDER BY ${q('Id')}${lim.sql}`, [before, ...lim.params]);
                if (!rows.length) return 0;
                const ids = rows.map((r) => String(r.Id));
                for (const table of ['Assignees', 'TaskLabels', 'Comments', 'Activity', 'Watchers', 'Mentions'] as const) await db.query(`DELETE FROM ${t(table)} WHERE ${q('TaskId')} IN (${marks(ids.length)})`, ids);
                await db.query(`DELETE FROM ${t('Tasks')} WHERE ${q('Id')} IN (${marks(ids.length)})`, ids);
                return ids.length;
            });
            removed += done;
            if (done < 200) return removed;
        }
    }

    // ------------------------------------------------------------------ the place of a task in a column

    /** What a move needs to know of the target status, read on the connection of the caller (inside a write transaction or alone). */
    private static async windowOf(c: Ctx, statusId: string, excludeId: string | undefined, before: string | undefined, after: string | undefined): Promise<MoveWindow> {
        const { db, t, q } = c;
        const base = `FROM ${t('Tasks')} WHERE ${q('StatusId')} = ? AND ${q('DeletedAt')} IS NULL AND ${q('Id')} <> ?`;
        const exclude = excludeId ?? '';
        const one = SqlTasksStore.limit(db.dialect, 1);
        const anchor = (r: Row | undefined): Anchor | null => (r ? { id: String(r.Id), rank: String(r.Rank) } : null);
        const read = async (extra: string, params: unknown[], order: 'ASC' | 'DESC'): Promise<Anchor | null> =>
            anchor((await db.query<Row>(`SELECT ${q('Id')}, ${q('Rank')} ${base}${extra} ORDER BY ${q('Rank')} ${order}, ${q('Id')} ${order}${one.sql}`, [statusId, exclude, ...params, ...one.params]))[0]);
        const window: MoveWindow = { last: await read('', [], 'DESC') };
        const find = async (id: string) => anchor((await db.query<Row>(`SELECT ${q('Id')}, ${q('Rank')} ${base} AND ${q('Id')} = ?`, [statusId, exclude, id]))[0]);
        if (before) {
            const a = await find(before);
            if (a) window.before = { anchor: a, prev: await read(` AND (${q('Rank')} < ? OR (${q('Rank')} = ? AND ${q('Id')} < ?))`, [a.rank, a.rank, a.id], 'DESC') };
        }
        if (after) {
            const a = await find(after);
            if (a) window.after = { anchor: a, next: await read(` AND (${q('Rank')} > ? OR (${q('Rank')} = ? AND ${q('Id')} > ?))`, [a.rank, a.rank, a.id], 'ASC') };
        }
        return window;
    }

    async columnWindow(statusId: string, excludeId: string | undefined, before: string | undefined, after: string | undefined): Promise<MoveWindow> {
        return this.session((c) => SqlTasksStore.windowOf(c, statusId, excludeId, before, after));
    }

    /** Gives the cards of a column evenly spread ranks, in their order. In the transaction of the caller, which holds the lock of the status. */
    private static async renumber(c: Ctx, statusId: string, now: string): Promise<void> {
        const { db, t, q } = c;
        const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Tasks')} WHERE ${q('StatusId')} = ? AND ${q('DeletedAt')} IS NULL ORDER BY ${q('Rank')}, ${q('Id')}`, [statusId]);
        const ranks = spreadRanks(rows.length);
        for (let i = 0; i < rows.length; i++) await db.query(`UPDATE ${t('Tasks')} SET ${q('Rank')} = ?, ${q('UpdatedAt')} = ? WHERE ${q('Id')} = ?`, [ranks[i], now, String(rows[i].Id)]);
    }

    async renumberColumn(statusId: string, now: string): Promise<void> {
        await this.tx(async (c) => {
            // The status row first, before the plain read of the column
            const { hint, suffix } = SqlTasksStore.lock(c.db.dialect);
            await c.db.query(`SELECT ${c.q('Id')} FROM ${c.t('Statuses')}${hint} WHERE ${c.q('Id')} = ?${suffix}`, [statusId]);
            await SqlTasksStore.renumber(c, statusId, now);
        });
    }

    async lastRank(statusId: string): Promise<Anchor | null> {
        return (await this.columnWindow(statusId, undefined, undefined, undefined)).last;
    }

    // ------------------------------------------------------------------ comments, activity, watchers, mentions

    private static comment(r: Row): CommentRecord {
        return { id: String(r.Id), taskId: String(r.TaskId), authorId: String(r.AuthorId), body: String(r.Body ?? ''), editedAt: str(r.EditedAt), deletedAt: str(r.DeletedAt), createdAt: String(r.CreatedAt), updatedAt: String(r.UpdatedAt), sourceRef: str(r.SourceRef) };
    }

    private static readonly COMMENT_COLUMNS = ['Id', 'TaskId', 'AuthorId', 'Body', 'EditedAt', 'DeletedAt', 'CreatedAt', 'UpdatedAt', 'SourceRef'] as const;

    async insertComment(comment: CommentRecord, activity: ActivityRecord, mentions: MentionRecord[], watchers: string[]): Promise<CommentRecord | undefined> {
        return this.tx(async (c) => {
            if (comment.sourceRef) {
                const there = await c.db.query<Row>(`SELECT ${SqlTasksStore.COMMENT_COLUMNS.map(c.q).join(', ')} FROM ${c.t('Comments')} WHERE ${c.q('TaskId')} = ? AND ${c.q('SourceRef')} = ? AND ${c.q('DeletedAt')} IS NULL`, [comment.taskId, comment.sourceRef]);
                if (there.length) return SqlTasksStore.comment(there[0]);
            }
            await c.db.query(`INSERT INTO ${c.t('Comments')} (${SqlTasksStore.COMMENT_COLUMNS.map(c.q).join(', ')}) VALUES (${marks(9)})`, [
                comment.id, comment.taskId, comment.authorId, comment.body, comment.editedAt, comment.deletedAt, comment.createdAt, comment.updatedAt, comment.sourceRef ?? null,
            ]);
            await SqlTasksStore.writeActivity(c, [activity], comment.createdAt);
            await SqlTasksStore.writeMentions(c, mentions, comment.createdAt);
            await SqlTasksStore.writeWatchers(c, comment.taskId, watchers, comment.createdAt);
            return undefined;
        });
    }

    async getComment(id: string): Promise<CommentRecord | undefined> {
        return this.session(async ({ db, t, q }) => {
            const rows = await db.query<Row>(`SELECT ${SqlTasksStore.COMMENT_COLUMNS.map(q).join(', ')} FROM ${t('Comments')} WHERE ${q('Id')} = ?`, [id]);
            return rows.length ? SqlTasksStore.comment(rows[0]) : undefined;
        });
    }

    async updateComment(id: string, patch: { body?: string; editedAt?: string | null; deletedAt?: string | null }, activity: ActivityRecord, mentions: MentionRecord[], now: string): Promise<CommentRecord | undefined> {
        return this.tx(async (c) => {
            const { db, t, q } = c;
            const sets: string[] = [`${q('UpdatedAt')} = ?`];
            const values: unknown[] = [now];
            if (patch.body !== undefined) (sets.push(`${q('Body')} = ?`), values.push(patch.body));
            if (patch.editedAt !== undefined) (sets.push(`${q('EditedAt')} = ?`), values.push(patch.editedAt));
            if (patch.deletedAt !== undefined) (sets.push(`${q('DeletedAt')} = ?`), values.push(patch.deletedAt));
            await db.query(`UPDATE ${t('Comments')} SET ${sets.join(', ')} WHERE ${q('Id')} = ?`, [...values, id]);
            const rows = await db.query<Row>(`SELECT ${SqlTasksStore.COMMENT_COLUMNS.map(q).join(', ')} FROM ${t('Comments')} WHERE ${q('Id')} = ?`, [id]);
            if (!rows.length) return undefined;
            await SqlTasksStore.writeActivity(c, [activity], now);
            await SqlTasksStore.writeMentions(c, mentions, now);
            return SqlTasksStore.comment(rows[0]);
        });
    }

    async listComments(taskId: string, paging: PageRequest): Promise<Page<CommentRecord>> {
        return this.session(async ({ db, t, q }) => {
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Comments')} WHERE ${q('TaskId')} = ?`, [taskId]))[0]?.N);
            const p = SqlTasksStore.paging(db.dialect, paging);
            const rows = await db.query<Row>(`SELECT ${SqlTasksStore.COMMENT_COLUMNS.map(q).join(', ')} FROM ${t('Comments')} WHERE ${q('TaskId')} = ? ORDER BY ${q('CreatedAt')}, ${q('Id')}${p.sql}`, [taskId, ...p.params]);
            return { items: rows.map(SqlTasksStore.comment), total };
        });
    }

    async listActivity(taskId: string, paging: PageRequest): Promise<Page<ActivityRecord>> {
        return this.session(async ({ db, t, q }) => {
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Activity')} WHERE ${q('TaskId')} = ?`, [taskId]))[0]?.N);
            const p = SqlTasksStore.paging(db.dialect, paging);
            const rows = await db.query<Row>(`SELECT ${['Id', 'TaskId', 'ActorId', 'At', 'Kind', 'Field', 'From', 'To'].map(q).join(', ')} FROM ${t('Activity')} WHERE ${q('TaskId')} = ? ORDER BY ${q('At')} DESC, ${q('Id')} DESC${p.sql}`, [taskId, ...p.params]);
            return {
                total,
                items: rows.map((r) => ({ id: String(r.Id), taskId: String(r.TaskId), actorId: String(r.ActorId), at: String(r.At), kind: String(r.Kind) as ActivityRecord['kind'], field: str(r.Field), from: json(r.From), to: json(r.To) })),
            };
        });
    }

    async addWatchers(taskId: string, userIds: string[], now: string): Promise<void> {
        await this.tx((c) => SqlTasksStore.writeWatchers(c, taskId, userIds, now));
    }

    async removeWatcher(taskId: string, userId: string): Promise<void> {
        await this.session(({ db, t, q }) => db.query(`DELETE FROM ${t('Watchers')} WHERE ${q('TaskId')} = ? AND ${q('UserId')} = ?`, [taskId, userId]));
    }

    async listWatchers(taskId: string): Promise<string[]> {
        return this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT ${q('UserId')} FROM ${t('Watchers')} WHERE ${q('TaskId')} = ? ORDER BY ${q('UserId')}`, [taskId])).map((r) => String(r.UserId)));
    }

    async markMentionsRead(userId: string, scope: AccessScope, now: string, taskIds?: string[]): Promise<number> {
        return this.tx(async (c) => {
            const { db, t, q } = c;
            // Without task ids: the tasks of the scope that hold an unread mention of the user (a deleted task and one out of scope never)
            let ids = taskIds;
            if (!ids) {
                const { from, params } = SqlTasksStore.myWorkFrom(c, 'mentioned', { userId, scope, limit: 0, dueBefore: now });
                ids = (await db.query<Row>(`SELECT t.${q('Id')} AS ${q('Id')} ${from}`, params)).map((r) => String(r.Id));
            }
            let marked = 0;
            for (const part of chunks(ids)) {
                const where = `${q('UserId')} = ? AND ${q('ReadAt')} IS NULL AND ${q('TaskId')} IN (${marks(part.length)})`;
                const n = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Mentions')} WHERE ${where}`, [userId, ...part]))[0]?.N);
                if (!n) continue;
                await db.query(`UPDATE ${t('Mentions')} SET ${q('ReadAt')} = ?, ${q('UpdatedAt')} = ? WHERE ${where}`, [now, now, userId, ...part]);
                marked += n;
            }
            return marked;
        });
    }

    async claimReminderRun(day: string, now: string): Promise<boolean> {
        try {
            await this.session(({ db, t, q }) => db.query(`INSERT INTO ${t('ReminderRuns')} (${['Day', 'StartedAt', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES (?, ?, ?, ?)`, [day, now, now, now]));
            return true;
        } catch (err) {
            // The day is the primary key: a row that exists is the claim of another run
            if (isUniqueViolation(err)) return false;
            throw err;
        }
    }

    async pruneReminderRuns(before: string): Promise<number> {
        return this.session(async ({ db, t, q }) => {
            const n = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('ReminderRuns')} WHERE ${q('StartedAt')} < ?`, [before]))[0]?.N);
            if (n) await db.query(`DELETE FROM ${t('ReminderRuns')} WHERE ${q('StartedAt')} < ?`, [before]);
            return n;
        });
    }

    // ------------------------------------------------------------------ my work

    /** The tasks of one kind of My work: the FROM and WHERE (`t`, `p`, `st` joined), its parameters, and the time column of a mention. */
    private static myWorkFrom(c: Ctx, kind: MyWorkKind, query: MyWorkQuery): { from: string; params: unknown[]; at: string; atParams: unknown[] } {
        const { t, q } = c;
        const scope = SqlTasksStore.scope(c, query.scope);
        const joins = `FROM ${t('Tasks')} t JOIN ${t('Projects')} p ON p.${q('Id')} = t.${q('ProjectId')} JOIN ${t('Statuses')} st ON st.${q('Id')} = t.${q('StatusId')}`;
        const open = `t.${q('DeletedAt')} IS NULL AND st.${q('Category')} <> 'done' AND p.${q('ArchivedAt')} IS NULL AND ${scope.sql}`;
        const assigned = `EXISTS (SELECT 1 FROM ${t('Assignees')} a WHERE a.${q('TaskId')} = t.${q('Id')} AND a.${q('UserId')} = ?)`;
        switch (kind) {
            case 'assigned':
                return { from: `${joins} WHERE ${open} AND ${assigned}`, params: [...scope.params, query.userId], at: 't.' + q('CreatedAt'), atParams: [] };
            case 'due':
                return { from: `${joins} WHERE ${open} AND ${assigned} AND t.${q('DueAt')} IS NOT NULL AND t.${q('DueAt')} < ?`, params: [...scope.params, query.userId, query.dueBefore], at: 't.' + q('CreatedAt'), atParams: [] };
            case 'watching':
                return { from: `${joins} WHERE ${open} AND EXISTS (SELECT 1 FROM ${t('Watchers')} w WHERE w.${q('TaskId')} = t.${q('Id')} AND w.${q('UserId')} = ?)`, params: [...scope.params, query.userId], at: 't.' + q('CreatedAt'), atParams: [] };
            case 'mentioned': {
                const unread = `FROM ${t('Mentions')} m WHERE m.${q('TaskId')} = t.${q('Id')} AND m.${q('UserId')} = ? AND m.${q('ReadAt')} IS NULL`;
                return { from: `${joins} WHERE t.${q('DeletedAt')} IS NULL AND ${scope.sql} AND EXISTS (SELECT 1 ${unread})`, params: [...scope.params, query.userId], at: `(SELECT MAX(m.${q('At')}) ${unread})`, atParams: [query.userId] };
            }
        }
    }

    async myWork(kind: MyWorkKind, query: MyWorkQuery): Promise<MyWorkRow[]> {
        return this.session(async (c) => {
            const { db, q } = c;
            const { from, params, at, atParams } = SqlTasksStore.myWorkFrom(c, kind, query);
            // The time column of a mention carries its own parameter: in the select list, then in the order
            const select = `${SqlTasksStore.rowSelect(c)}, ${at} AS ${q('At')}`;
            const order = `${weightOf(q)} DESC, ${at} DESC, t.${q('Id')} ASC`;
            const lim = SqlTasksStore.limit(db.dialect, query.limit);
            const rows = await db.query<Row>(`SELECT ${select} ${from} ORDER BY ${order}${lim.sql}`, [...atParams, ...params, ...atParams, ...lim.params]);
            const tasks: TaskRow[] = await SqlTasksStore.hydrate(
                c,
                rows.map((r) => ({ ...SqlTasksStore.taskRow(r), subtaskCount: num(r.SubtaskCount), parentNumber: r.ParentNumber === null || r.ParentNumber === undefined ? null : num(r.ParentNumber) })),
            );
            return tasks.map((task, i) => ({ kind, task, at: kind === 'mentioned' ? String(rows[i].At) : null }));
        });
    }

    async myWorkCounts(query: MyWorkQuery): Promise<Record<MyWorkKind, number>> {
        return this.session(async (c) => {
            const out: Record<MyWorkKind, number> = { assigned: 0, due: 0, mentioned: 0, watching: 0 };
            for (const kind of Object.keys(out) as MyWorkKind[]) {
                const { from, params } = SqlTasksStore.myWorkFrom(c, kind, query);
                out[kind] = num((await c.db.query<Row>(`SELECT COUNT(*) AS ${c.q('N')} ${from}`, params))[0]?.N);
            }
            return out;
        });
    }
}
