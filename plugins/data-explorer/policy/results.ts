import {
    DataExplorerLanguage,
    DataExplorerObject,
    DataExplorerProviderOptions,
    DataExplorerResult,
    DataExplorerSchemaResult,
    DataExplorerSchemaTable,
} from '@qodalis/cli-server-abstractions';
import {
    PatternSet,
    columnPatterns,
    ruleColumns,
    compilePatterns,
    isObjectAllowed,
} from './patterns';
import {
    SQL_READINGS,
    tokenizeSql,
} from './sql-lexer';

/**
 * Whether an object of the source may be shown: no `allowedObjects` allows all; otherwise the name the
 * database opens it by must be allowed by {@link isObjectAllowed}, the rule queries are checked by. A bare
 * name (no dot) with a namespace is also allowed when `<namespace>.<label>` is: it is reachable as that.
 * Give the object from the provider's own listing, never one built from what a client sent.
 */
export function objectAllowed(
    object: DataExplorerObject,
    options: { allowedObjects?: readonly string[]; language?: DataExplorerLanguage | string },
): boolean {
    const patterns = options.allowedObjects;
    if (!patterns?.length) return true;
    if (isObjectAllowed(object.name, patterns, options.language)) return true;
    return !!object.namespace && !object.name.includes('.') && isObjectAllowed(`${object.namespace}.${object.label}`, patterns, options.language);
}

// ── Results ─────────────────────────────────────────────────────────

export const MASK = '***';

/** How many enclosing keys a key's dotted path is matched against (the whole path is matched as well). */
const MAX_PATH_SUFFIX_PARTS = 16;

/**
 * Whether a key at `path` (the keys from the root to it, the key last) is covered by the patterns: by the key alone
 * (`email`), by a dotted path that ends with it (`contact.email`, `*.email`, `contact.*`) or by the last part of a
 * key that is itself a dotted name (a flattened `contact.email` of Elasticsearch's `fields`). The whole path counts too,
 * so a pattern spelled from the root works.
 */
export function pathHit(set: PatternSet, path: readonly string[]): boolean {
    if (!set.size) return false;
    const key = path[path.length - 1];
    if (set.matches(key)) return true;
    const dot = key.lastIndexOf('.');
    if (dot >= 0 && set.matches(key.slice(dot + 1))) return true;
    let suffix = key;
    for (let k = path.length - 2, n = 0; k >= 0; k--, n++) {
        suffix = `${path[k]}.${suffix}`;
        if (n < MAX_PATH_SUFFIX_PARTS && set.matches(suffix)) return true;
    }
    return path.length - 1 > MAX_PATH_SUFFIX_PARTS && set.matches(suffix);
}

function maskValue(value: unknown, mask: PatternSet, drop: PatternSet, path: string[]): unknown {
    if (typeof value === 'string') return maskJsonSet(value, mask, drop, path);
    if (Array.isArray(value)) return value.map((v) => maskValue(v, mask, drop, path));
    if (value === null || typeof value !== 'object' || value instanceof Date) return value;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        path.push(key);
        const dropped = pathHit(drop, path);
        if (!dropped) out[key] = pathHit(mask, path) ? (v === null || v === undefined ? v : MASK) : maskValue(v, mask, drop, path);
        path.pop();
    }
    return out;
}

/**
 * The value with the keys that match `mask` replaced by {@link MASK} and the ones that match `drop` removed, at any
 * depth. A key matches by its own name, by a dotted path from any ancestor (`contact.email`, `*.email`, `contact.*`, see
 * {@link pathHit}) or by its whole path. `path` is the keys above `value` (none for a row).
 */
export function maskObject(value: unknown, mask: readonly string[], drop: readonly string[], path: readonly string[] = []): unknown {
    return maskValue(value, compilePatterns(mask), compilePatterns(drop), [...path]);
}

function maskJsonSet(text: string, mask: PatternSet, drop: PatternSet, path: string[]): string {
    const start = text.trimStart()[0];
    if (start !== '{' && start !== '[') return text;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return text;
    }
    if (parsed === null || typeof parsed !== 'object') return text;
    const masked = JSON.stringify(maskValue(parsed, mask, drop, path));
    return masked === JSON.stringify(parsed) ? text : masked;
}

/**
 * A string holding a JSON object or array (a JSON column, an Elasticsearch answer) masked like a
 * document and written back compact; kept as written when nothing changed or it is not JSON.
 */
export function maskJsonText(text: string, mask: readonly string[], drop: readonly string[]): string {
    return maskJsonSet(text, compilePatterns(mask), compilePatterns(drop), []);
}

/**
 * Documents (Mongo, Elasticsearch, JSON): the field `name` (a dotted path such as `address.city.zip`) is meant by a rule when the
 * rule matches the path or any parent of it: for each prefix of the path (`address`, `address.city`, `address.city.zip`)
 * {@link pathHit} says whether the rule hits it (the last key, or the path suffix of any length: `b.c` hits `a.b.c` and `x.a.b.c`).
 * So masking or dropping a parent field covers every sub-field, as the rows do (the whole value of the parent is masked).
 */
function documentPathHit(set: PatternSet, name: string): boolean {
    if (!set.size) return false;
    if (!name.includes('.')) return pathHit(set, [name]);
    const path = name.split('.');
    for (let k = 1; k <= path.length; k++) if (pathHit(set, path.slice(0, k))) return true;
    return false;
}

/**
 * THE rule that decides whether a column is meant by a mask or drop pattern, for every path (query results, browse, sort,
 * `fields`, describe, relations, `columnTypes`): SQL by `matchesColumnName` (a dotted pattern works by its last part:
 * `emp.salary` and `*.salary` match a column `salary`), documents by `pathHit` (a dotted field name is a path).
 */
export function columnMatcher(options: { language?: string }): (set: PatternSet, name: string) => boolean {
    return options.language === DataExplorerLanguage.Sql
        ? (set, name) => set.matchesColumnName(name)
        : (set, name) => documentPathHit(set, name);
}

/** Whether `name` is masked (`'mask'`) or dropped (`'drop'`) on a source: {@link columnMatcher} over the source's patterns. */
export function columnHit(options: DataExplorerProviderOptions, kind: 'mask' | 'drop', name: string): boolean {
    return columnMatcher(options)(columnPatterns(options)[kind], name);
}

/**
 * Masks and drops columns (`maskColumns`, `dropColumns`) in a result, in place; returns it. A SQL result says which
 * column a value is in, not which table it came from, so a dotted pattern works by its last part there (`users.ssn`
 * and `*.ssn` match a column called `ssn`); in documents (Mongo, Elasticsearch, JSON columns) a dotted pattern is a path
 * (`contact.email` is masked by `email`, `contact.email`, `*.email` and `contact.*`).
 */
export function applyColumnPolicy(result: DataExplorerResult, options: DataExplorerProviderOptions): DataExplorerResult {
    const { mask, drop } = columnPatterns(options);
    if (!mask.size && !drop.size) return result;
    const column = columnMatcher(options);
    if (result.columns) {
        const names = result.columns;
        const keep = names.map((c) => !column(drop, c));
        const masked = names.map((c) => column(mask, c));
        result.columns = names.filter((_, i) => keep[i]);
        result.rows = (result.rows as unknown[]).map((row) =>
            Array.isArray(row)
                ? row
                      .map((v, i) => (masked[i] && v !== null && v !== undefined ? MASK : maskValue(v, mask, drop, [names[i] ?? ''])))
                      .filter((_, i) => keep[i])
                : maskRow(row, mask, drop, column),
        ) as DataExplorerResult['rows'];
    } else {
        result.rows = (result.rows as unknown[]).map((row) => maskRow(row, mask, drop, column)) as DataExplorerResult['rows'];
    }
    return result;
}

/** A row that is an object: its keys are the top level (columns of a SQL row, fields of a document). */
function maskRow(row: unknown, mask: PatternSet, drop: PatternSet, column: (set: PatternSet, name: string) => boolean): unknown {
    if (row === null || typeof row !== 'object' || Array.isArray(row) || row instanceof Date) return maskValue(row, mask, drop, []);
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(row as Record<string, unknown>)) {
        if (column(drop, key)) continue;
        out[key] = column(mask, key) ? (v === null || v === undefined ? v : MASK) : maskValue(v, mask, drop, [key]);
    }
    return out;
}

// PostgreSQL: 'relation "users" does not exist', 'column "countrycode" does not exist', 'column u.countrycode does not exist'
export const MISSING_NAME_RE = /\b(relation|column) (?:"?[^"\s.]+"?\.)?"?([^"\s.]+)"? does not exist/;
// MySQL (table names are case-sensitive on Linux): "Table 'shop.users' doesn't exist"
export const MYSQL_MISSING_TABLE_RE = /\bTable '(?:[^'.]+\.)?([^'.]+)' doesn't exist/;
// SQL Server with a case-sensitive collation: "Invalid object name 'users'.", "Invalid column name 'countrycode'."
export const MSSQL_MISSING_NAME_RE = /\bInvalid (object|column) name '(?:[^'.]+\.)*([^'.]+)'/;

/** The table (`table: true`) or column an error says does not exist, as the database reports it. */
export function missingNameIn(error: string): { table: boolean; name: string } | undefined {
    let m = MISSING_NAME_RE.exec(error);
    if (m) return { table: m[1] === 'relation', name: m[2] };
    m = MYSQL_MISSING_TABLE_RE.exec(error);
    if (m) return { table: true, name: m[1] };
    m = MSSQL_MISSING_NAME_RE.exec(error);
    if (m) return { table: m[1] === 'object', name: m[2] };
    return undefined;
}

/** The name of `schema` that differs from the missing one only in case; undefined for none, the same name, or several. */
export function caseMatch(missing: { table: boolean; name: string }, schema: DataExplorerSchemaResult): string | undefined {
    const lower = missing.name.toLowerCase();
    const names = missing.table
        ? schema.tables.map((t) => t.name.split('.').pop()!)
        : schema.tables.flatMap((t) => t.columns.map((c) => c.name));
    const matches = [...new Set(names.filter((n) => n.toLowerCase() === lower))];
    return matches.length === 1 && matches[0] !== missing.name ? matches[0] : undefined;
}

/**
 * For an error saying a table or column does not exist (PostgreSQL folds unquoted names to lower case):
 * the hint naming the same name with its capitals, from `schema` as the source shows it (`filterSchema`),
 * so a hidden table or dropped column is never named. Undefined when nothing matches.
 */
export function nameCaseHint(error: string, schema: DataExplorerSchemaResult | undefined): string | undefined {
    const missing = schema ? missingNameIn(error) : undefined;
    const match = missing && caseMatch(missing, schema!);
    return match === undefined ? undefined : `Names with capital letters need double quotes: "${match}"`;
}

/** ANSI quoting of a name: `"Users"` (the default of `IDataExplorerProvider.quoteName`). */
export function ansiQuoteName(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
}

/**
 * The query with the name an error says does not exist written as `schema` spells it and quoted by
 * `quote`, so `select * from Users` runs as `select * from "Users"`; undefined when the error names no
 * such table or column. Only an unquoted name outside strings and comments under every dialect's
 * reading ({@link SQL_READINGS}) is changed, never a function name (`count(`).
 */
export function fixNameCase(
    query: string,
    error: string,
    schema: DataExplorerSchemaResult | undefined,
    quote: (name: string) => string = ansiQuoteName,
): string | undefined {
    const missing = schema ? missingNameIn(error) : undefined;
    const match = missing && caseMatch(missing, schema!);
    if (!missing || match === undefined) return undefined;
    const lower = missing.name.toLowerCase();
    let starts: Set<number> | undefined;
    for (const reading of SQL_READINGS) {
        const tokens = tokenizeSql(query, reading);
        const here = new Set(
            tokens
                .filter((t, i) => t.kind === 'word' && t.raw.toLowerCase() === lower && !(tokens[i + 1]?.kind === 'punct' && tokens[i + 1].value === '('))
                .map((t) => t.start!),
        );
        starts = starts ? new Set([...starts].filter((s) => here.has(s))) : here;
    }
    if (!starts?.size) return undefined;
    const quoted = quote(match);
    let fixed = query;
    for (const start of [...starts].sort((a, b) => b - a)) {
        fixed = fixed.slice(0, start) + quoted + fixed.slice(start + missing.name.length);
    }
    return fixed;
}

/** A schema table as the object the policy matches `allowedObjects` against. */
export function schemaTableObject(table: DataExplorerSchemaTable): DataExplorerObject {
    const label = table.namespace ? table.name.split('.').pop()! : table.name;
    return { name: table.name, namespace: table.namespace, label, type: table.type };
}

/** Whether a column is dropped: by its name, or by `table.column` (a pattern with a dot, `users.ssn`, `*.ssn`). */
function droppedColumn(drop: PatternSet, table: string, column: string): boolean {
    // The table is known here, so a dotted pattern is read as a path and not by its last part
    return drop.matches(column) || drop.matches(`${table}.${column}`) || drop.matches(`${table.split('.').pop()}.${column}`);
}

/** The schema as the source shows it: allowed tables only, without dropped columns. */
export function filterSchema(schema: DataExplorerSchemaResult, options: DataExplorerProviderOptions): DataExplorerSchemaResult {
    const drop = compilePatterns(ruleColumns(options).dropColumns);
    return {
        ...schema,
        tables: schema.tables
            .filter((t) => objectAllowed(schemaTableObject(t), { allowedObjects: options.allowedObjects, language: options.language }))
            .map((t) => (drop.size ? { ...t, columns: t.columns.filter((c) => !droppedColumn(drop, t.name, c.name)) } : t)),
    };
}

/** `show collections` (MongoDB) lists only the allowed collections. */
export function filterListing(result: DataExplorerResult, options: DataExplorerProviderOptions, query: string): DataExplorerResult {
    const allowed = options.allowedObjects;
    if (!allowed?.length || (options.language !== DataExplorerLanguage.Shell && options.language !== DataExplorerLanguage.Json) || !/^show\s+collections/i.test(query.trim())) {
        return result;
    }
    result.rows = (result.rows as Record<string, unknown>[]).filter(
        (r) => typeof r?.name === 'string' && isObjectAllowed(r.name, allowed, options.language),
    );
    result.rowCount = result.rows.length;
    return result;
}
