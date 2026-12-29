/**
 * The entry point of the databases plugin (`qodalis.entry`, `builder.addPlugin`): the server's SQL connections, shown with
 * their size, load, largest tables and migrations on the Console, in the terminal (`databases`), over MCP and at
 * `/api/v1/qcli/databases`. It loads before the plugins that use it (`CLI_PLUGIN_LOAD_ORDER.CORE`) and is shared as the
 * `databases` service (`CliDatabases`: `database(name?)` gives the migration runner of any SQL connection, opened on first
 * use; filesystem-sqlite and others add theirs). The setting `connection` is the database the migrations folder and
 * "apply on startup" apply to. In code, `configure(builder)` adds the host's own databases (pools, migration sources); they
 * are listed as opaque connections. The driver (`pg`, `mysql2`, `mssql`, `better-sqlite3`) comes from the plugin's folder or
 * the server's. A host that loads it before the connections service exists gets the single database of the old settings.
 */
import { createRequire } from 'module';
import { mkdirSync } from 'fs';
import { dirname, isAbsolute, join } from 'path';
import {
    addConfigHints,
    connectionTarget,
    describeConnectionError,
    preflightConnection,
    type CliConfigSettingDefinition,
    type CliConnectionTester,
    type CliPluginContext,
    type CliPluginEntryInfo,
    type CliPluginEntryResult,
    type CliResolvedConnection,
    type ICliAuditStore,
} from '@qodalis/cli-server-abstractions';
import { CliDatabasesBuilder } from './builder';
import type { CliDatabasesConnections } from './databases';
import { sqlFolderSource } from './sources';
import { mssqlConnection, mysqlConnection, postgresConnection, sqliteConnection, type CliSqlConnection, type CliSqlDialect } from './connection';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: CliPluginEntryInfo = { id: 'databases', package: '@qodalis/cli-server-plugin-databases', title: 'Databases', icon: '🗄️' };

/** Before the plugins that keep their data in it (`CLI_PLUGIN_LOAD_ORDER.CORE`). */
export const order = 30;

/** The settings of a server with connections (code options of the same keys are their defaults; `configure` and `auditStore` are read from code only). */
export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'connection',
        label: 'Database',
        description: 'The database the migrations folder and "apply on startup" apply to; empty: the default SQL connection',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (needs a connection)', legacy: { from: 'connectionString', typeFrom: 'dialect', typeDefault: 'postgres', nameFrom: 'name', nameDefault: 'main' } },
        requiresRestart: true,
    },
    { key: 'migrationsFolder', label: 'Migrations folder', description: 'NNNN_name.up.sql / .down.sql files (relative: the plugin data folder); empty: none', type: 'string', default: '', requiresRestart: true, validation: { max: 500 } },
    { key: 'applyOnStartup', label: 'Apply on startup', description: 'Pending migrations run when the server starts', type: 'boolean', default: false, requiresRestart: true },
];

/** Form of the settings: placeholders (keys and stored values unchanged). */
addConfigHints(settings, {
    migrationsFolder: { placeholder: 'migrations' },
});

/** The settings of a server without connections (a host that loads the plugin before the connections service exists): one database. */
export const legacySettings: CliConfigSettingDefinition[] = [
    { key: 'name', label: 'Name', description: 'The database in the API, the terminal and the Console', type: 'string', default: 'main', requiresRestart: true, validation: { required: true, pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' } },
    { key: 'dialect', label: 'Dialect', type: 'enum', default: 'postgres', requiresRestart: true, validation: { options: ['postgres', 'mysql', 'mssql', 'sqlite'] } },
    { key: 'connectionString', label: 'Connection', description: 'A connection string (postgres://, mysql://, mssql: Server=...), or the SQLite file (relative: the plugin data folder); kept as a secret', type: 'secret', required: true, requiresRestart: true },
    ...settings.slice(1),
];

/** A database driver: the plugin's own, else the server's (the working directory, the main module). */
export function requireDriver<T>(name: string): T {
    const attempts: Array<() => unknown> = [
        () => require(name),
        () => createRequire(join(process.cwd(), 'package.json'))(name),
        () => (require.main ? require.main.require(name) : undefined),
    ];
    for (const attempt of attempts) {
        try {
            const mod = attempt();
            if (mod) return mod as T;
        } catch {
            // the next place
        }
    }
    throw new CliDriverMissingError(name);
}

/** A database driver package that is not installed. */
export class CliDriverMissingError extends Error {
    /** The package to install (`pg`, `mysql2`, `mssql`, `better-sqlite3`). */
    readonly packageName: string;
    constructor(driver: string) {
        super(`the ${driver} driver is not installed (npm install ${driver} next to the server)`);
        this.name = 'CliDriverMissingError';
        this.packageName = driver.split('/')[0];
    }
}

/**
 * A connection from a dialect and its connection string (or SQLite file), without waiting for the server: a pool connects when first
 * used (SQL Server opens a connection per session from the pool's settings anyway).
 */
export function openConnectionSync(dialect: CliSqlDialect, connection: string, dataDir: string): { connection: CliSqlConnection; close: () => Promise<unknown> } {
    switch (dialect) {
        case 'postgres': {
            const { Pool } = requireDriver<{ Pool: new (c: { connectionString: string }) => Parameters<typeof postgresConnection>[0] & { end(): Promise<void> } }>('pg');
            const pool = new Pool({ connectionString: connection });
            return { connection: postgresConnection(pool), close: () => pool.end() };
        }
        case 'mysql': {
            const mysql = requireDriver<{ createPool(uri: string): Parameters<typeof mysqlConnection>[0] & { end(): Promise<void> } }>('mysql2/promise');
            const pool = mysql.createPool(connection);
            return { connection: mysqlConnection(pool), close: () => pool.end() };
        }
        case 'mssql': {
            const mssql = requireDriver<{ ConnectionPool: new (c: string) => Parameters<typeof mssqlConnection>[0] & { close(): Promise<void> } }>('mssql');
            const pool = new mssql.ConnectionPool(connection);
            return { connection: mssqlConnection(pool), close: () => pool.close() };
        }
        case 'sqlite': {
            const Database = requireDriver<new (file: string) => Parameters<typeof sqliteConnection>[0] & { close(): void }>('better-sqlite3');
            const target = isAbsolute(connection) || connection === ':memory:' ? connection : join(dataDir, connection);
            // A SQLite connection's file may sit in a folder nobody made yet (the connections folder of the data folder)
            if (target !== ':memory:') mkdirSync(dirname(target), { recursive: true });
            const db = new Database(target);
            return { connection: sqliteConnection(db), close: async () => db.close() };
        }
        default:
            throw new Error(`unknown dialect: ${String(dialect)}`);
    }
}

/** A connection from a dialect and its connection string (or SQLite file); SQL Server is connected before it returns. */
export async function openConnection(dialect: CliSqlDialect, connection: string, dataDir: string): Promise<{ connection: CliSqlConnection; close: () => Promise<unknown> }> {
    if (dialect !== 'mssql') return openConnectionSync(dialect, connection, dataDir);
    const mssql = requireDriver<{ ConnectionPool: new (c: string) => { connect(): Promise<Parameters<typeof mssqlConnection>[0] & { close(): Promise<void> }> } }>('mssql');
    const pool = await new mssql.ConnectionPool(connection).connect();
    return { connection: mssqlConnection(pool), close: () => pool.close() };
}

const VERSION_QUERIES: Record<CliSqlDialect, string> = {
    postgres: 'SELECT version() AS v',
    mysql: 'SELECT VERSION() AS v',
    mssql: 'SELECT @@VERSION AS v',
    sqlite: 'SELECT sqlite_version() AS v',
};

/** What tries a SQL connection: opens it with the driver, runs `SELECT 1` and the dialect's version query, closes it. */
export function sqlConnectionTester(dialect: CliSqlDialect, dataDir: string): CliConnectionTester {
    return async (resolved: CliResolvedConnection) => {
        const secrets = [
            resolved.connectionString,
            ...Object.entries(resolved.settings)
                .filter(([key, v]) => typeof v === 'string' && v.length >= 4 && /pass|key|secret|token|connectionstring/i.test(key))
                .map(([, v]) => v as string),
        ].filter((v): v is string => !!v);
        const scrub = (text: string): string => secrets.reduce((out, secret) => out.split(secret).join('••••'), text);
        if (!resolved.connectionString) return { ok: false, message: 'this connection has no connection string to open' };
        let opened: Awaited<ReturnType<typeof openConnection>> | undefined;
        try {
            opened = await openConnection(dialect, resolved.connectionString, dataDir);
            const version = await opened.connection.session(async (session) => {
                await session.query('SELECT 1');
                const rows = await session.query<{ v?: unknown }>(VERSION_QUERIES[dialect]);
                return rows[0]?.v === undefined || rows[0]?.v === null ? undefined : String(rows[0].v).split('\n')[0].slice(0, 200);
            });
            return { ok: true, ...(version ? { serverVersion: version } : {}) };
        } catch (err) {
            if (err instanceof CliDriverMissingError) return { ok: false, message: `the ${err.packageName} package is not installed` };
            // The driver's own error can be empty (a refused connection to localhost): when the host does not answer, say that
            return { ok: false, message: scrub((await preflightConnection(resolved)) ?? describeConnectionError(err, connectionTarget(resolved), 10)) };
        } finally {
            try {
                await opened?.close();
            } catch {
                // the test result is what counts
            }
        }
    };
}

type Shutdown = { onShutdown?(name: string, fn: () => unknown): void };

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const connections = context.connections as (typeof context.connections & Partial<CliDatabasesConnections>) | undefined;
    if (!connections || typeof connections.list !== 'function' || typeof connections.registerExternal !== 'function') return createLegacyPlugin(context);
    const provider = await context.settings({ title: 'Databases', description: 'The database the databases plugin migrates', settings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const configure = context.options.configure as ((builder: CliDatabasesBuilder) => void) | undefined;
    for (const dialect of ['postgres', 'mysql', 'mssql', 'sqlite'] as const) context.builder.addConnectionTester?.(dialect, sqlConnectionTester(dialect, context.dataDir));

    const builder = new CliDatabasesBuilder();
    const auditStore = context.options.auditStore as ICliAuditStore | undefined;
    if (auditStore) builder.setAuditStore(auditStore);

    // An upgrade that failed leaves the old settings stored: the old single database then runs as it did
    const legacyString = String(provider.legacyValue('connectionString') ?? '').trim();
    let legacyName: string | undefined;
    if (legacyString) {
        const dialect = String(provider.legacyValue('dialect') ?? 'postgres').trim() as CliSqlDialect;
        const opened = await openConnection(dialect, legacyString, context.dataDir);
        (context.restart as Shutdown).onShutdown?.('databases connection', opened.close);
        legacyName = String(provider.legacyValue('name') ?? 'main').trim() || 'main';
        builder.addDatabase(legacyName, { connection: opened.connection, applyOnStartup: provider.value('settings', 'applyOnStartup') === true });
        const folder = text('migrationsFolder');
        if (folder) builder.addSqlFolder(legacyName, isAbsolute(folder) ? folder : join(context.dataDir, folder));
    }
    // `none` (or empty with no default): no database to migrate; the plugin still hosts the stored connections the other plugins name
    if (typeof configure === 'function') configure(builder);
    const result = builder.build();
    result.databases.useConnections(connections as CliDatabasesConnections, (resolved) => openConnectionSync(resolved.type as CliSqlDialect, resolved.connectionString!, context.dataDir));

    // The migrations folder and "apply on startup" apply to the database the setting names (the default SQL connection when empty)
    const target = legacyName ? undefined : connections.forSetting('connection');
    const folder = text('migrationsFolder');
    await result.applyOnStartup();
    if (target && (folder || provider.value('settings', 'applyOnStartup') === true)) {
        const source = folder ? sqlFolderSource(isAbsolute(folder) ? folder : join(context.dataDir, folder), 'app') : undefined;
        if (target.opaque) {
            // A database added in code: its runner exists already
            const runner = result.databases.database(target.name);
            if (runner && source && !runner.sourceNames.includes(source.name)) runner.addSource(source);
        } else if (source) {
            result.databases.setSources(target.name, [source]);
        }
        if (provider.value('settings', 'applyOnStartup') === true) {
            const run = await result.databases.run(target.name, 'up', { trigger: 'startup', wait: true });
            if (run.status === 'failed') throw new Error(`migrations of ${target.name} failed: ${run.error}`);
        }
    }
    context.services.set('databases', result.databases);
    // The relay stamps this plugin's source: an outbox event is published as `databases`, whoever wrote the row
    const relay = context.eventRelay;
    if (relay) result.databases.setEventRelay(relay);
    result.databases.setLogger((message, error) => context.logger.warn(error ? `${message}: ${(error as Error)?.message ?? error}` : message));
    (context.restart as Shutdown).onShutdown?.('databases outbox', () => result.databases.dispose());
    return result;
}

/** The plugin of a server without the connections service: one database from the old settings (name, dialect, connection string). */
async function createLegacyPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({ title: 'Databases', description: 'The database the databases plugin shows and migrates', settings: legacySettings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const configure = context.options.configure as ((builder: CliDatabasesBuilder) => void) | undefined;
    const connectionString = text('connectionString');
    if (!connectionString && typeof configure !== 'function') return context.needsConfiguration(provider.missingRequired());

    const builder = new CliDatabasesBuilder();
    const auditStore = context.options.auditStore as ICliAuditStore | undefined;
    if (auditStore) builder.setAuditStore(auditStore);
    if (connectionString) {
        const dialect = (text('dialect') || 'postgres') as CliSqlDialect;
        const opened = await openConnection(dialect, connectionString, context.dataDir);
        (context.restart as Shutdown).onShutdown?.('databases connection', opened.close);
        const name = text('name') || 'main';
        builder.addDatabase(name, { connection: opened.connection, applyOnStartup: provider.value('settings', 'applyOnStartup') === true });
        const folder = text('migrationsFolder');
        if (folder) builder.addSqlFolder(name, isAbsolute(folder) ? folder : join(context.dataDir, folder));
    }
    if (typeof configure === 'function') configure(builder);
    const result = builder.build();
    await result.applyOnStartup();
    context.services.set('databases', result.databases);
    const relay = context.eventRelay;
    if (relay) result.databases.setEventRelay(relay);
    result.databases.setLogger((message, error) => context.logger.warn(error ? `${message}: ${(error as Error)?.message ?? error}` : message));
    (context.restart as Shutdown).onShutdown?.('databases outbox', () => result.databases.dispose());
    return result;
}
