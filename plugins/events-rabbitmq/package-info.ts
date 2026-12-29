import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package's id (npm name). */
export const EVENTS_RABBITMQ_PLUGIN_ID = '@qodalis/server-plugin-events-rabbitmq';

/** This package, as listed among the server's installed plugins. */
export const eventsRabbitmqInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, EVENTS_RABBITMQ_PLUGIN_ID, 'Events.RabbitMq') ?? { id: EVENTS_RABBITMQ_PLUGIN_ID, name: 'Events.RabbitMq' }),
    icon: '🐇',
};
