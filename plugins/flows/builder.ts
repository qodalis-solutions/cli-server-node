import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import { createFlowsChoices } from './choices';
import type { Router } from 'express';
import { checkEventTrigger, clearExpressionCaches, expressionCacheStats, hasCliPermission, type CliEventSubscribersRegistrar, type CliNormalizedDeclaration, type FlowGuards, type TasksMyWorkPort } from '@qodalis/cli-server-abstractions';
import type {
    AuditEntry,
    CliAttentionItemInput,
    CliConsoleModulePage,
    CliEventDeclaration,
    CliInstalledPlugin,
    CliPluginCommandExecutor,
    CliPluginLogger,
    ICliModule,
    FlowStepType,
    ICliCache,
    ICliEventBus,
    ICliNotifications,
} from '@qodalis/cli-server-abstractions';
import type { CliDatabases, CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { CompiledCache } from './compile';
import { flowsConsolePage } from './console-page';
import { FLOWS_PERMISSION_ENTRIES, FLOWS_PREFIX, createFlowsController } from './controller';
import { CliFlowsCommandProcessor } from './commands';
import { FlowsMcpToolProvider } from './mcp';
import { STEP_CACHE_NAMESPACE } from './steps/step-cache';
import { STEP_KEY_NAMESPACE, StepCacheKey } from './steps/step-cache-key';
import { FlowGuardSet, guardsFromServices } from './guards';
import { PluginSteps, pluginStepsFromServices, stepNameProblem } from './plugin-steps';
import { FlowEngine } from './engine';
import { FLOWS_EVENTS } from './events';
import { FlowActionsService } from './actions/service';
import { SubflowService } from './subflow';
import { EventWaiters } from './wait-for-event';
import { registerFlowSubscribers } from './subscribers';
import { FlowWebhooks, HOOKS_PREFIX } from './webhooks';
import { FlowTasksService, type TaskDirectory } from './tasks/service';
import { createTaskStep } from './tasks/step';
import { usersDirectory } from './tasks/directory';
import { approvalsProvider } from './my-work';
import type { ActionDefinition } from './actions/model';
import { MemoryFlowsStore } from './memory-store';
import { flowsInstalledPlugin } from './package-info';
import { createSecretResolver, type FlowSecretResolver, type FlowSecretSources } from './secrets';
import { FlowsService, SYSTEM_CALLER, type FlowsCaller } from './service';
import { SqlFlowsStore, type FlowsTableOptions } from './sql-store';
import { FlowStepRegistry, registerBuiltInSteps } from './steps/registry';
import type { FlowsStore } from './store';
import { FlowTriggers, type FlowsJobScheduler } from './triggers';
import { FlowSources, flowDirectory, flowFiles, packageFlows, pluginSourcesFromServices, type FlowFilesOptions, type IFlowDefinitionSource, type PluginFlowSourceSource } from './sources';
import { FlowWorker } from './worker';

export { FLOWS_PREFIX, FLOWS_PERMISSION_ENTRIES };

export interface FlowsRuntimeSettings {
    maxRunSeconds: number;
    maxRunDays: number;
    maxRunSteps: number;
    runRetentionDays: number;
    workerIntervalMs: number;
    maxParallelRuns: number;
    httpAllowedHosts: string[];
    /** The plugin option `cacheNamespaces`: namespaces besides `flows.steps` that the `cache.invalidate` step may name (default none). */
    cacheNamespaces: string[];
}

export const DEFAULT_FLOWS_SETTINGS: FlowsRuntimeSettings = { maxRunSeconds: 86_400, maxRunDays: 30, maxRunSteps: 10_000, runRetentionDays: 30, workerIntervalMs: 2000, maxParallelRuns: 10, httpAllowedHosts: [], cacheNamespaces: [] };

export const PRUNE_JOB_ID = 'flows:prune-runs';
const DAY_MS = 86_400_000;

/** The scheduler the daily prune job and the schedule triggers use (the jobs plugin's `CliJobScheduler`, structurally). */
export type FlowsPluginScheduler = FlowsJobScheduler;

export interface CliFlowsPluginResult {
    /** The choice providers of the plugin, registered by `mountPlugin`. */
    choices: CliChoiceRegistration[];
    /** What this copy runs of the plugin's background work, for its heartbeat (contract 29.1). */
    copyRuns?: { jobs?: () => boolean | null; flows?: () => boolean | null; outbox?: () => boolean | null };
    /** The API (`/api/v1/qcli/flows`). */
    prefix: typeof FLOWS_PREFIX;
    router: Router;
    /** Any signed-in caller with `flows:read` reaches the API; the service checks `edit`, `publish`, `run` and `admin` per action. */
    routePermissions: Array<{ path: string; read: string; write: string }>;
    /** The public webhook endpoint (`POST /api/v1/qcli/flows/hooks/<token>`: the token is the credential). */
    assetRoutes: Array<{ prefix: string; handler: Router }>;
    publicRoutes: string[];
    permissions: Array<{ name: string; description: string; group: string }>;
    installedPlugin: CliInstalledPlugin;
    /** The events the plugin publishes, added to the server's event catalog. */
    events: CliEventDeclaration[];
    consolePages: CliConsoleModulePage[];
    /** The `flows` terminal command. */
    module: ICliModule;
    mcpProviders: FlowsMcpToolProvider[];
    /** "Needs attention": the memory store notice, the triggers' drops and unusable triggers. */
    attentionProviders: Array<{ name: string; getAsync(): CliAttentionItemInput[] }>;
    service: FlowsService;
    /** The webhook endpoint's logic (the router in `assetRoutes` calls it). */
    webhooks: FlowWebhooks;
    /** Custom actions (contract section 7a). */
    actions: FlowActionsService;
    /** Tasks for people (contract section 7c). */
    tasks: FlowTasksService;
    /** The service other plugins use, shared as `flows` when the server mounts the plugin (the jobs plugin's flow jobs). */
    shared: Array<{ name: string; value: unknown }>;
    store: FlowsStore;
    registry: FlowStepRegistry;
    worker: FlowWorker;
    triggers: FlowTriggers;
    /** The definition sources (code, files, directory, packages, other plugins'). */
    sources: FlowSources;
    /** Resolves once the store is ready and the definition sources loaded; rejects when the schema fails or a source with `failOnError` fails. */
    ready: Promise<void>;
    setEventBus(eventBus: ICliEventBus): void;
    /** The server's cache, the namespace `flows`, given when the plugin is mounted: `GET /flows/stats` is kept in it (contract 35.5). */
    setCache(cache: ICliCache): void;
    /** The server's handle on the subscribers registry (`GET /events/subscribers`): registers what the groups `flows.triggers` and `flows.waits` do. */
    setEventSubscribers(registrar: CliEventSubscribersRegistrar): void;
    /**
     * The server's plugin services, given when the server mounts the plugin: unless the host passed its own sources, the steps
     * (`flows.steps:<id>`) and definition sources (`flows.definitionSources:<id>`) other plugins share are read from them.
     */
    setServices(services: { get<T = unknown>(name: string): T | undefined; names?(prefix: string): string[] }): void;
    /** Another plugin was mounted (or removed): collects the steps and definition sources plugins share again. */
    pluginsChanged(): void;
    /** The server's permission catalog: the permissions a flow may grant. */
    setPermissionCatalog(catalog: { all(): Array<{ name: string }> }): void;
    /** Deletes finished runs older than `olderThanMs` (the daily prune; `flows runs prune`). */
    prune(olderThanMs: number): Promise<number>;
    /** Drains the worker (running steps get the abort signal, claims are released), stops the triggers and the timers, closes the store. */
    dispose(): Promise<void>;
}

/** A host step type name: `<prefix>.<name>`, the prefix not one of the built-in groups (undefined when it is fine). */
export function checkStepName(type: string): string | undefined {
    return stepNameProblem(type);
}

/**
 * The flows plugin for code: flows, runs, triggers and steps, kept in memory or in a database of the databases plugin.
 *
 * @example
 * ```ts
 * mountPlugin(new CliFlowsBuilder().useDatabase(databases, 'main').setScheduler(jobsPlugin.scheduler).addStep(myStep).build());
 * ```
 */
export class CliFlowsBuilder {
    private store?: FlowsStore;
    private settingsFn: () => FlowsRuntimeSettings = () => DEFAULT_FLOWS_SETTINGS;
    private readonly hostSteps: Array<{ step: FlowStepType; plugin: string }> = [];
    private secretSources: FlowSecretSources = {};
    private scheduler?: FlowsJobScheduler;
    private executorFn: () => CliPluginCommandExecutor | undefined = () => undefined;
    private notificationsFn: () => ICliNotifications | undefined = () => undefined;
    private catalogFn: () => { find(type: string): (CliNormalizedDeclaration & { source: string }) | undefined } | undefined = () => undefined;
    private secretUseFn: () => ((caller: FlowsCaller, name: string) => boolean) | undefined = () => undefined;
    private secretServiceFn: () => { get(name: string, flow?: { id: string; name?: string }): string | null | undefined } | undefined = () => undefined;
    private pluginStepsFn: () => Array<{ plugin: string; steps: FlowStepType[] }> = () => [];
    private pluginStepsExplicit = false;
    private pluginSourcesExplicit = false;
    private auditFn?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    private loggerRef?: CliPluginLogger;
    private clock: () => Date = () => new Date();
    private consoleDir?: string | false;
    private backgroundWork = true;
    private fetchFn?: import('@qodalis/cli-server-abstractions').GuardedFetchFn;
    private readonly codeFlows: Array<string | object> = [];
    private readonly codeActions: object[] = [];
    private readonly definitionSourceList: IFlowDefinitionSource[] = [];
    private stateDirValue?: string;
    private settingsSourcesFn?: () => { signature: string; sources: IFlowDefinitionSource[] };
    private pluginSourcesFn?: PluginFlowSourceSource;
    private sourceDebounceMs?: number;
    private actionRefreshMs = 30_000;
    private taskSweepMs = 30_000;
    private taskDirectoryExplicit = false;
    private taskDirectoryFn: () => TaskDirectory | undefined = () => undefined;

    /** Keeps flows and runs in memory (the default; lost on a restart). */
    useMemory(): this {
        this.store = new MemoryFlowsStore();
        return this;
    }

    /** Keeps them in the tables of a database of the databases plugin (`QcliFlow*`, migration source `qcli-flows`). */
    useDatabase(databases: CliDatabases | { databases: CliDatabases }, name = 'main', options: FlowsTableOptions = {}): this {
        const set = 'databases' in databases && typeof (databases as { database?: unknown }).database !== 'function' ? (databases as { databases: CliDatabases }).databases : (databases as CliDatabases);
        const runner = set.database(name);
        if (!runner) throw new Error(`unknown database: ${name}`);
        const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
        const store = new SqlFlowsStore({ connection: runner.connection, ...history, ...options, history });
        try {
            runner.addSource(store.migrationSource);
        } catch {
            // already added
        }
        this.store = store;
        return this;
    }

    useConnection(connection: CliSqlConnection, options: FlowsTableOptions = {}): this {
        this.store = new SqlFlowsStore({ connection, ...options });
        return this;
    }

    useStore(store: FlowsStore): this {
        this.store = store;
        return this;
    }

    /** The runtime settings, read when they are used (the plugin entry passes the live settings). */
    setSettings(settings: () => FlowsRuntimeSettings | Partial<FlowsRuntimeSettings>): this {
        this.settingsFn = () => ({ ...DEFAULT_FLOWS_SETTINGS, ...settings() });
        return this;
    }

    /** A step type of the host's own (`demo.roll_dice`): any prefix except `trigger.`, `control.` and `action.`. */
    addStep(step: FlowStepType, plugin = 'host'): this {
        const problem = checkStepName(step.type);
        if (problem) throw new Error(problem);
        this.hostSteps.push({ step, plugin });
        return this;
    }

    /** `secrets.<NAME>` for the flows: a map or a function (then the environment, then the `flows.secrets` service). */
    setSecrets(host: FlowSecretSources['host']): this {
        this.secretSources = { ...this.secretSources, host };
        return this;
    }

    setScheduler(scheduler: FlowsJobScheduler | undefined): this {
        this.scheduler = scheduler;
        return this;
    }

    setExecutor(get: () => CliPluginCommandExecutor | undefined): this {
        this.executorFn = get;
        return this;
    }

    setNotifications(get: () => ICliNotifications | undefined): this {
        this.notificationsFn = get;
        return this;
    }

    setEventCatalog(get: () => { find(type: string): (CliNormalizedDeclaration & { source: string }) | undefined } | undefined): this {
        this.catalogFn = get;
        return this;
    }

    /** The check of the vault for a person who saves a flow that reads a secret (the plugin service `flows.secretUse`). */
    setSecretUse(fn: () => ((caller: FlowsCaller, name: string) => boolean) | undefined): this {
        this.secretUseFn = fn;
        return this;
    }

    setSecretService(get: () => { get(name: string, flow?: { id: string; name?: string }): string | null | undefined } | undefined): this {
        this.secretServiceFn = get;
        return this;
    }

    /** Where the steps other plugins share (`flows.steps:<pluginId>`) are read: at start and on `server:plugins-changed`. */
    setPluginSteps(get: () => Array<{ plugin: string; steps: FlowStepType[] }>): this {
        this.pluginStepsFn = get;
        this.pluginStepsExplicit = true;
        return this;
    }

    setAudit(fn: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void): this {
        this.auditFn = fn;
        return this;
    }

    setLogger(logger: CliPluginLogger): this {
        this.loggerRef = logger;
        return this;
    }

    setClock(clock: () => Date): this {
        this.clock = clock;
        return this;
    }

    /** The guarded HTTP client of `action.http` (tests reach a local server through one). */
    setHttpClient(fetch: import('@qodalis/cli-server-abstractions').GuardedFetchFn): this {
        this.fetchFn = fetch;
        return this;
    }

    /** The Console page's build (default: the copy next to the package, else the npm package); `false` leaves the page out. */
    setConsoleDir(dir: string | false): this {
        this.consoleDir = dir;
        return this;
    }

    /** A flow written in code: YAML text or an object in the document form (`name`, `title`, `steps`, ...). Read-only in the Console (origin `code`). */
    addFlow(yamlOrObject: string | object): this {
        this.codeFlows.push(yamlOrObject);
        return this;
    }

    /** A custom action written in code (contract section 7a): the step type `custom.<name>`; read-only in the Console (origin `code`). A wrong definition throws at `build()`. */
    addAction(definition: ActionDefinition | object): this {
        this.codeActions.push(definition);
        return this;
    }

    /** Flow files (`*.flow.yaml`, `*.flow.yml`, `*.flow.json`) by path or glob (`*`, `**`), relative to `baseDir` (default the working directory). Watched. */
    addFlowFiles(patterns: string[], options: FlowFilesOptions = {}): this {
        return this.addDefinitionSource(flowFiles(patterns, options));
    }

    /** Every flow file of a directory (and its sub-directories with `recursive`). Watched. */
    addFlowDirectory(dir: string, options: FlowFilesOptions & { recursive?: boolean } = {}): this {
        return this.addDefinitionSource(flowDirectory(dir, options));
    }

    /** The `flows/` folder of an installed package (a package name) or of a directory. */
    addPackageFlows(packageOrDir: string, options: FlowFilesOptions & { folder?: string } = {}): this {
        return this.addDefinitionSource(packageFlows(packageOrDir, options));
    }

    /** Your own source: `id`, `title`, `mode` (`code` | `seed`), `load()` returning `{ text | definition, detail }` items, optional `watch()`. */
    addDefinitionSource(source: IFlowDefinitionSource): this {
        if (!source || typeof source.id !== 'string') throw new Error('a definition source needs an id');
        if (source.id === 'code' || source.id === 'ui') throw new Error(`the definition source id "${source.id}" is reserved`);
        this.definitionSourceList.push(source);
        return this;
    }

    /** Where the plugin keeps its state (the seeded names): a directory of its own. */
    setStateDir(dir: string): this {
        this.stateDirValue = dir;
        return this;
    }

    /** The sources the plugin settings describe; rebuilt by `result.sources.refreshSettingsSources()` when a setting changes. */
    setSettingsSources(factory: () => { signature: string; sources: IFlowDefinitionSource[] }): this {
        this.settingsSourcesFn = factory;
        return this;
    }

    /** Where the sources other plugins share (`flows.definitionSources:<pluginId>`) are read. */
    setPluginDefinitionSources(get: PluginFlowSourceSource): this {
        this.pluginSourcesFn = get;
        this.pluginSourcesExplicit = true;
        return this;
    }

    /** The groups of an account, for tasks addressed to groups (the plugin reads the users plugin's service by itself when it is mounted). */
    setTaskDirectory(get: () => TaskDirectory | undefined): this {
        this.taskDirectoryFn = get;
        this.taskDirectoryExplicit = true;
        return this;
    }

    /** How often tasks are swept for expiry and reminders (30 s by default; 0 turns the timer off; tests). */
    setTaskSweep(ms: number): this {
        this.taskSweepMs = ms;
        return this;
    }

    /** How often the custom actions are looked at for another instance's change (30 s by default; tests). 0 turns the timer off. */
    setActionRefresh(ms: number): this {
        this.actionRefreshMs = ms;
        return this;
    }

    /** The debounce of file watching (500 ms by default; tests). */
    setSourceDebounce(ms: number): this {
        this.sourceDebounceMs = ms;
        return this;
    }

    /** `false`: no worker, triggers or prune timer start (tests and tooling). */
    background(enabled: boolean): this {
        this.backgroundWork = enabled;
        return this;
    }

    build(eventBus?: ICliEventBus): CliFlowsPluginResult {
        const store = this.store ?? new MemoryFlowsStore();
        const settings = this.settingsFn;
        let bus: ICliEventBus | undefined = eventBus;
        // The engine, service and triggers hold this view: it follows the server's bus once the server hands it over
        const lazyBus: ICliEventBus = {
            publish: (type, data, audience, options) => (bus ? bus.publish(type, data, audience, options) : Promise.resolve()),
            subscribe: (pattern, handler, options) => (bus ? bus.subscribe(pattern, handler, options) : () => undefined),
            subscribeBatch: (pattern, handler, options) => (bus?.subscribeBatch ? bus.subscribeBatch(pattern, handler, options) : bus ? bus.subscribe(pattern, (event) => handler([event]), options) : () => undefined),
        };
        let unregisterSubscribers: (() => void) | undefined;
        const holderSources: { current?: FlowSources } = {};
        const registry = new FlowStepRegistry();
        const scheduler = this.scheduler;
        // The command executor is a service the server has before any plugin mounts; notifications and the catalog are read live
        const executor = this.executorFn;
        let cacheService: ICliCache | undefined;
        // The key the step results' entry keys are keyed with (contract 39): read once per process from the private namespace, dropped by a cache:invalidated that covers it
        const stepKey = new StepCacheKey(() => cacheService?.namespace(STEP_KEY_NAMESPACE, { private: true }));
        let unsubscribeStepKey: (() => void) | undefined;
        const watchStepKey = (): void => {
            unsubscribeStepKey?.();
            unsubscribeStepKey = bus?.subscribe('cache:invalidated', (event) => stepKey.invalidated(event.data), { title: 'Drops the kept key of the flows step cache', system: true });
        };
        watchStepKey();
        const stepDeps = {
            executor: executor(),
            http: { fetch: this.fetchFn, allowedHosts: () => settings().httpAllowedHosts },
            eventBus: lazyBus,
            catalog: { find: (type: string) => this.catalogFn()?.find(type) },
            notifications: this.notificationsFn,
            // The cache service as plugins get it (set when the plugin is mounted): step results live in its namespace flows.steps
            stepCache: () => cacheService?.namespace(STEP_CACHE_NAMESPACE, { private: true }),
            stepCacheKey: () => stepKey.get(),
            cacheService: () => cacheService,
            cacheNamespaces: () => settings().cacheNamespaces,
        };
        registerBuiltInSteps(registry, { scheduleAvailable: () => !!scheduler, deps: stepDeps });
        for (const { step, plugin } of this.hostSteps) registry.register(step, plugin);
        // The guards other plugins share (`flows.guards:<id>`): who may read what runs hold, who may put a version live
        let guardsFn: () => FlowGuards[] = () => [];
        const guards = new FlowGuardSet(() => guardsFn(), this.loggerRef);
        const pluginSteps = new PluginSteps(registry, () => this.pluginStepsFn(), this.loggerRef);
        pluginSteps.collect(true);

        const compiled = new CompiledCache(registry);
        const unregisterCaches: Array<() => void> = [];
        const secrets: FlowSecretResolver = createSecretResolver({ ...this.secretSources, service: (name, flow) => this.secretServiceFn()?.get(name, flow) });
        let permissionCatalog: { all(): Array<{ name: string }> } | undefined;
        const holder: { worker?: FlowWorker; triggers?: FlowTriggers; tasks?: FlowTasksService; subflows?: SubflowService; waiters?: EventWaiters; count?: (flowId: string, outcome: 'started' | 'resumed' | 'failed') => void } = {};
        const runtime = {
            get maxRunSeconds() {
                return settings().maxRunSeconds;
            },
            get maxRunDays() {
                return settings().maxRunDays;
            },
            get maxRunSteps() {
                return settings().maxRunSteps;
            },
            get workerIntervalMs() {
                return settings().workerIntervalMs;
            },
            get maxParallelRuns() {
                return settings().maxParallelRuns;
            },
        };
        const engine = new FlowEngine({ store, registry, compiled, restricts: (flow) => guards.restricts(flow), clock: this.clock, eventBus: lazyBus, logger: this.loggerRef, settings: runtime, secrets, wake: (ms) => holder.worker?.wake(ms), eventWaits: (visit) => holder.waiters!.eventsFor(visit), onRunEnd: async (run, flags) => {
                if (flags.task) await holder.tasks?.cancelForRun(run.id);
                await holder.subflows?.onRunEnd(run, flags);
                // The run no longer waits for an event
                await holder.waiters?.runEnded(run.id);
            } });
        const worker = new FlowWorker({
            store,
            engine,
            clock: this.clock,
            settings: runtime,
            // The limits kept with each flow (trigger index) first; the compiled cache for a flow that is not in the index (disabled)
            limits: (flowId) => holder.triggers?.index.limits(flowId) ?? compiled.maxConcurrentRuns(flowId),
            logger: this.loggerRef,
        });
        const triggers = new FlowTriggers({ store, eventBus: lazyBus, clock: this.clock, scheduler, logger: this.loggerRef, audit: this.auditFn, wake: () => worker.wake(), count: (id, outcome) => holder.count?.(id, outcome), events: { find: (type) => this.catalogFn()?.find(type) }, stepType: (type) => registry.get(type), permissionsOf: async (flowId, version) => (await store.getVersion(flowId, version))?.definition.permissions ?? [] });
        holder.worker = worker;
        holder.triggers = triggers;
        const service = new FlowsService({
            store,
            registry,
            secrets,
            eventBus: lazyBus,
            audit: this.auditFn,
            clock: this.clock,
            logger: this.loggerRef,
            permissions: { has: (name) => (permissionCatalog ? permissionCatalog.all().some((p) => p.name === name) : true) },
            commandPermissions: (command) => this.executorFn()?.requiredPermissions(command) ?? [],
            closeRunTasks: (runId) => holder.tasks?.cancelForRun(runId) ?? Promise.resolve(),
            eventTrigger: (type, permissions) => checkEventTrigger(this.catalogFn()?.find(type), (p) => hasCliPermission(permissions, p)) ?? undefined,
            reservedEventType: (type) => {
                const declared = this.catalogFn()?.find(type);
                return !!declared && declared.publishable !== true;
            },
            settings: { get cacheNamespaces() { return settings().cacheNamespaces; }, get maxRunSeconds() { return settings().maxRunSeconds; }, get maxRunDays() { return settings().maxRunDays; }, get runRetentionDays() { return settings().runRetentionDays; } },
            onRunQueued: () => worker.wake(),
            originTitle: (source) => holderSources.current?.titleOf(source),
            ready: () => storeReady,
            guards,
            secretUse: (caller, name) => this.secretUseFn()?.(caller, name) ?? true,
        });
        const flowsPort = {
            start: (flow: string, input: unknown, caller: { userId?: string; userName?: string; permissions?: string[] }, options?: { templatedName?: boolean; manual?: boolean }) =>
                service.startRun(flow, { input }, { userId: caller.userId, userName: caller.userName, permissions: caller.permissions, can: (p) => hasCliPermission(caller.permissions, p) }, options?.manual ? { kind: 'manual' } : { kind: 'manual', checkedAtSave: true, ...(options?.templatedName ? { templatedName: true as const } : {}) }),
            wait: async (runId: string, signal: AbortSignal) => {
                const run = await service.waitForRun(SYSTEM_CALLER, runId, { signal, pollMs: 100 });
                return { status: run.status, output: run.output, error: run.error };
            },
            cancel: async (runId: string) => void (await service.cancel(SYSTEM_CALLER, runId)),
        };
        const actions = new FlowActionsService({
            store,
            registry,
            eventBus: lazyBus,
            audit: this.auditFn,
            logger: this.loggerRef,
            clock: this.clock,
            secrets,
            mayRun: (caller, flow) => service.mayRun({ ...caller, can: caller.can } as never, flow),
            steps: { executor: this.executorFn, http: { fetch: this.fetchFn, allowedHosts: () => settings().httpAllowedHosts }, flows: () => flowsPort },
        });
        for (const action of this.codeActions) actions.addCode(action);
        const tasks = new FlowTasksService({
            store,
            signal: (runId, nodeId, visit, result) => service.signal(runId, nodeId, visit, result),
            eventBus: lazyBus,
            audit: this.auditFn,
            notifications: this.notificationsFn,
            directory: () => this.taskDirectoryFn(),
            logger: this.loggerRef,
            clock: this.clock,
        });
        holder.tasks = tasks;
        const webhooks = new FlowWebhooks({ store, clock: this.clock, secrets: () => service.secretScope?.().secrets, wake: () => holder.worker?.wake(0), logger: this.loggerRef });
        const subflows = new SubflowService(() => service, store, this.loggerRef);
        holder.subflows = subflows;
        const subflowType = registry.get('control.subflow');
        if (subflowType) registry.register({ ...subflowType, ...subflows.step() }, 'flows');
        const waiters = new EventWaiters({ service: () => service, store, eventBus: lazyBus, clock: this.clock, logger: this.loggerRef, registry, count: (id, outcome) => holder.count?.(id, outcome), events: { find: (type) => this.catalogFn()?.find(type) } });
        holder.waiters = waiters;
        const waitType = registry.get('control.waitForEvent');
        if (waitType) registry.register({ ...waitType, ...waiters.step() }, 'flows');
        service.setActorMatcher((caller, actors) => tasks.matches(caller, actors));
        registry.register(createTaskStep(tasks), 'flows');
        const sources = new FlowSources({
            service,
            store,
            publish: (type, data, audience) => lazyBus.publish(type, data, audience as never),
            notifications: this.notificationsFn,
            logger: this.loggerRef,
            clock: this.clock,
            stateDir: this.stateDirValue,
            watchDebounceMs: this.sourceDebounceMs,
        });
        holderSources.current = sources;
        service.setSources({ list: () => sources.list() as never, reload: (id) => sources.reload(id) as never });
        for (const flow of this.codeFlows) sources.addCode(flow);
        for (const source of this.definitionSourceList) sources.add(source);
        if (this.settingsSourcesFn) sources.useSettingsSources(this.settingsSourcesFn);
        if (this.pluginSourcesFn) sources.usePluginSources(this.pluginSourcesFn);

        const prune = (olderThanMs: number): Promise<number> => store.pruneRuns(new Date(this.clock().getTime() - olderThanMs).toISOString());
        let pruneTimer: NodeJS.Timeout | undefined;
        let pruneJobRegistered = false;
        let started = false;
        let unsubscribePlugins: (() => void) | undefined;
        // The My work provider (spec section 19), registered with the service `tasks` whenever it is there: at mount, or when the tasks plugin mounts later
        let unregisterMyWork: (() => void) | undefined;
        let myWorkWith: unknown;
        const registerMyWork = (services: { get<T = unknown>(name: string): T | undefined }): void => {
            const port = services.get<TasksMyWorkPort>('tasks');
            if (!port?.myWork || typeof port.myWork.register !== 'function' || myWorkWith === port) return;
            unregisterMyWork?.();
            try {
                unregisterMyWork = port.myWork.register(approvalsProvider(tasks));
                myWorkWith = port;
            } catch (err) {
                this.loggerRef?.warn(`flows: registering My work: ${err instanceof Error ? err.message : String(err)}`);
            }
        };
        let latestServices: { get<T = unknown>(name: string): T | undefined } | undefined;
        let unsubscribeActions: (() => void) | undefined;
        // The server disposes a mounted plugin and the entry registers its own hook: the second call gets the first's result
        let disposing: Promise<void> | undefined;
        const start = (): void => {
            if (started || !this.backgroundWork || !bus) return;
            started = true;
            void ready
                .then(async () => {
                    await triggers.start();
                    worker.start();
                    subflows.start();
                    if (scheduler) {
                        try {
                            scheduler.register(
                                { executeAsync: async (context) => void Object.assign(context.properties, { removed: await prune(settings().runRetentionDays * DAY_MS) }) },
                                { id: PRUNE_JOB_ID, name: 'Flows: prune runs', description: 'Deletes finished flow runs older than the retention', group: 'flows', tags: ['flows'], schedule: '0 3 * * *', maxRetries: 0, overlapPolicy: 'skip', enabled: true },
                            );
                            pruneJobRegistered = true;
                        } catch (err) {
                            this.loggerRef?.warn(`flows: registering the prune job: ${err instanceof Error ? err.message : String(err)}`);
                        }
                    } else {
                        pruneTimer = setInterval(() => void prune(settings().runRetentionDays * DAY_MS).catch((err) => this.loggerRef?.warn(`flows: pruning runs: ${String(err)}`)), DAY_MS);
                        pruneTimer.unref?.();
                    }
                    // A custom action changed on another copy: read the actions again now, the periodic check stays as the safety net (contract 35.7)
                    unsubscribeActions = lazyBus.subscribe('flows:actions-changed', () => void actions.refresh().catch((err) => this.loggerRef?.warn(`flows: refreshing actions: ${String(err)}`)), { title: 'Reloads the custom actions', system: true });
                    unsubscribePlugins = lazyBus.subscribe('server:plugins-changed', () => {
                        pluginSteps.collect();
                        void sources.collectPluginSources().catch((err) => this.loggerRef?.warn(`flows: collecting definition sources: ${String(err)}`));
                    }, { title: 'Collects the steps and definition sources other plugins share', system: true });
                })
                .catch((err) => {
                    // Never silent: the worker and the triggers did not start
                    const message = `flows: startup failed, the worker and the triggers are not running: ${err instanceof Error ? err.message : String(err)}`;
                    if (this.loggerRef) this.loggerRef.warn(message);
                    else console.error(message);
                });
        };
        const storeReady = store.ready();
        storeReady.catch((err) => this.loggerRef?.warn(`flows: schema failed: ${String(err)}`));
        // The definition sources load once the store is ready; a fault of a source with failOnError rejects `ready` (the plugin then fails to start)
        // The custom actions are registered before the sources load: a flow in a file may use one
        const ready = storeReady.then(() => (tasks.start(this.taskSweepMs), actions.start(this.actionRefreshMs))).then(() => waiters.start()).then(() => sources.start());
        ready.catch(() => undefined);
        if (bus) start();

        const page = flowsConsolePage(this.consoleDir);
        service.stepCache = () => cacheService?.namespace(STEP_CACHE_NAMESPACE, { private: true });
        return {
            prefix: FLOWS_PREFIX,
            router: createFlowsController(service, registry, actions, tasks, webhooks),
            assetRoutes: [{ prefix: HOOKS_PREFIX, handler: webhooks.handler() }],
            // The gate lets the whole prefix through without a session for every method (the token decides)
            publicRoutes: [`GET ${HOOKS_PREFIX}/*`],
            routePermissions: [
                { path: FLOWS_PREFIX, read: 'flows:read', write: 'flows:read' },
                // A person who only works on tasks needs no other flows permission
                { path: `${FLOWS_PREFIX}/tasks`, read: 'flows:tasks', write: 'flows:tasks' },
            ],
            permissions: FLOWS_PERMISSION_ENTRIES,
            installedPlugin: flowsInstalledPlugin,
            events: FLOWS_EVENTS,
            consolePages: page ? [page] : [],
            module: {
                name: 'flows',
                version: flowsInstalledPlugin.version ?? '1.0.0',
                description: 'Flows: automations, their versions and runs',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '🔀',
                processors: [new CliFlowsCommandProcessor(service, actions, tasks)],
            },
            mcpProviders: [new FlowsMcpToolProvider(service, registry, actions, tasks)],
            attentionProviders: [
                {
                    name: 'flows',
                    getAsync: () => [
                        ...(store.kind === 'memory'
                            ? [{ id: 'flows.memory', level: 'warning' as const, title: 'Flows are kept in memory and are lost on restart', detail: 'Set the database setting of the flows plugin to keep flows and their runs.' }]
                            : []),
                        ...triggers.attentionItems(),
                        ...sources.attention(),
                    ],
                },
            ],
            service,
            copyRuns: { flows: () => worker.isStarted },
            webhooks,
            actions,
            tasks,
            shared: [{ name: 'flows', value: service }],
            choices: createFlowsChoices(() => service, () => settings().cacheNamespaces),
            store,
            registry,
            worker,
            triggers,
            sources,
            ready,
            setEventBus: (next) => {
                bus = next;
                watchStepKey();
                start();
            },
            setCache: (cache) => {
                service.cache = cache;
                // The caches this plugin keeps in its own process (contract 35.4): visible and clearable, never their content
                for (const off of unregisterCaches.splice(0)) off();
                unregisterCaches.push(
                    cache.registerLocal({ name: 'flows.compiled-graphs', title: 'Compiled flow graphs', stats: () => ({ entries: compiled.size, hits: compiled.hits, misses: compiled.misses }), clear: () => compiled.clear() }),
                    cache.registerLocal({ name: 'flows.expressions', title: 'Parsed expressions and templates', stats: () => expressionCacheStats(), clear: () => clearExpressionCaches() }),
                );
            },
            setEventSubscribers: (registrar) => {
                unregisterSubscribers?.();
                unregisterSubscribers = registerFlowSubscribers(registrar, () => store, () => triggers.index.pluginTriggers());
                holder.count = (id, outcome) => registrar.count?.(id, outcome, 'flow');
            },
            setServices: (services) => {
                latestServices = services;
                guardsFn = guardsFromServices(services);
                registerMyWork(services);
                cacheService = services.get<ICliCache>('cache') ?? cacheService;
                if (!this.taskDirectoryExplicit) this.taskDirectoryFn = () => usersDirectory(services);
                if (!this.pluginStepsExplicit) this.pluginStepsFn = pluginStepsFromServices(services);
                if (!this.pluginSourcesExplicit) {
                    const read = pluginSourcesFromServices(services);
                    this.pluginSourcesFn = read;
                    sources.usePluginSources(read);
                }
                pluginSteps.collect();
            },
            pluginsChanged: () => {
                if (latestServices) registerMyWork(latestServices);
                pluginSteps.collect();
                // A trigger type may have appeared or gone: the flows that use it are indexed again now, not at the next reconcile
                void triggers.sync().catch((err) => this.loggerRef?.warn(`flows: re-indexing the triggers: ${String(err)}`));
                void sources.collectPluginSources().catch((err) => this.loggerRef?.warn(`flows: collecting definition sources: ${String(err)}`));
            },
            setPermissionCatalog: (catalog) => {
                permissionCatalog = catalog;
            },
            prune,
            dispose: () => (disposing ??= (async () => {
                for (const off of unregisterCaches.splice(0)) off();
                unregisterMyWork?.();
                unregisterMyWork = undefined;
                unsubscribePlugins?.();
                unsubscribeActions?.();
                unsubscribeStepKey?.();
                unregisterSubscribers?.();
                if (pruneTimer) clearInterval(pruneTimer);
                if (pruneJobRegistered) scheduler?.unregister?.(PRUNE_JOB_ID);
                triggers.dispose();
                subflows.dispose();
                actions.dispose();
                tasks.dispose();
                waiters.dispose();
                sources.dispose();
                await worker.drain();
                await store.close();
            })()),
        };
    }
}
