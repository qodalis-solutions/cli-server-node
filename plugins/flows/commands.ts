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
import { callerFromAuth } from './controller';
import { FlowsError } from './errors';
import { parseDuration } from './model';
import { FlowsPermissions, type FlowsCaller, type FlowsService } from './service';
import { FlowsActionsProcessor } from './actions/commands';
import type { FlowActionsService } from './actions/service';
import { FlowsTasksProcessor } from './tasks/commands';
import type { FlowTasksService } from './tasks/service';

/** The caller of the terminal command being run: the signed-in user, or (a server without sign-in) the system. */
export function terminalCaller(): FlowsCaller {
    return callerFromAuth(getQdCaller());
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
function fail(out: ICliOutput, err: unknown): number {
    out.error(`Error: ${errorText(err)}`);
    return 1;
}

const RUN_TONES: Record<string, CliOutputTone> = { queued: 'info', running: 'info', waiting: 'warning', completed: 'success', failed: 'error', timed_out: 'error', cancelled: 'muted', skipped: 'muted' };
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const yesParam = new CliCommandParameterDescriptor('yes', 'Confirm the action', false, 'boolean');
const pagingParams = () => [...QdPaging.parameters()];

const arg = (command: CliProcessCommand, name: string): string | undefined => {
    const v = command.args?.[name];
    return v === undefined || v === true || v === false || v === '' ? undefined : String(v);
};
const flag = (command: CliProcessCommand, name: string): boolean => command.args?.[name] === true || command.args?.[name] === 'true';
const positional = (command: CliProcessCommand) => getPositionals(command);

/** `--skip`/`--take` as the `page`/`size` of the lists. */
function pageQuery(page: { skip: number; take: number }): { page: number; size: number } {
    const size = Math.min(Math.max(page.take, 1), 100);
    return { page: Math.floor(page.skip / size) + 1, size };
}

const json = (out: ICliOutput, value: unknown) => out.text(JSON.stringify(value, null, 2));

/** A repeatable option: `--break a --break b`, or `--break a,b`. */
const listArg = (command: CliProcessCommand, name: string): string[] => {
    const v = command.args?.[name];
    const items = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
    return items.flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
};

/** `--mock <step>=<port>[:<json>]`: the step is not executed, it ends by that port with that output. */
function parseMocks(specs: string[]): Record<string, { port: string; output?: unknown }> {
    const out: Record<string, { port: string; output?: unknown }> = {};
    for (const spec of specs) {
        const eq = spec.indexOf('=');
        if (eq <= 0) throw new FlowsError(400, 'invalid_request', `--mock ${spec}: use <step>=<port>[:<json>]`);
        const rest = spec.slice(eq + 1);
        const colon = rest.indexOf(':');
        const port = colon < 0 ? rest : rest.slice(0, colon);
        let output: unknown;
        if (colon >= 0) {
            try {
                output = JSON.parse(rest.slice(colon + 1));
            } catch {
                throw new FlowsError(400, 'invalid_request', `--mock ${spec}: the output after the colon must be JSON`);
            }
        }
        out[spec.slice(0, eq)] = { port: port || 'out', ...(output !== undefined ? { output } : {}) };
    }
    return out;
}

/** What a run waits for, in words (23.1). */
export function waitingText(w: { kind: string; nodeId?: string; since: string; until?: string; detail?: string }): string {
    const names: Record<string, string> = { task: 'a person (task)', event: 'an event', timer: 'a timer', retry: 'its next attempt', subflow: 'a child run', debugger: 'the debugger', queue: 'a free slot', worker: 'a worker' };
    return `waiting for ${names[w.kind] ?? w.kind}${w.nodeId ? ` at ${w.nodeId}` : ''} since ${w.since}${w.until ? `, until ${w.until}` : ''}${w.detail ? ` (${w.detail})` : ''}`;
}

/** Final answer of a run for the terminal: status, output or error; exit code 0 only for completed. */
function printRun(out: ICliOutput, run: { id: string; status: string; output?: unknown; error?: { code: string; message: string; nodeId?: string } | null }): number {
    const text = `Run ${run.id}: ${run.status}`;
    if (run.status === 'completed') out.success(text);
    else if (run.status === 'cancelled') out.warning(text);
    else if (run.status === 'failed' || run.status === 'timed_out') out.error(text);
    else out.info(text);
    if (run.output !== null && run.output !== undefined) out.text(`Output: ${JSON.stringify(run.output)}`);
    if (run.error) out.error(`Error ${run.error.code}${run.error.nodeId ? ` at ${run.error.nodeId}` : ''}: ${run.error.message}`);
    return run.status === 'completed' ? 0 : 1;
}

abstract class FlowsProcessor extends CliCommandProcessor {
    constructor(protected readonly service: FlowsService) {
        super();
    }
}

const nameOf = (command: CliProcessCommand, usage: string): string => {
    const name = positional(command)[0];
    if (!name) throw new FlowsError(400, 'invalid_input', `name the flow: ${usage}`);
    return name;
};

class ListProcessor extends FlowsProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the flows: name, state, trigger and last run';
    requiredPermissions = [FlowsPermissions.read];
    parameters = [
        new CliCommandParameterDescriptor('q', 'Text in the name or title', false, 'string'),
        new CliCommandParameterDescriptor('enabled', 'Only enabled (true) or disabled (false) flows', false, 'string'),
        jsonParam,
        ...pagingParams(),
    ];
    examples = [{ command: 'flows list --enabled true' }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const result = await this.service.list(terminalCaller(), { q: arg(command, 'q'), enabled: arg(command, 'enabled'), ...pageQuery(page) });
            if (command.args?.json) {
                json(out, result);
                return 0;
            }
            if (result.items.length === 0) {
                out.info('No flows.');
                return 0;
            }
            out.table(
                result.items.map((f) => [f.name, f.title, f.enabled ? 'enabled' : 'disabled', f.publishedVersion === null ? '' : `v${f.publishedVersion}${f.hasDraftChanges ? '*' : ''}`, f.trigger.type, f.lastRun?.status ?? '', f.lastRun?.startedAt ?? '']),
                [col.code('Name'), col.text('Title'), col.status('State', { enabled: 'success', disabled: 'muted' }), col.text('Version'), col.text('Trigger'), col.status('Last run', RUN_TONES), col.datetime('Last started')],
                { page, total: result.total, rowCommand: result.items.map((f) => `flows show ${f.name}`) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ShowProcessor extends FlowsProcessor {
    command = 'show';
    readOnly = true;
    description = 'One flow: state, trigger, steps and the problems of its draft';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.read];
    parameters = [new CliCommandParameterDescriptor('yaml', 'Print the flow as YAML', false, 'boolean'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            if (flag(command, 'yaml')) {
                const { yaml } = await this.service.toYaml(terminalCaller(), { ids: [nameOf(command, 'flows show <name> --yaml')] });
                if (command.args?.json) json(out, { yaml });
                else out.text(yaml.replace(/\n$/, ''));
                return 0;
            }
            const flow = await this.service.get(terminalCaller(), nameOf(command, 'flows show <name>'));
            if (command.args?.json) {
                json(out, flow);
                return 0;
            }
            out.heading(`${flow.name}: ${flow.title}`, { icon: 'file' });
            out.keyValue([
                { key: 'State', value: flow.enabled ? 'enabled' : 'disabled' },
                { key: 'Published', value: flow.publishedVersion === null ? 'not yet' : `v${flow.publishedVersion}${flow.hasDraftChanges ? ' (the draft has changes)' : ''}` },
                { key: 'Trigger', value: flow.trigger.type },
                { key: 'Origin', value: flow.origin },
                { key: 'Draft revision', value: String(flow.draftRevision) },
                { key: 'Description', value: flow.description },
            ]);
            out.table(
                flow.definition.nodes.map((n) => [n.id, n.type, flow.definition.edges.filter((e) => e.from === n.id).map((e) => `${e.port}→${e.to}`).join(', ')]),
                [col.code('Step'), col.text('Type'), col.text('Next')],
            );
            for (const issue of flow.issues) (issue.severity === 'error' ? out.error : out.warning).call(out, `${issue.field}: ${issue.message}`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ValidateProcessor extends FlowsProcessor {
    command = 'validate';
    readOnly = true;
    description = 'Checks the draft of a flow and lists the problems';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.service.validate(terminalCaller(), nameOf(command, 'flows validate <name>'));
            if (command.args?.json) json(out, result);
            else if (result.valid && result.issues.length === 0) out.success('The draft is valid.');
            else {
                out.table(
                    result.issues.map((i) => [i.severity, i.code, i.field, i.message]),
                    [col.status('Severity', { error: 'error', warning: 'warning' }), col.code('Code'), col.text('Field'), col.text('Message')],
                );
                if (result.valid) out.success('The draft is valid (warnings only).');
            }
            return result.valid ? 0 : 1;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class PublishProcessor extends FlowsProcessor {
    command = 'publish';
    description = 'Publishes the draft of a flow as a new version';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.publish];
    parameters = [new CliCommandParameterDescriptor('note', 'A note kept with the version', false, 'string'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const name = nameOf(command, 'flows publish <name>');
            const result = await this.service.publish(terminalCaller(), name, { note: arg(command, 'note') });
            if (command.args?.json) json(out, result);
            else out.success(`${name} is published as version ${result.version}.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class EnableProcessor extends FlowsProcessor {
    requiredPermissions = [FlowsPermissions.publish];
    acceptsValue = true;
    parameters = [jsonParam];
    constructor(
        service: FlowsService,
        readonly command: 'enable' | 'disable',
    ) {
        super(service);
    }
    get description(): string {
        return this.command === 'enable' ? 'Enables a published flow: its event and schedule triggers act' : 'Disables a flow: its triggers stop acting (runs in progress finish)';
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const name = nameOf(command, `flows ${this.command} <name>`);
            const flow = await this.service.setEnabled(terminalCaller(), name, this.command === 'enable');
            if (command.args?.json) json(out, flow);
            else out.success(`${name} is ${this.command}d.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class DuplicateProcessor extends FlowsProcessor {
    command = 'duplicate';
    description = 'Copies a flow (its draft) under a new name';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.edit];
    parameters = [new CliCommandParameterDescriptor('as', 'The new name', true, 'string'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const flow = await this.service.duplicate(terminalCaller(), nameOf(command, 'flows duplicate <name> --as <new-name>'), { name: arg(command, 'as') });
            if (command.args?.json) json(out, flow);
            else out.success(`${flow.name} created from the draft.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class DeleteProcessor extends FlowsProcessor {
    command = 'delete';
    destructive = true;
    description = 'Deletes a flow and its runs (needs --yes; --force also when runs are active)';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.edit];
    parameters = [yesParam, new CliCommandParameterDescriptor('force', 'Delete even when runs are active (they are cancelled)', false, 'boolean')];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const name = nameOf(command, 'flows delete <name> --yes [--force]');
            if (!flag(command, 'yes')) return fail(out, `this deletes ${name} and its runs: add --yes to confirm`);
            await this.service.remove(terminalCaller(), name, { force: flag(command, 'force') });
            out.success(`${name} is deleted.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunProcessor extends FlowsProcessor {
    command = 'run';
    description = 'Runs a flow by hand: --input <json>, --draft for the draft, --wait for the final status; --debug to trace and pause it; `run show|trace|debug <id>`';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.run];
    processors: ICliCommandProcessor[];
    constructor(service: FlowsService) {
        super(service);
        this.processors = [new RunShowProcessor(service), new RunTraceProcessor(service), new RunDebugProcessor(service)];
    }
    parameters = [
        new CliCommandParameterDescriptor('debug', 'A debug run: it records a trace per step and can be paused', false, 'boolean'),
        new CliCommandParameterDescriptor('pause', 'Pause before the first step (first) or before every step (each)', false, 'string'),
        new CliCommandParameterDescriptor('break', 'Pause before this step (repeat or comma separate)', false, 'string'),
        new CliCommandParameterDescriptor('mock', 'Do not run a step: --mock <step>=<port>[:<json output>]', false, 'string'),
        new CliCommandParameterDescriptor('from-run', 'Use the input and trigger payload of this run', false, 'string'),
        new CliCommandParameterDescriptor('input', "The input as JSON: --input '{\"name\":\"Ana\"}'", false, 'string'),
        new CliCommandParameterDescriptor('draft', 'Run the draft instead of the published version', false, 'boolean'),
        new CliCommandParameterDescriptor('wait', 'Wait for the run to finish (exit code 1 unless completed)', false, 'boolean'),
        jsonParam,
    ];
    examples = [{ command: "flows run hello --input '{\"name\":\"Ana\"}' --wait" }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput, signal?: AbortSignal): Promise<number> {
        try {
            const name = nameOf(command, 'flows run <name> [--input <json>] [--draft] [--wait]');
            let input: unknown;
            const raw = arg(command, 'input');
            if (raw !== undefined) {
                try {
                    input = JSON.parse(raw);
                } catch {
                    return fail(out, '--input must be valid JSON');
                }
            }
            const caller = terminalCaller();
            const fromRun = arg(command, 'from-run') ?? arg(command, 'fromRun');
            const breakpoints = listArg(command, 'break');
            const mocks = parseMocks(listArg(command, 'mock'));
            const debug = flag(command, 'debug');
            const started = await this.service.startRun(
                name,
                {
                    input,
                    version: flag(command, 'draft') ? 'draft' : undefined,
                    ...(fromRun ? { fromRun } : {}),
                    ...(debug ? { debug: true } : {}),
                    ...(arg(command, 'pause') ? { pause: arg(command, 'pause') as 'first' | 'each' } : {}),
                    ...(breakpoints.length ? { breakpoints } : {}),
                    ...(Object.keys(mocks).length ? { mocks } : {}),
                },
                caller,
            );
            if (!flag(command, 'wait')) {
                if (command.args?.json) json(out, started);
                else out.success(`Run ${started.runId} is queued.`);
                return 0;
            }
            const run = await this.service.waitForRun(caller, started.runId, { signal });
            if (command.args?.json) {
                json(out, run);
                return run.status === 'completed' ? 0 : 1;
            }
            return printRun(out, run);
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunShowProcessor extends FlowsProcessor {
    command = 'show';
    readOnly = true;
    description = 'A run: its status and, when it is queued or waiting, what it waits for';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = positional(command)[0];
            if (!id) return fail(out, 'name the run: flows run show <id>');
            const run = await this.service.run(terminalCaller(), id);
            if (command.args?.json) {
                json(out, run);
                return 0;
            }
            out.info(`Run ${run.id} of ${run.flowName}${run.debug ? ' (debug)' : ''}: ${run.status}`);
            if (run.waitingFor) out.warning(`It is ${waitingText(run.waitingFor)}`);
            if (run.error) out.error(`Error ${run.error.code}${run.error.nodeId ? ` at ${run.error.nodeId}` : ''}: ${run.error.message}`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunTraceProcessor extends FlowsProcessor {
    command = 'trace';
    readOnly = true;
    description = 'The trace of a debug run: per step its evaluations, decision and events (--step <id> for one step)';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.read];
    parameters = [new CliCommandParameterDescriptor('step', 'Only this step', false, 'string'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = positional(command)[0];
            if (!id) return fail(out, 'name the run: flows run trace <id> [--step <id>]');
            const only = arg(command, 'step');
            const explained = (await this.service.explainRun(terminalCaller(), id)) as { debug: boolean; steps: Array<{ nodeId: string; visit: number; status: string; port: string | null; trace?: import('./store').FlowStepTrace }> };
            const steps = explained.steps.filter((s) => !only || s.nodeId === only);
            if (command.args?.json) {
                json(out, steps);
                return 0;
            }
            if (!explained.debug) out.warning('This is not a debug run: nothing was recorded. Start one with flows run <name> --debug.');
            for (const s of steps) {
                out.heading(`${s.nodeId} (visit ${s.visit}): ${s.status}${s.port ? ` by ${s.port}` : ''}`, { icon: 'file' });
                const t = s.trace;
                if (!t) continue;
                for (const e of t.evaluations) out.text(`  ${e.path}: ${e.source}  ->  ${JSON.stringify(e.value)}`);
                if (t.decision) out.text(`  decision: ${t.decision.expression} = ${JSON.stringify(t.decision.value)}, took ${t.decision.port}`);
                if (t.mocked) out.text('  mocked: the step was not executed');
                if (t.vars && Object.keys(t.vars).length) out.text(`  vars: ${JSON.stringify(t.vars)}`);
                for (const e of t.events) out.text(`  ${e.at} ${e.what}${e.detail ? `: ${e.detail}` : ''}`);
            }
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunDebugProcessor extends FlowsProcessor {
    command = 'debug';
    description = 'Answers a paused debug run: flows run debug <id> step|continue|stop';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.run, FlowsPermissions.edit];
    parameters = [new CliCommandParameterDescriptor('break', 'Replace the breakpoints (repeat or comma separate)', false, 'string'), new CliCommandParameterDescriptor('mock', 'Replace the mocks: <step>=<port>[:<json>]', false, 'string'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const [id, action] = positional(command);
            if (!id || !action) return fail(out, 'usage: flows run debug <id> step|continue|stop');
            const breakpoints = command.args?.break !== undefined ? listArg(command, 'break') : undefined;
            const mocks = command.args?.mock !== undefined ? parseMocks(listArg(command, 'mock')) : undefined;
            const answered = await this.service.debugAction(terminalCaller(), id, { action, breakpoints, mocks });
            if (command.args?.json) json(out, answered);
            else out.success(`Run ${answered.runId}: ${answered.action}.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class StepsProcessor extends FlowsProcessor {
    command = 'steps';
    readOnly = true;
    description = 'The step catalog: type, group, title, availability and the permissions it needs';
    requiredPermissions = [FlowsPermissions.read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const catalog = this.service.stepCatalog(terminalCaller());
            if (command.args?.json) {
                json(out, catalog);
                return 0;
            }
            out.table(
                catalog.map((s) => [s.type, s.group, s.title, s.available, s.requiredPermissions.join(', ')]),
                [col.code('Type'), col.text('Group'), col.text('Title'), col.bool('Available'), col.text('Permissions')],
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class StatsProcessor extends FlowsProcessor {
    command = 'stats';
    readOnly = true;
    description = 'How the flows are doing: runs now, runs in a range by status, durations, the busiest and the failing flows';
    requiredPermissions = [FlowsPermissions.read];
    parameters = [new CliCommandParameterDescriptor('range', 'The range: 1h, 24h (default) or 7d', false, 'string'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const stats = await this.service.stats(terminalCaller(), { range: arg(command, 'range') });
            if (command.args?.json) {
                json(out, stats);
                return 0;
            }
            const ms = (v: number | null) => (v === null ? '-' : v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(v < 10_000 ? 2 : 1)} s`);
            out.heading(`Flows: the last ${stats.range}`, { icon: 'file' });
            out.keyValue([{ key: 'Flows', value: `${stats.flows.total} (${stats.flows.enabled} enabled)` }]);
            out.heading('Now', { level: 2 });
            out.keyValue([
                { key: 'Running', value: String(stats.now.running) },
                { key: 'Waiting', value: String(stats.now.waiting) },
                { key: 'Queued', value: String(stats.now.queued) },
                { key: 'Waiting since', value: stats.now.waitingSince ?? '-' },
            ]);
            out.heading('Runs', { level: 2 });
            out.keyValue([
                { key: 'Total', value: String(stats.runs.total) },
                { key: 'Completed', value: String(stats.runs.completed) },
                { key: 'Failed', value: String(stats.runs.failed) },
                { key: 'Timed out', value: String(stats.runs.timedOut) },
                { key: 'Cancelled', value: String(stats.runs.cancelled) },
                { key: 'Active', value: String(stats.runs.active) },
            ]);
            out.heading('Duration', { level: 2 });
            out.keyValue([
                { key: 'Average', value: ms(stats.durationMs.avg) },
                { key: 'p95', value: ms(stats.durationMs.p95) },
                { key: 'Longest', value: ms(stats.durationMs.max) },
                { key: 'Runs measured', value: String(stats.durationMs.sample) },
            ]);
            if (stats.runs.total === 0) {
                out.info(`No runs in the last ${stats.range}.`);
                return 0;
            }
            out.heading('Top flows', { level: 2 });
            out.table(
                stats.topFlows.map((f) => [f.flowName, f.runs, f.failed, f.avgMs === null ? '' : ms(f.avgMs), f.lastRunAt]),
                [col.text('Flow'), col.number('Runs'), col.number('Failed'), col.text('Average'), col.datetime('Last run')],
            );
            if (stats.failing.length > 0) {
                out.heading('Failing flows', { level: 2 });
                out.table(
                    stats.failing.map((f) => [f.flowName, f.failed, f.lastFailedAt, f.lastError ?? '']),
                    [col.text('Flow'), col.number('Failed'), col.datetime('Last failed'), col.code('Last error')],
                );
            }
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class SourcesReloadProcessor extends FlowsProcessor {
    command = 'reload';
    readOnly = false;
    description = 'Reloads a definition source now (flows reload <id>); a fault keeps the previous flows and exits 1';
    requiredPermissions = [FlowsPermissions.admin];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = positional(command)[0];
            if (!id) return fail(out, 'name the source: flows sources reload <id>');
            const info = await this.service.reloadSource(terminalCaller(), id);
            if (command.args?.json) json(out, info);
            else out.success(`Source ${id} reloaded: ${String((info as { flows?: number }).flows ?? 0)} flow(s).`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class SourcesProcessor extends FlowsProcessor {
    command = 'sources';
    readOnly = true;
    description = 'The flow definition sources (code, files, directory, package, plugins) with their state; `sources reload <id>` reloads one';
    requiredPermissions = [FlowsPermissions.admin];
    parameters = [jsonParam];
    processors: ICliCommandProcessor[];

    constructor(service: FlowsService) {
        super(service);
        this.processors = [new SourcesReloadProcessor(service)];
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const sources = this.service.listSources(terminalCaller()) as Array<{ id: string; title: string; kind: string; mode: string; flows: number; lastLoadedAt?: string; error?: string; reloadable: boolean }>;
            if (command.args?.json) {
                json(out, sources);
                return 0;
            }
            out.table(
                sources.map((s) => [s.id, s.title, s.kind, s.mode, s.flows, s.lastLoadedAt ?? '', s.error ?? '']),
                [col.code('Id'), col.text('Title'), col.text('Kind'), col.text('Mode'), col.number('Flows'), col.text('Loaded'), col.text('Error')],
                { rowCommand: sources.map((s) => (s.reloadable ? `flows sources reload ${s.id}` : 'flows sources')) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

const definitionParam = new CliCommandParameterDescriptor('definition', 'The flow as YAML or JSON text', true, 'string');

class CheckProcessor extends FlowsProcessor {
    command = 'check';
    readOnly = true;
    description = 'Checks YAML text and lists the problems as line:column code message; nothing is saved (exit 1 when there are any)';
    requiredPermissions = [FlowsPermissions.read];
    parameters = [definitionParam, jsonParam];
    examples = [{ command: "flows check --definition 'name: x\\ntrigger:\\n  type: manual'" }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.service.yamlCheck(terminalCaller(), { yaml: arg(command, 'definition') });
            if (command.args?.json) json(out, result);
            else if (result.errors.length === 0) out.success(`${result.flows.length} flow(s) read without problems${result.flows.length ? `: ${result.flows.map((f) => f.name).join(', ')}` : ''}.`);
            else for (const e of result.errors) out.error(`${e.line}:${e.column} ${e.code} ${e.message}`);
            return result.errors.length === 0 ? 0 : 1;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ExportProcessor extends FlowsProcessor {
    command = 'export';
    readOnly = true;
    description = 'Prints a flow as YAML (--json: { yaml })';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.service.toYaml(terminalCaller(), { ids: [nameOf(command, 'flows export <name>')] });
            if (command.args?.json) json(out, result);
            else out.text(result.yaml.replace(/\n$/, ''));
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ImportProcessor extends FlowsProcessor {
    command = 'import';
    description = 'Imports the flows of YAML or JSON text as drafts, all or none (--overwrite replaces the draft of an existing flow)';
    requiredPermissions = [FlowsPermissions.edit];
    parameters = [definitionParam, new CliCommandParameterDescriptor('overwrite', 'Replace the draft of a flow of the same name', false, 'boolean'), jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const result = await this.service.importYaml(terminalCaller(), { yaml: arg(command, 'definition'), overwrite: flag(command, 'overwrite') });
            if (command.args?.json) json(out, result);
            else for (const f of result.flows) out.success(`${f.name} ${f.created ? 'created' : 'replaced'}.`);
            return 0;
        } catch (err) {
            if (err instanceof FlowsError && err.code === 'invalid_yaml' && !command.args?.json) {
                for (const e of (err.details?.errors ?? []) as Array<{ line: number; column: number; code: string; message: string }>) out.error(`${e.line}:${e.column} ${e.code} ${e.message}`);
                out.error('Error: nothing was imported');
                return 1;
            }
            return fail(out, err);
        }
    }
}

class RunsListProcessor extends FlowsProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists runs, newest first';
    requiredPermissions = [FlowsPermissions.read];
    parameters = [
        new CliCommandParameterDescriptor('flow', 'Only runs of this flow', false, 'string'),
        new CliCommandParameterDescriptor('status', 'queued, running, waiting, completed, failed, cancelled, timed_out (a comma separated list)', false, 'string'),
        new CliCommandParameterDescriptor('waiting-for', 'Only runs waiting for these kinds: task, event, timer, retry, subflow, debugger, queue, worker', false, 'string'),
        new CliCommandParameterDescriptor('waiting-over', 'Only runs waiting longer than this (30m, 1h, 2d)', false, 'string'),
        new CliCommandParameterDescriptor('debug', 'Only debug runs', false, 'boolean'),
        jsonParam,
        ...pagingParams(),
    ];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const result = await this.service.runs(terminalCaller(), { flow: arg(command, 'flow'), status: arg(command, 'status'), waitingFor: arg(command, 'waiting-for') ?? arg(command, 'waitingFor'), waitingOver: arg(command, 'waiting-over') ?? arg(command, 'waitingOver'), ...(flag(command, 'debug') ? { debug: true } : {}), ...pageQuery(page) });
            if (command.args?.json) {
                json(out, result);
                return 0;
            }
            if (result.items.length === 0) {
                out.info('No runs.');
                return 0;
            }
            out.table(
                result.items.map((r) => [r.id, r.flowName + (r.debug ? ' (debug)' : ''), r.status, r.waitingFor ? waitingText(r.waitingFor) : '', r.startedBy?.userName ?? '', r.createdAt, r.completedAt ?? '']),
                [col.code('Run'), col.text('Flow'), col.status('Status', RUN_TONES), col.text('Waiting for'), col.text('Started by'), col.datetime('Created'), col.datetime('Completed')],
                { page, total: result.total, rowCommand: result.items.map((r) => `flows runs show ${r.id}`) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunsShowProcessor extends FlowsProcessor {
    command = 'show';
    readOnly = true;
    description = 'One run with its steps';
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = positional(command)[0];
            if (!id) return fail(out, 'name the run: flows runs show <id>');
            const caller = terminalCaller();
            const run = await this.service.run(caller, id);
            const steps = await this.service.steps(caller, id, { size: 100 });
            if (command.args?.json) {
                json(out, { ...run, steps: steps.items });
                return 0;
            }
            out.heading(`Run ${run.id}`, { icon: 'file' });
            out.keyValue([
                { key: 'Flow', value: `${run.flowName}${run.flowVersion ? ` v${run.flowVersion}` : ' (draft)'}` },
                { key: 'Status', value: run.status },
                { key: 'Created', value: run.createdAt },
                { key: 'Completed', value: run.completedAt ?? '' },
                { key: 'Error', value: run.error ? `${run.error.code}: ${run.error.message}` : '' },
                { key: 'Output', value: run.output === null || run.output === undefined ? '' : JSON.stringify(run.output) },
            ]);
            out.table(
                steps.items.map((s) => [s.seq, s.nodeId, s.type, s.status, s.attempt, s.port ?? '', s.error?.message ?? '']),
                [col.number('#'), col.code('Step'), col.text('Type'), col.status('Status', RUN_TONES), col.number('Attempt'), col.text('Port'), col.text('Error')],
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunsActionProcessor extends FlowsProcessor {
    acceptsValue = true;
    requiredPermissions = [FlowsPermissions.run];
    parameters = [jsonParam];
    constructor(
        service: FlowsService,
        readonly command: 'cancel' | 'retry',
    ) {
        super(service);
    }
    get description(): string {
        return this.command === 'cancel' ? 'Cancels a run (a running step gets the abort signal)' : 'Retries a failed or timed out run from the step that failed';
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = positional(command)[0];
            if (!id) return fail(out, `name the run: flows runs ${this.command} <id>`);
            const result = this.command === 'cancel' ? await this.service.cancel(terminalCaller(), id) : await this.service.retry(terminalCaller(), id);
            if (command.args?.json) json(out, result);
            else out.success(this.command === 'cancel' ? `Run ${id} is being cancelled.` : `Run ${id} is queued again.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunsPruneProcessor extends FlowsProcessor {
    command = 'prune';
    destructive = true;
    description = 'Deletes finished runs older than a duration (needs --yes)';
    requiredPermissions = [FlowsPermissions.admin];
    parameters = [new CliCommandParameterDescriptor('older', 'Older than: 30d, 12h, 90m (at least 1m)', true, 'string'), yesParam, jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const older = arg(command, 'older');
            const ms = older === undefined ? undefined : parseDuration(older);
            if (ms === undefined) return fail(out, '--older must be a duration such as 30d, 12h or 90m');
            if (!flag(command, 'yes')) return fail(out, `this deletes finished runs older than ${older}: add --yes to confirm`);
            const result = await this.service.pruneRuns(terminalCaller(), ms);
            if (command.args?.json) json(out, result);
            else out.success(`${result.removed} run(s) deleted.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunsProcessor extends CliCommandProcessor {
    command = 'runs';
    description = 'Runs: list (default), show, cancel, retry, prune';
    processors: ICliCommandProcessor[];
    private readonly list: RunsListProcessor;
    constructor(service: FlowsService) {
        super();
        this.list = new RunsListProcessor(service);
        this.processors = [this.list, new RunsShowProcessor(service), new RunsActionProcessor(service, 'cancel'), new RunsActionProcessor(service, 'retry'), new RunsPruneProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput, signal?: AbortSignal): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

/**
 * `flows`: `list`, `show`, `validate`, `publish`, `enable`, `disable`, `duplicate`, `delete`, `run`, `steps`, `stats` and
 * `runs [list|show|cancel|retry|prune]`, and the YAML ones: `check`, `export`, `import` (and `show --yaml`).
 */
export class CliFlowsCommandProcessor extends CliCommandProcessor {
    command = 'flows';
    description = 'Flows: automations of triggers, commands, HTTP calls, events and notifications; their versions and runs';
    module = 'flows';
    icon = '🔀';
    processors: ICliCommandProcessor[];
    private readonly list: ListProcessor;

    constructor(service: FlowsService, actions?: FlowActionsService, tasks?: FlowTasksService) {
        super();
        this.list = new ListProcessor(service);
        this.processors = [
            this.list,
            new ShowProcessor(service),
            new ValidateProcessor(service),
            new PublishProcessor(service),
            new EnableProcessor(service, 'enable'),
            new EnableProcessor(service, 'disable'),
            new DuplicateProcessor(service),
            new DeleteProcessor(service),
            new RunProcessor(service),
            new RunsProcessor(service),
            new StepsProcessor(service),
            new StatsProcessor(service),
            new SourcesProcessor(service),
            new CheckProcessor(service),
            new ExportProcessor(service),
            new ImportProcessor(service),
            ...(actions ? [new FlowsActionsProcessor(actions)] : []),
            ...(tasks ? [new FlowsTasksProcessor(tasks)] : []),
        ];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
