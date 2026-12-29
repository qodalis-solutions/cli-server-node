import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package, as listed among the server's installed plugins (`icon` typed here too: earlier abstractions lack it). */
export const weatherInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, '@qodalis/server-plugin-weather', 'Weather') ?? { id: '@qodalis/server-plugin-weather', name: 'Weather' }),
    icon: '🌤️',
};
