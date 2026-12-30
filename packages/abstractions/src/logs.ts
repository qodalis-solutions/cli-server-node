/**
 * The log store: where the Console's Logs page (`GET /api/v1/qd/logs`) and `admin logs` read their history from.
 * The admin plugin keeps the latest entries of this process in memory; a plugin (`logs-seq`) that publishes a store
 * as the plugin service {@link LOGS_STORE_SERVICE} replaces it with a persistent one.
 */

/** The plugin service a log store is published under. */
export const LOGS_STORE_SERVICE = 'logs.store';

/** The levels of a log entry, lowest first. */
export const QD_LOG_LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR'] as const;

/** A level of a log entry. */
export type QdLogLevel = (typeof QD_LOG_LEVELS)[number];

/** The most entries a page of a store holds. */
export const QD_LOG_MAX_LIMIT = 500;

/** The level for a name such as `Information`, `warn` or `Fatal`; undefined when unknown. */
export function normalizeLogLevel(level: string | undefined | null): QdLogLevel | undefined {
    switch (level?.trim().toUpperCase()) {
        case 'DEBUG':
        case 'TRACE':
        case 'VERBOSE':
            return 'DEBUG';
        case 'INFO':
        case 'INFORMATION':
            return 'INFO';
        case 'WARN':
        case 'WARNING':
            return 'WARN';
        case 'ERROR':
        case 'CRITICAL':
        case 'FATAL':
            return 'ERROR';
        default:
            return undefined;
    }
}

/** One entry of a log store, as the Console shows it. */
export interface QdLogRecord {
    /** When it was written (ISO 8601, UTC). */
    timestamp: string;
    level: QdLogLevel;
    message: string;
    /** Where it came from: `console`, `node`, a logger's name. */
    source: string;
    /** The service that wrote it (`ratebell-api`); absent when the store holds only this process's entries. */
    service?: string | null;
    /** The exception (stack) when one was logged. */
    exception?: string | null;
    /** The name of the copy that wrote it, for a line forwarded from another copy of the server; absent for this copy's own. */
    copy?: string;
    /** That copy's instance id. */
    instanceId?: string;
}

/** The filters of a query; unset ones match everything. */
export interface QdLogFilter {
    /** The levels to return (`DEBUG`, `INFO`, `WARN`, `ERROR`); empty for all. */
    levels: string[];
    /** Text the message or the source contains, ignoring case. */
    search?: string;
    /** The service that wrote the entries, exactly. */
    service?: string;
}

/** What {@link QdLogStore.query} takes. */
export interface QdLogQueryOptions extends QdLogFilter {
    /** Entries written at or after this time. */
    from?: Date;
    /** Entries written before this time. */
    to?: Date;
    /** How many entries to return, 1 to {@link QD_LOG_MAX_LIMIT}. */
    limit: number;
    /** How many of the newest matching entries to skip. */
    offset: number;
}

/** A page of entries, newest first. */
export interface QdLogPage {
    entries: QdLogRecord[];
    /** How many entries match, or null when the store cannot count them (see `hasMore`). */
    total: number | null;
    /** Whether older matching entries follow this page. */
    hasMore: boolean;
}

/** What {@link QdLogStore.histogram} counts: the filters over `buckets` equal columns of `[from, to)`. */
export interface QdLogHistogramOptions extends QdLogFilter {
    from: Date;
    to: Date;
    /** The number of columns (1..200). */
    buckets: number;
}

/** Entries per level. */
export type QdLogLevelCounts = Record<QdLogLevel, number>;

/** The counts of each column of a histogram, oldest first. */
export interface QdLogHistogram {
    buckets: QdLogLevelCounts[];
}

/** A source of the log history. */
export interface QdLogStore {
    /** A short name for the Console: `memory`, `seq`. */
    readonly name: string;
    /** Whether entries outlive the process. */
    readonly persistent: boolean;
    /** Entries newest first, filtered by `options`. Rejects when the store cannot be reached. */
    query(options: QdLogQueryOptions): Promise<QdLogPage>;
    /** The services whose entries the store holds; empty when it holds only this process's. */
    services(): Promise<string[]>;
    /** Counts per level and column; without it the admin plugin counts by paging through `query` ({@link countLogHistogram}). */
    histogram?(options: QdLogHistogramOptions): Promise<QdLogHistogram>;
}

/** An empty set of counts. */
export function emptyLogCounts(): QdLogLevelCounts {
    return { DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 };
}

/** The width in milliseconds of a column of `[from, to)` cut into `buckets`. */
export function logBucketMs(from: Date, to: Date, buckets: number): number {
    return (to.getTime() - from.getTime()) / buckets;
}

/** The column of `time` in `[from, to)` cut into `buckets`, or -1 outside the range. */
export function logBucketIndex(time: number, from: Date, to: Date, buckets: number): number {
    if (!(time >= from.getTime() && time < to.getTime())) return -1;
    return Math.min(buckets - 1, Math.floor((time - from.getTime()) / logBucketMs(from, to, buckets)));
}

/** Adds `count` entries of `level` (a level not known counts as `INFO`) to the counts. */
export function addLogCount(counts: QdLogLevelCounts, level: string | undefined | null, count = 1): void {
    counts[normalizeLogLevel(level) ?? 'INFO'] += count;
}

/**
 * Counts the entries matching `options` by paging through `store.query` (what a store without `histogram` gets):
 * pages of the most entries, newest first, until a page is empty or has no more.
 */
export async function countLogHistogram(store: QdLogStore, options: QdLogHistogramOptions): Promise<QdLogHistogram> {
    const buckets = Array.from({ length: options.buckets }, emptyLogCounts);
    let offset = 0;
    for (;;) {
        const page = await store.query({
            levels: options.levels,
            search: options.search,
            service: options.service,
            from: options.from,
            to: options.to,
            limit: QD_LOG_MAX_LIMIT,
            offset,
        });
        for (const entry of page.entries) {
            const index = logBucketIndex(new Date(entry.timestamp).getTime(), options.from, options.to, options.buckets);
            if (index >= 0) addLogCount(buckets[index], entry.level);
        }
        offset += page.entries.length;
        if (page.entries.length === 0 || !page.hasMore || (page.total !== null && offset >= page.total)) break;
    }
    return { buckets };
}

/**
 * Matches a secret written after a `password`/`secret`/`token` label
 * (`password: x`, `token=x`, `password for user "root": x`).
 */
const SECRET_PATTERN = /\b((?:password|passwd|secret|token)\b(?:\s+for\s+user\s+"[^"]*")?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi;

/** Replaces values that look like secrets (see {@link SECRET_PATTERN}) with `[REDACTED]`. */
export function redactSecrets(message: string): string {
    return message.replace(SECRET_PATTERN, '$1[REDACTED]');
}
