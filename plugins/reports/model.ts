/**
 * The model of the reports plugin: definitions, runs, chart data, exporters and the shared service interface.
 * Contract: web-cli/docs/superpowers/specs/2026-12-19-reports-plugin-design.md (sections 2-8, 11).
 */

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

export type ReportDatasetSource =
    | { kind: 'query'; source: string; query: string }
    | { kind: 'builder'; source: string; model: ReportQueryModel }
    | { kind: 'handler'; handler: string };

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

export type ReportRunStatus = 'completed' | 'failed' | 'partial';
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

// --- Data sources and exporters (sections 2, 8) ---

export interface ReportHandlerContext {
    user?: string;
    signal: AbortSignal;
    maxRows: number;
    timeZone: string;
    services?: Record<string, unknown>;
}

export type ReportHandlerResult = unknown[][] | Record<string, unknown>[] | { columns: (string | Partial<ReportColumn>)[]; rows: unknown[][] | Record<string, unknown>[] };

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

export interface ICliReports {
    /** Adds (or replaces) a code report. */
    add(definition: Omit<ReportDefinition, 'origin' | 'version'> & Partial<Pick<ReportDefinition, 'origin' | 'version'>>): void;
    addDataSource(id: string, handler: ReportDataSourceHandler): void;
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
    | 'stale_version'
    | 'code_report'
    | 'id_taken'
    | 'jobs_unavailable'
    | 'format_unavailable'
    | 'timeout'
    | 'dataset_failed';

const STATUS: Record<string, number> = {
    not_found: 404,
    invalid_definition: 400,
    invalid_parameter: 400,
    unknown_column: 400,
    source_forbidden: 403,
    parameters_unsupported: 400,
    stale_version: 409,
    code_report: 409,
    id_taken: 409,
    jobs_unavailable: 409,
    format_unavailable: 400,
    timeout: 504,
    dataset_failed: 500,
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
