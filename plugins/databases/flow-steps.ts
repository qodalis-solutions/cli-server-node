import { FlowStepError, MissingParameterError, bindNamedParameters, hasCliPermission, hasParameters, type FlowStepType } from '@qodalis/cli-server-abstractions';
import type { CliDatabases } from './databases';
import type { CliSqlSession } from './connection';

export const DEFAULT_MAX_ROWS = 100;
export const MAX_ROWS = 1000;

const READ_START = /^(select|with|show|describe|explain|values)\b/i;
const WRITE_WORDS = /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|exec|execute|call|attach|detach|replace|vacuum|copy|lock|set|into)\b/i;

/** The statement without comments and quoted text (their contents cannot hide a keyword or a second statement). */
function bare(sql: string): string {
    let out = '';
    for (let i = 0; i < sql.length; i++) {
        const c = sql[i];
        if (c === '-' && sql[i + 1] === '-') {
            while (i < sql.length && sql[i] !== '\n') i++;
            out += ' ';
        } else if (c === '/' && sql[i + 1] === '*') {
            const end = sql.indexOf('*/', i + 2);
            i = end < 0 ? sql.length : end + 1;
            out += ' ';
        } else if (c === "'" || c === '"' || c === '`' || c === '[') {
            const close = c === '[' ? ']' : c;
            let j = i + 1;
            while (j < sql.length && !(sql[j] === close && sql[j + 1] !== close)) j += sql[j] === close ? 2 : 1;
            i = j;
            out += "''";
        } else out += c;
    }
    return out;
}

/** Why a statement is not a plain read, or undefined. A single SELECT-like statement only: no second statement, no writing keyword. */
export function notReadOnly(sql: string): string | undefined {
    const text = bare(sql).trim().replace(/;\s*$/, '');
    if (text === '') return 'the statement is empty';
    if (text.includes(';')) return 'only one statement is allowed';
    if (!READ_START.test(text)) return 'a read-only query starts with SELECT, WITH, SHOW, DESCRIBE, EXPLAIN or VALUES (set write: true for anything else)';
    const word = WRITE_WORDS.exec(text);
    // `SET` and `INTO` are the only words a read can contain by accident; they are refused all the same (SELECT ... INTO writes)
    if (word) return `${word[1].toUpperCase()} is not allowed in a read-only query (set write: true)`;
    return undefined;
}

/** The statement without a trailing `;`, or why it is more than one statement (a `;` outside quotes and comments). */
export function notOneStatement(sql: string): string | undefined {
    const text = bare(sql).trim().replace(/;\s*$/, '');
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
                return await session.query<T>(sql, values);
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
            title: 'Query a database',
            group: 'Databases',
            icon: '🗄️',
            description: 'Runs one SQL statement on a database of the databases plugin. Parameters are written @name in the SQL and bound from `parameters`. Read-only (a single SELECT-like statement, in a read-only transaction where the database has one) unless `write` is on.',
            ports: ['out'],
            requiredPermissions: ['databases:query'],
            configSchema: {
                type: 'object',
                properties: {
                    connection: { type: 'string', title: 'Database', description: 'The database (its name)', format: 'database-connection' },
                    sql: { type: 'string', title: 'SQL', format: 'multiline', description: 'One statement; @name marks a parameter' },
                    parameters: { type: 'object', title: 'Parameters', description: 'Values by name, bound to @name (templates are rendered first)' },
                    maxRows: { type: 'integer', title: 'Most rows', description: `Rows kept (default ${DEFAULT_MAX_ROWS}, at most ${MAX_ROWS})`, default: DEFAULT_MAX_ROWS },
                    write: { type: 'boolean', title: 'Allow writing', description: 'Run a statement that changes data; needs databases:migrate', default: false },
                },
                required: ['connection', 'sql'],
            },
            outputSchema: { type: 'object', properties: { rows: { type: 'array' }, rowCount: { type: 'integer' }, truncated: { type: 'boolean' } } },
            async execute(ctx) {
                const c = ctx.config;
                const name = String(c.connection ?? '');
                const db = databases().database(name);
                if (!db) throw new FlowStepError('config_error', `unknown database: ${name}`);
                const write = c.write === true;
                const can = (p: string) => hasCliPermission(ctx.caller.permissions, p);
                if (write && !can('databases:migrate')) throw new FlowStepError('permission_denied', 'writing needs databases:migrate');
                if (!can('databases:query')) throw new FlowStepError('permission_denied', 'querying needs databases:query');
                const sql = String(c.sql ?? '');
                const problem = write ? notOneStatement(sql) : notReadOnly(sql);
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
