/**
 * The entry point of the tasks plugin (`qodalis.entry`, `builder.addPlugin`): projects with a board and a list, tasks with a status,
 * people, comments and a history, and one inbox per person (My work). With a `database` setting it keeps them in that database of the
 * databases plugin; without one, in memory. The users plugin says who the accounts are (assignees, mentions, who sees a private
 * project); the jobs plugin runs the daily removal of deleted tasks. Other plugins add entries to My work through the shared service
 * `tasks` (`tasks.myWork.register`).
 */
import { addConfigHints, type CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult, ICliNotifications } from '@qodalis/cli-server-abstractions';
import type { CliDatabases } from '@qodalis/cli-server-plugin-databases';
import { CATEGORIES, DEFAULT_STATUSES, LIMITS, type StatusCategory } from './model';
import { CliTasksBuilder, type TasksJobScheduler } from './builder';
import { DEFAULT_NOTIFY_SETTINGS, NOTIFY_KINDS, type NotifyKind } from './notifications';
import { DEFAULT_FLOW_TASKS_PER_HOUR, DEFAULT_FLOW_TASKS_PER_RUN } from './flow-rules';
import { DEFAULT_TASKS_SETTINGS, type TasksSettings } from './service';
import { isTimeZone } from './when';

export const plugin: CliPluginEntryInfo = {
    id: 'tasks',
    package: '@qodalis/cli-server-plugin-tasks',
    title: 'Tasks',
    icon: '✅',
    requires: { users: '*', databases: '*' },
    optional: { jobs: '*' },
    provides: ['tasks'],
};

/** After the users, databases and jobs plugins whose accounts, database and scheduler it uses (and after flows, which adds to its My work). */
export const order = 65;

/** The setting of each kind of notification (the server's notifications have no per-person preferences, so a kind is on or off for everyone). */
export const NOTIFY_SETTING_KEYS: Record<NotifyKind, string> = { assigned: 'notifyAssigned', mentioned: 'notifyMentioned', comment: 'notifyComments', status: 'notifyStatus', due: 'notifyDue', overdue: 'notifyOverdue' };
const NOTIFY_LABELS: Record<NotifyKind, [string, string]> = {
    assigned: ['Notify: assigned to you', 'Tell a person when a task is assigned to them'],
    mentioned: ['Notify: mentioned', 'Tell a person when a task or comment mentions them'],
    comment: ['Notify: comments', 'Tell the assignees and watchers of a task about a new comment'],
    status: ['Notify: status changed', 'Tell the watchers of a task when its status changes'],
    due: ['Notify: due tomorrow', 'Put the tasks due tomorrow in the daily digest of their assignees (needs the jobs plugin)'],
    overdue: ['Notify: overdue', 'Put the tasks that became overdue (the last 7 days) in the daily digest of their assignees (needs the jobs plugin)'],
};

export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps projects and tasks; empty: the default SQL connection. Without a database the tasks are kept in memory (lost on a restart)',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (in memory)', legacy: { emptyMeans: 'none' } },
        requiresRestart: true,
    },
    { key: 'timeZone', label: 'Time zone', description: 'The IANA time zone (Europe/Chisinau) whose calendar days decide what is overdue, due today or this week, My work and the daily reminders (08:00 in this zone); empty: the time zone of the server', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } },
    { key: 'allowProjectCreation', label: 'Who may create projects', description: 'everyone: every account with tasks:use; admins: only tasks:admin', type: 'enum', default: 'everyone', validation: { options: ['everyone', 'admins'] } },
    { key: 'deletedTaskDays', label: 'Deleted task days', description: 'A deleted task is kept this many days, then removed for good by the daily cleanup', type: 'number', default: 30, validation: { min: 1, max: 3650 } },
    {
        key: 'defaultStatuses',
        label: 'Default statuses',
        description: 'The statuses of a new project, in order: a list of { name, category (todo, active, done), color? }; it keeps at least one todo and one done status and at most 20',
        type: 'json',
        default: DEFAULT_STATUSES.map((s) => ({ name: s.name, category: s.category, color: s.color })),
    },
    { key: 'flowTasksPerRun', label: 'Tasks a flow creates per run', description: 'The most tasks the steps of one run of a flow create; the next one fails with limit_reached. 0: no limit', type: 'number', default: DEFAULT_FLOW_TASKS_PER_RUN, validation: { min: 0, max: 100000 } },
    { key: 'flowTasksPerHour', label: 'Tasks a flow creates per hour', description: 'The most tasks the steps of one flow create in an hour, over all its runs; the next one fails with limit_reached. 0: no limit', type: 'number', default: DEFAULT_FLOW_TASKS_PER_HOUR, validation: { min: 0, max: 1000000 } },
    ...NOTIFY_KINDS.map((kind): CliConfigSettingDefinition => ({ key: NOTIFY_SETTING_KEYS[kind], label: NOTIFY_LABELS[kind][0], description: NOTIFY_LABELS[kind][1], type: 'boolean', default: DEFAULT_NOTIFY_SETTINGS[kind] })),
];

const STATUS_ROW_FIELDS: CliConfigSettingDefinition[] = [
    { key: 'name', label: 'Name', type: 'string', required: true, validation: { max: 60 }, placeholder: 'In review' },
    { key: 'category', label: 'Category', type: 'enum', required: true, validation: { options: [...CATEGORIES] } },
    { key: 'color', label: 'Color', type: 'string', validation: { max: 20 }, placeholder: '#3b82f6' },
];

/** Form of the settings: the statuses as rows, the time zone as a choice (checked), the notify switches in a group, units on the numbers (keys and stored values unchanged). */
addConfigHints(settings, {
    database: { group: 'Storage' },
    timeZone: {
        group: 'General',
        placeholder: 'Europe/Chisinau',
        choices: { provider: 'time-zones', allowCustom: true },
        // A zone the server's list does not name but the runtime knows (an old alias) is accepted
        validate: (value) => (typeof value === 'string' && value.trim() && !isTimeZone(value.trim()) ? `${value.trim()} is not an IANA time zone` : undefined),
    },
    allowProjectCreation: { group: 'General' },
    deletedTaskDays: { group: 'General', unit: 'days' },
    defaultStatuses: {
        group: 'Projects',
        items: { fields: STATUS_ROW_FIELDS },
        validate: (value) => {
            if (!Array.isArray(value)) return undefined;
            const rows = value as Array<{ category?: unknown }>;
            if (rows.length > LIMITS.statusesPerProject) return `at most ${LIMITS.statusesPerProject} statuses`;
            if (rows.length && !rows.some((r) => r?.category === 'todo')) return 'needs at least one todo status';
            if (rows.length && !rows.some((r) => r?.category === 'done')) return 'needs at least one done status';
            return undefined;
        },
    },
    flowTasksPerRun: { group: 'Flows', unit: 'tasks' },
    flowTasksPerHour: { group: 'Flows', unit: 'tasks' },
    ...Object.fromEntries(NOTIFY_KINDS.map((kind) => [NOTIFY_SETTING_KEYS[kind], { group: 'Notifications' }])),
});

/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a name. */
export const legacySettings: CliConfigSettingDefinition[] = settings.map((s) => (s.key === 'database' ? { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps projects and tasks; empty: in memory (lost on a restart)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } } : s));

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({ title: 'Tasks', description: 'Projects, tasks, a board and My work', settings: context.connections ? settings : legacySettings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const count = (key: string, fallback: number): number => {
        const value = Number(provider.value('settings', key));
        return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
    };
    const readSettings = (): TasksSettings => {
        const days = Number(provider.value('settings', 'deletedTaskDays'));
        const raw = provider.value('settings', 'defaultStatuses');
        const statuses: TasksSettings['defaultStatuses'] = Array.isArray(raw)
            ? (raw as unknown[])
                  .filter((s): s is { name: string; category: StatusCategory; color?: string | null } => !!s && typeof s === 'object' && typeof (s as { name?: unknown }).name === 'string' && CATEGORIES.includes((s as { category?: StatusCategory }).category as StatusCategory))
                  .slice(0, LIMITS.statusesPerProject)
            : DEFAULT_TASKS_SETTINGS.defaultStatuses;
        return {
            allowProjectCreation: text('allowProjectCreation') === 'admins' ? 'admins' : 'everyone',
            deletedTaskDays: Number.isFinite(days) && days > 0 ? days : 30,
            defaultStatuses: statuses.length ? statuses : DEFAULT_TASKS_SETTINGS.defaultStatuses,
            flowTasksPerRun: count('flowTasksPerRun', DEFAULT_FLOW_TASKS_PER_RUN),
            flowTasksPerHour: count('flowTasksPerHour', DEFAULT_FLOW_TASKS_PER_HOUR),
            notify: Object.fromEntries(NOTIFY_KINDS.map((kind) => [kind, provider.value('settings', NOTIFY_SETTING_KEYS[kind]) !== false])) as Record<NotifyKind, boolean>,
        };
    };
    const builder = new CliTasksBuilder();
    // The connection the setting names (empty: the default SQL one; none: no database); a server without connections reads the old name
    const named = text('database');
    const chosen = named === 'none' ? '' : (context.connections?.forSetting('database')?.name ?? named);
    const databases = chosen ? context.services.get<CliDatabases>('databases') : undefined;
    if (chosen && !databases) {
        if (named) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before tasks, or empty the database setting');
        context.logger.warn('tasks: the databases plugin is not loaded: tasks stay in memory');
    }
    const database = databases ? chosen : '';
    if (database && databases) {
        builder.useDatabase(databases, database, { ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}) });
    } else {
        builder.useMemory();
    }
    const timeZone = text('timeZone');
    if (timeZone) {
        if (isTimeZone(timeZone)) builder.setTimeZone(timeZone);
        else context.logger.warn(`tasks: the time zone ${timeZone} is not an IANA time zone: using the server's`);
    }
    builder.setNotifications(() => context.notifications as ICliNotifications | undefined).setSettings(readSettings).setAudit((entry) => context.audit(entry)).setLogger(context.logger);
    const scheduler = context.services.get<TasksJobScheduler>('jobs.scheduler');
    if (scheduler) builder.setScheduler(scheduler);
    if (context.options.background === false) builder.background(false);
    const configure = context.options.configure as ((builder: CliTasksBuilder) => void) | undefined;
    if (typeof configure === 'function') configure(builder);
    const result = builder.build();
    await result.ready;
    result.setServices(context.services);
    if (typeof context.provide === 'function') context.provide('tasks', result.service);
    else context.services.set('tasks', result.service);
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('tasks', () => result.dispose());
    return result as unknown as CliPluginEntryResult;
}
