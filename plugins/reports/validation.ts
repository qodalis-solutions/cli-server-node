/**
 * Validation of report definitions (`validateDefinition`) and of the parameter values of a run (`resolveParams`).
 * Both throw `ReportError` (`invalid_definition` with a `path`, `invalid_parameter` with the `parameter`).
 */
import {
    BLOCK_ID_PATTERN,
    BUCKETS,
    COLUMN_FORMATS,
    COLUMN_TYPES,
    DATASET_ID_PATTERN,
    ID_PATTERN,
    PARAMETER_KEY_PATTERN,
    PARAMETER_TYPES,
    ReportError,
    type ReportBlock,
    type ReportChart,
    type ReportDataset,
    type ReportDatasetSource,
    type ReportDefinition,
    type ReportParameter,
} from './model';
import { checkQueryModel, outputName, referencedParams } from './query-builder';
import { upgradeDefinition } from './upgrade';
import { compileTemplate, TemplateSyntaxError } from './template';
import { DATE_RANGE_PRESETS, isDateOnly, isValidTimeZone, parseInstant, resolvePreset, startOfLocalDay } from './time';

const bad = (message: string, path: string) => ReportError.of('invalid_definition', message, { path });
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, path: string, max = 500, required = true): string | undefined => {
    if (v === undefined || v === null) {
        if (required) throw bad('is required', path);
        return undefined;
    }
    if (typeof v !== 'string') throw bad('must be a text', path);
    if (required && v.trim() === '') throw bad('is required', path);
    if (v.length > max) throw bad(`is longer than ${max} characters`, path);
    return v;
};

/** Paths of the API that stand where a report id would. */
export const RESERVED_IDS = ['categories', 'preview', 'compile', 'sources', 'import', 'files', 'providers', 'definition-sources', 'runs'];

const AGGREGATES = ['sum', 'avg', 'count', 'min', 'max'];
const STAT_AGGREGATES = [...AGGREGATES, 'first', 'last'];
const CHART_KINDS = ['line', 'area', 'bar', 'donut', 'scatter', 'combo'];

/** The output column names of a dataset when the definition knows them (declared columns, or a builder model); else undefined. */
function knownColumns(ds: ReportDataset): Set<string> | undefined {
    if (ds.columns && ds.columns.length > 0) return new Set(ds.columns.map((c) => c.key));
    if (ds.source.model) return new Set(ds.source.model.columns.map((c) => outputName(c)));
    return undefined;
}

/** The shape of a dataset's source: provider and source ids, at most one of query and model, a valid model, options an object. */
function validateSource(src: ReportDatasetSource, path: string, params: Map<string, ReportParameter>): void {
    const provider = str(src.provider, `${path}.provider`, 64)!;
    if (!ID_PATTERN.test(provider)) throw bad('the provider id must match ^[a-z0-9][a-z0-9._-]{0,63}$', `${path}.provider`);
    str(src.source, `${path}.source`, 200);
    str(src.query, `${path}.query`, 100_000, false);
    if (src.query !== undefined && src.model !== undefined) throw bad('give a query or a model, not both', path);
    if (src.options !== undefined && !isObject(src.options)) throw bad('options must be an object', `${path}.options`);
    if (src.model === undefined) return;
    const model = src.model;
    checkQueryModel(model, `${path}.model`);
    for (const name of referencedParams(model)) if (!params.has(name)) throw bad(`the parameter "${name}" does not exist`, `${path}.model`);
    for (const [j, w] of (model.where ?? []).entries()) {
        if (w.op === 'inRange') {
            const p = params.get((w.value as { param: string }).param);
            if (p && p.type !== 'dateRange') throw bad('inRange needs a dateRange parameter', `${path}.model.where[${j}]`);
        }
    }
}

function validateParameter(p: unknown, i: number): ReportParameter {
    const path = `parameters[${i}]`;
    if (!isObject(p)) throw bad('must be an object', path);
    const key = str(p.key, `${path}.key`)!;
    if (!PARAMETER_KEY_PATTERN.test(key)) throw bad('the key must match ^[a-zA-Z][a-zA-Z0-9_]{0,63}$', `${path}.key`);
    str(p.label, `${path}.label`, 200);
    str(p.description, `${path}.description`, 1000, false);
    if (!PARAMETER_TYPES.includes(p.type as never)) throw bad(`unknown type "${String(p.type)}"`, `${path}.type`);
    if (p.min !== undefined && typeof p.min !== 'number') throw bad('min must be a number', `${path}.min`);
    if (p.max !== undefined && typeof p.max !== 'number') throw bad('max must be a number', `${path}.max`);
    if (typeof p.min === 'number' && typeof p.max === 'number' && p.min > p.max) throw bad('min is above max', path);
    if (p.type === 'enum' || p.type === 'multiEnum') {
        const o = p.options;
        if (Array.isArray(o)) {
            if (o.length === 0) throw bad('options must not be empty', `${path}.options`);
            const seen = new Set<string>();
            for (const [j, opt] of o.entries()) {
                if (!isObject(opt) || typeof opt.value !== 'string' || typeof opt.label !== 'string') throw bad('an option needs value and label', `${path}.options[${j}]`);
                if (seen.has(opt.value)) throw bad(`duplicate option "${opt.value}"`, `${path}.options[${j}]`);
                seen.add(opt.value);
            }
        } else if (isObject(o)) {
            for (const f of ['dataset', 'value', 'label']) if (typeof o[f] !== 'string' || !o[f]) throw bad(`options.${f} is required`, `${path}.options.${f}`);
        } else throw bad('an enum parameter needs options', `${path}.options`);
    }
    if (p.default !== undefined && p.default !== null) {
        try {
            coerceParameter(p as unknown as ReportParameter, p.default, 'UTC', Date.UTC(2026, 0, 1), true);
        } catch (e) {
            if (e instanceof ReportError) throw bad(`the default is invalid: ${e.message}`, `${path}.default`);
            throw e;
        }
    }
    return p as unknown as ReportParameter;
}

function validateChart(chart: unknown, ds: ReportDataset, cols: Set<string> | undefined, path: string): void {
    if (!isObject(chart)) throw bad('must be an object', path);
    const c = chart as unknown as ReportChart;
    if (!CHART_KINDS.includes(c.kind)) throw bad(`unknown chart kind "${String(c.kind)}"`, `${path}.kind`);
    str(c.x, `${path}.x`, 200);
    const has = (col: string, p: string) => {
        if (cols && !cols.has(col)) throw bad(`the column "${col}" is not in the dataset "${ds.id}"`, p);
    };
    has(c.x, `${path}.x`);
    if (!Array.isArray(c.series) || c.series.length === 0) throw bad('at least one series is required', `${path}.series`);
    for (const [i, s] of c.series.entries()) {
        const p = `${path}.series[${i}]`;
        if (!isObject(s)) throw bad('must be an object', p);
        str(s.column, `${p}.column`, 200);
        has(s.column as string, `${p}.column`);
        if (s.aggregate !== undefined && !AGGREGATES.includes(s.aggregate as string)) throw bad(`unknown aggregate "${String(s.aggregate)}"`, `${p}.aggregate`);
        if (s.kind !== undefined && s.kind !== 'bar' && s.kind !== 'line') throw bad('kind is bar or line', `${p}.kind`);
        if (s.axis !== undefined && s.axis !== 'left' && s.axis !== 'right') throw bad('axis is left or right', `${p}.axis`);
        if (c.kind !== 'combo' && (s.kind !== undefined || s.axis !== undefined)) throw bad('kind and axis are only for combo charts', p);
    }
    if (c.kind === 'donut' && c.series.length !== 1) throw bad('a donut has exactly one series', `${path}.series`);
    if (c.kind === 'combo' && c.series.some((s) => s.kind === undefined)) throw bad('every series of a combo chart needs a kind', `${path}.series`);
    if (c.splitBy !== undefined) {
        str(c.splitBy, `${path}.splitBy`, 200);
        has(c.splitBy, `${path}.splitBy`);
        if (c.kind === 'donut') throw bad('a donut cannot be split', `${path}.splitBy`);
    }
    if (c.bucket !== undefined && !BUCKETS.includes(c.bucket)) throw bad(`unknown bucket "${String(c.bucket)}"`, `${path}.bucket`);
    if (c.bucket !== undefined && c.kind === 'scatter') throw bad('a scatter chart has no bucket', `${path}.bucket`);
    if (c.stacked && !['bar', 'area', 'combo'].includes(c.kind)) throw bad('only bar, area and combo charts stack', `${path}.stacked`);
    if (c.horizontal && c.kind !== 'bar') throw bad('only bar charts are horizontal', `${path}.horizontal`);
    if (c.percent && !['bar', 'area', 'donut'].includes(c.kind)) throw bad('only bar, area and donut charts show percent', `${path}.percent`);
    for (const f of ['yFormat', 'y2Format'] as const) if (c[f] !== undefined && !COLUMN_FORMATS.includes(c[f] as never)) throw bad(`unknown format "${String(c[f])}"`, `${path}.${f}`);
    if (c.limit !== undefined && (!Number.isInteger(c.limit) || c.limit < 1 || c.limit > 1000)) throw bad('limit must be an integer from 1 to 1000', `${path}.limit`);
}

/**
 * Validates a definition (shape, ids, references between parameters, datasets and blocks, chart options, builder
 * models) and returns it with `origin` ('ui') and `version` (1) defaulted. Throws `invalid_definition` with the `path` of the fault.
 */
export function validateDefinition(rawInput: unknown): ReportDefinition {
    if (!isObject(rawInput)) throw bad('the definition must be an object', '');
    // Definitions saved before data providers existed (`source.kind`) are accepted and upgraded
    const input = upgradeDefinition(rawInput);
    const def = input as unknown as ReportDefinition;
    const id = str(def.id, 'id', 64)!;
    if (!ID_PATTERN.test(id)) throw bad('the id must match ^[a-z0-9][a-z0-9._-]{0,63}$', 'id');
    if (RESERVED_IDS.includes(id)) throw bad(`"${id}" is reserved (it is a path of the reports API)`, 'id');
    str(def.title, 'title', 200);
    str(def.description, 'description', 4000, false);
    str(def.category, 'category', 100, false);
    str(def.icon, 'icon', 40, false);
    str(def.requiredPermission, 'requiredPermission', 100, false);
    if (def.origin !== undefined && def.origin !== 'code' && def.origin !== 'ui') throw bad('origin is code or ui', 'origin');
    if (def.version !== undefined && (!Number.isInteger(def.version) || def.version < 0)) throw bad('version must be a whole number', 'version');
    const parameters = def.parameters ?? [];
    const datasets = def.datasets ?? [];
    const blocks = def.blocks ?? [];
    if (!Array.isArray(parameters)) throw bad('must be a list', 'parameters');
    if (!Array.isArray(datasets)) throw bad('must be a list', 'datasets');
    if (!Array.isArray(blocks)) throw bad('must be a list', 'blocks');

    const params = new Map<string, ReportParameter>();
    for (const [i, raw] of parameters.entries()) {
        const p = validateParameter(raw, i);
        if (params.has(p.key)) throw bad(`duplicate parameter "${p.key}"`, `parameters[${i}].key`);
        params.set(p.key, p);
    }

    // `range.from` / `range.to` / `key`
    const checkParamRef = (ref: unknown, path: string) => {
        if (typeof ref !== 'string' || !ref) throw bad('must name a report parameter', path);
        const [name, sub, ...rest] = ref.split('.');
        const p = params.get(name);
        if (!p || rest.length) throw bad(`the parameter "${ref}" does not exist`, path);
        if (sub !== undefined && !(p.type === 'dateRange' && (sub === 'from' || sub === 'to'))) throw bad(`"${ref}" is not a dateRange part`, path);
    };

    const byId = new Map<string, ReportDataset>();
    for (const [i, ds] of datasets.entries()) {
        const path = `datasets[${i}]`;
        if (!isObject(ds)) throw bad('must be an object', path);
        const did = str(ds.id, `${path}.id`, 64)!;
        if (!DATASET_ID_PATTERN.test(did)) throw bad('the id must match ^[a-zA-Z][a-zA-Z0-9_]{0,63}$', `${path}.id`);
        if (byId.has(did)) throw bad(`duplicate dataset "${did}"`, `${path}.id`);
        const src = ds.source as ReportDataset['source'] | undefined;
        if (!isObject(src)) throw bad('source is required', `${path}.source`);
        validateSource(src, `${path}.source`, params);
        if (ds.params !== undefined) {
            if (!isObject(ds.params)) throw bad('params must be an object', `${path}.params`);
            for (const [k, v] of Object.entries(ds.params)) {
                if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) throw bad(`"${k}" is not a valid query parameter name`, `${path}.params.${k}`);
                checkParamRef(v, `${path}.params.${k}`);
            }
        }
        if (ds.columns !== undefined) {
            if (!Array.isArray(ds.columns)) throw bad('columns must be a list', `${path}.columns`);
            const seen = new Set<string>();
            for (const [j, c] of ds.columns.entries()) {
                const cp = `${path}.columns[${j}]`;
                if (!isObject(c)) throw bad('must be an object', cp);
                const key = str(c.key, `${cp}.key`, 200)!;
                if (seen.has(key)) throw bad(`duplicate column "${key}"`, `${cp}.key`);
                seen.add(key);
                if (!COLUMN_TYPES.includes(c.type as never)) throw bad(`unknown column type "${String(c.type)}"`, `${cp}.type`);
                if (c.format !== undefined && !COLUMN_FORMATS.includes(c.format as never)) throw bad(`unknown format "${String(c.format)}"`, `${cp}.format`);
                if (c.decimals !== undefined && (!Number.isInteger(c.decimals) || (c.decimals as number) < 0 || (c.decimals as number) > 20)) throw bad('decimals is 0-20', `${cp}.decimals`);
            }
        }
        byId.set(did, ds as ReportDataset);
    }

    // Enum options from a dataset
    for (const [key, p] of params) {
        if (p.options && !Array.isArray(p.options)) {
            const ds = byId.get(p.options.dataset);
            if (!ds) throw bad(`the dataset "${p.options.dataset}" does not exist`, `parameters.${key}.options.dataset`);
            const cols = knownColumns(ds);
            for (const f of ['value', 'label'] as const) if (cols && !cols.has(p.options[f])) throw bad(`the column "${p.options[f]}" is not in the dataset "${ds.id}"`, `parameters.${key}.options.${f}`);
        }
    }

    const dateRanges = [...params.values()].filter((p) => p.type === 'dateRange');
    const blockIds = new Set<string>();
    for (const [i, raw] of blocks.entries()) {
        const path = `blocks[${i}]`;
        if (!isObject(raw)) throw bad('must be an object', path);
        const b = raw as unknown as ReportBlock;
        const bid = str(b.id, `${path}.id`, 64)!;
        if (!BLOCK_ID_PATTERN.test(bid)) throw bad('the id must match ^[a-zA-Z][a-zA-Z0-9_-]{0,63}$', `${path}.id`);
        if (blockIds.has(bid)) throw bad(`duplicate block "${bid}"`, `${path}.id`);
        blockIds.add(bid);
        if (b.width !== undefined && (!Number.isInteger(b.width) || b.width < 1 || b.width > 12)) throw bad('width is a whole number from 1 to 12', `${path}.width`);
        str(b.title, `${path}.title`, 200, false);
        if (b.type === 'text') {
            const md = str(b.markdown, `${path}.markdown`, 100_000, false) ?? '';
            try {
                compileTemplate(md);
            } catch (e) {
                if (e instanceof TemplateSyntaxError) throw bad(`the text does not compile: ${e.message}`, `${path}.markdown`);
                throw e;
            }
            continue;
        }
        if (b.type !== 'stat' && b.type !== 'table' && b.type !== 'chart') throw bad(`unknown block type "${String((b as { type?: unknown }).type)}"`, `${path}.type`);
        const ds = byId.get(str(b.dataset, `${path}.dataset`, 64)!);
        if (!ds) throw bad(`the dataset "${String(b.dataset)}" does not exist`, `${path}.dataset`);
        const cols = knownColumns(ds);
        const has = (col: unknown, p: string) => {
            if (typeof col !== 'string' || !col) throw bad('must name a column', p);
            if (cols && !cols.has(col)) throw bad(`the column "${col}" is not in the dataset "${ds.id}"`, p);
        };
        if (b.type === 'stat') {
            has(b.value, `${path}.value`);
            if (b.aggregate !== undefined && !STAT_AGGREGATES.includes(b.aggregate)) throw bad(`unknown aggregate "${String(b.aggregate)}"`, `${path}.aggregate`);
            if (b.format !== undefined && !COLUMN_FORMATS.includes(b.format)) throw bad(`unknown format "${String(b.format)}"`, `${path}.format`);
            if (b.compare !== undefined) {
                if (b.compare !== 'previous-period') throw bad('compare is previous-period', `${path}.compare`);
                if (dateRanges.length !== 1) throw bad('compare needs exactly one dateRange parameter in the report', `${path}.compare`);
            }
            if (b.sparkline !== undefined) {
                if (!isObject(b.sparkline)) throw bad('sparkline must be an object', `${path}.sparkline`);
                has(b.sparkline.x, `${path}.sparkline.x`);
                if (b.sparkline.bucket !== undefined && !BUCKETS.includes(b.sparkline.bucket)) throw bad(`unknown bucket "${String(b.sparkline.bucket)}"`, `${path}.sparkline.bucket`);
            }
        } else if (b.type === 'table') {
            for (const [j, c] of (b.columns ?? []).entries()) has(c, `${path}.columns[${j}]`);
            if (b.sort) has(b.sort.column, `${path}.sort.column`);
            for (const [j, c] of (b.totals ?? []).entries()) has(c, `${path}.totals[${j}]`);
            if (b.pageSize !== undefined && (!Number.isInteger(b.pageSize) || b.pageSize < 1 || b.pageSize > 1000)) throw bad('pageSize is 1-1000', `${path}.pageSize`);
        } else {
            validateChart(b.chart, ds, cols, `${path}.chart`);
        }
    }
    return { ...def, parameters, datasets, blocks, origin: def.origin ?? 'ui', version: def.version ?? 1 };
}

// --- Parameter values ---

const invalidParam = (p: ReportParameter, message: string) => ReportError.of('invalid_parameter', `${p.label || p.key}: ${message}`, { parameter: p.key });

function parseJsonMaybe(v: unknown): unknown {
    if (typeof v !== 'string') return v;
    const t = v.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
        try {
            return JSON.parse(t);
        } catch {
            return v;
        }
    }
    return v;
}

function toNumber(p: ReportParameter, v: unknown): number {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (!Number.isFinite(n)) throw invalidParam(p, 'must be a number');
    return n;
}

function toRangeBound(p: ReportParameter, v: unknown, timeZone: string, which: string): string {
    const ms = parseInstant(v, timeZone, 'zone');
    if (ms === undefined) throw invalidParam(p, `${which} is not a date`);
    return new Date(ms).toISOString();
}

/** Converts one value to the parameter's type (and checks min/max, enum membership); throws `invalid_parameter`. */
export function coerceParameter(p: ReportParameter, raw: unknown, timeZone: string, now: number, skipOptionCheck = false): unknown {
    switch (p.type) {
        case 'string': {
            if (typeof raw === 'object') throw invalidParam(p, 'must be a text');
            const s = String(raw);
            if (p.min !== undefined && s.length < p.min) throw invalidParam(p, `must have at least ${p.min} characters`);
            if (p.max !== undefined && s.length > p.max) throw invalidParam(p, `must have at most ${p.max} characters`);
            return s;
        }
        case 'number':
        case 'integer': {
            const n = toNumber(p, raw);
            if (p.type === 'integer' && !Number.isInteger(n)) throw invalidParam(p, 'must be a whole number');
            if (p.min !== undefined && n < p.min) throw invalidParam(p, `must be at least ${p.min}`);
            if (p.max !== undefined && n > p.max) throw invalidParam(p, `must be at most ${p.max}`);
            return n;
        }
        case 'boolean': {
            if (typeof raw === 'boolean') return raw;
            const s = String(raw).trim().toLowerCase();
            if (['true', '1', 'yes', 'on'].includes(s)) return true;
            if (['false', '0', 'no', 'off'].includes(s)) return false;
            throw invalidParam(p, 'must be true or false');
        }
        case 'date': {
            const s = typeof raw === 'string' ? raw.trim() : raw instanceof Date ? raw.toISOString() : '';
            const day = s.slice(0, 10);
            if (!isDateOnly(day) || (s.length > 10 && parseInstant(s, timeZone) === undefined)) throw invalidParam(p, 'must be a date (yyyy-MM-dd)');
            return day;
        }
        case 'datetime': {
            const ms = parseInstant(raw, timeZone, 'zone');
            if (ms === undefined) throw invalidParam(p, 'must be a date and time (ISO 8601)');
            return new Date(ms).toISOString();
        }
        case 'dateRange': {
            const v = parseJsonMaybe(raw);
            if (typeof v === 'string') {
                const t = v.trim();
                if ((DATE_RANGE_PRESETS as readonly string[]).includes(t)) return resolvePreset(t, now, timeZone);
                const parts = t.split('..');
                if (parts.length === 2) {
                    // The text form is what people type: a date-only `to` is the last day INCLUDED (the range ends at the start of the next day)
                    const end = parts[1].trim();
                    return rangeOf(p, parts[0], isDateOnly(end) ? nextDayStart(end, timeZone) : end, timeZone);
                }
                throw invalidParam(p, 'must be a preset, a { from, to } range or "from..to"');
            }
            if (isObject(v) && v.from !== undefined && v.to !== undefined) return rangeOf(p, v.from, v.to, timeZone);
            if (isObject(v) && typeof v.preset === 'string' && (DATE_RANGE_PRESETS as readonly string[]).includes(v.preset)) return resolvePreset(v.preset, now, timeZone);
            throw invalidParam(p, 'must be a preset or a { from, to } range');
        }
        case 'enum': {
            const s = String(raw);
            if (!skipOptionCheck && Array.isArray(p.options) && !p.options.some((o) => o.value === s)) throw invalidParam(p, `"${s}" is not one of the options`);
            return s;
        }
        default: {
            const v = parseJsonMaybe(raw);
            const list = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter((x) => x !== '') : [String(v)];
            if (!skipOptionCheck && Array.isArray(p.options)) {
                const allowed = new Set(p.options.map((o) => o.value));
                const wrong = list.find((x) => !allowed.has(x));
                if (wrong !== undefined) throw invalidParam(p, `"${wrong}" is not one of the options`);
            }
            return list;
        }
    }
}

/** The start of the day after the date `yyyy-MM-dd` in `timeZone`, as an ISO instant. */
function nextDayStart(day: string, timeZone: string): string {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(startOfLocalDay(y, m, d + 1, timeZone)).toISOString();
}

function rangeOf(p: ReportParameter, from: unknown, to: unknown, timeZone: string): { from: string; to: string } {
    const a = toRangeBound(p, from, timeZone, 'from');
    const b = toRangeBound(p, to, timeZone, 'to');
    if (a > b) throw invalidParam(p, 'from is after to');
    return { from: a, to: b };
}

/**
 * Resolves the values of a run: the input (typed or text from a query string or `--param`), else the default;
 * presets of dateRange parameters become `{ from, to }` (ISO instants, `to` exclusive) in `timeZone`.
 * In the text form `from..to` a date-only `to` is the last day included (resolved to the start of the next day); `{ from, to }` objects keep `to` exclusive.
 * A missing optional parameter resolves to null. Input keys that are not parameters are ignored.
 */
export function resolveParams(def: Pick<ReportDefinition, 'parameters'>, input: Record<string, unknown> | undefined, timeZone: string, now: number | Date): Record<string, unknown> {
    if (!isValidTimeZone(timeZone)) throw ReportError.of('invalid_parameter', `unknown time zone "${timeZone}"`, { parameter: 'timeZone' });
    const nowMs = now instanceof Date ? now.getTime() : now;
    const out: Record<string, unknown> = {};
    const given = input ?? {};
    for (const p of def.parameters) {
        let raw = given[p.key];
        const missing = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '' && p.type !== 'string');
        if (missing(raw)) raw = p.default;
        if (missing(raw)) {
            if (p.required) throw invalidParam(p, 'is required');
            out[p.key] = null;
            continue;
        }
        out[p.key] = coerceParameter(p, raw, timeZone, nowMs);
    }
    return out;
}
