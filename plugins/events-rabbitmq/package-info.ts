import { CliInstalledPlugin, readInstalledPlugin } from '@qodalis/cli-server-abstractions';

/** This package's id (npm name). */
export const EVENTS_RABBITMQ_PLUGIN_ID = '@qodalis/cli-server-plugin-events-rabbitmq';

/** This package, as listed among the server's installed plugins. */
export const eventsRabbitmqInstalledPlugin: CliInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, EVENTS_RABBITMQ_PLUGIN_ID, 'Events.RabbitMq') ?? { id: EVENTS_RABBITMQ_PLUGIN_ID, name: 'Events.RabbitMq' }),
    icon: '🐇',
};
