import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package's id (npm name). */
export const REPORTS_PLUGIN_ID = '@qodalis/server-plugin-reports';

/** This package, as listed among the server's installed plugins. */
export const reportsInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, REPORTS_PLUGIN_ID, 'Reports') ?? { id: REPORTS_PLUGIN_ID, name: 'Reports' }),
    icon: '📊',
};
