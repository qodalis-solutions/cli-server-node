/** The `reports` terminal commands (contract section 12): list, show, run, export, runs, schedules, schedule run. */
import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdPaging,
    col,
    getQdCaller,
    getPositionals,
    hasQdPermission,
    splitShellWords,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { authoringProcessors, fail, scheduleSubProcessors, type AuthoringDeps } from './commands-authoring';
import { formatValue } from './format';
import { ReportError, type ReportChartData, type ReportDefinition, type ReportRun } from './model';
import { ReportsPermissions as P, type ReportsCaller } from './records';
import { SYSTEM_CALLER, type ReportsService } from './service';
import type { ReportsTerminalEnv } from './wizard';

/** The caller of the terminal command being run: the signed-in user, or (a server without sign-in) one who may do everything. */
export function terminalCaller(): ReportsCaller {
    const caller = getQdCaller();
    if (!caller) return SYSTEM_CALLER;
    const can = (p: string) => hasQdPermission(caller.permissions, p);
    return { name: caller.userName, userId: caller.userId, signedIn: true, can, explorer: { userId: caller.userId, userName: caller.userName, hasPermission: can } };
}

const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const paramParam = new CliCommandParameterDescriptor('param', 'A report parameter, key=value (repeat the flag for several; a date range: last-7-days or 2026-12-01..2026-12-08)', false, 'string');
const tzParam = new CliCommandParameterDescriptor('tz', 'IANA time zone of the run (default UTC)', false, 'string');

/** Every `--param key=value` of the command line (the flag may repeat), and `--tz`. */
export function runArgsOf(command: CliProcessCommand): { params: Record<string, unknown>; timeZone: string } {
    const words = splitShellWords(command.rawCommand ?? '');
    const params: Record<string, unknown> = {};
    const add = (pair: string) => {
        const i = pair.indexOf('=');
        if (i <= 0) throw new ReportError(400, 'invalid_parameter', `--param needs key=value, got "${pair}"`, { parameter: pair });
        params[pair.slice(0, i)] = pair.slice(i + 1);
    };
    for (let i = 0; i < words.length; i++) {
        if (words[i] === '--param' && i + 1 < words.length) add(words[++i]);
        else if (words[i].startsWith('--param=')) add(words[i].slice(8));
    }
    const arg = command.args?.param;
    if (Object.keys(params).length === 0 && typeof arg === 'string') add(arg);
    return { params, timeZone: typeof command.args?.tz === 'string' ? command.args.tz : 'UTC' };
}

abstract class ReportsProcessor extends CliCommandProcessor {
    constructor(protected readonly service: ReportsService) {
        super();
    }
}

class ListProcessor extends ReportsProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists reports: id, title, category, origin';
    requiredPermissions = [P.Read];
    parameters = [new CliCommandParameterDescriptor('category', 'Only this category', false, 'string'), new CliCommandParameterDescriptor('q', 'Text in the id, title or description', false, 'string'), jsonParam, ...QdPaging.parameters()];
    examples = [{ command: 'reports list --category Sales', description: 'The Sales reports' }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const page = QdPaging.from(command);
            const args = command.args ?? {};
            const size = page.take;
            const result = await this.service.listReports({ q: args.q ? String(args.q) : undefined, category: args.category ? String(args.category) : undefined, page: Math.floor(page.skip / size) + 1, size: Math.min(100, size) }, terminalCaller());
            if (args.json) {
                out.text(JSON.stringify(result, null, 2));
                return 0;
            }
            if (result.items.length === 0) {
                out.info('No reports.');
                return 0;
            }
            out.table(
                result.items.map((r) => [r.id, r.title, r.category ?? '', r.origin, r.favorite ? '★' : '']),
                [col.code('Id'), col.text('Title'), col.text('Category'), col.text('Origin'), col.text('Fav')],
                { page, total: result.total, rowCommand: result.items.map((r) => `reports show ${r.id}`) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ShowProcessor extends ReportsProcessor {
    command = 'show';
    readOnly = true;
    description = 'Shows a report: parameters, datasets and blocks';
    acceptsValue = true;
    requiredPermissions = [P.Read];
    parameters = [jsonParam];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = getPositionals(command)[0];
            if (!id) return fail(out, 'name the report: reports show <id>');
            const def = await this.service.getReport(id, terminalCaller());
            if (command.args?.json) {
                out.text(JSON.stringify(def, null, 2));
                return 0;
            }
            out.heading(def.title, { icon: 'file' });
            out.keyValue([
                { key: 'Id', value: def.id },
                { key: 'Origin', value: def.origin },
                { key: 'Category', value: def.category ?? '' },
                { key: 'Version', value: String(def.version) },
                { key: 'Description', value: def.description ?? '' },
            ]);
            if (def.parameters.length) {
                out.heading('Parameters', { level: 2 });
                out.table(def.parameters.map((p) => [p.key, p.type, p.required ? 'yes' : '', p.label, p.default === undefined ? '' : typeof p.default === 'object' ? JSON.stringify(p.default) : String(p.default)]), [col.code('Key'), col.text('Type'), col.text('Required'), col.text('Label'), col.text('Default')]);
            }
            out.heading('Datasets', { level: 2 });
            out.table(def.datasets.map((d) => [d.id, d.source.provider, d.source.source]), [col.code('Id'), col.text('Provider'), col.text('Source')]);
            out.heading('Blocks', { level: 2 });
            out.table(def.blocks.map((b) => [b.id, b.type, 'dataset' in b ? b.dataset : '', b.title ?? '']), [col.code('Id'), col.text('Type'), col.text('Dataset'), col.text('Title')]);
            out.actions([{ label: 'Run it', command: `reports run ${def.id}` }]);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

function chartOutput(out: ICliOutput, id: string, title: string | undefined, data: ReportChartData): void {
    const first = data.series[0];
    if (!first) return;
    const label = (c: string | number) => (data.xType === 'date' ? String(c).slice(0, 10) : String(c));
    if (data.kind === 'line' || data.kind === 'area' || data.kind === 'scatter') {
        out.sparkline(first.values.map((v) => v ?? 0), { title: title ?? first.label });
        return;
    }
    out.bar(data.categories.map((c, i) => ({ label: label(c), value: first.values[i] ?? 0 })), { title: title ?? first.label });
    void id;
}

/** Writes a run to the terminal: stats, tables and charts in block order. */
export function writeRun(out: ICliOutput, run: ReportRun, def: ReportDefinition, maxRows = 50): void {
    out.heading(run.reportTitle, { icon: 'file' });
    out.keyValue([
        { key: 'Run', value: run.id },
        { key: 'Started', value: run.startedAt },
        { key: 'Status', value: run.status },
        { key: 'Duration', value: `${run.duration} ms` },
        ...def.parameters.map((p) => ({ key: p.label || p.key, value: run.params[p.key] === null || run.params[p.key] === undefined ? '' : typeof run.params[p.key] === 'object' ? JSON.stringify(run.params[p.key]) : String(run.params[p.key]) })),
    ]);
    for (const [id, d] of Object.entries(run.datasets)) if (d.error) out.error(`${id}: ${d.error.message}`);
    for (const b of def.blocks) {
        const title = b.title;
        if (b.type === 'stat') {
            const s = run.stats[b.id];
            const col0 = run.datasets[b.dataset]?.columns.find((c) => c.key === b.value);
            const value = s && s.value !== null ? formatValue(s.value, b.format, col0, run.timeZone) : '–';
            const change = s?.change !== undefined && s.change !== null ? ` (${s.change >= 0 ? '+' : ''}${Math.round(s.change * 1000) / 10}% vs previous period)` : '';
            out.keyValue([{ key: b.label ?? title ?? b.value, value: `${value}${change}` }]);
            if (s?.sparkline?.length) out.sparkline(s.sparkline);
        } else if (b.type === 'table') {
            const d = run.datasets[b.dataset];
            if (!d || d.error) continue;
            if (title) out.heading(title, { level: 2 });
            const shown = (b.columns?.length ? b.columns.map((k) => d.columns.findIndex((c) => c.key === k)).filter((i) => i >= 0) : d.columns.map((_c, i) => i).filter((i) => !d.columns[i].hidden)) as number[];
            out.table(
                d.rows.slice(0, maxRows).map((r) => shown.map((i) => formatValue(r[i], undefined, d.columns[i], run.timeZone))),
                shown.map((i) => col.text(d.columns[i].label ?? d.columns[i].key)),
            );
            if (d.rowCount > maxRows) out.info(`Showing ${maxRows} of ${d.rowCount} rows; export the report for all of them.`);
        } else if (b.type === 'chart') {
            const data = run.charts[b.id];
            if (data) chartOutput(out, b.id, title, data);
        } else if (b.type === 'text') {
            const t = run.texts[b.id];
            if (t) out.text(t);
        }
    }
}

class RunProcessor extends ReportsProcessor {
    command = 'run';
    description = 'Runs a report and shows its stats, tables and charts';
    acceptsValue = true;
    requiredPermissions = [P.Run];
    parameters = [paramParam, tzParam, jsonParam];
    examples = [{ command: 'reports run sales --param range=last-30-days --tz Europe/Chisinau', description: 'Sales for the last 30 days' }];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = getPositionals(command)[0];
            if (!id) return fail(out, 'name the report: reports run <id> [--param key=value]...');
            const caller = terminalCaller();
            const { params, timeZone } = runArgsOf(command);
            const def = await this.service.getReport(id, caller);
            const run = await this.service.runReportById(id, { params, timeZone }, caller);
            if (command.args?.json) {
                out.text(JSON.stringify(run, null, 2));
                return run.status === 'failed' ? 1 : 0;
            }
            writeRun(out, run, def);
            return run.status === 'failed' ? 1 : 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ExportProcessor extends ReportsProcessor {
    command = 'export';
    description = 'Exports a report (csv, json, html, svg, and xlsx, pdf, png with their plugins) and answers a download link';
    acceptsValue = true;
    requiredPermissions = [P.Run];
    parameters = [
        new CliCommandParameterDescriptor('format', 'csv, json, html, svg, xlsx, pdf or png', true, 'string'),
        new CliCommandParameterDescriptor('dataset', 'csv: one dataset', false, 'string'),
        new CliCommandParameterDescriptor('block', 'svg, png: one chart block', false, 'string'),
        paramParam,
        tzParam,
    ];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = getPositionals(command)[0];
            const format = command.args?.format ? String(command.args.format) : '';
            if (!id || !format) return fail(out, 'usage: reports export <id> --format csv|json|html|svg|xlsx|pdf|png [--param key=value]... [--dataset id] [--block id]');
            const caller = terminalCaller();
            const { params, timeZone } = runArgsOf(command);
            const result = await this.service.exportReportOrQueue(id, { format, params, timeZone, dataset: command.args?.dataset ? String(command.args.dataset) : undefined, block: command.args?.block ? String(command.args.block) : undefined }, caller);
            if ('queued' in result) {
                // This process cannot make the format: a worker does, and the file is waited for here
                const progress = out.progress(`Waiting for the worker to make the ${format} file`);
                const view = await this.service.waitForRun(result.queued.runId, caller, this.service.handoffWaitMs);
                if (view.status === 'failed') {
                    progress.fail('The export failed');
                    return fail(out, view.error?.message ?? 'the export failed');
                }
                if (view.status !== 'done' || !view.file) {
                    progress.fail('The worker did not finish in time');
                    out.info(`The export keeps running; its run id is ${result.queued.runId} (reports run-status ${result.queued.runId}).`);
                    return 1;
                }
                progress.done('The worker made the file');
                out.success(`Exported ${view.file.name} (${view.file.size} bytes).`);
                out.link(view.file.url, view.file.name);
                out.info(`The link works without signing in until ${view.file.expiresAt}.`);
                return 0;
            }
            const file = result.file;
            const link = await this.service.createLink(id, file.run.id, { format }, caller);
            out.success(`Exported ${file.name} (${file.bytes.length} bytes).`);
            out.link(link.url, file.name);
            out.info(`The link works without signing in until ${link.expiresAt}.`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunStatusProcessor extends ReportsProcessor {
    command = 'run-status';
    readOnly = true;
    description = 'How a run handed to a worker is going (queued, running, done with its link, failed)';
    acceptsValue = true;
    requiredPermissions = [P.Read];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const runId = getPositionals(command)[0];
            if (!runId) return fail(out, 'usage: reports run-status <run-id>');
            const view = await this.service.runStatus(runId, terminalCaller());
            if (view.status === 'failed') return fail(out, view.error?.message ?? 'the run failed');
            out.info(`Run ${view.runId}: ${view.status}.`);
            if (view.file) out.link(view.file.url, view.file.name);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class RunsProcessor extends ReportsProcessor {
    command = 'runs';
    readOnly = true;
    description = 'The stored runs of a report, newest first';
    acceptsValue = true;
    requiredPermissions = [P.Read];
    parameters = [jsonParam, ...QdPaging.parameters()];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = getPositionals(command)[0];
            if (!id) return fail(out, 'name the report: reports runs <id>');
            const page = QdPaging.from(command);
            const result = await this.service.listRuns(id, { page: Math.floor(page.skip / page.take) + 1, size: Math.min(100, page.take) }, terminalCaller());
            if (command.args?.json) {
                out.text(JSON.stringify(result, null, 2));
                return 0;
            }
            if (result.items.length === 0) {
                out.info('No runs.');
                return 0;
            }
            out.table(result.items.map((r) => [r.id, r.startedAt, r.status, r.trigger, r.user ?? '', r.duration]), [col.code('Id'), col.datetime('Started'), col.text('Status'), col.text('Trigger'), col.text('User'), col.number('ms')], { page, total: result.total });
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class SchedulesProcessor extends ReportsProcessor {
    command = 'schedules';
    readOnly = true;
    description = 'The schedules of a report (reports schedules <id>), and add, rm, enable, disable, run';
    acceptsValue = true;
    requiredPermissions = [P.Schedule];
    parameters = [jsonParam];
    processors: ICliCommandProcessor[];

    constructor(service: ReportsService, deps: AuthoringDeps) {
        super(service);
        this.processors = scheduleSubProcessors(service, deps);
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = getPositionals(command)[0];
            if (!id) return fail(out, 'name the report: reports schedules <id>');
            const items = await this.service.listSchedules(id, terminalCaller());
            if (command.args?.json) {
                out.text(JSON.stringify(items, null, 2));
                return 0;
            }
            if (items.length === 0) {
                out.info('No schedules.');
                return 0;
            }
            out.table(items.map((s) => [s.id, s.name, s.cron, s.timeZone, s.formats.join(','), s.enabled ? 'yes' : 'no', s.lastRunAt ?? '', s.lastStatus ?? '']), [col.code('Id'), col.text('Name'), col.code('Cron'), col.text('Time zone'), col.text('Formats'), col.text('Enabled'), col.datetime('Last run'), col.text('Last status')]);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ScheduleRunProcessor extends ReportsProcessor {
    command = 'run';
    description = 'Runs a schedule now: the report, its files and the delivery';
    acceptsValue = true;
    requiredPermissions = [P.Schedule];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const [reportId, scheduleId] = getPositionals(command);
            if (!reportId || !scheduleId) return fail(out, 'usage: reports schedule run <report-id> <schedule-id>');
            const run = await this.service.runScheduleNow(reportId, scheduleId, terminalCaller());
            if ('queued' in run) {
                out.success(`Queued: runs in the worker (run ${run.runId}).`);
                return 0;
            }
            out.success(`Ran ${run.reportTitle}: ${run.status} (run ${run.id}).`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class ScheduleProcessor extends ReportsProcessor {
    command = 'schedule';
    description = 'Schedule actions: run <report-id> <schedule-id>';
    processors: ICliCommandProcessor[];
    constructor(service: ReportsService) {
        super(service);
        this.processors = [new ScheduleRunProcessor(service)];
    }
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.info('Usage: reports schedule run <report-id> <schedule-id>');
        return 0;
    }
}

class OriginsReloadProcessor extends ReportsProcessor {
    command = 'reload';
    readOnly = false;
    description = 'Reloads a definition source now (reports origins reload <id>)';
    acceptsValue = true;
    requiredPermissions = [P.Admin];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const id = getPositionals(command)[0];
            if (!id) return fail(out, 'usage: reports origins reload <source-id>');
            const info = await this.service.reloadDefinitionSource(id, terminalCaller());
            out.success(`Reloaded ${info.id}: ${info.reports} report(s).`);
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

class OriginsProcessor extends ReportsProcessor {
    command = 'origins';
    readOnly = true;
    description = 'Lists the report definition sources (code, plugins, configuration, files, ...) with their state; `origins reload <id>` reloads one';
    requiredPermissions = [P.Admin];
    parameters = [jsonParam];
    processors: ICliCommandProcessor[];
    constructor(service: ReportsService) {
        super(service);
        this.processors = [new OriginsReloadProcessor(service)];
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const sources = this.service.listDefinitionSources(terminalCaller());
            if (command.args?.json) {
                out.text(JSON.stringify(sources, null, 2));
                return 0;
            }
            out.table(
                sources.map((s) => [s.id, s.title, s.kind, s.mode, String(s.reports), s.lastLoadedAt ?? '', s.error ?? '']),
                [col.code('Id'), col.text('Title'), col.text('Kind'), col.text('Mode'), col.text('Reports'), col.text('Loaded'), col.text('Error')],
                { rowCommand: sources.map((s) => (s.kind === 'code' || s.kind === 'plugins' ? `reports origins` : `reports origins reload ${s.id}`)) },
            );
            return 0;
        } catch (err) {
            return fail(out, err);
        }
    }
}

/** `reports`: `list`, `show`, `run`, `export`, `runs`, `schedules`, `schedule run`, and the authoring commands (`create`, `edit`, `set`, `params`, `datasets`, `blocks`, `import`, `definition`, `duplicate`, `rm`, `preview`). */
export class CliReportsCommandProcessor extends CliCommandProcessor {
    command = 'reports';
    description = 'Reports: run, export and schedule reports';
    module = 'reports';
    icon = '📊';
    processors: ICliCommandProcessor[];
    private readonly list: ListProcessor;

    constructor(service: ReportsService, env: ReportsTerminalEnv = {}) {
        super();
        const deps: AuthoringDeps = { caller: terminalCaller, env, writeRun };
        this.list = new ListProcessor(service);
        this.processors = [this.list, new ShowProcessor(service), new RunProcessor(service), new ExportProcessor(service), new RunStatusProcessor(service), new RunsProcessor(service), new SchedulesProcessor(service, deps), new ScheduleProcessor(service), new OriginsProcessor(service), ...authoringProcessors(service, deps)];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}
