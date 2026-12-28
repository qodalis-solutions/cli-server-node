/**
 * The flow steps and the flow trigger of the tasks plugin (spec sections 9 and 19), shared with the flows plugin as the service `flows.steps:tasks`:
 * `tasks.create`, `tasks.update`, `tasks.move`, `tasks.comment`, `tasks.wait` and `trigger.task`. A step acts as the flow: the permissions the flow
 * was granted (without `tasks:use` it fails with `forbidden`), in the projects the flow is a member of. Neither plugin imports the other: the flows
 * plugin gives the steps their context (`FlowStepContext`), and this file reads only the contract types of the abstractions.
 */
import { FlowStepError, hasCliPermission, type CliEvent, type FlowParkedWait, type FlowSignalResult, type FlowStepContext, type FlowStepType } from '@qodalis/cli-server-abstractions';
import { TasksActions } from './actions';
import { TasksError } from './errors';
import {
    FLOW_TRIGGER_MAX_DEPTH,
    decideTaskTrigger,
    taskTriggerPrefilter,
    taskTriggerRefusal,
    readTriggerConfig,
    triggerConfigProblems,
    triggerEventTypes,
    waitConfigProblems,
    parseWaitTimeout,
    waitReached,
    type MovedTo,
    waitResolution,
    waitTarget,
    type WaitTarget,
} from './flow-rules';
import { CATEGORIES, PRIORITIES } from './model';
import type { TasksCaller, TasksService } from './service';

const GROUP = 'Tasks';
const PERMISSION = 'tasks:use';
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hasTemplate = (v: unknown): boolean => typeof v === 'string' && v.includes('{{');

/** The caller a step of a run is: the flow, with the permissions it was granted and where the run is in a chain of flows. */
export function flowCaller(flow: { id: string; name: string }, permissions: readonly string[], run: { runId?: string; hops?: number; correlationId?: string; key?: string } = {}): TasksCaller {
    const held = [...permissions];
    return { userName: `flow:${flow.name}`, permissions: held, can: (p) => hasCliPermission(held, p), flow: { id: flow.id, name: flow.name, ...run } };
}

const callerOf = (ctx: FlowStepContext): TasksCaller => flowCaller(ctx.flow, ctx.caller.permissions ?? [], { runId: ctx.runId, hops: ctx.context.run.hops ?? 0, correlationId: ctx.context.run.correlationId, key: ctx.idempotencyKey });

/** A step whose run was stopped (its timeout, a cancel) writes nothing. */
const notStopped = (ctx: FlowStepContext): void => {
    if (ctx.signal.aborted) throw new FlowStepError('aborted', 'the step was stopped before it wrote');
};

/** A failure of the tasks service is the failure of the step, with its code (`not_found`, `forbidden`, `invalid_field`, `conflict`, `project_archived`, ...). */
function stepError(err: unknown): never {
    if (err instanceof TasksError) throw new FlowStepError(err.code, err.message, { status: err.status, ...(err.field ? { field: err.field } : {}) });
    throw err;
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        return stepError(err);
    }
}

/** A write on the task's current version: a version conflict is tried once more, and the second one fails the step with `conflict`. */
async function withOneRetry<T>(work: () => Promise<T>): Promise<T> {
    return guarded(async () => {
        try {
            return await work();
        } catch (err) {
            if (err instanceof TasksError && err.code === 'conflict') return work();
            throw err;
        }
    });
}

const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : v === undefined || v === null ? undefined : String(v));
/** A list as the builder writes it (a list), or as a text of names (`ann, bob`); undefined when it was not given. */
function list(v: unknown): string[] | undefined {
    if (v === undefined || v === null || v === '') return undefined;
    const items = Array.isArray(v) ? v : String(v).split(',');
    return items.map((x) => String(x).trim()).filter(Boolean);
}

const requireText = (config: Record<string, unknown>, field: string): string => {
    const value = text(config[field])?.trim();
    if (!value) throw new FlowStepError('invalid_field', `${field} is required`, { field });
    return value;
};

const PROJECT = { type: 'string', title: 'Project', description: 'The key of the project (the flow must be a member of it)', format: 'task-project', choices: { provider: 'tasks.projects' } };
const REF = { type: 'string', title: 'Task', description: 'The task, such as RB-42 (usually a template like {{ trigger.input.task.ref }})', format: 'task-ref', choices: { provider: 'tasks.tasks', paramsFrom: { project: 'project' }, allowCustom: true } };
const DUE = { type: 'string', title: 'Due', description: 'A day (2026-12-30) or a word: today, tomorrow, a weekday, +3d, +2w', format: 'task-due' };
const START = { type: 'string', title: 'Start', description: 'A day or a word, as the due day', format: 'task-due' };
const PRIORITY = { type: 'string', title: 'Priority', enum: [...PRIORITIES] };
const PEOPLE = (title: string) => ({ type: 'array', title, items: { type: 'string' }, description: 'Names or ids of accounts that can see the project', format: 'task-people', choices: { provider: 'tasks.people', paramsFrom: { project: 'project' }, allowCustom: true } });
const LABELS = (title: string) => ({ type: 'array', title, items: { type: 'string' }, description: 'Names of labels of the project', format: 'task-labels', choices: { provider: 'tasks.labels', paramsFrom: { project: 'project' }, allowCustom: true } });
const TASK_OUTPUT = {
    type: 'object',
    properties: {
        ref: { type: 'string' },
        id: { type: 'string' },
        projectKey: { type: 'string' },
        title: { type: 'string' },
        status: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, category: { type: 'string' } } },
        priority: { type: 'string' },
        assignees: { type: 'array' },
        dueAt: { type: 'string' },
        version: { type: 'integer' },
        source: { type: 'string' },
        sourceRef: { type: 'string' },
    },
};

/** The task as a step's output and a trigger's input: the view without what is the viewer's own (`watching`). */
const taskOf = <T extends { watching?: unknown }>(view: T): Omit<T, 'watching'> => {
    const { watching: _watching, ...task } = view;
    return task;
};

/** The wait's time as a duration text (`30s`, `5m`, `2d`; default 7 days, at most 30). */
function waitMs(value: unknown): number {
    const parsed = parseWaitTimeout(value);
    if ('error' in parsed) throw new FlowStepError('config_error', parsed.error, { field: 'timeout' });
    return parsed.ms;
}

/**
 * The steps and the trigger of the tasks plugin. `actions` is the plugin's own command layer (names of statuses, labels and people are matched as the
 * commands do); steps call it with a caller of kind `flow`, so every rule of the service (roles, archived projects, versions, mentions) applies.
 */
export function createTasksFlowSteps(service: TasksService, actions: TasksActions = new TasksActions(service)): FlowStepType[] {
    const create: FlowStepType = {
        type: 'tasks.create',
        title: 'Create a task',
        group: GROUP,
        icon: '✅',
        description: 'Creates a task in a project the flow is a member of. The task is marked as made by this run (source flows).',
        ports: ['out'],
        configSchema: {
            type: 'object',
            properties: {
                project: PROJECT,
                title: { type: 'string', title: 'Title', description: 'At most 300 characters; a template is rendered' },
                description: { type: 'string', title: 'Description', description: 'Markdown; a template is rendered' },
                status: { type: 'string', title: 'Status', description: 'The name of a status of the project (default: the first todo status)', format: 'task-status', choices: { provider: 'tasks.statuses', paramsFrom: { project: 'project' }, allowCustom: true } },
                priority: PRIORITY,
                assignees: PEOPLE('Assignees'),
                labels: LABELS('Labels'),
                due: DUE,
                start: START,
                parent: { ...REF, title: 'Parent task', description: 'Makes this a subtask of the task' },
            },
            required: ['project', 'title'],
        },
        outputSchema: TASK_OUTPUT,
        requiredPermissions: [PERMISSION],
        async execute(ctx) {
            notStopped(ctx);
            const c = ctx.config;
            const view = await guarded(() =>
                actions.create(callerOf(ctx), {
                    project: requireText(c, 'project'),
                    title: requireText(c, 'title'),
                    description: text(c.description),
                    status: text(c.status)?.trim() || undefined,
                    priority: text(c.priority)?.trim() || undefined,
                    assignees: list(c.assignees),
                    labels: list(c.labels),
                    due: text(c.due)?.trim() || undefined,
                    start: text(c.start)?.trim() || undefined,
                    parent: text(c.parent)?.trim() || undefined,
                }),
            );
            return { port: 'out', output: view };
        },
    };

    const update: FlowStepType = {
        type: 'tasks.update',
        title: 'Update a task',
        group: GROUP,
        icon: '✏️',
        description: 'Changes fields of a task on its current version (to change its status use "Move a task"). Fields left empty are not changed.',
        ports: ['out'],
        configSchema: {
            type: 'object',
            properties: {
                ref: REF,
                title: { type: 'string', title: 'Title' },
                description: { type: 'string', title: 'Description' },
                priority: PRIORITY,
                due: DUE,
                clearDue: { type: 'boolean', title: 'Clear the due day' },
                start: START,
                clearStart: { type: 'boolean', title: 'Clear the start' },
                assignees: PEOPLE('Assignees (replace)'),
                addAssignees: PEOPLE('Add assignees'),
                removeAssignees: PEOPLE('Remove assignees'),
                addLabels: LABELS('Add labels'),
                removeLabels: LABELS('Remove labels'),
            },
            required: ['ref'],
        },
        outputSchema: TASK_OUTPUT,
        requiredPermissions: [PERMISSION],
        async execute(ctx) {
            notStopped(ctx);
            const c = ctx.config;
            const ref = requireText(c, 'ref');
            const due = c.clearDue === true ? null : text(c.due)?.trim() || undefined;
            const start = c.clearStart === true ? null : text(c.start)?.trim() || undefined;
            const input = {
                title: text(c.title)?.trim() || undefined,
                description: text(c.description),
                priority: text(c.priority)?.trim() || undefined,
                due,
                start,
                assignees: list(c.assignees),
                addAssignees: list(c.addAssignees),
                removeAssignees: list(c.removeAssignees),
                addLabels: list(c.addLabels),
                removeLabels: list(c.removeLabels),
            };
            const view = await withOneRetry(() => actions.edit(callerOf(ctx), ref, input));
            return { port: 'out', output: view };
        },
        checkConfig: (c) => (hasTemplate(c.due) || hasTemplate(c.priority) ? [] : c.priority !== undefined && c.priority !== '' && !(PRIORITIES as readonly unknown[]).includes(c.priority) ? [{ field: 'priority', message: `priority must be one of ${PRIORITIES.join(', ')}` }] : []),
    };

    const move: FlowStepType = {
        type: 'tasks.move',
        title: 'Move a task',
        group: GROUP,
        icon: '➡️',
        description: 'Moves a task to a status of its project, to the end of its column (a board move: the last move wins).',
        ports: ['out'],
        configSchema: {
            type: 'object',
            properties: { ref: REF, status: { type: 'string', title: 'Status', description: 'The name of a status of the task\'s project, matched ignoring case, spaces, dashes and underscores', format: 'task-status', choices: { provider: 'tasks.statuses', paramsFrom: { project: 'project' }, allowCustom: true } } },
            required: ['ref', 'status'],
        },
        outputSchema: TASK_OUTPUT,
        requiredPermissions: [PERMISSION],
        async execute(ctx) {
            notStopped(ctx);
            const ref = requireText(ctx.config, 'ref');
            const status = requireText(ctx.config, 'status');
            const view = await withOneRetry(() => actions.move(callerOf(ctx), ref, status));
            return { port: 'out', output: view };
        },
    };

    const comment: FlowStepType = {
        type: 'tasks.comment',
        title: 'Comment on a task',
        group: GROUP,
        icon: '💬',
        description: 'Adds a comment, written by the flow, to a task. Mentions (@name) tell people who can see the project.',
        ports: ['out'],
        configSchema: {
            type: 'object',
            properties: { ref: REF, body: { type: 'string', title: 'Comment', description: 'Markdown, at most 50,000 characters; a template is rendered' } },
            required: ['ref', 'body'],
        },
        outputSchema: { type: 'object', properties: { id: { type: 'string' }, taskId: { type: 'string' }, ref: { type: 'string' }, body: { type: 'string' }, author: { type: 'object' } } },
        requiredPermissions: [PERMISSION],
        async execute(ctx) {
            notStopped(ctx);
            const ref = requireText(ctx.config, 'ref');
            const body = text(ctx.config.body) ?? '';
            const made = await guarded(() => actions.comment(callerOf(ctx), ref, body));
            return { port: 'out', output: { ...made, ref } };
        },
    };

    /** The task for a wait: read as the flow (a failure of the service is the wait's own: `not_found` means the flow cannot see the task). */
    const readTask = (caller: TasksCaller, ref: string) => service.getTask(caller, ref);

    const wait: FlowStepType = {
        type: 'tasks.wait',
        title: 'Wait for a task',
        group: GROUP,
        icon: '⏳',
        description: 'Waits, without polling, until the task reaches a status (by name) or a category (default done), it is deleted, or the time is over. A task that is already there passes at once.',
        ports: ['out', 'timeout', 'deleted'],
        configSchema: {
            type: 'object',
            properties: {
                ref: REF,
                status: { type: 'string', title: 'Until the status', description: 'A status name of the task\'s project; or leave it and choose a category', format: 'task-status', choices: { provider: 'tasks.statuses', paramsFrom: { project: 'project' }, allowCustom: true } },
                category: { type: 'string', title: 'Or until the category', enum: [...CATEGORIES], default: 'done' },
                timeout: { type: 'string', title: 'Give up after', description: 'A duration such as 30m, 2d (at most 30 days, by default 7); then the step leaves by timeout', format: 'duration' },
            },
            required: ['ref'],
        },
        outputSchema: TASK_OUTPUT,
        requiredPermissions: [PERMISSION],
        parksOnEvents: true,
        checkConfig: (c) => waitConfigProblems(Object.fromEntries(Object.entries(c).filter(([, v]) => !hasTemplate(v)))),
        async execute(ctx) {
            notStopped(ctx);
            const caller = callerOf(ctx);
            const ref = requireText(ctx.config, 'ref');
            const problems = waitConfigProblems(ctx.config);
            if (problems.length) throw new FlowStepError('config_error', problems[0].message, { field: problems[0].field });
            const ms = waitMs(ctx.config.timeout);
            const target = waitTarget(ctx.config);
            const task = await guarded(() => readTask(caller, ref));
            if (waitReached(target, task.status)) return { port: 'out', output: taskOf(task) };
            if (!ctx.events) throw new FlowStepError('step_unavailable', 'this host has no event waits');
            const until = new Date(ctx.now().getTime() + ms).toISOString();
            const match = { 'data.taskId': task.id };
            await ctx.events.wait([{ event: 'task:moved', match }, { event: 'task:updated', match }, { event: 'task:deleted', match }], { until, data: { taskId: task.id, ref: task.ref, target } });
            // An event published between the read and the registration is not seen by the wait: look once more now that it listens
            let again: Awaited<ReturnType<typeof readTask>> | undefined;
            try {
                again = await readTask(caller, task.id);
            } catch (err) {
                if (!(err instanceof TasksError && (err.status === 404 || err.status === 403))) throw err;
                await ctx.events.clear();
                // Gone is `deleted`; a task that is still there and no longer readable is the flow's access lost
                if (await service.taskExists(task.id)) throw new FlowStepError('forbidden', `the flow can no longer read the task ${task.ref}`);
                return { port: 'deleted', output: { ref: task.ref, id: task.id, deleted: true } };
            }
            if (waitReached(target, again.status)) {
                await ctx.events.clear();
                return { port: 'out', output: taskOf(again) };
            }
            return { wait: { signal: true, until, note: { event: 'task:moved', match: { ref: task.ref }, ...(target.status ? { until: { status: target.status } } : { until: { category: target.category } }) } } };
        },
        async resolveWait(event: CliEvent, parked: FlowParkedWait): Promise<FlowSignalResult | undefined> {
            const data = (isObject(parked.data) ? parked.data : {}) as { taskId?: string; ref?: string; target?: WaitTarget };
            if (!data.taskId || !data.target) return undefined;
            const caller = flowCaller(parked.flow, parked.permissions);
            // The task as it is now, read as the flow: the event says something changed, not what. A task the flow cannot read any more is `forbidden`
            // when it still exists, `deleted` when it is gone
            let current: Awaited<ReturnType<typeof readTask>> | null | 'forbidden' = null;
            if (event.type !== 'task:deleted') {
                try {
                    current = await readTask(caller, data.taskId);
                } catch (err) {
                    if (!(err instanceof TasksError && (err.status === 404 || err.status === 403))) throw err;
                    current = (await service.taskExists(data.taskId)) ? 'forbidden' : null;
                }
            }
            // Where a move went comes from the event (the status by its id), so a task reopened before this is judged does not miss its moment
            let moved: MovedTo | undefined;
            if (event.type === 'task:moved' && current !== null && current !== 'forbidden') {
                const eventData = event.data as { toStatusId?: string | null; toCategory?: string | null };
                let toStatusName: string | null | undefined = eventData.toStatusId === current.status.id ? current.status.name : undefined;
                if (toStatusName === undefined && data.target.status !== undefined && eventData.toStatusId) {
                    toStatusName = (await service.listStatuses(caller, current.projectKey)).items.find((st) => st.id === eventData.toStatusId)?.name ?? null;
                }
                moved = { toCategory: eventData.toCategory ?? undefined, toStatusName };
            }
            const decided = waitResolution(data.target, event.type, current, moved);
            if (!decided.resolved) return undefined;
            if ('error' in decided) return { port: 'out', error: { code: 'forbidden', message: `the flow can no longer read the task ${data.ref ?? data.taskId}` } };
            return { port: decided.port, output: current && current !== 'forbidden' ? taskOf(current) : { ref: data.ref, id: data.taskId, deleted: true } };
        },
    };

    const trigger: FlowStepType = {
        type: 'trigger.task',
        title: 'Task',
        group: 'trigger',
        icon: '✅',
        description: 'Starts when a task of a project is created, moved or commented. The flow must be a member of the project; a change made by a step of this flow never starts it again, and a chain of flows started by task events stops at depth 5. The run\'s input is { event, task, comment?, actor }.',
        ports: ['out'],
        configSchema: {
            type: 'object',
            properties: {
                on: { type: 'array', title: 'On', items: { type: 'string', enum: ['created', 'moved', 'commented'] }, description: 'created, moved (a status change) and commented (a comment was added)' },
                project: { type: 'string', title: 'Project', description: 'The key of the project; the flow must be a member of it', format: 'task-project', choices: { provider: 'tasks.projects' } },
                toStatus: { type: 'string', title: 'Moved to the status', description: 'For moved: a status name (ignoring case, spaces, dashes and underscores)', format: 'task-status', choices: { provider: 'tasks.statuses', paramsFrom: { project: 'project' }, allowCustom: true } },
                toCategory: { type: 'string', title: 'Or to the category', enum: [...CATEGORIES] },
            },
            required: ['on', 'project'],
        },
        outputSchema: {
            type: 'object',
            properties: {
                event: { type: 'string', enum: ['created', 'moved', 'commented'] },
                task: TASK_OUTPUT,
                comment: { type: 'object' },
                actor: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string', enum: ['user', 'flow'] }, flowId: { type: 'string' }, runId: { type: 'string' } } },
            },
        },
        // The trigger's settings are read as written, never rendered (there is no run yet): a template in one never fires
        checkConfig: (c) => [
            ...Object.entries(c).filter(([, v]) => hasTemplate(v)).map(([field]) => ({ field, message: `${field} cannot be a template: a trigger is read as written, before any run exists` })),
            ...triggerConfigProblems(Object.fromEntries(Object.entries(c).filter(([, v]) => !hasTemplate(v)))),
        ],
        eventTrigger: {
            events: (config) => {
                if (triggerConfigProblems(config).length) return [];
                return triggerEventTypes(readTriggerConfig(config).on);
            },
            maxHops: FLOW_TRIGGER_MAX_DEPTH,
            matches(event, config, flow) {
                if (triggerConfigProblems(config).length) return false;
                return taskTriggerPrefilter(readTriggerConfig(config), flow.id, event as unknown as Parameters<typeof taskTriggerPrefilter>[2]);
            },
            async accept(event, config, flow) {
                const cfg = readTriggerConfig(config);
                const data = event.data as { projectKey?: string; ref?: string; toStatusId?: string; commentId?: string; actor?: { id?: string; name?: string; flowId?: string; runId?: string } };
                // The cheap rules first: an event of another project costs nothing
                if (triggerConfigProblems(config).length || !taskTriggerPrefilter(cfg, flow.id, event as unknown as Parameters<typeof taskTriggerPrefilter>[2])) return undefined;
                const caller = flowCaller(flow, flow.permissions);
                // The flow acts only where it is a member (a project it cannot see, or only sees, starts nothing); a flow without tasks:use is a member of nothing.
                // What its owner must fix is answered as a refusal, shown on the flow
                const grantsUse = hasCliPermission(flow.permissions, PERMISSION) || hasCliPermission(flow.permissions, 'tasks:admin');
                let member = false;
                if (grantsUse) {
                    try {
                        member = (await service.flowMemberRole(caller, cfg.project)) !== null;
                    } catch (err) {
                        if (!(err instanceof TasksError && (err.status === 401 || err.status === 403 || err.status === 404))) throw err;
                    }
                }
                const refused = taskTriggerRefusal({ grantsUse, member, project: cfg.project });
                if (refused) return { refused };
                const named = cfg.toStatus !== undefined && event.type === 'task:moved';
                const statuses = named ? (await service.listStatuses(caller, cfg.project)).items.map((s) => ({ id: s.id, name: s.name })) : [];
                if (!decideTaskTrigger(cfg, flow.id, event as unknown as Parameters<typeof decideTaskTrigger>[2], statuses).start) return undefined;
                if (!data.ref) return undefined;
                let task;
                try {
                    task = await service.getTask(caller, data.ref);
                } catch (err) {
                    // Deleted since, or no longer visible: nothing to start
                    if (err instanceof TasksError && err.status === 404) return undefined;
                    throw err;
                }
                const kind = event.type.slice('task:'.length);
                let comment: unknown;
                if (kind === 'commented' && data.commentId) {
                    try {
                        comment = await service.getComment(caller, data.ref, data.commentId);
                    } catch (err) {
                        if (err instanceof TasksError && err.status === 404) return undefined;
                        throw err;
                    }
                }
                const actor = data.actor ?? {};
                return {
                    input: {
                        event: kind,
                        task: taskOf(task),
                        ...(comment ? { comment } : {}),
                        actor: { id: actor.id ?? null, name: actor.name ?? null, kind: actor.flowId ? 'flow' : 'user', ...(actor.flowId ? { flowId: actor.flowId, ...(actor.runId ? { runId: actor.runId } : {}) } : {}) },
                    },
                };
            },
        },
    };

    return [create, update, move, comment, wait, trigger];
}
