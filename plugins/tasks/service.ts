import { randomUUID, createHash } from 'crypto';
import { PagingError, hasCliPermission, pagingOf, type FlowGuards, type FlowsNamesPort, type ICliCache, type ICliEventBus, type ICliNotifications, type CliPluginLogger, type AuditEntry } from '@qodalis/cli-server-abstractions';
import { userHolds, type DirectoryUser, type TasksDirectory } from './directory';
import { TasksError } from './errors';
import { DEFAULT_FLOW_TASKS_PER_HOUR, DEFAULT_FLOW_TASKS_PER_RUN, flowLimitDecision, publishDecision, publishRefusalText, runDataDecision } from './flow-rules';
import {
    CATEGORIES,
    DEFAULT_STATUSES,
    FLOW_ACTOR_PREFIX,
    flowActorId,
    LIMITS,
    MEMBER_KINDS,
    NIL_ID,
    PRIORITIES,
    PROJECT_KEY_PATTERN,
    ROLES,
    TASKS_PERMISSIONS,
    canSeeProject,
    changeCategoryProblem,
    completedAtAfter,
    defaultStatusOf,
    deleteStatusProblem,
    formatRef,
    parseDateText,
    parseDueDay,
    addedMentionNames,
    statusMoveData,
    parseProjectRef,
    parseTaskRef,
    roleAtLeast,
    isMemberOf,
    roleIn,
    textLength,
    workflowProblems,
    type AccessSubject,
    type ActivityKind,
    type ActivityRecord,
    type CommentRecord,
    type LabelRecord,
    type MemberRecord,
    type MentionRecord,
    type Priority,
    type ProjectRecord,
    type Role,
    type StatusCategory,
    type StatusRecord,
    type TaskRecord,
} from './model';
import { MyWorkRegistry, type MyWorkItem } from './my-work';
import { DEFAULT_NOTIFY_SETTINGS, NOTIFY_KINDS, REMINDERS_KEY_PREFIX, TasksNotifier, bulkNotificationInput, notificationInput, reminderDigestInput, reminderKey, type NotifyContent, type NotifyKind, type NotifySettings, type NotifySituation, type NotifyTaskRef } from './notifications';
import { dayBounds, parseDueText, reminderKind, reminderWindows, serverTimeZone, SOON_DAYS } from './when';
import {
    KeyTakenError,
    StatusGoneError,
    MY_WORK_KINDS,
    TASK_SORT_FIELDS,
    type AccessScope,
    type CompletedEffect,
    type MyWorkKind,
    type MyWorkQuery,
    type MyWorkRow,
    type TaskChange,
    type TaskQuery,
    type TaskRow,
    type TaskSortField,
    type TasksStore,
} from './store';

// ---------------------------------------------------------------------------------------------------------------- types

/** Who is calling: the signed-in user with their permissions, or the system (a server without sign-in, a plugin), who may do everything. */
export interface TasksCaller {
    userId?: string;
    userName?: string;
    can(permission: string): boolean;
    permissions?: string[];
    /**
     * Set when the caller is a step of a flow (spec section 19): `can` and `permissions` are the flow's granted permissions, and the flow
     * sees a project only as a member of kind `flow`. `runId` becomes the `sourceRef` of the tasks it creates; `hops` (how deep the run is) and
     * `correlationId` travel with the events its writes publish.
     */
    flow?: { id: string; name: string; runId?: string; hops?: number; correlationId?: string; /** `<runId>:<nodeId>:<visit>` of the step: the `sourceRef` of what it makes, so a retried step makes it once. */ key?: string };
}

export const SYSTEM_CALLER: TasksCaller = { userName: 'system', can: () => true };

export interface TasksSettings {
    allowProjectCreation: 'everyone' | 'admins';
    deletedTaskDays: number;
    defaultStatuses: Array<{ name: string; category: StatusCategory; color?: string | null }>;
    /** Per kind of notification: sent or not (default: all sent). */
    notify?: Partial<NotifySettings>;
    /** The most tasks a flow creates in one run (default 100; 0: no limit). */
    flowTasksPerRun?: number;
    /** The most tasks a flow creates in an hour (default 1000; 0: no limit). */
    flowTasksPerHour?: number;
}

export const DEFAULT_TASKS_SETTINGS: TasksSettings = { allowProjectCreation: 'everyone', deletedTaskDays: 30, defaultStatuses: DEFAULT_STATUSES.map((s) => ({ ...s })) };

export interface TasksServiceOptions {
    store: TasksStore;
    directory?: () => TasksDirectory | undefined;
    settings?: () => TasksSettings;
    clock?: () => Date;
    logger?: CliPluginLogger;
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    /** How long a My work provider may take before it is left out (default 2000 ms). */
    myWorkTimeoutMs?: number;
    /** The least time between two re-reads of the user directory for a name the cached copy lacks (default 5000 ms). */
    directoryRefreshMs?: number;
    /** The server's notifications (the Console's bell), read live; without them nobody is notified. */
    notifications?: () => ICliNotifications | undefined;
    /** The tasks time zone (IANA): the calendar day for overdue, the due filters, My work and the daily reminders (default: the server's). */
    timeZone?: string;
    /** The flows plugin's shared service (names of flows), read live; without it a member of kind flow cannot be added and a flow's name reads as deleted. */
    flows?: () => FlowsNamesPort | undefined;
}

export interface PersonView {
    id: string;
    name: string;
}

export interface StatusView {
    id: string;
    name: string;
    category: StatusCategory;
    position?: number;
    color: string | null;
}

export interface LabelView {
    id: string;
    name: string;
    color: string | null;
}

export interface TaskView {
    id: string;
    ref: string;
    projectId: string;
    projectKey: string;
    number: number;
    title: string;
    description?: string;
    status: StatusView;
    priority: Priority;
    reporter: PersonView | null;
    assignees: PersonView[];
    labels: LabelView[];
    parentId: string | null;
    parentRef: string | null;
    subtaskCount: number;
    dueAt: string | null;
    startAt: string | null;
    rank: string;
    completedAt: string | null;
    version: number;
    source: string | null;
    sourceRef: string | null;
    createdAt: string;
    updatedAt: string;
    /** Only on the answer of one task: whether the caller watches it. */
    watching?: boolean;
}

export interface ProjectView {
    id: string;
    key: string;
    name: string;
    description: string;
    private: boolean;
    archived: boolean;
    archivedAt: string | null;
    version: number;
    role: Role;
    /** Whether the account, or one of its groups, is in the members list: `role` is also given by `tasks:admin` and by a public project. */
    member: boolean;
    createdAt: string;
    updatedAt: string;
    taskCount?: number;
    openCount?: number;
    statuses?: StatusView[];
    labels?: LabelView[];
}

interface Access {
    caller: TasksCaller;
    userId?: string;
    /** The id kept as reporter and actor: the user's, or `system`. */
    actorId: string;
    actorName: string;
    subject: AccessSubject;
    scope: AccessScope;
    /** Who this is, for a cache key. */
    identity: string;
    /** Set for a step of a flow. */
    flow?: NonNullable<TasksCaller['flow']>;
}

interface ProjectContext {
    project: ProjectRecord;
    members: MemberRecord[];
    role: Role;
    member: boolean;
}

interface TaskContext extends ProjectContext {
    task: TaskRecord;
}

/** The people a write concerns; the watchers are read when it is called (after the write, off the request). */
type Situation = () => Promise<Omit<NotifySituation, 'canSee' | 'enabled' | 'actorId'>> | Omit<NotifySituation, 'canSee' | 'enabled' | 'actorId'>;

/** What one task of a bulk request would have told, kept until the whole request is done. */
interface BulkNote {
    ctx: ProjectContext;
    task: { id: string; number: number; title: string };
    situation: Situation;
    content: Partial<NotifyContent>;
    token: string;
}

export interface UpdateInput {
    title?: string;
    description?: string;
    statusId?: string;
    priority?: Priority;
    assignees?: string[];
    labels?: string[];
    parentId?: string | null;
    dueAt?: string | null;
    startAt?: string | null;
}

const UPDATE_FIELDS = ['title', 'description', 'statusId', 'priority', 'assignees', 'labels', 'parentId', 'dueAt', 'startAt'] as const;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const LIST_CACHE_SECONDS = 10;
const DIRECTORY_CACHE_SECONDS = 30;
/** The least time between two re-reads of the directory for a name the cached copy does not know. */
const DIRECTORY_REFRESH_MS = 5000;
/** The tag of the cached user directory; the plugin entry drops it on the users plugin's user and group events. */
export const DIRECTORY_TAG = 'directory';
/** How long the prune waits for the flows plugin to be ready. */
const FLOWS_READY_MS = 30_000;
const DAY_MS = 86_400_000;
/** The reminder runs are kept this many days. */
const REMINDER_RUNS_DAYS = 30;
const CLIP = 1000;

/** What an event carries besides the project: the task, the names of its changed fields, and for a move where it went. */
interface EventData {
    task?: { id: string; number: number; version: number };
    /** For `task:commented`: which comment (an id, never its text) and what happened to it. */
    comment?: { id: string; action: 'added' | 'edited' | 'deleted' };
    fields?: string[];
    move?: { from: StatusRecord | undefined; to: StatusRecord };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const clip = (text: string): string => (text.length > CLIP ? `${text.slice(0, CLIP)}…` : text);
const unique = <T>(list: T[]): T[] => [...new Set(list)];
const sameList = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/**
 * Projects and tasks (the spec's sections 4 to 7): every decision (who sees what, limits, versions, the place of a card) is made here;
 * the store writes and the controller maps routes. A project or task the caller may not see is `not found`, the same answer as one that
 * does not exist, reached by the same sequence of store calls.
 */
export class TasksService {
    private readonly store: TasksStore;
    private bus?: ICliEventBus;
    /** The server's cache, the namespace `tasks` (set when mounted). */
    cache?: ICliCache;
    readonly myWork: MyWorkRegistry;
    private readonly notifier: TasksNotifier;

    constructor(private readonly options: TasksServiceOptions) {
        this.store = options.store;
        this.notifier = new TasksNotifier({
            notifications: () => options.notifications?.(),
            users: async () => {
                const dir = this.directory();
                return dir ? this.directoryUsers(dir) : [];
            },
            settings: () => ({ ...DEFAULT_NOTIFY_SETTINGS, ...(this.settings.notify ?? {}) }),
            logger: options.logger,
        });
        this.myWork = new MyWorkRegistry(options.myWorkTimeoutMs ?? 2000, (m) => options.logger?.warn(m), () => this.watchProviders());
    }

    private unsubscribeFlows?: () => void;

    setEventBus(bus: ICliEventBus | undefined): void {
        this.bus = bus;
        this.unsubscribeFlows?.();
        this.unsubscribeFlows = undefined;
        // A flow that is deleted leaves the projects it was a member of (every copy does it, which is harmless: the removal is the same)
        if (bus) this.unsubscribeFlows = bus.subscribe('flow:deleted', (event) => void this.onFlowDeleted(String((event.data as { flowId?: unknown }).flowId ?? '')).catch((err) => this.options.logger?.warn(`tasks: removing a deleted flow from the projects: ${String(err)}`)), { title: 'Removes a deleted flow from the members of the projects', system: true });
    }

    /** Stops listening (the server's shutdown). */
    dispose(): void {
        this.unsubscribeFlows?.();
        this.unsubscribeFlows = undefined;
        this.dropProviderWatches();
    }

    /** A flow was deleted: it is no longer a member of any project; the projects it was in are told (their members changed). Answers how many projects had it. */
    async onFlowDeleted(flowId: string): Promise<number> {
        if (!flowId) return 0;
        const projectIds = await this.store.removeMembersOf('flow', flowId);
        if (!projectIds.length) return 0;
        const access = await this.access(SYSTEM_CALLER);
        for (const project of await this.store.getProjects(projectIds)) {
            const members = await this.store.getMembers(project.id);
            this.restricted.clear();
            await this.emit('task:project-changed', access, { project, members, role: 'admin', member: false }, { fields: ['members'] });
            // The flow's parked waits on this project's tasks end with `forbidden` (nothing is parked when its runs went with it)
            await this.endFlowWaits(flowId, project.key);
        }
        return projectIds.length;
    }

    /**
     * Removes the memberships of flows that no longer exist (deleted while this plugin was not listening: the server was down, the plugin was mounted later, another
     * copy deleted them). It asks the flows plugin which of the member flow ids exist, in pages of 200, and removes the ones it did not return, the same way a live
     * deletion does (`onFlowDeleted`). Only when flows is there, ready within 30 seconds and every call answered: otherwise nothing is removed and it is logged.
     */
    async pruneStaleFlowMembers(): Promise<{ removed: number; skipped?: 'absent' | 'not_ready' | 'failed' }> {
        const log = this.options.logger;
        const port = this.options.flows?.();
        if (!port || typeof port.ready !== 'function') {
            log?.info?.('tasks: stale flow memberships are not pruned: the flows plugin is not available');
            return { removed: 0, skipped: 'absent' };
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const timedOut = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), FLOWS_READY_MS)));
            const outcome = await Promise.race([port.ready().then(() => 'ready' as const), timedOut]);
            if (outcome === 'timeout') {
                log?.warn('tasks: stale flow memberships are not pruned: the flows plugin was not ready within 30 seconds; the next cleanup tries again');
                return { removed: 0, skipped: 'not_ready' };
            }
        } catch (err) {
            log?.warn(`tasks: stale flow memberships are not pruned: the flows plugin is not usable (${err instanceof Error ? err.message : String(err)})`);
            return { removed: 0, skipped: 'failed' };
        } finally {
            if (timer) clearTimeout(timer);
        }
        let missing: string[];
        try {
            const ids = await this.store.memberSubjects('flow');
            const known = new Set<string>();
            for (let i = 0; i < ids.length; i += 200) {
                const page = ids.slice(i, i + 200);
                for (const id of Object.keys(await port.flowNames(page))) known.add(id);
            }
            missing = ids.filter((id) => !known.has(id));
        } catch (err) {
            // A failed call is no answer: not even the pages that came back are acted on
            log?.warn(`tasks: stale flow memberships are not pruned: the flows lookup failed (${err instanceof Error ? err.message : String(err)}); the next cleanup tries again`);
            return { removed: 0, skipped: 'failed' };
        }
        let removed = 0;
        for (const id of missing) {
            const projects = await this.onFlowDeleted(id);
            removed += projects;
            if (projects) log?.info?.(`tasks: removed the membership of the missing flow ${id} from ${projects} project(s)`);
        }
        return { removed };
    }

    private now(): Date {
        return (this.options.clock ?? (() => new Date()))();
    }

    private stamp(): string {
        return this.now().toISOString();
    }

    private get settings(): TasksSettings {
        return this.options.settings?.() ?? DEFAULT_TASKS_SETTINGS;
    }

    private directory(): TasksDirectory | undefined {
        return this.options.directory?.();
    }

    // ------------------------------------------------------------------ access

    /** Who is calling and what they hold; without `tasks:use` (or `tasks:admin`) nothing here is open to them (403, the same for every route). */
    private async access(caller: TasksCaller): Promise<Access> {
        const admin = caller.can(TASKS_PERMISSIONS.admin);
        const use = admin || caller.can(TASKS_PERMISSIONS.use);
        if (!use) throw TasksError.forbidden(TASKS_PERMISSIONS.use);
        if (caller.flow) {
            // A flow has no account and no groups: it acts with what it was granted, in the projects that list it as a member
            const flow = caller.flow;
            const subject: AccessSubject = { flowId: flow.id, groups: [], use, admin };
            const scope: AccessScope = admin ? { all: true } : { userId: flowActorId(flow.id), groups: [], membersOnly: true };
            return { caller, userId: undefined, actorId: flowActorId(flow.id), actorName: `Flow: ${flow.name}`, subject, scope, identity: `f:${flow.id}`, flow };
        }
        const userId = caller.userId;
        let groups: string[] = [];
        const dir = this.directory();
        if (dir && userId) {
            try {
                groups = await dir.groupsOf(userId);
            } catch (err) {
                this.options.logger?.warn(`tasks: groups of ${userId}: ${String(err)}`);
            }
        }
        const subject: AccessSubject = { userId, groups, use, admin };
        const scope: AccessScope = admin || !userId ? { all: true } : { userId, groups };
        const identity = scope && 'all' in scope ? 'all' : `u:${userId}|${groups.map((g) => g.toLowerCase()).sort().join(',')}`;
        return { caller, userId, actorId: userId ?? 'system', actorName: caller.userName ?? userId ?? 'system', subject, scope, identity };
    }

    private subjectOf(user: DirectoryUser): AccessSubject {
        return { userId: user.id, groups: user.groups, use: userHolds(user, TASKS_PERMISSIONS.use), admin: userHolds(user, TASKS_PERMISSIONS.admin) };
    }

    /** The project, its members and the caller's role; a project they cannot see, a malformed key and a missing one are all `not found` after the same two reads. */
    private async project(access: Access, ref: unknown, need: Role): Promise<ProjectContext> {
        const parsed = parseProjectRef(ref);
        const project = parsed ? await this.store.getProject(parsed.kind === 'key' ? { key: parsed.key } : { id: parsed.id }) : await this.store.getProject({ id: NIL_ID });
        const members = await this.store.getMembers(project?.id ?? NIL_ID);
        return this.checked(access, project, members, need);
    }

    private checked(access: Access, project: ProjectRecord | undefined, members: MemberRecord[], need: Role): ProjectContext {
        const role = project ? roleIn(project, members, access.subject) : null;
        if (!project || role === null) throw TasksError.notFound();
        if (!roleAtLeast(role, need)) throw TasksError.forbidden(`the project role ${need}`);
        if (need !== 'viewer' && project.archivedAt) throw TasksError.archived();
        return { project, members, role, member: isMemberOf(members, access.subject) };
    }

    /** A task by `KEY-n` or id, with its project: the reads are the same whether the task is missing or hidden. */
    private async task(access: Access, ref: unknown, need: Role): Promise<TaskContext> {
        const parsed = parseTaskRef(ref);
        let task: TaskRecord | undefined;
        let project: ProjectRecord | undefined;
        if (parsed?.kind === 'ref') {
            project = await this.store.getProject({ key: parsed.key });
            const members = await this.store.getMembers(project?.id ?? NIL_ID);
            const ctx = this.checked(access, project, members, 'viewer');
            task = await this.store.getTask({ projectId: ctx.project.id, number: parsed.number });
            if (!task) throw TasksError.notFound();
            return this.withNeed(access, { ...ctx, task }, need);
        }
        task = await this.store.getTask({ id: parsed?.kind === 'id' ? parsed.id : NIL_ID });
        project = await this.store.getProject({ id: task?.projectId ?? NIL_ID });
        const members = await this.store.getMembers(project?.id ?? NIL_ID);
        const ctx = this.checked(access, project, members, 'viewer');
        if (!task) throw TasksError.notFound();
        return this.withNeed(access, { ...ctx, task }, need);
    }

    private withNeed(_access: Access, ctx: TaskContext, need: Role): TaskContext {
        if (!roleAtLeast(ctx.role, need)) throw TasksError.forbidden(`the project role ${need}`);
        if (need !== 'viewer' && ctx.project.archivedAt) throw TasksError.archived();
        return ctx;
    }

    /** A write the store refused because its status is gone: 409 `conflict`. */
    private async guardStatus<T>(write: () => Promise<T>): Promise<T> {
        try {
            return await write();
        } catch (err) {
            if (err instanceof StatusGoneError) throw TasksError.statusGone();
            throw err;
        }
    }


    // ------------------------------------------------------------------ flows: limits, guards and waits (spec 19.1)

    /** A flow creates at most `flowTasksPerRun` tasks in a run and `flowTasksPerHour` in an hour (0: no limit); the step then fails with `limit_reached`. */
    private async checkFlowLimits(flow: NonNullable<TasksCaller['flow']>): Promise<void> {
        const perRun = this.settings.flowTasksPerRun ?? DEFAULT_FLOW_TASKS_PER_RUN;
        const perHour = this.settings.flowTasksPerHour ?? DEFAULT_FLOW_TASKS_PER_HOUR;
        if (perRun <= 0 && perHour <= 0) return;
        const inRun = perRun > 0 && flow.runId ? await this.store.countFlowTasks({ runId: flow.runId }) : 0;
        const since = new Date(this.now().getTime() - 3_600_000).toISOString();
        const inHour = perHour > 0 ? await this.store.countFlowTasks({ reporterId: flowActorId(flow.id), since }) : 0;
        const decided = flowLimitDecision({ perRun, perHour, inRun, inHour });
        if (decided.ok) return;
        // A step that runs again and finds the task it made is no new task: it is answered by the store
        if (flow.key && (await this.store.countFlowTasks({ sourceRef: flow.key })) > 0) return;
        throw TasksError.limitReached(decided.limit === 'run' ? `a flow creates at most ${decided.max} tasks in one run` : `a flow creates at most ${decided.max} tasks in an hour`);
    }

    /** The projects a flow is a member of, with their members (read once for the guards). */
    private async flowProjects(flowId: string): Promise<Array<{ project: ProjectRecord; members: MemberRecord[]; flowRole: Role }>> {
        const mine = await this.store.membershipsOf('flow', flowId);
        if (!mine.length) return [];
        const ids = unique(mine.map((m) => m.projectId));
        const [projects, members] = await Promise.all([this.store.getProjects(ids), this.store.getMembersOf(ids)]);
        return projects.map((project) => ({ project, members: members.filter((m) => m.projectId === project.id), flowRole: (mine.find((m) => m.projectId === project.id) as MemberRecord).role }));
    }

    /** The caller as the tasks service sees them, or null when they hold no `tasks:use` (nothing is open to them). */
    private async guardSubject(caller: { userId?: string; can(permission: string): boolean }): Promise<Access | null> {
        try {
            return await this.access({ userId: caller.userId, userName: caller.userId, can: (p) => caller.can(p) });
        } catch (err) {
            if (err instanceof TasksError && err.status === 403) return null;
            throw err;
        }
    }

    private readonly restricted = new Map<string, { value: boolean; at: number }>();

    /** The guards the flows plugin asks (shared as `flows.guards:tasks`): who reads what the runs of a flow hold, who puts a version of it live. */
    flowGuards(): FlowGuards {
        return {
            canSeeRunData: async (caller, flow) => {
                const admin = caller.can(TASKS_PERMISSIONS.admin);
                const projects = await this.flowProjects(flow.id);
                if (!projects.some((p) => p.project.private)) return true;
                if (admin) return true;
                const access = await this.guardSubject(caller);
                return runDataDecision({
                    callerAdmin: false,
                    projects: projects.map((p) => ({ private: p.project.private, callerCanSee: !!access && roleIn(p.project, p.members, access.subject) !== null })),
                });
            },
            restrictsRunData: async (flow) => {
                const known = this.restricted.get(flow.id);
                if (known && Date.now() - known.at < 5000) return known.value;
                const value = (await this.flowProjects(flow.id)).some((p) => p.project.private);
                this.restricted.set(flow.id, { value, at: Date.now() });
                return value;
            },
            canPublish: async (caller, flow, definition) => {
                const admin = caller.can(TASKS_PERMISSIONS.admin);
                const projects = await this.flowProjects(flow.id);
                const grantsAdmin = hasCliPermission(definition?.permissions ?? [], TASKS_PERMISSIONS.admin);
                if (!projects.length && !grantsAdmin) return undefined;
                const access = await this.guardSubject(caller);
                const decision = publishDecision({
                    callerAdmin: admin,
                    flowGrantsAdmin: grantsAdmin,
                    projects: projects.map((p) => ({ key: p.project.key, flowRole: p.flowRole, callerRole: access ? roleIn(p.project, p.members, access.subject) : null })),
                });
                return decision.allowed ? undefined : { message: publishRefusalText(decision) };
            },
            validate: async (flow, definition) => {
                const out: Array<{ nodeId?: string; field?: string; code: string; message: string }> = [];
                const uses = definition.nodes.filter((n) => n.type === 'trigger.task' || n.type.startsWith('tasks.'));
                if (!uses.length) return out;
                if (!hasCliPermission(definition.permissions ?? [], TASKS_PERMISSIONS.use)) {
                    out.push({ nodeId: uses[0].id, field: 'permissions', code: 'tasks_use_missing', message: 'the flow does not grant tasks:use: its task steps and trigger will fail' });
                }
                if (flow.id) {
                    const keys = new Set((await this.flowProjects(flow.id)).map((p) => p.project.key));
                    for (const node of definition.nodes) {
                        const written = node.type === 'trigger.task' || node.type === 'tasks.create' ? node.config.project : node.type.startsWith('tasks.') ? String(node.config.ref ?? '').split('-')[0] : undefined;
                        if (typeof written !== 'string' || !written.trim() || written.includes('{{')) continue;
                        const key = written.trim().toUpperCase();
                        if (!keys.has(key)) out.push({ nodeId: node.id, field: node.type === 'trigger.task' || node.type === 'tasks.create' ? 'project' : 'ref', code: 'not_a_member', message: `the flow is not a member of the project ${key}: ask a project admin to add it in the project's members` });
                    }
                }
                return out;
            },
        };
    }

    /** Whether the task exists (not deleted), whoever may read it: a wait tells a task that is gone from one it can no longer read. */
    async taskExists(id: string): Promise<boolean> {
        return !!(await this.store.getTask({ id }));
    }

    /** The waits of a flow on tasks of a project end with `forbidden` (the flow lost its place there). */
    private async endFlowWaits(flowId: string, projectKey: string): Promise<void> {
        const port = this.options.flows?.();
        if (!port?.failEventWaits) return;
        const prefix = `${projectKey}-`;
        try {
            await port.failEventWaits(flowId, 'tasks.wait', { code: 'forbidden', message: `the flow is no longer a member of the project ${projectKey}` }, (wait) => String(wait.match?.ref ?? '').startsWith(prefix));
        } catch (err) {
            this.options.logger?.warn(`tasks: ending the waits of flow ${flowId}: ${String(err)}`);
        }
    }

    // ------------------------------------------------------------------ small parsers

    private text(value: unknown, field: string, max: number, options: { min?: number; trim?: boolean } = {}): string {
        if (typeof value !== 'string') throw TasksError.invalidField(field, `${field} must be text`);
        const v = options.trim === false ? value : value.trim();
        const min = options.min ?? 0;
        const length = textLength(v);
        if (length < min) throw TasksError.invalidField(field, `${field} is required`);
        if (length > max) throw TasksError.invalidField(field, `${field} is at most ${max} characters`);
        return v;
    }

    /**
     * A due date (spec sections 17 and 18), the one place that reads it: `YYYY-MM-DD`, an ISO date-time (only its date part counts) or a word
     * (`today`, `tomorrow`, `yesterday`, a weekday, `+3d`, `-2d`, `+2w`) counted from today in the tasks time zone at the service's clock; `null`
     * clears. Answers the stored day `YYYY-MM-DDT00:00:00.000Z`. `none`, `clear` and `-` are not dates here (they are a command-line convenience).
     */
    resolveDueAt(value: unknown, field = 'dueAt'): string | null {
        if (value === null) return null;
        if (typeof value !== 'string') throw TasksError.invalidField(field, `${field} must be a date (2026-12-30), a word (today, tomorrow, fri, +3d) or null`);
        const parsed = parseDueText(value, this.now(), { timeZone: this.timeZone });
        if (!parsed.ok) throw TasksError.invalidField(field, parsed.message);
        const day = parsed.value === null ? null : parseDueDay(parsed.value);
        if (day === null) throw TasksError.invalidField(field, `${field} must be a date (2026-12-30), a word (today, tomorrow, fri, +3d) or null`);
        return day;
    }

    /**
     * A start (spec section 18): the words and days of {@link resolveDueAt}, resolved the same way, answered as the stored day
     * `YYYY-MM-DDT00:00:00.000Z`. A start keeps its time of day, unlike a due date (it is an instant): an ISO date-time is kept as the instant it names.
     */
    resolveStartAt(value: unknown, field = 'startAt'): string | null {
        if (typeof value === 'string') {
            const instant = parseDateText(value.trim());
            if (instant !== null) return instant;
        }
        return this.resolveDueAt(value, field);
    }

    private oneOf<T extends string>(value: unknown, field: string, list: readonly T[]): T {
        if (typeof value !== 'string' || !(list as readonly string[]).includes(value)) throw TasksError.invalidField(field, `${field} must be one of ${list.join(', ')}`);
        return value as T;
    }

    private color(value: unknown, field: string): string | null {
        if (value === undefined || value === null) return null;
        if (typeof value !== 'string' || !COLOR_PATTERN.test(value)) throw TasksError.invalidField(field, `${field} must be a color like #1a2b3c`);
        return value.toLowerCase();
    }

    private version(value: unknown): number {
        if (value === undefined || value === null || value === '') throw TasksError.invalidField('expectedVersion', 'expectedVersion is required');
        const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
        if (!Number.isInteger(n) || n < 1) throw TasksError.invalidField('expectedVersion', 'expectedVersion must be the version you read (a whole number)');
        return n;
    }

    private bodyOf(value: unknown): Record<string, unknown> {
        return isObject(value) ? value : {};
    }

    // ------------------------------------------------------------------ people

    /**
     * Every account with its groups and permissions, read through the server cache (30 seconds, this copy's memory, dropped on the users
     * plugin's user and group events): one read serves a whole bulk or list instead of one per task.
     */
    private async directoryUsers(dir: TasksDirectory): Promise<DirectoryUser[]> {
        const cache = this.cache?.local;
        return cache ? cache.getOrCreate('directory:users', () => dir.users(), { ttl: DIRECTORY_CACHE_SECONDS, tags: [DIRECTORY_TAG] }) : dir.users();
    }

    /**
     * The directory for a lookup that wants a name or an id: when the cached copy does not have it (`lacks` is true), the directory is read
     * once more, so an account created in the last 30 seconds without a user event (by code) is found. At most once per
     * {@link DIRECTORY_REFRESH_MS} across requests, so a typo cannot make every request read the user store.
     */
    private async directoryUsersFor(dir: TasksDirectory, lacks: (users: DirectoryUser[]) => boolean): Promise<DirectoryUser[]> {
        const users = await this.directoryUsers(dir);
        const cache = this.cache?.local;
        if (!cache || !lacks(users)) return users;
        const at = this.now().getTime();
        if (this.directoryRefreshedAt !== undefined && Math.abs(at - this.directoryRefreshedAt) < (this.options.directoryRefreshMs ?? DIRECTORY_REFRESH_MS)) return users;
        this.directoryRefreshedAt = at;
        try {
            await cache.deleteByTag(DIRECTORY_TAG);
            return await this.directoryUsers(dir);
        } catch (err) {
            this.options.logger?.warn(`tasks: re-reading the users: ${String(err)}`);
            return users;
        }
    }

    private directoryRefreshedAt: number | undefined;

    private async usersByAnyId(): Promise<Map<string, DirectoryUser>> {
        const dir = this.directory();
        if (!dir) return new Map();
        try {
            return new Map((await this.directoryUsers(dir)).map((u) => [u.id, u]));
        } catch (err) {
            this.options.logger?.warn(`tasks: reading the users: ${String(err)}`);
            return new Map();
        }
    }

    private async names(ids: string[]): Promise<Map<string, string>> {
        const users = await this.usersByAnyId();
        const flows = await this.flowNames(unique(ids).filter((id) => id.startsWith(FLOW_ACTOR_PREFIX)).map((id) => id.slice(FLOW_ACTOR_PREFIX.length)));
        return new Map(unique(ids).map((id) => [id, id.startsWith(FLOW_ACTOR_PREFIX) ? `Flow: ${flows[id.slice(FLOW_ACTOR_PREFIX.length)] ?? '(deleted)'}` : (users.get(id)?.name ?? (id === 'system' ? 'system' : id))]));
    }

    /** The names of flows by id from the flows plugin (none known without it, or when it fails: a flow then reads as deleted). */
    private async flowNames(ids: string[]): Promise<Record<string, string>> {
        const port = this.options.flows?.();
        if (!port || !ids.length) return {};
        try {
            return await port.flowNames(ids);
        } catch (err) {
            this.options.logger?.warn(`tasks: the names of flows: ${String(err)}`);
            return {};
        }
    }

    /** People named as assignees: ids or names of accounts that can see the project; anyone else is `invalid_field`, whether they exist or not. */
    private async people(input: unknown, field: string, ctx: ProjectContext, max: number): Promise<string[]> {
        if (!Array.isArray(input) || input.some((x) => typeof x !== 'string')) throw TasksError.invalidField(field, `${field} must be a list of people`);
        const list = unique((input as string[]).map((x) => x.trim()).filter(Boolean));
        if (list.length > max) throw TasksError.invalidField(field, `${field} has at most ${max} people`);
        const dir = this.directory();
        if (!dir) return list;
        const find = (users: DirectoryUser[], name: string) => users.find((u) => u.id === name) ?? users.find((u) => u.name.toLowerCase() === name.toLowerCase());
        const users = await this.directoryUsersFor(dir, (all) => list.some((name) => !find(all, name)));
        return list.map((name) => {
            const user = find(users, name);
            if (!user || user.disabled || !canSeeProject(ctx.project, ctx.members, this.subjectOf(user))) throw TasksError.invalidField(field, `${name} cannot be named here: they cannot see this project`);
            return user.id;
        });
    }

    /**
     * The ids of the accounts a text mentions that its previous text (`before`, empty for a new one) did not. A name that is nobody is
     * plain text; one that cannot see the project is `invalid_field`. A mention already in `before` is not looked at again: it stays valid
     * when that person later loses access.
     */
    private async mentionsIn(text: string, field: string, ctx: ProjectContext, before = ''): Promise<string[]> {
        const names = addedMentionNames(before, text);
        if (!names.length) return [];
        const dir = this.directory();
        if (!dir) return [];
        const known = (all: DirectoryUser[], name: string) => all.some((u) => !u.disabled && u.name.toLowerCase() === name.toLowerCase());
        const users = (await this.directoryUsersFor(dir, (all) => names.some((name) => !known(all, name)))).filter((u) => !u.disabled);
        const out: string[] = [];
        for (const name of names) {
            const user = users.find((u) => u.name.toLowerCase() === name.toLowerCase());
            if (!user) continue;
            if (!canSeeProject(ctx.project, ctx.members, this.subjectOf(user))) throw TasksError.invalidField(field, `@${name} cannot see this project`);
            out.push(user.id);
        }
        return unique(out);
    }

    private mention(taskId: string, commentId: string | null, userId: string, access: Access, at: string): MentionRecord {
        return { id: randomUUID(), taskId, commentId, userId, byId: access.actorId, at, readAt: null };
    }

    // ------------------------------------------------------------------ views

    private projectView(p: ProjectRecord, role: Role, member: boolean, extra: Partial<ProjectView> = {}): ProjectView {
        return { id: p.id, key: p.key, name: p.name, description: p.description, private: p.private, archived: p.archivedAt !== null, archivedAt: p.archivedAt, version: p.version, role, member, createdAt: p.createdAt, updatedAt: p.updatedAt, ...extra };
    }

    private statusView = (s: StatusRecord): StatusView => ({ id: s.id, name: s.name, category: s.category, position: s.position, color: s.color });
    private labelView = (l: LabelRecord): LabelView => ({ id: l.id, name: l.name, color: l.color });

    /** Task views for rows of any projects: the projects, statuses, labels and people are read once for all of them. */
    private async taskViews(rows: Array<TaskRow | TaskRecord>, description = false): Promise<TaskView[]> {
        if (!rows.length) return [];
        const [projects, statuses, labels, people] = await Promise.all([
            this.store.getProjects(unique(rows.map((r) => r.projectId))),
            this.store.getStatuses(unique(rows.map((r) => r.statusId))),
            this.store.getLabels(unique(rows.flatMap((r) => r.labels))),
            this.names(unique(rows.flatMap((r) => [...r.assignees, ...(r.reporterId ? [r.reporterId] : [])]))),
        ]);
        const byProject = new Map(projects.map((p) => [p.id, p]));
        const byStatus = new Map(statuses.map((s) => [s.id, s]));
        const byLabel = new Map(labels.map((l) => [l.id, l]));
        const person = (id: string): PersonView => ({ id, name: people.get(id) ?? id });
        return Promise.all(
            rows.map(async (r) => {
                const project = byProject.get(r.projectId)!;
                const status = byStatus.get(r.statusId);
                let subtaskCount = 'subtaskCount' in r ? r.subtaskCount : 0;
                let parentNumber = 'parentNumber' in r ? r.parentNumber : null;
                if (!('subtaskCount' in r)) {
                    subtaskCount = await this.store.countSubtasks(r.id);
                    if (r.parentId) parentNumber = (await this.store.getTask({ id: r.parentId }))?.number ?? null;
                }
                const view: TaskView = {
                    id: r.id,
                    ref: formatRef(project.key, r.number),
                    projectId: project.id,
                    projectKey: project.key,
                    number: r.number,
                    title: r.title,
                    ...(description && 'description' in r ? { description: r.description } : {}),
                    status: status ? { id: status.id, name: status.name, category: status.category, color: status.color } : { id: r.statusId, name: '', category: 'todo', color: null },
                    priority: r.priority,
                    reporter: r.reporterId ? person(r.reporterId) : null,
                    assignees: r.assignees.map(person),
                    labels: r.labels.map((id) => byLabel.get(id)).filter((l): l is LabelRecord => !!l).map(this.labelView),
                    parentId: r.parentId,
                    parentRef: r.parentId && parentNumber ? formatRef(project.key, parentNumber) : null,
                    subtaskCount,
                    dueAt: r.dueAt,
                    startAt: r.startAt,
                    rank: r.rank,
                    completedAt: r.completedAt,
                    version: r.version,
                    source: r.source,
                    sourceRef: r.sourceRef,
                    createdAt: r.createdAt,
                    updatedAt: r.updatedAt,
                };
                return view;
            }),
        );
    }

    private async taskView(task: TaskRecord): Promise<TaskView> {
        return (await this.taskViews([task], true))[0];
    }

    // ------------------------------------------------------------------ events and the cache

    private async invalidate(projectId: string): Promise<void> {
        const cache = this.cache;
        if (!cache) return;
        // The event path (`invalidateOn`, set up when the plugin is mounted) does the same for every copy; this one makes the writer's own next read fresh
        await Promise.all([cache.deleteByTag(`project:${projectId}`), cache.deleteByTag('lists')]).catch((err) => this.options.logger?.warn(`tasks: dropping cached answers: ${String(err)}`));
    }

    /** The accounts that may see a project: the audience of its events (everyone, on a server without a users plugin). */
    private async audienceOf(ctx: ProjectContext): Promise<{ userIds?: string[] }> {
        const dir = this.directory();
        if (!dir) return {};
        try {
            const users = await this.directoryUsers(dir);
            return { userIds: users.filter((u) => !u.disabled && canSeeProject(ctx.project, ctx.members, this.subjectOf(u))).map((u) => u.id) };
        } catch (err) {
            // Never wider than known: a failing directory sends the event to nobody
            this.options.logger?.warn(`tasks: the audience of an event: ${String(err)}`);
            return { userIds: [] };
        }
    }

    private async emit(type: string, access: Access, ctx: ProjectContext, data: EventData = {}): Promise<void> {
        await this.emitMany(type, access, ctx, [data]);
    }

    /** Publishes one event per item with one audience (the accounts that can see the project) and one drop of the cached answers. */
    private async emitMany(type: string, access: Access, ctx: ProjectContext, items: EventData[]): Promise<void> {
        await this.invalidate(ctx.project.id);
        if (!this.bus || !items.length) return;
        try {
            const audience = await this.audienceOf(ctx);
            // A step of a flow publishes one event deeper than its run and keeps the run's correlation id; flows started by it tell the chain by `hops`
            const chain = access.flow ? { hops: (access.flow.hops ?? 0) + 1, ...(access.flow.correlationId ? { correlationId: access.flow.correlationId } : {}) } : undefined;
            for (const data of items) {
                await this.bus.publish(
                    type,
                    {
                        projectId: ctx.project.id,
                        projectKey: ctx.project.key,
                        ...(data.task ? { ref: formatRef(ctx.project.key, data.task.number), taskId: data.task.id, version: data.task.version } : { version: ctx.project.version }),
                        actor: { id: access.actorId, name: access.actorName, ...(access.flow ? { flowId: access.flow.id, ...(access.flow.runId ? { runId: access.flow.runId } : {}) } : {}) },
                        ...(data.fields ? { fields: data.fields } : {}),
                        ...(data.comment ? { commentId: data.comment.id, commentAction: data.comment.action } : {}),
                        ...(data.move ? statusMoveData(data.move.from, data.move.to) : {}),
                    },
                    audience,
                    chain,
                );
            }
        } catch (err) {
            this.options.logger?.warn(`tasks: publishing ${type}: ${String(err)}`);
        }
    }

    private audit(access: Access, action: string, target: string): void {
        try {
            void Promise.resolve(this.options.audit?.({ event: `tasks.${action}`, username: access.actorName, actor: access.actorName, ...(access.userId ? { actorId: access.userId } : {}), target })).catch(() => undefined);
        } catch {
            // an audit that fails never stops the work
        }
    }

    // ------------------------------------------------------------------ notifications

    /** The notifications being sent (after the writes that made them). */
    private pending = new Set<Promise<void>>();

    /**
     * Tells the people a write concerns (never the actor, never someone who cannot see the project now). Called after the write was committed
     * and does not wait: reading the watchers and the user directory, and sending, happen off the request, each notification in its own guard,
     * and a failure is logged and never reaches the caller (spec section 17).
     */
    private tell(access: Access, ctx: ProjectContext, task: { id: string; number: number; title: string }, situation: Situation, content: Partial<NotifyContent>, token: string): void {
        this.track(async () => {
            const sit = await situation();
            await this.notifier.deliver(ctx.project, ctx.members, { ...sit, actorId: access.userId }, this.notifyContent(access, ctx, task, content), token);
        }, 'notifying');
    }

    private notifyContent(access: Access, ctx: ProjectContext, task: { id: string; number: number; title: string }, content: Partial<NotifyContent>): NotifyContent {
        return { ref: formatRef(ctx.project.key, task.number), taskId: task.id, projectKey: ctx.project.key, taskTitle: task.title, actorName: access.actorName, ...content };
    }

    private track(work: () => Promise<void>, what: string): void {
        const run: Promise<void> = Promise.resolve()
            .then(work)
            .catch((err) => this.options.logger?.warn(`tasks: ${what}: ${err instanceof Error ? err.message : String(err)}`))
            .finally(() => this.pending.delete(run));
        this.pending.add(run);
    }

    /** Resolves when the notifications of the writes so far were sent (they are sent after the answer): tests and the shutdown wait for it. */
    async whenNotified(): Promise<void> {
        while (this.pending.size) await Promise.all([...this.pending]);
    }

    /**
     * The notifications of a bulk request: one per person (spec section 17), not one per task. Each person is told by the first kind of
     * {@link NOTIFY_KINDS} that names them in any of the tasks; one task alone reads as the notification of a single write.
     */
    private tellBulk(access: Access, entries: BulkNote[], requestId: string): void {
        if (!entries.length) return;
        this.track(async () => {
            const users = await this.notifier.directory();
            const byUser = new Map<string, Map<NotifyKind, BulkNote[]>>();
            for (const entry of entries) {
                const sit = await entry.situation();
                for (const target of await this.notifier.plan(entry.ctx.project, entry.ctx.members, { ...sit, actorId: access.userId }, users)) {
                    const kinds = byUser.get(target.userId) ?? new Map<NotifyKind, BulkNote[]>();
                    kinds.set(target.kind, [...(kinds.get(target.kind) ?? []), entry]);
                    byUser.set(target.userId, kinds);
                }
            }
            for (const [userId, kinds] of byUser) {
                const kind = NOTIFY_KINDS.find((k) => kinds.has(k))!;
                const list = kinds.get(kind)!;
                const content = (e: BulkNote) => this.notifyContent(access, e.ctx, e.task, e.content);
                if (list.length === 1) {
                    this.notifier.send(notificationInput(kind, userId, content(list[0]), list[0].token));
                } else {
                    const statuses = new Set(list.map((e) => e.content.statusName));
                    this.notifier.send(
                        bulkNotificationInput(kind, userId, list.map((e) => ({ ref: formatRef(e.ctx.project.key, e.task.number), taskId: e.task.id, title: e.task.title })), access.actorName, requestId, statuses.size === 1 ? [...statuses][0] : undefined),
                    );
                }
            }
        }, 'notifying a bulk change');
    }

    private activity(taskId: string, access: Access, at: string, kind: ActivityKind, field: string | null, from: unknown = null, to: unknown = null): ActivityRecord {
        return { id: randomUUID(), taskId, actorId: access.actorId, at, kind, field, from, to };
    }

    // ================================================================== projects

    async listProjects(caller: TasksCaller, query: Record<string, unknown> = {}) {
        const access = await this.access(caller);
        const paging = pagingOf(query);
        const archived = query.archived === undefined || query.archived === '' ? 'false' : String(query.archived);
        if (!['true', 'false', 'all'].includes(archived)) throw TasksError.invalidField('archived', 'archived must be true, false or all');
        const page = await this.store.listProjects({ scope: access.scope, archived: archived as 'true' | 'false' | 'all', q: typeof query.q === 'string' ? query.q : undefined, paging });
        const members = await this.store.getMembersOf(page.items.map((p) => p.id));
        return {
            total: page.total,
            items: page.items.map((p) => this.projectView(p, roleIn(p, members.filter((m) => m.projectId === p.id), access.subject) ?? 'viewer', isMemberOf(members.filter((m) => m.projectId === p.id), access.subject), { taskCount: p.taskCount, openCount: p.openCount })),
        };
    }

    async createProject(caller: TasksCaller, input: unknown) {
        const access = await this.access(caller);
        if (this.settings.allowProjectCreation === 'admins' && !access.subject.admin) throw TasksError.forbidden(TASKS_PERMISSIONS.admin);
        const body = this.bodyOf(input);
        if (typeof body.key !== 'string' || !PROJECT_KEY_PATTERN.test(body.key)) throw TasksError.invalidField('key', 'key is 2 to 10 upper-case letters and digits, starting with a letter');
        const name = this.text(body.name, 'name', LIMITS.projectName, { min: 1 });
        const description = body.description === undefined ? '' : this.text(body.description, 'description', LIMITS.projectDescription, { trim: false });
        if (body.private !== undefined && typeof body.private !== 'boolean') throw TasksError.invalidField('private', 'private must be true or false');
        const now = this.stamp();
        const project: ProjectRecord = { id: randomUUID(), key: body.key, name, description, private: body.private === true, archivedAt: null, nextNumber: 1, version: 1, createdAt: now, updatedAt: now };
        const statuses = this.defaultStatuses(project.id);
        let members: MemberRecord[] = access.userId ? [{ projectId: project.id, kind: 'user', subjectId: access.userId, role: 'admin' }] : [];
        if (body.members !== undefined) {
            const extra = await this.memberList(body.members, project.id, 'members', access);
            members = [...extra, ...members.filter((m) => !extra.some((e) => e.kind === m.kind && e.subjectId === m.subjectId))];
            if (!members.some((m) => m.role === 'admin' && m.kind !== 'flow') && access.userId) throw TasksError.invalidField('members', 'a project needs at least one admin');
        }
        try {
            await this.store.createProject(project, statuses, members);
        } catch (err) {
            if (err instanceof KeyTakenError) throw TasksError.keyTaken(project.key);
            throw err;
        }
        const ctx: ProjectContext = { project, members, role: 'admin', member: isMemberOf(members, access.subject) };
        this.audit(access, 'project.create', project.key);
        await this.emit('task:project-changed', access, ctx, { fields: ['created'] });
        return this.projectView(project, 'admin', ctx.member, { statuses: statuses.map(this.statusView), labels: [], taskCount: 0, openCount: 0 });
    }

    private defaultStatuses(projectId: string): StatusRecord[] {
        const configured = this.settings.defaultStatuses;
        const usable = Array.isArray(configured) && configured.length > 0 && configured.length <= LIMITS.statusesPerProject && configured.every((s) => s && typeof s.name === 'string' && s.name.trim() && textLength(s.name) <= LIMITS.statusName && CATEGORIES.includes(s.category));
        const base = usable && !workflowProblems(configured.map((s, i) => ({ id: String(i), category: s.category }))).length ? configured : DEFAULT_STATUSES;
        return base.map((s, position) => ({ id: randomUUID(), projectId, name: s.name.trim(), category: s.category, position, color: s.color ?? null }));
    }

    async getProject(caller: TasksCaller, ref: string) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'viewer');
        const [statuses, labels] = await Promise.all([this.store.listStatuses(ctx.project.id), this.store.listLabels(ctx.project.id)]);
        return this.projectView(ctx.project, ctx.role, ctx.member, { statuses: statuses.map(this.statusView), labels: labels.map(this.labelView) });
    }

    async updateProject(caller: TasksCaller, ref: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'admin');
        const body = this.bodyOf(input);
        const expected = this.version(body.expectedVersion);
        if (body.key !== undefined && body.key !== ctx.project.key) throw TasksError.invalidField('key', 'the key of a project cannot be changed');
        const patch: Partial<Pick<ProjectRecord, 'name' | 'description' | 'private'>> = {};
        if (body.name !== undefined) patch.name = this.text(body.name, 'name', LIMITS.projectName, { min: 1 });
        if (body.description !== undefined) patch.description = this.text(body.description, 'description', LIMITS.projectDescription, { trim: false });
        if (body.private !== undefined) {
            if (typeof body.private !== 'boolean') throw TasksError.invalidField('private', 'private must be true or false');
            patch.private = body.private;
        }
        const result = await this.store.updateProject(ctx.project.id, expected, patch, this.stamp());
        if (!result.ok) {
            if (result.reason === 'not_found') throw TasksError.notFound();
            throw TasksError.conflict({ project: this.projectView(result.current, ctx.role, ctx.member) });
        }
        const next: ProjectContext = { ...ctx, project: result.value };
        this.audit(access, 'project.update', ctx.project.key);
        await this.emit('task:project-changed', access, next, { fields: Object.keys(patch) });
        return this.projectView(result.value, ctx.role, ctx.member);
    }

    async archive(caller: TasksCaller, ref: string, archived: boolean) {
        const access = await this.access(caller);
        // Unarchiving must work on an archived project: the archived check is for what changes inside it
        const ctx = await this.project(access, ref, 'viewer');
        if (!roleAtLeast(ctx.role, 'admin')) throw TasksError.forbidden('the project role admin');
        if ((ctx.project.archivedAt !== null) === archived) return this.projectView(ctx.project, ctx.role, ctx.member);
        const result = await this.store.updateProject(ctx.project.id, undefined, { archivedAt: archived ? this.stamp() : null }, this.stamp());
        if (!result.ok) throw TasksError.notFound();
        this.audit(access, archived ? 'project.archive' : 'project.unarchive', ctx.project.key);
        await this.emit('task:project-changed', access, { ...ctx, project: result.value }, { fields: ['archived'] });
        return this.projectView(result.value, ctx.role, ctx.member);
    }

    /** Deleting a project is for `tasks:admin`, with its key typed as confirmation. */
    async deleteProject(caller: TasksCaller, ref: string, confirm: unknown) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'viewer');
        if (!access.subject.admin) throw TasksError.forbidden(TASKS_PERMISSIONS.admin);
        if (confirm !== ctx.project.key) throw TasksError.invalidField('confirm', `type the key ${ctx.project.key} to confirm`);
        await this.emit('task:project-changed', access, ctx, { fields: ['deleted'] });
        await this.store.deleteProject(ctx.project.id);
        this.audit(access, 'project.delete', ctx.project.key);
        await this.invalidate(ctx.project.id);
    }

    // ------------------------------------------------------------------ members

    private async memberList(input: unknown, projectId: string, field: string, access: Access, current: readonly MemberRecord[] = []): Promise<MemberRecord[]> {
        const list = isObject(input) && Array.isArray(input.members) ? input.members : input;
        if (!Array.isArray(list)) throw TasksError.invalidField(field, `${field} must be a list`);
        if (list.length > LIMITS.membersPerProject) throw TasksError.invalidField(field, `a project has at most ${LIMITS.membersPerProject} members`);
        const dir = this.directory();
        const wanted = list.flatMap((item) => (isObject(item) && item.kind === 'user' && typeof item.subjectId === 'string' ? [item.subjectId.trim()] : []));
        const users = dir ? await this.directoryUsersFor(dir, (all) => wanted.some((id) => !all.some((u) => u.id === id || u.name.toLowerCase() === id.toLowerCase()))) : [];
        const groups = dir ? await dir.groupNames() : [];
        const flowIds = list.flatMap((item) => (isObject(item) && item.kind === 'flow' && typeof item.subjectId === 'string' ? [item.subjectId.trim()] : []));
        const flows = flowIds.length ? await this.flowNames(flowIds) : {};
        const out: MemberRecord[] = [];
        list.forEach((item, i) => {
            const at = `${field}[${i}]`;
            if (!isObject(item)) throw TasksError.invalidField(at, `${at} must be an object { kind, subjectId, role }`);
            const kind = this.oneOf(item.kind, `${at}.kind`, MEMBER_KINDS);
            const role = this.oneOf(item.role, `${at}.role`, ROLES);
            if (typeof item.subjectId !== 'string' || !item.subjectId.trim()) throw TasksError.invalidField(`${at}.subjectId`, `${at}.subjectId is required`);
            let subjectId = item.subjectId.trim();
            if (kind === 'user' && dir) {
                const user = users.find((u) => u.id === subjectId) ?? users.find((u) => u.name.toLowerCase() === subjectId.toLowerCase());
                if (!user) throw TasksError.invalidField(`${at}.subjectId`, `${subjectId} is not an account`);
                subjectId = user.id;
            } else if (kind === 'group' && dir) {
                const found = groups.find((g) => g.toLowerCase() === subjectId.toLowerCase());
                if (!found) throw TasksError.invalidField(`${at}.subjectId`, `${subjectId} is not a group`);
                subjectId = found;
            }
            else if (kind === 'flow') {
                // Only a flow that exists, and only a person who may read flows adds one (a flow already in the list stays when the list is saved again)
                if (!this.options.flows?.()) throw TasksError.invalidField(`${at}.subjectId`, 'flows are not available: the flows plugin is not mounted');
                if (!flows[subjectId]) throw TasksError.invalidField(`${at}.subjectId`, `${subjectId} is not a flow`);
                if (!current.some((m) => m.kind === 'flow' && m.subjectId === subjectId) && !access.caller.can('flows:read')) throw TasksError.invalidField(`${at}.subjectId`, `${subjectId} is a flow you cannot read: adding one needs flows:read`);
            }
            if (out.some((m) => m.kind === kind && m.subjectId.toLowerCase() === subjectId.toLowerCase())) throw TasksError.invalidField(`${at}.subjectId`, `${subjectId} is listed twice`);
            out.push({ projectId, kind, subjectId, role });
        });
        return out;
    }

    async getMembers(caller: TasksCaller, ref: string) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'viewer');
        return this.memberViews(ctx.members);
    }

    private async memberViews(members: MemberRecord[]) {
        const names = await this.names(members.filter((m) => m.kind === 'user').map((m) => m.subjectId));
        const flows = await this.flowNames(members.filter((m) => m.kind === 'flow').map((m) => m.subjectId));
        const nameOf = (m: MemberRecord) => (m.kind === 'user' ? (names.get(m.subjectId) ?? m.subjectId) : m.kind === 'flow' ? (flows[m.subjectId] ?? m.subjectId) : m.subjectId);
        const items = members.map((m) => ({ kind: m.kind, subjectId: m.subjectId, name: nameOf(m), role: m.role }));
        return { items, total: items.length };
    }

    async setMembers(caller: TasksCaller, ref: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'admin');
        const members = await this.memberList(input, ctx.project.id, 'members', access, ctx.members);
        if (!members.some((m) => m.role === 'admin' && m.kind !== 'flow')) throw TasksError.invalidField('members', 'a project needs at least one admin (a person or a group)');
        await this.store.replaceMembers(ctx.project.id, members, this.stamp());
        this.restricted.clear();
        this.audit(access, 'project.members', ctx.project.key);
        await this.emit('task:project-changed', access, { ...ctx, members }, { fields: ['members'] });
        // A flow taken out of the members no longer reads the project: its runs that wait for a task there stop with `forbidden`
        for (const gone of ctx.members.filter((m) => m.kind === 'flow' && !members.some((n) => n.kind === 'flow' && n.subjectId === m.subjectId))) await this.endFlowWaits(gone.subjectId, ctx.project.key);
        return this.memberViews(members);
    }

    // ------------------------------------------------------------------ workflow

    async listStatuses(caller: TasksCaller, ref: string) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'viewer');
        const items = (await this.store.listStatuses(ctx.project.id)).map(this.statusView);
        return { items, total: items.length };
    }

    private statusName(value: unknown, existing: StatusRecord[], except?: string): string {
        const name = this.text(value, 'name', LIMITS.statusName, { min: 1 });
        if (existing.some((s) => s.id !== except && s.name.toLowerCase() === name.toLowerCase())) throw TasksError.nameTaken('name', name);
        return name;
    }

    async addStatus(caller: TasksCaller, ref: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'admin');
        const body = this.bodyOf(input);
        const existing = await this.store.listStatuses(ctx.project.id);
        if (existing.length >= LIMITS.statusesPerProject) throw TasksError.invalidField('statuses', `a project has at most ${LIMITS.statusesPerProject} statuses`);
        const status: StatusRecord = {
            id: randomUUID(),
            projectId: ctx.project.id,
            name: this.statusName(body.name, existing),
            category: this.oneOf(body.category, 'category', CATEGORIES),
            position: existing.length ? Math.max(...existing.map((s) => s.position)) + 1 : 0,
            color: this.color(body.color, 'color'),
        };
        await this.store.insertStatus(status, this.stamp());
        await this.emit('task:project-changed', access, ctx, { fields: ['statuses'] });
        return this.statusView(status);
    }

    private async statusOf(ctx: ProjectContext, id: string): Promise<{ status: StatusRecord; all: StatusRecord[] }> {
        const all = await this.store.listStatuses(ctx.project.id);
        const status = all.find((s) => s.id === id);
        if (!status) throw TasksError.notFound();
        return { status, all };
    }

    async updateStatus(caller: TasksCaller, ref: string, id: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'admin');
        const body = this.bodyOf(input);
        const { status, all } = await this.statusOf(ctx, id);
        const next: StatusRecord = { ...status };
        if (body.name !== undefined) next.name = this.statusName(body.name, all, status.id);
        if (body.color !== undefined) next.color = this.color(body.color, 'color');
        let completed: CompletedEffect = 'keep';
        if (body.category !== undefined) {
            next.category = this.oneOf(body.category, 'category', CATEGORIES);
            if (next.category !== status.category) {
                if (changeCategoryProblem(all, status.id, next.category)) throw TasksError.lastOfCategory('last_of_category', 'a project keeps at least one todo and one done status');
                // Any change of category bumps the versions of the tasks; only a change into or out of done sets or clears completedAt
                completed = next.category === 'done' ? 'set' : status.category === 'done' ? 'clear' : 'bump';
            }
        }
        await this.store.updateStatus(next, completed, this.stamp());
        await this.emit('task:project-changed', access, ctx, { fields: ['statuses'] });
        return this.statusView(next);
    }

    async deleteStatus(caller: TasksCaller, ref: string, id: string, moveTo: unknown) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'admin');
        const { status, all } = await this.statusOf(ctx, id);
        const target = typeof moveTo === 'string' ? moveTo : undefined;
        const problem = deleteStatusProblem(all, id, target);
        if (problem === 'last_of_category') throw TasksError.lastOfCategory(problem, 'a project keeps at least one todo and one done status');
        if (problem) throw TasksError.invalidField('moveTo', problem === 'move_to_required' ? 'moveTo is required: the status the tasks go to' : problem === 'move_to_same' ? 'moveTo must be another status' : 'moveTo is not a status of this project');
        const to = all.find((s) => s.id === target)!;
        const completed: CompletedEffect = status.category === 'done' && to.category !== 'done' ? 'clear' : status.category !== 'done' && to.category === 'done' ? 'set' : 'keep';
        const movedTasks = await this.guardStatus(() => this.store.deleteStatus(ctx.project.id, id, to.id, completed, this.stamp()));
        // Every task the delete moved is a move like any other, then the project changed
        await this.emitMany('task:moved', access, ctx, movedTasks.map((task) => ({ task, fields: ['status'], move: { from: status, to } })));
        await this.emit('task:project-changed', access, ctx, { fields: ['statuses'] });
    }

    async orderStatuses(caller: TasksCaller, ref: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'admin');
        const body = this.bodyOf(input);
        const list = Array.isArray(input) ? input : body.ids;
        const all = await this.store.listStatuses(ctx.project.id);
        if (!Array.isArray(list) || list.some((x) => typeof x !== 'string') || list.length !== all.length || !sameList(list as string[], all.map((s) => s.id))) throw TasksError.invalidField('ids', 'ids must list every status of the project once, in the new order');
        await this.store.reorderStatuses(ctx.project.id, list as string[], this.stamp());
        await this.emit('task:project-changed', access, ctx, { fields: ['statuses'] });
        return this.listStatuses(caller, ref);
    }

    // ------------------------------------------------------------------ labels

    async listLabels(caller: TasksCaller, ref: string) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'viewer');
        const items = (await this.store.listLabels(ctx.project.id)).map(this.labelView);
        return { items, total: items.length };
    }

    private labelName(value: unknown, existing: LabelRecord[], except?: string): string {
        const name = this.text(value, 'name', LIMITS.labelName, { min: 1 });
        if (existing.some((l) => l.id !== except && l.name.toLowerCase() === name.toLowerCase())) throw TasksError.nameTaken('name', name);
        return name;
    }

    async addLabel(caller: TasksCaller, ref: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'admin');
        const body = this.bodyOf(input);
        const existing = await this.store.listLabels(ctx.project.id);
        if (existing.length >= LIMITS.labelsPerProject) throw TasksError.invalidField('labels', `a project has at most ${LIMITS.labelsPerProject} labels`);
        const label: LabelRecord = { id: randomUUID(), projectId: ctx.project.id, name: this.labelName(body.name, existing), color: this.color(body.color, 'color') };
        await this.store.insertLabel(label, this.stamp());
        await this.emit('task:project-changed', access, ctx, { fields: ['labels'] });
        return this.labelView(label);
    }

    async updateLabel(caller: TasksCaller, ref: string, id: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'admin');
        const body = this.bodyOf(input);
        const existing = await this.store.listLabels(ctx.project.id);
        const label = existing.find((l) => l.id === id);
        if (!label) throw TasksError.notFound();
        const next = { ...label };
        if (body.name !== undefined) next.name = this.labelName(body.name, existing, id);
        if (body.color !== undefined) next.color = this.color(body.color, 'color');
        await this.store.updateLabel(next, this.stamp());
        await this.emit('task:project-changed', access, ctx, { fields: ['labels'] });
        return this.labelView(next);
    }

    async deleteLabel(caller: TasksCaller, ref: string, id: string) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'admin');
        if (!(await this.store.listLabels(ctx.project.id)).some((l) => l.id === id)) throw TasksError.notFound();
        await this.store.deleteLabel(ctx.project.id, id);
        await this.emit('task:project-changed', access, ctx, { fields: ['labels'] });
    }

    // ================================================================== tasks

    /** Parses and checks the fields of a write against the project; the lists are the final lists. */
    private async updateInput(body: Record<string, unknown>, ctx: ProjectContext, task: TaskRecord | undefined): Promise<UpdateInput> {
        const out: UpdateInput = {};
        if (body.title !== undefined) out.title = this.text(body.title, 'title', LIMITS.title, { min: 1 });
        if (body.description !== undefined) out.description = this.text(body.description, 'description', LIMITS.description, { trim: false });
        if (body.priority !== undefined) out.priority = this.oneOf(body.priority, 'priority', PRIORITIES);
        if (body.dueAt !== undefined) out.dueAt = this.resolveDueAt(body.dueAt, 'dueAt');
        if (body.startAt !== undefined) out.startAt = this.resolveStartAt(body.startAt, 'startAt');
        const start = out.startAt !== undefined ? out.startAt : (task?.startAt ?? null);
        const due = out.dueAt !== undefined ? out.dueAt : (task?.dueAt ?? null);
        if ((out.startAt !== undefined || out.dueAt !== undefined) && start && due && start.slice(0, 10) > due.slice(0, 10)) throw TasksError.invalidField('startAt', 'startAt is after dueAt');
        if (body.statusId !== undefined) {
            if (typeof body.statusId !== 'string') throw TasksError.invalidField('statusId', 'statusId must be a status of the project');
            const statuses = await this.store.listStatuses(ctx.project.id);
            if (!statuses.some((s) => s.id === body.statusId)) throw TasksError.invalidField('statusId', 'statusId is not a status of this project');
            out.statusId = body.statusId;
        }
        if (body.assignees !== undefined) out.assignees = await this.people(body.assignees, 'assignees', ctx, LIMITS.assigneesPerTask);
        if (body.labels !== undefined) {
            if (!Array.isArray(body.labels) || body.labels.some((x) => typeof x !== 'string')) throw TasksError.invalidField('labels', 'labels must be a list of label ids');
            const ids = unique(body.labels as string[]);
            if (ids.length > LIMITS.labelsPerTask) throw TasksError.invalidField('labels', `a task has at most ${LIMITS.labelsPerTask} labels`);
            const known = new Set((await this.store.listLabels(ctx.project.id)).map((l) => l.id));
            const unknown = ids.find((id) => !known.has(id));
            if (unknown) throw TasksError.invalidField('labels', `${unknown} is not a label of this project`);
            out.labels = ids;
        }
        if (body.parentId !== undefined) out.parentId = await this.parentOf(body.parentId, ctx, task);
        return out;
    }

    /** A parent: a task of the same project that has no parent itself; a task that has subtasks cannot get one. */
    private async parentOf(value: unknown, ctx: ProjectContext, task: TaskRecord | undefined): Promise<string | null> {
        if (value === null) return null;
        const bad = () => TasksError.invalidField('parentId', 'parentId must be a task of this project that is not a subtask itself');
        const parsed = parseTaskRef(value);
        if (!parsed) throw bad();
        const parent = parsed.kind === 'id' ? await this.store.getTask({ id: parsed.id }) : parsed.key === ctx.project.key ? await this.store.getTask({ projectId: ctx.project.id, number: parsed.number }) : undefined;
        if (!parent || parent.projectId !== ctx.project.id || parent.parentId !== null || parent.id === task?.id) throw bad();
        if (task && (await this.store.countSubtasks(task.id)) > 0) throw TasksError.invalidField('parentId', 'a task that has subtasks cannot become a subtask');
        return parent.id;
    }

    async createTask(caller: TasksCaller, input: unknown) {
        const access = await this.access(caller);
        const body = this.bodyOf(input);
        const ctx = await this.project(access, body.project, 'member');
        if (!access.flow && (body.source !== undefined || body.sourceRef !== undefined) && !access.subject.admin) throw TasksError.forbidden(TASKS_PERMISSIONS.admin);
        if (body.title === undefined) throw TasksError.invalidField('title', 'title is required');
        const fields = await this.updateInput(body, ctx, undefined);
        const statuses = await this.store.listStatuses(ctx.project.id);
        const status = statuses.find((s) => s.id === fields.statusId) ?? defaultStatusOf(statuses);
        if (!status) throw TasksError.invalidField('statusId', 'the project has no status');
        const now = this.stamp();
        const id = randomUUID();
        const assignees = fields.assignees ?? [];
        const mentions = [...(await this.mentionsIn(fields.description ?? '', 'description', ctx))].map((u) => this.mention(id, null, u, access, now));
        // A step of a flow says where the task came from: the flows plugin and the run (never what its config says)
        const source = access.flow ? 'flows' : body.source === undefined || body.source === null ? null : this.text(body.source, 'source', 64, { min: 1 });
        if (access.flow) await this.checkFlowLimits(access.flow);
        const sourceRef = access.flow ? (access.flow.key ?? access.flow.runId ?? null) : body.sourceRef === undefined || body.sourceRef === null ? null : this.text(body.sourceRef, 'sourceRef', 200, { min: 1 });
        const task = await this.guardStatus(() =>
            this.store.createTask(
                {
                    id,
                    projectId: ctx.project.id,
                    title: fields.title!,
                    description: fields.description ?? '',
                    statusId: status.id,
                    priority: fields.priority ?? 'none',
                    reporterId: access.userId ?? (access.flow ? access.actorId : null),
                    parentId: fields.parentId ?? null,
                    dueAt: fields.dueAt ?? null,
                    startAt: fields.startAt ?? null,
                    completedAt: completedAtAfter(null, status.category, null, now),
                    source,
                    sourceRef,
                    // Only a step's own create (it has a key) is looked up again; a command or a tool of the run makes a new task each time
                    ...(access.flow?.key ? { dedupe: true } : {}),
                    createdAt: now,
                    assignees,
                    labels: fields.labels ?? [],
                    activity: [this.activity(id, access, now, 'created', null)],
                    watchers: unique([...(access.userId ? [access.userId] : []), ...assignees]),
                    mentions,
                },
                now,
            ),
        );
        // The step ran before and made this task: it is answered again, nothing is published a second time
        if (task.existed) return this.taskView(task);
        await this.emit('task:created', access, ctx, { task });
        this.tell(access, ctx, task, () => ({ assigned: assignees, mentioned: mentions.map((m) => m.userId) }), { excerpt: fields.description }, `v${task.version}`);
        return this.taskView(task);
    }

    async getTask(caller: TasksCaller, ref: string) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'viewer');
        const [view, watchers] = await Promise.all([this.taskView(ctx.task), this.store.listWatchers(ctx.task.id)]);
        // A read never writes (spec section 17): the caller's mentions stay unread until `POST /my-work/mentions/read`
        return { ...view, watching: !!access.userId && watchers.includes(access.userId) };
    }

    async updateTask(caller: TasksCaller, ref: string, input: unknown) {
        return this.writeTask(caller, ref, input, true);
    }

    /**
     * The same write without a version from the caller: for a terminal command or a tool, where nobody holds an older view of the task
     * (it writes on the version it reads, and reads again when someone else wrote in between). The routes keep `expectedVersion`.
     */
    async updateTaskLatest(caller: TasksCaller, ref: string, input: unknown) {
        return this.writeTask(caller, ref, input, false);
    }

    private async writeTask(caller: TasksCaller, ref: string, input: unknown, versioned: boolean) {
        const access = await this.access(caller);
        const body = this.bodyOf(input);
        for (let attempt = 1; ; attempt++) {
            const ctx = await this.task(access, ref, 'member');
            const expected = versioned ? this.version(body.expectedVersion) : ctx.task.version;
            if (ctx.task.version !== expected) throw TasksError.conflict({ task: await this.taskView(ctx.task) });
            // The four relative fields become the final lists, unless the body gives a full list itself
            const rel = await this.relativeLists(body, ctx);
            const fields = await this.updateInput({ ...rel, ...body }, ctx, ctx.task);
            try {
                return await this.taskView(await this.applyUpdate(access, ctx, fields, expected));
            } catch (err) {
                if (versioned || attempt >= 3 || !(err instanceof TasksError) || err.code !== 'conflict' || err.field) throw err;
            }
        }
    }

    /** Writes the changes of `fields` over the task: activity rows, `completedAt` and the place at the end of the column for a status change, mentions, watchers. Nothing changed: nothing written. */
    private async applyUpdate(access: Access, ctx: TaskContext, fields: UpdateInput, expectedVersion: number | undefined, bulk?: BulkNote[]): Promise<TaskRecord> {
        const task = ctx.task;
        const now = this.stamp();
        const set: TaskChange['set'] = {};
        const activity: ActivityRecord[] = [];
        const changed: string[] = [];
        const change = (field: string, from: unknown, to: unknown) => {
            changed.push(field);
            activity.push(this.activity(task.id, access, now, 'changed', field, from, to));
        };
        if (fields.title !== undefined && fields.title !== task.title) (set.title = fields.title), change('title', task.title, fields.title);
        let newMentions: string[] = [];
        let statusMove: EventData['move'];
        let place: TaskChange['place'];
        if (fields.description !== undefined && fields.description !== task.description) {
            set.description = fields.description;
            change('description', clip(task.description), clip(fields.description));
            newMentions = await this.mentionsIn(fields.description, 'description', ctx, task.description);
        }
        if (fields.priority !== undefined && fields.priority !== task.priority) (set.priority = fields.priority), change('priority', task.priority, fields.priority);
        if (fields.dueAt !== undefined && fields.dueAt !== task.dueAt) (set.dueAt = fields.dueAt), change('dueAt', task.dueAt, fields.dueAt);
        if (fields.startAt !== undefined && fields.startAt !== task.startAt) (set.startAt = fields.startAt), change('startAt', task.startAt, fields.startAt);
        if (fields.parentId !== undefined && fields.parentId !== task.parentId) (set.parentId = fields.parentId), change('parent', task.parentId, fields.parentId);
        let assignees: string[] | undefined;
        if (fields.assignees !== undefined && !sameList(fields.assignees, task.assignees)) {
            assignees = fields.assignees;
            const names = await this.names([...task.assignees, ...fields.assignees]);
            change('assignees', task.assignees.map((id) => ({ id, name: names.get(id) })), fields.assignees.map((id) => ({ id, name: names.get(id) })));
        }
        let labels: string[] | undefined;
        if (fields.labels !== undefined && !sameList(fields.labels, task.labels)) {
            labels = fields.labels;
            const known = new Map((await this.store.listLabels(ctx.project.id)).map((l) => [l.id, l.name]));
            change('labels', task.labels.map((id) => ({ id, name: known.get(id) })), fields.labels.map((id) => ({ id, name: known.get(id) })));
        }
        if (fields.statusId !== undefined && fields.statusId !== task.statusId) {
            const statuses = await this.store.listStatuses(ctx.project.id);
            const from = statuses.find((s) => s.id === task.statusId);
            const to = statuses.find((s) => s.id === fields.statusId);
            if (!to) throw TasksError.statusGone();
            set.statusId = to.id;
            place = { statusId: to.id };
            set.completedAt = completedAtAfter(from?.category ?? 'todo', to.category, task.completedAt, now);
            change('status', from ? { id: from.id, name: from.name } : null, { id: to.id, name: to.name });
            statusMove = { from, to };
        }
        if (!changed.length) return task;
        const result = await this.guardStatus(() => this.store.updateTask(task.id, {
            expectedVersion,
            projectId: task.projectId,
            set,
            assignees,
            labels,
            activity,
            watchers: assignees ?? [],
            mentions: newMentions.map((u) => this.mention(task.id, null, u, access, now)),
            place,
            now,
        }));
        if (!result.ok) {
            if (result.reason === 'not_found') throw TasksError.notFound();
            throw TasksError.conflict({ task: await this.taskView(result.current) });
        }
        // A change of status is a move, whichever way it was made; the other fields of the same write are an update
        if (statusMove) await this.emit('task:moved', access, ctx, { task: result.value, fields: ['status'], move: statusMove });
        const others = changed.filter((f) => f !== 'status');
        if (others.length) await this.emit('task:updated', access, ctx, { task: result.value, fields: others });
        const note: BulkNote = {
            ctx,
            task: result.value,
            // The watchers as they are after the write (a person just assigned is one)
            situation: async () => ({
                assigned: assignees?.filter((a) => !task.assignees.includes(a)),
                mentioned: newMentions,
                statusAudience: statusMove ? await this.store.listWatchers(task.id) : undefined,
            }),
            content: { excerpt: set.description, statusName: statusMove?.to.name },
            token: `v${result.value.version}`,
        };
        if (bulk) bulk.push(note);
        else this.tell(access, ctx, note.task, note.situation, note.content, note.token);
        return result.value;
    }

    async deleteTask(caller: TasksCaller, ref: string, expectedVersion: unknown) {
        return this.removeTask(caller, ref, expectedVersion, true);
    }

    /** {@link deleteTask} on the version it reads (a terminal command or a tool). */
    async deleteTaskLatest(caller: TasksCaller, ref: string) {
        return this.removeTask(caller, ref, undefined, false);
    }

    private async removeTask(caller: TasksCaller, ref: string, expectedVersion: unknown, versioned: boolean) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'admin');
        const expected = versioned ? this.version(expectedVersion) : ctx.task.version;
        if (ctx.task.version !== expected) throw TasksError.conflict({ task: await this.taskView(ctx.task) });
        const result = await this.store.softDeleteTask(ctx.task.id, expected, this.activity(ctx.task.id, access, this.stamp(), 'deleted', null), this.stamp());
        if (!result.ok) {
            if (result.reason === 'not_found') throw TasksError.notFound();
            throw TasksError.conflict({ task: await this.taskView(result.current) });
        }
        this.audit(access, 'task.delete', formatRef(ctx.project.key, ctx.task.number));
        await this.emit('task:deleted', access, ctx, { task: result.value });
    }

    // ------------------------------------------------------------------ move

    /** A neighbour named in a move: `KEY-n` of this project or an id; anything else (or nothing) is no neighbour. */
    private async neighbourId(value: unknown, ctx: ProjectContext): Promise<string | undefined> {
        const parsed = parseTaskRef(value);
        if (!parsed) return undefined;
        if (parsed.kind === 'id') return parsed.id;
        if (parsed.key !== ctx.project.key) return undefined;
        return (await this.store.getTask({ projectId: ctx.project.id, number: parsed.number }))?.id;
    }

    async moveTask(caller: TasksCaller, ref: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'member');
        const body = this.bodyOf(input);
        const statuses = await this.store.listStatuses(ctx.project.id);
        const to = typeof body.statusId === 'string' ? statuses.find((s) => s.id === body.statusId) : undefined;
        if (!to) throw TasksError.invalidField('statusId', 'statusId must be a status of this project');
        const moved = await this.place(access, ctx, statuses, to, await this.neighbourId(body.before, ctx), await this.neighbourId(body.after, ctx));
        return this.taskView(moved);
    }

    /** Puts the task in a status at a place: the store reads the neighbours and plans the rank inside the write (renumbering the column on a tie), without a version check. */
    private async place(access: Access, ctx: TaskContext, statuses: StatusRecord[], to: StatusRecord, before: string | undefined, after: string | undefined): Promise<TaskRecord> {
        const task = ctx.task;
        const now = this.stamp();
        const set: TaskChange['set'] = {};
        const activity: ActivityRecord[] = [];
        const fields = ['rank'];
        if (to.id !== task.statusId) {
            const from = statuses.find((s) => s.id === task.statusId);
            set.statusId = to.id;
            set.completedAt = completedAtAfter(from?.category ?? 'todo', to.category, task.completedAt, now);
            activity.push(this.activity(task.id, access, now, 'changed', 'status', from ? { id: from.id, name: from.name } : null, { id: to.id, name: to.name }));
            fields.splice(0, 1, 'status');
        }
        const result = await this.guardStatus(() => this.store.updateTask(task.id, { projectId: task.projectId, set, place: { statusId: to.id, before, after }, activity, watchers: [], mentions: [], now }));
        if (!result.ok) throw TasksError.notFound();
        await this.emit('task:moved', access, ctx, { task: result.value, fields, move: { from: statuses.find((s) => s.id === task.statusId), to } });
        if (to.id !== task.statusId) this.tell(access, ctx, result.value, async () => ({ statusAudience: await this.store.listWatchers(task.id) }), { statusName: to.name }, `v${result.value.version}`);
        return result.value;
    }

    // ------------------------------------------------------------------ bulk

    /**
     * One task of a bulk request, applied to the task as it is now: a version conflict (someone wrote between the read and the write) re-reads the task and applies
     * the change once more; a second conflict is the item's result `conflict`. Anything unexpected is `internal` (logged, nothing of it in the answer).
     */
    private async bulkItem(access: Access, ref: string, set: Record<string, unknown>, dueAt: string | null | undefined, notes: BulkNote[]): Promise<Record<string, unknown>> {
        for (let attempt = 1; ; attempt++) {
            try {
                // Each task is checked on its own: visible, writable, in a project that takes the change
                const ctx = await this.task(access, ref, 'member');
                const patch: Record<string, unknown> = { ...(await this.relativeLists(set, ctx)) };
                if (set.statusId !== undefined) patch.statusId = set.statusId;
                if (set.priority !== undefined) patch.priority = set.priority;
                if (dueAt !== undefined) patch.dueAt = dueAt;
                const fields = await this.updateInput(patch, ctx, ctx.task);
                const done = await this.applyUpdate(access, ctx, fields, ctx.task.version, notes);
                return { ref, ok: true, task: await this.taskView(done) };
            } catch (err) {
                if (err instanceof TasksError) {
                    if (err.code === 'conflict' && attempt < 2) continue;
                    return { ref, ok: false, error: err.code, message: err.message, ...(err.field ? { field: err.field } : {}) };
                }
                this.options.logger?.warn(`tasks: bulk change of ${ref}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
                return { ref, ok: false, error: 'internal' };
            }
        }
    }

    async bulk(caller: TasksCaller, input: unknown) {
        const access = await this.access(caller);
        const body = this.bodyOf(input);
        if (!Array.isArray(body.refs) || body.refs.length === 0 || body.refs.some((r) => typeof r !== 'string')) throw TasksError.invalidField('refs', 'refs must be a list of task refs');
        if (body.refs.length > LIMITS.bulkRefs) throw TasksError.invalidField('refs', `refs has at most ${LIMITS.bulkRefs} tasks`);
        const set = this.bodyOf(body.set);
        const allowed = ['statusId', 'priority', 'addAssignees', 'removeAssignees', 'addLabels', 'removeLabels', 'dueAt'];
        // What the body says besides these changes is ignored, like every unknown field
        if (!allowed.some((key) => set[key] !== undefined)) throw TasksError.invalidField('set', 'set must name at least one change');
        // The shape of the change is checked once, whatever the tasks
        if (set.priority !== undefined) this.oneOf(set.priority, 'set.priority', PRIORITIES);
        // Resolved once for the whole request, so every task gets the same day even across midnight
        const dueAt = set.dueAt !== undefined ? this.resolveDueAt(set.dueAt, 'set.dueAt') : undefined;
        if (set.statusId !== undefined && typeof set.statusId !== 'string') throw TasksError.invalidField('set.statusId', 'statusId must be a status id');
        for (const f of ['addAssignees', 'removeAssignees', 'addLabels', 'removeLabels']) {
            if (set[f] !== undefined && (!Array.isArray(set[f]) || (set[f] as unknown[]).some((x) => typeof x !== 'string'))) throw TasksError.invalidField(`set.${f}`, `${f} must be a list`);
        }
        const results: Array<Record<string, unknown>> = [];
        // What each task would have told: one notification per person for the whole request, sent when it is done
        const notes: BulkNote[] = [];
        try {
            for (const ref of unique(body.refs as string[])) {
                results.push(await this.bulkItem(access, ref, set, dueAt, notes));
            }
        } finally {
            // Whatever happened to the last item, the people the earlier items touched are told (once each)
            this.tellBulk(access, notes, randomUUID());
        }
        return { results, succeeded: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
    }

    /**
     * `addAssignees`, `removeAssignees`, `addLabels` and `removeLabels` of a write (a bulk `set`, a terminal command's edit) as the final lists
     * of the task: people by id or name, labels by id or name; the people added must be able to see the project.
     */
    private async relativeLists(set: Record<string, unknown>, ctx: TaskContext): Promise<{ assignees?: string[]; labels?: string[] }> {
        const out: { assignees?: string[]; labels?: string[] } = {};
        for (const f of ['addAssignees', 'removeAssignees', 'addLabels', 'removeLabels']) {
            if (set[f] !== undefined && (!Array.isArray(set[f]) || (set[f] as unknown[]).some((x) => typeof x !== 'string'))) throw TasksError.invalidField(f, `${f} must be a list`);
        }
        if (set.addAssignees !== undefined || set.removeAssignees !== undefined) {
            const removeIds = await this.resolveNames((set.removeAssignees as string[] | undefined) ?? [], ctx.task.assignees);
            const add = set.addAssignees ? await this.people(set.addAssignees, 'addAssignees', ctx, LIMITS.assigneesPerTask) : [];
            out.assignees = unique([...ctx.task.assignees.filter((a) => !removeIds.includes(a)), ...add]);
        }
        if (set.addLabels !== undefined || set.removeLabels !== undefined) {
            const known = await this.store.listLabels(ctx.project.id);
            const pick = (list: unknown) => ((list as string[] | undefined) ?? []).map((x) => known.find((l) => l.id === x || l.name.toLowerCase() === x.toLowerCase())?.id ?? x);
            out.labels = unique([...ctx.task.labels.filter((l) => !pick(set.removeLabels).includes(l)), ...pick(set.addLabels)]);
        }
        return out;
    }

    private async resolveNames(names: string[], among: string[]): Promise<string[]> {
        const users = await this.usersByAnyId();
        return unique(names.map((n) => (among.includes(n) ? n : ([...users.values()].find((u) => u.name.toLowerCase() === n.toLowerCase())?.id ?? n))));
    }

    // ------------------------------------------------------------------ lists

    private parseSort(value: unknown): { field: TaskSortField; desc: boolean } {
        if (value === undefined || value === '') return { field: 'updated', desc: true };
        if (typeof value !== 'string') throw TasksError.invalidField('sort', 'sort must be text');
        const desc = value.startsWith('-');
        const field = desc ? value.slice(1) : value;
        if (!(TASK_SORT_FIELDS as readonly string[]).includes(field)) throw TasksError.invalidField('sort', `sort must be one of ${TASK_SORT_FIELDS.join(', ')}, with a leading - for descending`);
        return { field: field as TaskSortField, desc };
    }

    /** A person named in a filter: `me`, an id or a name; someone unknown matches nobody (the same answer as a person without tasks). */
    private async personFilter(value: unknown, field: string, access: Access): Promise<string> {
        if (typeof value !== 'string' || !value) throw TasksError.invalidField(field, `${field} must be me, an id or a name`);
        if (value === 'me') return access.userId ?? NIL_ID;
        const users = await this.usersByAnyId();
        if (users.has(value)) return value;
        return [...users.values()].find((u) => u.name.toLowerCase() === value.toLowerCase())?.id ?? (this.directory() ? NIL_ID : value);
    }

    async listTasks(caller: TasksCaller, query: Record<string, unknown> = {}) {
        const access = await this.access(caller);
        const paging = pagingOf(query);
        const sort = this.parseSort(query.sort);
        const q: TaskQuery = { scope: access.scope, sort, paging, ...this.dayBounds() };
        let projectId: string | undefined;
        if (query.project !== undefined && query.project !== '') projectId = (await this.project(access, query.project, 'viewer')).project.id;
        if (projectId) q.projectId = projectId;
        const str = (name: string): string | undefined => {
            const v = query[name];
            if (v === undefined || v === '') return undefined;
            if (typeof v !== 'string') throw TasksError.invalidField(name, `${name} must be text`);
            return v;
        };
        const status = str('status');
        if (status) {
            if (/^[0-9a-f-]{36}$/.test(status)) q.statusId = status;
            else q.statusName = status;
        }
        const category = str('category');
        if (category) q.category = this.oneOf(category, 'category', [...CATEGORIES, 'open'] as const);
        const priority = str('priority');
        if (priority) q.priority = this.oneOf(priority, 'priority', PRIORITIES);
        const due = str('due');
        if (due) q.due = this.oneOf(due, 'due', ['overdue', 'today', 'week', 'none'] as const);
        if (str('assignee')) q.assigneeId = await this.personFilter(str('assignee'), 'assignee', access);
        if (str('reporter')) q.reporterId = await this.personFilter(str('reporter'), 'reporter', access);
        const label = str('label');
        if (label) {
            if (/^[0-9a-f-]{36}$/.test(label)) q.labelId = label;
            else q.labelName = label;
        }
        const parent = str('parent');
        if (parent) q.parentId = parent === 'none' ? 'none' : (await this.task(access, parent, 'viewer')).task.id;
        const text = str('q');
        if (text) {
            q.q = text.slice(0, 200);
            const ref = parseTaskRef(text.trim());
            if (ref?.kind === 'ref') q.qRef = { key: ref.key, number: ref.number };
        }
        const run = async () => {
            const page = await this.store.listTasks(q);
            return { total: page.total, items: await this.taskViews(page.items) };
        };
        const cache = this.cache;
        if (!cache) return run();
        // The key says who asks and what: the answer depends on the caller's projects and on `assignee=me`; one project's writes drop its lists, any write the cross-project ones
        // The days are part of the key: after midnight in the tasks time zone the same question has another answer
        const key = `list:${createHash('sha256').update(JSON.stringify([access.identity, q])).digest('hex').slice(0, 40)}`;
        return cache.getOrCreate(key, run, { ttl: LIST_CACHE_SECONDS, tags: [projectId ? `project:${projectId}` : 'lists'] });
    }

    /** The tasks time zone: the plugin option, else the server's. */
    get timeZone(): string {
        return this.options.timeZone || serverTimeZone();
    }

    /** The boundaries of the due filters: today and the days around it in the tasks time zone, as stored days. */
    private dayBounds(): Pick<TaskQuery, 'startOfToday' | 'endOfToday' | 'endOfWeek'> {
        const { startOfToday, endOfToday, endOfWeek } = dayBounds(this.now(), this.timeZone);
        return { startOfToday, endOfToday, endOfWeek };
    }

    private myWorkQuery(access: Access, limit: number): MyWorkQuery {
        return { userId: access.userId ?? NIL_ID, scope: access.scope, limit, dueBefore: dayBounds(this.now(), this.timeZone).dueBefore };
    }

    // ------------------------------------------------------------------ the board

    async board(caller: TasksCaller, ref: string) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'viewer');
        const run = async () => {
            const [statuses, columns] = await Promise.all([this.store.listStatuses(ctx.project.id), this.store.board(ctx.project.id, LIMITS.boardPageSize)]);
            const byStatus = new Map(columns.map((c) => [c.statusId, c]));
            const views = await this.taskViews(columns.flatMap((c) => c.items));
            const byId = new Map(views.map((v) => [v.id, v]));
            return {
                project: { id: ctx.project.id, key: ctx.project.key, name: ctx.project.name, archived: ctx.project.archivedAt !== null, version: ctx.project.version },
                statuses: statuses.map((s) => ({ ...this.statusView(s), total: byStatus.get(s.id)?.total ?? 0, items: (byStatus.get(s.id)?.items ?? []).map((i) => byId.get(i.id)!) })),
            };
        };
        return this.cached(`board:${ctx.project.id}`, ctx.project.id, run);
    }

    async boardPage(caller: TasksCaller, ref: string, statusId: string, query: Record<string, unknown> = {}) {
        const access = await this.access(caller);
        const ctx = await this.project(access, ref, 'viewer');
        const base = pagingOf({ size: LIMITS.boardPageSize, ...query });
        const status = (await this.store.listStatuses(ctx.project.id)).find((s) => s.id === statusId);
        if (!status) throw TasksError.notFound();
        const run = async () => {
            const page = await this.store.boardPage(ctx.project.id, statusId, base);
            return { total: page.total, items: await this.taskViews(page.items) };
        };
        return this.cached(`boardpage:${ctx.project.id}:${statusId}:${base.page}:${base.size}`, ctx.project.id, run);
    }

    private cached<T>(key: string, projectId: string, run: () => Promise<T>): Promise<T> {
        return this.cache ? this.cache.getOrCreate(key, run, { ttl: LIST_CACHE_SECONDS, tags: [`project:${projectId}`] }) : run();
    }

    // ------------------------------------------------------------------ comments, activity, watching

    private commentView(c: CommentRecord, names: Map<string, string>) {
        return {
            id: c.id,
            taskId: c.taskId,
            author: { id: c.authorId, name: names.get(c.authorId) ?? c.authorId },
            body: c.deletedAt ? null : c.body,
            editedAt: c.editedAt,
            deletedAt: c.deletedAt,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
        };
    }

    async listComments(caller: TasksCaller, ref: string, query: Record<string, unknown> = {}) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'viewer');
        const page = await this.store.listComments(ctx.task.id, pagingOf(query));
        const names = await this.names(page.items.map((c) => c.authorId));
        return { total: page.total, items: page.items.map((c) => this.commentView(c, names)) };
    }

    async addComment(caller: TasksCaller, ref: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'member');
        const body = this.bodyOf(input);
        const text = this.text(body.body, 'body', LIMITS.comment, { min: 1, trim: false });
        if (!text.trim()) throw TasksError.invalidField('body', 'body is required');
        const now = this.stamp();
        const id = randomUUID();
        const mentions = (await this.mentionsIn(text, 'body', ctx)).map((u) => this.mention(ctx.task.id, id, u, access, now));
        const comment: CommentRecord = { id, taskId: ctx.task.id, authorId: access.actorId, body: text, editedAt: null, deletedAt: null, createdAt: now, updatedAt: now, ...(access.flow?.key ? { sourceRef: access.flow.key } : {}) };
        // A retried step of a flow finds the comment it wrote (same key): the task is not told twice
        const earlier = await this.store.insertComment(comment, this.activity(ctx.task.id, access, now, 'commented', null), mentions, []);
        if (earlier) return this.commentView(earlier, await this.names([earlier.authorId]));
        await this.emit('task:commented', access, ctx, { task: ctx.task, comment: { id, action: 'added' } });
        this.tell(access, ctx, ctx.task, async () => ({ mentioned: mentions.map((m) => m.userId), commentAudience: unique([...(await this.store.listWatchers(ctx.task.id)), ...ctx.task.assignees]) }), { excerpt: text }, comment.id);
        return this.commentView(comment, await this.names([comment.authorId]));
    }

    private async commentOf(ctx: TaskContext, id: string): Promise<CommentRecord> {
        const comment = await this.store.getComment(id);
        if (!comment || comment.taskId !== ctx.task.id || comment.deletedAt) throw TasksError.notFound();
        return comment;
    }

    async editComment(caller: TasksCaller, ref: string, commentId: string, input: unknown) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'member');
        const comment = await this.commentOf(ctx, commentId);
        // Everyone edits their own comments; nobody edits another's
        if (comment.authorId !== access.actorId) throw TasksError.forbidden('to edit only your own comments');
        const body = this.bodyOf(input);
        const text = this.text(body.body, 'body', LIMITS.comment, { min: 1, trim: false });
        if (!text.trim()) throw TasksError.invalidField('body', 'body is required');
        const now = this.stamp();
        const mentions = (await this.mentionsIn(text, 'body', ctx, comment.body)).map((u) => this.mention(ctx.task.id, comment.id, u, access, now));
        const updated = await this.store.updateComment(comment.id, { body: text, editedAt: now }, this.activity(ctx.task.id, access, now, 'comment_edited', null), mentions, now);
        if (!updated) throw TasksError.notFound();
        await this.emit('task:commented', access, ctx, { task: ctx.task, comment: { id: comment.id, action: 'edited' } });
        this.tell(access, ctx, ctx.task, () => ({ mentioned: mentions.map((m) => m.userId) }), { excerpt: text }, comment.id);
        return this.commentView(updated, await this.names([updated.authorId]));
    }

    async deleteComment(caller: TasksCaller, ref: string, commentId: string) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'member');
        const comment = await this.commentOf(ctx, commentId);
        // The author, or an admin of the project, deletes a comment
        if (comment.authorId !== access.actorId && !roleAtLeast(ctx.role, 'admin')) throw TasksError.forbidden('the project role admin to delete the comments of others');
        const now = this.stamp();
        await this.store.updateComment(comment.id, { deletedAt: now }, this.activity(ctx.task.id, access, now, 'comment_deleted', null), [], now);
        await this.emit('task:commented', access, ctx, { task: ctx.task, comment: { id: comment.id, action: 'deleted' } });
    }

    /** One comment of a task (what a flow's trigger hands to its run). */
    async getComment(caller: TasksCaller, ref: string, commentId: string) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'viewer');
        const comment = await this.commentOf(ctx, commentId);
        return this.commentView(comment, await this.names([comment.authorId]));
    }

    /**
     * The role a flow has in a project as a member of it (null when it is not in the members list, whatever `tasks:admin` would give it, and
     * when the project is hidden from it): the rule of `trigger.task`, which fires only for projects the flow is a member of.
     */
    async flowMemberRole(caller: TasksCaller, projectKey: string): Promise<Role | null> {
        const access = await this.access(caller);
        try {
            const ctx = await this.project(access, projectKey, 'viewer');
            return ctx.member ? ctx.role : null;
        } catch (err) {
            if (err instanceof TasksError && err.status === 404) return null;
            throw err;
        }
    }

    async listActivity(caller: TasksCaller, ref: string, query: Record<string, unknown> = {}) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'viewer');
        const page = await this.store.listActivity(ctx.task.id, pagingOf(query));
        const names = await this.names(page.items.map((a) => a.actorId));
        return { total: page.total, items: page.items.map((a) => ({ id: a.id, kind: a.kind, field: a.field, from: a.from, to: a.to, at: a.at, actor: { id: a.actorId, name: names.get(a.actorId) ?? a.actorId } })) };
    }

    async watch(caller: TasksCaller, ref: string, watching: boolean) {
        const access = await this.access(caller);
        const ctx = await this.task(access, ref, 'viewer');
        if (!access.userId) throw TasksError.invalidRequest('only a signed-in account can watch a task');
        if (watching) await this.store.addWatchers(ctx.task.id, [access.userId], this.stamp());
        else await this.store.removeWatcher(ctx.task.id, access.userId);
        return { watching };
    }

    // ------------------------------------------------------------------ people

    async peopleList(caller: TasksCaller, query: Record<string, unknown> = {}) {
        const access = await this.access(caller);
        if (query.project === undefined || query.project === '') throw TasksError.invalidField('project', 'project is required');
        const ctx = await this.project(access, query.project, 'viewer');
        const paging = pagingOf(query);
        const dir = this.directory();
        const needle = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
        const visible = (u: DirectoryUser) => !u.disabled && canSeeProject(ctx.project, ctx.members, this.subjectOf(u)) && (!needle || u.name.toLowerCase().includes(needle));
        const all = dir
            ? (await this.directoryUsersFor(dir, (users) => !!needle && !users.some(visible)))
                  .filter(visible)
                  .sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : a.id < b.id ? -1 : 1))
            : [];
        return { total: all.length, items: all.slice(paging.skip, paging.skip + paging.size).map((u) => ({ id: u.id, name: u.name })) };
    }

    // ------------------------------------------------------------------ my work

    private providerWatches: Array<() => void> = [];

    private dropProviderWatches(): void {
        for (const off of this.providerWatches.splice(0)) off();
    }

    /**
     * The cached My work counts go when an event a provider named in `invalidateOn` is published (the flows plugin: the events that open or close an
     * approval), on every copy. Called when a provider is registered or removed and when the cache is set.
     */
    watchProviders(): void {
        this.dropProviderWatches();
        const cache = this.cache;
        if (!cache) return;
        for (const type of new Set(this.myWork.invalidateOn())) {
            this.providerWatches.push(cache.invalidateOn(type, () => ['mywork'], { title: 'Drops the cached My work counts of the tasks plugin' }));
        }
    }

    async myWorkList(caller: TasksCaller, query: Record<string, unknown> = {}) {
        const access = await this.access(caller);
        const paging = pagingOf(query);
        const kind = query.kind === undefined || query.kind === '' ? undefined : String(query.kind);
        const own = MY_WORK_KINDS as readonly string[];
        if (kind !== undefined && !own.includes(kind) && !this.myWork.kinds().includes(kind)) throw TasksError.invalidField('kind', `kind must be one of ${[...own, ...this.myWork.kinds()].join(', ')}`);
        const q = this.myWorkQuery(access, paging.skip + paging.size);
        const ownKinds = (kind === undefined ? MY_WORK_KINDS : MY_WORK_KINDS.filter((k) => k === kind)) as MyWorkKind[];
        const rows: MyWorkRow[] = [];
        for (const k of ownKinds) rows.push(...(await this.store.myWork(k, q)));
        const taskItems = await this.taskItems(rows);
        const counts = access.userId ? await this.store.myWorkCounts(q) : { assigned: 0, due: 0, mentioned: 0, watching: 0 };
        const provided = await this.myWork.collect(caller, kind, q.limit);
        const items = [...taskItems, ...provided.items].sort(compareItems);
        const totals: Record<string, number> = { ...counts, ...provided.totals };
        const wanted = kind === undefined ? Object.keys(totals) : [kind];
        return {
            total: wanted.reduce((n, k) => n + (totals[k] ?? 0), 0),
            totals,
            unavailable: provided.unavailable,
            items: items.slice(paging.skip, paging.skip + paging.size),
        };
    }

    /** Drops the cached My work counts of one person (their mentions were read). */
    private async dropCounts(userId: string): Promise<void> {
        await this.cache?.deleteByTag(`mywork:${userId}`).catch((err) => this.options.logger?.warn(`tasks: dropping cached counts: ${String(err)}`));
    }

    /**
     * The number of things waiting on the caller, for a menu badge: counts only, per kind (`assigned`, `due`, `mentioned`, `watching` and the
     * kinds of the providers), and `total`, what is waiting on them: assigned, mentioned and every provider's kinds (`due` is a part of
     * `assigned` and `watching` is only for information). Cached for 10 seconds per person; any task write and the person's own reading of
     * mentions drop it, so it follows what they do at once.
     */
    async myWorkCount(caller: TasksCaller) {
        const access = await this.access(caller);
        // The day is not cached: it must not be yesterday's after midnight
        const day = () => ({ timeZone: this.timeZone, today: dayBounds(this.now(), this.timeZone).today });
        const run = async () => {
            const q = this.myWorkQuery(access, 0);
            const [own, provided] = await Promise.all([access.userId ? this.store.myWorkCounts(q) : Promise.resolve({ assigned: 0, due: 0, mentioned: 0, watching: 0 }), this.myWork.counts(caller)]);
            const totals: Record<string, number> = { ...own, ...provided.totals };
            const waiting = own.assigned + own.mentioned + Object.entries(provided.totals).reduce((n, [, v]) => n + v, 0);
            return { total: waiting, totals, unavailable: provided.unavailable };
        };
        const cache = this.cache;
        if (!cache) return { ...(await run()), ...day() };
        const counts = await cache.getOrCreate(`mywork-count:${access.userId ?? 'system'}|${access.identity}`, run, { ttl: LIST_CACHE_SECONDS, tags: ['lists', 'mywork', ...(access.userId ? [`mywork:${access.userId}`] : [])] });
        return { ...counts, ...day() };
    }

    /**
     * Marks the caller's unread mentions read: `{ refs: [<task ref or id>, ...] }` (the id of a `mentioned` item of My work is its task's ref;
     * `ids` is the same list under its old name) or `{ all: true }` (`{ ids: 'all' }` too). A task the caller cannot see is skipped. Answers
     * `marked`, the number of the caller's mentions that changed, and the unread count now. This is the only way mentions become read.
     */
    async markMentionsRead(caller: TasksCaller, input: unknown) {
        const access = await this.access(caller);
        const body = this.bodyOf(input);
        const list = body.refs !== undefined ? body.refs : body.ids;
        const all = body.all === true || list === 'all';
        if (!all && (!Array.isArray(list) || list.length === 0 || list.some((x) => typeof x !== 'string'))) throw TasksError.invalidField('refs', 'refs must be a list of task refs, or { all: true }');
        if (!all && (list as string[]).length > LIMITS.bulkRefs) throw TasksError.invalidField('refs', `refs has at most ${LIMITS.bulkRefs} tasks`);
        if (!access.userId) throw TasksError.invalidRequest('only a signed-in account has mentions');
        const now = this.stamp();
        let marked = 0;
        if (all) {
            marked = await this.store.markMentionsRead(access.userId, access.scope, now);
        } else {
            const ids: string[] = [];
            for (const ref of unique(list as string[])) {
                try {
                    ids.push((await this.task(access, ref, 'viewer')).task.id);
                } catch (err) {
                    if (!(err instanceof TasksError)) throw err;
                }
            }
            if (ids.length) marked = await this.store.markMentionsRead(access.userId, access.scope, now, ids);
        }
        await this.dropCounts(access.userId);
        // Nothing changed: nothing to tell the person's other windows
        if (marked) {
            try {
                await this.bus?.publish('task:mentions-read', { actor: { id: access.actorId, name: access.actorName }, marked }, { userIds: [access.userId] });
            } catch (err) {
                this.options.logger?.warn(`tasks: publishing task:mentions-read: ${String(err)}`);
            }
        }
        const counts = await this.store.myWorkCounts(this.myWorkQuery(access, 0));
        return { marked, mentioned: counts.mentioned };
    }

    // ------------------------------------------------------------------ the daily reminders

    /**
     * The daily reminders (spec section 17): each person gets one digest, "2 tasks are due tomorrow, 1 is overdue" (key `tasks.reminders:<user>:<day>`,
     * linking to My work), made of the open tasks they are assigned that are due tomorrow and those that became overdue in the last 7 days
     * ("tomorrow" and "today" are days of the tasks time zone). Only people who can see the project now, are enabled and hold `tasks:use` are told,
     * and only for the kinds that are on. The digest of an earlier day is resolved, and so is the one of a person with nothing left to say.
     * Runs once per day per deployment: the copy of the server that inserts the day into the reminder runs does the work, the others skip it.
     * Without the notifications service or the users plugin nobody is told.
     */
    async sendDueReminders(): Promise<{ checked: number; due: number; overdue: number; notified: number; skipped: boolean }> {
        const result = { checked: 0, due: 0, overdue: 0, notified: 0, skipped: false };
        if (!this.notifier.available) return result;
        const kinds = (['due', 'overdue'] as const).filter((kind) => this.notifier.enabled(kind));
        if (!kinds.length) return result;
        const now = this.now();
        const w = reminderWindows(now, this.timeZone);
        if (!(await this.store.claimReminderRun(w.today, now.toISOString()))) return { ...result, skipped: true };
        await this.store.pruneReminderRuns(new Date(now.getTime() - REMINDER_RUNS_DAYS * DAY_MS).toISOString()).catch((err) => this.options.logger?.warn(`tasks: removing old reminder runs: ${String(err)}`));
        const users = await this.notifier.directory();
        const bounds = this.dayBounds();
        const projects = new Map<string, { project: ProjectRecord; members: MemberRecord[] } | null>();
        const digests = new Map<string, { due: NotifyTaskRef[]; overdue: NotifyTaskRef[] }>();
        for (const [kind, from, to] of [
            ['due', w.startOfTomorrow, w.startOfDayAfter],
            ['overdue', w.overdueFrom, w.startOfToday],
        ] as const) {
            if (!kinds.includes(kind)) continue;
            for (let page = 1; ; page++) {
                const paging = pagingOf({ page, size: 100 });
                const found = await this.store.listTasks({ scope: { all: true }, category: 'open', dueFrom: from, dueTo: to, sort: { field: 'due', desc: false }, paging, ...bounds });
                for (const row of found.items) {
                    result.checked++;
                    if (!row.dueAt || reminderKind(row.dueAt, w) !== kind || !row.assignees.length) continue;
                    if (!projects.has(row.projectId)) {
                        const project = await this.store.getProject({ id: row.projectId });
                        projects.set(row.projectId, project && !project.archivedAt ? { project, members: await this.store.getMembers(project.id) } : null);
                    }
                    const known = projects.get(row.projectId);
                    if (!known) continue;
                    result[kind]++;
                    const task: NotifyTaskRef = { ref: formatRef(known.project.key, row.number), taskId: row.id, title: row.title };
                    for (const target of await this.notifier.plan(known.project, known.members, { [kind]: row.assignees }, users)) {
                        const digest = digests.get(target.userId) ?? { due: [], overdue: [] };
                        digest[kind].push(task);
                        digests.set(target.userId, digest);
                    }
                }
                if (page * 100 >= found.total) break;
            }
        }
        const kept: string[] = [];
        for (const [userId, digest] of digests) {
            if (this.notifier.send(reminderDigestInput(userId, w.today, digest))) (kept.push(reminderKey(userId, w.today)), result.notified++);
        }
        try {
            this.options.notifications?.()?.resolveMissing(REMINDERS_KEY_PREFIX, kept);
        } catch (err) {
            this.options.logger?.warn(`tasks: withdrawing old reminders: ${String(err)}`);
        }
        return result;
    }

    private async taskItems(rows: MyWorkRow[]): Promise<MyWorkItem[]> {
        if (!rows.length) return [];
        const [views, projects] = await Promise.all([this.taskViews(rows.map((r) => r.task)), this.store.getProjects(unique(rows.map((r) => r.task.projectId)))]);
        const names = new Map(projects.map((p) => [p.id, p.name]));
        return rows.map((r, i) => {
            const v = views[i];
            return {
                kind: r.kind,
                id: v.ref,
                title: v.title,
                subtitle: `${v.ref} · ${names.get(v.projectId) ?? v.projectKey}`,
                url: `/x/tasks?task=${v.ref}`,
                dueAt: v.dueAt,
                priority: v.priority,
                state: v.status.name,
                source: 'tasks',
                createdAt: r.at ?? v.createdAt,
            };
        });
    }

    // ------------------------------------------------------------------ housekeeping

    /** Removes for good the tasks deleted more than `deletedTaskDays` ago. Returns how many. */
    async cleanup(): Promise<number> {
        const before = new Date(this.now().getTime() - this.settings.deletedTaskDays * DAY_MS).toISOString();
        const purged = await this.store.purgeDeleted(before);
        // The memberships of flows that are gone (a failure here never fails the cleanup)
        await this.pruneStaleFlowMembers().catch((err) => this.options.logger?.warn(`tasks: pruning flow memberships: ${String(err)}`));
        return purged;
    }

    /** Whether an error is the sort a caller made (a 400 of paging). */
    static isUserError(err: unknown): boolean {
        return err instanceof TasksError || err instanceof PagingError;
    }

    /** The permission check for a plugin that acts on the server's behalf. */
    static holds(permissions: string[] | undefined, permission: string): boolean {
        return hasCliPermission(permissions, permission);
    }
}

const WEIGHT: Record<string, number> = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 };

/** The order of My work: the most urgent first, then the newest, then by kind and id. */
export function compareItems(a: MyWorkItem, b: MyWorkItem): number {
    const w = (WEIGHT[b.priority ?? 'none'] ?? 0) - (WEIGHT[a.priority ?? 'none'] ?? 0);
    if (w) return w;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
