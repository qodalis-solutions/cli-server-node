import { CliInstalledPlugin, readInstalledPlugin } from '@qodalis/cli-server-abstractions';

/** This package's id (npm name). */
export const CACHE_REDIS_PLUGIN_ID = '@qodalis/cli-server-plugin-cache-redis';

/** This package, as listed among the server's installed plugins. */
export const cacheRedisInstalledPlugin: CliInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, CACHE_REDIS_PLUGIN_ID, 'Cache.Redis') ?? { id: CACHE_REDIS_PLUGIN_ID, name: 'Cache.Redis' }),
    icon: '🗄️',
};
