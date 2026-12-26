import type { ICliScheduledEventStore } from './cli-scheduled-event';
import type { CliEvent, CliEventAudience, CliEventBatchHandler, CliEventHandler, CliEventPublishOptions } from './cli-event';

/** Options of `subscribe`: without `group` a handler is a broadcast subscriber of this copy; with one, one copy of the group acts on each event. */
export interface CliEventSubscribeOptions {
    /** `<plugin>.<purpose>` (`flows.triggers`): delivery is at least once to one handler of the group; handlers must be idempotent (`event.id` is stable). */
    group?: string;
    /** Failed deliveries before the event is a dead letter of the group (default 5, 1 to 10). */
    maxAttempts?: number;
    /** Batch group: the most events one call of the handler gets (1 to 200, default 50). */
    maxBatch?: number;
    /** Deliveries of this group one copy runs at the same time on a durable transport (default 10, 1 to 100; the memory transport does not limit). A handler that waits for a batch needs more. */
    parallel?: number;
    /** What the subscription does, in a few words (`Drops the entries another copy invalidated`): shown by `GET /events/subscribers`. */
    title?: string;
    /** The subscription is plumbing of the server (not a reaction a person set up). Honoured only for the core and the official `@qodalis/` plugins; the bus decides, a third-party plugin cannot claim it. */
    system?: boolean;
    /** Stamped by the plugin's view of the bus (the id of the plugin that subscribes); a plugin cannot set it. */
    source?: string;
    /** `false` when dropping the group's pending events loses something that cannot be recomputed: a purge is then refused (409 `not_purgeable`). Default true (contract 28.2). */
    purge?: boolean;
    /** What pausing the group does to the rest of the server, in a sentence; the API returns it for the Console to show (contract 28.2). */
    pauseEffect?: string;
    /** A copy starts at most this many deliveries of the group per second (0.1 to 1,000; default none). Per copy, like `parallel`: N copies give N times the rate. In code only. */
    ratePerSecond?: number;
}

/** The lowest and highest `ratePerSecond` of a group. */
export const MIN_EVENT_RATE = 0.1;
export const MAX_EVENT_RATE = 1000;

/**
 * A group name: `<plugin>.<purpose>`. It may not start with the segment `paused` or `instance`, may not end with the
 * segment `dead` and may not contain the segment `retry` followed by another segment: on RabbitMQ those names are
 * queues of another group or of a copy (contract 34).
 */
export const EVENT_GROUP_NAME = /^(?!(?:paused|instance)\.)(?!.*\.dead$)(?!.*\.retry\.)[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
/** The fixed delays before the 2nd, 3rd, ... delivery of one event to one group; the last repeats. */
export const EVENT_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 180_000, 1_080_000];
export const DEFAULT_EVENT_ATTEMPTS = 5;
/** Deliveries of one group one copy runs at the same time on a durable transport. */
export const DEFAULT_EVENT_PARALLEL = 10;
export const MAX_EVENT_PARALLEL = 100;
export const DEFAULT_EVENT_BATCH = 50;
export const MAX_EVENT_BATCH = 200;
/** A handler that runs longer than this is a failed delivery. */
export const EVENT_HANDLER_TIMEOUT_MS = 60_000;

/** The delay before delivery number `attempt + 1` of an event whose `attempt`-th delivery (1-based) just failed. */
export function eventRetryDelay(attempt: number): number {
    return EVENT_RETRY_DELAYS_MS[Math.min(Math.max(attempt, 1), EVENT_RETRY_DELAYS_MS.length) - 1];
}

export interface CliEventGroup {
    name: string;
    pattern: string;
    maxAttempts: number;
    /** Deliveries one copy runs at the same time (default 10). */
    parallel?: number;
    /** A batch group: the handler gets a list (at most `maxBatch`, one call at a time per copy) and succeeds or fails as a whole; `handler` then wraps it for one event. */
    batch?: { maxBatch: number; handler: CliEventBatchHandler };
    /** The plugin that subscribed. */
    source: string;
    handler: CliEventHandler;
    /** `false`: this copy only registers the group (its pattern, limits and declaration) and does not consume it, so every copy can list and operate it (contract 28.2). Default true. */
    consume?: boolean;
    /** Deliveries one copy starts per second (a token bucket of `max(1, ratePerSecond)`); unset: unlimited. */
    ratePerSecond?: number;
    /** The group's declaration (contract 28.2); a transport may keep it, the bus is where it is read. */
    declaration?: CliEventGroupDeclaration;
}

/** What a subscription says about its group: shown by `GET /events/groups`. */
export interface CliEventGroupDeclaration {
    title?: string;
    system?: boolean;
    purge?: boolean;
    pauseEffect?: string;
}

export interface CliEventGroupStats {
    group: string;
    pattern: string;
    source: string;
    pending: number;
    inFlight: number;
    dead: number;
    lastDeliveredAt?: string;
    /** `paused` while the group starts no new deliveries (default running). */
    state?: 'running' | 'paused';
    maxAttempts?: number;
    /** The pause survives a restart (the database column; a RabbitMQ pause kept in a shared config store). */
    pauseDurable?: boolean;
    /** The group's declaration as a transport stored it with the group (the database transport does; contract 30). */
    declaration?: CliEventGroupDeclaration;
}

export interface CliEventTransportStats {
    name: string;
    durable: boolean;
    instances?: number;
    groups: CliEventGroupStats[];
}

export interface CliEventDeadLetter {
    id: string;
    group: string;
    event: CliEvent;
    attempts: number;
    /** The last failure's message, at most 2,000 characters. */
    error: string;
    failedAt: string;
}

export interface CliEventTransportHost {
    instanceId: string;
    /** Delivers an event another copy published to this copy's broadcast subscribers. */
    deliverBroadcast(event: CliEvent): Promise<void>;
    log: { warn(message: string, error?: unknown): void; error(message: string, error?: unknown): void };
    health: { ok(): void; failing(message: string): void };
    /**
     * Tells the bus what happened to a delivery to one of this copy's groups, for the event stats (contract 27.1): `delivered`, `failed` (the handler
     * threw or timed out; `error` is its message), `retried` (a failed one will be delivered again) or `dead` (it became a dead letter). A transport
     * calls it once per outcome and must not wait for it or fail because of it. Absent when the server keeps no stats.
     */
    observe?(group: string, outcome: 'delivered' | 'failed' | 'retried' | 'dead', event: CliEvent, error?: string): void;
}

/** Moves events between copies of a server and to the groups (contract 4.4). */
export interface ICliEventTransport {
    readonly name: string;
    /** Groups and dead letters survive a restart. */
    readonly durable: boolean;
    /** What the health list shows as the transport in use (`database (PostgreSQL)`); without it the server words it from `name`. Never a connection string. */
    describe?(): string;
    start(host: CliEventTransportHost): Promise<void>;
    stop(): Promise<void>;
    /** Accepts events for every group and every other copy. Rejects when it could not. */
    publish(events: CliEvent[]): Promise<void>;
    addGroup(group: CliEventGroup): Promise<void>;
    removeGroup(name: string): Promise<void>;
    stats(): Promise<CliEventTransportStats>;
    deadLetters(group: string, page: number, size: number): Promise<{ items: CliEventDeadLetter[]; total: number }>;
    /** Ids omitted: every dead letter of the group. Answers how many were put back. */
    /** `limit`: at most that many; `before`: only dead letters that failed before this ISO time (what "replay all" uses, so a handler that fails at once cannot keep it going; contract 30). */
    replay(group: string, ids?: string[], limit?: number, before?: string): Promise<number>;
    discard(group: string, ids?: string[], limit?: number, before?: string): Promise<number>;
    /**
     * Pauses or resumes a group (contract 28.2): a paused group starts no new deliveries, what runs finishes, claimed but unstarted deliveries are
     * released without counting an attempt. Answers whether the state survives a restart. A transport without it leaves it out (409 `not_supported_by_transport`).
     */
    setGroupState?(group: string, state: 'running' | 'paused'): Promise<{ durable: boolean }>;
    /** Drops the group's pending deliveries, never the ones in flight or the dead letters; answers how many (contract 28.2). */
    purgeGroup?(group: string): Promise<number>;
    /** The store of delayed events this transport brings (the database transport's own tables); the bus keeps them in memory otherwise, on a transport that is not durable (contract 28.1). */
    readonly scheduledEvents?: ICliScheduledEventStore;
    /**
     * The events delivered to a group, newest first, for `GET /events/history?subscriber=<key>`. Only a transport that records its deliveries has it
     * (the database transport); the others leave it out and the route answers `recorded: false`.
     */
    deliveredTo?(group: string, page: number, size: number): Promise<{ items: CliEvent[]; total: number }>;
    /** Resolves when no delivery of this copy is running (tests; a retry waiting for its delay does not count). */
    idle?(): Promise<void>;
}

/** The plugin service the outbox relay publishes through (`context.services.get<CliEventRelay>(EVENTS_RELAY_SERVICE)`). */
export const EVENTS_RELAY_SERVICE = 'events.relay';

/**
 * Publishes for a caller that must see a refusal: the transport takes the event first and this copy's broadcast subscribers get it
 * after; when the transport refuses, nothing is delivered and this rejects (the caller keeps the event). `options.source` and `options.id` are honoured.
 */
export interface CliEventRelay {
    publish(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions): Promise<void>;
}
