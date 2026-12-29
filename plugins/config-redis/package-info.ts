import { readInstalledPlugin, type QdInstalledPlugin } from '@qodalis/server-abstractions';

/** This package, as listed among the server's installed plugins. */
export const configRedisInstalledPlugin: QdInstalledPlugin = {
    ...(readInstalledPlugin(__dirname, '@qodalis/server-plugin-config-redis', 'Config.Redis') ?? {
        id: '@qodalis/server-plugin-config-redis',
        name: 'Config.Redis',
    }),
    icon: '🔴',
};
