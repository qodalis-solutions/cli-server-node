import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package's id (npm name). */
export const DOCS_PLUGIN_ID = '@qodalis/server-plugin-docs';

/** This package, as listed among the server's installed plugins. */
export const docsInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, DOCS_PLUGIN_ID, 'Docs') ?? { id: DOCS_PLUGIN_ID, name: 'Docs' }),
    icon: '📚',
};
