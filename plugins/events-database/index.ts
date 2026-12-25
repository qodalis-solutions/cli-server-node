export {
    DatabaseEventTransport,
    DatabaseEventTransportOptions,
    EventsTableOptions,
    EVENTS_MIGRATION_SOURCE,
    EVENTS_TABLES,
    eventsMigrations,
} from './database-event-transport';
export { eventsDatabaseInstalledPlugin, EVENTS_DATABASE_PLUGIN_ID } from './package-info';
/** The plugin's entry point (`builder.addPlugin(eventsDatabasePluginEntry, options)`; what the marketplace loads). */
export * as eventsDatabasePluginEntry from './plugin';
