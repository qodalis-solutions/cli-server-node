/** Records, permissions and caller of the reports plugin (the parts of contract sections 6, 9-11 that are not the engine's model). */
import type { DataExplorerCaller } from '@qodalis/cli-server-abstractions';
import type { ReportChartData, ReportDatasetResult, ReportRun, ReportRunStatus, ReportStat, ReportTrigger } from './model';

export const ReportsPermissions = {
    Read: 'reports:read',
    Run: 'reports:run',
    Write: 'reports:write',
    Schedule: 'reports:schedule',
    Admin: 'reports:admin',
} as const;

/** Who acts: the signed-in user with their permissions, or (a server without sign-in, a job) code that may do everything. */
export interface ReportsCaller {
    name?: string;
    userId?: string;
    signedIn: boolean;
    can(permission: string): boolean;
    /** The caller as the data explorer service knows them (`canQuery`). */
    explorer: DataExplorerCaller;
    ip?: string;
}

export const SYSTEM_CALLER: ReportsCaller = { signedIn: false, can: () => true, explorer: {} };

export type ScheduleDelivery = { kind: 'hook' } | { kind: 'messaging'; channel: 'email' | 'sms' | 'push' | 'chat'; to: string[]; attach: boolean } | null;

export interface ReportSchedule {
    id: string;
    reportId: string;
    name: string;
    /** Five fields. */
    cron: string;
    timeZone: string;
    /** Parameter values as the run takes them (presets are resolved at run time in `timeZone`). */
    params: Record<string, unknown>;
    formats: string[];
    delivery: ScheduleDelivery;
    enabled: boolean;
    lastRunAt: string | null;
    lastRunId: string | null;
    lastStatus: string | null;
    createdAt: string;
    updatedAt: string;
}

/** A file made by a scheduled run, as the delivery hook gets it. */
export interface DeliveredFile {
    format: string;
    name: string;
    size: number;
    contentType: string;
    bytes: Buffer;
    /** A signed link to the stored file. */
    url: string;
}

/** The host's own delivery of a scheduled run (`delivery: { kind: 'hook' }`). */
export interface ICliReportDelivery {
    deliver(run: ReportRun, files: DeliveredFile[], schedule: ReportSchedule): void | Promise<void>;
}

/** The request of a run handed to a worker (contract section 18). */
export interface ReportWork {
    kind: 'export' | 'schedule';
    format?: string;
    params: Record<string, unknown>;
    timeZone: string;
    dataset?: string;
    block?: string;
    separator?: string;
    /** An export of a stored run reuses its rows. */
    sourceRunId?: string;
    scheduleId?: string;
    user?: string;
    userId?: string;
    queuedAt: string;
    error?: { code: string; message: string };
}

/** A worker process alive in the shared store: the formats it can export, refreshed every minute. */
export interface ReportWorker {
    id: string;
    formats: string[];
    at: string;
}

/** What a stored run keeps besides its columns: counts, errors, stats, charts and texts (section 6: no rows). */
export interface RunSummary {
    reportTitle: string;
    datasets: Record<string, Omit<ReportDatasetResult, 'rows'>>;
    stats: Record<string, ReportStat>;
    charts: Record<string, ReportChartData>;
    texts: Record<string, string>;
    /** Set while a run is handed to a worker, and kept to say how it ended. */
    work?: ReportWork;
}

/** A run as stored: `data` (rows by dataset) only when it was exported or scheduled. */
export interface StoredRun {
    id: string;
    reportId: string;
    reportVersion: number;
    status: ReportRunStatus;
    trigger: ReportTrigger;
    user: string | null;
    params: Record<string, unknown>;
    timeZone: string;
    startedAt: string;
    duration: number;
    summary: RunSummary;
    data: Record<string, unknown[][]> | null;
    files: ReportRun['files'];
}

export function toStoredRun(run: ReportRun, keepRows: boolean): StoredRun {
    return {
        id: run.id,
        reportId: run.reportId,
        reportVersion: run.reportVersion,
        status: run.status,
        trigger: run.trigger,
        user: run.user ?? null,
        params: run.params,
        timeZone: run.timeZone,
        startedAt: run.startedAt,
        duration: run.duration,
        summary: {
            reportTitle: run.reportTitle,
            datasets: Object.fromEntries(Object.entries(run.datasets).map(([id, d]) => [id, { columns: d.columns, rowCount: d.rowCount, truncated: d.truncated, ...(d.error ? { error: d.error } : {}) }])),
            stats: run.stats,
            charts: run.charts,
            texts: run.texts,
        },
        data: keepRows ? Object.fromEntries(Object.entries(run.datasets).map(([id, d]) => [id, d.rows])) : null,
        files: run.files,
    };
}

/** The run back from its stored form; without rows `rowsKept` is false and the datasets have no rows. */
export function fromStoredRun(s: StoredRun): ReportRun {
    return {
        id: s.id,
        reportId: s.reportId,
        reportVersion: s.reportVersion,
        reportTitle: s.summary.reportTitle,
        params: s.params,
        timeZone: s.timeZone,
        status: s.status,
        startedAt: s.startedAt,
        duration: s.duration,
        ...(s.user ? { user: s.user } : {}),
        trigger: s.trigger,
        datasets: Object.fromEntries(Object.entries(s.summary.datasets).map(([id, d]) => [id, { ...d, rows: s.data?.[id] ?? [] }])),
        charts: s.summary.charts,
        stats: s.summary.stats,
        texts: s.summary.texts,
        files: s.files,
        rowsKept: s.data !== null,
    };
}
