import {
    DEFAULT_EVENT_ATTEMPTS,
    DEFAULT_EVENT_PARALLEL,
    EVENT_HANDLER_TIMEOUT_MS,
    eventRetryDelay,
    cliEventPatternMatches,
    EventTokenBucket,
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
    /** The most deliveries of one group that wait in memory (default 100,000); tests lower it. */
    maxPending?: number;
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
    /** A plain group: the deliveries over its `parallel` limit wait here, oldest first. */
    waiting: Entry[];
    /** `pump` is running (a handler that ends at once does not start another pump inside it). */
    pumping?: boolean;
    /** Events of a group this copy does not consume: they wait without timers (at most 10,000, the oldest dropped). */
    held: Entry[];
    inFlight: number;
    dead: Map<string, CliEventDeadLetter>;
    lastDeliveredAt?: string;
    /** `ratePerSecond` of the group this copy consumes: a delivery starts only with a token. */
    bucket?: EventTokenBucket;
    rateTimer?: ReturnType<typeof setTimeout>;
    /** Paused: nothing new starts; what is running finishes, the rest waits (lost with a restart: memory). */
    paused?: boolean;
}

const MAX_ERROR_CHARS = 2000;
/** Dead letters kept per group, the oldest dropped (contract 4.5). */
const MAX_DEAD_LETTERS = 1000;
/** Events kept for a group nobody consumes in this process. */
const MAX_HELD_EVENTS = 10_000;
/** Deliveries a group holds for a slow handler (waiting or queued for a batch); beyond it the oldest becomes a dead letter. */
const MAX_PENDING_EVENTS = 100_000;

/** A publish that every group took except the named ones, which are full and paused or rate limited (their deliveries were refused, the rest was delivered). */
export class CliEventGroupFullError extends Error {
    constructor(readonly groups: string[], detail: string) {
        super(`the event group ${groups.join(', ')} is full: ${detail}`);
        this.name = 'CliEventGroupFullError';
    }
}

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
    /** When each full group was last warned about. */
    private readonly fullWarnedAt = new Map<string, number>();

    constructor(private readonly options: MemoryEventTransportOptions = {}) {}

    async start(host: CliEventTransportHost): Promise<void> {
        this.host = host;
        this.stopped = false;
        host.health.ok();
    }

    async stop(): Promise<void> {
        this.stopped = true;
        for (const state of this.groups.values()) {
            for (const entry of state.pending) if (entry.timer) clearTimeout(entry.timer);
            if (state.rateTimer) clearTimeout(state.rateTimer);
            state.rateTimer = undefined;
        }
        const wait = this.options.stopWaitMs ?? 10_000;
        await Promise.race([Promise.allSettled([...this.running]), new Promise((resolve) => setTimeout(resolve, wait).unref?.())]);
    }

    async publish(events: CliEvent[]): Promise<void> {
        // A publish that was not taken fails (contract 22)
        if (this.stopped) throw new Error('the events memory transport is stopped');
        const bound = this.options.maxPending ?? MAX_PENDING_EVENTS;
        // A paused or rate-limited group that is full takes nothing more: only ITS delivery is refused (the event still reaches every other group), instead of dead-lettering events nobody attempted (contract 30, 32)
        const full = new Map<GroupState, number>();
        const touched = new Set<GroupState>();
        for (const event of events) {
            for (const state of this.groups.values()) {
                if (!cliEventPatternMatches(event.type, state.pattern)) continue;
                if (state.group && (state.paused || state.bucket)) {
                    const waiting = state.waiting.length + state.queue.length;
                    if (waiting >= bound) {
                        full.set(state, waiting);
                        continue;
                    }
                }
                if (!state.group) {
                    // Nobody consumes the group here (unsubscribed): the event waits for a subscriber, as it does on a durable transport
                    this.hold(state, { event, attempts: 0, error: '' });
                    continue;
                }
                if (state.group.batch) {
                    state.queue.push({ event, attempts: 0, error: '' });
                    this.limitPending(state, state.queue);
                    touched.add(state);
                    continue;
                }
                // A synchronous handler is done when `publish` resolves; an asynchronous one (the flows.waits batch) goes on in the background
                void this.deliver(state, { event, attempts: 0, error: '' });
            }
        }
        // A batch group gets what is queued for it now, in one call (a synchronous handler is done when publish resolves)
        for (const state of touched) void this.drainBatch(state);
        if (full.size) {
            // Said once a minute per group, not once per publish
            const now = Date.now();
            for (const [state, waiting] of full) {
                if (now - (this.fullWarnedAt.get(state.name) ?? 0) < 60_000) continue;
                this.fullWarnedAt.set(state.name, now);
                this.host?.log.warn(`the event group ${state.name} is ${state.paused ? 'paused' : 'rate limited'} and ${waiting.toLocaleString('en')} events wait for it: its events are refused until it is resumed or drained`);
            }
            throw new CliEventGroupFullError([...full.keys()].map((state) => state.name), [...full].map(([state, waiting]) => `${state.name} (${state.paused ? 'paused' : 'rate limited'}, ${waiting} waiting)`).join(', '));
        }
    }

    async idle(): Promise<void> {
        while (this.running.size) await Promise.allSettled([...this.running]);
    }

    async addGroup(group: CliEventGroup): Promise<void> {
        const known = this.groups.get(group.name);
        // Registered without consuming (contract 28.2): the group is known and listed, its events wait for a copy that consumes it
        const consume = group.consume !== false;
        if (known) {
            if (known.pattern !== group.pattern) this.host?.log.warn(`event group ${group.name} is subscribed with the pattern ${group.pattern} here and ${known.pattern} before`);
            if (!consume) return;
            known.group = group;
            known.bucket = group.ratePerSecond ? new EventTokenBucket(group.ratePerSecond, Date.now()) : undefined;
            this.release(known);
            this.pump(known);
            void this.drainBatch(known);
            known.pattern = group.pattern;
            known.source = group.source;
            known.maxAttempts = group.maxAttempts;
            return;
        }
        this.groups.set(group.name, {
            name: group.name,
            group: consume ? group : undefined,
            pattern: group.pattern,
            source: group.source,
            maxAttempts: group.maxAttempts || DEFAULT_EVENT_ATTEMPTS,
            pending: new Set(),
            queue: [],
            batchRunning: false,
            waiting: [],
            held: [],
            inFlight: 0,
            dead: new Map(),
            ...(consume && group.ratePerSecond ? { bucket: new EventTokenBucket(group.ratePerSecond, Date.now()) } : {}),
        });
    }

    async removeGroup(name: string): Promise<void> {
        const state = this.groups.get(name);
        if (!state) return;
        state.group = undefined;
        // What waited for a free slot waits for a subscriber now
        state.held.push(...state.waiting.splice(0, state.waiting.length));
        if (state.held.length > MAX_HELD_EVENTS) state.held.splice(0, state.held.length - MAX_HELD_EVENTS);
    }

    /** Pauses or resumes a group of this copy (contract 28.2); the state is lost with the process. */
    async setGroupState(name: string, state: 'running' | 'paused'): Promise<{ durable: boolean }> {
        const group = this.groups.get(name);
        if (!group) return { durable: false };
        group.paused = state === 'paused';
        if (!group.paused) {
            this.pump(group);
            void this.drainBatch(group);
        }
        return { durable: false };
    }

    /** Drops the group's pending deliveries of this copy: waiting, queued, held and waiting for a retry. In flight and dead letters stay. */
    async purgeGroup(name: string): Promise<number> {
        const state = this.groups.get(name);
        if (!state) return 0;
        let purged = state.waiting.length + state.queue.length + state.held.length + state.pending.size;
        for (const entry of state.pending) if (entry.timer) clearTimeout(entry.timer);
        state.pending.clear();
        state.waiting.length = 0;
        state.queue.length = 0;
        state.held.length = 0;
        return purged;
    }

    async stats(): Promise<CliEventTransportStats> {
        const groups: CliEventGroupStats[] = [...this.groups.values()]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((s) => ({ group: s.name, pattern: s.pattern, source: s.source, pending: s.pending.size + s.queue.length + s.waiting.length + s.held.length, inFlight: s.inFlight, dead: s.dead.size, maxAttempts: s.maxAttempts, ...(s.paused ? { state: 'paused' as const } : {}), pauseDurable: false, ...(s.lastDeliveredAt ? { lastDeliveredAt: s.lastDeliveredAt } : {}) }));
        return { name: this.name, durable: this.durable, instances: 1, groups };
    }

    async deadLetters(group: string, page: number, size: number): Promise<{ items: CliEventDeadLetter[]; total: number }> {
        const all = [...(this.groups.get(group)?.dead.values() ?? [])].sort((a, b) => b.failedAt.localeCompare(a.failedAt));
        const from = (Math.max(page, 1) - 1) * size;
        return { items: all.slice(from, from + size), total: all.length };
    }

    async replay(group: string, ids?: string[], limit?: number, before?: string): Promise<number> {
        const state = this.groups.get(group);
        if (!state) return 0;
        const chosen = [...state.dead.values()].filter((d) => (!ids || ids.includes(d.id)) && (before === undefined || d.failedAt < before)).slice(0, limit ?? Infinity);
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

    async discard(group: string, ids?: string[], limit?: number, before?: string): Promise<number> {
        const state = this.groups.get(group);
        if (!state) return 0;
        const chosen = [...state.dead.values()].filter((d) => (!ids || ids.includes(d.id)) && (before === undefined || d.failedAt < before)).slice(0, limit ?? Infinity);
        for (const letter of chosen) state.dead.delete(letter.id);
        return chosen.length;
    }

    /**
     * One delivery. A handler that finishes synchronously is done when this returns (so `publish` resolves after it, as it did before groups
     * existed); an asynchronous one goes on in the background (the returned promise settles with it), retried if it fails or runs over the limit.
     */
    private deliver(state: GroupState, entry: Entry, fromPump = false): Promise<void> | void {
        const group = state.group;
        if (!group) {
            // Not consumed here: it waits, without a timer, until a subscriber comes (another copy, or this one after a restart, continues)
            this.hold(state, entry);
            return;
        }
        // `parallel` deliveries of the group at once; the rest wait their turn
        if (state.inFlight >= (group.parallel ?? DEFAULT_EVENT_PARALLEL)) {
            state.waiting.push(entry);
            this.limitPending(state, state.waiting);
            return;
        }
        // A paused group starts nothing new; the delivery waits for the resume (a held one waits for a subscriber, above)
        if (state.paused) {
            state.waiting.push(entry);
            this.limitPending(state, state.waiting);
            return;
        }
        // A rate-limited group starts a delivery only with a token, and never ahead of the ones that already wait for one
        if (state.bucket && ((!fromPump && state.waiting.length > 0) || state.bucket.take(1, Date.now()) === 0)) {
            state.waiting.push(entry);
            this.limitPending(state, state.waiting);
            this.armRate(state);
            return;
        }
        state.inFlight++;
        const succeeded = () => {
            state.lastDeliveredAt = new Date().toISOString();
            this.host?.observe?.(state.name, 'delivered', entry.event);
        };
        const failed = (err: unknown) => {
            entry.attempts++;
            entry.error = String((err as Error)?.message ?? err).slice(0, MAX_ERROR_CHARS);
            this.host?.observe?.(state.name, 'failed', entry.event, entry.error);
            if (entry.attempts >= state.maxAttempts) {
                this.bury(state, entry);
            } else if (!this.stopped) {
                this.host?.observe?.(state.name, 'retried', entry.event);
                this.schedule(state, entry, (this.options.retryDelay ?? eventRetryDelay)(entry.attempts));
            }
        };
        let result: void | Promise<void>;
        try {
            result = group.handler(entry.event);
        } catch (err) {
            failed(err);
            state.inFlight--;
            this.pump(state);
            return;
        }
        if (!result || typeof (result as Promise<void>).then !== 'function') {
            succeeded();
            state.inFlight--;
            this.pump(state);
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
            this.pump(state);
        });
        this.running.add(run);
        void run.finally(() => this.running.delete(run));
        return run;
    }

    /** One call of a batch group's handler with what is queued (at most `maxBatch`); one at a time, the next starts when it ends. */
    private drainBatch(state: GroupState): Promise<void> | void {
        const group = state.group;
        if (!group?.batch || state.batchRunning || state.queue.length === 0 || this.stopped || state.paused) return;
        // A rate-limited batch group takes only as many events as it has tokens (a token is one event)
        const allowed = state.bucket ? state.bucket.take(Math.min(group.batch.maxBatch, state.queue.length), Date.now()) : group.batch.maxBatch;
        if (allowed === 0) {
            this.armRate(state);
            return;
        }
        const take = state.queue.splice(0, allowed);
        state.batchRunning = true;
        state.inFlight += take.length;
        const finish = () => {
            state.batchRunning = false;
            state.inFlight -= take.length;
            void this.drainBatch(state);
        };
        const succeeded = () => {
            state.lastDeliveredAt = new Date().toISOString();
            for (const entry of take) this.host?.observe?.(state.name, 'delivered', entry.event);
        };
        const failed = (err: unknown) => {
            // Every event of the call is delivered again by the group's rules, each counting an attempt
            for (const entry of take) {
                entry.attempts++;
                entry.error = String((err as Error)?.message ?? err).slice(0, MAX_ERROR_CHARS);
                this.host?.observe?.(state.name, 'failed', entry.event, entry.error);
                if (entry.attempts >= state.maxAttempts) {
                    this.bury(state, entry);
                } else if (!this.stopped) {
                    this.host?.observe?.(state.name, 'retried', entry.event);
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

    /** A failed event out of attempts becomes a dead letter; a group keeps at most 1,000, the oldest dropped. */
    private bury(state: GroupState, entry: Entry): void {
        state.dead.set(entry.event.id, { id: entry.event.id, group: state.name, event: entry.event, attempts: entry.attempts, error: entry.error, failedAt: new Date().toISOString() });
        while (state.dead.size > MAX_DEAD_LETTERS) state.dead.delete(state.dead.keys().next().value as string);
        this.host?.observe?.(state.name, 'dead', entry.event);
        this.host?.log.error(`event ${entry.event.type} (${entry.event.id}) is a dead letter of ${state.name}: ${entry.error}`);
    }

    /**
     * Starts the waiting deliveries of a plain group while it has room under `parallel`. Not re-entered: a handler that ends at once would otherwise nest one
     * call per waiting entry (a stack overflow past a few thousand).
     */
    private pump(state: GroupState): void {
        if (state.pumping) return;
        state.pumping = true;
        try {
            const limit = state.group?.parallel ?? DEFAULT_EVENT_PARALLEL;
            while (!this.stopped && state.group && !state.group.batch && !state.paused && state.waiting.length && state.inFlight < limit) {
                // Without a token the entry stays where it is; the timer comes back for it
                if (state.bucket && state.bucket.available(Date.now()) < 1) {
                    this.armRate(state);
                    break;
                }
                void this.deliver(state, state.waiting.shift()!, true);
            }
        } finally {
            state.pumping = false;
        }
    }

    /** Comes back when the bucket has a token again: a plain group's waiting deliveries start, a batch group drains what is queued. */
    private armRate(state: GroupState): void {
        if (!state.bucket || state.rateTimer || this.stopped) return;
        state.rateTimer = setTimeout(() => {
            state.rateTimer = undefined;
            this.pump(state);
            void this.drainBatch(state);
        }, Math.max(1, state.bucket.msUntilToken(Date.now())));
        state.rateTimer.unref?.();
    }

    /** A handler slower than the publishers must not grow memory for ever: past the bound the oldest delivery is dead-lettered. */
    private limitPending(state: GroupState, queue: Entry[]): void {
        while (queue.length > (this.options.maxPending ?? MAX_PENDING_EVENTS)) {
            const entry = queue.shift()!;
            entry.error = "the group's queue is full: the handler is slower than the events";
            this.bury(state, entry);
        }
    }

    /** An event of a group nobody consumes here waits for a subscriber; at most 10,000 wait, the oldest dropped. */
    private hold(state: GroupState, entry: Entry): void {
        state.held.push(entry);
        if (state.held.length > MAX_HELD_EVENTS) state.held.splice(0, state.held.length - MAX_HELD_EVENTS);
    }

    /** A subscriber came back: what waited for it is delivered. */
    private release(state: GroupState): void {
        const held = state.held.splice(0, state.held.length);
        for (const entry of held) {
            if (state.group?.batch) state.queue.push(entry);
            else void this.deliver(state, entry);
        }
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
