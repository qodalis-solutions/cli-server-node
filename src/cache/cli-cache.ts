import { MemoryCacheStore } from './memory-cache-store';
import { RecoveryPing } from '../health-recovery';
import {
    CACHE_INVALIDATED_EVENT,
    CACHE_MAX_TAGS,
    cacheInvalidationEvents,
    cacheInvalidationTargets,
    type CacheChange,
    DEFAULT_CACHE_MAX_ENTRY_BYTES,
    DEFAULT_CACHE_TTL_SECONDS,
    cacheKeyProblem,
    cacheNamespaceOf,
    type CliCacheKeyInfo,
    type CliLocalCacheRegistration,
    type CliCacheNamespaceStats,
    type CliCacheOptions,
    type CliCacheStats,
    type CliCacheStoreInfo,
    type CliCacheStored,
    type CliEvent,
    type ICliCache,
    type ICliCacheStore,
    type ICliEventBus,
} from '@qodalis/cli-server-abstractions';

export interface CliCacheInit {
    store: ICliCacheStore;
    /** Seconds (default 300). */
    defaultTtl?: number;
    maxEntryBytes?: number;
    now?(): number;
    /** A store that fails is reported here; the cache behaves as empty meanwhile. */
    health?: { ok(): void; failing(message: string): void };
    /** Where a warning goes (default `console.warn`). */
    warn?: (message: string) => void;
    /** How long `getOrCreate` takes a backend lock for, in ms (default 10,000). */
    lockMs?: number;
    /** The process-memory cache `local` (default 5,000 entries, 16 MB); a cache made as a `local` has none. */
    local?: false;
}

interface Counters {
    hits: number;
    misses: number;
    sets: number;
    evictions: number;
    rejected: number;
    factoryCount: number;
    factoryMs: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The cache of the server (contract section 11): serialization, namespaces, single flight, stale-while-revalidate and counters over a
 * store. A store that fails is never thrown to the caller: the cache behaves as empty and the health entry `cache` fails.
 */
/**
 * An entry whose value is never shown, in any store (contracts 22 and 24.1): what the server keeps about callers (every entry of the `users` namespace,
 * the resolved principals) and an answer kept for one token (the public API's response cache, key `http:...|token:<id>`).
 */
export function isPrivateCacheKey(key: string): boolean {
    // The public API keeps its answers in its own namespace (`public-api:http:...`), a host's own code under `http:...`
    return key.startsWith('users:') || /^(?:[^:|]+:)?http:.*\|token:[^|]*$/.test(key);
}

/** Namespaces only the named owners may take: the users plugin keeps who a caller is under `users`; `http` is the response cache's (contract 23). */
export const RESERVED_NAMESPACES: Record<string, string[]> = {
    users: ['users', '@qodalis/cli-server-plugin-users', 'qodalis_cli_users'],
    http: [],
};

export class CliCache implements ICliCache {
    store: ICliCacheStore;
    readonly defaultTtl: number;
    readonly maxEntryBytes: number;
    private readonly now: () => number;
    private readonly health?: CliCacheInit['health'];
    private readonly lockMs: number;
    private readonly counters = new Map<string, Counters>();
    private readonly flights = new Map<string, Promise<string>>();
    private readonly flightGenerations = new Map<string, string>();
    private readonly refreshing = new Set<string>();
    /** Until when a failed stale-while-revalidate refresh of a key is not tried again. */
    private readonly refreshBackoff = new Map<string, number>();
    private bus?: ICliEventBus;
    /** This copy's id and whether it announces its deletes: a store that is not shared, on an event transport the copies share (contract 35.3). */
    private origin = '';
    private announcing = false;
    /** Announcements (`cache:invalidated`) that could not be published, and when the last warning was logged. */
    private announceFailures = 0;
    private lastAnnounceWarning = Number.NEGATIVE_INFINITY;
    private readonly warn: (message: string) => void;
    private offAnnounce?: () => void;
    private readonly subscriptions: Array<{ pattern: string; handler: (event: CliEvent) => void; title?: string; off?: () => void }> = [];
    private failing = false;
    private probing = false;
    /** Raised by every delete, tag delete, prefix delete and clear: a value read before a change is not stored after it (contract 20.1). */
    private readonly generations = new Map<string, number>();
    private globalGeneration = 0;
    /** Always this process's memory, whatever the store (contract 20.1). Absent on the local cache itself. */
    readonly local!: CliCache;
    /** The caches plugins keep in their own process and registered (contract 35.4), by name; one table for the cache and its `local`. */
    private registrations = new Map<string, { registration: CliLocalCacheRegistration; owner?: string }>();
    /** The key prefixes (`name:`) of the namespaces declared private (contract 36); one set for the cache, its `local` and the views of its stores. */
    private privatePrefixes = new Set<string>(['flows.steps:', 'flows.steps-key:']);

    constructor(init: CliCacheInit) {
        if (init.local !== false) {
            const local = new CliCache({ store: new MemoryCacheStore({ maxEntries: 5000, maxBytes: 16 * 1024 * 1024 }), defaultTtl: init.defaultTtl, maxEntryBytes: init.maxEntryBytes, now: init.now, local: false });
            local.registrations = this.registrations;
            local.privatePrefixes = this.privatePrefixes;
            (this as { local: CliCache }).local = local;
        }
        this.store = init.store;
        this.defaultTtl = init.defaultTtl ?? DEFAULT_CACHE_TTL_SECONDS;
        this.maxEntryBytes = init.maxEntryBytes ?? DEFAULT_CACHE_MAX_ENTRY_BYTES;
        this.now = init.now ?? Date.now;
        this.health = init.health;
        this.warn = init.warn ?? ((message) => console.warn(message));
        this.lockMs = init.lockMs ?? 10_000;
        this.store.evictionListener = (key) => this.count(key).evictions++;
    }

    /** Replaces the store (a plugin's, while mounting; before the server starts). */
    useStore(store: ICliCacheStore): void {
        this.store = store;
        store.evictionListener = (key) => this.count(key).evictions++;
    }

    // ------------------------------------------------------------------ plumbing

    private count(key: string): Counters {
        const ns = cacheNamespaceOf(key);
        let c = this.counters.get(ns);
        if (!c) this.counters.set(ns, (c = { hits: 0, misses: 0, sets: 0, evictions: 0, rejected: 0, factoryCount: 0, factoryMs: 0 }));
        return c;
    }

    private ok(): void {
        if (!this.failing) return;
        // A store that can be asked (`ping`) is asked before the health turns ok: a call that succeeded may not have touched the backend
        // (the Redis hybrid answers hits from its memory while Redis is down). One probe at a time.
        if (this.store.ping) {
            if (this.probing) return;
            this.probing = true;
            void this.store
                .ping()
                .then(() => this.recovered(), () => undefined)
                .finally(() => void (this.probing = false));
            return;
        }
        this.recovered();
    }

    private recovered(): void {
        if (!this.failing) return;
        this.failing = false;
        this.recovery.stop();
        this.health?.ok();
    }

    private fail(err: unknown, message?: string): void {
        if (!this.failing) {
            this.failing = true;
            this.health?.failing(message ?? `the cache store ${this.store.name} failed: ${(err as Error)?.message ?? err}`);
            // Contract 40: a store that can be pinged is pinged every 5 seconds until it answers, so an idle server recovers too
            if (this.store.ping) this.recovery.start();
        }
    }

    /** The store did not answer when the server started: the health entry fails with `message` and the store is pinged until it answers. */
    markFailing(message: string): void {
        this.fail(undefined, message);
    }

    /** Pings a failing store every 5 seconds (contract 40); the answer turns the entry ok. */
    private readonly recovery = new RecoveryPing(
        () => this.store.ping!(),
        () => this.recovered(),
    );

    /** One store call; a failure is reported and answers `fallback`. */
    private async guard<T>(call: () => Promise<T>, fallback: T): Promise<T> {
        try {
            const result = await call();
            this.ok();
            return result;
        } catch (err) {
            this.fail(err);
            return fallback;
        }
    }

    private static check(key: string): void {
        const problem = cacheKeyProblem(key);
        if (problem) throw new Error(problem);
    }

    /** Called when the server starts: the subscriptions of `invalidateOn` made before attach now. */
    attachBus(bus: ICliEventBus): void {
        this.bus = bus;
        this.local?.attachBus(bus);
        for (const sub of this.subscriptions) if (!sub.off) sub.off = bus.subscribe(sub.pattern, sub.handler, { title: sub.title });
    }

    // ------------------------------------------------------------------ reading

    private async read(key: string): Promise<CliCacheStored | undefined> {
        return this.guard(() => this.store.get(key), undefined);
    }

    /** A fresh entry's value; a read of a sliding entry moves its expiry. */
    private async fresh(key: string, stored: CliCacheStored): Promise<unknown> {
        if (stored.slidingMs) {
            const now = this.now();
            const moved = Math.min(now + stored.slidingMs, stored.maxExpiresAt ?? Infinity);
            if (moved > stored.expiresAt) {
                const extended = { ...stored, expiresAt: moved, staleUntil: stored.staleUntil + (moved - stored.expiresAt) };
                await this.guard(() => this.store.set(key, extended), undefined);
            }
        }
        return JSON.parse(stored.value);
    }

    async get<T = unknown>(key: string): Promise<T | undefined> {
        CliCache.check(key);
        const stored = await this.read(key);
        const counters = this.count(key);
        if (!stored || this.now() >= stored.expiresAt) {
            counters.misses++;
            return undefined;
        }
        counters.hits++;
        return (await this.fresh(key, stored)) as T;
    }

    // ------------------------------------------------------------------ writing

    async set(key: string, value: unknown, options: CliCacheOptions = {}): Promise<void> {
        CliCache.check(key);
        CliCache.checkTags(options.tags ?? []);
        await this.putJson(key, CliCache.toJson(value), options);
    }

    /** More than 16 tags, or an invalid one, throws: nothing is cut silently (contract 20.3). */
    private static checkTags(tags: string[]): void {
        if (tags.length > CACHE_MAX_TAGS) throw new Error(`a cache entry has at most ${CACHE_MAX_TAGS} tags`);
        for (const tag of tags) {
            const problem = cacheKeyProblem(tag);
            if (problem) throw new Error(`tag: ${problem}`);
        }
    }

    private static toJson(value: unknown): string {
        let json: string | undefined;
        try {
            json = JSON.stringify(value);
        } catch (err) {
            throw new Error(`the value cannot be cached: ${(err as Error).message}`);
        }
        if (json === undefined) throw new Error('the value cannot be cached: it is not JSON (undefined, a function or a symbol)');
        return json;
    }

    /** Stores a value already serialized (the options' tags are validated by the caller). */
    private async putJson(key: string, json: string, options: CliCacheOptions): Promise<void> {
        const ttl = options.ttl ?? this.defaultTtl;
        if (!(ttl > 0)) return;
        const counters = this.count(key);
        const bytes = Buffer.byteLength(json);
        if (bytes > this.maxEntryBytes || (this.store.limits && bytes > this.store.limits.maxBytes)) {
            counters.rejected++;
            return;
        }
        const now = this.now();
        const hardEnd = now + ttl * 1000;
        const sliding = options.slidingTtl && options.slidingTtl > 0 ? options.slidingTtl * 1000 : undefined;
        const expiresAt = sliding ? Math.min(now + sliding, hardEnd) : hardEnd;
        const stored: CliCacheStored = {
            value: json,
            writtenAt: now,
            expiresAt,
            staleUntil: expiresAt + Math.max(0, options.staleWhileRevalidate ?? 0) * 1000,
            ...(sliding ? { slidingMs: sliding, maxExpiresAt: hardEnd } : {}),
            tags: [...new Set(options.tags ?? [])],
        };
        if (await this.guard(async () => (await this.store.set(key, stored), true), false)) counters.sets++;
    }

    private generationOf(namespace: string): string {
        return `${this.globalGeneration}:${this.generations.get(namespace) ?? 0}`;
    }

    /** Raises the counter of a namespace (every namespace for `undefined`), around a delete: before it starts and after it ends. */
    private bump(namespace: string | undefined): void {
        if (namespace === undefined) this.globalGeneration++;
        else this.generations.set(namespace, (this.generations.get(namespace) ?? 0) + 1);
    }

    private async invalidating<T>(namespace: string | undefined, call: () => Promise<T>): Promise<T> {
        this.bump(namespace);
        try {
            return await call();
        } finally {
            this.bump(namespace);
        }
    }

    async delete(key: string): Promise<boolean> {
        CliCache.check(key);
        const existed = await this.invalidating(cacheNamespaceOf(key), () => this.guard(() => this.store.delete(key), false));
        await this.announce({ keys: [key] });
        return existed;
    }

    /**
     * Tells the other copies what this one deleted (contract 35.3), when the store is not shared and the event transport is. A store that announces its own deletes
     * (the Redis hybrid) is shared, so this does nothing for it. A refused or failed publish never fails the delete.
     */
    private async announce(change: CacheChange): Promise<void> {
        if (!this.announcing || !this.bus) return;
        for (const data of cacheInvalidationEvents(this.origin, change)) {
            // `publish` of the bus never rejects (a transport that refuses only marks `events` failing), so the announcement goes the way that tells the caller; it is not kept or retried
            const sent = this.bus.publishDurable ? this.bus.publishDurable(CACHE_INVALIDATED_EVENT, data) : this.bus.publish(CACHE_INVALIDATED_EVENT, data);
            await sent.catch((err: unknown) => this.announceFailed(err));
        }
    }

    /** A lost announcement leaves other copies serving the entry until it expires: counted (`announceFailures`) and warned about once a minute (contract 36). */
    private announceFailed(err: unknown): void {
        this.announceFailures++;
        const now = this.now();
        if (now - this.lastAnnounceWarning < 60_000) return;
        this.lastAnnounceWarning = now;
        this.warn(`[cache] could not announce a delete to the other copies (${this.announceFailures} so far), they keep the entry until it expires: ${(err as Error)?.message ?? err}`);
    }

    /** What another copy announced: removes it here (never announced again). */
    private async applyAnnounced(data: Record<string, unknown>): Promise<void> {
        if (data.origin === this.origin) return;
        const { keys, tags, prefixes } = cacheInvalidationTargets(data);
        for (const key of keys) await this.invalidating(cacheNamespaceOf(key), () => this.guard(() => this.store.delete(key), false));
        for (const tag of tags) await this.deleteTag(tag, true).catch(() => undefined);
        for (const prefix of prefixes) await this.deletePrefix(prefix, true).catch(() => undefined);
    }

    async deleteByTag(tag: string): Promise<number> {
        const n = await this.deleteTag(tag, false);
        await this.announce({ tags: [tag] });
        return n;
    }

    /** `quiet`: the delete follows an event every copy received (`invalidateOn`): a store that announces its deletes does not. */
    private async deleteTag(tag: string, quiet: boolean): Promise<number> {
        const problem = cacheKeyProblem(tag);
        if (problem) throw new Error(`tag: ${problem}`);
        // A tag is prefixed with its namespace by the views; a bare tag is in `default`
        return this.invalidating(cacheNamespaceOf(tag), () => this.guard(() => this.store.deleteByTag(tag, quiet), 0));
    }

    async deleteByPrefix(prefix: string): Promise<number> {
        const n = await this.deletePrefix(prefix, false);
        await this.announce({ prefixes: [prefix] });
        return n;
    }

    private async deletePrefix(prefix: string, quiet: boolean): Promise<number> {
        if (typeof prefix !== 'string') throw new Error('a prefix is text');
        // A prefix inside one namespace (`ns:...`) raises that namespace; a shorter one may cover several
        const colon = prefix.indexOf(':');
        return this.invalidating(colon > 0 ? prefix.slice(0, colon) : undefined, () => this.guard(() => this.store.deleteByPrefix(prefix, quiet), 0));
    }

    // ------------------------------------------------------------------ getOrCreate

    async getOrCreate<T>(key: string, factory: () => Promise<T>, options: CliCacheOptions = {}): Promise<T> {
        CliCache.check(key);
        const stored = await this.read(key);
        const now = this.now();
        const counters = this.count(key);
        if (stored && now < stored.expiresAt) {
            counters.hits++;
            return (await this.fresh(key, stored)) as T;
        }
        if (stored && now < stored.staleUntil) {
            // The old value at once; one refresh in the background (a failed refresh keeps the old value until the window ends,
            // and is not tried again for 30 seconds or the rest of the window, if shorter)
            counters.hits++;
            if (!this.refreshing.has(key) && now >= (this.refreshBackoff.get(key) ?? 0)) {
                this.refreshing.add(key);
                void this.flight(key, factory, options, false)
                    .then(() => this.refreshBackoff.delete(key))
                    .catch(() => this.refreshBackoff.set(key, Math.min(this.now() + 30_000, stored.staleUntil)))
                    .finally(() => this.refreshing.delete(key));
            }
            return JSON.parse(stored.value) as T;
        }
        counters.misses++;
        // Every caller of one flight gets its own copy: the JSON rule holds for concurrent callers too
        return JSON.parse(await this.flight(key, factory, options, true)) as T;
    }

    /** One run of the factory per key in this process: concurrent callers share it (and its error); it resolves to the value's JSON. */
    private flight<T>(key: string, factory: () => Promise<T>, options: CliCacheOptions, rereadAfterWait: boolean): Promise<string> {
        const generation = this.generationOf(cacheNamespaceOf(key));
        const existing = this.flights.get(key);
        // A caller that joins after an invalidation must not get a value read before it: when the counter changed while the flight ran, it starts a new one (contract 22)
        if (existing && this.flightGenerations.get(key) === generation) return existing;
        const run = this.produce(key, factory, options, rereadAfterWait).finally(() => {
            if (this.flights.get(key) === run) {
                this.flights.delete(key);
                this.flightGenerations.delete(key);
            }
        });
        this.flights.set(key, run);
        this.flightGenerations.set(key, generation);
        return run;
    }

    private async produce<T>(key: string, factory: () => Promise<T>, options: CliCacheOptions, rereadAfterWait: boolean): Promise<string> {
        let release: (() => Promise<void>) | undefined;
        const lockMs = options.lockSeconds !== undefined && options.lockSeconds > 0 ? Math.ceil(options.lockSeconds * 1000) : this.lockMs;
        if (this.store.shared && this.store.lock) {
            let lockFailed = false;
            const tryLock = () =>
                this.guard(
                    async () => {
                        try {
                            return await this.store.lock!(key, lockMs);
                        } catch (err) {
                            lockFailed = true;
                            throw err;
                        }
                    },
                    undefined,
                );
            release = await tryLock();
            // A store that cannot be reached is not a held lock (contract 23): the factory runs at once and the caller is served uncached
            if (!release && !lockFailed && rereadAfterWait) {
                // Another copy is producing it: wait for its entry (up to the lock's time), then produce it ourselves
                const end = this.now() + lockMs;
                while (this.now() < end) {
                    await sleep(25);
                    const stored = await this.read(key);
                    if (stored && this.now() < stored.expiresAt) return stored.value;
                    release = await tryLock();
                    if (release || lockFailed) break;
                }
            }
            if (release) {
                // Taken the lock: another copy may have filled the key meanwhile
                const stored = await this.read(key);
                if (stored && this.now() < stored.expiresAt && rereadAfterWait) {
                    await release().catch(() => undefined);
                    return stored.value;
                }
            }
        }
        const counters = this.count(key);
        const started = Date.now();
        // What is read for the value happens after this: a delete in the meantime means the value may be old, so it is returned but not kept
        const generation = this.generationOf(cacheNamespaceOf(key));
        const seconds = options.factoryTimeout ?? 30;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const value = await Promise.race([
                factory(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`the cache factory of ${key} did not finish in ${seconds} seconds`)), seconds * 1000);
                    timer.unref?.();
                }),
            ]);
            counters.factoryCount++;
            counters.factoryMs += Date.now() - started;
            const json = CliCache.toJson(value);
            if (this.generationOf(cacheNamespaceOf(key)) === generation) {
                const more = options.tagsFrom ? options.tagsFrom(value) : [];
                const merged = more.length ? { ...options, tags: [...(options.tags ?? []), ...more] } : options;
                CliCache.checkTags(merged.tags ?? []);
                await this.putJson(key, json, merged);
            }
            return json;
        } catch (err) {
            counters.factoryCount++;
            counters.factoryMs += Date.now() - started;
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
            await release?.().catch(() => undefined);
        }
    }

    // ------------------------------------------------------------------ views and invalidation

    private readonly namespaceOwners = new Map<string, string>();

    /**
     * The namespace of a plugin: one owner each (contract 20.1). A second owner of the same name is a mount error naming both, so a plugin cannot
     * end up writing in another's namespace (`@anyone/cli-server-plugin-users` would otherwise share `users`).
     */
    namespaceFor(name: string, owner: string, options?: { private?: boolean }): ICliCache {
        const allowed = RESERVED_NAMESPACES[name];
        if (allowed !== undefined && !allowed.includes(owner)) throw new Error(`the cache namespace ${name} is reserved for the server: ${owner} cannot use it`);
        const current = this.namespaceOwners.get(name);
        if (current !== undefined && current !== owner) throw new Error(`the cache namespace ${name} is used by ${current} and ${owner}: give one of the plugins another id`);
        this.namespaceOwners.set(name, owner);
        const problem = cacheKeyProblem(name);
        if (problem || name.includes(':')) throw new Error('a namespace is text without `:` or control characters');
        if (options?.private) this.privatePrefixes.add(`${name}:`);
        return new CliCacheView(this, `${name}:`, owner);
    }

    namespace(name: string, options?: { private?: boolean }): ICliCache {
        const problem = cacheKeyProblem(name);
        if (problem || name.includes(':')) throw new Error('a namespace is text without `:` or control characters');
        if (options?.private) this.privatePrefixes.add(`${name}:`);
        return new CliCacheView(this, `${name}:`);
    }

    /** Declares a namespace (a prefix ending in `:`) private; used by the views for nested namespaces. */
    declarePrivate(prefix: string): void {
        this.privatePrefixes.add(prefix);
    }

    /** Whether the entry's value is never shown: a private namespace (or one inside it), or what {@link isPrivateCacheKey} says. */
    isPrivate(key: string): boolean {
        if (isPrivateCacheKey(key)) return true;
        for (const prefix of this.privatePrefixes) if (key.startsWith(prefix)) return true;
        return false;
    }

    invalidateOn(pattern: string, tags: (event: CliEvent) => string[], options?: { title?: string }): () => void {
        return this.invalidateTagsOn(pattern, tags, '', options?.title);
    }

    /** `invalidateOn` of a view: the tags are under `prefix`. */
    invalidateTagsOn(pattern: string, tags: (event: CliEvent) => string[], prefix: string, title?: string): () => void {
        const handler = (event: CliEvent): void => {
            let list: string[];
            try {
                list = tags(event);
            } catch {
                return;
            }
            for (const tag of list) void this.deleteTag(`${prefix}${tag}`, true).catch(() => undefined);
        };
        const sub: { pattern: string; handler: (event: CliEvent) => void; title?: string; off?: () => void } = { pattern, handler, title: title ?? `Drops cached entries${prefix ? ` of ${prefix.replace(/:$/, '')}` : ''} when this event happens` };
        if (this.bus) sub.off = this.bus.subscribe(pattern, handler, { title: sub.title });
        this.subscriptions.push(sub);
        return () => {
            sub.off?.();
            const i = this.subscriptions.indexOf(sub);
            if (i >= 0) this.subscriptions.splice(i, 1);
        };
    }

    /** Deletes the entries under the prefixes an event names (the views prepend their own). */
    invalidatePrefixOn(pattern: string, prefixes: (event: CliEvent) => string[], options?: { title?: string }): () => void {
        return this.invalidatePrefixesOn(pattern, prefixes, '', options?.title);
    }

    /** `invalidatePrefixOn` of a view: the prefixes are under `base`. */
    invalidatePrefixesOn(pattern: string, prefixes: (event: CliEvent) => string[], base: string, title?: string): () => void {
        const handler = (event: CliEvent): void => {
            let list: string[];
            try {
                list = prefixes(event);
            } catch {
                return;
            }
            for (const prefix of list) void this.deletePrefix(`${base}${prefix}`, true).catch(() => undefined);
        };
        const sub: { pattern: string; handler: (event: CliEvent) => void; title?: string; off?: () => void } = { pattern, handler, title: title ?? `Drops cached entries${base ? ` of ${base.replace(/:$/, '')}` : ''} when this event happens` };
        if (this.bus) sub.off = this.bus.subscribe(pattern, handler, { title: sub.title });
        this.subscriptions.push(sub);
        return () => {
            sub.off?.();
            const i = this.subscriptions.indexOf(sub);
            if (i >= 0) this.subscriptions.splice(i, 1);
        };
    }

    // ------------------------------------------------------------------ for the API and the commands

    /** The caches of this server by id: `main` (this), `memory` (two-level mode only) and `local`; undefined for an unknown id. */
    storeIds(): Array<'main' | 'memory' | 'local'> {
        return ['main', ...(this.memoryLevel() ? (['memory'] as const) : []), ...(this.local ? (['local'] as const) : [])];
    }

    forStore(id: string): CliCache | undefined {
        if (id === 'main') return this;
        if (id === 'local') return this.local;
        const level = id === 'memory' ? this.memoryLevel() : undefined;
        if (!level) return undefined;
        if (!this.memoryView || this.memoryView.store !== level) {
            this.memoryView = new CliCache({ store: level, defaultTtl: this.defaultTtl, maxEntryBytes: this.maxEntryBytes, local: false });
            this.memoryView.privatePrefixes = this.privatePrefixes;
        }
        return this.memoryView;
    }

    private memoryView?: CliCache;

    private memoryLevel(): ICliCacheStore | undefined {
        return (this.store as { memory?: ICliCacheStore }).memory;
    }

    /** Contract 35.4: a cache a plugin keeps in its own process. `owner` (the plugin's source) lets the host drop its registrations when it stops. */
    registerLocal(registration: CliLocalCacheRegistration, owner?: string): () => void {
        const name = registration.name;
        if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error('the name of a registered cache is <plugin>.<what>');
        if (this.registrations.has(name)) throw new Error(`the cache ${name} is already registered`);
        const entry = { registration, owner };
        this.registrations.set(name, entry);
        return () => {
            if (this.registrations.get(name) === entry) this.registrations.delete(name);
        };
    }

    /** Drops what a plugin registered (it stopped). */
    unregisterOwner(owner: string): void {
        for (const [name, entry] of [...this.registrations]) if (entry.owner === owner) this.registrations.delete(name);
    }

    /** The registered cache of this name, or undefined. */
    registered(name: string): CliLocalCacheRegistration | undefined {
        return this.registrations.get(name)?.registration;
    }

    /** The numbers of the registered caches, sorted by name; one whose `stats()` throws is listed with zeros. Never keys or values. */
    registeredStats(): CliCacheStoreInfo[] {
        return [...this.registrations.values()]
            .map(({ registration: r }): CliCacheStoreInfo => {
                let numbers: { entries: number; bytes?: number; hits?: number; misses?: number } | undefined;
                try {
                    numbers = r.stats();
                } catch {
                    numbers = undefined;
                }
                const count = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);
                return {
                    id: r.name, kind: 'registered', title: r.title, plugin: r.name.slice(0, r.name.indexOf('.')), shared: false, lists: false,
                    entries: count(numbers?.entries), bytes: count(numbers?.bytes), hits: count(numbers?.hits), misses: count(numbers?.misses), evictions: 0,
                    canClear: typeof r.clear === 'function', ...(numbers ? {} : { unavailable: true }),
                };
            })
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    /** The numbers of every store the server holds. */
    async storesStats(): Promise<CliCacheStoreInfo[]> {
        const out: CliCacheStoreInfo[] = [];
        for (const id of this.storeIds()) {
            const cache = this.forStore(id)!;
            const store = cache.store;
            const stored = await cache.guard(() => store.stats(), { entries: 0, bytes: 0, namespaces: [] });
            let hits = 0;
            let misses = 0;
            let evictions = 0;
            for (const c of cache.counters.values()) {
                hits += c.hits;
                misses += c.misses;
                evictions += c.evictions;
            }
            const hybrid = this.store as { frontHits?: number; frontMisses?: number };
            if (id === 'memory') [hits, misses] = [hybrid.frontHits ?? 0, hybrid.frontMisses ?? 0];
            const kind = store.name === 'memory' ? 'memory' : store.name === 'redis' || store.name === 'hybrid' ? 'redis' : 'distributed';
            out.push({
                id, kind, shared: store.shared, lists: store.lists, entries: stored.entries, bytes: stored.bytes,
                ...(store.limits ? { maxEntries: store.limits.maxEntries, maxBytes: store.limits.maxBytes } : {}),
                hits, misses, evictions,
            });
        }
        return [...out, ...this.registeredStats()];
    }

    async statistics(): Promise<CliCacheStats> {
        const stored = await this.guard(() => this.store.stats(), { entries: 0, bytes: 0, namespaces: [] });
        const names = new Set([...stored.namespaces.map((n) => n.name), ...this.counters.keys()]);
        const namespaces: CliCacheNamespaceStats[] = [...names].sort().map((name) => {
            const size = stored.namespaces.find((n) => n.name === name);
            const c = this.counters.get(name);
            return { name, entries: size?.entries ?? 0, bytes: size?.bytes ?? 0, hits: c?.hits ?? 0, misses: c?.misses ?? 0, sets: c?.sets ?? 0, evictions: c?.evictions ?? 0, rejected: c?.rejected ?? 0, factoryCount: c?.factoryCount ?? 0, factoryMs: c?.factoryMs ?? 0 };
        });
        return {
            backend: this.store.name,
            shared: this.store.shared,
            lists: this.store.lists,
            entries: stored.entries,
            bytes: stored.bytes,
            ...(this.store.limits ? { maxEntries: this.store.limits.maxEntries, maxBytes: this.store.limits.maxBytes } : {}),
            defaultTtl: this.defaultTtl,
            namespaces,
            announceFailures: this.announceFailures,
            ...(this.local ? { stores: await this.storesStats() } : {}),
        };
    }

    /** The keys of a namespace (all when omitted), sorted, filtered by text, paged; empty when the store cannot list. */
    async keys(namespace: string | undefined, q: string, page: number, size: number): Promise<{ items: CliCacheKeyInfo[]; total: number }> {
        if (!this.store.lists) return { items: [], total: 0 };
        if (namespace === 'default') {
            // Keys without a `:`: the store filters by prefix only, so read them all and cut here
            const all = await this.guard(() => this.store.keys('', q, 1, Number.MAX_SAFE_INTEGER), { items: [], total: 0 });
            const own = all.items.filter((k) => !k.key.includes(':'));
            const from = Math.max(0, (page - 1) * size);
            return { items: own.slice(from, from + size), total: own.length };
        }
        return this.guard(() => this.store.keys(namespace ? `${namespace}:` : '', q, page, size), { items: [], total: 0 });
    }

    /** One entry with its value text; undefined when not there. */
    async entry(key: string): Promise<{ key: string; bytes: number; expiresAt: string; tags: string[]; value: string } | undefined> {
        CliCache.check(key);
        const stored = await this.read(key);
        if (!stored || this.now() >= stored.staleUntil) return undefined;
        return { key, bytes: Buffer.byteLength(stored.value), expiresAt: new Date(stored.expiresAt).toISOString(), tags: stored.tags, value: stored.value };
    }

    /** Deletes a namespace; answers how many entries went. */
    async clearNamespace(namespace: string): Promise<number> {
        if (namespace === 'default') {
            let n = 0;
            for (const k of (await this.keys('default', '', 1, Number.MAX_SAFE_INTEGER)).items) if (await this.delete(k.key)) n++;
            return n;
        }
        return this.deleteByPrefix(`${namespace}:`);
    }

    async clearAll(): Promise<number> {
        return this.deleteByPrefix('');
    }

    async start(host: { instanceId: string; bus: ICliEventBus; transportShared?: () => boolean }): Promise<void> {
        this.attachBus(host.bus);
        this.origin = host.instanceId;
        this.announcing = !this.store.shared && host.transportShared?.() === true;
        if (this.announcing) {
            this.offAnnounce = host.bus.subscribe(CACHE_INVALIDATED_EVENT, (event) => this.applyAnnounced(event.data), { title: 'Drops the entries another copy deleted' });
        }
        await this.store.start?.(host);
        await this.local?.store.start?.(host);
    }

    async stop(): Promise<void> {
        this.recovery.stop();
        this.offAnnounce?.();
        this.offAnnounce = undefined;
        this.announcing = false;
        await this.local?.stop();
        for (const sub of this.subscriptions) {
            sub.off?.();
            sub.off = undefined;
        }
        await this.store.stop?.();
    }
}

/** A namespace of the cache: its keys, prefixes and tags carry `name:` in front. */
class CliCacheView implements ICliCache {
    constructor(
        private readonly root: CliCache,
        private readonly prefix: string,
        private readonly owner?: string,
    ) {}

    get<T = unknown>(key: string): Promise<T | undefined> {
        return this.root.get<T>(this.prefix + key);
    }

    set(key: string, value: unknown, options?: CliCacheOptions): Promise<void> {
        return this.root.set(this.prefix + key, value, this.options(options));
    }

    delete(key: string): Promise<boolean> {
        return this.root.delete(this.prefix + key);
    }

    getOrCreate<T>(key: string, factory: () => Promise<T>, options?: CliCacheOptions): Promise<T> {
        return this.root.getOrCreate(this.prefix + key, factory, this.options(options));
    }

    deleteByTag(tag: string): Promise<number> {
        return this.root.deleteByTag(this.prefix + tag);
    }

    deleteByPrefix(prefix: string): Promise<number> {
        return this.root.deleteByPrefix(this.prefix + prefix);
    }

    /** Declares this whole view's namespace private: the Cache page, `GET /cache/entry` and the `cache` command show its keys, sizes and tags, never its values. */
    declarePrivate(): void {
        this.root.declarePrivate(this.prefix);
    }

    namespace(name: string, options?: { private?: boolean }): ICliCache {
        if (options?.private) this.root.declarePrivate(`${this.prefix}${name}:`);
        return new CliCacheView(this.root, `${this.prefix}${name}:`);
    }

    invalidateOn(pattern: string, tags: (event: CliEvent) => string[], options?: { title?: string }): () => void {
        return this.root.invalidateTagsOn(pattern, tags, this.prefix, options?.title);
    }

    invalidatePrefixOn(pattern: string, prefixes: (event: CliEvent) => string[], options?: { title?: string }): () => void {
        return this.root.invalidatePrefixesOn(pattern, prefixes, this.prefix, options?.title);
    }

    get local(): ICliCache {
        return new CliCacheView(this.root.local, this.prefix, this.owner);
    }

    registerLocal(registration: CliLocalCacheRegistration): () => void {
        return this.root.registerLocal(registration, this.owner);
    }

    private options(options?: CliCacheOptions): CliCacheOptions | undefined {
        if (!options?.tags && !options?.tagsFrom) return options;
        const from = options.tagsFrom;
        return { ...options, ...(options.tags ? { tags: options.tags.map((t) => this.prefix + t) } : {}), ...(from ? { tagsFrom: (v: unknown) => from(v).map((t) => this.prefix + t) } : {}) };
    }
}


/**
 * The cache as the plugin service `cache` shows it to plugins: the shared cache, and its `local`, without the server's own namespaces (`users`, `http`). A plugin keeps its
 * own entries in the namespace it was given (`context.cache`); this is for what plugins share (contract 23).
 */
export class CliCachePluginService implements ICliCache {
    constructor(private readonly target: ICliCache) {}

    private static check(key: string): void {
        const namespace = cacheNamespaceOf(key);
        if (namespace in RESERVED_NAMESPACES) throw new Error(`the cache namespace ${namespace} is reserved for the server`);
    }

    get<T = unknown>(key: string): Promise<T | undefined> {
        CliCachePluginService.check(key);
        return this.target.get<T>(key);
    }

    set(key: string, value: unknown, options?: CliCacheOptions): Promise<void> {
        CliCachePluginService.check(key);
        return this.target.set(key, value, options);
    }

    delete(key: string): Promise<boolean> {
        CliCachePluginService.check(key);
        return this.target.delete(key);
    }

    getOrCreate<T>(key: string, factory: () => Promise<T>, options?: CliCacheOptions): Promise<T> {
        CliCachePluginService.check(key);
        return this.target.getOrCreate(key, factory, options);
    }

    deleteByTag(tag: string): Promise<number> {
        CliCachePluginService.check(tag);
        return this.target.deleteByTag(tag);
    }

    deleteByPrefix(prefix: string): Promise<number> {
        CliCachePluginService.check(prefix.includes(':') ? prefix : `${prefix}:`);
        return this.target.deleteByPrefix(prefix);
    }

    namespace(name: string, options?: { private?: boolean }): ICliCache {
        if (name in RESERVED_NAMESPACES) throw new Error(`the cache namespace ${name} is reserved for the server`);
        return this.target.namespace(name, options);
    }

    invalidateOn(pattern: string, tags: (event: CliEvent) => string[], options?: { title?: string }): () => void {
        return this.target.invalidateOn(pattern, tags, options);
    }

    invalidatePrefixOn(pattern: string, prefixes: (event: CliEvent) => string[], options?: { title?: string }): () => void {
        return this.target.invalidatePrefixOn(pattern, prefixes, options);
    }

    get local(): ICliCache {
        return new CliCachePluginService(this.target.local);
    }

    registerLocal(registration: CliLocalCacheRegistration): () => void {
        return this.target.registerLocal(registration);
    }
}
