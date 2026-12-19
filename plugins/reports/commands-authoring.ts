/**
 * `reports create|edit|set|params|datasets|blocks|import|definition|duplicate|rm|preview` and `reports schedules add|rm|enable|disable|run`
 * (contract section 12, "Creating and editing from the terminal"): wizards over the steps of `wizard.ts`.
 */
import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliPromptUnavailableError,
    CliSessionUnavailableError,
    getPositionals,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/cli-server-abstractions';
import { allFlags, CRON_PRESETS, flagGroups, hasFlag, listOf, moveBlock, type Flag } from './authoring';
import { ReportError, type ReportBlock, type ReportDefinition, type ReportRun } from './model';
import type { ReportSchedule, ReportsCaller } from './records';
import { ReportsPermissions as P } from './records';
import type { ReportsService } from './service';
import {
    blocksStep,
    buildBlock,
    Cancelled,
    datasetsStep,
    definitionOf,
    detailsStep,
    emptyDraft,
    addDataset,
    parameterPrompts,
    parametersStep,
    permissionStep,
    summaryOf,
    Wizard,
    readStorageFile,
    type Draft,
    type ReportsTerminalEnv,
} from './wizard';

const errorText = (err: unknown) => {
    if (err instanceof ReportError) {
        const path = err.extra.path;
        return typeof path === 'string' && path ? `${path}: ${err.message}` : err.message;
    }
    return err instanceof Error ? err.message : String(err);
};

/** `Error: <path>: <message>` for a definition error, else `Error: <message>`; exit code 1. */
export function fail(out: ICliOutput, err: unknown): number {
    out.error(`Error: ${errorText(err)}`);
    return 1;
}

/** What the processors get from the command module. */
export interface AuthoringDeps {
    caller(): ReportsCaller;
    env: ReportsTerminalEnv;
    writeRun(out: ICliOutput, run: ReportRun, def: ReportDefinition): void;
}

const yes = new CliCommandParameterDescriptor('yes', 'Do not ask for confirmation', false, 'boolean');
const str = (name: string, description: string, required = false) => new CliCommandParameterDescriptor(name, description, required, 'string');

const detailParams = [
    str('id', 'The report id'),
    str('title', 'The title'),
    str('category', 'The category (empty: none)'),
    str('description', 'The description'),
    str('required-permission', 'The permission needed to open the report (a name of the permission catalog; none: nobody extra)'),
    str('icon', 'An icon name'),
];
const paramFlags = [str('param-def', 'A parameter, key:type[:default] (repeat the flag; key* is required; types: string number integer boolean date datetime dateRange enum multiEnum)'), str('param-options', 'Options of an enum or multiEnum parameter, key=a,b=Label (a value alone, or value=Label; repeat the flag for more parameters)')];
const datasetFlags = [
    str('dataset', 'Starts a dataset: its id (repeat the flag for more; the flags below belong to the dataset before them)'),
    str('provider', 'Data provider'),
    str('source', 'Source of the provider'),
    str('query', 'A query in the source language'),
    str('query-file', 'A file with the query (the filesystem plugin)'),
    str('table', 'Visual builder: the table (schema.table)'),
    str('column', 'Visual builder: column[:aggregate|bucket][:name] (repeat the flag)'),
    str('where', 'Visual builder: "column op value|@param" (repeat the flag)'),
    str('order', 'Visual builder: column[:desc]'),
    str('limit', 'Visual builder: row limit'),
    str('map', 'queryParam=reportParam (repeat the flag)'),
    new CliCommandParameterDescriptor('no-preview', 'Do not show the first rows of each dataset', false, 'boolean'),
];
const blockFlags = [
    str('block', 'Starts a block: its id (repeat the flag for more; the flags below belong to the block before them)'),
    str('type', 'stat, table, chart or text'),
    str('on', 'The dataset of the block'),
    str('kind', 'chart: line, area, bar, donut, scatter or combo'),
    str('x', 'chart: the X column'),
    str('y', 'chart: series, column[:aggregate] (repeat the flag or separate with commas)'),
    str('split', 'chart: split the series by this column'),
    str('bucket', 'chart: hour, day, week, month, quarter or year'),
    str('format', 'stat, chart: the value format'),
    str('value', 'stat: the value column'),
    str('aggregate', 'stat: sum, avg, count, min, max, first or last'),
    str('label', 'stat: the label'),
    str('columns', 'table: the columns to show, comma separated'),
    str('sort', 'table: column[:desc]'),
    str('markdown', 'text: the markdown'),
    str('block-title', 'The block title'),
    str('width', 'Width in columns, 1 to 12'),
    new CliCommandParameterDescriptor('no-blocks', 'Do not add the suggested blocks', false, 'boolean'),
];

abstract class AuthoringProcessor extends CliCommandProcessor {
    constructor(
        protected readonly service: ReportsService,
        protected readonly deps: AuthoringDeps,
    ) {
        super();
    }

    protected wizard(command: CliProcessCommand, out: ICliOutput): Wizard {
        return new Wizard(this.service, this.deps.caller(), command, out, this.deps.env);
    }

    /** Runs the body: a definition or usage problem is the `Error:` line, a cancelled prompt `Cancelled.`; unanswerable prompts end the command through the framework. */
    protected async guard(out: ICliOutput, body: () => Promise<number | void>): Promise<number> {
        try {
            return (await body()) ?? 0;
        } catch (err) {
            if (err instanceof Cancelled) {
                out.info('Cancelled.');
                return 1;
            }
            if (err instanceof CliPromptUnavailableError || err instanceof CliSessionUnavailableError) throw err;
            return fail(out, err);
        }
    }

    /** Loads a report for editing as a draft (without the engine's stamps). */
    protected async load(w: Wizard, id: string): Promise<{ def: ReportDefinition; draft: Draft }> {
        const def = await this.service.getReport(id, w.caller);
        const { origin: _o, createdAt: _c, updatedAt: _u, updatedBy: _b, ...rest } = def;
        return { def, draft: structuredClone(rest) as Draft };
    }

    protected async save(w: Wizard, out: ICliOutput, draft: Draft): Promise<ReportDefinition> {
        const saved = await this.service.updateReport(draft.id!, definitionOf(draft), w.caller);
        out.success(`Saved ${saved.id} (version ${saved.version}).`);
        return saved;
    }

    protected idOf(command: CliProcessCommand, usageText: string): string {
        const id = getPositionals(command)[0];
        if (!id) throw ReportError.of('invalid_parameter', `name the report: ${usageText}`);
        return id;
    }
}

// ------------------------------------------------------------------------------------------------ create

class CreateProcessor extends AuthoringProcessor {
    command = 'create';
    description = 'Creates a report with a wizard (every step is a flag too: scripts run it without prompts)';
    requiredPermissions = [P.Write];
    parameters = [...detailParams, ...paramFlags, ...datasetFlags, ...blockFlags, yes];
    examples = [
        { command: 'reports create', description: 'The wizard' },
        { command: 'reports create --id sales --title Sales --provider data-explorer --source main --query "select day, amount from sales" --yes', description: 'Without prompts' },
    ];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const d = emptyDraft();
            await detailsStep(w, d, { editing: false });
            await parametersStep(w, d);
            await datasetsStep(w, d);
            await blocksStep(w, d);
            out.heading('Summary', { level: 2 });
            out.keyValue(summaryOf(d));
            if (!(await out.confirm(`Create the report "${d.title}"?`, { flag: 'yes' }))) {
                out.info('Not created.');
                return 1;
            }
            const saved = await this.service.createReport(definitionOf(d), w.caller);
            out.success(`Created ${saved.id}.`);
            out.text(`Run it with: reports run ${saved.id}`);
            out.actions([{ label: 'Run it', command: `reports run ${saved.id}` }]);
        });
    }
}

// ------------------------------------------------------------------------------------------------ edit

class EditProcessor extends AuthoringProcessor {
    command = 'edit';
    description = 'Edits a report with a menu: details, parameters, datasets, blocks, layout';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = [yes];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const id = this.idOf(command, 'reports edit <id>');
            if (!out.interactive) throw ReportError.of('invalid_parameter', 'reports edit needs an interactive terminal; script it with reports set, params, datasets and blocks');
            const { draft } = await this.load(w, id);
            const s = w.scoped([]);
            const pick = (name: string, message: string, options: { label: string; value: string }[]) => s.choose(name, message, options, { required: true, single: false })!;
            let changed = false;
            for (;;) {
                const what = await pick('edit', `Edit "${draft.title}"`, [
                    { label: 'Details (title, category, description, permission)', value: 'details' },
                    { label: 'Parameters', value: 'parameters' },
                    { label: 'Datasets', value: 'datasets' },
                    { label: 'Blocks', value: 'blocks' },
                    { label: 'Layout (width, order)', value: 'layout' },
                    { label: changed ? 'Save and finish' : 'Finish', value: 'done' },
                    { label: 'Discard changes', value: 'discard' },
                ]);
                if (what === 'discard') {
                    out.info('Nothing saved.');
                    return 0;
                }
                if (what === 'done') break;
                try {
                    changed = (await this.section(s, draft, what as string)) || changed;
                } catch (err) {
                    if (err instanceof Cancelled) continue;
                    if (err instanceof ReportError) out.error(`Error: ${errorText(err)}`);
                    else throw err;
                }
            }
            if (changed) await this.save(w, out, draft);
            else out.info('Nothing changed.');
        });
    }

    private async section(w: Wizard, d: Draft, what: string): Promise<boolean> {
        const choose = async (message: string, options: { label: string; value: string }[]): Promise<string> => (await w.choose('action', message, options, { required: true, single: false }))!;
        const ids = (items: { id?: string; key?: string }[]) => items.map((i) => ({ label: (i.id ?? i.key)!, value: (i.id ?? i.key)! }));
        if (what === 'details') {
            await detailsStep(w, d, { editing: true });
            return true;
        }
        if (what === 'parameters') {
            const a = await choose('Parameters', [{ label: 'Add one', value: 'add' }, ...(d.parameters.length ? [{ label: 'Edit one', value: 'edit' }, { label: 'Remove one', value: 'rm' }] : []), { label: 'Back', value: 'back' }]);
            if (a === 'add') d.parameters.push(await parameterPrompts(w));
            else if (a === 'edit' || a === 'rm') {
                const key = await choose('Which parameter?', ids(d.parameters));
                if (a === 'rm') d.parameters = d.parameters.filter((p) => p.key !== key);
                else {
                    const at = d.parameters.findIndex((p) => p.key === key);
                    d.parameters[at] = await parameterPrompts(w, d.parameters[at]);
                }
            }
            return a !== 'back';
        }
        if (what === 'datasets') {
            const a = await choose('Datasets', [{ label: 'Add one', value: 'add' }, ...(d.datasets.length ? [{ label: 'Edit one', value: 'edit' }, { label: 'Remove one', value: 'rm' }] : []), { label: 'Back', value: 'back' }]);
            if (a === 'add') await addDataset(w, d, '');
            else if (a === 'edit' || a === 'rm') {
                const id = await choose('Which dataset?', ids(d.datasets));
                if (a === 'rm') d.datasets = d.datasets.filter((x) => x.id !== id);
                else await addDataset(w, d, id, d.datasets.find((x) => x.id === id));
            }
            return a !== 'back';
        }
        if (what === 'blocks') {
            const a = await choose('Blocks', [{ label: 'Add one', value: 'add' }, ...(d.blocks.length ? [{ label: 'Edit one', value: 'edit' }, { label: 'Move one', value: 'move' }, { label: 'Remove one', value: 'rm' }] : []), { label: 'Back', value: 'back' }]);
            if (a === 'add') d.blocks.push(await buildBlock(w, d, ''));
            else if (a !== 'back') {
                const id = await choose('Which block?', ids(d.blocks));
                if (a === 'rm') d.blocks = d.blocks.filter((b) => b.id !== id);
                else if (a === 'edit') {
                    const at = d.blocks.findIndex((b) => b.id === id);
                    d.blocks[at] = await buildBlock(w, d, id, d.blocks[at]);
                } else if (a === 'move') {
                    const ref = await choose('Place it before', [...ids(d.blocks.filter((b) => b.id !== id)), { label: '(the end)', value: '' }]);
                    d.blocks = ref ? moveBlock(d.blocks, id, { before: ref }) : moveBlock(d.blocks, id, { to: d.blocks.length });
                }
            }
            return a !== 'back';
        }
        // layout
        if (d.blocks.length === 0) return false;
        const id = await choose('Which block?', ids(d.blocks));
        const act = await choose('Layout', [{ label: 'Width', value: 'width' }, { label: 'Move', value: 'move' }]);
        if (act === 'width') {
            const width = await w.text('width', `Width of ${id}, 1 to 12`, { required: true, validate: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 12 ? undefined : 'a whole number from 1 to 12') });
            d.blocks = d.blocks.map((b) => (b.id === id ? { ...b, width: Number(width) } : b)) as ReportBlock[];
        } else {
            const ref = await choose('Place it before', [...ids(d.blocks.filter((b) => b.id !== id)), { label: '(the end)', value: '' }]);
            d.blocks = ref ? moveBlock(d.blocks, id, { before: ref }) : moveBlock(d.blocks, id, { to: d.blocks.length });
        }
        return true;
    }
}

// ------------------------------------------------------------------------------------------------ scriptable edits

class SetProcessor extends AuthoringProcessor {
    command = 'set';
    description = 'Changes the details of a report: title, category, description, permission, icon';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = detailParams.filter((p) => p.name !== 'id');

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const { draft } = await this.load(w, this.idOf(command, 'reports set <id> --title ... --category ...'));
            const flags = w.flags;
            if (!['title', 'category', 'description', 'required-permission', 'icon'].some((n) => hasFlag(flags, n))) throw ReportError.of('invalid_parameter', 'nothing to change: pass --title, --category, --description, --required-permission or --icon');
            const set = (name: string) => w.value(name);
            if (set('title') !== undefined) draft.title = set('title');
            if (set('category') !== undefined) draft.category = set('category') || undefined;
            if (set('description') !== undefined) draft.description = set('description') || undefined;
            if (set('icon') !== undefined) draft.icon = set('icon') || undefined;
            if (hasFlag(flags, 'required-permission')) draft.requiredPermission = await permissionStep(w, draft.requiredPermission);
            await this.save(w, out, draft);
        });
    }
}

class ParamsAddProcessor extends AuthoringProcessor {
    command = 'add';
    description = 'Adds parameters to a report';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = paramFlags;
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const { draft } = await this.load(w, this.idOf(command, 'reports params add <id> --param-def key:type[:default]'));
            const before = draft.parameters.length;
            await parametersStep(w, draft);
            if (draft.parameters.length === before) throw ReportError.of('invalid_parameter', '--param-def is required (key:type[:default])');
            await this.save(w, out, draft);
        });
    }
}

class ParamsRmProcessor extends AuthoringProcessor {
    command = 'rm';
    description = 'Removes a parameter: reports params rm <id> <key>';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const [id, key] = getPositionals(command);
            if (!id || !key) throw ReportError.of('invalid_parameter', 'usage: reports params rm <id> <key>');
            const { draft } = await this.load(w, id);
            if (!draft.parameters.some((p) => p.key === key)) throw ReportError.of('not_found', `the report has no parameter "${key}"`);
            draft.parameters = draft.parameters.filter((p) => p.key !== key);
            await this.save(w, out, draft);
        });
    }
}

class GroupProcessor extends CliCommandProcessor {
    constructor(
        readonly command: string,
        readonly description: string,
        readonly processors: ICliCommandProcessor[],
        private readonly hint: string,
    ) {
        super();
    }
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.info(`Usage: ${this.hint}`);
        return 0;
    }
}

class DatasetsAddProcessor extends AuthoringProcessor {
    command = 'add';
    description = 'Adds a dataset to a report (a wizard; every step is a flag)';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = datasetFlags;
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const { draft } = await this.load(w, this.idOf(command, 'reports datasets add <id> --dataset <dataset-id> --provider ... --source ...'));
            const before = draft.datasets.length;
            await datasetsStep(w, draft);
            if (draft.datasets.length === before) throw ReportError.of('invalid_parameter', '--provider and --source are required (and --query, or --table with --column)');
            await this.save(w, out, draft);
        });
    }
}

class DatasetsEditProcessor extends AuthoringProcessor {
    command = 'edit';
    description = 'Changes a dataset: reports datasets edit <id> <dataset-id> [flags of datasets add]';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = datasetFlags;
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const [id, dsId] = getPositionals(command);
            if (!id || !dsId) throw ReportError.of('invalid_parameter', 'usage: reports datasets edit <id> <dataset-id> [--provider ...] [--source ...] [--query ...]');
            const { draft } = await this.load(w, id);
            const base = draft.datasets.find((d) => d.id === dsId);
            if (!base) throw ReportError.of('not_found', `the report has no dataset "${dsId}"`);
            await addDataset(w, draft, dsId, base);
            await this.save(w, out, draft);
        });
    }
}

class DatasetsRmProcessor extends AuthoringProcessor {
    command = 'rm';
    description = 'Removes a dataset: reports datasets rm <id> <dataset-id>';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const [id, dsId] = getPositionals(command);
            if (!id || !dsId) throw ReportError.of('invalid_parameter', 'usage: reports datasets rm <id> <dataset-id>');
            const { draft } = await this.load(w, id);
            if (!draft.datasets.some((d) => d.id === dsId)) throw ReportError.of('not_found', `the report has no dataset "${dsId}"`);
            draft.datasets = draft.datasets.filter((d) => d.id !== dsId);
            await this.save(w, out, draft);
        });
    }
}

class BlocksAddProcessor extends AuthoringProcessor {
    command = 'add';
    description = 'Adds a block to a report (a wizard; every step is a flag)';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = blockFlags;
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const { draft } = await this.load(w, this.idOf(command, 'reports blocks add <id> --block <block-id> --type table --on <dataset>'));
            const { before, groups } = flagGroups(w.flags, 'block');
            const given = groups[0]?.id ?? '';
            draft.blocks.push(await buildBlock(w.scoped([...before, ...(groups[0]?.flags ?? [])]), draft, given));
            await this.save(w, out, draft);
        });
    }
}

class BlocksEditProcessor extends AuthoringProcessor {
    command = 'edit';
    description = 'Changes a block: reports blocks edit <id> <block-id> [flags of blocks add]';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = blockFlags;
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const [id, blockId] = getPositionals(command);
            if (!id || !blockId) throw ReportError.of('invalid_parameter', 'usage: reports blocks edit <id> <block-id> [--type ...] [--on ...]');
            const { draft } = await this.load(w, id);
            const at = draft.blocks.findIndex((b) => b.id === blockId);
            if (at < 0) throw ReportError.of('not_found', `the report has no block "${blockId}"`);
            const base = draft.blocks[at];
            // without prompts the flags change the block, so what they do not mention stays: the flags default to the block's own values
            const flags: Flag[] = w.interactive ? w.flags : [...blockFlagsOf(base), ...w.flags];
            draft.blocks[at] = await buildBlock(w.scoped(flags), draft, blockId, base);
            await this.save(w, out, draft);
        });
    }
}

/** A block as the flags that would make it (the defaults of a scripted edit). */
function blockFlagsOf(b: ReportBlock): Flag[] {
    const f: Flag[] = [{ name: 'type', value: b.type }];
    const add = (name: string, value: unknown) => {
        if (value !== undefined && value !== null && value !== '') f.push({ name, value: value === true ? true : String(value) });
    };
    if ('dataset' in b) add('on', b.dataset);
    add('block-title', b.title);
    add('width', b.width);
    if (b.type === 'table') {
        add('columns', b.columns?.join(','));
        add('sort', b.sort ? `${b.sort.column}${b.sort.desc ? ':desc' : ''}` : undefined);
        add('page-size', b.pageSize);
    } else if (b.type === 'stat') {
        add('value', b.value);
        add('aggregate', b.aggregate);
        add('label', b.label);
        add('format', b.format);
        if (b.compare) f.push({ name: 'compare', value: true });
    } else if (b.type === 'chart') {
        add('kind', b.chart.kind);
        add('x', b.chart.x);
        for (const s of b.chart.series) f.push({ name: 'y', value: s.aggregate ? `${s.column}:${s.aggregate}` : s.column });
        add('bucket', b.chart.bucket);
        add('split', b.chart.splitBy);
        add('format', b.chart.yFormat);
        add('limit', b.chart.limit);
        if (b.chart.stacked) f.push({ name: 'stacked', value: true });
        if (b.chart.horizontal) f.push({ name: 'horizontal', value: true });
        if (b.chart.percent) f.push({ name: 'percent', value: true });
    } else add('markdown', b.markdown);
    return f;
}

class BlocksRmProcessor extends AuthoringProcessor {
    command = 'rm';
    description = 'Removes a block: reports blocks rm <id> <block-id>';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const [id, blockId] = getPositionals(command);
            if (!id || !blockId) throw ReportError.of('invalid_parameter', 'usage: reports blocks rm <id> <block-id>');
            const { draft } = await this.load(w, id);
            if (!draft.blocks.some((b) => b.id === blockId)) throw ReportError.of('not_found', `the report has no block "${blockId}"`);
            draft.blocks = draft.blocks.filter((b) => b.id !== blockId);
            await this.save(w, out, draft);
        });
    }
}

class BlocksMoveProcessor extends AuthoringProcessor {
    command = 'move';
    description = 'Moves a block: reports blocks move <id> <block-id> --to <position, from 1> | --before <block> | --after <block>';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = [str('to', 'The new position, from 1'), str('before', 'Place it before this block'), str('after', 'Place it after this block')];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const [id, blockId] = getPositionals(command);
            if (!id || !blockId) throw ReportError.of('invalid_parameter', 'usage: reports blocks move <id> <block-id> --to <position> | --before <block> | --after <block>');
            const to = w.value('to');
            const before = w.value('before');
            const after = w.value('after');
            if (to === undefined && before === undefined && after === undefined) throw ReportError.of('invalid_parameter', '--to, --before or --after is required');
            const { draft } = await this.load(w, id);
            draft.blocks = moveBlock(draft.blocks, blockId, { ...(to !== undefined ? { to: Number(to) - 1 } : {}), ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) });
            await this.save(w, out, draft);
        });
    }
}

// ------------------------------------------------------------------------------------------------ import, definition, duplicate, rm, preview

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:)/i;

class ImportProcessor extends AuthoringProcessor {
    command = 'import';
    description = 'Imports a report definition from JSON text, a file of the file storage or an https URL';
    requiredPermissions = [P.Write];
    parameters = [str('json', 'The definition as JSON text'), str('url', 'An https URL of a definition'), str('file', "A file with the definition, read through the server's file storage"), new CliCommandParameterDescriptor('overwrite', 'Replace a report with the same id', false, 'boolean')];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const json = w.value('json');
            const url = w.value('url');
            const file = w.value('file');
            let text: string;
            if (json !== undefined) text = json;
            else if (url !== undefined) text = await fetchDefinition(url);
            else if (file !== undefined) text = await readStorageFile(w, file, 'file');
            else {
                if (!w.interactive) throw ReportError.of('invalid_parameter', '--json (a definition), --url (an https URL) or --file is required');
                text = await w.lines('Definition JSON');
            }
            let definition: unknown;
            try {
                definition = JSON.parse(text);
            } catch {
                throw ReportError.of('invalid_definition', 'the definition is not valid JSON', { path: '' });
            }
            const saved = await this.service.importReport({ definition, overwrite: hasFlag(w.flags, 'overwrite') }, w.caller);
            out.success(`Imported ${saved.id} (version ${saved.version}).`);
            out.text(`Run it with: reports run ${saved.id}`);
        });
    }
}

/** Downloads a definition: https only, no private hosts, 1 MB, 15 seconds. */
async function fetchDefinition(url: string): Promise<string> {
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        throw ReportError.of('invalid_parameter', `--url is not a URL: ${url}`);
    }
    if (u.protocol !== 'https:') throw ReportError.of('invalid_parameter', '--url must be an https URL');
    if (PRIVATE_HOST.test(u.hostname)) throw ReportError.of('invalid_parameter', '--url may not point to a local or private address');
    const res = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json' } });
    if (!res.ok) throw ReportError.of('invalid_parameter', `--url answered ${res.status}`);
    const text = await res.text();
    if (text.length > 1_000_000) throw ReportError.of('invalid_parameter', 'the definition is larger than 1 MB');
    return text;
}

class DefinitionProcessor extends AuthoringProcessor {
    command = 'definition';
    description = 'Prints the JSON definition of a report (to copy, save or import elsewhere)';
    acceptsValue = true;
    requiredPermissions = [P.Read];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const def = await this.service.definitionJson(this.idOf(command, 'reports definition <id>'), this.deps.caller());
            out.text(JSON.stringify(def, null, 2));
        });
    }
}

class DuplicateProcessor extends AuthoringProcessor {
    command = 'duplicate';
    description = 'Copies a report (a code report becomes a UI report)';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = [str('id', 'The id of the copy'), str('title', 'The title of the copy')];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const src = this.idOf(command, 'reports duplicate <id> [--id <new-id>] [--title <title>]');
            const saved = await this.service.duplicateReport(src, { id: w.value('id'), title: w.value('title') }, w.caller);
            out.success(`Created ${saved.id} from ${src}.`);
        });
    }
}

class RmProcessor extends AuthoringProcessor {
    command = 'rm';
    description = 'Deletes a UI report with its runs and schedules';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = [yes];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const id = this.idOf(command, 'reports rm <id>');
            const def = await this.service.getReport(id, w.caller);
            if (!(await out.confirm(`Delete the report "${def.title}" (${id}) with its runs and schedules?`, { flag: 'yes' }))) {
                out.info('Not deleted.');
                return 1;
            }
            await this.service.deleteReport(id, w.caller);
            out.success(`Deleted ${id}.`);
        });
    }
}

class PreviewProcessor extends AuthoringProcessor {
    command = 'preview';
    description = 'Runs the current definition of a report without storing the run';
    acceptsValue = true;
    requiredPermissions = [P.Write];
    parameters = [str('param', 'A report parameter, key=value (repeat the flag)'), str('tz', 'IANA time zone (default UTC)')];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const def = await this.service.getReport(this.idOf(command, 'reports preview <id> [--param key=value]'), w.caller);
            const params: Record<string, unknown> = {};
            for (const pair of allFlags(w.flags, 'param')) {
                const i = pair.indexOf('=');
                if (i <= 0) throw ReportError.of('invalid_parameter', `--param needs key=value, got "${pair}"`);
                params[pair.slice(0, i)] = pair.slice(i + 1);
            }
            const run = await this.service.preview({ definition: def, params, timeZone: w.value('tz') ?? 'UTC', maxRows: 200 }, w.caller);
            this.deps.writeRun(out, run, def);
            return run.status === 'failed' ? 1 : 0;
        });
    }
}

// ------------------------------------------------------------------------------------------------ schedules

const CHANNELS = ['email', 'sms', 'push', 'chat'];

class ScheduleAddProcessor extends AuthoringProcessor {
    command = 'add';
    description = 'Adds a schedule to a report: a wizard (cron, time zone, parameters, formats, delivery)';
    acceptsValue = true;
    requiredPermissions = [P.Schedule];
    parameters = [
        str('name', 'The schedule name'),
        str('cron', 'Five-field cron (a preset in the wizard)'),
        str('tz', 'IANA time zone (default UTC)'),
        str('param', 'A report parameter, key=value (repeat the flag)'),
        str('formats', 'Formats to produce, comma separated (default html)'),
        str('channel', 'Delivery: email, sms, push, chat or none'),
        str('to', 'Recipients, comma separated (addresses or user:<id>)'),
        new CliCommandParameterDescriptor('attach', 'Attach the files instead of sending links', false, 'boolean'),
        new CliCommandParameterDescriptor('disabled', 'Create it paused', false, 'boolean'),
    ];
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const w = this.wizard(command, out);
            const id = this.idOf(command, 'reports schedules add <id>');
            const def = await this.service.getReport(id, w.caller);
            const CUSTOM = '\u0000custom';
            let cron = w.value('cron');
            if (cron === undefined) {
                const preset = await w.choose('cron', 'When', [...CRON_PRESETS, { label: 'Custom cron expression...', value: CUSTOM }], { required: true, single: false });
                cron = preset === CUSTOM ? await w.text('cron', 'Cron (minute hour day month weekday)', { required: true }) : preset;
            }
            const zones = ['UTC', ...(Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf('timeZone').filter((z) => z !== 'UTC')];
            const timeZone = await w.choose('tz', 'Time zone', zones.map((z) => ({ label: z, value: z })), { default: 'UTC', required: false, single: false, any: true });
            const name = await w.text('name', 'Name', { default: `${def.title} schedule`, required: true });
            const params: Record<string, unknown> = {};
            for (const pair of allFlags(w.flags, 'param')) {
                const i = pair.indexOf('=');
                if (i <= 0) throw ReportError.of('invalid_parameter', `--param needs key=value, got "${pair}"`);
                params[pair.slice(0, i)] = pair.slice(i + 1);
            }
            if (w.interactive && !hasFlag(w.flags, 'param')) {
                for (const p of def.parameters) {
                    const options = Array.isArray(p.options) ? p.options.map((o) => ({ label: o.label, value: o.value })) : [];
                    const scope = w.scoped([]);
                    const dflt = p.default === undefined ? undefined : typeof p.default === 'object' ? JSON.stringify(p.default) : String(p.default);
                    let v: string | undefined;
                    if (p.type === 'enum' && options.length) v = await scope.choose(`param-${p.key}`, p.label, options, { default: dflt, required: true, single: false });
                    else if (p.type === 'multiEnum' && options.length) v = (await scope.many(`param-${p.key}`, p.label, options, { default: Array.isArray(p.default) ? p.default.map(String) : [] }))?.join(',');
                    else v = await scope.text(`param-${p.key}`, `${p.label} (${p.type}${p.required ? ', required' : ''})`, { default: dflt, required: p.required === true && dflt === undefined });
                    if (v !== undefined && v !== '') params[p.key] = v;
                }
            }
            const exporters = this.service.exportersList().map((e) => ({ label: `${e.title} (${e.format})`, value: e.format }));
            const formats = (await w.many('formats', 'Files to produce', exporters, { default: ['html'], required: true })) ?? ['html'];
            const channel = await w.choose('channel', 'Send the result by', [{ label: '(nothing: keep the run only)', value: 'none' }, ...CHANNELS.map((c) => ({ label: c, value: c }))], { default: 'none', single: false });
            let delivery: Record<string, unknown> | null = null;
            if (channel && channel !== 'none') {
                const to = listOf((await w.text('to', 'Recipients: addresses or user:<id>, comma separated', { required: true }))!);
                const attach = hasFlag(w.flags, 'attach') || (w.interactive && !hasFlag(w.flags, 'attach') && (await w.ask('Attach the files (otherwise: links)?', false)));
                delivery = { kind: 'messaging', channel, to, attach };
            }
            const body = { name, cron, timeZone, params, formats, delivery, enabled: !hasFlag(w.flags, 'disabled') };
            const s = await this.service.createSchedule(id, body, w.caller);
            out.success(`Added schedule ${s.id} (${s.cron}, ${s.timeZone}).`);
        });
    }
}

/** The schedule named by `<sid>` or `<report-id> <sid>`. */
async function findSchedule(service: ReportsService, command: CliProcessCommand, usageText: string): Promise<ReportSchedule> {
    const positionals = getPositionals(command);
    const sid = positionals[positionals.length - 1];
    if (!sid) throw ReportError.of('invalid_parameter', `usage: ${usageText}`);
    const s = await service.store.getSchedule(sid);
    if (!s || (positionals.length > 1 && s.reportId !== positionals[0])) throw ReportError.of('not_found', `no schedule "${sid}"`);
    return s;
}

abstract class ScheduleActionProcessor extends AuthoringProcessor {
    acceptsValue = true;
    requiredPermissions = [P.Schedule];
    abstract usageText: string;
    abstract act(w: Wizard, out: ICliOutput, s: ReportSchedule): Promise<number | void>;
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.guard(out, async () => {
            const s = await findSchedule(this.service, command, this.usageText);
            return this.act(this.wizard(command, out), out, s);
        });
    }
}

class ScheduleRmProcessor extends ScheduleActionProcessor {
    command = 'rm';
    description = 'Deletes a schedule';
    usageText = 'reports schedules rm <schedule-id>';
    parameters = [yes];
    async act(w: Wizard, out: ICliOutput, s: ReportSchedule) {
        if (!(await out.confirm(`Delete the schedule "${s.name}" (${s.id})?`, { flag: 'yes' }))) {
            out.info('Not deleted.');
            return 1;
        }
        await this.service.deleteSchedule(s.reportId, s.id, w.caller);
        out.success(`Deleted schedule ${s.id}.`);
    }
}

class ScheduleToggleProcessor extends ScheduleActionProcessor {
    constructor(
        service: ReportsService,
        deps: AuthoringDeps,
        readonly command: 'enable' | 'disable',
    ) {
        super(service, deps);
    }
    get description() {
        return this.command === 'enable' ? 'Resumes a schedule' : 'Pauses a schedule';
    }
    get usageText() {
        return `reports schedules ${this.command} <schedule-id>`;
    }
    async act(w: Wizard, out: ICliOutput, s: ReportSchedule) {
        await this.service.updateSchedule(s.reportId, s.id, { enabled: this.command === 'enable' }, w.caller);
        out.success(`Schedule ${s.id} ${this.command === 'enable' ? 'enabled' : 'disabled'}.`);
    }
}

class ScheduleRunNowProcessor extends ScheduleActionProcessor {
    command = 'run';
    description = 'Runs a schedule now: the report, its files and the delivery';
    usageText = 'reports schedules run <schedule-id>';
    async act(w: Wizard, out: ICliOutput, s: ReportSchedule) {
        const run = await this.service.runScheduleNow(s.reportId, s.id, w.caller);
        out.success(`Ran ${run.reportTitle}: ${run.status} (run ${run.id}).`);
        return run.status === 'failed' ? 1 : 0;
    }
}

/** The sub-commands of `reports schedules`. */
export function scheduleSubProcessors(service: ReportsService, deps: AuthoringDeps): ICliCommandProcessor[] {
    return [new ScheduleAddProcessor(service, deps), new ScheduleRmProcessor(service, deps), new ScheduleToggleProcessor(service, deps, 'enable'), new ScheduleToggleProcessor(service, deps, 'disable'), new ScheduleRunNowProcessor(service, deps)];
}

/** The authoring sub-commands of `reports`. */
export function authoringProcessors(service: ReportsService, deps: AuthoringDeps): ICliCommandProcessor[] {
    return [
        new CreateProcessor(service, deps),
        new EditProcessor(service, deps),
        new SetProcessor(service, deps),
        new GroupProcessor('params', 'Parameters of a report: add, rm', [new ParamsAddProcessor(service, deps), new ParamsRmProcessor(service, deps)], 'reports params add|rm <id> ...'),
        new GroupProcessor('datasets', 'Datasets of a report: add, edit, rm', [new DatasetsAddProcessor(service, deps), new DatasetsEditProcessor(service, deps), new DatasetsRmProcessor(service, deps)], 'reports datasets add|edit|rm <id> ...'),
        new GroupProcessor('blocks', 'Blocks of a report: add, edit, move, rm', [new BlocksAddProcessor(service, deps), new BlocksEditProcessor(service, deps), new BlocksMoveProcessor(service, deps), new BlocksRmProcessor(service, deps)], 'reports blocks add|edit|move|rm <id> ...'),
        new ImportProcessor(service, deps),
        new DefinitionProcessor(service, deps),
        new DuplicateProcessor(service, deps),
        new RmProcessor(service, deps),
        new PreviewProcessor(service, deps),
    ];
}
