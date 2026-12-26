import type { Router } from 'express';
import type { FlowStepType } from '@qodalis/cli-server-abstractions';
import type { CliConsoleModulePage, CliInstalledPlugin, ICliAuditStore, ICliEventBus, ICliModule } from '@qodalis/cli-server-abstractions';
import { CliMigrationRunner, type CliMigrationDatabaseOptions, type CliMigrationRun } from './runner';
import { codeSource, sqlFolderSource, type CliMigration, type CliMigrationSource } from './sources';
import { CliDatabases } from './databases';
import { createDatabasesController, DatabasesPermissions } from './controller';
import { createDatabasesFlowSteps } from './flow-steps';
import { CliDatabasesCommandProcessor } from './commands';
import { databasesInstalledPlugin } from './package-info';
import { DatabasesMcpToolProvider } from './mcp';
import { databasesConsolePage } from './console-page';
import { DATABASES_EVENTS } from './events';
import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

export const DATABASES_PREFIX = '/api/v1/qcli/databases';

/** The permissions the plugin adds to the server's catalog. */
export const DATABASES_PERMISSION_ENTRIES = [
    { name: DatabasesPermissions.Read, description: 'See databases, their stats and migrations', group: 'Databases' },
    { name: DatabasesPermissions.Migrate, description: 'Apply and roll back database migrations', group: 'Databases' },
    { name: DatabasesPermissions.Query, description: 'Run read-only queries on a connection', group: 'Databases' },
];

export interface CliDatabasesPluginResult {
    /** What this copy runs of the plugin's background work, for its heartbeat (contract 29.1). */
    copyRuns?: { jobs?: () => boolean | null; flows?: () => boolean | null; outbox?: () => boolean | null };
    prefix: typeof DATABASES_PREFIX;
    router: Router;
    /** `databases:read` for GET, `databases:migrate` for up and down (enforced on a protected server). */
    routePermissions: Array<{ path: string; read: string; write: string }>;
    /** The `databases` terminal commands, registered by `mountPlugin`. */
    module: ICliModule;
    /** `databases:read` and `databases:migrate`, added to the server's permission catalog by `mountPlugin`. */
    permissions: Array<{ name: string; description: string; group: string }>;
    installedPlugin: CliInstalledPlugin;
    /** The events the plugin publishes, added to the server's event catalog (`GET /api/v1/qcli/events/catalog`) when mounted. */
    events: CliEventDeclaration[];
    /** The databases page of the Qodalis Console and its Overview cards (`/qcli/databases`), when its build is there. */
    consolePages: CliConsoleModulePage[];
    /** @deprecated Use `consolePages`; the same pages, for servers built before the rename. */
    dashboardPages: CliConsoleModulePage[];
    /** The `databases_*` and `migrations_*` MCP tools, served when the server's MCP endpoint is on. */
    mcpProviders: DatabasesMcpToolProvider[];
    /** The registered databases: stats, migration runs, status and history from code. */
    databases: CliDatabases;
    /** Shared with the flows plugin as the service `flows.steps:databases`. */
    flowSteps: { plugin: 'databases'; steps: FlowStepType[] };
    setEventBus(eventBus: ICliEventBus): void;
    /** Receives the server's plugin services when mounted: each database is listed in the health list (`databases:<name>`). */
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** Where the event outboxes publish (the server hands it `events.relay`). */
    setEventRelay(relay: import('@qodalis/cli-server-abstractions').CliEventRelay): void;
    /**
     * Applies the pending migrations of the databases marked `applyOnStartup`, one after another, waiting for
     * another process's run; rejects with the first failure. Await it before the server listens.
     */
    applyOnStartup(): Promise<CliMigrationRun[]>;
}

/**
 * The databases plugin: the server's relational databases (PostgreSQL, MySQL, SQL Server, SQLite) with their size,
 * load and largest tables, and their migrations: versioned schema changes applied under a lock, recorded in
 * `QcliMigrations` / `QcliMigrationRuns`, and shown, run and rolled back from the Console, the terminal
 * (`databases`), MCP and the API at `/api/v1/qcli/databases`.
 *
 * @example
 * ```ts
 * const databases = new CliDatabasesBuilder()
 *     .addDatabase('main', { connection: postgresConnection(pool), applyOnStartup: true })
 *     .addSqlFolder('main', './migrations')
 *     .build();
 * await databases.applyOnStartup();
 * mountPlugin(databases);
 * ```
 */
export class CliDatabasesBuilder {
    private readonly databases: Array<{ name: string; options: CliMigrationDatabaseOptions; sources: CliMigrationSource[] }> = [];
    private auditStore?: ICliAuditStore;
    private consoleDir?: string | false;

    /** Registers a database (its name is used in the API, the terminal and the Console). */
    addDatabase(name: string, options: CliMigrationDatabaseOptions): this {
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) throw new Error(`invalid database name: ${name}`);
        if (this.databases.some((d) => d.name === name)) throw new Error(`database already added: ${name}`);
        this.databases.push({ name, options, sources: [] });
        return this;
    }

    /** Adds a source of migrations to a database; sources apply in the order they were added. */
    addSource(database: string, source: CliMigrationSource): this {
        const db = this.databases.find((d) => d.name === database);
        if (!db) throw new Error(`unknown database: ${database}`);
        db.sources.push(source);
        return this;
    }

    /** Migrations from `NNNN_name.up.sql` / `.down.sql` files in `directory` (source `app` unless named). */
    addSqlFolder(database: string, directory: string, sourceName = 'app'): this {
        return this.addSource(database, sqlFolderSource(directory, sourceName));
    }

    /** Migrations given in code, as source `sourceName` (how plugins ship their schema). */
    addMigrations(database: string, sourceName: string, migrations: readonly CliMigration[]): this {
        return this.addSource(database, codeSource(sourceName, migrations));
    }

    /** Writes every run to the audit log (`migrations.up` / `migrations.down`), e.g. the users plugin's store. */
    setAuditStore(store: ICliAuditStore): this {
        this.auditStore = store;
        return this;
    }

    /**
     * Where the Console's databases page is (`@qodalis/console-module-databases`'s build); by default the
     * copy next to the plugin, else the installed package. `false` leaves the page out.
     */
    setConsoleDir(dir: string | false): this {
        this.consoleDir = dir;
        return this;
    }

    /** @deprecated Use {@link setConsoleDir}. */
    setDashboardDir(dir: string | false): this {
        return this.setConsoleDir(dir);
    }

    build(): CliDatabasesPluginResult {
        const databases = new CliDatabases();
        for (const db of this.databases) {
            const runner = new CliMigrationRunner(db.name, db.options);
            for (const source of db.sources) runner.addSource(source);
            databases.add(runner);
        }
        databases.setAuditStore(this.auditStore);
        const processor = new CliDatabasesCommandProcessor(databases);
        const page = databasesConsolePage(this.consoleDir);
        return {
            prefix: DATABASES_PREFIX,
            router: createDatabasesController(databases),
            routePermissions: [{ path: DATABASES_PREFIX, read: DatabasesPermissions.Read, write: DatabasesPermissions.Migrate }],
            module: {
                name: 'databases',
                version: databasesInstalledPlugin.version ?? '1.0.0',
                description: 'Databases: size, load, largest tables and migrations',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '🗄️',
                processors: [processor],
            },
            permissions: DATABASES_PERMISSION_ENTRIES,
            installedPlugin: databasesInstalledPlugin,
            events: DATABASES_EVENTS,
            consolePages: page ? [page] : [],
            dashboardPages: page ? [page] : [],
            mcpProviders: [new DatabasesMcpToolProvider(databases)],
            databases,
            copyRuns: { outbox: () => databases.outboxRunning() },
            flowSteps: { plugin: 'databases', steps: createDatabasesFlowSteps(() => databases) },
            setServices: (services) => databases.setHealthServices(services),
            setEventBus: (bus) => databases.setEventBus(bus),
            setEventRelay: (relay) => databases.setEventRelay(relay),
            applyOnStartup: async () => {
                const runs: CliMigrationRun[] = [];
                for (const db of this.databases.filter((d) => d.options.applyOnStartup)) {
                    const run = await databases.run(db.name, 'up', { trigger: 'startup', wait: true });
                    runs.push(run);
                    if (run.status === 'failed') throw new Error(`migrations of ${db.name} failed: ${run.error}`);
                }
                return runs;
            },
        };
    }
}
