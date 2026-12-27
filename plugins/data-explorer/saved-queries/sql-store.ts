import { randomUUID } from 'crypto';
import { qcliTableName, type CliTableNameOptions } from '@qodalis/cli-server-abstractions';
import { CliMigrationRunner, codeSource, quoteIdent, quoteTable, tableExists, type CliMigrationSource, type CliSqlConnection, type CliSqlDialect, type CliSqlSession } from '@qodalis/cli-server-plugin-databases';
import type { DataExplorerSavedQueryStore, SavedQuery, SavedQueryFilter, SavedQueryInput, SavedQueryOwner, SavedQueryUpdate } from './store';

/** The migration source of the saved queries table (`qcli-data-explorer`). */
export const SAVED_QUERIES_MIGRATION_SOURCE = 'qcli-data-explorer';

/** The base name of the table; the full name is the prefix (default `Qcli`) + `DataExplorerSavedQueries`. */
export const SAVED_QUERIES_TABLE = 'DataExplorerSavedQueries';

export interface SavedQueriesTableOptions extends Pick<CliTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

const TYPES: Record<CliSqlDialect, { key: string; name: string; text: string; long: string; time: string; int: string }> = {
    postgres: { key: 'varchar(64)', name: 'varchar(200)', text: 'varchar(1000)', long: 'text', time: 'varchar(30)', int: 'integer' },
    mysql: { key: 'varchar(64)', name: 'varchar(200)', text: 'varchar(1000)', long: 'longtext', time: 'varchar(30)', int: 'int' },
    mssql: { key: 'nvarchar(64)', name: 'nvarchar(200)', text: 'nvarchar(1000)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int' },
    sqlite: { key: 'TEXT', name: 'TEXT', text: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
};

const TX: Record<CliSqlDialect, { begin: string; commit: string; rollback: string }> = {
    postgres: { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mysql: { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mssql: { begin: 'BEGIN TRANSACTION', commit: 'COMMIT TRANSACTION', rollback: 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' },
    sqlite: { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' },
};

/** The columns, in the order the statements use them. `Token` is internal: a nonce each write leaves, so a writer can tell its update won. */
const COLUMNS = ['Id', 'Name', 'Description', 'Source', 'Language', 'Query', 'Parameters', 'Shared', 'OwnerId', 'OwnerName', 'CreatedAt', 'UpdatedAt', 'Version', 'Token'] as const;

/** The saved queries table as a migration (source `qcli-data-explorer`). */
export function savedQueriesMigrations(options: SavedQueriesTableOptions = {}): CliMigrationSource {
    const table = qcliTableName(SAVED_QUERIES_TABLE, options);
    const schema = options.schema;
    return codeSource(SAVED_QUERIES_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'saved queries table',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                if (await tableExists(db, table, schema)) return;
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                await db.exec(
                    `CREATE TABLE ${quoteTable(d, table, schema)} (${[
                        col('Id', t.key),
                        col('Name', t.name),
                        col('Description', t.text),
                        col('Source', t.name, true),
                        col('Language', t.key),
                        col('Query', t.long),
                        col('Parameters', t.long, true),
                        col('Shared', t.int),
                        col('OwnerId', t.name),
                        col('OwnerName', t.name),
                        col('CreatedAt', t.time),
                        col('UpdatedAt', t.time),
                        col('Version', t.int),
                        col('Token', t.key, true),
                        `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${q('Id')})`,
                    ].join(', ')})`,
                );
                await db.exec(`CREATE INDEX ${q(`IX_${table}_OwnerId`)} ON ${quoteTable(d, table, schema)} (${q('OwnerId')})`);
                await db.exec(`CREATE INDEX ${q(`IX_${table}_Source`)} ON ${quoteTable(d, table, schema)} (${q('Source')})`);
            },
            down: async (db) => {
                if (await tableExists(db, table, schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, table, schema)}`);
            },
        },
    ]);
}

type Row = Record<string, unknown>;

const json = (v: unknown): Record<string, unknown> | undefined => {
    try {
        const parsed = v === null || v === undefined ? undefined : (JSON.parse(String(v)) as unknown);
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
};

const recordOf = (r: Row): SavedQuery => {
    const parameters = json(r.Parameters);
    return {
        id: String(r.Id),
        name: String(r.Name),
        description: String(r.Description ?? ''),
        source: r.Source === null || r.Source === undefined ? null : String(r.Source),
        language: String(r.Language),
        query: String(r.Query),
        ...(parameters ? { parameters } : {}),
        shared: Number(r.Shared) === 1,
        ownerId: String(r.OwnerId),
        ownerName: String(r.OwnerName ?? ''),
        createdAt: String(r.CreatedAt),
        updatedAt: String(r.UpdatedAt),
        version: Number(r.Version) || 0,
    };
};

const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
/** A LIKE pattern for "contains `text`", with `!` as the escape character (the one escape every dialect reads the same). */
const likePattern = (text: string) => `%${text.toLowerCase().replace(/[!%_[]/g, (c) => `!${c}`)}%`;

export interface SqlSavedQueryStoreOptions extends SavedQueriesTableOptions {
    connection: CliSqlConnection;
    /** The migration history tables when they are not named like this table: the databases plugin's. */
    history?: SavedQueriesTableOptions;
}

/**
 * Saved queries in a table of a database (PostgreSQL, MySQL, SQL Server, SQLite). Every value is a bound parameter and
 * every identifier is quoted by the databases plugin's helpers. Dates are ISO 8601 UTC text. An update is
 * `UPDATE ... WHERE Id = ? AND Version = ?`, so a lost race is a conflict and never an overwrite.
 */
export class SqlSavedQueryStore implements DataExplorerSavedQueryStore {
    readonly kind = 'database' as const;
    readonly ready: Promise<void>;
    readonly migrationSource: CliMigrationSource;
    readonly connection: CliSqlConnection;
    private readonly table: string;
    private readonly schema?: string;

    constructor(options: SqlSavedQueryStoreOptions) {
        this.connection = options.connection;
        this.schema = options.schema;
        this.table = qcliTableName(SAVED_QUERIES_TABLE, options);
        this.migrationSource = savedQueriesMigrations(options);
        const history = options.history ?? options;
        const runner = new CliMigrationRunner('data-explorer', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this.ready = runner.up({ trigger: 'startup', wait: true }).then((run) => {
            if ('status' in run && run.status === 'failed') throw new Error(`saved queries schema: ${run.error}`);
        });
        this.ready.catch(() => undefined);
    }

    private async session<T>(fn: (db: CliSqlSession, t: string, q: (name: string) => string) => Promise<T>): Promise<T> {
        await this.ready;
        return this.connection.session((db) => fn(db, quoteTable(db.dialect, this.table, this.schema), (name) => quoteIdent(db.dialect, name)));
    }

    private tx<T>(fn: (db: CliSqlSession, t: string, q: (name: string) => string) => Promise<T>): Promise<T> {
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

    async list(f: SavedQueryFilter): Promise<{ items: SavedQuery[]; total: number }> {
        return this.session(async (db, t, q) => {
            // The same rule as `matchesFilter`, in SQL: own, or shared and visible by source, language or (managers) orphaned source
            const params: unknown[] = [];
            const inList = (column: string, values: string[], negate = false): string => {
                if (values.length === 0) return negate ? '1 = 1' : '1 = 0';
                params.push(...values);
                return `${q(column)} ${negate ? 'NOT IN' : 'IN'} (${marks(values.length)})`;
            };
            const own = () => {
                params.push(f.userId);
                return `${q('OwnerId')} = ?`;
            };
            const sharedVisible = () => {
                const parts = [`(${q('Source')} IS NOT NULL AND ${inList('Source', f.sources)})`, `(${q('Source')} IS NULL AND ${inList('Language', f.languages)})`];
                if (f.manage) parts.push(`(${q('Source')} IS NOT NULL AND ${inList('Source', f.knownSources, true)})`);
                return `(${q('Shared')} = 1 AND (${parts.join(' OR ')}))`;
            };
            const where: string[] = [];
            if (f.scope === 'mine') where.push(own());
            else if (f.scope === 'shared') where.push(`(${q('Shared')} = 1 AND (${own()} OR ${sharedVisible()}))`);
            else where.push(`(${own()} OR ${sharedVisible()})`);
            if (f.source !== undefined) {
                params.push(f.source);
                const bySource = `${q('Source')} = ?`;
                if (f.sourceLanguage !== undefined) {
                    params.push(f.sourceLanguage);
                    where.push(`(${bySource} OR (${q('Source')} IS NULL AND ${q('Language')} = ?))`);
                } else where.push(bySource);
            }
            if (f.q) {
                const pattern = likePattern(f.q);
                params.push(pattern, pattern);
                where.push(`(LOWER(${q('Name')}) LIKE ? ESCAPE '!' OR LOWER(${q('Description')}) LIKE ? ESCAPE '!')`);
            }
            const clause = where.join(' AND ');
            const total = Number((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t} WHERE ${clause}`, params))[0]?.N ?? 0);
            const skip = (f.page - 1) * f.size;
            const order = `ORDER BY LOWER(${q('Name')}) ASC, ${q('UpdatedAt')} DESC, ${q('Id')} ASC`;
            const page = db.dialect === 'mssql' ? { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', values: [skip, f.size] } : { sql: ' LIMIT ? OFFSET ?', values: [f.size, skip] };
            const rows = await db.query<Row>(`SELECT ${COLUMNS.map(q).join(', ')} FROM ${t} WHERE ${clause} ${order}${page.sql}`, [...params, ...page.values]);
            return { items: rows.map(recordOf), total };
        });
    }

    async get(id: string): Promise<SavedQuery | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${COLUMNS.map(q).join(', ')} FROM ${t} WHERE ${q('Id')} = ?`, [id]);
            return rows[0] ? recordOf(rows[0]) : undefined;
        });
    }

    async create(input: SavedQueryInput, owner: SavedQueryOwner): Promise<SavedQuery> {
        const now = new Date().toISOString();
        const record: SavedQuery = {
            id: randomUUID(),
            name: input.name,
            description: input.description,
            source: input.source,
            language: input.language,
            query: input.query,
            ...(input.parameters ? { parameters: input.parameters } : {}),
            shared: input.shared,
            ownerId: owner.id,
            ownerName: owner.name,
            createdAt: now,
            updatedAt: now,
            version: 1,
        };
        await this.session(async (db, t, q) => {
            await db.query(`INSERT INTO ${t} (${COLUMNS.map(q).join(', ')}) VALUES (${marks(COLUMNS.length)})`, [
                record.id,
                record.name,
                record.description,
                record.source,
                record.language,
                record.query,
                record.parameters ? JSON.stringify(record.parameters) : null,
                record.shared ? 1 : 0,
                record.ownerId,
                record.ownerName,
                record.createdAt,
                record.updatedAt,
                record.version,
                null,
            ]);
        });
        return record;
    }

    async update(id: string, input: SavedQueryInput, expectedVersion: number): Promise<SavedQueryUpdate> {
        const token = randomUUID();
        const updatedAt = new Date().toISOString();
        // One transaction: the UPDATE holds the row until the SELECT has read it, so a token that is ours means our update won
        return this.tx(async (db, t, q) => {
            const set = ['Name', 'Description', 'Source', 'Language', 'Query', 'Parameters', 'Shared', 'UpdatedAt', 'Version', 'Token'].map((c) => `${q(c)} = ?`).join(', ');
            await db.query(`UPDATE ${t} SET ${set} WHERE ${q('Id')} = ? AND ${q('Version')} = ?`, [
                input.name,
                input.description,
                input.source,
                input.language,
                input.query,
                input.parameters ? JSON.stringify(input.parameters) : null,
                input.shared ? 1 : 0,
                updatedAt,
                expectedVersion + 1,
                token,
                id,
                expectedVersion,
            ]);
            const rows = await db.query<Row>(`SELECT ${COLUMNS.map(q).join(', ')} FROM ${t} WHERE ${q('Id')} = ?`, [id]);
            if (!rows[0]) return { ok: false, reason: 'missing' } as const;
            if (rows[0].Token === token) return { ok: true, query: recordOf(rows[0]) } as const;
            return { ok: false, reason: 'conflict', current: recordOf(rows[0]) } as const;
        });
    }

    async delete(id: string): Promise<boolean> {
        return this.tx(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t} WHERE ${q('Id')} = ?`, [id]);
            if (rows.length === 0) return false;
            await db.query(`DELETE FROM ${t} WHERE ${q('Id')} = ?`, [id]);
            return true;
        });
    }

    async countByOwner(ownerId: string): Promise<number> {
        return this.session(async (db, t, q) => Number((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t} WHERE ${q('OwnerId')} = ?`, [ownerId]))[0]?.N ?? 0));
    }
}
