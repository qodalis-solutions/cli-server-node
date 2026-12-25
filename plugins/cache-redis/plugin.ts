/**
 * The entry point of the cache-redis plugin (`qodalis.entry`, `builder.addPlugin`): the server's cache is kept in Redis, so every copy of
 * the server sees the same entries (mode `redis`), or in Redis with a small memory in front of it that the other copies empty through the
 * event `cache:invalidated` (mode `hybrid`, the default). Without a url the plugin is `needs-configuration` and the cache stays in memory.
 * `QCLI_CACHE_BACKEND=redis|hybrid` (or `cache: { backend }`) makes the server fail the start without the plugin and sets the mode.
 */
import { Router } from 'express';
import { CACHE_INVALIDATED_EVENT, MemoryCacheStore, eventFields, type CliConfigSettingDefinition, type CliEventDeclaration, type CliPluginContext, type CliPluginEntryInfo, type CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import { HYBRID_FRONT_ENTRIES, HybridCacheStore } from './hybrid-cache-store';
import { DEFAULT_REDIS_CACHE_KEY_PREFIX, RedisCacheStore, type CliRedisCacheClient } from './redis-cache-store';

export const plugin: CliPluginEntryInfo = { id: 'cache-redis', package: '@qodalis/cli-server-plugin-cache-redis', title: 'Cache on Redis', icon: '🗄️' };

export const order = 40;

export const settings: CliConfigSettingDefinition[] = [
    { key: 'url', label: 'Redis URL', description: 'redis://[:password@]host:6379/0 (rediss:// for TLS); kept as a secret, never returned. Default: the environment variable QCLI_CACHE_REDIS_URL', type: 'secret', required: true, requiresRestart: true },
    { key: 'keyPrefix', label: 'Key prefix', description: 'Prepended to every key: <prefix><key>. Default qcli:cache:, or qcli:cache:<id>: with a deployment id (QCLI_DEPLOYMENT_ID). Every deployment that shares this Redis needs its own', type: 'string', default: DEFAULT_REDIS_CACHE_KEY_PREFIX, requiresRestart: true, validation: { max: 200 } },
    { key: 'mode', label: 'Mode', description: "`hybrid`: Redis with a small memory in front (other copies empty it through the event cache:invalidated); `redis`: Redis only. QCLI_CACHE_BACKEND overrides it", type: 'enum', default: 'hybrid', requiresRestart: true, validation: { options: ['hybrid', 'redis'] } },
];

/** The event the hybrid mode broadcasts (declared here: the server's catalog gets it when the plugin is mounted). */
export const CACHE_EVENTS: CliEventDeclaration[] = [
    {
        type: CACHE_INVALIDATED_EVENT,
        description: 'Entries of the cache were deleted or replaced: the other copies drop them from their memory',
        group: 'Cache',
        // The other copies' memory is all it is for: no socket, no flow, and not in the history ring (every write of a busy server is one)
        audience: 'internal',
        triggers: false,
        history: false,
        sample: { origin: 'instance-1', keys: ['users:principal:abc'] },
        schema: eventFields({ origin: 'string', keys: 'array', tags: 'array', prefixes: 'array' }),
    },
];

/** The key prefix: the setting when given, else `qcli:cache:` with the deployment id (`qcli:cache:<id>:`) when there is one. */
export function cacheKeyPrefix(setting: string, deploymentId?: string): string {
    if (setting && setting !== DEFAULT_REDIS_CACHE_KEY_PREFIX) return setting;
    return deploymentId ? `${DEFAULT_REDIS_CACHE_KEY_PREFIX}${deploymentId}:` : DEFAULT_REDIS_CACHE_KEY_PREFIX;
}

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({ title: 'Cache on Redis', description: "Redis as the server's cache", settings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const client = context.options.client as CliRedisCacheClient | undefined;
    const url = text('url') || (process.env.QCLI_CACHE_REDIS_URL ?? '').trim();
    if (!client && !url) {
        context.logger.warn('cache-redis: no Redis url (setting url or QCLI_CACHE_REDIS_URL): the cache stays in memory');
        return context.needsConfiguration(provider.missingRequired().length ? provider.missingRequired() : ['url']);
    }
    const wanted = (context.cacheBackend ?? process.env.QCLI_CACHE_BACKEND ?? '').trim().toLowerCase();
    const mode = wanted === 'redis' || wanted === 'hybrid' ? wanted : text('mode') === 'redis' ? 'redis' : 'hybrid';
    const redis = new RedisCacheStore({ ...(client ? { client } : { url }), keyPrefix: cacheKeyPrefix(text('keyPrefix'), context.deploymentId) });
    const store = mode === 'redis' ? redis : new HybridCacheStore(redis, new MemoryCacheStore({ maxEntries: HYBRID_FRONT_ENTRIES }));
    // A result without routes: the server takes the store from it (`MountablePlugin.cacheStore`)
    return { prefix: '/cache-redis', router: Router(), cacheStore: store, events: CACHE_EVENTS } as unknown as CliPluginEntryResult;
}
