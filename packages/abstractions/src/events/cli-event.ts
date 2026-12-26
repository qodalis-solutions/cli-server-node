import type { CliEventSubscribeOptions } from './cli-event-transport';
import { randomUUID } from 'crypto';

/**
 * Who receives an event over the events WebSocket (never sent on the wire).
 * Empty: everyone. `permission`: sockets whose principal holds it. `userId`: sockets
 * of that user. Both: that user or anyone with the permission. On a server without
 * authentication every socket receives every event; in-process subscribers always do.
 */
export interface CliEventAudience {
    permission?: string;
    userId?: string;
    /** Several users (a publisher's narrowing: the notification's `audienceUsers`). */
    userIds?: string[];
    /** Every signed-in user (set by the bus from the declaration). */
    authenticated?: boolean;
    /** Nobody outside the server's own code (set by the bus: an undeclared type, or `internal`). */
    internal?: boolean;
    /** What the publisher narrowed the declaration to (set by the bus): the person must also be this user or hold this permission (either, when both). */
    narrow?: { userId?: string; userIds?: string[]; permission?: string };
}

/** Who may receive a declared type outside the server's own code (contract 3A.1). */
export type CliEventAudienceSpec = 'internal' | 'authenticated' | { permission?: string; user?: boolean };

/** A server event as in-process subscribers receive it. */
export interface CliEvent {
    /** `namespace:name`, e.g. `job:completed`. */
    type: string;
    /** ISO 8601 UTC. */
    timestamp: string;
    /** The publisher's fields (merged into the wire message). */
    data: Record<string, unknown>;
    audience: CliEventAudience;
    /** UUID v4, unique per published event. Not part of the wire message. */
    id: string;
    /** Who published it: a plugin id, `core` by default. Not part of the wire message. */
    source: string;
    /** Links the events of one chain of work (a flow run, a request). */
    correlationId?: string;
    /** The `id` of the event that caused this one. */
    causationId?: string;
    /** How many events in a chain caused this one (0 for a first event); lets a consumer stop loops. */
    hops: number;
    /** Never leaves this process. */
    local?: boolean;
    /** Set on a delayed event when it is released: the time the publish was asked for (`timestamp` is then the release time). Contract 28.1. */
    requestedAt?: string;
}

/** What a publisher may set on the envelope of an event; everything is optional. */
export interface CliEventPublishOptions {
    id?: string;
    source?: string;
    correlationId?: string;
    causationId?: string;
    hops?: number;
    /** The event never leaves this process: it reaches this copy's broadcast subscribers only. */
    local?: boolean;
    /**
     * The time of the event is the server's: a `timestamp` inside `data` is not honoured. Set for what a person or a flow hands over
     * (`events publish`, the HTTP route, a `publish_event` step); server code that publishes its own time leaves it out (contract 21.3).
     */
    serverTime?: boolean;
    /**
     * Deliver the event at this time, an ISO 8601 time with a zone at most 7 days ahead (earlier than now: at once). The event waits in the scheduled
     * events store and is published as an ordinary event when due (contract 28.1). Not with `local`.
     */
    notBefore?: string;
    /** Set by the bus when it releases a scheduled event: the time it was asked for. */
    requestedAt?: string;
    /** A delayed event's owner: the user name of the signed-in person or token that asked. At most 500 scheduled events per owner (contract 30); code that schedules leaves it out. */
    requestedBy?: string;
}

/** Limits the bus checks before a transport sees an event (contract 21.3). */
export const CLI_EVENT_LIMITS = { type: 200, id: 64, source: 100, dataBytes: 256 * 1024 } as const;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

/** Why an event is beyond the limits (`undefined` when it is within them). The bus refuses such an event; the route and the command answer 400 `invalid_event`. */
export function cliEventLimitProblem(type: string, data: Record<string, unknown> | undefined, options?: { id?: string; source?: string }): string | undefined {
    if (type.length > CLI_EVENT_LIMITS.type) return `the event type is longer than ${CLI_EVENT_LIMITS.type} characters`;
    // A type is printed in terminals and tables: no control characters (contract 30)
    if (CONTROL_CHARACTERS.test(type)) return 'the event type contains control characters';
    if (options?.id !== undefined && options.id.length > CLI_EVENT_LIMITS.id) return `the event id is longer than ${CLI_EVENT_LIMITS.id} characters`;
    if (options?.source !== undefined && options.source.length > CLI_EVENT_LIMITS.source) return `the event source is longer than ${CLI_EVENT_LIMITS.source} characters`;
    let size: number;
    try {
        size = Buffer.byteLength(JSON.stringify(data ?? {}));
    } catch {
        return 'the event data cannot be written as JSON';
    }
    if (size > CLI_EVENT_LIMITS.dataBytes) return `the event data is larger than ${CLI_EVENT_LIMITS.dataBytes / 1024} KB`;
    return undefined;
}

/**
 * An event type a plugin (or the core) publishes, listed by the event catalog
 * (`GET /api/v1/qcli/events/catalog`, the `events catalog` command).
 */
export interface CliEventDeclaration {
    /** `namespace:name`, e.g. `job:completed`. */
    type: string;
    description: string;
    /** Heading the catalog groups it under, usually the plugin's name. */
    group: string;
    /**
     * Who may receive it outside the server's own code (required; an undeclared type is `internal`). The declaration decides: the `audience`
     * argument of `publish` only names the user (`userId`).
     */
    audience?: CliEventAudienceSpec;
    /** @deprecated Write `audience: { permission }`. Accepted from plugins outside this repository. */
    permission?: string;
    /** Whether the bus keeps the type in its history ring (default true; false for high-volume plumbing such as `cache:invalidated`). */
    history?: boolean;
    /** Published local whatever the caller passes: it never leaves the process. */
    local?: boolean;
    /** Whether the type may start or resume automation (default true; false for local types). */
    triggers?: boolean;
    /**
     * Whether `events publish` and the `publish_event` step may publish this type (default false): a declared type belongs to the plugin
     * that declares it, so a person cannot forge it. A type the catalog does not know can be published.
     */
    publishable?: boolean;
    /** JSON Schema of `data`: only the top-level properties it names leave the server. */
    schema?: Record<string, unknown>;
    /** An example `data`. */
    sample?: Record<string, unknown>;
}

/** Handler of {@link ICliEventBus.subscribe}. */
export type CliEventHandler = (event: CliEvent) => void | Promise<void>;
export type CliEventBatchHandler = (events: CliEvent[]) => void | Promise<void>;

/**
 * The server's event bus. The events WebSocket is one subscriber of `*` that applies
 * each event's audience; plugins and host apps subscribe to react in code.
 */
export interface ICliEventBus {
    /**
     * Publishes an event. Never rejects: handler errors are logged and the other
     * handlers still run (in subscription order); resolves when they all completed.
     */
    publish(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions): Promise<void>;
    /**
     * Like `publish`, but rejects when the event is refused for good: a delay the server cannot keep (`options.notBefore` more than 7 days ahead, no store for
     * delayed events on this transport, too many scheduled), a limit, the owner of the type. The HTTP route, the command and the `publish_event` step use it
     * when they delay, so the person sees the refusal (the error has `status` and `code`). Servers before contract 28 leave it out.
     */
    publishChecked?(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions): Promise<void>;
    /**
     * Like `publish`, but rejects when the transport did not take the event (down, not started) instead of only marking `events` failing in the health list.
     * Nothing is kept or retried: the caller decides what a lost event means (the cache counts a lost announcement and drops it). Only on the host's views
     * for built-in services (`systemView`), never on a plugin's.
     */
    publishDurable?(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions): Promise<void>;
    /** Subscribes to `*`, `ns:*` or an exact type; returns the unsubscribe function. */
    subscribe(pattern: string, handler: CliEventHandler, options?: CliEventSubscribeOptions): () => void;
    /**
     * A group whose handler receives a list of events (at most `maxBatch`, 1 to 200, default 50; one call at a time per copy) and succeeds
     * or fails as a whole; the transport hands over what is ready, without waiting to fill a batch (contract 4.1). `options.group` is required.
     */
    subscribeBatch?(pattern: string, handler: CliEventBatchHandler, options: CliEventSubscribeOptions & { group: string }): () => void;
}

/** A function sending one raw message to the events sockets (the pre-bus plugin parameter). */
export type CliEventBroadcastFn = (message: Record<string, unknown>) => void;

/** `*` matches everything, `ns:*` every type starting with `ns:`, anything else must equal the type. */
export function cliEventPatternMatches(type: string, pattern: string): boolean {
    if (pattern === '*') return true;
    if (pattern.endsWith(':*')) return type.startsWith(pattern.slice(0, -1));
    return type === pattern;
}

/** The flat wire message of an event: `{ type, timestamp, ...data }` (`type` and `timestamp` win). */
export function toCliEventMessage(event: Pick<CliEvent, 'type' | 'timestamp' | 'data'>): Record<string, unknown> {
    return { ...event.data, type: event.type, timestamp: event.timestamp };
}

/** True for an {@link ICliEventBus} (duck-typed: plugins may hold another copy of this package). */
export function isCliEventBus(value: unknown): value is ICliEventBus {
    const bus = value as Partial<ICliEventBus> | undefined;
    return !!bus && typeof bus.publish === 'function' && typeof bus.subscribe === 'function';
}

/**
 * Builds the {@link CliEvent} a bus delivers: `timestamp` from the data when the
 * publisher set one (an ISO string, or epoch milliseconds), otherwise now.
 */
export function createCliEvent(type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventPublishOptions): CliEvent {
    const { type: _type, timestamp, ...rest } = data ?? {};
    const hops = options?.hops;
    return {
        type,
        timestamp: options?.serverTime ? new Date().toISOString() : toIsoTimestamp(timestamp),
        data: rest,
        audience: { ...(audience ?? {}) },
        id: options?.id || randomUUID(),
        source: options?.source || 'core',
        ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
        ...(options?.causationId ? { causationId: options.causationId } : {}),
        hops: typeof hops === 'number' && Number.isInteger(hops) && hops > 0 ? hops : 0,
        ...(options?.local ? { local: true as const } : {}),
        ...(options?.requestedAt ? { requestedAt: options.requestedAt } : {}),
    };
}

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function toIsoTimestamp(value: unknown): string {
    // Only an ISO 8601 time is a time (a longer or free-form text is not kept: it would reach every socket as the event's `time`)
    if (typeof value === 'string' && value.length <= 30 && ISO_8601.test(value) && !Number.isNaN(Date.parse(value))) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
    return new Date().toISOString();
}

/**
 * A bus for plugins built with a raw broadcast function instead of the server's bus:
 * each event goes to `broadcast` as its flat wire message, then to the bus's own subscribers.
 * The server's `broadcastMessage` publishes it on the server bus, so the catalog decides who receives it
 * (an undeclared type reaches nobody).
 */
export function cliEventBusFromBroadcast(broadcast: CliEventBroadcastFn): ICliEventBus {
    const handlers: Array<{ pattern: string; handler: CliEventHandler }> = [];
    return {
        async publish(type, data, audience, options) {
            const event = createCliEvent(type, data, audience, options);
            try {
                broadcast(toCliEventMessage(event));
            } catch (err) {
                console.error(`[events] broadcasting ${type} failed:`, err);
            }
            for (const entry of [...handlers]) {
                if (!cliEventPatternMatches(type, entry.pattern)) continue;
                try {
                    await entry.handler(event);
                } catch (err) {
                    console.error(`[events] handler of ${entry.pattern} failed for ${type}:`, err);
                }
            }
        },
        subscribe(pattern, handler) {
            // a bus over a raw function has one process: a group is a broadcast subscription
            const entry = { pattern, handler };
            handlers.push(entry);
            return () => {
                const i = handlers.indexOf(entry);
                if (i >= 0) handlers.splice(i, 1);
            };
        },
    };
}

/**
 * A view of `bus` that stamps `source` on every event it publishes (an `options.source` is ignored: a plugin cannot name another source;
 * only the host's own bus reference may); `subscribe` passes through. The server hands each plugin such a view.
 */
export function cliEventBusWithSource(bus: ICliEventBus, source: string): ICliEventBus {
    return {
        publish: (type, data, audience, options) => bus.publish(type, data, audience, { ...options, source }),
        publishChecked: bus.publishChecked ? (type, data, audience, options) => bus.publishChecked!(type, data, audience, { ...options, source }) : undefined,
        subscribe: (pattern, handler, options) => bus.subscribe(pattern, handler, { ...options, source }),
        subscribeBatch: bus.subscribeBatch ? (pattern, handler, options) => bus.subscribeBatch!(pattern, handler, { ...options, source }) : undefined,
    };
}

/** The bus behind a plugin's events parameter: the bus itself, a bus over a broadcast function, or none. */
export function resolveCliEventBus(target: ICliEventBus | CliEventBroadcastFn | undefined): ICliEventBus | undefined {
    if (!target) return undefined;
    if (isCliEventBus(target)) return target;
    if (typeof target === 'function') return cliEventBusFromBroadcast(target);
    return undefined;
}

/** Permissions the server's events need (audiences of the event catalog). */
export const CliEventPermissions = {
    JobsRead: 'jobs:read',
    UsersRead: 'users:read',
    GroupsRead: 'groups:read',
    TokensRead: 'tokens:read',
    SessionsRead: 'sessions:read',
    FilesRead: 'files:read',
    AuditRead: 'audit:read',
    LogsRead: 'logs:read',
} as const;
