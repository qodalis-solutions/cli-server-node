import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdPaging,
    col,
    getQdCaller,
    getPositionals,
    type CliOutputTone,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { JobError, type QdJobScheduler } from '../qd-job-scheduler';
import { jobsCallerFromAuth } from './controller';
import { JobDefinitionError } from './errors';
import { JobsPermissions, type JobDefinitionsService, type JobsCaller } from './service';

/** The caller of the terminal command being run: the signed-in user, or (a server without sign-in) the system. */
export function terminalJobsCaller(): JobsCaller {
    return jobsCallerFromAuth(getQdCaller());
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
function fail(out: ICliOutput, err: unknown): number {
    out.error(`Error: ${errorText(err)}`);
    return 1;
}

const TONES: Record<string, CliOutputTone> = { completed: 'success', failed: 'error', timed_out: 'error', cancelled: 'muted' };
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const yesParam = new CliCommandParameterDescriptor('yes', 'Confirm the action', false, 'boolean');
const definitionParam = new CliCommandParameterDescriptor('definition', 'The job as YAML or JSON text', true, 'string');
const arg = (command: CliProcessCommand, name: string): string | undefined => {
    const v = command.args?.[name];
    return v === undefined || v === true || v === false || v === '' ? undefined : String(v);
};
const paramsParam = new CliCommandParameterDescriptor('params', "The job's parameters as JSON: --params '{\"name\":\"Ana\"}'", false, 'string');
/** `--params <json>`: an object, or undefined when not given. */
function paramsOf(command: CliProcessCommand): Record<string, unknown> | undefined {
    const text = arg(command, 'params');
    if (text === undefined) return undefined;
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        throw new JobDefinitionError(400, 'invalid_input', '--params must be JSON', 'params');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new JobDefinitionError(400, 'invalid_input', '--params must be a JSON object', 'params');
    return value as Record<string, unknown>;
}
const flag = (command: CliProcessCommand, name: string): boolean => command.args?.[name] === true || command.args?.[name] === 'true';
const positional = (command: CliProcessCommand) => getPositionals(command);
const json = (out: ICliOutput, value: unknown) => out.text(JSON.stringify(value, null, 2));
const nameOf = (command: CliProcessCommand, usage: string, index = 0): string => {
    const name = positional(command)[index];
    if (!name) throw new JobDefinitionError(400, 'invalid_input', `name the job: ${usage}`);
    return name;
};

abstract class DefinitionsProcessor extends CliCommandProcessor {
    constructor(protected readonly service: JobDefinitionsService) {
        super();
    }
}

class ListProcessor extends DefinitionsProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the jobs defined at runtime: name, kind, origin and state';
    requiredPermissions = [JobsPermissions.read];
    parameters = [new CliCommandParameterDescriptor('q', 'Text in the name, title or description', false, 'string'), jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const size = Math.min(Math.max(page.take, 1), 100);
            const result = await this.service.list(terminalJobsCaller(), { q: arg(command, 'q'), page: Math.floor(page.skip / size) + 1, size });
            if (command.args?.json) {
                json(out, result);
                return 0;
            }
            if (result.items.length === 0) {
                out.info('No jobs defined at runtime.');
                return 0;
            }
            out.table(
                result.items.map((j) => [j.name, j.title ?? '', j.kind, j.origin, j.enabled ? 'enabled' : 'disabled']),
                [col.code('Name'), col.text('Title'), col.text('Kind'), col.text('Origin'), col.status('State', { enabled: 'success', disabled: 'muted' })],
                { page, total: result.total, rowCommand: result.items.map((j) => `jobs definitions show ${String(j.name)}`) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ShowProcessor extends DefinitionsProcessor {
    command = 'show';
    readOnly = true;
    description = 'One job defined at runtime (--yaml prints its YAML)';
    acceptsValue = true;
    requiredPermissions = [JobsPermissions.read];
    parameters = [new CliCommandParameterDescriptor('yaml', 'Print the definition as YAML', false, 'boolean'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const view = await this.service.get(terminalJobsCaller(), nameOf(command, 'jobs definitions show <name>'));
            if (flag(command, 'yaml')) {
                const { yaml } = await this.service.toYaml(terminalJobsCaller(), { ids: [view.name] });
                if (command.args?.json) json(out, { yaml });
                else out.text(yaml.replace(/\n$/, ''));
            } else if (command.args?.json) json(out, view);
            else {
                out.text(`${view.name} (${view.origin}, ${view.kind}, revision ${view.revision}${view.definitionVersion ? `, version ${view.definitionVersion}` : ''}, ${view.enabled ? 'enabled' : 'disabled'})`);
                out.text(JSON.stringify(view.definition, null, 2));
            }
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

function printYamlErrors(out: ICliOutput, err: unknown): boolean {
    if (err instanceof JobDefinitionError && err.code === 'invalid_yaml') {
        for (const e of (err.details?.errors ?? []) as Array<{ line: number; column: number; code: string; message: string }>) out.error(`${e.line}:${e.column} ${e.code} ${e.message}`);
        return true;
    }
    return false;
}

class CreateProcessor extends DefinitionsProcessor {
    command = 'create';
    description = 'Creates the jobs of YAML or JSON text (all or none; fails when a name exists)';
    requiredPermissions = [JobsPermissions.edit];
    parameters = [definitionParam, jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.service.importYaml(terminalJobsCaller(), { yaml: arg(command, 'definition') });
            if (command.args?.json) json(out, result);
            else for (const j of result.definitions) out.success(`${j.name} created.`);
            return 0;
        } catch (err) {
            if (!command.args?.json && printYamlErrors(out, err)) {
                out.error('Error: nothing was created');
                return 1;
            }
            return fail(out, err);
        }
    }
}

class UpdateProcessor extends DefinitionsProcessor {
    command = 'update';
    description = 'Replaces the definition of a job with YAML or JSON text of one job (every save is a version)';
    acceptsValue = true;
    requiredPermissions = [JobsPermissions.edit];
    parameters = [definitionParam, new CliCommandParameterDescriptor('expected-revision', 'The revision you read (default: the current one)', false, 'number'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const caller = terminalJobsCaller();
            const name = nameOf(command, 'jobs definitions update <name> --definition <yaml>');
            const current = await this.service.get(caller, name);
            const read = await this.service.yamlCheck(caller, { yaml: arg(command, 'definition') });
            if (read.errors.length > 0) throw new JobDefinitionError(400, 'invalid_yaml', 'the YAML has errors', undefined, { errors: read.errors });
            if (read.jobs.length !== 1) throw new JobDefinitionError(400, 'invalid_field', 'definition must hold exactly one job', 'definition');
            const revision = arg(command, 'expected-revision');
            const view = await this.service.update(caller, name, { definition: read.jobs[0].definition, expectedRevision: revision === undefined ? current.revision : Number(revision) });
            if (command.args?.json) json(out, view);
            else out.success(`${view.name} updated (revision ${view.revision}, version ${view.definitionVersion}).`);
            return 0;
        } catch (err) {
            if (!command.args?.json && printYamlErrors(out, err)) return 1;
            return fail(out, err);
        }
    }
}

class DeleteProcessor extends DefinitionsProcessor {
    command = 'delete';
    destructive = true;
    description = 'Deletes a job defined at runtime (needs --yes); its run history stays';
    acceptsValue = true;
    requiredPermissions = [JobsPermissions.edit];
    parameters = [yesParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const name = nameOf(command, 'jobs definitions delete <name> --yes');
            if (!flag(command, 'yes')) return fail(out, `this deletes the job ${name}: add --yes to confirm`);
            await this.service.remove(terminalJobsCaller(), name);
            out.success(`${name} deleted.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class TestProcessor extends DefinitionsProcessor {
    command = 'test';
    description = 'Runs a job now, outside its schedule, and prints its log (exit 1 unless it completed); --params <json> gives its parameters';
    acceptsValue = true;
    requiredPermissions = [JobsPermissions.manage];
    parameters = [paramsParam, jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.service.test(terminalJobsCaller(), nameOf(command, 'jobs definitions test <name> [--params <json>]'), { params: paramsOf(command) });
            if (command.args?.json) json(out, result);
            else {
                for (const l of result.logs) out.text(`${l.timestamp} ${l.level.padEnd(7)} ${l.message}`);
                const text = `Test run: ${result.status} in ${result.duration} ms${result.error ? ` - ${result.error}` : ''}`;
                if (result.status === 'completed') out.success(text);
                else out.error(text);
            }
            return result.status === 'completed' ? 0 : 1;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class VersionsProcessor extends DefinitionsProcessor {
    command = 'versions';
    readOnly = true;
    description = 'The saved versions of a job, newest first';
    acceptsValue = true;
    requiredPermissions = [JobsPermissions.read];
    parameters = [jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const size = Math.min(Math.max(page.take, 1), 100);
            const result = await this.service.versions(terminalJobsCaller(), nameOf(command, 'jobs definitions versions <name>'), { page: Math.floor(page.skip / size) + 1, size });
            if (command.args?.json) json(out, result);
            else
                out.table(
                    result.items.map((v) => [v.version, v.savedAt, v.savedBy ?? '', v.note ?? '']),
                    [col.number('Version'), col.datetime('Saved'), col.text('By'), col.text('Note')],
                    { page, total: result.total },
                );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RestoreProcessor extends DefinitionsProcessor {
    command = 'restore';
    destructive = true;
    description = 'Saves an earlier version of a job as a new version (jobs definitions restore <name> <version>)';
    acceptsValue = true;
    requiredPermissions = [JobsPermissions.edit];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const name = nameOf(command, 'jobs definitions restore <name> <version>');
            const version = Number(positional(command)[1]);
            if (!Number.isInteger(version)) return fail(out, 'name the version: jobs definitions restore <name> <version>');
            const view = await this.service.restore(terminalJobsCaller(), name, version);
            if (command.args?.json) json(out, view);
            else out.success(`${name} restored from version ${version} (now version ${view.definitionVersion}).`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class CheckProcessor extends DefinitionsProcessor {
    command = 'check';
    readOnly = true;
    description = 'Checks YAML text and lists the problems as line:column code message; nothing is saved (exit 1 when there are any)';
    requiredPermissions = [JobsPermissions.read];
    parameters = [definitionParam, jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.service.yamlCheck(terminalJobsCaller(), { yaml: arg(command, 'definition') });
            if (command.args?.json) json(out, result);
            else if (result.errors.length === 0) out.success(`${result.jobs.length} job(s) read, no problems.`);
            else for (const e of result.errors) out.error(`${e.line}:${e.column} ${e.code} ${e.message}`);
            return result.errors.length === 0 ? 0 : 1;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ImportProcessor extends DefinitionsProcessor {
    command = 'import';
    destructive = true;
    description = 'Imports the jobs of YAML or JSON text, all or none (--overwrite replaces a job of the same name)';
    requiredPermissions = [JobsPermissions.edit];
    parameters = [definitionParam, new CliCommandParameterDescriptor('overwrite', 'Replace a job of the same name', false, 'boolean'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.service.importYaml(terminalJobsCaller(), { yaml: arg(command, 'definition'), overwrite: flag(command, 'overwrite') });
            if (command.args?.json) json(out, result);
            else for (const j of result.definitions) out.success(`${j.name} imported (revision ${j.revision}).`);
            return 0;
        } catch (err) {
            if (!command.args?.json && printYamlErrors(out, err)) {
                out.error('Error: nothing was imported');
                return 1;
            }
            return fail(out, err);
        }
    }
}

class ExportProcessor extends DefinitionsProcessor {
    command = 'export';
    readOnly = true;
    description = 'Prints a job as YAML (--json: { yaml })';
    acceptsValue = true;
    requiredPermissions = [JobsPermissions.read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.service.toYaml(terminalJobsCaller(), { ids: [nameOf(command, 'jobs definitions export <name>')] });
            if (command.args?.json) json(out, result);
            else out.text(result.yaml.replace(/\n$/, ''));
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class DefinitionsRootProcessor extends CliCommandProcessor {
    command = 'definitions';
    description = 'Jobs defined at runtime: list (default), show [--yaml], create, update, delete, test, versions, restore, check, import, export';
    processors: ICliCommandProcessor[];
    private readonly list: ListProcessor;

    constructor(service: JobDefinitionsService) {
        super();
        this.list = new ListProcessor(service);
        this.processors = [this.list, new ShowProcessor(service), new CreateProcessor(service), new UpdateProcessor(service), new DeleteProcessor(service), new TestProcessor(service), new VersionsProcessor(service), new RestoreProcessor(service), new CheckProcessor(service), new ImportProcessor(service), new ExportProcessor(service)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class JobsTriggerProcessor extends CliCommandProcessor {
    command = 'trigger';
    description = 'Runs a job now (its id or name); --params <json> gives the values of its parameters (defaults fill the rest)';
    acceptsValue = true;
    requiredPermissions = [JobsPermissions.manage];
    parameters = [paramsParam, jsonParam];

    constructor(private readonly scheduler: QdJobScheduler) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const wanted = nameOf(command, 'jobs trigger <id|name> [--params <json>]');
            const job = this.scheduler.get(wanted) ?? this.scheduler.getAll().find((j) => j.name === wanted);
            if (!job) throw new JobDefinitionError(404, 'not_found', `job ${wanted} not found`);
            const params = paramsOf(command);
            const result = await this.scheduler.triggerAsync(job.id, params === undefined ? {} : { params });
            await this.scheduler.publishEvent('job:triggered', { jobId: job.id, actor: terminalJobsCaller().userName });
            if (command.args?.json) json(out, { ok: true, id: job.id, queued: result.queued });
            else out.success(result.queued ? `${job.id} queued.` : `${job.id} triggered.`);
            return 0;
        } catch (err) {
            if (err instanceof JobError) {
                out.error(`Error: ${err.message}`);
                return 1;
            }
            return fail(out, err);
        }
    }
}

class JobsListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists every job of the scheduler: id, state, schedule and last run';
    requiredPermissions = [JobsPermissions.read];
    parameters = [jsonParam];

    constructor(private readonly scheduler: QdJobScheduler) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const jobs = this.scheduler.getAll();
        if (command.args?.json) {
            json(out, jobs);
            return 0;
        }
        if (jobs.length === 0) {
            out.info('No jobs.');
            return 0;
        }
        out.table(
            jobs.map((j) => [j.id, j.origin ?? 'code', j.status, j.schedule ?? j.interval ?? '', j.lastRunStatus ?? '', j.lastRunAt ?? '']),
            [col.code('Id'), col.text('Origin'), col.text('State'), col.text('When'), col.status('Last run', TONES), col.datetime('Last started')],
        );
        return 0;
    }
}

/** The terminal's `jobs` command: `jobs list` and `jobs definitions ...`. */
export class CliJobsCommandProcessor extends CliCommandProcessor {
    command = 'jobs';
    description = 'Jobs: the scheduler\'s jobs, and jobs defined at runtime (jobs definitions ...)';
    module = 'jobs';
    icon = '⏱️';
    processors: ICliCommandProcessor[];
    private readonly list: JobsListProcessor;

    constructor(scheduler: QdJobScheduler, service: JobDefinitionsService) {
        super();
        this.list = new JobsListProcessor(scheduler);
        this.processors = [this.list, new JobsTriggerProcessor(scheduler), new DefinitionsRootProcessor(service)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
