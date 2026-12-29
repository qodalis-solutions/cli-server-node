import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import { createJobsChoices } from './choices';
import {
    ICliJob,
    ICliConfigProvider,
    ICliConfigStore,
    CliJobOptions,
    ICliJobStorageProvider,
    CliInstalledPlugin,
    CliEventBroadcastFn,
    CliConsoleModulePage,
    ICliEventBus,
    resolveCliEventBus,
} from '@qodalis/cli-server-abstractions';
import { Router } from 'express';
import type { CliNormalizedDeclaration, AuditEntry, CliAttentionItemInput, CliPluginCommandExecutor, CliPluginLogger, GuardedFetchFn, ICliModule, ICliNotifications } from '@qodalis/cli-server-abstractions';
import { COMMANDS_EXECUTOR_SERVICE } from '@qodalis/cli-server-abstractions';
import type { CliDatabases, CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { CliJobsCommandProcessor } from './definitions/commands';
import { createJobDefinitionsController } from './definitions/controller';
import { JobFileSources, jobDirectory, jobFiles, packageJobs, type IJobDefinitionSource, type JobFilesOptions } from './definitions/files';
import { JsonJobDefinitionStore } from './definitions/json-store';
import { JobDefinitionsMcpToolProvider } from './definitions/mcp';
import type { JobsFlowsService } from './definitions/runtime-job';
import { JobDefinitionsService } from './definitions/service';
import { SqlJobDefinitionStore, type JobsTableOptions } from './definitions/sql-store';
import { MemoryJobDefinitionStore, type ICliJobDefinitionStore } from './definitions/store';
import { createJobsAttentionProvider } from './jobs-attention';
import type { FlowStepType, ICliAttentionProvider } from '@qodalis/cli-server-abstractions';
import { createJobsFlowSteps } from './flow-steps';
import { CliJobScheduler, CliJobsOptions } from './cli-job-scheduler';
import { InMemoryJobStorageProvider } from './in-memory-job-storage-provider';
import { createCliJobsController } from './cli-jobs-controller';
import { jobsInstalledPlugin } from './package-info';
import { jobsConsolePage } from './console-page';
import { createJobsConfigProvider } from './jobs-config-provider';
import { JOBS_EVENTS, JOB_DEFINITION_EVENTS } from './events';
import type { CliEventDeclaration, CliEventSubscribersRegistrar } from '@qodalis/cli-server-abstractions';

export interface CliJobsPluginResult {
    /** The choice providers of the plugin, registered by `mountPlugin`. */
    choices: CliChoiceRegistration[];
    /** Default mount prefix for this plugin. */
    prefix: '/api/v1/qcli/jobs';
    /** Express router for the jobs API. */
    router: Router;
    /** The job scheduler instance. Call `start()` / `stop()` to manage its lifecycle. */
    scheduler: CliJobScheduler;
    /** This package, listed among the server's installed plugins by `mountPlugin`. */
    installedPlugin: CliInstalledPlugin;
    /** The events the plugin publishes, added to the server's event catalog (`GET /api/v1/qcli/events/catalog`) when mounted. */
    events: CliEventDeclaration[];
    /** The Qodalis Console's Jobs page and Overview cards (`/qcli/modules/jobs`), when the package carries its build. */
    consolePages: CliConsoleModulePage[];
    /** @deprecated Use `consolePages`; the same pages, for servers built before the rename. */
    dashboardPages: CliConsoleModulePage[];
    /** The `jobs` config provider (history retention defaults), registered by `mountPlugin`. */
    configProviders: ICliConfigProvider[];
    /**
     * Publishes the job events on `eventBus` unless `build()` was given a bus or a
     * broadcast function. `mountPlugin` calls it with the server's bus.
     */
    setEventBus(eventBus: ICliEventBus): void;
    /** The server's handle on the subscribers registry (`GET /events/subscribers`): registers what the group `jobs.events` does. `mountPlugin` calls it. */
    setEventSubscribers(registrar: CliEventSubscribersRegistrar): void;
    /** The failing-jobs contributor of "needs attention" (`GET /api/v1/qcli/attention`), registered by `mountPlugin`. */
    attentionProviders: ICliAttentionProvider[];
    /** The step `jobs.trigger`, for the flows plugin (the server shares it as `flows.steps:jobs`). */
    flowSteps: { plugin: 'jobs'; steps: FlowStepType[] };
    /** Jobs defined at runtime (the Console, API, terminal and files): `/api/v1/qcli/jobs/definitions`. */
    definitions: JobDefinitionsService;
    /** The sources of job files (`addJobFiles`, `addJobDirectory`, the settings). */
    sources: JobFileSources;
    /** Resolves once the stored definitions are registered and the job files loaded; rejects when a source with `failOnError` fails or the store cannot be read. */
    /** What this copy runs of the plugin's background work, for its heartbeat (contract 29.1). */
    copyRuns?: { jobs?: () => boolean | null; flows?: () => boolean | null; outbox?: () => boolean | null };
    ready: Promise<void>;
    /** The `jobs` terminal command (`jobs list`, `jobs definitions ...`). */
    module: ICliModule;
    /** The `jobs_definitions_*` MCP tools. */
    mcpProviders: JobDefinitionsMcpToolProvider[];
    /** The server's plugin services (`commands.executor`, `flows`), looked up when a runtime job runs; `mountPlugin` calls it. */
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** The server's notifications (a failing job with `notify_on_failure`, a broken job file); `mountPlugin` calls it. */
    setNotifications(notifications: ICliNotifications | undefined): void;
    /** Stops watching job files and listening to events. */
    dispose(): Promise<void>;
}

/**
 * Fluent builder for configuring the jobs plugin independently of the core CLI server.
 *
 * @example
 * ```ts
 * import { CliJobsBuilder } from '@qodalis/cli-server-plugin-jobs';
 *
 * const jobsPlugin = new CliJobsBuilder()
 *     .addJob(new SampleHealthCheckJob(), { name: 'health-check', interval: '30s' })
 *     .build(eventBus); // or build() and mountPlugin(jobsPlugin), which hands it the server's bus
 *
 * app.use('/api/v1/qcli/jobs', jobsPlugin.router);
 * await jobsPlugin.scheduler.start();
 * ```
 */
export class CliJobsBuilder {
    private readonly _jobs: Array<{ job: ICliJob; options: CliJobOptions }> = [];
    private _storageProvider?: ICliJobStorageProvider;
    private readonly _options: CliJobsOptions;
    private _consoleDir?: string | false;
    private _configStore?: ICliConfigStore;
    private _definitionStore?: ICliJobDefinitionStore;
    private _dataDir?: string;
    private readonly _fileSources: IJobDefinitionSource[] = [];
    private _settingsSources?: () => { signature: string; sources: IJobDefinitionSource[] };
    private _executor?: () => CliPluginCommandExecutor | undefined;
    private _flows?: () => JobsFlowsService | undefined;
    private _notifications?: () => ICliNotifications | undefined;
    private _httpAllowedHosts: () => string[] = () => [];
    private _fetch?: GuardedFetchFn;
    private _audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    private _logger?: CliPluginLogger;
    private _sourceDebounceMs?: number;

    /**
     * @param options The plugin's options, e.g. the history retention:
     *   `new CliJobsBuilder({ history: { maxAge: '30d', maxRunsPerJob: 500 } })`.
     */
    constructor(options: CliJobsOptions = {}) {
        this._options = { ...options };
    }

    /**
     * Set the history retention (opt-in): `maxAge`, `maxRunsPerJob`, `failedMaxAge`,
     * `failedMaxRunsPerJob` and `pruneInterval` (default 1 day), applied by the built-in
     * `jobs:prune-history` job. A job's own `history` options replace them for that job.
     */
    setHistory(history: CliJobsOptions['history']): CliJobsBuilder {
        this._options.history = history;
        return this;
    }

    /**
     * Register a job to be managed by the scheduler.
     */
    addJob(job: ICliJob, options: CliJobOptions): CliJobsBuilder {
        this._jobs.push({ job, options });
        return this;
    }

    /**
     * Set a custom storage provider for job state and execution history.
     * If not set, an in-memory provider will be used.
     */
    setStorageProvider(provider: ICliJobStorageProvider): CliJobsBuilder {
        this._storageProvider = provider;
        return this;
    }

    /**
     * Keeps the `jobs` config provider's changes in `store` (its own store) instead of the server's default
     * one; the host's store for the provider's id (`config.stores`, `builder.setConfigStore(store, id)`) still wins.
     */
    setConfigStore(store: ICliConfigStore | undefined): CliJobsBuilder {
        this._configStore = store;
        return this;
    }

    /**
     * Where the Console's Jobs page is (`@qodalis/console-module-jobs`'s build); by default the copy next to
     * the plugin, else the installed package. `false` leaves the page out.
     */
    setConsoleDir(dir: string | false): CliJobsBuilder {
        this._consoleDir = dir;
        return this;
    }

    /** @deprecated Use {@link setConsoleDir}. */
    setDashboardDir(dir: string | false): CliJobsBuilder {
        return this.setConsoleDir(dir);
    }

    /** Keeps the definitions of runtime jobs in `<dataDir>/jobs/definitions.json` (without a data directory or a database: in memory). */
    setDataDir(dir: string): CliJobsBuilder {
        this._dataDir = dir;
        return this;
    }

    /** Keeps them in the tables `QcliJobDefinitions` and `QcliJobDefinitionVersions` of a database of the databases plugin (migration source `qcli-jobs`). */
    useDatabase(databases: CliDatabases, name = 'main', options: JobsTableOptions = {}): CliJobsBuilder {
        const runner = databases.database(name);
        if (!runner) throw new Error(`unknown database: ${name}`);
        const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
        const store = new SqlJobDefinitionStore({ connection: runner.connection, ...history, ...options, history });
        try {
            runner.addSource(store.migrationSource);
        } catch {
            // already added
        }
        this._definitionStore = store;
        return this;
    }

    useConnection(connection: CliSqlConnection, options: JobsTableOptions = {}): CliJobsBuilder {
        this._definitionStore = new SqlJobDefinitionStore({ connection, ...options });
        return this;
    }

    setDefinitionStore(store: ICliJobDefinitionStore): CliJobsBuilder {
        this._definitionStore = store;
        return this;
    }

    /** Job files (`*.job.yaml`, `*.job.yml`, `*.job.json`) by path or glob (`*`, `**`), relative to `baseDir` (default the working directory). Read-only jobs that follow their files. */
    addJobFiles(patterns: string[], options: JobFilesOptions = {}): CliJobsBuilder {
        this._fileSources.push(jobFiles(patterns, options));
        return this;
    }

    /** Every job file of a directory (and its sub-directories with `recursive`). */
    addJobDirectory(dir: string, options: JobFilesOptions & { recursive?: boolean } = {}): CliJobsBuilder {
        this._fileSources.push(jobDirectory(dir, options));
        return this;
    }

    /** The `jobs/` folder of an installed package (a package name) or of a directory. */
    addPackageJobs(packageOrDir: string, options: JobFilesOptions & { folder?: string } = {}): CliJobsBuilder {
        this._fileSources.push(packageJobs(packageOrDir, options));
        return this;
    }

    /** The sources the plugin settings describe; rebuilt by `result.sources.refreshSettingsSources()` when a setting changes. */
    setSettingsSources(factory: () => { signature: string; sources: IJobDefinitionSource[] }): CliJobsBuilder {
        this._settingsSources = factory;
        return this;
    }

    /** The command executor (default: the plugin service `commands.executor`, once `mountPlugin` hands the services over). */
    setCommandExecutor(get: () => CliPluginCommandExecutor | undefined): CliJobsBuilder {
        this._executor = get;
        return this;
    }

    /** The flows service (default: the plugin service `flows`), looked up when a job runs: the flows plugin mounts after this one. */
    setFlowsService(get: () => JobsFlowsService | undefined): CliJobsBuilder {
        this._flows = get;
        return this;
    }

    setNotifications(get: () => ICliNotifications | undefined): CliJobsBuilder {
        this._notifications = get;
        return this;
    }

    /** Host names an HTTP job may call (entries may start with `*.`); empty: any public host. */
    setHttpAllowedHosts(get: () => string[]): CliJobsBuilder {
        this._httpAllowedHosts = get;
        return this;
    }

    /** The guarded HTTP client of HTTP jobs (tests reach a local server through one). */
    setHttpClient(fetch: GuardedFetchFn): CliJobsBuilder {
        this._fetch = fetch;
        return this;
    }

    setAudit(fn: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void): CliJobsBuilder {
        this._audit = fn;
        return this;
    }

    setLogger(logger: CliPluginLogger): CliJobsBuilder {
        this._logger = logger;
        return this;
    }

    /** The debounce of file watching (500 ms by default; tests). */
    setSourceDebounce(ms: number): CliJobsBuilder {
        this._sourceDebounceMs = ms;
        return this;
    }

    /**
     * Build the plugin, returning the Express router and scheduler.
     *
     * @param events The server's event bus (`createCliServer().eventBus`), or a function
     *   broadcasting raw messages (kept for compatibility). Job events (`job:*`) are
     *   published with audience `jobs:read`.
     */
    build(events?: ICliEventBus | CliEventBroadcastFn): CliJobsPluginResult {
        const storage = this._storageProvider ?? new InMemoryJobStorageProvider();
        const scheduler = new CliJobScheduler(storage, this._options);

        for (const { job, options } of this._jobs) {
            scheduler.register(job, options);
        }
        scheduler.ensureHistoryPruneJob();

        const explicitBus = resolveCliEventBus(events);
        scheduler.setEventBus(explicitBus);

        const store = this._definitionStore ?? (this._dataDir ? new JsonJobDefinitionStore(this._dataDir) : new MemoryJobDefinitionStore());
        let services: { get<T = unknown>(name: string): T | undefined } | undefined;
        let notifications: ICliNotifications | undefined;
        const executor = (): CliPluginCommandExecutor | undefined => (this._executor ? this._executor() : services?.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE));
        const flows = (): JobsFlowsService | undefined => (this._flows ? this._flows() : services?.get<JobsFlowsService>('flows'));
        const notificationsGetter = (): ICliNotifications | undefined => (this._notifications ? this._notifications() : notifications);
        const definitions = new JobDefinitionsService({
            scheduler,
            store,
            deps: { executor, flows, notifications: notificationsGetter, httpAllowedHosts: this._httpAllowedHosts, fetch: this._fetch },
            eventBus: () => scheduler.eventBus,
            events: () => services?.get<{ find(type: string): CliNormalizedDeclaration | undefined }>('events.catalog'),
            audit: this._audit,
            logger: this._logger,
            secretUse: (caller, name) => services?.get<(caller: unknown, name: string) => boolean>('flows.secretUse')?.(caller, name) ?? true,
        });
        const sources = new JobFileSources({ service: definitions, notifications: notificationsGetter, eventBus: () => scheduler.eventBus, logger: this._logger, watchDebounceMs: this._sourceDebounceMs });
        for (const source of this._fileSources) sources.add(source);
        if (this._settingsSources) sources.useSettingsSources(this._settingsSources);
        const ready = definitions.start().then(() => sources.start());
        ready.catch(() => undefined);
        if (explicitBus) definitions.setEventBus(explicitBus);
        let unregisterSubscribers: (() => void) | undefined;

        const root = Router();
        root.use('/definitions', createJobDefinitionsController(definitions));
        root.use(createCliJobsController(scheduler, storage));
        const router = root;
        const page = jobsConsolePage(this._consoleDir);

        return {
            prefix: '/api/v1/qcli/jobs',
            router,
            scheduler,
            choices: createJobsChoices(() => scheduler),
            copyRuns: { jobs: () => scheduler.isRunning },
            installedPlugin: jobsInstalledPlugin,
            events: [...JOBS_EVENTS, ...JOB_DEFINITION_EVENTS],
            consolePages: page ? [page] : [],
            dashboardPages: page ? [page] : [],
            configProviders: [createJobsConfigProvider(scheduler).setStore(this._configStore)],
            attentionProviders: [createJobsAttentionProvider(scheduler), { name: 'jobs-sources', getAsync: (): CliAttentionItemInput[] => sources.attention() } as ICliAttentionProvider],
            flowSteps: { plugin: 'jobs', steps: createJobsFlowSteps(scheduler) },
            definitions,
            sources,
            ready,
            module: {
                name: 'jobs',
                version: jobsInstalledPlugin.version ?? '1.0.0',
                description: 'Jobs: the scheduler\'s jobs and jobs defined at runtime',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '⏱️',
                processors: [new CliJobsCommandProcessor(scheduler, definitions)],
            },
            mcpProviders: [new JobDefinitionsMcpToolProvider(definitions)],
            setServices: (next) => {
                services = next;
            },
            setNotifications: (next) => {
                notifications = next;
            },
            setEventBus: (eventBus) => {
                if (!explicitBus) scheduler.setEventBus(eventBus);
                definitions.setEventBus(explicitBus ?? eventBus);
            },
            setEventSubscribers: (registrar) => {
                unregisterSubscribers?.();
                unregisterSubscribers = registrar.register('jobs.events', () => definitions.eventSubscribers());
                definitions.count = (id, outcome) => registrar.count?.(id, outcome, 'job');
            },
            dispose: async () => {
                unregisterSubscribers?.();
                sources.dispose();
                definitions.dispose();
                await store.close();
            },
        };
    }
}
