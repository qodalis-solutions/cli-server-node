import { TasksError } from './errors';
import { PRIORITIES, parseTaskRef, roleAtLeast, type Priority, type StatusCategory } from './model';
import type { TasksCaller, TasksService } from './service';
import { parseDueText, serverTimeZone } from './when';

/**
 * The verbs of the `todo` commands and the MCP tools: one place that turns what a person types (a ref in lower case, `@ann`, a status or a label
 * by name, `tomorrow`) into what the service takes, then calls the SAME service methods the routes call. There is no permission or
 * visibility check here: the service makes every one of them, so a command, a tool and a route can never differ.
 */

// ------------------------------------------------------------------------------------------------------------ pure helpers

/** `rb-42` as `RB-42`; an id and anything else are left as they are (the service answers 404 for what is not a task). */
export function normalizeRef(text: string): string {
    const t = String(text ?? '').trim();
    return /^[A-Za-z][A-Za-z0-9]{1,9}-\d+$/.test(t) ? t.toUpperCase() : t;
}

/** A project key as typed (`rb`). */
export const normalizeKey = (text: string): string => String(text ?? '').trim().toUpperCase();

/** A person as typed: `@ann` and `ann` are `ann`. */
export const personName = (text: string): string => String(text ?? '').trim().replace(/^@/, '');

/** A name compared loosely: case, and spaces, `-` and `_` count alike (`in-progress` is `In progress`). */
export const looseName = (text: string): string => String(text ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');

export interface StatusLike {
    id: string;
    name: string;
    category: StatusCategory;
    position?: number;
}

const byPosition = <T extends { position?: number }>(list: readonly T[]): T[] => [...list].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

/** A status by id or by name (loosely). */
export function pickStatus<T extends StatusLike>(statuses: readonly T[], text: string): T | undefined {
    const t = String(text ?? '').trim();
    return statuses.find((s) => s.id === t) ?? byPosition(statuses).find((s) => looseName(s.name) === looseName(t));
}

/** The first status of a category, in the order of the workflow. */
export function firstOfCategory<T extends StatusLike>(statuses: readonly T[], category: StatusCategory): T | undefined {
    return byPosition(statuses).find((s) => s.category === category);
}

/** Where `todo toggle` sends a task: a done task goes back to the first `todo` status, any other one to the first `done` status. */
export function toggleTarget<T extends StatusLike>(statuses: readonly T[], current: StatusCategory): T | undefined {
    return firstOfCategory(statuses, current === 'done' ? 'todo' : 'done');
}

export interface ListOptions {
    project?: string;
    status?: string;
    label?: string;
    assignee?: string;
    priority?: string;
    q?: string;
    sort?: string;
    /** Every task of the projects the caller sees (not only theirs, not only open ones). */
    all?: boolean;
    pending?: boolean;
    completed?: boolean;
    overdue?: boolean;
    page?: number | string;
    size?: number | string;
}

/**
 * The query of `todo ls`, for `GET /tasks`: my open tasks by default (`assignee=me`, `category=open`), by due date, soonest first.
 * `--all` drops "mine" and "open"; `--assignee` names someone else (or `me`); `--pending` is `category=open`, `--completed` `category=done`
 * (they exclude each other); `--status` names one status, so the default "open" is not added; `--overdue` is `due=overdue`.
 */
export function listQueryOf(o: ListOptions): Record<string, string> {
    if (o.pending && o.completed) throw TasksError.invalidRequest('--pending and --completed exclude each other');
    const q: Record<string, string> = {};
    if (o.project) q.project = normalizeKey(o.project);
    if (o.status) q.status = o.status;
    if (o.label) q.label = o.label;
    if (o.priority) q.priority = o.priority;
    if (o.q) q.q = o.q;
    if (o.assignee) q.assignee = personName(o.assignee);
    else if (!o.all) q.assignee = 'me';
    if (o.completed) q.category = 'done';
    else if (o.pending || (!o.all && !o.status)) q.category = 'open';
    if (o.overdue) q.due = 'overdue';
    q.sort = o.sort || 'due';
    if (o.page !== undefined && o.page !== '') q.page = String(o.page);
    if (o.size !== undefined && o.size !== '') q.size = String(o.size);
    return q;
}

// ------------------------------------------------------------------------------------------------------------ the verbs

export interface CreateInput {
    project?: string;
    title: string;
    description?: string;
    status?: string;
    priority?: string;
    assignees?: string[];
    labels?: string[];
    /** The text as typed; the service resolves it (words, ISO). */
    due?: string;
    start?: string;
    parent?: string;
}

export interface EditInput {
    title?: string;
    description?: string;
    /** The text as typed (the service resolves it), or `null` to clear it. */
    due?: string | null;
    priority?: string;
    status?: string;
    addAssignees?: string[];
    removeAssignees?: string[];
    addLabels?: string[];
    removeLabels?: string[];
    /** Replace the assignees with these. */
    assignees?: string[];
}

export class TasksActions {
    constructor(
        readonly service: TasksService,
        private readonly clock: () => Date = () => new Date(),
        private readonly timeZone: () => string = serverTimeZone,
    ) {}

    /** A start text as the API's `startAt`: a date or time, or `null` (cleared). Words are counted here; the due date's are resolved by the service. */
    start(text: string): string | null {
        const parsed = parseDueText(text, this.clock(), { timeZone: this.timeZone(), allowClear: true });
        if (!parsed.ok) throw TasksError.invalidField('start', parsed.message);
        return parsed.value;
    }

    priority(text: string): Priority {
        const t = String(text ?? '').trim().toLowerCase();
        const alias: Record<string, Priority> = { med: 'medium', normal: 'medium', crit: 'urgent', critical: 'urgent', p1: 'urgent', p2: 'high', p3: 'medium', p4: 'low', '0': 'none', '1': 'low', '2': 'medium', '3': 'high', '4': 'urgent' };
        const p = (PRIORITIES as readonly string[]).includes(t) ? (t as Priority) : alias[t];
        if (!p) throw TasksError.invalidField('priority', `priority must be one of ${PRIORITIES.join(', ')}`);
        return p;
    }

    /** The key of the project a ref belongs to: from `RB-42`, else (an id) from the task. */
    private async projectKeyOf(caller: TasksCaller, ref: string): Promise<string> {
        const parsed = parseTaskRef(ref);
        if (parsed?.kind === 'ref') return parsed.key;
        return (await this.service.getTask(caller, ref)).projectKey;
    }

    /** A status of a project by id or by name (ignoring case, spaces, dashes and underscores): the one matcher of every command and tool. */
    async statusOf(caller: TasksCaller, projectKey: string, text: string): Promise<StatusLike & { id: string }> {
        const statuses = (await this.service.listStatuses(caller, projectKey)).items;
        const found = pickStatus(statuses, text);
        if (!found) throw TasksError.invalidField('status', `${text} is not a status of ${projectKey} (${statuses.map((s) => s.name).join(', ')})`);
        return found;
    }

    private async labelIds(caller: TasksCaller, projectKey: string, names: readonly string[]): Promise<string[]> {
        if (!names.length) return [];
        const labels = (await this.service.listLabels(caller, projectKey)).items;
        return names.map((n) => labels.find((l) => l.id === n || looseName(l.name) === looseName(n))?.id ?? n);
    }

    /** The project key of a ref or an id, for a tool that names the project of a task. */
    projectOf(caller: TasksCaller, ref: string): Promise<string> {
        return this.projectKeyOf(caller, normalizeRef(ref));
    }

    /** Without `-p`: the caller's only active project they can write to (role member or admin); with several or none, a clear message. */
    async defaultProject(caller: TasksCaller): Promise<string> {
        const projects: Array<{ key: string }> = [];
        for (let page = 1; page <= 10; page++) {
            const found = await this.service.listProjects(caller, { page, size: 100 });
            projects.push(...found.items.filter((p) => !p.archived && roleAtLeast(p.role, 'member')));
            if (page * 100 >= found.total) break;
        }
        if (projects.length === 1) return projects[0].key;
        throw TasksError.invalidRequest(projects.length ? `name the project with -p KEY (${projects.map((p) => p.key).join(', ')})` : 'there is no project to add the task to: create one first');
    }

    async list(caller: TasksCaller, options: ListOptions) {
        return this.service.listTasks(caller, listQueryOf(options));
    }

    async get(caller: TasksCaller, ref: string) {
        return this.service.getTask(caller, normalizeRef(ref));
    }

    async create(caller: TasksCaller, input: CreateInput) {
        const project = input.project ? normalizeKey(input.project) : await this.defaultProject(caller);
        const body: Record<string, unknown> = { project, title: input.title };
        if (input.description !== undefined) body.description = input.description;
        if (input.priority) body.priority = this.priority(input.priority);
        if (input.assignees?.length) body.assignees = input.assignees.map(personName);
        if (input.labels?.length) body.labels = await this.labelIds(caller, project, input.labels);
        if (input.status) body.statusId = (await this.statusOf(caller, project, input.status)).id;
        if (input.due) body.dueAt = input.due;
        if (input.start) body.startAt = this.start(input.start);
        if (input.parent) body.parentId = normalizeRef(input.parent);
        return this.service.createTask(caller, body);
    }

    async edit(caller: TasksCaller, ref: string, input: EditInput) {
        const r = normalizeRef(ref);
        const body: Record<string, unknown> = {};
        if (input.title !== undefined) body.title = input.title;
        if (input.description !== undefined) body.description = input.description;
        if (input.priority) body.priority = this.priority(input.priority);
        if (input.due !== undefined) body.dueAt = input.due;
        if (input.assignees) body.assignees = input.assignees.map(personName);
        if (input.addAssignees?.length) body.addAssignees = input.addAssignees.map(personName);
        if (input.removeAssignees?.length) body.removeAssignees = input.removeAssignees.map(personName);
        if (input.addLabels?.length || input.removeLabels?.length) {
            const key = await this.projectKeyOf(caller, r);
            if (input.addLabels?.length) body.addLabels = await this.labelIds(caller, key, input.addLabels);
            if (input.removeLabels?.length) body.removeLabels = await this.labelIds(caller, key, input.removeLabels);
        }
        if (input.status) body.statusId = (await this.statusOf(caller, await this.projectKeyOf(caller, r), input.status)).id;
        if (!Object.keys(body).length) throw TasksError.invalidRequest('nothing to change: give a title, --due, --priority, -l or -a');
        return this.service.updateTaskLatest(caller, r, body);
    }

    /** Moves a task to a status of its project (by name or id), to the end of its column. */
    async move(caller: TasksCaller, ref: string, status: string) {
        const r = normalizeRef(ref);
        const target = await this.statusOf(caller, await this.projectKeyOf(caller, r), status);
        return this.service.moveTask(caller, r, { statusId: target.id });
    }

    /** Done: the first `done` status of the project. */
    async done(caller: TasksCaller, ref: string) {
        const r = normalizeRef(ref);
        const statuses = (await this.service.listStatuses(caller, await this.projectKeyOf(caller, r))).items;
        const target = firstOfCategory(statuses, 'done');
        if (!target) throw TasksError.invalidField('status', 'the project has no done status');
        return this.service.moveTask(caller, r, { statusId: target.id });
    }

    /** Done, or back to the first `todo` status when it already is done. */
    async toggle(caller: TasksCaller, ref: string) {
        const r = normalizeRef(ref);
        const task = await this.service.getTask(caller, r);
        const statuses = (await this.service.listStatuses(caller, task.projectKey)).items;
        const target = toggleTarget(statuses, task.status.category);
        if (!target) throw TasksError.invalidField('status', 'the project has no status to toggle to');
        return this.service.moveTask(caller, r, { statusId: target.id });
    }

    /** Adds people as assignees (`only`: they become the only ones). */
    async assign(caller: TasksCaller, ref: string, people: string[], only = false) {
        const names = people.map(personName).filter(Boolean);
        if (!names.length) throw TasksError.invalidRequest('name who: todo assign <ref> @user');
        return this.service.updateTaskLatest(caller, normalizeRef(ref), only ? { assignees: names } : { addAssignees: names });
    }

    async comment(caller: TasksCaller, ref: string, text: string) {
        return this.service.addComment(caller, normalizeRef(ref), { body: text });
    }

    async remove(caller: TasksCaller, ref: string) {
        await this.service.deleteTaskLatest(caller, normalizeRef(ref));
    }

    async projects(caller: TasksCaller, options: { archived?: boolean; page?: number | string; size?: number | string } = {}) {
        return this.service.listProjects(caller, { ...(options.archived ? { archived: 'all' } : {}), ...(options.page !== undefined ? { page: options.page } : {}), size: options.size ?? 100 });
    }

    /** The project of a board: the given key, or the caller's only active project. */
    async board(caller: TasksCaller, key?: string) {
        return this.service.board(caller, key ? normalizeKey(key) : await this.defaultProject(caller));
    }
}
