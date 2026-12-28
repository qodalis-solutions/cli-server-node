/**
 * The entry point of the MongoDB data explorer source installed at runtime (`qodalis.entry`): one source of the
 * data explorer (`/api/qcli/data-explorer`, the Console's Data explorer page, the `data_*` MCP tools), its
 * connection as settings (the connection string a `secret` setting: kept server-side, never returned). Read-only
 * by default. Nothing is added until it is configured (then a restart).
 *
 * It registers a source type and a connection tester. The sources themselves are made in the Console or with `data sources add`, each on a
 * connection by name; the settings it had (one source) are converted once into a connection and a stored source of the same name. A server
 * without connections still reads the old settings (`legacySettings`).
 */
import { dataExplorerConnectionTester, probeDataExplorerObjects, probeDataExplorerProvider, registerCodeOptionsSource, type CliResolvedConnection, type DataExplorerSourceType } from '@qodalis/cli-server-abstractions';
import type { CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult, DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';
import { MongoDataExplorerProvider } from './mongo-data-explorer-provider';

/**
 * The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). The data
 * explorer's own plugin is optional (a source works without it; with it, its rules apply): loaded first when present.
 */
export const plugin: CliPluginEntryInfo = { id: 'data-explorer-mongo', package: '@qodalis/cli-server-plugin-data-explorer-mongo', title: 'Data explorer: MongoDB', icon: '🍃', optional: { 'data-explorer': '*' } };

/** Loads after the data explorer's own entry (`CLI_PLUGIN_LOAD_ORDER.SOURCE`). */
export const order = 70;

/** Its settings (also `qodalis.config` of its package.json; code options of the same keys are their defaults). */
export const legacySettings: CliConfigSettingDefinition[] = [
    { key: 'name', label: 'Source name', description: 'Shown in the data explorer', type: 'string', default: 'mongo', requiresRestart: true, validation: { required: true, pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$' } },
    { key: 'description', label: 'Description', type: 'string', default: 'MongoDB database', requiresRestart: true },
    { key: 'connectionString', label: 'Connection string', description: 'e.g. mongodb://user:password@host:27017 (kept as a secret, never returned)', type: 'secret', required: true, requiresRestart: true },
    { key: 'database', label: 'Database', description: "The database queried", type: 'string', required: true, default: '', requiresRestart: true },
    { key: 'readOnly', label: 'Read-only', description: 'Queries may only read', type: 'boolean', default: true, requiresRestart: true },
    { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 30000, requiresRestart: true, validation: { min: 1000, max: 600000 } },
    { key: 'maxRows', label: 'Rows at most', type: 'number', default: 1000, requiresRestart: true, validation: { min: 1, max: 100000 } },
];

async function createLegacyPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({
        title: 'Data explorer: MongoDB',
        description: 'A MongoDB source of the data explorer',
        settings: legacySettings,
    });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const secret = text;
    if (!secret('connectionString') || !text('database')) {
        return context.needsConfiguration(provider.missingRequired());
    }
    context.builder.addDataExplorerProvider(new MongoDataExplorerProvider({ connectionString: secret('connectionString'), database: text('database') }), {
        name: text('name') || 'mongo',
        description: text('description') || 'MongoDB database',
        language: 'json' as DataExplorerLanguage,
        defaultOutputFormat: 'json' as DataExplorerOutputFormat,
        readOnly: provider.value('settings', 'readOnly') !== false,
        timeout: Number(provider.value('settings', 'timeoutMs') ?? 30000),
        maxRows: Number(provider.value('settings', 'maxRows') ?? 1000),
    });
}

/** Its settings: none. A source is made in the Console or with `data sources add` and names a connection. */
export const settings: CliConfigSettingDefinition[] = [];

/** The connection string of a connection, or an error that says what is missing (a live object has none). */
function connectionStringOf(connection: CliResolvedConnection): string {
    if (!connection.connectionString) throw new Error(`the connection ${connection.name} has no connection string to open`);
    return connection.connectionString;
}

/** What opens a source on a MongoDB connection. */
export const sourceType: DataExplorerSourceType = {
    type: 'mongodb',
    title: 'MongoDB',
    connectionTypes: ['mongodb'],
    language: 'json' as DataExplorerLanguage,
    kind: 'document',
    defaultOutputFormat: 'json' as DataExplorerOutputFormat,
    create: (connection) => new MongoDataExplorerProvider({ connectionString: connectionStringOf(connection), database: String(connection.settings.database ?? '') }),
    check: async (provider) => await probeDataExplorerObjects(provider, sourceType),
};

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    // A server without connections (or older than source types) serves the one source of the old settings, as before
    if (!context.connections || !context.builder.addDataExplorerSourceType) return createLegacyPlugin(context);
    context.builder.addDataExplorerSourceType(sourceType);
    try {
        context.builder.addConnectionTester?.('mongodb', dataExplorerConnectionTester(sourceType));
    } catch {
        // another plugin already tests this type (cache-redis tests Redis): its tester stays
    }
    await context.settings({
        title: 'Data explorer: MongoDB',
        description: 'A MongoDB source type of the data explorer',
        settings,
        legacySource: { nameFrom: 'name', nameDefault: 'mongo', descriptionFrom: 'description', options: { readOnly: 'readOnly', timeoutMs: 'timeoutMs', maxRows: 'maxRows' }, connection: { from: 'connectionString', type: 'mongodb', nameFrom: 'name', extra: { database: 'database' } } },
    });
    // Options in code under the old keys: the step made their connection string a code connection; the source they described is served as before
    registerCodeOptionsSource(context, sourceType, { name: 'mongo', description: 'MongoDB database' });
}
