/**
 * The server's cache (contract 2026-12-25-events-transport-and-cache-design.md, section 11): JSON values under text keys, namespaces, tags,
 * single-flight `getOrCreate` with stale-while-revalidate, counters, invalidation by events. The core's cache class does all of that over a
 * store ({@link ICliCacheStore}); a plugin may replace the store (`cache-redis`).
 */
import type { CliEvent, ICliEventBus } from '../events/cli-event';

export interface CliCacheOptions {
    /** Seconds; default the server's `defaultTtl` (300). 0 or less: not stored. */
    ttl?: number;
    /** Seconds; every read moves the expiry, never beyond `ttl` from the write. */
    slidingTtl?: number;
    tags?: string[];
    /** Seconds after the expiry in which `getOrCreate` answers the old value and refreshes once. */
    staleWhileRevalidate?: number;
    /** `getOrCreate` only: seconds a factory may run (default 30); after that its callers fail with a timeout error and the key is free again. */
    factoryTimeout?: number;
    /** `getOrCreate` only: seconds the cross-copy lock of a shared store is held for (default the cache's own, 10); for a factory that is slow and must run on one copy only. */
    lockSeconds?: number;
    /** `getOrCreate` only: more tags, computed from the value the factory made (added to `tags`). */
    tagsFrom?: (value: any) => string[];
}

/**
 * A cache a plugin keeps in its own process (compiled graphs, parsed expressions, ...), made visible with `cache.registerLocal` (contract 35.4):
 * the Cache tab, `GET /cache/stats` and the `cache` command show its numbers, and `clear` (when given) can be run by an administrator, on this copy only.
 * Keys and values are never exposed.
 */
export interface CliLocalCacheRegistration {
    /** `<plugin>.<what>`, unique. */
    name: string;
    /** What a person reads. */
    title: string;
    stats(): { entries: number; bytes?: number; hits?: number; misses?: number };
    clear?(): void | Promise<void>;
}

export interface ICliCache {
    /** `undefined`: not there (a cached `null` is a value). */
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown, options?: CliCacheOptions): Promise<void>;
    delete(key: string): Promise<boolean>;
    getOrCreate<T>(key: string, factory: () => Promise<T>, options?: CliCacheOptions): Promise<T>;
    deleteByTag(tag: string): Promise<number>;
    deleteByPrefix(prefix: string): Promise<number>;
    /**
     * A view whose keys, prefixes and tags are prefixed with `name:`. `{ private: true }` declares the namespace private (contract 36): the Cache page,
     * `GET /cache/entry` and the `cache` command show its entries' key, size, expiry and tags, never the value. Use it for what holds secrets.
     */
    namespace(name: string, options?: { private?: boolean }): ICliCache;
    /** Deletes tags when an event arrives (a broadcast subscription; `title` says what it does in `GET /events/subscribers`); returns the unsubscribe function. */
    invalidateOn(pattern: string, tags: (event: CliEvent) => string[], options?: { title?: string }): () => void;
    /** Deletes the entries under these prefixes (of this view) when an event arrives; returns the unsubscribe function. */
    invalidatePrefixOn(pattern: string, prefixes: (event: CliEvent) => string[], options?: { title?: string }): () => void;
    /**
     * The same namespace in the server's process-memory cache, whatever store is mounted (contract 20.1): never shared with another copy,
     * never listed or read through the API, the command or MCP. Used for what must not come from a shared store (who a caller is).
     */
    readonly local: ICliCache;
    /** Makes a cache the plugin keeps in its own process visible (contract 35.4); returns the function that unregisters it (the host also does when the plugin stops). */
    registerLocal(registration: CliLocalCacheRegistration): () => void;
}

/** What a store keeps for a key. `value` is the JSON text. Times are epoch milliseconds. */
export interface CliCacheStored {
    value: string;
    writtenAt: number;
    expiresAt: number;
    /** The entry is removed for good at this time; between `expiresAt` and `staleUntil` only `getOrCreate` may answer it. */
    staleUntil: number;
    slidingMs?: number;
    /** With a sliding expiry: the expiry never moves beyond this time (`ttl` from the write). */
    maxExpiresAt?: number;
    tags: string[];
}

export interface CliCacheKeyInfo {
    key: string;
    bytes: number;
    expiresAt: string;
    tags: string[];
}

export interface CliCacheStoreStats {
    entries: number;
    bytes: number;
    namespaces: Array<{ name: string; entries: number; bytes: number }>;
}

export interface CliCacheStoreHost {
    instanceId: string;
    bus: ICliEventBus;
}

export interface ICliCacheStore {
    /** `memory`, `redis`, `hybrid`, `distributed`. */
    readonly name: string;
    /** What the health list shows as the store in use; without it the server words it from `name`. Never a connection string. */
    describe?(): string;
    /** Other server copies see the same entries. */
    readonly shared: boolean;
    /** `keys()` and the sizes are supported. */
    readonly lists: boolean;
    /** The bounds of a memory store, shown by the stats. */
    readonly limits?: { maxEntries: number; maxBytes: number };
    /** Set by the cache: called with the key of every entry the store removed to make room. */
    evictionListener?: (key: string) => void;
    get(key: string): Promise<CliCacheStored | undefined>;
    set(key: string, entry: CliCacheStored): Promise<void>;
    delete(key: string): Promise<boolean>;
    /** `quiet`: the delete answers an event every copy received, so a store that announces its deletes does not announce this one. */
    deleteByTag(tag: string, quiet?: boolean): Promise<number>;
    /** The empty prefix deletes everything. */
    deleteByPrefix(prefix: string, quiet?: boolean): Promise<number>;
    keys(prefix: string, q: string, page: number, size: number): Promise<{ items: CliCacheKeyInfo[]; total: number }>;
    stats(): Promise<CliCacheStoreStats>;
    /** Resolves to the release function, or undefined when someone else holds the lock. */
    lock?(key: string, ms: number): Promise<(() => Promise<void>) | undefined>;
    start?(host: CliCacheStoreHost): Promise<void>;
    stop?(): Promise<void>;
    /**
     * A store that connects lazily (Redis) answers whether its backend answers now: it rejects when it does not. The server calls it once at start,
     * so `cache` is `ok` in the health list only after the store really answered, and `failing` when it did not (contract 38). Without it the store
     * is ready when `start` returned.
     */
    ping?(): Promise<void>;
}

/** The plugin service holding the whole cache. */
export const CACHE_SERVICE = 'cache';

export const CACHE_MAX_KEY_LENGTH = 512;
export const CACHE_MAX_TAGS = 16;
export const DEFAULT_CACHE_TTL_SECONDS = 300;
export const DEFAULT_CACHE_MAX_ENTRY_BYTES = 1_048_576;
export const DEFAULT_CACHE_MAX_ENTRIES = 10_000;
export const DEFAULT_CACHE_MAX_BYTES = 67_108_864;
export const CACHE_INVALIDATED_EVENT = 'cache:invalidated';

/** Why a key is not valid, or undefined: 1 to 512 characters without control characters. */
export function cacheKeyProblem(key: unknown): string | undefined {
    if (typeof key !== 'string' || key.length < 1) return 'a cache key is 1 to 512 characters';
    if (key.length > CACHE_MAX_KEY_LENGTH) return 'a cache key is 1 to 512 characters';
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(key)) return 'a cache key has no control characters';
    return undefined;
}

/** The namespace of a key: its text up to the first `:` (`default` without one). */
export function cacheNamespaceOf(key: string): string {
    const i = key.indexOf(':');
    return i > 0 ? key.slice(0, i) : 'default';
}

/** The result a counter view reports per namespace. */
export interface CliCacheNamespaceStats {
    name: string;
    entries: number;
    bytes: number;
    hits: number;
    misses: number;
    sets: number;
    evictions: number;
    rejected: number;
    factoryCount: number;
    factoryMs: number;
}

/** One cache the server holds (contract 24.1): `main` (the mounted store), `memory` (two-level mode: this copy's memory in front of Redis) and `local`. */
export interface CliCacheStoreInfo {
    /** A store (`main`, `memory`, `local`) or, with kind `registered`, the name of a registered local cache. */
    id: string;
    kind: 'memory' | 'redis' | 'distributed' | 'registered';
    /** Registered caches: what a person reads, the plugin that registered it, whether an administrator can clear it, and that `stats()` failed (the numbers are 0). */
    title?: string;
    plugin?: string;
    canClear?: boolean;
    unavailable?: boolean;
    shared: boolean;
    lists: boolean;
    entries: number;
    bytes: number;
    maxEntries?: number;
    maxBytes?: number;
    hits: number;
    misses: number;
    evictions: number;
}

export interface CliCacheStats {
    /** The stores the server holds (absent on a server older than contract 24.1). */
    stores?: CliCacheStoreInfo[];
    /** The store these numbers are about. */
    store?: string;
    backend: string;
    shared: boolean;
    lists: boolean;
    entries: number;
    bytes: number;
    maxEntries?: number;
    maxBytes?: number;
    defaultTtl: number;
    namespaces: CliCacheNamespaceStats[];
    /** Announcements of deletes (`cache:invalidated`) that could not be published since this copy started: the other copies kept those entries until they expired (contract 36). */
    announceFailures?: number;
}
