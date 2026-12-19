/**
 * The visual query builder's compiler (contract section 4): a `ReportQueryModel` to SQL text and named parameters
 * (`@p0`, `@p1`, ...) for postgres, mssql, mysql and sqlite. Identifiers are checked against the source's schema and
 * quoted per dialect; values are always bound parameters. The text is fixed by the shared vectors.
 */
import { BUCKETS, DIALECTS, QUERY_OPS, ReportError, type Bucket, type Dialect, type ReportQueryCondition, type ReportQueryModel, type SourceSchema } from './model';

export interface CompiledQuery {
    sql: string;
    /** Parameter name (without `@`) -> value. */
    parameters: Record<string, unknown>;
}

export interface CompileOptions {
    /** `limit` above this answers invalid_definition. */
    maxRows?: number;
    /** A `{ param }` without a value binds null instead of failing (the Console's "Show SQL" before any parameter is set). */
    lenient?: boolean;
}

/** The output name of a builder column: `as`, the column name, or `${aggregate}_${column}` (`count` for `count(*)`). */
export function outputName(col: { column: string; as?: string; aggregate?: string }): string {
    if (col.as) return col.as;
    const name = col.column.includes('.') ? col.column.slice(col.column.lastIndexOf('.') + 1) : col.column;
    if (!col.aggregate) return name;
    return name === '*' ? col.aggregate : `${col.aggregate}_${name}`;
}

export function quoteIdentifier(dialect: Dialect, name: string): string {
    switch (dialect) {
        case 'mssql':
            return `[${name.replace(/]/g, ']]')}]`;
        case 'mysql':
            return `\`${name.replace(/`/g, '``')}\``;
        default:
            return `"${name.replace(/"/g, '""')}"`;
    }
}

/** The SQL that truncates `col` to the start of its bucket (UTC, weeks start on Monday). */
export function bucketSql(dialect: Dialect, bucket: Bucket, col: string, columnType?: string): string {
    switch (dialect) {
        case 'postgres':
            // timestamptz is truncated in UTC whatever the session time zone is (the three-argument form, Postgres 12+)
            return isTimestamptz(columnType) ? `date_trunc('${bucket}', ${col}, 'UTC')` : `date_trunc('${bucket}', ${col})`;
        case 'mssql':
            if (bucket === 'week') return `DATEADD(day, -((DATEDIFF(day, 0, ${col})) % 7), CAST(${col} AS date))`;
            return `DATEADD(${bucket}, DATEDIFF(${bucket}, 0, ${col}), 0)`;
        case 'mysql':
            switch (bucket) {
                case 'hour':
                    return `DATE_FORMAT(${col}, '%Y-%m-%d %H:00:00')`;
                case 'day':
                    return `DATE(${col})`;
                case 'week':
                    return `DATE_SUB(DATE(${col}), INTERVAL WEEKDAY(${col}) DAY)`;
                case 'month':
                    return `DATE_FORMAT(${col}, '%Y-%m-01')`;
                case 'quarter':
                    return `DATE_ADD(MAKEDATE(YEAR(${col}), 1), INTERVAL (QUARTER(${col}) - 1) QUARTER)`;
                default:
                    return `DATE_FORMAT(${col}, '%Y-01-01')`;
            }
        default:
            switch (bucket) {
                case 'hour':
                    return `strftime('%Y-%m-%d %H:00:00', ${col})`;
                case 'day':
                    return `date(${col})`;
                case 'week':
                    return `date(${col}, '-6 days', 'weekday 1')`;
                case 'month':
                    return `strftime('%Y-%m-01', ${col})`;
                case 'quarter':
                    return `strftime('%Y-', ${col}) || substr('01040710', (CAST(strftime('%m', ${col}) AS INTEGER) - 1) / 3 * 2 + 1, 2) || '-01'`;
                default:
                    return `strftime('%Y-01-01', ${col})`;
            }
    }
}

/** `timestamp with time zone` / `timestamptz` (also with a precision, `timestamp(3) with time zone`). */
export function isTimestamptz(type: string | undefined): boolean {
    return !!type && /timestamptz|with time zone/i.test(type);
}

const invalid = (message: string, path: string) => ReportError.of('invalid_definition', message, { path });

/** Syntactic checks of a builder model that need no schema (also used by the definition validator). */
export function checkQueryModel(model: unknown, path: string, maxRows?: number): asserts model is ReportQueryModel {
    const m = model as ReportQueryModel;
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw invalid('the model must be an object', path);
    if (!m.from || typeof m.from !== 'object' || typeof m.from.table !== 'string' || !m.from.table) throw invalid('from.table is required', `${path}.from`);
    for (const [i, j] of (m.joins ?? []).entries()) {
        const p = `${path}.joins[${i}]`;
        if (!j || typeof j.table !== 'string' || !j.table) throw invalid('a join needs a table', p);
        if (typeof j.alias !== 'string' || !j.alias) throw invalid('a join needs an alias', p);
        if (j.type !== 'inner' && j.type !== 'left') throw invalid('a join is inner or left', p);
        if (!Array.isArray(j.on) || j.on.length === 0) throw invalid('a join needs at least one on condition', p);
        for (const o of j.on) if (!o || typeof o.left !== 'string' || typeof o.right !== 'string') throw invalid('on needs left and right columns', p);
    }
    if (!Array.isArray(m.columns) || m.columns.length === 0) throw invalid('at least one column is required', `${path}.columns`);
    const names = new Set<string>();
    for (const [i, c] of m.columns.entries()) {
        const p = `${path}.columns[${i}]`;
        if (!c || typeof c.column !== 'string' || !c.column) throw invalid('column is required', p);
        if (c.aggregate && !['count', 'countDistinct', 'sum', 'avg', 'min', 'max'].includes(c.aggregate)) throw invalid(`unknown aggregate "${c.aggregate}"`, p);
        if (c.bucket && !BUCKETS.includes(c.bucket)) throw invalid(`unknown bucket "${c.bucket}"`, p);
        if (c.bucket && c.aggregate) throw invalid('a column is bucketed or aggregated, not both', p);
        if (c.column === '*' && c.aggregate !== 'count') throw invalid('"*" is only allowed with the count aggregate', p);
        if (c.as !== undefined && (typeof c.as !== 'string' || !/^[A-Za-z_][A-Za-z0-9_ ]{0,63}$/.test(c.as))) throw invalid('invalid output name', p);
        const name = outputName(c);
        if (names.has(name)) throw invalid(`duplicate output name "${name}"`, p);
        names.add(name);
    }
    for (const [i, w] of (m.where ?? []).entries()) {
        const p = `${path}.where[${i}]`;
        if (!w || typeof w.column !== 'string' || !w.column) throw invalid('column is required', p);
        if (!QUERY_OPS.includes(w.op)) throw invalid(`unknown operator "${String(w.op)}"`, p);
        checkConditionValue(w, p);
    }
    for (const [i, o] of (m.orderBy ?? []).entries()) if (!o || typeof o.column !== 'string' || !o.column) throw invalid('column is required', `${path}.orderBy[${i}]`);
    if (m.limit !== undefined) {
        if (!Number.isInteger(m.limit) || m.limit < 1) throw invalid('limit must be a positive integer', `${path}.limit`);
        if (maxRows !== undefined && m.limit > maxRows) throw invalid(`limit is above the maximum of ${maxRows} rows`, `${path}.limit`);
    }
}

const isParamRef = (v: unknown): v is { param: string } => !!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { param?: unknown }).param === 'string';

function checkConditionValue(w: ReportQueryCondition, p: string): void {
    const v = w.value;
    switch (w.op) {
        case 'isNull':
        case 'isNotNull':
            return;
        case 'between':
            if (!Array.isArray(v) || v.length !== 2) throw invalid('between needs [low, high]', p);
            return;
        case 'inRange':
            if (!isParamRef(v)) throw invalid('inRange needs { param } of a dateRange parameter', p);
            return;
        case 'in':
        case 'notIn':
            if (!Array.isArray(v) && !isParamRef(v)) throw invalid(`${w.op} needs an array or { param }`, p);
            return;
        default:
            if (v === undefined) throw invalid('a value is required', p);
            if (Array.isArray(v)) throw invalid(`${w.op} takes one value`, p);
            if (!isParamRef(v) && v !== null && typeof v === 'object') throw invalid('the value must be a literal or { param }', p);
            if (w.op === 'contains' || w.op === 'startsWith' || w.op === 'endsWith') {
                if (!isParamRef(v) && typeof v !== 'string') throw invalid(`${w.op} needs a text value`, p);
            }
    }
}

/** The report parameter names a builder model refers to (`range.from` -> `range`). */
export function referencedParams(model: ReportQueryModel): string[] {
    const out = new Set<string>();
    const add = (v: unknown) => {
        if (isParamRef(v)) out.add(v.param.split('.')[0]);
    };
    for (const w of model.where ?? []) {
        if (Array.isArray(w.value)) w.value.forEach(add);
        else add(w.value);
    }
    return [...out];
}

/** The value of a report parameter reference: `range.from` / `range.to` reach into a dateRange. */
function paramValue(ref: string, values: Record<string, unknown>, lenient: boolean): unknown {
    const [name, sub] = ref.split('.', 2);
    if (!(name in values) || values[name] === undefined) {
        if (lenient) return null;
        throw ReportError.of('invalid_parameter', `the parameter "${name}" has no value`, { parameter: name });
    }
    const v = values[name];
    if (sub === undefined) return v;
    if (v && typeof v === 'object' && sub in (v as object)) return (v as Record<string, unknown>)[sub];
    throw ReportError.of('invalid_parameter', `the parameter "${ref}" has no value`, { parameter: name });
}

interface TableInfo {
    alias: string;
    columns: Map<string, string | undefined>;
}

/** Compiles `model` for `dialect`; identifiers must exist in `schema`; `paramValues` are the resolved report parameters. */
export function compileQuery(model: ReportQueryModel, dialect: Dialect, schema: SourceSchema, paramValues: Record<string, unknown> = {}, options: CompileOptions = {}): CompiledQuery {
    if (!DIALECTS.includes(dialect)) throw invalid(`unknown dialect "${String(dialect)}"`, 'dialect');
    checkQueryModel(model, 'model', options.maxRows);
    const q = (name: string) => quoteIdentifier(dialect, name);
    const parameters: Record<string, unknown> = {};
    const bind = (value: unknown): string => {
        const name = `p${Object.keys(parameters).length}`;
        parameters[name] = value;
        return `@${name}`;
    };

    const tables = new Map<string, TableInfo>();
    const tableSql = (t: { table: string; schema?: string; alias?: string }, path: string): string => {
        const found = schema.tables.find((s) => s.name === t.table && (t.schema === undefined || s.schema === t.schema));
        if (!found) throw ReportError.of('unknown_column', `unknown table "${t.schema ? `${t.schema}.` : ''}${t.table}"`, { column: t.table, path });
        const alias = t.alias ?? t.table;
        if (tables.has(alias)) throw invalid(`duplicate table alias "${alias}"`, path);
        tables.set(alias, { alias, columns: new Map(found.columns.map((c) => [c.name, c.type] as const)) });
        const qualified = t.schema ? `${q(t.schema)}.${q(t.table)}` : q(t.table);
        return t.alias && t.alias !== t.table ? `${qualified} AS ${q(t.alias)}` : qualified;
    };
    const fromSql = tableSql(model.from, 'model.from');
    const fromAlias = model.from.alias ?? model.from.table;
    const joinSql = (model.joins ?? []).map((j, i) => ({ j, sql: tableSql(j, `model.joins[${i}]`) }));

    const ref = (column: string): string => {
        const dot = column.indexOf('.');
        const alias = dot < 0 ? fromAlias : column.slice(0, dot);
        const name = dot < 0 ? column : column.slice(dot + 1);
        const t = tables.get(alias);
        if (!t || !t.columns.has(name)) throw ReportError.of('unknown_column', `unknown column "${column}"`, { column });
        return `${q(alias)}.${q(name)}`;
    };

    const typeOf = (column: string): string | undefined => {
        const dot = column.indexOf('.');
        return tables.get(dot < 0 ? fromAlias : column.slice(0, dot))?.columns.get(dot < 0 ? column : column.slice(dot + 1));
    };

    const joins = joinSql.map(({ j, sql }) => `${j.type === 'inner' ? 'INNER' : 'LEFT'} JOIN ${sql} ON ${j.on.map((o) => `${ref(o.left)} = ${ref(o.right)}`).join(' AND ')}`);

    const select: string[] = [];
    const group: string[] = [];
    const outputs = new Set<string>();
    let aggregated = false;
    for (const c of model.columns) {
        const out = outputName(c);
        outputs.add(out);
        let expr: string;
        if (c.aggregate) {
            aggregated = true;
            const target = c.column === '*' ? '*' : ref(c.column);
            expr = c.aggregate === 'countDistinct' ? `COUNT(DISTINCT ${target})` : `${c.aggregate.toUpperCase()}(${target})`;
        } else {
            expr = c.bucket ? bucketSql(dialect, c.bucket, ref(c.column), typeOf(c.column)) : ref(c.column);
            group.push(expr);
        }
        select.push(`${expr} AS ${q(out)}`);
    }

    const where: string[] = [];
    const operand = (v: unknown): string => (isParamRef(v) ? bind(paramValue(v.param, paramValues, !!options.lenient)) : bind(v));
    const escapeLike = (s: string) => {
        let out = s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
        if (dialect === 'mssql') out = out.replace(/\[/g, '\\[');
        return out;
    };
    const likeEscape = dialect === 'mysql' ? "ESCAPE '\\\\'" : "ESCAPE '\\'";
    for (const w of model.where ?? []) {
        const col = ref(w.column);
        const v = w.value;
        switch (w.op) {
            case 'isNull':
                where.push(`${col} IS NULL`);
                break;
            case 'isNotNull':
                where.push(`${col} IS NOT NULL`);
                break;
            case '=':
            case '!=':
                if (v === null) where.push(`${col} IS ${w.op === '=' ? '' : 'NOT '}NULL`);
                else where.push(`${col} ${w.op === '=' ? '=' : '<>'} ${operand(v)}`);
                break;
            case '<':
            case '<=':
            case '>':
            case '>=':
                where.push(`${col} ${w.op} ${operand(v)}`);
                break;
            case 'in':
            case 'notIn': {
                const list = isParamRef(v) ? paramValue(v.param, paramValues, !!options.lenient) : v;
                const items = Array.isArray(list) ? list : list === null || list === undefined ? [] : [list];
                if (items.length === 0) where.push(w.op === 'in' ? '1 = 0' : '1 = 1');
                else where.push(`${col} ${w.op === 'in' ? 'IN' : 'NOT IN'} (${items.map((i) => bind(i)).join(', ')})`);
                break;
            }
            case 'contains':
            case 'startsWith':
            case 'endsWith': {
                const raw = isParamRef(v) ? paramValue(v.param, paramValues, !!options.lenient) : v;
                const text = escapeLike(String(raw ?? ''));
                const pattern = w.op === 'contains' ? `%${text}%` : w.op === 'startsWith' ? `${text}%` : `%${text}`;
                const p = bind(pattern);
                where.push(dialect === 'postgres' ? `${col} ILIKE ${p} ${likeEscape}` : `LOWER(${col}) LIKE LOWER(${p}) ${likeEscape}`);
                break;
            }
            case 'between': {
                const [low, high] = v as unknown[];
                const a = operand(low);
                const b = operand(high);
                where.push(`${col} BETWEEN ${a} AND ${b}`);
                break;
            }
            default: {
                const range = paramValue((v as { param: string }).param, paramValues, !!options.lenient);
                const r = (range ?? {}) as { from?: unknown; to?: unknown };
                const a = bind(r.from ?? null);
                const b = bind(r.to ?? null);
                where.push(`${col} >= ${a} AND ${col} < ${b}`);
            }
        }
    }

    const order: string[] = [];
    for (const o of model.orderBy ?? []) {
        const target = outputs.has(o.column) ? q(o.column) : ref(o.column);
        order.push(`${target}${o.desc ? ' DESC' : ''}`);
    }

    const top = dialect === 'mssql' && model.limit !== undefined ? `TOP (${model.limit}) ` : '';
    let sql = `SELECT ${top}${select.join(', ')} FROM ${fromSql}`;
    if (joins.length) sql += ` ${joins.join(' ')}`;
    if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
    if (aggregated && group.length) sql += ` GROUP BY ${group.join(', ')}`;
    if (order.length) sql += ` ORDER BY ${order.join(', ')}`;
    if (dialect !== 'mssql' && model.limit !== undefined) sql += ` LIMIT ${model.limit}`;
    return { sql, parameters };
}
