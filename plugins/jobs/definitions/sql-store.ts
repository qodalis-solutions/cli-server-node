import { qcliTableName, type CliTableNameOptions, type PageRequest } from '@qodalis/cli-server-abstractions';
import {
    CliMigrationRunner,
    codeSource,
    quoteIdent,
    quoteTable,
    tableExists,
    type CliMigrationSource,
    type CliSqlConnection,
    type CliSqlDialect,
    type CliSqlSession,
} from '@qodalis/cli-server-plugin-databases';
import type { JobDefinition } from './model';
import type { ICliJobDefinitionStore, JobDefinitionRecord, JobDefinitionVersionRecord, JobDefinitionVersionRow } from './store';

/** The migration source of the job definition tables (`qcli-jobs`). */
export const JOBS_MIGRATION_SOURCE = 'qcli-jobs';
export const JOBS_TABLES = ['JobDefinitions', 'JobDefinitionVersions'] as const;
type TableBase = (typeof JOBS_TABLES)[number];

export interface JobsTableOptions extends Pick<CliTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

const TYPES: Record<CliSqlDialect, { key: string; short: string; long: string; time: string; int: string }> = {
    postgres: { key: 'varchar(64)', short: 'varchar(200)', long: 'text', time: 'varchar(30)', int: 'integer' },
    mysql: { key: 'varchar(64)', short: 'varchar(200)', long: 'longtext', time: 'varchar(30)', int: 'int' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(200)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int' },
    sqlite: { key: 'TEXT', short: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
};

const tableNames = (options: JobsTableOptions): Record<TableBase, string> => Object.fromEntries(JOBS_TABLES.map((base) => [base, qcliTableName(base, options)])) as Record<TableBase, string>;

/** The tables `QcliJobDefinitions` and `QcliJobDefinitionVersions` as migrations (source `qcli-jobs`, migration `1`). */
export function jobsMigrations(options: JobsTableOptions = {}): CliMigrationSource {
    const names = tableNames(options);
    const schema = options.schema;
    return codeSource(JOBS_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'job definition tables',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                const create = async (base: TableBase, columns: string[], primaryKey: string[]) => {
                    const table = names[base];
                    if (await tableExists(db, table, schema)) return;
                    await db.exec(`CREATE TABLE ${quoteTable(d, table, schema)} (${[...columns, `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${primaryKey.map(q).join(', ')})`].join(', ')})`);
                };
                await create(
                    'JobDefinitions',
                    [col('Name', t.short), col('DefinitionJson', t.long), col('Revision', t.int), col('Version', t.int), col('CreatedAt', t.time), col('CreatedBy', t.short, true), col('UpdatedAt', t.time), col('UpdatedBy', t.short, true)],
                    ['Name'],
                );
                await create(
                    'JobDefinitionVersions',
                    [col('Name', t.short), col('Version', t.int), col('DefinitionJson', t.long), col('SavedAt', t.time), col('SavedBy', t.short, true), col('Note', t.short, true)],
                    ['Name', 'Version'],
                );
            },
            down: async (db) => {
                for (const base of [...JOBS_TABLES].reverse()) {
                    if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names[base], schema)}`);
                }
            },
        },
    ]);
}

const TX: Record<CliSqlDialect, { begin: string; commit: string; rollback: string }> = {
    postgres: { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mysql: { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mssql: { begin: 'BEGIN TRANSACTION', commit: 'COMMIT TRANSACTION', rollback: 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' },
    sqlite: { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' },
};

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => Number(v) || 0;
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v ?? ''));
const parse = (v: unknown): JobDefinition => JSON.parse(String(v)) as JobDefinition;

function isUniqueViolation(err: unknown): boolean {
    const e = err as { code?: unknown; errno?: unknown; number?: unknown; message?: unknown; originalError?: { number?: unknown } } | null;
    if (!e || typeof e !== 'object') return false;
    const code = String(e.code ?? '');
    if (code === '23505' || code === 'ER_DUP_ENTRY' || e.errno === 1062) return true;
    if (code.startsWith('SQLITE_CONSTRAINT') && /UNIQUE|PRIMARYKEY|PRIMARY KEY/i.test(`${code} ${String(e.message ?? '')}`)) return true;
    const n = Number(e.number ?? e.originalError?.number);
    return n === 2627 || n === 2601;
}

export interface SqlJobDefinitionStoreOptions extends JobsTableOptions {
    connection: CliSqlConnection;
    /** The migration history tables when they are not named like the job tables: the databases plugin's. */
    history?: JobsTableOptions;
}

/** Definitions in a database (PostgreSQL, MySQL, SQL Server, SQLite), created by the migration source `qcli-jobs`. */
export class SqlJobDefinitionStore implements ICliJobDefinitionStore {
    readonly kind = 'sql' as const;
    readonly migrationSource: CliMigrationSource;
    private readonly names: Record<TableBase, string>;
    private readonly schema?: string;
    private readonly _ready: Promise<void>;

    constructor(private readonly options: SqlJobDefinitionStoreOptions) {
        this.schema = options.schema;
        this.names = tableNames(options);
        this.migrationSource = jobsMigrations(options);
        const history = options.history ?? options;
        const runner = new CliMigrationRunner('jobs', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this._ready = runner.up({ trigger: 'startup', wait: true }).then((run) => {
            if ('status' in run && run.status === 'failed') throw new Error(`jobs schema: ${run.error}`);
        });
        this._ready.catch(() => undefined);
    }

    ready(): Promise<void> {
        return this._ready;
    }

    async close(): Promise<void> {}

    private async session<T>(fn: (db: CliSqlSession, t: (base: TableBase) => string, q: (name: string) => string) => Promise<T>): Promise<T> {
        await this._ready;
        return this.options.connection.session((db) => fn(db, (base) => quoteTable(db.dialect, this.names[base], this.schema), (name) => quoteIdent(db.dialect, name)));
    }

    private async tx<T>(fn: (db: CliSqlSession, t: (base: TableBase) => string, q: (name: string) => string) => Promise<T>): Promise<T> {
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

    private static record(r: Row): JobDefinitionRecord {
        return { name: String(r.Name), definition: parse(r.DefinitionJson), revision: num(r.Revision), version: num(r.Version), createdAt: iso(r.CreatedAt), createdBy: str(r.CreatedBy), updatedAt: iso(r.UpdatedAt), updatedBy: str(r.UpdatedBy) };
    }

    async list(): Promise<JobDefinitionRecord[]> {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT * FROM ${t('JobDefinitions')} ORDER BY ${q('Name')}`)).map(SqlJobDefinitionStore.record));
    }

    async get(name: string): Promise<JobDefinitionRecord | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('JobDefinitions')} WHERE ${q('Name')} = ?`, [name]);
            return rows[0] ? SqlJobDefinitionStore.record(rows[0]) : undefined;
        });
    }

    private static async insertVersion(db: CliSqlSession, t: (base: TableBase) => string, q: (name: string) => string, v: JobDefinitionVersionRecord): Promise<void> {
        await db.query(`INSERT INTO ${t('JobDefinitionVersions')} (${['Name', 'Version', 'DefinitionJson', 'SavedAt', 'SavedBy', 'Note'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?)`, [v.name, v.version, JSON.stringify(v.definition), v.savedAt, v.savedBy, v.note]);
    }

    async insert(record: JobDefinitionRecord, version: JobDefinitionVersionRecord): Promise<boolean> {
        try {
            return await this.tx(async (db, t, q) => {
                await db.query(
                    `INSERT INTO ${t('JobDefinitions')} (${['Name', 'DefinitionJson', 'Revision', 'Version', 'CreatedAt', 'CreatedBy', 'UpdatedAt', 'UpdatedBy'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [record.name, JSON.stringify(record.definition), record.revision, record.version, record.createdAt, record.createdBy, record.updatedAt, record.updatedBy],
                );
                await SqlJobDefinitionStore.insertVersion(db, t, q, version);
                return true;
            });
        } catch (err) {
            if (isUniqueViolation(err)) return false;
            throw err;
        }
    }

    async update(record: JobDefinitionRecord, expectedRevision: number, version: JobDefinitionVersionRecord): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const hint = db.dialect === 'mssql' ? ' WITH (UPDLOCK, HOLDLOCK)' : '';
            const suffix = db.dialect === 'postgres' || db.dialect === 'mysql' ? ' FOR UPDATE' : '';
            const rows = await db.query<Row>(`SELECT ${q('Name')} FROM ${t('JobDefinitions')}${hint} WHERE ${q('Name')} = ? AND ${q('Revision')} = ?${suffix}`, [record.name, expectedRevision]);
            if (rows.length === 0) return false;
            await db.query(
                `UPDATE ${t('JobDefinitions')} SET ${['DefinitionJson', 'Revision', 'Version', 'UpdatedAt', 'UpdatedBy'].map((c) => `${q(c)} = ?`).join(', ')} WHERE ${q('Name')} = ?`,
                [JSON.stringify(record.definition), record.revision, record.version, record.updatedAt, record.updatedBy, record.name],
            );
            await SqlJobDefinitionStore.insertVersion(db, t, q, version);
            return true;
        });
    }

    async remove(name: string): Promise<void> {
        await this.tx(async (db, t, q) => {
            await db.query(`DELETE FROM ${t('JobDefinitionVersions')} WHERE ${q('Name')} = ?`, [name]);
            await db.query(`DELETE FROM ${t('JobDefinitions')} WHERE ${q('Name')} = ?`, [name]);
        });
    }

    async listVersions(name: string, paging: PageRequest): Promise<{ items: JobDefinitionVersionRow[]; total: number }> {
        return this.session(async (db, t, q) => {
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('JobDefinitionVersions')} WHERE ${q('Name')} = ?`, [name]))[0]?.N);
            const page = db.dialect === 'mssql' ? { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [paging.skip, paging.size] } : { sql: ' LIMIT ? OFFSET ?', params: [paging.size, paging.skip] };
            const rows = await db.query<Row>(`SELECT ${['Name', 'Version', 'SavedAt', 'SavedBy', 'Note'].map(q).join(', ')} FROM ${t('JobDefinitionVersions')} WHERE ${q('Name')} = ? ORDER BY ${q('Version')} DESC${page.sql}`, [name, ...page.params]);
            return { items: rows.map((r) => ({ name: String(r.Name), version: num(r.Version), savedAt: iso(r.SavedAt), savedBy: str(r.SavedBy), note: str(r.Note) })), total };
        });
    }

    async getVersion(name: string, version: number): Promise<JobDefinitionVersionRecord | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('JobDefinitionVersions')} WHERE ${q('Name')} = ? AND ${q('Version')} = ?`, [name, version]);
            const r = rows[0];
            return r ? { name: String(r.Name), version: num(r.Version), definition: parse(r.DefinitionJson), savedAt: iso(r.SavedAt), savedBy: str(r.SavedBy), note: str(r.Note) } : undefined;
        });
    }
}
