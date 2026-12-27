import { eventPermissionRefusal } from './guards';
import { randomUUID } from 'crypto';
import { eventGroupDeclaration, eventTriggers, hasCliPermission, triggerRequirement, type AuditEntry, type CliAttentionItemInput, type CliEvent, type CliNormalizedDeclaration, type CliPluginLogger, type FlowStepType, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import { evaluate, isTruthy, parseExpression, type FlowExpressionNode } from './expression';
import { REAL_TIMER, type FlowTimer } from './engine';
import { TRIGGER_NODE_ID } from './model';
import type { FlowRunRecord, FlowsStore, FlowTriggerRow } from './store';

/** The job scheduler a schedule trigger's job is registered on (the jobs plugin's `CliJobScheduler`, structurally, as reports uses it). */
export interface FlowsJobScheduler {
    register(job: { executeAsync(context: { properties: Record<string, unknown>; logger: { info(m: string): void } }): Promise<void> }, options: Record<string, unknown>): string;
    unregister?(id: string): boolean;
    updateOptionsAsync?(id: string, updates: Record<string, unknown>): Promise<void>;
}

/** An event is refused as a trigger when it is this many events deep (a loop through flows). */
export const MAX_TRIGGER_HOPS = 8;
export const MAX_PENDING_STARTS = 10_000;
export const INSERT_BATCH_SIZE = 100;
export const INDEX_CHECK_MS = 15_000;
export const FULL_RECONCILE_MS = 300_000;
const COUNT_REFRESH_MS = 1000;
const LOCAL_CHANGE_EVENTS = new Set(['flow:published', 'flow:enabled', 'flow:disabled', 'flow:deleted', 'flow:updated']);

export const scheduleJobId = (flowId: string) => `flows:${flowId}`;

/** An event trigger of the index: the row with its filter parsed once. */
export interface EventTriggerEntry extends FlowTriggerRow {
    filter?: FlowExpressionNode;
    /** A trigger type of a plugin: its type and the config of the flow's trigger node; `accept` of the type decides what starts a run. */
    plugin?: { step: FlowStepType; config: Record<string, unknown> };
}

/** The config of the trigger nodes of the flows whose trigger type a plugin added (flow id to the type and config). */
export type PluginTriggerConfigs = Map<string, { step: FlowStepType; config: Record<string, unknown> }>;

/**
 * The enabled, published flows by trigger, held in memory: exact event type to triggers and namespace (`ns:*`) to triggers,
 * so an event that matches nothing costs two lookups. Built from `store.listTriggerFlows()`.
 */
export class FlowTriggerIndex {
    private exact = new Map<string, EventTriggerEntry[]>();
    private namespaces = new Map<string, EventTriggerEntry[]>();
    private byId = new Map<string, FlowTriggerRow>();
    private schedules: FlowTriggerRow[] = [];
    /** Event triggers left out because their filter does not parse (flow id to the message). */
    badFilters = new Map<string, { name: string; message: string }>();
    private pluginRows: Array<{ id: string; name: string; type: string; patterns: string[] }> = [];

    /** The flows with a plugin trigger type (`trigger.task`) and the event patterns each listens to (the subscribers list shows them like event triggers). */
    pluginTriggers(): Array<{ id: string; name: string; type: string; patterns: string[] }> {
        return this.pluginRows;
    }

    rebuild(rows: FlowTriggerRow[], plugins: PluginTriggerConfigs = new Map()): void {
        const exact = new Map<string, EventTriggerEntry[]>();
        const namespaces = new Map<string, EventTriggerEntry[]>();
        const byId = new Map<string, FlowTriggerRow>();
        const schedules: FlowTriggerRow[] = [];
        const bad = new Map<string, { name: string; message: string }>();
        const pluginRows: Array<{ id: string; name: string; type: string; patterns: string[] }> = [];
        for (const row of rows) {
            byId.set(row.id, row);
            if (row.trigger.type === 'trigger.schedule') schedules.push(row);
            const plugin = plugins.get(row.id);
            if (plugin) {
                let patterns: string[] = [];
                try {
                    patterns = plugin.step.eventTrigger?.events(plugin.config) ?? [];
                } catch (err) {
                    bad.set(row.id, { name: row.name, message: err instanceof Error ? err.message : String(err) });
                }
                if (patterns.length) pluginRows.push({ id: row.id, name: row.name, type: row.trigger.type, patterns: [...new Set(patterns)] });
                for (const pattern of new Set(patterns)) {
                    const map = pattern.endsWith(':*') ? namespaces : exact;
                    const key = pattern.endsWith(':*') ? pattern.slice(0, -1) : pattern;
                    const entry: EventTriggerEntry = { ...row, plugin };
                    const list = map.get(key);
                    if (list) list.push(entry);
                    else map.set(key, [entry]);
                }
                continue;
            }
            if (row.trigger.type !== 'trigger.event' || !row.trigger.event) continue;
            const entry: EventTriggerEntry = { ...row };
            if (row.trigger.filter) {
                try {
                    entry.filter = parseExpression(row.trigger.filter);
                } catch (err) {
                    bad.set(row.id, { name: row.name, message: err instanceof Error ? err.message : String(err) });
                    continue;
                }
            }
            const pattern = row.trigger.event;
            const map = pattern.endsWith(':*') ? namespaces : exact;
            const key = pattern.endsWith(':*') ? pattern.slice(0, -1) : pattern;
            const list = map.get(key);
            if (list) list.push(entry);
            else map.set(key, [entry]);
        }
        this.exact = exact;
        this.namespaces = namespaces;
        this.byId = byId;
        this.schedules = schedules;
        this.badFilters = bad;
        this.pluginRows = pluginRows;
    }

    /** The triggers an event type matches: one lookup by the exact type, one by its namespace. */
    match(type: string): EventTriggerEntry[] {
        const exact = this.exact.get(type);
        const colon = type.indexOf(':');
        const ns = colon >= 0 ? this.namespaces.get(type.slice(0, colon + 1)) : undefined;
        if (!exact) return ns ?? NONE;
        return ns ? [...exact, ...ns] : exact;
    }

    get(flowId: string): FlowTriggerRow | undefined {
        return this.byId.get(flowId);
    }

    scheduleRows(): FlowTriggerRow[] {
        return this.schedules;
    }

    /** `maxConcurrentRuns` of an enabled, published flow (a flow not in the index is unknown). */
    limits(flowId: string): number | undefined {
        return this.byId.get(flowId)?.limits.maxConcurrentRuns;
    }

    get size(): number {
        return this.byId.size;
    }
}

const NONE: EventTriggerEntry[] = [];
/** A trigger error of a flow is written at most this often. */
const ERROR_WRITE_MS = 60_000;

export interface FlowTriggersOptions {
    store: FlowsStore;
    eventBus: ICliEventBus;
    clock: () => Date;
    index?: FlowTriggerIndex;
    /** The shared `jobs.scheduler`; without it schedule triggers are unavailable. */
    scheduler?: FlowsJobScheduler;
    logger?: CliPluginLogger;
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    /** Wakes the worker after runs were inserted. */
    wake?: () => void;
    /** Tells the events subscribers service what an event did to a flow (contract 27.1): `started` after the run is stored, `failed` when it could not be. */
    count?: (flowId: string, outcome: 'started' | 'failed') => void;
    /** The event catalog: a type that never triggers, or whose data needs a permission the flow lacks, starts nothing (contract 3A.1). */
    events?: { find(type: string): CliNormalizedDeclaration | undefined };
    /** The permissions a published version declares (asked only for events of a type that needs one, and for a plugin's trigger type). */
    permissionsOf?: (flowId: string, version: number) => Promise<string[]>;
    /** The step type of a name (the registry): a trigger type a plugin added has an `eventTrigger`. */
    stepType?: (type: string) => FlowStepType | undefined;
    timer?: FlowTimer;
    maxPending?: number;
    batchSize?: number;
    indexCheckMs?: number;
    fullReconcileMs?: number;
}

interface PendingStart {
    flowId: string;
    run: FlowRunRecord;
    /** A plugin's trigger type decides (`accept`) whether this start happens and with which input. */
    accept?: { entry: EventTriggerEntry; event: CliEvent };
    /** A permission the flow must hold to be started by this event (the data stays readable by `flows:read`). */
    needs?: string;
}

/**
 * Starts runs from events and schedules (contract sections 6 and 9a). The event handler never waits for the store: a
 * start is checked against in-memory counters and put on a bounded queue that a background writer drains in batches.
 */
export class FlowTriggers {
    readonly index: FlowTriggerIndex;
    private readonly store: FlowsStore;
    private readonly timer: FlowTimer;
    private readonly queue: PendingStart[] = [];
    private readonly pending = new Map<string, number>();
    private readonly counts = new Map<string, { queued: number; active: number }>();
    private readonly drops = new Map<string, { name: string; buckets: Map<number, number> }>();
    private readonly refusedAt = new Map<string, number>();
    private readonly jobs = new Map<string, string>();
    private unsubscribe?: () => void;
    private checkHandle: unknown;
    private drainHandle: unknown;
    private syncHandle: unknown;
    private refreshHandle: unknown;
    private readonly stale = new Set<string>();
    private stamp?: { count: number; latest: string | null };
    private ticks = 0;
    private draining = false;
    private syncing: Promise<void> | undefined;
    private syncAgain = false;
    private disposed = false;
    private started = false;
    /** Starts dropped over the life of the process (queue full, maxQueued, overlap skip), for tests and diagnostics. */
    dropped = 0;
    /** The most starts the queue held at once (diagnostics and the smoke measurement). */
    peakPending = 0;

    get queuedStarts(): number {
        return this.queue.length;
    }

    constructor(private readonly options: FlowTriggersOptions) {
        this.store = options.store;
        this.index = options.index ?? new FlowTriggerIndex();
        this.timer = options.timer ?? REAL_TIMER;
    }

    // ------------------------------------------------------------------ lifecycle

    async start(): Promise<void> {
        if (this.started) return;
        this.started = true;
        await this.sync();
        if (this.disposed) return;
        // One copy of the server starts the runs of each event (the runs keep their dedup key, so a repeated delivery starts nothing twice)
        // A batch group: every event passes through here, the few that match start runs; one call takes what is ready
        const bus = this.options.eventBus;
        this.unsubscribe = bus.subscribeBatch
            ? bus.subscribeBatch('*', (events) => this.startFromEvents(events), { group: 'flows.triggers', source: '@qodalis/cli-server-plugin-flows', maxBatch: 200, maxAttempts: 5, ...eventGroupDeclaration('flows.triggers') })
            : bus.subscribe('*', (event) => this.startFromEvents([event]), { group: 'flows.triggers', source: '@qodalis/cli-server-plugin-flows', maxAttempts: 5, ...eventGroupDeclaration('flows.triggers') });
        this.scheduleCheck();
    }

    /** Stops listening, drops queued starts and unregisters the schedule jobs; leaves no timer. */
    dispose(): void {
        this.disposed = true;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        for (const handle of [this.checkHandle, this.drainHandle, this.syncHandle, this.refreshHandle]) if (handle !== undefined) this.timer.clear(handle);
        this.checkHandle = this.drainHandle = this.syncHandle = this.refreshHandle = undefined;
        this.stale.clear();
        this.queue.length = 0;
        this.pending.clear();
        for (const flowId of [...this.jobs.keys()]) this.removeJob(flowId);
    }

    private scheduleCheck(): void {
        this.checkHandle = this.timer.set(() => {
            if (this.disposed) return;
            void this.check().finally(() => {
                if (!this.disposed) this.scheduleCheck();
            });
        }, this.options.indexCheckMs ?? INDEX_CHECK_MS);
    }

    /** Every 15 s: one query for the change stamp, a rebuild only when it moved; a full reconcile every 5 minutes. */
    private async check(): Promise<void> {
        this.ticks++;
        const every = Math.max(1, Math.round((this.options.fullReconcileMs ?? FULL_RECONCILE_MS) / (this.options.indexCheckMs ?? INDEX_CHECK_MS)));
        try {
            if (this.ticks % every === 0) return await this.sync();
            await this.refreshCounts([...this.counts.keys()]);
            const stamp = await this.store.changeStamp();
            if (!this.stamp || stamp.count !== this.stamp.count || stamp.latest !== this.stamp.latest) await this.sync();
        } catch (err) {
            this.warn('checking the trigger index', err);
        }
    }

    /** Rebuilds the index from the store and reconciles the schedule jobs (only those that changed). Concurrent calls are merged. */
    sync(): Promise<void> {
        if (this.syncing) {
            this.syncAgain = true;
            return this.syncing;
        }
        this.syncing = (async () => {
            do {
                this.syncAgain = false;
                // The stamp first: a change made while the rows are read is seen by the next check
                const stamp = await this.store.changeStamp();
                const rows = await this.store.listTriggerFlows();
                const plugins = await this.pluginTriggers(rows);
                if (this.disposed) return;
                this.index.rebuild(rows, plugins);
                for (const row of rows) if (row.hasTriggerError) this.withError.add(row.id);
                this.stamp = stamp;
                this.reconcileJobs();
                for (const [flowId, entry] of this.index.badFilters) this.options.logger?.warn(`flows: flow ${entry.name} (${flowId}): its trigger filter does not parse: ${entry.message}`);
            } while (this.syncAgain && !this.disposed);
        })().finally(() => {
            this.syncing = undefined;
        });
        return this.syncing;
    }

    /** The trigger configs of the flows whose trigger type a plugin added (read from the published version, once per version). */
    private readonly pluginConfigs = new Map<string, Record<string, unknown>>();

    private async pluginTriggers(rows: FlowTriggerRow[]): Promise<PluginTriggerConfigs> {
        const out: PluginTriggerConfigs = new Map();
        const wanted = new Set<string>();
        for (const row of rows) {
            const step = this.options.stepType?.(row.trigger.type);
            if (!step?.eventTrigger || (step.available?.() ?? true) === false) continue;
            const key = `${row.id}:${row.publishedVersion}`;
            wanted.add(key);
            let config = this.pluginConfigs.get(key);
            if (!config) {
                const node = (await this.store.getVersion(row.id, row.publishedVersion))?.definition.nodes.find((n) => n.id === TRIGGER_NODE_ID);
                config = (node?.config as Record<string, unknown> | undefined) ?? {};
                this.pluginConfigs.set(key, config);
            }
            out.set(row.id, { step, config });
        }
        for (const key of [...this.pluginConfigs.keys()]) if (!wanted.has(key)) this.pluginConfigs.delete(key);
        return out;
    }

    // ------------------------------------------------------------------ events

    /**
     * The handler of the group `flows.triggers` (contract 21.4): returns when the runs its events start are stored, and throws when the store fails, so
     * the transport delivers the events again (the runs keep their dedup key: a repeat starts nothing twice). Most events match no trigger and cost no
     * store call; the rest are written in one insert per batch, inside the delivery.
     */
    private async startFromEvents(events: CliEvent[]): Promise<void> {
        if (this.disposed) return;
        const mine: PendingStart[] = [];
        for (const event of events) this.onEvent(event, mine);
        if (mine.length === 0) return;
        const size = this.options.batchSize ?? INSERT_BATCH_SIZE;
        try {
            for (let i = 0; i < mine.length; i += size) {
                if (this.disposed) return;
                const batch = await this.accepted(await this.permitted(mine.slice(i, i + size), true), true);
                const flowIds = [...new Set(batch.map((s) => s.flowId))];
                if (batch.length) {
                    try {
                        await this.store.insertRuns(batch.map((s) => s.run));
                    } catch (err) {
                        for (const s of batch) this.options.count?.(s.flowId, 'failed');
                        throw err;
                    }
                    for (const s of batch) this.options.count?.(s.flowId, 'started');
                    await this.clearErrors(flowIds);
                }
                try {
                    const fresh = await this.store.runCounts(flowIds);
                    for (const id of flowIds) this.counts.set(id, fresh.get(id) ?? { queued: 0, active: 0 });
                } catch (err) {
                    this.warn('refreshing the run counters', err);
                }
                this.options.wake?.();
            }
        } finally {
            for (const start of mine) {
                const left = (this.pending.get(start.flowId) ?? 1) - 1;
                if (left > 0) this.pending.set(start.flowId, left);
                else this.pending.delete(start.flowId);
            }
        }
    }

    /** What the handler does for one event: no store call, no await. `sink` takes the starts (the batch handler writes them); without one they are queued for the writer. */
    private onEvent(event: CliEvent, sink?: PendingStart[]): void {
        if (this.disposed) return;
        const type = event.type;
        // `flow:*` types belong to the flows plugin (the bus refuses another source), so no source check is needed
        if (LOCAL_CHANGE_EVENTS.has(type)) this.scheduleSync();
        const matches = this.index.match(type);
        if (matches.length === 0) return;
        for (const trigger of matches) this.consider(trigger, event, sink);
    }

    private scheduleCountRefresh(flowId: string): void {
        this.stale.add(flowId);
        if (this.refreshHandle !== undefined) return;
        this.refreshHandle = this.timer.set(() => {
            this.refreshHandle = undefined;
            const ids = [...this.stale];
            this.stale.clear();
            if (!this.disposed) void this.refreshCounts(ids);
        }, COUNT_REFRESH_MS);
    }

    private async refreshCounts(flowIds: string[]): Promise<void> {
        if (flowIds.length === 0) return;
        try {
            const fresh = await this.store.runCounts(flowIds);
            for (const id of flowIds) this.counts.set(id, fresh.get(id) ?? { queued: 0, active: 0 });
        } catch (err) {
            this.warn('refreshing the run counters', err);
        }
    }

    private scheduleSync(): void {
        if (this.syncHandle !== undefined) return;
        this.syncHandle = this.timer.set(() => {
            this.syncHandle = undefined;
            if (!this.disposed) void this.sync().catch((err) => this.warn('re-syncing the triggers', err));
        }, 0);
    }

    private consider(trigger: EventTriggerEntry, event: CliEvent, sink?: PendingStart[]): void {
        // A flow never starts from its own run events
        if (event.type.startsWith('flow:run-') && event.data.flowId === trigger.id) return;
        if (trigger.filter && !trigger.plugin) {
            try {
                if (!isTruthy(evaluate(trigger.filter, { event: event.type, data: event.data, id: event.id, timestamp: event.timestamp, source: event.source }))) return;
            } catch {
                return;
            }
        }
        // A plugin trigger's own cheap test first: an event of another project never uses a slot of the flow, is never counted and never refused
        const prefilter = trigger.plugin?.step.eventTrigger?.matches;
        if (prefilter) {
            try {
                if (!prefilter(event, trigger.plugin!.config, { id: trigger.id, name: trigger.name })) return;
            } catch {
                return;
            }
        }
        // A type that never triggers, or never for a flow, starts nothing; one that needs a permission is checked as the start is written
        let needs: string | undefined;
        const declared = this.options.events?.find(event.type);
        if (declared) {
            if (!eventTriggers(declared)) return;
            const need = triggerRequirement(declared);
            if (!need.ok) return;
            needs = need.permission;
        }
        // The event's permission is checked before the flow is counted or admitted when the flow's permissions are known (read once per version, then cached)
        if (needs) {
            const known = this.permissionCache.get(`${trigger.id}:${trigger.publishedVersion}`);
            if (known && !hasCliPermission(known, needs)) {
                this.warnOnce(`${trigger.name} is not started by ${event.type}: its data needs ${needs}, which the flow does not declare`);
                if (trigger.plugin) this.recordError(trigger.id, eventPermissionRefusal(needs));
                return;
            }
        }
        const hops = event.hops ?? 0;
        const maxHops = trigger.plugin?.step.eventTrigger?.maxHops ?? MAX_TRIGGER_HOPS;
        if (hops >= maxHops) return this.refuse(trigger, event, maxHops);
        if (!this.admit(trigger)) return;
        if (this.queue.length + (sink?.length ?? 0) >= (this.options.maxPending ?? MAX_PENDING_STARTS)) {
            this.drop(trigger);
            return;
        }
        const now = this.options.clock().toISOString();
        const run = this.newRun(trigger, now, `event:${trigger.id}:${event.id}`, { kind: 'event', event: event.type, data: event.data, id: event.id, timestamp: event.timestamp, source: event.source }, event.data, event.correlationId ?? randomUUID(), hops);
        const start: PendingStart = { flowId: trigger.id, run, ...(needs ? { needs } : {}), ...(trigger.plugin ? { accept: { entry: trigger, event } } : {}) };
        if (sink) sink.push(start);
        else this.queue.push(start);
        if (this.queue.length + (sink?.length ?? 0) > this.peakPending) this.peakPending = this.queue.length + (sink?.length ?? 0);
        this.pending.set(trigger.id, (this.pending.get(trigger.id) ?? 0) + 1);
        if (!sink) this.scheduleDrain();
    }

    /** `overlap: skip` and `maxQueued` against the counters (the store's counts as of the last batch plus the starts still queued here). */
    private admit(trigger: FlowTriggerRow): boolean {
        const c = this.counts.get(trigger.id) ?? { queued: 0, active: 0 };
        const waiting = this.pending.get(trigger.id) ?? 0;
        const { overlap, maxConcurrentRuns, maxQueued } = trigger.limits;
        if ((overlap === 'skip' && c.queued + c.active + waiting >= maxConcurrentRuns) || c.queued + waiting >= maxQueued) {
            // The counters only ever fall when the store says so: look again soon, so a finished run frees its slot
            this.scheduleCountRefresh(trigger.id);
            return this.drop(trigger);
        }
        return true;
    }

    private newRun(trigger: FlowTriggerRow, now: string, dedupKey: string, payload: Record<string, unknown>, input: unknown, correlationId: string, hops: number): FlowRunRecord {
        return {
            id: randomUUID(),
            flowId: trigger.id,
            flowName: trigger.name,
            flowVersion: trigger.publishedVersion,
            status: 'queued',
            error: null,
            correlationId,
            hops,
            cancelRequested: false,
            startedBy: null,
            createdAt: now,
            startedAt: null,
            completedAt: null,
            trigger: payload,
            input,
            // The initial variables come from the version when the engine first advances the run
            state: { tokens: [{ id: randomUUID(), nodeId: TRIGGER_NODE_ID, visit: 1, attempt: 1 }], vars: {}, steps: {}, visits: {}, stepCount: 0 },
            output: null,
            draftDefinition: null,
            dedupKey,
            wakeAt: null,
            claimToken: null,
            leaseUntil: null,
        };
    }

    // ------------------------------------------------------------------ drops and refusals

    /** Counts a dropped start per flow (hourly window); always false, so callers can `return this.drop(...)`. */
    private drop(trigger: { id: string; name: string }): false {
        this.dropped++;
        const entry = this.drops.get(trigger.id) ?? { name: trigger.name, buckets: new Map<number, number>() };
        entry.name = trigger.name;
        const minute = Math.floor(this.options.clock().getTime() / 60_000);
        entry.buckets.set(minute, (entry.buckets.get(minute) ?? 0) + 1);
        this.drops.set(trigger.id, entry);
        return false;
    }

    private refuse(trigger: FlowTriggerRow, event: CliEvent, maxHops = MAX_TRIGGER_HOPS): void {
        this.dropped++;
        const minute = Math.floor(this.options.clock().getTime() / 60_000);
        if (this.refusedAt.get(trigger.id) === minute) return;
        this.refusedAt.set(trigger.id, minute);
        if (!this.options.audit) return;
        Promise.resolve(
            this.options.audit({
                event: 'flows.trigger.refused',
                username: 'flows',
                actor: 'flows',
                target: `flow:${trigger.name}`,
                details: `Refused ${event.type}: it is ${event.hops} events deep (at most ${maxHops - 1})`,
                properties: { flowId: trigger.id, event: event.type, eventId: event.id, hops: event.hops },
            }),
        ).catch((err) => this.warn('auditing a refused trigger', err));
    }

    /** One "needs attention" item per flow that dropped starts in the last hour, one per unusable trigger. */
    attentionItems(): CliAttentionItemInput[] {
        const now = this.options.clock();
        const minute = Math.floor(now.getTime() / 60_000);
        const items: CliAttentionItemInput[] = [];
        for (const [flowId, entry] of this.drops) {
            let total = 0;
            for (const [bucket, n] of entry.buckets) {
                if (bucket <= minute - 60) entry.buckets.delete(bucket);
                else total += n;
            }
            if (total === 0) {
                this.drops.delete(flowId);
                continue;
            }
            items.push({ id: `flows.dropped:${flowId}`, level: 'warning', title: `${entry.name} dropped ${total.toLocaleString('en-US')} starts in the last hour`, detail: 'Its queue limit (maxQueued), its overlap setting or the start queue was full', count: total, time: now.toISOString(), path: `/flows/${entry.name}` });
        }
        for (const [flowId, entry] of this.index.badFilters) {
            items.push({ id: `flows.filter:${flowId}`, level: 'error', title: `${entry.name}: the trigger filter does not parse`, detail: `${entry.message}. The trigger is switched off until the filter is fixed.`, path: `/flows/${entry.name}` });
        }
        if (!this.options.scheduler) {
            for (const row of this.index.scheduleRows()) {
                items.push({ id: `flows.schedule:${row.id}`, level: 'warning', title: `${row.name}: its schedule trigger is not running`, detail: 'The jobs plugin is not installed, so schedule triggers are unavailable', path: `/flows/${row.name}` });
            }
        }
        return items;
    }

    // ------------------------------------------------------------------ the writer

    private scheduleDrain(): void {
        if (this.drainHandle !== undefined || this.draining) return;
        this.drainHandle = this.timer.set(() => {
            this.drainHandle = undefined;
            void this.drain();
        }, 0);
    }

    /** Inserts the queued starts in batches (one `insertRuns` each), refreshes the counters of their flows, wakes the worker. */
    private async drain(): Promise<void> {
        if (this.draining || this.disposed) return;
        this.draining = true;
        try {
            while (this.queue.length && !this.disposed) {
                const taken = this.queue.splice(0, this.options.batchSize ?? INSERT_BATCH_SIZE);
                const batch = await this.accepted(await this.permitted(taken));
                const flowIds = [...new Set(batch.map((s) => s.flowId))];
                try {
                    await this.store.insertRuns(batch.map((s) => s.run));
                } catch (err) {
                    this.warn(`inserting ${batch.length} runs`, err);
                    for (const start of batch) this.drop({ id: start.flowId, name: start.run.flowName });
                }
                try {
                    const fresh = await this.store.runCounts(flowIds);
                    for (const id of flowIds) this.counts.set(id, fresh.get(id) ?? { queued: 0, active: 0 });
                } catch (err) {
                    this.warn('refreshing the run counters', err);
                }
                // Every start taken is released, also the ones that were not started (a flow without the permission, a failed read)
                for (const start of taken) {
                    const left = (this.pending.get(start.flowId) ?? 1) - 1;
                    if (left > 0) this.pending.set(start.flowId, left);
                    else this.pending.delete(start.flowId);
                }
                this.options.wake?.();
            }
        } finally {
            this.draining = false;
            if (this.queue.length && !this.disposed) this.scheduleDrain();
        }
    }

    private readonly permissionCache = new Map<string, string[]>();

    /** The permissions of a published version, cached; undefined when the read failed (a failed read is not remembered). */
    private async held(flowId: string, version: number, strict: boolean, name: string): Promise<string[] | undefined> {
        const key = `${flowId}:${version}`;
        let held = this.permissionCache.get(key);
        if (held) return held;
        let read: string[] | undefined;
        let failed: unknown;
        try {
            read = await this.options.permissionsOf?.(flowId, version);
        } catch (err) {
            failed = err;
        }
        if (failed !== undefined) {
            if (strict) throw failed;
            this.warn(`reading the permissions of ${name}`, failed);
            return undefined;
        }
        held = read ?? [];
        if (this.permissionCache.size > 1000) this.permissionCache.clear();
        this.permissionCache.set(key, held);
        return held;
    }

    /**
     * The starts of a plugin's trigger type go through its `accept`, which decides and gives the run's input (a start without one passes). `strict` (the
     * batch handler): a failure of `accept` or of a read throws, so the events are delivered again; else it is logged and the start dropped.
     */
    private async accepted(starts: PendingStart[], strict = false): Promise<PendingStart[]> {
        if (!starts.some((s) => s.accept)) return starts;
        const kept: PendingStart[] = [];
        for (const start of starts) {
            if (!start.accept) {
                kept.push(start);
                continue;
            }
            const { entry, event } = start.accept;
            // The flow's permissions come from the store: a failure of it fails the delivery when `strict`, so the events come again
            const permissions = (await this.held(start.run.flowId, start.run.flowVersion, strict, start.run.flowName)) ?? [];
            try {
                const decided = await entry.plugin!.step.eventTrigger!.accept(event, entry.plugin!.config, { id: entry.id, name: entry.name, permissions });
                if (!decided) continue;
                if ('refused' in decided) {
                    // A refusal the flow's owner must fix: shown on the flow (not an admission refusal, which is no error)
                    this.recordError(entry.id, { message: decided.refused.message, code: decided.refused.code });
                    continue;
                }
                start.run.input = decided.input;
                start.run.trigger = { kind: 'event', event: event.type, data: event.data, id: event.id, timestamp: event.timestamp, source: event.source, input: decided.input };
                kept.push(start);
            } catch (err) {
                // A trigger that cannot judge an event starts nothing for its flow; it never takes the other flows' starts of the batch with it (spec 19.1)
                this.triggerFailed(entry, event, err);
            }
        }
        return kept;
    }

    /** Flows whose stored trigger error this process knows of (from the index and from its own writes): only they are cleared when a run starts, so a flow without an error costs no statement. */
    private readonly withError = new Set<string>();
    /** When this process last tried to store an error for a flow (ms): a busy stream does not even ask the store more than once a minute. */
    private readonly errorTried = new Map<string, number>();

    /**
     * Stores a trigger error with the flow (never more than once a minute per flow: this process checks its own clock, the store checks the stored `at`, so several
     * copies write no more often than one). Not awaited by the event path; a failure of the store is logged.
     */
    recordError(flowId: string, error: { message: string; code?: string }): Promise<void> {
        const now = this.options.clock();
        const tried = this.errorTried.get(flowId);
        if (tried !== undefined && now.getTime() - tried < ERROR_WRITE_MS) return Promise.resolve();
        this.errorTried.set(flowId, now.getTime());
        this.withError.add(flowId);
        return this.store
            .recordTriggerError(flowId, { message: error.message, at: now.toISOString(), ...(error.code ? { code: error.code } : {}) }, ERROR_WRITE_MS)
            .then(() => undefined)
            .catch((err) => this.warn('storing the last trigger error', err));
    }

    /** Clears the stored trigger error of flows this process knows have one (a run was started by their trigger). */
    private async clearErrors(flowIds: string[]): Promise<void> {
        const known = flowIds.filter((id) => this.withError.has(id));
        if (known.length === 0) return;
        for (const id of known) {
            this.withError.delete(id);
            this.errorTried.delete(id);
        }
        await this.store.clearTriggerError(known).catch((err) => this.warn('clearing the last trigger error', err));
    }

    private triggerFailed(entry: EventTriggerEntry, event: CliEvent, err: unknown): void {
        const message = err instanceof Error ? err.message : String(err);
        this.recordError(entry.id, { message, code: 'error' });
        this.options.count?.(entry.id, 'failed');
        this.warnOnce(`the trigger of ${entry.name} on ${event.type} failed: ${message}`);
    }

    /** The starts whose flow holds the permission their event's data needs (a start without such a need is kept as is). */
    private async permitted(starts: PendingStart[], strict = false): Promise<PendingStart[]> {
        if (!starts.some((s) => s.needs)) return starts;
        const kept: PendingStart[] = [];
        for (const start of starts) {
            if (!start.needs) {
                kept.push(start);
                continue;
            }
            const held = await this.held(start.run.flowId, start.run.flowVersion, strict, start.run.flowName);
            if (!held) continue;
            if (hasCliPermission(held, start.needs)) kept.push(start);
            else {
                // Never started: the counters are released below with the rest of the batch
                if (start.accept) this.recordError(start.flowId, eventPermissionRefusal(start.needs as string));
                this.warnOnce(`${start.run.flowName} is not started by ${String(start.run.trigger && (start.run.trigger as { event?: string }).event)}: its data needs ${start.needs}, which the flow does not declare`);
            }
        }
        return kept;
    }

    private readonly warned = new Set<string>();
    private warnOnce(message: string): void {
        if (this.warned.has(message)) return;
        this.warned.add(message);
        this.options.logger?.warn(`flows: ${message}`);
    }

    /** Resolves when the queue is empty and the writer is idle (tests and shutdown). */
    async flush(): Promise<void> {
        if (this.drainHandle !== undefined) {
            this.timer.clear(this.drainHandle);
            this.drainHandle = undefined;
        }
        while (this.queue.length || this.draining) {
            if (!this.draining) await this.drain();
            else await new Promise<void>((resolve) => setImmediate(resolve));
        }
    }

    // ------------------------------------------------------------------ schedules

    private reconcileJobs(): void {
        const scheduler = this.options.scheduler;
        if (!scheduler) return;
        const wanted = new Map(this.index.scheduleRows().map((row) => [row.id, row]));
        for (const flowId of [...this.jobs.keys()]) if (!wanted.has(flowId)) this.removeJob(flowId);
        for (const row of wanted.values()) {
            const cron = row.trigger.cron ?? '';
            const timeZone = row.trigger.timeZone;
            const state = `${cron}|${timeZone ?? ''}|${row.name}`;
            const known = this.jobs.get(row.id);
            if (known === state) continue;
            const id = scheduleJobId(row.id);
            const description = `Runs the flow ${row.name} (${cron})`;
            try {
                if (known === undefined) {
                    scheduler.register(
                        {
                            executeAsync: async (context) => {
                                const run = await this.fire(row.id);
                                if (run) Object.assign(context.properties, { runId: run });
                                context.logger.info(run ? `Flow ${row.name} started run ${run}` : `Flow ${row.name}: no run started`);
                            },
                        },
                        { id, name: `Flows: ${row.name}`, description, group: 'flows', tags: ['flows', `flow:${row.name}`], schedule: cron, ...(timeZone ? { timeZone } : {}), maxRetries: 0, overlapPolicy: 'skip', enabled: true },
                    );
                } else {
                    scheduler.updateOptionsAsync?.(id, { schedule: cron, timeZone, description }).catch((err) => this.warn(`updating job ${id}`, err));
                }
                this.jobs.set(row.id, state);
            } catch (err) {
                this.warn(`registering job ${id}`, err);
            }
        }
    }

    private removeJob(flowId: string): void {
        try {
            this.options.scheduler?.unregister?.(scheduleJobId(flowId));
        } catch (err) {
            this.warn(`unregistering job ${scheduleJobId(flowId)}`, err);
        }
        this.jobs.delete(flowId);
    }

    /** The schedule's job body: queues a run of the published version, once per occurrence even when two instances fire. */
    async fire(flowId: string): Promise<string | undefined> {
        const row = this.index.get(flowId);
        if (!row || this.disposed) return undefined;
        const now = this.options.clock();
        const scheduledAt = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
        const counts = (await this.store.runCounts([flowId])).get(flowId) ?? { queued: 0, active: 0 };
        const { overlap, maxConcurrentRuns, maxQueued } = row.limits;
        if ((overlap === 'skip' && counts.queued + counts.active >= maxConcurrentRuns) || counts.queued >= maxQueued) {
            this.drop(row);
            return undefined;
        }
        // The fixed input of the trigger is in the published document: one read per occurrence (a schedule fires rarely)
        const input = (await this.store.getVersion(flowId, row.publishedVersion))?.definition.nodes.find((n) => n.id === 'trigger')?.config.input;
        const fixed = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
        const run = this.newRun(row, now.toISOString(), `schedule:${flowId}:${scheduledAt}`, { kind: 'schedule', scheduledAt, input: { ...fixed, scheduledAt } }, { ...fixed, scheduledAt }, randomUUID(), 0);
        if (!(await this.store.insertRun(run))) return undefined;
        this.options.wake?.();
        return run.id;
    }

    private warn(what: string, err: unknown): void {
        this.options.logger?.warn(`flows: ${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
}
