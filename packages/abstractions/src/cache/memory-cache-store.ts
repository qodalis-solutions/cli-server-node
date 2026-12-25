import { cacheNamespaceOf, type CliCacheKeyInfo, type CliCacheStored, type CliCacheStoreStats, type ICliCacheStore } from './cli-cache';

export interface MemoryCacheStoreOptions {
    maxEntries?: number;
    maxBytes?: number;
    now?(): number;
    /** The sweep of expired entries (default 30 s). */
    sweepMs?: number;
}

interface Item {
    stored: CliCacheStored;
    bytes: number;
}

/**
 * The default store (contract 11.1): least recently used first out, bounded by entries and by bytes of values; expired entries are removed
 * on read and by a sweep; a tag index.
 */
export class MemoryCacheStore implements ICliCacheStore {
    readonly name = 'memory';
    readonly shared = false;
    readonly lists = true;
    readonly limits: { maxEntries: number; maxBytes: number };
    evictionListener?: (key: string) => void;

    private readonly items = new Map<string, Item>();
    private readonly tags = new Map<string, Set<string>>();
    private bytes = 0;
    /** Entries and bytes per namespace: none holds more than half of the store (contract 20.2). */
    private readonly shares = new Map<string, { entries: number; bytes: number }>();
    private timer?: ReturnType<typeof setInterval>;
    private readonly now: () => number;

    constructor(private readonly options: MemoryCacheStoreOptions = {}) {
        this.limits = { maxEntries: options.maxEntries ?? 10_000, maxBytes: options.maxBytes ?? 67_108_864 };
        this.now = options.now ?? Date.now;
    }

    async start(): Promise<void> {
        if (this.timer) return;
        this.timer = setInterval(() => this.sweep(), this.options.sweepMs ?? 30_000);
        this.timer.unref?.();
    }

    async stop(): Promise<void> {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    /** Removes the entries whose time is up; answers how many. */
    sweep(): number {
        const now = this.now();
        let removed = 0;
        for (const [key, item] of this.items) {
            if (now >= item.stored.staleUntil) {
                this.remove(key);
                removed++;
            }
        }
        return removed;
    }

    private remove(key: string): boolean {
        const item = this.items.get(key);
        if (!item) return false;
        this.items.delete(key);
        this.bytes -= item.bytes;
        const share = this.shares.get(cacheNamespaceOf(key));
        if (share) {
            share.entries--;
            share.bytes -= item.bytes;
            if (share.entries <= 0) this.shares.delete(cacheNamespaceOf(key));
        }
        for (const tag of item.stored.tags) {
            const members = this.tags.get(tag);
            if (members) {
                members.delete(key);
                if (members.size === 0) this.tags.delete(tag);
            }
        }
        return true;
    }

    async get(key: string): Promise<CliCacheStored | undefined> {
        const item = this.items.get(key);
        if (!item) return undefined;
        if (this.now() >= item.stored.staleUntil) {
            this.remove(key);
            return undefined;
        }
        // most recently used goes last
        this.items.delete(key);
        this.items.set(key, item);
        return item.stored;
    }

    async set(key: string, entry: CliCacheStored): Promise<void> {
        this.remove(key);
        const bytes = Buffer.byteLength(entry.value);
        if (bytes > this.limits.maxBytes) return;
        this.items.set(key, { stored: entry, bytes });
        this.bytes += bytes;
        const ns = cacheNamespaceOf(key);
        const share = this.shares.get(ns) ?? { entries: 0, bytes: 0 };
        share.entries++;
        share.bytes += bytes;
        this.shares.set(ns, share);
        // A namespace over half of the store evicts its own least recently used entries first
        const halfEntries = Math.max(1, Math.floor(this.limits.maxEntries / 2));
        const halfBytes = Math.max(1, Math.floor(this.limits.maxBytes / 2));
        if (share.entries > halfEntries || share.bytes > halfBytes) {
            for (const other of [...this.items.keys()]) {
                if (share.entries <= halfEntries && share.bytes <= halfBytes) break;
                if (other === key || cacheNamespaceOf(other) !== ns) continue;
                this.remove(other);
                this.evictionListener?.(other);
            }
        }
        for (const tag of entry.tags) {
            let members = this.tags.get(tag);
            if (!members) this.tags.set(tag, (members = new Set()));
            members.add(key);
        }
        while (this.items.size > this.limits.maxEntries || this.bytes > this.limits.maxBytes) {
            const oldest = this.items.keys().next().value as string | undefined;
            if (oldest === undefined || oldest === key) break;
            this.remove(oldest);
            this.evictionListener?.(oldest);
        }
    }

    async delete(key: string): Promise<boolean> {
        return this.remove(key);
    }

    async deleteByTag(tag: string): Promise<number> {
        let n = 0;
        for (const key of [...(this.tags.get(tag) ?? [])]) if (this.remove(key)) n++;
        return n;
    }

    async deleteByPrefix(prefix: string): Promise<number> {
        let n = 0;
        for (const key of [...this.items.keys()]) if (key.startsWith(prefix) && this.remove(key)) n++;
        return n;
    }

    async keys(prefix: string, q: string, page: number, size: number): Promise<{ items: CliCacheKeyInfo[]; total: number }> {
        const now = this.now();
        const needle = q.toLowerCase();
        const matching = [...this.items.entries()]
            .filter(([key, item]) => key.startsWith(prefix) && now < item.stored.staleUntil && (!needle || key.toLowerCase().includes(needle)))
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        const from = Math.max(0, (page - 1) * size);
        return {
            total: matching.length,
            items: matching.slice(from, from + size).map(([key, item]) => ({ key, bytes: item.bytes, expiresAt: new Date(item.stored.expiresAt).toISOString(), tags: [...item.stored.tags] })),
        };
    }

    async stats(): Promise<CliCacheStoreStats> {
        const byNamespace = new Map<string, { entries: number; bytes: number }>();
        for (const [key, item] of this.items) {
            const ns = cacheNamespaceOf(key);
            const row = byNamespace.get(ns) ?? { entries: 0, bytes: 0 };
            row.entries++;
            row.bytes += item.bytes;
            byNamespace.set(ns, row);
        }
        return { entries: this.items.size, bytes: this.bytes, namespaces: [...byNamespace].map(([name, v]) => ({ name, ...v })).sort((a, b) => (a.name < b.name ? -1 : 1)) };
    }
}
