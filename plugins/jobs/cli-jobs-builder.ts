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
import { createJobsAttentionProvider } from './jobs-attention';
import type { FlowStepType, ICliAttentionProvider } from '@qodalis/cli-server-abstractions';
import { createJobsFlowSteps } from './flow-steps';
import { CliJobScheduler, CliJobsOptions } from './cli-job-scheduler';
import { InMemoryJobStorageProvider } from './in-memory-job-storage-provider';
import { createCliJobsController } from './cli-jobs-controller';
import { jobsInstalledPlugin } from './package-info';
import { jobsConsolePage } from './console-page';
import { createJobsConfigProvider } from './jobs-config-provider';
import { JOBS_EVENTS } from './events';
import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

export interface CliJobsPluginResult {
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
    /** The failing-jobs contributor of "needs attention" (`GET /api/v1/qcli/attention`), registered by `mountPlugin`. */
    attentionProviders: ICliAttentionProvider[];
    /** The step `jobs.trigger`, for the flows plugin (the server shares it as `flows.steps:jobs`). */
    flowSteps: { plugin: 'jobs'; steps: FlowStepType[] };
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

        const router = createCliJobsController(scheduler, storage);
        const page = jobsConsolePage(this._consoleDir);

        return {
            prefix: '/api/v1/qcli/jobs',
            router,
            scheduler,
            installedPlugin: jobsInstalledPlugin,
            events: JOBS_EVENTS,
            consolePages: page ? [page] : [],
            dashboardPages: page ? [page] : [],
            configProviders: [createJobsConfigProvider(scheduler).setStore(this._configStore)],
            attentionProviders: [createJobsAttentionProvider(scheduler)],
            flowSteps: { plugin: 'jobs', steps: createJobsFlowSteps(scheduler) },
            setEventBus: (eventBus) => {
                if (!explicitBus) scheduler.setEventBus(eventBus);
            },
        };
    }
}
