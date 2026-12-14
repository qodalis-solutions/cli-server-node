import { CliInstalledPlugin, readInstalledPlugin } from '@qodalis/cli-server-abstractions';

/** This package's id (npm name). */
export const MESSAGING_PLUGIN_ID = '@qodalis/cli-server-plugin-messaging';

/** This package, as listed among the server's installed plugins. */
export const messagingInstalledPlugin: CliInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, MESSAGING_PLUGIN_ID, 'Messaging') ?? { id: MESSAGING_PLUGIN_ID, name: 'Messaging' }),
    icon: '✉️',
};
