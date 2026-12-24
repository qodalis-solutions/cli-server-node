import type { Router } from 'express';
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
    ICliEventBus,
    ICliNotifications,
} from '@qodalis/cli-server-abstractions';
import type { CliDatabases, CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { CompiledCache } from './compile';
import { flowsConsolePage } from './console-page';
import { FLOWS_PERMISSION_ENTRIES, FLOWS_PREFIX, createFlowsController } from './controller';
import { CliFlowsCommandProcessor } from './commands';
import { FlowsMcpToolProvider } from './mcp';
import { FlowEngine } from './engine';
import { FLOWS_EVENTS } from './events';
import { MemoryFlowsStore } from './memory-store';
import { flowsInstalledPlugin } from './package-info';
import { createSecretResolver, type FlowSecretResolver, type FlowSecretSources } from './secrets';
import { FlowsService } from './service';
import { SqlFlowsStore, type FlowsTableOptions } from './sql-store';
import { FlowStepRegistry, registerBuiltInSteps } from './steps/registry';
import type { FlowsStore } from './store';
import { FlowTriggers, type FlowsJobScheduler } from './triggers';
import { FlowWorker } from './worker';

export { FLOWS_PREFIX, FLOWS_PERMISSION_ENTRIES };

export interface FlowsRuntimeSettings {
    maxRunSeconds: number;
    runRetentionDays: number;
    workerIntervalMs: number;
    maxParallelRuns: number;
    httpAllowedHosts: string[];
}

export const DEFAULT_FLOWS_SETTINGS: FlowsRuntimeSettings = { maxRunSeconds: 86_400, runRetentionDays: 30, workerIntervalMs: 2000, maxParallelRuns: 10, httpAllowedHosts: [] };

export const PRUNE_JOB_ID = 'flows:prune-runs';
const DAY_MS = 86_400_000;
const RESERVED_PREFIXES = ['trigger', 'control', 'action'];
const STEP_NAME = /^[a-z][a-zA-Z0-9_]{0,39}$/;
const PLUGIN_STEPS_PREFIX = 'flows.steps:';

/** The scheduler the daily prune job and the schedule triggers use (the jobs plugin's `CliJobScheduler`, structurally). */
export type FlowsPluginScheduler = FlowsJobScheduler;

export interface CliFlowsPluginResult {
    /** The API (`/api/v1/qcli/flows`). */
    prefix: typeof FLOWS_PREFIX;
    router: Router;
    /** Any signed-in caller with `flows:read` reaches the API; the service checks `edit`, `publish`, `run` and `admin` per action. */
    routePermissions: Array<{ path: string; read: string; write: string }>;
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
    store: FlowsStore;
    registry: FlowStepRegistry;
    worker: FlowWorker;
    triggers: FlowTriggers;
    /** Resolves once the store is ready; rejects when the schema fails. */
    ready: Promise<void>;
    setEventBus(eventBus: ICliEventBus): void;
    /** The server's permission catalog: the permissions a flow may grant. */
    setPermissionCatalog(catalog: { all(): Array<{ name: string }> }): void;
    /** Deletes finished runs older than `olderThanMs` (the daily prune; `flows runs prune`). */
    prune(olderThanMs: number): Promise<number>;
    /** Drains the worker (running steps get the abort signal, claims are released), stops the triggers and the timers, closes the store. */
    dispose(): Promise<void>;
}

/** A host or plugin step type name: `<prefix>.<name>`, the prefix not one of the built-in groups. */
export function checkStepName(type: string): string | undefined {
    const dot = type.indexOf('.');
    if (dot <= 0) return `the step type ${type} must be <prefix>.<name>`;
    const prefix = type.slice(0, dot);
    const name = type.slice(dot + 1);
    if (RESERVED_PREFIXES.includes(prefix)) return `the step type ${type} uses the reserved prefix ${prefix}.`;
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(prefix)) return `the step type ${type} has an invalid prefix`;
    if (!STEP_NAME.test(name)) return `the step type ${type} has an invalid name (letters, digits and _, starting with a letter, at most 40)`;
    return undefined;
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
    private catalogFn: () => { find(type: string): { permission?: string } | undefined } | undefined = () => undefined;
    private secretServiceFn: () => { get(name: string): string | null | undefined } | undefined = () => undefined;
    private pluginStepsFn: () => Array<{ plugin: string; steps: FlowStepType[] }> = () => [];
    private auditFn?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    private loggerRef?: CliPluginLogger;
    private clock: () => Date = () => new Date();
    private consoleDir?: string | false;
    private backgroundWork = true;
    private fetchFn?: import('@qodalis/cli-server-abstractions').GuardedFetchFn;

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

    setEventCatalog(get: () => { find(type: string): { permission?: string } | undefined } | undefined): this {
        this.catalogFn = get;
        return this;
    }

    setSecretService(get: () => { get(name: string): string | null | undefined } | undefined): this {
        this.secretServiceFn = get;
        return this;
    }

    /** Where the steps other plugins share (`flows.steps:<pluginId>`) are read: at start and on `server:plugins-changed`. */
    setPluginSteps(get: () => Array<{ plugin: string; steps: FlowStepType[] }>): this {
        this.pluginStepsFn = get;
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
            subscribe: (pattern, handler) => (bus ? bus.subscribe(pattern, handler) : () => undefined),
        };
        const registry = new FlowStepRegistry();
        const scheduler = this.scheduler;
        // The command executor is a service the server has before any plugin mounts; notifications and the catalog are read live
        const executor = this.executorFn;
        const stepDeps = {
            executor: executor(),
            http: { fetch: this.fetchFn, allowedHosts: () => settings().httpAllowedHosts },
            eventBus: lazyBus,
            catalog: { find: (type: string) => this.catalogFn()?.find(type) },
            notifications: this.notificationsFn,
        };
        registerBuiltInSteps(registry, { scheduleAvailable: () => !!scheduler, deps: stepDeps });
        for (const { step, plugin } of this.hostSteps) registry.register(step, plugin);
        const registerPluginSteps = (): void => {
            for (const { plugin, steps } of this.pluginStepsFn()) {
                for (const step of steps) {
                    const problem = checkStepName(step.type);
                    if (problem || step.type.slice(0, step.type.indexOf('.')) !== plugin) this.loggerRef?.warn(`flows: the plugin ${plugin} shares a step type that is not ${plugin}.<name>: ${step.type}; it is left out`);
                    else registry.register(step, plugin);
                }
            }
        };
        registerPluginSteps();

        const compiled = new CompiledCache(registry);
        const secrets: FlowSecretResolver = createSecretResolver({ ...this.secretSources, service: (name) => this.secretServiceFn()?.get(name) });
        let permissionCatalog: { all(): Array<{ name: string }> } | undefined;
        const holder: { worker?: FlowWorker; triggers?: FlowTriggers } = {};
        const runtime = {
            get maxRunSeconds() {
                return settings().maxRunSeconds;
            },
            get workerIntervalMs() {
                return settings().workerIntervalMs;
            },
            get maxParallelRuns() {
                return settings().maxParallelRuns;
            },
        };
        const engine = new FlowEngine({ store, registry, compiled, clock: this.clock, eventBus: lazyBus, logger: this.loggerRef, settings: runtime, secrets, wake: (ms) => holder.worker?.wake(ms) });
        const worker = new FlowWorker({
            store,
            engine,
            clock: this.clock,
            settings: runtime,
            // The limits kept with each flow (trigger index) first; the compiled cache for a flow that is not in the index (disabled)
            limits: (flowId) => holder.triggers?.index.limits(flowId) ?? compiled.maxConcurrentRuns(flowId),
            logger: this.loggerRef,
        });
        const triggers = new FlowTriggers({ store, eventBus: lazyBus, clock: this.clock, scheduler, logger: this.loggerRef, audit: this.auditFn, wake: () => worker.wake() });
        holder.worker = worker;
        holder.triggers = triggers;
        const service = new FlowsService({
            store,
            registry,
            eventBus: lazyBus,
            audit: this.auditFn,
            clock: this.clock,
            logger: this.loggerRef,
            permissions: { has: (name) => (permissionCatalog ? permissionCatalog.all().some((p) => p.name === name) : true) },
            commandPermissions: (command) => this.executorFn()?.requiredPermissions(command) ?? [],
            settings: { get maxRunSeconds() { return settings().maxRunSeconds; }, get runRetentionDays() { return settings().runRetentionDays; } },
            onRunQueued: () => worker.wake(),
        });

        const prune = (olderThanMs: number): Promise<number> => store.pruneRuns(new Date(this.clock().getTime() - olderThanMs).toISOString());
        let pruneTimer: NodeJS.Timeout | undefined;
        let pruneJobRegistered = false;
        let started = false;
        let unsubscribePlugins: (() => void) | undefined;
        // The server disposes a mounted plugin and the entry registers its own hook: the second call gets the first's result
        let disposing: Promise<void> | undefined;
        const start = (): void => {
            if (started || !this.backgroundWork || !bus) return;
            started = true;
            void store
                .ready()
                .then(async () => {
                    await triggers.start();
                    worker.start();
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
                    unsubscribePlugins = lazyBus.subscribe('server:plugins-changed', () => registerPluginSteps());
                })
                .catch((err) => this.loggerRef?.warn(`flows: startup failed: ${err instanceof Error ? err.message : String(err)}`));
        };
        const ready = store.ready();
        ready.catch((err) => this.loggerRef?.warn(`flows: schema failed: ${String(err)}`));
        if (bus) start();

        const page = flowsConsolePage(this.consoleDir);
        return {
            prefix: FLOWS_PREFIX,
            router: createFlowsController(service, registry),
            routePermissions: [{ path: FLOWS_PREFIX, read: 'flows:read', write: 'flows:read' }],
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
                processors: [new CliFlowsCommandProcessor(service)],
            },
            mcpProviders: [new FlowsMcpToolProvider(service, registry)],
            attentionProviders: [
                {
                    name: 'flows',
                    getAsync: () => [
                        ...(store.kind === 'memory'
                            ? [{ id: 'flows.memory', level: 'warning' as const, title: 'Flows are kept in memory and are lost on restart', detail: 'Set the database setting of the flows plugin to keep flows and their runs.' }]
                            : []),
                        ...triggers.attentionItems(),
                    ],
                },
            ],
            service,
            store,
            registry,
            worker,
            triggers,
            ready,
            setEventBus: (next) => {
                bus = next;
                start();
            },
            setPermissionCatalog: (catalog) => {
                permissionCatalog = catalog;
            },
            prune,
            dispose: () => (disposing ??= (async () => {
                unsubscribePlugins?.();
                if (pruneTimer) clearInterval(pruneTimer);
                if (pruneJobRegistered) scheduler?.unregister?.(PRUNE_JOB_ID);
                triggers.dispose();
                await worker.drain();
                await store.close();
            })()),
        };
    }
}
