import {
    DEFAULT_EVENT_ATTEMPTS,
    EVENT_HANDLER_TIMEOUT_MS,
    eventRetryDelay,
    cliEventPatternMatches,
    type CliEvent,
    type CliEventDeadLetter,
    type CliEventGroup,
    type CliEventGroupStats,
    type CliEventTransportHost,
    type CliEventTransportStats,
    type ICliEventTransport,
} from '@qodalis/cli-server-abstractions';

export interface MemoryEventTransportOptions {
    /** Delay before the next delivery after `attempt` failed ones (default: 5 s, 30 s, 3 min, 18 min, 18 min ...). */
    retryDelay?: (attempt: number) => number;
    /** A handler that runs longer is a failed delivery (default 60 s). */
    handlerTimeoutMs?: number;
    /** How long `stop` waits for running handlers (default 10 s). */
    stopWaitMs?: number;
}

interface Entry {
    event: CliEvent;
    attempts: number;
    error: string;
    timer?: ReturnType<typeof setTimeout>;
}

interface GroupState {
    name: string;
    /** Undefined while this copy does not consume the group (unsubscribed; its pending events stay). */
    group?: CliEventGroup;
    pattern: string;
    source: string;
    maxAttempts: number;
    pending: Set<Entry>;
    /** Batch group: the events ready to be handed over, oldest first. */
    queue: Entry[];
    batchRunning: boolean;
    inFlight: number;
    dead: Map<string, CliEventDeadLetter>;
    lastDeliveredAt?: string;
}

const MAX_ERROR_CHARS = 2000;

/**
 * The default transport: one process. Groups deliver in memory with the contract's retries and dead letters; nothing survives a
 * restart. `publish` resolves after the first delivery to every group (the later ones are retries on timers).
 */
export class MemoryEventTransport implements ICliEventTransport {
    readonly name = 'memory';
    readonly durable = false;
    private readonly groups = new Map<string, GroupState>();
    private readonly running = new Set<Promise<void>>();
    private host?: CliEventTransportHost;
    private stopped = false;

    constructor(private readonly options: MemoryEventTransportOptions = {}) {}

    async start(host: CliEventTransportHost): Promise<void> {
        this.host = host;
        this.stopped = false;
        host.health.ok();
    }

    async stop(): Promise<void> {
        this.stopped = true;
        for (const state of this.groups.values()) for (const entry of state.pending) if (entry.timer) clearTimeout(entry.timer);
        const wait = this.options.stopWaitMs ?? 10_000;
        await Promise.race([Promise.allSettled([...this.running]), new Promise((resolve) => setTimeout(resolve, wait).unref?.())]);
    }

    async publish(events: CliEvent[]): Promise<void> {
        if (this.stopped) return;
        const touched = new Set<GroupState>();
        for (const event of events) {
            for (const state of this.groups.values()) {
                if (!state.group || !cliEventPatternMatches(event.type, state.pattern)) continue;
                if (state.group.batch) {
                    state.queue.push({ event, attempts: 0, error: '' });
                    touched.add(state);
                    continue;
                }
                // A synchronous handler is done when `publish` resolves; an asynchronous one (the flows.waits batch) goes on in the background
                void this.deliver(state, { event, attempts: 0, error: '' });
            }
        }
        // A batch group gets what is queued for it now, in one call (a synchronous handler is done when publish resolves)
        for (const state of touched) void this.drainBatch(state);
    }

    async idle(): Promise<void> {
        while (this.running.size) await Promise.allSettled([...this.running]);
    }

    async addGroup(group: CliEventGroup): Promise<void> {
        const known = this.groups.get(group.name);
        if (known) {
            if (known.pattern !== group.pattern) this.host?.log.warn(`event group ${group.name} is subscribed with the pattern ${group.pattern} here and ${known.pattern} before`);
            known.group = group;
            void this.drainBatch(known);
            known.pattern = group.pattern;
            known.source = group.source;
            known.maxAttempts = group.maxAttempts;
            return;
        }
        this.groups.set(group.name, { name: group.name, group, pattern: group.pattern, source: group.source, maxAttempts: group.maxAttempts || DEFAULT_EVENT_ATTEMPTS, pending: new Set(), queue: [], batchRunning: false, inFlight: 0, dead: new Map() });
    }

    async removeGroup(name: string): Promise<void> {
        const state = this.groups.get(name);
        if (state) state.group = undefined;
    }

    async stats(): Promise<CliEventTransportStats> {
        const groups: CliEventGroupStats[] = [...this.groups.values()]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((s) => ({ group: s.name, pattern: s.pattern, source: s.source, pending: s.pending.size + s.queue.length, inFlight: s.inFlight, dead: s.dead.size, ...(s.lastDeliveredAt ? { lastDeliveredAt: s.lastDeliveredAt } : {}) }));
        return { name: this.name, durable: this.durable, instances: 1, groups };
    }

    async deadLetters(group: string, page: number, size: number): Promise<{ items: CliEventDeadLetter[]; total: number }> {
        const all = [...(this.groups.get(group)?.dead.values() ?? [])].sort((a, b) => b.failedAt.localeCompare(a.failedAt));
        const from = (Math.max(page, 1) - 1) * size;
        return { items: all.slice(from, from + size), total: all.length };
    }

    async replay(group: string, ids?: string[]): Promise<number> {
        const state = this.groups.get(group);
        if (!state) return 0;
        const chosen = [...state.dead.values()].filter((d) => !ids || ids.includes(d.id));
        for (const letter of chosen) {
            state.dead.delete(letter.id);
            // Delivered again from the first attempt, outside this call
            if (state.group?.batch) {
                state.queue.push({ event: letter.event, attempts: 0, error: '' });
                void this.drainBatch(state);
            } else void this.deliver(state, { event: letter.event, attempts: 0, error: '' });
        }
        return chosen.length;
    }

    async discard(group: string, ids?: string[]): Promise<number> {
        const state = this.groups.get(group);
        if (!state) return 0;
        const chosen = [...state.dead.values()].filter((d) => !ids || ids.includes(d.id));
        for (const letter of chosen) state.dead.delete(letter.id);
        return chosen.length;
    }

    /**
     * One delivery. A handler that finishes synchronously is done when this returns (so `publish` resolves after it, as it did before groups
     * existed); an asynchronous one goes on in the background (the returned promise settles with it), retried if it fails or runs over the limit.
     */
    private deliver(state: GroupState, entry: Entry): Promise<void> | void {
        const group = state.group;
        if (!group) {
            // Not consumed here: it waits (another copy, or this one after a restart, continues)
            this.schedule(state, entry, 1000);
            return;
        }
        state.inFlight++;
        const succeeded = () => {
            state.lastDeliveredAt = new Date().toISOString();
        };
        const failed = (err: unknown) => {
            entry.attempts++;
            entry.error = String((err as Error)?.message ?? err).slice(0, MAX_ERROR_CHARS);
            if (entry.attempts >= state.maxAttempts) {
                state.dead.set(entry.event.id, { id: entry.event.id, group: state.name, event: entry.event, attempts: entry.attempts, error: entry.error, failedAt: new Date().toISOString() });
                this.host?.log.error(`event ${entry.event.type} (${entry.event.id}) is a dead letter of ${state.name}: ${entry.error}`);
            } else if (!this.stopped) {
                this.schedule(state, entry, (this.options.retryDelay ?? eventRetryDelay)(entry.attempts));
            }
        };
        let result: void | Promise<void>;
        try {
            result = group.handler(entry.event);
        } catch (err) {
            failed(err);
            state.inFlight--;
            return;
        }
        if (!result || typeof (result as Promise<void>).then !== 'function') {
            succeeded();
            state.inFlight--;
            return;
        }
        const timeoutMs = this.options.handlerTimeoutMs ?? EVENT_HANDLER_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const run = Promise.race([
            result as Promise<void>,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`the handler took more than ${timeoutMs / 1000} seconds`)), timeoutMs);
                timer.unref?.();
            }),
        ]).then(succeeded, failed).finally(() => {
            if (timer) clearTimeout(timer);
            state.inFlight--;
        });
        this.running.add(run);
        void run.finally(() => this.running.delete(run));
        return run;
    }

    /** One call of a batch group's handler with what is queued (at most `maxBatch`); one at a time, the next starts when it ends. */
    private drainBatch(state: GroupState): Promise<void> | void {
        const group = state.group;
        if (!group?.batch || state.batchRunning || state.queue.length === 0 || this.stopped) return;
        const take = state.queue.splice(0, group.batch.maxBatch);
        state.batchRunning = true;
        state.inFlight += take.length;
        const finish = () => {
            state.batchRunning = false;
            state.inFlight -= take.length;
            void this.drainBatch(state);
        };
        const succeeded = () => {
            state.lastDeliveredAt = new Date().toISOString();
        };
        const failed = (err: unknown) => {
            // Every event of the call is delivered again by the group's rules, each counting an attempt
            for (const entry of take) {
                entry.attempts++;
                entry.error = String((err as Error)?.message ?? err).slice(0, MAX_ERROR_CHARS);
                if (entry.attempts >= state.maxAttempts) {
                    state.dead.set(entry.event.id, { id: entry.event.id, group: state.name, event: entry.event, attempts: entry.attempts, error: entry.error, failedAt: new Date().toISOString() });
                    this.host?.log.error(`event ${entry.event.type} (${entry.event.id}) is a dead letter of ${state.name}: ${entry.error}`);
                } else if (!this.stopped) {
                    this.scheduleBatchRetry(state, entry, (this.options.retryDelay ?? eventRetryDelay)(entry.attempts));
                }
            }
        };
        let result: void | Promise<void>;
        try {
            result = group.batch.handler(take.map((e) => e.event));
        } catch (err) {
            failed(err);
            finish();
            return;
        }
        if (!result || typeof (result as Promise<void>).then !== 'function') {
            succeeded();
            finish();
            return;
        }
        const timeoutMs = this.options.handlerTimeoutMs ?? EVENT_HANDLER_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const run = Promise.race([
            result as Promise<void>,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`the handler took more than ${timeoutMs / 1000} seconds`)), timeoutMs);
                timer.unref?.();
            }),
        ]).then(succeeded, failed).finally(() => {
            if (timer) clearTimeout(timer);
            finish();
        });
        this.running.add(run);
        void run.finally(() => this.running.delete(run));
        return run;
    }

    private scheduleBatchRetry(state: GroupState, entry: Entry, delayMs: number): void {
        state.pending.add(entry);
        entry.timer = setTimeout(() => {
            state.pending.delete(entry);
            if (this.stopped) return;
            state.queue.push(entry);
            void this.drainBatch(state);
        }, delayMs);
        entry.timer.unref?.();
    }

    private schedule(state: GroupState, entry: Entry, delayMs: number): void {
        state.pending.add(entry);
        entry.timer = setTimeout(() => {
            state.pending.delete(entry);
            if (!this.stopped) void this.deliver(state, entry);
        }, delayMs);
        entry.timer.unref?.();
    }
}
