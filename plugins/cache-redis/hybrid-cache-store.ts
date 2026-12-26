import { CACHE_INVALIDATED_EVENT, cacheInvalidationEvents, cacheInvalidationTargets, type CacheChange, type CliCacheKeyInfo, type CliCacheStored, type CliCacheStoreHost, type CliCacheStoreStats, type ICliCacheStore, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import type { RedisCacheStore } from './redis-cache-store';

/** Entries the memory in front holds at most. */
export const HYBRID_FRONT_ENTRIES = 2000;
/** Seconds an entry lives in the memory in front at most. */
export const HYBRID_FRONT_SECONDS = 30;
/** Waits between the retries of a delete Redis refused, in ms (the last one repeats). */
export const HYBRID_RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];

/**
 * Mode `hybrid` (contract 11.1 and 20.4): a memory store in front (2,000 entries, each at most 30 seconds there) and Redis behind. Reads try memory,
 * then Redis (filling memory, unless a delete happened while the read was in flight). A delete drops this copy's memory first, then Redis, then
 * announces: the event `cache:invalidated` `{ origin, keys?, tags?, prefixes? }` (internal, never in the history) tells every other copy to drop those
 * from its memory. Announced are deletes and writes that replaced an entry, never a new key, and never a delete that answers an event every copy
 * received. When Redis refuses a delete, the keys, tags or prefixes stay pending: reads of them miss, the delete is retried with backoff until it
 * succeeds, and the announcement goes out all the same. With the memory event transport other copies learn nothing and their memory is stale for
 * 30 seconds at most.
 */
/** How long another copy's failed Redis delete is treated as missing here (contract 25). */
const PENDING_REMOTE_MS = 60_000;

export class HybridCacheStore implements ICliCacheStore {
    readonly name = 'hybrid';
    readonly shared = true;
    readonly lists = true;
    /** Reads the memory in front answered / did not answer (the Console's `memory` store). */
    frontHits = 0;
    frontMisses = 0;
    /** This copy's memory level, for the API (`store=memory`). */
    get memory(): ICliCacheStore {
        return this.front;
    }
    evictionListener?: (key: string) => void;

    private bus?: ICliEventBus;
    private instanceId = '';
    private off?: () => void;
    /** Raised by every drop of this copy's memory: a read that started before cannot fill the memory after. */
    private drops = 0;
    /** Deletes in progress (memory dropped, Redis not yet answered): a read meanwhile does not fill the memory. */
    private deleting = 0;
    private readonly pending = { keys: new Set<string>(), tags: new Set<string>(), prefixes: new Set<string>() };
    /** Targets another copy's failed Redis delete announced (`pending: true`): missing here for 60 seconds, or until the follow-up announcement (contract 25). */
    private readonly remotePending = { keys: new Map<string, number>(), tags: new Map<string, number>(), prefixes: new Map<string, number>() };
    private retryTimer?: ReturnType<typeof setTimeout>;
    private attempts = 0;

    constructor(
        private readonly back: RedisCacheStore,
        private readonly front: ICliCacheStore,
        private readonly now: () => number = Date.now,
        private readonly retryMs: number[] = HYBRID_RETRY_MS,
    ) {}

    async start(host: CliCacheStoreHost): Promise<void> {
        this.bus = host.bus;
        this.instanceId = host.instanceId;
        await this.front.start?.(host);
        this.off = host.bus.subscribe(CACHE_INVALIDATED_EVENT, async (event) => {
            if (event.data.origin === this.instanceId) return;
            // The same reading of the event as the cache service's (`cacheInvalidationTargets`): keys, tags, and prefixes (`all` is the namespace's prefix)
            const { keys, tags, prefixes } = cacheInvalidationTargets(event.data);
            this.drops++;
            const pending = event.data.pending === true;
            const until = this.now() + PENDING_REMOTE_MS;
            const note = (map: Map<string, number>, target: string) => (pending ? map.set(target, until) : map.delete(target));
            for (const key of keys) {
                note(this.remotePending.keys, key);
                await this.front.delete(key);
            }
            for (const tag of tags) {
                note(this.remotePending.tags, tag);
                await this.front.deleteByTag(tag);
            }
            for (const prefix of prefixes) {
                note(this.remotePending.prefixes, prefix);
                await this.front.deleteByPrefix(prefix);
            }
            this.drops++;
        }, { source: 'cache-redis', title: 'Drops the entries another copy invalidated' });
    }

    /** Redis is the store that can be down: the memory in front always answers. */
    ping(): Promise<void> {
        return this.back.ping();
    }

    async stop(): Promise<void> {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.off?.();
        this.off = undefined;
        await this.front.stop?.();
        await this.back.stop();
    }

    private async announce(change: CacheChange): Promise<void> {
        for (const data of cacheInvalidationEvents(this.instanceId, change)) await this.bus?.publish(CACHE_INVALIDATED_EVENT, data);
    }

    private isPending(key: string, tags: string[] = []): boolean {
        if (this.pending.keys.has(key)) return true;
        if (tags.some((t) => this.pending.tags.has(t))) return true;
        for (const prefix of this.pending.prefixes) if (key.startsWith(prefix)) return true;
        // What another copy could not delete in Redis is missing here too, for a while
        const now = this.now();
        const live = (map: Map<string, number>, target: string): boolean => {
            const until = map.get(target);
            if (until === undefined) return false;
            if (until <= now) map.delete(target);
            return until > now;
        };
        if (live(this.remotePending.keys, key)) return true;
        if (tags.some((t) => live(this.remotePending.tags, t))) return true;
        for (const prefix of [...this.remotePending.prefixes.keys()]) if (key.startsWith(prefix) && live(this.remotePending.prefixes, prefix)) return true;
        return false;
    }

    private scheduleRetry(): void {
        if (this.retryTimer) return;
        const wait = this.retryMs[Math.min(this.attempts, this.retryMs.length - 1)];
        this.attempts++;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.retry();
        }, wait);
        this.retryTimer.unref?.();
    }

    private async retry(): Promise<void> {
        // A delete that went through is announced again without `pending`: the other copies read the target from Redis again
        for (const key of [...this.pending.keys]) if (await this.back.delete(key).then(() => true, () => false)) (this.pending.keys.delete(key), await this.announce({ keys: [key] }).catch(() => undefined));
        for (const tag of [...this.pending.tags]) if (await this.back.deleteByTag(tag).then(() => true, () => false)) (this.pending.tags.delete(tag), await this.announce({ tags: [tag] }).catch(() => undefined));
        for (const prefix of [...this.pending.prefixes]) if (await this.back.deleteByPrefix(prefix).then(() => true, () => false)) (this.pending.prefixes.delete(prefix), await this.announce({ prefixes: [prefix] }).catch(() => undefined));
        if (this.pending.keys.size + this.pending.tags.size + this.pending.prefixes.size > 0) this.scheduleRetry();
        else this.attempts = 0;
    }

    async get(key: string): Promise<CliCacheStored | undefined> {
        if (this.isPending(key)) return undefined;
        const near = await this.front.get(key);
        if (near) this.frontHits++;
        else this.frontMisses++;
        if (near) return near;
        const dropsBefore = this.drops;
        const stored = await this.back.get(key);
        if (!stored || this.isPending(key, stored.tags)) return undefined;
        // At most 30 seconds in memory, whatever the entry's own time; not at all when a delete happened while Redis was being read
        if (dropsBefore === this.drops && this.deleting === 0) await this.front.set(key, { ...stored, staleUntil: Math.min(stored.staleUntil, this.now() + HYBRID_FRONT_SECONDS * 1000) });
        return stored;
    }

    async set(key: string, entry: CliCacheStored): Promise<void> {
        const replaced = await this.back.write(key, entry);
        this.drops++;
        await this.front.delete(key);
        this.drops++;
        // A key already in Redis can be in other copies' memory: they drop it. A new key is in nobody's
        if (replaced) await this.announce({ keys: [key] });
    }

    /** Memory of this copy first, then Redis; a refusal keeps the target pending and retried. */
    private async drop<T>(local: () => Promise<unknown>, remote: () => Promise<T>, fallback: T, pend: () => void): Promise<T> {
        this.drops++;
        this.deleting++;
        await local();
        try {
            return await remote();
        } catch {
            pend();
            this.scheduleRetry();
            return fallback;
        } finally {
            // Raised again once Redis answered: a read that started while it was still deleting cannot refill the memory with the old value
            this.deleting--;
            this.drops++;
        }
    }

    async delete(key: string): Promise<boolean> {
        const existed = await this.drop(() => this.front.delete(key), () => this.back.delete(key), false, () => this.pending.keys.add(key));
        await this.announce({ keys: [key], ...(this.pending.keys.has(key) ? { pending: true } : {}) });
        return existed;
    }

    async deleteByTag(tag: string, quiet?: boolean): Promise<number> {
        const n = await this.drop(() => this.front.deleteByTag(tag), () => this.back.deleteByTag(tag), 0, () => this.pending.tags.add(tag));
        const pendingTag = this.pending.tags.has(tag);
        if (!quiet || pendingTag) await this.announce({ tags: [tag], ...(pendingTag ? { pending: true } : {}) });
        return n;
    }

    async deleteByPrefix(prefix: string, quiet?: boolean): Promise<number> {
        const n = await this.drop(() => this.front.deleteByPrefix(prefix), () => this.back.deleteByPrefix(prefix), 0, () => this.pending.prefixes.add(prefix));
        const pendingPrefix = this.pending.prefixes.has(prefix);
        if (!quiet || pendingPrefix) await this.announce({ prefixes: [prefix], ...(pendingPrefix ? { pending: true } : {}) });
        return n;
    }

    keys(prefix: string, q: string, page: number, size: number): Promise<{ items: CliCacheKeyInfo[]; total: number }> {
        return this.back.keys(prefix, q, page, size);
    }

    stats(): Promise<CliCacheStoreStats> {
        return this.back.stats();
    }

    lock(key: string, ms: number): Promise<(() => Promise<void>) | undefined> {
        return this.back.lock(key, ms);
    }
}
