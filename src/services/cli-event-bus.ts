import { AsyncLocalStorage } from 'async_hooks';
import { isOfficialSource } from '../events/official-plugins';
import { randomUUID } from 'crypto';
import {
    cliEventLimitProblem,
    DEFAULT_EVENT_ATTEMPTS,
    DEFAULT_EVENT_PARALLEL,
    DEFAULT_EVENT_BATCH,
    MAX_EVENT_BATCH,
    MAX_EVENT_PARALLEL,
    EVENT_GROUP_NAME,
    MIN_EVENT_RATE,
    MAX_EVENT_RATE,
    SCHEDULED_CLAIM_MARGIN_MS,
    SCHEDULED_CLAIM_MS,
    SCHEDULED_PAGE,
    MAX_MEMORY_SCHEDULED_BYTES,
    MAX_SCHEDULED_DATA_BYTES,
    MAX_SCHEDULED_PER_CALLER,
    SCHEDULED_SWEEP_MS,
    resolveEventDelay,
    releaseScheduledEvent,
    type CliScheduledClaim,
    type CliScheduledEvent,
    type ICliScheduledEventStore,
    type CliEventGroupDeclaration,
    EVENT_GROUP_DECLARATIONS,
    type CliEventDeadLetter,
    type CliEventGroup,
    type CliEventSubscribeOptions,
    type CliEventTransportStats,
    type ICliEventTransport,
    CliEvent,
    CliEventAudience,
    CliEventHandler,
    CliEventBatchHandler,
    CliEventPublishOptions,
    ICliEventBus,
    MAX_EVENT_HOPS,
    cliEventPatternMatches,
    createCliEvent,
    eventSubscriberKey,
    resolveEventAudience,
} from '@qodalis/cli-server-abstractions';
import type { CliCatalogEntry } from '../events/cli-event-catalog';
import { CliEventGroupFullError, MemoryEventTransport } from '../events/memory-event-transport';
import { MemoryScheduledEventStore } from '../events/scheduled-events';
import { CliEventStats, type GroupGauges, type SampleInput, type SubscriberMeta } from '../events/cli-event-stats';
import { createLogger } from '../utils/logger';

const logger = createLogger('EventBus');

export interface CliEventBusOptions {
    /** The event catalog (declarations decide audience, ownership and locality); without one every type is undeclared, so internal. */
    catalog?: () => { find(type: string): CliCatalogEntry | undefined } | undefined;
    /** This copy's id (default: a new UUID); given to the transport. */
    instanceId?: string;
    /** The transport events travel over (default: memory, one process). */
    transport?: ICliEventTransport;
    /** Reports the service `events` as ok or failing. */
    health?: { ok(): void; failing(message: string): void };
    /** Keep the event numbers (contract 27.1; default true). `false` turns the counters and the sampler off. */
    stats?: boolean;
    /** How often this copy releases the scheduled events that are due (default 5,000 ms, contract 28.1). */
    scheduledSweepMs?: number;
    /** How long a claim on scheduled rows lasts (default 60,000 ms, contract 30); tests shorten it. */
    scheduledClaimMs?: number;
}

/** Events published before the bus attached to its transport are held, up to this many. */
export const MAX_HELD_EVENTS = 10_000;
/** The events this copy saw last (published here or delivered from another copy). */
export const EVENT_HISTORY_SIZE = 1_000;

/**
 * The server's event bus (`createCliServer` creates one: `result.eventBus`). Handlers
 * run in subscription order; a handler that throws is logged and the others still run,
 * so publishing never fails the action that publishes.
 *
 * The bus decides, once, who may see an event (contract 3A.1): the declaration's audience (an undeclared type is internal), the owner of
 * a declared type (a publish from another source is refused unless the type is `publishable`), and the chain: an event published while a
 * handler runs takes that event as its cause (`causationId`, `correlationId`, `hops + 1`), and a chain over 16 hops is dropped.
 */
/** The bus refuses this event for good (it belongs to another plugin, is over a limit or too deep): retrying will never help. */
export class CliEventRefusedError extends Error {
    readonly refused = true;
    constructor(reason: string) {
        super(`refused: ${reason}`);
        this.name = 'CliEventRefusedError';
    }
}

/** A delayed publish the server refuses (contract 28.1): the route and the command answer with `status` and `code`. */
export class CliEventScheduleError extends Error {
    /** Retrying never helps (a bad time or size, a transport that holds no delayed events): the outbox relay removes such a row instead of keeping it for ever. */
    get refused(): boolean {
        return this.status === 400 || this.code === 'delay_needs_database';
    }

    /** The store is full for now (`429`): the outbox relay keeps the row and tries it later without letting it hold up the rows behind it. */
    get deferred(): boolean {
        return this.status === 429;
    }

    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = 'CliEventScheduleError';
    }
}

/** What `GET /events/groups` lists for a group (contract 28.3). */
export interface CliEventGroupInfo {
    group: string;
    pattern: string;
    source: string;
    title?: string;
    system?: true;
    purge: boolean;
    pauseEffect?: string;
    state: 'running' | 'paused';
    /** The pause survives a restart. */
    durable: boolean;
    parallel: number;
    ratePerSecond?: number;
    maxAttempts: number;
    pending: number;
    inFlight: number;
    dead: number;
    consumers: number;
}

/** A refused action on a group (`GET`/`POST /events/groups/...`): the route and the command answer with `status` and `code`. */
export class CliEventGroupError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = 'CliEventGroupError';
    }
}

/** Dead letters one `replay-all` or `discard-all` call acts on. */
export const DEAD_LETTER_BATCH = 500;

/** A copy's own broadcast group (`instance.<id>`) is not a queue (contract 28.2). */
export const isInstanceGroup = (name: string): boolean => name.startsWith('instance.');

export class CliEventBus implements ICliEventBus {
    private readonly _handlers: Array<{ pattern: string; handler: CliEventHandler; source: string; title?: string; system: boolean; unlisted: boolean; statKey: string; statMeta: SubscriberMeta }> = [];
    private readonly _groupMeta = new Map<string, { title?: string; system: boolean; purge: boolean; pauseEffect?: string }>();
    private readonly _chain = new AsyncLocalStorage<CliEvent>();
    private readonly _loggedAt = new Map<string, number>();
    /**
     * Set while a handler error is logged. A captured log line is an event too (`log:entry`),
     * so failures while logging, or while handling `log:*` events, are not logged again.
     */
    private _reporting = false;

    private readonly _trusted = new Map<string, Set<string>>();

    readonly instanceId: string;
    /** How many copies consume a group, from their heartbeats (contract 29.1); set by the copies service. Without it only this copy counts. */
    consumersOf?: (group: string) => number;
    private _transport: ICliEventTransport;
    private _transportStarted = false;
    private _starting?: Promise<void>;
    private readonly _held: CliEvent[] = [];
    private readonly _groups = new Map<string, CliEventGroup>();
    private readonly _history: CliEvent[] = [];
    private _stopped = false;
    /** The event numbers of this copy; undefined when switched off. */
    readonly stats?: CliEventStats;
    private readonly _memoryScheduled = new MemoryScheduledEventStore();
    private _sweepTimer?: ReturnType<typeof setInterval>;
    private _sweeping = false;

    constructor(private readonly _options: CliEventBusOptions = {}) {
        this.instanceId = _options.instanceId ?? randomUUID();
        if (_options.stats !== false) {
            this.stats = new CliEventStats();
            this.stats.declared = (type) => this._options.catalog?.()?.find(type) !== undefined;
            this.stats.internal = (type) => this._options.catalog?.()?.find(type)?.audience === 'internal';
        }
        // The default transport is usable at once; a transport plugin replaces it before the server starts the bus
        this._transport = _options.transport ?? new MemoryEventTransport();
        if (!_options.transport) {
            // Memory needs no waiting: it is attached now, so a publish right after construction is not held
            this._transportStarted = true;
            void this._transport.start(this._host());
        }
    }

    private _host() {
        return {
            instanceId: this.instanceId,
            deliverBroadcast: (event: CliEvent) => this._deliverFromOtherCopy(event),
            log: { warn: (m: string, e?: unknown) => logger.warn('%s%s', m, e ? `: ${(e as Error)?.message ?? e}` : ''), error: (m: string, e?: unknown) => logger.error('%s%s', m, e ? `: ${(e as Error)?.message ?? e}` : '') },
            health: this._options.health ?? { ok: () => undefined, failing: () => undefined },
            ...(this.stats ? { observe: (group: string, outcome: 'delivered' | 'failed' | 'retried' | 'dead', event: CliEvent, error?: string) => this._observe(group, outcome, event, error) } : {}),
        };
    }

    /** What a transport tells about a delivery to one of this copy's groups (contract 27.1). */
    private _observe(group: string, outcome: 'delivered' | 'failed' | 'retried' | 'dead', event: CliEvent, error?: string): void {
        const stats = this.stats;
        if (!stats) return;
        const g = this._groups.get(group);
        const key = eventSubscriberKey({ kind: 'handler', pattern: g?.pattern ?? '', source: g?.source ?? 'core', group });
        const counter = stats.subscriber(key!, { kind: 'handler', source: g?.source ?? 'core', pattern: g?.pattern, group });
        const now = Date.now();
        if (outcome === 'delivered') {
            stats.deliveredTo(counter, now);
            stats.typeDelivered(event.type);
        } else if (outcome === 'failed') stats.failedFor(counter, now, error ?? 'failed');
        else if (outcome === 'retried') stats.retriedFor(counter);
        else stats.deadFor(counter);
    }

    /** Counts what one flow or job did with an event (the `events.subscribers` service's `count`). */
    countSubscriber(source: string, kind: 'flow' | 'job', id: string, outcome: 'started' | 'resumed' | 'failed'): void {
        const stats = this.stats;
        if (!stats) return;
        const key = eventSubscriberKey({ kind, pattern: '', source, id });
        if (!key) return;
        const counter = stats.subscriber(key, { kind, source, id });
        const now = Date.now();
        // A start and a resume are both an event handed to the flow or job
        if (outcome === 'failed') stats.failedFor(counter, now);
        else stats.deliveredTo(counter, now);
    }

    /** The gauges the sampler records: the transport's groups by subscriber key. */
    async sampleInput(): Promise<SampleInput> {
        const gauges = new Map<string, GroupGauges>();
        try {
            for (const g of (await this._transport.stats()).groups) {
                const key = eventSubscriberKey({ kind: 'handler', pattern: g.pattern, source: g.source, group: g.group });
                gauges.set(key!, { pending: g.pending, inFlight: g.inFlight, dead: g.dead });
            }
        } catch {
            // The transport does not answer: the gauges are left out of this point
        }
        return { now: Date.now(), gauges };
    }

    /** The groups this copy consumes (contract 29.1: what its heartbeat says). */
    consumedGroups(): string[] {
        return [...this._groups.values()].filter((g) => g.consume !== false).map((g) => g.name);
    }

    /** The transport in use (a transport plugin may replace the memory one while mounting). */
    get transport(): ICliEventTransport {
        return this._transport;
    }

    get transportName(): string {
        return this._transport.name;
    }

    /** Replaces the transport (a transport plugin, while mounting); events and groups wait for {@link start}. */
    useTransport(transport: ICliEventTransport): void {
        const previous = this._transport;
        this._transport = transport;
        this._transportStarted = false;
        this._starting = undefined;
        void previous.stop().catch(() => undefined);
    }

    /** Attaches to the transport: the groups subscribed so far are added, the held events sent in order. Called by the server once mounting finished. */
    start(): Promise<void> {
        this._stopped = false;
        this.stats?.start(() => this.sampleInput());
        // Due scheduled events are released on a timer of their own, by whichever copy claims them (contract 28.1)
        this._sweepTimer ??= setInterval(() => void this.sweepScheduled(), this._options.scheduledSweepMs ?? SCHEDULED_SWEEP_MS);
        this._sweepTimer.unref?.();
        return this._startTransport().then(() => void this.sweepScheduled());
    }

    private _startTransport(): Promise<void> {
        if (this._transportStarted) return Promise.resolve();
        this._starting ??= (async () => {
            const transport = this._transport;
            await transport.start(this._host());
            for (const group of this._groups.values()) await transport.addGroup(group);
            this._transportStarted = true;
            const held = this._held.splice(0, this._held.length);
            if (held.length) await this._send(held);
        })().catch((err) => {
            this._starting = undefined;
            throw err;
        });
        return this._starting;
    }

    /** Stops consuming, waits for running handlers (the transport waits up to 10 s) and stops the transport. */
    async stop(): Promise<void> {
        this._stopped = true;
        this.stats?.stop();
        if (this._sweepTimer) clearInterval(this._sweepTimer);
        this._sweepTimer = undefined;
        if (!this._transportStarted) return;
        this._transportStarted = false;
        this._starting = undefined;
        await this._transport.stop();
    }

    private async _deliverFromOtherCopy(event: CliEvent): Promise<void> {
        // The copy that delivers decides who may receive, from its own catalog; only the publisher's narrowing travelled (contract 21.1), so a type
        // changed or deleted here takes effect here whatever the publishing copy still believed
        event.audience = this._audienceNow(event, false);
        this._remember(event);
        await this._runBroadcast(event);
    }

    private _remember(event: CliEvent): void {
        // Contract 4.6/21.1: no local event and no type that opted out (`log:entry` would otherwise flood the ring)
        if (event.local || this._options.catalog?.()?.find(event.type)?.history === false) return;
        this._history.push(event);
        if (this._history.length > EVENT_HISTORY_SIZE) this._history.splice(0, this._history.length - EVENT_HISTORY_SIZE);
    }

    /** The last events this copy saw, oldest first (a copy of the ring). */
    history(): CliEvent[] {
        return [...this._history];
    }

    private async _send(events: CliEvent[]): Promise<void> {
        try {
            await this._transport.publish(events);
            this._options.health?.ok();
        } catch (err) {
            // A full paused or rate limited group refused ITS delivery only: every other group has the event, and the transport said so (once a minute per group)
            if (err instanceof CliEventGroupFullError) return void this._options.health?.ok();
            // The event still reached this copy's broadcast subscribers; the rest of the copies miss it
            this._options.health?.failing(`events transport ${this._transport.name}: ${(err as Error)?.message ?? err}`);
            this._logOnce('transport', `the ${this._transport.name} transport refused ${events.length} event(s): ${(err as Error)?.message ?? err}`, true);
        }
    }

    /** Resolves when no group delivery of this copy is running (a retry waiting for its delay is not): tests use it instead of sleeping. */
    async idle(): Promise<void> {
        await this._starting;
        await this._transport.idle?.();
    }

    async transportStats(): Promise<CliEventTransportStats> {
        return this._transport.stats();
    }
    /** The events delivered to a group, when the transport records deliveries (`GET /events/history?subscriber=`); undefined when it does not. */
    async deliveredTo(group: string, page: number, size: number): Promise<{ items: CliEvent[]; total: number } | undefined> {
        return this._transport.deliveredTo?.(group, page, size);
    }
    /**
     * The groups of the transport as `GET /events/groups` shows them (contract 28.3). A copy's own broadcast group (`instance.*`) is not a queue and is never listed.
     * `consumers` is how many copies consume the group, from their heartbeats (this copy alone when there is no copies service).
     */
    async listGroups(): Promise<CliEventGroupInfo[]> {
        const stats = await this._transport.stats();
        return stats.groups
            .filter((g) => !isInstanceGroup(g.group))
            .map((g) => {
                const local = this._groups.get(g.group);
                const meta = this._declarationOf(g.group, g.declaration);
                return {
                    group: g.group,
                    pattern: g.pattern,
                    source: g.source,
                    ...(meta.title ? { title: meta.title } : {}),
                    ...(meta.system ? { system: true } : {}),
                    purge: meta.purge,
                    ...(meta.pauseEffect ? { pauseEffect: meta.pauseEffect } : {}),
                    state: g.state ?? 'running',
                    durable: g.pauseDurable ?? false,
                    parallel: local ? (local.batch ? 1 : local.parallel ?? DEFAULT_EVENT_PARALLEL) : DEFAULT_EVENT_PARALLEL,
                    ...(local?.ratePerSecond !== undefined ? { ratePerSecond: local.ratePerSecond } : {}),
                    maxAttempts: local?.maxAttempts ?? g.maxAttempts ?? DEFAULT_EVENT_ATTEMPTS,
                    pending: g.pending,
                    inFlight: g.inFlight,
                    dead: g.dead,
                    consumers: this.consumersOf ? this.consumersOf(g.group) : local && local.consume !== false ? 1 : 0,
                };
            });
    }

    /**
     * What a group's declaration is for this copy (contract 30), the first that exists: what this copy subscribed, what the transport stored with the group
     * (written by whichever copy declared it), the shared list of official groups, else `system` (a group nobody here declared is not known to be harmless,
     * so acting on it needs `confirm`).
     */
    private _declarationOf(group: string, stored?: CliEventGroupDeclaration): { title?: string; system: boolean; purge: boolean; pauseEffect?: string } {
        const meta = this._groupMeta.get(group);
        if (meta) return { ...(meta.title ? { title: meta.title } : {}), system: meta.system === true, purge: meta.purge, ...(meta.pauseEffect ? { pauseEffect: meta.pauseEffect } : {}) };
        const official = EVENT_GROUP_DECLARATIONS[group];
        if (stored) return { ...(stored.title ? { title: stored.title } : {}), system: stored.system === true, purge: stored.purge !== false, ...(stored.pauseEffect ? { pauseEffect: stored.pauseEffect } : {}) };
        if (official) return { title: official.title, system: official.system, purge: official.purge, pauseEffect: official.pauseEffect };
        return { system: true, purge: true };
    }

    /** The listed group, or a 404 `unknown_group` (a broadcast group is unknown to every action). */
    async requireGroup(name: string): Promise<CliEventGroupInfo> {
        const info = await this.findGroup(name);
        if (!info) throw new CliEventGroupError(404, 'unknown_group', `unknown group ${name}`);
        return info;
    }

    /** An action on a system group needs `confirm` to be the group's name (contract 28.2): an acknowledgement, not an access control. */
    private _confirmed(info: CliEventGroupInfo, confirm: string | undefined): void {
        if (info.system && confirm !== info.group) throw new CliEventGroupError(409, 'confirm_required', `${info.group} is a system group: repeat its name as confirm to act on it`);
    }

    /** Pauses or resumes a group (contract 28.2); answers the previous state and whether the new one survives a restart. */
    async setGroupState(name: string, state: 'running' | 'paused', options: { confirm?: string } = {}): Promise<{ state: 'running' | 'paused'; previous: 'running' | 'paused'; durable: boolean }> {
        const info = await this.requireGroup(name);
        this._confirmed(info, options.confirm);
        if (!this._transport.setGroupState) throw new CliEventGroupError(409, 'not_supported_by_transport', `the ${this._transport.name} transport cannot pause a group`);
        const { durable } = await this._transport.setGroupState(name, state);
        return { state, previous: info.state, durable };
    }

    /** Drops a group's pending deliveries (contract 28.2): never the ones in flight, the dead letters or the events themselves. */
    async purgeGroup(name: string, options: { confirm?: string } = {}): Promise<{ purged: number }> {
        const info = await this.requireGroup(name);
        if (!info.purge) throw new CliEventGroupError(409, 'not_purgeable', `${name} cannot be purged: dropping its events loses what cannot be recomputed`);
        this._confirmed(info, options.confirm);
        if (!this._transport.purgeGroup) throw new CliEventGroupError(409, 'not_supported_by_transport', `the ${this._transport.name} transport cannot purge a group`);
        return { purged: await this._transport.purgeGroup(name) };
    }

    /**
     * Replays or discards the dead letters of a group, at most 500 per call. `more` says whether dead letters older than the run are left; the answer carries
     * `before`, the time the run began, and a client that repeats while `more` sends it back as `options.before` so that a handler that fails at once, burying
     * the replayed letters again with a newer time, cannot keep the run going for ever (contract 30).
     */
    async actOnAllDeadLetters(name: string, action: 'replay' | 'discard', options: { confirm?: string; before?: unknown } = {}): Promise<{ count: number; more: boolean; before: string }> {
        // A `before` that is present must be a time that can be read (contract 34): it was ignored before
        if (options.before !== undefined && (typeof options.before !== 'string' || options.before.length > 40 || Number.isNaN(Date.parse(options.before)))) {
            throw new CliEventGroupError(400, 'invalid_request', 'before is a time, as returned by the previous call');
        }
        const info = await this.requireGroup(name);
        this._confirmed(info, options.confirm);
        const before = options.before ? new Date(options.before as string).toISOString() : new Date().toISOString();
        const count = action === 'replay' ? await this._transport.replay(name, undefined, DEAD_LETTER_BATCH, before) : await this._transport.discard(name, undefined, DEAD_LETTER_BATCH, before);
        let more = false;
        if (count >= DEAD_LETTER_BATCH) {
            const { total } = await this._transport.deadLetters(name, 1, 1);
            if (total > 0) {
                const oldest = (await this._transport.deadLetters(name, total, 1)).items[0];
                more = !oldest || !oldest.failedAt || oldest.failedAt < before;
            }
        }
        return { count, more, before };
    }

    /**
     * Replays or discards the named dead letters of a group (at most 500 ids a call): the same rules as the group's other actions, a system group
     * needs `confirm` (contract 32). Answers how many were found and acted on.
     */
    async actOnDeadLetterIds(name: string, action: 'replay' | 'discard', ids: string[], options: { confirm?: string } = {}): Promise<{ count: number }> {
        const info = await this.requireGroup(name);
        this._confirmed(info, options.confirm);
        if (ids.length > DEAD_LETTER_BATCH) throw new CliEventGroupError(400, 'too_many_ids', `at most ${DEAD_LETTER_BATCH} ids a call: use ${action}-all for more`);
        const count = action === 'replay' ? await this._transport.replay(name, ids) : await this._transport.discard(name, ids);
        return { count };
    }

    /** One listed group; undefined for an unknown one and for a broadcast (instance) group, which every action treats as unknown. */
    async findGroup(name: string): Promise<CliEventGroupInfo | undefined> {
        if (isInstanceGroup(name)) return undefined;
        return (await this.listGroups()).find((g) => g.group === name);
    }

    deadLetters(group: string, page: number, size: number): Promise<{ items: CliEventDeadLetter[]; total: number }> {
        return this._transport.deadLetters(group, page, size);
    }
    replay(group: string, ids?: string[]): Promise<number> {
        return this._transport.replay(group, ids);
    }
    discard(group: string, ids?: string[]): Promise<number> {
        return this._transport.discard(group, ids);
    }

    private async _runBroadcast(event: CliEvent): Promise<void> {
        const stats = this.stats;
        for (const entry of [...this._handlers]) {
            if (!cliEventPatternMatches(event.type, entry.pattern)) continue;
            try {
                await this._chain.run(event, () => entry.handler(event));
                if (stats && !entry.unlisted) {
                    stats.deliveredTo(stats.subscriber(entry.statKey, entry.statMeta), Date.now());
                    if (!event.local) stats.typeDelivered(event.type);
                }
            } catch (err) {
                if (stats && !entry.unlisted) stats.failedFor(stats.subscriber(entry.statKey, entry.statMeta), Date.now(), String((err as Error)?.message ?? err));
                if (this._reporting || event.type.startsWith('log:')) continue;
                this._reporting = true;
                try {
                    logger.error('Handler of %s failed for %s: %s', entry.pattern, event.type, (err as Error)?.message ?? err);
                } finally {
                    this._reporting = false;
                }
            }
        }
    }

    /** Lets `source` publish these declared types of another source (the server's own admin plugin publishes `config:changed`). */
    trust(source: string, types: readonly string[]): void {
        this._trusted.set(source, new Set([...(this._trusted.get(source) ?? []), ...types]));
    }

    /** Builds the event of a publish (chain, source, ownership, audience); undefined when it is dropped. */
    private _prepare(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions, strict = false): CliEvent | undefined {
        const parent = this._chain.getStore();
        const chained: CliEventPublishOptions = { ...options };
        if (parent) {
            chained.causationId ??= parent.id;
            chained.correlationId ??= parent.correlationId ?? parent.id;
            chained.hops ??= parent.hops + 1;
        }
        // What a person or a flow hands over carries the server's time (contract 21.3)
        const event = createCliEvent(type, data, audience, options?.source === 'manual' ? { ...chained, serverTime: true } : chained);
        const refused = cliEventLimitProblem(type, event.data, event);
        if (refused) {
            this._logOnce(`limit:${type.slice(0, 60)}:${event.source}`, `refused ${type.slice(0, 60)} from ${event.source}: ${refused}`, true);
            if (strict) throw new CliEventRefusedError(refused);
            return undefined;
        }
        if (event.hops > MAX_EVENT_HOPS) {
            this._logOnce(`hops:${type}`, `dropped ${type}: its chain is more than ${MAX_EVENT_HOPS} events long`);
            if (strict) throw new CliEventRefusedError(`its chain is more than ${MAX_EVENT_HOPS} events long`);
            return undefined;
        }
        const declared = this._options.catalog?.()?.find(type);
        // The host's own bus reference (source `core`, which a plugin's view can never claim) may publish any declared type
        if (declared && declared.source !== event.source && event.source !== 'core' && !declared.publishable && !this._trusted.get(event.source)?.has(type)) {
            // Delivered to nobody: the type belongs to its plugin
            this._logOnce(`owner:${type}:${event.source}`, `refused ${type} from ${event.source}: it belongs to ${declared.source}`, true);
            if (strict) throw new CliEventRefusedError(`${type} belongs to ${declared.source}, not to ${event.source}`);
            return undefined;
        }
        // The declaration decides who may see it; the publisher's `audience` only narrows it
        event.audience = resolveEventAudience(declared?.audience, audience);
        if (options?.local || declared?.local) event.local = true;
        return event;
    }

    /** The store the delayed events of this transport wait in: its own (the database transport's), else memory for a transport that is not durable; none otherwise. */
    private _scheduledStore(): ICliScheduledEventStore | undefined {
        return this._transport.scheduledEvents ?? (this._transport.durable ? undefined : this._memoryScheduled);
    }

    /** What the delayed events of this copy's transport wait in; undefined when it has none (a durable transport without a database). */
    get scheduledStore(): ICliScheduledEventStore | undefined {
        return this._scheduledStore();
    }

    /**
     * Stores a delayed publish (`options.notBefore`, an ISO time at most 7 days ahead; earlier than now: published at once). The event waits in the
     * scheduled events store and is published as an ordinary event when it is due: nothing sees it before (contract 28.1). Rejects with a
     * {@link CliEventScheduleError}: 400 `invalid_event`, 409 `delay_needs_database`, 429 `too_many_scheduled`.
     */
    async scheduleEvent(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions): Promise<{ id: string; notBefore?: string }> {
        const { notBefore: asked, ...rest } = options ?? {};
        const now = Date.now();
        const delay = resolveEventDelay({ notBefore: asked }, now);
        if (!delay.ok) throw new CliEventScheduleError(400, delay.code, delay.message);
        let event: CliEvent | undefined;
        try {
            event = this._prepare(type, data, audience, rest, true);
        } catch (err) {
            if (err instanceof CliEventRefusedError) throw new CliEventScheduleError(400, 'invalid_event', err.message.replace(/^refused: /, ''));
            throw err;
        }
        if (!event) throw new CliEventScheduleError(400, 'invalid_event', 'the event was dropped');
        if (!delay.notBefore) {
            // Not in the future: an ordinary publish
            await this._publishPrepared(event);
            return { id: event.id };
        }
        if (event.local) throw new CliEventScheduleError(400, 'invalid_event', 'a local event never leaves this process and cannot be delayed');
        const store = this._scheduledStore();
        if (!store) throw new CliEventScheduleError(409, 'delay_needs_database', `the ${this._transport.name} transport needs a database to hold delayed events (configure one for it)`);
        // A delayed event is small (contract 30): the 256 KB of an immediate one, times the cap, would be gigabytes
        if (Buffer.byteLength(JSON.stringify(event.data ?? {})) > MAX_SCHEDULED_DATA_BYTES) throw new CliEventScheduleError(400, 'invalid_event', `the data of a delayed event is at most ${MAX_SCHEDULED_DATA_BYTES / 1024} KB`);
        const asRequested = typeof rest.requestedAt === 'string' && Date.parse(rest.requestedAt) <= now ? rest.requestedAt : undefined;
        const stored = await store.add(
            {
            id: event.id,
            type: event.type,
            data: event.data,
            audience: event.audience as Record<string, unknown>,
            source: event.source,
            ...(event.correlationId ? { correlationId: event.correlationId } : {}),
            ...(event.causationId ? { causationId: event.causationId } : {}),
            hops: event.hops,
            notBefore: delay.notBefore,
            requestedAt: asRequested ?? new Date(now).toISOString(),
            ...(typeof rest.requestedBy === 'string' && rest.requestedBy ? { requestedBy: rest.requestedBy.slice(0, 200) } : {}),
            },
            { maxRows: store.limit, maxOwnerRows: MAX_SCHEDULED_PER_CALLER, ...(store.durable ? {} : { maxBytes: MAX_MEMORY_SCHEDULED_BYTES }) },
        );
        if (stored === 'full') throw new CliEventScheduleError(429, 'too_many_scheduled', `${store.limit.toLocaleString('en')} events are scheduled already`);
        if (stored === 'owner_full') throw new CliEventScheduleError(429, 'too_many_scheduled', `you have ${MAX_SCHEDULED_PER_CALLER} scheduled events already`);
        return { id: event.id, notBefore: delay.notBefore };
    }

    /** `publish`, but a refusal rejects (a delay the server cannot keep, a limit, the owner of the type), with `status` and `code` when it is a delay. */
    async publishChecked(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions): Promise<void> {
        if (options?.notBefore !== undefined) {
            await this.scheduleEvent(type, data, audience, options);
            return;
        }
        let event: CliEvent | undefined;
        try {
            event = this._prepare(type, data, audience, options, true);
        } catch (err) {
            if (err instanceof CliEventRefusedError) throw new CliEventScheduleError(400, 'invalid_event', err.message.replace(/^refused: /, ''));
            throw err;
        }
        if (event) await this._publishPrepared(event);
    }

    /** Lists the scheduled events (a bus pattern for the type), oldest due first, one paged query: the caller is an administrator (`events:admin`, contract 32). */
    async listScheduled(pattern: string | undefined, page: number, size: number): Promise<{ items: CliScheduledEvent[]; total: number }> {
        const store = this._scheduledStore();
        if (!store) return { items: [], total: 0 };
        return store.list({ ...(pattern ? { pattern } : {}), skip: (Math.max(page, 1) - 1) * size, take: size });
    }

    /** One scheduled event that is still waiting. */
    async findScheduled(id: string): Promise<CliScheduledEvent | undefined> {
        return this._scheduledStore()?.get(id);
    }

    /** Cancels a scheduled event; false when it already went out (or was never there). */
    async cancelScheduled(id: string): Promise<boolean> {
        return (await this._scheduledStore()?.cancel(id)) ?? false;
    }

    /** Scheduled events per exact type, for the numbers of contract 27. */
    async scheduledCounts(): Promise<Record<string, number>> {
        return (await this._scheduledStore()?.countsByType()) ?? {};
    }

    /**
     * Releases the scheduled events that are due (contract 30): this copy claims a page of rows (a conditional update), releases each as an ordinary event
     * and claims the next page until one comes back short, so 10,000 events due at 09:00 are out in seconds. A row whose claim is close to expiring is given back
     * to the next sweep, and a failing release ends the sweep. One sweep at a time.
     */
    async sweepScheduled(): Promise<number> {
        if (this._sweeping || this._stopped || !this._transportStarted) return 0;
        const store = this._scheduledStore();
        if (!store) return 0;
        this._sweeping = true;
        let released = 0;
        const claimMs = this._options.scheduledClaimMs ?? SCHEDULED_CLAIM_MS;
        const margin = Math.min(SCHEDULED_CLAIM_MARGIN_MS, claimMs / 6);
        try {
            for (;;) {
                const claims = await store.claimDue(new Date(), SCHEDULED_PAGE, claimMs);
                const claimedAt = Date.now();
                let stop = false;
                for (let i = 0; i < claims.length; i++) {
                    if (stop || Date.now() - claimedAt > claimMs - margin) {
                        // Too late to publish this row safely: another copy may take it once the claim lapses, so give it back now
                        stop = true;
                        await store.unclaim(claims[i]).catch(() => undefined);
                        continue;
                    }
                    if (await this._release(store, claims[i])) released++;
                    else stop = true;
                }
                if (stop || claims.length < SCHEDULED_PAGE) break;
            }
        } catch (err) {
            this._logOnce('scheduled-sweep', `releasing scheduled events failed: ${(err as Error)?.message ?? err}`, true);
        } finally {
            this._sweeping = false;
        }
        return released;
    }

    /** The audience of an event from this copy's catalog as it is now, with only the publisher's narrowing kept (contract 21.1 and 30). With `keepUndeclared` an undeclared type keeps its audience, otherwise it is published as an undeclared type is. */
    private _audienceNow(event: CliEvent, keepUndeclared: boolean): CliEventAudience {
        const declared = this._options.catalog?.()?.find(event.type);
        if (!declared && keepUndeclared) return event.audience;
        const spec = declared?.audience;
        const narrow = event.audience?.narrow;
        const userOfSpec = typeof spec === 'object' && spec.user ? event.audience?.userId : undefined;
        return resolveEventAudience(spec, {
            ...((userOfSpec ?? narrow?.userId) !== undefined ? { userId: userOfSpec ?? narrow?.userId } : {}),
            ...(narrow?.userIds ? { userIds: narrow.userIds } : {}),
            ...(narrow?.permission ? { permission: narrow.permission } : {}),
        });
    }

    /**
     * One due row becomes an ordinary event: the same id, `timestamp` now, `requestedAt` the time it was asked for, the audience of the type's declaration as it is now.
     * The row is deleted as soon as the transport took the event, before any local handler runs (contract 30). A publish that fails leaves the row for the next sweep.
     */
    private async _release(store: ICliScheduledEventStore, claim: CliScheduledClaim): Promise<boolean> {
        const released = releaseScheduledEvent(claim.event, new Date().toISOString());
        const event: CliEvent = { ...released, audience: released.audience as CliEventAudience };
        // As an immediate publish of the type now would be (contract 33): a type no longer declared is internal, not what it was when it was asked for
        event.audience = this._audienceNow(event, false);
        try {
            await this._transport.publish([event]);
            this._options.health?.ok();
        } catch (err) {
            // A full group refused its own delivery; the others have the event, so the row is done
            if (!(err instanceof CliEventGroupFullError)) {
                this._options.health?.failing(`events transport ${this._transport.name}: ${(err as Error)?.message ?? err}`);
                this._logOnce('scheduled-release', `releasing the scheduled event ${event.type} failed, trying again: ${(err as Error)?.message ?? err}`, true);
                await store.unclaim(claim).catch(() => undefined);
                return false;
            }
            this._options.health?.ok();
        }
        await store.complete(claim).catch(() => undefined);
        // Counted as published when it is released, not when it was asked for
        this.stats?.publish(event.type, Date.now());
        this._remember(event);
        await this._runBroadcast(event);
        return true;
    }

    /** The rest of a publish once the event is built: this copy's subscribers, then the transport. */
    private async _publishPrepared(event: CliEvent): Promise<void> {
        if (!event.local) this.stats?.publish(event.type, Date.now());
        this._remember(event);
        await this._runBroadcast(event);
        // A local event never leaves this copy: no group, no transport
        if (event.local || this._stopped) return;
        if (!this._transportStarted) {
            this._held.push(event);
            if (this._held.length > MAX_HELD_EVENTS) {
                this._held.splice(0, this._held.length - MAX_HELD_EVENTS);
                this._logOnce('held', `more than ${MAX_HELD_EVENTS} events are waiting for the events transport: the oldest were dropped`);
            }
            return;
        }
        await this._send([event]);
    }

    async publish(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions): Promise<void> {
        if (options?.notBefore !== undefined) {
            // Never rejects: a delay the server refuses is logged (the checked variant tells the caller)
            try {
                await this.scheduleEvent(type, data, audience, options);
            } catch (err) {
                this._logOnce(`delay:${type.slice(0, 60)}`, `could not delay ${type.slice(0, 60)}: ${(err as Error)?.message ?? err}`, true);
            }
            return;
        }
        const event = this._prepare(type, data, audience, options);
        if (event) await this._publishPrepared(event);
    }

    /**
     * Publishes for a caller that must see a refusal (the outbox relay): the transport takes the event first, then this copy's
     * broadcast subscribers get it; when the transport refuses (or is not started) nothing is delivered and this rejects, so the
     * caller keeps the event and tries again. Not on the plugins' view of the bus.
     */
    async publishDurable(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions, strict = false): Promise<void> {
        // A delayed publish is done when the row is stored; a row due already is published at once, below
        if (options?.notBefore !== undefined) {
            const delay = resolveEventDelay({ notBefore: options.notBefore }, Date.now());
            if (!delay.ok) throw new CliEventScheduleError(400, delay.code, delay.message);
            if (delay.notBefore) {
                await this.scheduleEvent(type, data, audience, options);
                return;
            }
            const { notBefore: _due, ...rest } = options;
            options = rest;
        }
        // `strict` (the outbox relay, the host's own reference only): the row is published as the source stamped when it was enqueued and bound by
        // ownership like any publish; an event the bus refuses for good (ownership, limits, hops) throws `CliEventRefusedError` instead of vanishing, so the relay can remove the row
        const event = this._prepare(type, data, audience, options, strict);
        if (!event) return;
        // A local event never leaves this copy: it is not traffic of the deployment, so it is not counted as published (contract 4.2, 27)
        if (!event.local) this.stats?.publish(type, Date.now());
        if (!event.local) {
            if (this._stopped || !this._transportStarted) throw new Error('the events transport is not started');
            try {
                await this._transport.publish([event]);
                this._options.health?.ok();
            } catch (err) {
                // A full group refused its own delivery; the event went to every other group, so the caller (the outbox relay) must not send it again
                if (!(err instanceof CliEventGroupFullError)) {
                    this._options.health?.failing(`events transport ${this._transport.name}: ${(err as Error)?.message ?? err}`);
                    throw err;
                }
                this._options.health?.ok();
            }
        }
        this._remember(event);
        await this._runBroadcast(event);
    }

    subscribe(pattern: string, handler: CliEventHandler, options?: CliEventSubscribeOptions): () => void {
        if (options?.group !== undefined) return this._subscribeGroup(pattern, handler, options);
        return this._subscribePlain(pattern, handler, { source: options?.source ?? 'core', title: options?.title, system: this._mayBeSystem(options?.source ?? 'core') && options?.system === true });
    }

    /** `system` is for the core and the official plugins; any other plugin's claim is ignored. */
    private _mayBeSystem(source: string): boolean {
        return isOfficialSource(source);
    }

    /** The single fan-out of every event to the sockets, and the tails of `events tail`: they work like any subscription but are not listed as handlers (the `socket` entries are the fan-out). Only the host's own reference has it. */
    subscribeUnlisted(pattern: string, handler: CliEventHandler): () => void {
        return this._subscribePlain(pattern, handler, { source: 'core', system: true, unlisted: true });
    }

    /**
     * The bus for a built-in service (the cache): its subscriptions are listed with `source` (or the `source` they name) and are system plumbing.
     * Only the host has it, never a plugin.
     */
    systemView(source: string): ICliEventBus {
        return {
            publish: (type, data, audience, options) => this.publish(type, data, audience, options),
            publishChecked: (type, data, audience, options) => this.publishChecked(type, data, audience, options),
            publishDurable: (type, data, audience, options) => this.publishDurable(type, data, audience, options),
            subscribe: (pattern, handler, options) =>
                options?.group !== undefined ? this.subscribe(pattern, handler, { ...options, source: options.source ?? source, system: true }) : this._subscribePlain(pattern, handler, { source: options?.source ?? source, title: options?.title, system: true }),
        };
    }

    /** What is subscribed through this bus, for `GET /events/subscribers`: plain handlers and groups, with their source, title, group and whether they are system plumbing. */
    subscriptions(): Array<{ pattern: string; source: string; group?: string; title?: string; system?: boolean }> {
        return [
            ...this._handlers.filter((h) => !h.unlisted).map((h) => ({ pattern: h.pattern, source: h.source, ...(h.title ? { title: h.title } : {}), ...(h.system ? { system: true } : {}) })),
            ...[...this._groups.values()].map((g) => {
                const meta = this._groupMeta.get(g.name);
                return { pattern: g.pattern, source: g.source, group: g.name, ...(meta?.title ? { title: meta.title } : {}), ...(meta?.system ? { system: true } : {}) };
            }),
        ];
    }

    private _subscribePlain(pattern: string, handler: CliEventHandler, o: { source: string; title?: string; system?: boolean; unlisted?: boolean }): () => void {
        const entry = {
            pattern,
            handler,
            source: o.source,
            ...(o.title ? { title: o.title } : {}),
            system: o.system === true,
            unlisted: o.unlisted === true,
            statKey: eventSubscriberKey({ kind: 'handler', pattern, source: o.source })!,
            statMeta: { kind: 'handler', source: o.source, pattern } as SubscriberMeta,
        };
        this._handlers.push(entry);
        return () => {
            const i = this._handlers.indexOf(entry);
            if (i >= 0) this._handlers.splice(i, 1);
        };
    }

    /** A group whose handler gets a list of events (contract 4.1 "Batches"). */
    subscribeBatch(pattern: string, handler: CliEventBatchHandler, options: CliEventSubscribeOptions & { group: string }): () => void {
        if (options?.group === undefined) throw new Error('a batch subscription needs a group');
        const maxBatch = options.maxBatch ?? DEFAULT_EVENT_BATCH;
        if (!Number.isInteger(maxBatch) || maxBatch < 1 || maxBatch > MAX_EVENT_BATCH) throw new Error(`maxBatch is 1 to ${MAX_EVENT_BATCH}`);
        return this._subscribeGroup(pattern, () => undefined, { ...options, maxBatch }, handler);
    }

    private _subscribeGroup(pattern: string, handler: CliEventHandler, options: CliEventSubscribeOptions, batch?: CliEventBatchHandler): () => void {
        const name = options.group!;
        if (!EVENT_GROUP_NAME.test(name)) throw new Error(`invalid event group "${name}": use <plugin>.<purpose>, such as flows.triggers`);
        if (this._groups.has(name)) throw new Error(`the event group ${name} is already subscribed in this process`);
        const maxAttempts = options.maxAttempts ?? DEFAULT_EVENT_ATTEMPTS;
        if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new Error('maxAttempts is 1 to 10');
        const parallel = options.parallel ?? DEFAULT_EVENT_PARALLEL;
        if (!Number.isInteger(parallel) || parallel < 1 || parallel > MAX_EVENT_PARALLEL) throw new Error(`parallel is 1 to ${MAX_EVENT_PARALLEL}`);
        const rate = options.ratePerSecond;
        if (rate !== undefined && !(typeof rate === 'number' && Number.isFinite(rate) && rate >= MIN_EVENT_RATE && rate <= MAX_EVENT_RATE)) throw new Error(`ratePerSecond is ${MIN_EVENT_RATE} to ${MAX_EVENT_RATE.toLocaleString('en')}`);
        const pauseEffect = typeof options.pauseEffect === 'string' && options.pauseEffect.trim() ? options.pauseEffect.trim().slice(0, 300) : undefined;
        const declaration: CliEventGroupDeclaration = {
            ...(options.title ? { title: options.title } : {}),
            ...(options.system === true && this._mayBeSystem(options.source ?? 'core') ? { system: true } : {}),
            purge: options.purge !== false,
            ...(pauseEffect ? { pauseEffect } : {}),
        };
        const group: CliEventGroup = {
            name,
            pattern,
            maxAttempts,
            parallel,
            ...(rate !== undefined ? { ratePerSecond: rate } : {}),
            declaration,
            source: options.source ?? 'core',
            // The handler runs inside the event's chain, so what it publishes is caused by it
            handler: (event) => this._chain.run(event, () => handler(event)) as Promise<void> | void,
            // The batch runs inside the chain of its first event
            ...(batch ? { batch: { maxBatch: options.maxBatch!, handler: (events: CliEvent[]) => this._chain.run(events[0], () => batch(events)) as Promise<void> | void } } : {}),
        };
        this._groups.set(name, group);
        this._groupMeta.set(name, { ...(options.title ? { title: options.title } : {}), system: declaration.system === true, purge: declaration.purge !== false, ...(pauseEffect ? { pauseEffect } : {}) });
        if (this._transportStarted) void this._transport.addGroup(group).catch((err) => logger.error('adding the event group %s failed: %s', name, (err as Error)?.message ?? err));
        return () => {
            if (this._groups.get(name) !== group) return;
            this._groups.delete(name);
            this._groupMeta.delete(name);
            if (this._transportStarted) void this._transport.removeGroup(name).catch(() => undefined);
        };
    }

    /** Logs a refusal once per key per minute (a type published in a loop must not flood the log, which is an event stream too). */
    private _logOnce(key: string, message: string, error = false): void {
        const now = Date.now();
        if (now - (this._loggedAt.get(key) ?? 0) < 60_000) return;
        this._loggedAt.set(key, now);
        if (this._reporting) return;
        this._reporting = true;
        try {
            if (error) logger.error('%s', message);
            else logger.warn('%s', message);
        } finally {
            this._reporting = false;
        }
    }
}
