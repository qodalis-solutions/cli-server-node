import { actorKeys, type FlowActors, type FlowSignalResult, type PageRequest } from '@qodalis/server-abstractions';
import type { FlowTaskRecord } from './tasks/model';
import {
    ACTIVE_RUN_STATUSES,
    CLAIM_CANDIDATE_FACTOR,
    FINISHED_RUN_STATUSES,
    FlowNameTakenError,
    MEMORY_FINISHED_RUN_CAP,
    PRUNE_BATCH_SIZE,
    SLOT_RUN_STATUSES,
    type FlowActionRecord,
    type FlowTaskMine,
    type FlowTaskQuery,
    type FlowListQuery,
    type FlowListRow,
    type FlowPage,
    type FlowRecord,
    type FlowRunListRow,
    type FlowRunQuery,
    type FlowRunRecord,
    type FlowRunState,
    type FlowRunStepRecord,
    type FlowRunStatus,
    type FlowStatsQuery,
    type FlowStatsRows,
    type FlowEventWaitRow,
    type FlowEventWaitCount,
    type FlowStatePatch,
    type FlowsStore,
    type FlowTriggerError, type FlowTriggerRow,
    type FlowVersionListRow,
    type FlowVersionRecord,
} from './store';

/** What persistence would do: callers never share objects with the store. */
const copy = <T>(value: T): T => (value === undefined ? value : (structuredClone(value) as T));
const page = <T>(all: T[], paging: PageRequest): FlowPage<T> => ({ items: all.slice(paging.skip, paging.skip + paging.size), total: all.length });

function listRow(flow: FlowRecord): FlowListRow {
    const { draft: _draft, draftRevision: _revision, ...row } = copy(flow);
    return row;
}

function runListRow(run: FlowRunRecord): FlowRunListRow {
    const { trigger: _t, input: _i, state: _s, output: _o, draftDefinition: _d, dedupKey: _k, claimToken: _c, leaseUntil: _l, ...row } = copy(run);
    return { ...row, debug: row.debug === true, waitKind: row.waitKind ?? null, waitNodeId: row.waitNodeId ?? null, waitSince: row.waitSince ?? null, waitRef: row.waitRef ?? null, waitDetail: row.waitDetail ?? null, waitData: row.waitData ?? null };
}

/**
 * Flows in memory (lost on a restart; the default without a `database` setting). Keeps the 1,000 newest finished
 * runs and their steps. Methods are `async` and each runs to completion without awaiting inside, so they are atomic.
 */
export class MemoryFlowsStore implements FlowsStore {
    readonly kind = 'memory' as const;
    private readonly flows = new Map<string, FlowRecord>();
    private readonly versions = new Map<string, Map<number, FlowVersionRecord>>();
    private readonly runs = new Map<string, FlowRunRecord>();
    /** Signals that came before their step parked (see `signalRun`). */
    private readonly pendingSignals = new Map<string, Array<{ nodeId: string; visit: number; result: FlowSignalResult }>>();
    private readonly steps = new Map<string, Map<number, FlowRunStepRecord>>();
    private readonly dedup = new Map<string, string>();
    private readonly actions = new Map<string, FlowActionRecord>();
    private readonly tasks = new Map<string, FlowTaskRecord>();
    private readonly eventWaits = new Map<string, FlowEventWaitRow>();

    async ready(): Promise<void> {}
    async close(): Promise<void> {}

    // ------------------------------------------------------------------ tasks

    private static matches(task: FlowTaskRecord, mine: FlowTaskMine): boolean {
        if (task.claimedBy?.id === mine.userId) return true;
        const have = new Set(mine.keys.map((k) => `${k.kind}:${k.value}`));
        return actorKeys(task.actors).some((k) => have.has(`${k.kind}:${k.value}`));
    }

    async insertTask(task: FlowTaskRecord): Promise<boolean> {
        if ([...this.tasks.values()].some((t) => t.runId === task.runId && t.nodeId === task.nodeId && t.visit === task.visit)) return false;
        // A task made for a run that ended meanwhile is closed at once
        const ended = FINISHED_RUN_STATUSES.includes(this.runs.get(task.runId)?.status as never);
        this.tasks.set(task.id, ended ? { ...copy(task), status: 'cancelled', completedAt: task.createdAt, remindAt: null } : copy(task));
        return true;
    }

    async getTask(id: string): Promise<FlowTaskRecord | undefined> {
        const t = this.tasks.get(id);
        return t ? copy(t) : undefined;
    }

    async getTaskByVisit(runId: string, nodeId: string, visit: number): Promise<FlowTaskRecord | undefined> {
        const t = [...this.tasks.values()].find((x) => x.runId === runId && x.nodeId === nodeId && x.visit === visit);
        return t ? copy(t) : undefined;
    }

    async listTasks(query: FlowTaskQuery): Promise<FlowPage<FlowTaskRecord>> {
        const statuses = query.status === undefined ? undefined : Array.isArray(query.status) ? query.status : [query.status];
        const rows = [...this.tasks.values()]
            .map((t) => (query.now && t.status === 'open' && t.dueAt && t.dueAt <= query.now ? { ...t, status: 'expired' as const } : t))
            .filter((t) => !statuses || statuses.includes(t.status))
            .filter((t) => !query.flow || t.flowId === query.flow || t.flowName === query.flow)
            .filter((t) => !query.run || t.runId === query.run)
            .filter((t) => !query.mine || MemoryFlowsStore.matches(t, query.mine))
            .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1));
        return page(rows.map(copy), query.paging);
    }

    async countTasks(mine: FlowTaskMine, now?: string): Promise<{ open: number; claimedByMe: number; claimedByOthers: number }> {
        const open = [...this.tasks.values()].filter((t) => t.status === 'open' && !(now && t.dueAt && t.dueAt <= now) && MemoryFlowsStore.matches(t, mine));
        return { open: open.length, claimedByMe: open.filter((t) => t.claimedBy?.id === mine.userId).length, claimedByOthers: open.filter((t) => t.claimedBy && t.claimedBy.id !== mine.userId).length };
    }

    async openTaskPermissions(): Promise<string[]> {
        return [...new Set([...this.tasks.values()].filter((t) => t.status === 'open' && t.actors.permission).map((t) => t.actors.permission as string))];
    }

    async claimTask(id: string, by: { id: string; name: string }, at: string): Promise<boolean> {
        const t = this.tasks.get(id);
        if (!t || t.status !== 'open' || (t.claimedBy && t.claimedBy.id !== by.id)) return false;
        t.claimedBy = { ...by };
        t.claimedAt = at;
        return true;
    }

    async releaseTask(id: string, byId: string | null): Promise<boolean> {
        const t = this.tasks.get(id);
        if (!t || t.status !== 'open' || !t.claimedBy || (byId !== null && t.claimedBy.id !== byId)) return false;
        t.claimedBy = null;
        t.claimedAt = null;
        return true;
    }

    async completeTask(id: string, by: { id: string; name: string }, done: { outcome: string; values: Record<string, unknown> | null; comment: string | null }, at: string): Promise<boolean> {
        const t = this.tasks.get(id);
        if (!t || t.status !== 'open' || (t.claimedBy && t.claimedBy.id !== by.id)) return false;
        Object.assign(t, { status: 'completed', completedBy: { ...by }, completedAt: at, outcome: done.outcome, values: done.values ? copy(done.values) : null, comment: done.comment, remindAt: null });
        return true;
    }

    async closeTask(id: string, status: 'cancelled' | 'expired', at: string): Promise<boolean> {
        const t = this.tasks.get(id);
        if (!t || t.status !== 'open') return false;
        Object.assign(t, { status, completedAt: at, remindAt: null });
        return true;
    }

    async closeTasksOfRun(runId: string, at: string): Promise<FlowTaskRecord[]> {
        const closed: FlowTaskRecord[] = [];
        for (const t of this.tasks.values()) {
            if (t.runId !== runId || t.status !== 'open') continue;
            Object.assign(t, { status: 'cancelled', completedAt: at, remindAt: null });
            closed.push(copy(t));
        }
        return closed;
    }

    async reassignTask(id: string, actors: FlowActors): Promise<boolean> {
        const t = this.tasks.get(id);
        if (!t || t.status !== 'open') return false;
        t.actors = copy(actors);
        t.claimedBy = null;
        t.claimedAt = null;
        return true;
    }

    async dueTasks(now: string, limit: number): Promise<FlowTaskRecord[]> {
        return [...this.tasks.values()].filter((t) => t.status === 'open' && t.dueAt !== null && t.dueAt <= now).sort((a, b) => (a.dueAt as string).localeCompare(b.dueAt as string)).slice(0, limit).map(copy);
    }

    async remindableTasks(now: string, limit: number): Promise<FlowTaskRecord[]> {
        return [...this.tasks.values()].filter((t) => t.status === 'open' && t.remindAt !== null && t.remindAt <= now).slice(0, limit).map(copy);
    }

    async clearRemind(id: string): Promise<void> {
        const t = this.tasks.get(id);
        if (t) t.remindAt = null;
    }

    // ------------------------------------------------------------------ custom actions

    async listActions(query: { q?: string; paging: PageRequest }): Promise<FlowPage<FlowActionRecord>> {
        const needle = query.q?.trim().toLowerCase();
        const rows = [...this.actions.values()].filter((a) => !needle || a.name.toLowerCase().includes(needle) || a.title.toLowerCase().includes(needle)).sort((a, b) => a.name.localeCompare(b.name));
        return page(rows.map(copy), query.paging);
    }

    async allActions(): Promise<FlowActionRecord[]> {
        return [...this.actions.values()].sort((a, b) => a.name.localeCompare(b.name)).map(copy);
    }

    async getAction(idOrName: string): Promise<FlowActionRecord | undefined> {
        const found = this.actions.get(idOrName) ?? [...this.actions.values()].find((a) => a.name === idOrName);
        return found ? copy(found) : undefined;
    }

    async insertAction(action: FlowActionRecord): Promise<void> {
        if ([...this.actions.values()].some((a) => a.name === action.name)) throw new FlowNameTakenError(action.name);
        this.actions.set(action.id, copy(action));
    }

    async updateAction(action: FlowActionRecord, expectedRevision: number): Promise<boolean> {
        const current = this.actions.get(action.id);
        if (!current || current.revision !== expectedRevision) return false;
        this.actions.set(action.id, { ...copy(action), revision: expectedRevision + 1, createdAt: current.createdAt, createdBy: current.createdBy });
        return true;
    }

    async deleteAction(id: string): Promise<void> {
        this.actions.delete(id);
    }

    async actionStamp(): Promise<{ count: number; latest: string | null }> {
        let latest: string | null = null;
        for (const a of this.actions.values()) if (latest === null || a.updatedAt > latest) latest = a.updatedAt;
        return { count: this.actions.size, latest };
    }

    // ------------------------------------------------------------------ flows

    async listFlows(query: FlowListQuery): Promise<FlowPage<FlowListRow>> {
        const needle = query.q?.trim().toLowerCase();
        const rows = [...this.flows.values()]
            .filter((f) => !needle || f.name.toLowerCase().includes(needle) || f.title.toLowerCase().includes(needle))
            .filter((f) => query.enabled === undefined || f.enabled === query.enabled)
            .filter((f) => !query.scope || (f.scope?.plugin === query.scope.plugin && f.scope?.id === query.scope.id))
            .filter((f) => !query.origin || (query.origin === 'ui' || query.origin === 'code' ? f.origin === query.origin : f.originSource === query.origin))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            .map(listRow);
        return page(rows, query.paging);
    }

    async listTriggerFlows(): Promise<FlowTriggerRow[]> {
        return [...this.flows.values()]
            .filter((f) => f.enabled && f.publishedVersion !== null)
            .map((f) => ({ id: f.id, name: f.name, publishedVersion: f.publishedVersion as number, trigger: copy(f.trigger), limits: { ...f.limits }, hasTriggerError: !!f.lastTriggerError }));
    }

    async getFlow(idOrName: string): Promise<FlowRecord | undefined> {
        const byId = this.flows.get(idOrName);
        if (byId) return copy(byId);
        for (const flow of this.flows.values()) if (flow.name === idOrName) return copy(flow);
        return undefined;
    }

    private nameTaken(name: string, exceptId: string): boolean {
        for (const flow of this.flows.values()) if (flow.name === name && flow.id !== exceptId) return true;
        return false;
    }

    async insertFlow(flow: FlowRecord): Promise<void> {
        if (this.flows.has(flow.id)) throw new Error(`flow ${flow.id} exists`);
        if (this.nameTaken(flow.name, flow.id)) throw new FlowNameTakenError(flow.name);
        this.flows.set(flow.id, copy(flow));
    }

    async updateFlow(flow: FlowRecord, expectedRevision: number): Promise<boolean> {
        const current = this.flows.get(flow.id);
        if (!current || current.draftRevision !== expectedRevision) return false;
        if (this.nameTaken(flow.name, flow.id)) throw new FlowNameTakenError(flow.name);
        this.flows.set(flow.id, { ...copy(flow), draftRevision: expectedRevision + 1, createdAt: current.createdAt, createdBy: current.createdBy, lastRun: current.lastRun, lastTriggerError: current.lastTriggerError ?? null });
        return true;
    }

    async recordTriggerError(flowId: string, error: FlowTriggerError, minIntervalMs: number): Promise<boolean> {
        const flow = this.flows.get(flowId);
        if (!flow) return false;
        if (flow.lastTriggerError && Date.parse(error.at) - Date.parse(flow.lastTriggerError.at) < minIntervalMs) return false;
        flow.lastTriggerError = { ...error };
        return true;
    }

    async clearTriggerError(flowIds: string[]): Promise<number> {
        let cleared = 0;
        for (const id of flowIds) {
            const flow = this.flows.get(id);
            if (flow?.lastTriggerError) {
                flow.lastTriggerError = null;
                cleared++;
            }
        }
        return cleared;
    }

    async setFlowState(id: string, patch: FlowStatePatch, stamp: { updatedAt: string; updatedBy?: string | null }): Promise<boolean> {
        const flow = this.flows.get(id);
        if (!flow) return false;
        if (patch.enabled !== undefined) flow.enabled = patch.enabled;
        if (patch.missing !== undefined) flow.missing = patch.missing;
        if (patch.enabledBySource !== undefined) flow.enabledBySource = patch.enabledBySource;
        if (patch.publishedVersion !== undefined) flow.publishedVersion = patch.publishedVersion;
        if (patch.draftChanged !== undefined) flow.hasDraftChanges = patch.draftChanged;
        if (patch.trigger !== undefined) flow.trigger = copy(patch.trigger);
        if (patch.limits !== undefined) flow.limits = { ...patch.limits };
        if (patch.runners !== undefined) flow.runners = patch.runners ? copy(patch.runners) : null;
        if (patch.scope !== undefined) flow.scope = patch.scope ? copy(patch.scope) : null;
        if (patch.contentHash !== undefined) flow.contentHash = patch.contentHash;
        if (patch.origin !== undefined) flow.origin = patch.origin;
        if (patch.originSource !== undefined) flow.originSource = patch.originSource;
        if (patch.originDetail !== undefined) flow.originDetail = patch.originDetail;
        if (patch.recipe !== undefined) flow.recipe = patch.recipe ? copy(patch.recipe) : null;
        flow.updatedAt = stamp.updatedAt;
        if (stamp.updatedBy !== undefined) flow.updatedBy = stamp.updatedBy;
        return true;
    }

    private readonly hooks = new Map<string, string>();

    async flowOfHook(token: string): Promise<string | undefined> {
        return this.hooks.get(token);
    }

    async hookOfFlow(flowId: string): Promise<string | undefined> {
        for (const [token, id] of this.hooks) if (id === flowId) return token;
        return undefined;
    }

    async setHook(flowId: string, token: string, _at: string): Promise<boolean> {
        const owner = this.hooks.get(token);
        if (owner !== undefined && owner !== flowId) return false;
        for (const [t, id] of [...this.hooks]) if (id === flowId) this.hooks.delete(t);
        this.hooks.set(token, flowId);
        return true;
    }

    async deleteFlow(id: string): Promise<void> {
        for (const [token, flowId] of [...this.hooks]) if (flowId === id) this.hooks.delete(token);
        this.flows.delete(id);
        this.versions.delete(id);
        for (const run of [...this.runs.values()]) if (run.flowId === id) this.removeRun(run.id);
    }

    async changeStamp(): Promise<{ count: number; latest: string | null }> {
        let latest: string | null = null;
        for (const flow of this.flows.values()) if (latest === null || flow.updatedAt > latest) latest = flow.updatedAt;
        return { count: this.flows.size, latest };
    }

    // ------------------------------------------------------------------ versions

    async insertVersion(version: FlowVersionRecord): Promise<void> {
        const byNumber = this.versions.get(version.flowId) ?? new Map<number, FlowVersionRecord>();
        if (byNumber.has(version.version)) throw new Error(`version ${version.version} of ${version.flowId} exists`);
        byNumber.set(version.version, copy(version));
        this.versions.set(version.flowId, byNumber);
    }

    async getVersion(flowId: string, version: number): Promise<FlowVersionRecord | undefined> {
        const found = this.versions.get(flowId)?.get(version);
        return found ? copy(found) : undefined;
    }

    async listVersions(flowId: string, paging: PageRequest): Promise<FlowPage<FlowVersionListRow>> {
        const rows = [...(this.versions.get(flowId)?.values() ?? [])]
            .sort((a, b) => b.version - a.version)
            .map(({ definition: _definition, ...row }) => copy(row));
        return page(rows, paging);
    }

    // ------------------------------------------------------------------ runs

    private touchLastRun(run: FlowRunRecord): void {
        const flow = this.flows.get(run.flowId);
        if (!flow) return;
        const at = run.startedAt ?? run.createdAt;
        if (flow.lastRun === null || flow.lastRun.id === run.id || flow.lastRun.startedAt <= at) flow.lastRun = { id: run.id, status: run.status, startedAt: at };
    }

    private removeRun(id: string): void {
        this.pendingSignals.delete(id);
        const run = this.runs.get(id);
        if (run?.dedupKey) this.dedup.delete(run.dedupKey);
        this.runs.delete(id);
        this.steps.delete(id);
        for (const [waitId, w] of [...this.eventWaits]) if (w.runId === id) this.eventWaits.delete(waitId);
        // The tasks go with their run
        for (const [taskId, task] of [...this.tasks]) if (task.runId === id) this.tasks.delete(taskId);
    }

    /** Keeps the newest 1,000 finished runs (by completion). */
    private trim(): void {
        const finished = [...this.runs.values()].filter((r) => FINISHED_RUN_STATUSES.includes(r.status));
        if (finished.length <= MEMORY_FINISHED_RUN_CAP) return;
        finished.sort((a, b) => (a.completedAt ?? a.createdAt).localeCompare(b.completedAt ?? b.createdAt));
        for (const run of finished.slice(0, finished.length - MEMORY_FINISHED_RUN_CAP)) this.removeRun(run.id);
    }

    async runIdOfDedupKey(key: string): Promise<string | undefined> {
        return this.dedup.get(key);
    }

    private add(run: FlowRunRecord): boolean {
        if (this.runs.has(run.id)) throw new Error(`run ${run.id} exists`);
        if (run.dedupKey && this.dedup.has(run.dedupKey)) return false;
        this.runs.set(run.id, copy(run));
        if (run.dedupKey) this.dedup.set(run.dedupKey, run.id);
        this.touchLastRun(run);
        return true;
    }

    async insertRun(run: FlowRunRecord): Promise<boolean> {
        const added = this.add(run);
        if (added) this.trim();
        return added;
    }

    async insertRuns(runs: FlowRunRecord[]): Promise<number> {
        let added = 0;
        for (const run of runs) if (this.add(run)) added++;
        if (added) this.trim();
        return added;
    }

    async activeRunCounts(flowIds?: string[]): Promise<Map<string, number>> {
        const only = flowIds ? new Set(flowIds) : undefined;
        const counts = new Map<string, number>();
        for (const run of this.runs.values()) {
            if (!SLOT_RUN_STATUSES.includes(run.status) || (only && !only.has(run.flowId))) continue;
            counts.set(run.flowId, (counts.get(run.flowId) ?? 0) + 1);
        }
        return counts;
    }

    async runCounts(flowIds: string[]): Promise<Map<string, { queued: number; active: number }>> {
        const only = new Set(flowIds);
        const counts = new Map<string, { queued: number; active: number }>();
        for (const run of this.runs.values()) {
            if (!only.has(run.flowId) || !ACTIVE_RUN_STATUSES.includes(run.status)) continue;
            const c = counts.get(run.flowId) ?? { queued: 0, active: 0 };
            if (run.status === 'queued') c.queued++;
            else c.active++;
            counts.set(run.flowId, c);
        }
        return counts;
    }

    async queuedRunCount(flowId: string): Promise<number> {
        return [...this.runs.values()].filter((r) => r.flowId === flowId && r.status === 'queued').length;
    }

    async unfinishedRunCount(flowId: string): Promise<number> {
        return [...this.runs.values()].filter((r) => r.flowId === flowId && ACTIVE_RUN_STATUSES.includes(r.status)).length;
    }

    async claimRuns(now: string, limit: number, claim: { token: string; leaseUntil: string }, maxConcurrent: (flowId: string) => number): Promise<FlowRunRecord[]> {
        // A run with a cancel requested is due at once, whatever its wake time, and needs no slot
        const due = (r: FlowRunRecord) =>
            (r.cancelRequested && (r.status === 'queued' || r.status === 'waiting')) ||
            r.status === 'queued' || (r.status === 'waiting' && r.wakeAt !== null && r.wakeAt <= now) || (r.status === 'running' && (r.leaseUntil === null || r.leaseUntil < now));
        const cap = Math.max(limit * CLAIM_CANDIDATE_FACTOR, 100);
        const candidates = [...this.runs.values()]
            .filter(due)
            .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1))
            .slice(0, cap);
        const active = await this.activeRunCounts([...new Set(candidates.filter((r) => r.status === 'queued' && !r.cancelRequested).map((r) => r.flowId))]);
        const picked: FlowRunRecord[] = [];
        for (const run of candidates) {
            if (picked.length >= limit) break;
            if (run.status === 'queued' && !run.cancelRequested) {
                const used = (active.get(run.flowId) ?? 0) + picked.filter((p) => p.flowId === run.flowId && p.status === 'queued' && !p.cancelRequested).length;
                if (used >= maxConcurrent(run.flowId)) continue;
            }
            picked.push(run);
        }
        return picked.map((run) => {
            run.status = 'running';
            run.claimToken = claim.token;
            run.leaseUntil = claim.leaseUntil;
            // The run resumes: it waits for nothing now
            run.waitKind = null;
            run.waitNodeId = null;
            run.waitSince = null;
            run.waitRef = null;
            run.waitDetail = null;
            run.waitData = null;
            return copy(run);
        });
    }

    async saveRun(run: FlowRunRecord, claimToken: string, steps?: { insert?: FlowRunStepRecord[]; update?: FlowRunStepRecord[] }): Promise<boolean> {
        const current = this.runs.get(run.id);
        if (!current || current.claimToken !== claimToken) return false;
        const saved: FlowRunRecord = { ...copy(run), cancelRequested: current.cancelRequested };
        // A cancel asked for while the step ran: a run that parks is due at once, whatever it waits for
        if (saved.status === 'waiting' && current.cancelRequested) saved.wakeAt = '1970-01-01T00:00:00.000Z';
        // A signal that came while the step executed is handed to it as it parks (one write, so no order loses it)
        const kept = this.pendingSignals.get(run.id);
        if (kept && FINISHED_RUN_STATUSES.includes(saved.status)) this.pendingSignals.delete(run.id);
        else if (kept && saved.status === 'waiting') {
            const tok = saved.state.tokens[0];
            const at = tok?.signal && !tok.result ? kept.findIndex((k) => k.nodeId === tok.nodeId && k.visit === tok.visit) : -1;
            if (at >= 0) {
                tok.result = kept[at].result;
                saved.wakeAt = '1970-01-01T00:00:00.000Z';
                kept.splice(at, 1);
                if (kept.length === 0) this.pendingSignals.delete(run.id);
            }
        }
        this.runs.set(run.id, saved);
        if (current.dedupKey !== run.dedupKey) {
            if (current.dedupKey) this.dedup.delete(current.dedupKey);
            if (run.dedupKey) this.dedup.set(run.dedupKey, run.id);
        }
        const rows = this.steps.get(run.id) ?? new Map<number, FlowRunStepRecord>();
        for (const step of [...(steps?.insert ?? []), ...(steps?.update ?? [])]) rows.set(step.seq, copy(step));
        if (rows.size) this.steps.set(run.id, rows);
        // As in the SQL store: the flow's last-run fields are written when a run starts and when it ends, not at every checkpoint
        if ((current.startedAt === null && run.startedAt !== null) || FINISHED_RUN_STATUSES.includes(run.status)) this.touchLastRun(run);
        this.trim();
        return true;
    }

    async renewLease(runId: string, claimToken: string, leaseUntil: string): Promise<boolean> {
        const run = this.runs.get(runId);
        if (!run || run.claimToken !== claimToken || run.status !== 'running') return false;
        run.leaseUntil = leaseUntil;
        return true;
    }

    async releaseClaim(runId: string, claimToken: string): Promise<boolean> {
        const run = this.runs.get(runId);
        if (!run || run.claimToken !== claimToken) return false;
        run.claimToken = null;
        run.leaseUntil = null;
        return true;
    }

    async getRun(id: string): Promise<FlowRunRecord | undefined> {
        const run = this.runs.get(id);
        return run ? copy(run) : undefined;
    }

    private waitMatches(r: FlowRunRecord, kinds: string[], workerBefore: string | undefined, atLimit: Set<string>): boolean {
        if (r.waitKind && kinds.includes(r.waitKind)) return true;
        if (r.status !== 'queued') return false;
        if (kinds.includes('queue') && atLimit.has(r.flowId)) return true;
        return kinds.includes('worker') && !atLimit.has(r.flowId) && (workerBefore === undefined || r.createdAt < workerBefore);
    }

    async listRuns(query: FlowRunQuery): Promise<FlowPage<FlowRunListRow>> {
        // The flows whose active runs fill their `maxConcurrentRuns` (for the kinds `queue` and `worker`)
        const atLimit = new Set<string>();
        if (query.waitingFor?.some((k) => k === 'queue' || k === 'worker')) {
            const counts = await this.activeRunCounts();
            for (const [id, n] of counts) if (n >= (this.flows.get(id)?.limits.maxConcurrentRuns ?? Infinity)) atLimit.add(id);
        }
        const statuses = query.status === undefined ? undefined : Array.isArray(query.status) ? query.status : [query.status];
        const rows = [...this.runs.values()]
            .filter((r) => !query.flowId || r.flowId === query.flowId)
            .filter((r) => !statuses || statuses.includes(r.status))
            .filter((r) => !query.from || r.createdAt >= query.from)
            .filter((r) => !query.to || r.createdAt < query.to)
            .filter((r) => !query.waitingFor || this.waitMatches(r, query.waitingFor, query.workerBefore, atLimit))
            .filter((r) => !query.waitingBefore || (!!r.waitSince && r.waitSince <= query.waitingBefore))
            .filter((r) => query.debug === undefined || (r.debug === true) === query.debug)
            .sort((a, b) =>
                query.sort === 'waiting'
                    ? (a.waitSince ?? '9999') < (b.waitSince ?? '9999') ? -1 : (a.waitSince ?? '9999') > (b.waitSince ?? '9999') ? 1 : a.id < b.id ? -1 : 1
                    : a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1,
            )
            .map(runListRow);
        return page(rows, query.paging);
    }

    async runStats(query: FlowStatsQuery): Promise<FlowStatsRows> {
        const now: FlowStatsRows['now'] = { queued: 0, running: 0, waiting: 0, waitingSince: null };
        const byFlow = new Map<string, FlowStatsRows['byFlow'][number]>();
        const byBucket = new Map<string, FlowStatsRows['byBucket'][number]>();
        const finished: Array<{ id: string; flowId: string; startedAt: string; completedAt: string }> = [];
        const width = query.bucketSeconds * 1000;
        for (const run of this.runs.values()) {
            if (run.status === 'queued' || run.status === 'running' || run.status === 'waiting') {
                now[run.status] += 1;
                if (run.status === 'waiting' && run.waitSince && (now.waitingSince === null || run.waitSince < now.waitingSince)) now.waitingSince = run.waitSince;
            }
            if (run.createdAt < query.from || run.createdAt >= query.to) continue;
            const done = run.completedAt ?? run.createdAt;
            const key = `${run.flowId}\u0000${run.flowName}\u0000${run.status}`;
            const row = byFlow.get(key);
            if (row) {
                row.runs += 1;
                if (run.createdAt > row.lastCreatedAt) row.lastCreatedAt = run.createdAt;
                if (done > row.lastDoneAt) row.lastDoneAt = done;
            } else byFlow.set(key, { flowId: run.flowId, flowName: run.flowName, status: run.status, runs: 1, lastCreatedAt: run.createdAt, lastDoneAt: done });
            const at = new Date(Math.floor(Date.parse(run.createdAt) / width) * width).toISOString();
            const bucket = byBucket.get(`${at}\u0000${run.status}`);
            if (bucket) bucket.runs += 1;
            else byBucket.set(`${at}\u0000${run.status}`, { at, status: run.status, runs: 1 });
            if (FINISHED_RUN_STATUSES.includes(run.status) && run.startedAt && run.completedAt) finished.push({ id: run.id, flowId: run.flowId, startedAt: run.startedAt, completedAt: run.completedAt });
        }
        finished.sort((a, b) => (a.completedAt < b.completedAt ? 1 : a.completedAt > b.completedAt ? -1 : a.id < b.id ? 1 : -1));
        const flows = [...this.flows.values()];
        return {
            flows: { total: flows.length, enabled: flows.filter((f) => f.enabled).length },
            now,
            byFlow: [...byFlow.values()],
            byBucket: [...byBucket.values()],
            sample: finished.slice(0, query.sampleLimit).map(({ flowId, startedAt, completedAt }) => ({ flowId, startedAt, completedAt })),
        };
    }

    async lastFailureCodes(flowIds: string[], from: string, to: string): Promise<Map<string, string | null>> {
        const wanted = new Set(flowIds);
        const latest = new Map<string, FlowRunRecord>();
        for (const run of this.runs.values()) {
            if (!wanted.has(run.flowId) || (run.status !== 'failed' && run.status !== 'timed_out') || run.createdAt < from || run.createdAt >= to) continue;
            const best = latest.get(run.flowId);
            const done = run.completedAt ?? run.createdAt;
            const bestDone = best ? best.completedAt ?? best.createdAt : '';
            if (!best || done > bestDone || (done === bestDone && run.id > best.id)) latest.set(run.flowId, run);
        }
        return new Map([...latest].map(([flowId, run]) => [flowId, run.error?.code ?? null]));
    }

    async requestCancel(runId: string): Promise<boolean> {
        const run = this.runs.get(runId);
        if (!run || !ACTIVE_RUN_STATUSES.includes(run.status)) return false;
        run.cancelRequested = true;
        return true;
    }

    async isCancelRequested(runId: string): Promise<boolean> {
        return this.runs.get(runId)?.cancelRequested === true;
    }

    async retryRun(runId: string, state: FlowRunState): Promise<FlowRunRecord | undefined> {
        const run = this.runs.get(runId);
        if (!run || (run.status !== 'failed' && run.status !== 'timed_out')) return undefined;
        Object.assign(run, { status: 'queued', state: copy(state), output: null, error: null, startedAt: null, completedAt: null, wakeAt: null, claimToken: null, leaseUntil: null, cancelRequested: false });
        this.touchLastRun(run);
        return copy(run);
    }

    async signalRun(runId: string, nodeId: string, visit: number, result: FlowSignalResult, wakeAt: string): Promise<'delivered' | 'recorded' | 'not_waiting'> {
        const run = this.runs.get(runId);
        const tok = run?.state.tokens[0];
        if (!run || FINISHED_RUN_STATUSES.includes(run.status) || !tok || tok.nodeId !== nodeId || tok.visit !== visit || tok.result) return 'not_waiting';
        if (run.status === 'waiting' && tok.signal) {
            tok.result = copy(result);
            run.wakeAt = wakeAt;
            return 'delivered';
        }
        if (tok.wait) return 'not_waiting';
        const kept = this.pendingSignals.get(runId) ?? [];
        if (!kept.some((k) => k.nodeId === nodeId && k.visit === visit)) kept.push({ nodeId, visit, result: copy(result) });
        this.pendingSignals.set(runId, kept);
        return 'recorded';
    }

    async listSteps(runId: string, paging: PageRequest): Promise<FlowPage<FlowRunStepRecord>> {
        const rows = [...(this.steps.get(runId)?.values() ?? [])].sort((a, b) => a.seq - b.seq).map(copy);
        return page(rows, paging);
    }

    async insertEventWait(row: FlowEventWaitRow): Promise<void> {
        for (const [id, w] of this.eventWaits) if (w.runId === row.runId && w.stepId === row.stepId && w.tokenId === row.tokenId) this.eventWaits.delete(id);
        this.eventWaits.set(row.id, { ...row });
    }

    async eventWaitsOfTypes(types: readonly string[]): Promise<FlowEventWaitRow[]> {
        return [...this.eventWaits.values()].filter((w) => types.includes(w.type)).map((w) => ({ ...w }));
    }

    async eventWaitCounts(limit: number): Promise<FlowEventWaitCount[]> {
        const counts = new Map<string, FlowEventWaitCount>();
        for (const w of this.eventWaits.values()) {
            const run = this.runs.get(w.runId);
            const flow = run ? this.flows.get(run.flowId) : undefined;
            if (!run || !flow) continue;
            const key = `${flow.id}\u0000${w.type}`;
            const known = counts.get(key);
            if (known) known.count++;
            else counts.set(key, { flowId: flow.id, flowName: flow.name, type: w.type, count: 1 });
        }
        return [...counts.values()].sort((a, b) => (a.flowName < b.flowName ? -1 : a.flowName > b.flowName ? 1 : a.type < b.type ? -1 : a.type > b.type ? 1 : 0)).slice(0, limit);
    }

    async insertEventWaits(rows: readonly FlowEventWaitRow[]): Promise<void> {
        if (!rows.length) return;
        const first = rows[0];
        for (const [id, w] of this.eventWaits) if (w.runId === first.runId && w.stepId === first.stepId && w.tokenId === first.tokenId) this.eventWaits.delete(id);
        for (const row of rows) this.eventWaits.set(row.id, { ...row });
    }

    async deleteEventWaits(by: { ids?: readonly string[]; runId?: string; stepId?: string; tokenId?: string; createdBefore?: string }): Promise<number> {
        let n = 0;
        for (const [id, w] of [...this.eventWaits]) {
            const visit = by.runId !== undefined && w.runId === by.runId && (by.stepId === undefined || w.stepId === by.stepId) && (by.tokenId === undefined || w.tokenId === by.tokenId);
            if ((by.ids && by.ids.includes(id)) || visit || (by.createdBefore !== undefined && w.createdAt < by.createdBefore)) {
                this.eventWaits.delete(id);
                n++;
            }
        }
        return n;
    }

    async stepsWithStatus(runId: string, statuses: readonly FlowRunStepRecord['status'][]): Promise<FlowRunStepRecord[]> {
        return [...(this.steps.get(runId)?.values() ?? [])].filter((r) => statuses.includes(r.status)).sort((a, b) => a.seq - b.seq).map(copy);
    }

    async pruneRuns(before: string, _batchSize = PRUNE_BATCH_SIZE): Promise<number> {
        const old = [...this.runs.values()].filter((r) => FINISHED_RUN_STATUSES.includes(r.status) && r.completedAt !== null && r.completedAt < before);
        old.sort((a, b) => (a.completedAt as string).localeCompare(b.completedAt as string));
        let removed = 0;
        for (const run of old) {
            this.removeRun(run.id);
            removed++;
        }
        return removed;
    }
}
