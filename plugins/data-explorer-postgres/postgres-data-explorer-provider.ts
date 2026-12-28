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
    hasParameters,
} from '@qodalis/cli-server-abstractions';
import { Client, Query as PgQuery, QueryConfig } from 'pg';
import { sqlReadingFor, tokenizeSql } from '@qodalis/cli-server-abstractions';
import { CLI_INSTALLED_PLUGIN, dataExplorerPostgresInstalledPlugin } from './package-info';
import {
    ACCESS_GRANTS_SQL,
    ACCESS_IDENTITY_SQL,
    ACCESS_OBJECTS_SQL,
    ACCESS_ROLES_SQL,
    accessOf,
    BROWSE_COLUMNS_SQL,
    CatalogRow,
    COLUMNS_SQL,
    CONSTRAINTS_SQL,
    describeParts,
    ESTIMATE_SQL,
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
    typeOfKind,
} from './postgres-catalog';
import { planTreeOf } from './postgres-plan';
import { postgresTypes } from './postgres-types';

/** Connection configuration for the PostgreSQL data explorer provider. */
export interface PostgresConnectionOptions {
    /** PostgreSQL connection URI. */
    connectionString: string;
}

/** Rows handed to an export's receiver at a time. */
export const EXPORT_CHUNK_ROWS = 500;

/** Rows one `Execute` of a capped read asks the server for at most. */
const PORTAL_PAGE = 500;

/** The name of the server-side cursor a capped read declares. */
const CURSOR = 'qcli_cursor';

/** A table with at least this many estimated rows is not counted for a browse page: the estimate is its total. */
const ESTIMATE_FROM_ROWS = 10_000;

/** The names of the type OIDs a result commonly has; any other OID is reported as `oid:<n>`. */
const TYPE_NAMES: Record<number, string> = {
    16: 'bool', 17: 'bytea', 18: 'char', 19: 'name', 20: 'int8', 21: 'int2', 23: 'int4', 25: 'text', 26: 'oid',
    114: 'json', 142: 'xml', 700: 'float4', 701: 'float8', 790: 'money', 1000: '_bool', 1005: '_int2', 1007: '_int4',
    1009: '_text', 1014: '_bpchar', 1015: '_varchar', 1016: '_int8', 1021: '_float4', 1022: '_float8', 1042: 'bpchar',
    1043: 'varchar', 1082: 'date', 1083: 'time', 1114: 'timestamp', 1115: '_timestamp', 1182: '_date', 1184: 'timestamptz',
    1185: '_timestamptz', 1186: 'interval', 1231: '_numeric', 1266: 'timetz', 1700: 'numeric', 2950: 'uuid', 2951: '_uuid',
    3802: 'jsonb', 3807: '_jsonb',
};

/** The database's name for a result column's type. */
export function typeNameOf(oid: number | undefined): string | null {
    if (oid === undefined || oid === null) return null;
    return TYPE_NAMES[oid] ?? `oid:${oid}`;
}

/** The rows one statement answered, before the server's caps and column rules. */
interface RawSet {
    columns: string[];
    columnTypes: (string | null)[];
    rows: unknown[][];
    affectedRows?: number;
}

/** A statement with its values bound as `$1`, `$2`... */
interface Prepared {
    text: string;
    values?: unknown[];
}

/** What the driver answers (the parts this provider reads). */
interface DriverResult {
    fields?: { name: string; dataTypeID?: number }[];
    rows?: unknown[];
    rowCount?: number | null;
}

/** Data explorer provider for PostgreSQL databases using the `pg` client. */
export class PostgresDataExplorerProvider implements IDataExplorerProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = dataExplorerPostgresInstalledPlugin;

    /**
     * Browse by page and sort, named parameters. Cancel is `database`: a running statement is stopped with
     * `pg_cancel_backend(pid)` on a second connection.
     */
    readonly capabilities: Partial<DataExplorerCapabilities> = { browse: 'page', browseSort: true, cancel: 'database', parameters: true };

    private readonly connectionOptions: PostgresConnectionOptions;

    constructor(connectionOptions: PostgresConnectionOptions) {
        this.connectionOptions = connectionOptions;
    }

    /** Nothing is kept open between requests (each one opens its own connection and closes it), so there is nothing to close. */
    async disposeAsync(): Promise<void> {}

    /** A name quoted for PostgreSQL, for the server's case fixing of names a query wrote without quotes. */
    quoteName(name: string): string {
        return quoteIdent(name);
    }

    async executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult> {
        const startTime = Date.now();
        try {
            const statement = prepare(context.query, context.parameters);
            const readOnly = isReadOnly(context.options);
            const limit = limitOf(context);
            const set = await this.withClient(context.signal, (client) => this.executeOne(client, statement, context.options, readOnly, limit));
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
            prepared = statements.map((text) => prepare(text, context.parameters));
        } catch (error) {
            throw Object.assign(error instanceof Error ? error : new Error(String(error)), { results });
        }
        const readOnly = isReadOnly(context.options);
        const limit = limitOf(context);
        await this.withClient(context.signal, async (client) => {
            const run = async (): Promise<void> => {
                for (let i = 0; i < prepared.length; i++) {
                    const started = Date.now();
                    try {
                        const cursor = limit !== undefined && cursorable(prepared[i].text, readOnly);
                        results.push(setOf(await this.runStatement(client, prepared[i], limit, cursor), started, statements[i]));
                    } catch (error) {
                        if (context.signal?.aborted) throw error;
                        throw Object.assign(new Error(`Statement ${i + 1} failed: ${error instanceof Error ? error.message : String(error)}`), { results });
                    }
                }
            };
            const timeout = timeoutOf(context.options);
            await (readOnly ? this.inReadOnly(client, timeout, run) : this.inWritable(client, timeout, run));
        });
        return results;
    }

    async getSchemaAsync(options: DataExplorerProviderOptions): Promise<DataExplorerSchemaResult> {
        const rows = await this.withClient(undefined, (client) => this.catalog(client, SCHEMA_SQL));
        return { source: options.name, tables: schemaTablesOf(rows) };
    }

    async describeObjectAsync(
        object: DataExplorerObject,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectDetails, 'source' | 'object' | 'sample'>> {
        const ref = objectRefOf(object);
        const names = [ref.schema, ref.table];
        return this.withClient(context.signal, (client) =>
            this.inReadOnly(client, timeoutOf(context.options), async () => {
                const properties = (await this.catalog(client, PROPERTIES_SQL, names))[0];
                if (!properties) throw new Error(`Unknown object: ${object.name}`);
                const columns = await this.catalog(client, COLUMNS_SQL, names);
                const constraints = await this.catalog(client, CONSTRAINTS_SQL, names);
                const indexes = await this.catalog(client, INDEXES_SQL, names);
                const parts = describeParts({ columns, constraints, indexes, properties });
                const type = typeOfKind(properties.kind);
                return { ...parts, properties: [{ name: 'type', value: type }, ...parts.properties] };
            }),
        );
    }

    /** The relations: one catalog query for the tables and columns, one for the keys, one for the foreign keys. */
    async listRelationsAsync(request: DataExplorerRelationsRequest, context: DataExplorerOperationContext): Promise<DataExplorerRelationsResult> {
        const namespace = [request.namespace ?? null];
        return this.withClient(context.signal, (client) =>
            this.inReadOnly(client, timeoutOf(context.options), async () => {
                const columns = await this.catalog(client, RELATIONS_COLUMNS_SQL, namespace);
                const keys = await this.catalog(client, RELATIONS_KEYS_SQL, namespace);
                const foreignKeys = await this.catalog(client, RELATIONS_FOREIGN_KEYS_SQL, namespace);
                return relationsOf({ columns, keys, foreignKeys });
            }),
        );
    }

    /**
     * The account: its role attributes and memberships, the effective table privileges (`has_table_privilege`) of every
     * table and view the source allows, the database and schema CREATE rights and the ACL entries that apply to it. Each query runs in its
     * own read-only transaction, so one that fails (a restricted catalog) becomes `unknown` and a note, not a failure.
     */
    async describeAccessAsync(request: DataExplorerAccessRequest, context: DataExplorerOperationContext): Promise<DataExplorerAccessResult> {
        const notes: string[] = [];
        const timeout = timeoutOf(context.options);
        return this.withClient(context.signal, async (client) => {
            const read = (what: string, text: string) =>
                attemptAccess(notes, what, context.signal, () => this.inReadOnly(client, timeout, () => this.catalog(client, text)));
            const identity = (await read('the account', ACCESS_IDENTITY_SQL))?.[0];
            const roles = await read('the account\'s roles', ACCESS_ROLES_SQL);
            const objects = await read('the object privileges', ACCESS_OBJECTS_SQL);
            const grants = await read('the grants', ACCESS_GRANTS_SQL);
            return accessOf({ identity, roles, objects, grants, notes, allowed: request.allowed });
        });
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
        return this.withClient(context.signal, (client) =>
            this.inReadOnly(client, timeoutOf(context.options), async () => {
                const columns = await this.catalog(client, BROWSE_COLUMNS_SQL, [ref.schema, ref.table]);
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
                const text = `SELECT ${select} FROM ${qualifiedName(ref)} ORDER BY ${order.join(', ')} LIMIT $1 OFFSET $2`;
                const raw = await this.plain(client, { text, values: [size, (page - 1) * size] }, undefined);
                const total = await this.totalOf(client, ref, object.name);
                return { ...setOf(raw, startTime), page, size, total };
            }),
        );
    }

    async countObjectAsync(object: DataExplorerObject, context: DataExplorerOperationContext): Promise<{ count: number; estimated: boolean }> {
        const ref = objectRefOf(object);
        const timeout = timeoutOf(context.options);
        // The count gets half the time, so a table too big to count can still answer with the planner's estimate
        const countTimeout = timeout === undefined ? undefined : Math.max(1, Math.floor(timeout / 2));
        try {
            return await this.withClient(context.signal, (client) =>
                this.inReadOnly(client, countTimeout, async () => {
                    await this.requireObject(client, ref, object.name);
                    const result = await client.query({ text: `SELECT COUNT(*) AS n FROM ${qualifiedName(ref)}`, rowMode: 'array' } as QueryConfig);
                    return { count: Number((result.rows[0] as unknown[])[0]), estimated: false };
                }),
            );
        } catch (error) {
            if (context.signal?.aborted || (error as { code?: string })?.code !== '57014') throw error;
            const estimate = await this.withClient(context.signal, (client) => this.estimateOf(client, ref));
            if (estimate === undefined) throw error;
            return { count: estimate, estimated: true };
        }
    }

    async explainAsync(context: DataExplorerExecutionContext): Promise<Omit<DataExplorerPlan, 'source'>> {
        const statement = prepare(context.query, context.parameters);
        // The plan is only asked for (no ANALYZE), and the statement is never executed; the transaction is read-only anyway
        const result = await this.withClient(context.signal, (client) =>
            this.inReadOnly(client, timeoutOf(context.options), () =>
                client.query({
                    text: `EXPLAIN (FORMAT JSON) ${statement.text}`,
                    ...(statement.values ? { values: statement.values } : {}),
                    queryMode: 'extended',
                    rowMode: 'array',
                } as QueryConfig),
            ),
        );
        const raw = (result.rows[0] as unknown[] | undefined)?.[0];
        const plan = planTreeOf(raw);
        if (plan) return { format: 'tree', plan, raw };
        return { format: 'text', text: typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2), raw };
    }

    async exportRowsAsync(
        context: DataExplorerExecutionContext,
        onRows: (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]) => Promise<void>,
    ): Promise<void> {
        const statement = prepare(context.query, context.parameters);
        const readOnly = isReadOnly(context.options);
        const limit = limitOf(context);
        await this.withClient(context.signal, async (client) => {
            const run = async (): Promise<void> => {
                if (!cursorable(statement.text, readOnly)) {
                    const raw = await this.plain(client, statement, limit);
                    if (raw.columns.length === 0) throw new Error('Only a query that returns rows can be exported');
                    for (let i = 0; i < raw.rows.length; i += EXPORT_CHUNK_ROWS) await onRows(raw.columns, raw.rows.slice(i, i + EXPORT_CHUNK_ROWS));
                    return;
                }
                await this.declare(client, statement);
                let total = 0;
                for (;;) {
                    const wanted = limit === undefined ? EXPORT_CHUNK_ROWS : Math.min(EXPORT_CHUNK_ROWS, limit - total);
                    if (wanted <= 0) break;
                    const raw = rawSetOf(await this.fetch(client, wanted));
                    if (raw.columns.length === 0) throw new Error('Only a query that returns rows can be exported');
                    if (raw.rows.length > 0) await onRows(raw.columns, raw.rows);
                    total += raw.rows.length;
                    if (raw.rows.length < wanted || context.signal?.aborted) break;
                }
            };
            const timeout = timeoutOf(context.options);
            await (readOnly ? this.inReadOnly(client, timeout, run) : this.inWritable(client, timeout, run));
        });
    }

    // -----------------------------------------------------------------------------------------------------------
    // One statement

    /** Runs one statement in the transaction mode its source needs. */
    private async executeOne(client: Client, statement: Prepared, options: DataExplorerProviderOptions, readOnly: boolean, limit: number | undefined): Promise<RawSet> {
        const cursor = limit !== undefined && cursorable(statement.text, readOnly);
        const timeout = timeoutOf(options);
        if (readOnly) return this.inReadOnly(client, timeout, () => this.runStatement(client, statement, limit, cursor));
        if (cursor) return this.inWritable(client, timeout, () => this.runStatement(client, statement, limit, cursor));
        if (timeout !== undefined) await this.setStatementTimeout(client, timeout, false);
        return this.runStatement(client, statement, limit, false);
    }

    /** Reads the statement's rows: at most `limit` through a server-side cursor, or all of them through a plain query. */
    private async runStatement(client: Client, statement: Prepared, limit: number | undefined, cursor: boolean): Promise<RawSet> {
        if (!cursor || limit === undefined) return this.plain(client, statement, limit);
        await this.declare(client, statement);
        const raw = rawSetOf(await this.fetch(client, limit));
        await client.query(`CLOSE ${CURSOR}`);
        return raw;
    }

    /**
     * Reads a statement that cannot sit behind a cursor (a data-modifying `WITH`, `INSERT ... RETURNING`, `SELECT ... INTO`, a
     * write): through the extended protocol with a row limit on each `Execute`, and the read stops once `limit` rows came,
     * so the server never holds more than `limit` rows of the answer in memory, whatever the statement returns. A
     * data-modifying statement has finished when its first `Execute` answers (the server keeps its `RETURNING` rows).
     */
    private async plain(client: Client, statement: Prepared, limit: number | undefined): Promise<RawSet> {
        if (limit === undefined) {
            const result = (await client.query({
                text: statement.text,
                ...(statement.values ? { values: statement.values } : {}),
                queryMode: 'extended',
                rowMode: 'array',
            } as QueryConfig)) as unknown as DriverResult;
            return rawSetOf(result);
        }
        const query = cappedQuery({ text: statement.text, ...(statement.values ? { values: statement.values } : {}), queryMode: 'extended', rowMode: 'array' }, limit);
        // `client.query(<Query object>)` answers the Query itself, not a promise: the result comes through the callback
        const result = await new Promise<DriverResult>((resolve, reject) => {
            (client as unknown as { query(q: object, done: (error: Error | null, result?: DriverResult) => void): void }).query(query, (error, answer) =>
                error ? reject(error) : resolve(answer as DriverResult),
            );
        });
        return rawSetOf(result, limit);
    }

    private async declare(client: Client, statement: Prepared): Promise<void> {
        await client.query({
            text: `DECLARE ${CURSOR} NO SCROLL CURSOR FOR ${statement.text}`,
            ...(statement.values ? { values: statement.values } : {}),
            queryMode: 'extended',
        } as QueryConfig);
    }

    /** Fetches the next `count` rows of the cursor (an integer made by this provider, the one count that cannot be a parameter). */
    private async fetch(client: Client, count: number): Promise<DriverResult> {
        const n = Math.max(1, Math.trunc(count));
        return (await client.query({ text: `FETCH FORWARD ${n} FROM ${CURSOR}`, queryMode: 'extended', rowMode: 'array' } as QueryConfig)) as unknown as DriverResult;
    }

    // -----------------------------------------------------------------------------------------------------------
    // Connection, transactions, cancel

    /** The catalog rows of a query (objects, by column name), with the schema and table as bound parameters. */
    private async catalog(client: Client, text: string, values?: unknown[]): Promise<CatalogRow[]> {
        const result = await client.query({ text, ...(values ? { values } : {}) } as QueryConfig);
        return (result?.rows ?? []) as CatalogRow[];
    }

    /** A read-only transaction that is always rolled back; the database stops a statement after `timeoutMs`. */
    private async inReadOnly<T>(client: Client, timeoutMs: number | undefined, run: () => Promise<T>): Promise<T> {
        await client.query('BEGIN READ ONLY');
        try {
            if (timeoutMs !== undefined) await this.setStatementTimeout(client, timeoutMs, true);
            return await run();
        } finally {
            try {
                await client.query('ROLLBACK');
            } catch {
                // The connection is closed right after; a failed rollback leaves nothing behind
            }
        }
    }

    /** One transaction of a writable source: committed when `run` succeeds, rolled back when it fails. */
    private async inWritable<T>(client: Client, timeoutMs: number | undefined, run: () => Promise<T>): Promise<T> {
        await client.query('BEGIN');
        try {
            if (timeoutMs !== undefined) await this.setStatementTimeout(client, timeoutMs, true);
            const result = await run();
            await client.query('COMMIT');
            return result;
        } catch (error) {
            try {
                await client.query('ROLLBACK');
            } catch {
                // The connection is closed right after
            }
            throw error;
        }
    }

    /** Sets the database's own statement timeout (bound through `set_config`, so the value is never part of the text). */
    private async setStatementTimeout(client: Client, timeoutMs: number, local: boolean): Promise<void> {
        await client.query({ text: 'SELECT set_config($1, $2, $3)', values: ['statement_timeout', String(Math.max(1, Math.trunc(timeoutMs))), local] } as QueryConfig);
    }

    /**
     * Runs `run` on a connection of its own. When the signal aborts, the call rejects at once, the running statement
     * is cancelled with `pg_cancel_backend` on a second connection (a failure of that is swallowed: the statement
     * timeout still bounds the work) and the connection is closed.
     */
    private async withClient<T>(signal: AbortSignal | undefined, run: (client: Client) => Promise<T>): Promise<T> {
        const client = new Client({ connectionString: this.connectionOptions.connectionString, types: postgresTypes() });
        try {
            await raceAbort(signal, client.connect());
            return await raceAbort(signal, run(client));
        } finally {
            if (signal?.aborted) await this.cancelBackend((client as unknown as { processID?: number }).processID);
            try {
                await client.end();
            } catch {
                // Closing a broken connection is not an error of the operation
            }
        }
    }

    private async cancelBackend(pid: number | undefined | null): Promise<void> {
        if (pid === undefined || pid === null) return;
        const second = new Client({ connectionString: this.connectionOptions.connectionString, connectionTimeoutMillis: 5000 });
        try {
            await second.connect();
            await second.query('SELECT pg_cancel_backend($1)', [pid]);
        } catch {
            // Best effort: the statement timeout still ends the work
        } finally {
            try {
                await second.end();
            } catch {
                // Nothing to do
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Counts

    private async requireObject(client: Client, ref: { schema: string; table: string }, name: string): Promise<void> {
        const rows = await this.catalog(client, ESTIMATE_SQL, [ref.schema, ref.table]);
        if (rows.length === 0) throw new Error(`Unknown object: ${name}`);
    }

    /** The planner's row estimate, or undefined when the table was never analysed. */
    private async estimateOf(client: Client, ref: { schema: string; table: string }): Promise<number | undefined> {
        const rows = await this.catalog(client, ESTIMATE_SQL, [ref.schema, ref.table]);
        const estimate = Number(rows[0]?.estimated_rows);
        return Number.isFinite(estimate) && estimate >= 0 ? Math.round(estimate) : undefined;
    }

    /** The total of a browsed object: the planner's estimate for a big table, an exact count for a small one. */
    private async totalOf(client: Client, ref: { schema: string; table: string }, name: string): Promise<number> {
        const estimate = await this.estimateOf(client, ref);
        if (estimate !== undefined && estimate >= ESTIMATE_FROM_ROWS) return estimate;
        const result = await client.query({ text: `SELECT COUNT(*) AS n FROM ${qualifiedName(ref)}`, rowMode: 'array' } as QueryConfig);
        const count = Number((result.rows[0] as unknown[] | undefined)?.[0]);
        if (!Number.isFinite(count)) throw new Error(`Unknown object: ${name}`);
        return count;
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

/** Binds the request's `@name` parameters as `$1`, `$2`... (a statement without parameters runs as it is). */
function prepare(query: string, parameters: Record<string, unknown> | undefined): Prepared {
    if (!hasParameters(parameters ?? {})) return { text: query };
    const bound = bindNamedParameters(query, parameters ?? {}, 'dollar');
    return { text: bound.sql, values: bound.values };
}

/** The text without its leading whitespace and comments. */
function stripLeading(text: string): string {
    let rest = text;
    for (;;) {
        const next = rest.replace(/^\s+/, '').replace(/^--[^\n]*(\n|$)/, '').replace(/^\/\*[\s\S]*?\*\//, '');
        if (next === rest) return rest;
        rest = next;
    }
}

/**
 * Whether a statement can sit behind a cursor. A read-only source can only hold queries (a `WITH` that changes data
 * fails in a read-only transaction anyway); a writable one keeps `WITH` and `SELECT ... INTO` off the cursor: they are
 * read through a capped portal instead (see `plain`). `INTO` is looked for among the words of the statement, not in its
 * strings, comments or quoted names.
 */
function cursorable(text: string, readOnly: boolean): boolean {
    const head = stripLeading(text);
    if (readOnly) return /^(select|values|table|with)\b|^\(/i.test(head);
    if (!/^(select|values|table)\b|^\(/i.test(head)) return false;
    return !tokenizeSql(text, sqlReadingFor('postgres')).some((t) => t.kind === 'word' && t.value.toLowerCase() === 'into');
}

let cappedQueryClass: (new (config: object, cap: number) => object) | undefined;

/**
 * A `pg` query that asks the server for rows page by page (`Execute` with a row limit) and, instead of fetching on,
 * ends the exchange (`Sync`) once `cap` rows are in. The driver's own paging goes on until the portal is empty, so the
 * class changes only the decision to ask for more. It is built when first used.
 *
 * With a row limit the driver does not pipeline the `Sync` after `Execute` (it sends it when the portal is done), so when the server answers an
 * `ErrorResponse` (an unknown column, a division by zero) the server goes on discarding every message, the rollback that follows included, until a
 * `Sync` that never comes: the statement hangs until the timeout. The class sends the `Sync` itself when an error arrives (not when the error was
 * found after the exchange ended: the `ReadyForQuery` is already on its way then).
 */
function cappedQuery(config: object, cap: number): object {
    if (!cappedQueryClass) {
        const Base = PgQuery as unknown as new (config: object) => {
            rows?: number;
            handleDataRow(message: unknown): void;
            handlePortalSuspended(connection: { sync(): void }): void;
            handleError(error: Error, connection: { sync(): void }): void;
            handleReadyForQuery(connection: { sync(): void }): void;
        };
        cappedQueryClass = class extends Base {
            private seen = 0;
            private ended = false;
            constructor(config: object, private readonly cap: number) {
                super({ ...config, rows: Math.min(PORTAL_PAGE, cap) });
            }
            handleDataRow(message: unknown): void {
                this.seen++;
                super.handleDataRow(message);
            }
            handleError(error: Error, connection: { sync(): void }): void {
                if (!this.ended) connection.sync();
                super.handleError(error, connection);
            }
            handleReadyForQuery(connection: { sync(): void }): void {
                this.ended = true;
                super.handleReadyForQuery(connection);
            }
            handlePortalSuspended(connection: { sync(): void }): void {
                if (this.seen >= this.cap) return connection.sync();
                // never more than the rows still wanted
                this.rows = Math.min(PORTAL_PAGE, this.cap - this.seen);
                super.handlePortalSuspended(connection);
            }
        };
    }
    return new cappedQueryClass(config, cap);
}

/** A driver row as an array (a fake or an older driver may still answer an object keyed by column name). */
function arrayRow(row: unknown, names: string[]): unknown[] {
    if (Array.isArray(row)) return row;
    const object = row as Record<string, unknown>;
    return names.map((name) => object[name]);
}

/** The columns, types and rows of the driver's answer, cut at `limit` rows; a statement with no columns is a write. */
function rawSetOf(result: DriverResult, limit?: number): RawSet {
    const fields = result.fields ?? [];
    if (fields.length === 0) return { columns: [], columnTypes: [], rows: [], affectedRows: result.rowCount ?? 0 };
    const names = fields.map((f) => f.name);
    let rows = (result.rows ?? []).map((row) => arrayRow(row, names));
    if (limit !== undefined && rows.length > limit) rows = rows.slice(0, limit);
    return { columns: names, columnTypes: fields.map((f) => typeNameOf(f.dataTypeID)), rows };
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
