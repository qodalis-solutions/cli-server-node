import { CACHE_INVALIDATED_EVENT, type CliCacheKeyInfo, type CliCacheStored, type CliCacheStoreHost, type CliCacheStoreStats, type ICliCacheStore, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import type { RedisCacheStore } from './redis-cache-store';

/** Entries the memory in front holds at most. */
export const HYBRID_FRONT_ENTRIES = 2000;
/** Seconds an entry lives in the memory in front at most. */
export const HYBRID_FRONT_SECONDS = 30;

/**
 * Mode `hybrid` (contract 11.1): a memory store in front (2,000 entries, each at most 30 seconds there) and Redis behind. Reads try memory,
 * then Redis (filling memory); every write and delete goes to Redis, drops the key from this copy's memory and publishes the broadcast
 * event `cache:invalidated` `{ origin, keys?, tags?, prefixes? }`, which every other copy applies to its memory. With the memory event
 * transport other copies learn nothing and their memory is stale for 30 seconds at most.
 */
export class HybridCacheStore implements ICliCacheStore {
    readonly name = 'hybrid';
    readonly shared = true;
    readonly lists = true;
    evictionListener?: (key: string) => void;

    private bus?: ICliEventBus;
    private instanceId = '';
    private off?: () => void;

    constructor(
        private readonly back: RedisCacheStore,
        private readonly front: ICliCacheStore,
        private readonly now: () => number = Date.now,
    ) {}

    async start(host: CliCacheStoreHost): Promise<void> {
        this.bus = host.bus;
        this.instanceId = host.instanceId;
        await this.front.start?.(host);
        this.off = host.bus.subscribe(CACHE_INVALIDATED_EVENT, async (event) => {
            if (event.data.origin === this.instanceId) return;
            const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
            for (const key of list(event.data.keys)) await this.front.delete(key);
            for (const tag of list(event.data.tags)) await this.front.deleteByTag(tag);
            for (const prefix of list(event.data.prefixes)) await this.front.deleteByPrefix(prefix);
        });
    }

    async stop(): Promise<void> {
        this.off?.();
        this.off = undefined;
        await this.front.stop?.();
        await this.back.stop();
    }

    private async announce(change: { keys?: string[]; tags?: string[]; prefixes?: string[] }): Promise<void> {
        await this.bus?.publish(CACHE_INVALIDATED_EVENT, { origin: this.instanceId, ...change });
    }

    async get(key: string): Promise<CliCacheStored | undefined> {
        const near = await this.front.get(key);
        if (near) return near;
        const stored = await this.back.get(key);
        if (stored) {
            // At most 30 seconds in memory, whatever the entry's own time
            await this.front.set(key, { ...stored, staleUntil: Math.min(stored.staleUntil, this.now() + HYBRID_FRONT_SECONDS * 1000) });
        }
        return stored;
    }

    async set(key: string, entry: CliCacheStored): Promise<void> {
        await this.back.set(key, entry);
        await this.front.delete(key);
        await this.announce({ keys: [key] });
    }

    async delete(key: string): Promise<boolean> {
        const existed = await this.back.delete(key);
        await this.front.delete(key);
        await this.announce({ keys: [key] });
        return existed;
    }

    async deleteByTag(tag: string): Promise<number> {
        const n = await this.back.deleteByTag(tag);
        await this.front.deleteByTag(tag);
        await this.announce({ tags: [tag] });
        return n;
    }

    async deleteByPrefix(prefix: string): Promise<number> {
        const n = await this.back.deleteByPrefix(prefix);
        await this.front.deleteByPrefix(prefix);
        await this.announce({ prefixes: [prefix] });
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
