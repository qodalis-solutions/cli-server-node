import type { ReportDefinition } from './model';
import type { ReportSchedule, ReportWorker, StoredRun } from './records';
import type { ReportsStore } from './store';
import { upgradeDefinition } from './upgrade';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** A copy in the current shape (definitions saved before data providers existed are upgraded). */
const read = (d: ReportDefinition): ReportDefinition => upgradeDefinition(clone(d));

/** Keeps everything in memory (lost on a restart). */
export class MemoryReportsStore implements ReportsStore {
    readonly kind = 'memory' as const;
    readonly ready = Promise.resolve();
    private readonly definitions = new Map<string, ReportDefinition>();
    private readonly runs = new Map<string, StoredRun>();
    private readonly schedules = new Map<string, ReportSchedule>();
    private readonly workers = new Map<string, ReportWorker>();
    private readonly claims = new Map<string, string>();
    private readonly favorites = new Map<string, Set<string>>();

    async listDefinitions() {
        return [...this.definitions.values()].map(read);
    }
    async getDefinition(id: string) {
        const d = this.definitions.get(id);
        return d ? read(d) : undefined;
    }
    async saveDefinition(definition: ReportDefinition, expectedVersion?: number) {
        const current = this.definitions.get(definition.id);
        if (expectedVersion === undefined ? current !== undefined : current?.version !== expectedVersion) return false;
        this.definitions.set(definition.id, clone(definition));
        return true;
    }
    async deleteDefinition(id: string) {
        return this.definitions.delete(id);
    }

    async saveRun(run: StoredRun) {
        this.runs.set(run.id, clone(run));
    }
    async updateRun(id: string, changes: { files?: StoredRun['files']; data?: StoredRun['data'] }) {
        const r = this.runs.get(id);
        if (!r) return;
        if (changes.files) r.files = clone(changes.files);
        if (changes.data !== undefined) r.data = clone(changes.data);
    }
    async replaceRun(run: StoredRun) {
        if (this.runs.has(run.id)) this.runs.set(run.id, clone(run));
    }
    async listWork(statuses: Array<'queued' | 'running'>, limit: number) {
        return [...this.runs.values()].filter((r) => (statuses as string[]).includes(r.status)).sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0)).slice(0, limit).map(clone);
    }
    async claimRun(id: string, worker: string) {
        const r = this.runs.get(id);
        if (!r || r.status !== 'queued') return false;
        r.status = 'running';
        this.claims.set(id, worker);
        return true;
    }
    async saveWorker(worker: ReportWorker) {
        this.workers.set(worker.id, clone(worker));
    }
    async deleteWorker(id: string) {
        this.workers.delete(id);
    }
    async listWorkers() {
        return [...this.workers.values()].map(clone);
    }
    async getRun(id: string) {
        const r = this.runs.get(id);
        return r ? clone(r) : undefined;
    }
    async listRuns(reportId: string, skip: number, take: number) {
        const all = [...this.runs.values()].filter((r) => r.reportId === reportId).sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
        return { items: all.slice(skip, skip + take).map(clone), total: all.length };
    }
    async deleteRuns(filter: { before?: string; reportId?: string }) {
        const ids: string[] = [];
        for (const r of this.runs.values()) {
            if ((filter.before !== undefined && r.startedAt < filter.before) || (filter.reportId !== undefined && r.reportId === filter.reportId)) ids.push(r.id);
        }
        for (const id of ids) this.runs.delete(id);
        return ids;
    }

    async listSchedules(reportId?: string) {
        return [...this.schedules.values()].filter((s) => reportId === undefined || s.reportId === reportId).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).map(clone);
    }
    async getSchedule(id: string) {
        const s = this.schedules.get(id);
        return s ? clone(s) : undefined;
    }
    async saveSchedule(schedule: ReportSchedule) {
        this.schedules.set(schedule.id, clone(schedule));
    }
    async deleteSchedule(id: string) {
        return this.schedules.delete(id);
    }

    async listFavorites(userId: string) {
        return [...(this.favorites.get(userId) ?? [])];
    }
    async setFavorite(userId: string, reportId: string, favorite: boolean) {
        const set = this.favorites.get(userId) ?? this.favorites.set(userId, new Set()).get(userId)!;
        if (favorite) set.add(reportId);
        else set.delete(reportId);
    }
    async deleteFavorites(reportId: string) {
        for (const set of this.favorites.values()) set.delete(reportId);
    }
}
