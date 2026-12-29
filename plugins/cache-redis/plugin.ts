/**
 * The entry point of the cache-redis plugin (`qodalis.entry`, `builder.addPlugin`): the server's cache is kept in Redis, so every copy of
 * the server sees the same entries (mode `redis`), or in Redis with a small memory in front of it that the other copies empty through the
 * event `cache:invalidated` (mode `hybrid`, the default). The Redis is a connection of kind `redis`: the one the setting `connection` names, else
 * the environment variable `QCLI_CACHE_REDIS_URL`, else the default Redis connection; without any the plugin is `needs-configuration` and the
 * cache stays in memory. A host that loads it before the connections service exists keeps the old setting `url`.
 * `QCLI_CACHE_BACKEND=redis|hybrid` (or `cache: { backend }`) makes the server fail the start without the plugin and sets the mode.
 */
import { Router } from 'express';
import Redis from 'ioredis';
import {
    MemoryCacheStore,
    addConfigHints,
    connectionTarget,
    describeConnectionError,
    preflightConnection,
    type CliConfigSettingDefinition,
    type CliConnectionTester,
    type CliEventDeclaration,
    type CliPluginContext,
    type CliPluginEntryInfo,
    type CliPluginEntryResult,
    type CliResolvedConnection,
} from '@qodalis/cli-server-abstractions';
import { HYBRID_FRONT_ENTRIES, HybridCacheStore } from './hybrid-cache-store';
import { DEFAULT_REDIS_CACHE_KEY_PREFIX, RedisCacheStore, type CliRedisCacheClient } from './redis-cache-store';

export const plugin: CliPluginEntryInfo = { id: 'cache-redis', package: '@qodalis/cli-server-plugin-cache-redis', title: 'Cache on Redis', icon: '🗄️' };

export const order = 40;

export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'connection',
        label: 'Redis',
        description: 'The Redis connection (kind redis). Empty: the environment variable QCLI_CACHE_REDIS_URL, else the default Redis connection',
        type: 'connection',
        connection: { kind: 'redis', optional: true, noneLabel: 'None (the cache stays in memory)', legacy: { from: 'url', type: 'redis' } },
        required: true,
        requiresRestart: true,
    },
    { key: 'keyPrefix', label: 'Key prefix', description: 'Prepended to every key: <prefix><key>. Default qcli:cache:<id>: (the deployment id, QCLI_DEPLOYMENT_ID, is `default` when not set). Every deployment that shares this Redis needs its own', type: 'string', default: DEFAULT_REDIS_CACHE_KEY_PREFIX, requiresRestart: true, validation: { max: 200 } },
    { key: 'mode', label: 'Mode', description: "`hybrid`: Redis with a small memory in front (other copies empty it through the event cache:invalidated); `redis`: Redis only. QCLI_CACHE_BACKEND overrides it", type: 'enum', default: 'hybrid', requiresRestart: true, validation: { options: ['hybrid', 'redis'] } },
];

/** Form of the settings: placeholders (keys and stored values unchanged). */
addConfigHints(settings, {
    keyPrefix: { placeholder: 'qcli:cache:app:' },
});

/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the Redis is a secret url. */
export const legacySettings: CliConfigSettingDefinition[] = [
    { key: 'url', label: 'Redis URL', description: 'redis://[:password@]host:6379/0 (rediss:// for TLS); kept as a secret, never returned. Default: the environment variable QCLI_CACHE_REDIS_URL', type: 'secret', required: true, requiresRestart: true },
    ...settings.slice(1),
];

/** The event the hybrid mode broadcasts, `cache:invalidated`, is declared by the core since contract 35.3 (a store that is not shared announces its deletes with it too). */
export const CACHE_EVENTS: CliEventDeclaration[] = [];

/** The key prefix: the setting when given, else `qcli:cache:<id>:` (the deployment id is `default` without the option, contract 25). */
export function cacheKeyPrefix(setting: string, deploymentId?: string): string {
    if (setting && setting !== DEFAULT_REDIS_CACHE_KEY_PREFIX) return setting;
    return `${DEFAULT_REDIS_CACHE_KEY_PREFIX}${deploymentId || 'default'}:`;
}

/** What a Redis connection test can leak: the password and the connection string, and any `user:password@` of an address in the message. */
function scrubbed(resolved: CliResolvedConnection, message: string): string {
    const secrets = [
        resolved.connectionString,
        ...Object.entries(resolved.settings)
            .filter(([key, v]) => typeof v === 'string' && v.length >= 4 && /pass|key|secret|token|connectionstring/i.test(key))
            .map(([, v]) => v as string),
    ].filter((v): v is string => !!v);
    return secrets.reduce((out, secret) => out.split(secret).join('••••'), message).replace(/(:\/\/[^\s:@/]*):[^\s@/]*@/g, '$1:••••@');
}

const isMissingModule = (err: unknown): boolean => (err as { code?: string })?.code === 'MODULE_NOT_FOUND' || /Cannot find module/.test(String((err as Error)?.message ?? ''));

/** What tries a Redis connection: connects with the driver, sends PING, reads the server version, closes. `load` brings the driver (a test's own). */
export function redisConnectionTester(load: () => typeof Redis = () => Redis): CliConnectionTester {
    return async (resolved) => {
        if (!resolved.connectionString) return { ok: false, message: 'this connection has no connection string to open' };
        let client: InstanceType<typeof Redis> | undefined;
        try {
            const Driver = load();
            client = new Driver(resolved.connectionString, { lazyConnect: true, connectTimeout: 3000, commandTimeout: 3000, maxRetriesPerRequest: 0, retryStrategy: () => null });
            client.on('error', () => undefined);
            await client.connect();
            await client.ping();
            const version = /redis_version:([^\r\n]+)/.exec(String(await client.info('server')))?.[1];
            return { ok: true, ...(version ? { serverVersion: version.trim() } : {}) };
        } catch (err) {
            if (isMissingModule(err)) return { ok: false, message: 'the ioredis package is not installed' };
            return { ok: false, message: scrubbed(resolved, (await preflightConnection(resolved)) ?? describeConnectionError(err, connectionTarget(resolved), 3)) };
        } finally {
            try {
                client?.disconnect();
            } catch {
                // the test result is what counts
            }
        }
    };
}

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const connections = context.connections;
    const provider = await context.settings({ title: 'Cache on Redis', description: "Redis as the server's cache", settings: connections ? settings : legacySettings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const client = context.options.client as CliRedisCacheClient | undefined;
    const env = (process.env.QCLI_CACHE_REDIS_URL ?? '').trim();
    let url: string;
    if (connections) {
        context.builder.addConnectionTester?.('redis', redisConnectionTester());
        // The connection the setting names, else the environment variable, else the default Redis connection, else what an upgrade that failed left under the old key
        const named = text('connection') !== '' && text('connection') !== 'none' ? connections.forSetting('connection') : undefined;
        const byDefault = text('connection') === '' ? connections.forSetting('connection') : undefined;
        url = named?.connectionString || env || byDefault?.connectionString || String(provider.legacyValue('url') ?? '').trim();
    } else {
        url = text('url') || env;
    }
    if (!client && !url) {
        context.logger.warn('cache-redis: no Redis url (a Redis connection, the setting connection, or QCLI_CACHE_REDIS_URL): the cache stays in memory');
        const missing = provider.missingRequired();
        const none = connections && text('connection') === 'none';
        return context.needsConfiguration(none ? ['settings.connection: no connection chosen'] : missing.length ? missing : [connections ? 'connection' : 'url']);
    }
    const wanted = (context.cacheBackend ?? process.env.QCLI_CACHE_BACKEND ?? '').trim().toLowerCase();
    const mode = wanted === 'redis' || wanted === 'hybrid' ? wanted : text('mode') === 'redis' ? 'redis' : 'hybrid';
    const redis = new RedisCacheStore({ ...(client ? { client } : { url }), keyPrefix: cacheKeyPrefix(text('keyPrefix'), context.deploymentId) });
    const store = mode === 'redis' ? redis : new HybridCacheStore(redis, new MemoryCacheStore({ maxEntries: HYBRID_FRONT_ENTRIES }));
    // A result without routes: the server takes the store from it (`MountablePlugin.cacheStore`)
    return { prefix: '/cache-redis', router: Router(), cacheStore: store, events: CACHE_EVENTS } as unknown as CliPluginEntryResult;
}
