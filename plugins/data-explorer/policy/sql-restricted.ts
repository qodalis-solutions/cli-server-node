import { DataExplorerDialect, DataExplorerLanguage, DataExplorerProviderOptions } from '@qodalis/cli-server-abstractions';
import { maskedRefusal, wholeRowMessage } from './limits';
import { columnPatterns, foldName, isSqlNameAllowed, stripRuleQuotes } from './patterns';
import { declaredNames } from '@qodalis/cli-server-abstractions';
import { GrammarDialect, INTERNAL_REFUSAL, Mention, Recognition, Refusal, recognise, rowKey } from './sql-grammar';
import { SQL_ROW_FUNCTIONS_POSTGRES } from './sql-lists';
import { sqlStatementKind } from './sql-statements';
import { SqlReading, SqlTokenList, asciiLower, describeUnclassified, sqlReadingsFor, tokenizeSql } from './sql-lexer';

/*
 * The checks of a restricted SQL source (`allowedObjects`, or masks and drops in `strict` masking) that read a text with the grammar of
 * `sql-grammar.ts`: the text is accepted only when every reading of the source's dialect parses ALL of it; the facts the parse keeps are then judged
 * against the source's rules here. A statement the grammar does not model at all (anything but a query, INSERT, UPDATE or DELETE) is `unmodelled`:
 * the callers fall back to the walkers of `sql-objects.ts` and `sql-masks.ts` for it, and refuse a query inside it.
 */

export interface ReadingResult {
    dialect: GrammarDialect;
    result: Recognition | Refusal;
}

export interface RestrictedParse {
    /** Every reading of the source's dialect, with what it made of the text. */
    readings: ReadingResult[];
    /** A refusal of the grammar (in the first reading that refuses), or undefined when every reading parsed all of the text. */
    error?: string;
    /** The text starts with a statement the grammar does not model (every reading agrees). */
    unmodelled: boolean;
    /** The names (words and quoted names) the text writes with a character outside printable ASCII, as written, with where each starts. */
    nonAscii: { name: string; at: number }[];
    /** The names longer than the engine's limit under some reading (PostgreSQL 63 bytes, MySQL 64 characters, SQL Server 128). */
    overlong: { name: string; at: number; limit: string }[];
}

/** The longest identifier an engine keeps (PostgreSQL cuts at 63 bytes, MySQL and SQL Server refuse longer ones; SQLite has no limit). */
function identifierLimit(dialect: GrammarDialect): { size: (name: string) => number; max: number; label: string } | undefined {
    switch (dialect) {
        case 'postgres':
            return { size: (n) => Buffer.byteLength(n, 'utf8'), max: 63, label: '63 bytes (PostgreSQL)' };
        case 'mysql':
            return { size: (n) => n.length, max: 64, label: '64 characters (MySQL)' };
        case 'mssql':
            return { size: (n) => n.length, max: 128, label: '128 characters (SQL Server)' };
        default:
            return undefined;
    }
}
const NON_PRINTABLE_ASCII = /[^\x20-\x7e]/;

export function grammarDialect(reading: SqlReading): GrammarDialect {
    if (reading.tsqlLiterals) return 'mssql';
    if (reading.eStrings || reading.dollarQuotes) return 'postgres';
    if (reading.mysqlComments) return 'mysql';
    return 'sqlite';
}

let lastParse: { key: string; parse: RestrictedParse } | undefined;

/** Parses the text under every reading of the dialect (the last text parsed is kept: the checks of one request read the same text). */
export function parseRestricted(query: string, dialect: DataExplorerDialect | undefined, parameterNames?: ReadonlySet<string>): RestrictedParse {
    // The names a PostgreSQL `@name` binds to: the request's parameters, except the names the statement declares itself (the binder leaves those as written)
    let bound: ReadonlySet<string> | undefined;
    if (parameterNames?.size) {
        const own = new Set(declaredNames(query, 'dollar').map((n) => n.toLowerCase()));
        bound = new Set([...parameterNames].filter((n) => !own.has(n.toLowerCase())));
    }
    const key = `${dialect ?? ''}\0${bound ? [...bound].sort().join(',') : ''}\0${query}`;
    if (lastParse?.key === key) return lastParse.parse;
    const readings: ReadingResult[] = [];
    let error: string | undefined;
    let unmodelledCount = 0;
    const nonAscii = new Map<string, number>();
    const overlong = new Map<string, { at: number; limit: string }>();
    const list = sqlReadingsFor(dialect);
    for (const reading of list) {
        let tokens: SqlTokenList;
        try {
            tokens = tokenizeSql(query, reading, true, true);
        } catch {
            // The tokeniser failed on this text: refused, never accepted
            readings.push({ dialect: grammarDialect(reading), result: { ok: false, error: INTERNAL_REFUSAL } });
            error ??= INTERNAL_REFUSAL;
            continue;
        }
        const gd = grammarDialect(reading);
        const limit = identifierLimit(gd);
        for (const tk of tokens) {
            if (tk.kind !== 'word' && tk.kind !== 'ident') continue;
            if (NON_PRINTABLE_ASCII.test(tk.raw) && !nonAscii.has(tk.raw)) nonAscii.set(tk.raw, tk.start ?? 0);
            if (limit && !tk.dq && limit.size(tk.raw) > limit.max && !overlong.has(tk.raw)) overlong.set(tk.raw, { at: tk.start ?? 0, limit: limit.label });
        }
        let result: Recognition | Refusal;
        if (tokens.unclassified) {
            result = { ok: false, error: `This source only accepts queries its checks fully understand: the text holds the character ${describeUnclassified(tokens.unclassified)}, which databases read differently (remove it, or put it inside a string)` };
        } else if (!tokens.length) {
            // Nothing to run
            result = { ok: true, objects: [], mentions: [], stars: [], bareRefs: [], qualifiers: [], naturals: [], aliasLists: [], positionals: [], json: [], write: false, setOperation: false };
        } else {
            result = recognise(tokens, gd, gd === 'mssql', bound);
        }
        if (!result.ok && result.unmodelled) unmodelledCount++;
        else if (!result.ok) error ??= result.error;
        readings.push({ dialect: gd, result });
    }
    let unmodelled = false;
    if (unmodelledCount === list.length) {
        unmodelled = true;
    } else if (unmodelledCount > 0) {
        error ??= 'This source only accepts queries its checks fully understand: the text starts with a different statement under another reading of the SQL dialect (write the statement plainly)';
    }
    const parse: RestrictedParse = {
        readings,
        error,
        unmodelled,
        nonAscii: [...nonAscii].map(([name, at]) => ({ name, at })),
        overlong: [...overlong].map(([name, v]) => ({ name, at: v.at, limit: v.limit })),
    };
    lastParse = { key, parse };
    return parse;
}

/** The statements the grammar models: a query or a write of rows. */
export const isSqlOptions = (options: DataExplorerProviderOptions): boolean => options.language === DataExplorerLanguage.Sql;

const displayName = (parts: { text: string }[]): string => parts.map((p) => p.text).join('.');

/**
 * The allowed-objects check of a text the grammar models: undefined when every object is allowed, else the refusal. `unmodelled` when the grammar
 * does not model the statement (the caller falls back).
 */
export function restrictedObjectsCheck(options: DataExplorerProviderOptions, query: string, parameterNames?: ReadonlySet<string>): { unmodelled: true } | { error?: string; objects: string[] } {
    const parse = parseRestricted(query, options.dialect, parameterNames);
    if (parse.unmodelled) return { unmodelled: true };
    const patterns = options.allowedObjects ?? [];
    const names = new Set<string>();
    for (const { dialect, result } of parse.readings) {
        if (!result.ok) continue;
        for (const o of result.objects) {
            names.add(displayName(o.parts));
            if (!isSqlNameAllowed(o.parts, patterns, dialect)) {
                const shown = displayName(o.parts);
                const hint = dialect === 'postgres' || dialect === 'mysql' ? ` (names match as the database reads them: ${dialect === 'postgres' ? 'an unquoted name is folded to lower case, a quoted one is exact' : 'case matters'})` : '';
                return { error: `'${shown}' is not available on this source${hint}`, objects: [...names] };
            }
        }
    }
    // Every reading that parsed the text names only allowed objects; one that did not is the refusal (a hidden object found by another reading has priority: it is the more useful message)
    if (parse.error) return { error: parse.error, objects: [...names] };
    return { objects: [...names] };
}

export interface MaskCheck {
    /** The refusal, or undefined. */
    error?: string;
    /** The refusal is the grammar's (a construct it could not follow in some reading), not a rule on a column. */
    grammar?: boolean;
    /** Every masked or dropped column the text names, with whether every mention (under every reading) is a plain select item. */
    references: { name: string; plain: boolean }[];
}

const nonPlainMessage = (m: Mention): string => {
    if (m.use === 'alias') return `Masked column '${m.name}' can only be selected by its own name: it is used as the name of an alias, table alias or CTE (the mask follows the name; pick another alias)`;
    const where = m.use === 'qualifier' ? 'used as a name before a dot (a method or a field of it)' : m.use === 'field' ? 'read as a field of an expression' : m.clause === 'the select list' ? 'inside an expression or with an alias' : `in ${m.clause}`;
    return `Masked column '${m.name}' can only be selected by its own name: it is ${where}. Select it as a plain item of the outermost SELECT list, without an alias, and filter, sort or join on other columns`;
};

/**
 * The mask and drop check of a text the grammar models: a masked or dropped column may appear only as a plain select item of the outermost select; `*`
 * and `alias.*` only as a complete plain item of it; a bare table or alias name is no value; NATURAL joins, JSON operators and functions, and a positional
 * ORDER BY / GROUP BY that points at a masked item, or follows a `*`, are refused. `undefined` when the grammar does not model the statement.
 */
export function restrictedMaskCheck(options: DataExplorerProviderOptions, query: string, knownColumns?: ReadonlySet<string>, parameterNames?: ReadonlySet<string>): MaskCheck | undefined {
    const parse = parseRestricted(query, options.dialect, parameterNames);
    if (parse.unmodelled) return undefined;
    const patterns = columnPatterns(options).all;
    const found = new Map<string, { name: string; plain: boolean }>();
    let error: string | undefined;
    // The refusal that is told: the most telling kind (a whole row, a masked column, `*`, ...), then the first in the text
    let bestRank = Infinity;
    let firstAt = Infinity;
    const refuse = (message: string, at: number, rank = 1): void => {
        if (rank < bestRank || (rank === bestRank && at < firstAt)) {
            error = message;
            bestRank = rank;
            firstAt = at;
        }
    };
    for (const { dialect, result } of parse.readings) {
        if (!result.ok) continue;
        for (const m of result.mentions) {
            if (!patterns.matchesColumnName(m.name)) continue;
            const key = foldName(m.name);
            const seen = found.get(key);
            found.set(key, { name: seen?.name ?? m.name, plain: (seen?.plain ?? true) && m.plain });
            if (!m.plain) refuse(nonPlainMessage(m), m.at, 2);
        }
        for (const m of result.mentions) {
            if (dialect === 'postgres' && m.qual !== undefined && m.scope?.has(rowKey(m.qual)) && !patterns.matchesColumnName(m.name)) {
                if (knownColumns ? !knownColumns.has(foldName(m.name)) : SQL_ROW_FUNCTIONS_POSTGRES.has(asciiLower(m.name))) {
                    refuse(wholeRowMessage(`${m.qual}.${m.name}`), m.at, 0);
                }
            }
        }
        for (const q of result.qualifiers) {
            if (patterns.matchesColumnName(q.name) && !q.scope.has(rowKey(q.name))) {
                const key = foldName(q.name);
                const seen = found.get(key);
                found.set(key, { name: seen?.name ?? q.name, plain: false });
                refuse(nonPlainMessage({ name: q.name, plain: false, at: q.at, clause: 'a qualifier', use: 'qualifier' }), q.at, 2);
            }
        }
        for (const b of result.bareRefs) {
            if (b.scope.has(rowKey(b.name))) refuse(wholeRowMessage(b.name), b.at, 0);
        }
        for (const s of result.stars) {
            if (!s.plain && !s.exempt) {
                refuse(maskedRefusal(`\`${s.text}\` anywhere but as a complete plain item of the outermost select list (name the columns; \`*\` is read only there, inside COUNT(...) and directly in EXISTS (...))`), s.at, 0);
            }
        }
        for (const at of result.naturals) {
            refuse(maskedRefusal('NATURAL JOIN (it joins on every column of the same name, masked ones too; join with ON and name the columns)'), at, 3);
        }
        for (const at of result.aliasLists) {
            refuse(maskedRefusal('a column alias list (`WITH x(a, b) AS`; it renames columns, so the mask by name cannot follow them; alias the columns in the query instead)'), at, 3);
        }
        for (const j of result.json) {
            refuse(maskedRefusal(`the JSON operator or function ${j.what} (a JSON value may hold masked keys, hidden only when the whole value is selected; select the column itself)`), j.at, 4);
        }
        for (const p of result.positionals) {
            const items = p.select?.items;
            if (!items) continue;
            if (p.n === undefined) {
                // A numeric expression (`+2`, `1 + 1`): the engine may read it as a position; it can point at any item
                const star = items.some((i) => i.kind === 'star');
                const masked = items.find((i) => i.kind === 'column' && i.mention && patterns.matchesColumnName(i.mention.name));
                if (star) refuse(maskedRefusal(`${p.kind} with a number expression (an engine may read it as a position) when the select list has a \`*\` (name the columns, or sort by a column)`), p.at, 3);
                else if (masked) refuse(maskedRefusal(`${p.kind} with a number expression (an engine may read it as a position, here the masked column '${masked.mention!.name}'; write a column name)`), p.at, 3);
                continue;
            }
            const upTo = Math.min(p.n, items.length);
            const starAt = items.slice(0, upTo).findIndex((i) => i.kind === 'star');
            if (starAt >= 0) {
                refuse(maskedRefusal(`${p.kind} ${p.n} after a \`*\` in the select list (the position is not known; name the column)`), p.at, 3);
            } else {
                const item = items[p.n - 1];
                if (item?.kind === 'column' && item.mention && patterns.matchesColumnName(item.mention.name)) {
                    refuse(maskedRefusal(`${p.kind} ${p.n}, which is the masked column '${item.mention.name}' (sort or group by another column)`), p.at, 3);
                }
            }
        }
    }
    // A text that some reading could not follow is refused too, after the rules of the readings that could
    if (parse.error && error === undefined) return { error: parse.error, grammar: true, references: [...found.values()] };
    return { error, references: [...found.values()] };
}

/**
 * Why a statement the grammar does not model is refused on a restricted source, or undefined when the old walkers may judge it: a read that is no
 * SELECT (`EXPLAIN`, `SHOW`, `DESCRIBE`, `TABLE`) is refused (only queries the checks fully understand are accepted), and a statement that is no
 * INSERT, UPDATE or DELETE (DDL, `GRANT`, `TRUNCATE`, `MERGE`, ...) keeps its separate checks but may not hold a query (`CREATE VIEW ... AS SELECT`,
 * `CREATE TABLE ... AS`, `CREATE TABLE ... AS TABLE`, `MERGE ... USING (SELECT ...)`).
 */
export function unmodelledStatementError(query: string, dialect: DataExplorerDialect | undefined, tokenSets: SqlTokenList[]): string | undefined {
    const tokens = tokenSets[0];
    const first = tokens?.[0];
    if (!first) return undefined;
    const head = first.kind === 'word' ? first.value : first.raw;
    if (sqlStatementKind(query, dialect) === 'read') {
        return `This source only accepts queries its checks fully understand: they cannot follow a ${head} statement at position ${(first.start ?? 0) + 1} (expected SELECT, WITH, VALUES, INSERT, UPDATE or DELETE; use the explain operation for a plan and the object browser for schemas)`;
    }
    // `GRANT SELECT ON t TO x`: the privilege is no query
    if (head === 'GRANT' || head === 'REVOKE' || head === 'DENY') return undefined;
    for (const set of tokenSets) {
        for (let i = 0; i < set.length; i++) {
            const t = set[i];
            if (t.kind !== 'word') continue;
            if (t.value === 'SELECT' || t.value === 'VALUES' || (t.value === 'TABLE' && i > 0 && set[i - 1].kind === 'word' && set[i - 1].value === 'AS')) {
                return `This source only accepts queries its checks fully understand: they cannot follow a query (${t.raw}) inside a ${head} statement at position ${(t.start ?? 0) + 1} (a query is accepted as a statement of its own, or inside INSERT, UPDATE and DELETE)`;
            }
        }
    }
    return undefined;
}

/**
 * The names (of a column, table, alias, function: any position) the checks of a restricted source cannot compare, or undefined. A name with a character
 * outside printable ASCII is refused, quoted or not, in every dialect: SQL Server's collations read small capitals, `ß`, `æ`, `œ`, `þ` and thousands of
 * ignorable code points as plain letters, and other engines fold in their own ways, so a rule by spelling cannot tell what the engine will resolve. The
 * exception is a name a rule itself spells with such characters (`maskColumns`, `dropColumns`, `allowedObjects`): exactly that name, code point for
 * code point (no folding), is accepted. A name longer than the engine's limit (PostgreSQL cuts it at 63 bytes) is refused too.
 */
export function identifierNameError(options: DataExplorerProviderOptions, query: string, parameterNames?: ReadonlySet<string>): string | undefined {
    const parse = parseRestricted(query, options.dialect, parameterNames);
    if (parse.nonAscii.length) {
        const rules = ruleNamesWithNonAscii(options);
        const refused = parse.nonAscii.find((n) => !rules.has(n.name));
        if (refused) {
            const shown = refused.name.length > 40 ? `${refused.name.slice(0, 40)}...` : refused.name;
            return `Names with non-ASCII characters cannot be checked on a restricted source; this source restricts what may be read: '${shown}' at position ${refused.at + 1} is refused (write the name with ASCII characters, or ask the administrator to list this exact name in the source's rules)`;
        }
    }
    const long = parse.overlong[0];
    if (long) {
        const shown = long.name.length > 40 ? `${long.name.slice(0, 40)}...` : long.name;
        return `The name '${shown}' at position ${long.at + 1} is longer than the database keeps (${long.limit}): it is cut or refused there, so a rule on a column cannot be compared with it; names that long are not accepted on a restricted source`;
    }
    return undefined;
}

/** The names the rules spell with characters outside printable ASCII, exactly as written (quotes removed, wildcard parts left out). */
function ruleNamesWithNonAscii(options: DataExplorerProviderOptions): Set<string> {
    const out = new Set<string>();
    for (const list of [options.maskColumns, options.dropColumns, options.allowedObjects]) {
        for (const raw of list ?? []) {
            if (typeof raw !== 'string' || !NON_PRINTABLE_ASCII.test(raw)) continue;
            for (const part of stripRuleQuotes(raw).split('.')) if (NON_PRINTABLE_ASCII.test(part) && !part.includes('*')) out.add(part);
        }
    }
    return out;
}
