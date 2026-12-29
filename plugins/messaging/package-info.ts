import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package's id (npm name). */
export const MESSAGING_PLUGIN_ID = '@qodalis/server-plugin-messaging';

/** This package, as listed among the server's installed plugins. */
export const messagingInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, MESSAGING_PLUGIN_ID, 'Messaging') ?? { id: MESSAGING_PLUGIN_ID, name: 'Messaging' }),
    icon: '✉️',
};
