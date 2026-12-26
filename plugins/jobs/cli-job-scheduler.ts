import { randomUUID } from 'crypto';
import { CronExpressionParser } from 'cron-parser';
import {
    CliEventPermissions,
    ICliEventBus,
    cliEventBusFromBroadcast,
    ICliJob,
    CliJobOptions,
    ICliJobStorageProvider,
    JobExecution,
    JobState,
    JobStatus,
    JobExecutionStatus,
    JobExecutionQuery,
    mergeJobExecutions,
    deleteJobExecution,
    CliJobsHistoryOptions,
    JobHistoryLimits,
    JobHistoryRetention,
    JobHistoryRule,
    ParameterValuesError,
    checkParameterValues,
    type ParameterDefinition,
} from '@qodalis/cli-server-abstractions';
import { CliJobExecutionContext } from './cli-job-execution-context';
import { formatDuration, parseDuration, parseInterval } from './interval-parser';
import { HISTORY_PRUNE_JOB_ID, JobHistoryPruneJob } from './job-history-prune-job';

/** Characters a job id may not have: it is part of the jobs API's URLs. */
const UNSAFE_ID_CHARS = /[/\\?#]/;

/** One attempt that ran but is not saved or announced yet. */
interface ExecutedAttempt {
    status: JobExecutionStatus;
    executionId: string;
    execution: JobExecution;
    discarded: boolean;
    duration: number;
    error?: string;
}

/** A run of a job: it holds one of the job's `maxConcurrentRuns` slots, across its retries. */
export interface JobRun {
    id: string;
    /** The checked values of the job's `params` this run was started with. */
    params?: Record<string, unknown>;
    /** The execution of the run's current (or latest) attempt. */
    executionId: string;
    /** Aborting it cancels the run (its current attempt and any further retry). */
    controller: AbortController;
}

/** Internal state for a registered job, including timers and its running runs. */
export interface JobRegistration {
    id: string;
    job: ICliJob;
    options: CliJobOptions;
    status: JobStatus;
    /** The newest running run's execution. */
    currentExecutionId?: string;
    /** The newest running run's controller. */
    currentAbortController?: AbortController;
    /** The running runs, oldest first. */
    runs: Map<string, JobRun>;
    /** A run is queued (overlap policy `queue`; at most one per job). */
    queued: boolean;
    /** The values the queued run will start with. */
    queuedParams?: Record<string, unknown>;
    nextRunAt?: string;
    lastRunAt?: string;
    lastRunStatus?: string;
    lastRunDuration?: number;
    timer?: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>;
    timerType?: 'cron' | 'interval';
}

/** Data transfer object exposing job metadata and current state to API consumers. */
export interface JobDto {
    id: string;
    name: string;
    description: string;
    group?: string;
    /** The job's tags (empty when it has none). */
    tags: string[];
    status: JobStatus;
    /** The parameters a trigger may take (`POST /jobs/{id}/trigger` with `{ params }`); absent when the job declares none. */
    params?: ParameterDefinition[];
    schedule?: string;
    /** The IANA time zone the cron `schedule` is evaluated in; undefined: the server's. */
    timeZone?: string;
    interval?: string;
    enabled: boolean;
    maxRetries: number;
    retryDelay: string;
    retryStrategy: string;
    timeout?: string;
    overlapPolicy: string;
    /** Up to this many runs of the job at the same time (default 1). */
    maxConcurrentRuns: number;
    /** The newest executing run's execution; null when nothing is executing. */
    currentExecutionId: string | null;
    /** The executing attempts' executions, oldest first (a run in its retry delay has none; empty when idle). */
    runningExecutionIds: string[];
    /**
     * The runs holding a concurrency slot now (>= 0): from the moment a slot is taken (before the first attempt
     * has an execution id), through every attempt and retry delay, until the slot is released. A queued run is
     * not counted. Includes runs `runningExecutionIds` omits; a due run starts only when this is below `maxConcurrentRuns`.
     * Optional for a scheduler written outside this package; the built-in one always sets it.
     */
    activeRuns?: number;
    /** A run is queued and starts when a slot frees. */
    queued: boolean;
    nextRunAt?: string;
    lastRunAt?: string;
    lastRunStatus?: string;
    lastRunDuration?: number;
    /** The history limits that apply to the job, or null when its runs are all kept. */
    historyRetention: JobHistoryRetentionInfo | null;
    /** Where the job comes from: `code` (registered by code), `ui` (defined at runtime) or `file` (a job file). */
    origin?: 'code' | 'ui' | 'file';
    /** The `run.type` of a runtime job. */
    kind?: string;
    /** The version of its definition a runtime job runs (every save is a version). */
    definitionVersion?: number;
}

/** A job's effective history limits in job info (durations as interval strings, unset limits null). */
export interface JobHistoryRetentionInfo {
    maxAge: string | null;
    maxRunsPerJob: number | null;
    failedMaxAge: string | null;
    failedMaxRunsPerJob: number | null;
    /** The job sets its own `history` options. */
    overridden: boolean;
    /** The job keeps every run (`history.keepAll`). */
    keepAll: boolean;
}

/** Options of the jobs plugin. */
export interface CliJobsOptions {
    /**
     * History retention (opt-in, off by default): `maxAge`, `maxRunsPerJob`, `failedMaxAge`,
     * `failedMaxRunsPerJob` for every job, applied by the built-in `jobs:prune-history` job every
     * `pruneInterval` (default 1 day). A job's own `history` options replace them for that job.
     */
    history?: CliJobsHistoryOptions;
}

/** Default `history.pruneInterval`: 1 day. */
const DEFAULT_PRUNE_INTERVAL_MS = 86_400_000;

/**
 * Validates history limits and resolves them to milliseconds and counts.
 * @throws {Error} When a duration is not positive or a count is not an integer >= 1.
 */
function resolveHistoryLimits(limits: JobHistoryLimits, where: string): JobHistoryRule {
    const duration = (name: keyof JobHistoryLimits): number | undefined => {
        const value = limits[name];
        if (value === undefined || value === null) return undefined;
        const ms = parseDuration(value);
        if (ms === null) throw new Error(`${where}: history.${name} must be a duration like '30d' or milliseconds > 0`);
        return ms;
    };
    const count = (name: keyof JobHistoryLimits): number | undefined => {
        const value = limits[name];
        if (value === undefined || value === null) return undefined;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
            throw new Error(`${where}: history.${name} must be an integer >= 1`);
        }
        return value;
    };
    return {
        maxAgeMs: duration('maxAge'),
        maxRuns: count('maxRunsPerJob'),
        failedMaxAgeMs: duration('failedMaxAge'),
        failedMaxRuns: count('failedMaxRunsPerJob'),
    };
}

function hasHistoryLimit(rule: JobHistoryRule): boolean {
    return rule.maxAgeMs !== undefined || rule.maxRuns !== undefined
        || rule.failedMaxAgeMs !== undefined || rule.failedMaxRuns !== undefined;
}

type BroadcastFn = (message: Record<string, unknown>) => void;

/** Options of a job that `updateOptionsAsync` may change. */
export type CliJobOptionsUpdate = Partial<Pick<CliJobOptions, 'description' | 'group' | 'tags' | 'schedule' | 'timeZone' | 'interval' | 'maxRetries' | 'retryDelay' | 'retryStrategy' | 'timeout' | 'overlapPolicy' | 'maxConcurrentRuns'>>;

/** The interrupted-run error: runs a previous process left `running` are finished with it on start. */
export const INTERRUPTED_RUN_ERROR = 'Interrupted: the server stopped during the run';

/** A job's `maxConcurrentRuns` (default 1). */
function maxConcurrentRunsOf(options: CliJobOptions): number {
    return options.maxConcurrentRuns ?? 1;
}

/** Most tags a job may have. */
export const MAX_JOB_TAGS = 20;
/** Longest tag. */
export const MAX_JOB_TAG_LENGTH = 64;

/**
 * Validates and normalizes a job's tags: trimmed, duplicates (ignoring case) dropped keeping
 * the first spelling. Returns an error message when a tag is not a string, is empty, longer
 * than 64 characters or contains a comma, or when there are more than 20.
 */
export function normalizeJobTags(value: unknown): { tags: string[] } | { error: string } {
    if (value === null || value === undefined) return { tags: [] };
    if (!Array.isArray(value)) return { error: 'tags must be an array of strings' };
    const tags: string[] = [];
    const seen = new Set<string>();
    for (const raw of value) {
        if (typeof raw !== 'string') return { error: 'tags must be an array of strings' };
        const tag = raw.trim();
        if (!tag || tag.length > MAX_JOB_TAG_LENGTH || tag.includes(',')) {
            return { error: `Invalid tag '${raw}': 1-${MAX_JOB_TAG_LENGTH} characters, no commas` };
        }
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        tags.push(tag);
    }
    if (tags.length > MAX_JOB_TAGS) return { error: `A job has at most ${MAX_JOB_TAGS} tags` };
    return { tags };
}

/** Whether a job has every tag in `tags` (ignoring case); true when `tags` is empty. */
export function jobHasTags(job: { tags?: string[] }, tags: string[]): boolean {
    if (tags.length === 0) return true;
    const own = new Set((job.tags ?? []).map((t) => t.toLowerCase()));
    return tags.every((t) => own.has(t.toLowerCase()));
}

function isValidMaxConcurrentRuns(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/**
 * The cron occurrence after `fired` (exclusive), or after `now` when there is no fired
 * occurrence or the next one is already past (the process was busy or the clock jumped).
 */
export function nextCronOccurrence(schedule: string, fired: Date | undefined, now: number, timeZone?: string): Date {
    const tz = timeZone ? { tz: timeZone } : {};
    if (fired) {
        const next = CronExpressionParser.parse(schedule, { currentDate: fired, ...tz }).next().toDate();
        if (next.getTime() > now) return next;
    }
    return CronExpressionParser.parse(schedule, { currentDate: new Date(now), ...tz }).next().toDate();
}

/** True for an IANA time zone name the runtime knows. */
export function isValidTimeZone(timeZone: unknown): timeZone is string {
    if (typeof timeZone !== 'string' || !timeZone.trim()) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone });
        return true;
    } catch {
        return false;
    }
}

/** Waits `ms` unless `signal` aborts first; resolves true when the wait completed. */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
        const onAbort = () => {
            clearTimeout(timer);
            resolve(false);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve(true);
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * The scheduler that runs the jobs registered in this process: their
 * registrations and the actions on them. Use it (`jobsPlugin.scheduler`) to act on
 * a job from the host's own code, e.g. run a job when something happened.
 */
export interface ICliJobScheduler {
    /** The registered jobs keyed by job id, in registration order. */
    readonly jobs: ReadonlyMap<string, JobRegistration>;
    /**
     * Runs the job now, through its run slots. Resolves as soon as the run started
     * (`{ queued: false }`) or was queued (`{ queued: true }`: every slot taken and the overlap
     * policy is `queue` or `cancel`), not when it ends. Throws a {@link JobError}
     * (409 `JOB_ALREADY_RUNNING`) when every slot is taken and the policy is `skip`.
     */
    triggerAsync(id: string, options?: { params?: Record<string, unknown> }): Promise<{ queued: boolean } | void>;
    /** Pauses the job's schedule. */
    pauseAsync(id: string): Promise<void>;
    /** Resumes a paused job's schedule. */
    resumeAsync(id: string): Promise<void>;
    /** Stops the job: cancels a running execution and disables its schedule. */
    stopJobAsync(id: string): Promise<void>;
    /** Cancels the job's running execution. */
    cancelCurrentAsync(id: string): Promise<void>;
    /** Changes the job's options and restarts its schedule. */
    updateOptionsAsync(id: string, updates: CliJobOptionsUpdate): Promise<void>;
    /** The executions of several jobs (`query.jobIds`) or of every job, newest first. */
    queryExecutions(query: JobExecutionQuery): Promise<{ items: JobExecution[]; total: number }>;
    /**
     * Deletes one finished run of the job and its logs. Throws a {@link JobError}: 404 `JOB_NOT_FOUND`,
     * 404 `EXECUTION_NOT_FOUND` (missing or another job's run), 409 `EXECUTION_RUNNING`, 501 `NOT_SUPPORTED`
     * (the storage cannot delete runs).
     */
    deleteExecutionAsync(jobId: string, executionId: string): Promise<void>;
    /**
     * Deletes every finished run of the job, or only those with `status` (matched like the history filter);
     * running runs are never deleted. Returns how many were deleted. Throws like {@link deleteExecutionAsync}.
     */
    deleteExecutionsAsync(jobId: string, status?: string): Promise<number>;
}

/** The run statuses a bulk delete can be limited to. */
const RUN_STATUSES = ['running', 'completed', 'failed', 'cancelled', 'timed_out'] as const;

/** A job's runs read per page by {@link deleteFinishedJobExecutions}. */
const DELETE_PAGE_SIZE = 100;

/**
 * The default bulk delete of a job scheduler: lists the job's runs page by page (with `status`), then deletes each
 * finished one through `deleteOne`, skipping runs that are running (or started running since they were listed).
 * Returns how many were deleted.
 */
export async function deleteFinishedJobExecutions(
    listPage: (offset: number, limit: number) => Promise<{ items: JobExecution[]; total: number }>,
    deleteOne: (executionId: string) => Promise<void>,
): Promise<number> {
    const ids: string[] = [];
    for (let offset = 0; ; offset += DELETE_PAGE_SIZE) {
        const page = await listPage(offset, DELETE_PAGE_SIZE);
        ids.push(...page.items.filter((e) => e.status !== 'running').map((e) => e.id));
        if (page.items.length < DELETE_PAGE_SIZE || offset + DELETE_PAGE_SIZE >= page.total) break;
    }
    let deleted = 0;
    for (const id of ids) {
        try {
            await deleteOne(id);
            deleted++;
        } catch (err) {
            // Started running, or deleted by someone else, since it was listed
            if (err instanceof JobError && (err.code === 'EXECUTION_RUNNING' || err.code === 'EXECUTION_NOT_FOUND')) continue;
            throw err;
        }
    }
    return deleted;
}

/**
 * Manages job registration, scheduling (cron / interval), execution with
 * retry logic, overlap policies, and state persistence.
 */
export class CliJobScheduler implements ICliJobScheduler {
    private readonly _registrations = new Map<string, JobRegistration>();
    private readonly _storage: ICliJobStorageProvider;
    private _eventBus: ICliEventBus | null = null;
    private _running = false;
    /** The scheduler is started: this copy runs the jobs (contract 29.1). */
    get isRunning(): boolean {
        return this._running;
    }
    /** The global history limits, undefined when none is set. */
    private _historyRule?: JobHistoryRule;
    private _historyLimits: JobHistoryLimits = {};
    private readonly _pruneIntervalMs: number;

    /**
     * @throws {Error} When `options.history` has an invalid limit or `pruneInterval`.
     */
    constructor(storage: ICliJobStorageProvider, options?: CliJobsOptions) {
        this._storage = storage;
        const history = options?.history;
        const rule = history ? resolveHistoryLimits(history, 'Jobs') : undefined;
        this._historyRule = rule && hasHistoryLimit(rule) ? rule : undefined;
        if (history) {
            const { pruneInterval: _interval, ...limits } = history;
            this._historyLimits = { ...limits };
        }
        if (history?.pruneInterval !== undefined) {
            const ms = parseDuration(history.pruneInterval);
            if (ms === null) throw new Error(`Jobs: history.pruneInterval must be a duration like '6h' or milliseconds > 0`);
            this._pruneIntervalMs = ms;
        } else {
            this._pruneIntervalMs = DEFAULT_PRUNE_INTERVAL_MS;
        }
    }

    /**
     * Sends job lifecycle events through a raw broadcast function (kept for compatibility;
     * prefer {@link setEventBus}).
     */
    setBroadcastFn(fn: BroadcastFn): void {
        this._eventBus = cliEventBusFromBroadcast(fn);
    }

    /** Publishes the job lifecycle events (`job:*`, audience `jobs:read`) on `eventBus`. */
    setEventBus(eventBus: ICliEventBus | undefined): void {
        this._eventBus = eventBus ?? null;
    }

    /** The bus job events are published on (also used by the jobs API for `job:triggered`, ...). */
    get eventBus(): ICliEventBus | undefined {
        return this._eventBus ?? undefined;
    }

    /**
     * Publishes a job event (audience `jobs:read`). The jobs API and the MCP tools publish
     * `job:triggered`, `job:updated` and `job:runs-deleted` through it.
     */
    publishEvent(type: string, data: Record<string, unknown>): Promise<void> {
        return this._eventBus?.publish(type, data) ?? Promise.resolve();
    }

    /**
     * Register a job with the scheduler.
     *
     * @param job - The job implementation.
     * @param options - Scheduling and retry configuration.
     * @returns The job ID: `options.id`, else the name (`name-2`, `name-3`, ... for
     *   further jobs of the same name). Stable across restarts, so saved state and
     *   history find the job again.
     * @throws {Error} When `options.id` is empty, has `/`, `\\`, `?` or `#` (it is part of the jobs API's URLs; a
     * default id replaces them with `-`), or is already registered.
     */
    register(job: ICliJob, options: CliJobOptions): string {
        const name = options.name ?? (job.constructor?.name && job.constructor.name !== 'Object' ? job.constructor.name : 'job');
        let id: string;
        if (options.id !== undefined) {
            if (!options.id.trim() || UNSAFE_ID_CHARS.test(options.id)) {
                throw new Error(
                    `Job id '${options.id}' must be non-empty and may not contain '/', '\\', '?' or '#' (it is part of the jobs API's URLs)`,
                );
            }
            if (this._registrations.has(options.id)) {
                throw new Error(`A job with id '${options.id}' is already registered`);
            }
            id = options.id;
        } else {
            const baseId = name.replace(new RegExp(UNSAFE_ID_CHARS.source, 'g'), '-');
            id = baseId;
            for (let n = 2; this._registrations.has(id); n++) id = `${baseId}-${n}`;
        }
        if (options.timeZone !== undefined && !isValidTimeZone(options.timeZone)) {
            throw new Error(`Job '${id}': timeZone must be an IANA time zone such as Europe/Chisinau`);
        }
        if (options.maxConcurrentRuns !== undefined && !isValidMaxConcurrentRuns(options.maxConcurrentRuns)) {
            throw new Error(`Job '${id}': maxConcurrentRuns must be an integer >= 1`);
        }
        const tags = normalizeJobTags(options.tags);
        if ('error' in tags) {
            throw new Error(`Job '${id}': ${tags.error}`);
        }
        if (options.history) resolveHistoryLimits(options.history, `Job '${id}'`);
        const enabled = options.enabled !== false;
        const reg: JobRegistration = {
            id,
            job,
            options: { ...options, name, enabled, tags: tags.tags },
            status: enabled ? 'active' : 'stopped',
            runs: new Map(),
            queued: false,
        };
        this._registrations.set(id, reg);
        // Registered after start (a plugin loaded later): scheduled at once, as start() would have,
        // including its run on start
        if (this._running && reg.status === 'active') {
            const runOnStart = !!reg.options.runOnStart && this._dueOnStart(reg);
            if (reg.options.interval && !reg.options.schedule) {
                this._startTimer(reg, runOnStart);
            } else {
                this._startTimer(reg);
                if (runOnStart) this._handleTimerFire(reg);
            }
        }
        return id;
    }

    /**
     * Registers the built-in `jobs:prune-history` job (group `system`, every `history.pruneInterval`, run on start)
     * when some history retention is configured, globally or on a job, unless it is registered
     * already. `build()` and `start()` call it. Returns whether the job is registered.
     */
    ensureHistoryPruneJob(): boolean {
        if (this._registrations.has(HISTORY_PRUNE_JOB_ID)) return true;
        const configured = this._historyRule !== undefined
            || Array.from(this._registrations.values()).some((reg) => {
                const history = this._historyOf(reg.options);
                return history !== null && !history.keepAll;
            });
        if (!configured) return false;
        this.register(new JobHistoryPruneJob(() => this.pruneHistoryAsync()), {
            id: HISTORY_PRUNE_JOB_ID,
            name: HISTORY_PRUNE_JOB_ID,
            description: 'Deletes the job runs past the history retention',
            group: 'system',
            tags: ['system'],
            interval: formatDuration(this._pruneIntervalMs),
            // Prunes at startup when it never ran or its next run is due
            runOnStart: true,
        });
        return true;
    }

    /**
     * The history retention of every registered job (a keep-all job or one without limits maps to
     * null) and the global limits for the runs of jobs no longer registered.
     */
    historyRetention(now = new Date()): JobHistoryRetention {
        const jobs: Record<string, JobHistoryRule | null> = {};
        for (const reg of this._registrations.values()) {
            const history = this._historyOf(reg.options);
            jobs[reg.id] = history && !history.keepAll ? history.rule : null;
        }
        return { now, jobs, ...(this._historyRule ? { defaults: { ...this._historyRule } } : {}) };
    }

    /**
     * Deletes the runs past the history retention (what the `jobs:prune-history` job runs);
     * returns how many. Uses the storage's `pruneHistory`, else an age-only `prune` when every
     * job has an age limit (the oldest limit wins), else deletes nothing.
     */
    async pruneHistoryAsync(): Promise<number> {
        const retention = this.historyRetention();
        if (this._storage.pruneHistory) return this._storage.pruneHistory(retention);
        if (!this._storage.prune) return 0;
        const rules = [...Object.values(retention.jobs), ...(retention.defaults ? [retention.defaults] : [])];
        let maxAgeMs = 0;
        for (const rule of rules) {
            const ages = [rule?.maxAgeMs, rule?.failedMaxAgeMs ?? rule?.maxAgeMs];
            // A job without an age limit (or keeping everything) would lose runs to an age-only prune
            if (!rule || ages.some((a) => a === undefined)) return 0;
            maxAgeMs = Math.max(maxAgeMs, ...(ages as number[]));
        }
        if (rules.length === 0) return 0;
        return this._storage.prune(new Date(retention.now.getTime() - maxAgeMs));
    }

    /** A job's effective history limits: its own `history` fields over the global ones; null when none apply. */
    private _historyOf(options: CliJobOptions): { rule: JobHistoryRule; overridden: boolean; keepAll: boolean } | null {
        const own = options.history;
        if (own?.keepAll) return { rule: {}, overridden: true, keepAll: true };
        const ownRule = own ? resolveHistoryLimits(own, `Job '${options.id ?? options.name}'`) : {};
        const global = this._historyRule ?? {};
        const rule: JobHistoryRule = {
            maxAgeMs: ownRule.maxAgeMs ?? global.maxAgeMs,
            maxRuns: ownRule.maxRuns ?? global.maxRuns,
            failedMaxAgeMs: ownRule.failedMaxAgeMs ?? global.failedMaxAgeMs,
            failedMaxRuns: ownRule.failedMaxRuns ?? global.failedMaxRuns,
        };
        if (!hasHistoryLimit(rule)) return null;
        return { rule, overridden: hasHistoryLimit(ownRule), keepAll: false };
    }

    private _historyRetentionInfo(options: CliJobOptions): JobHistoryRetentionInfo | null {
        const history = this._historyOf(options);
        if (!history) return null;
        const { rule } = history;
        return {
            maxAge: rule.maxAgeMs !== undefined ? formatDuration(rule.maxAgeMs) : null,
            maxRunsPerJob: rule.maxRuns ?? null,
            failedMaxAge: rule.failedMaxAgeMs !== undefined ? formatDuration(rule.failedMaxAgeMs) : null,
            failedMaxRunsPerJob: rule.failedMaxRuns ?? null,
            overridden: history.overridden,
            keepAll: history.keepAll,
        };
    }

    /** The global history limits as configured (`maxAge`, `maxRunsPerJob`, `failedMaxAge`, `failedMaxRunsPerJob`). */
    get historyDefaults(): JobHistoryLimits {
        return { ...this._historyLimits };
    }

    /** How often the built-in `jobs:prune-history` job runs, in milliseconds. */
    get historyPruneIntervalMs(): number {
        return this._pruneIntervalMs;
    }

    /**
     * Replaces the global history limits at runtime (the `jobs` config provider): the next prune
     * applies them. Registers (and, while running, starts) the `jobs:prune-history` job when it
     * was not needed before. Throws on an invalid limit.
     */
    setHistoryDefaults(limits: JobHistoryLimits): void {
        const rule = resolveHistoryLimits(limits, 'Jobs');
        this._historyRule = hasHistoryLimit(rule) ? rule : undefined;
        this._historyLimits = { ...limits };
        const existed = this._registrations.has(HISTORY_PRUNE_JOB_ID);
        if (!existed && this.ensureHistoryPruneJob() && this._running) {
            const reg = this._registrations.get(HISTORY_PRUNE_JOB_ID);
            if (reg && reg.status === 'active') this._startTimer(reg, true);
        }
    }

    /** Load persisted job states and start timers for all active jobs. */
    async start(): Promise<void> {
        this._running = true;
        this.ensureHistoryPruneJob();

        // Load persisted states
        const states = await this._storage.getAllJobStates();
        for (const [id, reg] of this._registrations) {
            // Restore the last run, and a pause or stop made at run time; a job the code disables
            // (enabled: false) stays stopped whatever was saved.
            const persisted = states.get(id);
            if (persisted) {
                reg.lastRunAt = persisted.lastRunAt;
                if (reg.options.enabled !== false) reg.status = persisted.status;
            }
            await this._finishInterruptedRuns(reg);

            if (reg.status === 'active') {
                const runOnStart = !!reg.options.runOnStart && this._dueOnStart(reg);
                if (reg.options.interval && !reg.options.schedule) {
                    // An interval job runs on start through its timer (due now), so the two never overlap
                    this._startTimer(reg, runOnStart);
                } else {
                    this._startTimer(reg);
                    if (runOnStart) this._handleTimerFire(reg);
                }
            }
        }
    }

    /**
     * Run on start, unless the job ran recently: an interval job when it never ran or its next
     * run is due, a cron job when it never ran or missed an occurrence since its last run, a job
     * without a schedule always.
     */
    private _dueOnStart(reg: JobRegistration): boolean {
        const lastRun = reg.lastRunAt ? new Date(reg.lastRunAt).getTime() : NaN;
        if (Number.isNaN(lastRun)) return true;
        const now = Date.now();
        if (reg.options.schedule) {
            try {
                const missed = CronExpressionParser.parse(reg.options.schedule, { currentDate: new Date(lastRun), ...(reg.options.timeZone ? { tz: reg.options.timeZone } : {}) }).next().toDate();
                return missed.getTime() <= now;
            } catch {
                return false;
            }
        }
        if (reg.options.interval) {
            const ms = parseInterval(reg.options.interval);
            return ms !== null && lastRun + ms <= now;
        }
        return true;
    }

    /**
     * Finishes the runs a previous process left `running` in the store as `cancelled` with
     * {@link INTERRUPTED_RUN_ERROR}, completed at their last log entry when it is later than
     * their start, else at their start. Publishes nothing.
     */
    private async _finishInterruptedRuns(reg: JobRegistration): Promise<void> {
        let interrupted: JobExecution[];
        try {
            const pageSize = 100;
            interrupted = [];
            for (let offset = 0; ; offset += pageSize) {
                // With logs: the last entry tells when the run stopped
                const page = await this.queryExecutions({
                    jobIds: [reg.id],
                    status: 'running',
                    limit: pageSize,
                    offset,
                    includeLogs: true,
                });
                interrupted.push(...page.items.filter((e) => e.status === 'running'));
                if (page.items.length < pageSize || offset + pageSize >= page.total) break;
            }
        } catch (err) {
            console.error(`Reading the running runs of job ${reg.id} failed:`, err);
            return;
        }
        for (const execution of interrupted) {
            if (reg.runs.size > 0 && Array.from(reg.runs.values()).some((r) => r.executionId === execution.id)) continue;
            const started = Date.parse(execution.startedAt);
            const logTimes = (execution.logs ?? []).map((l) => Date.parse(l.timestamp)).filter((t) => !Number.isNaN(t));
            const lastLog = logTimes.length > 0 ? Math.max(...logTimes) : NaN;
            const completedAt = !Number.isNaN(lastLog) && !(lastLog <= started)
                ? new Date(lastLog).toISOString()
                : execution.startedAt || new Date().toISOString();
            try {
                await this._storage.saveExecution({
                    ...execution,
                    status: 'cancelled',
                    error: INTERRUPTED_RUN_ERROR,
                    completedAt,
                    duration: Math.max(0, Date.parse(completedAt) - started) || 0,
                });
            } catch (err) {
                console.error(`Finishing the interrupted run ${execution.id} of job ${reg.id} failed:`, err);
            }
        }
    }

    /** Stop all timers, cancel running executions, and persist final states. */
    async stop(): Promise<void> {
        this._running = false;

        // Cancel all running executions and stop timers
        for (const reg of this._registrations.values()) {
            this._stopTimer(reg);
            this._cancelAll(reg);

            // Persist state
            await this._storage.saveJobState(reg.id, {
                status: reg.status,
                lastRunAt: reg.lastRunAt,
                updatedAt: new Date().toISOString(),
            });
        }
    }

    /** The registered jobs keyed by job id, in registration order. */
    get jobs(): ReadonlyMap<string, JobRegistration> {
        return this._registrations;
    }

    /**
     * The executions of several jobs (`query.jobIds`) or of every registered job,
     * newest first: the storage's own `queryExecutions`, else its per-job listings merged.
     */
    async queryExecutions(query: JobExecutionQuery): Promise<{ items: JobExecution[]; total: number }> {
        if (this._storage.queryExecutions) return this._storage.queryExecutions(query);
        const jobIds = query.jobIds ?? Array.from(this._registrations.keys());
        return mergeJobExecutions(query, jobIds, (jobId, limit, status) =>
            this._storage.getExecutions(jobId, { limit, offset: 0, status }),
        );
    }

    /** Return DTOs for all registered jobs. */
    getAll(): JobDto[] {
        return Array.from(this._registrations.values()).map((reg) => this._toDto(reg));
    }

    /** Return the DTO for a single job, or `undefined` if not found. */
    get(id: string): JobDto | undefined {
        const reg = this._registrations.get(id);
        return reg ? this._toDto(reg) : undefined;
    }

    /** Return the internal registration for a job (used by the controller for history lookups). */
    getRegistration(id: string): JobRegistration | undefined {
        return this._registrations.get(id);
    }

    /**
     * Trigger an immediate execution of a job, respecting the configured overlap policy.
     *
     * @throws {JobError} If the job is not found or is already running with a 'skip' policy.
     */
    async triggerAsync(id: string, options: { params?: Record<string, unknown> } = {}): Promise<{ queued: boolean }> {
        const reg = this._registrations.get(id);
        if (!reg) throw new JobError('Job not found', 'JOB_NOT_FOUND', 404);

        let params: Record<string, unknown> | undefined;
        if (options.params !== undefined) {
            try {
                params = checkParameterValues(reg.job.params, options.params);
            } catch (err) {
                if (err instanceof ParameterValuesError) throw new JobError(err.message, 'invalid_input', 400, err.field);
                throw err;
            }
        }
        const attempt = this._tryStart(reg, params);
        if (attempt.state === 'skipped') {
            throw new JobError('Job is already running', 'JOB_ALREADY_RUNNING', 409);
        }
        // Resolves once the run started (or was queued), not when it ends
        if (attempt.state !== 'started') return { queued: true };
        attempt.done.catch((err) => console.error(`Run of job ${reg.id} failed:`, err));
        return { queued: false };
    }

    /** Pause a running job's schedule without cancelling the current execution. */
    async pauseAsync(id: string): Promise<void> {
        const reg = this._registrations.get(id);
        if (!reg) throw new JobError('Job not found', 'JOB_NOT_FOUND', 404);
        if (reg.status === 'paused') throw new JobError('Job is already paused', 'JOB_ALREADY_PAUSED', 409);

        reg.status = 'paused';
        this._stopTimer(reg);
        await this._persistState(reg);
        this._broadcast({ type: 'job:paused', jobId: reg.id, status: reg.status });
    }

    /** Resume a paused job, restarting its schedule timer. */
    async resumeAsync(id: string): Promise<void> {
        const reg = this._registrations.get(id);
        if (!reg) throw new JobError('Job not found', 'JOB_NOT_FOUND', 404);
        if (reg.status !== 'paused') throw new JobError('Job is not paused', 'JOB_NOT_PAUSED', 409);

        reg.status = 'active';
        this._startTimer(reg);
        await this._persistState(reg);
        this._broadcast({ type: 'job:resumed', jobId: reg.id, status: reg.status });
    }

    /** Stop a job entirely, cancelling any running execution and clearing its timer. */
    async stopJobAsync(id: string): Promise<void> {
        const reg = this._registrations.get(id);
        if (!reg) throw new JobError('Job not found', 'JOB_NOT_FOUND', 404);

        reg.status = 'stopped';
        this._stopTimer(reg);
        this._cancelAll(reg);

        await this._persistState(reg);
        this._broadcast({ type: 'job:stopped', jobId: reg.id, status: reg.status });
    }

    /**
     * Removes a job registered by code that no longer exists (a plugin's job for a deleted record): its timer is cleared and
     * its running runs are cancelled. Its history stays. Returns false when there is no such job.
     */
    unregister(id: string): boolean {
        const reg = this._registrations.get(id);
        if (!reg) return false;
        this._stopTimer(reg);
        this._cancelAll(reg);
        this._registrations.delete(id);
        return true;
    }

    /** Cancel every running run of a job and drop a queued one, without changing its schedule. */
    async cancelCurrentAsync(id: string): Promise<void> {
        const reg = this._registrations.get(id);
        if (!reg) throw new JobError('Job not found', 'JOB_NOT_FOUND', 404);
        if (reg.runs.size === 0 && !reg.queued) throw new JobError('No execution is running', 'JOB_NOT_RUNNING', 409);

        this._cancelAll(reg);
    }

    /** Delete one finished run of a job and its logs (see {@link ICliJobScheduler.deleteExecutionAsync}). */
    async deleteExecutionAsync(jobId: string, executionId: string): Promise<void> {
        const reg = this._registrations.get(jobId);
        if (!reg) throw new JobError('Job not found', 'JOB_NOT_FOUND', 404);
        if (!this._storage.deleteExecution) {
            throw new JobError('The job storage cannot delete runs', 'NOT_SUPPORTED', 501);
        }
        const execution = await this._storage.getExecution(executionId);
        if (!execution || execution.jobId !== jobId) {
            throw new JobError('Execution not found', 'EXECUTION_NOT_FOUND', 404);
        }
        if (execution.status === 'running' || Array.from(reg.runs.values()).some((r) => r.executionId === executionId)) {
            throw new JobError('The run is still running', 'EXECUTION_RUNNING', 409);
        }
        if (!(await this._storage.deleteExecution(executionId))) {
            throw new JobError('Execution not found', 'EXECUTION_NOT_FOUND', 404);
        }
    }

    /** Delete every finished run of a job, or those with `status` (see {@link ICliJobScheduler.deleteExecutionsAsync}). */
    async deleteExecutionsAsync(jobId: string, status?: string): Promise<number> {
        if (!this._registrations.has(jobId)) throw new JobError('Job not found', 'JOB_NOT_FOUND', 404);
        if (!this._storage.deleteExecution) {
            throw new JobError('The job storage cannot delete runs', 'NOT_SUPPORTED', 501);
        }
        // An unknown status must never turn into "every finished run"
        if (status !== undefined) {
            status = String(status).toLowerCase();
            if (!(RUN_STATUSES as readonly string[]).includes(status)) {
                throw new JobError(`status must be one of: ${RUN_STATUSES.join(', ')}`, 'INVALID_QUERY', 400);
            }
        }
        return deleteFinishedJobExecutions(
            (offset, limit) =>
                this._storage.getExecutions(jobId, { offset, limit, status: status as JobExecutionStatus | undefined }),
            (executionId) => this.deleteExecutionAsync(jobId, executionId),
        );
    }

    /** Update mutable job options (schedule, retry policy, etc.) and restart timers if active. */
    async updateOptionsAsync(id: string, updates: CliJobOptionsUpdate): Promise<void> {
        const reg = this._registrations.get(id);
        if (!reg) throw new JobError('Job not found', 'JOB_NOT_FOUND', 404);

        // Validate: can't provide both schedule and interval
        if (updates.schedule !== undefined && updates.interval !== undefined && updates.schedule !== null && updates.interval !== null) {
            throw new JobError('Cannot provide both schedule and interval', 'SCHEDULE_CONFLICT', 400);
        }

        if (updates.timeZone !== undefined && updates.timeZone !== null && !isValidTimeZone(updates.timeZone)) {
            throw new JobError('Invalid time zone (an IANA name such as Europe/Chisinau)', 'INVALID_TIME_ZONE', 400);
        }

        // Validate schedule if provided (in the zone it will run in)
        if (updates.schedule !== undefined && updates.schedule !== null) {
            try {
                const zone = updates.timeZone !== undefined ? updates.timeZone : reg.options.timeZone;
                CronExpressionParser.parse(updates.schedule, zone ? { tz: zone } : {});
            } catch {
                throw new JobError('Invalid cron expression', 'INVALID_SCHEDULE', 400);
            }
        }

        // Validate interval if provided
        if (updates.interval !== undefined && updates.interval !== null) {
            const ms = parseInterval(updates.interval);
            if (ms === null) {
                throw new JobError('Invalid interval format', 'INVALID_SCHEDULE', 400);
            }
        }

        if (updates.maxConcurrentRuns !== undefined && !isValidMaxConcurrentRuns(updates.maxConcurrentRuns)) {
            throw new JobError('maxConcurrentRuns must be an integer >= 1', 'INVALID_VALUE', 400);
        }

        let tags: string[] | undefined;
        if (updates.tags !== undefined) {
            const normalized = normalizeJobTags(updates.tags);
            if ('error' in normalized) throw new JobError(normalized.error, 'INVALID_VALUE', 400);
            tags = normalized.tags;
        }

        // Apply updates
        if (updates.description !== undefined) reg.options.description = updates.description;
        if (updates.group !== undefined) reg.options.group = updates.group;
        if (tags !== undefined) reg.options.tags = tags;
        if (updates.maxRetries !== undefined) reg.options.maxRetries = updates.maxRetries;
        if (updates.retryDelay !== undefined) reg.options.retryDelay = updates.retryDelay;
        if (updates.retryStrategy !== undefined) reg.options.retryStrategy = updates.retryStrategy;
        if (updates.timeout !== undefined) reg.options.timeout = updates.timeout;
        if (updates.overlapPolicy !== undefined) reg.options.overlapPolicy = updates.overlapPolicy;
        // Lowering it cancels nothing: new runs start once the count is below the limit
        if (updates.maxConcurrentRuns !== undefined) reg.options.maxConcurrentRuns = updates.maxConcurrentRuns;

        if (updates.timeZone !== undefined) reg.options.timeZone = updates.timeZone === null ? undefined : updates.timeZone;

        // Handle schedule/interval changes (setting one clears the other)
        if (updates.schedule !== undefined) {
            if (updates.schedule === null) {
                reg.options.schedule = undefined;
            } else {
                reg.options.schedule = updates.schedule;
                reg.options.interval = undefined;
            }
        }
        if (updates.interval !== undefined) {
            if (updates.interval === null) {
                reg.options.interval = undefined;
            } else {
                reg.options.interval = updates.interval;
                reg.options.schedule = undefined;
            }
        }

        // Restart timer if active
        if (reg.status === 'active') {
            this._stopTimer(reg);
            this._startTimer(reg);
        }
        // A raised limit frees a slot for a queued run
        this._drainQueue(reg);
    }

    get storage(): ICliJobStorageProvider {
        return this._storage;
    }

    private _dtoDecorator?: (dto: JobDto) => JobDto;

    /** Lets a plugin add fields to every job's DTO (the runtime jobs' `origin`, `kind` and `definitionVersion`). */
    setDtoDecorator(decorate: ((dto: JobDto) => JobDto) | undefined): void {
        this._dtoDecorator = decorate;
    }

    private _toDto(reg: JobRegistration): JobDto {
        const dto = this._baseDto(reg);
        return this._dtoDecorator ? this._dtoDecorator(dto) : dto;
    }

    private _baseDto(reg: JobRegistration): JobDto {
        return {
            id: reg.id,
            name: reg.options.name ?? 'unnamed',
            description: reg.options.description ?? reg.options.name ?? 'unnamed',
            group: reg.options.group,
            tags: [...(reg.options.tags ?? [])],
            status: reg.status,
            schedule: reg.options.schedule,
            timeZone: reg.options.schedule ? reg.options.timeZone : undefined,
            interval: reg.options.interval,
            enabled: reg.options.enabled !== false,
            maxRetries: reg.options.maxRetries ?? 1,
            retryDelay: reg.options.retryDelay ?? '5s',
            retryStrategy: reg.options.retryStrategy ?? 'exponential',
            timeout: reg.options.timeout,
            overlapPolicy: reg.options.overlapPolicy ?? 'skip',
            maxConcurrentRuns: maxConcurrentRunsOf(reg.options),
            currentExecutionId: reg.currentExecutionId ?? null,
            runningExecutionIds: Array.from(reg.runs.values()).map((r) => r.executionId).filter(Boolean),
            activeRuns: reg.runs.size,
            queued: reg.queued,
            nextRunAt: reg.nextRunAt,
            lastRunAt: reg.lastRunAt,
            lastRunStatus: reg.lastRunStatus,
            lastRunDuration: reg.lastRunDuration,
            historyRetention: this._historyRetentionInfo(reg.options),
            ...(reg.job.params?.length ? { params: reg.job.params } : {}),
            origin: 'code',
        };
    }

    private _startTimer(reg: JobRegistration, runNow = false): void {
        if (reg.options.schedule) {
            this._startCronTimer(reg);
        } else if (reg.options.interval) {
            this._startIntervalTimer(reg, runNow);
        }
    }

    private _startCronTimer(reg: JobRegistration): void {
        const scheduleNext = (fired?: Date) => {
            if (!this._running || reg.status !== 'active') return;

            try {
                const nextDate = nextCronOccurrence(reg.options.schedule!, fired, Date.now(), reg.options.timeZone);
                reg.nextRunAt = nextDate.toISOString();

                const delay = nextDate.getTime() - Date.now();
                reg.timer = setTimeout(() => {
                    if (reg.status !== 'active' || !this._running) return;
                    // The next occurrence is computed from this one, before the run, so an early tick never repeats it
                    scheduleNext(nextDate);
                    this._handleTimerFire(reg);
                }, Math.max(delay, 0));
                reg.timerType = 'cron';
            } catch {
                // Invalid cron expression — stop scheduling
            }
        };

        scheduleNext();
    }

    private _startIntervalTimer(reg: JobRegistration, runNow = false): void {
        const ms = parseInterval(reg.options.interval!);
        if (ms === null) return;

        // Keep the rhythm across restarts and pauses: due one interval after the last run
        const now = Date.now();
        const lastRun = reg.lastRunAt ? new Date(reg.lastRunAt).getTime() : NaN;
        let due = Number.isNaN(lastRun) ? now + ms : lastRun + ms;
        if (due <= now || runNow) due = now;
        reg.nextRunAt = new Date(due).toISOString();

        const fire = () => {
            if (reg.status !== 'active' || !this._running) return;
            reg.nextRunAt = new Date(Date.now() + ms).toISOString();
            this._handleTimerFire(reg);
        };
        reg.timer = setTimeout(() => {
            if (reg.status !== 'active' || !this._running) return;
            // Then every interval from this run on
            reg.timer = setInterval(fire, ms);
            reg.timerType = 'interval';
            fire();
        }, due - now);
        reg.timerType = 'cron'; // a one-off timeout until the first run
    }

    /** A due run from a timer or the run on start: the overlap policy decides when the job is full. */
    private _handleTimerFire(reg: JobRegistration): void {
        const attempt = this._tryStart(reg);
        if (attempt.state === 'started') attempt.done.catch(() => undefined);
    }

    /**
     * Takes a run slot, synchronously (so two due runs can never both take the last slot):
     * starts a run when fewer than `maxConcurrentRuns` are going, else applies the overlap
     * policy (`skip`: dropped; `queue`: one coalesced pending run; `cancel`: the oldest run is
     * cancelled and the new run waits, queued, until that run has ended, so the limit is never
     * exceeded). Due runs while one is queued merge into it.
     */
    private _tryStart(reg: JobRegistration, params?: Record<string, unknown>): { state: 'started'; done: Promise<void> } | { state: 'queued' | 'skipped' } {
        if (reg.runs.size >= maxConcurrentRunsOf(reg.options)) {
            const policy = reg.options.overlapPolicy ?? 'skip';
            if (policy === 'skip') return { state: 'skipped' };
            if (policy === 'cancel' && !reg.queued) {
                const oldest = Array.from(reg.runs.values()).find((r) => !r.controller.signal.aborted);
                oldest?.controller.abort();
            }
            reg.queued = true;
            reg.queuedParams = params;
            return { state: 'queued' };
        }
        return { state: 'started', done: this._startRun(reg, params) };
    }

    /** The values a run starts with: the given ones (checked) or the defaults (a scheduled or event run); undefined for a job without `params`. */
    private _paramsOf(reg: JobRegistration, given?: Record<string, unknown>): Record<string, unknown> | undefined {
        const list = reg.job.params;
        if (!list) return undefined;
        try {
            return checkParameterValues(list, given);
        } catch {
            // A scheduled run with a required parameter that has no default (the save rule normally prevents it): the job sees what exists
            return Object.fromEntries(list.filter((p) => p.default !== undefined && p.default !== null).map((p) => [p.name, p.default]));
        }
    }

    /** Starts a run in a new slot; the slot is held until the run (with its retries) ends. */
    private _startRun(reg: JobRegistration, params?: Record<string, unknown>): Promise<void> {
        const run: JobRun = { id: randomUUID(), executionId: '', controller: new AbortController(), params: this._paramsOf(reg, params) };
        reg.runs.set(run.id, run);
        this._syncCurrent(reg);
        // Runs synchronously up to its first await, so the run's execution id is set on return
        // The slot is released BEFORE the final attempt is saved and announced, so whoever hears that the run ended (a handler of
        // `job:completed`, a waiter that reads the final status) can trigger the job again without the overlap policy skipping it
        return this._runWithRetriesAsync(reg, run).then(
            async (final) => {
                this._releaseSlot(reg, run);
                this._drainQueue(reg);
                if (final) await this._finishAttemptAsync(reg, run, final);
            },
            (err) => {
                this._releaseSlot(reg, run);
                this._drainQueue(reg);
                throw err;
            },
        );
    }

    private _releaseSlot(reg: JobRegistration, run: JobRun): void {
        if (reg.runs.delete(run.id)) this._syncCurrent(reg);
    }

    /** Starts the queued run once a slot is free (also after `maxConcurrentRuns` is raised). */
    private _drainQueue(reg: JobRegistration): void {
        if (!reg.queued) return;
        if (reg.runs.size >= maxConcurrentRunsOf(reg.options)) return;
        reg.queued = false;
        const params = reg.queuedParams;
        reg.queuedParams = undefined;
        this._startRun(reg, params).catch(() => undefined);
    }

    /** `currentExecutionId` / `currentAbortController`: the newest executing run. */
    private _syncCurrent(reg: JobRegistration): void {
        const executing = Array.from(reg.runs.values()).filter((r) => r.executionId);
        const newest = executing[executing.length - 1];
        reg.currentExecutionId = newest?.executionId;
        reg.currentAbortController = newest?.controller;
    }

    /** Cancels every run of the job and drops a queued one. */
    private _cancelAll(reg: JobRegistration): void {
        reg.queued = false;
        reg.queuedParams = undefined;
        for (const run of reg.runs.values()) run.controller.abort();
    }

    /** One run: its first attempt and its retries. The slot is held during the retry delays too. */
    private async _runWithRetriesAsync(reg: JobRegistration, run: JobRun): Promise<ExecutedAttempt | undefined> {
        for (let retryAttempt = 0; ; retryAttempt++) {
            const outcome = await this._executeAttemptAsync(reg, run, retryAttempt);
            const maxRetries = reg.options.maxRetries ?? 1;
            // The last attempt is returned unsaved: the caller releases the slot first, then finishes it
            if (outcome.status !== 'failed' || run.controller.signal.aborted || retryAttempt >= maxRetries) return outcome;
            await this._finishAttemptAsync(reg, run, outcome);

            const baseDelay = parseInterval(reg.options.retryDelay ?? '5s') ?? 5000;
            const strategy = reg.options.retryStrategy ?? 'exponential';
            const delay = strategy === 'fixed' ? baseDelay
                : strategy === 'linear' ? baseDelay * (retryAttempt + 1)
                : baseDelay * Math.pow(2, retryAttempt);
            this._broadcast({
                type: 'job:retrying',
                jobId: reg.id,
                executionId: outcome.executionId,
                attempt: retryAttempt + 1,
                maxRetries,
                delayMs: delay,
            });
            if (!(await sleepUnlessAborted(delay, run.controller.signal))) return undefined;
        }
    }

    private async _executeAttemptAsync(
        reg: JobRegistration,
        run: JobRun,
        retryAttempt: number,
    ): Promise<ExecutedAttempt> {
        const executionId = randomUUID();
        const abortController = new AbortController();
        // Cancelling the run (cancel, stop, the cancel policy) aborts its current attempt
        const onRunAbort = () => abortController.abort();
        run.controller.signal.addEventListener('abort', onRunAbort, { once: true });
        if (run.controller.signal.aborted) abortController.abort();

        run.executionId = executionId;
        this._syncCurrent(reg);

        const execution: JobExecution = {
            id: executionId,
            jobId: reg.id,
            jobName: reg.options.name ?? 'unnamed',
            status: 'running',
            startedAt: new Date().toISOString(),
            logs: [],
            retryAttempt,
            properties: {},
        };

        const context = new CliJobExecutionContext(run.params);
        context.executionId = executionId;
        if (run.params && Object.keys(run.params).length) context.properties.params = run.params;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        let finalStatus: JobExecutionStatus = 'completed';
        let error: string | undefined;

        try {
            await this._storage.saveExecution(execution);
            this._broadcast({
                type: 'job:started',
                jobId: reg.id,
                executionId,
                timestamp: execution.startedAt,
            });

            if (reg.options.timeout) {
                const timeoutMs = parseInterval(reg.options.timeout);
                if (timeoutMs !== null) {
                    timeoutTimer = setTimeout(() => {
                        timedOut = true;
                        abortController.abort();
                    }, timeoutMs);
                }
            }

            try {
                await reg.job.executeAsync(context, abortController.signal);
                // A job may return without throwing once it saw the abort
                if (abortController.signal.aborted) finalStatus = timedOut ? 'timed_out' : 'cancelled';
            } catch (err: unknown) {
                if (abortController.signal.aborted) {
                    finalStatus = timedOut ? 'timed_out' : 'cancelled';
                } else {
                    finalStatus = 'failed';
                    error = err instanceof Error ? err.message : String(err);
                }
            }
        } finally {
            if (timeoutTimer) clearTimeout(timeoutTimer);
            run.controller.signal.removeEventListener('abort', onRunAbort);
        }

        const completedAt = new Date();
        const duration = completedAt.getTime() - new Date(execution.startedAt).getTime();

        execution.status = finalStatus;
        execution.completedAt = completedAt.toISOString();
        execution.duration = duration;
        execution.error = error;
        execution.logs = context.logEntries;
        execution.properties = { ...context.properties };
        return { status: finalStatus, executionId, execution, discarded: context.discarded, duration, error };
    }

    /** Saves the finished attempt, records it on the job and announces it. For the last attempt of a run it comes after the slot is released. */
    private async _finishAttemptAsync(reg: JobRegistration, run: JobRun, attempt: ExecutedAttempt): Promise<void> {
        const { execution, status: finalStatus, executionId, duration, error } = attempt;
        await this._saveFinished(execution, attempt.discarded);

        // Executing no more: during a retry delay the run keeps its slot without an execution
        run.executionId = '';
        this._syncCurrent(reg);

        reg.lastRunAt = execution.startedAt;
        reg.lastRunStatus = finalStatus;
        reg.lastRunDuration = duration;

        // Persist state; a store failure must not leave the job looking busy or stop its retries
        await this._persistState(reg).catch((err) => console.error(`Saving the state of job ${reg.id} failed:`, err));

        if (finalStatus === 'completed') {
            this._broadcast({ type: 'job:completed', jobId: reg.id, executionId, duration });
        } else if (finalStatus === 'failed') {
            this._broadcast({ type: 'job:failed', jobId: reg.id, executionId, error });
        } else if (finalStatus === 'cancelled') {
            this._broadcast({ type: 'job:cancelled', jobId: reg.id, executionId });
        } else if (finalStatus === 'timed_out') {
            this._broadcast({ type: 'job:timed_out', jobId: reg.id, executionId, timeout: reg.options.timeout });
        }
    }

    private _stopTimer(reg: JobRegistration): void {
        if (reg.timer !== undefined) {
            if (reg.timerType === 'interval') {
                clearInterval(reg.timer);
            } else {
                clearTimeout(reg.timer);
            }
            reg.timer = undefined;
            reg.timerType = undefined;
        }
        reg.nextRunAt = undefined;
    }

    /**
     * Saves the finished run, or deletes a discarded one (failed runs are always kept). When the store refuses the
     * run's properties (a value that does not serialize), the run is saved without them, so it never stays "running".
     */
    private async _saveFinished(execution: JobExecution, discard: boolean): Promise<void> {
        try {
            const discarded =
                discard && execution.status === 'completed' && (await deleteJobExecution(this._storage, execution.id));
            if (!discarded) await this._storage.saveExecution(execution);
        } catch (err) {
            if (!execution.properties || Object.keys(execution.properties).length === 0) throw err;
            console.error(`Saving execution ${execution.id} of job ${execution.jobId} failed; saving it without its properties:`, err);
            execution.properties = {};
            execution.logs = [
                ...(execution.logs ?? []),
                {
                    timestamp: new Date().toISOString(),
                    level: 'error',
                    message: `The run's properties could not be saved: ${err instanceof Error ? err.message : String(err)}`,
                },
            ];
            await this._storage.saveExecution(execution);
        }
    }

    private async _persistState(reg: JobRegistration): Promise<void> {
        await this._storage.saveJobState(reg.id, {
            status: reg.status,
            lastRunAt: reg.lastRunAt,
            updatedAt: new Date().toISOString(),
        });
    }

    /** Publishes a lifecycle event without waiting for in-process handlers (the bus never rejects). */
    private _broadcast(message: { type: string } & Record<string, unknown>): void {
        const { type, ...data } = message;
        void this.publishEvent(type, data);
    }
}

/** Typed error thrown by the scheduler, carrying an error code and HTTP status. */
export class JobError extends Error {
    readonly code: string;
    readonly statusCode: number;

    constructor(message: string, code: string, statusCode: number, readonly field?: string) {
        super(message);
        this.code = code;
        this.statusCode = statusCode;
        this.name = 'JobError';
    }
}
