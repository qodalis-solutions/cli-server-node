import type { ReportDefinition } from './model';
import type { ReportSchedule, ReportWorker, StoredRun } from './records';

/** The reports plugin's storage: in memory (default) or a database's tables (`QcliReports*`, contract section 9). */
export interface ReportsStore {
    readonly kind: 'memory' | 'database';
    /** Resolves once the store is usable (the tables exist). */
    readonly ready: Promise<void>;

    /** A shared setting (database stores): the value stored under `name`, inserting `value` first when there is none (atomic: two processes get the same one). */
    getOrCreateSetting?(name: string, value: string): Promise<string>;

    // UI report definitions
    listDefinitions(): Promise<ReportDefinition[]>;
    getDefinition(id: string): Promise<ReportDefinition | undefined>;
    /** Inserts (`expectedVersion` undefined) or updates when the stored version is `expectedVersion`; false when it is not (stale) or the id exists on insert. */
    saveDefinition(definition: ReportDefinition, expectedVersion?: number): Promise<boolean>;
    deleteDefinition(id: string): Promise<boolean>;

    // Runs
    saveRun(run: StoredRun): Promise<void>;
    /** Replaces the files list of a stored run (and its rows when given). */
    updateRun(id: string, changes: { files?: StoredRun['files']; data?: StoredRun['data'] }): Promise<void>;
    getRun(id: string): Promise<StoredRun | undefined>;
    /** A report's runs, newest first. */
    listRuns(reportId: string, skip: number, take: number): Promise<{ items: StoredRun[]; total: number }>;
    /** Deletes the runs started before `iso` (or all of a report's with `reportId`); returns their ids (for their files). */
    deleteRuns(filter: { before?: string; reportId?: string }): Promise<string[]>;

    /** Overwrites a stored run (a run handed to a worker finishing: status, summary, rows, files). */
    replaceRun(run: StoredRun): Promise<void>;
    /** The runs handed to workers in these statuses (`queued`, `running`), oldest first. */
    listWork(statuses: Array<'queued' | 'running'>, limit: number): Promise<StoredRun[]>;
    /** Takes a `queued` run for `worker`; true when this call took it (atomic: two workers never both win). */
    claimRun(id: string, worker: string): Promise<boolean>;

    // Workers (the heartbeat of processes that run the background work)
    saveWorker(worker: ReportWorker): Promise<void>;
    deleteWorker(id: string): Promise<void>;
    listWorkers(): Promise<ReportWorker[]>;

    // Schedules
    listSchedules(reportId?: string): Promise<ReportSchedule[]>;
    getSchedule(id: string): Promise<ReportSchedule | undefined>;
    saveSchedule(schedule: ReportSchedule): Promise<void>;
    deleteSchedule(id: string): Promise<boolean>;

    // Favorites
    listFavorites(userId: string): Promise<string[]>;
    setFavorite(userId: string, reportId: string, favorite: boolean): Promise<void>;
    deleteFavorites(reportId: string): Promise<void>;
}
