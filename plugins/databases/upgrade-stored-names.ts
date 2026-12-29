import {
    previousConfigProvider,
    previousEventType,
    previousOriginSource,
    previousSource,
    qdTableName,
    rewriteDocumentText,
    rewritePermissionListText,
    type QdTableNameOptions,
} from '@qodalis/server-abstractions';
import type { QdSqlSession } from './connection';
import { columnExists, quoteIdent, quoteTable, tableExists } from './dialects';

export { REMOVED_PERMISSION_NAMES } from '@qodalis/server-abstractions';

type Rewrite = (value: string) => string;

/**
 * What the upgrade rewrites, by `<table base>.<column>`. One rule (fixtures/upgrade/stored-names.json, the same in the three servers): a field
 * whose whole value is a name the server assigned is rewritten from its start; JSON fields are parsed and only `event`, `permission` and
 * `permissions` change. Event payloads (`DataJson` of scheduled events and of the outbox, `OptionsJson`) and a flow's `TriggerFilter` are
 * author-written or payload text and are never touched.
 */
const COLUMNS: ReadonlyArray<readonly [table: string, column: string, rewrite: Rewrite]> = [
    ['Events', 'Source', previousSource],
    ['EventGroups', 'Source', previousSource],
    ['ScheduledEvents', 'Source', previousSource],
    ['EventOutbox', 'Source', previousSource],
    ['Flows', 'OriginSource', (v) => previousOriginSource(previousSource(v))],
    ['Flows', 'TriggerEvent', previousEventType],
    ['FlowEventWaits', 'Type', previousEventType],
    ['Flows', 'DraftJson', rewriteDocumentText],
    ['Flows', 'RunnersJson', rewriteDocumentText],
    ['FlowVersions', 'DefinitionJson', rewriteDocumentText],
    ['FlowActions', 'DefinitionJson', rewriteDocumentText],
    ['JobDefinitions', 'DefinitionJson', rewriteDocumentText],
    ['JobDefinitionVersions', 'DefinitionJson', rewriteDocumentText],
    ['Config', 'Data', rewriteDocumentText],
    // the users plugin on PostgreSQL (jsonb columns): the grants themselves
    ['Groups', 'Permissions', rewritePermissionListText],
    ['ApiTokens', 'Permissions', rewritePermissionListText],
];
/** `<table base>.<column>` of the columns that are jsonb on PostgreSQL: read as text, written back as jsonb. */
const JSONB_COLUMNS = new Set(['Groups.Permissions', 'ApiTokens.Permissions']);
/** The config provider ids of 3.0.0 whose stored sections move to the new id. */
const CONFIG_PROVIDERS = ['qcli.secrets', 'qcli.data-sources', 'qcli.connections'];

export interface QdStoredNamesResult {
    /** Rows changed, per `<table>.<column>`. */
    rewritten: Record<string, number>;
}

type TableRef = { plain: string; quoted: string };

async function count(db: QdSqlSession, table: string, column: string, value: string): Promise<number> {
    const rows = await db.query<{ n: number | string }>(`SELECT COUNT(*) AS ${quoteIdent(db.dialect, 'n')} FROM ${table} WHERE ${column} = ?`, [value]);
    return Number(rows[0] ? Object.values(rows[0])[0] : 0);
}

/**
 * Rewrites, once and idempotently, the old names a 3.0.0 server stored in the tables of the plugins that exist: the `qcli/` of an event `source` and
 * the official package names (matched from the start of the value), the removed permission names and `dashboard:` event types inside the JSON
 * of flows and config sections (by key), the grants of groups and API tokens, and the config provider ids `qcli.secrets`, `qcli.data-sources` and
 * `qcli.connections` (the stored sections move to `qd.*`; when both exist the new one wins and the old one is removed). A table that is not there is left alone.
 */
export async function rewriteStoredNamesFrom300(db: QdSqlSession, options: Pick<QdTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> = {}): Promise<QdStoredNamesResult> {
    const result: QdStoredNamesResult = { rewritten: {} };
    const d = db.dialect;
    const found = new Map<string, TableRef | null>();
    const tableOf = async (base: string): Promise<TableRef | null> => {
        if (!found.has(base)) {
            const name = qdTableName(base, options);
            found.set(base, (await tableExists(db, name, options.schema)) ? { plain: name, quoted: quoteTable(d, name, options.schema) } : null);
        }
        return found.get(base) ?? null;
    };
    for (const [base, column, rewrite] of COLUMNS) {
        const ref = await tableOf(base);
        if (!ref || !(await columnExists(db, ref.plain, column, options.schema))) continue;
        const label = `${base}.${column}`;
        const jsonb = d === 'postgres' && JSONB_COLUMNS.has(label);
        const c = quoteIdent(d, column);
        const read = jsonb ? `${c}::text` : c;
        const rows = await db.query<Record<string, unknown>>(`SELECT DISTINCT ${read} AS ${quoteIdent(d, 'v')} FROM ${ref.quoted} WHERE ${c} IS NOT NULL`);
        for (const row of rows) {
            const old = Object.values(row)[0];
            if (typeof old !== 'string') continue;
            const next = rewrite(old);
            if (next === old) continue;
            const n = await count(db, ref.quoted, read, old);
            await db.query(`UPDATE ${ref.quoted} SET ${c} = ?${jsonb ? '::jsonb' : ''} WHERE ${read} = ?`, [next, old]);
            result.rewritten[label] = (result.rewritten[label] ?? 0) + n;
        }
    }
    await moveConfigProviders(db, await tableOf('Config'), options.schema, result);
    return result;
}

/** `qcli.secrets` → `qd.secrets`: the section moves to the new id; where the new id has the section already it wins and the old row is removed. */
async function moveConfigProviders(db: QdSqlSession, ref: TableRef | null, schema: string | undefined, result: QdStoredNamesResult): Promise<void> {
    if (!ref || !(await columnExists(db, ref.plain, 'Provider', schema))) return;
    const d = db.dialect;
    const provider = quoteIdent(d, 'Provider');
    const section = quoteIdent(d, 'Section');
    for (const old of CONFIG_PROVIDERS) {
        const next = previousConfigProvider(old);
        const rows = await db.query<Record<string, unknown>>(`SELECT ${section} AS ${quoteIdent(d, 's')} FROM ${ref.quoted} WHERE ${provider} = ?`, [old]);
        for (const row of rows) {
            const name = String(Object.values(row)[0]);
            const taken = await db.query(`SELECT 1 AS ${quoteIdent(d, 'x')} FROM ${ref.quoted} WHERE ${provider} = ? AND ${section} = ?`, [next, name]);
            if (taken.length === 0) await db.query(`UPDATE ${ref.quoted} SET ${provider} = ? WHERE ${provider} = ? AND ${section} = ?`, [next, old, name]);
            else await db.query(`DELETE FROM ${ref.quoted} WHERE ${provider} = ? AND ${section} = ?`, [old, name]);
            result.rewritten['Config.Provider'] = (result.rewritten['Config.Provider'] ?? 0) + 1;
        }
    }
}
