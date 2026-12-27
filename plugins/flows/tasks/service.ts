import { randomUUID } from 'crypto';
import {
    PagingError,
    ParameterValuesError,
    actorKeys,
    actorsEmpty,
    actorsMatch,
    checkParameterValues,
    cliEventBusWithSource,
    hasCliPermission,
    pagingOf,
    validateActors,
    type AuditEntry,
    type CliPluginLogger,
    type FlowActors,
    type FlowSignalResult,
    type FlowStepContext,
    type ICliEventBus,
    type ICliNotifications,
    type PageRequest,
} from '@qodalis/cli-server-abstractions';
import { FlowsError } from '../errors';
import { parseDuration } from '../model';
import type { FlowTaskActorKey, FlowTaskMine, FlowsStore } from '../store';
import { outcomesOf, type FlowTaskRecord, type FlowTaskStatus } from './model';
import { FLOWS_CONSOLE_MODULE } from '../console-page';

export const TASKS_PERMISSION = 'flows:tasks';
const ADMIN = 'flows:admin';
const SWEEP_MS = 30_000;

/** Who is calling (the flows service's caller). */
export interface TasksCaller {
    userId?: string;
    userName?: string;
    can(permission: string): boolean;
    permissions?: string[];
}

/** What the users plugin knows that tasks need: the groups of an account. */
export interface TaskDirectory {
    groupsOf(userIdOrName: string): Promise<string[]>;
    /** The ids of the enabled accounts named in `users` (ids or names) or members of `groups`, as of now. Without it a task's notification goes by permission only. */
    resolvePeople?(users: string[], groups: string[]): Promise<string[]>;
}

export interface FlowTasksServiceOptions {
    store: FlowsStore;
    /** Resumes the run that waits for the task (`FlowsService.signal`). */
    signal(runId: string, nodeId: string, visit: number, result: FlowSignalResult): Promise<boolean>;
    eventBus: ICliEventBus;
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void> | void;
    notifications?: () => ICliNotifications | undefined;
    directory?: () => TaskDirectory | undefined;
    logger?: CliPluginLogger;
    clock?: () => Date;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v !== '' ? v.slice(0, max) : null);
const notificationKey = (id: string) => `flows:task:${id}`;
const permissionKey = (id: string) => `flows:task:${id}:permission`;

/**
 * Tasks for people (contract section 7c): the step `human.task` creates one and the run waits for a signal; a person who matches the
 * actors claims and completes it, which signals the run with the outcome as its port.
 */
export class FlowTasksService {
    private readonly store: FlowsStore;
    private readonly bus: ICliEventBus;
    private timer?: ReturnType<typeof setInterval>;

    constructor(private readonly options: FlowTasksServiceOptions) {
        this.store = options.store;
        this.bus = cliEventBusWithSource(options.eventBus, 'flows');
    }

    // ------------------------------------------------------------------ lifecycle

    /** Starts the sweep: expiry and reminders. */
    start(sweepMs = SWEEP_MS): void {
        if (sweepMs > 0) {
            this.timer = setInterval(() => void this.sweep().catch((err) => this.options.logger?.warn(`flows: sweeping tasks: ${String(err)}`)), sweepMs);
            this.timer.unref?.();
        }
    }

    dispose(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    // ------------------------------------------------------------------ helpers

    private now(): string {
        return (this.options.clock ?? (() => new Date()))().toISOString();
    }

    private require(caller: TasksCaller, permission: string): void {
        if (!caller.can(permission)) throw FlowsError.forbidden(permission);
    }

    private who(caller: TasksCaller): { id: string; name: string } {
        const id = caller.userId ?? 'system';
        return { id, name: caller.userName ?? id };
    }

    private async groupsOf(caller: TasksCaller): Promise<string[]> {
        const directory = this.options.directory?.();
        if (!directory || !caller.userId || caller.userId === 'system') return [];
        try {
            return await directory.groupsOf(caller.userId);
        } catch (err) {
            this.options.logger?.warn(`flows: groups of ${caller.userId}: ${String(err)}`);
            return [];
        }
    }

    /** What the caller is as an actor: id, name, groups and permissions (the system holds every permission). */
    private async candidate(caller: TasksCaller) {
        const who = this.who(caller);
        return { userId: who.id, userName: who.name, groups: await this.groupsOf(caller), permissions: caller.permissions ?? (caller.can('*') ? ['*'] : []) };
    }

    private async mineOf(caller: TasksCaller): Promise<FlowTaskMine> {
        const c = await this.candidate(caller);
        const keys: FlowTaskActorKey[] = [
            { kind: 'user', value: c.userId.toLowerCase() },
            ...(c.userName.toLowerCase() !== c.userId.toLowerCase() ? [{ kind: 'user' as const, value: c.userName.toLowerCase() }] : []),
            ...c.groups.map((g) => ({ kind: 'group' as const, value: g.toLowerCase() })),
        ];
        for (const p of await this.store.openTaskPermissions()) if (hasCliPermission(c.permissions, p)) keys.push({ kind: 'permission', value: p });
        return { userId: c.userId, keys };
    }

    /** Whether the caller is one of the actors (also used for who may start a flow). */
    async matches(caller: TasksCaller, actors: FlowActors): Promise<boolean> {
        return actorsMatch(actors, await this.candidate(caller));
    }

    private async canAct(caller: TasksCaller, task: FlowTaskRecord): Promise<boolean> {
        const who = this.who(caller);
        if (task.claimedBy?.id === who.id) return true;
        return actorsMatch(task.actors, await this.candidate(caller));
    }

    private paging(query: Record<string, unknown>): PageRequest {
        try {
            return pagingOf(query);
        } catch (err) {
            if (err instanceof PagingError) throw FlowsError.invalidField(err.field, err.message);
            throw err;
        }
    }

    private async audit(event: string, caller: TasksCaller, task: FlowTaskRecord, details: string, properties?: Record<string, unknown>): Promise<void> {
        if (!this.options.audit) return;
        try {
            const username = this.who(caller).name;
            await this.options.audit({ event, username, actor: username, target: `task:${task.id}`, details, properties: { taskId: task.id, runId: task.runId, flow: task.flowName, ...(properties ?? {}) } });
        } catch (err) {
            this.options.logger?.warn(`flows: audit failed: ${String(err)}`);
        }
    }

    private async emit(type: string, task: FlowTaskRecord, extra: Record<string, unknown> = {}): Promise<void> {
        await this.bus.publish(type, { taskId: task.id, runId: task.runId, flowId: task.flowId, flowName: task.flowName, nodeId: task.nodeId, title: task.title, ...extra });
    }

    /**
     * One notification for the people the actors name: the users and the members of the groups (resolved now) see it, nobody else;
     * a second one, by the permission, for a permission actor. Without a directory that can resolve people, by the permission of tasks.
     */
    private async tell(task: FlowTaskRecord, reminder = false): Promise<void> {
        const notifications = this.options.notifications?.();
        if (!notifications) return;
        try {
            const base = {
                kind: 'flows.task',
                severity: reminder ? ('warning' as const) : ('info' as const),
                title: `${reminder ? 'Reminder: ' : ''}${task.title}`.slice(0, 200),
                message: (task.description ?? `A task of the flow ${task.flowName} waits for you.`).slice(0, 2000),
                link: `/x/${FLOWS_CONSOLE_MODULE.id}/tasks/${task.id}`,
                data: { taskId: task.id, runId: task.runId, flow: task.flowName },
            };
            const { users = [], groups = [], permission } = task.actors;
            const resolve = this.options.directory?.()?.resolvePeople;
            if (!resolve) {
                notifications.notify({ ...base, key: notificationKey(task.id), requiredPermission: permission ?? TASKS_PERMISSION });
                return;
            }
            if (users.length || groups.length) {
                const ids = await resolve(users, groups);
                // A task for people who cannot be found is seen by nobody in the notifications; the task list still has it
                if (ids.length) notifications.notify({ ...base, key: notificationKey(task.id), requiredPermission: TASKS_PERMISSION, audienceUsers: ids });
                else notifications.resolve(notificationKey(task.id));
            } else {
                notifications.resolve(notificationKey(task.id));
            }
            if (permission) notifications.notify({ ...base, key: permissionKey(task.id), requiredPermission: permission });
            else notifications.resolve(permissionKey(task.id));
        } catch (err) {
            this.options.logger?.warn(`flows: notifying task ${task.id}: ${String(err)}`);
        }
    }

    private untell(task: FlowTaskRecord): void {
        try {
            const notifications = this.options.notifications?.();
            notifications?.resolve(notificationKey(task.id));
            notifications?.resolve(permissionKey(task.id));
        } catch {
            // a notification nobody sees is not a failure
        }
    }

    // ------------------------------------------------------------------ the step

    /** Creates the task of a `human.task` step, once per visit (a resumed run finds the one it made). */
    async createForStep(ctx: FlowStepContext): Promise<FlowTaskRecord> {
        const visit = ctx.visit ?? 1;
        const existing = await this.store.getTaskByVisit(ctx.runId, ctx.nodeId, visit);
        if (existing) return existing;
        const c = ctx.config;
        const actors: FlowActors = {};
        if (isObject(c.actors)) {
            const users = Array.isArray(c.actors.users) ? c.actors.users.map(String).filter((x) => x.trim() !== '') : [];
            const groups = Array.isArray(c.actors.groups) ? c.actors.groups.map(String).filter((x) => x.trim() !== '') : [];
            if (users.length) actors.users = users;
            if (groups.length) actors.groups = groups;
            if (typeof c.actors.permission === 'string' && c.actors.permission.trim() !== '') actors.permission = c.actors.permission.trim();
        }
        const rendered = validateActors(actors, 'actors');
        if (rendered.length || actorsEmpty(actors)) throw new FlowsError(400, 'invalid_actors', rendered[0]?.message ?? 'the task has nobody to act: its actors rendered to nothing');
        const now = ctx.now();
        const due = typeof c.due === 'string' && c.due ? parseDuration(c.due) : undefined;
        const remind = typeof c.remind === 'string' && c.remind ? parseDuration(c.remind) : undefined;
        const dueAt = due !== undefined ? new Date(now.getTime() + due).toISOString() : null;
        const remindAt = remind !== undefined && (due === undefined || remind < due) ? new Date(now.getTime() + remind).toISOString() : null;
        const task: FlowTaskRecord = {
            id: randomUUID(),
            runId: ctx.runId,
            flowId: ctx.flow.id,
            flowName: ctx.flow.name,
            nodeId: ctx.nodeId,
            visit,
            title: text(c.title, 200) ?? 'A task',
            description: text(c.description, 2000),
            form: Array.isArray(c.form) ? (c.form as FlowTaskRecord['form']) : [],
            outcomes: outcomesOf(c),
            actors,
            status: 'open',
            claimedBy: null,
            claimedAt: null,
            completedBy: null,
            completedAt: null,
            outcome: null,
            values: null,
            comment: null,
            dueAt,
            remindAt,
            createdAt: now.toISOString(),
        };
        if (!(await this.store.insertTask(task))) return (await this.store.getTaskByVisit(ctx.runId, ctx.nodeId, visit)) as FlowTaskRecord;
        await this.tell(task);
        await this.emit('flow:task-created', task, { actors: task.actors, dueAt: task.dueAt });
        return task;
    }

    // ------------------------------------------------------------------ the API

    /** An open task whose due time passed is expired first (the worker's transition) and then refused: 409 `task_closed`, status `expired`. */
    private async openOrExpire(task: FlowTaskRecord): Promise<void> {
        if (task.status !== 'open') throw FlowsError.taskClosed(task.status);
        if (task.dueAt && task.dueAt <= this.now()) {
            await this.expire(task);
            throw FlowsError.taskClosed('expired');
        }
    }

    async list(caller: TasksCaller, query: Record<string, unknown> = {}): Promise<{ items: FlowTaskRecord[]; total: number }> {
        this.require(caller, TASKS_PERMISSION);
        const all = query.scope === 'all';
        if (all) this.require(caller, ADMIN);
        const statuses = (typeof query.status === 'string' && query.status ? query.status : 'open').split(',').map((s) => s.trim()).filter(Boolean) as FlowTaskStatus[];
        for (const s of statuses) if (!['open', 'completed', 'cancelled', 'expired'].includes(s)) throw FlowsError.invalidField('status', 'status must be open, completed, cancelled or expired');
        return this.store.listTasks({ status: statuses, flow: typeof query.flow === 'string' && query.flow ? query.flow : undefined, run: typeof query.run === 'string' && query.run ? query.run : undefined, now: this.now(), ...(all ? {} : { mine: await this.mineOf(caller) }), paging: this.paging(query) });
    }

    async count(caller: TasksCaller): Promise<{ open: number; claimedByMe: number }> {
        this.require(caller, TASKS_PERMISSION);
        const { open, claimedByMe } = await this.store.countTasks(await this.mineOf(caller), this.now());
        return { open, claimedByMe };
    }

    /** The open tasks the caller may act on: those nobody else claimed (what My work counts). */
    async countActable(caller: TasksCaller): Promise<number> {
        this.require(caller, TASKS_PERMISSION);
        const counted = await this.store.countTasks(await this.mineOf(caller), this.now());
        return counted.open - counted.claimedByOthers;
    }

    private async load(id: string): Promise<FlowTaskRecord> {
        const task = await this.store.getTask(id);
        if (!task) throw FlowsError.notFound('task');
        return task;
    }

    async get(caller: TasksCaller, id: string): Promise<FlowTaskRecord> {
        this.require(caller, TASKS_PERMISSION);
        const task = await this.load(id);
        if (!caller.can(ADMIN) && !(await this.canAct(caller, task))) throw FlowsError.notFound('task');
        // A read never writes: an open task past its due time reads as expired (the sweep or an action makes it so in the store)
        return task.status === 'open' && task.dueAt && task.dueAt <= this.now() ? { ...task, status: 'expired' } : task;
    }

    private async actable(caller: TasksCaller, id: string): Promise<FlowTaskRecord> {
        this.require(caller, TASKS_PERMISSION);
        const task = await this.load(id);
        if (!(await this.canAct(caller, task))) throw FlowsError.notAnActor();
        await this.openOrExpire(task);
        return task;
    }

    async claim(caller: TasksCaller, id: string): Promise<FlowTaskRecord> {
        const task = await this.actable(caller, id);
        const who = this.who(caller);
        if (!(await this.store.claimTask(id, who, this.now()))) {
            const now = await this.load(id);
            throw now.status !== 'open' ? FlowsError.taskClosed(now.status) : FlowsError.taskClaimed(now.claimedBy?.name ?? 'someone');
        }
        const claimed = await this.load(id);
        await this.audit('flows.task.claim', caller, task, `Claimed the task ${task.title}`);
        await this.emit('flow:task-claimed', claimed, { claimedBy: who });
        return claimed;
    }

    async release(caller: TasksCaller, id: string): Promise<FlowTaskRecord> {
        this.require(caller, TASKS_PERMISSION);
        const task = await this.load(id);
        await this.openOrExpire(task);
        const admin = caller.can(ADMIN);
        if (!admin && task.claimedBy?.id !== this.who(caller).id) throw task.claimedBy ? FlowsError.taskClaimed(task.claimedBy.name) : FlowsError.notAnActor();
        if (!(await this.store.releaseTask(id, admin ? null : this.who(caller).id))) throw FlowsError.taskClaimed(task.claimedBy?.name ?? 'nobody');
        await this.audit('flows.task.release', caller, task, `Released the task ${task.title}`);
        return this.load(id);
    }

    async complete(caller: TasksCaller, id: string, body: { outcome?: unknown; values?: unknown; comment?: unknown }): Promise<FlowTaskRecord> {
        const task = await this.actable(caller, id);
        const who = this.who(caller);
        if (task.claimedBy && task.claimedBy.id !== who.id) throw FlowsError.taskClaimed(task.claimedBy.name);
        const now = this.now();
        const outcome = typeof body.outcome === 'string' ? body.outcome : '';
        if (!task.outcomes.some((o) => o.name === outcome)) throw FlowsError.invalidInput('outcome', `outcome must be one of ${task.outcomes.map((o) => o.name).join(', ')}`);
        let values: Record<string, unknown> | null = null;
        if (task.form.length || body.values !== undefined) {
            try {
                values = checkParameterValues(task.form, body.values);
            } catch (err) {
                if (err instanceof ParameterValuesError) throw FlowsError.invalidInput(err.field ? `values.${err.field}` : 'values', err.message);
                throw err;
            }
        }
        if (body.comment !== undefined && body.comment !== null && typeof body.comment !== 'string') throw FlowsError.invalidInput('comment', 'comment must be text');
        const comment = text(body.comment, 4000);
        if (!(await this.store.completeTask(id, who, { outcome, values, comment }, now))) {
            const current = await this.load(id);
            throw current.status !== 'open' ? FlowsError.taskClosed(current.status) : FlowsError.taskClaimed(current.claimedBy?.name ?? 'someone');
        }
        const done = await this.load(id);
        this.untell(done);
        await this.audit('flows.task.complete', caller, done, `Completed the task ${done.title}: ${outcome}`, { outcome });
        await this.emit('flow:task-completed', done, { outcome, completedBy: who });
        const delivered = await this.options.signal(task.runId, task.nodeId, task.visit, { port: outcome, output: { outcome, values, comment, completedBy: who, completedAt: now } });
        if (!delivered) this.options.logger?.info(`flows: the run ${task.runId} was not waiting for the task ${task.id} any more`);
        return done;
    }

    async reassign(caller: TasksCaller, id: string, body: { actors?: unknown }): Promise<FlowTaskRecord> {
        this.require(caller, TASKS_PERMISSION);
        this.require(caller, ADMIN);
        const task = await this.load(id);
        await this.openOrExpire(task);
        const issues = validateActors(body.actors, 'actors');
        if (issues.length) throw FlowsError.invalidInput(issues[0].field, issues[0].message);
        const actors = body.actors as FlowActors;
        if (actorsEmpty(actors)) throw FlowsError.invalidInput('actors', 'name at least one user, group or permission');
        if (!(await this.store.reassignTask(id, actors))) throw FlowsError.taskClosed('closed');
        const updated = await this.load(id);
        await this.tell(updated);
        await this.audit('flows.task.reassign', caller, updated, `Reassigned the task ${updated.title}`, { actors });
        return updated;
    }

    async cancel(caller: TasksCaller, id: string): Promise<FlowTaskRecord> {
        this.require(caller, TASKS_PERMISSION);
        this.require(caller, ADMIN);
        const task = await this.load(id);
        await this.openOrExpire(task);
        if (!(await this.store.closeTask(id, 'cancelled', this.now()))) throw FlowsError.taskClosed('closed');
        const closed = await this.load(id);
        this.untell(closed);
        await this.audit('flows.task.cancel', caller, closed, `Cancelled the task ${closed.title}`);
        await this.emit('flow:task-cancelled', closed);
        // The run that waits for it fails the step: its on_error decides
        await this.options.signal(task.runId, task.nodeId, task.visit, { port: 'error', error: { code: 'task_cancelled', message: `the task ${task.title} was cancelled` } });
        return closed;
    }

    // ------------------------------------------------------------------ the sweep and the end of runs

    private async expire(task: FlowTaskRecord): Promise<void> {
        if (!(await this.store.closeTask(task.id, 'expired', this.now()))) return;
        this.untell(task);
        await this.emit('flow:task-expired', task, { dueAt: task.dueAt });
        // The run leaves by `timeout` on its own clock; nothing to signal
    }

    /** Expires the tasks whose due time passed and sends the reminders that are due. */
    async sweep(): Promise<{ expired: number; reminded: number }> {
        const now = this.now();
        const due = await this.store.dueTasks(now, 100);
        for (const task of due) await this.expire(task);
        const remind = await this.store.remindableTasks(now, 100);
        for (const task of remind) {
            await this.tell(task, true);
            await this.store.clearRemind(task.id);
        }
        return { expired: due.length, reminded: remind.length };
    }

    /** A run ended (completed, failed, cancelled, timed out): its open tasks are cancelled. */
    async cancelForRun(runId: string): Promise<number> {
        // A task whose due time passed ended by expiring, not by the run's end
        await this.sweep();
        const closed = await this.store.closeTasksOfRun(runId, this.now());
        for (const task of closed) {
            this.untell(task);
            await this.emit('flow:task-cancelled', task, { reason: 'run_ended' });
        }
        return closed.length;
    }
}

export { actorKeys };
