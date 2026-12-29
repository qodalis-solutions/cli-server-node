import Redis from 'ioredis';
import {
    QdConfigConflictError,
    renameRemovedPermissions,
    QdConfigStoreUnavailableError,
    applyQdConfigChanges,
    cloneQdConfigValue,
    type QdConfigSource,
    type QdConfigStoreDescription,
    type QdConfigStoredSection,
    type QdConfigValue,
    type IQdConfigStore,
} from '@qodalis/server-abstractions';
import { RedisFailFast, RedisUnavailableError, redisNotReached } from './fail-fast';

/** The key prefix when none is given: `qd:config:<provider>:<section>`. */
export const DEFAULT_REDIS_CONFIG_KEY_PREFIX = 'qd:config:';
/** The 3.0.0 key prefix (`qcli:config:`): sections found under it are copied to the new prefix. Allowed by scripts/check-names.allow. */
const OLD_KEY_PREFIX = 'qcli:config:';
/** How long a command waits for Redis before it fails, in ms. */
export const DEFAULT_REDIS_COMMAND_TIMEOUT_MS = 2000;

/**
 * The atomic write: sets the section's values and the next version only when the stored version
 * is still the one the change was computed from (`ARGV[1]`); answers `{1, newVersion}`, or
 * `{0, currentVersion}` when another write came first. `ARGV[2]` the values as JSON, `ARGV[3]`
 * the time (ISO 8601), `ARGV[4]` the TTL in seconds (0: none).
 */
export const REDIS_CONFIG_WRITE_SCRIPT = `
local current = tonumber(redis.call('HGET', KEYS[1], 'version') or '0') or 0
if current ~= tonumber(ARGV[1]) then
    return {0, current}
end
local nextVersion = current + 1
redis.call('HSET', KEYS[1], 'version', nextVersion, 'values', ARGV[2], 'updatedAt', ARGV[3])
local ttl = tonumber(ARGV[4]) or 0
if ttl > 0 then
    redis.call('EXPIRE', KEYS[1], ttl)
end
return {1, nextVersion}
`;

/** The versions of the keys in `KEYS`, in order (`0` for a key without one): one round trip, no values. */
export const REDIS_CONFIG_VERSIONS_SCRIPT = `
local out = {}
for i, key in ipairs(KEYS) do
    out[i] = tonumber(redis.call('HGET', key, 'version') or '0') or 0
end
return out
`;

/** The Redis commands the store uses: an ioredis client fits (`new Redis(...)`). */
export interface QdRedisConfigClient {
    hgetall(key: string): Promise<Record<string, string>>;
    eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
    ping?(): Promise<unknown>;
    quit?(): Promise<unknown>;
    on?(event: 'error', listener: (err: Error) => void): unknown;
    /** Where it connects (ioredis' parsed options): shown by `describe()`, never the password. */
    readonly options?: { host?: string; port?: number; db?: number; path?: string };
}

/** Options of {@link QdRedisConfigStore}: a `client` or a `url`. */
export interface QdRedisConfigStoreOptions {
    /** A connected client (ioredis), shared with the app; the store never closes it. */
    client?: QdRedisConfigClient;
    /** A Redis URL (`redis://[:password@]host:6379/0`, `rediss://` for TLS): the store creates its client and `close()` ends it. */
    url?: string;
    /** Prepended to every key (default `qd:config:`): `qd:config:<provider>:<section>`. */
    keyPrefix?: string;
    /** Expire a section this many seconds after its last change (default none: kept until deleted). */
    ttlSeconds?: number;
    /** How often a write without an expected version is retried when another write came first (default 10). */
    maxRetries?: number;
    /** How long a command of the client the store creates from `url` may wait for Redis, in ms (default 2000); a Redis that hangs fails the call instead of holding it. */
    commandTimeoutMs?: number;
}

/**
 * Keeps writable config settings in Redis (source `database`): one hash per provider section
 * (`qd:config:<provider>:<section>`) with the fields `values` (JSON), `version` and
 * `updatedAt`. A write reads the section, applies the changes and stores them with a Lua script
 * that checks the version first, so servers sharing the Redis never lose a change: a stale
 * expected version is refused ({@link QdConfigConflictError}), a write without one is retried.
 *
 * Use it for every provider, or for some only, next to other stores:
 *
 * ```ts
 * const redisStore = new QdRedisConfigStore({ url: process.env.REDIS_URL });
 * createQdServer({ config: { store: new JsonFileConfigStore('config.json'), stores: { jobs: redisStore } } });
 * ```
 */
export class QdRedisConfigStore implements IQdConfigStore {
    readonly source: QdConfigSource = 'database';
    readonly client: QdRedisConfigClient;
    readonly keyPrefix: string;
    private readonly ttlSeconds: number;
    private readonly maxRetries: number;
    private readonly ownsClient: boolean;
    readonly commandTimeoutMs: number;
    /** Contract 40: after a command was not answered, calls fail at once for a second. */
    private readonly gate = new RedisFailFast();

    constructor(options: QdRedisConfigStoreOptions) {
        const timeout = options.commandTimeoutMs;
        if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1)) throw new Error('commandTimeoutMs must be a whole number of milliseconds');
        this.commandTimeoutMs = timeout ?? DEFAULT_REDIS_COMMAND_TIMEOUT_MS;
        if (options.client) {
            this.client = options.client;
            this.ownsClient = false;
        } else if (options.url) {
            // Connects on the first command; errors surface on the commands, not as unhandled events. A command that gets no answer
            // (a Redis that hangs) fails after the timeout, as the cache store's do
            const client = new Redis(options.url, { lazyConnect: true, connectTimeout: this.commandTimeoutMs, commandTimeout: this.commandTimeoutMs });
            client.on('error', () => undefined);
            this.client = client as unknown as QdRedisConfigClient;
            this.ownsClient = true;
        } else {
            throw new Error('QdRedisConfigStore needs a client or a url');
        }
        this.keyPrefix = options.keyPrefix ?? DEFAULT_REDIS_CONFIG_KEY_PREFIX;
        const ttl = options.ttlSeconds;
        if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 0)) throw new Error('ttlSeconds must be a whole number of seconds');
        this.ttlSeconds = ttl ?? 0;
        this.maxRetries = Math.max(0, options.maxRetries ?? 10);
    }

    /** `cache:6379/0, prefix qd:config`: host, port, database and key prefix; never the password or user. */
    describe(): QdConfigStoreDescription {
        const o = this.client.options ?? {};
        const where = o.path ? o.path : `${o.host ?? 'localhost'}:${o.port ?? 6379}`;
        const prefix = this.keyPrefix.replace(/:+$/, '');
        return {
            kind: 'redis',
            title: 'Redis',
            detail: `${where}/${o.db ?? 0}${prefix ? `, prefix ${prefix}` : ''}`,
            persistent: true,
        };
    }

    /**
     * One command through the fail-fast gate. A Redis that cannot be reached (no answer in time, refused, or the window of the last failure still open)
     * is a {@link QdConfigStoreUnavailableError}: the API answers 503 `store_unavailable`, not a server error (contract 40).
     */
    private async call<T>(command: () => Promise<T>): Promise<T> {
        try {
            return await this.gate.run(command);
        } catch (err) {
            if (!redisNotReached(err)) throw err;
            const reason = err instanceof RedisUnavailableError ? err.reason : ((err as Error)?.message ?? String(err));
            throw new QdConfigStoreUnavailableError(`the settings store (Redis) cannot be reached: ${reason}`);
        }
    }

    /** The section's key: `<prefix><provider>:<section>`. */
    keyOf(provider: string, section: string): string {
        return `${this.keyPrefix}${provider}:${section}`;
    }

    async read(provider: string, section: string): Promise<QdConfigStoredSection> {
        const current = parseHash(await this.call(() => this.client.hgetall(this.keyOf(provider, section))));
        if (current.version !== 0 || this.keyPrefix !== DEFAULT_REDIS_CONFIG_KEY_PREFIX) return { ...current, values: renameRemovedPermissions(current.values) };
        return this.copyFromOldKey(provider, section, current);
    }

    /**
     * Upgrade from 3.0.0, whose keys were `qcli:config:<provider>:<section>`: a section with nothing under the new key
     * is copied from the old one the first time it is read (the old key is left to expire or be deleted by hand).
     */
    private async copyFromOldKey(provider: string, section: string, current: QdConfigStoredSection): Promise<QdConfigStoredSection> {
        const old = parseHash(await this.call(() => this.client.hgetall(`${OLD_KEY_PREFIX}${provider}:${section}`)));
        old.values = renameRemovedPermissions(old.values);
        if (old.version === 0 && Object.keys(old.values).length === 0) return current;
        const key = this.keyOf(provider, section);
        await this.call(() => this.client.eval(REDIS_CONFIG_WRITE_SCRIPT, 1, key, 0, JSON.stringify(old.values), new Date().toISOString(), this.ttlSeconds));
        const copied = parseHash(await this.call(() => this.client.hgetall(key)));
        return { ...copied, values: renameRemovedPermissions(copied.values) };
    }

    async versions(sections: ReadonlyArray<{ provider: string; section: string }>): Promise<number[]> {
        if (sections.length === 0) return [];
        const reply = await this.call(() => this.client.eval(REDIS_CONFIG_VERSIONS_SCRIPT, sections.length, ...sections.map((s) => this.keyOf(s.provider, s.section))));
        return Array.isArray(reply) ? reply.map((v) => Number(v) || 0) : sections.map(() => 0);
    }

    async write(
        provider: string,
        section: string,
        changes: Record<string, QdConfigValue | null>,
        expectedVersion?: number,
    ): Promise<QdConfigStoredSection> {
        const key = this.keyOf(provider, section);
        for (let attempt = 0; ; attempt++) {
            const current = await this.read(provider, section);
            if (expectedVersion !== undefined && expectedVersion !== current.version) {
                throw new QdConfigConflictError(String(current.version));
            }
            const values = applyQdConfigChanges(current.values, changes);
            const reply = await this.call(() =>
                this.client.eval(REDIS_CONFIG_WRITE_SCRIPT, 1, key, current.version, JSON.stringify(values), new Date().toISOString(), this.ttlSeconds),
            );
            const [ok, version] = Array.isArray(reply) ? reply.map(Number) : [NaN, NaN];
            if (ok === 1) return { values: cloneQdConfigValue(values) as Record<string, QdConfigValue>, version };
            if (ok !== 0 || !Number.isFinite(version)) throw new Error(`unexpected reply from Redis: ${JSON.stringify(reply)}`);
            // Another write came first
            if (expectedVersion !== undefined) throw new QdConfigConflictError(String(version));
            if (attempt >= this.maxRetries) throw new Error(`config section ${provider}.${section}: too many concurrent writes`);
        }
    }

    /** Contacts Redis (always, whatever the fail-fast window); rejects when it does not answer. */
    async ping(): Promise<void> {
        await this.gate.probe(async () => (this.client.ping ? this.client.ping() : this.client.hgetall(`${this.keyPrefix}~ping`)));
    }

    /** Ends the client the store created from `url`; a client given to it is left open. */
    async close(): Promise<void> {
        if (this.ownsClient) await this.client.quit?.();
    }
}

/** A section from its hash: `{ values: {}, version: 0 }` when missing; unreadable values read as empty. */
function parseHash(hash: Record<string, string> | null | undefined): QdConfigStoredSection {
    if (!hash || Object.keys(hash).length === 0) return { values: {}, version: 0 };
    let values: Record<string, QdConfigValue> = {};
    try {
        const parsed = JSON.parse(hash.values ?? '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) values = parsed as Record<string, QdConfigValue>;
    } catch {
        values = {};
    }
    const version = Number(hash.version);
    return { values, version: Number.isInteger(version) && version >= 0 ? version : 0 };
}
