/**
 * The entry point of the SQLite data explorer source installed at runtime (`qodalis.entry`): one source of the
 * data explorer (`/api/qcli/data-explorer`, the Console's Data explorer page, the `data_*` MCP tools), its
 * database file as a setting. Read-only by default. A source configured with the engine `postgres` or `mysql`
 * (a settings file of an older version) is not added: those engines have their own plugins.
 */
import { isAbsolute, join } from 'path';
import type { CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult, DataExplorerDialect, DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';
import { SqlDataExplorerProvider } from './sql-data-explorer-provider';

/**
 * The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). The data
 * explorer's own plugin is optional (a source works without it; with it, its rules apply): loaded first when present.
 */
export const plugin: CliPluginEntryInfo = { id: 'data-explorer-sql', package: '@qodalis/cli-server-plugin-data-explorer-sql', title: 'Data explorer: SQLite', icon: '🧮', optional: { 'data-explorer': '*' } };

/** Loads after the data explorer's own entry (`CLI_PLUGIN_LOAD_ORDER.SOURCE`). */
export const order = 70;

/** Its settings (also `qodalis.config` of its package.json; code options of the same keys are their defaults). */
export const settings: CliConfigSettingDefinition[] = [
    { key: 'name', label: 'Source name', description: 'Shown in the data explorer', type: 'string', default: 'sql', requiresRestart: true, validation: { required: true, pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$' } },
    { key: 'description', label: 'Description', type: 'string', default: 'SQLite database', requiresRestart: true },
    { key: 'connectionString', label: 'Connection string', description: 'Not used by SQLite (kept so an older settings file loads); PostgreSQL and MySQL have their own plugins', type: 'secret', requiresRestart: true },
    { key: 'type', label: 'Engine', description: 'sqlite (PostgreSQL and MySQL have their own plugins)', type: 'enum', default: 'sqlite', validation: { options: ['sqlite'] }, requiresRestart: true },
    { key: 'filename', label: 'SQLite file', description: "The SQLite database file (relative paths from the plugin's data directory)", type: 'string', default: 'data.db', requiresRestart: true },
    { key: 'readOnly', label: 'Read-only', description: 'Queries may only read', type: 'boolean', default: true, requiresRestart: true },
    { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 30000, requiresRestart: true, validation: { min: 1000, max: 600000 } },
    { key: 'maxRows', label: 'Rows at most', type: 'number', default: 1000, requiresRestart: true, validation: { min: 1, max: 100000 } },
];

/** The plugin that serves each engine this one used to accept by mistake. */
const OTHER_ENGINES: Record<string, string> = {
    postgres: '@qodalis/cli-server-plugin-data-explorer-postgres',
    mysql: '@qodalis/cli-server-plugin-data-explorer-mysql',
};

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({
        title: 'Data explorer: SQLite',
        description: 'A SQLite source of the data explorer',
        settings,
    });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const type = (text('type') || 'sqlite').toLowerCase();
    if (type in OTHER_ENGINES) {
        // This plugin only opens SQLite files: serving a PostgreSQL or MySQL source from it would query the wrong database
        context.logger.warn(`Data explorer source '${text('name') || 'sql'}' skipped: engine '${type}' is not served by data-explorer-sql, use ${OTHER_ENGINES[type]}`);
        return;
    }
    const sqlite = new SqlDataExplorerProvider({ type: 'sqlite', filename: isAbsolute(text('filename')) ? text('filename') : join(context.dataDir, text('filename') || 'data.db') });
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('data-explorer-sql worker', () => sqlite.dispose());
    context.builder.addDataExplorerProvider(sqlite, {
        name: text('name') || 'sql',
        description: text('description') || 'SQLite database',
        language: 'sql' as DataExplorerLanguage,
        dialect: 'sqlite' as DataExplorerDialect,
        defaultOutputFormat: 'table' as DataExplorerOutputFormat,
        readOnly: provider.value('settings', 'readOnly') !== false,
        timeout: Number(provider.value('settings', 'timeoutMs') ?? 30000),
        maxRows: Number(provider.value('settings', 'maxRows') ?? 1000),
    });
}
