import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package's id (npm name). */
export const SITE_PLUGIN_ID = '@qodalis/server-plugin-site';

/** This package, as listed among the server's installed plugins. */
export const siteInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, SITE_PLUGIN_ID, 'Site') ?? { id: SITE_PLUGIN_ID, name: 'Site' }),
    icon: '🌐',
};
