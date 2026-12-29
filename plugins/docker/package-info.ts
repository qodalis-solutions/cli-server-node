import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package, as listed among the server's installed plugins. */
export const dockerInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, '@qodalis/server-plugin-docker', 'Docker') ?? { id: '@qodalis/server-plugin-docker', name: 'Docker' }),
    icon: '🐳',
};
