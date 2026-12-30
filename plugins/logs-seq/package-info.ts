import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package's id (npm name). */
export const LOGS_SEQ_PLUGIN_ID = '@qodalis/server-plugin-logs-seq';

/** This package, as listed among the server's installed plugins. */
export const logsSeqInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, LOGS_SEQ_PLUGIN_ID, 'Logs.Seq') ?? { id: LOGS_SEQ_PLUGIN_ID, name: 'Logs.Seq' }),
    icon: '📜',
};
