import { randomUUID } from 'crypto';
import { checkEventTrigger, hasCliPermission, eventTriggers, triggerRequirement, FlowStepError, type CliNormalizedDeclaration, type CliEvent, type CliPluginLogger, type FlowStepType, type ICliEventBus } from '@qodalis/cli-server-abstractions';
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
}

const SWEEP_MS = 600_000;
/** A wait is at most 30 days: older rows belong to runs that are gone. */
const STALE_MS = 31 * 86_400_000;
/** Events are collected this long (or up to 200) before the waits are read. */
const BATCH_MS = 50;
const BATCH_MAX = 200;
export const WAITS_GROUP = 'flows.waits';

interface Pending {
    event: CliEvent;
    resolve: () => void;
    reject: (err: unknown) => void;
}

/**
 * `control.waitForEvent` (contract section 8): a wait is a row of `FlowEventWaits`, written when the step parks and deleted when it leaves.
 * The group `flows.waits` collects the events it is given for up to 50 ms (at most 200), reads the waits of their types in one query,
 * evaluates `match` and the filter, and signals each matching run. Nothing is kept in memory and nothing is rebuilt at start, so
 * any copy of the server can deliver; a wait can be satisfied by an event published just before it began (queue latency).
 */
export class EventWaiters {
    private unsubscribe?: () => void;
    private timer?: ReturnType<typeof setInterval>;
    private batch: Pending[] = [];
    private batchTimer?: ReturnType<typeof setTimeout>;
    private disposed = false;
    /** Events skipped for lack of a permission (counted, each run and type warned once). */
    skipped = 0;
    private readonly warned = new Set<string>();
    /** Runs of this process that wrote a wait: only they pay a delete when they end (a leftover of another copy goes by expiry). */
    private readonly writers = new Set<string>();

    constructor(
        private readonly options: { service: () => FlowsService; store: FlowsStore; eventBus: ICliEventBus; clock: () => Date; logger?: CliPluginLogger; events?: { find(type: string): CliNormalizedDeclaration | undefined } },
    ) {}

    step(): Pick<FlowStepType, 'execute'> {
        return {
            execute: async (ctx) => {
                const c = ctx.config;
                const pattern = typeof c.event === 'string' ? c.event : '';
                const ms = parseDuration(c.timeout);
                if (ms === undefined) throw new FlowStepError('config_error', 'timeout must be a duration such as 30s, 5m or 2d');
                if (ms > MAX_WAIT_MS) throw new FlowStepError('config_error', 'a wait is at most 30 days');
                const filter = typeof c.filter === 'string' && c.filter.trim() ? c.filter : undefined;
                if (filter) parseExpression(filter);
                const match = c.match && typeof c.match === 'object' && !Array.isArray(c.match) && Object.keys(c.match).length ? (c.match as Record<string, unknown>) : undefined;
                const stored: StoredMatch = { ...(match ? { match } : {}), ...(filter ? { filter } : {}), until: ctx.now().getTime() + ms, permissions: [...(ctx.caller.permissions ?? [])] };
                this.writers.add(ctx.runId);
                await this.options.store.insertEventWait({ id: randomUUID(), runId: ctx.runId, stepId: ctx.nodeId, tokenId: String(ctx.visit ?? 1), type: pattern, matchJson: JSON.stringify(stored), createdAt: ctx.now().toISOString() });
                return { wait: { signal: true, until: new Date(ctx.now().getTime() + ms).toISOString(), note: { event: pattern, ...(filter ? { filter } : {}), ...(match ? { match } : {}) } } };
            },
        };
    }

    async start(): Promise<void> {
        if (this.disposed) return;
        // One handler of the group acts on each event, wherever it was published
        this.unsubscribe = this.options.eventBus.subscribe('*', (event) => this.collect(event), { group: WAITS_GROUP, maxAttempts: 5, parallel: 100 });
        this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
        this.timer.unref?.();
    }

    dispose(): void {
        this.disposed = true;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        if (this.batchTimer) clearTimeout(this.batchTimer);
        this.batchTimer = undefined;
        for (const p of this.batch.splice(0)) p.resolve();
    }

    /** Drops the waits of a run that ended. */
    async runEnded(runId: string): Promise<void> {
        if (!this.writers.delete(runId)) return;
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

    private collect(event: CliEvent): Promise<void> {
        if (this.disposed) return Promise.resolve();
        const declared = this.options.events?.find(event.type);
        if (declared && (!eventTriggers(declared) || !triggerRequirement(declared).ok)) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
            this.batch.push({ event, resolve, reject });
            if (this.batch.length >= BATCH_MAX) void this.flush();
            else this.batchTimer ??= setTimeout(() => void this.flush(), BATCH_MS);
        });
    }

    /** Takes the collected events and resolves each delivery when its batch is done (a failed read fails them, so the group tries again). */
    private async flush(): Promise<void> {
        if (this.batchTimer) clearTimeout(this.batchTimer);
        this.batchTimer = undefined;
        const taken = this.batch.splice(0, BATCH_MAX);
        if (taken.length === 0) return;
        if (this.batch.length) this.batchTimer = setTimeout(() => void this.flush(), 0);
        try {
            await this.process(taken.map((p) => p.event));
            for (const p of taken) p.resolve();
        } catch (err) {
            for (const p of taken) p.reject(err);
        }
    }

    private async process(events: CliEvent[]): Promise<void> {
        const types = new Set<string>();
        for (const e of events) {
            types.add(e.type);
            const colon = e.type.indexOf(':');
            if (colon > 0) types.add(`${e.type.slice(0, colon + 1)}*`);
        }
        const rows = await this.options.store.eventWaitsOfTypes([...types]);
        if (rows.length === 0) return;
        const now = this.options.clock().getTime();
        const done = new Set<string>();
        for (const event of events) {
            const namespace = event.type.indexOf(':') > 0 ? `${event.type.slice(0, event.type.indexOf(':') + 1)}*` : undefined;
            for (const row of rows) {
                if (done.has(row.id) || (row.type !== event.type && row.type !== namespace)) continue;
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
                done.add(row.id);
                const output = { event: root };
                try {
                    await this.options.service().signal(row.runId, row.stepId, Number(row.tokenId), { port: 'out', output });
                } catch (err) {
                    // The run is no longer waiting (it timed out or ended): the row goes either way
                    this.options.logger?.warn(`flows: delivering ${event.type} to run ${row.runId}: ${String(err)}`);
                }
            }
        }
        if (done.size) await this.options.store.deleteEventWaits({ ids: [...done] });
    }
}
