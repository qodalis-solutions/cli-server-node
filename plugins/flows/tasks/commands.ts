import { CliCommandParameterDescriptor, CliCommandProcessor, QdPaging, col, getQdCaller, getPositionals, type CliProcessCommand, type ICliCommandProcessor, type ICliOutput } from '@qodalis/server-abstractions';
import { callerFromAuth } from '../controller';
import { FlowsError } from '../errors';
import type { FlowTasksService } from './service';
import { TASKS_PERMISSION } from './service';

const caller = () => callerFromAuth(getQdCaller());
const fail = (out: ICliOutput, err: unknown): number => {
    out.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
};
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const arg = (command: CliProcessCommand, name: string): string | undefined => {
    const v = command.args?.[name];
    return v === undefined || v === true || v === false || v === '' ? undefined : String(v);
};
const idOf = (command: CliProcessCommand, usage: string): string => {
    const id = getPositionals(command)[0];
    if (!id) throw new FlowsError(400, 'invalid_input', `name the task: ${usage}`);
    return id;
};
const json = (out: ICliOutput, value: unknown) => out.text(JSON.stringify(value, null, 2));

abstract class TaskProcessor extends CliCommandProcessor {
    constructor(protected readonly tasks: FlowTasksService) {
        super();
    }
}

class ListProcessor extends TaskProcessor {
    command = 'list';
    readOnly = true;
    description = 'Your open tasks (those for you and those you claimed); --all lists every task (flows:admin); --status open|completed|cancelled|expired';
    requiredPermissions = [TASKS_PERMISSION];
    parameters = [new CliCommandParameterDescriptor('all', 'Every task of every flow (flows:admin)', false, 'boolean'), new CliCommandParameterDescriptor('status', 'open, completed, cancelled or expired (a list with commas)', false, 'string'), jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const size = Math.min(Math.max(page.take, 1), 100);
            const result = await this.tasks.list(caller(), { page: Math.floor(page.skip / size) + 1, size, ...(command.args?.all ? { scope: 'all' } : {}), ...(arg(command, 'status') ? { status: arg(command, 'status') } : {}) });
            if (command.args?.json) return json(out, result), 0;
            if (result.items.length === 0) return out.info('No tasks.'), 0;
            out.table(
                result.items.map((t) => [t.id, t.title, t.flowName, t.status, t.claimedBy?.name ?? '', t.dueAt ?? '']),
                [col.code('Id'), col.text('Title'), col.text('Flow'), col.text('Status'), col.text('Claimed by'), col.datetime('Due')],
                { rowCommand: result.items.map((t) => `flows tasks show ${t.id}`) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ShowProcessor extends TaskProcessor {
    command = 'show';
    readOnly = true;
    description = 'Shows a task: its description, form and outcomes';
    acceptsValue = true;
    requiredPermissions = [TASKS_PERMISSION];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const task = await this.tasks.get(caller(), idOf(command, 'flows tasks show <id>'));
            if (command.args?.json) return json(out, task), 0;
            out.keyValue([
                { key: 'Id', value: task.id },
                { key: 'Title', value: task.title },
                { key: 'Flow', value: `${task.flowName} (run ${task.runId})` },
                { key: 'Status', value: task.status },
                { key: 'Actors', value: JSON.stringify(task.actors) },
                { key: 'Outcomes', value: task.outcomes.map((o) => o.name).join(', ') },
                ...(task.claimedBy ? [{ key: 'Claimed by', value: task.claimedBy.name }] : []),
                ...(task.dueAt ? [{ key: 'Due', value: task.dueAt }] : []),
            ]);
            if (task.description) out.text(task.description);
            if (task.form.length) out.text(`Form: ${task.form.map((f) => `${f.name} (${f.type}${f.required ? ', required' : ''})`).join(', ')}`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ClaimProcessor extends TaskProcessor {
    command: string;
    description: string;
    acceptsValue = true;
    requiredPermissions = [TASKS_PERMISSION];
    parameters = [jsonParam];

    constructor(tasks: FlowTasksService, private readonly verb: 'claim' | 'release') {
        super(tasks);
        this.readOnly = false;
        this.command = verb;
        this.description = verb === 'claim' ? 'Takes a task: nobody else can complete it until you release it' : 'Gives your claim on a task up';
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = idOf(command, `flows tasks ${this.verb} <id>`);
            const task = this.verb === 'claim' ? await this.tasks.claim(caller(), id) : await this.tasks.release(caller(), id);
            if (command.args?.json) json(out, task);
            else out.success(`${task.title}: ${this.verb === 'claim' ? 'claimed' : 'released'}.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class CompleteProcessor extends TaskProcessor {
    command = 'complete';
    readOnly = false;
    description = 'Completes a task with an outcome: --outcome <name> [--values <json>] [--comment <text>]';
    acceptsValue = true;
    requiredPermissions = [TASKS_PERMISSION];
    parameters = [
        new CliCommandParameterDescriptor('outcome', 'The outcome (a button of the task)', true, 'string'),
        new CliCommandParameterDescriptor('values', 'The form values as JSON', false, 'string'),
        new CliCommandParameterDescriptor('comment', 'A note', false, 'string'),
        jsonParam,
    ];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = idOf(command, 'flows tasks complete <id> --outcome <name>');
            let values: unknown;
            const text = arg(command, 'values');
            if (text !== undefined) {
                try {
                    values = JSON.parse(text);
                } catch {
                    throw new FlowsError(400, 'invalid_input', '--values must be JSON', 'values');
                }
            }
            const task = await this.tasks.complete(caller(), id, { outcome: arg(command, 'outcome'), values, comment: arg(command, 'comment') });
            if (command.args?.json) json(out, task);
            else out.success(`${task.title}: ${task.outcome}.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

/** `flows tasks [--all]`, `show <id>`, `claim <id>`, `release <id>`, `complete <id> --outcome <name>`. */
export class FlowsTasksProcessor extends CliCommandProcessor {
    command = 'tasks';
    readOnly = true;
    description = 'Tasks for people in flows: your open tasks (default), show, claim, release, complete';
    requiredPermissions = [TASKS_PERMISSION];
    processors: ICliCommandProcessor[];
    parameters = [new CliCommandParameterDescriptor('all', 'Every task (flows:admin)', false, 'boolean'), jsonParam];
    private readonly list: ListProcessor;

    constructor(tasks: FlowTasksService) {
        super();
        this.list = new ListProcessor(tasks);
        this.processors = [this.list, new ShowProcessor(tasks), new ClaimProcessor(tasks, 'claim'), new ClaimProcessor(tasks, 'release'), new CompleteProcessor(tasks)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
