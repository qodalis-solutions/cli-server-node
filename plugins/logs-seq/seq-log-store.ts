import {
    QD_LOG_LEVELS,
    QD_LOG_MAX_LIMIT,
    addLogCount,
    emptyLogCounts,
    normalizeLogLevel,
    type QdLogFilter,
    type QdLogHistogram,
    type QdLogHistogramOptions,
    type QdLogLevel,
    type QdLogPage,
    type QdLogQueryOptions,
    type QdLogRecord,
    type QdLogStore,
} from '@qodalis/server-abstractions';
import type { ResolvedSeqLogsOptions } from './options';
import { describe } from './seq-log-shipper';

/** How far back offset paging reaches. */
export const SEQ_MAX_DEPTH = 10_000;

const SERVICES_CACHE_MS = 60_000;

/** The parts of the options the store reads. */
export type SeqLogStoreOptions = Pick<ResolvedSeqLogsOptions, 'serverUrl' | 'apiKey' | 'requestTimeoutMs' | 'fetch'>;

/** A time as Seq writes it: ISO 8601 UTC with seven fraction digits (100 ns ticks). */
export function seqTime(date: Date): string {
    return date.toISOString().replace(/\.(\d{3})Z$/, '.$10000Z');
}

/** A Seq string literal: single quotes, doubled inside. */
export function seqLiteral(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

/** The Seq levels of a Console level (Seq also accepts the short and lower-case names writers send). */
function seqLevels(level: QdLogLevel): string[] {
    switch (level) {
        case 'DEBUG':
            return ['Verbose', 'Debug', 'Trace', 'verbose', 'debug', 'trace'];
        case 'INFO':
            return ['Information', 'Info', 'information', 'info'];
        case 'WARN':
            return ['Warning', 'Warn', 'warning', 'warn'];
        default:
            return ['Error', 'Fatal', 'Critical', 'error', 'fatal', 'critical'];
    }
}

/** The Seq filter expression for the filters; undefined when nothing is filtered. */
export function seqFilter(options: QdLogFilter): string | undefined {
    const clauses: string[] = [];
    const levels = [...new Set(options.levels.map(normalizeLogLevel).filter((l): l is QdLogLevel => !!l))];
    if (levels.length > 0 && levels.length < QD_LOG_LEVELS.length) {
        clauses.push(`@Level in [${levels.flatMap(seqLevels).map(seqLiteral).join(', ')}]`);
    }
    if (options.search) {
        const text = seqLiteral(options.search);
        clauses.push(`(Contains(@Message, ${text}) ci or Contains(SourceContext, ${text}) ci)`);
    }
    if (options.service) clauses.push(`Service = ${seqLiteral(options.service)}`);
    return clauses.length === 0 ? undefined : clauses.join(' and ');
}

/** The Seq query counting the filters per level and column of `[from, to)` cut into `buckets`. */
export function seqHistogramQuery(options: QdLogHistogramOptions): string {
    const since = seqTime(options.from);
    // @Timestamp and DateTime() are in 100-nanosecond ticks
    const width = ((options.to.getTime() - options.from.getTime()) / options.buckets * 10_000).toFixed(3).replace(/\.?0+$/, '');
    const filter = seqFilter(options);
    const where = filter ? ` where ${filter}` : '';
    // Seq has no floor(): the column is (elapsed - elapsed % width) / width, elapsed >= 0 inside the range
    const elapsed = `(@Timestamp - DateTime('${since}'))`;
    return `select count(*) as count from stream${where} group by @Level, (${elapsed} - ${elapsed} % ${width}) / ${width} limit 10000`;
}

type SeqEvent = {
    Timestamp: string;
    Level?: string;
    RenderedMessage?: unknown;
    Exception?: unknown;
    Properties?: Array<{ Name: string; Value?: unknown }>;
};

/**
 * The Console's log history from Seq (`/api/events`): every service that writes there, across restarts. Seq does not count matches, so a page
 * reports `hasMore` instead of a total, and paging stops {@link SEQ_MAX_DEPTH} entries back (narrow the filters or the time range to look further).
 * A request that fails rejects with the reason (Seq's own `Error` text when it sent one).
 */
export class SeqLogStore implements QdLogStore {
    readonly name = 'seq';
    readonly persistent = true;
    private services_?: { at: number; services: string[] };

    constructor(private readonly options: SeqLogStoreOptions, private readonly serviceName: string) {}

    async query(options: QdLogQueryOptions): Promise<QdLogPage> {
        const limit = Math.min(Math.max(options.limit, 1), QD_LOG_MAX_LIMIT);
        const offset = Math.max(options.offset, 0);
        if (offset >= SEQ_MAX_DEPTH) return { entries: [], total: null, hasMore: false };
        const count = Math.min(offset + limit + 1, SEQ_MAX_DEPTH + 1);

        const query = [`count=${count}`, 'render=true'];
        const filter = seqFilter(options);
        if (filter) query.push(`filter=${encodeURIComponent(filter)}`);
        if (options.from) query.push(`fromDateUtc=${encodeURIComponent(seqTime(options.from))}`);
        if (options.to) query.push(`toDateUtc=${encodeURIComponent(seqTime(options.to))}`);

        const events = (await this.get(`api/events?${query.join('&')}`)) as SeqEvent[];
        if (!Array.isArray(events)) throw new Error('Seq answered an unexpected body');
        return {
            entries: events.slice(offset, offset + limit).map(toRecord),
            total: null,
            hasMore: events.length > offset + limit && offset + limit < SEQ_MAX_DEPTH,
        };
    }

    async services(): Promise<string[]> {
        if (this.services_ && Date.now() - this.services_.at < SERVICES_CACHE_MS) return this.services_.services;
        let services: string[];
        try {
            const q = encodeURIComponent('select distinct(Service) as service from stream');
            const body = (await this.get(`api/data?q=${q}`)) as { Rows: unknown[][] };
            const found = body.Rows.map((row) => row[0]).filter((v): v is string => typeof v === 'string');
            services = [...new Set([...found, this.serviceName])].sort((a, b) => (a.toUpperCase() < b.toUpperCase() ? -1 : a.toUpperCase() > b.toUpperCase() ? 1 : 0));
        } catch {
            // The list only fills the Console's service filter: without Seq's answer, offer this service
            return [this.serviceName];
        }
        this.services_ = { at: Date.now(), services };
        return services;
    }

    /** Asks Seq to count (`/api/data`: `select count(*) ... group by @Level, <column of @Timestamp>` over the range), so the counts come back without reading the events. */
    async histogram(options: QdLogHistogramOptions): Promise<QdLogHistogram> {
        const buckets = Array.from({ length: options.buckets }, emptyLogCounts);
        const query = [
            `q=${encodeURIComponent(seqHistogramQuery(options))}`,
            `rangeStartUtc=${encodeURIComponent(seqTime(options.from))}`,
            `rangeEndUtc=${encodeURIComponent(seqTime(options.to))}`,
        ].join('&');
        const root = (await this.get(`api/data?${query}`)) as { Error?: unknown; Columns?: unknown; Rows?: unknown };
        if (typeof root.Error === 'string') throw new Error(`Seq could not count the logs: ${root.Error}`);
        if (!Array.isArray(root.Rows)) return { buckets };

        const countColumn = Array.isArray(root.Columns) ? root.Columns.findIndex((c) => typeof c === 'string' && c.toLowerCase() === 'count') : -1;
        for (const row of root.Rows as unknown[][]) {
            if (!Array.isArray(row) || row.length === 0) continue;
            const countIndex = countColumn >= 0 && countColumn < row.length ? countColumn : row.length - 1;
            const count = row[countIndex];
            if (typeof count !== 'number' || !Number.isInteger(count)) continue;
            let level: string | undefined;
            let bucket: number | undefined;
            row.forEach((cell, i) => {
                if (i === countIndex) return;
                if (typeof cell === 'string') level = cell;
                else if (typeof cell === 'number') bucket = cell;
            });
            // An integer in exact arithmetic; rounding absorbs floating-point error
            if (bucket !== undefined) {
                const index = Math.round(bucket);
                if (index >= 0 && index < buckets.length) addLogCount(buckets[index], level, count);
            }
        }
        return { buckets };
    }

    /** GETs a path of Seq and returns its JSON; Seq's error answers and network failures reject with a readable reason. */
    private async get(path: string): Promise<unknown> {
        const headers: Record<string, string> = {};
        if (this.options.apiKey) headers['X-Seq-ApiKey'] = this.options.apiKey;
        let response: Response;
        try {
            response = await this.options.fetch(`${this.options.serverUrl}/${path}`, { headers, signal: AbortSignal.timeout(this.options.requestTimeoutMs) });
        } catch (err) {
            throw new Error(describe(err));
        }
        const text = await response.text();
        if (!response.ok) {
            let detail = '';
            try {
                const error = JSON.parse(text)?.Error;
                if (typeof error === 'string') detail = `: ${error}`;
            } catch {
                // Not Seq's JSON error: the status says enough
            }
            throw new Error(`Seq answered ${response.status} ${response.statusText}${detail}`);
        }
        try {
            return JSON.parse(text);
        } catch (err) {
            throw new Error(`Seq answered an unexpected body: ${(err as Error).message}`);
        }
    }
}

/** An event of Seq as the Console's entry. */
function toRecord(e: SeqEvent): QdLogRecord {
    const property = (name: string): string | undefined => {
        const found = e.Properties?.find((p) => p.Name === name && 'Value' in p);
        if (!found) return undefined;
        const value = found.Value;
        return typeof value === 'string' ? value : value === null || value === undefined ? '' : JSON.stringify(value);
    };
    return {
        timestamp: new Date(e.Timestamp).toISOString(),
        level: normalizeLogLevel(e.Level) ?? 'INFO',
        message: typeof e.RenderedMessage === 'string' ? e.RenderedMessage : '',
        source: property('SourceContext') ?? '',
        service: property('Service') ?? null,
        exception: typeof e.Exception === 'string' ? e.Exception : null,
    };
}
