/**
 * Pure helpers of the terminal authoring commands (contract section 12): the flag scanner and its groups, the text forms
 * of parameters, columns, conditions and orders, the builder model of a dataset and the blocks suggested from datasets.
 */
import { splitShellWords, type CliProcessCommand } from '@qodalis/cli-server-abstractions';
import { outputName } from './query-builder';
import {
    BUCKETS,
    PARAMETER_TYPES,
    QUERY_OPS,
    ReportError,
    type Bucket,
    type ReportBlock,
    type ReportColumn,
    type ReportEnumOption,
    type ReportParameter,
    type ReportQueryColumn,
    type ReportQueryCondition,
    type ReportQueryModel,
    type ReportQueryOp,
} from './model';

/** A word of the command line that starts with `--`, with its value (`true` for a switch). */
export interface Flag {
    name: string;
    value: string | true;
}

/** Flags that never take a value (the next word is a positional). */
export const SWITCHES = new Set(['yes', 'y', 'json', 'no-preview', 'no-blocks', 'overwrite', 'attach', 'stacked', 'horizontal', 'percent', 'compare', 'disabled', 'enabled', 'desc', 'required']);

/** Every flag of the command line in order (`--name value`, `--name=value`, a lone `--name`); a switch never swallows the next word. */
export function scanFlags(raw: string): Flag[] {
    const words = splitShellWords(raw);
    const flags: Flag[] = [];
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const m = /^--([A-Za-z][\w-]*)(=([\s\S]*))?$/.exec(w);
        if (!m) continue;
        if (m[2] !== undefined) flags.push({ name: m[1], value: m[3] });
        else if (SWITCHES.has(m[1]) || i + 1 >= words.length || /^--[A-Za-z]/.test(words[i + 1])) flags.push({ name: m[1], value: true });
        else flags.push({ name: m[1], value: words[++i] });
    }
    return flags;
}

/** The flags of a command: scanned from the raw line, else rebuilt from the parsed args. */
export function flagsOf(command: Pick<CliProcessCommand, 'rawCommand' | 'args'>): Flag[] {
    const scanned = scanFlags(command.rawCommand ?? '');
    if (scanned.length > 0 || !command.args) return scanned;
    const flags: Flag[] = [];
    for (const [name, value] of Object.entries(command.args)) {
        for (const v of Array.isArray(value) ? value : [value]) flags.push({ name, value: v === true || v === undefined ? true : String(v) });
    }
    return flags;
}

export const lastFlag = (flags: Flag[], name: string): string | true | undefined => [...flags].reverse().find((f) => f.name === name)?.value;
export const allFlags = (flags: Flag[], name: string): string[] => flags.filter((f) => f.name === name && f.value !== true).map((f) => String(f.value));
export const hasFlag = (flags: Flag[], name: string): boolean => flags.some((f) => f.name === name);

/** Splits flags at each `start` flag: what comes before the first one and, per start, its value and the flags that follow it. */
export function flagGroups(flags: Flag[], start: string): { before: Flag[]; groups: { id: string; flags: Flag[] }[] } {
    const before: Flag[] = [];
    const groups: { id: string; flags: Flag[] }[] = [];
    for (const f of flags) {
        if (f.name === start) groups.push({ id: f.value === true ? '' : f.value, flags: [] });
        else (groups.length ? groups[groups.length - 1].flags : before).push(f);
    }
    return { before, groups };
}

const usage = (message: string) => ReportError.of('invalid_parameter', message);

/** `--options a,b,c` or `a=Label A,b=Label B`. */
export function parseOptions(text: string): ReportEnumOption[] {
    return text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
            const i = s.indexOf('=');
            return i > 0 ? { value: s.slice(0, i).trim(), label: s.slice(i + 1).trim() } : { value: s, label: s };
        });
}

const labelOf = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
export { labelOf };

/**
 * `key:type[:default]` (a `*` after the key makes it required: `range*:dateRange:last-30-days`); enum and multiEnum take their
 * options from `options` (`a,b` or `a=Label`), a multiEnum default is comma separated.
 */
export function parseParamDef(text: string, options?: string): ReportParameter {
    const first = text.indexOf(':');
    if (first <= 0) throw usage(`--param-def needs key:type[:default], got "${text}"`);
    const rest = text.slice(first + 1);
    const second = rest.indexOf(':');
    const type = (second === -1 ? rest : rest.slice(0, second)) as ReportParameter['type'];
    const rawDefault = second === -1 ? undefined : rest.slice(second + 1);
    let key = text.slice(0, first);
    const required = key.endsWith('*');
    if (required) key = key.slice(0, -1);
    if (!PARAMETER_TYPES.includes(type)) throw usage(`--param-def "${text}": the type is one of ${PARAMETER_TYPES.join(', ')}`);
    const p: ReportParameter = { key, label: labelOf(key), type, ...(required ? { required: true } : {}) };
    if (rawDefault !== undefined && rawDefault !== '') {
        if (type === 'number' || type === 'integer') {
            const n = Number(rawDefault);
            if (!Number.isFinite(n)) throw usage(`--param-def "${text}": the default must be a number`);
            p.default = n;
        } else if (type === 'boolean') p.default = rawDefault === 'true';
        else if (type === 'multiEnum') p.default = rawDefault.split(',').map((s) => s.trim());
        else p.default = rawDefault;
    }
    if (type === 'enum' || type === 'multiEnum') {
        if (!options) throw usage(`--param-def "${text}": an ${type} parameter needs its options (--param-options ${key}=a,b,c)`);
        p.options = parseOptions(options);
    }
    return p;
}

/** The `--param-options key=a,b,c` flags as key -> options text. */
export function paramOptionsOf(values: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const v of values) {
        const i = v.indexOf('=');
        if (i <= 0) throw usage(`--param-options needs key=a,b,c, got "${v}"`);
        out[v.slice(0, i)] = v.slice(i + 1);
    }
    return out;
}

export const AGGREGATES = ['count', 'countDistinct', 'sum', 'avg', 'min', 'max'] as const;

export const isDateType = (type?: string): boolean => /date|time/i.test(type ?? '');
export const isNumberType = (type?: string): boolean => /^(number|integer|duration)$|int|numeric|decimal|float|double|real|money/i.test(type ?? '');

/** `column[:aggregate|bucket][:as]` -> a builder column. */
export function parseColumnSpec(text: string): ReportQueryColumn {
    const [column, mid, as] = text.split(':');
    if (!column) throw usage(`--column needs a column name, got "${text}"`);
    const out: ReportQueryColumn = { column };
    if (mid) {
        if ((AGGREGATES as readonly string[]).includes(mid)) out.aggregate = mid as ReportQueryColumn['aggregate'];
        else if ((BUCKETS as readonly string[]).includes(mid)) out.bucket = mid as Bucket;
        else if (mid !== 'none') throw usage(`--column "${text}": ${mid} is not an aggregate (${AGGREGATES.join(', ')}) or a bucket (${BUCKETS.join(', ')})`);
    }
    if (as) out.as = as;
    return out;
}

const WORD_OPS: ReportQueryOp[] = ['notIn', 'in', 'contains', 'startsWith', 'endsWith', 'isNotNull', 'isNull', 'between', 'inRange'];

/** `column op value|@param`: `status = open`, `created_at inRange @range`, `kind in a,b`, `amount between 1,10`, `deleted_at isNull`. */
export function parseCondition(text: string, params: ReportParameter[] = [], columnTypes: Record<string, string | undefined> = {}): ReportQueryCondition {
    const m = /^\s*(\S+)\s+(\S+)(?:\s+([\s\S]*))?$/.exec(text);
    if (!m) throw usage(`--where needs "column op value", got "${text}"`);
    const [, column, rawOp, rawValue] = m;
    const op = QUERY_OPS.find((o) => o.toLowerCase() === rawOp.toLowerCase()) ?? WORD_OPS.find((o) => o.toLowerCase() === rawOp.toLowerCase());
    if (!op) throw usage(`--where "${text}": the operator is one of ${QUERY_OPS.join(' ')}`);
    if (op === 'isNull' || op === 'isNotNull') return { column, op };
    const value = (rawValue ?? '').trim();
    if (value === '') throw usage(`--where "${text}": ${op} needs a value`);
    const ref = /^@([A-Za-z][A-Za-z0-9_]*)$/.exec(value);
    if (ref) {
        if (params.length && !params.some((p) => p.key === ref[1])) throw usage(`--where "${text}": the report has no parameter "${ref[1]}"`);
        return { column, op, value: { param: ref[1] } };
    }
    const literal = (v: string): unknown => {
        const t = v.trim();
        if (isNumberType(columnTypes[column]) || (columnTypes[column] === undefined && /^-?\d+(\.\d+)?$/.test(t) && op !== 'contains' && op !== 'startsWith' && op !== 'endsWith')) {
            const n = Number(t);
            if (Number.isFinite(n)) return n;
        }
        if (/^(true|false)$/.test(t) && columnTypes[column] === 'boolean') return t === 'true';
        return t;
    };
    if (op === 'in' || op === 'notIn' || op === 'between') return { column, op, value: value.split(',').map(literal) };
    return { column, op, value: literal(value) };
}

/** `column[:desc]`. */
export function parseOrder(text: string): { column: string; desc?: boolean } {
    const [column, dir] = text.split(':');
    if (!column) throw usage(`--order needs column[:desc], got "${text}"`);
    return dir === 'desc' ? { column, desc: true } : { column };
}

/** `schema.table` or `table`. */
export function parseTableRef(text: string): { table: string; schema?: string } {
    const i = text.lastIndexOf('.');
    return i > 0 ? { schema: text.slice(0, i), table: text.slice(i + 1) } : { table: text };
}

export const tableLabel = (t: { schema?: string; name: string }): string => (t.schema ? `${t.schema}.${t.name}` : t.name);

/** What the terminal collects about a visual dataset. */
export interface BuilderSpec {
    table: string;
    columns: ReportQueryColumn[];
    where?: ReportQueryCondition[];
    orderBy?: { column: string; desc?: boolean }[];
    limit?: number;
}

export function buildQueryModel(spec: BuilderSpec): ReportQueryModel {
    const { table, schema } = parseTableRef(spec.table);
    return {
        from: { table, ...(schema ? { schema } : {}) },
        columns: spec.columns,
        ...(spec.where?.length ? { where: spec.where } : {}),
        ...(spec.orderBy?.length ? { orderBy: spec.orderBy } : {}),
        ...(spec.limit ? { limit: spec.limit } : {}),
    };
}

/** The columns a builder model produces (names as the engine names them, types from the table's schema). */
export function modelColumns(model: ReportQueryModel, types: Record<string, string | undefined> = {}): { key: string; type: ReportColumn['type'] }[] {
    return model.columns.map((c) => {
        const key = outputName(c);
        const type: ReportColumn['type'] = c.aggregate ? (c.aggregate === 'min' || c.aggregate === 'max' ? (isDateType(types[c.column]) ? 'datetime' : 'number') : 'number') : c.bucket ? 'datetime' : isDateType(types[c.column]) ? 'datetime' : isNumberType(types[c.column]) ? 'number' : 'string';
        return { key, type };
    });
}

// ---------------------------------------------------------------- suggested blocks

export interface DatasetColumns {
    id: string;
    columns: { key: string; type?: string; label?: string; hidden?: boolean }[];
    rowCount?: number;
}

const free = (taken: Set<string>, base: string): string => {
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}${n}`;
    taken.add(id);
    return id;
};

/**
 * Blocks suggested from the datasets: for each, a stat when it has one row and a number, a chart when it has a date or a
 * category column with a number (a line for dates, bars for categories) and a table.
 */
export function suggestBlocks(datasets: DatasetColumns[], takenIds: Iterable<string> = []): ReportBlock[] {
    const taken = new Set(takenIds);
    const blocks: ReportBlock[] = [];
    for (const d of datasets) {
        const cols = d.columns.filter((c) => !c.hidden);
        const numeric = cols.filter((c) => isNumberType(c.type) && c.type !== 'duration' ? true : c.type === 'duration');
        const dates = cols.filter((c) => isDateType(c.type));
        const categories = cols.filter((c) => !isNumberType(c.type) && !isDateType(c.type) && c.type !== 'boolean');
        if (d.rowCount === 1 && numeric.length > 0) {
            blocks.push({ id: free(taken, `${d.id}-stat`), type: 'stat', dataset: d.id, value: numeric[0].key, aggregate: 'first', title: numeric[0].label ?? labelOf(numeric[0].key) });
        } else if (numeric.length > 0 && (dates.length > 0 || categories.length > 0) && (d.rowCount ?? 2) > 1) {
            const x = dates[0] ?? categories[0];
            blocks.push({
                id: free(taken, `${d.id}-chart`),
                type: 'chart',
                dataset: d.id,
                title: `${labelOf(numeric[0].key)} by ${(x.label ?? labelOf(x.key)).toLowerCase()}`,
                chart: { kind: dates[0] ? 'line' : 'bar', x: x.key, series: numeric.slice(0, 3).map((c) => ({ column: c.key })), ...(dates[0] ? { bucket: 'day' as Bucket } : {}) },
            });
        }
        blocks.push({ id: free(taken, `${d.id}-table`), type: 'table', dataset: d.id, title: labelOf(d.id) });
    }
    return blocks;
}

/** Moves the block `id` to `to` (0-based), or before/after another block. */
export function moveBlock(blocks: ReportBlock[], id: string, where: { to?: number; before?: string; after?: string }): ReportBlock[] {
    const from = blocks.findIndex((b) => b.id === id);
    if (from < 0) throw ReportError.of('not_found', `the report has no block "${id}"`);
    const rest = blocks.filter((b) => b.id !== id);
    let at: number;
    if (where.to !== undefined) at = Math.max(0, Math.min(rest.length, where.to));
    else {
        const ref = where.before ?? where.after;
        const i = rest.findIndex((b) => b.id === ref);
        if (i < 0) throw ReportError.of('not_found', `the report has no block "${ref}"`);
        at = where.before !== undefined ? i : i + 1;
    }
    rest.splice(at, 0, blocks[from]);
    return rest;
}

/** The cron presets of `reports schedules add`. */
export const CRON_PRESETS: { value: string; label: string }[] = [
    { value: '0 * * * *', label: 'Every hour' },
    { value: '0 9 * * *', label: 'Every day at 09:00' },
    { value: '0 9 * * 1-5', label: 'Weekdays at 09:00' },
    { value: '0 9 * * 1', label: 'Every Monday at 09:00' },
    { value: '0 9 1 * *', label: 'The 1st of every month at 09:00' },
];

/** `a,b` or `["a","b"]` -> list. */
export const listOf = (text: string): string[] =>
    text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
