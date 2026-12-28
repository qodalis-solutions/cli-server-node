import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import { createReportsChoices } from './choices';
import { randomBytes } from 'crypto';
import { join } from 'path';
import type { Router } from 'express';
import type { FlowStepType } from '@qodalis/cli-server-abstractions';
import { createReportsFlowSteps } from './flow-steps';
import type { AuditEntry, CliAttentionItemInput, CliConsoleModulePage, CliInstalledPlugin, ICliDataExplorerService, ICliEventBus, ICliModule } from '@qodalis/cli-server-abstractions';
import type { CliDatabases, CliMigrationSource, CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { CliReportsCommandProcessor } from './commands';
import { SOURCE_ATTENTION_KIND } from './definition-manager';
import { definitionDirectory, definitionFiles, definitionPackage, definitionsFromConfig as configSource, definitionUrl, type DefinitionSourceOptions, type DirectorySourceOptions, type FilesSourceOptions, type PackageSourceOptions, type UrlSourceOptions } from './definition-sources';
import type { ReportsTerminalEnv, TerminalPermission } from './wizard';
import { reportsConsolePage } from './console-page';
import { REPORTS_FILES_PREFIX, REPORTS_PERMISSION_ENTRIES, REPORTS_PREFIX, createReportsController, createReportsFilesRouter } from './controller';
import { ReportsMcpToolProvider } from './mcp';
import { MemoryReportsStore } from './memory-store';
import type { ICliReports, IReportDataProvider, IReportDefinitionSource, IReportExporter, ReportDataSourceHandler, ReportDataSourceMeta } from './model';
import { reportsInstalledPlugin } from './package-info';
import type { ICliReportDelivery } from './records';
import { DEFAULT_SETTINGS, ReportsService, type ReportsJobScheduler, type ReportsMessaging, type ReportsSettings, type SettingsSources } from './service';
import { SqlReportsStore, type ReportsTableOptions } from './sql-store';
import type { ReportsStore } from './store';
import { REPORTS_EVENTS } from './events';
import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

export { REPORTS_PREFIX, REPORTS_FILES_PREFIX, REPORTS_PERMISSION_ENTRIES };

/** Plugins that load before reports share `reports.definitions:<id>` (a function taking `ICliReports`); reports calls it once it exists. */
export const REPORTS_DEFINITIONS_PREFIX = 'reports.definitions:';
/** A plugin shares a definition source as `reports.definitionSources:<sourceId>` (an `IReportDefinitionSource`, or a function taking `ICliReports` and returning one). */
export const REPORTS_DEFINITION_SOURCES_PREFIX = 'reports.definitionSources:';
/** Plugins that load before reports share a data provider as `reports.providers:<providerId>` (an `IReportDataProvider`, or a function taking `ICliReports` and returning one). */
export const REPORTS_PROVIDERS_PREFIX = 'reports.providers:';

export interface CliReportsPluginResult {
    /** The choice providers of the plugin, registered by `mountPlugin`. */
    choices: CliChoiceRegistration[];
    /** The admin API (`/api/v1/qcli/reports`). */
    prefix: typeof REPORTS_PREFIX;
    router: Router;
    /** Any signed-in caller with `reports:read` reaches the API; the service checks `reports:run`, `write`, `schedule` and `admin` per action. */
    routePermissions: Array<{ path: string; read: string; write: string }>;
    /** The signed file links (`/api/qcli/reports/files/{token}`), served without sign-in. */
    assetRoutes: Array<{ prefix: string; handler: Router }>;
    publicRoutes: string[];
    /** Shared with the flows plugin as the service `flows.steps:reports`. */
    flowSteps: { plugin: 'reports'; steps: FlowStepType[] };
    /** The `reports` terminal command. */
    module: ICliModule;
    permissions: Array<{ name: string; description: string; group: string }>;
    installedPlugin: CliInstalledPlugin;
    /** The events the plugin publishes, added to the server's event catalog (`GET /api/v1/qcli/events/catalog`) when mounted. */
    events: CliEventDeclaration[];
    consolePages: CliConsoleModulePage[];
    mcpProviders: ReportsMcpToolProvider[];
    /** The "needs attention" contributor of definition sources that failed to load (kind `reports.source`). */
    attentionProviders: Array<{ name: string; getAsync(): CliAttentionItemInput[] }>;
    service: ReportsService;
    store: ReportsStore;
    /** Resolves once the store is ready and the background work has started; rejects when the schema fails. */
    ready: Promise<void>;
    /** Fields of `GET /capabilities`. */
    capabilities(): Record<string, unknown>;
    setEventBus(eventBus: ICliEventBus): void;
    /** The server's permission catalog, offered by `reports create` for `requiredPermission`. */
    setPermissionCatalog(catalog: { all(): TerminalPermission[] }): void;
    dispose(): void;
}

/**
 * The reports plugin for code: reports, data sources, exporters and a delivery hook, kept in memory or in a database of
 * the databases plugin.
 *
 * @example
 * ```ts
 * mountPlugin(
 *     new CliReportsBuilder()
 *         .useDatabase(databases, 'main')
 *         .useJobs(jobsPlugin.scheduler)
 *         .addDataSource('app.stats', async (params, ctx) => rows)
 *         .addReport({ id: 'app.users', title: 'Users', parameters: [], datasets: [{ id: 'd', source: { provider: 'code', source: 'app.stats' } }], blocks: [] })
 *         .build(),
 * );
 * ```
 */
export class CliReportsBuilder {
    private store?: ReportsStore;
    private readonly reports: Array<Parameters<ICliReports['add']>[0]> = [];
    private readonly dataSources = new Map<string, { handler: ReportDataSourceHandler; info?: ReportDataSourceMeta }>();
    private readonly dataProviders: IReportDataProvider[] = [];
    private readonly exporters: IReportExporter[] = [];
    private delivery?: ICliReportDelivery;
    private settingsFn: () => ReportsSettings = () => DEFAULT_SETTINGS;
    private filesDirPath?: string;
    private secret?: string;
    private baseUrl?: string;
    private scheduler?: ReportsJobScheduler;
    private workPollMs?: number;
    private waitPollMs?: number;
    private deFn: () => ICliDataExplorerService | undefined = () => undefined;
    private fileReader: () => ((path: string) => Promise<string>) | undefined = () => undefined;
    private messagingFn: () => ReportsMessaging | undefined = () => undefined;
    private servicesFn?: () => Record<string, unknown> | undefined;
    private auditFn?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>;
    private logger?: { warn(m: string): void };
    private clock?: () => Date;
    private consoleDir?: string | false;
    private backgroundWork = true;
    private bus?: ICliEventBus;
    private startups: Array<(reports: ICliReports) => void> = [];
    private readonly definitionSources: IReportDefinitionSource[] = [];
    private settingsSources?: () => SettingsSources;
    private stateDirPath?: string;
    private debounceMs?: number;

    useMemory(): this {
        this.store = new MemoryReportsStore();
        return this;
    }

    /** Keeps definitions, runs, schedules and favorites in the tables of a database of the databases plugin (`QcliReport*`, migration source `qcli-reports`). */
    useDatabase(databases: CliDatabases | { databases: CliDatabases }, name = 'main', options: ReportsTableOptions = {}): this {
        const set = 'databases' in databases && typeof (databases as { database?: unknown }).database !== 'function' ? (databases as { databases: CliDatabases }).databases : (databases as CliDatabases);
        const runner = set.database(name);
        if (!runner) throw new Error(`unknown database: ${name}`);
        const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
        const store = new SqlReportsStore({ connection: runner.connection, ...history, ...options, history });
        try {
            runner.addSource(store.migrationSource);
        } catch {
            // already added
        }
        this.store = store;
        return this;
    }

    useConnection(connection: CliSqlConnection, options: ReportsTableOptions = {}): this {
        this.store = new SqlReportsStore({ connection, ...options });
        return this;
    }

    useStore(store: ReportsStore): this {
        this.store = store;
        return this;
    }

    /** A code report (saved nowhere; shown with origin `code`). */
    addReport(definition: Parameters<ICliReports['add']>[0]): this {
        this.reports.push(definition);
        return this;
    }

    /** A definition source (contract 2026-12-20): `load()` returns the whole set, the plugin diffs it. Reports of a `code`-mode source are read-only; `seed` imports new ids once as UI reports. */
    addDefinitionSource(source: IReportDefinitionSource): this {
        this.definitionSources.push(source);
        return this;
    }

    /** Reports from configuration: an array of definitions, one definition, `{ definitions }`, or an object of definitions by key. A function is read again on every load. */
    definitionsFromConfig(value: unknown | (() => unknown), options: DefinitionSourceOptions = {}): this {
        return this.addDefinitionSource(configSource(value, options));
    }

    /** Reports from JSON files by path or glob (`*`, `**`, `?`), relative to `baseDir` (default the current directory); watched for changes. */
    addDefinitionFiles(patterns: string | string[], options: FilesSourceOptions = {}): this {
        return this.addDefinitionSource(definitionFiles(Array.isArray(patterns) ? patterns : [patterns], options));
    }

    /** Reports from every `*.json` file of a directory (with `recursive`, its sub-directories too); watched for changes. */
    addDefinitionDirectory(dir: string, options: DirectorySourceOptions = {}): this {
        return this.addDefinitionSource(definitionDirectory(dir, options));
    }

    /** Reports a package ships in its `reports/` folder (a package name), or in a directory. */
    addPackageDefinitions(packageNameOrDir: string, options: PackageSourceOptions = {}): this {
        return this.addDefinitionSource(definitionPackage(packageNameOrDir, options));
    }

    /** Reports at an https URL, refreshed every `refreshMinutes` (default 15); the last good copy is kept in the state directory. */
    addDefinitionUrl(url: string, options: UrlSourceOptions = {}): this {
        return this.addDefinitionSource(definitionUrl(url, options));
    }

    /** The sources the plugin's settings describe (`definitionFiles`, ...), asked again by `service.refreshSettingsSources()`. */
    useSettingsSources(factory: () => SettingsSources): this {
        this.settingsSources = factory;
        return this;
    }

    /** The plugin's own directory for state (the url source's last good copy, the ids seeded with a database store). */
    stateDir(dir: string): this {
        this.stateDirPath = dir;
        return this;
    }

    /** Milliseconds a file change waits before a source reloads (default 500). */
    watchDebounce(ms: number): this {
        this.debounceMs = ms;
        return this;
    }

    /** A code data source: datasets with `source: { provider: 'code', source: id }`. `info` names it and declares the parameters it understands. */
    addDataSource(id: string, handler: ReportDataSourceHandler, info?: ReportDataSourceMeta): this {
        this.dataSources.set(id, { handler, info });
        return this;
    }

    /** A data provider (contract section 5a); one with the same id as an earlier replaces it. */
    addDataProvider(provider: IReportDataProvider): this {
        this.dataProviders.push(provider);
        return this;
    }

    addExporter(exporter: IReportExporter): this {
        this.exporters.push(exporter);
        return this;
    }

    /** The host's own delivery for schedules with `delivery: { kind: 'hook' }`. */
    useDelivery(delivery: ICliReportDelivery | undefined): this {
        this.delivery = delivery;
        return this;
    }

    /** Reads `maxRows`, `timeoutSeconds` and `runRetentionDays` when needed (the plugin's settings). */
    useSettings(settings: () => ReportsSettings): this {
        this.settingsFn = settings;
        return this;
    }

    /** Where export files are kept (`<dir>/<runId>/<name>`). */
    filesDir(dir: string): this {
        this.filesDirPath = dir;
        return this;
    }

    /** The HMAC key of download links (default: random per process, so links stop working at a restart). */
    linkSecret(secret: string): this {
        this.secret = secret;
        return this;
    }

    /** `https://example.com`: links in messages are this + the files path. */
    publicBaseUrl(url: string): this {
        this.baseUrl = url;
        return this;
    }

    /** The jobs plugin's scheduler: each enabled schedule is the job `reports:schedule:<id>`. Without it schedules answer 409 `jobs_unavailable`. */
    useJobs(scheduler: ReportsJobScheduler | undefined): this {
        this.scheduler = scheduler;
        return this;
    }

    /** The data explorer service (`context.services.get('data-explorer')`), read when a dataset runs. */
    useDataExplorer(service: ICliDataExplorerService | (() => ICliDataExplorerService | undefined) | undefined): this {
        this.deFn = typeof service === 'function' ? service : () => service;
        return this;
    }

    /** Reads a file of the server's filesystem storage (`reports create --query-file`); the getter answers undefined when there is none, and that flag is refused. */
    useFileReader(reader: () => ((path: string) => Promise<string>) | undefined): this {
        this.fileReader = reader;
        return this;
    }

    /** The messaging service, read when a schedule delivers. */
    useMessaging(service: ReportsMessaging | (() => ReportsMessaging | undefined) | undefined): this {
        this.messagingFn = typeof service === 'function' ? service : () => service;
        return this;
    }

    /** The services handed to handler data sources (`context.services`). */
    useServices(services: () => Record<string, unknown> | undefined): this {
        this.servicesFn = services;
        return this;
    }

    setAudit(audit: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>): this {
        this.auditFn = audit;
        return this;
    }

    setLogger(logger: { warn(m: string): void } | undefined): this {
        this.logger = logger;
        return this;
    }

    setClock(now: () => Date): this {
        this.clock = now;
        return this;
    }

    /** Runs a function with the service right after it is built (plugins that ship reports). */
    onStart(fn: (reports: ICliReports) => void): this {
        this.startups.push(fn);
        return this;
    }

    /** Milliseconds between looks at the work handed to this process (default 5000; 0: no timer). */
    workPoll(ms: number): this {
        this.workPollMs = ms;
        return this;
    }

    /** Milliseconds a waiting caller looks at a run handed to a worker (default 1000). */
    waitPoll(ms: number): this {
        this.waitPollMs = ms;
        return this;
    }

    /** Whether this process runs the background work: schedule jobs and the retention cleanup (default true). Split API and worker: false in the API. */
    background(enabled = true): this {
        this.backgroundWork = enabled;
        return this;
    }

    setConsoleDir(dir: string | false): this {
        this.consoleDir = dir;
        return this;
    }

    build(): CliReportsPluginResult {
        const store = this.store ?? new MemoryReportsStore();
        const service = new ReportsService({
            store,
            filesDir: this.filesDirPath ?? join(process.cwd(), 'qcli-data', 'reports', 'files'),
            linkSecret: this.secret ?? randomBytes(32).toString('hex'),
            linkSecretConfigured: this.secret !== undefined,
            settings: this.settingsFn,
            now: this.clock,
            logger: this.logger,
            audit: this.auditFn,
            dataExplorer: this.deFn,
            messaging: this.messagingFn,
            services: this.servicesFn,
            eventBus: () => this.bus,
            scheduler: this.scheduler,
            background: this.backgroundWork,
            delivery: this.delivery,
            publicBaseUrl: this.baseUrl,
            stateDir: this.stateDirPath,
            watchDebounceMs: this.debounceMs,
            workPollMs: this.workPollMs,
            waitPollMs: this.waitPollMs,
        });
        for (const [id, s] of this.dataSources) service.addDataSource(id, s.handler, s.info);
        for (const p of this.dataProviders) service.addDataProvider(p);
        for (const e of this.exporters) service.addExporter(e);
        for (const r of this.reports) service.add(r);
        service.withSource('plugins', () => {
            for (const fn of this.startups) fn(service);
        });
        for (const source of this.definitionSources) service.addDefinitionSource(source);
        if (this.settingsSources) service.useSettingsSources(this.settingsSources);
        const ready = service.start();
        ready.catch((err) => this.logger?.warn(`reports: startup failed: ${String(err)}`));
        let catalog: { all(): TerminalPermission[] } | undefined;
        const terminalEnv: ReportsTerminalEnv = { permissions: () => catalog?.all(), readFile: this.fileReader };
        const page = reportsConsolePage(this.consoleDir);
        return {
            prefix: REPORTS_PREFIX,
            router: createReportsController(service),
            routePermissions: [{ path: REPORTS_PREFIX, read: 'reports:read', write: 'reports:read' }],
            assetRoutes: [{ prefix: REPORTS_FILES_PREFIX, handler: createReportsFilesRouter(service) }],
            publicRoutes: [`GET ${REPORTS_FILES_PREFIX}/*`],
            flowSteps: { plugin: 'reports', steps: createReportsFlowSteps(() => service) },
            module: {
                name: 'reports',
                version: reportsInstalledPlugin.version ?? '1.0.0',
                description: 'Reports: run, export and schedule reports',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '📊',
                processors: [new CliReportsCommandProcessor(service, terminalEnv)],
            },
            permissions: REPORTS_PERMISSION_ENTRIES,
            installedPlugin: reportsInstalledPlugin,
            events: REPORTS_EVENTS,
            consolePages: page ? [page] : [],
            mcpProviders: [new ReportsMcpToolProvider(service)],
            attentionProviders: [{ name: SOURCE_ATTENTION_KIND, getAsync: () => service.definitionSources.attention() }],
            choices: createReportsChoices(() => service),
            service,
            store,
            ready,
            capabilities: () => service.capabilities(),
            setPermissionCatalog: (c) => {
                catalog = c;
            },
            setEventBus: (bus) => {
                this.bus = bus;
                service.attachEventBus(bus);
            },
            dispose: () => service.dispose(),
        };
    }
}
