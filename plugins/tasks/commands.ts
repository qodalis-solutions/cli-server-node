import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    PagingError,
    col,
    getQdCaller,
    getPositionals,
    type CliOutputTone,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { TasksActions, normalizeRef, type ListOptions } from './actions';
import { callerFromAuth } from './controller';
import { TasksError } from './errors';
import { parseLine, signed, splitList, wordsAfter, type LineSpec, type ParsedLine } from './line';
import type { TasksCaller, TasksService, TaskView } from './service';

/** The caller of the terminal command being run: the signed-in user, or (a server without sign-in) the system. */
export function terminalCaller(): TasksCaller {
    return callerFromAuth(getQdCaller());
}

const errorText = (err: unknown): string => {
    if (err instanceof TasksError) return `${err.message}${err.field ? ` (${err.field})` : ''}`;
    if (err instanceof PagingError) return `${err.message} (${err.field})`;
    return err instanceof Error ? err.message : String(err);
};

function fail(out: ICliOutput, err: unknown): number {
    out.error(`Error: ${errorText(err)}`);
    return 1;
}

const PRIORITY_TONES: Record<string, CliOutputTone> = { urgent: 'error', high: 'warning', medium: 'info', low: 'muted', none: 'muted' };

const json = (out: ICliOutput, value: unknown) => out.text(JSON.stringify(value, null, 2));

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const yesParam = new CliCommandParameterDescriptor('yes', 'Confirm the action', false, 'boolean');
const param = (name: string, description: string, aliases?: string[], type = 'string') => new CliCommandParameterDescriptor(name, description, false, type, aliases);
const flagParam = (name: string, description: string, aliases?: string[]) => param(name, description, aliases, 'boolean');
const pageParams = () => [param('page', 'Page, from 1', undefined, 'number'), param('size', 'Rows per page (1-100)', undefined, 'number')];

/** The short forms the commands know: `-p KEY`, `-a @user`, `-l label`, `-d date`. */
/** The command line's words for no date: the API takes `null` for it. */
const isClearWord = (text: string): boolean => ['none', 'clear', '-'].includes(text.trim().toLowerCase());

const SHORT = { p: 'project', a: 'assignee', l: 'label', d: 'due' } as const;

const LIST_SPEC: LineSpec = {
    values: ['project', 'status', 'assignee', 'label', 'priority', 'q', 'sort', 'page', 'size'],
    lists: [],
    bools: ['all', 'pending', 'completed', 'overdue', 'json'],
    short: SHORT,
};
const ADD_SPEC: LineSpec = { values: ['project', 'due', 'start', 'priority', 'status', 'description', 'parent'], lists: ['assignee', 'label'], bools: ['json'], short: SHORT };
const EDIT_SPEC: LineSpec = { values: ['due', 'start', 'priority', 'status', 'description'], lists: ['assignee', 'label'], bools: ['json'], short: SHORT };
const REF_SPEC: LineSpec = { values: [], lists: [], bools: ['json', 'yes'], short: {} };
const ASSIGN_SPEC: LineSpec = { values: [], lists: [], bools: ['json', 'only'], short: {} };
const BOARD_SPEC: LineSpec = { values: ['project'], lists: [], bools: ['json'], short: SHORT };
const PROJECTS_SPEC: LineSpec = { values: ['page', 'size'], lists: [], bools: ['json', 'archived'], short: {} };

const truthy = (v: unknown): boolean => v === true || v === 'true';

/**
 * What the line says: parsed from the raw line (repeated and signed values survive), and for a caller that sent only structured `args`
 * and `positionals` (a script, another plugin), read from those.
 */
function read(command: CliProcessCommand, names: readonly string[], spec: LineSpec): ParsedLine {
    const words = wordsAfter(command.rawCommand, names);
    if (words.length || (!Object.keys(command.args ?? {}).length && !command.positionals?.length)) return parseLine(words, spec);
    const parsed: ParsedLine = { positionals: getPositionals(command), values: {}, lists: {}, bools: new Set(), unknown: [] };
    for (const [key, raw] of Object.entries(command.args ?? {})) {
        const name = spec.short[key] ?? key;
        if (spec.bools.includes(name)) {
            if (truthy(raw)) parsed.bools.add(name);
        } else if (spec.lists.includes(name)) {
            parsed.lists[name] = (Array.isArray(raw) ? raw : [raw]).map(String);
        } else if (spec.values.includes(name)) {
            if (raw !== true && raw !== false && raw !== undefined) parsed.values[name] = String(raw);
        } else {
            parsed.unknown.push(`--${key}`);
        }
    }
    return parsed;
}

abstract class TodoProcessor extends CliCommandProcessor {
    acceptsValue = true;
    protected abstract readonly spec: LineSpec;
    /** The sub-command and its names, to find the words after it in the raw line. */
    protected get names(): string[] {
        return [this.command, ...(this.aliases ?? [])];
    }
    constructor(protected readonly actions: TasksActions) {
        super();
    }
    protected get service(): TasksService {
        return this.actions.service;
    }
    protected parsed(command: CliProcessCommand): ParsedLine {
        const line = read(command, this.names, this.spec);
        // An option the command does not know is a mistake (`--asignee`), never ignored: it would list or change something else than was asked
        if (line.unknown.length) throw TasksError.invalidRequest(`unknown option ${[...new Set(line.unknown)].join(', ')}`);
        return line;
    }
    /** Runs the work; an error is written and ends the command with 1. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            return await this.run(this.parsed(command), out, terminalCaller());
        } catch (err) {
            return fail(out, err);
        }
    }
    protected abstract run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number>;
    protected ref(line: ParsedLine, usage: string): string {
        const ref = line.positionals[0];
        if (!ref) throw TasksError.invalidRequest(`name the task: ${usage}`);
        return ref;
    }
}

const people = (list: Array<{ name: string }>): string => list.map((p) => p.name).join(', ');
const sortedPeople = (list: Array<{ name: string }>): string => [...list].map((p) => p.name).sort((a, b) => a.localeCompare(b)).join(', ');

function taskRow(t: TaskView): unknown[] {
    return [t.ref, t.title, t.status.name, t.priority, people(t.assignees), t.labels.map((l) => l.name), t.dueAt];
}
const TASK_COLUMNS = () => [col.code('Ref'), col.text('Title'), col.text('Status'), col.status('Priority', PRIORITY_TONES), col.text('Assignees'), col.tags('Labels'), col.datetime('Due')];

class LsProcessor extends TodoProcessor {
    command = 'ls';
    readOnly = true;
    aliases = ['list'];
    description = 'My open tasks (--all: every task of the projects you see); filters: --project KEY, --status, --label, --assignee @user, --pending, --completed, --overdue';
    protected spec = LIST_SPEC;
    parameters = [
        param('project', 'Only this project (its key)', ['p']),
        param('status', 'Only this status (a name)'),
        param('label', 'Only tasks with this label', ['l']),
        param('assignee', 'Assigned to @user (or me); default: me', ['a']),
        param('priority', 'none, low, medium, high or urgent'),
        param('q', 'Text in the title or description, or a ref'),
        param('sort', 'created, updated, due, priority, title or number, with a leading - for descending (default: due)'),
        flagParam('all', 'Every task of the projects you see, not only yours and the open ones'),
        flagParam('pending', 'Only tasks that are not done'),
        flagParam('completed', 'Only done tasks'),
        flagParam('overdue', 'Only open tasks past their due date'),
        ...pageParams(),
        jsonParam,
    ];
    examples = [{ command: 'todo ls --project RB --overdue' }, { command: 'todo ls --all --completed' }];

    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const v = line.values;
        const options: ListOptions = {
            project: v.project,
            status: v.status,
            label: v.label,
            assignee: v.assignee,
            priority: v.priority,
            q: v.q || line.positionals.join(' ') || undefined,
            sort: v.sort,
            page: v.page,
            size: v.size,
            all: line.bools.has('all'),
            pending: line.bools.has('pending'),
            completed: line.bools.has('completed'),
            overdue: line.bools.has('overdue'),
        };
        const result = await this.actions.list(caller, options);
        if (line.bools.has('json')) {
            json(out, result);
            return 0;
        }
        if (!result.items.length) {
            out.info('No tasks.');
            return 0;
        }
        const size = Number(v.size) > 0 ? Math.min(Number(v.size), 100) : 20;
        const page = Number(v.page) > 0 ? Number(v.page) : 1;
        out.table(result.items.map(taskRow), TASK_COLUMNS(), { page: { skip: (page - 1) * size, take: size }, total: result.total, rowCommand: result.items.map((t) => `todo show ${t.ref}`) });
        return 0;
    }
}

class AddProcessor extends TodoProcessor {
    command = 'add';
    description = 'Adds a task: todo add "title" [-p KEY] [-a @user] [-l label] [--due tomorrow] [--priority high]';
    protected spec = ADD_SPEC;
    parameters = [
        param('project', 'The project key (default: your only project)', ['p']),
        param('assignee', 'Assign to @user (repeat or separate with commas)', ['a']),
        param('label', 'A label of the project (repeat or separate with commas)', ['l']),
        param('due', 'ISO date or time, today, tomorrow, a weekday (fri) or +3d', ['d']),
        param('start', 'Start date or time (as --due)'),
        param('priority', 'none, low, medium, high or urgent'),
        param('status', 'A status of the project (default: the first todo status)'),
        param('description', 'The description (markdown)'),
        param('parent', 'The parent task (a subtask is one level deep)'),
        jsonParam,
    ];
    examples = [{ command: 'todo add "Fix the login" -p RB -a @ann -l bug --due fri --priority high' }];

    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const title = line.positionals.join(' ').trim();
        if (!title) throw TasksError.invalidRequest('give a title: todo add "title"');
        const v = line.values;
        const task = await this.actions.create(caller, {
            project: v.project,
            title,
            description: v.description,
            status: v.status,
            priority: v.priority,
            assignees: splitList(line.lists.assignee),
            labels: splitList(line.lists.label),
            due: v.due !== undefined && isClearWord(v.due) ? undefined : v.due,
            start: v.start !== undefined && isClearWord(v.start) ? undefined : v.start,
            parent: v.parent,
        });
        if (line.bools.has('json')) json(out, task);
        else out.success(`Created ${task.ref}: ${task.title}${task.dueAt ? ` (due ${task.dueAt.slice(0, 10)})` : ''}`);
        return 0;
    }
}

class EditProcessor extends TodoProcessor {
    command = 'edit';
    description = 'Changes a task: todo edit <ref> ["new title"] [--due fri|none] [--priority high] [-l +label -label] [-a +@user -@user]';
    protected spec = EDIT_SPEC;
    parameters = [
        param('due', 'ISO date or time, today, tomorrow, a weekday, +3d, or none to clear', ['d']),
        param('start', 'Start date or time (as --due), or none to clear'),
        param('priority', 'none, low, medium, high or urgent'),
        param('label', 'Labels to add (+name or name) or remove (-name)', ['l']),
        param('assignee', 'People to add (+@user or @user) or remove (-@user)', ['a']),
        param('status', 'Move to a status of the project'),
        param('description', 'Replace the description'),
        jsonParam,
    ];
    examples = [{ command: 'todo edit RB-12 "Better title" --due +3d -l +ui -bug -a +@ann' }];

    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const ref = this.ref(line, 'todo edit <ref> ["new title"]');
        const title = line.positionals.slice(1).join(' ').trim();
        const labels = signed(line.lists.label);
        const assignees = signed(line.lists.assignee, true);
        const v = line.values;
        const task = await this.actions.edit(caller, ref, {
            title: title || undefined,
            description: v.description,
            due: v.due === undefined ? undefined : isClearWord(v.due) ? null : v.due,
            start: v.start === undefined ? undefined : isClearWord(v.start) ? null : v.start,
            priority: v.priority,
            status: v.status,
            addLabels: labels.add,
            removeLabels: labels.remove,
            addAssignees: assignees.add,
            removeAssignees: assignees.remove,
        });
        if (line.bools.has('json')) json(out, task);
        else out.success(`Updated ${task.ref}: ${task.title}`);
        return 0;
    }
}

class DoneProcessor extends TodoProcessor {
    command = 'done';
    description = "Marks a task done: moves it to the project's first done status";
    protected spec = REF_SPEC;
    parameters = [jsonParam];
    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const task = await this.actions.done(caller, this.ref(line, 'todo done <ref>'));
        if (line.bools.has('json')) json(out, task);
        else out.success(`${task.ref} is done (${task.status.name})`);
        return 0;
    }
}

class ToggleProcessor extends TodoProcessor {
    command = 'toggle';
    description = "Done to the project's first todo status, anything else to done";
    protected spec = REF_SPEC;
    parameters = [jsonParam];
    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const task = await this.actions.toggle(caller, this.ref(line, 'todo toggle <ref>'));
        if (line.bools.has('json')) json(out, task);
        else out.success(`${task.ref} is now ${task.status.name}`);
        return 0;
    }
}

class RmProcessor extends TodoProcessor {
    command = 'rm';
    destructive = true;
    aliases = ['delete', 'remove'];
    description = 'Deletes a task (kept 30 days, then removed); needs --yes and the project role admin';
    protected spec = REF_SPEC;
    parameters = [yesParam, jsonParam];
    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const ref = this.ref(line, 'todo rm <ref> --yes');
        if (!line.bools.has('yes')) throw TasksError.invalidRequest(`this deletes ${ref}: add --yes to confirm`);
        await this.actions.remove(caller, ref);
        if (line.bools.has('json')) json(out, { deleted: normalizeRef(ref) });
        else out.success(`${ref} is deleted.`);
        return 0;
    }
}

class ShowProcessor extends TodoProcessor {
    command = 'show';
    readOnly = true;
    aliases = ['get'];
    description = 'One task: its fields, description and comments';
    protected spec = REF_SPEC;
    parameters = [jsonParam];
    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const ref = this.ref(line, 'todo show <ref>');
        const task = await this.actions.get(caller, ref);
        const comments = await this.service.listComments(caller, task.ref, { size: 20 });
        if (line.bools.has('json')) {
            json(out, { ...task, comments });
            return 0;
        }
        out.heading(`${task.ref}  ${task.title}`, { icon: 'file' });
        out.keyValue([
            { key: 'Project', value: task.projectKey },
            { key: 'Status', value: task.status.name },
            { key: 'Priority', value: task.priority },
            { key: 'Assignees', value: people(task.assignees) },
            { key: 'Reporter', value: task.reporter?.name ?? '' },
            { key: 'Labels', value: task.labels.map((l) => l.name).join(', ') },
            { key: 'Due', value: task.dueAt ? { value: task.dueAt, type: 'datetime' } : '' },
            { key: 'Parent', value: task.parentRef ?? '' },
            { key: 'Subtasks', value: String(task.subtaskCount) },
            { key: 'Watching', value: task.watching ? 'yes' : 'no' },
            { key: 'Created', value: { value: task.createdAt, type: 'datetime' } },
            { key: 'Updated', value: { value: task.updatedAt, type: 'datetime' } },
        ]);
        if (task.description) out.text(task.description);
        if (comments.items.length) {
            out.table(
                comments.items.map((c) => [c.author.name, c.createdAt, c.body ?? '(deleted)']),
                [col.text('Author'), col.datetime('When'), col.text('Comment')],
            );
        }
        return 0;
    }
}

class MoveProcessor extends TodoProcessor {
    command = 'move';
    description = 'Moves a task to a status of its project: todo move <ref> <status>';
    protected spec = REF_SPEC;
    parameters = [jsonParam];
    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const ref = this.ref(line, 'todo move <ref> <status>');
        const status = line.positionals.slice(1).join(' ').trim();
        if (!status) throw TasksError.invalidRequest('name the status: todo move <ref> <status>');
        const task = await this.actions.move(caller, ref, status);
        if (line.bools.has('json')) json(out, task);
        else out.success(`${task.ref} moved to ${task.status.name}`);
        return 0;
    }
}

class AssignProcessor extends TodoProcessor {
    command = 'assign';
    description = 'Adds people to a task: todo assign <ref> @user [@user ...] (--only: they become the only assignees)';
    protected spec = ASSIGN_SPEC;
    parameters = [flagParam('only', 'Replace the assignees with these people'), jsonParam];
    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const ref = this.ref(line, 'todo assign <ref> @user');
        const task = await this.actions.assign(caller, ref, line.positionals.slice(1).flatMap((p) => p.split(',')), line.bools.has('only'));
        if (line.bools.has('json')) json(out, task);
        else out.success(`${task.ref} is assigned to ${sortedPeople(task.assignees) || 'nobody'}`);
        return 0;
    }
}

class CommentProcessor extends TodoProcessor {
    command = 'comment';
    description = 'Adds a comment (a @name in it mentions that person): todo comment <ref> "text"';
    protected spec = REF_SPEC;
    parameters = [jsonParam];
    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const ref = this.ref(line, 'todo comment <ref> "text"');
        const text = line.positionals.slice(1).join(' ').trim();
        if (!text) throw TasksError.invalidRequest('give the comment: todo comment <ref> "text"');
        const comment = await this.actions.comment(caller, ref, text);
        if (line.bools.has('json')) json(out, comment);
        else out.success(`Commented on ${ref}`);
        return 0;
    }
}

class BoardProcessor extends TodoProcessor {
    command = 'board';
    readOnly = true;
    description = 'The board of a project, a table per status (the first 50 tasks of each): todo board [KEY]';
    protected spec = BOARD_SPEC;
    parameters = [param('project', 'The project key (default: your only project)', ['p']), jsonParam];
    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const board = await this.actions.board(caller, line.positionals[0] ?? line.values.project);
        if (line.bools.has('json')) {
            json(out, board);
            return 0;
        }
        out.heading(`${board.project.key}  ${board.project.name}`, { icon: 'file' });
        for (const status of board.statuses) {
            out.heading(`${status.name} (${status.total})`, { level: 2 });
            if (!status.items.length) {
                out.info('Nothing here.');
                continue;
            }
            out.table(
                status.items.map((t) => [t.ref, t.title, t.priority, people(t.assignees), t.dueAt]),
                [col.code('Ref'), col.text('Title'), col.status('Priority', PRIORITY_TONES), col.text('Assignees'), col.datetime('Due')],
                { total: status.total, rowCommand: status.items.map((t) => `todo show ${t.ref}`) },
            );
        }
        return 0;
    }
}

class ProjectsProcessor extends TodoProcessor {
    command = 'projects';
    readOnly = true;
    description = 'The projects you see: key, name, your role, open and all tasks';
    protected spec = PROJECTS_SPEC;
    parameters = [flagParam('archived', 'Include archived projects'), ...pageParams(), jsonParam];
    protected async run(line: ParsedLine, out: ICliOutput, caller: TasksCaller): Promise<number> {
        const result = await this.actions.projects(caller, { archived: line.bools.has('archived'), page: line.values.page, size: line.values.size });
        if (line.bools.has('json')) {
            json(out, result);
            return 0;
        }
        if (!result.items.length) {
            out.info('No projects.');
            return 0;
        }
        out.table(
            result.items.map((p) => [p.key, p.name, p.role, p.openCount ?? 0, p.taskCount ?? 0, p.private ? 'private' : 'public', p.archived ? 'archived' : 'active']),
            [col.code('Key'), col.text('Name'), col.text('Role'), col.number('Open'), col.number('Tasks'), col.text('Visibility'), col.status('State', { active: 'success', archived: 'muted' })],
            { total: result.total, rowCommand: result.items.map((p) => `todo board ${p.key}`) },
        );
        return 0;
    }
}

/**
 * `todo`: the verbs of the tasks plugin on the server (`ls`, `add`, `edit`, `done`, `toggle`, `rm`, `show`, `move`, `assign`, `comment`,
 * `board`, `projects`), through the same service the routes use. Every one takes `--json`.
 */
export class CliTasksCommandProcessor extends CliCommandProcessor {
    command = 'todo';
    description = 'Tasks: your open tasks, and add, edit, finish, move and comment on the tasks of the projects you work in';
    module = 'tasks';
    icon = '✅';
    /** The MCP tools `tasks_*` do the same work (and there is no delete among them): the commands are not offered twice. */
    exposeToMcp = false;
    processors: ICliCommandProcessor[];
    private readonly list: LsProcessor;

    constructor(actions: TasksActions) {
        super();
        this.list = new LsProcessor(actions);
        this.processors = [
            this.list,
            new AddProcessor(actions),
            new EditProcessor(actions),
            new DoneProcessor(actions),
            new ToggleProcessor(actions),
            new RmProcessor(actions),
            new ShowProcessor(actions),
            new MoveProcessor(actions),
            new AssignProcessor(actions),
            new CommentProcessor(actions),
            new BoardProcessor(actions),
            new ProjectsProcessor(actions),
        ];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
