import Redis from 'ioredis';
import { randomBytes } from 'crypto';
import { RedisFailFast } from './fail-fast';
import { cacheNamespaceOf, type CliCacheKeyInfo, type CliCacheStored, type CliCacheStoreStats, type ICliCacheStore } from '@qodalis/cli-server-abstractions';

export const DEFAULT_REDIS_CACHE_KEY_PREFIX = 'qcli:cache:';
/** Members a delete by tag removes per script run. */
const TAG_BATCH = 500;

/** The Redis commands the store uses: an ioredis client fits (`new Redis(...)`). */
export interface CliRedisCacheClient {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
    del(...keys: string[]): Promise<number>;
    eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
    scan(cursor: string, ...args: Array<string | number>): Promise<[string, string[]]>;
    pipeline(): { get(key: string): unknown; eval(script: string, numberOfKeys: number, ...args: Array<string | number>): unknown; exec(): Promise<Array<[Error | null, unknown]> | null> };
    ping(): Promise<unknown>;
    quit?(): Promise<unknown>;
    on?(event: 'error', listener: (err: Error) => void): unknown;
}

export interface RedisCacheStoreOptions {
    /** A connected client (ioredis), shared with the app; the store never closes it. */
    client?: CliRedisCacheClient;
    /** A Redis URL (`redis://[:password@]host:6379/0`, `rediss://` for TLS): the store creates its client and `stop()` ends it. */
    url?: string;
    /** Prepended to every key (default `qcli:cache:default:`; the plugin builds `qcli:cache:<deployment id>:`). */
    keyPrefix?: string;
    now?(): number;
}

/**
 * Entry: `<prefix><key>` holds the stored entry as JSON with `PX`. A tag is the sorted set `<prefix>~tag:<tag>` of keys scored by the time their entry
 * ends (given the longest expiry of its members). Every write removes the members whose time passed (`ZREMRANGEBYSCORE`); a delete by tag removes
 * members in batches of 500 and never runs one script over a whole set. The scripts keep entry and sets in step: a write removes the key from the
 * tags it no longer has, a delete from all of them. Everything the store itself keeps (sets, locks) starts with `~` after the prefix, which no cache
 * key may. Standalone Redis only: the scripts touch keys beyond their arguments (no Redis Cluster).
 */
const SET_SCRIPT = `
local old = redis.call('GET', KEYS[1])
local replaced = 0
if old then
    replaced = 1
    local ok, decoded = pcall(cjson.decode, old)
    if ok and type(decoded) == 'table' and decoded.tags then
        local keep = {}
        for i = 2, #KEYS do keep[KEYS[i]] = true end
        for _, tag in ipairs(decoded.tags) do
            local tagKey = ARGV[4] .. tag
            if not keep[tagKey] then redis.call('ZREM', tagKey, ARGV[3]) end
        end
    end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
for i = 2, #KEYS do
    redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', ARGV[5])
    redis.call('ZADD', KEYS[i], ARGV[6], ARGV[3])
    local ttl = redis.call('PTTL', KEYS[i])
    if ttl < tonumber(ARGV[2]) then redis.call('PEXPIRE', KEYS[i], ARGV[2]) end
end
return replaced
`;

const DELETE_SCRIPT = `
local old = redis.call('GET', KEYS[1])
if not old then return 0 end
local ok, decoded = pcall(cjson.decode, old)
if ok and type(decoded) == 'table' and decoded.tags then
    for _, tag in ipairs(decoded.tags) do redis.call('ZREM', ARGV[2] .. tag, ARGV[1]) end
end
return redis.call('DEL', KEYS[1])
`;

/** One batch of a delete by tag: returns { deleted, remaining }. */
const DELETE_BY_TAG_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[4])
local members = redis.call('ZRANGE', KEYS[1], 0, tonumber(ARGV[3]) - 1)
local deleted = 0
for _, member in ipairs(members) do
    local entryKey = ARGV[1] .. member
    local old = redis.call('GET', entryKey)
    if old then
        local ok, decoded = pcall(cjson.decode, old)
        if ok and type(decoded) == 'table' and decoded.tags then
            for _, tag in ipairs(decoded.tags) do redis.call('ZREM', ARGV[2] .. tag, member) end
        end
        deleted = deleted + redis.call('DEL', entryKey)
    end
    redis.call('ZREM', KEYS[1], member)
end
return { deleted, redis.call('ZCARD', KEYS[1]) }
`;

const UNLOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

const globEscape = (text: string) => text.replace(/[\\*?[\]]/g, '\\$&');

/** The cache store of mode `redis` (contract 11.1): every copy sharing the Redis sees the same entries. */
export class RedisCacheStore implements ICliCacheStore {
    readonly name: string = 'redis';
    readonly shared = true;
    readonly lists = true;
    evictionListener?: (key: string) => void;

    readonly client: CliRedisCacheClient;
    readonly keyPrefix: string;
    private readonly ownsClient: boolean;
    private readonly now: () => number;
    /** Contract 40: after a command was not answered, calls fail at once for a second. */
    private readonly gate: RedisFailFast;

    constructor(options: RedisCacheStoreOptions) {
        if (options.client) {
            this.client = options.client;
            this.ownsClient = false;
        } else if (options.url) {
            // Connects on the first command; errors surface on the commands, not as unhandled events
            const client = new Redis(options.url, { lazyConnect: true, connectTimeout: 2000, commandTimeout: 2000 });
            client.on('error', () => undefined);
            this.client = client as unknown as CliRedisCacheClient;
            this.ownsClient = true;
        } else {
            throw new Error('RedisCacheStore needs a client or a url');
        }
        this.keyPrefix = options.keyPrefix ?? `${DEFAULT_REDIS_CACHE_KEY_PREFIX}default:`;
        this.now = options.now ?? Date.now;
        this.gate = new RedisFailFast(this.now);
    }

    private entryKey(key: string): string {
        return this.keyPrefix + key;
    }

    private get tagPrefix(): string {
        return `${this.keyPrefix}~tag:`;
    }

    /** Contacts Redis (connecting when the client connects lazily); rejects when it does not answer (contract 38). */
    async ping(): Promise<void> {
        await this.gate.probe(() => this.client.ping());
    }

    async stop(): Promise<void> {
        if (this.ownsClient) await this.client.quit?.().catch(() => undefined);
    }

    /** Keys that start with `~` are the store's own (tag sets, locks): no operation touches them. */
    private static internal(key: string): boolean {
        return key.startsWith('~');
    }

    async get(key: string): Promise<CliCacheStored | undefined> {
        if (RedisCacheStore.internal(key)) return undefined;
        const text = await this.gate.run(() => this.client.get(this.entryKey(key)));
        if (text === null) return undefined;
        const stored = JSON.parse(text) as CliCacheStored;
        return this.now() >= stored.staleUntil ? undefined : stored;
    }

    async set(key: string, entry: CliCacheStored): Promise<void> {
        await this.write(key, entry);
    }

    /** Writes the entry; answers whether it replaced one (the two-level mode announces only those). */
    async write(key: string, entry: CliCacheStored): Promise<boolean> {
        if (RedisCacheStore.internal(key)) throw new Error('a cache key cannot start with ~ in the Redis store');
        const now = this.now();
        const px = Math.max(1, Math.ceil(entry.staleUntil - now));
        const tags = [...new Set(entry.tags)];
        const replaced = await this.gate.run(() => this.client.eval(SET_SCRIPT, 1 + tags.length, this.entryKey(key), ...tags.map((t) => this.tagPrefix + t), JSON.stringify(entry), px, key, this.tagPrefix, now, entry.staleUntil));
        return Number(replaced) === 1;
    }

    async delete(key: string): Promise<boolean> {
        if (RedisCacheStore.internal(key)) return false;
        const n = await this.gate.run(() => this.client.eval(DELETE_SCRIPT, 1, this.entryKey(key), key, this.tagPrefix));
        return Number(n) > 0;
    }

    async deleteByTag(tag: string, _quiet?: boolean): Promise<number> {
        if (RedisCacheStore.internal(tag)) return 0;
        let deleted = 0;
        for (;;) {
            const [done, remaining] = (await this.gate.run(() => this.client.eval(DELETE_BY_TAG_SCRIPT, 1, this.tagPrefix + tag, this.keyPrefix, this.tagPrefix, TAG_BATCH, this.now()))) as [number, number];
            deleted += Number(done);
            if (Number(remaining) === 0) return deleted;
        }
    }

    /** The cache keys under `prefix` (SCAN; internal keys left out), in pages as the server answers them. */
    private async *scanKeys(prefix: string): AsyncGenerator<string[]> {
        let cursor = '0';
        const match = `${globEscape(this.keyPrefix + prefix)}*`;
        const internal = `${this.keyPrefix}~`;
        do {
            const [next, batch] = await this.gate.run(() => this.client.scan(cursor, 'MATCH', match, 'COUNT', 500));
            cursor = next;
            const keys = [...new Set(batch)].filter((k) => !k.startsWith(internal)).map((k) => k.slice(this.keyPrefix.length));
            if (keys.length) yield keys;
        } while (cursor !== '0');
    }

    async deleteByPrefix(prefix: string, _quiet?: boolean): Promise<number> {
        if (RedisCacheStore.internal(prefix)) return 0;
        let deleted = 0;
        for await (const keys of this.scanKeys(prefix)) {
            const pipe = this.client.pipeline();
            for (const key of keys) pipe.eval(DELETE_SCRIPT, 1, this.entryKey(key), key, this.tagPrefix);
            const results = this.gate.results((await this.gate.run(() => pipe.exec())) ?? []);
            deleted += results.filter(([err, n]) => !err && Number(n) > 0).length;
        }
        if (prefix === '') {
            // Everything: also the tag sets left behind
            let cursor = '0';
            do {
                const [next, batch] = await this.gate.run(() => this.client.scan(cursor, 'MATCH', `${globEscape(this.tagPrefix)}*`, 'COUNT', 500));
                cursor = next;
                if (batch.length) await this.gate.run(() => this.client.del(...batch));
            } while (cursor !== '0');
        }
        return deleted;
    }

    /** Every entry under `prefix` with its size, expiry and tags (one GET each, in batches). */
    private async entries(prefix: string): Promise<Array<{ key: string; stored: CliCacheStored }>> {
        const out: Array<{ key: string; stored: CliCacheStored }> = [];
        const now = this.now();
        for await (const keys of this.scanKeys(prefix)) {
            const pipe = this.client.pipeline();
            for (const key of keys) pipe.get(this.entryKey(key));
            const results = this.gate.results((await this.gate.run(() => pipe.exec())) ?? []);
            results.forEach(([err, text], i) => {
                if (err || typeof text !== 'string') return;
                const stored = JSON.parse(text) as CliCacheStored;
                if (now < stored.staleUntil) out.push({ key: keys[i], stored });
            });
        }
        return out;
    }

    async keys(prefix: string, q: string, page: number, size: number): Promise<{ items: CliCacheKeyInfo[]; total: number }> {
        if (RedisCacheStore.internal(prefix)) return { items: [], total: 0 };
        const needle = q.toLowerCase();
        const matching = (await this.entries(prefix))
            .filter((e) => !needle || e.key.toLowerCase().includes(needle))
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const from = Math.max(0, (page - 1) * size);
        return {
            total: matching.length,
            items: matching.slice(from, from + size).map((e) => ({ key: e.key, bytes: Buffer.byteLength(e.stored.value), expiresAt: new Date(e.stored.expiresAt).toISOString(), tags: [...e.stored.tags] })),
        };
    }

    async stats(): Promise<CliCacheStoreStats> {
        const byNamespace = new Map<string, { entries: number; bytes: number }>();
        let entries = 0;
        let bytes = 0;
        for (const e of await this.entries('')) {
            const size = Buffer.byteLength(e.stored.value);
            entries++;
            bytes += size;
            const ns = cacheNamespaceOf(e.key);
            const row = byNamespace.get(ns) ?? { entries: 0, bytes: 0 };
            row.entries++;
            row.bytes += size;
            byNamespace.set(ns, row);
        }
        return { entries, bytes, namespaces: [...byNamespace].map(([name, v]) => ({ name, ...v })).sort((a, b) => (a.name < b.name ? -1 : 1)) };
    }

    /** `SET NX PX`, released by compare-and-delete; undefined when another holder has it. */
    async lock(key: string, ms: number): Promise<(() => Promise<void>) | undefined> {
        if (RedisCacheStore.internal(key)) return undefined;
        const lockKey = `${this.keyPrefix}~lock:${key}`;
        const token = randomBytes(16).toString('hex');
        const got = await this.gate.run(() => this.client.set(lockKey, token, 'PX', Math.max(1, Math.floor(ms)), 'NX'));
        if (got !== 'OK') return undefined;
        return async () => {
            await this.gate.run(() => this.client.eval(UNLOCK_SCRIPT, 1, lockKey, token));
        };
    }
}
