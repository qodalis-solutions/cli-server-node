import { createHash } from 'crypto';
import type { ICliCache } from '@qodalis/cli-server-abstractions';

/** Seconds the Plugin store's lists and details are kept. */
export const STORE_LIST_CACHE_SECONDS = 300;

/**
 * The Plugin store's answers (the lists and details the Console's Store tab and `admin` commands read) in the server's cache,
 * under `admin:marketplace:<kind>:<key>`, tag `admin:marketplace`, for 300 seconds. What an install or update decides from is read
 * directly, never from here. The Console's Refresh sends `refresh=1`, which deletes the tag first. Without a cache (a standalone
 * plugin) every call asks the store.
 */
export class StoreListCache {
    cache?: ICliCache;

    constructor(private readonly kind: 'console' | 'server') {}

    private key(key: string): string {
        // Names and queries are caller data: only their hash is in the key
        return `marketplace:${this.kind}:${createHash('sha256').update(key).digest('base64url').slice(0, 32)}`;
    }

    async read<T>(key: string, load: () => Promise<T>): Promise<T> {
        const cache = this.cache;
        if (!cache) return load();
        // An answer of the store can be `undefined` (404 on a detail): kept as an object
        const kept = await cache.getOrCreate<{ value: T }>(this.key(key), async () => ({ value: await load() }), { ttl: STORE_LIST_CACHE_SECONDS, tags: ['marketplace'] });
        return kept.value;
    }

    /** Forgets every kept answer of both lists (the tag is shared by the console and server plugin stores). */
    async refresh(): Promise<void> {
        await this.cache?.deleteByTag('marketplace');
    }
}
