/**
 * The entry point of the data explorer (`qodalis.entry`, `builder.addPlugin`). The data explorer itself is part of
 * the server (its API, the Console's page and the `data_*` MCP tools are served once a source is added); this entry
 * sets the rules every source added after it follows (`CLI_PLUGIN_LOAD_ORDER.CORE`, before the sources at `SOURCE`):
 * read-only for all, a row cap, a rate limit for sources without their own. Shared as the `data-explorer.policy`
 * service, which the server's `addDataExplorerProvider` applies. It also keeps the saved queries (a JSON file in its
 * data directory, a table of a database of the databases plugin, or memory) and shares the store as the
 * `data-explorer.saved-queries` service, which the server's routes read. It registers the `data` server command (one
 * sub-command per operation of the `data_*` MCP tools) over the `data-explorer.facade` service the server shares.
 */
import { join } from 'path';
import { DATA_EXPLORER_SOURCES_SERVICE, addConfigHints, scrubSecrets } from '@qodalis/cli-server-abstractions';
import { DefaultLibraryAuthor } from '@qodalis/cli-server-abstractions';
import type { CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult, ICliModule } from '@qodalis/cli-server-abstractions';
import { DataCommandProcessor } from './data-command';
import { DATA_EXPLORER_FACADE_SERVICE } from './data-explorer-facade';
import type { DataExplorerFacade } from './data-explorer-facade';
import type { DataExplorerSourceManager } from './sources/manager';
import { JsonSavedQueryStore } from './saved-queries/json-store';
import { MemorySavedQueryStore } from './saved-queries/memory-store';
import type { DataExplorerSavedQueryStore, SavedQuery, SavedQueryFilter, SavedQueryInput, SavedQueryOwner, SavedQueryUpdate } from './saved-queries/store';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: CliPluginEntryInfo = { id: 'data-explorer', package: '@qodalis/cli-server-plugin-data-explorer', title: 'Data explorer', icon: '🔍' };

/** Before its sources (`CLI_PLUGIN_LOAD_ORDER.CORE`). */
export const order = 30;

/** The service the rules are shared as (read by the server when a source is added). */
export const DATA_EXPLORER_POLICY_SERVICE = 'data-explorer.policy';

/** The service the saved query store is shared as (read by the server, which mounts the routes); absent when saved queries are off. */
export const DATA_EXPLORER_SAVED_QUERIES_SERVICE = 'data-explorer.saved-queries';

/** Its settings (code options of the same keys are their defaults). */
export const settings: CliConfigSettingDefinition[] = [
    { key: 'forceReadOnly', label: 'Read-only for all', description: 'Every source may only read, whatever its own setting', type: 'boolean', default: false, requiresRestart: true },
    { key: 'maxRows', label: 'Rows at most', description: 'The most rows any source returns; 0: each source its own', type: 'number', default: 0, requiresRestart: true, validation: { min: 0, max: 1_000_000 } },
    { key: 'rateLimitQueries', label: 'Queries per window', description: 'Per caller and source, for sources without their own limit; 0: none', type: 'number', default: 0, requiresRestart: true, validation: { min: 0 } },
    { key: 'rateLimitWindowSeconds', label: 'Window (seconds)', type: 'number', default: 60, requiresRestart: true, validation: { min: 1, max: 86400 } },
    {
        key: 'confirmationSecret',
        label: 'Confirmation secret',
        description: 'Signs the tokens that confirm a write. Several server instances behind a load balancer must all have the same value; empty: a key made when the process starts (a restart means confirming again)',
        type: 'secret',
        default: '',
        sensitive: true,
        requiresRestart: true,
    },
    {
        key: 'savedQueries',
        label: 'Saved queries',
        description: 'Where saved queries are kept: auto (the database when one is named, else a file in the plugin data directory), memory, json, database, or off (no saved queries)',
        type: 'enum',
        default: 'auto',
        requiresRestart: true,
        validation: { options: ['auto', 'memory', 'json', 'database', 'off'] },
    },
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps the saved queries (savedQueries: auto or database); empty: the default SQL connection; None: a file in the plugin data directory',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (saved queries in a file)', legacy: { emptyMeans: 'none' } },
        requiresRestart: true,
    },
];

/** Form of the settings: the database only where saved queries use one, units on the limits (keys and stored values unchanged). */
addConfigHints(settings, {
    maxRows: { unit: 'rows' },
    rateLimitQueries: { unit: 'queries' },
    rateLimitWindowSeconds: { unit: 'seconds' },
    database: { visibleWhen: { key: 'savedQueries', in: ['auto', 'database'] } },
});
/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a name. */
export const legacySettings: CliConfigSettingDefinition[] = settings.map((s) => (s.key === 'database' ? { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps the saved queries (savedQueries: auto or database)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } } : s));

/**
 * A database store that opens when first used: the databases plugin may load after this one (both are `order` 30), so
 * it is looked up then. It also keeps `@qodalis/cli-server-plugin-databases` out of servers that never use the database store.
 */
class DeferredDatabaseStore implements DataExplorerSavedQueryStore {
    readonly kind = 'database' as const;
    private opened?: Promise<DataExplorerSavedQueryStore>;

    constructor(private readonly open: () => Promise<DataExplorerSavedQueryStore>) {}

    private store(): Promise<DataExplorerSavedQueryStore> {
        if (!this.opened) {
            this.opened = this.open();
            this.opened.catch(() => undefined);
        }
        return this.opened;
    }

    get ready(): Promise<void> {
        return this.store().then((s) => s.ready);
    }
    async list(filter: SavedQueryFilter): Promise<{ items: SavedQuery[]; total: number }> {
        return (await this.store()).list(filter);
    }
    async get(id: string): Promise<SavedQuery | undefined> {
        return (await this.store()).get(id);
    }
    async create(input: SavedQueryInput, owner: SavedQueryOwner): Promise<SavedQuery> {
        return (await this.store()).create(input, owner);
    }
    async update(id: string, input: SavedQueryInput, expectedVersion: number): Promise<SavedQueryUpdate> {
        return (await this.store()).update(id, input, expectedVersion);
    }
    async delete(id: string): Promise<boolean> {
        return (await this.store()).delete(id);
    }
    async countByOwner(ownerId: string): Promise<number> {
        return (await this.store()).countByOwner(ownerId);
    }
}

/** The database store on the named database of the databases plugin (the table is made by its migrations). */
function databaseStore(context: CliPluginContext, name: string): DataExplorerSavedQueryStore {
    return new DeferredDatabaseStore(async () => {
        try {
            const databases = context.services.get<{ database(name: string): { connection: unknown; options: { tablePrefix?: string; schema?: string; tables?: Record<string, string> }; addSource(source: unknown): unknown } | undefined }>('databases');
            if (!databases) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) or empty the database setting');
            const runner = databases.database(name);
            if (!runner) throw new Error(`unknown database: ${name}`);
            const { SqlSavedQueryStore } = await import('./saved-queries/sql-store');
            const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
            const tablePrefix = context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {};
            const store = new SqlSavedQueryStore({ connection: runner.connection as never, ...history, ...tablePrefix, history });
            try {
                runner.addSource(store.migrationSource);
            } catch {
                // already added
            }
            await store.ready;
            return store;
        } catch (err) {
            context.logger.warn(`saved queries: the database store is not usable: ${scrubSecrets(err instanceof Error ? err.message : String(err))}`);
            throw err;
        }
    });
}

/** The store the settings ask for (`undefined`: saved queries are off). */
function savedQueryStore(context: CliPluginContext, mode: string, database: string): DataExplorerSavedQueryStore | undefined {
    if (mode === 'off') return undefined;
    if (mode === 'database' || (mode === 'auto' && database)) {
        if (database) return databaseStore(context, database);
        if (mode === 'database') {
            context.logger.warn('saved queries: the setting is "database" but no database is named (setting "database"); using a file');
        }
    }
    if (mode === 'memory') return new MemorySavedQueryStore();
    if (context.dataDir) return new JsonSavedQueryStore({ file: join(context.dataDir, 'saved-queries.json'), warn: (message) => context.logger.warn(message) });
    return new MemorySavedQueryStore();
}

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({ title: 'Data explorer', description: 'Rules every data explorer source follows', settings: context.connections ? settings : legacySettings });
    const num = (key: string) => Number(provider.value('settings', key) ?? 0) || 0;
    const queries = Math.floor(num('rateLimitQueries'));
    context.services.set(DATA_EXPLORER_POLICY_SERVICE, {
        forceReadOnly: provider.value('settings', 'forceReadOnly') === true,
        maxRows: Math.floor(num('maxRows')),
        confirmationSecret: String(provider.value('settings', 'confirmationSecret') ?? ''),
        ...(queries > 0 ? { rateLimit: { maxQueries: queries, windowSeconds: Math.max(1, Math.floor(num('rateLimitWindowSeconds') || 60)) } } : {}),
    });
    // The connection the setting names (empty: the default SQL one; none: no database); a server without connections reads the old name
    const named = String(provider.value('settings', 'database') ?? '').trim();
    const database = named === 'none' ? '' : (context.connections?.forSetting('database')?.name ?? named);
    const store = savedQueryStore(context, String(provider.value('settings', 'savedQueries') ?? 'auto'), database);
    if (store) context.services.set(DATA_EXPLORER_SAVED_QUERIES_SERVICE, store);
    // The `data` server command, over the facade the server shares (read when the command runs: sources load later)
    const module: ICliModule = {
        name: 'data-explorer',
        version: context.version || '1.0.0',
        description: 'The data explorer as a server command: data sources, schema, query, browse, export, saved queries',
        author: DefaultLibraryAuthor,
        icon: '🔍',
        processors: [new DataCommandProcessor(
                () => context.services.get<DataExplorerFacade>(DATA_EXPLORER_FACADE_SERVICE),
                () => context.services.get<DataExplorerSourceManager>(DATA_EXPLORER_SOURCES_SERVICE),
            )],
    };
    return module;
}
