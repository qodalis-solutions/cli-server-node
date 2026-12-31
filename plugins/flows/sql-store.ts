import type { FlowRecipe } from './store';
import { actorKeys, qdTableName, type QdTableNameOptions, type FlowActors, type FlowSignalResult, type PageRequest } from '@qodalis/server-abstractions';
import {
    QdMigrationRunner,
    codeSource,
    quoteIdent,
    columnExists,
    quoteTable,
    tableExists,
    type QdMigrationSource,
    type QdSqlConnection,
    type QdSqlDialect,
    type QdSqlSession,
} from '@qodalis/server-plugin-databases';
import type { ActionDefinition } from './actions/model';
import type { FlowDefinition } from './model';
import { isUniqueViolation } from './db-errors';
import type { FlowTaskRecord, FlowTaskStatus } from './tasks/model';
import {
    ACTIVE_RUN_STATUSES,
    CLAIM_CANDIDATE_FACTOR,
    FINISHED_RUN_STATUSES,
    FlowNameTakenError,
    PRUNE_BATCH_SIZE,
    SLOT_RUN_STATUSES,
    type FlowActionRecord,
    type FlowTaskMine,
    type FlowTaskQuery,
    type FlowListQuery,
    type FlowLimitColumns,
    type FlowListRow,
    type FlowPage,
    type FlowRecord,
    type FlowRunListRow,
    type FlowRunQuery,
    type FlowRunRecord,
    type FlowStatsQuery,
    type FlowStatsRows,
    type FlowRunState,
    type FlowRunStatus,
    type FlowRunStepRecord,
    type FlowEventWaitRow,
    type FlowEventWaitCount,
    type FlowStatePatch,
    type FlowsStore,
    type FlowTriggerError, type FlowTriggerRow,
    type FlowVersionListRow,
    type FlowVersionRecord,
} from './store';

/** The migration source of the flows tables (`qd-flows`). */
export const FLOWS_MIGRATION_SOURCE = 'qd-flows';

/** Base names of the tables; the full name is the prefix (default `Qd`) + `Flows`, `FlowVersions`, ... */
export const FLOWS_TABLES = ['Flows', 'FlowVersions', 'FlowRuns', 'FlowRunSteps', 'FlowActions', 'FlowTasks', 'FlowTaskActors', 'FlowHooks', 'FlowEventWaits'] as const;
type TableBase = (typeof FLOWS_TABLES)[number];

export interface FlowsTableOptions extends Pick<QdTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

const TYPES: Record<QdSqlDialect, { key: string; short: string; title: string; long: string; time: string; int: string }> = {
    postgres: { key: 'varchar(64)', short: 'varchar(200)', title: 'varchar(500)', long: 'text', time: 'varchar(30)', int: 'integer' },
    mysql: { key: 'varchar(64)', short: 'varchar(200)', title: 'varchar(500)', long: 'longtext', time: 'varchar(30)', int: 'int' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(200)', title: 'nvarchar(500)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int' },
    sqlite: { key: 'TEXT', short: 'TEXT', title: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
};

/** Whether an index exists (a migration step that can be run again after a partial failure on an engine whose DDL is not transactional guards every statement). */
async function indexExists(db: QdSqlSession, table: string, index: string, schema?: string): Promise<boolean> {
    switch (db.dialect) {
        case 'postgres':
            return (await db.query('SELECT 1 FROM pg_indexes WHERE tablename = ? AND indexname = ? AND schemaname = COALESCE(?, current_schema())', [table, index, schema ?? null])).length > 0;
        case 'mysql':
            return (await db.query('SELECT 1 FROM information_schema.statistics WHERE table_name = ? AND index_name = ? AND table_schema = DATABASE()', [table, index])).length > 0;
        case 'mssql':
            return (await db.query('SELECT 1 AS x FROM sys.indexes WHERE name = ? AND object_id = OBJECT_ID(?)', [index, schema ? `${schema}.${table}` : table])).length > 0;
        case 'sqlite':
            return (await db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = ?", [index, table])).length > 0;
    }
}

function tableNames(options: FlowsTableOptions): Record<TableBase, string> {
    return Object.fromEntries(FLOWS_TABLES.map((base) => [base, qdTableName(base, options)])) as Record<TableBase, string>;
}

/** The flows tables as migrations (source `qd-flows`, migration `1`). */
export function flowsMigrations(options: FlowsTableOptions = {}): QdMigrationSource {
    const names = tableNames(options);
    const schema = options.schema;
    return codeSource(FLOWS_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'flows tables',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const qt = (base: TableBase) => quoteTable(d, names[base], schema);
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                const index = (base: TableBase, name: string, columns: string[]) => `CREATE INDEX ${q(`IX_${names[base]}_${name}`)} ON ${qt(base)} (${columns.map(q).join(', ')})`;
                const unique = (base: TableBase, name: string, column: string, notNull = false) =>
                    `CREATE UNIQUE INDEX ${q(`UX_${names[base]}_${name}`)} ON ${qt(base)} (${q(column)})${notNull && d !== 'mysql' ? ` WHERE ${q(column)} IS NOT NULL` : ''}`;
                const create = async (base: TableBase, columns: string[], primaryKey: string[], indexes: string[] = []) => {
                    const table = names[base];
                    if (await tableExists(db, table, schema)) return;
                    await db.exec(`CREATE TABLE ${qt(base)} (${[...columns, `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${primaryKey.map(q).join(', ')})`].join(', ')})`);
                    for (const statement of indexes) await db.exec(statement);
                };
                await create(
                    'Flows',
                    [
                        col('Id', t.key), col('Name', t.short), col('Title', t.title), col('Description', t.long), col('Enabled', t.int), col('DraftJson', t.long), col('DraftRevision', t.int),
                        col('PublishedVersion', t.int, true), col('DraftChanged', t.int), col('TriggerType', t.key), col('TriggerEvent', t.short, true), col('TriggerCron', t.short, true), col('TriggerTimeZone', t.short, true),
                        col('TriggerFilter', t.long, true), col('MaxConcurrentRuns', t.int), col('Overlap', t.key), col('MaxQueued', t.int),
                        col('Origin', t.key), col('OriginSource', t.short, true), col('OriginDetail', t.title, true), col('ContentHash', t.key, true), col('Missing', t.int), col('EnabledBySource', t.int),
                        col('LastRunId', t.key, true), col('LastRunStatus', t.key, true), col('LastRunAt', t.time, true),
                        col('CreatedAt', t.time), col('CreatedBy', t.short, true), col('UpdatedAt', t.time), col('UpdatedBy', t.short, true),
                    ],
                    ['Id'],
                    [unique('Flows', 'Name', 'Name')],
                );
                await create(
                    'FlowVersions',
                    [col('FlowId', t.key), col('Version', t.int), col('DefinitionJson', t.long), col('Note', t.title, true), col('PublishedAt', t.time), col('PublishedBy', t.short, true)],
                    ['FlowId', 'Version'],
                );
                await create(
                    'FlowRuns',
                    [
                        col('Id', t.key), col('FlowId', t.key), col('FlowName', t.short), col('FlowVersion', t.int), col('Status', t.key), col('TriggerJson', t.long), col('InputJson', t.long), col('StateJson', t.long),
                        col('OutputJson', t.long, true), col('ErrorJson', t.long, true), col('DraftDefinitionJson', t.long, true), col('CorrelationId', t.short), col('Hops', t.int), col('DedupKey', t.short, true),
                        col('CancelRequested', t.int), col('StartedBy', t.title, true), col('CreatedAt', t.time), col('StartedAt', t.time, true), col('CompletedAt', t.time, true), col('WakeAt', t.time, true),
                        col('ClaimToken', t.key, true), col('LeaseUntil', t.time, true),
                    ],
                    ['Id'],
                    [unique('FlowRuns', 'DedupKey', 'DedupKey', true), index('FlowRuns', 'Status_WakeAt', ['Status', 'WakeAt']), index('FlowRuns', 'Status_CreatedAt', ['Status', 'CreatedAt']), index('FlowRuns', 'Status_FlowId', ['Status', 'FlowId']), index('FlowRuns', 'FlowId_CreatedAt', ['FlowId', 'CreatedAt']), index('FlowRuns', 'CompletedAt', ['CompletedAt']), index('FlowRuns', 'CreatedAt', ['CreatedAt'])],
                );
                await create(
                    'FlowRunSteps',
                    [
                        col('RunId', t.key), col('Seq', t.int), col('NodeId', t.key), col('Type', t.short), col('Status', t.key), col('Visit', t.int), col('Attempt', t.int), col('Port', t.short, true),
                        col('InputJson', t.long, true), col('OutputJson', t.long, true), col('ErrorJson', t.long, true), col('StartedAt', t.time), col('CompletedAt', t.time, true),
                    ],
                    ['RunId', 'Seq'],
                );
            },
            down: async (db) => {
                for (const base of [...FLOWS_TABLES].reverse()) {
                    if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names[base], schema)}`);
                }
            },
        },
        {
            id: '2',
            name: 'custom actions',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const table = names.FlowActions;
                if (await tableExists(db, table, schema)) return;
                const qt = quoteTable(d, table, schema);
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                await db.exec(
                    `CREATE TABLE ${qt} (${[col('Id', t.key), col('Name', t.short), col('Title', t.title), col('GroupName', t.short), col('DefinitionJson', t.long), col('Revision', t.int), col('CreatedAt', t.time), col('CreatedBy', t.short, true), col('UpdatedAt', t.time), col('UpdatedBy', t.short, true), `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${q('Id')})`].join(', ')})`,
                );
                await db.exec(`CREATE UNIQUE INDEX ${q(`UX_${table}_Name`)} ON ${qt} (${q('Name')})`);
            },
            down: async (db) => {
                if (await tableExists(db, names.FlowActions, schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names.FlowActions, schema)}`);
            },
        },
        {
            id: '3',
            name: 'tasks for people',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const qt = (table: string) => quoteTable(d, table, schema);
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                if (!(await tableExists(db, names.FlowTasks, schema))) {
                    const table = names.FlowTasks;
                    await db.exec(
                        `CREATE TABLE ${qt(table)} (${[
                            col('Id', t.key), col('RunId', t.key), col('FlowId', t.key), col('FlowName', t.short), col('NodeId', t.key), col('Visit', t.int), col('Title', t.title), col('Description', t.long, true),
                            col('FormJson', t.long, true), col('OutcomesJson', t.long), col('ActorsJson', t.long), col('Status', t.key), col('ClaimedBy', t.short, true), col('ClaimedByName', t.short, true), col('ClaimedAt', t.time, true),
                            col('CompletedBy', t.short, true), col('CompletedByName', t.short, true), col('CompletedAt', t.time, true), col('Outcome', t.short, true), col('ValuesJson', t.long, true), col('Comment', t.long, true),
                            col('DueAt', t.time, true), col('RemindAt', t.time, true), col('CreatedAt', t.time), `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${q('Id')})`,
                        ].join(', ')})`,
                    );
                    await db.exec(`CREATE UNIQUE INDEX ${q(`UX_${table}_Visit`)} ON ${qt(table)} (${q('RunId')}, ${q('NodeId')}, ${q('Visit')})`);
                    await db.exec(`CREATE INDEX ${q(`IX_${table}_Status_DueAt`)} ON ${qt(table)} (${q('Status')}, ${q('DueAt')})`);
                    await db.exec(`CREATE INDEX ${q(`IX_${table}_Status_CreatedAt`)} ON ${qt(table)} (${q('Status')}, ${q('CreatedAt')})`);
                    await db.exec(`CREATE INDEX ${q(`IX_${table}_RunId`)} ON ${qt(table)} (${q('RunId')})`);
                    await db.exec(`CREATE INDEX ${q(`IX_${table}_ClaimedBy`)} ON ${qt(table)} (${q('ClaimedBy')})`);
                }
                if (!(await tableExists(db, names.FlowTaskActors, schema))) {
                    const table = names.FlowTaskActors;
                    await db.exec(`CREATE TABLE ${qt(table)} (${[col('TaskId', t.key), col('Kind', t.key), col('Value', t.short), `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${q('TaskId')}, ${q('Kind')}, ${q('Value')})`].join(', ')})`);
                    await db.exec(`CREATE INDEX ${q(`IX_${table}_Kind_Value`)} ON ${qt(table)} (${q('Kind')}, ${q('Value')})`);
                }
            },
            down: async (db) => {
                for (const base of ['FlowTaskActors', 'FlowTasks'] as const) if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names[base], schema)}`);
            },
        },
        {
            id: '4',
            name: 'who may start a flow',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                // SQL Server has no COLUMN keyword in ADD
                await db.exec(`ALTER TABLE ${quoteTable(d, names.Flows, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, 'RunnersJson')} ${t.long} NULL`);
            },
            down: async (db) => {
                const d = db.dialect;
                await db.exec(`ALTER TABLE ${quoteTable(d, names.Flows, schema)} DROP COLUMN ${quoteIdent(d, 'RunnersJson')}`);
            },
        },
        {
            id: '5',
            name: 'webhook tokens',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const table = names.FlowHooks;
                if (await tableExists(db, table, schema)) return;
                await db.exec(`CREATE TABLE ${quoteTable(d, table, schema)} (${q('Token')} ${t.key} NOT NULL, ${q('FlowId')} ${t.key} NOT NULL, ${q('CreatedAt')} ${t.time} NOT NULL, CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${q('Token')}))`);
                await db.exec(`CREATE UNIQUE INDEX ${q(`UX_${table}_FlowId`)} ON ${quoteTable(d, table, schema)} (${q('FlowId')})`);
            },
            down: async (db) => {
                if (await tableExists(db, names.FlowHooks, schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names.FlowHooks, schema)}`);
            },
        },
        {
            id: '6',
            name: 'signals that came before their step parked',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                await db.exec(`ALTER TABLE ${quoteTable(d, names.FlowRuns, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, 'PendingJson')} ${t.long} NULL`);
            },
            down: async (db) => {
                await db.exec(`ALTER TABLE ${quoteTable(db.dialect, names.FlowRuns, schema)} DROP COLUMN ${quoteIdent(db.dialect, 'PendingJson')}`);
            },
        },
        {
            id: '8',
            name: 'what a waiting run waits for, kept for the list',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const add = (name: string, type: string) => db.exec(`ALTER TABLE ${quoteTable(d, names.FlowRuns, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, name)} ${type} NULL`);
                await add('WaitRef', t.short);
                await add('WaitDetail', t.title);
            },
            down: async (db) => {
                for (const name of ['WaitRef', 'WaitDetail']) await db.exec(`ALTER TABLE ${quoteTable(db.dialect, names.FlowRuns, schema)} DROP COLUMN ${quoteIdent(db.dialect, name)}`);
            },
        },
        {
            id: '10',
            name: 'the facts of a wait as data',
            up: async (db) => {
                const d = db.dialect;
                await db.exec(`ALTER TABLE ${quoteTable(d, names.FlowRuns, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, 'WaitDataJson')} ${TYPES[d].long} NULL`);
            },
            down: async (db) => {
                await db.exec(`ALTER TABLE ${quoteTable(db.dialect, names.FlowRuns, schema)} DROP COLUMN ${quoteIdent(db.dialect, 'WaitDataJson')}`);
            },
        },
        {
            id: '9',
            name: 'runs waiting for an event',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const table = names.FlowEventWaits;
                if (await tableExists(db, table, schema)) return;
                const qt = quoteTable(d, table, schema);
                await db.exec(
                    `CREATE TABLE ${qt} (${q('Id')} ${t.key} NOT NULL, ${q('RunId')} ${t.key} NOT NULL, ${q('StepId')} ${t.key} NOT NULL, ${q('TokenId')} ${t.key} NOT NULL, ${q('Type')} ${t.short} NOT NULL, ${q('MatchJson')} ${t.long} NOT NULL, ${q('CreatedAt')} ${t.time} NOT NULL, CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${q('Id')}))`,
                );
                await db.exec(`CREATE INDEX ${q(`IX_${table}_Type`)} ON ${qt} (${q('Type')})`);
                await db.exec(`CREATE INDEX ${q(`IX_${table}_RunId`)} ON ${qt} (${q('RunId')})`);
            },
            down: async (db) => {
                if (await tableExists(db, names.FlowEventWaits, schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names.FlowEventWaits, schema)}`);
            },
        },
        {
            id: '7',
            name: 'why a run waits, and debug runs',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const add = (table: string, name: string, type: string) => db.exec(`ALTER TABLE ${quoteTable(d, table, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, name)} ${type} NULL`);
                await add(names.FlowRuns, 'Debug', t.int);
                await add(names.FlowRuns, 'WaitKind', t.key);
                await add(names.FlowRuns, 'WaitNodeId', t.key);
                await add(names.FlowRuns, 'WaitSince', t.time);
                await add(names.FlowRunSteps, 'TraceJson', t.long);
            },
            down: async (db) => {
                const drop = (table: string, name: string) => db.exec(`ALTER TABLE ${quoteTable(db.dialect, table, schema)} DROP COLUMN ${quoteIdent(db.dialect, name)}`);
                for (const name of ['Debug', 'WaitKind', 'WaitNodeId', 'WaitSince']) await drop(names.FlowRuns, name);
                await drop(names.FlowRunSteps, 'TraceJson');
            },
        },
        {
            id: '11',
            name: 'the last trigger error of a flow',
            up: async (db) => {
                const d = db.dialect;
                await db.exec(`ALTER TABLE ${quoteTable(d, names.Flows, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, 'LastTriggerErrorJson')} ${TYPES[d].long} NULL`);
            },
            down: async (db) => {
                await db.exec(`ALTER TABLE ${quoteTable(db.dialect, names.Flows, schema)} DROP COLUMN ${quoteIdent(db.dialect, 'LastTriggerErrorJson')}`);
            },
        },
        {
            id: '12',
            name: 'the scope of a flow (what it belongs to)',
            up: async (db) => {
                const d = db.dialect;
                const add = (column: string) => `ALTER TABLE ${quoteTable(d, names.Flows, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, column)} ${TYPES[d].short} NULL`;
                // every statement guarded: MySQL commits DDL at once, so a step that stopped half way is run again from where it stopped
                if (!(await columnExists(db, names.Flows, 'ScopePlugin', schema))) await db.exec(add('ScopePlugin'));
                if (!(await columnExists(db, names.Flows, 'ScopeId', schema))) await db.exec(add('ScopeId'));
                if (!(await indexExists(db, names.Flows, `IX_${names.Flows}_Scope`, schema))) await db.exec(`CREATE INDEX ${quoteIdent(d, `IX_${names.Flows}_Scope`)} ON ${quoteTable(d, names.Flows, schema)} (${quoteIdent(d, 'ScopePlugin')}, ${quoteIdent(d, 'ScopeId')})`);
            },
            down: async (db) => {
                const d = db.dialect;
                await db.exec(`DROP INDEX ${quoteIdent(d, `IX_${names.Flows}_Scope`)}${d === 'mysql' || d === 'mssql' ? ` ON ${quoteTable(d, names.Flows, schema)}` : ''}`);
                await db.exec(`ALTER TABLE ${quoteTable(d, names.Flows, schema)} DROP COLUMN ${quoteIdent(d, 'ScopeId')}`);
                await db.exec(`ALTER TABLE ${quoteTable(d, names.Flows, schema)} DROP COLUMN ${quoteIdent(d, 'ScopePlugin')}`);
            },
        },
        {
            id: '13',
            name: 'what a plugin made a flow from (recipe)',
            up: async (db) => {
                const d = db.dialect;
                if (await columnExists(db, names.Flows, 'RecipeJson', schema)) return;
                await db.exec(`ALTER TABLE ${quoteTable(d, names.Flows, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, 'RecipeJson')} ${TYPES[d].long} NULL`);
            },
            down: async (db) => {
                await db.exec(`ALTER TABLE ${quoteTable(db.dialect, names.Flows, schema)} DROP COLUMN ${quoteIdent(db.dialect, 'RecipeJson')}`);
            },
        },
    ], { tables: Object.values(names) });
}

interface PendingSignal {
    nodeId: string;
    visit: number;
    result: FlowSignalResult;
}

const TX: Record<QdSqlDialect, { begin: string; commit: string; rollback: string }> = {
    postgres: { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mysql: { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mssql: { begin: 'BEGIN TRANSACTION', commit: 'COMMIT TRANSACTION', rollback: 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' },
    sqlite: { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' },
};

type Row = Record<string, unknown>;
type Table = (base: TableBase) => string;
type Quote = (name: string) => string;

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => Number(v) || 0;
const flag = (v: unknown): boolean => Number(v) === 1 || v === true;
const bit = (v: boolean): number => (v ? 1 : 0);
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v));
const json = <T>(v: unknown, fallback: T): T => {
    try {
        return v === null || v === undefined ? fallback : (JSON.parse(String(v)) as T);
    } catch {
        return fallback;
    }
};
const stringify = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));
const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
/** `!` is the escape character in every dialect (a backslash is one in some and a literal in others, and MySQL rejects it in ESCAPE). */
const likeEscape = (text: string) => text.replace(/[!%_]/g, (c) => `!${c}`);

/** The columns of a flow row that are not documents (a list reads these). */
const FLOW_LIST_COLUMNS = [
    'Id', 'Name', 'Title', 'Description', 'Enabled', 'PublishedVersion', 'DraftChanged', 'TriggerType', 'TriggerEvent', 'TriggerCron', 'TriggerTimeZone', 'TriggerFilter', 'MaxConcurrentRuns', 'Overlap', 'MaxQueued', 'RunnersJson', 'ScopePlugin', 'ScopeId', 'Origin', 'OriginSource', 'OriginDetail', 'RecipeJson',
    'ContentHash', 'Missing', 'EnabledBySource', 'LastTriggerErrorJson', 'LastRunId', 'LastRunStatus', 'LastRunAt', 'CreatedAt', 'CreatedBy', 'UpdatedAt', 'UpdatedBy',
] as const;
/** The columns of a run row that are not documents (a list reads these; `ErrorJson` is small and shown). */
const RUN_LIST_COLUMNS = ['Id', 'FlowId', 'FlowName', 'FlowVersion', 'Status', 'ErrorJson', 'CorrelationId', 'Hops', 'CancelRequested', 'StartedBy', 'CreatedAt', 'StartedAt', 'CompletedAt', 'Debug', 'WaitKind', 'WaitNodeId', 'WaitSince', 'WakeAt', 'WaitRef', 'WaitDetail', 'WaitDataJson'] as const;
const VERSION_LIST_COLUMNS = ['FlowId', 'Version', 'Note', 'PublishedAt', 'PublishedBy'] as const;

export interface SqlFlowsStoreOptions extends FlowsTableOptions {
    connection: QdSqlConnection;
    /** The migration history tables when they are not named like the flows tables: the databases plugin's. */
    history?: FlowsTableOptions;
}

/**
 * Flows in a database (PostgreSQL, MySQL, SQL Server, SQLite): `QdFlows` and its siblings, created by the migration
 * source `qd-flows` when the store is created. Dates are ISO 8601 UTC text, documents JSON text.
 */
export class SqlFlowsStore implements FlowsStore {
    readonly kind = 'sql' as const;
    readonly migrationSource: QdMigrationSource;
    readonly connection: QdSqlConnection;
    private readonly names: Record<TableBase, string>;
    private readonly schema?: string;
    private readonly _ready: Promise<void>;

    constructor(options: SqlFlowsStoreOptions) {
        this.connection = options.connection;
        this.schema = options.schema;
        this.names = tableNames(options);
        this.migrationSource = flowsMigrations(options);
        const history = options.history ?? options;
        const runner = new QdMigrationRunner('flows', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this._ready = runner.up({ trigger: 'startup', wait: true }).then((run) => {
            if ('status' in run && run.status === 'failed') throw new Error(`flows schema: ${run.error}`);
        });
        this._ready.catch(() => undefined);
    }

    ready(): Promise<void> {
        return this._ready;
    }

    async close(): Promise<void> {}

    private async session<T>(fn: (db: QdSqlSession, t: Table, q: Quote) => Promise<T>): Promise<T> {
        await this._ready;
        return this.connection.session((db) => fn(db, (base) => quoteTable(db.dialect, this.names[base], this.schema), (name) => quoteIdent(db.dialect, name)));
    }

    private async tx<T>(fn: (db: QdSqlSession, t: Table, q: Quote) => Promise<T>): Promise<T> {
        return this.session(async (db, t, q) => {
            const tx = TX[db.dialect];
            await db.exec(tx.begin);
            try {
                const result = await fn(db, t, q);
                await db.exec(tx.commit);
                return result;
            } catch (err) {
                await db.exec(tx.rollback).catch(() => undefined);
                throw err;
            }
        });
    }

    private static paging(dialect: QdSqlDialect, paging: PageRequest): { sql: string; params: number[] } {
        if (dialect === 'mssql') return { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [paging.skip, paging.size] };
        return { sql: ' LIMIT ? OFFSET ?', params: [paging.size, paging.skip] };
    }

    /** A row lock for a statement that reads before it writes (the other dialects serialize or lock on write). */
    private static lock(dialect: QdSqlDialect): { hint: string; suffix: string } {
        return { hint: dialect === 'mssql' ? ' WITH (UPDLOCK, HOLDLOCK)' : '', suffix: dialect === 'postgres' || dialect === 'mysql' ? ' FOR UPDATE' : '' };
    }

    private static cols(q: Quote, names: readonly string[]): string {
        return names.map((n) => q(n)).join(', ');
    }

    // ------------------------------------------------------------------ flows

    private static listRow(r: Row): FlowListRow {
        const lastRunId = str(r.LastRunId);
        return {
            id: String(r.Id),
            name: String(r.Name),
            title: String(r.Title ?? ''),
            description: String(r.Description ?? ''),
            enabled: flag(r.Enabled),
            publishedVersion: r.PublishedVersion === null || r.PublishedVersion === undefined ? null : num(r.PublishedVersion),
            hasDraftChanges: flag(r.DraftChanged),
            trigger: {
                type: String(r.TriggerType),
                ...(str(r.TriggerEvent) ? { event: String(r.TriggerEvent) } : {}),
                ...(str(r.TriggerFilter) ? { filter: String(r.TriggerFilter) } : {}),
                ...(str(r.TriggerCron) ? { cron: String(r.TriggerCron) } : {}),
                ...(str(r.TriggerTimeZone) ? { timeZone: String(r.TriggerTimeZone) } : {}),
            },
            limits: SqlFlowsStore.limits(r),
            runners: json<FlowActors | null>(r.RunnersJson, null),
            scope: str(r.ScopePlugin) && str(r.ScopeId) ? { plugin: String(r.ScopePlugin), id: String(r.ScopeId) } : null,
            origin: String(r.Origin) === 'code' ? 'code' : 'ui',
            originSource: str(r.OriginSource),
            originDetail: str(r.OriginDetail),
            ...(str(r.RecipeJson) ? { recipe: json<FlowRecipe | null>(r.RecipeJson, null) } : {}),
            contentHash: str(r.ContentHash),
            missing: flag(r.Missing),
            enabledBySource: flag(r.EnabledBySource),
            ...(SqlFlowsStore.triggerError(r) ? { lastTriggerError: SqlFlowsStore.triggerError(r) } : {}),
            lastRun: lastRunId ? { id: lastRunId, status: String(r.LastRunStatus), startedAt: iso(r.LastRunAt) ?? '' } : null,
            createdAt: iso(r.CreatedAt) ?? '',
            createdBy: str(r.CreatedBy),
            updatedAt: iso(r.UpdatedAt) ?? '',
            updatedBy: str(r.UpdatedBy),
        };
    }

    private static triggerError(r: Row): FlowTriggerError | null {
        return json<FlowTriggerError | null>(r.LastTriggerErrorJson, null);
    }

    private static limits(r: Row): FlowLimitColumns {
        return { maxConcurrentRuns: num(r.MaxConcurrentRuns) || 10, overlap: String(r.Overlap) === 'skip' ? 'skip' : 'queue', maxQueued: num(r.MaxQueued) || 1000 };
    }

    private static flow(r: Row): FlowRecord {
        return { ...SqlFlowsStore.listRow(r), draft: json<FlowDefinition>(r.DraftJson, { schema: 1, nodes: [], edges: [] }), draftRevision: num(r.DraftRevision) };
    }

    /** The columns `updateFlow` and `insertFlow` write (the last run is moved by the runs). */
    private static flowFields(f: FlowRecord): Array<[string, unknown]> {
        return [
            ['Name', f.name], ['Title', f.title], ['Description', f.description], ['Enabled', bit(f.enabled)], ['DraftJson', JSON.stringify(f.draft)], ['PublishedVersion', f.publishedVersion],
            ['DraftChanged', bit(f.hasDraftChanges)], ['TriggerType', f.trigger.type], ['TriggerEvent', f.trigger.event ?? null], ['TriggerFilter', f.trigger.filter ?? null], ['MaxConcurrentRuns', f.limits.maxConcurrentRuns], ['Overlap', f.limits.overlap], ['MaxQueued', f.limits.maxQueued], ['RunnersJson', f.runners ? JSON.stringify(f.runners) : null], ['ScopePlugin', f.scope?.plugin ?? null], ['ScopeId', f.scope?.id ?? null], ['TriggerCron', f.trigger.cron ?? null], ['TriggerTimeZone', f.trigger.timeZone ?? null],
            ['Origin', f.origin], ['OriginSource', f.originSource], ['OriginDetail', f.originDetail], ['RecipeJson', f.recipe ? JSON.stringify(f.recipe) : null], ['ContentHash', f.contentHash], ['Missing', bit(f.missing)], ['EnabledBySource', bit(f.enabledBySource)],
            ['UpdatedAt', f.updatedAt], ['UpdatedBy', f.updatedBy],
        ];
    }

    async listFlows(query: FlowListQuery): Promise<FlowPage<FlowListRow>> {
        return this.session(async (db, t, q) => {
            const where: string[] = [];
            const params: unknown[] = [];
            if (query.q?.trim()) {
                const like = `%${likeEscape(query.q.trim().toLowerCase())}%`;
                where.push(`(LOWER(${q('Name')}) LIKE ? ESCAPE '!' OR LOWER(${q('Title')}) LIKE ? ESCAPE '!')`);
                params.push(like, like);
            }
            if (query.enabled !== undefined) {
                where.push(`${q('Enabled')} = ?`);
                params.push(bit(query.enabled));
            }
            if (query.origin) {
                if (query.origin === 'ui' || query.origin === 'code') where.push(`${q('Origin')} = ?`);
                else where.push(`${q('OriginSource')} = ?`);
                params.push(query.origin);
            }
            if (query.scope) {
                where.push(`${q('ScopePlugin')} = ? AND ${q('ScopeId')} = ?`);
                params.push(query.scope.plugin, query.scope.id);
            }
            const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Flows')}${clause}`, params))[0]?.N);
            const p = SqlFlowsStore.paging(db.dialect, query.paging);
            const rows = await db.query<Row>(`SELECT ${SqlFlowsStore.cols(q, FLOW_LIST_COLUMNS)} FROM ${t('Flows')}${clause} ORDER BY ${q('Name')}${p.sql}`, [...params, ...p.params]);
            return { items: rows.map(SqlFlowsStore.listRow), total };
        });
    }

    // ------------------------------------------------------------------ tasks

    /** An open task past its due time reads as `expired` (the transition itself is written by the sweep or an action). */
    private static asRead(task: FlowTaskRecord, now?: string): FlowTaskRecord {
        return now && task.status === 'open' && task.dueAt && task.dueAt <= now ? { ...task, status: 'expired' } : task;
    }

    private static task(r: Row): FlowTaskRecord {
        const who = (id: unknown, name: unknown) => (id === null || id === undefined ? null : { id: String(id), name: String(name ?? id) });
        return {
            id: String(r.Id), runId: String(r.RunId), flowId: String(r.FlowId), flowName: String(r.FlowName), nodeId: String(r.NodeId), visit: num(r.Visit), title: String(r.Title), description: str(r.Description),
            form: json(r.FormJson, []), outcomes: json(r.OutcomesJson, []), actors: json(r.ActorsJson, {}), status: String(r.Status) as FlowTaskRecord['status'],
            claimedBy: who(r.ClaimedBy, r.ClaimedByName), claimedAt: str(r.ClaimedAt), completedBy: who(r.CompletedBy, r.CompletedByName), completedAt: str(r.CompletedAt), outcome: str(r.Outcome),
            values: json(r.ValuesJson, null), comment: str(r.Comment), dueAt: str(r.DueAt), remindAt: str(r.RemindAt), createdAt: String(r.CreatedAt),
        };
    }

    private static async writeActors(db: QdSqlSession, t: Table, q: Quote, taskId: string, actors: FlowActors): Promise<void> {
        await db.query(`DELETE FROM ${t('FlowTaskActors')} WHERE ${q('TaskId')} = ?`, [taskId]);
        for (const k of actorKeys(actors)) await db.query(`INSERT INTO ${t('FlowTaskActors')} (${q('TaskId')}, ${q('Kind')}, ${q('Value')}) VALUES (?, ?, ?)`, [taskId, k.kind, k.value]);
    }

    async insertTask(task: FlowTaskRecord): Promise<boolean> {
        try {
            return await this.tx(async (db, t, q) => {
                const existing = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('FlowTasks')} WHERE ${q('RunId')} = ? AND ${q('NodeId')} = ? AND ${q('Visit')} = ?`, [task.runId, task.nodeId, task.visit]);
                if (existing.length) return false;
                // A task made for a run that ended meanwhile is closed at once (the run is read under its lock, so the end cannot slip between)
                const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
                const owner = (await db.query<Row>(`SELECT ${q('Status')} FROM ${t('FlowRuns')}${hint} WHERE ${q('Id')} = ?${suffix}`, [task.runId]))[0];
                if (owner && FINISHED_RUN_STATUSES.includes(String(owner.Status) as never)) task = { ...task, status: 'cancelled', completedAt: task.createdAt, remindAt: null };
                const cols = ['Id', 'RunId', 'FlowId', 'FlowName', 'NodeId', 'Visit', 'Title', 'Description', 'FormJson', 'OutcomesJson', 'ActorsJson', 'Status', 'DueAt', 'RemindAt', 'CreatedAt'];
                await db.query(`INSERT INTO ${t('FlowTasks')} (${SqlFlowsStore.cols(q, cols)}) VALUES (${marks(cols.length)})`, [
                    task.id, task.runId, task.flowId, task.flowName, task.nodeId, task.visit, task.title, task.description, JSON.stringify(task.form), JSON.stringify(task.outcomes), JSON.stringify(task.actors), task.status, task.dueAt, task.remindAt, task.createdAt,
                ]);
                if (task.status !== 'open') await db.query(`UPDATE ${t('FlowTasks')} SET ${q('CompletedAt')} = ? WHERE ${q('Id')} = ?`, [task.completedAt, task.id]);
                await SqlFlowsStore.writeActors(db, t, q, task.id, task.actors);
                return true;
            });
        } catch (err) {
            if (isUniqueViolation(err)) return false;
            throw err;
        }
    }

    async getTask(id: string): Promise<FlowTaskRecord | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowTasks')} WHERE ${q('Id')} = ?`, [id]);
            return rows.length ? SqlFlowsStore.task(rows[0]) : undefined;
        });
    }

    async getTaskByVisit(runId: string, nodeId: string, visit: number): Promise<FlowTaskRecord | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowTasks')} WHERE ${q('RunId')} = ? AND ${q('NodeId')} = ? AND ${q('Visit')} = ?`, [runId, nodeId, visit]);
            return rows.length ? SqlFlowsStore.task(rows[0]) : undefined;
        });
    }

    /** `Status = ...` and the "mine" test: an actor row with one of the keys (the (Kind, Value) index) or a claim by the user. */
    private static taskWhere(q: Quote, t: Table, status: FlowTaskStatus[] | undefined, flow: string | undefined, mine: FlowTaskMine | undefined, run?: string, now?: string): { clause: string; params: unknown[] } {
        const where: string[] = [];
        const params: unknown[] = [];
        if (status?.length && !now) (where.push(`${q('Status')} IN (${marks(status.length)})`), params.push(...status));
        else if (status?.length) {
            // Reads never write: an open task past its due time is `expired` here, one statement, served by (Status, DueAt)
            const parts: string[] = [];
            for (const s of status) {
                if (s === 'open') (parts.push(`(${q('Status')} = 'open' AND (${q('DueAt')} IS NULL OR ${q('DueAt')} > ?))`), params.push(now));
                else if (s === 'expired') (parts.push(`(${q('Status')} = 'expired' OR (${q('Status')} = 'open' AND ${q('DueAt')} <= ?))`), params.push(now));
                else (parts.push(`${q('Status')} = ?`), params.push(s));
            }
            where.push(`(${parts.join(' OR ')})`);
        }
        if (flow) (where.push(`(${q('FlowId')} = ? OR ${q('FlowName')} = ?)`), params.push(flow, flow));
        if (run) (where.push(`${q('RunId')} = ?`), params.push(run));
        if (mine) {
            // The tasks named by the actor rows of the keys ((Kind, Value) index), or claimed by the user (ClaimedBy index)
            const keyTests = mine.keys.map(() => `(${q('Kind')} = ? AND ${q('Value')} = ?)`);
            const named = keyTests.length ? `${q('Id')} IN (SELECT ${q('TaskId')} FROM ${t('FlowTaskActors')} WHERE ${keyTests.join(' OR ')}) OR ` : '';
            where.push(`(${named}${q('ClaimedBy')} = ?)`);
            params.push(...mine.keys.flatMap((k) => [k.kind, k.value]), mine.userId);
        }
        return { clause: where.length ? ` WHERE ${where.join(' AND ')}` : '', params };
    }

    async listTasks(query: FlowTaskQuery): Promise<FlowPage<FlowTaskRecord>> {
        return this.session(async (db, t, q) => {
            const status = query.status === undefined ? undefined : Array.isArray(query.status) ? query.status : [query.status];
            const w = SqlFlowsStore.taskWhere(q, t, status, query.flow, query.mine, query.run, query.now);
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('FlowTasks')}${w.clause}`, w.params))[0]?.N);
            const p = SqlFlowsStore.paging(db.dialect, query.paging);
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowTasks')}${w.clause} ORDER BY ${q('CreatedAt')} DESC, ${q('Id')} DESC${p.sql}`, [...w.params, ...p.params]);
            return { items: rows.map((r) => SqlFlowsStore.asRead(SqlFlowsStore.task(r), query.now)), total };
        });
    }

    async countTasks(mine: FlowTaskMine, now?: string): Promise<{ open: number; claimedByMe: number; claimedByOthers: number }> {
        return this.session(async (db, t, q) => {
            const w = SqlFlowsStore.taskWhere(q, t, ['open'], undefined, mine, undefined, now);
            const row = (await db.query<Row>(`SELECT COUNT(*) AS ${q('N')}, SUM(CASE WHEN ${q('ClaimedBy')} = ? THEN 1 ELSE 0 END) AS ${q('C')}, SUM(CASE WHEN ${q('ClaimedBy')} IS NOT NULL AND ${q('ClaimedBy')} <> ? THEN 1 ELSE 0 END) AS ${q('O')} FROM ${t('FlowTasks')}${w.clause}`, [mine.userId, mine.userId, ...w.params]))[0];
            return { open: num(row?.N), claimedByMe: num(row?.C), claimedByOthers: num(row?.O) };
        });
    }

    async openTaskPermissions(): Promise<string[]> {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT DISTINCT a.${q('Value')} AS ${q('V')} FROM ${t('FlowTaskActors')} a WHERE a.${q('Kind')} = 'permission'`)).map((r) => String(r.V)));
    }

    /** Reads an open task under a lock, then lets `change` write it: false when it is not open or `allow` refuses it. */
    private async changeOpenTask(id: string, allow: (row: Row) => boolean, change: (db: QdSqlSession, t: Table, q: Quote) => Promise<void>): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            const row = (await db.query<Row>(`SELECT ${q('Status')}, ${q('ClaimedBy')} FROM ${t('FlowTasks')}${hint} WHERE ${q('Id')} = ?${suffix}`, [id]))[0];
            if (!row || row.Status !== 'open' || !allow(row)) return false;
            await change(db, t, q);
            return true;
        });
    }

    async claimTask(id: string, by: { id: string; name: string }, at: string): Promise<boolean> {
        return this.changeOpenTask(id, (r) => r.ClaimedBy === null || r.ClaimedBy === undefined || r.ClaimedBy === by.id, async (db, t, q) => {
            await db.query(`UPDATE ${t('FlowTasks')} SET ${q('ClaimedBy')} = ?, ${q('ClaimedByName')} = ?, ${q('ClaimedAt')} = ? WHERE ${q('Id')} = ?`, [by.id, by.name, at, id]);
        });
    }

    async releaseTask(id: string, byId: string | null): Promise<boolean> {
        return this.changeOpenTask(id, (r) => r.ClaimedBy !== null && r.ClaimedBy !== undefined && (byId === null || r.ClaimedBy === byId), async (db, t, q) => {
            await db.query(`UPDATE ${t('FlowTasks')} SET ${q('ClaimedBy')} = NULL, ${q('ClaimedByName')} = NULL, ${q('ClaimedAt')} = NULL WHERE ${q('Id')} = ?`, [id]);
        });
    }

    async completeTask(id: string, by: { id: string; name: string }, done: { outcome: string; values: Record<string, unknown> | null; comment: string | null }, at: string): Promise<boolean> {
        return this.changeOpenTask(id, (r) => r.ClaimedBy === null || r.ClaimedBy === undefined || r.ClaimedBy === by.id, async (db, t, q) => {
            await db.query(
                `UPDATE ${t('FlowTasks')} SET ${q('Status')} = 'completed', ${q('CompletedBy')} = ?, ${q('CompletedByName')} = ?, ${q('CompletedAt')} = ?, ${q('Outcome')} = ?, ${q('ValuesJson')} = ?, ${q('Comment')} = ?, ${q('RemindAt')} = NULL WHERE ${q('Id')} = ?`,
                [by.id, by.name, at, done.outcome, stringify(done.values), done.comment, id],
            );
        });
    }

    async closeTask(id: string, status: 'cancelled' | 'expired', at: string): Promise<boolean> {
        return this.changeOpenTask(id, () => true, async (db, t, q) => {
            await db.query(`UPDATE ${t('FlowTasks')} SET ${q('Status')} = ?, ${q('CompletedAt')} = ?, ${q('RemindAt')} = NULL WHERE ${q('Id')} = ?`, [status, at, id]);
        });
    }

    async closeTasksOfRun(runId: string, at: string): Promise<FlowTaskRecord[]> {
        return this.tx(async (db, t, q) => {
            // Read under a lock, so a task answered meanwhile is not reported as closed by the run's end
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowTasks')}${hint} WHERE ${q('RunId')} = ? AND ${q('Status')} = 'open'${suffix}`, [runId]);
            if (rows.length === 0) return [];
            await db.query(`UPDATE ${t('FlowTasks')} SET ${q('Status')} = 'cancelled', ${q('CompletedAt')} = ?, ${q('RemindAt')} = NULL WHERE ${q('RunId')} = ? AND ${q('Status')} = 'open'`, [at, runId]);
            return rows.map((r) => ({ ...SqlFlowsStore.task(r), status: 'cancelled' as const, completedAt: at, remindAt: null }));
        });
    }

    async reassignTask(id: string, actors: FlowActors): Promise<boolean> {
        return this.changeOpenTask(id, () => true, async (db, t, q) => {
            await db.query(`UPDATE ${t('FlowTasks')} SET ${q('ActorsJson')} = ?, ${q('ClaimedBy')} = NULL, ${q('ClaimedByName')} = NULL, ${q('ClaimedAt')} = NULL WHERE ${q('Id')} = ?`, [JSON.stringify(actors), id]);
            await SqlFlowsStore.writeActors(db, t, q, id, actors);
        });
    }

    async dueTasks(now: string, limit: number): Promise<FlowTaskRecord[]> {
        return this.session(async (db, t, q) => {
            const p = SqlFlowsStore.paging(db.dialect, { page: 1, size: limit, skip: 0 });
            return (await db.query<Row>(`SELECT * FROM ${t('FlowTasks')} WHERE ${q('Status')} = 'open' AND ${q('DueAt')} <= ? ORDER BY ${q('DueAt')}${p.sql}`, [now, ...p.params])).map(SqlFlowsStore.task);
        });
    }

    async remindableTasks(now: string, limit: number): Promise<FlowTaskRecord[]> {
        return this.session(async (db, t, q) => {
            const p = SqlFlowsStore.paging(db.dialect, { page: 1, size: limit, skip: 0 });
            return (await db.query<Row>(`SELECT * FROM ${t('FlowTasks')} WHERE ${q('Status')} = 'open' AND ${q('RemindAt')} <= ? ORDER BY ${q('RemindAt')}${p.sql}`, [now, ...p.params])).map(SqlFlowsStore.task);
        });
    }

    async clearRemind(id: string): Promise<void> {
        await this.session((db, t, q) => db.query(`UPDATE ${t('FlowTasks')} SET ${q('RemindAt')} = NULL WHERE ${q('Id')} = ?`, [id]));
    }

    // ------------------------------------------------------------------ custom actions

    private static action(r: Row): FlowActionRecord {
        return {
            id: String(r.Id),
            name: String(r.Name),
            title: String(r.Title),
            group: String(r.GroupName),
            definition: json<ActionDefinition>(r.DefinitionJson, { name: String(r.Name), run: { type: 'command' } }),
            revision: num(r.Revision),
            createdAt: String(r.CreatedAt),
            createdBy: str(r.CreatedBy),
            updatedAt: String(r.UpdatedAt),
            updatedBy: str(r.UpdatedBy),
        };
    }

    async listActions(query: { q?: string; paging: PageRequest }): Promise<FlowPage<FlowActionRecord>> {
        return this.session(async (db, t, q) => {
            const params: unknown[] = [];
            let clause = '';
            if (query.q?.trim()) {
                const like = `%${likeEscape(query.q.trim().toLowerCase())}%`;
                clause = ` WHERE (LOWER(${q('Name')}) LIKE ? ESCAPE '!' OR LOWER(${q('Title')}) LIKE ? ESCAPE '!')`;
                params.push(like, like);
            }
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('FlowActions')}${clause}`, params))[0]?.N);
            const p = SqlFlowsStore.paging(db.dialect, query.paging);
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowActions')}${clause} ORDER BY ${q('Name')}${p.sql}`, [...params, ...p.params]);
            return { items: rows.map(SqlFlowsStore.action), total };
        });
    }

    async allActions(): Promise<FlowActionRecord[]> {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT * FROM ${t('FlowActions')} ORDER BY ${q('Name')}`)).map(SqlFlowsStore.action));
    }

    async getAction(idOrName: string): Promise<FlowActionRecord | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowActions')} WHERE ${q('Id')} = ? OR ${q('Name')} = ?`, [idOrName, idOrName]);
            return rows.length ? SqlFlowsStore.action(rows.find((r) => r.Id === idOrName) ?? rows[0]) : undefined;
        });
    }

    async insertAction(a: FlowActionRecord): Promise<void> {
        try {
            await this.session((db, t, q) =>
                db.query(`INSERT INTO ${t('FlowActions')} (${SqlFlowsStore.cols(q, ['Id', 'Name', 'Title', 'GroupName', 'DefinitionJson', 'Revision', 'CreatedAt', 'CreatedBy', 'UpdatedAt', 'UpdatedBy'])}) VALUES (${marks(10)})`, [
                    a.id, a.name, a.title, a.group, JSON.stringify(a.definition), a.revision, a.createdAt, a.createdBy, a.updatedAt, a.updatedBy,
                ]),
            );
        } catch (err) {
            if (isUniqueViolation(err)) throw new FlowNameTakenError(a.name);
            throw err;
        }
    }

    async updateAction(a: FlowActionRecord, expectedRevision: number): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            const row = (await db.query<Row>(`SELECT ${q('Revision')} FROM ${t('FlowActions')}${hint} WHERE ${q('Id')} = ?${suffix}`, [a.id]))[0];
            if (!row || num(row.Revision) !== expectedRevision) return false;
            await db.query(`UPDATE ${t('FlowActions')} SET ${q('Title')} = ?, ${q('GroupName')} = ?, ${q('DefinitionJson')} = ?, ${q('Revision')} = ?, ${q('UpdatedAt')} = ?, ${q('UpdatedBy')} = ? WHERE ${q('Id')} = ? AND ${q('Revision')} = ?`, [
                a.title, a.group, JSON.stringify(a.definition), expectedRevision + 1, a.updatedAt, a.updatedBy, a.id, expectedRevision,
            ]);
            return true;
        });
    }

    async deleteAction(id: string): Promise<void> {
        await this.session((db, t, q) => db.query(`DELETE FROM ${t('FlowActions')} WHERE ${q('Id')} = ?`, [id]));
    }

    async actionStamp(): Promise<{ count: number; latest: string | null }> {
        return this.session(async (db, t, q) => {
            const row = (await db.query<Row>(`SELECT COUNT(*) AS ${q('N')}, MAX(${q('UpdatedAt')}) AS ${q('Latest')}, SUM(${q('Revision')}) AS ${q('Revisions')} FROM ${t('FlowActions')}`))[0];
            // The sum of the revisions is part of the stamp: two writes within one timestamp tick (same count, same latest) still change it
            const latest = str(row?.Latest);
            return { count: num(row?.N), latest: latest === null ? null : `${latest}#${num(row?.Revisions)}` };
        });
    }

    async listTriggerFlows(): Promise<FlowTriggerRow[]> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(
                `SELECT ${SqlFlowsStore.cols(q, ['Id', 'Name', 'PublishedVersion', 'TriggerType', 'TriggerEvent', 'TriggerFilter', 'TriggerCron', 'TriggerTimeZone', 'MaxConcurrentRuns', 'Overlap', 'MaxQueued'])}, CASE WHEN ${q('LastTriggerErrorJson')} IS NULL THEN 0 ELSE 1 END AS ${q('HasError')} FROM ${t('Flows')} WHERE ${q('Enabled')} = 1 AND ${q('PublishedVersion')} IS NOT NULL`,
            );
            return rows.map((r) => ({
                id: String(r.Id),
                name: String(r.Name),
                publishedVersion: num(r.PublishedVersion),
                trigger: {
                    type: String(r.TriggerType),
                    ...(str(r.TriggerEvent) ? { event: String(r.TriggerEvent) } : {}),
                    ...(str(r.TriggerFilter) ? { filter: String(r.TriggerFilter) } : {}),
                    ...(str(r.TriggerCron) ? { cron: String(r.TriggerCron) } : {}),
                    ...(str(r.TriggerTimeZone) ? { timeZone: String(r.TriggerTimeZone) } : {}),
                },
                limits: SqlFlowsStore.limits(r),
                hasTriggerError: num(r.HasError) === 1,
            }));
        });
    }

    async getFlow(idOrName: string): Promise<FlowRecord | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('Flows')} WHERE ${q('Id')} = ? OR ${q('Name')} = ?`, [idOrName, idOrName]);
            return rows.length ? SqlFlowsStore.flow(rows.find((r) => r.Id === idOrName) ?? rows[0]) : undefined;
        });
    }

    async insertFlow(flow: FlowRecord): Promise<void> {
        const fields = SqlFlowsStore.flowFields(flow);
        try {
            await this.session((db, t, q) =>
                db.query(
                    `INSERT INTO ${t('Flows')} (${q('Id')}, ${SqlFlowsStore.cols(q, fields.map(([n]) => n))}, ${q('DraftRevision')}, ${q('CreatedAt')}, ${q('CreatedBy')}) VALUES (?, ${marks(fields.length)}, ?, ?, ?)`,
                    [flow.id, ...fields.map(([, v]) => v), flow.draftRevision, flow.createdAt, flow.createdBy],
                ),
            );
        } catch (err) {
            if (isUniqueViolation(err) && (await this.nameExists(flow.name))) throw new FlowNameTakenError(flow.name);
            throw err;
        }
    }

    private async nameExists(name: string): Promise<boolean> {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Flows')} WHERE ${q('Name')} = ?`, [name])).length > 0);
    }

    async updateFlow(flow: FlowRecord, expectedRevision: number): Promise<boolean> {
        try {
            return await this.tx(async (db, t, q) => {
                const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
                const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Flows')}${hint} WHERE ${q('Id')} = ? AND ${q('DraftRevision')} = ?${suffix}`, [flow.id, expectedRevision]);
                if (rows.length === 0) return false;
                const fields = SqlFlowsStore.flowFields(flow);
                await db.query(`UPDATE ${t('Flows')} SET ${fields.map(([n]) => `${q(n)} = ?`).join(', ')}, ${q('DraftRevision')} = ? WHERE ${q('Id')} = ?`, [...fields.map(([, v]) => v), expectedRevision + 1, flow.id]);
                return true;
            });
        } catch (err) {
            if (isUniqueViolation(err)) throw new FlowNameTakenError(flow.name);
            throw err;
        }
    }

    async recordTriggerError(flowId: string, error: FlowTriggerError, minIntervalMs: number): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            const rows = await db.query<Row>(`SELECT ${q('LastTriggerErrorJson')} FROM ${t('Flows')}${hint} WHERE ${q('Id')} = ?${suffix}`, [flowId]);
            if (rows.length === 0) return false;
            const stored = json<FlowTriggerError | null>(rows[0].LastTriggerErrorJson, null);
            if (stored && Date.parse(error.at) - Date.parse(stored.at) < minIntervalMs) return false;
            await db.query(`UPDATE ${t('Flows')} SET ${q('LastTriggerErrorJson')} = ? WHERE ${q('Id')} = ?`, [JSON.stringify(error), flowId]);
            return true;
        });
    }

    async clearTriggerError(flowIds: string[]): Promise<number> {
        if (flowIds.length === 0) return 0;
        return this.tx(async (db, t, q) => {
            const where = `${q('Id')} IN (${flowIds.map(() => '?').join(', ')}) AND ${q('LastTriggerErrorJson')} IS NOT NULL`;
            const have = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Flows')} WHERE ${where}`, flowIds))[0]?.N);
            if (have > 0) await db.query(`UPDATE ${t('Flows')} SET ${q('LastTriggerErrorJson')} = NULL WHERE ${where}`, flowIds);
            return have;
        });
    }

    async setFlowState(id: string, patch: FlowStatePatch, stamp: { updatedAt: string; updatedBy?: string | null }): Promise<boolean> {
        const sets: Array<[string, unknown]> = [];
        if (patch.enabled !== undefined) sets.push(['Enabled', bit(patch.enabled)]);
        if (patch.missing !== undefined) sets.push(['Missing', bit(patch.missing)]);
        if (patch.enabledBySource !== undefined) sets.push(['EnabledBySource', bit(patch.enabledBySource)]);
        if (patch.publishedVersion !== undefined) sets.push(['PublishedVersion', patch.publishedVersion]);
        if (patch.draftChanged !== undefined) sets.push(['DraftChanged', bit(patch.draftChanged)]);
        if (patch.trigger !== undefined) sets.push(['TriggerType', patch.trigger.type], ['TriggerEvent', patch.trigger.event ?? null], ['TriggerFilter', patch.trigger.filter ?? null], ['TriggerCron', patch.trigger.cron ?? null], ['TriggerTimeZone', patch.trigger.timeZone ?? null]);
        if (patch.limits !== undefined) sets.push(['MaxConcurrentRuns', patch.limits.maxConcurrentRuns], ['Overlap', patch.limits.overlap], ['MaxQueued', patch.limits.maxQueued]);
        if (patch.runners !== undefined) sets.push(['RunnersJson', patch.runners ? JSON.stringify(patch.runners) : null]);
        if (patch.scope !== undefined) sets.push(['ScopePlugin', patch.scope?.plugin ?? null], ['ScopeId', patch.scope?.id ?? null]);
        if (patch.contentHash !== undefined) sets.push(['ContentHash', patch.contentHash]);
        if (patch.origin !== undefined) sets.push(['Origin', patch.origin]);
        if (patch.originSource !== undefined) sets.push(['OriginSource', patch.originSource]);
        if (patch.originDetail !== undefined) sets.push(['OriginDetail', patch.originDetail]);
        if (patch.recipe !== undefined) sets.push(['RecipeJson', patch.recipe ? JSON.stringify(patch.recipe) : null]);
        sets.push(['UpdatedAt', stamp.updatedAt]);
        if (stamp.updatedBy !== undefined) sets.push(['UpdatedBy', stamp.updatedBy]);
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            if ((await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Flows')}${hint} WHERE ${q('Id')} = ?${suffix}`, [id])).length === 0) return false;
            await db.query(`UPDATE ${t('Flows')} SET ${sets.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${q('Id')} = ?`, [...sets.map(([, v]) => v), id]);
            return true;
        });
    }

    /** Deletes the tasks (and their actors) of the runs a sub-select or a list of marks names. */
    private static async deleteTasksOf(db: QdSqlSession, t: Table, q: Quote, runIds: string, params: unknown[]): Promise<void> {
        const runs = `(${runIds})`;
        await db.query(`DELETE FROM ${t('FlowTaskActors')} WHERE ${q('TaskId')} IN (SELECT ${q('Id')} FROM ${t('FlowTasks')} WHERE ${q('RunId')} IN ${runs})`, params);
        await db.query(`DELETE FROM ${t('FlowTasks')} WHERE ${q('RunId')} IN ${runs}`, params);
    }

    async deleteFlow(id: string): Promise<void> {
        await this.tx(async (db, t, q) => {
            await db.query(`DELETE FROM ${t('FlowRunSteps')} WHERE ${q('RunId')} IN (SELECT ${q('Id')} FROM ${t('FlowRuns')} WHERE ${q('FlowId')} = ?)`, [id]);
            await SqlFlowsStore.deleteTasksOf(db, t, q, `SELECT ${q('Id')} FROM ${t('FlowRuns')} WHERE ${q('FlowId')} = ?`, [id]);
            await db.query(`DELETE FROM ${t('FlowEventWaits')} WHERE ${q('RunId')} IN (SELECT ${q('Id')} FROM ${t('FlowRuns')} WHERE ${q('FlowId')} = ?)`, [id]);
            await db.query(`DELETE FROM ${t('FlowRuns')} WHERE ${q('FlowId')} = ?`, [id]);
            await db.query(`DELETE FROM ${t('FlowVersions')} WHERE ${q('FlowId')} = ?`, [id]);
            await db.query(`DELETE FROM ${t('FlowHooks')} WHERE ${q('FlowId')} = ?`, [id]);
            await db.query(`DELETE FROM ${t('Flows')} WHERE ${q('Id')} = ?`, [id]);
        });
    }

    async flowOfHook(token: string): Promise<string | undefined> {
        return this.session(async (db, t, q) => str((await db.query<Row>(`SELECT ${q('FlowId')} FROM ${t('FlowHooks')} WHERE ${q('Token')} = ?`, [token]))[0]?.FlowId) ?? undefined);
    }

    async hookOfFlow(flowId: string): Promise<string | undefined> {
        return this.session(async (db, t, q) => str((await db.query<Row>(`SELECT ${q('Token')} FROM ${t('FlowHooks')} WHERE ${q('FlowId')} = ?`, [flowId]))[0]?.Token) ?? undefined);
    }

    async setHook(flowId: string, token: string, at: string): Promise<boolean> {
        try {
            return await this.tx(async (db, t, q) => {
                const owner = (await db.query<Row>(`SELECT ${q('FlowId')} FROM ${t('FlowHooks')} WHERE ${q('Token')} = ?`, [token]))[0]?.FlowId;
                if (owner !== undefined && owner !== null && String(owner) !== flowId) return false;
                await db.query(`DELETE FROM ${t('FlowHooks')} WHERE ${q('FlowId')} = ?`, [flowId]);
                await db.query(`INSERT INTO ${t('FlowHooks')} (${q('Token')}, ${q('FlowId')}, ${q('CreatedAt')}) VALUES (?, ?, ?)`, [token, flowId, at]);
                return true;
            });
        } catch (err) {
            if (isUniqueViolation(err)) return false;
            throw err;
        }
    }

    async changeStamp(): Promise<{ count: number; latest: string | null }> {
        return this.session(async (db, t, q) => {
            const row = (await db.query<Row>(`SELECT COUNT(*) AS ${q('N')}, MAX(${q('UpdatedAt')}) AS ${q('Latest')} FROM ${t('Flows')}`))[0];
            return { count: num(row?.N), latest: str(row?.Latest) };
        });
    }

    // ------------------------------------------------------------------ versions

    async insertVersion(v: FlowVersionRecord): Promise<void> {
        await this.session((db, t, q) =>
            db.query(`INSERT INTO ${t('FlowVersions')} (${SqlFlowsStore.cols(q, ['FlowId', 'Version', 'DefinitionJson', 'Note', 'PublishedAt', 'PublishedBy'])}) VALUES (?, ?, ?, ?, ?, ?)`, [
                v.flowId,
                v.version,
                JSON.stringify(v.definition),
                v.note,
                v.publishedAt,
                v.publishedBy,
            ]),
        );
    }

    private static versionList(r: Row): FlowVersionListRow {
        return { flowId: String(r.FlowId), version: num(r.Version), note: str(r.Note), publishedAt: iso(r.PublishedAt) ?? '', publishedBy: str(r.PublishedBy) };
    }

    async getVersion(flowId: string, version: number): Promise<FlowVersionRecord | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowVersions')} WHERE ${q('FlowId')} = ? AND ${q('Version')} = ?`, [flowId, version]);
            return rows.length ? { ...SqlFlowsStore.versionList(rows[0]), definition: json<FlowDefinition>(rows[0].DefinitionJson, { schema: 1, nodes: [], edges: [] }) } : undefined;
        });
    }

    async listVersions(flowId: string, paging: PageRequest): Promise<FlowPage<FlowVersionListRow>> {
        return this.session(async (db, t, q) => {
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('FlowVersions')} WHERE ${q('FlowId')} = ?`, [flowId]))[0]?.N);
            const p = SqlFlowsStore.paging(db.dialect, paging);
            const rows = await db.query<Row>(`SELECT ${SqlFlowsStore.cols(q, VERSION_LIST_COLUMNS)} FROM ${t('FlowVersions')} WHERE ${q('FlowId')} = ? ORDER BY ${q('Version')} DESC${p.sql}`, [flowId, ...p.params]);
            return { items: rows.map(SqlFlowsStore.versionList), total };
        });
    }

    // ------------------------------------------------------------------ runs

    private static runFields(r: FlowRunRecord): Array<[string, unknown]> {
        return [
            ['FlowId', r.flowId], ['FlowName', r.flowName], ['FlowVersion', r.flowVersion], ['Status', r.status], ['TriggerJson', JSON.stringify(r.trigger ?? null)], ['InputJson', JSON.stringify(r.input ?? null)],
            ['StateJson', JSON.stringify(r.state)], ['OutputJson', stringify(r.output)], ['ErrorJson', stringify(r.error)], ['DraftDefinitionJson', stringify(r.draftDefinition)], ['CorrelationId', r.correlationId],
            ['Hops', r.hops], ['DedupKey', r.dedupKey], ['CancelRequested', bit(r.cancelRequested)], ['StartedBy', stringify(r.startedBy)], ['CreatedAt', r.createdAt], ['StartedAt', r.startedAt],
            ['CompletedAt', r.completedAt], ['WakeAt', r.wakeAt], ['ClaimToken', r.claimToken], ['LeaseUntil', r.leaseUntil],
            ['Debug', bit(r.debug === true)], ['WaitKind', r.waitKind ?? null], ['WaitNodeId', r.waitNodeId ?? null], ['WaitSince', r.waitSince ?? null],
            ['WaitRef', r.waitRef ?? null], ['WaitDetail', r.waitDetail ?? null], ['WaitDataJson', r.waitData ? JSON.stringify(r.waitData) : null],
        ];
    }

    private static runList(r: Row): FlowRunListRow {
        return {
            id: String(r.Id),
            flowId: String(r.FlowId),
            flowName: String(r.FlowName),
            flowVersion: num(r.FlowVersion),
            status: String(r.Status) as FlowRunStatus,
            error: json<FlowRunListRow['error']>(r.ErrorJson, null),
            correlationId: String(r.CorrelationId),
            hops: num(r.Hops),
            cancelRequested: flag(r.CancelRequested),
            startedBy: json<FlowRunListRow['startedBy']>(r.StartedBy, null),
            createdAt: iso(r.CreatedAt) ?? '',
            startedAt: iso(r.StartedAt),
            completedAt: iso(r.CompletedAt),
            debug: flag(r.Debug),
            waitKind: str(r.WaitKind) as FlowRunListRow['waitKind'],
            waitNodeId: str(r.WaitNodeId),
            waitSince: iso(r.WaitSince),
            wakeAt: iso(r.WakeAt),
            waitRef: str(r.WaitRef),
            waitDetail: str(r.WaitDetail),
            waitData: r.WaitDataJson ? (JSON.parse(String(r.WaitDataJson)) as Record<string, unknown>) : null,
        };
    }

    private static run(r: Row): FlowRunRecord {
        return {
            ...SqlFlowsStore.runList(r),
            trigger: json<unknown>(r.TriggerJson, null),
            input: json<unknown>(r.InputJson, null),
            state: json<FlowRunState>(r.StateJson, { tokens: [], vars: {}, steps: {}, visits: {}, stepCount: 0 }),
            output: json<unknown>(r.OutputJson, null),
            draftDefinition: json<FlowDefinition | null>(r.DraftDefinitionJson, null),
            dedupKey: str(r.DedupKey),
            wakeAt: iso(r.WakeAt),
            claimToken: str(r.ClaimToken),
            leaseUntil: iso(r.LeaseUntil),
        };
    }

    /** The flow's last-run columns follow the newest run (moved inside the write's own transaction). */
    private static async touchLastRun(db: QdSqlSession, t: Table, q: Quote, run: FlowRunRecord): Promise<void> {
        const at = run.startedAt ?? run.createdAt;
        await db.query(
            `UPDATE ${t('Flows')} SET ${q('LastRunId')} = ?, ${q('LastRunStatus')} = ?, ${q('LastRunAt')} = ? WHERE ${q('Id')} = ? AND (${q('LastRunId')} IS NULL OR ${q('LastRunId')} = ? OR ${q('LastRunAt')} IS NULL OR ${q('LastRunAt')} <= ?)`,
            [run.id, run.status, at, run.flowId, run.id, at],
        );
    }

    private static async insertRunRow(db: QdSqlSession, t: Table, q: Quote, run: FlowRunRecord): Promise<void> {
        const fields = SqlFlowsStore.runFields(run);
        await db.query(`INSERT INTO ${t('FlowRuns')} (${q('Id')}, ${SqlFlowsStore.cols(q, fields.map(([n]) => n))}) VALUES (?, ${marks(fields.length)})`, [run.id, ...fields.map(([, v]) => v)]);
        await SqlFlowsStore.touchLastRun(db, t, q, run);
    }

    private async dedupExists(db: QdSqlSession, t: Table, q: Quote, keys: string[]): Promise<Set<string>> {
        if (keys.length === 0) return new Set();
        const rows = await db.query<Row>(`SELECT ${q('DedupKey')} FROM ${t('FlowRuns')} WHERE ${q('DedupKey')} IN (${marks(keys.length)})`, keys);
        return new Set(rows.map((r) => String(r.DedupKey)));
    }

    async runIdOfDedupKey(key: string): Promise<string | undefined> {
        return this.session(async (db, t, q) => {
            const row = (await db.query<Row>(`SELECT ${q('Id')} FROM ${t('FlowRuns')} WHERE ${q('DedupKey')} = ?`, [key]))[0];
            return row ? String(row.Id) : undefined;
        });
    }

    async insertRun(run: FlowRunRecord): Promise<boolean> {
        try {
            return await this.tx(async (db, t, q) => {
                if (run.dedupKey && (await this.dedupExists(db, t, q, [run.dedupKey])).size) return false;
                await SqlFlowsStore.insertRunRow(db, t, q, run);
                return true;
            });
        } catch (err) {
            // Another instance inserted the same key between the check and the insert
            if (run.dedupKey && isUniqueViolation(err)) return false;
            throw err;
        }
    }

    async insertRuns(runs: FlowRunRecord[]): Promise<number> {
        if (runs.length === 0) return 0;
        try {
            return await this.tx(async (db, t, q) => {
                const existing = await this.dedupExists(db, t, q, runs.map((r) => r.dedupKey).filter((k): k is string => !!k));
                const fresh: FlowRunRecord[] = [];
                for (const run of runs) {
                    if (run.dedupKey) {
                        if (existing.has(run.dedupKey)) continue;
                        existing.add(run.dedupKey);
                    }
                    fresh.push(run);
                }
                // Multi-row inserts of at most 50 rows (22 parameters a row, under every dialect's limit), then one last-run update per flow
                for (let i = 0; i < fresh.length; i += 50) {
                    const chunk = fresh.slice(i, i + 50);
                    const names = SqlFlowsStore.runFields(chunk[0]).map(([n]) => n);
                    const row = `(?, ${marks(names.length)})`;
                    await db.query(
                        `INSERT INTO ${t('FlowRuns')} (${q('Id')}, ${SqlFlowsStore.cols(q, names)}) VALUES ${chunk.map(() => row).join(', ')}`,
                        chunk.flatMap((run) => [run.id, ...SqlFlowsStore.runFields(run).map(([, v]) => v)]),
                    );
                }
                const latest = new Map<string, FlowRunRecord>();
                for (const run of fresh) {
                    const seen = latest.get(run.flowId);
                    if (!seen || (run.startedAt ?? run.createdAt) >= (seen.startedAt ?? seen.createdAt)) latest.set(run.flowId, run);
                }
                for (const run of latest.values()) await SqlFlowsStore.touchLastRun(db, t, q, run);
                return fresh.length;
            });
        } catch (err) {
            if (!isUniqueViolation(err)) throw err;
            // A race with another instance on a key: one by one, each its own transaction
            let added = 0;
            for (const run of runs) if (await this.insertRun(run)) added++;
            return added;
        }
    }

    async activeRunCounts(flowIds?: string[]): Promise<Map<string, number>> {
        if (flowIds && flowIds.length === 0) return new Map();
        return this.session(async (db, t, q) => {
            const statuses = marks(SLOT_RUN_STATUSES.length);
            const only = flowIds ? ` AND ${q('FlowId')} IN (${marks(flowIds.length)})` : '';
            const rows = await db.query<Row>(`SELECT ${q('FlowId')}, COUNT(*) AS ${q('N')} FROM ${t('FlowRuns')} WHERE ${q('Status')} IN (${statuses})${only} GROUP BY ${q('FlowId')}`, [...SLOT_RUN_STATUSES, ...(flowIds ?? [])]);
            return new Map(rows.map((r) => [String(r.FlowId), num(r.N)]));
        });
    }

    async runCounts(flowIds: string[]): Promise<Map<string, { queued: number; active: number }>> {
        if (flowIds.length === 0) return new Map();
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(
                `SELECT ${q('FlowId')}, ${q('Status')}, COUNT(*) AS ${q('N')} FROM ${t('FlowRuns')} WHERE ${q('Status')} IN (${marks(ACTIVE_RUN_STATUSES.length)}) AND ${q('FlowId')} IN (${marks(flowIds.length)}) GROUP BY ${q('FlowId')}, ${q('Status')}`,
                [...ACTIVE_RUN_STATUSES, ...flowIds],
            );
            const counts = new Map<string, { queued: number; active: number }>();
            for (const r of rows) {
                const c = counts.get(String(r.FlowId)) ?? { queued: 0, active: 0 };
                if (String(r.Status) === 'queued') c.queued += num(r.N);
                else c.active += num(r.N);
                counts.set(String(r.FlowId), c);
            }
            return counts;
        });
    }

    async queuedRunCount(flowId: string): Promise<number> {
        return this.session(async (db, t, q) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('FlowRuns')} WHERE ${q('FlowId')} = ? AND ${q('Status')} = 'queued'`, [flowId]))[0]?.N));
    }

    async unfinishedRunCount(flowId: string): Promise<number> {
        return this.session(async (db, t, q) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('FlowRuns')} WHERE ${q('FlowId')} = ? AND ${q('Status')} IN (${marks(ACTIVE_RUN_STATUSES.length)})`, [flowId, ...ACTIVE_RUN_STATUSES]))[0]?.N));
    }

    async claimRuns(now: string, limit: number, claim: { token: string; leaseUntil: string }, maxConcurrent: (flowId: string) => number): Promise<FlowRunRecord[]> {
        const found = await this.session(async (db, t, q) => {
            const cap = Math.max(limit * CLAIM_CANDIDATE_FACTOR, 100);
            const p = SqlFlowsStore.paging(db.dialect, { page: 1, size: cap, skip: 0 });
            // The one query of an idle tick: ids and flows of what is due, oldest first (no document column). One branch per
            // kind of due run, each on its own index and cut at `cap`, so the cost follows the work taken and not the backlog
            // (the old single OR condition sorted every queued run on each tick)
            const branch = (where: string, order: string) => `SELECT * FROM (SELECT ${q('Id')}, ${q('FlowId')}, ${q('Status')}, ${q('CancelRequested')}, ${q('CreatedAt')} FROM ${t('FlowRuns')} WHERE ${where} ORDER BY ${order}${p.sql}) AS ${q('due')}`;
            const outer = SqlFlowsStore.paging(db.dialect, { page: 1, size: cap, skip: 0 });
            const candidates = await db.query<Row>(
                [
                    branch(`${q('Status')} = 'queued'`, `${q('CreatedAt')}, ${q('Id')}`),
                    branch(`${q('Status')} = 'waiting' AND ${q('WakeAt')} <= ?`, `${q('WakeAt')}, ${q('Id')}`),
                    branch(`${q('Status')} = 'running' AND (${q('LeaseUntil')} IS NULL OR ${q('LeaseUntil')} < ?)`, `${q('CreatedAt')}, ${q('Id')}`),
                ].join(' UNION ALL ') + ` ORDER BY ${q('CreatedAt')}, ${q('Id')}${outer.sql}`,
                // queued; waiting and due; running and unclaimed or expired (each cut at `cap`), then the cut of the union
                [...p.params, now, ...p.params, now, ...p.params, ...outer.params],
            );
            const needsSlot = candidates.filter((r) => r.Status === 'queued' && !flag(r.CancelRequested));
            // Slots are counted in the same transaction as the claim under a lock on the flows concerned, but only where another instance can interfere (SQLite has one writer)
            if (needsSlot.length === 0 || db.dialect === 'sqlite') return { candidates, picked: await SqlFlowsStore.pickRuns(db, t, q, candidates, limit, maxConcurrent), locked: false };
            return { candidates, picked: [] as string[], locked: true };
        });
        if (found.candidates.length === 0) return [];
        const take = async (db: QdSqlSession, t: Table, q: Quote, picked: string[]): Promise<FlowRunRecord[]> => {
            if (picked.length === 0) return [];
            // One conditional update for all of them: a run another instance took meanwhile no longer matches
            await db.query(
                `UPDATE ${t('FlowRuns')} SET ${q('Status')} = 'running', ${q('ClaimToken')} = ?, ${q('LeaseUntil')} = ?, ${q('WaitKind')} = NULL, ${q('WaitNodeId')} = NULL, ${q('WaitSince')} = NULL, ${q('WaitRef')} = NULL, ${q('WaitDetail')} = NULL, ${q('WaitDataJson')} = NULL WHERE ${q('Id')} IN (${marks(picked.length)}) AND ${SqlFlowsStore.dueCondition(q)}`,
                [claim.token, claim.leaseUntil, ...picked, now, now],
            );
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowRuns')} WHERE ${q('ClaimToken')} = ? AND ${q('Id')} IN (${marks(picked.length)}) ORDER BY ${q('CreatedAt')}, ${q('Id')}`, [claim.token, ...picked]);
            return rows.map(SqlFlowsStore.run);
        };
        if (!found.locked) return found.picked.length === 0 ? [] : this.tx((db, t, q) => take(db, t, q, found.picked));
        return this.tx(async (db, t, q) => {
            // The flows that have queued candidates are locked in key order (no deadlock between instances), then their slots are counted: an instance
            // that comes second waits here and sees what the first one claimed
            const flows = [...new Set(found.candidates.filter((r) => r.Status === 'queued' && !flag(r.CancelRequested)).map((r) => String(r.FlowId)))].sort();
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            await db.query(`SELECT ${q('Id')} FROM ${t('Flows')}${hint} WHERE ${q('Id')} IN (${marks(flows.length)}) ORDER BY ${q('Id')}${suffix}`, flows);
            return take(db, t, q, await SqlFlowsStore.pickRuns(db, t, q, found.candidates, limit, maxConcurrent));
        });
    }

    /** Which of the candidates to claim: those with a cancel requested or no slot to take, and queued ones while their flow has a free slot. */
    private static async pickRuns(db: QdSqlSession, t: Table, q: Quote, candidates: Row[], limit: number, maxConcurrent: (flowId: string) => number): Promise<string[]> {
        if (candidates.length === 0) return [];
        const queuedFlows = [...new Set(candidates.filter((r) => r.Status === 'queued' && !flag(r.CancelRequested)).map((r) => String(r.FlowId)))];
        const active = new Map<string, number>();
        if (queuedFlows.length) {
            // Grouped by flow over the (Status, FlowId) index alone: a `FlowId IN (...)` filter made planners walk each flow's whole history
            const rows = await db.query<Row>(
                `SELECT ${q('FlowId')}, COUNT(*) AS ${q('N')} FROM ${t('FlowRuns')} WHERE ${q('Status')} IN (${marks(SLOT_RUN_STATUSES.length)}) GROUP BY ${q('FlowId')}`,
                [...SLOT_RUN_STATUSES],
            );
            for (const r of rows) active.set(String(r.FlowId), num(r.N));
        }
        const taken = new Map<string, number>();
        const ids: string[] = [];
        for (const r of candidates) {
            if (ids.length >= limit) break;
            // A run with a cancel requested needs no slot: the engine only ends it
            if (r.Status === 'queued' && !flag(r.CancelRequested)) {
                const flowId = String(r.FlowId);
                if ((active.get(flowId) ?? 0) + (taken.get(flowId) ?? 0) >= maxConcurrent(flowId)) continue;
                taken.set(flowId, (taken.get(flowId) ?? 0) + 1);
            }
            ids.push(String(r.Id));
        }
        return ids;
    }

    /** `queued`, `waiting` and due, or `running` with an expired or released lease (parameters: now, now). */
    private static dueCondition(q: Quote): string {
        return `(${q('Status')} = 'queued' OR (${q('Status')} = 'waiting' AND ${q('WakeAt')} <= ?) OR (${q('Status')} = 'running' AND (${q('LeaseUntil')} IS NULL OR ${q('LeaseUntil')} < ?)))`;
    }

    async saveRun(run: FlowRunRecord, claimToken: string, steps?: { insert?: FlowRunStepRecord[]; update?: FlowRunStepRecord[] }): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            const held = await db.query<Row>(`SELECT ${q('Id')}, ${q('PendingJson')}, ${q('CancelRequested')}, ${q('StartedAt')} FROM ${t('FlowRuns')}${hint} WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?${suffix}`, [run.id, claimToken]);
            if (held.length === 0) return false;
            // A cancel asked for while the step ran: a run that parks is due at once (the epoch), whatever it waits for
            if (run.status === 'waiting' && flag(held[0].CancelRequested)) run = { ...run, wakeAt: '1970-01-01T00:00:00.000Z' };
            // A signal that came while the step executed is handed to it as it parks, in this same write (one order of the two always sees the other);
            // kept signals go with a finished run
            const kept = json<PendingSignal[]>(held[0].PendingJson, []);
            let pending: string | null | undefined;
            if (kept.length > 0 && FINISHED_RUN_STATUSES.includes(run.status)) pending = null;
            else if (kept.length > 0 && run.status === 'waiting') {
                const tok = run.state.tokens[0];
                const at = tok?.signal && !tok.result ? kept.findIndex((k) => k.nodeId === tok.nodeId && k.visit === tok.visit) : -1;
                if (at >= 0) {
                    tok.result = kept[at].result;
                    run = { ...run, wakeAt: '1970-01-01T00:00:00.000Z' };
                    kept.splice(at, 1);
                    pending = kept.length ? JSON.stringify(kept) : null;
                }
            }
            // CancelRequested is written only by requestCancel: a cancel made while the run works is not overwritten
            const fields = SqlFlowsStore.runFields(run).filter(([n]) => n !== 'CancelRequested');
            if (pending !== undefined) fields.push(['PendingJson', pending]);
            await db.query(`UPDATE ${t('FlowRuns')} SET ${fields.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${q('Id')} = ?`, [...fields.map(([, v]) => v), run.id]);
            const inserts = steps?.insert ?? [];
            if (inserts.length) {
                await db.query(`DELETE FROM ${t('FlowRunSteps')} WHERE ${q('RunId')} = ? AND ${q('Seq')} IN (${marks(inserts.length)})`, [run.id, ...inserts.map((s) => s.seq)]);
                await SqlFlowsStore.insertSteps(db, t, q, inserts);
            }
            for (const step of steps?.update ?? []) await SqlFlowsStore.updateStep(db, t, q, step);
            // The flow's row is written when a run starts and when it ends, not at every checkpoint (it is one row all the runs of a flow would queue on)
            if ((held[0].StartedAt === null || held[0].StartedAt === undefined) && run.startedAt || FINISHED_RUN_STATUSES.includes(run.status)) await SqlFlowsStore.touchLastRun(db, t, q, run);
            return true;
        });
    }

    private static stepFields(s: FlowRunStepRecord): Array<[string, unknown]> {
        return [
            ['NodeId', s.nodeId], ['Type', s.type], ['Status', s.status], ['Visit', s.visit], ['Attempt', s.attempt], ['Port', s.port], ['InputJson', stringify(s.input)], ['OutputJson', stringify(s.output)],
            ['ErrorJson', stringify(s.error)], ['StartedAt', s.startedAt], ['CompletedAt', s.completedAt], ['TraceJson', stringify(s.trace ?? null)],
        ];
    }

    /** Step rows in multi-row inserts of at most 100 rows (13 parameters a row, under every dialect's limit), not one statement each. */
    private static async insertSteps(db: QdSqlSession, t: Table, q: Quote, steps: FlowRunStepRecord[]): Promise<void> {
        for (let i = 0; i < steps.length; i += 100) {
            const chunk = steps.slice(i, i + 100);
            const names = SqlFlowsStore.stepFields(chunk[0]).map(([n]) => n);
            const row = `(?, ?, ${marks(names.length)})`;
            const params = chunk.flatMap((step) => [step.runId, step.seq, ...SqlFlowsStore.stepFields(step).map(([, v]) => v)]);
            await db.query(`INSERT INTO ${t('FlowRunSteps')} (${q('RunId')}, ${q('Seq')}, ${SqlFlowsStore.cols(q, names)}) VALUES ${chunk.map(() => row).join(', ')}`, params);
        }
    }

    private static async updateStep(db: QdSqlSession, t: Table, q: Quote, step: FlowRunStepRecord): Promise<void> {
        const fields = SqlFlowsStore.stepFields(step);
        await db.query(`UPDATE ${t('FlowRunSteps')} SET ${fields.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${q('RunId')} = ? AND ${q('Seq')} = ?`, [...fields.map(([, v]) => v), step.runId, step.seq]);
    }

    async renewLease(runId: string, claimToken: string, leaseUntil: string): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            if ((await db.query<Row>(`SELECT ${q('Id')} FROM ${t('FlowRuns')}${hint} WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ? AND ${q('Status')} = 'running'${suffix}`, [runId, claimToken])).length === 0) return false;
            await db.query(`UPDATE ${t('FlowRuns')} SET ${q('LeaseUntil')} = ? WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?`, [leaseUntil, runId, claimToken]);
            return true;
        });
    }

    async releaseClaim(runId: string, claimToken: string): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            if ((await db.query<Row>(`SELECT ${q('Id')} FROM ${t('FlowRuns')}${hint} WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?${suffix}`, [runId, claimToken])).length === 0) return false;
            await db.query(`UPDATE ${t('FlowRuns')} SET ${q('ClaimToken')} = NULL, ${q('LeaseUntil')} = NULL WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?`, [runId, claimToken]);
            return true;
        });
    }

    async getRun(id: string): Promise<FlowRunRecord | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowRuns')} WHERE ${q('Id')} = ?`, [id]);
            return rows.length ? SqlFlowsStore.run(rows[0]) : undefined;
        });
    }

    async listRuns(query: FlowRunQuery): Promise<FlowPage<FlowRunListRow>> {
        return this.session(async (db, t, q) => {
            const where: string[] = [];
            const params: unknown[] = [];
            if (query.flowId) (where.push(`${q('FlowId')} = ?`), params.push(query.flowId));
            if (query.from) (where.push(`${q('CreatedAt')} >= ?`), params.push(query.from));
            if (query.to) (where.push(`${q('CreatedAt')} < ?`), params.push(query.to));
            if (query.waitingFor?.length) {
                // Stored kinds, and the two read from the queued runs: the flows whose active runs fill their limit are found by one grouped count
                const stored = query.waitingFor.filter((k) => k !== 'queue' && k !== 'worker');
                const full = `${q('FlowId')} IN (SELECT ${q('Id')} FROM ${t('Flows')} f WHERE f.${q('MaxConcurrentRuns')} <= (SELECT COUNT(*) FROM ${t('FlowRuns')} a WHERE a.${q('FlowId')} = f.${q('Id')} AND a.${q('Status')} IN (${marks(SLOT_RUN_STATUSES.length)})))`;
                const parts: string[] = [];
                const ps: unknown[] = [];
                if (stored.length) (parts.push(`${q('WaitKind')} IN (${marks(stored.length)})`), ps.push(...stored));
                if (query.waitingFor.includes('queue')) (parts.push(`(${q('Status')} = 'queued' AND ${full})`), ps.push(...SLOT_RUN_STATUSES));
                if (query.waitingFor.includes('worker')) (parts.push(`(${q('Status')} = 'queued' AND NOT ${full}${query.workerBefore ? ` AND ${q('CreatedAt')} < ?` : ''})`), ps.push(...SLOT_RUN_STATUSES, ...(query.workerBefore ? [query.workerBefore] : [])));
                where.push(`(${parts.join(' OR ')})`);
                params.push(...ps);
            }
            if (query.waitingBefore) (where.push(`${q('WaitSince')} <= ?`), params.push(query.waitingBefore));
            if (query.debug !== undefined) (where.push(query.debug ? `${q('Debug')} = 1` : `(${q('Debug')} IS NULL OR ${q('Debug')} = 0)`));
            const statuses = query.status === undefined ? [] : Array.isArray(query.status) ? query.status : [query.status];
            const p = SqlFlowsStore.paging(db.dialect, query.paging);
            const order = query.sort === 'waiting' ? `${q('WaitSince')} ASC, ${q('Id')} ASC` : `${q('CreatedAt')} DESC, ${q('Id')} DESC`;
            const cols = SqlFlowsStore.cols(q, RUN_LIST_COLUMNS);
            if (statuses.length >= 2) {
                // One query per status, each on the (Status, CreatedAt) index and cut at what the page can need, then the cut of the
                // union: the cost follows the page and not the history (one `Status IN (...)` condition made planners sort every run)
                const clause = (extra: string) => ` WHERE ${[extra, ...where].join(' AND ')}`;
                const cut = SqlFlowsStore.paging(db.dialect, { page: 1, size: query.paging.skip + query.paging.size, skip: 0 });
                const rows = await db.query<Row>(
                    statuses
                        .map((_, i) => `SELECT ${cols} FROM (SELECT ${cols} FROM ${t('FlowRuns')}${clause(`${q('Status')} = ?`)} ORDER BY ${order}${cut.sql}) AS ${q(`s${i}`)}`)
                        .join(' UNION ALL ') + ` ORDER BY ${order}${p.sql}`,
                    [...statuses.flatMap((status) => [status, ...params, ...cut.params]), ...p.params],
                );
                const counted = await db.query<Row>(
                    `SELECT SUM(${q('N')}) AS ${q('N')} FROM (${statuses.map(() => `SELECT COUNT(*) AS ${q('N')} FROM ${t('FlowRuns')}${clause(`${q('Status')} = ?`)}`).join(' UNION ALL ')}) AS ${q('counts')}`,
                    statuses.flatMap((status) => [status, ...params]),
                );
                return { items: rows.map(SqlFlowsStore.runList), total: num(counted[0]?.N) };
            }
            if (statuses.length === 1) (where.push(`${q('Status')} = ?`), params.push(statuses[0]));
            const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('FlowRuns')}${clause}`, params))[0]?.N);
            const rows = await db.query<Row>(`SELECT ${cols} FROM ${t('FlowRuns')}${clause} ORDER BY ${order}${p.sql}`, [...params, ...p.params]);
            return { items: rows.map(SqlFlowsStore.runList), total };
        });
    }

    async runStats(query: FlowStatsQuery): Promise<FlowStatsRows> {
        return this.session(async (db, t, q) => {
            const runs = t('FlowRuns');
            const range = `${q('CreatedAt')} >= ? AND ${q('CreatedAt')} < ?`;
            const span = [query.from, query.to];
            // Times are stored as ISO strings, so a bucket is a prefix of the string (minute: 16 characters, hour: 13); epoch arithmetic is not portable. The length is a literal: a parameter would make the SELECT and GROUP BY expressions differ on PostgreSQL
            const length = query.bucketSeconds === 60 ? 16 : 13;
            const bucket = `${db.dialect === 'mssql' ? 'SUBSTRING' : 'SUBSTR'}(${q('CreatedAt')}, 1, ${length})`;
            const done = `COALESCE(${q('CompletedAt')}, ${q('CreatedAt')})`;
            const flowRows = await db.query<Row>(`SELECT COUNT(*) AS ${q('Total')}, SUM(CASE WHEN ${q('Enabled')} = 1 THEN 1 ELSE 0 END) AS ${q('EnabledN')} FROM ${t('Flows')}`);
            const nowRows = await db.query<Row>(`SELECT ${q('Status')}, COUNT(*) AS ${q('N')}, MIN(${q('WaitSince')}) AS ${q('Since')} FROM ${runs} WHERE ${q('Status')} IN (${marks(ACTIVE_RUN_STATUSES.length)}) GROUP BY ${q('Status')}`, [...ACTIVE_RUN_STATUSES]);
            const flowGroups = await db.query<Row>(
                `SELECT ${q('FlowId')}, ${q('FlowName')}, ${q('Status')}, COUNT(*) AS ${q('N')}, MAX(${q('CreatedAt')}) AS ${q('LastCreated')}, MAX(${done}) AS ${q('LastDone')} FROM ${runs} WHERE ${range} GROUP BY ${q('FlowId')}, ${q('FlowName')}, ${q('Status')}`,
                span,
            );
            const bucketGroups = await db.query<Row>(`SELECT ${bucket} AS ${q('Bucket')}, ${q('Status')}, COUNT(*) AS ${q('N')} FROM ${runs} WHERE ${range} GROUP BY ${bucket}, ${q('Status')}`, span);
            const p = SqlFlowsStore.paging(db.dialect, { page: 1, size: query.sampleLimit, skip: 0 });
            const sample = await db.query<Row>(
                `SELECT ${q('FlowId')}, ${q('StartedAt')}, ${q('CompletedAt')} FROM ${runs} WHERE ${range} AND ${q('Status')} IN (${marks(FINISHED_RUN_STATUSES.length)}) AND ${q('StartedAt')} IS NOT NULL AND ${q('CompletedAt')} IS NOT NULL ORDER BY ${q('CompletedAt')} DESC, ${q('Id')} DESC${p.sql}`,
                [...span, ...FINISHED_RUN_STATUSES, ...p.params],
            );
            const now: FlowStatsRows['now'] = { queued: 0, running: 0, waiting: 0, waitingSince: null };
            for (const r of nowRows) {
                const status = String(r.Status) as 'queued' | 'running' | 'waiting';
                now[status] = num(r.N);
                if (status === 'waiting') now.waitingSince = iso(r.Since);
            }
            const rest = query.bucketSeconds === 60 ? ':00.000Z' : ':00:00.000Z';
            return {
                flows: { total: num(flowRows[0]?.Total), enabled: num(flowRows[0]?.EnabledN) },
                now,
                byFlow: flowGroups.map((r) => ({ flowId: String(r.FlowId), flowName: String(r.FlowName), status: String(r.Status) as FlowRunStatus, runs: num(r.N), lastCreatedAt: iso(r.LastCreated) ?? '', lastDoneAt: iso(r.LastDone) ?? '' })),
                byBucket: bucketGroups.map((r) => ({ at: `${String(r.Bucket)}${rest}`, status: String(r.Status) as FlowRunStatus, runs: num(r.N) })),
                sample: sample.map((r) => ({ flowId: String(r.FlowId), startedAt: iso(r.StartedAt) ?? '', completedAt: iso(r.CompletedAt) ?? '' })),
            };
        });
    }

    async lastFailureCodes(flowIds: string[], from: string, to: string): Promise<Map<string, string | null>> {
        const codes = new Map<string, string | null>();
        if (flowIds.length === 0) return codes;
        return this.session(async (db, t, q) => {
            const p = SqlFlowsStore.paging(db.dialect, { page: 1, size: 1, skip: 0 });
            for (const flowId of flowIds) {
                const rows = await db.query<Row>(
                    `SELECT ${q('ErrorJson')} FROM ${t('FlowRuns')} WHERE ${q('FlowId')} = ? AND ${q('Status')} IN (?, ?) AND ${q('CreatedAt')} >= ? AND ${q('CreatedAt')} < ? ORDER BY COALESCE(${q('CompletedAt')}, ${q('CreatedAt')}) DESC, ${q('Id')} DESC${p.sql}`,
                    [flowId, 'failed', 'timed_out', from, to, ...p.params],
                );
                if (rows[0]) codes.set(flowId, json<FlowRunListRow['error']>(rows[0].ErrorJson, null)?.code ?? null);
            }
            return codes;
        });
    }

    async requestCancel(runId: string): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            const active = marks(ACTIVE_RUN_STATUSES.length);
            if ((await db.query<Row>(`SELECT ${q('Id')} FROM ${t('FlowRuns')}${hint} WHERE ${q('Id')} = ? AND ${q('Status')} IN (${active})${suffix}`, [runId, ...ACTIVE_RUN_STATUSES])).length === 0) return false;
            await db.query(`UPDATE ${t('FlowRuns')} SET ${q('CancelRequested')} = 1 WHERE ${q('Id')} = ? AND ${q('Status')} IN (${active})`, [runId, ...ACTIVE_RUN_STATUSES]);
            // A waiting run is claimed at once, whatever its wake time: due since the epoch, so the claim query finds it by its index and never scans the waiting runs for a flag
            await db.query(`UPDATE ${t('FlowRuns')} SET ${q('WakeAt')} = ? WHERE ${q('Id')} = ? AND ${q('Status')} = 'waiting'`, ['1970-01-01T00:00:00.000Z', runId]);
            return true;
        });
    }

    async isCancelRequested(runId: string): Promise<boolean> {
        return this.session(async (db, t, q) => flag((await db.query<Row>(`SELECT ${q('CancelRequested')} FROM ${t('FlowRuns')} WHERE ${q('Id')} = ?`, [runId]))[0]?.CancelRequested));
    }

    async retryRun(runId: string, state: FlowRunState): Promise<FlowRunRecord | undefined> {
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            const retryable = ['failed', 'timed_out'];
            if ((await db.query<Row>(`SELECT ${q('Id')} FROM ${t('FlowRuns')}${hint} WHERE ${q('Id')} = ? AND ${q('Status')} IN (?, ?)${suffix}`, [runId, ...retryable])).length === 0) return undefined;
            await db.query(
                `UPDATE ${t('FlowRuns')} SET ${q('Status')} = 'queued', ${q('StateJson')} = ?, ${q('OutputJson')} = NULL, ${q('ErrorJson')} = NULL, ${q('StartedAt')} = NULL, ${q('CompletedAt')} = NULL, ${q('WakeAt')} = NULL, ${q('ClaimToken')} = NULL, ${q('LeaseUntil')} = NULL, ${q('CancelRequested')} = 0 WHERE ${q('Id')} = ? AND ${q('Status')} IN (?, ?)`,
                [JSON.stringify(state), runId, ...retryable],
            );
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowRuns')} WHERE ${q('Id')} = ?`, [runId]);
            const run = SqlFlowsStore.run(rows[0]);
            await SqlFlowsStore.touchLastRun(db, t, q, run);
            return run;
        });
    }

    async signalRun(runId: string, nodeId: string, visit: number, result: FlowSignalResult, wakeAt: string): Promise<'delivered' | 'recorded' | 'not_waiting'> {
        return this.tx(async (db, t, q) => {
            const { hint, suffix } = SqlFlowsStore.lock(db.dialect);
            const row = (await db.query<Row>(`SELECT ${q('Status')}, ${q('StateJson')}, ${q('PendingJson')} FROM ${t('FlowRuns')}${hint} WHERE ${q('Id')} = ?${suffix}`, [runId]))[0];
            if (!row || FINISHED_RUN_STATUSES.includes(String(row.Status) as FlowRunStatus)) return 'not_waiting';
            const state = json<FlowRunState>(row.StateJson, { tokens: [], vars: {}, steps: {}, visits: {}, stepCount: 0 });
            const tok = state.tokens[0];
            if (!tok || tok.nodeId !== nodeId || tok.visit !== visit || tok.result) return 'not_waiting';
            if (row.Status === 'waiting' && tok.signal) {
                tok.result = result;
                await db.query(`UPDATE ${t('FlowRuns')} SET ${q('StateJson')} = ?, ${q('WakeAt')} = ? WHERE ${q('Id')} = ? AND ${q('Status')} = 'waiting'`, [JSON.stringify(state), wakeAt, runId]);
                return 'delivered';
            }
            if (tok.wait) return 'not_waiting';
            // The step made something answerable and has not parked yet: keep the signal for the park (saveRun hands it over)
            const kept = json<PendingSignal[]>(row.PendingJson, []);
            if (!kept.some((k) => k.nodeId === nodeId && k.visit === visit)) kept.push({ nodeId, visit, result });
            await db.query(`UPDATE ${t('FlowRuns')} SET ${q('PendingJson')} = ? WHERE ${q('Id')} = ?`, [JSON.stringify(kept), runId]);
            return 'recorded';
        });
    }

    private static stepRow(r: Row): FlowRunStepRecord {
        return {
            runId: String(r.RunId),
            seq: num(r.Seq),
            nodeId: String(r.NodeId),
            type: String(r.Type),
            status: String(r.Status) as FlowRunStepRecord['status'],
            visit: num(r.Visit),
            attempt: num(r.Attempt),
            port: str(r.Port),
            input: json<unknown>(r.InputJson, null),
            output: json<unknown>(r.OutputJson, null),
            error: json<FlowRunStepRecord['error']>(r.ErrorJson, null),
            startedAt: iso(r.StartedAt) ?? '',
            completedAt: iso(r.CompletedAt),
            trace: json<FlowRunStepRecord['trace']>(r.TraceJson, null),
        };
    }

    async listSteps(runId: string, paging: PageRequest): Promise<FlowPage<FlowRunStepRecord>> {
        return this.session(async (db, t, q) => {
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('FlowRunSteps')} WHERE ${q('RunId')} = ?`, [runId]))[0]?.N);
            const p = SqlFlowsStore.paging(db.dialect, paging);
            const rows = await db.query<Row>(`SELECT * FROM ${t('FlowRunSteps')} WHERE ${q('RunId')} = ? ORDER BY ${q('Seq')}${p.sql}`, [runId, ...p.params]);
            return { items: rows.map(SqlFlowsStore.stepRow), total };
        });
    }

    async insertEventWait(row: FlowEventWaitRow): Promise<void> {
        await this.tx(async (db, t, q) => {
            await db.query(`DELETE FROM ${t('FlowEventWaits')} WHERE ${q('RunId')} = ? AND ${q('StepId')} = ? AND ${q('TokenId')} = ?`, [row.runId, row.stepId, row.tokenId]);
            await db.query(`INSERT INTO ${t('FlowEventWaits')} (${['Id', 'RunId', 'StepId', 'TokenId', 'Type', 'MatchJson', 'CreatedAt'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?)`, [row.id, row.runId, row.stepId, row.tokenId, row.type, row.matchJson, row.createdAt]);
        });
    }

    async insertEventWaits(rows: readonly FlowEventWaitRow[]): Promise<void> {
        if (!rows.length) return;
        const first = rows[0];
        await this.tx(async (db, t, q) => {
            await db.query(`DELETE FROM ${t('FlowEventWaits')} WHERE ${q('RunId')} = ? AND ${q('StepId')} = ? AND ${q('TokenId')} = ?`, [first.runId, first.stepId, first.tokenId]);
            for (const row of rows) await db.query(`INSERT INTO ${t('FlowEventWaits')} (${['Id', 'RunId', 'StepId', 'TokenId', 'Type', 'MatchJson', 'CreatedAt'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?)`, [row.id, row.runId, row.stepId, row.tokenId, row.type, row.matchJson, row.createdAt]);
        });
    }

    async eventWaitsOfTypes(types: readonly string[]): Promise<FlowEventWaitRow[]> {
        if (types.length === 0) return [];
        return this.session(async (db, t, q) =>
            (await db.query<Row>(`SELECT * FROM ${t('FlowEventWaits')} WHERE ${q('Type')} IN (${marks(types.length)})`, [...types])).map((r) => ({
                id: String(r.Id),
                runId: String(r.RunId),
                stepId: String(r.StepId),
                tokenId: String(r.TokenId),
                type: String(r.Type),
                matchJson: String(r.MatchJson),
                createdAt: String(r.CreatedAt),
            })),
        );
    }

    async eventWaitCounts(limit: number): Promise<FlowEventWaitCount[]> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(
                `SELECT r.${q('FlowId')} AS ${q('FlowId')}, f.${q('Name')} AS ${q('FlowName')}, w.${q('Type')} AS ${q('Type')}, COUNT(*) AS ${q('N')} FROM ${t('FlowEventWaits')} w JOIN ${t('FlowRuns')} r ON r.${q('Id')} = w.${q('RunId')} JOIN ${t('Flows')} f ON f.${q('Id')} = r.${q('FlowId')} GROUP BY r.${q('FlowId')}, f.${q('Name')}, w.${q('Type')}`,
                [],
            );
            return rows
                .map((r) => ({ flowId: String(r.FlowId), flowName: String(r.FlowName), type: String(r.Type), count: num(r.N) }))
                .sort((a, b) => (a.flowName < b.flowName ? -1 : a.flowName > b.flowName ? 1 : a.type < b.type ? -1 : a.type > b.type ? 1 : 0))
                .slice(0, limit);
        });
    }

    async deleteEventWaits(by: { ids?: readonly string[]; runId?: string; stepId?: string; tokenId?: string; createdBefore?: string }): Promise<number> {
        let n = 0;
        await this.tx(async (db, t, q) => {
            if (by.ids?.length) {
                await db.query(`DELETE FROM ${t('FlowEventWaits')} WHERE ${q('Id')} IN (${marks(by.ids.length)})`, [...by.ids]);
                n += by.ids.length;
            }
            if (by.runId !== undefined) {
                const where = [`${q('RunId')} = ?`, ...(by.stepId !== undefined ? [`${q('StepId')} = ?`] : []), ...(by.tokenId !== undefined ? [`${q('TokenId')} = ?`] : [])];
                await db.query(`DELETE FROM ${t('FlowEventWaits')} WHERE ${where.join(' AND ')}`, [by.runId, ...(by.stepId !== undefined ? [by.stepId] : []), ...(by.tokenId !== undefined ? [by.tokenId] : [])]);
            }
            if (by.createdBefore !== undefined) await db.query(`DELETE FROM ${t('FlowEventWaits')} WHERE ${q('CreatedAt')} < ?`, [by.createdBefore]);
        });
        return n;
    }

    async stepsWithStatus(runId: string, statuses: readonly FlowRunStepRecord['status'][]): Promise<FlowRunStepRecord[]> {
        if (statuses.length === 0) return [];
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT * FROM ${t('FlowRunSteps')} WHERE ${q('RunId')} = ? AND ${q('Status')} IN (${marks(statuses.length)}) ORDER BY ${q('Seq')}`, [runId, ...statuses])).map(SqlFlowsStore.stepRow));
    }

    async pruneRuns(before: string, batchSize = PRUNE_BATCH_SIZE): Promise<number> {
        let removed = 0;
        for (;;) {
            const batch = await this.tx(async (db, t, q) => {
                const p = SqlFlowsStore.paging(db.dialect, { page: 1, size: batchSize, skip: 0 });
                const rows = await db.query<Row>(
                    `SELECT ${q('Id')} FROM ${t('FlowRuns')} WHERE ${q('Status')} IN (${marks(FINISHED_RUN_STATUSES.length)}) AND ${q('CompletedAt')} < ? ORDER BY ${q('CompletedAt')}${p.sql}`,
                    [...FINISHED_RUN_STATUSES, before, ...p.params],
                );
                if (rows.length === 0) return 0;
                const ids = rows.map((r) => String(r.Id));
                await db.query(`DELETE FROM ${t('FlowRunSteps')} WHERE ${q('RunId')} IN (${marks(ids.length)})`, ids);
                await SqlFlowsStore.deleteTasksOf(db, t, q, marks(ids.length), ids);
                await db.query(`DELETE FROM ${t('FlowEventWaits')} WHERE ${q('RunId')} IN (${marks(ids.length)})`, ids);
                await db.query(`DELETE FROM ${t('FlowRuns')} WHERE ${q('Id')} IN (${marks(ids.length)})`, ids);
                return ids.length;
            });
            removed += batch;
            if (batch < batchSize) return removed;
        }
    }
}
