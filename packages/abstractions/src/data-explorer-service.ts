import {
    DataExplorerCaller,
    DataExplorerDialect,
    DataExplorerLanguage,
    DataExplorerResult,
    DataExplorerSchemaResult,
} from './data-explorer-types';

/** The name the data explorer service is shared under (`context.services.get('data-explorer')`). */
export const DATA_EXPLORER_SERVICE = 'data-explorer';

/** A data explorer source as plugins see it. */
export interface CliDataExplorerSource {
    /** Source name, as `execute` and `schema` take it. */
    name: string;
    language: DataExplorerLanguage;
    /** The SQL dialect, when the source's plugin says it. */
    dialect?: DataExplorerDialect;
    /** The source only reads. Always true for what this service runs: it never writes, whatever the source's own setting. */
    readOnly: boolean;
    description: string;
}

/** A query run through {@link ICliDataExplorerService.execute}. */
export interface CliDataExplorerRequest {
    /** The source's name. */
    source: string;
    /** The query (SQL sources: `@name` marks a parameter, see `bindNamedParameters`). */
    query: string;
    /** Parameter values by name. */
    parameters?: Record<string, unknown>;
    /** At most this many rows. Can only lower the source's own cap. */
    maxRows?: number;
    /** Gives up after this long (aborts through the signal). Can only lower the source's own timeout. */
    timeoutMs?: number;
    /** Aborts the query. */
    signal?: AbortSignal;
    /** Who asks (permissions, rate limit, audit); absent for trusted code. */
    caller?: DataExplorerCaller;
    /** Who runs it, for the audit entry's metadata (e.g. `reports`). */
    origin?: string;
}

/**
 * What the server shares with plugins as the `data-explorer` service: the data explorer's sources and a read-only
 * `execute` that goes through the same executor as the HTTP API (permissions, rate limit, read-only check, allowed
 * objects, masking, row cap and audit). Available to every plugin whatever its load order: the service exists from the
 * start and reads the sources when called, so sources added later (the `SOURCE` phase) are seen.
 */
export interface ICliDataExplorerService {
    /** The sources now registered (every one, whatever the caller: see {@link canQuery}). */
    sources(): CliDataExplorerSource[];
    /**
     * The source's schema as its callers see it (allowed objects, without dropped columns).
     * @throws When the source is unknown or has no schema support.
     */
    schema(name: string): Promise<DataExplorerSchemaResult>;
    /**
     * Runs a query, read-only. Never throws for a failed or refused query: the result says it
     * (`success`, `error`, `errorCode`: `forbidden`, `read_only`, `missing_parameter`, ...).
     */
    execute(request: CliDataExplorerRequest): Promise<DataExplorerResult>;
    /** Whether the caller may query the source: the check the API makes (`data:query` and the source's `requiredPermissions`). */
    canQuery(caller: DataExplorerCaller, source: string): boolean;
}
