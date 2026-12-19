/** How a SQL driver takes parameters: `$1, $2…` (Postgres), `@name` by name (SQL Server, SQLite), `?` (MySQL). */
export type SqlParameterStyle = 'dollar' | 'named' | 'question';

/** A query with its placeholders rewritten for a driver. */
export interface BoundSqlQuery<V> {
    sql: string;
    /** `dollar` and `question`: the values in placeholder order. `named`: the values by the names the SQL uses. */
    values: V;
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
 *
 * @throws {MissingParameterError} A name the query uses has no value (undefined counts as none; `null` is a value).
 */
export function bindNamedParameters(query: string, parameters: Record<string, unknown>, style: 'named'): BoundSqlQuery<Record<string, unknown>>;
export function bindNamedParameters(query: string, parameters: Record<string, unknown>, style: 'dollar' | 'question'): BoundSqlQuery<unknown[]>;
export function bindNamedParameters(query: string, parameters: Record<string, unknown>, style: SqlParameterStyle): BoundSqlQuery<unknown[] | Record<string, unknown>>;
export function bindNamedParameters(query: string, parameters: Record<string, unknown>, style: SqlParameterStyle): BoundSqlQuery<unknown[] | Record<string, unknown>> {
    const postgres = style === 'dollar';
    const mysql = style === 'question';
    const sqlServer = style === 'named';
    const params = parameters ?? {};
    const values: unknown[] = [];
    const named: Record<string, unknown> = {};
    const numbers = new Map<string, number[]>();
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
                const value = valueOf(name);
                if (style === 'dollar') {
                    let list = numbers.get(name);
                    if (!list) {
                        list = [];
                        const items = Array.isArray(value) ? value : [value];
                        for (const item of items) {
                            values.push(item);
                            list.push(values.length);
                        }
                        numbers.set(name, list);
                    }
                    out += list.length ? list.map((n) => `$${n}`).join(', ') : 'NULL';
                } else if (style === 'question') {
                    if (Array.isArray(value)) {
                        if (value.length === 0) out += 'NULL';
                        else {
                            out += value.map(() => '?').join(', ');
                            values.push(...value);
                        }
                    } else {
                        out += '?';
                        values.push(value);
                    }
                } else if (Array.isArray(value)) {
                    if (value.length === 0) out += 'NULL';
                    else {
                        out += value.map((_, n) => `@${name}_${n}`).join(', ');
                        value.forEach((item, n) => (named[`${name}_${n}`] = item));
                    }
                } else {
                    out += `@${name}`;
                    named[name] = value;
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
    return { sql: out, values: style === 'named' ? named : values };
}
