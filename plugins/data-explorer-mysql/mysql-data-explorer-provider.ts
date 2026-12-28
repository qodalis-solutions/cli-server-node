import {
    IDataExplorerProvider,
    DataExplorerBrowseRequest,
    DataExplorerBrowseResult,
    DataExplorerAccessRequest,
    DataExplorerAccessResult,
    DataExplorerCapabilities,
    DataExplorerExecutionContext,
    DataExplorerObject,
    DataExplorerObjectDetails,
    DataExplorerOperationContext,
    DataExplorerPlan,
    DataExplorerResult,
    DataExplorerResultSet,
    DataExplorerSchemaResult,
    DataExplorerProviderOptions,
    DataExplorerRelationsRequest,
    DataExplorerRelationsResult,
    attemptAccess,
    bindNamedParameters,
    declaredNames,
    hasParameters,
} from '@qodalis/cli-server-abstractions';
import * as mysql from 'mysql2/promise';
import { Readable } from 'stream';
import { CLI_INSTALLED_PLUGIN, dataExplorerMysqlInstalledPlugin } from './package-info';
import {
    ACCESS_GRANTS_SQL,
    ACCESS_IDENTITY_SQL,
    accessOf,
    BROWSE_COLUMNS_SQL,
    CatalogRow,
    COLUMNS_SQL,
    describeParts,
    ESTIMATE_SQL,
    FOREIGN_KEYS_SQL,
    INDEXES_SQL,
    grantsUsingSql,
    PROPERTIES_SQL,
    quoteIdent,
    RELATIONS_COLUMNS_SQL,
    RELATIONS_FOREIGN_KEYS_SQL,
    RELATIONS_KEYS_SQL,
    relationsOf,
    rolesOfGrant,
    SCHEMA_SQL,
    schemaTablesOf,
    typeNameOf,
    VIEW_SQL,
} from './mysql-catalog';
import { planTreeOf } from './mysql-plan';

/** Connection configuration for the MySQL data explorer provider. */
export interface MysqlConnectionOptions {
    /** MySQL connection URI. */
    connectionString: string;
}

/** Rows handed to an export's receiver at a time. */
export const EXPORT_CHUNK_ROWS = 500;

/** A table with at least this many estimated rows is not counted for a browse page: the estimate is its total. */
const ESTIMATE_FROM_ROWS = 10_000;

/** The error numbers of a statement stopped by its time limit: MySQL `MAX_EXECUTION_TIME`, MariaDB `max_statement_time`. */
const TIMEOUT_ERRORS = new Set([3024, 1969]);

/** A field of a result, as the driver describes it. */
interface FieldInfo {
    name: string;
    columnType?: number;
    type?: number;
    characterSet?: number;
    flags?: number;
}

/** The rows one statement answered, before the server's caps and column rules. */
interface RawSet {
    columns: string[];
    columnTypes: (string | null)[];
    rows: unknown[][];
    affectedRows?: number;
}

/** A statement with its values bound as `?`. */
interface Prepared {
    text: string;
    values?: unknown[];
}

/** One connection and whether it must be dropped instead of ended (a read was cut short, or the request was aborted). */
interface Session {
    connection: mysql.Connection;
    hard: boolean;
}

type ChunkHandler = (columns: string[], rows: unknown[][]) => Promise<void>;

/** Data explorer provider for MySQL databases using mysql2. */
export class MysqlDataExplorerProvider implements IDataExplorerProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = dataExplorerMysqlInstalledPlugin;

    /**
     * Browse by page and sort, named parameters. Cancel is `database`: a running statement is stopped with
     * `KILL QUERY <thread id>` on a second connection.
     */
    readonly capabilities: Partial<DataExplorerCapabilities> = { browse: 'page', browseSort: true, cancel: 'database', parameters: true };

    private readonly connectionOptions: MysqlConnectionOptions;

    constructor(connectionOptions: MysqlConnectionOptions) {
        this.connectionOptions = connectionOptions;
    }

    /** Nothing is kept open between requests (each one opens its own connection and closes it), so there is nothing to close. */
    async disposeAsync(): Promise<void> {}

    /** MySQL quotes names in backticks (double quotes are strings without `ANSI_QUOTES`). */
    quoteName(name: string): string {
        return quoteIdent(name);
    }

    async executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult> {
        const startTime = Date.now();
        try {
            const statement = prepare(context.query, context.parameters);
            const readOnly = isReadOnly(context.options);
            const limit = limitOf(context);
            const set = await this.withSession(context.signal, context.options, async (session) => {
                if (!readOnly) return this.read(session, statement, limit);
                return this.inReadOnly(session, () => this.read(session, statement, limit));
            });
            return {
                success: true,
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
                columns: set.columns,
                columnTypes: set.columnTypes,
                rows: set.rows,
                rowCount: set.rows.length,
                truncated: false,
                error: null,
                ...(set.affectedRows !== undefined ? { affectedRows: set.affectedRows } : {}),
            };
        } catch (error) {
            if (context.signal?.aborted) throw error;
            return {
                success: false,
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
                columns: null,
                rows: [],
                rowCount: 0,
                truncated: false,
                error: error instanceof Error ? error.message : String(error),
                ...((error as { code?: string })?.code === 'missing_parameter' ? { errorCode: 'missing_parameter' as const } : {}),
            };
        }
    }

    async executeBatchAsync(context: DataExplorerExecutionContext, statements: string[]): Promise<DataExplorerResultSet[]> {
        const results: DataExplorerResultSet[] = [];
        let prepared: Prepared[];
        try {
            // A name one statement declares (`DECLARE @x`) is the script's own variable in the others too
            const own = statements.flatMap((text) => declaredNames(text, 'question'));
            prepared = statements.map((text) => prepare(text, context.parameters, own));
        } catch (error) {
            throw Object.assign(error instanceof Error ? error : new Error(String(error)), { results });
        }
        const readOnly = isReadOnly(context.options);
        const limit = limitOf(context);
        await this.withSession(context.signal, context.options, async (session) => {
            const run = async (): Promise<void> => {
                for (let i = 0; i < prepared.length; i++) {
                    const started = Date.now();
                    try {
                        results.push(setOf(await this.read(session, prepared[i], limit), started, statements[i]));
                    } catch (error) {
                        if (context.signal?.aborted) throw error;
                        throw Object.assign(new Error(`Statement ${i + 1} failed: ${error instanceof Error ? error.message : String(error)}`), { results });
                    }
                }
            };
            await (readOnly ? this.inReadOnly(session, run) : this.inWritable(session, run));
        });
        return results;
    }

    async getSchemaAsync(options: DataExplorerProviderOptions): Promise<DataExplorerSchemaResult> {
        const rows = await this.withSession(undefined, options, (session) => this.catalog(session, SCHEMA_SQL));
        return { source: options.name, tables: schemaTablesOf(rows) };
    }

    async describeObjectAsync(
        object: DataExplorerObject,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectDetails, 'source' | 'object' | 'sample'>> {
        const name = [object.name];
        return this.withSession(context.signal, context.options, (session) =>
            this.inReadOnly(session, async () => {
                const properties = (await this.catalog(session, PROPERTIES_SQL, name))[0];
                if (!properties) throw new Error(`Unknown object: ${object.name}`);
                const columns = await this.catalog(session, COLUMNS_SQL, name);
                const foreignKeys = await this.catalog(session, FOREIGN_KEYS_SQL, name);
                const indexes = await this.catalog(session, INDEXES_SQL, name);
                const isView = String(properties.table_type).includes('VIEW');
                const definition = isView ? (await this.catalog(session, VIEW_SQL, name))[0]?.definition : undefined;
                return describeParts({ columns, foreignKeys, indexes, properties, definition: definition === undefined || definition === null ? undefined : String(definition) });
            }),
        );
    }

    /** The relations: one catalog query for the tables and columns, one for the indexes, one for the foreign keys (of the current database). */
    async listRelationsAsync(_request: DataExplorerRelationsRequest, context: DataExplorerOperationContext): Promise<DataExplorerRelationsResult> {
        return this.withSession(context.signal, context.options, (session) =>
            this.inReadOnly(session, async () => {
                const columns = await this.catalog(session, RELATIONS_COLUMNS_SQL);
                const keys = await this.catalog(session, RELATIONS_KEYS_SQL);
                const foreignKeys = await this.catalog(session, RELATIONS_FOREIGN_KEYS_SQL);
                return relationsOf({ columns, keys, foreignKeys });
            }),
        );
    }

    /**
     * The account: `CURRENT_USER()` and `SHOW GRANTS` parsed into per-object privileges. When the account holds roles
     * (MySQL 8) the grants are read again `USING` them, so the roles' privileges count. A grant statement that fails
     * becomes `unknown` and a note.
     */
    async describeAccessAsync(request: DataExplorerAccessRequest, context: DataExplorerOperationContext): Promise<DataExplorerAccessResult> {
        const objects = await request.objects();
        const notes: string[] = [];
        return this.withSession(context.signal, context.options, async (session) => {
            const identity = (await attemptAccess(notes, 'the account', context.signal, () => this.catalog(session, ACCESS_IDENTITY_SQL)))?.[0];
            let lines = await attemptAccess(notes, 'the grants', context.signal, async () => (await this.plain(session, ACCESS_GRANTS_SQL)).map((row) => String(Object.values(row)[0])));
            const roles = (lines ?? []).flatMap(rolesOfGrant);
            if (lines && roles.length > 0) {
                const using = await attemptAccess(notes, 'the grants of the roles', context.signal, async () =>
                    (await this.plain(session, grantsUsingSql(roles.map((r) => r.quoted)))).map((row) => String(Object.values(row)[0])),
                );
                if (using) lines = using;
            }
            const product = /mariadb/i.test(String(identity?.version ?? '')) ? 'MariaDB' : 'MySQL';
            return accessOf({ identity, grants: lines, roles: roles.map((r) => r.label), objects, notes, product });
        });
    }

    async browseObjectAsync(
        object: DataExplorerObject,
        request: DataExplorerBrowseRequest,
        fields: string[] | undefined,
        context: DataExplorerOperationContext,
    ): Promise<DataExplorerBrowseResult> {
        const startTime = Date.now();
        const size = Math.max(1, Math.trunc(request.size ?? 50));
        const page = Math.max(1, Math.trunc(request.page ?? 1));
        return this.withSession(context.signal, context.options, (session) =>
            this.inReadOnly(session, async () => {
                const columns = await this.catalog(session, BROWSE_COLUMNS_SQL, [object.name]);
                if (columns.length === 0) throw new Error(`Unknown object: ${object.name}`);
                const known = new Set(columns.map((c) => String(c.name)));
                for (const field of fields ?? []) {
                    if (!known.has(field)) throw new Error(`Unknown column: ${field}`);
                }
                if (request.sort && !known.has(request.sort.field)) throw new Error(`Cannot sort by ${request.sort.field}: not a column of ${object.name}`);
                const key = columns.filter((c) => Number(c.pk_position) > 0).sort((a, b) => Number(a.pk_position) - Number(b.pk_position)).map((c) => String(c.name));
                const order: string[] = [];
                if (request.sort) order.push(`${quoteIdent(request.sort.field)} ${request.sort.descending ? 'DESC' : 'ASC'}`);
                for (const name of key) if (name !== request.sort?.field) order.push(`${quoteIdent(name)} ASC`);
                if (order.length === 0) order.push(`${quoteIdent(String(columns[0].name))} ASC`);
                const select = fields && fields.length > 0 ? fields.map(quoteIdent).join(', ') : '*';
                // `query` and not `execute`: a prepared statement refuses a number as LIMIT or OFFSET on newer servers
                const text = `SELECT ${select} FROM ${quoteIdent(object.name)} ORDER BY ${order.join(', ')} LIMIT ? OFFSET ?`;
                const [rows, fieldInfo] = (await session.connection.query(text, [size, (page - 1) * size])) as unknown as [unknown[], FieldInfo[]];
                const raw = rawSetOf(rows, fieldInfo);
                const total = await this.totalOf(session, object.name);
                return { ...setOf(raw, startTime), page, size, total };
            }),
        );
    }

    async countObjectAsync(object: DataExplorerObject, context: DataExplorerOperationContext): Promise<{ count: number; estimated: boolean }> {
        const timeout = timeoutOf(context.options);
        // The count gets half the time, so a table too big to count can still answer with the engine's estimate
        const countOptions = timeout === undefined ? context.options : { ...context.options, timeout: Math.max(1, Math.floor(timeout / 2)) };
        try {
            return await this.withSession(context.signal, countOptions, (session) =>
                this.inReadOnly(session, async () => {
                    if ((await this.catalog(session, ESTIMATE_SQL, [object.name])).length === 0) throw new Error(`Unknown object: ${object.name}`);
                    const [rows] = (await session.connection.query(`SELECT COUNT(*) AS n FROM ${quoteIdent(object.name)}`)) as unknown as [unknown[]];
                    return { count: Number(firstValue(rows[0])), estimated: false };
                }),
            );
        } catch (error) {
            if (context.signal?.aborted || !TIMEOUT_ERRORS.has(Number((error as { errno?: number })?.errno))) throw error;
            const estimate = await this.withSession(context.signal, context.options, (session) => this.estimateOf(session, object.name));
            if (estimate === undefined) throw error;
            return { count: estimate, estimated: true };
        }
    }

    async explainAsync(context: DataExplorerExecutionContext): Promise<Omit<DataExplorerPlan, 'source'>> {
        const statement = prepare(context.query, context.parameters);
        // The plan is only asked for (no ANALYZE), and the statement is never executed; the transaction is read-only anyway
        const answer = await this.withSession(context.signal, context.options, (session) =>
            this.inReadOnly(session, async () => {
                const text = `EXPLAIN FORMAT=JSON ${statement.text}`;
                const [rows] = statement.values ? await session.connection.execute(text, statement.values as never[]) : await session.connection.execute(text);
                return firstValue((rows as unknown[])[0]);
            }),
        );
        const plan = planTreeOf(answer);
        if (plan) return { format: 'tree', plan, raw: answer };
        let text: string;
        if (typeof answer === 'string') {
            try {
                text = JSON.stringify(JSON.parse(answer), null, 2);
            } catch {
                text = answer;
            }
        } else {
            text = JSON.stringify(answer, null, 2);
        }
        return { format: 'text', text, raw: answer };
    }

    async exportRowsAsync(
        context: DataExplorerExecutionContext,
        onRows: (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]) => Promise<void>,
    ): Promise<void> {
        const statement = prepare(context.query, context.parameters);
        const readOnly = isReadOnly(context.options);
        const limit = limitOf(context);
        await this.withSession(context.signal, context.options, async (session) => {
            const run = async (): Promise<void> => {
                const raw = await this.stream(session, statement, limit, (columns, rows) => onRows(columns, rows));
                if (raw.columns.length === 0) throw new Error('Only a query that returns rows can be exported');
            };
            await (readOnly ? this.inReadOnly(session, run) : this.inWritable(session, run));
        });
    }

    // -----------------------------------------------------------------------------------------------------------
    // Reading a statement

    /**
     * Reads one statement. With a row limit the rows are streamed and the read stops after `limit` rows (the
     * connection is then dropped, which ends the statement on the server); without one the statement runs as it always did.
     */
    private async read(session: Session, statement: Prepared, limit: number | undefined): Promise<RawSet> {
        if (limit !== undefined) return this.stream(session, statement, limit);
        const [rows, fields] = statement.values
            ? await session.connection.execute(statement.text, statement.values as never[])
            : await session.connection.execute(statement.text);
        return rawSetOf(rows, fields as unknown as FieldInfo[] | undefined);
    }

    /**
     * Streams the statement's rows (a prepared statement, rows as arrays). `limit` ends the read after that many
     * rows; `onChunk` receives the rows in chunks of `EXPORT_CHUNK_ROWS`, the stream paused while it works.
     */
    private stream(session: Session, statement: Prepared, limit: number | undefined, onChunk?: ChunkHandler): Promise<RawSet> {
        return new Promise<RawSet>((resolve, reject) => {
            let stream: Readable;
            try {
                const core = (session.connection as unknown as { connection: { execute(options: object): { stream(): Readable } } }).connection;
                stream = core.execute({ sql: statement.text, ...(statement.values ? { values: statement.values } : {}), rowsAsArray: true }).stream();
            } catch (error) {
                reject(error);
                return;
            }
            let fields: FieldInfo[] | undefined;
            let sets = 0;
            let header: { affectedRows?: number } | undefined;
            let rows: unknown[][] = [];
            let seen = 0;
            let capped = false;
            let settled = false;
            let sending: Promise<void> = Promise.resolve();
            const columns = (): string[] => (fields ?? []).map((f) => f.name);
            const done = (error?: unknown): void => {
                if (settled) return;
                settled = true;
                if (error) {
                    reject(error);
                    return;
                }
                const raw: RawSet = fields
                    ? { columns: columns(), columnTypes: fields.map(typeNameOf), rows }
                    : { columns: [], columnTypes: [], rows: [], affectedRows: Number(header?.affectedRows ?? 0) };
                resolve(raw);
            };
            const fail = (error: unknown): void => {
                session.hard = true;
                stream.destroy();
                done(error);
            };
            // The first result set is the answer; the later ones of a procedure call are ignored
            stream.on('fields', (f: FieldInfo[] | undefined) => {
                sets++;
                if (sets === 1) fields = f;
            });
            stream.on('data', (row: unknown) => {
                if (sets !== 1 || settled || capped) return;
                if (!fields) {
                    header = row as { affectedRows?: number };
                    return;
                }
                rows.push(arrayRow(row, columns()));
                seen++;
                if (limit !== undefined && seen >= limit) {
                    capped = true;
                    session.hard = true;
                    stream.destroy();
                    return;
                }
                if (onChunk && rows.length >= EXPORT_CHUNK_ROWS) {
                    stream.pause();
                    const chunk = rows;
                    rows = [];
                    sending = sending.then(() => onChunk(columns(), chunk)).then(
                        () => {
                            stream.resume();
                        },
                        (error) => fail(error),
                    );
                }
            });
            // A statement the server refused leaves the connection healthy: no need to drop it
            stream.on('error', (error) => {
                if (!capped) done(error);
            });
            stream.on('close', () => {
                if (settled) return;
                sending
                    .then(async () => {
                        if (settled) return;
                        if (onChunk && fields && rows.length > 0) {
                            const rest = rows;
                            rows = [];
                            await onChunk(columns(), rest);
                        }
                        done();
                    })
                    .catch((error) => fail(error));
            });
        });
    }

    // -----------------------------------------------------------------------------------------------------------
    // Connection, transactions, cancel

    /** The catalog rows of a query (objects, by column name), with the table name as a bound parameter. */
    private async catalog(session: Session, text: string, values?: unknown[]): Promise<CatalogRow[]> {
        const [rows, fields] = values ? await session.connection.execute(text, values as never[]) : await session.connection.execute(text);
        const names = ((fields ?? []) as unknown as FieldInfo[]).map((f) => f.name);
        return (rows as unknown[]).map((row) => (Array.isArray(row) ? Object.fromEntries(names.map((name, i) => [name, row[i]])) : (row as CatalogRow)));
    }

    /** The rows of a statement that cannot be prepared (`SHOW GRANTS`), by column name. */
    private async plain(session: Session, text: string): Promise<CatalogRow[]> {
        const [rows, fields] = await session.connection.query(text);
        const names = ((fields ?? []) as unknown as FieldInfo[]).map((f) => f.name);
        return (rows as unknown[]).map((row) => (Array.isArray(row) ? Object.fromEntries(names.map((name, i) => [name, row[i]])) : (row as CatalogRow)));
    }

    /** A read-only transaction that is always rolled back. */
    private async inReadOnly<T>(session: Session, run: () => Promise<T>): Promise<T> {
        // The session is read-only too: a DDL statement ends a READ ONLY transaction by an implicit commit, and the session would then
        // write (found against a real MySQL: CREATE TABLE ran inside START TRANSACTION READ ONLY, and an INSERT after it as well). The
        // connection is closed after the call, so the setting goes with it.
        await session.connection.query('SET SESSION TRANSACTION READ ONLY');
        await session.connection.query('START TRANSACTION READ ONLY');
        try {
            return await run();
        } finally {
            if (!session.hard) {
                try {
                    await session.connection.query('ROLLBACK');
                } catch {
                    // The connection is closed right after; the server rolls back an open transaction itself
                }
            }
        }
    }

    /** One transaction of a writable source: committed when `run` succeeds, rolled back when it fails. */
    private async inWritable<T>(session: Session, run: () => Promise<T>): Promise<T> {
        await session.connection.query('START TRANSACTION');
        try {
            const result = await run();
            await session.connection.query('COMMIT');
            return result;
        } catch (error) {
            if (!session.hard) {
                try {
                    await session.connection.query('ROLLBACK');
                } catch {
                    // The connection is closed right after
                }
            }
            throw error;
        }
    }

    /**
     * Runs `run` on a connection of its own, with the source's timeout set on the database too. When the signal
     * aborts, the call rejects at once, the running statement is stopped with `KILL QUERY` on a second connection (a
     * failure of that is swallowed: the time limit still bounds the work) and the connection is dropped.
     */
    private async withSession<T>(signal: AbortSignal | undefined, options: Pick<DataExplorerProviderOptions, 'timeout'>, run: (session: Session) => Promise<T>): Promise<T> {
        let session: Session | undefined;
        try {
            const pending = this.connect();
            let connection: mysql.Connection;
            try {
                connection = await raceAbort(signal, pending);
            } catch (error) {
                // An abort while connecting: the connection that arrives later is dropped, not left open
                pending.then(
                    (late) => late.destroy(),
                    () => undefined,
                );
                throw error;
            }
            session = { connection, hard: false };
            // so a `timestamp` column reads the same whatever the server's time zone
            await session.connection.query("SET time_zone = '+00:00'");
            const timeout = timeoutOf(options);
            if (timeout !== undefined) await this.setTimeLimit(session, timeout);
            return await raceAbort(signal, run(session));
        } finally {
            if (session) {
                if (signal?.aborted) {
                    session.hard = true;
                    await this.killQuery(session.connection.threadId);
                }
                try {
                    if (session.hard) session.connection.destroy();
                    else await session.connection.end();
                } catch {
                    // Closing a broken connection is not an error of the operation
                }
            }
        }
    }

    private connect(timeoutMs?: number): Promise<mysql.Connection> {
        // Big integers and decimals beyond what a JavaScript number holds arrive as strings; rows are arrays
        return mysql.createConnection({
            uri: this.connectionOptions.connectionString,
            supportBigNumbers: true,
            bigNumberStrings: false,
            decimalNumbers: false,
            rowsAsArray: true,
            // `datetime` and `timestamp` are read as UTC (see withSession) and `date` stays the text the database wrote: the driver's
            // default builds a Date in the time zone of this process, which an ISO 8601 string shifts by that offset
            timezone: 'Z',
            dateStrings: ['DATE'],
            ...(timeoutMs !== undefined ? { connectTimeout: timeoutMs } : {}),
        });
    }

    /** The database's own time limit of a statement: MySQL `MAX_EXECUTION_TIME` (selects), MariaDB `max_statement_time`. */
    private async setTimeLimit(session: Session, timeoutMs: number): Promise<void> {
        try {
            await session.connection.query('SET SESSION MAX_EXECUTION_TIME = ?', [Math.max(1, Math.trunc(timeoutMs))]);
        } catch {
            try {
                await session.connection.query('SET SESSION max_statement_time = ?', [Math.max(1, Math.trunc(timeoutMs)) / 1000]);
            } catch {
                // The server has neither: the request's own timeout still stops the wait
            }
        }
    }

    /** Stops the statement a connection is running (`KILL QUERY` takes no parameter, so the thread id, an integer from the driver, is checked first). */
    private async killQuery(threadId: number | undefined | null): Promise<void> {
        if (typeof threadId !== 'number' || !Number.isInteger(threadId) || threadId < 0) return;
        let second: mysql.Connection | undefined;
        try {
            second = await this.connect(5000);
            await second.query(`KILL QUERY ${threadId}`);
        } catch {
            // Best effort: the time limit still ends the work
        } finally {
            try {
                await second?.end();
            } catch {
                // Nothing to do
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Counts

    /** The engine's row estimate (a view has none), or undefined. */
    private async estimateOf(session: Session, name: string): Promise<number | undefined> {
        const rows = await this.catalog(session, ESTIMATE_SQL, [name]);
        const estimate = Number(rows[0]?.table_rows);
        return rows[0]?.table_rows !== null && rows[0]?.table_rows !== undefined && Number.isFinite(estimate) && estimate >= 0 ? Math.round(estimate) : undefined;
    }

    /** The total of a browsed object: the engine's estimate for a big table, an exact count for a small one. */
    private async totalOf(session: Session, name: string): Promise<number> {
        const estimate = await this.estimateOf(session, name);
        if (estimate !== undefined && estimate >= ESTIMATE_FROM_ROWS) return estimate;
        const [rows] = (await session.connection.query(`SELECT COUNT(*) AS n FROM ${quoteIdent(name)}`)) as unknown as [unknown[]];
        return Number(firstValue(rows[0]));
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

/** The source reads only unless it says otherwise. */
function isReadOnly(options: DataExplorerProviderOptions): boolean {
    return (options as { readOnly?: boolean }).readOnly !== false;
}

/** The database-side timeout: the source's timeout when it has one. */
function timeoutOf(options: Pick<DataExplorerProviderOptions, 'timeout'>): number | undefined {
    const timeout = options.timeout;
    return typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? Math.trunc(timeout) : undefined;
}

/** Rows to read for a request: one past the cap, so the server can tell the result was cut; undefined means no cap. */
function limitOf(context: Pick<DataExplorerExecutionContext, 'maxRows'>): number | undefined {
    return context.maxRows === undefined ? undefined : context.maxRows + 1;
}

/** Binds the request's `@name` parameters as `?` (a statement without parameters runs as it is). */
function prepare(query: string, parameters: Record<string, unknown> | undefined, scriptDeclared?: string[]): Prepared {
    if (!hasParameters(parameters ?? {})) return { text: query };
    const bound = bindNamedParameters(query, parameters ?? {}, 'question', scriptDeclared);
    return { text: bound.sql, values: bound.values };
}

/** The first value of a row, which is an array in array mode (or an object when a fake answers one). */
function firstValue(row: unknown): unknown {
    if (Array.isArray(row)) return row[0];
    if (row && typeof row === 'object') return Object.values(row as Record<string, unknown>)[0];
    return row;
}

/** A driver row as an array (a fake or an older driver may still answer an object keyed by column name). */
function arrayRow(row: unknown, names: string[]): unknown[] {
    if (Array.isArray(row)) return row;
    const object = row as Record<string, unknown>;
    return names.map((name) => object[name]);
}

/** The columns, types and rows of the driver's answer; a statement that answers a result header is a write. */
function rawSetOf(rows: unknown, fields: FieldInfo[] | undefined): RawSet {
    if (!Array.isArray(rows)) return { columns: [], columnTypes: [], rows: [], affectedRows: Number((rows as { affectedRows?: number } | undefined)?.affectedRows ?? 0) };
    const infos = fields ?? [];
    const names = infos.map((f) => f.name);
    return { columns: names, columnTypes: infos.map(typeNameOf), rows: rows.map((row) => arrayRow(row, names)) };
}

/** A result set of the data explorer for a raw one. */
function setOf(raw: RawSet, started: number, statement?: string): DataExplorerResultSet {
    return {
        columns: raw.columns,
        columnTypes: raw.columnTypes,
        rows: raw.rows,
        rowCount: raw.rows.length,
        truncated: false,
        ...(raw.affectedRows !== undefined ? { affectedRows: raw.affectedRows } : {}),
        ...(statement !== undefined ? { statement } : {}),
        executionTime: Date.now() - started,
    };
}

/** Rejects with the signal's reason as soon as it aborts; the promise it wraps is left to settle on its own. */
function raceAbort<T>(signal: AbortSignal | undefined, promise: Promise<T>): Promise<T> {
    if (!signal) return promise;
    const reason = (): Error =>
        signal.reason instanceof Error ? signal.reason : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    if (signal.aborted) {
        promise.catch(() => undefined);
        return Promise.reject(reason());
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => reject(reason());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            },
        );
    });
}
