import { cliEventPatternMatches } from './cli-event';

/** The plugin service name of the subscribers registry (`builder.pluginServices`); plugins register through their own stamped handle (`setEventSubscribers`, `context.eventSubscribers`). */
export const EVENTS_SUBSCRIBERS_SERVICE = 'events.subscribers';

/** What reacts to events (contract 26.1): a flow, runs waiting for an event, a job, code of the core or a plugin, or events sockets. */
export type CliEventSubscriberKind = 'flow' | 'flow-wait' | 'job' | 'handler' | 'socket';

/** The order of the kinds in the list. */
export const EVENT_SUBSCRIBER_KINDS: readonly CliEventSubscriberKind[] = ['flow', 'flow-wait', 'job', 'handler', 'socket'];

/** One subscriber as the API lists it. */
export interface CliEventSubscriber {
    kind: CliEventSubscriberKind;
    /** An event type or a pattern (`user:*`, `*`), as the subscriber gave it. */
    pattern: string;
    /** The plugin that owns the subscriber (`core`, a plugin id): set by the server, never by the plugin. */
    source: string;
    /** The flow or job. */
    id?: string;
    title?: string;
    /** A Console path that opens it (`/flows/<id>`, `/jobs/<id>`). */
    link?: string;
    /** The consumer group of a `handler` that has one. */
    group?: string;
    /** `flow-wait`: the waiting runs; `socket`: the connections that hold this pattern. */
    count?: number;
}

/** What a plugin's provider returns: a subscriber without its source (the server stamps it). */
export interface CliEventSubscriberDraft extends Omit<CliEventSubscriber, 'source'> {
    /** The permission that lets a caller see `id`, `title` and `link` (the plugin's own read permission); without it the entry is listed without them. */
    readPermission?: string;
}

/** A subscriber as the server holds it before a caller sees it: the draft's read permission stays. */
export type CliEventSubscriberEntry = CliEventSubscriber & { readPermission?: string };

export type CliEventSubscribersProvider = () => CliEventSubscriberDraft[] | Promise<CliEventSubscriberDraft[]>;

/**
 * A plugin's handle on the subscribers registry (`setEventSubscribers`, `context.eventSubscribers`): the source is the plugin's, set by the server.
 * `register(group, provider)`: the provider is asked on every request and never cached longer than it. One that names a `group` replaces that
 * group's `handler` entry. Returns the function that removes it.
 */
export interface CliEventSubscribersRegistrar {
    register(group: string | undefined, provider: CliEventSubscribersProvider): () => void;
}

export interface CliEventSubscribersQuery {
    type?: string;
    kind?: string;
    q?: string;
    page: number;
    size: number;
}

/**
 * The list of `GET /events/subscribers` over entries already collected (contract 26.2): an entry whose flow or job the caller may not read loses
 * `id`, `title` and `link` first (so nothing hidden can be searched or ordered by); then `type` (the bus's matching rule), `kind` and `q`
 * (pattern, title, id, source, group) filter; the order is kind, pattern, title; then the page.
 */
export function queryEventSubscribers(
    entries: readonly CliEventSubscriberEntry[],
    query: CliEventSubscribersQuery,
    can: (permission: string) => boolean,
): { items: CliEventSubscriber[]; total: number } {
    const needle = query.q?.trim().toLowerCase() ?? '';
    const visible: CliEventSubscriber[] = entries.map((entry) => {
        const { readPermission, ...rest } = entry;
        if (readPermission === undefined || can(readPermission)) return rest;
        const { id: _id, title: _title, link: _link, ...hidden } = rest;
        return hidden;
    });
    const kindRank = (kind: string) => EVENT_SUBSCRIBER_KINDS.indexOf(kind as CliEventSubscriberKind);
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const filtered = visible
        .filter((s) => !query.type || cliEventPatternMatches(query.type, s.pattern))
        .filter((s) => !query.kind || s.kind === query.kind)
        .filter((s) => !needle || [s.pattern, s.title, s.id, s.source, s.group].some((v) => typeof v === 'string' && v.toLowerCase().includes(needle)))
        .sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || compare(a.pattern, b.pattern) || compare(a.title ?? '', b.title ?? ''));
    const skip = (query.page - 1) * query.size;
    return { items: filtered.slice(skip, skip + query.size), total: filtered.length };
}
