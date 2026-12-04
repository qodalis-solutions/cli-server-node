import { CliInstalledPlugin, readInstalledPlugin } from '@qodalis/cli-server-abstractions';

/** This package, as listed among the server's installed plugins. */
export const dockerInstalledPlugin: CliInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, '@qodalis/cli-server-plugin-docker', 'Docker') ?? { id: '@qodalis/cli-server-plugin-docker', name: 'Docker' }),
    icon: '🐳',
};
