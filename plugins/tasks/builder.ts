import type { Router } from 'express';
import type { AuditEntry, CliEventDeclaration, ICliAttentionProvider, CliInstalledPlugin, CliPluginLogger, ICliCache, ICliEventBus } from '@qodalis/cli-server-abstractions';
import type { CliDatabases, CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { TASKS_PERMISSION_ENTRIES, TASKS_PREFIX, createTasksController } from './controller';
import { usersDirectory, type TasksDirectory } from './directory';
import { TASKS_EVENTS } from './events';
import { MemoryTasksStore } from './memory-store';
import { tasksInstalledPlugin } from './package-info';
import { DEFAULT_TASKS_SETTINGS, DIRECTORY_TAG, TasksService, type TasksSettings } from './service';
import { SqlTasksStore, type TasksTableOptions } from './sql-store';
import type { TasksStore } from './store';

/** The job that removes the tasks deleted more than `deletedTaskDays` ago (registered with the jobs plugin when it is mounted). */
export const CLEANUP_JOB_ID = 'tasks.cleanup';
const DAY_MS = 86_400_000;

/** The job scheduler the cleanup job is registered on (the jobs plugin's `CliJobScheduler`, structurally, as flows uses it). */
export interface TasksJobScheduler {
    register(job: { executeAsync(context: { properties: Record<string, unknown>; logger: { info(m: string): void } }): Promise<void> }, options: Record<string, unknown>): string;
    unregister?(id: string): boolean;
}

/** What `build()` returns: mount it with `mountPlugin` (or `builder.addPlugin(tasksPluginEntry)`). */
export interface CliTasksPluginResult {
    prefix: string;
    router: Router;
    permissions: Array<{ name: string; description: string; group: string }>;
    installedPlugin: CliInstalledPlugin;
    events: CliEventDeclaration[];
    attentionProviders: ICliAttentionProvider[];
    service: TasksService;
    shared: Array<{ name: string; value: unknown }>;
    store: TasksStore;
    ready: Promise<void>;
    setEventBus(bus: ICliEventBus): void;
    setCache(cache: ICliCache): void;
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** Removes the tasks deleted more than the retention ago; returns how many. */
    cleanup(): Promise<number>;
    dispose(): Promise<void>;
}

/**
 * Builds the tasks plugin: projects, tasks, a board and My work, kept in memory or in a database of the databases plugin.
 *
 * ```ts
 * mountPlugin(new CliTasksBuilder().useDatabase(databases, 'main').build());
 * ```
 */
export class CliTasksBuilder {
    private store?: TasksStore;
    private settingsFn: () => TasksSettings = () => DEFAULT_TASKS_SETTINGS;
    private directoryFn?: () => TasksDirectory | undefined;
    private directoryExplicit = false;
    private scheduler?: TasksJobScheduler;
    private auditFn?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    private loggerRef?: CliPluginLogger;
    private clock: () => Date = () => new Date();
    private backgroundWork = true;
    private myWorkTimeoutMs = 2000;

    /** Keeps projects and tasks in memory (lost on a restart): development and tests. */
    useMemory(): this {
        this.store = new MemoryTasksStore();
        return this;
    }

    /** Keeps them in a database of the databases plugin (its tables are created by the migration source `qcli-tasks`). */
    useDatabase(databases: CliDatabases | { databases: CliDatabases }, name = 'main', options: TasksTableOptions = {}): this {
        const set = 'databases' in databases && typeof (databases as { database?: unknown }).database !== 'function' ? (databases as { databases: CliDatabases }).databases : (databases as CliDatabases);
        const runner = set.database(name);
        if (!runner) throw new Error(`unknown database: ${name}`);
        const history = { tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables };
        const store = new SqlTasksStore({ connection: runner.connection, ...history, ...options, history });
        try {
            runner.addSource(store.migrationSource);
        } catch {
            // already added
        }
        this.store = store;
        return this;
    }

    useConnection(connection: CliSqlConnection, options: TasksTableOptions = {}): this {
        this.store = new SqlTasksStore({ connection, ...options });
        return this;
    }

    useStore(store: TasksStore): this {
        this.store = store;
        return this;
    }

    /** The settings, read when they are used (the plugin entry passes the live settings). */
    setSettings(fn: () => TasksSettings): this {
        this.settingsFn = fn;
        return this;
    }

    /** Who the accounts are (the users plugin's directory by default, taken from the plugin services when mounted). */
    setDirectory(directory: TasksDirectory | (() => TasksDirectory | undefined) | undefined): this {
        this.directoryFn = typeof directory === 'function' ? directory : directory ? () => directory : undefined;
        this.directoryExplicit = true;
        return this;
    }

    setScheduler(scheduler: TasksJobScheduler | undefined): this {
        this.scheduler = scheduler;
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

    /** `false`: no timer or job removes deleted tasks (tests call `cleanup()`). */
    background(on: boolean): this {
        this.backgroundWork = on;
        return this;
    }

    /** How long a My work provider may take before it is left out (default 2000 ms). */
    setMyWorkTimeout(ms: number): this {
        this.myWorkTimeoutMs = ms;
        return this;
    }

    build(): CliTasksPluginResult {
        const store = this.store ?? new MemoryTasksStore();
        let directory = this.directoryFn;
        const service = new TasksService({
            store,
            directory: () => directory?.(),
            settings: () => this.settingsFn(),
            clock: this.clock,
            logger: this.loggerRef,
            audit: this.auditFn,
            myWorkTimeoutMs: this.myWorkTimeoutMs,
        });
        const settings = () => this.settingsFn();
        let timer: NodeJS.Timeout | undefined;
        let jobRegistered = false;
        const scheduler = this.scheduler;
        const unregisterCache: Array<() => void> = [];
        const ready = store.ready();
        ready.catch((err) => this.loggerRef?.warn(`tasks: schema failed: ${String(err)}`));
        const warn = (what: string) => (err: unknown) => this.loggerRef?.warn(`tasks: ${what}: ${err instanceof Error ? err.message : String(err)}`);
        if (this.backgroundWork) {
            void ready.then(() => {
                if (scheduler) {
                    try {
                        scheduler.register(
                            { executeAsync: async (context) => void Object.assign(context.properties, { removed: await service.cleanup() }) },
                            { id: CLEANUP_JOB_ID, name: 'Tasks: remove deleted tasks', description: 'Removes for good the tasks deleted more than the retention ago', group: 'tasks', tags: ['tasks'], schedule: '30 3 * * *', maxRetries: 0, overlapPolicy: 'skip', enabled: true },
                        );
                        jobRegistered = true;
                    } catch (err) {
                        warn('registering the cleanup job')(err);
                    }
                } else {
                    timer = setInterval(() => void service.cleanup().catch(warn('removing deleted tasks')), DAY_MS);
                    timer.unref?.();
                }
            }, () => undefined);
        }
        void settings;
        return {
            prefix: TASKS_PREFIX,
            router: createTasksController(service),
            permissions: TASKS_PERMISSION_ENTRIES,
            installedPlugin: tasksInstalledPlugin,
            events: TASKS_EVENTS,
            attentionProviders: [
                {
                    name: 'tasks',
                    getAsync: () =>
                        store.kind === 'memory' ? [{ id: 'tasks.memory', level: 'warning' as const, title: 'Tasks are kept in memory and are lost on restart', detail: 'Set the database setting of the tasks plugin to keep projects and tasks.' }] : [],
                },
            ],
            service,
            shared: [{ name: 'tasks', value: service }],
            store,
            ready,
            setEventBus: (bus) => service.setEventBus(bus),
            setCache: (cache) => {
                service.cache = cache;
                for (const off of unregisterCache.splice(0)) off();
                // The cached boards and lists go when a task event arrives, on every copy: the tags are the project's and the cross-project lists'
                // The cached user directory goes when the users plugin publishes that an account or a group changed
                for (const pattern of ['user:*', 'group:*']) unregisterCache.push(cache.local.invalidateOn(pattern, () => [DIRECTORY_TAG], { title: 'Drops the cached user directory of the tasks plugin' }));
                unregisterCache.push(
                    cache.invalidateOn('task:*', (event) => [`project:${String((event.data as { projectId?: unknown }).projectId ?? '')}`, 'lists'], { title: 'Drops the cached boards and task lists of the project' }),
                );
            },
            setServices: (services) => {
                if (!this.directoryExplicit) directory = () => usersDirectory(services);
            },
            cleanup: () => service.cleanup(),
            dispose: async () => {
                if (timer) clearInterval(timer);
                if (jobRegistered) scheduler?.unregister?.(CLEANUP_JOB_ID);
                for (const off of unregisterCache.splice(0)) off();
                await store.close();
            },
        };
    }
}
