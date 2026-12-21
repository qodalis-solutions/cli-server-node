import { qcliTableName, type CliTableNameOptions } from '@qodalis/cli-server-abstractions';
import { CliMigrationRunner, codeSource, columnExists, quoteIdent, quoteTable, tableExists, type CliMigrationSource, type CliSqlConnection, type CliSqlDialect, type CliSqlSession } from '@qodalis/cli-server-plugin-databases';
import type { ReportDefinition } from './model';
import { upgradeDefinition } from './upgrade';
import type { ReportSchedule, ReportWorker, StoredRun } from './records';
import type { ReportsStore } from './store';

/** The migration source of the reports tables (`qcli-reports`). */
export const REPORTS_MIGRATION_SOURCE = 'qcli-reports';

/** Base names of the tables; the full name is the prefix (default `Qcli`) + `Reports...`. */
export const REPORTS_TABLES = ['Reports', 'ReportRuns', 'ReportSchedules', 'ReportFavorites', 'ReportWorkers', 'ReportSettings'] as const;
type TableBase = (typeof REPORTS_TABLES)[number];

export interface ReportsTableOptions extends Pick<CliTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

const TYPES: Record<CliSqlDialect, { key: string; short: string; long: string; time: string; int: string }> = {
    postgres: { key: 'varchar(64)', short: 'varchar(200)', long: 'text', time: 'varchar(30)', int: 'integer' },
    mysql: { key: 'varchar(64)', short: 'varchar(200)', long: 'longtext', time: 'varchar(30)', int: 'int' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(200)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int' },
    sqlite: { key: 'TEXT', short: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
};

function tableNames(options: ReportsTableOptions): Record<TableBase, string> {
    return Object.fromEntries(REPORTS_TABLES.map((base) => [base, qcliTableName(base, options)])) as Record<TableBase, string>;
}

/** The reports tables as migrations (source `qcli-reports`). */
export function reportsMigrations(options: ReportsTableOptions = {}): CliMigrationSource {
    const names = tableNames(options);
    const schema = options.schema;
    return codeSource(REPORTS_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'reports tables',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const qt = (base: TableBase) => quoteTable(d, names[base], schema);
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                const create = async (base: TableBase, columns: string[], primaryKey: string[], indexes: string[] = []) => {
                    const table = names[base];
                    if (await tableExists(db, table, schema)) return;
                    await db.exec(`CREATE TABLE ${qt(base)} (${[...columns, `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${primaryKey.map(q).join(', ')})`].join(', ')})`);
                    for (const statement of indexes) await db.exec(statement);
                };
                const index = (base: TableBase, name: string, columns: string[]) => `CREATE INDEX ${q(`IX_${names[base]}_${name}`)} ON ${qt(base)} (${columns.map(q).join(', ')})`;
                await create('Reports', [col('Id', t.key), col('Title', t.short), col('Category', t.short, true), col('Definition', t.long), col('Version', t.int), col('CreatedAt', t.time), col('UpdatedAt', t.time), col('UpdatedBy', t.short, true)], ['Id']);
                await create(
                    'ReportRuns',
                    [col('Id', t.key), col('ReportId', t.key), col('ReportVersion', t.int), col('Status', t.key), col('Trigger', t.key), col('User', t.short, true), col('Params', t.long), col('TimeZone', t.short), col('StartedAt', t.time), col('Duration', t.int), col('Summary', t.long), col('Data', t.long, true), col('Files', t.long)],
                    ['Id'],
                    [index('ReportRuns', 'ReportId', ['ReportId']), index('ReportRuns', 'StartedAt', ['StartedAt'])],
                );
                await create(
                    'ReportSchedules',
                    [col('Id', t.key), col('ReportId', t.key), col('Name', t.short), col('Cron', t.short), col('TimeZone', t.short), col('Params', t.long), col('Formats', t.long), col('Delivery', t.long, true), col('Enabled', t.int), col('LastRunAt', t.time, true), col('LastRunId', t.key, true), col('LastStatus', t.key, true), col('CreatedAt', t.time), col('UpdatedAt', t.time)],
                    ['Id'],
                    [index('ReportSchedules', 'ReportId', ['ReportId'])],
                );
                await create('ReportFavorites', [col('UserId', t.short), col('ReportId', t.key)], ['UserId', 'ReportId']);
            },
            down: async (db) => {
                for (const base of [...REPORTS_TABLES].reverse()) {
                    if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names[base], schema)}`);
                }
            },
        },
        {
            id: '2',
            name: 'work handed to workers',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const runs = quoteTable(d, names.ReportRuns, schema);
                if (!(await columnExists(db, names.ReportRuns, 'Worker', schema))) await db.exec(`ALTER TABLE ${runs} ADD ${d === 'mssql' ? '' : 'COLUMN '}${q('Worker')} ${t.key} NULL`);
                if (!(await tableExists(db, names.ReportWorkers, schema))) {
                    await db.exec(`CREATE TABLE ${quoteTable(d, names.ReportWorkers, schema)} (${q('Id')} ${t.key} NOT NULL, ${q('Formats')} ${t.long} NOT NULL, ${q('At')} ${t.time} NOT NULL, CONSTRAINT ${q(`PK_${names.ReportWorkers}`)} PRIMARY KEY (${q('Id')}))`);
                }
            },
            down: async (db) => {
                if (await tableExists(db, names.ReportWorkers, schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names.ReportWorkers, schema)}`);
            },
        },
        {
            id: '3',
            name: 'settings (shared link secret)',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                if (!(await tableExists(db, names.ReportSettings, schema))) {
                    await db.exec(`CREATE TABLE ${quoteTable(d, names.ReportSettings, schema)} (${q('Name')} ${t.key} NOT NULL, ${q('Value')} ${t.long} NOT NULL, CONSTRAINT ${q(`PK_${names.ReportSettings}`)} PRIMARY KEY (${q('Name')}))`);
                }
            },
            down: async (db) => {
                if (await tableExists(db, names.ReportSettings, schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names.ReportSettings, schema)}`);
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
/** A stored definition in the current shape (saved before data providers existed: upgraded). */
const definitionOf = (v: unknown): ReportDefinition => upgradeDefinition(json<ReportDefinition>(v, undefined as never));
const json = <T>(v: unknown, fallback: T): T => {
    try {
        return v === null || v === undefined ? fallback : (JSON.parse(String(v)) as T);
    } catch {
        return fallback;
    }
};
const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
const CHUNK = 400;

export interface SqlReportsStoreOptions extends ReportsTableOptions {
    connection: CliSqlConnection;
    /** The migration history tables when they are not named like the reports tables: the databases plugin's. */
    history?: ReportsTableOptions;
}

/** The reports plugin's tables in a database (PostgreSQL, MySQL, SQL Server, SQLite). Dates are ISO 8601 UTC text. */
export class SqlReportsStore implements ReportsStore {
    readonly kind = 'database' as const;
    readonly ready: Promise<void>;
    readonly migrationSource: CliMigrationSource;
    readonly connection: CliSqlConnection;
    private readonly names: Record<TableBase, string>;
    private readonly schema?: string;

    constructor(options: SqlReportsStoreOptions) {
        this.connection = options.connection;
        this.schema = options.schema;
        this.names = tableNames(options);
        this.migrationSource = reportsMigrations(options);
        const history = options.history ?? options;
        const runner = new CliMigrationRunner('reports', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this.ready = runner.up({ trigger: 'startup', wait: true }).then((run) => {
            if ('status' in run && run.status === 'failed') throw new Error(`reports schema: ${run.error}`);
        });
        this.ready.catch(() => undefined);
    }

    private async session<T>(fn: (db: CliSqlSession, t: (base: TableBase) => string, q: (name: string) => string) => Promise<T>): Promise<T> {
        await this.ready;
        return this.connection.session((db) => fn(db, (base) => quoteTable(db.dialect, this.names[base], this.schema), (name) => quoteIdent(db.dialect, name)));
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

    private static page(dialect: CliSqlDialect, skip: number, take: number): { sql: string; params: number[] } {
        if (dialect === 'mssql') return { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [skip, take] };
        return { sql: ' LIMIT ? OFFSET ?', params: [take, skip] };
    }

    // ------------------------------------------------------------ definitions

    async listDefinitions(): Promise<ReportDefinition[]> {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT ${q('Definition')} FROM ${t('Reports')} ORDER BY ${q('Id')}`)).map((r) => definitionOf(r.Definition)).filter(Boolean));
    }

    async getDefinition(id: string): Promise<ReportDefinition | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('Definition')} FROM ${t('Reports')} WHERE ${q('Id')} = ?`, [id]);
            return rows[0] ? definitionOf(rows[0].Definition) : undefined;
        });
    }

    async saveDefinition(def: ReportDefinition, expectedVersion?: number): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('Version')} FROM ${t('Reports')} WHERE ${q('Id')} = ?`, [def.id]);
            const text = JSON.stringify(def);
            if (expectedVersion === undefined) {
                if (rows.length > 0) return false;
                await db.query(`INSERT INTO ${t('Reports')} (${['Id', 'Title', 'Category', 'Definition', 'Version', 'CreatedAt', 'UpdatedAt', 'UpdatedBy'].map(q).join(', ')}) VALUES (${marks(8)})`, [def.id, def.title, def.category ?? null, text, def.version, def.createdAt ?? new Date().toISOString(), def.updatedAt ?? new Date().toISOString(), def.updatedBy ?? null]);
                return true;
            }
            if (rows.length === 0 || num(rows[0].Version) !== expectedVersion) return false;
            await db.query(`UPDATE ${t('Reports')} SET ${['Title', 'Category', 'Definition', 'Version', 'UpdatedAt', 'UpdatedBy'].map((c) => `${q(c)} = ?`).join(', ')} WHERE ${q('Id')} = ?`, [def.title, def.category ?? null, text, def.version, def.updatedAt ?? new Date().toISOString(), def.updatedBy ?? null, def.id]);
            return true;
        });
    }

    async deleteDefinition(id: string): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Reports')} WHERE ${q('Id')} = ?`, [id]);
            if (rows.length === 0) return false;
            await db.query(`DELETE FROM ${t('Reports')} WHERE ${q('Id')} = ?`, [id]);
            return true;
        });
    }

    // ------------------------------------------------------------ runs

    private static run(r: Row): StoredRun {
        return {
            id: String(r.Id),
            reportId: String(r.ReportId),
            reportVersion: num(r.ReportVersion),
            status: String(r.Status) as StoredRun['status'],
            trigger: String(r.Trigger) as StoredRun['trigger'],
            user: str(r.User),
            params: json(r.Params, {}),
            timeZone: String(r.TimeZone),
            startedAt: String(r.StartedAt),
            duration: num(r.Duration),
            summary: json(r.Summary, { reportTitle: '', datasets: {}, stats: {}, charts: {}, texts: {} }),
            data: r.Data === null || r.Data === undefined ? null : json(r.Data, null),
            files: json(r.Files, []),
        };
    }

    async saveRun(run: StoredRun): Promise<void> {
        await this.session(async (db, t, q) => {
            await db.query(
                `INSERT INTO ${t('ReportRuns')} (${['Id', 'ReportId', 'ReportVersion', 'Status', 'Trigger', 'User', 'Params', 'TimeZone', 'StartedAt', 'Duration', 'Summary', 'Data', 'Files'].map(q).join(', ')}) VALUES (${marks(13)})`,
                [run.id, run.reportId, run.reportVersion, run.status, run.trigger, run.user, JSON.stringify(run.params), run.timeZone, run.startedAt, Math.round(run.duration), JSON.stringify(run.summary), run.data ? JSON.stringify(run.data) : null, JSON.stringify(run.files)],
            );
        });
    }

    async updateRun(id: string, changes: { files?: StoredRun['files']; data?: StoredRun['data'] }): Promise<void> {
        await this.session(async (db, t, q) => {
            if (changes.files) await db.query(`UPDATE ${t('ReportRuns')} SET ${q('Files')} = ? WHERE ${q('Id')} = ?`, [JSON.stringify(changes.files), id]);
            if (changes.data !== undefined) await db.query(`UPDATE ${t('ReportRuns')} SET ${q('Data')} = ? WHERE ${q('Id')} = ?`, [changes.data ? JSON.stringify(changes.data) : null, id]);
        });
    }

    async replaceRun(run: StoredRun): Promise<void> {
        await this.session(async (db, t, q) => {
            await db.query(
                `UPDATE ${t('ReportRuns')} SET ${['ReportVersion', 'Status', 'Trigger', 'User', 'Params', 'TimeZone', 'StartedAt', 'Duration', 'Summary', 'Data', 'Files'].map((c) => `${q(c)} = ?`).join(', ')} WHERE ${q('Id')} = ?`,
                [run.reportVersion, run.status, run.trigger, run.user, JSON.stringify(run.params), run.timeZone, run.startedAt, Math.round(run.duration), JSON.stringify(run.summary), run.data ? JSON.stringify(run.data) : null, JSON.stringify(run.files), run.id],
            );
        });
    }

    async listWork(statuses: Array<'queued' | 'running'>, limit: number): Promise<StoredRun[]> {
        if (statuses.length === 0) return [];
        return this.session(async (db, t, q) => {
            const page = SqlReportsStore.page(db.dialect, 0, limit);
            const rows = await db.query<Row>(`SELECT * FROM ${t('ReportRuns')} WHERE ${q('Status')} IN (${marks(statuses.length)}) ORDER BY ${q('StartedAt')}, ${q('Id')}${page.sql}`, [...statuses, ...page.params]);
            return rows.map(SqlReportsStore.run);
        });
    }

    async claimRun(id: string, worker: string): Promise<boolean> {
        return this.session(async (db, t, q) => {
            // One UPDATE decides the winner (the others find the status changed); the row says who it was
            await db.query(`UPDATE ${t('ReportRuns')} SET ${q('Status')} = ?, ${q('Worker')} = ? WHERE ${q('Id')} = ? AND ${q('Status')} = ?`, ['running', worker, id, 'queued']);
            const rows = await db.query<Row>(`SELECT ${q('Status')}, ${q('Worker')} FROM ${t('ReportRuns')} WHERE ${q('Id')} = ?`, [id]);
            return rows[0]?.Status === 'running' && rows[0]?.Worker === worker;
        });
    }

    async saveWorker(worker: ReportWorker): Promise<void> {
        await this.tx(async (db, t, q) => {
            await db.query(`DELETE FROM ${t('ReportWorkers')} WHERE ${q('Id')} = ?`, [worker.id]);
            await db.query(`INSERT INTO ${t('ReportWorkers')} (${['Id', 'Formats', 'At'].map(q).join(', ')}) VALUES (${marks(3)})`, [worker.id, JSON.stringify(worker.formats), worker.at]);
        });
    }

    async deleteWorker(id: string): Promise<void> {
        await this.session(async (db, t, q) => {
            await db.query(`DELETE FROM ${t('ReportWorkers')} WHERE ${q('Id')} = ?`, [id]);
        });
    }

    async getOrCreateSetting(name: string, value: string): Promise<string> {
        return this.session(async (db, t, q) => {
            const read = async () => (await db.query<Row>(`SELECT ${q('Value')} FROM ${t('ReportSettings')} WHERE ${q('Name')} = ?`, [name]))[0]?.Value;
            const existing = await read();
            if (existing !== undefined && existing !== null) return String(existing);
            try {
                await db.query(`INSERT INTO ${t('ReportSettings')} (${q('Name')}, ${q('Value')}) VALUES (?, ?)`, [name, value]);
            } catch (err) {
                // another process inserted it first (primary key): the row decides
                if ((await read()) === undefined) throw err;
            }
            return String(await read());
        });
    }

    async listWorkers(): Promise<ReportWorker[]> {
        return this.session(async (db, t) => (await db.query<Row>(`SELECT * FROM ${t('ReportWorkers')}`)).map((r) => ({ id: String(r.Id), formats: json<string[]>(r.Formats, []), at: String(r.At) })));
    }

    async getRun(id: string): Promise<StoredRun | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('ReportRuns')} WHERE ${q('Id')} = ?`, [id]);
            return rows[0] ? SqlReportsStore.run(rows[0]) : undefined;
        });
    }

    async listRuns(reportId: string, skip: number, take: number): Promise<{ items: StoredRun[]; total: number }> {
        return this.session(async (db, t, q) => {
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('n')} FROM ${t('ReportRuns')} WHERE ${q('ReportId')} = ?`, [reportId]))[0]?.n);
            const page = SqlReportsStore.page(db.dialect, skip, take);
            const rows = await db.query<Row>(`SELECT * FROM ${t('ReportRuns')} WHERE ${q('ReportId')} = ? ORDER BY ${q('StartedAt')} DESC, ${q('Id')}${page.sql}`, [reportId, ...page.params]);
            return { items: rows.map(SqlReportsStore.run), total };
        });
    }

    async deleteRuns(filter: { before?: string; reportId?: string }): Promise<string[]> {
        return this.tx(async (db, t, q) => {
            const where: string[] = [];
            const params: unknown[] = [];
            if (filter.before !== undefined) {
                where.push(`${q('StartedAt')} < ?`);
                params.push(filter.before);
            }
            if (filter.reportId !== undefined) {
                where.push(`${q('ReportId')} = ?`);
                params.push(filter.reportId);
            }
            if (where.length === 0) return [];
            const ids = (await db.query<Row>(`SELECT ${q('Id')} FROM ${t('ReportRuns')} WHERE ${where.join(' OR ')}`, params)).map((r) => String(r.Id));
            for (let i = 0; i < ids.length; i += CHUNK) {
                const part = ids.slice(i, i + CHUNK);
                await db.query(`DELETE FROM ${t('ReportRuns')} WHERE ${q('Id')} IN (${marks(part.length)})`, part);
            }
            return ids;
        });
    }

    // ------------------------------------------------------------ schedules

    private static schedule(r: Row): ReportSchedule {
        return {
            id: String(r.Id),
            reportId: String(r.ReportId),
            name: String(r.Name),
            cron: String(r.Cron),
            timeZone: String(r.TimeZone),
            params: json(r.Params, {}),
            formats: json(r.Formats, []),
            delivery: json(r.Delivery, null),
            enabled: num(r.Enabled) === 1,
            lastRunAt: str(r.LastRunAt),
            lastRunId: str(r.LastRunId),
            lastStatus: str(r.LastStatus),
            createdAt: String(r.CreatedAt),
            updatedAt: String(r.UpdatedAt),
        };
    }

    async listSchedules(reportId?: string): Promise<ReportSchedule[]> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('ReportSchedules')}${reportId !== undefined ? ` WHERE ${q('ReportId')} = ?` : ''} ORDER BY ${q('CreatedAt')}, ${q('Id')}`, reportId !== undefined ? [reportId] : []);
            return rows.map(SqlReportsStore.schedule);
        });
    }

    async getSchedule(id: string): Promise<ReportSchedule | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('ReportSchedules')} WHERE ${q('Id')} = ?`, [id]);
            return rows[0] ? SqlReportsStore.schedule(rows[0]) : undefined;
        });
    }

    async saveSchedule(s: ReportSchedule): Promise<void> {
        await this.tx(async (db, t, q) => {
            const exists = (await db.query<Row>(`SELECT ${q('Id')} FROM ${t('ReportSchedules')} WHERE ${q('Id')} = ?`, [s.id])).length > 0;
            const values = [s.reportId, s.name, s.cron, s.timeZone, JSON.stringify(s.params), JSON.stringify(s.formats), s.delivery ? JSON.stringify(s.delivery) : null, s.enabled ? 1 : 0, s.lastRunAt, s.lastRunId, s.lastStatus, s.updatedAt];
            const cols = ['ReportId', 'Name', 'Cron', 'TimeZone', 'Params', 'Formats', 'Delivery', 'Enabled', 'LastRunAt', 'LastRunId', 'LastStatus', 'UpdatedAt'];
            if (exists) await db.query(`UPDATE ${t('ReportSchedules')} SET ${cols.map((c) => `${q(c)} = ?`).join(', ')} WHERE ${q('Id')} = ?`, [...values, s.id]);
            else await db.query(`INSERT INTO ${t('ReportSchedules')} (${['Id', ...cols, 'CreatedAt'].map(q).join(', ')}) VALUES (${marks(cols.length + 2)})`, [s.id, ...values, s.createdAt]);
        });
    }

    async deleteSchedule(id: string): Promise<boolean> {
        return this.session(async (db, t, q) => {
            const exists = (await db.query<Row>(`SELECT ${q('Id')} FROM ${t('ReportSchedules')} WHERE ${q('Id')} = ?`, [id])).length > 0;
            if (exists) await db.query(`DELETE FROM ${t('ReportSchedules')} WHERE ${q('Id')} = ?`, [id]);
            return exists;
        });
    }

    // ------------------------------------------------------------ favorites

    async listFavorites(userId: string): Promise<string[]> {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT ${q('ReportId')} FROM ${t('ReportFavorites')} WHERE ${q('UserId')} = ? ORDER BY ${q('ReportId')}`, [userId])).map((r) => String(r.ReportId)));
    }

    async setFavorite(userId: string, reportId: string, favorite: boolean): Promise<void> {
        await this.tx(async (db, t, q) => {
            const exists = (await db.query<Row>(`SELECT ${q('UserId')} FROM ${t('ReportFavorites')} WHERE ${q('UserId')} = ? AND ${q('ReportId')} = ?`, [userId, reportId])).length > 0;
            if (favorite && !exists) await db.query(`INSERT INTO ${t('ReportFavorites')} (${q('UserId')}, ${q('ReportId')}) VALUES (?, ?)`, [userId, reportId]);
            if (!favorite && exists) await db.query(`DELETE FROM ${t('ReportFavorites')} WHERE ${q('UserId')} = ? AND ${q('ReportId')} = ?`, [userId, reportId]);
        });
    }

    async deleteFavorites(reportId: string): Promise<void> {
        await this.session((db, t, q) => db.query(`DELETE FROM ${t('ReportFavorites')} WHERE ${q('ReportId')} = ?`, [reportId]));
    }
}
