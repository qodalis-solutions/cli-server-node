import { CliCommandParameterDescriptor, CliCommandProcessor, QdPaging, col, getQdCaller, getPositionals, type CliProcessCommand, type ICliCommandProcessor, type ICliOutput } from '@qodalis/server-abstractions';
import { callerFromAuth } from '../controller';
import { FlowsError } from '../errors';
import { FlowsPermissions } from '../service';
import type { FlowActionsService } from './service';
import { parseActionText } from './parse';

const caller = () => callerFromAuth(getQdCaller());
const fail = (out: ICliOutput, err: unknown): number => {
    out.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
};
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const yesParam = new CliCommandParameterDescriptor('yes', 'Confirm the action', false, 'boolean');
const definitionParam = new CliCommandParameterDescriptor('definition', 'The action as YAML or JSON text', true, 'string');
const arg = (command: CliProcessCommand, name: string): string | undefined => {
    const v = command.args?.[name];
    return v === undefined || v === true || v === false || v === '' ? undefined : String(v);
};
const flag = (command: CliProcessCommand, name: string) => command.args?.[name] === true || command.args?.[name] === 'true';
const nameOf = (command: CliProcessCommand, usage: string): string => {
    const name = getPositionals(command)[0];
    if (!name) throw new FlowsError(400, 'invalid_input', `name the action: ${usage}`);
    return name;
};
const json = (out: ICliOutput, value: unknown) => out.text(JSON.stringify(value, null, 2));

abstract class ActionProcessor extends CliCommandProcessor {
    constructor(protected readonly actions: FlowActionsService) {
        super();
    }
}

class ListProcessor extends ActionProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the custom actions: name, title, group, origin and revision';
    requiredPermissions = [FlowsPermissions.read];
    parameters = [jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.actions.list(caller(), { size: 100 });
            if (command.args?.json) return json(out, result), 0;
            out.table(
                result.items.map((a) => [a.name, a.title, a.group, a.origin, a.revision]),
                [col.code('Name'), col.text('Title'), col.text('Group'), col.text('Origin'), col.number('Revision')],
                { rowCommand: result.items.map((a) => `flows actions show ${a.name}`) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ShowProcessor extends ActionProcessor {
    command = 'show';
    readOnly = true;
    description = 'Shows a custom action and its definition';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const action = await this.actions.get(caller(), nameOf(command, 'flows actions show <name>'));
            if (command.args?.json) return json(out, action), 0;
            out.keyValue([
                { key: 'Name', value: action.name },
                { key: 'Step type', value: action.type },
                { key: 'Title', value: action.title },
                { key: 'Group', value: action.group },
                { key: 'Origin', value: action.origin },
                { key: 'Revision', value: String(action.revision) },
                { key: 'Permissions', value: (action.definition.permissions ?? []).join(', ') || '(none)' },
            ]);
            out.text(JSON.stringify(action.definition, null, 2));
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class CreateProcessor extends ActionProcessor {
    command = 'create';
    description = 'A custom action is a reusable step, not a flow (to create a flow use flows_import). Creates a custom action from YAML or JSON text';
    requiredPermissions = [FlowsPermissions.edit];
    parameters = [definitionParam, jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const created = await this.actions.create(caller(), { definition: parseActionText(arg(command, 'definition')) });
            if (command.args?.json) json(out, created);
            else out.success(`${created.name} created (step type ${created.type}).`);
            return 0;
        } catch (err) {
            return this.explain(out, err);
        }
    }

    protected explain(out: ICliOutput, err: unknown): number {
        if (err instanceof FlowsError && err.code === 'invalid_definition') {
            for (const i of (err.details?.issues ?? []) as Array<{ field: string; message: string }>) out.error(`${i.field || '(definition)'}: ${i.message}`);
            out.error('Error: nothing was saved');
            return 1;
        }
        return fail(out, err);
    }
}

class UpdateProcessor extends CreateProcessor {
    command = 'update';
    description = 'Replaces the definition of a custom action (the name cannot change)';
    acceptsValue = true;

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const caller_ = caller();
            const name = nameOf(command, 'flows actions update <name> --definition <yaml|json>');
            const current = await this.actions.get(caller_, name);
            const updated = await this.actions.update(caller_, name, { definition: parseActionText(arg(command, 'definition')), expectedRevision: current.revision });
            if (command.args?.json) json(out, updated);
            else out.success(`${updated.name} updated (revision ${updated.revision}).`);
            return 0;
        } catch (err) {
            return this.explain(out, err);
        }
    }
}

class DeleteProcessor extends ActionProcessor {
    command = 'delete';
    destructive = true;
    description = 'Deletes a custom action (needs --yes; --force also when flows use it)';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.edit];
    parameters = [yesParam, new CliCommandParameterDescriptor('force', 'Delete even when flows use it', false, 'boolean')];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const name = nameOf(command, 'flows actions delete <name> --yes [--force]');
            if (!flag(command, 'yes')) return fail(out, `this deletes ${name}: add --yes to confirm`);
            await this.actions.remove(caller(), name, { force: flag(command, 'force') });
            out.success(`${name} is deleted.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class TestProcessor extends ActionProcessor {
    command = 'test';
    description = 'Runs a custom action once as you with --input <json> (nothing is stored); exit code 1 when it fails';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.run];
    parameters = [new CliCommandParameterDescriptor('input', "The inputs as JSON: --input '{\"name\":\"Ana\"}'", false, 'string'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const name = nameOf(command, 'flows actions test <name> --input <json>');
            const text = arg(command, 'input');
            let input: unknown = {};
            if (text) {
                try {
                    input = JSON.parse(text);
                } catch {
                    throw new FlowsError(400, 'invalid_input', '--input must be JSON');
                }
            }
            const result = await this.actions.test(caller(), name, { input });
            if (command.args?.json) json(out, result);
            else if (result.status === 'completed') {
                out.success(`${name}: completed in ${result.durationMs} ms`);
                out.text(`Output: ${JSON.stringify(result.output)}`);
            } else {
                out.error(`${name}: failed in ${result.durationMs} ms`);
                out.error(`Error ${result.error?.code}: ${result.error?.message}`);
            }
            return result.status === 'completed' ? 0 : 1;
        } catch (err) {
            return fail(out, err);
        }
    }
}

/** `flows actions list | show | create | update | delete | test`. */
export class FlowsActionsProcessor extends CliCommandProcessor {
    command = 'actions';
    description = 'Custom actions: step types defined without code (list, show, create, update, delete, test)';
    requiredPermissions = [FlowsPermissions.read];
    parameters = [jsonParam];
    processors: ICliCommandProcessor[];
    private readonly list: ListProcessor;

    constructor(actions: FlowActionsService) {
        super();
        this.list = new ListProcessor(actions);
        this.processors = [this.list, new ShowProcessor(actions), new CreateProcessor(actions), new UpdateProcessor(actions), new DeleteProcessor(actions), new TestProcessor(actions)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
