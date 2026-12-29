/**
 * The entry point of the users-postgres plugin (`qodalis.entry`, `builder.addPlugin`): the users plugin's stores
 * (users, groups, passwords, sessions, API tokens, audit log) in PostgreSQL. It loads before the users plugin
 * (`CLI_PLUGIN_LOAD_ORDER.AUTH - 5`), applies the schema migrations and shares the stores as the `users.stores`
 * service, which the users entry takes. Without a connection (or a `pool` in code) it is
 * `needs-configuration` and the users plugin keeps its stores in memory.
 */
import { addConfigHints, type CliConfigSettingDefinition, type CliPluginContext, type CliPluginEntryInfo, type CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import type { Pool } from 'pg';
import { createPostgresUsersStores } from './postgres-users-stores';

/**
 * The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). It
 * requires the users plugin, which takes its stores, and loads before it (`before:`).
 */
export const plugin: CliPluginEntryInfo = {
    id: 'users-postgres',
    package: '@qodalis/cli-server-plugin-users-postgres',
    title: 'Users on PostgreSQL',
    icon: '🐘',
    requires: { users: 'before:*' },
};

/** Before the users plugin (`CLI_PLUGIN_LOAD_ORDER.AUTH - 5`), which takes its stores. */
export const order = 5;

/** The service the stores are shared as (the users entry reads it). */
export const USERS_STORES_SERVICE = 'users.stores';
/** The identity plugin's links (`ICliIdentityStore`), shared for it. */
export const IDENTITY_STORE_SERVICE = 'identity.store';

/** Its settings (code options of the same keys are their defaults; `pool`, a pg Pool, is read from code only). */
export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'connection',
        label: 'Database',
        description: 'The PostgreSQL connection that keeps the users; empty: the default SQL connection when it is a PostgreSQL one',
        type: 'connection',
        connection: { types: ['postgres'], optional: true, noneLabel: 'None (needs a connection)', legacy: { from: 'connectionString', type: 'postgres' } },
        required: true,
        requiresRestart: true,
    },
    { key: 'schema', label: 'Schema', description: 'The schema of the tables; empty: the search path', type: 'string', default: '', requiresRestart: true, validation: { pattern: '^([A-Za-z_][A-Za-z0-9_]*)?$' } },
    { key: 'tablePrefix', label: 'Table prefix', description: 'Prepended to the table names (default Qcli)', type: 'string', default: 'Qcli', requiresRestart: true, validation: { pattern: '^[A-Za-z_][A-Za-z0-9_]*$' } },
];

/** Form of the settings: placeholders (keys and stored values unchanged). */
addConfigHints(settings, {
    schema: { placeholder: 'public' },
    tablePrefix: { placeholder: 'Qcli' },
});

/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a secret connection string. */
export const legacySettings: CliConfigSettingDefinition[] = [
    { key: 'connectionString', label: 'Connection string', description: 'postgres://user:password@host:5432/database (kept as a secret, never returned)', type: 'secret', required: true, requiresRestart: true },
    ...settings.slice(1),
];

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const connections = context.connections;
    const provider = await context.settings({ title: 'Users on PostgreSQL', description: "The users plugin's stores in PostgreSQL", settings: connections ? settings : legacySettings });
    const pool = context.options.pool as Pool | undefined;
    // The connection the setting names (empty: the default one when it is PostgreSQL), else what an upgrade that failed left under the old key; a server without connections reads the old setting
    const connectionString = connections
        ? (connections.forSetting('connection')?.connectionString ?? String(provider.legacyValue('connectionString') ?? '')).trim()
        : String(provider.value('settings', 'connectionString') ?? '').trim();
    if (!pool && !connectionString) {
        const missing = provider.missingRequired();
        const none = connections && String(provider.value('settings', 'connection') ?? '').trim() === 'none';
        return context.needsConfiguration(none ? ['settings.connection: no connection chosen'] : missing.length ? missing : [connections ? 'connection' : 'connectionString']);
    }
    // The users plugin set up already (mounted in code, as the marketplace's own server does) never reads the stores:
    // refused (failed, with why) instead of loaded and unused
    if (context.builder.installedPlugins.some((p) => p.id === '@qodalis/cli-server-plugin-users')) {
        throw new Error('the users plugin is set up in code before its stores: pass createPostgresUsersStores() to CliUsersBuilder, or add users and users-postgres with builder.addPlugin');
    }
    const schema = String(provider.value('settings', 'schema') ?? '').trim();
    const tablePrefix = String(provider.value('settings', 'tablePrefix') ?? '').trim();
    const stores = createPostgresUsersStores(pool ?? connectionString, { ...(schema ? { schema } : {}), ...(tablePrefix ? { tablePrefix } : {}) });
    try {
        await stores.init();
    } catch (err) {
        await stores.close().catch(() => undefined);
        throw err;
    }
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('users-postgres pool', () => stores.close());
    context.services.set(USERS_STORES_SERVICE, stores);
    context.services.set(IDENTITY_STORE_SERVICE, stores.identityStore);
    return undefined;
}
