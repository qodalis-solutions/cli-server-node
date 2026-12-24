import { CliInstalledPlugin, readInstalledPlugin } from '@qodalis/cli-server-abstractions';

/** This package's id (npm name). */
export const IDENTITY_PLUGIN_ID = '@qodalis/cli-server-plugin-identity';

/** This package, as listed among the server's installed plugins. */
export const identityInstalledPlugin: CliInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, IDENTITY_PLUGIN_ID, 'Identity') ?? { id: IDENTITY_PLUGIN_ID, name: 'Identity' }),
    icon: '🪪',
};
