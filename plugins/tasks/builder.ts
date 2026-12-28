import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import { createTasksChoices } from './choices';
import type { CliConsoleModulePage } from '@qodalis/cli-server-abstractions';
import { tasksConsolePage } from './console-page';
import type { Router } from 'express';
import type { AuditEntry, CliEventDeclaration, ICliAttentionProvider, CliInstalledPlugin, CliPluginLogger, ICliCache, ICliEventBus, ICliNotifications, FlowsNamesPort, FlowStepType } from '@qodalis/cli-server-abstractions';
import type { CliDatabases, CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { TasksActions } from './actions';
import { createTasksFlowSteps } from './flow-steps';
import { CliTasksCommandProcessor } from './commands';
import { TASKS_PERMISSION_ENTRIES, TASKS_PREFIX, createTasksController } from './controller';
import { usersDirectory, type TasksDirectory } from './directory';
import { TASKS_EVENTS } from './events';
import { TasksMcpToolProvider } from './mcp';
import { MemoryTasksStore } from './memory-store';
import { tasksInstalledPlugin } from './package-info';
import { DEFAULT_TASKS_SETTINGS, DIRECTORY_TAG, TasksService, type TasksSettings } from './service';
import { SqlTasksStore, type TasksTableOptions } from './sql-store';
import type { TasksStore } from './store';

/** The job that removes the tasks deleted more than `deletedTaskDays` ago (registered with the jobs plugin when it is mounted). */
export const CLEANUP_JOB_ID = 'tasks.cleanup';
/** The job that tells people their tasks are due tomorrow or overdue, every day at 08:00 in the tasks time zone (registered when the jobs plugin is mounted; without it there are no reminders). */
export const REMINDERS_JOB_ID = 'tasks.reminders';
/** Its schedule: 08:00 every day, in the tasks time zone (the job is registered with it). */
export const REMINDERS_SCHEDULE = '0 8 * * *';
const DAY_MS = 86_400_000;

/** The job scheduler the cleanup job is registered on (the jobs plugin's `CliJobScheduler`, structurally, as flows uses it). */
export interface TasksJobScheduler {
    register(job: { executeAsync(context: { properties: Record<string, unknown>; logger: { info(m: string): void } }): Promise<void> }, options: Record<string, unknown>): string;
    unregister?(id: string): boolean;
}

/** What `build()` returns: mount it with `mountPlugin` (or `builder.addPlugin(tasksPluginEntry)`). */
export interface CliTasksPluginResult {
    /** The choice providers of the plugin, registered by `mountPlugin`. */
    choices: CliChoiceRegistration[];
    prefix: string;
    router: Router;
    permissions: Array<{ name: string; description: string; group: string }>;
    installedPlugin: CliInstalledPlugin;
    consolePages: CliConsoleModulePage[];
    events: CliEventDeclaration[];
    attentionProviders: ICliAttentionProvider[];
    service: TasksService;
    /** The `todo` command tree and the MCP tools. */
    module: { name: string; version: string; description: string; author: { name: string; email: string }; icon: string; processors: CliTasksCommandProcessor[] };
    mcpProviders: TasksMcpToolProvider[];
    /** The steps `tasks.*` and the trigger `trigger.task`, for the flows plugin (the server shares them as `flows.steps:tasks`). */
    flowSteps: { plugin: 'tasks'; steps: FlowStepType[] };
    shared: Array<{ name: string; value: unknown }>;
    store: TasksStore;
    ready: Promise<void>;
    setEventBus(bus: ICliEventBus): void;
    setCache(cache: ICliCache): void;
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** The server's notifications (set when mounted; a builder given its own with {@link CliTasksBuilder.setNotifications} keeps that one). */
    setNotifications(notifications: ICliNotifications): void;
    /** Tells the people their tasks are due tomorrow or overdue, one digest each (what the daily job runs, once a day per deployment); returns the counts. */
    sendReminders(): Promise<{ checked: number; due: number; overdue: number; notified: number; skipped: boolean }>;
    /** Resolves when the notifications of the writes so far were sent (they are sent after the answer). */
    whenNotified(): Promise<void>;
    /** Removes the tasks deleted more than the retention ago; returns how many. */
    cleanup(): Promise<number>;
    /** Another plugin was mounted or removed (the server calls it): prunes the memberships of flows that are gone once the flows plugin is ready. */
    pluginsChanged(): void;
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
    private notificationsFn: () => ICliNotifications | undefined = () => undefined;
    private timeZone?: string;
    private consoleDir?: string | false;
    private notificationsExplicit = false;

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

    /** The server's notifications (the Console's bell), read when something is sent: without them nobody is notified. */
    setNotifications(get: ICliNotifications | (() => ICliNotifications | undefined) | undefined): this {
        this.notificationsFn = typeof get === 'function' ? get : () => get;
        this.notificationsExplicit = true;
        return this;
    }

    /** The tasks time zone (IANA): the calendar day for overdue, the due filters, My work and the reminders, whose job is registered with it (default: the server's). */
    setTimeZone(timeZone: string | undefined): this {
        this.timeZone = timeZone;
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

    /** The Console page's build (default: the copy next to the package, else the npm package); `false` leaves the page out. */
    setConsoleDir(dir: string | false): this {
        this.consoleDir = dir;
        return this;
    }

    build(): CliTasksPluginResult {
        const consolePage = tasksConsolePage(this.consoleDir);
        const store = this.store ?? new MemoryTasksStore();
        let directory = this.directoryFn;
        let mountedNotifications: ICliNotifications | undefined;
        let flows: () => FlowsNamesPort | undefined = () => undefined;
        const service = new TasksService({
            flows: () => flows(),
            store,
            directory: () => directory?.(),
            settings: () => this.settingsFn(),
            clock: this.clock,
            logger: this.loggerRef,
            audit: this.auditFn,
            myWorkTimeoutMs: this.myWorkTimeoutMs,
            notifications: () => mountedNotifications ?? this.notificationsFn(),
            timeZone: this.timeZone,
        });
        const actions = new TasksActions(service, this.clock, () => service.timeZone);
        const settings = () => this.settingsFn();
        let timer: NodeJS.Timeout | undefined;
        const jobsRegistered: string[] = [];
        const scheduler = this.scheduler;
        const unregisterCache: Array<() => void> = [];
        const ready = store.ready();
        ready.catch((err) => this.loggerRef?.warn(`tasks: schema failed: ${String(err)}`));
        // Once after start-up, as soon as the flows plugin is there and ready; a skipped try (flows absent, not ready, failed) is tried again at the next plugin change and the daily cleanup
        let pruned = false;
        let pruning = false;
        const prune = (): void => {
            if (pruned || pruning || !flows()) return;
            pruning = true;
            void ready
                .then(() => service.pruneStaleFlowMembers())
                .then((result) => void (pruned = result.skipped === undefined))
                .catch((err) => this.loggerRef?.warn(`tasks: pruning flow memberships: ${String(err)}`))
                .finally(() => void (pruning = false));
        };
        const warn = (what: string) => (err: unknown) => this.loggerRef?.warn(`tasks: ${what}: ${err instanceof Error ? err.message : String(err)}`);
        if (this.backgroundWork) {
            void ready.then(() => {
                if (scheduler) {
                    try {
                        scheduler.register(
                            { executeAsync: async (context) => void Object.assign(context.properties, { removed: await service.cleanup() }) },
                            { id: CLEANUP_JOB_ID, name: 'Tasks: remove deleted tasks', description: 'Removes for good the tasks deleted more than the retention ago', group: 'tasks', tags: ['tasks'], schedule: '30 3 * * *', maxRetries: 0, overlapPolicy: 'skip', enabled: true },
                        );
                        jobsRegistered.push(CLEANUP_JOB_ID);
                    } catch (err) {
                        warn('registering the cleanup job')(err);
                    }
                    try {
                        scheduler.register(
                            { executeAsync: async (context) => void Object.assign(context.properties, await service.sendDueReminders()) },
                            { id: REMINDERS_JOB_ID, name: 'Tasks: due and overdue reminders', description: 'Tells the assignees of the tasks due tomorrow and of those that became overdue', group: 'tasks', tags: ['tasks'], schedule: REMINDERS_SCHEDULE, timeZone: service.timeZone, maxRetries: 0, overlapPolicy: 'skip', enabled: true },
                        );
                        jobsRegistered.push(REMINDERS_JOB_ID);
                    } catch (err) {
                        warn('registering the reminders job')(err);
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
            consolePages: consolePage ? [consolePage] : [],
            events: TASKS_EVENTS,
            attentionProviders: [
                {
                    name: 'tasks',
                    getAsync: () =>
                        store.kind === 'memory' ? [{ id: 'tasks.memory', level: 'warning' as const, title: 'Tasks are kept in memory and are lost on restart', detail: 'Set the database setting of the tasks plugin to keep projects and tasks.' }] : [],
                },
            ],
            service,
            module: {
                name: 'tasks',
                version: tasksInstalledPlugin.version ?? '1.0.0',
                description: 'Tasks: projects, a board, My work and the todo commands',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '✅',
                processors: [new CliTasksCommandProcessor(actions)],
            },
            mcpProviders: [new TasksMcpToolProvider(actions)],
            choices: createTasksChoices(() => service),
            shared: [{ name: 'tasks', value: service }, { name: 'flows.guards:tasks', value: service.flowGuards() }],
            flowSteps: { plugin: 'tasks', steps: createTasksFlowSteps(service, actions) },
            whenNotified: () => service.whenNotified(),
            store,
            ready,
            setEventBus: (bus) => service.setEventBus(bus),
            setCache: (cache) => {
                service.cache = cache;
                // The cached lists and boards hold titles of private projects: the Cache page shows their keys and sizes, never their values
                (cache as { declarePrivate?: () => void }).declarePrivate?.();
                for (const off of unregisterCache.splice(0)) off();
                service.watchProviders();
                // The cached boards and lists go when a task event arrives, on every copy: the tags are the project's and the cross-project lists'
                // The cached user directory goes when the users plugin publishes that an account or a group changed
                for (const pattern of ['user:*', 'group:*']) unregisterCache.push(cache.local.invalidateOn(pattern, () => [DIRECTORY_TAG], { title: 'Drops the cached user directory of the tasks plugin' }));
                unregisterCache.push(
                    cache.invalidateOn('task:*', (event) => {
                        const data = event.data as { projectId?: unknown; actor?: { id?: unknown } };
                        // A project's events drop its boards and lists and every cross-project list (and the counts); a person's reading of mentions, their counts
                        return event.type === 'task:mentions-read' ? ['lists', `mywork:${String(data.actor?.id ?? '')}`] : [`project:${String(data.projectId ?? '')}`, 'lists'];
                    }, { title: 'Drops the cached boards and task lists of the project' }),
                );
            },
            setServices: (services) => {
                if (!this.directoryExplicit) directory = () => usersDirectory(services);
                flows = () => services.get<FlowsNamesPort>('flows');
                prune();
            },
            // Another plugin was mounted: when it is flows, the stale memberships are pruned as soon as it is ready
            pluginsChanged: () => prune(),
            setNotifications: (notifications) => {
                if (!this.notificationsExplicit) mountedNotifications = notifications;
            },
            sendReminders: () => service.sendDueReminders(),
            cleanup: () => service.cleanup(),
            dispose: async () => {
                if (timer) clearInterval(timer);
                await service.whenNotified();
                for (const id of jobsRegistered.splice(0)) scheduler?.unregister?.(id);
                for (const off of unregisterCache.splice(0)) off();
                service.dispose();
                await store.close();
            },
        };
    }
}
