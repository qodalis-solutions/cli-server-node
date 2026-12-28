/** Query language supported by a data explorer provider. */
export enum DataExplorerLanguage {
    Sql = 'sql',
    Json = 'json',
    Shell = 'shell',
    Graphql = 'graphql',
    Redis = 'redis',
    Elasticsearch = 'elasticsearch',
}

/** The SQL dialect of a `sql` source (what a query builder or report compiles to). */
export type DataExplorerDialect = 'postgres' | 'mssql' | 'mysql' | 'sqlite';

/** What kind of database a source is: it decides what the object tree and the editor offer. */
export type DataExplorerKind = 'relational' | 'document' | 'keyvalue' | 'search' | 'other';

/** The words a source uses for its things; the Console translates them. */
export interface DataExplorerTerms {
    object: 'table' | 'collection' | 'key' | 'index' | 'object';
    field: 'column' | 'field';
    /** What groups objects, when the source has such a level. */
    namespace?: 'schema' | 'database';
}

/** What a source can do, so the Console shows only what works. */
export interface DataExplorerCapabilities {
    /** The source lists its objects (`listObjectsAsync` or a schema). */
    objects: boolean;
    /** The source describes one object (fields, indexes, references, properties). */
    describe: boolean;
    /** The source browses an object, by page or by cursor; false when it cannot. */
    browse: false | 'page' | 'cursor';
    /** Browse accepts one sort field. */
    browseSort: boolean;
    /** The source counts the rows of an object. */
    count: boolean;
    /** The source explains a query. */
    explain: boolean;
    /** `database`: a running query is stopped on the database. `request`: the server stops waiting and the database may finish it. */
    cancel: 'database' | 'request';
    /** One execute can answer with several result sets. */
    multipleResults: boolean;
    /** The query language has parameters. */
    parameters: boolean;
    /** The caller may export (replaces the advisory `canExport`, which stays). */
    export: boolean;
    /** The server has the saved query store. */
    savedQueries: boolean;
    /** The caller may write shared saved queries. */
    manageSavedQueries: boolean;
    /** The source lists the relations between its objects (`listRelationsAsync`; a source option can switch it off). */
    relations: boolean;
    /** The source reports who it connects as and what that account may do (`describeAccessAsync`; a source option can switch it off). */
    access: boolean;
}

/** Output format for data explorer query results. */
export enum DataExplorerOutputFormat {
    Table = 'table',
    Json = 'json',
    Csv = 'csv',
    Raw = 'raw',
}

/** Predefined query template for a data explorer provider. */
export interface DataExplorerTemplate {
    /** Template display name. */
    name: string;
    /** Query string, optionally with parameter placeholders. */
    query: string;
    /** Human-readable description of what this template does. */
    description?: string;
    /** Default parameter values for this template. */
    parameters?: Record<string, unknown>;
}

/** Describes a parameter accepted by a data explorer provider. */
export interface DataExplorerParameterDescriptor {
    /** Parameter name. */
    name: string;
    /** Human-readable description. */
    description?: string;
    /** Whether the parameter must be provided. */
    required?: boolean;
    /** Default value when omitted. */
    defaultValue?: unknown;
}

/** Configuration options that define a data explorer provider's identity and capabilities. */
export interface DataExplorerProviderOptions {
    /** Set to `code` by a plugin that registers the source its host's code options described: the server then keeps it `code` instead of marking it `plugin`. */
    origin?: 'code';
    /** Unique provider name (e.g. "postgres", "mongodb"). */
    name: string;
    /** Human-readable description of the data source. */
    description: string;
    /** Query language used by this provider. */
    language: DataExplorerLanguage;
    /** The SQL dialect, for `sql` sources whose database is known (set by the Postgres, SQL Server, MySQL and SQLite plugins). */
    dialect?: DataExplorerDialect;
    /** Default output format for query results. */
    defaultOutputFormat: DataExplorerOutputFormat;
    /** Parameters accepted by this provider. */
    parameters?: DataExplorerParameterDescriptor[];
    /** Predefined query templates. */
    templates?: DataExplorerTemplate[];
    /** Query execution timeout in milliseconds. */
    timeout?: number;
    /** Maximum number of rows to return per query. */
    maxRows?: number;
    /**
     * Permissions the caller must hold (all of them, besides `data:query`) to see and use
     * the source. Ignored on an open server.
     */
    requiredPermissions?: string[];
    /**
     * Queries may only read (default true): the server checks the query by language and
     * SQL providers run it in a read-only transaction. Set false for a source that writes.
     */
    readOnly?: boolean;
    /**
     * Glob patterns (`*`, case-insensitive) of the tables (`schema.table` or `table`),
     * collections, Redis keys or Elasticsearch indices the source shows and accepts.
     * Best effort: the database account's permissions are the real boundary.
     */
    allowedObjects?: string[];
    /**
     * What a source does with `maskColumns` and `dropColumns` (default `strict` when the source has rules):
     * - `strict`: the query-text checks refuse what they cannot follow (an alias, an expression, a filter or a sort on a masked column, a whole row) and result
     *   columns are masked or dropped by name. The protection this option set promised until now.
     * - `results`: the query text is never refused because of masks or drops; only result columns whose NAME matches a rule are masked or dropped, in every operation.
     *   A convenience, not protection: an alias or an expression returns the real value, and a sort or filter on a masked column tells its order.
     * - `off`: the rules are ignored (kept in the configuration, not applied).
     * `allowedObjects` and read-only are separate and unaffected. An unknown value is a configuration error.
     */
    masking?: DataExplorerMaskingMode;
    /** Glob patterns of columns/fields whose values are replaced by `***` in results. */
    maskColumns?: string[];
    /** Glob patterns of columns/fields removed from results and from the schema. */
    dropColumns?: string[];
    /** Write every execute to the audit log when the server has one (default true). */
    audit?: boolean;
    /** At most `maxQueries` executes per caller per `windowSeconds` on this source. */
    rateLimit?: DataExplorerRateLimit;
    /** Permissions needed to export results (`json`/`csv` output in the web CLI). Advisory. */
    exportPermissions?: string[];
    /**
     * A read-only SQL query that fails because a table or column without quotes does not exist
     * (PostgreSQL folds such names to lower case) runs again with the name as the schema spells it,
     * quoted (`select * from Users` runs as `select * from "Users"`), when exactly one visible name
     * matches. `DataExplorerResult.executedQuery` then shows the query that ran. Default true.
     */
    fixNameCase?: boolean;
    /** What kind of database this is. Default: derived from the language (sql: relational, json/shell: document, redis: keyvalue, elasticsearch: search, otherwise other). */
    kind?: DataExplorerKind;
    /** The words the source uses for its things. Default: derived from the kind. */
    terms?: DataExplorerTerms;
    /** Most rows an export reads (default 100000). */
    exportMaxRows?: number;
    /** Set false to switch the relations diagram off on a source whose provider can list relations. */
    relations?: boolean;
    /** Set false to switch the access report off on a source whose provider can describe the account. */
    access?: boolean;
}

/** Why the server refused a data explorer query. */
export type DataExplorerErrorCode =
    | 'forbidden'
    | 'rate_limited'
    | 'read_only'
    | 'object_not_allowed'
    | 'masked_column'
    | 'unknown_source'
    | 'missing_parameter'
    | 'invalid_parameter'
    | 'cancelled'
    | 'timeout'
    | 'confirmation_required'
    | 'single_statement'
    | 'not_supported'
    | 'unknown_object'
    | 'duplicate_request'
    | 'query_too_long';

/** Rate limit of a data source: at most `maxQueries` per caller per `windowSeconds`. */
export interface DataExplorerRateLimit {
    maxQueries: number;
    windowSeconds: number;
}

/** Whether a source only reads (`readOnly` defaults to true). */
export function isReadOnlySource(options: Pick<DataExplorerProviderOptions, 'readOnly'>): boolean {
    return options.readOnly !== false;
}

/**
 * Who runs a data explorer request, as the server knows it. `hasPermission` is absent on an
 * open server (no auth provider): permission options are then not enforced.
 */
export interface DataExplorerCaller {
    userId?: string;
    /** The API token the caller signed in with, when it did (a write confirmation is bound to it). */
    tokenId?: string;
    userName?: string;
    /** The client address, for rate limiting anonymous callers. */
    remoteAddress?: string;
    hasPermission?: (permission: string) => boolean;
}

/** An audit entry the data explorer writes (event `data_query`). */
export interface DataExplorerAuditEntry {
    event: string;
    userId: string;
    userName: string;
    metadata: Record<string, unknown>;
}

/** Context passed to a data explorer provider when executing a query. */
export interface DataExplorerExecutionContext {
    /** Query string to execute. */
    query: string;
    /** Parameter values for the query. */
    parameters: Record<string, unknown>;
    /** Provider configuration options. */
    options: DataExplorerProviderOptions;
    /** Abort signal for cancellation. */
    signal?: AbortSignal;
    /**
     * Read at most `maxRows + 1` rows, so the server can tell the result was cut. The executor
     * always sets it; it is optional here because code that builds a context by hand predates it.
     */
    maxRows?: number;
}

/** Result of a data explorer query execution. */
export interface DataExplorerResult {
    /** Whether the query executed without errors. */
    success: boolean;
    /** Provider source name that produced this result. */
    source: string;
    /** Query language used. */
    language: DataExplorerLanguage;
    /** Output format of the result data. */
    defaultOutputFormat: DataExplorerOutputFormat;
    /** Query execution time in milliseconds. */
    executionTime: number;
    /** Column names, or null if not applicable. */
    columns: string[] | null;
    /** Result rows as arrays or objects. */
    rows: unknown[][] | Record<string, unknown>[];
    /** Total number of rows returned. */
    rowCount: number;
    /** Whether the result was truncated due to maxRows. */
    truncated: boolean;
    /** Error message if the query failed, otherwise null. */
    error: string | null;
    /**
     * Why the server refused the query, when it did: `forbidden` (missing permission, 403),
     * `rate_limited` (429), `read_only`, `object_not_allowed`, `masked_column`, `unknown_source`,
     * `duplicate_request` (the same owner's `requestId` is still running, 409), `query_too_long` (more than 100,000
     * characters; 413 on `/explain` and `/export`).
     */
    errorCode?: DataExplorerErrorCode;
    /** The query as the server ran it, when it differs from the one sent (see `DataExplorerProviderOptions.fixNameCase`). */
    executedQuery?: string;
    /**
     * The result sets, when the query ran several statements or one statement answered several sets (a provider's
     * `executeAsync` may return `results` itself); the top-level fields then describe the first.
     */
    results?: DataExplorerResultSet[];
    /** Notices from the database (PostgreSQL `RAISE`, SQL Server `PRINT`). */
    messages?: string[];
    /** Type of each column, parallel to `columns`; null where unknown. Integers beyond 2^53 and decimals travel as strings and are named here. */
    columnTypes?: (string | null)[];
    /** Rows a write changed. */
    affectedRows?: number;
    /**
     * Set with `errorCode: 'confirmation_required'`: the statements that change data, and the single-use `token`
     * (valid for 5 minutes) that the next call sends as `confirmationToken`, with the same source, text and parameters.
     */
    confirmation?: {
        statements: { statement: string; kind: string; object?: string; estimatedRows?: number }[];
        token: string;
    };
}

/** Request payload for executing a data explorer query. */
export interface DataExplorerExecuteRequest {
    /** Target data source name. */
    source: string;
    /** Query string to execute. */
    query: string;
    /** Optional parameter values. */
    parameters?: Record<string, unknown>;
    /**
     * The type of a parameter, by name (`text`, `integer`, `decimal`, `number`, `boolean`, `date`, `datetime`, `null`, `json`).
     * A string value of an `integer`, `decimal` or `number` parameter is bound as an exact numeric of the database (a client sends
     * a number a double cannot hold as a JSON string). Without a type a string is text.
     */
    parameterTypes?: Record<string, string>;
    /** Names this run so `POST /cancel` can stop it. */
    requestId?: string;
    /** Which statement of a script to run: `all` (default) or the 0-based index. */
    statement?: 'all' | number;
    /** @deprecated Ignored: every untrusted request that changes data is asked about first. */
    confirmWrites?: boolean;
    /** @deprecated Ignored: a write runs only with `confirmationToken`. A `true` here is answered with a fresh `confirmation_required`. */
    confirmed?: boolean;
    /** The `confirmation.token` of the `confirmation_required` answer for exactly this source, text and parameters. Single use. */
    confirmationToken?: string;
}

/** Metadata about a registered data explorer source. */
export type DataExplorerMaskingMode = 'off' | 'results' | 'strict';

export interface DataExplorerSourceInfo {
    /** Source name. */
    name: string;
    /** Human-readable description. */
    description: string;
    /** Query language used by this source. */
    language: DataExplorerLanguage;
    /** The SQL dialect, when the source's plugin says it. */
    dialect?: DataExplorerDialect;
    /** Default output format. */
    defaultOutputFormat: DataExplorerOutputFormat;
    /** Available query templates. */
    templates: DataExplorerTemplate[];
    /** Accepted parameters. */
    parameters: DataExplorerParameterDescriptor[];
    /** Queries may only read (servers with data explorer hardening). */
    readOnly?: boolean;
    /** The caller may export results (`json`/`csv`); absent on older servers. */
    canExport?: boolean;
    /** What kind of database this is. */
    kind?: DataExplorerKind;
    /** The words the source uses for its things. */
    terms?: DataExplorerTerms;
    /** What the source can do for this caller. */
    capabilities?: DataExplorerCapabilities;
    /** Most rows a query returns on this source. */
    maxRows?: number;
    /** The effective masking mode, only when the source has mask or drop rules. */
    masking?: DataExplorerMaskingMode;
    /** The source type that opens it (`postgres`), when it has one: stored sources and those of a provider plugin. */
    type?: string;
    /** Where the source comes from: `stored` (made at run time), `code` (the host declared it), `plugin` (a plugin's own settings). */
    origin?: 'stored' | 'code' | 'plugin';
}

/** Describes a single column within a data explorer schema table. */
export interface DataExplorerSchemaColumn {
    /** Column name. */
    name: string;
    /** Data type (e.g. "varchar", "integer"). */
    type: string;
    /** Whether the column allows null values. */
    nullable: boolean;
    /** Whether the column is a primary key. */
    primaryKey: boolean;
}

/** Describes a table or collection in a data explorer schema. */
export interface DataExplorerSchemaTable {
    /** Table or collection name. */
    name: string;
    /** Object type (e.g. "table", "view", "collection"). */
    type: string;
    /** Columns within this table. */
    columns: DataExplorerSchemaColumn[];
    /** The schema or database the table belongs to, when the source has that level. */
    namespace?: string;
}

/** Schema introspection result from a data explorer provider. */
export interface DataExplorerSchemaResult {
    /** Provider source name. */
    source: string;
    /** Tables and their column definitions. */
    tables: DataExplorerSchemaTable[];
}

/** A thing a source holds: a table, view, collection, key or index. */
export interface DataExplorerObject {
    /** The name to pass back to the server (the server checks it is one the source lists). */
    name: string;
    /** The schema or database, when the source has that level. */
    namespace?: string;
    /** The name to show. */
    label: string;
    /** `table`, `view`, `collection`, `key`, `index`, ... */
    type: string;
    /** A finer type, e.g. the Redis type of a key. */
    subtype?: string;
    /** Row count when cheap to know. */
    rows?: number;
}

/** Request for one page of a source's objects. Paged by `page` and `size`, or by `cursor`. */
export interface DataExplorerObjectsRequest {
    namespace?: string;
    /** Case-insensitive text the name contains. */
    q?: string;
    page?: number;
    size?: number;
    cursor?: string;
}

/** One page of a source's objects. */
export interface DataExplorerObjectsPage {
    source: string;
    items: DataExplorerObject[];
    /** Absent when the source cannot tell (cursor paging). */
    total?: number;
    /** Pass as `cursor` for the next page; absent on the last. */
    nextCursor?: string;
}

/** A column or field of an object. */
export interface DataExplorerField {
    name: string;
    type: string;
    nullable?: boolean;
    key?: 'primary' | 'unique' | 'foreign';
    default?: string;
    references?: { object: string; field: string };
    /** The values are replaced by `***` in results. */
    masked?: boolean;
}

/** An index of an object. */
export interface DataExplorerIndex {
    name: string;
    fields: string[];
    unique: boolean;
    primary: boolean;
    type?: string;
}

/** A foreign key of an object. */
export interface DataExplorerReference {
    name?: string;
    fields: string[];
    object: string;
    referencedFields: string[];
}

/** A name and a value the source reports about an object (size, engine, ttl, ...). */
export interface DataExplorerProperty {
    name: string;
    value: string;
}

/** What `describe` answers for one object. */
export interface DataExplorerObjectDetails {
    source: string;
    object: DataExplorerObject;
    fields: DataExplorerField[];
    indexes: DataExplorerIndex[];
    references: DataExplorerReference[];
    properties: DataExplorerProperty[];
    /** A few rows, when the caller asked for them. */
    sample?: DataExplorerResultSet;
}

/**
 * One result set. SQL rows travel as arrays with `columns`, so two columns with the same name
 * keep both values; document sources send objects and `columns: null`.
 */
export interface DataExplorerResultSet {
    columns: string[] | null;
    /** Type of each column, parallel to `columns`; null where unknown. */
    columnTypes?: (string | null)[];
    rows: unknown[][] | Record<string, unknown>[];
    rowCount: number;
    truncated: boolean;
    /** Rows a write changed. */
    affectedRows?: number;
    /** The statement that produced this set, in a script. */
    statement?: string;
    /** Set on the set of a statement of a script that failed or did not run (`columns` is empty): why. */
    error?: string | null;
    executionTime: number;
}

/** Request to browse an object: a page of its rows, sorted by one of its fields. */
export interface DataExplorerBrowseRequest {
    /** An object the source lists. */
    object: string;
    page?: number;
    size?: number;
    cursor?: string;
    /** `field` is one `describe` lists. */
    sort?: { field: string; descending?: boolean };
}

/** A page of an object's rows. */
export interface DataExplorerBrowseResult extends DataExplorerResultSet {
    page?: number;
    size: number;
    total?: number;
    nextCursor?: string;
}

/** A node of a query plan. */
export interface DataExplorerPlanNode {
    label: string;
    detail?: string;
    cost?: number;
    rows?: number;
    properties?: DataExplorerProperty[];
    children: DataExplorerPlanNode[];
}

/** A query plan, as a tree or as text, with the database's own answer in `raw`. */
export interface DataExplorerPlan {
    source: string;
    format: 'tree' | 'text';
    plan?: DataExplorerPlanNode;
    text?: string;
    raw: unknown;
}

/** What a provider receives for an operation that is not a query. */
export interface DataExplorerOperationContext {
    options: DataExplorerProviderOptions;
    signal?: AbortSignal;
    /** Read at most `maxRows + 1` rows. */
    maxRows: number;
}
