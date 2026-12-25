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
        for (const event of events) {
            for (const state of this.groups.values()) {
                if (!state.group || !cliEventPatternMatches(event.type, state.pattern)) continue;
                await this.deliver(state, { event, attempts: 0, error: '' });
            }
        }
    }

    async addGroup(group: CliEventGroup): Promise<void> {
        const known = this.groups.get(group.name);
        if (known) {
            if (known.pattern !== group.pattern) this.host?.log.warn(`event group ${group.name} is subscribed with the pattern ${group.pattern} here and ${known.pattern} before`);
            known.group = group;
            known.pattern = group.pattern;
            known.source = group.source;
            known.maxAttempts = group.maxAttempts;
            return;
        }
        this.groups.set(group.name, { name: group.name, group, pattern: group.pattern, source: group.source, maxAttempts: group.maxAttempts || DEFAULT_EVENT_ATTEMPTS, pending: new Set(), inFlight: 0, dead: new Map() });
    }

    async removeGroup(name: string): Promise<void> {
        const state = this.groups.get(name);
        if (state) state.group = undefined;
    }

    async stats(): Promise<CliEventTransportStats> {
        const groups: CliEventGroupStats[] = [...this.groups.values()]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((s) => ({ group: s.name, pattern: s.pattern, source: s.source, pending: s.pending.size, inFlight: s.inFlight, dead: s.dead.size, ...(s.lastDeliveredAt ? { lastDeliveredAt: s.lastDeliveredAt } : {}) }));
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
            void this.deliver(state, { event: letter.event, attempts: 0, error: '' });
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

    private deliver(state: GroupState, entry: Entry): Promise<void> {
        const group = state.group;
        if (!group) {
            // Not consumed here: it waits (another copy, or this one after a restart, continues)
            this.schedule(state, entry, 1000);
            return Promise.resolve();
        }
        state.inFlight++;
        const run = (async () => {
            const timeoutMs = this.options.handlerTimeoutMs ?? EVENT_HANDLER_TIMEOUT_MS;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    Promise.resolve().then(() => group.handler(entry.event)),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => reject(new Error(`the handler took more than ${timeoutMs / 1000} seconds`)), timeoutMs);
                        timer.unref?.();
                    }),
                ]);
                state.lastDeliveredAt = new Date().toISOString();
            } catch (err) {
                entry.attempts++;
                entry.error = String((err as Error)?.message ?? err).slice(0, MAX_ERROR_CHARS);
                if (entry.attempts >= state.maxAttempts) {
                    state.dead.set(entry.event.id, { id: entry.event.id, group: state.name, event: entry.event, attempts: entry.attempts, error: entry.error, failedAt: new Date().toISOString() });
                    this.host?.log.error(`event ${entry.event.type} (${entry.event.id}) is a dead letter of ${state.name}: ${entry.error}`);
                } else if (!this.stopped) {
                    this.schedule(state, entry, (this.options.retryDelay ?? eventRetryDelay)(entry.attempts));
                }
            } finally {
                if (timer) clearTimeout(timer);
                state.inFlight--;
            }
        })();
        this.running.add(run);
        void run.finally(() => this.running.delete(run));
        return run;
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
