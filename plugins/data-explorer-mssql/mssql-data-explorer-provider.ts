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
import * as sql from 'mssql';
import { CLI_INSTALLED_PLUGIN, dataExplorerMssqlInstalledPlugin } from './package-info';
import {
    ACCESS_DATABASE_PERMISSIONS_SQL,
    ACCESS_GRANTS_SQL,
    ACCESS_IDENTITY_SQL,
    ACCESS_OBJECTS_SQL,
    ACCESS_ROLES_SQL,
    accessOf,
    BROWSE_COLUMNS_SQL,
    CatalogRow,
    COLUMNS_SQL,
    ColumnMeta,
    columnTypeName,
    convertRow,
    DECIMAL_TYPES,
    inexactDecimalNotice,
    describeParts,
    ESTIMATE_SQL,
    FOREIGN_KEYS_SQL,
    INDEXES_SQL,
    objectRefOf,
    PROPERTIES_SQL,
    qualifiedName,
    quoteIdent,
    RELATIONS_COLUMNS_SQL,
    RELATIONS_FOREIGN_KEYS_SQL,
    RELATIONS_KEYS_SQL,
    relationsOf,
    SCHEMA_SQL,
    schemaTablesOf,
    STATS_SQL,
} from './mssql-catalog';
import { planTreeOf } from './mssql-plan';
import { sqlReadingFor, tokenizeSql } from '@qodalis/cli-server-abstractions';

/** Connection configuration for the MSSQL data explorer provider. */
export interface MssqlConnectionOptions {
    /** SQL Server connection string. */
    connectionString: string;
}

/** Rows handed to an export's receiver at a time. */
export const EXPORT_CHUNK_ROWS = 500;

/** A table with at least this many estimated rows is not counted for a browse page: the estimate is its total. */
const ESTIMATE_FROM_ROWS = 10_000;

/** The alias of the browsed table in a statement that casts its decimal columns. */
const BROWSE_ALIAS = 'qcli_t';

/** Words that start a T-SQL statement or clause that continues one: a text that holds none of them after its `SELECT` is one query. */
const STATEMENT_STARTERS = new Set([
    'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'EXEC', 'EXECUTE', 'DECLARE', 'SET', 'DROP', 'CREATE', 'ALTER', 'TRUNCATE', 'IF', 'WHILE', 'PRINT',
    'RAISERROR', 'BEGIN', 'USE', 'WITH', 'THROW', 'WAITFOR', 'DBCC', 'KILL', 'BULK', 'BACKUP', 'RESTORE', 'GRANT', 'REVOKE', 'DENY', 'OPEN', 'CLOSE',
    'DEALLOCATE', 'COMMIT', 'ROLLBACK', 'SAVE', 'CHECKPOINT', 'RECONFIGURE', 'SHUTDOWN', 'SETUSER', 'READTEXT', 'WRITETEXT', 'UPDATETEXT', 'GOTO',
    'RETURN', 'BREAK', 'CONTINUE', 'RECEIVE', 'SEND', 'MOVE', 'GET', 'ENABLE', 'DISABLE', 'LOAD', 'FETCH', 'GO', 'UNION', 'EXCEPT', 'INTERSECT',
]);

/**
 * Whether a text is one plain `SELECT` and nothing else: it starts with `SELECT`, has no `;` before its end and no statement or set operator
 * keyword outside parentheses (a `FETCH` of `OFFSET ... FETCH NEXT` is the one clause that is let through). Only then can the request be
 * cancelled once the row cap is reached: a batch that holds more statements has to run on, so its rows past the cap are read and dropped.
 */
export function isSingleSelect(text: string): boolean {
    const tokens = tokenizeSql(text, sqlReadingFor('mssql'));
    let depth = 0;
    let first = true;
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind === 'punct') {
            if (token.value === '(') depth++;
            else if (token.value === ')') depth = Math.max(0, depth - 1);
            else if (token.value === ';' && depth === 0 && i < tokens.length - 1) return false;
            continue;
        }
        if (token.kind !== 'word') {
            if (first) return false;
            continue;
        }
        if (first) {
            if (token.value !== 'SELECT') return false;
            first = false;
            continue;
        }
        if (depth > 0) continue;
        if (token.value === 'FETCH' && tokens[i + 1]?.value === 'NEXT') continue;
        if (STATEMENT_STARTERS.has(token.value)) return false;
    }
    return !first;
}

/** How long closing the connection may take after an abort before the request stops waiting for it. */
const CLOSE_AFTER_ABORT_MS = 5000;

/** The rows one statement answered, before the server's caps and column rules. */
interface RawSet {
    columns: string[];
    columnTypes: (string | null)[];
    rows: unknown[][];
    affectedRows?: number;
    /** Set when a decimal or money column may have lost digits in the driver (see `inexactDecimalNotice`). */
    notice?: string;
}

/** A statement with its values passed by name (`@name` stays in the text). */
interface Prepared {
    text: string;
    values?: Record<string, unknown>;
}

/** One connection (a pool of one), the transaction on it, and the request that is running, for cancel. */
interface Session {
    pool: sql.ConnectionPool;
    transaction?: sql.Transaction;
    current?: sql.Request;
}

type ChunkHandler = (columns: string[], rows: unknown[][]) => Promise<void>;

/** Data explorer provider for Microsoft SQL Server using the mssql package. */
export class MssqlDataExplorerProvider implements IDataExplorerProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = dataExplorerMssqlInstalledPlugin;

    /**
     * Browse by page and sort, named parameters. Cancel is `database`: a running request is stopped with
     * `request.cancel()`, which sends the attention signal to the server.
     */
    readonly capabilities: Partial<DataExplorerCapabilities> = { browse: 'page', browseSort: true, cancel: 'database', parameters: true };

    private readonly connectionOptions: MssqlConnectionOptions;

    constructor(connectionOptions: MssqlConnectionOptions) {
        this.connectionOptions = connectionOptions;
    }

    /** Nothing is kept open between requests (each one opens its own connection and closes it), so there is nothing to close. */
    async disposeAsync(): Promise<void> {}

    /** SQL Server quotes names in brackets: `[Users]`. */
    quoteName(name: string): string {
        return quoteIdent(name);
    }

    async executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult> {
        const startTime = Date.now();
        try {
            const statement = prepare(context.query, context.parameters);
            const readOnly = isReadOnly(context.options);
            const limit = limitOf(context);
            const sets = await this.withSession(context.signal, context.options, (session) =>
                readOnly ? this.inReadOnly(session, () => this.run(session, statement, limit)) : this.run(session, statement, limit),
            );
            const first = sets[0] ?? { columns: [], columnTypes: [], rows: [] };
            return {
                success: true,
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
                columns: first.columns,
                columnTypes: first.columnTypes,
                rows: first.rows,
                rowCount: first.rows.length,
                truncated: false,
                error: null,
                ...(first.affectedRows !== undefined ? { affectedRows: first.affectedRows } : {}),
                // A batch with several recordsets answers the first as the result and all of them as `results`
                ...(sets.length > 1 ? { results: sets.map((raw) => setOf(raw, startTime)) } : {}),
                ...(sets.some((raw) => raw.notice) ? { messages: [...new Set(sets.map((raw) => raw.notice).filter((n): n is string => !!n))] } : {}),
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
            const own = statements.flatMap((text) => declaredNames(text, 'named'));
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
                        // Each statement is one batch; every recordset of it is a result set, a batch with none gives one with the rows it changed
                        for (const raw of await this.run(session, prepared[i], limit)) results.push(setOf(raw, started, statements[i]));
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
        const ref = objectRefOf(object);
        const names = [ref.schema, ref.table];
        return this.withSession(context.signal, context.options, (session) =>
            this.inReadOnly(session, async () => {
                const properties = (await this.catalog(session, PROPERTIES_SQL, names))[0];
                if (!properties) throw new Error(`Unknown object: ${object.name}`);
                const columns = await this.catalog(session, COLUMNS_SQL, names);
                const indexes = await this.catalog(session, INDEXES_SQL, names);
                const foreignKeys = await this.catalog(session, FOREIGN_KEYS_SQL, names);
                let stats: CatalogRow | undefined;
                try {
                    stats = (await this.catalog(session, STATS_SQL, names))[0];
                } catch (error) {
                    // The partition statistics need a permission the account may lack: the description is then given without them
                    if (context.signal?.aborted) throw error;
                }
                return describeParts({ columns, indexes, foreignKeys, properties, stats });
            }),
        );
    }

    /** The relations: one catalog query for the tables and columns, one for the keys, one for the foreign keys. */
    async listRelationsAsync(request: DataExplorerRelationsRequest, context: DataExplorerOperationContext): Promise<DataExplorerRelationsResult> {
        const namespace = [request.namespace ?? null];
        return this.withSession(context.signal, context.options, (session) =>
            this.inReadOnly(session, async () => {
                const columns = await this.catalog(session, RELATIONS_COLUMNS_SQL, namespace);
                const keys = await this.catalog(session, RELATIONS_KEYS_SQL, namespace);
                const foreignKeys = await this.catalog(session, RELATIONS_FOREIGN_KEYS_SQL, namespace);
                return relationsOf({ columns, keys, foreignKeys });
            }),
        );
    }

    /**
     * The account: `SUSER_SNAME()`, `USER_NAME()`, `IS_SRVROLEMEMBER('sysadmin')`, the database permissions of
     * `fn_my_permissions(NULL, 'DATABASE')`, the database roles and `HAS_PERMS_BY_NAME` per table. A query that fails (a
     * catalog the account cannot read) becomes `unknown` and a note.
     */
    async describeAccessAsync(request: DataExplorerAccessRequest, context: DataExplorerOperationContext): Promise<DataExplorerAccessResult> {
        const notes: string[] = [];
        return this.withSession(context.signal, context.options, (session) =>
            this.inReadOnly(session, async () => {
                const read = (what: string, text: string) => attemptAccess(notes, what, context.signal, () => this.catalog(session, text));
                const identity = (await read('the account', ACCESS_IDENTITY_SQL))?.[0];
                const permissions = await read('the database permissions', ACCESS_DATABASE_PERMISSIONS_SQL);
                const roles = await read('the account\'s roles', ACCESS_ROLES_SQL);
                const objects = await read('the object permissions', ACCESS_OBJECTS_SQL);
                const grants = await read('the grants', ACCESS_GRANTS_SQL);
                return accessOf({ identity, permissions, roles, objects, grants, allowed: request.allowed, notes });
            }),
        );
    }

    async browseObjectAsync(
        object: DataExplorerObject,
        request: DataExplorerBrowseRequest,
        fields: string[] | undefined,
        context: DataExplorerOperationContext,
    ): Promise<DataExplorerBrowseResult> {
        const startTime = Date.now();
        const ref = objectRefOf(object);
        const size = Math.max(1, Math.trunc(request.size ?? 50));
        const page = Math.max(1, Math.trunc(request.page ?? 1));
        return this.withSession(context.signal, context.options, (session) =>
            this.inReadOnly(session, async () => {
                const columns = await this.catalog(session, BROWSE_COLUMNS_SQL, [ref.schema, ref.table]);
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
                // The driver reads decimal and money values as numbers: those columns are cast to text in the statement, so the
                // value that reaches the server is the exact one (the column type stays in `columnTypes`)
                const typeOf = new Map(columns.map((c) => [String(c.name), String(c.type_name ?? '').toLowerCase()]));
                const chosen = fields && fields.length > 0 ? fields : columns.map((c) => String(c.name));
                const exact = chosen.some((name) => DECIMAL_TYPES.has(typeOf.get(name) ?? ''));
                const from = exact ? `${qualifiedName(ref)} AS ${quoteIdent(BROWSE_ALIAS)}` : qualifiedName(ref);
                // Qualified, so ORDER BY sorts the column and not the text a cast made of it
                const column = (name: string): string => (exact ? `${quoteIdent(BROWSE_ALIAS)}.${quoteIdent(name)}` : quoteIdent(name));
                const select = exact
                    ? chosen
                          .map((name) => {
                              const type = typeOf.get(name) ?? '';
                              if (type === 'money' || type === 'smallmoney') return `CONVERT(varchar(40), ${column(name)}, 2) AS ${quoteIdent(name)}`;
                              if (DECIMAL_TYPES.has(type)) return `CAST(${column(name)} AS varchar(64)) AS ${quoteIdent(name)}`;
                              return column(name);
                          })
                          .join(', ')
                    : fields && fields.length > 0
                      ? fields.map(quoteIdent).join(', ')
                      : '*';
                const orderBy = exact ? order.map((o) => o.replace(/^(\[(?:[^\]]|\]\])+\])/, (name) => `${quoteIdent(BROWSE_ALIAS)}.${name}`)) : order;
                const text = `SELECT ${select} FROM ${from} ORDER BY ${orderBy.join(', ')} OFFSET @p1 ROWS FETCH NEXT @p2 ROWS ONLY`;
                const [raw] = await this.run(session, { text, values: { p1: (page - 1) * size, p2: size } }, undefined);
                if (exact) {
                    raw.columnTypes = chosen.map((name, i) => {
                        const meta = columns.find((c) => String(c.name) === name);
                        const type = typeOf.get(name) ?? '';
                        return DECIMAL_TYPES.has(type) ? columnTypeName({ name, type: { declaration: type }, precision: Number(meta?.precision), scale: Number(meta?.scale) }) : (raw.columnTypes[i] ?? null);
                    });
                }
                const total = await this.totalOf(session, ref, qualifiedName(ref));
                return { ...setOf(raw, startTime), page, size, total };
            }),
        );
    }

    async countObjectAsync(object: DataExplorerObject, context: DataExplorerOperationContext): Promise<{ count: number; estimated: boolean }> {
        const ref = objectRefOf(object);
        const timeout = timeoutOf(context.options);
        // The count gets half the time, so a table too big to count can still answer with the catalog's estimate
        const countOptions = timeout === undefined ? context.options : { ...context.options, timeout: Math.max(1, Math.floor(timeout / 2)) };
        try {
            return await this.withSession(context.signal, countOptions, (session) =>
                this.inReadOnly(session, async () => {
                    if ((await this.catalog(session, BROWSE_COLUMNS_SQL, [ref.schema, ref.table])).length === 0) throw new Error(`Unknown object: ${object.name}`);
                    const rows = await this.catalog(session, `SELECT COUNT_BIG(*) AS n FROM ${qualifiedName(ref)}`);
                    return { count: Number(rows[0]?.n), estimated: false };
                }),
            );
        } catch (error) {
            if (context.signal?.aborted || (error as { code?: string })?.code !== 'ETIMEOUT') throw error;
            const estimate = await this.withSession(context.signal, context.options, (session) => this.estimateOf(session, ref));
            if (estimate === undefined) throw error;
            return { count: estimate, estimated: true };
        }
    }

    async explainAsync(context: DataExplorerExecutionContext): Promise<Omit<DataExplorerPlan, 'source'>> {
        const statement = prepare(context.query, context.parameters);
        // `SET SHOWPLAN_XML ON` makes the server answer the plan instead of running the next batch; each of the three
        // is a batch of its own, on one connection, in a transaction that is rolled back. All three go as plain batches
        // (`request.batch`): `request.query` is `sp_executesql`, where the `SET` ends with the call and the statement
        // sent that way answers no plan at all. A batch takes no parameters, so the statement's `@names` are declared
        // in front of it (an estimated plan needs no value, only the type).
        const xml = await this.withSession(context.signal, context.options, (session) =>
            this.inReadOnly(session, async () => {
                await this.newRequest(session).batch('SET SHOWPLAN_XML ON');
                try {
                    const result = (await this.newRequest(session).batch(`${showplanDeclarations(statement.values)}${statement.text}`)) as unknown as { recordsets?: unknown[][]; recordset?: unknown[] };
                    const recordset = result.recordsets?.[0] ?? result.recordset ?? [];
                    return String(firstValue(recordset[0]) ?? '');
                } finally {
                    try {
                        await this.newRequest(session).batch('SET SHOWPLAN_XML OFF');
                    } catch {
                        // The transaction is rolled back and the connection closed next
                    }
                }
            }),
        );
        const plan = planTreeOf(xml);
        if (plan) return { format: 'tree', plan, raw: xml };
        return { format: 'text', text: xml, raw: xml };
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
                const sets = await this.stream(session, statement, limit, (columns, rows) => onRows(columns, rows));
                if (!sets[0] || sets[0].columns.length === 0) throw new Error('Only a query that returns rows can be exported');
            };
            await (readOnly ? this.inReadOnly(session, run) : this.inWritable(session, run));
        });
    }

    // -----------------------------------------------------------------------------------------------------------
    // Running a batch

    /**
     * Runs one batch: with a row limit the rows are streamed and the request is cancelled after `limit` rows of a
     * recordset; without one the batch runs as it always did. Every recordset is one set; a batch with none is a write.
     */
    private async run(session: Session, statement: Prepared, limit: number | undefined): Promise<RawSet[]> {
        if (limit !== undefined) return this.stream(session, statement, limit);
        const result = (await this.bind(this.newRequest(session), statement).query(statement.text)) as unknown as {
            recordsets?: unknown[];
            recordset?: unknown;
            rowsAffected?: number[];
        };
        const recordsets = result.recordsets ?? (result.recordset ? [result.recordset] : []);
        if (recordsets.length === 0) return [{ columns: [], columnTypes: [], rows: [], affectedRows: sumOf(result.rowsAffected) }];
        return recordsets.map((recordset) => rawSetOfRecordset(recordset as unknown[] & { columns?: unknown }));
    }

    /**
     * Streams a batch (`request.stream = true`: the `recordset`, `row`, `rowsaffected` and `done` events). `limit` cancels
     * the request after that many rows of a recordset; `onChunk` gets the rows of the first recordset in chunks of
     * `EXPORT_CHUNK_ROWS`, the request paused while it works.
     */
    private async stream(session: Session, statement: Prepared, limit: number | undefined, onChunk?: ChunkHandler): Promise<RawSet[]> {
        const request = this.bind(this.newRequest(session), statement);
        request.stream = true;
        const sets: RawSet[] = [];
        let current: RawSet | undefined;
        let currentMeta: ColumnMeta[] = [];
        let seen = 0;
        let stopped = false;
        // Only a lone SELECT may be cancelled at the cap: in a batch of several statements the later ones must still run
        const cancelAtCap = limit !== undefined && isSingleSelect(statement.text);
        let failure: unknown;
        let affected = 0;
        let buffer: unknown[][] = [];
        let sending: Promise<void> = Promise.resolve();
        let pending = 0;
        const stop = (): void => {
            stopped = true;
            request.cancel();
        };
        const send = (rows: unknown[][], columns: string[]): void => {
            pending++;
            request.pause();
            sending = sending
                .then(() => onChunk!(columns, rows))
                .then(
                    () => undefined,
                    (error) => {
                        failure ??= error;
                        stop();
                    },
                )
                .then(() => {
                    pending--;
                    if (pending === 0 && !stopped) request.resume();
                });
        };
        request.on('recordset', (columns: unknown) => {
            if (onChunk && sets.length > 0) {
                // An export reads the first recordset only
                if (!stopped) stop();
                return;
            }
            const meta = columnsOf(columns);
            currentMeta = meta;
            current = { columns: meta.map((c) => c.name), columnTypes: meta.map(columnTypeName), rows: [], notice: inexactDecimalNotice(meta) };
            sets.push(current);
            seen = 0;
        });
        request.on('row', (row: unknown) => {
            if (!current || stopped) return;
            // Past the cap the rest of the recordset is read and dropped, so the statements after it still run
            if (!onChunk && limit !== undefined && seen >= limit) {
                seen++;
                return;
            }
            const values = convertRow(currentMeta, arrayRow(row, current.columns));
            seen++;
            if (onChunk) {
                buffer.push(values);
                if (buffer.length >= EXPORT_CHUNK_ROWS) {
                    const rows = buffer;
                    buffer = [];
                    send(rows, current.columns);
                }
            } else {
                current.rows.push(values);
            }
            if (limit !== undefined && seen >= limit && (cancelAtCap || onChunk)) stop();
        });
        request.on('rowsaffected', (count: number) => {
            affected += Number(count) || 0;
        });
        request.on('error', (error: unknown) => {
            // The cancel this provider asked for ends the request with an error of its own
            if (stopped && (error as { code?: string })?.code === 'ECANCEL') return;
            failure ??= error;
        });
        await request.query(statement.text);
        await sending;
        if (failure) throw failure;
        if (onChunk && buffer.length > 0 && current) await onChunk(current.columns, buffer);
        if (sets.length === 0) return [{ columns: [], columnTypes: [], rows: [], affectedRows: affected }];
        return sets;
    }

    /** A request on the session's transaction, or on its connection when there is none, in array row mode. */
    private newRequest(session: Session): sql.Request {
        const request = session.transaction ? new sql.Request(session.transaction) : session.pool.request();
        request.arrayRowMode = true;
        session.current = request;
        return request;
    }

    /** Passes the statement's values by name. */
    private bind(request: sql.Request, statement: Prepared): sql.Request {
        for (const [name, value] of Object.entries(statement.values ?? {})) request.input(name, value);
        return request;
    }

    /** The catalog rows of a query (objects, by column name), with the schema and table as bound parameters. */
    private async catalog(session: Session, text: string, values?: (string | number | null)[]): Promise<CatalogRow[]> {
        const request = this.newRequest(session);
        (values ?? []).forEach((value, i) => request.input(`p${i + 1}`, typeof value === 'number' ? sql.Int : sql.NVarChar, value));
        const result = (await request.query(text)) as unknown as { recordset?: unknown[] & { columns?: unknown } };
        const recordset = result.recordset ?? [];
        const names = columnsOf(recordset.columns).map((c) => c.name);
        return recordset.map((row) => (Array.isArray(row) ? Object.fromEntries(names.map((name, i) => [name, row[i]])) : (row as CatalogRow)));
    }

    // -----------------------------------------------------------------------------------------------------------
    // Connection, transactions, cancel

    /** A transaction that is always rolled back (SQL Server has no read-only one). */
    private async inReadOnly<T>(session: Session, run: () => Promise<T>): Promise<T> {
        const transaction = new sql.Transaction(session.pool);
        await transaction.begin();
        session.transaction = transaction;
        try {
            return await run();
        } finally {
            try {
                await transaction.rollback();
            } catch {
                // The connection is closed right after; the server rolls back an open transaction itself
            }
        }
    }

    /** One transaction of a writable source: committed when `run` succeeds, rolled back when it fails. */
    private async inWritable<T>(session: Session, run: () => Promise<T>): Promise<T> {
        const transaction = new sql.Transaction(session.pool);
        await transaction.begin();
        session.transaction = transaction;
        try {
            const result = await run();
            await transaction.commit();
            return result;
        } catch (error) {
            try {
                await transaction.rollback();
            } catch {
                // The connection is closed right after
            }
            throw error;
        }
    }

    /**
     * Runs `run` on a connection of its own (a pool of one, never the driver's shared global pool), with the source's
     * timeout as the request timeout. When the signal aborts, the call rejects at once, the running request is
     * cancelled and the connection is closed.
     */
    private async withSession<T>(signal: AbortSignal | undefined, options: Pick<DataExplorerProviderOptions, 'timeout'>, run: (session: Session) => Promise<T>): Promise<T> {
        const parsed = sql.ConnectionPool.parseConnectionString(this.connectionOptions.connectionString);
        const timeout = timeoutOf(options);
        const pool = new sql.ConnectionPool({
            ...parsed,
            ...(timeout !== undefined ? { requestTimeout: timeout } : {}),
            pool: { ...(parsed.pool ?? {}), min: 0, max: 1 },
        } as sql.config);
        const session: Session = { pool };
        try {
            await raceAbort(signal, pool.connect());
            return await raceAbort(signal, run(session));
        } finally {
            if (signal?.aborted) {
                try {
                    session.current?.cancel();
                } catch {
                    // The request may be over already
                }
                await Promise.race([closeQuietly(pool), new Promise<void>((resolve) => setTimeout(resolve, CLOSE_AFTER_ABORT_MS).unref())]);
            } else {
                await closeQuietly(pool);
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Counts

    /** The catalog's row estimate (a view has none, and the account may lack the permission), or undefined. */
    private async estimateOf(session: Session, ref: { schema: string; table: string }): Promise<number | undefined> {
        try {
            const rows = await this.catalog(session, ESTIMATE_SQL, [ref.schema, ref.table]);
            const value = rows[0]?.estimated_rows;
            const estimate = Number(value);
            return value !== null && value !== undefined && Number.isFinite(estimate) && estimate >= 0 ? Math.round(estimate) : undefined;
        } catch {
            return undefined;
        }
    }

    /** The total of a browsed object: the catalog's estimate for a big table, an exact count for a small one. */
    private async totalOf(session: Session, ref: { schema: string; table: string }, qualified: string): Promise<number> {
        const estimate = await this.estimateOf(session, ref);
        if (estimate !== undefined && estimate >= ESTIMATE_FROM_ROWS) return estimate;
        const rows = await this.catalog(session, `SELECT COUNT_BIG(*) AS n FROM ${qualified}`);
        return Number(rows[0]?.n);
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

async function closeQuietly(pool: sql.ConnectionPool): Promise<void> {
    try {
        await pool.close();
    } catch {
        // Closing a broken connection is not an error of the operation
    }
}

/** The source reads only unless it says otherwise. */
function isReadOnly(options: DataExplorerProviderOptions): boolean {
    return (options as { readOnly?: boolean }).readOnly !== false;
}

/** The request timeout: the source's timeout when it has one. */
function timeoutOf(options: Pick<DataExplorerProviderOptions, 'timeout'>): number | undefined {
    const timeout = options.timeout;
    return typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? Math.trunc(timeout) : undefined;
}

/** Rows to read for a request: one past the cap, so the server can tell the result was cut; undefined means no cap. */
function limitOf(context: Pick<DataExplorerExecutionContext, 'maxRows'>): number | undefined {
    return context.maxRows === undefined ? undefined : context.maxRows + 1;
}

/** Binds the request's `@name` parameters (they stay in the text and are passed by name). */
function prepare(query: string, parameters: Record<string, unknown> | undefined, scriptDeclared?: string[]): Prepared {
    if (!hasParameters(parameters ?? {})) return { text: query };
    const bound = bindNamedParameters(query, parameters ?? {}, 'named', scriptDeclared);
    return { text: bound.sql, values: bound.values };
}

/** `DECLARE`s for the named values of a statement, so a batch that holds its `@names` can be planned: the type follows the value, which the plan does not need. */
function showplanDeclarations(values: Record<string, unknown> | undefined): string {
    const names = Object.entries(values ?? {});
    if (names.length === 0) return '';
    const typeOf = (value: unknown): string => {
        if (typeof value === 'boolean') return 'bit';
        if (typeof value === 'number') return Number.isInteger(value) ? 'bigint' : 'float';
        if (typeof value === 'bigint') return 'bigint';
        if (typeof value === 'string') return 'nvarchar(max)';
        if (value instanceof Date) return 'datetime2';
        return 'sql_variant';
    };
    return `DECLARE ${names.map(([name, value]) => `@${name} ${typeOf(value)}`).join(', ')};\n`;
}

function sumOf(values: number[] | undefined): number {
    return (values ?? []).reduce((total, n) => total + (Number(n) || 0), 0);
}

/** The first value of a row, which is an array in array row mode (or an object when the driver builds a chunked recordset). */
function firstValue(row: unknown): unknown {
    if (Array.isArray(row)) return row[0];
    if (row && typeof row === 'object') return Object.values(row as Record<string, unknown>)[0];
    return row;
}

/** The column descriptions of a recordset: an array in array row mode, an object keyed by name otherwise (or null). */
function columnsOf(columns: unknown): ColumnMeta[] {
    if (Array.isArray(columns)) return columns as ColumnMeta[];
    if (columns && typeof columns === 'object') return Object.entries(columns as Record<string, object>).map(([name, meta]) => ({ ...meta, name }));
    return [];
}

/** A driver row as an array (a fake or an object-mode recordset answers an object keyed by column name). */
function arrayRow(row: unknown, names: string[]): unknown[] {
    if (Array.isArray(row)) return row;
    const object = (row ?? {}) as Record<string, unknown>;
    const keys = Object.keys(object);
    // A chunked recordset (XML or JSON text) arrives as an object keyed by the column index
    if (keys.length > 0 && keys.every((key) => /^\d+$/.test(key))) return keys.sort((a, b) => Number(a) - Number(b)).map((key) => object[key]);
    return names.map((name) => object[name]);
}

/** The columns, types and rows of a recordset. */
function rawSetOfRecordset(recordset: unknown[] & { columns?: unknown }): RawSet {
    const meta = columnsOf(recordset.columns);
    const names = meta.length > 0 ? meta.map((c) => c.name) : recordset.length > 0 && !Array.isArray(recordset[0]) ? Object.keys(recordset[0] as object) : [];
    return {
        columns: names,
        columnTypes: names.map((_, i) => (meta[i] ? columnTypeName(meta[i]) : null)),
        rows: recordset.map((row) => convertRow(meta, arrayRow(row, names))),
        notice: inexactDecimalNotice(meta),
    };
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
