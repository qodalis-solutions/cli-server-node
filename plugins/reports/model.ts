/**
 * The model of the reports plugin: definitions, runs, chart data, exporters and the shared service interface.
 * Contract: web-cli/docs/superpowers/specs/2026-12-19-reports-plugin-design.md (sections 2-8, 11).
 */

import type { ReportsCaller } from './records';

export type Bucket = 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';
export type Aggregate = 'sum' | 'avg' | 'count' | 'min' | 'max';
export type ColumnType = 'string' | 'number' | 'integer' | 'boolean' | 'date' | 'datetime' | 'duration';
export type ColumnFormat = 'number' | 'currency' | 'percent' | 'date' | 'datetime' | 'duration' | 'badge' | 'link' | 'bytes';
export type ParameterType = 'string' | 'number' | 'integer' | 'boolean' | 'date' | 'datetime' | 'dateRange' | 'enum' | 'multiEnum';
export type Dialect = 'postgres' | 'mssql' | 'mysql' | 'sqlite';

export const BUCKETS: readonly Bucket[] = ['hour', 'day', 'week', 'month', 'quarter', 'year'];
export const COLUMN_TYPES: readonly ColumnType[] = ['string', 'number', 'integer', 'boolean', 'date', 'datetime', 'duration'];
export const COLUMN_FORMATS: readonly ColumnFormat[] = ['number', 'currency', 'percent', 'date', 'datetime', 'duration', 'badge', 'link', 'bytes'];
export const PARAMETER_TYPES: readonly ParameterType[] = ['string', 'number', 'integer', 'boolean', 'date', 'datetime', 'dateRange', 'enum', 'multiEnum'];
export const DIALECTS: readonly Dialect[] = ['postgres', 'mssql', 'mysql', 'sqlite'];

export const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const PARAMETER_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
export const DATASET_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
export const BLOCK_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

// --- Definition (section 3) ---

export interface ReportEnumOption {
    value: string;
    label: string;
}

export interface ReportParameter {
    key: string;
    label: string;
    description?: string;
    type: ParameterType;
    required?: boolean;
    /** dateRange: `{ from, to }` or a preset name. */
    default?: unknown;
    /** number/integer; also min/max length for string. */
    min?: number;
    max?: number;
    /** enum / multiEnum: static options, or the values of a dataset of the report (run first, without parameters). */
    options?: ReportEnumOption[] | { dataset: string; value: string; label: string };
}

export interface ReportColumn {
    key: string;
    label?: string;
    type: ColumnType;
    format?: ColumnFormat;
    decimals?: number;
    currency?: string;
    currencyColumn?: string;
    /** Kept for charts, not shown in tables. */
    hidden?: boolean;
}

/** Where a dataset reads from (contract sections 3 and 5a): a data provider, one of its sources, and a query or a builder model. */
export interface ReportDatasetSource {
    /** A data provider id: `data-explorer`, `code`, or one a plugin adds. */
    provider: string;
    /** A source of that provider (a data explorer source name, a code handler id, ...). */
    source: string;
    /** A free query in the provider's language. At most one of `query` and `model`. */
    query?: string;
    /** The visual builder model. */
    model?: ReportQueryModel;
    /** Provider-specific settings, validated by the provider. */
    options?: Record<string, unknown>;
}

export interface ReportDataset {
    id: string;
    source: ReportDatasetSource;
    /** Query parameter name -> report parameter (`range.from`); default: the same names. */
    params?: Record<string, string>;
    columns?: ReportColumn[];
}

export interface ReportChartSeries {
    column: string;
    label?: string;
    aggregate?: Aggregate;
    kind?: 'bar' | 'line';
    axis?: 'left' | 'right';
}

export interface ReportChart {
    kind: 'line' | 'area' | 'bar' | 'donut' | 'scatter' | 'combo';
    x: string;
    series: ReportChartSeries[];
    splitBy?: string;
    bucket?: Bucket;
    stacked?: boolean;
    horizontal?: boolean;
    percent?: boolean;
    yFormat?: ColumnFormat;
    y2Format?: ColumnFormat;
    limit?: number;
}

export type StatAggregate = 'sum' | 'avg' | 'count' | 'min' | 'max' | 'first' | 'last';

export type ReportBlock = { id: string; width?: number; title?: string } & (
    | {
          type: 'stat';
          dataset: string;
          value: string;
          aggregate?: StatAggregate;
          label?: string;
          format?: ColumnFormat;
          compare?: 'previous-period';
          sparkline?: { x: string; bucket?: Bucket };
      }
    | { type: 'table'; dataset: string; columns?: string[]; sort?: { column: string; desc?: boolean }; totals?: string[]; pageSize?: number }
    | { type: 'chart'; dataset: string; chart: ReportChart }
    | { type: 'text'; markdown: string }
);

export interface ReportDefinition {
    id: string;
    title: string;
    description?: string;
    category?: string;
    icon?: string;
    requiredPermission?: string;
    parameters: ReportParameter[];
    datasets: ReportDataset[];
    blocks: ReportBlock[];
    origin: 'code' | 'ui';
    /** The definition source that provided the report (`code`, `plugins` or a source id; for a seeded report the source that created it). */
    originSource?: string;
    /** The title of that source (its id when it has none), for readers without `reports:admin`. */
    originTitle?: string;
    /** Where in that source: a file path relative to the base directory, a configuration key, a URL without its query. */
    originDetail?: string;
    version: number;
    createdAt?: string;
    updatedAt?: string;
    updatedBy?: string;
}

// --- Visual query builder (section 4) ---

export interface ReportQueryColumn {
    column: string;
    as?: string;
    aggregate?: 'count' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max';
    bucket?: Bucket;
}

export type ReportQueryOp =
    | '='
    | '!='
    | '<'
    | '<='
    | '>'
    | '>='
    | 'in'
    | 'notIn'
    | 'contains'
    | 'startsWith'
    | 'endsWith'
    | 'isNull'
    | 'isNotNull'
    | 'between'
    | 'inRange';

export const QUERY_OPS: readonly ReportQueryOp[] = ['=', '!=', '<', '<=', '>', '>=', 'in', 'notIn', 'contains', 'startsWith', 'endsWith', 'isNull', 'isNotNull', 'between', 'inRange'];

export interface ReportQueryCondition {
    column: string;
    op: ReportQueryOp;
    /** A literal or `{ param }`; `in`/`notIn`: an array or a multiEnum param; `between`: `[low, high]`; `inRange`: `{ param: 'range' }`. */
    value?: unknown;
}

export interface ReportQueryModel {
    from: { table: string; schema?: string; alias?: string };
    joins?: { table: string; schema?: string; alias: string; type: 'inner' | 'left'; on: { left: string; right: string }[] }[];
    columns: ReportQueryColumn[];
    where?: ReportQueryCondition[];
    orderBy?: { column: string; desc?: boolean }[];
    limit?: number;
}

/** The part of a source's schema the compiler needs (tables and their columns). */
export interface SourceSchema {
    tables: { schema?: string; name: string; columns: { name: string; type?: string }[] }[];
}

// --- Runs (section 5) ---

/** `queued` and `running` are runs handed to a worker (contract section 18); the others are finished runs. */
export type ReportRunStatus = 'completed' | 'failed' | 'partial' | 'queued' | 'running';
export type ReportTrigger = 'manual' | 'schedule' | 'api' | 'export';

export interface ReportChartData {
    kind: ReportChart['kind'];
    /** x values in order; dates as ISO bucket starts. */
    categories: (string | number)[];
    xType: 'category' | 'date' | 'number';
    series: { key: string; label: string; values: (number | null)[]; kind?: 'bar' | 'line'; axis?: 'left' | 'right' }[];
    /** Donut. */
    total?: number;
    truncated?: boolean;
}

export interface ReportDatasetResult {
    columns: ReportColumn[];
    rows: unknown[][];
    rowCount: number;
    truncated: boolean;
    error?: { code: string; message: string };
}

export interface ReportStat {
    value: number | null;
    previous?: number | null;
    change?: number | null;
    sparkline?: number[];
}

export interface ReportRun {
    id: string;
    reportId: string;
    reportVersion: number;
    reportTitle: string;
    /** Resolved (presets turned into `{ from, to }`). */
    params: Record<string, unknown>;
    timeZone: string;
    status: ReportRunStatus;
    startedAt: string;
    duration: number;
    user?: string;
    trigger: ReportTrigger;
    datasets: Record<string, ReportDatasetResult>;
    charts: Record<string, ReportChartData>;
    stats: Record<string, ReportStat>;
    texts: Record<string, string>;
    files: { format: string; name: string; size: number; createdAt: string }[];
    /** Set when a stored run was reopened without its rows (section 6). */
    rowsKept?: boolean;
}

// --- Data providers (section 5a) ---

/** The query a builder model compiles to (`POST /reports/compile`). */
export interface CompiledQuery {
    query: string;
    /** The query language (`sql`, ...). */
    language: string;
    /** Parameter name (without `@`) -> value. */
    parameters: Record<string, unknown>;
}

export interface ReportSourceInfo {
    id: string;
    title: string;
    description?: string;
    /** The query language for the editor: `sql`, `json`, `mongo`, `promql`, `text`, ... */
    language?: string;
    /** SQL sources: `postgres`, `mssql`, `mysql` or `sqlite`. */
    dialect?: string;
    capabilities: {
        query: boolean;
        builder: boolean;
        schema: boolean;
        parameters: boolean;
        /** The parameters a source (a code handler) understands, offered to the report in the builder. */
        params?: ReportParameter[];
    };
}

export interface ReportDataRequest {
    source: string;
    query?: string;
    model?: ReportQueryModel;
    options?: Record<string, unknown>;
    /** Every report parameter (dateRange as `<key>_from`/`<key>_to`) plus the dataset's `params` mappings. */
    parameters: Record<string, unknown>;
    /** The resolved report parameters (dateRange as `{ from, to }`), for providers that prefer them. */
    resolved: Record<string, unknown>;
    maxRows: number;
    /** The time left of the run. */
    timeoutMs: number;
    signal: AbortSignal;
    timeZone: string;
    user?: string;
    caller?: ReportsCaller;
    services: unknown;
    origin: 'reports';
}

export interface ReportDataResult {
    columns?: (string | (Partial<ReportColumn> & { key: string }))[];
    rows: unknown[][] | Record<string, unknown>[];
    truncated?: boolean;
}

/** A pluggable source of datasets. The reports plugin knows no data source itself: it calls providers through this. */
export interface IReportDataProvider {
    /** `^[a-z0-9][a-z0-9._-]{0,63}$`. */
    id: string;
    /** Shown in the Console's source picker. */
    title: string;
    /** The sources this caller may use for writing reports; without a caller: all of them (the plugin's own access). */
    sources(caller?: ReportsCaller): Promise<ReportSourceInfo[]> | ReportSourceInfo[];
    schema?(source: string, caller?: ReportsCaller): Promise<SourceSchema>;
    compile?(source: string, model: ReportQueryModel, params: Record<string, unknown>, options: { lenient: boolean }): CompiledQuery | Promise<CompiledQuery>;
    /** Provider-specific checks of a dataset's query and options; throws a ReportError. */
    validate?(dataset: ReportDataset, caller?: ReportsCaller): void | Promise<void>;
    /** Whether the caller may write reports on this source (`source_forbidden` otherwise). */
    canUse(caller: ReportsCaller, source: string): boolean;
    execute(request: ReportDataRequest): Promise<ReportDataResult>;
}

// --- Data sources and exporters (sections 2, 8) ---

export interface ReportHandlerContext {
    user?: string;
    signal: AbortSignal;
    maxRows: number;
    timeZone: string;
    services?: Record<string, unknown>;
}

export type ReportHandlerResult = unknown[][] | Record<string, unknown>[] | { columns: (string | Partial<ReportColumn>)[]; rows: unknown[][] | Record<string, unknown>[] };

/** What the `code` provider says about a handler (`addDataSource(id, handler, info)`). */
export interface ReportDataSourceMeta {
    title?: string;
    description?: string;
    /** The parameters the handler understands, offered to the report in the builder. */
    params?: ReportParameter[];
}

/** A code data source (`addDataSource`): `(params, context) => rows | { columns, rows }`. */
export type ReportDataSourceHandler = (params: Record<string, unknown>, context: ReportHandlerContext) => ReportHandlerResult | Promise<ReportHandlerResult>;

export interface ReportExportOptions {
    /** csv: one dataset. */
    dataset?: string;
    /** svg: one chart block. */
    block?: string;
    /** csv: `comma` (default) or `semicolon`. */
    separator?: string;
    [key: string]: unknown;
}

export interface IReportExporter {
    format: string;
    title: string;
    contentType: string;
    extension: string;
    /** The content type and extension of one export when they depend on the options (csv: a zip of every dataset). */
    describe?(run: ReportRun, options: ReportExportOptions): { contentType: string; extension: string };
    export(run: ReportRun, definition: ReportDefinition, options: ReportExportOptions): Buffer | Promise<Buffer>;
}

/** How a definition source's reports are kept (contract 2026-12-20, section 4). */
export type ReportDefinitionMode = 'code' | 'seed';

/** A definition as a source returns it; `originDetail` names its file, key or URL (for messages and the API). */
export type ReportDefinitionInput = Omit<ReportDefinition, 'origin' | 'version'> & Partial<Pick<ReportDefinition, 'origin' | 'version'>>;

export interface ReportDefinitionLoadContext {
    signal?: AbortSignal;
    logger: { warn(message: string): void; info?(message: string): void };
    /** The plugin's own directory for state (the url source's last good copy); undefined when the host gave none. */
    stateDir?: string;
}

/** A source of report definitions (contract 2026-12-20): `load` returns the whole set each time and the plugin diffs it. */
export interface IReportDefinitionSource {
    /** `^[a-z0-9][a-z0-9._-]{0,63}$`, unique per server. */
    id: string;
    /** Shown in the Console's origin badge ("From <title>"); default the id. */
    title?: string;
    /** `code` (default): the source owns its reports, read-only. `seed`: new ids are imported once as UI reports. */
    mode?: ReportDefinitionMode;
    /** What kind of source it is (`configuration`, `files`, `directory`, `embedded`, `url`, or `custom`). */
    kind?: string;
    /** Whether a failing load at startup stops the server (default true; false for url sources). */
    failOnError?: boolean;
    load(ctx: ReportDefinitionLoadContext): Promise<Array<ReportDefinitionInput & { originDetail?: string }>>;
    /** An optional change signal; returns the unsubscribe. */
    watch?(onChange: () => void): () => void;
}

export interface ReportDefinitionSourceInfo {
    id: string;
    title: string;
    kind: string;
    mode: ReportDefinitionMode;
    reports: number;
    lastLoadedAt?: string;
    error?: string;
}

export interface ICliReports {
    /** Adds (or replaces) a code report. */
    add(definition: Omit<ReportDefinition, 'origin' | 'version'> & Partial<Pick<ReportDefinition, 'origin' | 'version'>>): void;
    /** Adds a definition source (loaded at startup, or now when the plugin already started). */
    addDefinitionSource(source: IReportDefinitionSource): void;
    addDataSource(id: string, handler: ReportDataSourceHandler, info?: ReportDataSourceMeta): void;
    /** Adds a data provider; one with the same id replaces the earlier (logged). */
    addDataProvider(provider: IReportDataProvider): void;
    addExporter(exporter: IReportExporter): void;
    run(id: string, params: Record<string, unknown>, user?: string): Promise<ReportRun>;
}

// --- Errors (section 11) ---

export type ReportErrorCode =
    | 'not_found'
    | 'invalid_definition'
    | 'invalid_parameter'
    | 'unknown_column'
    | 'source_forbidden'
    | 'parameters_unsupported'
    | 'unknown_source'
    | 'builder_unsupported'
    | 'query_unsupported'
    | 'stale_version'
    | 'code_report'
    | 'source_error'
    | 'not_reloadable'
    | 'id_taken'
    | 'jobs_unavailable'
    | 'format_unavailable'
    | 'timeout'
    | 'dataset_failed'
    | 'run_failed'
    | 'delivery_failed'
    | 'interrupted'
    | 'no_worker'
    | 'schedule_running'
    | 'file_unavailable';

const STATUS: Record<string, number> = {
    not_found: 404,
    invalid_definition: 400,
    invalid_parameter: 400,
    unknown_column: 400,
    source_forbidden: 403,
    parameters_unsupported: 400,
    unknown_source: 400,
    builder_unsupported: 400,
    query_unsupported: 400,
    stale_version: 409,
    code_report: 409,
    source_error: 422,
    not_reloadable: 409,
    id_taken: 409,
    jobs_unavailable: 409,
    format_unavailable: 400,
    timeout: 504,
    interrupted: 500,
    no_worker: 504,
    schedule_running: 409,
    file_unavailable: 500,
    dataset_failed: 500,
    run_failed: 500,
    delivery_failed: 502,
};

/** An error with an HTTP status and a code; `extra` is merged into the JSON body (`path`, `parameter`, `column`). */
export class ReportError extends Error {
    constructor(
        readonly status: number,
        readonly code: ReportErrorCode | string,
        message: string,
        readonly extra: Record<string, unknown> = {},
    ) {
        super(message);
        this.name = 'ReportError';
    }

    /** The error with the status of its code. */
    static of(code: ReportErrorCode, message: string, extra: Record<string, unknown> = {}): ReportError {
        return new ReportError(STATUS[code] ?? 400, code, message, extra);
    }

    /** `{ error, code, ...extra }` as the API answers. */
    toBody(): Record<string, unknown> {
        return { error: this.message, code: this.code, ...this.extra };
    }
}
