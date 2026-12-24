import { FlowStepError, type CliEvent, type CliPluginLogger, type FlowStepType, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import { isTruthy, evaluate, parseExpression, type FlowExpressionNode } from './expression';
import { MAX_WAIT_MS } from './steps/control';
import { parseDuration } from './model';
import type { FlowsStore } from './store';
import type { FlowsService } from './service';

interface Waiter {
    runId: string;
    nodeId: string;
    visit: number;
    pattern: string;
    filter?: FlowExpressionNode;
    /** Event paths and the values they must equal (rendered when the wait started). */
    match?: Array<[string[], unknown]>;
    /** The deadline (ms since the epoch); after it the run leaves by `timeout` on its own and the waiter is dropped. */
    until: number;
    tries: number;
}

const SWEEP_MS = 60_000;

const matchEntries = (match: Record<string, unknown>): Array<[string[], unknown]> => Object.entries(match).map(([path, value]) => [path.replace(/^event\./, '').split('.'), value]);

const valueAt = (root: unknown, path: string[]): unknown => path.reduce<unknown>((v, key) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined), root);

/** Equal values; two scalars of different types (a number and its text) are equal when their text is. No expression is evaluated. */
function sameValue(a: unknown, b: unknown): boolean {
    if (a === undefined || b === undefined) return false;
    if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
    if (a === null || b === null || typeof a === 'object' || typeof b === 'object') return a === b;
    return String(a) === String(b);
}
const RETRY_MS = [100, 500, 2000];

/**
 * `control.waitForEvent` (contract section 7d): the waiting runs are indexed by event type in memory, so an event costs a map
 * lookup and, only for a match, one signal (a store write). The index is rebuilt at start from the waiting step rows.
 */
export class EventWaiters {
    private readonly exact = new Map<string, Set<Waiter>>();
    private readonly namespaces = new Map<string, Set<Waiter>>();
    private unsubscribe?: () => void;
    private timer?: ReturnType<typeof setInterval>;
    private disposed = false;

    constructor(
        private readonly options: { service: () => FlowsService; store: FlowsStore; eventBus: ICliEventBus; clock: () => Date; logger?: CliPluginLogger },
    ) {}

    /** The number of runs waiting (tests). */
    get size(): number {
        let n = 0;
        for (const map of [this.exact, this.namespaces]) for (const set of map.values()) n += set.size;
        return n;
    }

    step(): Pick<FlowStepType, 'execute'> {
        return {
            execute: async (ctx) => {
                const c = ctx.config;
                const pattern = typeof c.event === 'string' ? c.event : '';
                const ms = parseDuration(c.timeout);
                if (ms === undefined) throw new FlowStepError('config_error', 'timeout must be a duration such as 30s, 5m or 2d');
                if (ms > MAX_WAIT_MS) throw new FlowStepError('config_error', 'a wait is at most 30 days');
                const filter = typeof c.filter === 'string' && c.filter.trim() ? c.filter : undefined;
                const match = c.match && typeof c.match === 'object' && !Array.isArray(c.match) && Object.keys(c.match).length ? (c.match as Record<string, unknown>) : undefined;
                this.add({ runId: ctx.runId, nodeId: ctx.nodeId, visit: ctx.visit ?? 1, pattern, filter: filter ? parseExpression(filter) : undefined, match: match ? matchEntries(match) : undefined, until: ctx.now().getTime() + ms, tries: 0 });
                return { wait: { signal: true, until: new Date(ctx.now().getTime() + ms).toISOString(), note: { event: pattern, ...(filter ? { filter } : {}), ...(match ? { match } : {}) } } };
            },
        };
    }

    // ------------------------------------------------------------------ the index

    private bucket(pattern: string): Set<Waiter> {
        const namespace = pattern.endsWith(':*');
        const map = namespace ? this.namespaces : this.exact;
        const key = namespace ? pattern.slice(0, -1) : pattern;
        let set = map.get(key);
        if (!set) map.set(key, (set = new Set()));
        return set;
    }

    private add(waiter: Waiter): void {
        // A visit registers once (a retry of the step must not double it)
        const set = this.bucket(waiter.pattern);
        for (const w of set) if (w.runId === waiter.runId && w.nodeId === waiter.nodeId && w.visit === waiter.visit) set.delete(w);
        set.add(waiter);
    }

    private remove(waiter: Waiter): void {
        this.bucket(waiter.pattern).delete(waiter);
    }

    async start(): Promise<void> {
        await this.rebuild();
        if (this.disposed) return;
        this.unsubscribe = this.options.eventBus.subscribe('*', (event) => this.onEvent(event));
        this.timer = setInterval(() => this.sweep(), SWEEP_MS);
        this.timer.unref?.();
    }

    dispose(): void {
        this.disposed = true;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        this.exact.clear();
        this.namespaces.clear();
    }

    /** Reads the waiting step rows once (at start): their `note` says what each run waits for. */
    private async rebuild(): Promise<void> {
        const { store } = this.options;
        for (let page = 1; ; page++) {
            const runs = await store.listRuns({ status: 'waiting', paging: { page, size: 100, skip: (page - 1) * 100 } });
            for (const run of runs.items) {
                const steps = await store.listSteps(run.id, { page: 1, size: 100, skip: 0 });
                for (const row of steps.items) {
                    if (row.type !== 'control.waitForEvent' || row.status !== 'waiting' || !row.output || typeof row.output !== 'object') continue;
                    const note = row.output as { event?: unknown; filter?: unknown; match?: unknown };
                    if (typeof note.event !== 'string') continue;
                    const full = await store.getRun(run.id);
                    const until = full?.wakeAt ? Date.parse(full.wakeAt) : Number.NaN;
                    try {
                        this.add({ runId: run.id, nodeId: row.nodeId, visit: row.visit, pattern: note.event, filter: typeof note.filter === 'string' ? parseExpression(note.filter) : undefined, match: note.match && typeof note.match === 'object' && !Array.isArray(note.match) ? matchEntries(note.match as Record<string, unknown>) : undefined, until: Number.isNaN(until) ? this.options.clock().getTime() + MAX_WAIT_MS : until, tries: 0 });
                    } catch (err) {
                        this.options.logger?.warn(`flows: not waiting for events in run ${run.id}: ${String(err)}`);
                    }
                }
            }
            if (page * 100 >= runs.total) break;
        }
    }

    // ------------------------------------------------------------------ events

    private onEvent(event: CliEvent): void {
        if (this.disposed || this.size === 0) return;
        const candidates: Waiter[] = [...(this.exact.get(event.type) ?? [])];
        const colon = event.type.indexOf(':');
        if (colon > 0) candidates.push(...(this.namespaces.get(event.type.slice(0, colon + 1)) ?? []));
        if (candidates.length === 0) return;
        const now = this.options.clock().getTime();
        for (const waiter of candidates) {
            if (waiter.until <= now) {
                this.remove(waiter);
                continue;
            }
            if (waiter.match) {
                const root = { type: event.type, id: event.id, data: event.data, timestamp: event.timestamp, source: event.source };
                if (!waiter.match.every(([path, value]) => sameValue(valueAt(root, path), value))) continue;
            }
            if (waiter.filter) {
                try {
                    if (!isTruthy(evaluate(waiter.filter, { event: { type: event.type, id: event.id, data: event.data, timestamp: event.timestamp, source: event.source }, data: event.data, id: event.id, timestamp: event.timestamp, source: event.source }))) continue;
                } catch {
                    continue;
                }
            }
            this.deliver(waiter, event);
        }
    }

    private deliver(waiter: Waiter, event: CliEvent): void {
        this.remove(waiter);
        const output = { event: { type: event.type, id: event.id, data: event.data, timestamp: event.timestamp, source: event.source } };
        void this.options
            .service()
            .signal(waiter.runId, waiter.nodeId, waiter.visit, { port: 'out', output })
            .then(async (delivered) => {
                if (delivered || this.disposed || waiter.tries >= RETRY_MS.length) return;
                // The run may still be parking its step: try again shortly while it is alive
                const run = await this.options.store.getRun(waiter.runId);
                if (!run || ['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return;
                const delay = RETRY_MS[waiter.tries++];
                setTimeout(() => {
                    if (!this.disposed) this.deliver(waiter, event);
                }, delay).unref?.();
            })
            .catch((err) => this.options.logger?.warn(`flows: delivering ${event.type} to run ${waiter.runId}: ${String(err)}`));
    }

    /** Drops the waiters whose deadline passed (their runs left by `timeout`). */
    sweep(): void {
        const now = this.options.clock().getTime();
        for (const map of [this.exact, this.namespaces]) for (const set of map.values()) for (const w of set) if (w.until <= now) set.delete(w);
    }
}
