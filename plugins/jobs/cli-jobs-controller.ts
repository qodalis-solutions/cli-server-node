import { Request, Router } from 'express';
import { CliJobScheduler, JobError, jobHasTags } from './cli-job-scheduler';
import { ICliJobStorageProvider, JobExecution, JobExecutionStatus, pageOf, readPaging, sendPagingError } from '@qodalis/cli-server-abstractions';
import { isJobStateFilter, JobStateFilter, jobMatchesSearch, matchesJobState, resolveFilteredJobIds } from './job-filters';
import { buildJobStats, collectRuns, resolveStatsRange, StatsRange } from './cli-jobs-stats';

/**
 * Creates the jobs REST controller router.
 *
 * Routes (relative to mount point):
 * - GET    /            - list the jobs (?tag=a&tag=b: those with every tag)
 * - GET    /executions  - executions across jobs (?job=a,b&search=&group=&tag=&status=&since=&limit=&offset=; status is a job state or a run status)
 * - GET    /stats       - run statistics for charts (?since=&until=&buckets=&job=&search=&status=&group=&tag=)
 * - GET    /:id         - single job details
 * - POST   /:id/trigger - trigger a run ({ message, queued })
 * - POST   /:id/pause   - pause scheduled execution
 * - POST   /:id/resume  - resume a paused job
 * - POST   /:id/stop    - stop job and cancel if running
 * - POST   /:id/cancel  - cancel every running run (and a queued one)
 * - PUT    /:id         - update job options (incl. maxConcurrentRuns)
 * - GET    /:id/history - paginated execution history
 * - GET    /:id/history/:execId - single execution with full logs
 * - DELETE /:id/history/:execId - delete one finished run and its logs
 * - DELETE /:id/history - delete every finished run (?status= for only those with that status)
 *
 * @param scheduler - The job scheduler managing registrations and execution.
 * @param storage - Storage provider for execution history lookups.
 * @returns An Express router.
 */
export function createCliJobsController(
    scheduler: CliJobScheduler,
    storage: ICliJobStorageProvider,
): Router {
    const router = Router();

    router.get('/', (req, res) => {
        const tags = queryTags(req.query.tag);
        let paging;
        try {
            paging = readPaging(req.query);
        } catch (err) {
            if (sendPagingError(err, res)) return;
            throw err;
        }
        if (!paging) {
            res.json(scheduler.getAll().filter((j) => jobHasTags(j, tags)));
            return;
        }
        // Paged: the same filters as the executions (`q` or `search`, `status` as a job state, `tag`, `group`); by name
        const rawStatus = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
        if (rawStatus !== undefined && !isJobStateFilter(rawStatus)) {
            return res.status(400).json({ error: 'status must be one of: all, active, running, paused, stopped, failing', code: 'INVALID_QUERY' });
        }
        const q = typeof req.query.q === 'string' && req.query.q ? req.query.q : typeof req.query.search === 'string' ? req.query.search : undefined;
        const group = typeof req.query.group === 'string' && req.query.group.trim() ? req.query.group.trim() : undefined;
        const ids = resolveFilteredJobIds(scheduler.getAll(), { jobIds: [], search: q, state: rawStatus?.toLowerCase() as JobStateFilter | undefined, group, tags });
        const set = ids ? new Set(ids) : undefined;
        const found = scheduler
            .getAll()
            .filter((j) => !set || set.has(j.id))
            .sort((a, b) => ((a.name ?? a.id).toLowerCase() < (b.name ?? b.id).toLowerCase() ? -1 : (a.name ?? a.id).toLowerCase() > (b.name ?? b.id).toLowerCase() ? 1 : 0));
        res.json(pageOf(found, paging));
    });

    // Counts for the jobs page's pickers: each facet takes the list's filters except the one it counts. Before /:id
    router.get('/facets', (req, res) => {
        const rawStatus = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
        if (rawStatus !== undefined && !isJobStateFilter(rawStatus)) {
            return res.status(400).json({ error: 'status must be one of: all, active, running, paused, stopped, failing', code: 'INVALID_QUERY' });
        }
        const state = rawStatus?.toLowerCase() as JobStateFilter | undefined;
        const q = typeof req.query.q === 'string' && req.query.q ? req.query.q : typeof req.query.search === 'string' ? req.query.search : undefined;
        const group = typeof req.query.group === 'string' && req.query.group.trim() ? req.query.group.trim().toLowerCase() : undefined;
        const tags = queryTags(req.query.tag);
        const jobs = scheduler.getAll();
        const pick = (use: { state?: boolean; group?: boolean; tags?: boolean }) =>
            jobs.filter(
                (j) =>
                    (!q || jobMatchesSearch(j, q)) &&
                    (!use.state || !state || matchesJobState(j, state)) &&
                    (!use.group || !group || (j.group !== undefined && j.group.toLowerCase() === group)) &&
                    (!use.tags || jobHasTags(j, tags)),
            );
        const tally = (names: Array<string | undefined>): Array<[string, number]> => {
            const seen = new Map<string, { name: string; count: number }>();
            for (const n of names) {
                if (!n) continue;
                const k = n.toLowerCase();
                const e = seen.get(k) ?? { name: n, count: 0 };
                e.count++;
                seen.set(k, e);
            }
            return [...seen.values()].sort((x, y) => x.name.toLowerCase().localeCompare(y.name.toLowerCase())).map((e) => [e.name, e.count]);
        };
        const forStatus = pick({ group: true, tags: true });
        res.json({
            total: pick({ state: true, group: true, tags: true }).length,
            byStatus: Object.fromEntries((['active', 'running', 'paused', 'stopped', 'failing'] as const).map((st) => [st, forStatus.filter((j) => matchesJobState(j, st)).length])),
            tags: tally(pick({ state: true, group: true }).flatMap((j) => j.tags ?? [])).map(([tag, count]) => ({ tag, count })),
            groups: tally(pick({ state: true, tags: true }).map((j) => j.group)).map(([g, count]) => ({ group: g, count })),
        });
    });

    // Before /:id, which would take "executions" for a job id
    router.get('/executions', async (req, res) => {
        // `status` is a job state (active, paused, stopped, failing) or a run status (completed, failed, ...)
        const rawStatus = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
        // `jobState` is always the job's state (so `running` is unambiguous); with it `status` is only a run status
        const rawJobState = typeof req.query.jobState === 'string' && req.query.jobState ? req.query.jobState : undefined;
        if (rawJobState !== undefined && !isJobStateFilter(rawJobState)) {
            return res.status(400).json({ error: 'jobState must be one of: all, active, running, paused, stopped, failing', code: 'INVALID_QUERY', field: 'jobState' });
        }
        const stateFilter = rawJobState !== undefined
            ? (rawJobState.toLowerCase() as JobStateFilter)
            : rawStatus !== undefined && rawStatus.toLowerCase() !== 'running' && isJobStateFilter(rawStatus)
              ? (rawStatus.toLowerCase() as JobStateFilter)
              : undefined;
        // `q` is the same text filter as `search` (the job's id, name, description, group or a tag)
        const query = typeof req.query.q === 'string' && req.query.q && req.query.search === undefined ? { ...req.query, search: req.query.q } : req.query;
        const jobIds = resolveJobIds(scheduler, query, stateFilter);

        const time = (name: 'since' | 'until'): Date | undefined => {
            const raw = req.query[name];
            if (typeof raw !== 'string' || !raw) return undefined;
            const date = new Date(raw);
            if (Number.isNaN(date.getTime())) throw new BadQuery(`${name} must be an ISO 8601 date`);
            return date;
        };
        let since: Date | undefined;
        let until: Date | undefined;
        let paging: ReturnType<typeof readPaging>;
        try {
            since = time('since');
            until = time('until');
            paging = readPaging(req.query);
        } catch (err) {
            if (err instanceof BadQuery) return res.status(400).json({ error: err.message, code: 'INVALID_QUERY' });
            if (sendPagingError(err, res)) return;
            throw err;
        }
        const parsedLimit = parseInt(req.query.limit as string, 10);
        // Paged: `page`/`size`; otherwise the older `limit`/`offset`
        const limit = paging ? paging.size : Math.min(Math.max(Number.isNaN(parsedLimit) ? 20 : parsedLimit, 1), 100);
        const offset = paging ? paging.skip : Math.max(parseInt(req.query.offset as string, 10) || 0, 0);
        // `runStatus` (repeatable or comma-separated) are run statuses; `status` is a job state, or (as before) a run status
        const runStatuses: string[] = queryList(req.query.runStatus).flatMap((v) => v.split(',')).map((v) => v.trim().toLowerCase()).filter(Boolean);
        const unknown = runStatuses.find((s) => !(EXECUTION_STATUSES as string[]).includes(s));
        if (unknown) return res.status(400).json({ error: `runStatus must be one of: ${EXECUTION_STATUSES.join(', ')}`, code: 'INVALID_QUERY', field: 'runStatus' });
        // A job-state word in `status` selects jobs only without `jobState`; with it, `status` is a run status
        const status = rawJobState !== undefined ? (EXECUTION_STATUSES as string[]).includes((rawStatus ?? '').toLowerCase()) ? rawStatus : undefined : stateFilter ? undefined : rawStatus;
        const statuses = runStatuses.length ? runStatuses : undefined;

        try {
            // A group (or a job filter) matching no job lists nothing, not every job
            const result = jobIds && jobIds.length === 0
                ? { items: [], total: 0 }
                : await scheduler.queryExecutions({ jobIds, status, statuses, since, until, limit, offset });
            if (!paging) {
                res.json({ items: result.items.map(toListItem), total: result.total, limit, offset });
                return;
            }
            // `byStatus`: the runs per run status with every filter except `runStatus` (and a run status given as `status`)
            const byStatus: Record<string, number> = {};
            for (const s of EXECUTION_STATUSES) {
                byStatus[s] = jobIds && jobIds.length === 0 ? 0 : (await scheduler.queryExecutions({ jobIds, status: undefined, statuses: [s], since, until, limit: 1, offset: 0 })).total;
            }
            res.json({ items: result.items.map(toListItem), total: result.total, byStatus });
        } catch (err) {
            handleError(res, err);
        }
    });

    // Before /:id, which would take "stats" for a job id
    router.get('/stats', async (req, res) => {
        let range: StatsRange;
        try {
            range = resolveStatsRange(req.query.since, req.query.until, req.query.buckets);
        } catch (err) {
            return res.status(400).json({ error: (err as Error).message, code: 'INVALID_QUERY' });
        }
        const rawStatus = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
        if (rawStatus !== undefined && !isJobStateFilter(rawStatus)) {
            return res.status(400).json({ error: 'status must be one of: all, active, running, paused, stopped, failing', code: 'INVALID_QUERY' });
        }
        const jobIds = resolveJobIds(scheduler, req.query, rawStatus?.toLowerCase() as JobStateFilter | undefined);
        try {
            // A group (or a job filter) matching no job gives empty stats, not every job
            const runs = jobIds && jobIds.length === 0
                ? []
                : await collectRuns((query) => scheduler.queryExecutions(query), jobIds, range);
            res.json(buildJobStats(runs, range));
        } catch (err) {
            handleError(res, err);
        }
    });

    router.get('/:id', (req, res) => {
        const job = scheduler.get(req.params.id);
        if (!job) {
            return res.status(404).json({ error: 'Job not found', code: 'JOB_NOT_FOUND' });
        }
        res.json(job);
    });

    router.post('/:id/trigger', async (req, res) => {
        try {
            const params = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as { params?: unknown }).params : undefined;
            if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) throw new JobError('params must be an object', 'invalid_input', 400, 'params');
            const result = await scheduler.triggerAsync(req.params.id, params === undefined ? {} : { params: params as Record<string, unknown> });
            await scheduler.publishEvent('job:triggered', { jobId: req.params.id, ...actorOf(req) });
            // Queued: accepted, the run starts when a slot frees
            res.json(result.queued ? { ok: true, message: 'Job queued', queued: true } : { ok: true, message: 'Job triggered', queued: false });
        } catch (err) {
            handleError(res, err);
        }
    });

    router.post('/:id/pause', async (req, res) => {
        try {
            await scheduler.pauseAsync(req.params.id);
            res.json({ ok: true });
        } catch (err) {
            handleError(res, err);
        }
    });

    router.post('/:id/resume', async (req, res) => {
        try {
            await scheduler.resumeAsync(req.params.id);
            res.json({ ok: true });
        } catch (err) {
            handleError(res, err);
        }
    });

    router.post('/:id/stop', async (req, res) => {
        try {
            await scheduler.stopJobAsync(req.params.id);
            res.json({ ok: true });
        } catch (err) {
            handleError(res, err);
        }
    });

    router.post('/:id/cancel', async (req, res) => {
        try {
            await scheduler.cancelCurrentAsync(req.params.id);
            res.json({ ok: true });
        } catch (err) {
            handleError(res, err);
        }
    });

    router.put('/:id', async (req, res) => {
        try {
            const { description, group, tags, schedule, timeZone, interval, maxRetries, retryDelay, retryStrategy, timeout, overlapPolicy, maxConcurrentRuns } = req.body ?? {};
            await scheduler.updateOptionsAsync(req.params.id, {
                description,
                group,
                tags,
                schedule,
                timeZone,
                interval,
                maxRetries,
                retryDelay,
                retryStrategy,
                timeout,
                overlapPolicy,
                maxConcurrentRuns,
            });
            await scheduler.publishEvent('job:updated', { jobId: req.params.id, ...actorOf(req) });
            const updated = scheduler.get(req.params.id);
            res.json(updated);
        } catch (err) {
            handleError(res, err);
        }
    });

    router.get('/:id/history', async (req, res) => {
        const reg = scheduler.getRegistration(req.params.id);
        if (!reg) {
            return res.status(404).json({ error: 'Job not found', code: 'JOB_NOT_FOUND' });
        }

        const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 20, 1), 100);
        const offset = Math.max(parseInt(req.query.offset as string, 10) || 0, 0);
        const status = req.query.status as JobExecutionStatus | undefined;

        const result = await storage.getExecutions(req.params.id, { limit, offset, status });

        // Strip logs from list view, add logCount
        const items = result.items.map(toListItem);

        res.json({
            items,
            total: result.total,
            limit,
            offset,
        });
    });

    router.get('/:id/history/:execId', async (req, res) => {
        const reg = scheduler.getRegistration(req.params.id);
        if (!reg) {
            return res.status(404).json({ error: 'Job not found', code: 'JOB_NOT_FOUND' });
        }

        const execution = await storage.getExecution(req.params.execId);
        if (!execution || execution.jobId !== req.params.id) {
            return res.status(404).json({ error: 'Execution not found', code: 'EXECUTION_NOT_FOUND' });
        }

        let paging;
        try {
            paging = readPaging(req.query);
        } catch (err) {
            if (sendPagingError(err, res)) return;
            throw err;
        }
        if (!paging) {
            res.json({ ...execution, properties: execution.properties ?? {} });
            return;
        }
        // Paged: the log lines of the run, oldest first, optionally of one `level`
        const level = typeof req.query.level === 'string' && req.query.level ? req.query.level.toLowerCase() : undefined;
        const lines = (execution.logs ?? []).filter((l: { level?: string }) => !level || String(l.level ?? '').toLowerCase() === level);
        res.json(pageOf(lines, paging));
    });

    router.delete('/:id/history/:execId', async (req, res) => {
        try {
            await scheduler.deleteExecutionAsync(req.params.id, req.params.execId);
            await scheduler.publishEvent('job:runs-deleted', { jobId: req.params.id, executionId: req.params.execId, ...actorOf(req) });
            res.json({ message: 'Run deleted' });
        } catch (err) {
            handleError(res, err);
        }
    });

    router.delete('/:id/history', async (req, res) => {
        // Present but not one plain text value (repeated, an object) is refused, never read as "every run"
        if (req.query.status !== undefined && typeof req.query.status !== 'string') {
            return res.status(400).json({ error: 'status must be a single run status', code: 'INVALID_QUERY' });
        }
        const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
        try {
            const deleted = await scheduler.deleteExecutionsAsync(req.params.id, status);
            await scheduler.publishEvent('job:runs-deleted', { jobId: req.params.id, count: deleted, ...actorOf(req) });
            res.json({ deleted });
        } catch (err) {
            handleError(res, err);
        }
    });

    return router;
}

class BadQuery extends Error {}

/** The run statuses `byStatus` counts. */
const EXECUTION_STATUSES: JobExecutionStatus[] = ['running', 'completed', 'failed', 'cancelled', 'timed_out'];

/** `{ actor }`: the signed-in caller's name (set by the server's auth gate), when known. */
function actorOf(req: Request): { actor?: string } {
    const name = (req as Request & { qcliServerAuth?: { userName?: string } }).qcliServerAuth?.userName;
    return name ? { actor: name } : {};
}

/**
 * An execution in a list: without its logs, with their count (the store's `logCount` when it
 * left the logs out) and the run's properties.
 */
function toListItem(exec: JobExecution): Omit<JobExecution, 'logs'> & { logCount: number } {
    const { logs, logCount, ...rest } = exec;
    return { ...rest, properties: exec.properties ?? {}, logCount: logCount ?? logs?.length ?? 0 };
}

/**
 * The jobs named by `job` (repeatable or comma-separated) matching `search`, the job `state`, `group` (case-insensitive)
 * and having every `tag` (repeatable or comma-separated, case-insensitive): undefined for every job, an empty list when
 * the filters match no job.
 */
function resolveJobIds(scheduler: CliJobScheduler, query: Request['query'], state?: JobStateFilter): string[] | undefined {
    const jobIds = queryList(query.job).flatMap((j) => j.split(',').map((id) => id.trim()).filter(Boolean));
    const group = typeof query.group === 'string' && query.group.trim() ? query.group.trim() : undefined;
    const search = typeof query.search === 'string' ? query.search : undefined;
    return resolveFilteredJobIds(scheduler.getAll(), { jobIds, search, state, group, tags: queryTags(query.tag) });
}

/** The `tag` query parameter (repeatable or comma-separated) as a list of trimmed tags. */
function queryTags(value: unknown): string[] {
    return queryList(value).flatMap((t) => t.split(',').map((tag) => tag.trim()).filter(Boolean));
}

/** A query parameter given once, repeated or not at all, as a list of strings. */
function queryList(value: unknown): string[] {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
    return [];
}

/** Map a caught error to an appropriate HTTP response. */
function handleError(res: import('express').Response, err: unknown): void {
    if (err instanceof JobError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code, ...(err.field !== undefined ? { field: err.field } : {}) });
    } else {
        res.status(500).json({
            error: err instanceof Error ? err.message : 'Internal server error',
            code: 'INTERNAL_ERROR',
        });
    }
}
