import { randomUUID } from 'crypto';
import { eventGroupDeclaration, checkEventTrigger, hasCliPermission, eventTriggers, triggerRequirement, FlowStepError, type CliNormalizedDeclaration, type CliEvent, type CliPluginLogger, type FlowEventWaitSpec, type FlowSignalResult, type FlowStepEvents, type FlowStepType, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import { isTruthy, evaluate, parseExpression } from './expression';
import { MAX_WAIT_MS } from './steps/control';
import { parseDuration } from './model';
import type { FlowsStore } from './store';
import type { FlowsService } from './service';

const matchEntries = (match: Record<string, unknown>): Array<[string[], unknown]> => Object.entries(match).map(([path, value]) => [path.replace(/^event\./, '').split('.'), value]);

const valueAt = (root: unknown, path: string[]): unknown => path.reduce<unknown>((v, key) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined), root);

/** Equal values; two scalars of different types (a number and its text) are equal when their text is. No expression is evaluated. */
function sameValue(a: unknown, b: unknown): boolean {
    if (a === undefined || b === undefined) return false;
    if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
    if (a === null || b === null || typeof a === 'object' || typeof b === 'object') return a === b;
    return String(a) === String(b);
}

/** What a wait stores in `MatchJson`. */
interface StoredMatch {
    match?: Record<string, unknown>;
    filter?: string;
    /** The deadline (ms since the epoch); after it the run leaves by `timeout` on its own and the row is dropped. */
    until: number;
    /** The permissions the run holds (its flow's): a permission-scoped event type is delivered only to a run that holds its permission. */
    permissions?: string[];
    /** A wait a plugin's step registered (`ctx.events.wait`): the step type that judges the event (`resolveWait`), the flow, and what the step stored. */
    step?: { type: string; flow: { id: string; name: string }; data?: unknown };
}

const SWEEP_MS = 600_000;
/** A wait is at most 30 days: older rows belong to runs that are gone. */
const STALE_MS = 31 * 86_400_000;
/** Events are collected this long (or up to 200) before the waits are read. */
export const WAITS_GROUP = 'flows.waits';

/**
 * `control.waitForEvent` (contract section 8): a wait is a row of `FlowEventWaits`, written when the step parks and deleted when it leaves.
 * The group `flows.waits` collects the events it is given for up to 50 ms (at most 200), reads the waits of their types in one query,
 * evaluates `match` and the filter, and signals each matching run. Nothing is kept in memory and nothing is rebuilt at start, so
 * any copy of the server can deliver; a wait can be satisfied by an event published just before it began (queue latency).
 */
export class EventWaiters {
    private unsubscribe?: () => void;
    private timer?: ReturnType<typeof setInterval>;
    private disposed = false;
    /** Events skipped for lack of a permission (counted, each run and type warned once). */
    skipped = 0;
    private readonly warned = new Set<string>();

    constructor(
        private readonly options: { service: () => FlowsService; store: FlowsStore; eventBus: ICliEventBus; clock: () => Date; logger?: CliPluginLogger; count?: (flowId: string, outcome: 'resumed' | 'failed') => void; events?: { find(type: string): CliNormalizedDeclaration | undefined }; registry?: { get(type: string): FlowStepType | undefined } },
    ) {}

    /**
     * The event waits of one visit of a plugin's step (`FlowStepContext.events`): `wait` writes one row per event type in one write (replacing the
     * visit's earlier rows), `clear` drops them. The rows are judged by `resolveWait` of the step type when an event arrives.
     */
    eventsFor(visit: { runId: string; nodeId: string; visit: number; stepType: string; flow: { id: string; name: string }; permissions: readonly string[]; now: () => Date }): FlowStepEvents {
        const tokenId = String(visit.visit);
        return {
            wait: async (specs: FlowEventWaitSpec[], options: { until: string; data?: unknown }) => {
                const until = Date.parse(options.until);
                if (!Number.isFinite(until)) throw new FlowStepError('config_error', 'until must be an ISO time');
                const createdAt = visit.now().toISOString();
                const rows = specs.map((spec) => {
                    if (typeof spec.event !== 'string' || !spec.event || spec.event.includes('*')) throw new FlowStepError('config_error', `an event wait names one event type, not a pattern (${String(spec.event)})`);
                    const stored: StoredMatch = {
                        ...(spec.match && Object.keys(spec.match).length ? { match: spec.match } : {}),
                        ...(spec.filter ? { filter: spec.filter } : {}),
                        until,
                        permissions: [...visit.permissions],
                        step: { type: visit.stepType, flow: visit.flow, ...(options.data !== undefined ? { data: options.data } : {}) },
                    };
                    return { id: randomUUID(), runId: visit.runId, stepId: visit.nodeId, tokenId, type: spec.event, matchJson: JSON.stringify(stored), createdAt };
                });
                if (rows.length) await this.options.store.insertEventWaits(rows);
                else await this.options.store.deleteEventWaits({ runId: visit.runId, stepId: visit.nodeId, tokenId });
            },
            clear: async () => void (await this.options.store.deleteEventWaits({ runId: visit.runId, stepId: visit.nodeId, tokenId })),
        };
    }

    /** Tells the subscribers service what an event did to the flow of a run (one store read, only when something listens). */
    private async countRun(runId: string, outcome: 'resumed' | 'failed'): Promise<void> {
        if (!this.options.count) return;
        try {
            const run = await this.options.store.getRun(runId);
            if (run) this.options.count(run.flowId, outcome);
        } catch {
            // counting never fails a delivery
        }
    }

    step(): Pick<FlowStepType, 'execute'> {
        return {
            execute: async (ctx) => {
                const c = ctx.config;
                const pattern = typeof c.event === 'string' ? c.event : '';
                // One event type: a wait row is found by the type of the event that arrives, so a pattern could never be satisfied
                if (pattern.includes('*')) throw new FlowStepError('config_error', `event is one event type, not a pattern (${pattern})`);
                const ms = parseDuration(c.timeout);
                if (ms === undefined) throw new FlowStepError('config_error', 'timeout must be a duration such as 30s, 5m or 2d');
                if (ms > MAX_WAIT_MS) throw new FlowStepError('config_error', 'a wait is at most 30 days');
                const filter = typeof c.filter === 'string' && c.filter.trim() ? c.filter : undefined;
                if (filter) parseExpression(filter);
                const match = c.match && typeof c.match === 'object' && !Array.isArray(c.match) && Object.keys(c.match).length ? (c.match as Record<string, unknown>) : undefined;
                const stored: StoredMatch = { ...(match ? { match } : {}), ...(filter ? { filter } : {}), until: ctx.now().getTime() + ms, permissions: [...(ctx.caller.permissions ?? [])] };
                await this.options.store.insertEventWait({ id: randomUUID(), runId: ctx.runId, stepId: ctx.nodeId, tokenId: String(ctx.visit ?? 1), type: pattern, matchJson: JSON.stringify(stored), createdAt: ctx.now().toISOString() });
                return { wait: { signal: true, until: new Date(ctx.now().getTime() + ms).toISOString(), note: { event: pattern, ...(filter ? { filter } : {}), ...(match ? { match } : {}) } } };
            },
        };
    }

    async start(): Promise<void> {
        if (this.disposed) return;
        // One handler of the group acts on each event, wherever it was published
        // A batch group: one call at a time per copy with what is ready, no timer (a host bus without batches gets the events one by one)
        const bus = this.options.eventBus;
        this.unsubscribe = bus.subscribeBatch
            ? bus.subscribeBatch('*', (events) => this.collect(events), { group: WAITS_GROUP, source: '@qodalis/cli-server-plugin-flows', maxBatch: 200, maxAttempts: 5, ...eventGroupDeclaration(WAITS_GROUP) })
            : bus.subscribe('*', (event) => this.collect([event]), { group: WAITS_GROUP, source: '@qodalis/cli-server-plugin-flows', maxAttempts: 5, ...eventGroupDeclaration(WAITS_GROUP) });
        this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
        this.timer.unref?.();
    }

    dispose(): void {
        this.disposed = true;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    /** Drops the waits of a run that ended, by its id: whichever process ends the run (the one that wrote the row, another copy, a restarted one) does it. */
    async runEnded(runId: string): Promise<void> {
        await this.options.store.deleteEventWaits({ runId });
    }

    /** Drops waits older than any wait can be (their runs are gone). */
    async sweep(): Promise<void> {
        try {
            await this.options.store.deleteEventWaits({ createdBefore: new Date(this.options.clock().getTime() - STALE_MS).toISOString() });
        } catch (err) {
            this.options.logger?.warn(`flows: sweeping the event waits failed: ${String(err)}`);
        }
    }

    // ------------------------------------------------------------------ events

    /** One call of the batch group: what the transport had ready (at most 200 events), in one read of the waits. No timer. */
    private async collect(events: CliEvent[]): Promise<void> {
        if (this.disposed) return;
        const relevant = events.filter((event) => {
            const declared = this.options.events?.find(event.type);
            return !declared || (eventTriggers(declared) && triggerRequirement(declared).ok);
        });
        if (relevant.length) await this.process(relevant);
    }

    private async process(events: CliEvent[]): Promise<void> {
        const types = new Set<string>(events.map((e) => e.type));
        const rows = await this.options.store.eventWaitsOfTypes([...types]);
        if (rows.length === 0) return;
        const now = this.options.clock().getTime();
        const done = new Set<string>();
        const failed = new Set<string>();
        // The visits of plugin steps that left: all their rows go, also those of event types this batch did not carry
        const left = new Map<string, { runId: string; stepId: string; tokenId: string }>();
        let failure: unknown;
        for (const event of events) {
            for (const row of rows) {
                if (done.has(row.id) || failed.has(row.id) || row.type !== event.type) continue;
                let stored: StoredMatch;
                try {
                    stored = JSON.parse(row.matchJson) as StoredMatch;
                } catch {
                    done.add(row.id);
                    continue;
                }
                if (stored.until <= now) {
                    done.add(row.id);
                    continue;
                }
                // A permission-scoped type (or an internal one: events:admin) reaches only a run whose flow holds that permission; the wait stays
                const refused = checkEventTrigger(this.options.events?.find(event.type), (p) => hasCliPermission(stored.permissions ?? [], p));
                if (refused) {
                    this.skipped++;
                    if (!this.warned.has(`${row.runId}:${event.type}`)) {
                        this.warned.add(`${row.runId}:${event.type}`);
                        this.options.logger?.warn(`flows: run ${row.runId} does not wait for ${event.type}: ${refused.message}`);
                    }
                    continue;
                }
                const root = { type: event.type, id: event.id, data: event.data, timestamp: event.timestamp, source: event.source };
                if (stored.match && !matchEntries(stored.match).every(([path, value]) => sameValue(valueAt(root, path), value))) continue;
                if (stored.filter) {
                    try {
                        if (!isTruthy(evaluate(parseExpression(stored.filter), { event: root, data: event.data, id: event.id, timestamp: event.timestamp, source: event.source }))) continue;
                    } catch {
                        continue;
                    }
                }
                let result: FlowSignalResult = { port: 'out', output: { event: root } };
                if (stored.step) {
                    // A wait of a plugin's step: the step type judges the event (it may keep waiting)
                    const type = this.options.registry?.get(stored.step.type);
                    if (!type?.resolveWait) {
                        this.options.logger?.warn(`flows: run ${row.runId} waits for ${event.type} in a step (${stored.step.type}) that cannot judge it`);
                        continue;
                    }
                    let judged: FlowSignalResult | undefined;
                    try {
                        judged = await type.resolveWait(event, { runId: row.runId, nodeId: row.stepId, visit: Number(row.tokenId), flow: stored.step.flow, permissions: stored.permissions ?? [], data: stored.step.data });
                    } catch (err) {
                        this.options.logger?.warn(`flows: judging ${event.type} for run ${row.runId}: ${String(err)}`);
                        failure ??= err;
                        failed.add(row.id);
                        continue;
                    }
                    if (!judged) continue;
                    result = judged;
                }
                try {
                    // `false`: the run is no longer waiting there (it timed out or ended): the row goes either way
                    await this.options.service().signal(row.runId, row.stepId, Number(row.tokenId), result);
                    void this.countRun(row.runId, 'resumed');
                } catch (err) {
                    void this.countRun(row.runId, 'failed');
                    // A store that failed is not a run that is gone: the row stays and the delivery fails, so the transport delivers the events again and the run is
                    // resumed (a lost resume would leave it to time out)
                    this.options.logger?.warn(`flows: delivering ${event.type} to run ${row.runId}: ${String(err)}`);
                    failure ??= err;
                    failed.add(row.id);
                    continue;
                }
                done.add(row.id);
                // The other waits of the same visit are not needed any more
                if (stored.step) {
                    for (const other of rows) if (other.runId === row.runId && other.stepId === row.stepId && other.tokenId === row.tokenId) done.add(other.id);
                    left.set(`${row.runId}:${row.stepId}:${row.tokenId}`, { runId: row.runId, stepId: row.stepId, tokenId: row.tokenId });
                }
            }
        }
        if (done.size) await this.options.store.deleteEventWaits({ ids: [...done] });
        for (const visit of left.values()) await this.options.store.deleteEventWaits(visit);
        if (failure !== undefined) throw failure;
    }
}
