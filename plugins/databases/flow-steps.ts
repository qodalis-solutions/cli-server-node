import { FlowStepError, MissingParameterError, bindNamedParameters, hasCliPermission, hasParameters, type FlowStepType } from '@qodalis/cli-server-abstractions';
import type { CliDatabases } from './databases';
import type { CliSqlDialect, CliSqlSession } from './connection';

export const DEFAULT_MAX_ROWS = 100;
export const MAX_ROWS = 1000;

const READ_START = /^(select|with|show|describe|explain|values)\b/i;
const WRITE_WORDS = /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|exec|execute|call|attach|detach|replace|vacuum|copy|lock|set|into)\b/i;

/** The dialects the scanner knows; `generic` (unknown) reads with the strictest rules of all of them. */
type ScanDialect = CliSqlDialect | 'generic';

const IDENT_CHAR = /[A-Za-z0-9_$\u0080-￿]/;
const TAG_START = /[A-Za-z_\u0080-￿]/;
const TAG_CHAR = /[A-Za-z0-9_\u0080-￿]/;

/**
 * The statement without comments and quoted text (their contents cannot hide a keyword or a second statement), read with the quoting rules of
 * the dialect: PostgreSQL dollar-quoted strings (`$$ ... $$`, `$tag$ ... $tag$`), `E'...'` strings with backslash escapes and nested block
 * comments; MySQL `#` comments, `--` comments only before a space, executable comments (refused), `"` as a string; `[...]` as a quoted
 * name only on SQL Server and SQLite (on PostgreSQL it is an array index). Undefined when the text cannot be read with certainty: an
 * unterminated quote or comment, a MySQL string with a backslash (its meaning depends on the server's sql_mode).
 */
export function bareStatement(sql: string, dialect: ScanDialect = 'generic'): string | undefined {
    const pg = dialect === 'postgres';
    const my = dialect === 'mysql';
    const brackets = dialect === 'mssql' || dialect === 'sqlite' || dialect === 'generic';
    const nested = pg || dialect === 'mssql' || dialect === 'generic';
    let out = '';
    let i = 0;
    const n = sql.length;
    /** The index after the closing quote of a quoted run; undefined when unterminated. `backslash`: a backslash escapes the next character. */
    const quoted = (from: number, close: string, backslash: boolean): number | undefined => {
        let j = from;
        while (j < n) {
            if (backslash && sql[j] === '\\') {
                j += 2;
                continue;
            }
            if (sql[j] === close) {
                if (sql[j + 1] === close) {
                    j += 2;
                    continue;
                }
                return j + 1;
            }
            j++;
        }
        return undefined;
    };
    while (i < n) {
        const c = sql[i];
        const next = sql[i + 1];
        if (c === '-' && next === '-' && (!my || /[\s\u0000-\u001f]/.test(sql[i + 2] ?? ' '))) {
            while (i < n && sql[i] !== '\n') i++;
            out += ' ';
        } else if (my && c === '#') {
            while (i < n && sql[i] !== '\n') i++;
            out += ' ';
        } else if (c === '/' && next === '*') {
            if (my && (sql[i + 2] === '!' || sql[i + 2] === '+')) return undefined;
            let depth = 1;
            let j = i + 2;
            while (j < n && depth > 0) {
                if (sql[j] === '*' && sql[j + 1] === '/') {
                    depth--;
                    j += 2;
                } else if (nested && sql[j] === '/' && sql[j + 1] === '*') {
                    depth++;
                    j += 2;
                } else j++;
            }
            if (depth > 0) return undefined;
            i = j;
            out += ' ';
        } else if (c === "'") {
            const prev = out[out.length - 1];
            const escape = pg && (prev === 'E' || prev === 'e') && !IDENT_CHAR.test(out[out.length - 2] ?? ' ');
            // MySQL reads a backslash as an escape unless sql_mode says otherwise: a string with one is not read with certainty
            const end = quoted(i + 1, "'", escape || my);
            if (end === undefined || (my && sql.slice(i, end).includes('\\'))) return undefined;
            if (escape) out = out.slice(0, -1);
            i = end;
            out += "''";
        } else if (c === '"') {
            const end = quoted(i + 1, '"', false);
            if (end === undefined || (my && sql.slice(i, end).includes('\\'))) return undefined;
            i = end;
            out += "''";
        } else if (c === '`') {
            const end = quoted(i + 1, '`', false);
            if (end === undefined) return undefined;
            i = end;
            out += "''";
        } else if (c === '[' && brackets) {
            const end = quoted(i + 1, ']', false);
            if (end === undefined) return undefined;
            i = end;
            out += "''";
        } else if (c === '$' && (pg || dialect === 'generic') && !IDENT_CHAR.test(out[out.length - 1] ?? ' ')) {
            // `$$` or `$tag$` opens a string that ends at the same marker; `$1` is a parameter
            let j = i + 1;
            if (TAG_START.test(sql[j] ?? ' ')) while (j < n && TAG_CHAR.test(sql[j])) j++;
            if (sql[j] === '$') {
                const marker = sql.slice(i, j + 1);
                const close = sql.indexOf(marker, j + 1);
                if (close < 0) return undefined;
                i = close + marker.length;
                out += "''";
            } else {
                out += c;
                i++;
            }
        } else {
            out += c;
            i++;
        }
    }
    return out;
}

/** What only SQL Server has to be told apart: it has no read-only mode, so these reach out of the database or run procedures. */
const MSSQL_REACH = /\b(openquery|openrowset|opendatasource)\b|\b(xp|sp)_\w+/i;

const UNCERTAIN = 'the statement cannot be read with certainty (an unterminated quote or comment, or quoting that depends on the server settings); write it plainly or use parameters';

/**
 * Why a statement is not a plain read, or undefined. A single SELECT-like statement only: no second statement, no writing keyword, and nothing
 * the scanner cannot read with certainty. `dialect` selects the quoting rules ({@link bareStatement}); without it the strictest reading is used.
 */
export function notReadOnly(sql: string, dialect: ScanDialect = 'generic'): string | undefined {
    const scanned = bareStatement(sql, dialect);
    if (scanned === undefined) return UNCERTAIN;
    const text = scanned.trim().replace(/;\s*$/, '');
    if (text === '') return 'the statement is empty';
    if (text.includes(';')) return 'only one statement is allowed';
    if (!READ_START.test(text)) return 'a read-only query starts with SELECT, WITH, SHOW, DESCRIBE, EXPLAIN or VALUES (set write: true for anything else)';
    const word = WRITE_WORDS.exec(text);
    // `SET` and `INTO` are the only words a read can contain by accident; they are refused all the same (SELECT ... INTO writes)
    if (word) return `${word[1].toUpperCase()} is not allowed in a read-only query (set write: true)`;
    if ((dialect === 'mssql' || dialect === 'generic') && MSSQL_REACH.test(text)) return 'OPENQUERY, OPENROWSET, OPENDATASOURCE and xp_ / sp_ procedures are not allowed in a read-only query';
    return undefined;
}

/** Why the text is not exactly one statement (a `;` outside quotes and comments, or text that cannot be read with certainty). */
export function notOneStatement(sql: string, dialect: ScanDialect = 'generic'): string | undefined {
    const scanned = bareStatement(sql, dialect);
    if (scanned === undefined) return UNCERTAIN;
    const text = scanned.trim().replace(/;\s*$/, '');
    if (text === '') return 'the statement is empty';
    return text.includes(';') ? 'only one statement is allowed' : undefined;
}

/**
 * Runs a read where the database itself refuses to write, as a second guard behind the keyword check: a read-only transaction on PostgreSQL
 * (`BEGIN READ ONLY`) and MySQL (`START TRANSACTION READ ONLY`), `PRAGMA query_only` on SQLite (restored afterwards). SQL Server has no such
 * mode: there the keyword check is the only guard (give the connection a login that can only read).
 */
export async function runReadOnly<T = Record<string, unknown>>(session: CliSqlSession, sql: string, values: readonly unknown[]): Promise<T[]> {
    switch (session.dialect) {
        case 'postgres':
        case 'mysql': {
            await session.exec(session.dialect === 'postgres' ? 'BEGIN READ ONLY' : 'START TRANSACTION READ ONLY');
            try {
                // PostgreSQL gets the statement with the extended protocol: one statement by construction, whatever the text holds
                return await session.query<T>(sql, values, session.dialect === 'postgres' ? { singleStatement: true } : undefined);
            } finally {
                await session.exec('ROLLBACK').catch(() => undefined);
            }
        }
        case 'sqlite': {
            const before = (await session.query<{ query_only: number }>('PRAGMA query_only'))[0]?.query_only ?? 0;
            await session.exec('PRAGMA query_only = 1');
            try {
                return await session.query<T>(sql, values);
            } finally {
                await session.exec(`PRAGMA query_only = ${before ? 1 : 0}`).catch(() => undefined);
            }
        }
        default:
            return session.query<T>(sql, values);
    }
}

/**
 * The flow step `databases.query`, shared with the flows plugin as the service `flows.steps:databases`: runs one statement on a database of
 * the plugin (its connection) with named parameters (`@name`, bound, never spliced into the text). One statement per call. Reads need `databases:query`
 * and run in a read-only transaction where the database has one ({@link runReadOnly}); `write: true` needs `databases:migrate` besides.
 */
export function createDatabasesFlowSteps(databases: () => CliDatabases): FlowStepType[] {
    return [
        {
            type: 'databases.query',
            secrets: true,
            title: 'Query a database',
            group: 'Databases',
            icon: '🗄️',
            description: 'Runs one SQL statement on a database of the databases plugin. Parameters are written @name in the SQL and bound from `parameters`. Read-only (a single SELECT-like statement, in a read-only transaction where the database has one) unless `write` is on.',
            ports: ['out'],
            requiredPermissions: ['databases:query'],
            configSchema: {
                type: 'object',
                properties: {
                    connection: { type: 'string', title: 'Database', description: 'The database (its name); empty: the default SQL connection', format: 'database-connection', choices: { provider: 'connections', params: { kind: 'sql' } } },
                    sql: { type: 'string', title: 'SQL', format: 'multiline', verbatim: true, description: 'One statement; @name marks a parameter. Not a template: values go in `parameters`, never into the text' },
                    parameters: { type: 'object', title: 'Parameters', description: 'Values by name, bound to @name (templates are rendered first)' },
                    maxRows: { type: 'integer', title: 'Most rows', description: `Rows kept (default ${DEFAULT_MAX_ROWS}, at most ${MAX_ROWS})`, default: DEFAULT_MAX_ROWS },
                    write: { type: 'boolean', title: 'Allow writing', description: 'Run a statement that changes data; needs databases:migrate', default: false },
                },
                required: ['sql'],
            },
            outputSchema: { type: 'object', properties: { rows: { type: 'array' }, rowCount: { type: 'integer' }, truncated: { type: 'boolean' } } },
            async execute(ctx) {
                const c = ctx.config;
                const name = String(c.connection ?? '').trim();
                // An empty name is the default SQL connection
                const db = databases().database(name || undefined);
                if (!db) throw new FlowStepError('config_error', name ? `unknown database: ${name}` : 'unknown database: no default SQL connection');
                const write = c.write === true;
                const can = (p: string) => hasCliPermission(ctx.caller.permissions, p);
                if (write && !can('databases:migrate')) throw new FlowStepError('permission_denied', 'writing needs databases:migrate');
                if (!can('databases:query')) throw new FlowStepError('permission_denied', 'querying needs databases:query');
                const sql = String(c.sql ?? '');
                const problem = write ? notOneStatement(sql, db.connection.dialect) : notReadOnly(sql, db.connection.dialect);
                if (problem) throw new FlowStepError('config_error', problem);
                const limit = c.maxRows === undefined || c.maxRows === null ? DEFAULT_MAX_ROWS : Number(c.maxRows);
                if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ROWS) throw new FlowStepError('config_error', `maxRows is from 1 to ${MAX_ROWS}`);
                const parameters = c.parameters && typeof c.parameters === 'object' && !Array.isArray(c.parameters) ? (c.parameters as Record<string, unknown>) : undefined;
                let text = sql;
                let values: unknown[] = [];
                if (hasParameters(parameters)) {
                    try {
                        const bound = bindNamedParameters(sql, parameters, 'question');
                        text = bound.sql;
                        values = bound.values;
                    } catch (err) {
                        if (err instanceof MissingParameterError) throw new FlowStepError('config_error', err.message);
                        throw err;
                    }
                }
                try {
                    const rows = await db.connection.session((session) => (write ? session.query<Record<string, unknown>>(text, values) : runReadOnly(session, text, values)));
                    const list = Array.isArray(rows) ? rows : [];
                    const truncated = list.length > limit;
                    return { port: 'out', output: { rows: truncated ? list.slice(0, limit) : list, rowCount: list.length, truncated } };
                } catch (err) {
                    throw new FlowStepError('step_error', err instanceof Error ? err.message : String(err));
                }
            },
        },
    ];
}
