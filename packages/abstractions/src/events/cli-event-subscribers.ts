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
    /** A `handler` that is plumbing of the server (the cache, the sign-in cache, custom types, ...), not a reaction a person set up. */
    system?: boolean;
    /** A stable, URL-safe id of the subscriber (a handler: its group, else `<source>~<pattern>`; `flow~<id>`; `flow-wait~<flowId>~<type>`; `job~<id>`; `socket~<pattern>`). Absent on a flow or job the caller may not read. */
    key?: string;
}

/** What a plugin's provider returns: a subscriber without its source (the server stamps it). */
export interface CliEventSubscriberDraft extends Omit<CliEventSubscriber, 'source' | 'key'> {
    /** The permission that lets a caller see `id`, `title` and `link` (the plugin's own read permission); without it the entry is listed without them. */
    readPermission?: string;
}

/** A subscriber as the server holds it before a caller sees it: the draft's read permission stays. */
export type CliEventSubscriberEntry = Omit<CliEventSubscriber, 'key'> & { readPermission?: string };

export type CliEventSubscribersProvider = () => CliEventSubscriberDraft[] | Promise<CliEventSubscriberDraft[]>;

/**
 * A plugin's handle on the subscribers registry (`setEventSubscribers`, `context.eventSubscribers`): the source is the plugin's, set by the server.
 * `register(group, provider)`: the provider is asked on every request and never cached longer than it. One that names a `group` replaces that
 * group's `handler` entry. Returns the function that removes it.
 */
export interface CliEventSubscribersRegistrar {
    register(group: string | undefined, provider: CliEventSubscribersProvider): () => void;
    /**
     * Reports what one flow or job did with an event (contract 27.1): `started` (an event started it), `resumed` (an event resumed a run of the
     * flow that waited), `failed` (it could not start or resume). The server counts it under the key of that flow (`flow~<id>`) or job (`job~<id>`),
     * stamped with the plugin's source; the kind comes from the plugin (`kind`, else `flows` -> flow and `jobs` -> job by the source's last part).
     * Counting is cheap (an integer increment); call it without checking whether stats are on.
     */
    count(id: string, outcome: CliEventSubscriberOutcome, kind?: 'flow' | 'job'): void;
}

/** What a flow or job reports through `CliEventSubscribersRegistrar.count`. */
export type CliEventSubscriberOutcome = 'started' | 'resumed' | 'failed';

export interface CliEventSubscribersQuery {
    type?: string;
    kind?: string;
    q?: string;
    page: number;
    size: number;
}

const part = (text: string): string => encodeURIComponent(text).replace(/[*~!'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

/** The stable key of a subscriber (see {@link CliEventSubscriber.key}); nothing for a flow or job without an id. */
export function eventSubscriberKey(s: Pick<CliEventSubscriberEntry, 'kind' | 'pattern' | 'source' | 'id' | 'group'>): string | undefined {
    switch (s.kind) {
        case 'flow':
        case 'job':
            return s.id === undefined ? undefined : `${s.kind}~${part(s.id)}`;
        case 'flow-wait':
            return s.id === undefined ? undefined : `flow-wait~${part(s.id)}~${part(s.pattern)}`;
        case 'socket':
            return `socket~${part(s.pattern)}`;
        default:
            return s.group ? part(s.group) : `${part(s.source)}~${part(s.pattern)}`;
    }
}
const keyOf = (s: Parameters<typeof eventSubscriberKey>[0]): { key?: string } => {
    const key = eventSubscriberKey(s);
    return key === undefined ? {} : { key };
};

/**
 * One entry per key (contract 26.1): subscriptions that share a key (the same source and pattern with no group, such as two `user:*` listeners of the
 * cache) are listed once, the first one in input order, with `count` = how many share it. Entries without a key (a flow or job the caller may not read)
 * and entries that already carry a `count` of their own (sockets, flow-wait) are left alone.
 */
export function dedupeByKey(items: readonly CliEventSubscriber[]): CliEventSubscriber[] {
    const first = new Map<string, number>();
    const shared = new Map<string, number>();
    const out: CliEventSubscriber[] = [];
    for (const item of items) {
        if (item.key === undefined || item.kind !== 'handler') {
            out.push(item);
            continue;
        }
        const at = first.get(item.key);
        if (at === undefined) {
            first.set(item.key, out.length);
            shared.set(item.key, 1);
            out.push(item);
        } else shared.set(item.key, shared.get(item.key)! + 1);
    }
    for (const [key, at] of first) {
        const n = shared.get(key)!;
        if (n > 1) out[at] = { ...out[at], count: n };
    }
    return out;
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
        if (readPermission === undefined || can(readPermission)) return { ...rest, ...keyOf(rest) };
        // Without the right to read the flow or job there is nothing to identify it by
        const { id: _id, title: _title, link: _link, ...hidden } = rest;
        return hidden;
    });
    const unique = dedupeByKey(visible);
    const kindRank = (kind: string) => EVENT_SUBSCRIBER_KINDS.indexOf(kind as CliEventSubscriberKind);
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const filtered = unique
        .filter((s) => !query.type || cliEventPatternMatches(query.type, s.pattern))
        .filter((s) => !query.kind || s.kind === query.kind)
        .filter((s) => !needle || [s.pattern, s.title, s.id, s.source, s.group].some((v) => typeof v === 'string' && v.toLowerCase().includes(needle)))
        .sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || compare(a.pattern, b.pattern) || compare(a.title ?? '', b.title ?? ''));
    const skip = (query.page - 1) * query.size;
    return { items: filtered.slice(skip, skip + query.size), total: filtered.length };
}
