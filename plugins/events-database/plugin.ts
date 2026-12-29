/**
 * The entry point of the events-database plugin (`qodalis.entry`, `builder.addPlugin`): the server's events travel over a
 * database of the databases plugin, so every copy of the server sees the others' events (broadcast) and a group of copies acts
 * once on each event, with retries and dead letters that survive a restart. Without the databases plugin (or without the named
 * database) it is `needs-configuration` and the server stays on the memory transport.
 */
import { Router } from 'express';
import { addConfigHints, type CliConfigSettingDefinition, type CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import type { CliDatabases } from '@qodalis/cli-server-plugin-databases';
import { DatabaseEventTransport } from './database-event-transport';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: CliPluginEntryInfo = { id: 'events-database', package: '@qodalis/cli-server-plugin-events-database', title: 'Events on a database', icon: '🗃️', optional: { databases: '*' } };

/** After the databases plugin whose database it uses (`CLI_PLUGIN_LOAD_ORDER.CORE` is 30 there). */
export const order = 40;

export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps the events, groups and deliveries; empty: the default SQL connection',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (needs a database)', legacy: { emptyMeans: 'main' } },
        required: true,
        requiresRestart: true,
    },
    { key: 'pollMs', label: 'Poll interval (ms)', description: 'How often a copy looks for events to deliver (a publish in the same process is delivered at once)', type: 'number', default: 1000, requiresRestart: true, validation: { min: 50, max: 60000 } },
    { key: 'retentionHours', label: 'Retention (hours)', description: 'Events older than this that no group still has to deliver are deleted hourly', type: 'number', default: 72, requiresRestart: true, validation: { min: 1, max: 8760 } },
];

/** Form of the settings: units (keys and stored values unchanged). */
addConfigHints(settings, {
    pollMs: { unit: 'ms' },
    retentionHours: { unit: 'hours' },
});
/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a name. */
export const legacySettings: CliConfigSettingDefinition[] = settings.map((s) => (s.key === 'database' ? { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps the events, groups and deliveries', type: 'string', default: 'main', required: true, requiresRestart: true, validation: { required: true, max: 64 } } : s));

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({ title: 'Events on a database', description: "The database the server's events travel over", settings: context.connections ? settings : legacySettings });
    // The connection the setting names (empty: the default SQL one, else the old default name main); a server without connections reads the old name
    const named = String(provider.value('settings', 'database') ?? '').trim();
    const database = context.connections ? (named === 'none' ? '' : (context.connections.forSetting('database')?.name ?? (named || 'main'))) : named;
    const databases = context.services.get<CliDatabases>('databases');
    const runner = databases && database ? databases.database(database) : undefined;
    if (!runner) {
        context.logger.warn(databases ? `events-database: the databases plugin has no database named ${database || '(none)'}: the events stay in memory` : 'events-database: the databases plugin is not loaded: the events stay in memory');
        return context.needsConfiguration(named === 'none' ? ['settings.database: no connection chosen'] : provider.missingRequired());
    }
    const number = (key: string, fallback: number) => {
        const n = Number(provider.value('settings', key));
        return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
    const transport = new DatabaseEventTransport({
        connection: runner.connection,
        ...history,
        history,
        ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}),
        pollMs: number('pollMs', 1000),
        retentionHours: number('retentionHours', 72),
    });
    try {
        runner.addSource(transport.migrationSource);
    } catch {
        // already added
    }
    await transport.ready();
    // A result without routes: the server takes the transport from it (`MountablePlugin.eventTransport`)
    let unregister: (() => void) | undefined;
    return {
        prefix: '/events-database',
        router: Router(),
        eventTransport: transport,
        // The group rows are kept in the transport's own memory (the events never use the cache service); the plugin hands the cache tab a function that reads their numbers
        setCache: (cache: { registerLocal(r: { name: string; title: string; stats(): { entries: number; hits?: number; misses?: number } }): () => void }) => {
            unregister?.();
            unregister = cache.registerLocal({ name: 'events-database.groups', title: 'Event groups read from the database', stats: () => transport.groupRowStats() });
        },
        dispose: () => unregister?.(),
    } as unknown as CliPluginEntryResult;
}
