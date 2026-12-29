import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package's id (npm name). */
export const FLOWS_PLUGIN_ID = '@qodalis/server-plugin-flows';

/** This package, as listed among the server's installed plugins. */
export const flowsInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, FLOWS_PLUGIN_ID, 'Flows') ?? { id: FLOWS_PLUGIN_ID, name: 'Flows' }),
    icon: '🔀',
};
