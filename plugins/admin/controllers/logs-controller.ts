import { NextFunction, Router, Request, Response } from 'express';
import {
    countLogHistogram,
    normalizeLogLevel,
    QD_LOG_LEVELS,
    QD_LOG_MAX_LIMIT,
    type QdLogLevel,
    type QdLogRecord,
    type QdLogStore,
} from '@qodalis/server-abstractions';
import { LogRingBuffer } from '../services/log-ring-buffer';
import { clampBuckets, parseQueryTime, QueryError, resolveRange } from '../services/query-time';

/**
 * Creates the logs controller router.
 *
 * Routes:
 * - GET / — query log entries with optional filtering
 *   Query params: level (comma-separated), search, service, from, to (ISO 8601), limit, offset
 *   Answers { entries, total, store: "memory", persistent: false, limit, offset, hasMore, services }
 * - GET /histogram — entries per level in equal columns of a time range
 *   Query params: from, to (default the last 24 hours), buckets (1..200, default 24),
 *   and the filters of GET /
 *
 * `store` looks up the log store a plugin published (`logs.store`) at each request. With one, both routes answer from it
 * (`store`: its name, `total` null when it cannot count, limit at most 500, an unknown level is 400, a failing store 502
 * `{ error }`); without one they answer from the buffer.
 */
export function createLogsController(logBuffer: LogRingBuffer, store: () => QdLogStore | undefined = () => undefined): Router {
    const router = Router();

    router.use((req: Request, res: Response, next: NextFunction): void => {
        const logStore = store();
        if (logStore && req.method === 'GET' && (req.path === '/' || req.path === '/histogram')) {
            handleStore(logStore, req, res).catch(next);
            return;
        }
        next();
    });

    router.get('/histogram', (req: Request, res: Response): void => {
        const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
        let range: { from: Date; to: Date };
        try {
            range = resolveRange(req.query.from, req.query.to, 'from', 'to');
        } catch (err) {
            if (!(err instanceof QueryError)) throw err;
            res.status(400).json({ error: err.message });
            return;
        }
        res.json(logBuffer.histogram({
            ...range,
            buckets: clampBuckets(req.query.buckets),
            level: text(req.query.level),
            search: text(req.query.search),
            service: text(req.query.service),
        }));
    });

    router.get('/', (req: Request, res: Response): void => {
        const level = req.query.level as string | undefined;
        const search = req.query.search as string | undefined;
        const service = req.query.service as string | undefined;
        const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
        if (limit !== undefined && isNaN(limit)) {
            res.status(400).json({ error: 'limit must be a valid integer' });
            return;
        }
        const offset = req.query.offset ? parseInt(req.query.offset as string, 10) : undefined;
        if (offset !== undefined && isNaN(offset)) {
            res.status(400).json({ error: 'offset must be a valid integer' });
            return;
        }

        let from: Date | undefined;
        let to: Date | undefined;
        try {
            from = parseQueryTime(req.query.from, 'from');
            to = parseQueryTime(req.query.to, 'to');
        } catch (err) {
            if (!(err instanceof QueryError)) throw err;
            res.status(400).json({ error: err.message });
            return;
        }

        const result = logBuffer.query({ level, search, service, from, to, limit, offset });
        res.json(result);
    });

    return router;
}

/** The levels of `level` (comma-separated), normalized and without repeats; throws {@link QueryError} for an unknown one. */
function parseLevels(level: unknown): QdLogLevel[] {
    const levels: QdLogLevel[] = [];
    if (typeof level !== 'string') return levels;
    for (const name of level.split(',').map((l) => l.trim()).filter(Boolean)) {
        const normalized = normalizeLogLevel(name);
        if (!normalized) throw new QueryError(`Unknown level '${name}': use ${QD_LOG_LEVELS.join(', ')}.`);
        if (!levels.includes(normalized)) levels.push(normalized);
    }
    return levels;
}

/** A query text as given; undefined when absent or blank. */
function optionalText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value : undefined;
}

function unavailable(store: QdLogStore, err: unknown): { error: string } {
    return { error: `The log store (${store.name}) is unavailable: ${err instanceof Error ? err.message : String(err)}` };
}

/** `GET /` and `GET /histogram` answered from a store (the JSON of the .NET server). */
async function handleStore(store: QdLogStore, req: Request, res: Response): Promise<void> {
    const filter = (() => {
        try {
            return { levels: parseLevels(req.query.level), search: optionalText(req.query.search), service: optionalText(req.query.service) };
        } catch (err) {
            if (!(err instanceof QueryError)) throw err;
            res.status(400).json({ error: err.message });
            return undefined;
        }
    })();
    if (!filter) return;

    if (req.path === '/histogram') {
        let range: { from: Date; to: Date };
        try {
            range = resolveRange(req.query.from, req.query.to, 'from', 'to');
        } catch (err) {
            if (!(err instanceof QueryError)) throw err;
            res.status(400).json({ error: err.message });
            return;
        }
        const buckets = clampBuckets(req.query.buckets);
        const options = { ...filter, ...range, buckets };
        let counts;
        try {
            counts = await (store.histogram ? store.histogram(options) : countLogHistogram(store, options));
        } catch (err) {
            res.status(502).json(unavailable(store, err));
            return;
        }
        const bucketMs = (range.to.getTime() - range.from.getTime()) / buckets;
        const totals = { DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 };
        for (const column of counts.buckets) for (const level of QD_LOG_LEVELS) totals[level] += column[level];
        res.json({
            from: range.from.toISOString(),
            to: range.to.toISOString(),
            bucketMs,
            buckets: counts.buckets.map((column, i) => ({ start: new Date(range.from.getTime() + Math.round(i * bucketMs)).toISOString(), ...column })),
            totals,
            store: store.name,
        });
        return;
    }

    const parse = (value: unknown, name: string): number | undefined => {
        if (!value) return undefined;
        const n = parseInt(value as string, 10);
        if (isNaN(n)) throw new QueryError(`${name} must be a valid integer`);
        return n;
    };
    let limit: number | undefined;
    let offset: number | undefined;
    let from: Date | undefined;
    let to: Date | undefined;
    try {
        limit = parse(req.query.limit, 'limit');
        offset = parse(req.query.offset, 'offset');
        from = parseQueryTime(req.query.from, 'from');
        to = parseQueryTime(req.query.to, 'to');
    } catch (err) {
        if (!(err instanceof QueryError)) throw err;
        res.status(400).json({ error: err.message });
        return;
    }
    const options = {
        ...filter,
        from,
        to,
        limit: Math.min(limit !== undefined && limit > 0 ? limit : 100, QD_LOG_MAX_LIMIT),
        offset: Math.max(offset ?? 0, 0),
    };
    let page;
    let services: string[];
    try {
        page = await store.query(options);
        services = await store.services();
    } catch (err) {
        res.status(502).json(unavailable(store, err));
        return;
    }
    res.json({
        entries: page.entries.map(entryJson),
        total: page.total,
        limit: options.limit,
        offset: options.offset,
        hasMore: page.hasMore,
        store: store.name,
        persistent: store.persistent,
        services,
    });
}

/** One entry as the .NET server answers it (`service` and `exception` null when absent; `copy` and `instanceId` only when set). */
function entryJson(e: QdLogRecord): Record<string, unknown> {
    const entry: Record<string, unknown> = {
        timestamp: e.timestamp,
        level: e.level,
        message: e.message,
        source: e.source,
        service: e.service ?? null,
        exception: e.exception ?? null,
    };
    if (e.copy != null) entry.copy = e.copy;
    if (e.instanceId != null) entry.instanceId = e.instanceId;
    return entry;
}
