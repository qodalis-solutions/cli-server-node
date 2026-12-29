import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package, as listed among the server's installed plugins (`icon` typed here too: earlier abstractions lack it). */
export const dataExplorerInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, '@qodalis/server-plugin-data-explorer', 'DataExplorer') ?? { id: '@qodalis/server-plugin-data-explorer', name: 'DataExplorer' }),
    icon: '📊',
};
