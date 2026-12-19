/**
 * The prompt wizard of the terminal authoring commands (contract section 12): every step asks with an output v2 prompt
 * unless its flag of the same name was given, and without prompts (scripts, jobs, MCP) a missing required value is a
 * usage error naming the flag. Same permissions and validation as the API: the service is called with the caller.
 */
import { col, type CliProcessCommand, type ICliOutput } from '@qodalis/cli-server-abstractions';
import {
    AGGREGATES,
    allFlags,
    buildQueryModel,
    flagGroups,
    flagsOf,
    hasFlag,
    isDateType,
    isNumberType,
    labelOf,
    lastFlag,
    listOf,
    modelColumns,
    paramOptionsOf,
    parseColumnSpec,
    parseCondition,
    parseOrder,
    parseParamDef,
    suggestBlocks,
    tableLabel,
    type DatasetColumns,
    type Flag,
} from './authoring';
import {
    BUCKETS,
    COLUMN_FORMATS,
    ID_PATTERN,
    PARAMETER_TYPES,
    QUERY_OPS,
    ReportError,
    type ReportBlock,
    type ReportChart,
    type ReportColumn,
    type ReportDataset,
    type ReportDefinition,
    type ReportParameter,
    type ReportQueryColumn,
    type ReportQueryCondition,
    type ReportSourceInfo,
    type SourceSchema,
    type StatAggregate,
} from './model';
import type { ReportsCaller } from './records';
import type { ReportsService } from './service';
import { DATE_RANGE_PRESETS } from './time';

/** A permission as the server's catalog lists it. */
export interface TerminalPermission {
    name: string;
    description: string;
    group: string;
}

/** What the terminal commands get from the host server: its permission catalog and a file reader (the filesystem plugin's storage). */
export interface ReportsTerminalEnv {
    permissions?: () => TerminalPermission[] | undefined;
    readFile?: () => ((path: string) => Promise<string>) | undefined;
}

/** The report being built: a definition whose parts are filled step by step. */
export type Draft = Omit<ReportDefinition, 'id' | 'title' | 'origin' | 'version'> & { id?: string; title?: string; origin?: 'ui'; version?: number };

export const emptyDraft = (): Draft => ({ parameters: [], datasets: [], blocks: [] });

/** The user cancelled a prompt (Esc, Ctrl+C). */
export class Cancelled extends Error {
    constructor() {
        super('Cancelled.');
    }
}

type Opt = { label: string; value: string };
const opts = (values: readonly string[]): Opt[] => values.map((v) => ({ label: v, value: v }));
const usage = (message: string) => ReportError.of('invalid_parameter', message);
/** The values of a list for a message: all of them, or the first few of a long one. */
const shown = (options: Opt[]) => (options.length > 20 ? `${options.slice(0, 12).map((x) => x.value).join(', ')}, ... (${options.length} in all)` : options.map((x) => x.value).join(', '));
const DATASET_FLAGS = ['provider', 'source', 'query', 'query-file', 'table', 'column', 'where', 'order', 'limit', 'map'];

/** Asks, or reads the flag of the same name. */
export class Wizard {
    flags: Flag[];
    /** The columns of each dataset, filled by previews (and used by the block steps). */
    readonly columns = new Map<string, { key: string; type?: string; label?: string; hidden?: boolean }[]>();
    readonly rowCounts = new Map<string, number>();

    constructor(
        readonly service: ReportsService,
        readonly caller: ReportsCaller,
        readonly command: CliProcessCommand,
        readonly out: ICliOutput,
        readonly env: ReportsTerminalEnv = {},
    ) {
        this.flags = flagsOf(command);
    }

    get interactive(): boolean {
        return this.out.interactive;
    }

    /** The same wizard reading other flags (the flags of one dataset or block group). */
    scoped(flags: Flag[]): Wizard {
        const w = Object.create(Wizard.prototype) as Wizard;
        return Object.assign(w, this, { flags });
    }

    flag(name: string): string | true | undefined {
        return lastFlag(this.flags, name);
    }

    /** The value of a flag that needs one (`--name` alone is a usage error). */
    value(name: string): string | undefined {
        const v = this.flag(name);
        if (v === true) throw usage(`--${name} needs a value`);
        return v;
    }

    private async prompt<T>(run: () => Promise<T | undefined>): Promise<T> {
        const v = await run();
        if (v === undefined) throw new Cancelled();
        return v;
    }

    /** A free value: the flag, else an input prompt, else `default`; a usage error when `required` and nothing gave it. */
    async text(name: string, message: string, o: { default?: string; required?: boolean; validate?: (v: string) => string | undefined } = {}): Promise<string | undefined> {
        const check = (v: string) => {
            const problem = o.validate?.(v);
            if (problem) throw usage(`--${name}: ${problem}`);
            return v;
        };
        const given = this.value(name);
        if (given !== undefined) return check(given);
        if (!this.interactive) {
            if (o.default !== undefined) return o.default;
            if (o.required) throw usage(`--${name} is required (${message})`);
            return undefined;
        }
        for (;;) {
            const v = await this.prompt(() => this.out.input(message, o.default !== undefined ? { default: o.default } : {}));
            if (v === '' && !o.required) return undefined;
            const problem = v === '' ? 'a value is required' : o.validate?.(v);
            if (!problem) return v;
            this.out.error(problem);
        }
    }

    /** One of `options`: the flag (any value when `any`), else a select prompt (the only option is taken without asking), else `default`. */
    async choose(name: string, message: string, options: Opt[], o: { default?: string; required?: boolean; any?: boolean; single?: boolean } = {}): Promise<string | undefined> {
        const given = this.value(name);
        if (given !== undefined) {
            if (!o.any && options.length > 0 && !options.some((x) => x.value === given)) throw usage(`--${name} must be one of: ${shown(options)}`);
            return given;
        }
        if (o.single !== false && options.length === 1 && o.required) return options[0].value;
        if (!this.interactive) {
            if (o.default !== undefined) return o.default;
            if (o.required) throw usage(`--${name} is required (${message}); one of: ${shown(options)}`);
            return undefined;
        }
        return this.prompt(() => this.out.select(message, options, o.default !== undefined ? { default: o.default } : {}));
    }

    /** Several of `options`: the flag (comma separated), else a multiselect prompt, else `default`. */
    async many(name: string, message: string, options: Opt[], o: { default?: string[]; required?: boolean; any?: boolean } = {}): Promise<string[] | undefined> {
        const given = this.value(name);
        if (given !== undefined) {
            const list = listOf(given);
            const bad = o.any || options.length === 0 ? undefined : list.find((v) => !options.some((x) => x.value === v));
            if (bad) throw usage(`--${name}: "${bad}" is not one of ${shown(options)}`);
            return list;
        }
        if (!this.interactive) {
            if (o.default !== undefined) return o.default;
            if (o.required) throw usage(`--${name} is required (${message}); some of: ${shown(options)}`);
            return undefined;
        }
        return this.prompt(() => this.out.multiSelect(message, options, o.default !== undefined ? { default: o.default } : {}));
    }

    /** A yes/no that is only asked interactively (a loop's "add another"): without prompts the answer is `def`. */
    async ask(message: string, def = false): Promise<boolean> {
        if (!this.interactive) return def;
        return this.out.confirm(message, { default: def, flag: '__never__' });
    }

    /** Lines until an empty one (a multi-line value in a terminal that has only one-line inputs). */
    async lines(message: string): Promise<string> {
        const out: string[] = [];
        for (;;) {
            const line = await this.prompt(() => this.out.input(out.length === 0 ? message : `${message} (an empty line ends it)`));
            if (line === '') break;
            out.push(line);
        }
        return out.join('\n');
    }
}

// ---------------------------------------------------------------- step 1: details

const idProblem = (v: string) => (ID_PATTERN.test(v) ? undefined : 'use lower case letters, digits, dots, dashes and underscores (up to 64 characters)');

/** The permission select: the server's catalog (group, name, label); a value outside it only through the flag. */
export async function permissionStep(w: Wizard, current?: string): Promise<string | undefined> {
    const given = w.value('required-permission');
    if (given !== undefined) return given === '' || given === 'none' ? undefined : given;
    const catalog = w.env.permissions?.();
    if (!w.interactive || !catalog) return current;
    const sorted = [...catalog].sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
    const options: Opt[] = [{ label: '(none) everyone with reports:read', value: '' }, ...sorted.map((p) => ({ label: `${p.group}: ${p.description} (${p.name})`, value: p.name }))];
    if (current && !sorted.some((p) => p.name === current)) options.push({ label: `${current} (not in the catalog)`, value: current });
    const picked = await w.choose('required-permission', 'Permission needed to open this report', options, { default: current ?? '' });
    return picked ? picked : undefined;
}

export async function detailsStep(w: Wizard, d: Draft, o: { editing: boolean }): Promise<void> {
    if (!o.editing) d.id = (await w.text('id', 'Report id', { required: true, validate: idProblem }))!;
    d.title = (await w.text('title', 'Title', { required: true, default: d.title }))!;
    const category = w.value('category');
    if (category !== undefined) d.category = category || undefined;
    else if (w.interactive) {
        const existing = await w.service.categories(w.caller);
        const NEW = '\u0000new';
        const options: Opt[] = [{ label: '(none)', value: '' }, ...existing.map((c) => ({ label: c, value: c })), { label: 'New category...', value: NEW }];
        const picked = await w.choose('category', 'Category', options, { default: d.category ?? '' });
        d.category = picked === NEW ? await w.text('category', 'New category', { required: true }) : picked || undefined;
    }
    const description = await w.text('description', 'Description (optional)', { default: d.description });
    d.description = description || undefined;
    d.requiredPermission = await permissionStep(w, d.requiredPermission);
    const icon = w.value('icon');
    if (icon !== undefined) d.icon = icon || undefined;
}

// ---------------------------------------------------------------- step 2: parameters

export async function parametersStep(w: Wizard, d: Draft): Promise<void> {
    const defs = allFlags(w.flags, 'param-def');
    if (defs.length) {
        const options = paramOptionsOf(allFlags(w.flags, 'param-options'));
        for (const text of defs) d.parameters.push(parseParamDef(text, options[text.split(':')[0].replace(/\*$/, '')]));
        return;
    }
    if (!w.interactive) return;
    while (await w.ask(d.parameters.length === 0 ? 'Add a parameter (a date range, a choice, a number...)?' : 'Add another parameter?', false)) d.parameters.push(await parameterPrompts(w));
}

/** One parameter by prompts: key, type, label, required, default, options. */
export async function parameterPrompts(w: Wizard, base?: ReportParameter): Promise<ReportParameter> {
    const key = (await w.scoped([]).text('param-key', 'Key (letters, digits, underscore)', { required: true, default: base?.key }))!;
    const type = (await w.scoped([]).choose('param-type', 'Type', opts(PARAMETER_TYPES), { required: true, default: base?.type ?? 'string', single: false }))! as ReportParameter['type'];
    const p: ReportParameter = { key, label: (await w.scoped([]).text('param-label', 'Label', { default: base?.label ?? labelOf(key), required: true }))!, type };
    if (await w.ask('Required?', base?.required === true)) p.required = true;
    if (type === 'enum' || type === 'multiEnum') {
        const text = await w.scoped([]).text('param-options', 'Options: value or value=Label, comma separated', { required: true, default: Array.isArray(base?.options) ? base.options.map((o) => (o.label === o.value ? o.value : `${o.value}=${o.label}`)).join(',') : undefined });
        p.options = parseParamDef(`${key}:${type}`, text).options;
    }
    if (type === 'dateRange') {
        const preset = await w.scoped([]).choose('param-default', 'Default range', [{ label: '(none)', value: '' }, ...opts(DATE_RANGE_PRESETS)], { default: typeof base?.default === 'string' ? base.default : '' });
        if (preset) p.default = preset;
    } else if (type === 'boolean') {
        p.default = await w.ask('Default value true?', base?.default === true);
    } else {
        const def = await w.scoped([]).text('param-default', 'Default value (optional)', { default: base?.default === undefined ? undefined : String(base.default) });
        if (def) p.default = parseParamDef(`${key}:${type}:${def}`, p.options ? 'x' : undefined).default;
    }
    return p;
}

// ---------------------------------------------------------------- step 3: datasets

const hasDatasetFlags = (flags: Flag[]) => flags.some((f) => DATASET_FLAGS.includes(f.name));

export async function datasetsStep(w: Wizard, d: Draft): Promise<void> {
    const { before, groups } = flagGroups(w.flags, 'dataset');
    const specs = [...(hasDatasetFlags(before) ? [{ id: '', flags: before }] : []), ...groups];
    if (specs.length) {
        for (const s of specs) await addDataset(w.scoped(s.flags), d, s.id);
        return;
    }
    if (!w.interactive) return;
    while (await w.ask(d.datasets.length === 0 ? 'Add a dataset (data from a source)?' : 'Add another dataset?', d.datasets.length === 0)) await addDataset(w.scoped([]), d, '');
}

/** Fills one dataset (the flags of the wizard's scope, then prompts), previews it and adds it to the draft. */
export async function addDataset(w: Wizard, d: Draft, id: string, base?: ReportDataset): Promise<ReportDataset> {
    const taken = new Set(d.datasets.filter((x) => x.id !== base?.id).map((x) => x.id));
    const ds = await fillDataset(w, d, id, taken, base);
    d.datasets = base ? d.datasets.map((x) => (x.id === base.id ? ds : x)) : [...d.datasets, ds];
    await previewDataset(w, d, ds);
    return ds;
}

function freeId(taken: Set<string>, base: string): string {
    const clean = base.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]+/, '') || 'data';
    let id = clean;
    for (let n = 2; taken.has(id); n++) id = `${clean}${n}`;
    return id;
}

export async function fillDataset(w: Wizard, d: Draft, givenId: string, taken: Set<string>, base?: ReportDataset): Promise<ReportDataset> {
    const providers = w.service.listProviders(w.caller);
    if (providers.length === 0) throw usage('no data provider is available');
    const provider = (await w.choose('provider', 'Data provider', providers.map((p) => ({ label: p.title, value: p.id })), { required: true, default: base?.source.provider }))!;
    const sources = (await w.service.sources(provider, w.caller)) as (ReportSourceInfo & { provider: string })[];
    if (sources.length === 0) throw usage(`the provider "${provider}" has no source you may use`);
    const source = (await w.choose('source', 'Source', sources.map((s) => ({ label: s.description ? `${s.title} - ${s.description}` : s.title, value: s.id })), { required: true, default: base?.source.source }))!;
    const info = sources.find((s) => s.id === source)!;
    const id = givenId || (w.interactive ? (await w.scoped([]).text('dataset', 'Dataset id', { default: base?.id ?? freeId(taken, source), required: true, validate: (v) => (taken.has(v) ? 'taken' : /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(v) ? undefined : 'letters, digits and underscore, starting with a letter') }))! : base?.id ?? freeId(taken, 'data'));
    if (taken.has(id)) throw usage(`the dataset id "${id}" is taken`);
    const out: ReportDataset = { id, source: { provider, source } };
    if (base?.source.options) out.source.options = base.source.options;
    const caps = info.capabilities;
    const queryText = w.value('query');
    const queryFile = w.value('query-file');
    const wantsBuilder = hasFlag(w.flags, 'table') || hasFlag(w.flags, 'column');
    let mode: 'query' | 'builder' | 'none' | 'keep';
    if (queryText !== undefined || queryFile !== undefined) mode = 'query';
    else if (wantsBuilder) mode = 'builder';
    else if (base && !w.interactive) mode = 'keep';
    else if (caps.builder && caps.query) {
        if (!w.interactive) throw usage(`--query (or --query-file), or --table with --column, is required for the source "${source}"`);
        mode = (await w.choose('mode', 'How do you define the data?', [{ label: 'Visual: pick a table and columns', value: 'builder' }, { label: `Query (${info.language ?? 'text'})`, value: 'query' }], { required: true, default: base?.source.model ? 'builder' : 'query', single: false }))! as 'builder' | 'query';
    } else mode = caps.builder ? 'builder' : caps.query ? 'query' : 'none';
    if (mode === 'keep') {
        if (base?.source.query !== undefined) out.source.query = base.source.query;
        if (base?.source.model) out.source.model = base.source.model;
    } else if (mode === 'query') {
        if (!caps.query) throw usage(`the source "${source}" takes no query`);
        let q = queryText;
        if (queryFile !== undefined) {
            q = await readStorageFile(w, queryFile, 'query-file');
        }
        if (q === undefined) q = await w.lines(`Query (${info.language ?? 'text'})`);
        if (!q.trim()) throw usage('--query is required (the query is empty)');
        out.source.query = q;
    } else if (mode === 'builder') {
        if (!caps.builder) throw usage(`the source "${source}" has no visual builder`);
        out.source.model = await builderSteps(w, d, provider, source, base?.source.model);
    }
    const maps = allFlags(w.flags, 'map');
    if (maps.length) {
        out.params = {};
        for (const m of maps) {
            const i = m.indexOf('=');
            if (i <= 0) throw usage(`--map needs queryParam=reportParam, got "${m}"`);
            out.params[m.slice(0, i)] = m.slice(i + 1);
        }
    } else if (base?.params) out.params = base.params;
    if (base?.columns) out.columns = base.columns;
    return out;
}

async function builderSteps(w: Wizard, d: Draft, provider: string, source: string, base?: ReportDataset['source']['model']) {
    const schema: SourceSchema = await w.service.sourceSchema(provider, source, w.caller);
    const tables = schema.tables.map((t) => ({ label: tableLabel(t), value: tableLabel(t) }));
    const tableName = (await w.choose('table', 'Table', tables, { required: true, default: base ? (base.from.schema ? `${base.from.schema}.${base.from.table}` : base.from.table) : undefined }))!;
    const table = schema.tables.find((t) => tableLabel(t) === tableName)!;
    const types = Object.fromEntries(table.columns.map((c) => [c.name, c.type]));
    const colFlags = allFlags(w.flags, 'column');
    let columns: ReportQueryColumn[];
    if (colFlags.length) {
        columns = colFlags.map(parseColumnSpec);
    } else {
        if (!w.interactive) throw usage('--column is required (column[:aggregate|bucket][:name], repeat the flag)');
        const picked = (await w.many('column', 'Columns', table.columns.map((c) => ({ label: c.type ? `${c.name} (${c.type})` : c.name, value: c.name })), { required: true, default: base?.columns.map((c) => c.column) }))!;
        columns = [];
        for (const name of picked) {
            const type = types[name];
            const kinds: Opt[] = [{ label: 'As is', value: 'none' }, ...AGGREGATES.map((a) => ({ label: `${a} of ${name}`, value: a })), ...(isDateType(type) ? BUCKETS.map((b) => ({ label: `Group ${name} by ${b}`, value: b })) : [])];
            const prev = base?.columns.find((c) => c.column === name);
            const kind = await w.scoped([]).choose(`column-${name}`, `${name}: how is it used?`, kinds, { required: true, default: prev?.aggregate ?? prev?.bucket ?? 'none', single: false });
            columns.push(parseColumnSpec(kind && kind !== 'none' ? `${name}:${kind}` : name));
        }
    }
    for (const c of columns) if (c.column !== '*' && table.columns.length && !table.columns.some((t) => t.name === c.column)) throw ReportError.of('unknown_column', `the table ${tableName} has no column "${c.column}"`, { column: c.column });
    let where: ReportQueryCondition[] | undefined;
    const whereFlags = allFlags(w.flags, 'where');
    if (whereFlags.length) where = whereFlags.map((t) => parseCondition(t, d.parameters, types));
    else if (w.interactive) {
        where = [...(base?.where ?? [])];
        while (await w.ask(where.length ? 'Add another condition?' : 'Filter the rows (add a condition)?', false)) where.push(await conditionPrompts(w, table.columns, d.parameters, types));
    } else where = base?.where;
    let orderBy = base?.orderBy;
    const orders = allFlags(w.flags, 'order');
    if (orders.length) orderBy = orders.map(parseOrder);
    else if (w.interactive) {
        const names = columns.map((c) => c.as ?? (c.aggregate ? `${c.aggregate}_${c.column}` : c.column));
        const by = await w.scoped([]).choose('order', 'Order by', [{ label: '(none)', value: '' }, ...opts(names)], { default: orderBy?.[0]?.column ?? '' });
        orderBy = by ? [{ column: by, ...((await w.scoped([]).choose('order-direction', 'Direction', [{ label: 'Ascending', value: 'asc' }, { label: 'Descending', value: 'desc' }], { default: orderBy?.[0]?.desc ? 'desc' : 'asc', required: true, single: false })) === 'desc' ? { desc: true } : {}) }] : undefined;
    }
    let limit = base?.limit;
    const limitText = await w.text('limit', 'Row limit (optional)', { default: limit ? String(limit) : undefined, validate: (v) => (/^\d+$/.test(v) && Number(v) > 0 ? undefined : 'a whole number above 0') });
    limit = limitText ? Number(limitText) : undefined;
    return buildQueryModel({ table: tableName, columns, where, orderBy, limit });
}

async function conditionPrompts(w: Wizard, columns: { name: string; type?: string }[], params: ReportParameter[], types: Record<string, string | undefined>): Promise<ReportQueryCondition> {
    const s = w.scoped([]);
    const column = (await s.choose('where-column', 'Column', columns.map((c) => ({ label: c.type ? `${c.name} (${c.type})` : c.name, value: c.name })), { required: true, single: false }))!;
    const op = (await s.choose('where-op', `${column}`, opts(QUERY_OPS), { required: true, single: false }))!;
    if (op === 'isNull' || op === 'isNotNull') return { column, op: op as 'isNull' };
    let value: string;
    const fromParam = params.length > 0 && (await s.choose('where-source', 'Compare with', [{ label: 'A value', value: 'value' }, { label: 'A report parameter', value: 'param' }], { required: true, default: 'value', single: false })) === 'param';
    if (fromParam) value = `@${(await s.choose('where-param', 'Parameter', params.map((p) => ({ label: `${p.label} (${p.key})`, value: p.key })), { required: true, single: false }))!}`;
    else value = (await s.text('where-value', op === 'in' || op === 'notIn' || op === 'between' ? 'Values, comma separated' : 'Value', { required: true }))!;
    return parseCondition(`${column} ${op} ${value}`, params, types);
}

/** Runs the dataset on its own (10 rows) and shows them; remembers its columns for the block steps. Query problems stop the command; a failing source only warns. */
export async function previewDataset(w: Wizard, d: Draft, ds: ReportDataset, o: { silent?: boolean } = {}): Promise<void> {
    const show = !o.silent && !hasFlag(flagsOf(w.command), 'no-preview');
    const definition = { id: d.id ?? 'preview', title: d.title ?? 'Preview', parameters: d.parameters, datasets: [ds], blocks: [{ id: 'preview', type: 'table', dataset: ds.id }] };
    const run = await w.service.preview({ definition, params: {}, maxRows: 10 }, w.caller);
    const res = run.datasets[ds.id];
    if (!res || res.error) {
        w.out.text(`Dataset ${ds.id} did not run: ${res?.error?.message ?? 'no result'}`, 'warning');
        const known = ds.source.model ? modelColumns(ds.source.model).map((c) => ({ key: c.key, type: c.type })) : [];
        w.columns.set(ds.id, known);
        return;
    }
    const model = ds.source.model;
    if (model) {
        // a builder dataset names its columns itself (the source's own column names and types are the table's)
        const seen = new Map(res.columns.map((c: ReportColumn) => [c.key, c.type as string | undefined]));
        w.columns.set(ds.id, modelColumns(model, Object.fromEntries(model.columns.map((c) => [c.column, seen.get(c.column)]))));
    } else w.columns.set(ds.id, res.columns.map((c: ReportColumn) => ({ key: c.key, type: c.type, label: c.label, hidden: c.hidden })));
    w.rowCounts.set(ds.id, res.rowCount);
    if (!show) return;
    w.out.heading(`${ds.id}: the first ${Math.min(10, res.rows.length)} rows`, { level: 2 });
    w.out.table(
        res.rows.slice(0, 10).map((r) => r.map((v) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)))),
        res.columns.map((c: ReportColumn) => col.text(c.label ?? c.key)),
    );
}

/** The columns of a dataset: from its preview, else asked to the engine now. */
export async function columnsOf(w: Wizard, d: Draft, datasetId: string): Promise<{ key: string; type?: string; label?: string; hidden?: boolean }[]> {
    if (w.columns.has(datasetId)) return w.columns.get(datasetId)!;
    const ds = d.datasets.find((x) => x.id === datasetId);
    if (!ds) return [];
    try {
        await previewDataset(w, d, ds, { silent: true });
    } catch (err) {
        if (!(err instanceof ReportError)) throw err;
        w.columns.set(datasetId, (ds.columns ?? []).map((c) => ({ key: c.key, type: c.type, label: c.label })));
    }
    return w.columns.get(datasetId) ?? [];
}

// ---------------------------------------------------------------- step 4: blocks

const BLOCK_TYPES = ['stat', 'table', 'chart', 'text'];
const CHART_KINDS = ['line', 'area', 'bar', 'donut', 'scatter', 'combo'];
const STAT_AGGS: StatAggregate[] = ['sum', 'avg', 'count', 'min', 'max', 'first', 'last'];

/** Blocks: from `--block` groups; else suggested from the datasets (accept, edit, replace or skip each in a terminal). */
export async function blocksStep(w: Wizard, d: Draft): Promise<void> {
    const { groups } = flagGroups(w.flags, 'block');
    if (groups.length) {
        for (const g of groups) d.blocks.push(await buildBlock(w.scoped(g.flags), d, g.id));
        return;
    }
    if (hasFlag(w.flags, 'no-blocks')) return;
    const datasets: DatasetColumns[] = [];
    for (const ds of d.datasets) datasets.push({ id: ds.id, columns: await columnsOf(w, d, ds.id), rowCount: w.rowCounts.get(ds.id) });
    const suggestions = suggestBlocks(datasets, d.blocks.map((b) => b.id));
    if (!w.interactive) {
        d.blocks.push(...suggestions);
        return;
    }
    for (const s of suggestions) {
        w.out.text(`Suggested ${s.type} block "${s.id}"${'dataset' in s ? ` of ${s.dataset}` : ''}${s.title ? `: ${s.title}` : ''}`, 'info');
        const action = await w.scoped([]).choose('block-action', `Block "${s.id}"`, [{ label: 'Accept', value: 'accept' }, { label: 'Edit', value: 'edit' }, { label: 'Replace with another', value: 'replace' }, { label: 'Skip', value: 'skip' }], { required: true, default: 'accept', single: false });
        if (action === 'accept') d.blocks.push(s);
        else if (action === 'edit') d.blocks.push(await buildBlock(w.scoped([]), d, s.id, s));
        else if (action === 'replace') d.blocks.push(await buildBlock(w.scoped([]), d, ''));
    }
    while (await w.ask('Add another block?', false)) d.blocks.push(await buildBlock(w.scoped([]), d, ''));
}

/** One block from the flags of the scope and prompts; `base` gives the defaults (editing, or a suggestion). */
export async function buildBlock(w: Wizard, d: Draft, givenId: string, base?: ReportBlock): Promise<ReportBlock> {
    const taken = new Set(d.blocks.filter((b) => b.id !== base?.id).map((b) => b.id));
    const type = (await w.choose('type', 'Block type', opts(BLOCK_TYPES), { required: true, default: base?.type, single: false }))! as ReportBlock['type'];
    let dataset = '';
    if (type !== 'text') {
        if (d.datasets.length === 0) throw usage('the report has no dataset for this block: add one first');
        dataset = (await w.choose('on', 'Dataset', d.datasets.map((x) => ({ label: x.id, value: x.id })), { required: true, default: base && 'dataset' in base ? base.dataset : undefined }))!;
    }
    const id = givenId || (w.interactive ? (await w.scoped([]).text('block', 'Block id', { default: freeBlockId(taken, `${dataset || 'text'}-${type}`), required: true, validate: (v) => (taken.has(v) ? 'taken' : /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v) ? undefined : 'letters, digits, dash and underscore, starting with a letter') }))! : freeBlockId(taken, `${dataset || 'text'}-${type}`));
    if (taken.has(id)) throw usage(`the block id "${id}" is taken`);
    const cols = type === 'text' ? [] : await columnsOf(w, d, dataset);
    const colOpts = cols.map((c) => ({ label: c.label ? `${c.label} (${c.key})` : c.key, value: c.key }));
    const pick = (name: string, message: string, o: { default?: string; required?: boolean; only?: (c: { type?: string }) => boolean } = {}) => {
        const list = o.only ? cols.filter(o.only).map((c) => ({ label: c.label ? `${c.label} (${c.key})` : c.key, value: c.key })) : colOpts;
        return list.length === 0 && w.interactive && !w.flag(name) ? w.text(name, message, { required: o.required, default: o.default }) : w.choose(name, message, list, { required: o.required, default: o.default, any: list.length === 0, single: false });
    };
    const block: Record<string, unknown> = { id, type };
    if (type !== 'text') block.dataset = dataset;
    if (type === 'table') {
        const picked = await w.many('columns', 'Columns to show (none selected: all)', colOpts, { any: colOpts.length === 0, default: base?.type === 'table' ? base.columns : undefined });
        if (picked?.length) block.columns = picked;
        const sort = w.value('sort');
        if (sort) block.sort = parseOrder(sort);
        else if (base?.type === 'table' && base.sort) block.sort = base.sort;
        const pageSize = w.value('page-size');
        if (pageSize) block.pageSize = Number(pageSize);
    } else if (type === 'stat') {
        const b = base?.type === 'stat' ? base : undefined;
        block.value = (await pick('value', 'Value column', { required: true, default: b?.value, only: (c) => isNumberType(c.type) || c.type === undefined }))!;
        block.aggregate = (await w.choose('aggregate', 'Aggregate', opts(STAT_AGGS), { required: true, default: b?.aggregate ?? 'first', single: false }))!;
        const format = await w.choose('format', 'Format', [{ label: '(automatic)', value: '' }, ...opts(COLUMN_FORMATS)], { default: b?.format ?? '' });
        if (format) block.format = format;
        const label = await w.text('label', 'Label (optional)', { default: b?.label });
        if (label) block.label = label;
        if (hasFlag(w.flags, 'compare') || b?.compare) block.compare = 'previous-period';
    } else if (type === 'chart') {
        block.chart = await chartPrompts(w, base?.type === 'chart' ? base.chart : undefined, pick, cols);
    } else {
        const given = w.value('markdown');
        block.markdown = given ?? (w.interactive ? await w.lines('Markdown text') : (await w.text('markdown', 'Markdown text', { required: true }))!);
    }
    const title = await w.text('block-title', 'Title (optional)', { default: base?.title });
    if (title) block.title = title;
    const width = await w.text('width', 'Width in columns, 1 to 12 (optional)', { default: base?.width ? String(base.width) : undefined, validate: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 12 ? undefined : 'a whole number from 1 to 12') });
    if (width) block.width = Number(width);
    return block as unknown as ReportBlock;
}

const freeBlockId = (taken: Set<string>, base: string) => {
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}${n}`;
    return id;
};

async function chartPrompts(w: Wizard, base: ReportChart | undefined, pick: (name: string, message: string, o?: { default?: string; required?: boolean; only?: (c: { type?: string }) => boolean }) => Promise<string | undefined>, cols: { key: string; type?: string }[]): Promise<ReportChart> {
    const kind = (await w.choose('kind', 'Chart kind', opts(CHART_KINDS), { required: true, default: base?.kind ?? 'line', single: false }))! as ReportChart['kind'];
    const x = (await pick('x', 'X axis (category or date column)', { required: true, default: base?.x }))!;
    const yFlags = allFlags(w.flags, 'y').flatMap(listOf);
    let series: ReportChart['series'];
    if (yFlags.length) {
        series = yFlags.map((s) => {
            const [column, aggregate] = s.split(':');
            return { column, ...(aggregate ? { aggregate: aggregate as 'sum' } : {}) };
        });
    } else {
        const numeric = cols.filter((c) => isNumberType(c.type)).map((c) => ({ label: c.key, value: c.key }));
        const picked = (await w.many('y', 'Series (numeric columns)', numeric, { required: true, any: numeric.length === 0, default: base?.series.map((s) => s.column) }))!;
        series = picked.map((column) => ({ column, ...(base?.series.find((s) => s.column === column)?.aggregate ? { aggregate: base.series.find((s) => s.column === column)!.aggregate } : {}) }));
        if (w.interactive) {
            for (const s of series) {
                const agg = await w.scoped([]).choose(`y-${s.column}`, `${s.column}: aggregate per bucket`, [{ label: '(sum, the default)', value: '' }, ...opts(['sum', 'avg', 'count', 'min', 'max'])], { default: s.aggregate ?? '' });
                if (agg) s.aggregate = agg as 'sum';
                else delete s.aggregate;
            }
        }
    }
    const chart: ReportChart = { kind, x, series };
    const xType = cols.find((c) => c.key === x)?.type;
    const bucket = await w.choose('bucket', 'Group the X axis by', [{ label: '(exact value)', value: '' }, ...opts(BUCKETS)], { default: base?.bucket ?? (isDateType(xType) && kind !== 'donut' ? 'day' : '') });
    if (bucket && (isDateType(xType) || xType === undefined)) chart.bucket = bucket as ReportChart['bucket'];
    const split = w.value('split');
    if (split) chart.splitBy = split;
    if (hasFlag(w.flags, 'stacked') || base?.stacked) chart.stacked = true;
    if (hasFlag(w.flags, 'horizontal') || base?.horizontal) chart.horizontal = true;
    if (hasFlag(w.flags, 'percent') || base?.percent) chart.percent = true;
    const yFormat = await w.choose('format', 'Value format', [{ label: '(automatic)', value: '' }, ...opts(COLUMN_FORMATS)], { default: base?.yFormat ?? '' });
    if (yFormat) chart.yFormat = yFormat as ReportChart['yFormat'];
    const limit = w.value('limit');
    if (limit) chart.limit = Number(limit);
    return chart;
}

// ---------------------------------------------------------------- summary and save

export function summaryOf(d: Draft): { key: string; value: string }[] {
    return [
        { key: 'Id', value: d.id ?? '' },
        { key: 'Title', value: d.title ?? '' },
        { key: 'Category', value: d.category ?? '' },
        { key: 'Permission', value: d.requiredPermission ?? '' },
        { key: 'Parameters', value: d.parameters.map((p) => p.key).join(', ') || 'none' },
        { key: 'Datasets', value: d.datasets.map((x) => `${x.id} (${x.source.provider}/${x.source.source})`).join(', ') || 'none' },
        { key: 'Blocks', value: d.blocks.map((b) => `${b.id} (${b.type})`).join(', ') || 'none' },
    ];
}

/** The definition a draft stands for (what the API takes). */
export function definitionOf(d: Draft): Record<string, unknown> {
    const { origin: _o, ...rest } = d as Draft & Record<string, unknown>;
    return { ...rest };
}

/** The text file at `path` of the server's file storage (the filesystem plugin); refused when the server has none or the file is missing. */
export async function readStorageFile(w: Wizard, path: string, flag: string): Promise<string> {
    const read = w.env.readFile?.();
    if (!read) throw ReportError.of('invalid_parameter', `--${flag} needs the server's file storage and there is no file storage (mount the filesystem plugin)`);
    try {
        return await read(path);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/not found|no such file|does not exist|enoent/i.test(message)) throw ReportError.of('invalid_parameter', `--${flag}: the file "${path}" does not exist in the file storage`);
        throw ReportError.of('invalid_parameter', `--${flag}: the file "${path}" could not be read: ${message}`);
    }
}
