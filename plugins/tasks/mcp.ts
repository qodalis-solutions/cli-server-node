import { PagingError } from '@qodalis/cli-server-abstractions';
import { TasksActions, normalizeKey, normalizeRef, personName } from './actions';
import { callerFromAuth } from './controller';
import { TasksError } from './errors';
import { LIMITS, PRIORITIES } from './model';
import type { TasksCaller } from './service';

// The server's MCP tool shapes, repeated here so the plugin does not depend on the server package
type PropertySchema = { type: 'string' | 'integer' | 'boolean' | 'array' | 'object'; description?: string; default?: unknown; items?: { type: 'string' }; enum?: string[]; [keyword: string]: unknown };
type ToolResult = { text: string; structured?: Record<string, unknown>; isError: boolean };
type ToolContext = { auth?: { userId?: string; userName?: string; permissions?: string[] } };

export interface TasksMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
    call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): TasksMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const ok = (value: unknown, text?: string): ToolResult => ({ text: text ?? JSON.stringify(value, null, 2), structured: (Array.isArray(value) ? { items: value } : value) as Record<string, unknown>, isError: false });
const paging: Record<string, PropertySchema> = {
    page: { type: 'integer', description: 'Page, from 1', default: 1, minimum: 1 },
    size: { type: 'integer', description: 'Rows per page (1-100)', default: 20, minimum: 1, maximum: 100 },
};
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);

const ref: PropertySchema = { type: 'string', description: 'The task: its ref (RB-42) or id', maxLength: 64 };
const priority: PropertySchema = { type: 'string', enum: [...PRIORITIES], description: 'none, low, medium, high or urgent' };
const dateText = (what: string): PropertySchema => ({ type: 'string', description: `${what}: an ISO date or time (2026-12-30, 2026-12-30T08:15Z), today, tomorrow, a weekday (fri) or +3d`, maxLength: 40 });

/**
 * The tasks tools: the same service as the routes and the `todo` commands, with the same permissions and project roles (the service
 * decides, so a tool never sees a project the caller cannot). The four reads are annotated read-only; the four writes are not, so the
 * server's read-only switch hides and refuses them.
 */
export class TasksMcpToolProvider {
    readonly name = 'tasks';

    constructor(private readonly actions: TasksActions) {}

    getTools(): TasksMcpTool[] {
        const a = this.actions;
        const s = a.service;
        const guarded =
            (fn: (args: Record<string, unknown>, caller: TasksCaller) => Promise<ToolResult>) =>
            async (args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> => {
                try {
                    return await fn(args, callerFromAuth(context.auth));
                } catch (err) {
                    if (err instanceof TasksError) return { text: JSON.stringify(err.toBody()), structured: err.toBody(), isError: true };
                    if (err instanceof PagingError) {
                        const body = { error: 'invalid_field', message: err.message, field: err.field };
                        return { text: JSON.stringify(body), structured: body, isError: true };
                    }
                    return { text: err instanceof Error ? err.message : String(err), isError: true };
                }
            };
        const pageOf = (args: Record<string, unknown>) => ({ ...(args.page !== undefined ? { page: args.page } : {}), ...(args.size !== undefined ? { size: args.size } : {}) });
        return [
            {
                name: 'tasks_my_work',
                description: 'My work: what is waiting on the caller, newest and most urgent first: tasks assigned to them, due within 3 days or overdue, unread mentions, tasks they watch, and what other plugins add (flow approvals). Counts per kind in totals',
                inputSchema: schema({ kind: { type: 'string', description: 'assigned, due, mentioned, watching, or a kind another plugin adds' }, ...paging }),
                requiredPermissions: [],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => ok(await s.myWorkList(caller, { kind: str(args.kind), ...pageOf(args) }))),
            },
            {
                name: 'tasks_list',
                description: 'Lists tasks across the projects the caller sees, filtered. Each task has ref, title, status (name and category), priority, assignees, labels, dueAt, version. assignee "me" is the caller',
                inputSchema: schema({
                    project: { type: 'string', description: 'A project key (RB)', maxLength: 10 },
                    status: { type: 'string', description: 'A status name or id' },
                    category: { type: 'string', enum: ['todo', 'active', 'done', 'open'], description: 'open: every status that is not done' },
                    assignee: { type: 'string', description: 'me, a user name or id' },
                    reporter: { type: 'string', description: 'me, a user name or id' },
                    label: { type: 'string', description: 'A label name or id' },
                    priority,
                    due: { type: 'string', enum: ['overdue', 'today', 'week', 'none'] },
                    parent: { type: 'string', description: 'A parent task, or none for top-level tasks' },
                    q: { type: 'string', description: 'Text in the title or description, or a ref', maxLength: 200 },
                    sort: { type: 'string', description: 'created, updated, due, priority, title or number; a leading - is descending (default -updated)' },
                    ...paging,
                }),
                requiredPermissions: [],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const q: Record<string, unknown> = {};
                    for (const key of ['project', 'status', 'category', 'assignee', 'reporter', 'label', 'priority', 'due', 'parent', 'q', 'sort', 'page', 'size']) if (args[key] !== undefined && args[key] !== null) q[key] = key === 'project' ? normalizeKey(String(args[key])) : key === 'assignee' || key === 'reporter' ? personName(String(args[key])) : args[key];
                    return ok(await s.listTasks(caller, q));
                }),
            },
            {
                name: 'tasks_get',
                description: 'One task with its description, subtask count, watching flag and its first 20 comments',
                inputSchema: schema({ ref }, ['ref']),
                requiredPermissions: [],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const task = await a.get(caller, String(args.ref ?? ''));
                    return ok({ ...task, comments: await s.listComments(caller, task.ref, { size: 20 }) });
                }),
            },
            {
                name: 'tasks_create',
                description: 'Creates a task in a project (needs the project role member). People are user names (@ is dropped), labels and the status are names of the project',
                inputSchema: schema(
                    {
                        project: { type: 'string', description: 'The project key (RB)', maxLength: 10 },
                        title: { type: 'string', description: 'The title', minLength: 1, maxLength: LIMITS.title },
                        description: { type: 'string', description: 'The description (markdown); a @name in it mentions that person', maxLength: LIMITS.description },
                        status: { type: 'string', description: 'A status of the project (default: its first todo status)' },
                        priority,
                        assignees: { type: 'array', items: { type: 'string' }, description: 'User names', maxItems: LIMITS.assigneesPerTask },
                        labels: { type: 'array', items: { type: 'string' }, description: 'Label names of the project', maxItems: LIMITS.labelsPerTask },
                        dueAt: dateText('The due date'),
                        startAt: dateText('The start date'),
                        parent: { type: 'string', description: 'The parent task (a subtask is one level deep)' },
                    },
                    ['project', 'title'],
                ),
                requiredPermissions: [],
                annotations: { readOnlyHint: false, destructiveHint: false },
                call: guarded(async (args, caller) =>
                    ok(await a.create(caller, { project: str(args.project), title: String(args.title ?? ''), description: typeof args.description === 'string' ? args.description : undefined, status: str(args.status), priority: str(args.priority), assignees: list(args.assignees), labels: list(args.labels), due: str(args.dueAt), start: str(args.startAt), parent: str(args.parent) })),
                ),
            },
            {
                name: 'tasks_update',
                description: 'Changes fields of a task (needs the project role member). Only the fields given change. add/remove lists change the assignees or labels relatively, assignees replaces them. A status change is a move. expectedVersion (the version you read) makes it fail with a conflict when someone changed the task meanwhile',
                inputSchema: schema(
                    {
                        ref,
                        title: { type: 'string', minLength: 1, maxLength: LIMITS.title },
                        description: { type: 'string', maxLength: LIMITS.description },
                        status: { type: 'string', description: 'A status of the project (name or id)' },
                        priority,
                        dueAt: dateText('The due date, or none to clear it'),
                        assignees: { type: 'array', items: { type: 'string' }, description: 'Replace the assignees (user names)', maxItems: LIMITS.assigneesPerTask },
                        addAssignees: { type: 'array', items: { type: 'string' }, maxItems: LIMITS.assigneesPerTask },
                        removeAssignees: { type: 'array', items: { type: 'string' }, maxItems: LIMITS.assigneesPerTask },
                        addLabels: { type: 'array', items: { type: 'string' }, maxItems: LIMITS.labelsPerTask },
                        removeLabels: { type: 'array', items: { type: 'string' }, maxItems: LIMITS.labelsPerTask },
                        expectedVersion: { type: 'integer', description: 'The version of the task you read', minimum: 1 },
                    },
                    ['ref'],
                ),
                requiredPermissions: [],
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                call: guarded(async (args, caller) => {
                    if (typeof args.expectedVersion === 'number') {
                        // The caller holds a version: the same optimistic write as `PUT /tasks/{ref}`
                        const r = normalizeRef(String(args.ref));
                        const body: Record<string, unknown> = { expectedVersion: args.expectedVersion };
                        for (const key of ['title', 'description', 'priority', 'assignees', 'addAssignees', 'removeAssignees', 'addLabels', 'removeLabels']) if (args[key] !== undefined && args[key] !== null) body[key] = args[key];
                        if (str(args.dueAt)) body.dueAt = a.due(String(args.dueAt), 'dueAt');
                        if (str(args.status)) {
                            const found = (await s.listStatuses(caller, (await a.get(caller, r)).projectKey)).items.find((x) => x.id === args.status || x.name.toLowerCase() === String(args.status).toLowerCase());
                            if (!found) throw TasksError.invalidField('status', `${String(args.status)} is not a status of the project`);
                            body.statusId = found.id;
                        }
                        return ok(await s.updateTask(caller, r, body));
                    }
                    return ok(
                        await a.edit(caller, String(args.ref ?? ''), {
                            title: str(args.title),
                            description: typeof args.description === 'string' ? args.description : undefined,
                            status: str(args.status),
                            priority: str(args.priority),
                            due: str(args.dueAt),
                            assignees: list(args.assignees),
                            addAssignees: list(args.addAssignees),
                            removeAssignees: list(args.removeAssignees),
                            addLabels: list(args.addLabels),
                            removeLabels: list(args.removeLabels),
                        }),
                    );
                }),
            },
            {
                name: 'tasks_move',
                description: 'Moves a task to a status of its project (needs the project role member), to the end of that column, or between two tasks with before/after',
                inputSchema: schema({ ref, status: { type: 'string', description: 'The status: a name of the project (In progress) or an id' }, before: { type: 'string', description: 'Put it before this task of the status' }, after: { type: 'string', description: 'Put it after this task of the status' } }, ['ref', 'status']),
                requiredPermissions: [],
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                call: guarded(async (args, caller) => {
                    if (!args.before && !args.after) return ok(await a.move(caller, String(args.ref ?? ''), String(args.status ?? '')));
                    const r = normalizeRef(String(args.ref));
                    const found = (await s.listStatuses(caller, (await a.get(caller, r)).projectKey)).items.find((x) => x.id === args.status || x.name.toLowerCase() === String(args.status).toLowerCase());
                    if (!found) throw TasksError.invalidField('status', `${String(args.status)} is not a status of the project`);
                    return ok(await s.moveTask(caller, r, { statusId: found.id, ...(args.before ? { before: normalizeRef(String(args.before)) } : {}), ...(args.after ? { after: normalizeRef(String(args.after)) } : {}) }));
                }),
            },
            {
                name: 'tasks_comment',
                description: 'Adds a comment to a task (needs the project role member); a @name in it mentions that person and notifies them',
                inputSchema: schema({ ref, body: { type: 'string', description: 'The comment (markdown)', minLength: 1, maxLength: LIMITS.comment } }, ['ref', 'body']),
                requiredPermissions: [],
                annotations: { readOnlyHint: false, destructiveHint: false },
                call: guarded(async (args, caller) => ok(await a.comment(caller, String(args.ref ?? ''), String(args.body ?? '')))),
            },
            {
                name: 'tasks_projects',
                description: 'The projects the caller sees: key, name, their role, open and all task counts, and the statuses and labels of each (use them for status and label names)',
                inputSchema: schema({ archived: { type: 'boolean', description: 'Include archived projects' }, q: { type: 'string', maxLength: 200 }, ...paging }),
                requiredPermissions: [],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const page = await s.listProjects(caller, { ...(args.archived === true ? { archived: 'all' } : {}), ...(str(args.q) ? { q: args.q } : {}), size: 20, ...pageOf(args) });
                    // The workflow of each project, for the names a write takes
                    const items = await Promise.all(page.items.map(async (p) => ({ ...p, statuses: (await s.listStatuses(caller, p.key)).items.map((x) => ({ name: x.name, category: x.category })), labels: (await s.listLabels(caller, p.key)).items.map((l) => l.name) })));
                    return ok({ total: page.total, items });
                }),
            },
        ];
    }
}
