import { CliInstalledPlugin, readInstalledPlugin } from '@qodalis/cli-server-abstractions';

/** This package's id (npm name). */
export const EVENTS_DATABASE_PLUGIN_ID = '@qodalis/cli-server-plugin-events-database';

/** This package, as listed among the server's installed plugins. */
export const eventsDatabaseInstalledPlugin: CliInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, EVENTS_DATABASE_PLUGIN_ID, 'Events.Database') ?? { id: EVENTS_DATABASE_PLUGIN_ID, name: 'Events.Database' }),
    icon: '🗃️',
};
