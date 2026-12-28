import {
    IDataExplorerProvider,
    DataExplorerBrowseRequest,
    DataExplorerBrowseResult,
    DataExplorerAccessObject,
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
    bindNamedParameters,
    declaredNames,
    hasParameters,
} from '@qodalis/cli-server-abstractions';
import { CLI_INSTALLED_PLUGIN, dataExplorerSqlInstalledPlugin } from './package-info';
import { EngineRequest, EngineSet, EngineStatement, EngineTarget, quoteIdent } from './sql-engine';
import { SqlQueryRunner } from './sql-query-runner';
import { relationsOf, SqliteAccessFacts, SqliteRelationRows } from './sql-relations';

/** Connection configuration for the SQL data explorer provider. */
export interface SqlConnectionOptions {
    /**
     * The engine. Only `sqlite` is served by this package; `postgres` and `mysql` are still accepted so old settings
     * files load, and the plugin skips such a source with a warning (use the PostgreSQL or MySQL data explorer plugin).
     */
    type: 'sqlite' | 'postgres' | 'mysql';
    /** Ignored: kept so a settings file written for an older version still loads. */
    connectionString?: string;
    /** SQLite database file path (defaults to ':memory:'). */
    filename?: string;
}

/** Rows read at most when a context gives no limit. */
const NO_LIMIT = 0;

/**
 * Data explorer provider for SQLite databases using better-sqlite3. Queries run in a worker thread, so a long
 * statement does not block the server and its timeout can fire (see `SqlQueryRunner`).
 */
export class SqlDataExplorerProvider implements IDataExplorerProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = dataExplorerSqlInstalledPlugin;

    /**
     * Browse by page and sort, named parameters. Cancel is `request`: better-sqlite3 cannot interrupt a running
     * statement, so the server stops waiting and the worker thread running it is terminated.
     */
    readonly capabilities: Partial<DataExplorerCapabilities> = { browse: 'page', browseSort: true, cancel: 'request', parameters: true };

    private readonly connectionOptions: SqlConnectionOptions;
    private readonly runner = new SqlQueryRunner();

    constructor(connectionOptions: SqlConnectionOptions) {
        this.connectionOptions = connectionOptions;
    }

    /** Ends the worker thread (a later request starts a new one). Called when the server shuts down. */
    dispose(): void {
        this.runner.dispose();
    }

    /** The same, for the server when the source is changed or removed. */
    async disposeAsync(): Promise<void> {
        this.dispose();
    }

    async executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult> {
        const startTime = Date.now();
        try {
            const set = await this.runner.run<EngineSet>(
                { op: 'execute', target: this.target(context.options), statement: prepare(context.query, context.parameters), limit: limitOf(context) },
                context.signal,
            );
            return {
                success: true,
                columns: set.columns,
                columnTypes: set.columnTypes,
                rows: set.rows,
                rowCount: set.rowCount,
                truncated: false,
                error: null,
                ...(set.affectedRows !== undefined ? { affectedRows: set.affectedRows } : {}),
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
            } as DataExplorerResult;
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

    async getSchemaAsync(options: DataExplorerProviderOptions): Promise<DataExplorerSchemaResult> {
        const tables = await this.runner.run<DataExplorerSchemaResult['tables']>({ op: 'schema', target: this.target(options) });
        return { source: options.name, tables };
    }

    async executeBatchAsync(context: DataExplorerExecutionContext, statements: string[]): Promise<DataExplorerResultSet[]> {
        // A name one statement declares is the script's own variable in the others too
        const own = statements.flatMap((text) => declaredNames(text, 'named'));
        return this.runner.run<DataExplorerResultSet[]>(
            { op: 'batch', target: this.target(context.options), statements: statements.map((s) => prepare(s, context.parameters, own)), limit: limitOf(context) },
            context.signal,
        );
    }

    /** The relations: one query for the tables and columns, one for the unique indexes, one for the foreign keys (table-valued pragmas joined to the catalog). */
    async listRelationsAsync(_request: DataExplorerRelationsRequest, context: DataExplorerOperationContext): Promise<DataExplorerRelationsResult> {
        const rows = await this.runner.run<SqliteRelationRows>({ op: 'relations', target: this.target(context.options) }, context.signal);
        return relationsOf(rows);
    }

    /**
     * SQLite has no accounts: the report is about the file. `account.name` is the file's name (`:memory:` for a memory
     * database). The account may read everything it can open, so `read` is `all`; `write` is `all` when the file is
     * writable on disk and `none` when it is not, `ddl` is `yes` exactly then, `admin` is `no`. Per object: `select`,
     * and `insert`, `update` and `delete` on a table of a writable file. The source's own `readOnly` is a separate
     * layer (`readOnlySource`).
     */
    async describeAccessAsync(request: DataExplorerAccessRequest, context: DataExplorerOperationContext): Promise<DataExplorerAccessResult> {
        const objects = await request.objects();
        const facts = await this.runner.run<SqliteAccessFacts>({ op: 'access', target: this.target(context.options) }, context.signal);
        const items: DataExplorerAccessObject[] = objects.map((o) => ({
            object: o.name,
            privileges: o.type === 'view' || !facts.writable ? ['select'] : ['select', 'insert', 'update', 'delete'],
        }));
        return {
            account: { name: facts.name },
            server: { product: 'SQLite', version: facts.version },
            summary: { read: 'all', write: facts.writable ? 'all' : 'none', ddl: facts.writable ? 'yes' : 'no', admin: 'no' },
            objects: items,
            notes: [facts.memory ? 'SQLite has no accounts: this is an in-memory database.' : `SQLite has no accounts: the rights are those the file system gives the server on ${facts.name}.`],
        };
    }

    async describeObjectAsync(
        object: DataExplorerObject,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectDetails, 'source' | 'object' | 'sample'>> {
        return this.runner.run({ op: 'describe', target: this.target(context.options), name: object.name }, context.signal);
    }

    async browseObjectAsync(
        object: DataExplorerObject,
        request: DataExplorerBrowseRequest,
        fields: string[] | undefined,
        context: DataExplorerOperationContext,
    ): Promise<DataExplorerBrowseResult> {
        return this.runner.run(
            { op: 'browse', target: this.target(context.options), name: object.name, fields, page: request.page ?? 1, size: request.size ?? 50, sort: request.sort },
            context.signal,
        );
    }

    async countObjectAsync(object: DataExplorerObject, context: DataExplorerOperationContext): Promise<{ count: number; estimated: boolean }> {
        return this.runner.run({ op: 'count', target: this.target(context.options), name: object.name }, context.signal);
    }

    async explainAsync(context: DataExplorerExecutionContext): Promise<Omit<DataExplorerPlan, 'source'>> {
        return this.runner.run({ op: 'explain', target: this.target(context.options), statement: prepare(context.query, context.parameters) }, context.signal);
    }

    async exportRowsAsync(
        context: DataExplorerExecutionContext,
        onRows: (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]) => Promise<void>,
    ): Promise<void> {
        const request: EngineRequest = { op: 'export', target: this.target(context.options), statement: prepare(context.query, context.parameters), limit: context.maxRows === undefined ? NO_LIMIT : context.maxRows + 1 };
        await this.runner.run(request, context.signal, (columns, rows) => onRows(columns, rows));
    }

    /** A name quoted for SQLite, for the server's case fixing of names a query wrote without quotes. */
    quoteName(name: string): string {
        return quoteIdent(name);
    }

    private target(options: Pick<DataExplorerProviderOptions, 'readOnly'>): EngineTarget {
        return { filename: this.connectionOptions.filename ?? ':memory:', readOnly: (options as { readOnly?: boolean }).readOnly !== false };
    }
}

/** Rows to read for a request: one past the cap, so the server can tell the result was cut; 0 means no cap. */
function limitOf(context: Pick<DataExplorerExecutionContext, 'maxRows'>): number {
    return context.maxRows === undefined ? NO_LIMIT : context.maxRows + 1;
}

/**
 * Binds the request's named parameters into one statement (an array expands to a list, a missing value is an error
 * with `code: 'missing_parameter'`; `:name` and `$name` keep working; a statement without parameters runs as it is).
 */
function prepare(query: string, given: Record<string, unknown> | undefined, scriptDeclared?: string[]): EngineStatement {
    let text = query;
    let params: Record<string, unknown> = given ?? {};
    if (hasParameters(params)) {
        const bound = bindNamedParameters(query, params, 'named', scriptDeclared);
        text = bound.sql;
        params = Object.fromEntries(
            Object.entries({ ...params, ...bound.values })
                .filter(([, v]) => !Array.isArray(v))
                // SQLite binds numbers, strings, bigints, buffers and null only
                .map(([k, v]) => [k, v instanceof Date ? v.toISOString() : typeof v === 'boolean' ? (v ? 1 : 0) : v]),
        );
    }
    return { text, params };
}
