import { qdTableName, type QdTableNameOptions } from '@qodalis/server-abstractions';
import type { QdSqlSession } from './connection';
import { columnExists, quoteIdent, quoteTable, tableExists } from './dialects';

/** The names a 3.0.0 server stored, by what they are now (the event source prefix and the official package names inside a source or a definition). */
const TEXT_REWRITES: ReadonlyArray<readonly [string, string]> = [
    ['qcli/', 'qd/'],
    ['@qodalis/cli-server-', '@qodalis/server-'],
    ['qodalis-cli-server', 'qodalis-server'],
];
/** Permission names that no longer exist, by the ones that replace them (quoted in JSON). Same list in the Python and .NET servers. */
export const REMOVED_PERMISSION_NAMES: Readonly<Record<string, string>> = { 'dashboard:install': 'console:install', 'dashboard:*': 'console:*' };

/** Columns that hold an event `source`: only the start is rewritten. */
const SOURCE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
    ['Events', 'Source'],
    ['EventGroups', 'Source'],
    ['ScheduledEvents', 'Source'],
];
/** Columns that hold text or JSON with event sources or package names inside. */
const TEXT_COLUMNS: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['ScheduledEvents', ['DataJson']],
    ['EventOutbox', ['OptionsJson', 'DataJson']],
    ['Flows', ['TriggerFilter', 'TriggerEvent', 'DraftJson', 'OriginSource']],
    ['FlowVersions', ['DefinitionJson']],
    ['FlowActions', ['DefinitionJson']],
];
/** Columns that hold JSON with permission names. */
const PERMISSION_COLUMNS: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['Flows', ['RunnersJson', 'DraftJson']],
    ['FlowVersions', ['DefinitionJson']],
    ['FlowActions', ['DefinitionJson']],
    ['Config', ['Data']],
    // the users plugin on PostgreSQL (jsonb columns)
    ['Groups', ['Permissions']],
    ['ApiTokens', ['Permissions']],
];
/** `<table base>.<column>` of the columns that are jsonb on PostgreSQL: REPLACE works on text only. */
const JSONB_COLUMNS = new Set(['Groups.Permissions', 'ApiTokens.Permissions']);

export interface QdStoredNamesResult {
    /** Rows changed, per `<table>.<column>`. */
    rewritten: Record<string, number>;
}

async function count(db: QdSqlSession, table: string, column: string, like: string): Promise<number> {
    const rows = await db.query<{ n: number | string }>(`SELECT COUNT(*) AS ${quoteIdent(db.dialect, 'n')} FROM ${table} WHERE ${column} LIKE ?`, [like]);
    return Number(rows[0] ? Object.values(rows[0])[0] : 0);
}

/**
 * Rewrites, once and idempotently, the old names a 3.0.0 server stored in the tables of the plugins that exist: the `qcli/` of an event `source`
 * (scheduled events, the outbox, the events of the database transport and its groups), the same text and the official package names inside a flow's
 * trigger, draft, versions and actions, and the removed permission names (`dashboard:install`, `dashboard:*` become `console:*`) in a flow's runners,
 * drafts, versions and actions and in the values of a stored config section. A table that is not there is left alone.
 */
export async function rewriteStoredNamesFrom300(db: QdSqlSession, options: Pick<QdTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> = {}): Promise<QdStoredNamesResult> {
    const result: QdStoredNamesResult = { rewritten: {} };
    const d = db.dialect;
    const found = new Map<string, { plain: string; quoted: string } | null>();
    const tableOf = async (base: string): Promise<{ plain: string; quoted: string } | null> => {
        if (!found.has(base)) {
            const name = qdTableName(base, options);
            found.set(base, (await tableExists(db, name, options.schema)) ? { plain: name, quoted: quoteTable(d, name, options.schema) } : null);
        }
        return found.get(base) ?? null;
    };
    const replace = async (ref: { plain: string; quoted: string }, column: string, old: string, next: string, startOnly: boolean, label: string): Promise<void> => {
        if (!(await columnExists(db, ref.plain, column, options.schema))) return;
        const jsonb = d === 'postgres' && JSONB_COLUMNS.has(label);
        const c = quoteIdent(d, column);
        const read = jsonb ? `${c}::text` : c;
        const like = startOnly ? `${old}%` : `%${old}%`;
        const table = ref.quoted;
        const n = await count(db, table, read, like);
        if (n === 0) return;
        await db.query(`UPDATE ${table} SET ${c} = REPLACE(${read}, ?, ?)${jsonb ? '::jsonb' : ''} WHERE ${read} LIKE ?`, [old, next, like]);
        result.rewritten[label] = (result.rewritten[label] ?? 0) + n;
    };
    for (const [base, column] of SOURCE_COLUMNS) {
        const table = await tableOf(base);
        if (!table) continue;
        for (const [old, next] of TEXT_REWRITES) await replace(table, column, old, next, true, `${base}.${column}`);
    }
    for (const [base, columns] of TEXT_COLUMNS) {
        const table = await tableOf(base);
        if (!table) continue;
        for (const column of columns) for (const [old, next] of TEXT_REWRITES) await replace(table, column, old, next, false, `${base}.${column}`);
    }
    for (const [base, columns] of PERMISSION_COLUMNS) {
        const table = await tableOf(base);
        if (!table) continue;
        for (const column of columns) {
            for (const [old, next] of Object.entries(REMOVED_PERMISSION_NAMES)) await replace(table, column, `"${old}"`, `"${next}"`, false, `${base}.${column}`);
        }
    }
    return result;
}
