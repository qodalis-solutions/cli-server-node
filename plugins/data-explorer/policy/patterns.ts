import { DataExplorerLanguage } from '@qodalis/cli-server-abstractions';
import { maskedColumnMessage } from './limits';
import { asciiLower } from './sql-lexer';

/*
 * Patterns come from a source's configuration (`allowedObjects`, `maskColumns`, `dropColumns`); the text a request
 * brings (a table, a key, an index, a field, a column) is only ever the SUBJECT of a match against them. No regular
 * expression is built from request text anywhere in the policy, and the matcher here never backtracks more than
 * once per `*`, so a name of a hundred thousand characters costs a hundred thousand steps, not an hour.
 */

/**
 * A glob (`*` matches anything) as a regular expression: case-insensitive by default (SQL names and column
 * patterns), case-sensitive for `caseInsensitive: false` (Redis keys, Mongo collections, Elasticsearch indices).
 * Kept for callers outside the policy; the policy itself matches with {@link wildcardMatch} and never builds a
 * regular expression from request text.
 */
export function globToRegExp(pattern: string, caseInsensitive = true): RegExp {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, caseInsensitive ? 'i' : '');
}

/**
 * Whether `text` matches the glob `pattern` (`*` matches any run of characters, every other character, `?` too,
 * matches itself; case-sensitive: lower-case both for a case-insensitive match). The two-pointer algorithm with one
 * backtrack point: O(text x pattern) at worst, no exponential blow-up.
 */
export function wildcardMatch(pattern: string, text: string): boolean {
    let p = 0;
    let t = 0;
    let star = -1;
    let mark = 0;
    const pl = pattern.length;
    const tl = text.length;
    while (t < tl) {
        const pc = p < pl ? pattern.charCodeAt(p) : -1;
        if (pc === 42) {
            star = p++;
            mark = t;
        } else if (pc === text.charCodeAt(t)) {
            p++;
            t++;
        } else if (star >= 0) {
            p = star + 1;
            t = ++mark;
        } else {
            return false;
        }
    }
    while (p < pl && pattern.charCodeAt(p) === 42) p++;
    return p === pl;
}

/**
 * The spelling a deny rule (a masked or dropped column) compares names by: Unicode compatibility decomposition (NFKD), combining
 * marks removed, lower case, the dotless `ı` as `i`. SQL Server resolves a name by its collation: fullwidth `ｅｍａｉｌ` is `email` in every
 * width-insensitive collation (the default ones), `émail`, `e` + a combining acute and `emaıl` are `email` in an accent-insensitive one
 * (`Latin1_General_CI_AI`; verified on SQL Server), and MySQL folds the long s `ſ` to `s` in some collations. A mask compared by plain
 * lower-casing would miss such a spelling, so a mask or drop matches every spelling that folds to its own, in the query and in the
 * result's column names alike. It over-matches on purpose: a column wrongly masked loses nothing but a value.
 */
export function foldName(name: string): string {
    // SQL Server ignores the spaces at the end of a name (`"email "` is `email`), so they are no part of the spelling a rule compares
    const trimmed = name.replace(/ +$/, '');
    if (!/[^\x00-\x7f]/.test(trimmed)) return asciiLower(trimmed);
    return trimmed.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/ı/g, 'i');
}

/**
 * A rule written with the quotes of SQL (`"salary"`, `[salary]`, `` `salary` ``, `'salary'`, `emp."salary"`, `"emp"."salary"`) is the
 * same rule unquoted: one layer of matching quotes or brackets is removed from each dot-separated part.
 */
export function stripRuleQuotes(pattern: string): string {
    if (!/["'`\[\]]/.test(pattern)) return pattern;
    return pattern
        .split('.')
        .map((part) => {
            const first = part[0];
            const last = part[part.length - 1];
            return part.length >= 2 && ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '`' && last === '`') || (first === '[' && last === ']')) ? part.slice(1, -1) : part;
        })
        .join('.');
}

/** A set of glob patterns compiled once: exact names in a Set, wildcard patterns for the linear matcher. */
export class PatternSet {
    private readonly exact = new Set<string>();
    private readonly wild: string[] = [];
    /** The last dotted part of each dotted pattern (`users.ssn` -> `ssn`), for results that carry no table. */
    private readonly partExact = new Set<string>();
    private readonly partWild: string[] = [];
    readonly size: number;

    /**
     * @param caseInsensitive - Names compare case-insensitively (SQL names and column patterns), else exactly (Redis keys, Mongo collections).
     * @param deny - The set is a deny rule (masked or dropped columns): names compare by {@link foldName}, so a look-alike spelling
     * hits the rule too. An allow rule (`allowedObjects`) never folds that far: a look-alike must NOT match what is allowed.
     */
    constructor(patterns: readonly string[] | undefined, private readonly caseInsensitive: boolean, private readonly deny = false) {
        let size = 0;
        for (const raw of patterns ?? []) {
            if (typeof raw !== 'string' || !raw) continue;
            const unquoted = stripRuleQuotes(raw);
            if (!unquoted) continue;
            size++;
            const pattern = this.key(unquoted);
            if (pattern.includes('*')) this.wild.push(pattern);
            else this.exact.add(pattern);
            const dot = pattern.lastIndexOf('.');
            if (dot >= 0 && dot < pattern.length - 1) {
                const part = pattern.slice(dot + 1);
                // A dotted pattern that ends in nothing but wildcards (`users.*`) names no column: a SQL result carries no table
                if (/^\*+$/.test(part)) continue;
                if (part.includes('*')) this.partWild.push(part);
                else this.partExact.add(part);
            }
        }
        this.size = size;
    }

    private key(name: string): string {
        if (!this.caseInsensitive) return name;
        return this.deny ? foldName(name) : name.toLowerCase();
    }

    /** Whether `name` matches a pattern as a whole. */
    matches(name: string): boolean {
        if (!this.size) return false;
        const key = this.key(name);
        if (this.exact.has(key)) return true;
        for (const pattern of this.wild) if (wildcardMatch(pattern, key)) return true;
        return false;
    }

    /**
     * Whether a bare column name matches a pattern or the last part of a dotted one (`users.ssn`, `*.ssn` match a
     * column called `ssn`: a SQL result says which column it is, not which table it came from). A dotted pattern
     * whose last part is only a wildcard (`users.*`) matches nothing here.
     */
    matchesColumnName(name: string): boolean {
        if (!this.size) return false;
        if (this.matches(name)) return true;
        const key = this.key(name);
        if (this.partExact.has(key)) return true;
        for (const part of this.partWild) if (wildcardMatch(part, key)) return true;
        return false;
    }
}

const NO_PATTERNS = new PatternSet(undefined, true);
const compiled = new WeakMap<readonly string[], { length: number; ci?: PatternSet; cs?: PatternSet }>();

/** The patterns of a deny rule (masked or dropped columns) compiled (once per array, cached): case-insensitive, names compared by {@link foldName}. */
export function compilePatterns(patterns: readonly string[] | undefined, caseInsensitive = true): PatternSet {
    if (!patterns?.length) return NO_PATTERNS;
    let entry = compiled.get(patterns);
    // An array changed after it was compiled (a pattern pushed) is compiled again
    if (!entry || entry.length !== patterns.length) {
        entry = { length: patterns.length };
        compiled.set(patterns, entry);
    }
    const slot = caseInsensitive ? 'ci' : 'cs';
    return (entry[slot] ??= new PatternSet(patterns, caseInsensitive, caseInsensitive));
}

/** The mask and drop patterns of a source, compiled once per options object. */
export interface ColumnPatterns {
    mask: PatternSet;
    drop: PatternSet;
    /** Masked or dropped. */
    all: PatternSet;
}

const columnPatternCache = new WeakMap<object, { maskColumns?: readonly string[]; dropColumns?: readonly string[]; lengths: string; value: ColumnPatterns }>();

/** The masking modes of a source (`DataExplorerProviderOptions.masking`). */
export type MaskingMode = 'off' | 'results' | 'strict';
export const MASKING_MODES: readonly MaskingMode[] = ['off', 'results', 'strict'];

/** The mode a source runs in: the option, `strict` when it is not set (a value that is no mode counts as `strict` here; the registry refuses it when the source is registered). */
export function maskingMode(options: { masking?: string }): MaskingMode {
    return options.masking === 'off' || options.masking === 'results' ? options.masking : 'strict';
}

/** Whether the query-text checks of masks and drops run: only in `strict` mode. */
export const maskTextChecksOn = (options: { masking?: string }): boolean => maskingMode(options) === 'strict';

/** The mask and drop rules that APPLY to a result: none when the mode is `off`. Every place that reads the rules (results, browse, describe, relations, export) reads them here. */
export function ruleColumns(options: { masking?: string; maskColumns?: readonly string[]; dropColumns?: readonly string[] }): { maskColumns: readonly string[]; dropColumns: readonly string[] } {
    return maskingMode(options) === 'off' ? { maskColumns: [], dropColumns: [] } : { maskColumns: options.maskColumns ?? [], dropColumns: options.dropColumns ?? [] };
}

export function columnPatterns(options: { masking?: string; maskColumns?: readonly string[]; dropColumns?: readonly string[] }): ColumnPatterns {
    const rules = ruleColumns(options);
    const lengths = `${rules.maskColumns.length}:${rules.dropColumns.length}:${maskingMode(options)}`;
    const cached = columnPatternCache.get(options);
    if (cached && cached.maskColumns === options.maskColumns && cached.dropColumns === options.dropColumns && cached.lengths === lengths) return cached.value;
    const value: ColumnPatterns = {
        mask: compilePatterns(rules.maskColumns),
        drop: compilePatterns(rules.dropColumns),
        all: new PatternSet([...rules.maskColumns, ...rules.dropColumns], true, true),
    };
    columnPatternCache.set(options, { maskColumns: options.maskColumns, dropColumns: options.dropColumns, lengths, value });
    return value;
}

/** Whether `name` matches one of the glob `patterns` (case-insensitive). */
export function matchesAny(name: string, patterns: readonly string[] | undefined): boolean {
    return compilePatterns(patterns).matches(name);
}

const objectPatterns = new WeakMap<readonly string[], { length: number; ci?: [PatternSet, PatternSet]; cs?: [PatternSet, PatternSet] }>();

/** The object patterns compiled: all of them, and the ones without a dot (they also match the last part of a qualified name). */
function compileObjectPatterns(patterns: readonly string[], caseInsensitive: boolean): [PatternSet, PatternSet] {
    let entry = objectPatterns.get(patterns);
    if (!entry || entry.length !== patterns.length) {
        entry = { length: patterns.length };
        objectPatterns.set(patterns, entry);
    }
    const slot = caseInsensitive ? 'ci' : 'cs';
    return (entry[slot] ??= [new PatternSet(patterns, caseInsensitive), new PatternSet(patterns.filter((p) => !p.includes('.')), caseInsensitive)]);
}

/**
 * Whether an object name is allowed. SQL: a pattern with a dot matches the qualified name, one without
 * matches the last part (a table in any schema). Every other language (and any `language` given that is not
 * SQL): the pattern matches the whole name, since a dot is no schema there (`secret.orders` is another Mongo
 * collection than `orders`, `.security-7` another index than `security*`). Redis key patterns and
 * Elasticsearch index patterns in the query are matched as written (`rates:*` is allowed by `rates:*`, `*` is not).
 * Without a `language` the SQL rule applies. This is the one rule: the queries and the schema listing both use it.
 * SQL names match case-insensitively, every other language case-sensitively. A pattern with a dot matches a name of as
 * many parts, part by part (`*` stands for characters inside a part, never across a dot); a bare one matches the last part.
 */
export function isObjectAllowed(name: string, patterns: readonly string[], language?: DataExplorerLanguage | string): boolean {
    const wholeName = language !== undefined && language !== DataExplorerLanguage.Sql;
    // SQL names are case-insensitive; Redis keys, Mongo collections and Elasticsearch indices are not
    if (wholeName) return compileObjectPatterns(patterns, false)[0].matches(name);
    // SQL: as the query check reads a name (follow-up 7): a pattern with a dot matches a name of as many parts, part by part, `*` inside a part only;
    // a pattern without one matches the last part of a name of any length
    const names = name.split('.').map(asciiLower);
    for (const pattern of sqlPatternParts(patterns)) {
        const pp = pattern.parts;
        if (pp.length === 1) {
            if (wildcardMatch(asciiLower(pp[0]), names[names.length - 1])) return true;
        } else if (pp.length === names.length && pp.every((part, i) => wildcardMatch(asciiLower(part), names[i]))) return true;
    }
    return false;
}

// ── SQL object names (the recogniser's) ─────────────────────────────

/** One part of an object name as the text wrote it. */
export interface SqlNamePart {
    text: string;
    quoted: boolean;
}

const sqlObjectPatterns = new WeakMap<readonly string[], { length: number; patterns: { parts: string[] }[] }>();

function sqlPatternParts(patterns: readonly string[]): { parts: string[] }[] {
    let entry = sqlObjectPatterns.get(patterns);
    if (!entry || entry.length !== patterns.length) {
        const list: { parts: string[] }[] = [];
        for (const raw of patterns) {
            if (typeof raw !== 'string' || !raw) continue;
            const unquoted = stripRuleQuotes(raw);
            if (unquoted) list.push({ parts: unquoted.split('.') });
        }
        entry = { length: patterns.length, patterns: list };
        sqlObjectPatterns.set(patterns, entry);
    }
    return entry.patterns;
}

/**
 * The name an engine resolves a written name part to, for comparison with an `allowedObjects` pattern part (live, 2026-12-27): PostgreSQL folds an unquoted
 * name to lower case and compares a quoted one exactly; MySQL compares exactly (table and database names are case-sensitive on Linux, the default; a name
 * is never folded); SQL Server and SQLite compare without regard to ASCII case, and SQL Server also ignores the spaces at the end of a name.
 */
function resolvedSqlName(part: SqlNamePart, dialect: 'postgres' | 'mssql' | 'mysql' | 'sqlite'): string {
    switch (dialect) {
        case 'postgres':
            return part.quoted ? part.text : asciiLower(part.text);
        case 'mysql':
            return part.text;
        case 'mssql':
            return asciiLower(part.text.replace(/ +$/, ''));
        default:
            return asciiLower(part.text);
    }
}

const SQL_CATALOG_SCHEMAS: ReadonlySet<string> = new Set(['sys', 'information_schema', 'pg_catalog', 'pg_toast', 'mysql', 'performance_schema']);
/** SQL Server's compatibility views, reachable without a schema (`SELECT * FROM sysobjects`). */
const MSSQL_COMPATIBILITY_VIEWS: ReadonlySet<string> = new Set([
    'sysobjects', 'syscolumns', 'sysindexes', 'sysindexkeys', 'sysusers', 'sysdatabases', 'syslogins', 'sysprocesses', 'sysforeignkeys', 'sysconstraints',
    'syscomments', 'sysdepends', 'sysfiles', 'sysfilegroups', 'sysmembers', 'sysmessages', 'sysperfinfo', 'syspermissions', 'sysprotects', 'sysreferences',
    'systypes', 'sysxlogins', 'sysservers', 'syscharsets', 'syscurconfigs', 'sysconfigures', 'syslanguages', 'syslockinfo', 'sysremotelogins', 'sysoledbusers',
]);

/**
 * Whether resolved name parts name a system catalog or information schema: a part before the last is a catalog schema (`sys.columns`, `db.sys.objects`,
 * `information_schema.columns`, `pg_catalog.pg_class`, `mysql.user`, `performance_schema.x`), or the last part alone is one the engine resolves without a
 * schema (`pg_*` on PostgreSQL, `sqlite_*` on SQLite, SQL Server's `sysobjects` views).
 */
export function isSqlCatalogName(names: readonly string[], dialect: 'postgres' | 'mssql' | 'mysql' | 'sqlite'): boolean {
    for (let i = 0; i < names.length - 1; i++) if (SQL_CATALOG_SCHEMAS.has(asciiLower(names[i]))) return true;
    const last = asciiLower(names[names.length - 1] ?? '');
    if (dialect === 'postgres') return last.startsWith('pg_');
    if (dialect === 'sqlite') return last.startsWith('sqlite_');
    if (dialect === 'mssql') return MSSQL_COMPATIBILITY_VIEWS.has(last);
    return false;
}

/**
 * Whether an object named by the parts a SQL text wrote is allowed by `allowedObjects`. A pattern with a dot matches a name of as many parts, each part
 * against the pattern's part (`*` stands for any run of characters INSIDE a part, never across a dot: `sales.*` does not allow `sales.dbo.secret`); a pattern
 * without a dot matches the last part of a name of any length (a table in any schema). Each part is compared as the dialect's engine resolves names
 * ({@link resolvedSqlName}): a quoted `"Users"` is not the pattern `users` on PostgreSQL, and `FROM Users` is not on MySQL.
 */
export function isSqlNameAllowed(parts: readonly SqlNamePart[], patterns: readonly string[], dialect: 'postgres' | 'mssql' | 'mysql' | 'sqlite'): boolean {
    if (!parts.length) return false;
    const names = parts.map((p) => resolvedSqlName(p, dialect));
    // A system catalog or information schema is never allowed by a wildcard pattern (`c*`, `sys.*`, `*`): it needs an exact entry (`sys.columns`)
    const catalog = isSqlCatalogName(names, dialect);
    const fold = (text: string): string => (dialect === 'postgres' || dialect === 'mysql' ? text : dialect === 'mssql' ? asciiLower(text.replace(/ +$/, '')) : asciiLower(text));
    for (const pattern of sqlPatternParts(patterns)) {
        const pp = pattern.parts;
        if (catalog && pp.some((x) => x.includes('*'))) continue;
        if (pp.length === 1) {
            if (wildcardMatch(fold(pp[0]), names[names.length - 1])) return true;
        } else if (pp.length === names.length) {
            let all = true;
            for (let i = 0; i < pp.length && all; i++) all = wildcardMatch(fold(pp[i]), names[i]);
            if (all) return true;
        }
    }
    return false;
}

// ── Field paths (Mongo and Elasticsearch) ───────────────────────────

/** A field path of more dotted parts than this is refused on a source with masks or drops (real fields nest a few levels). */
export const MAX_FIELD_PATH_PARTS = 32;
/** ... and one longer than this. */
export const MAX_FIELD_PATH_LENGTH = 1024;

/** Whether a field path is longer than the policy reads. Counts dots in one pass, no split. */
export function fieldPathTooLong(path: string): boolean {
    if (path.length > MAX_FIELD_PATH_LENGTH) return true;
    let parts = 1;
    for (let i = 0; i < path.length; i++) if (path.charCodeAt(i) === 46 && ++parts > MAX_FIELD_PATH_PARTS) return true;
    return false;
}

/**
 * The name of a mask or drop pattern a field path hits, by the whole path, a dotted prefix of it or one of its parts
 * (`contact.email` is hit by `email`, `contact.email`, `*.email` and `contact.*`); undefined for none. One pass over
 * the path, each prefix matched once; a path over the caps ({@link fieldPathTooLong}) is not read (callers refuse it
 * first, see {@link fieldPathError}).
 */
export function fieldMaskHit(path: string, patterns: PatternSet): string | undefined {
    if (!patterns.size || fieldPathTooLong(path)) return undefined;
    let start = 0;
    for (;;) {
        const dot = path.indexOf('.', start);
        const end = dot < 0 ? path.length : dot;
        const prefix = path.slice(0, end);
        if (patterns.matches(prefix)) return prefix;
        const part = path.slice(start, end);
        if (patterns.matches(part)) return part;
        if (dot < 0) return undefined;
        start = dot + 1;
    }
}

/**
 * Why a field path named by a request is refused on a source with masks or drops: it is longer than the policy reads,
 * or it is (or goes through) a masked field. Undefined when it is no masked field.
 */
export function fieldPathError(path: string, patterns: PatternSet): string | undefined {
    if (!patterns.size) return undefined;
    if (fieldPathTooLong(path)) return `This source masks columns: a field path of more than ${MAX_FIELD_PATH_PARTS} parts is not allowed`;
    const hit = fieldMaskHit(path, patterns);
    return hit ? maskedColumnMessage(hit) : undefined;
}

/** Whether a field name written in a request holds a wildcard (`*`, `?`): the request must name fields exactly on a masked source. */
export function hasWildcard(field: string): boolean {
    return field.includes('*') || field.includes('?');
}
