import { cacheNamespaceOf } from './cli-cache';

/** At most this many keys in one `cache:invalidated` event; more keys of a namespace become `all` for that namespace (contract 35.3). */
export const CACHE_INVALIDATION_MAX_KEYS = 100;

/**
 * The data of `cache:invalidated` (internal, no history, no flow triggers): what another copy drops. Keys, tags and prefixes are the full names
 * (`<namespace>:<name>`); `all` with a `namespace` is every entry of it, without one every entry. `pending` is the Redis hybrid's mark of a delete
 * Redis refused (contract 25).
 */
export type CacheInvalidation = {
    origin: string;
    namespace?: string;
    keys?: string[];
    tags?: string[];
    prefixes?: string[];
    all?: boolean;
    pending?: boolean;
};

export interface CacheChange {
    keys?: string[];
    tags?: string[];
    prefixes?: string[];
    pending?: boolean;
}

/**
 * The events that announce a change: one per namespace the change touches. More than {@link CACHE_INVALIDATION_MAX_KEYS} keys of a namespace become
 * `{ namespace, all: true }`; the prefix `<namespace>:` is the same as `all`; the empty prefix is `{ all: true }`. Used by the cache service for the stores that
 * are not shared and by the Redis hybrid store, so both say the same thing.
 */
export function cacheInvalidationEvents(origin: string, change: CacheChange): CacheInvalidation[] {
    const base = change.pending ? { pending: true } : {};
    const out: CacheInvalidation[] = [];
    const keysOf = new Map<string, string[]>();
    for (const key of change.keys ?? []) {
        const ns = cacheNamespaceOf(key);
        keysOf.set(ns, [...(keysOf.get(ns) ?? []), key]);
    }
    for (const [namespace, keys] of keysOf) {
        if (namespace === 'default') {
            // Keys without a `:` have no prefix to clear: they go in events of at most 100
            for (let i = 0; i < keys.length; i += CACHE_INVALIDATION_MAX_KEYS) out.push({ origin, namespace, keys: keys.slice(i, i + CACHE_INVALIDATION_MAX_KEYS), ...base });
        } else if (keys.length > CACHE_INVALIDATION_MAX_KEYS) out.push({ origin, namespace, all: true, ...base });
        else out.push({ origin, namespace, keys, ...base });
    }
    for (const tag of change.tags ?? []) out.push({ origin, namespace: cacheNamespaceOf(tag), tags: [tag], ...base });
    for (const prefix of change.prefixes ?? []) {
        if (prefix === '') out.push({ origin, all: true, ...base });
        else if (/^[^:]+:$/.test(prefix)) out.push({ origin, namespace: prefix.slice(0, -1), all: true, ...base });
        else out.push({ origin, ...(prefix.includes(':') ? { namespace: cacheNamespaceOf(prefix) } : {}), prefixes: [prefix], ...base });
    }
    return out;
}

/** What a copy that receives the event removes: the keys, the tags and the prefixes (`all` is a prefix: the namespace's, or the empty one). */
export function cacheInvalidationTargets(data: Record<string, unknown>): { keys: string[]; tags: string[]; prefixes: string[] } {
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    const prefixes = list(data.prefixes);
    if (data.all === true) prefixes.push(typeof data.namespace === 'string' && data.namespace ? `${data.namespace}:` : '');
    return { keys: list(data.keys), tags: list(data.tags), prefixes };
}
