import { createHash } from 'crypto';
import { CliRefreshGate, type ICliCache } from '@qodalis/cli-server-abstractions';

/** Seconds the Plugin store's lists and details are kept. */
export const STORE_LIST_CACHE_SECONDS = 300;

/**
 * The Plugin store's answers (the lists and details the Console's Store tab and `admin` commands read) in the server's cache,
 * under `admin:marketplace:<kind>:<key>`, tag `admin:marketplace`, for 300 seconds. What an install or update decides from is read
 * directly, never from here. The Console's Refresh sends `refresh=1`, which forgets the list (or the detail) first, at most once every 10 seconds
 * for each: in between the kept answer is served (contract 20.3). Without a cache (a standalone
 * plugin) every call asks the store.
 */
export class StoreListCache {
    cache?: ICliCache;
    private readonly gate = new CliRefreshGate();

    constructor(private readonly kind: 'console' | 'server') {}

    private key(key: string): string {
        // Names and queries are caller data: only their hash is in the key
        const colon = key.indexOf(':');
        return `marketplace:${this.kind}:${key.slice(0, colon)}:${createHash('sha256').update(key.slice(colon + 1)).digest('base64url').slice(0, 32)}`;
    }

    async read<T>(key: string, load: () => Promise<T>): Promise<T> {
        const cache = this.cache;
        if (!cache) return load();
        // An answer of the store can be `undefined` (404 on a detail): kept as an object
        const kept = await cache.getOrCreate<{ value: T }>(this.key(key), async () => ({ value: await load() }), { ttl: STORE_LIST_CACHE_SECONDS, tags: ['marketplace'] });
        return kept.value;
    }

    /**
     * `refresh=1`: forgets every kept list (`'search'`) or one kept detail (`'details:<name>'`), unless that entry was refreshed in the last 10 seconds.
     * Answers whether it did.
     */
    async refresh(entry: string): Promise<boolean> {
        if (!this.cache || !this.gate.allow(`${this.kind}:${entry}`)) return false;
        if (entry === 'search') await this.cache.deleteByPrefix(`marketplace:${this.kind}:search:`);
        else await this.cache.delete(this.key(entry));
        return true;
    }
}
