import { CliInstalledPlugin, readInstalledPlugin } from '@qodalis/cli-server-abstractions';

/** This package's id (npm name). */
export const CONTENT_PLUGIN_ID = '@qodalis/cli-server-plugin-content';

/** This package, as listed among the server's installed plugins. */
export const contentInstalledPlugin: CliInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, CONTENT_PLUGIN_ID, 'Content') ?? { id: CONTENT_PLUGIN_ID, name: 'Content' }),
    icon: '📰',
};
