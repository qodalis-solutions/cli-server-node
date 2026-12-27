import { ExactNumeric } from './data-explorer-parameter-types';
import { asciiUpper } from './sql-lexer';

/** How a SQL driver takes parameters: `$1, $2…` (Postgres), `@name` by name (SQL Server, SQLite), `?` (MySQL). */
export type SqlParameterStyle = 'dollar' | 'named' | 'question';

/** A query with its placeholders rewritten for a driver. */
export interface BoundSqlQuery<V> {
    sql: string;
    /** `dollar` and `question`: the values in placeholder order. `named`: the values by the names the SQL uses. */
    values: V;
    /**
     * The names the statement declares or assigns itself (`DECLARE @x`, `SET @x = 1`, `@x := 1`), as the SQL writes them
     * first. They are not parameters: the SQL keeps them as written and no value is bound.
     */
    declared: string[];
    /** The supplied parameters that name such a variable, as the caller wrote them: their value is not used. */
    ignored: string[];
}

/** A name the query uses has no value (`code: 'missing_parameter'`). */
export class MissingParameterError extends Error {
    readonly code = 'missing_parameter';
    constructor(readonly parameter: string) {
        super(`Missing parameter: @${parameter}`);
        this.name = 'MissingParameterError';
    }
}

/** Whether `parameters` holds something to bind (a query without parameters runs untouched). */
export function hasParameters(parameters: Record<string, unknown> | undefined | null): parameters is Record<string, unknown> {
    return !!parameters && Object.keys(parameters).length > 0;
}

const NAME_START = /[A-Za-z_]/;
const NAME_PART = /[A-Za-z0-9_]/;
const DOLLAR_QUOTE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;

/** The index after the `quote`-delimited text starting at `i` (a doubled quote is an escape; `backslash` also escapes). */
function skipQuoted(sql: string, i: number, quote: string, backslash: boolean): number {
    let j = i + 1;
    while (j < sql.length) {
        if (backslash && sql[j] === '\\') j += 2;
        else if (sql[j] === quote && sql[j + 1] === quote) j += 2;
        else if (sql[j] === quote) return j + 1;
        else j++;
    }
    return sql.length;
}

/** The index after the `[name]` starting at `i` (`]]` is an escape). */
function skipBracket(sql: string, i: number): number {
    let j = i + 1;
    while (j < sql.length) {
        if (sql[j] === ']' && sql[j + 1] === ']') j += 2;
        else if (sql[j] === ']') return j + 1;
        else j++;
    }
    return sql.length;
}

/** The index after the block comment starting at `i`; they nest where `nested`. */
function skipBlockComment(sql: string, i: number, nested: boolean): number {
    let depth = 0;
    let j = i;
    while (j < sql.length) {
        if (sql.startsWith('/*', j) && (nested || depth === 0)) {
            depth++;
            j += 2;
        } else if (sql.startsWith('*/', j)) {
            depth--;
            j += 2;
            if (depth === 0) return j;
        } else j++;
    }
    return sql.length;
}

/** The index of the end of the line that holds `i` (the line break itself is not part of it). */
function lineEnd(sql: string, i: number): number {
    const end = sql.indexOf('\n', i);
    return end < 0 ? sql.length : end;
}

// ── Names the statement declares itself ─────────────────────────────────────────────────────────────────────────

/** Words that start a statement (or end the list a `DECLARE`, `SET` or `SELECT` is reading). */
const STATEMENT_WORDS = new Set(
    (
        'SELECT SET INSERT UPDATE DELETE MERGE EXEC EXECUTE IF ELSE WHILE BEGIN END RETURN PRINT WITH DECLARE CREATE ALTER DROP ' +
        'TRUNCATE THROW RAISERROR USE GO OPEN CLOSE FETCH DEALLOCATE FOR CALL PREPARE WAITFOR BACKUP RESTORE'
    ).split(' '),
);
/** What also ends the list of a `SET` (`UPDATE t SET @a = x, b = y WHERE ...`). */
const SET_END_WORDS = new Set([...STATEMENT_WORDS, 'FROM', 'WHERE', 'OUTPUT', 'OPTION', 'ORDER', 'LIMIT']);
/** What also ends the list of a `SELECT`. */
const SELECT_END_WORDS = new Set([
    ...STATEMENT_WORDS,
    ...['FROM', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'UNION', 'INTERSECT', 'EXCEPT', 'INTO', 'OPTION', 'LIMIT', 'OFFSET', 'WINDOW'],
]);
/** What may stand between `SELECT` and its first item. */
const SELECT_PREFIX_WORDS = new Set(['ALL', 'DISTINCT', 'TOP', 'PERCENT', 'TIES']);
/** Operators that assign: `=`, `:=` and the compound forms. */
const ASSIGN_OPERATORS = new Set(['=', ':=', '+=', '-=', '*=', '/=', '%=', '&=', '^=', '|=']);
const OPERATOR_PAIRS = new Set([':=', '+=', '-=', '*=', '/=', '%=', '&=', '^=', '|=', '<=', '>=', '<>', '!=']);

interface SqlToken {
    kind: 'word' | 'var' | 'sysvar' | 'num' | 'str' | 'op' | 'punct';
    text: string;
}

/**
 * The tokens of a statement for the declared-name reading: words, `@name` variables, numbers, operators and
 * punctuation. Strings, quoted identifiers and comments are skipped by the binder's own rules (a string is one `str`
 * token, a comment none).
 */
function tokensOf(sql: string, style: SqlParameterStyle): SqlToken[] {
    const mysql = style === 'question';
    const sqlServer = style === 'named';
    const out: SqlToken[] = [];
    let i = 0;
    while (i < sql.length) {
        const c = sql[i];
        const next = sql[i + 1];
        let end = -1;
        let comment = false;
        if (c === "'") end = skipQuoted(sql, i, "'", mysql);
        else if (c === '"') end = skipQuoted(sql, i, '"', mysql);
        else if (c === '`') end = skipQuoted(sql, i, '`', false);
        else if (c === '[' && sqlServer) end = skipBracket(sql, i);
        else if (c === '-' && next === '-') {
            end = lineEnd(sql, i);
            comment = true;
        } else if (c === '#' && mysql) {
            end = lineEnd(sql, i);
            comment = true;
        } else if (c === '/' && next === '*') {
            end = skipBlockComment(sql, i, sqlServer);
            comment = true;
        }
        if (end >= 0) {
            if (!comment) out.push({ kind: 'str', text: sql.slice(i, end) });
            i = end;
            continue;
        }
        if (/\s/.test(c)) {
            i++;
        } else if (c === '@') {
            if (next === '@') {
                let j = i + 2;
                while (j < sql.length && NAME_PART.test(sql[j])) j++;
                out.push({ kind: 'sysvar', text: sql.slice(i, j) });
                i = Math.max(j, i + 2);
            } else if (next !== undefined && NAME_START.test(next) && !(i > 0 && NAME_PART.test(sql[i - 1]))) {
                let j = i + 2;
                while (j < sql.length && NAME_PART.test(sql[j])) j++;
                out.push({ kind: 'var', text: sql.slice(i + 1, j) });
                i = j;
            } else {
                out.push({ kind: 'punct', text: '@' });
                i++;
            }
        } else if (NAME_START.test(c)) {
            let j = i + 1;
            while (j < sql.length && NAME_PART.test(sql[j])) j++;
            out.push({ kind: 'word', text: sql.slice(i, j) });
            i = j;
        } else if (/[0-9]/.test(c)) {
            let j = i + 1;
            while (j < sql.length && (/[\p{L}\p{N}]/u.test(sql[j]) || sql[j] === '.')) j++;
            out.push({ kind: 'num', text: sql.slice(i, j) });
            i = j;
        } else if (OPERATOR_PAIRS.has(sql.slice(i, i + 2))) {
            out.push({ kind: 'op', text: sql.slice(i, i + 2) });
            i += 2;
        } else if ('=+-*/%&|^<>!:~'.includes(c)) {
            out.push({ kind: 'op', text: c });
            i++;
        } else {
            out.push({ kind: 'punct', text: c });
            i++;
        }
    }
    return out;
}

/**
 * The `@name` variables a statement (or a whole script) declares or assigns itself, in order of first appearance, as the
 * SQL writes them. Such a name is the statement's own variable, not a parameter. Only the styles that read `@name`
 * (`named`: T-SQL; `question`: MySQL) have any; `dollar` (PostgreSQL) has none.
 *
 * A name is declared or assigned by one of these, wherever it stands in the text (names compare without regard to case):
 *
 * 1. T-SQL `DECLARE`: the name that follows `DECLARE` and each one that follows a comma at the list's own parenthesis
 *    depth (`DECLARE @a int, @b int = @p`). The list ends at `;` or at a word that starts another statement (`SELECT`,
 *    `SET`, `FOR`, `END` outside a `CASE`, ...).
 * 2. `SET`: an item of the `SET` list that starts with the name followed by an assignment operator (`=`, `:=`, `+=`,
 *    `-=`, `*=`, `/=`, `%=`, `&=`, `^=`, `|=`): `SET @x = 1`, `SET @a = 1, @b = 2`, `UPDATE t SET @v = col`. The list ends
 *    at `;`, at `FROM`, `WHERE`, `OUTPUT`, `OPTION`, `ORDER`, `LIMIT` or at a word that starts another statement.
 * 3. T-SQL `SELECT`: an item of the select list that starts with the name followed by an assignment operator
 *    (`SELECT @a = 1, @b = col FROM t`); `ALL`, `DISTINCT` and `TOP n [PERCENT] [WITH TIES]` may come first. The list ends
 *    at `;`, `FROM`, `WHERE`, `GROUP`, `HAVING`, `ORDER`, `UNION`, `INTERSECT`, `EXCEPT`, `INTO`, `OPTION`, `LIMIT`,
 *    `OFFSET`, `WINDOW` or a word that starts another statement. (In MySQL `SELECT @x = 1` is a comparison, so this rule
 *    is T-SQL's only.)
 * 4. MySQL `:=`: any name directly followed by `:=` (`SELECT @n := @n + 1`).
 * 5. `INTO`: the names of the list that follows `INTO` (`SELECT 1 INTO @a, @b`, `FETCH c INTO @a, @b`).
 *
 * Parentheses nest: a `SET` or `SELECT` inside `( ... )` does not end or start a list of the outer one, and the items
 * of a list are found only at the depth where the list began. A name in `@@name` is a system variable and never a parameter.
 */
export function declaredNames(query: string, style: SqlParameterStyle): string[] {
    const tsql = style === 'named';
    const mysql = style === 'question';
    if (!tsql && !mysql) return [];
    const tokens = tokensOf(query, style);
    const found = new Map<string, string>();
    const add = (name: string): void => {
        if (!found.has(name.toLowerCase())) found.set(name.toLowerCase(), name);
    };
    const assigns = (index: number): boolean => index + 1 < tokens.length && tokens[index + 1].kind === 'op' && ASSIGN_OPERATORS.has(tokens[index + 1].text);
    const withTies = (index: number): boolean => index + 1 < tokens.length && asciiUpper(tokens[index + 1].text) === 'TIES';

    let depth = 0;
    let mode: 'declare' | 'set' | 'select' | undefined;
    let modeDepth = 0;
    let expectItem = false;
    let prefix = false;
    let cases = 0;
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.kind === 'punct' && token.text === '(') {
            depth++;
            continue;
        }
        if (token.kind === 'punct' && token.text === ')') {
            depth--;
            continue;
        }
        const upper = token.kind === 'word' ? asciiUpper(token.text) : '';
        if (mode !== undefined && depth === modeDepth) {
            if (token.kind === 'punct' && token.text === ';') {
                mode = undefined;
                cases = 0;
            } else if (upper === 'CASE') cases++;
            else if (upper === 'END' && cases > 0) cases--;
            else if (upper && cases === 0 && !(mode === 'select' && prefix && (SELECT_PREFIX_WORDS.has(upper) || (upper === 'WITH' && withTies(index))))) {
                const ends = mode === 'declare' ? STATEMENT_WORDS : mode === 'set' ? SET_END_WORDS : SELECT_END_WORDS;
                if (ends.has(upper)) {
                    mode = undefined;
                    cases = 0;
                }
            }
        }
        if (upper === 'INTO') {
            let j = index + 1;
            while (j < tokens.length && tokens[j].kind === 'var') {
                add(tokens[j].text);
                if (j + 1 < tokens.length && tokens[j + 1].kind === 'punct' && tokens[j + 1].text === ',') j += 2;
                else break;
            }
        }
        if (token.kind === 'var' && mysql && index + 1 < tokens.length && tokens[index + 1].kind === 'op' && tokens[index + 1].text === ':=') add(token.text);
        // A statement inside parentheses (a subquery) does not start a list of its own
        if (mode !== undefined && depth > modeDepth && (upper === 'DECLARE' || upper === 'SET' || upper === 'SELECT')) continue;
        if (upper === 'DECLARE' && tsql) {
            mode = 'declare';
            modeDepth = depth;
            expectItem = true;
            prefix = false;
            cases = 0;
            continue;
        }
        if (upper === 'SET') {
            mode = 'set';
            modeDepth = depth;
            expectItem = true;
            prefix = false;
            cases = 0;
            continue;
        }
        if (upper === 'SELECT' && tsql) {
            mode = 'select';
            modeDepth = depth;
            expectItem = true;
            prefix = true;
            cases = 0;
            continue;
        }
        if (mode === undefined || depth !== modeDepth) continue;
        if (token.kind === 'punct' && token.text === ',') {
            expectItem = true;
            prefix = false;
            continue;
        }
        if (!expectItem) continue;
        if (mode === 'select' && prefix && (SELECT_PREFIX_WORDS.has(upper) || token.kind === 'num' || (upper === 'WITH' && withTies(index)))) continue;
        if (token.kind === 'var' && (mode === 'declare' || assigns(index))) add(token.text);
        expectItem = false;
        prefix = false;
    }
    return [...found.values()];
}

/**
 * The messages for the supplied parameters that name a variable the statement declares or assigns itself: one per
 * name, in the order the statement first writes it. Their values are not used (see {@link bindNamedParameters}).
 */
export function ignoredParameterMessages(query: string, parameters: Record<string, unknown> | undefined | null, style: SqlParameterStyle): string[] {
    if (!hasParameters(parameters)) return [];
    const supplied = new Map(Object.keys(parameters).map((key) => [key.toLowerCase(), key]));
    return declaredNames(query, style)
        .filter((name) => supplied.has(name.toLowerCase()))
        .map((name) => `The value given for @${supplied.get(name.toLowerCase())} is not used: the statement declares or assigns @${name} itself.`);
}

/** MySQL's placeholder for a value: an exact numeric is cast, so the comparison is exact and not floating point. */
function questionOf(value: unknown): string {
    if (!(value instanceof ExactNumeric)) return '?';
    if (value.integer && value.fitsInt64) return 'CAST(? AS SIGNED)';
    return `CAST(? AS DECIMAL(65,${Math.min(value.scale, 30)}))`;
}

/** SQL Server's placeholder for a value: an exact numeric is cast from the text the driver sends. */
function namedOf(name: string, value: unknown): string {
    if (!(value instanceof ExactNumeric)) return `@${name}`;
    if (value.integer && value.fitsInt64) return `CAST(@${name} AS bigint)`;
    return `CAST(@${name} AS decimal(38,${value.scale}))`;
}

/**
 * Binds `@name` parameters of a SQL query to a driver's placeholders.
 *
 * `@name` (`[A-Za-z_][A-Za-z0-9_]*`) outside single-quoted strings, quoted identifiers (`"x"`, `` `x` ``, and
 * `[x]` for `named`), `--` and `/* *\/` comments (and MySQL's `#`, Postgres' `$$…$$`) is a parameter; `@@x`
 * (SQL Server variables) and a `@` that is not followed by a name are left alone. The quoting follows the style: `dollar` reads
 * Postgres (`E'…'` strings take backslashes), `question` MySQL (backslash escapes, `"…"` strings), `named` SQL
 * Server and SQLite (`[x]` identifiers).
 *
 * - `dollar`: `$1, $2…`; the same name reuses its number.
 * - `question`: `?`, the value repeated per occurrence.
 * - `named`: `@name` stays and `values` is an object by name.
 * - An array value expands to a comma list (`IN (@ids)` becomes `IN ($1, $2, $3)`; for `named`: `@ids_0, @ids_1, …`);
 *   an empty array becomes `NULL`, so `IN (NULL)` matches nothing.
 * - Values nothing uses are ignored; `Date`s and other values pass through unchanged.
 * - A name the statement declares or assigns itself ({@link declaredNames}: `DECLARE @x int`, `SET @x = 1`,
 *   `SELECT @x := 1`) is its own variable, not a parameter: it stays in the SQL as written, needs no value, and a value
 *   supplied for it is not used (`ignored`). `declared` adds names from the rest of a script whose statements are bound
 *   one by one.
 *
 * @throws {MissingParameterError} A name the query uses has no value (undefined counts as none; `null` is a value).
 */
export function bindNamedParameters(query: string, parameters: Record<string, unknown>, style: 'named', declared?: string[]): BoundSqlQuery<Record<string, unknown>>;
export function bindNamedParameters(query: string, parameters: Record<string, unknown>, style: 'dollar' | 'question', declared?: string[]): BoundSqlQuery<unknown[]>;
export function bindNamedParameters(query: string, parameters: Record<string, unknown>, style: SqlParameterStyle, declared?: string[]): BoundSqlQuery<unknown[] | Record<string, unknown>>;
export function bindNamedParameters(query: string, parameters: Record<string, unknown>, style: SqlParameterStyle, declared?: string[]): BoundSqlQuery<unknown[] | Record<string, unknown>> {
    const postgres = style === 'dollar';
    const mysql = style === 'question';
    const sqlServer = style === 'named';
    const params = parameters ?? {};
    const own = declaredNames(query, style);
    const ownKeys = new Set([...own, ...(declared ?? [])].map((name) => name.toLowerCase()));
    const values: unknown[] = [];
    const named: Record<string, unknown> = {};
    const numbers = new Map<string, number[]>();
    /** `dollar`: the cast an exact numeric's placeholder carries, by its number. */
    const casts = new Map<number, string>();
    let out = '';
    let i = 0;
    const sql = query;

    const valueOf = (name: string): unknown => {
        const value = Object.prototype.hasOwnProperty.call(params, name) ? params[name] : undefined;
        if (value === undefined) throw new MissingParameterError(name);
        return value;
    };

    while (i < sql.length) {
        const c = sql[i];
        const next = sql[i + 1];
        let end = -1;

        if (c === "'") {
            end = skipQuoted(sql, i, "'", mysql);
        } else if (c === '"') {
            // MySQL: a string (backslash escapes); everywhere else a quoted identifier
            end = skipQuoted(sql, i, '"', mysql);
        } else if (c === '`') {
            end = skipQuoted(sql, i, '`', false);
        } else if (c === '[' && sqlServer) {
            end = skipBracket(sql, i);
        } else if (c === '-' && next === '-') {
            end = sql.indexOf('\n', i);
            end = end < 0 ? sql.length : end;
        } else if (c === '#' && mysql) {
            end = sql.indexOf('\n', i);
            end = end < 0 ? sql.length : end;
        } else if (c === '/' && next === '*') {
            end = skipBlockComment(sql, i, postgres || sqlServer);
        } else if (postgres && (c === 'E' || c === 'e') && next === "'" && !(i > 0 && NAME_PART.test(sql[i - 1]))) {
            end = skipQuoted(sql, i + 1, "'", true);
        } else if (postgres && c === '$') {
            const tag = DOLLAR_QUOTE.exec(sql.slice(i, i + 64));
            if (tag && !(i > 0 && NAME_PART.test(sql[i - 1]))) {
                const close = sql.indexOf(tag[0], i + tag[0].length);
                end = close < 0 ? sql.length : close + tag[0].length;
            }
        } else if (c === '@') {
            if (next === '@') {
                // SQL Server variable (@@ROWCOUNT): left alone
                let j = i + 2;
                while (j < sql.length && NAME_PART.test(sql[j])) j++;
                end = j;
            } else if (next !== undefined && NAME_START.test(next) && !(i > 0 && NAME_PART.test(sql[i - 1]))) {
                let j = i + 2;
                while (j < sql.length && NAME_PART.test(sql[j])) j++;
                const name = sql.slice(i + 1, j);
                if (ownKeys.has(name.toLowerCase())) {
                    // The statement's own variable: left as it is
                    out += sql.slice(i, j);
                    i = j;
                    continue;
                }
                const value = valueOf(name);
                if (style === 'dollar') {
                    let list = numbers.get(name);
                    if (!list) {
                        list = [];
                        const items = Array.isArray(value) ? value : [value];
                        for (const item of items) {
                            values.push(item instanceof ExactNumeric ? item.text : item);
                            list.push(values.length);
                            if (item instanceof ExactNumeric) casts.set(values.length, item.fitsInt64 && item.integer ? '::int8' : '::numeric');
                        }
                        numbers.set(name, list);
                    }
                    out += list.length ? list.map((n) => `$${n}${casts.get(n) ?? ''}`).join(', ') : 'NULL';
                } else if (style === 'question') {
                    if (Array.isArray(value)) {
                        if (value.length === 0) out += 'NULL';
                        else {
                            out += value.map((item) => questionOf(item)).join(', ');
                            values.push(...value.map((item) => (item instanceof ExactNumeric ? item.text : item)));
                        }
                    } else {
                        out += questionOf(value);
                        values.push(value instanceof ExactNumeric ? value.text : value);
                    }
                } else if (Array.isArray(value)) {
                    if (value.length === 0) out += 'NULL';
                    else {
                        out += value.map((item, n) => namedOf(`${name}_${n}`, item)).join(', ');
                        value.forEach((item, n) => (named[`${name}_${n}`] = item instanceof ExactNumeric ? item.text : item));
                    }
                } else {
                    out += namedOf(name, value);
                    named[name] = value instanceof ExactNumeric ? value.text : value;
                }
                i = j;
                continue;
            } else {
                end = i + 1;
            }
        }

        if (end >= 0) {
            out += sql.slice(i, end);
            i = end;
        } else {
            out += c;
            i++;
        }
    }
    const ignored = Object.keys(params).filter((key) => ownKeys.has(key.toLowerCase()));
    return { sql: out, values: style === 'named' ? named : values, declared: own, ignored };
}
