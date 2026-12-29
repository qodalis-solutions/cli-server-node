import type { QdTableNameOptions } from '@qodalis/server-abstractions';
import type { QdSqlSession } from './connection';
import { TRANSACTION, quoteIdent, quoteTable, renameTable, tableExists } from './dialects';

/**
 * The 3.0.0 default prefix of every plugin table. The tables of a 3.0.0 database are renamed to the new prefix (`Qd`) by
 * {@link upgradeTablesFrom300}; this is the old spelling, kept here on purpose (scripts/check-names.allow).
 */
export const OLD_TABLE_PREFIX = 'Qcli';
const NEW_TABLE_PREFIX = 'Qd';
/** The 3.0.0 spelling of a migration source name (`qcli-users`), rewritten to `qd-users` in the history. */
const OLD_SOURCE_PREFIX = 'qcli-';

export interface QdTableUpgradeOptions extends Pick<QdTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {
    /** The host manages its schema itself: nothing is renamed. */
    ownsSchema?: boolean;
    /**
     * The tables this runner's sources create, with their names now (`QdUsers`): the `Qcli<Base>` of exactly these is renamed. A table
     * that is not listed (the host's own `QcliOrders`, one another plugin pinned to an old name) is never touched.
     */
    names?: readonly string[];
    /** Tables (names now) whose rows are all from 3.0.0 and end with it: emptied in the step that renames them, never on a later start. */
    clearedOnRename?: readonly string[];
}

export interface QdTableUpgradeResult {
    /** `Qcli<Base>` -> `Qd<Base>`, one entry per table renamed by this call. */
    renamed: Array<{ from: string; to: string }>;
    /** Migration history rows whose source was rewritten (`qcli-x` -> `qd-x`). */
    historyRewritten: number;
}

const swap = (name: string): string => name.replace(OLD_TABLE_PREFIX, NEW_TABLE_PREFIX);

/** Renames the indexes and constraints of a renamed table that carry the old prefix in their name. */
async function renameIndexes(db: QdSqlSession, table: string, schema: string | undefined, apply: boolean): Promise<number> {
    const d = db.dialect;
    let found = 0;
    const schemaPrefix = schema && (d === 'postgres' || d === 'mssql') ? `${quoteIdent(d, schema)}.` : '';
    switch (d) {
        case 'postgres': {
            const rows = await db.query<{ indexname: string }>('SELECT indexname FROM pg_indexes WHERE tablename = ? AND schemaname = COALESCE(?, current_schema())', [table, schema ?? null]);
            for (const { indexname } of rows) {
                if (!indexname.includes(OLD_TABLE_PREFIX)) continue;
                found++;
                if (apply) await db.exec(`ALTER INDEX ${schemaPrefix}${quoteIdent(d, indexname)} RENAME TO ${quoteIdent(d, swap(indexname))}`);
            }
            return found;
        }
        case 'mysql': {
            const rows = await db.query<{ name: string }>('SELECT DISTINCT index_name AS name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ?', [table]);
            for (const { name } of rows) {
                if (name === 'PRIMARY' || !name.includes(OLD_TABLE_PREFIX)) continue;
                found++;
                if (apply) await db.exec(`ALTER TABLE ${quoteIdent(d, table)} RENAME INDEX ${quoteIdent(d, name)} TO ${quoteIdent(d, swap(name))}`);
            }
            return found;
        }
        case 'mssql': {
            const qualified = `${schema ? `${schema}.` : ''}${table}`;
            const rows = await db.query<{ name: string; pk: boolean | number }>('SELECT name, is_primary_key AS pk FROM sys.indexes WHERE object_id = OBJECT_ID(?) AND name IS NOT NULL', [qualified]);
            for (const { name, pk } of rows) {
                if (!name.includes(OLD_TABLE_PREFIX)) continue;
                found++;
                if (!apply) continue;
                if (pk) await db.query('EXEC sp_rename ?, ?, ?', [`${schema ? `${schema}.` : ''}${name}`, swap(name), 'OBJECT']);
                else await db.query('EXEC sp_rename ?, ?, ?', [`${qualified}.${name}`, swap(name), 'INDEX']);
            }
            return found;
        }
        case 'sqlite': {
            // SQLite cannot rename an index: drop it and create it again under the new name (the table's rows are untouched)
            const rows = await db.query<{ name: string; sql: string | null }>('SELECT name, sql FROM sqlite_master WHERE type = ? AND tbl_name = ? AND sql IS NOT NULL', ['index', table]);
            for (const { name, sql } of rows) {
                if (!name.includes(OLD_TABLE_PREFIX) || !sql) continue;
                found++;
                if (!apply) continue;
                await db.exec(`DROP INDEX ${quoteIdent(d, name)}`);
                await db.exec(sql.replace(quoteIdent(d, name), quoteIdent(d, swap(name))));
            }
            return found;
        }
    }
}

/**
 * Brings a 3.0.0 database to the 3.1.0 names (the tables `Qcli<Base>` are `Qd<Base>`), once per table, so an
 * interrupted run is finished by the next one and a finished one does nothing:
 *
 * - only the tables the runner's sources declare (`names`) are touched, and only under the default prefix: a custom `tablePrefix`
 *   or a table named with `tables` is the host's own name, and a table the host or another plugin owns is never renamed;
 *   a host that manages its schema (`ownsSchema`) is left alone entirely;
 * - the renames run in one transaction where the dialect has transactional DDL, and the indexes of the declared tables are checked at every call;
 * - a table is renamed with its keys and indexes; when the new name exists too, nothing is changed and the error names both;
 * - the migration history (`Qd/QcliMigrations`) is rewritten: sources `qcli-<x>` become `qd-<x>`.
 */
export async function upgradeTablesFrom300(db: QdSqlSession, options: QdTableUpgradeOptions = {}): Promise<QdTableUpgradeResult> {
    const result: QdTableUpgradeResult = { renamed: [], historyRewritten: 0 };
    if (options.ownsSchema) return result;
    if (options.tablePrefix !== undefined && options.tablePrefix !== NEW_TABLE_PREFIX) return result;
    // A declared table is ours to upgrade when it has the new default name (`Qd` and an upper-case letter): one pinned to another name is the host's
    const declared = [...new Set(options.names ?? [])].filter((name) => /^Qd[A-Z]/.test(name));
    const cleared = new Set(options.clearedOnRename ?? []);
    const d = db.dialect;
    // Looked at first, without a transaction: a start that has nothing to rename (nearly every start) takes no write lock
    const candidates: string[] = [];
    for (const name of declared) {
        const from = OLD_TABLE_PREFIX + name.slice(NEW_TABLE_PREFIX.length);
        if (await tableExists(db, from, options.schema)) candidates.push(from);
    }
    let leftovers = 0;
    for (const to of declared) {
        if (await tableExists(db, to, options.schema)) leftovers += await renameIndexes(db, to, options.schema, false);
    }
    if (candidates.length > 0 || leftovers > 0) {
        // Refuse before changing anything when an old and a new table exist together
        for (const from of candidates) {
            const to = swap(from);
            if (await tableExists(db, to, options.schema)) throw new Error(`cannot rename table ${from} to ${to}: both exist; keep the one that holds the data and drop or rename the other, then start again`);
        }
        // PostgreSQL, SQL Server and SQLite roll DDL back: the renames of a start are all done or none. MySQL cannot, and finishes on the next start.
        const tx = d === 'mysql' ? null : TRANSACTION[d];
        if (tx) await db.exec(tx.begin);
        try {
            for (const from of candidates) {
                const to = swap(from);
                // Every row of such a table is from 3.0.0 (sessions, old API tokens) and ends with it: emptied first, so a start that stops after it renames and empties again
                if (cleared.has(to)) await db.exec(`DELETE FROM ${quoteTable(d, from, options.schema)}`);
                await renameTable(db, from, to, options.schema);
                result.renamed.push({ from, to });
            }
            // The keys and indexes of every declared table that still carry the old prefix, renamed or not (a start that stopped between the table and its indexes)
            for (const to of declared) {
                if (await tableExists(db, to, options.schema)) await renameIndexes(db, to, options.schema, true);
            }
            if (tx) await db.exec(tx.commit);
        } catch (err) {
            if (tx) await db.exec(tx.rollback).catch(() => undefined);
            result.renamed.length = 0;
            throw err;
        }
    }
    const history = `${NEW_TABLE_PREFIX}Migrations`;
    if (await tableExists(db, history, options.schema)) {
        const table = quoteTable(db.dialect, history, options.schema);
        const source = quoteIdent(db.dialect, 'Source');
        const rows = await db.query<{ Source: string }>(`SELECT DISTINCT ${source} AS ${source} FROM ${table}`);
        for (const { Source } of rows) {
            if (!Source.startsWith(OLD_SOURCE_PREFIX)) continue;
            const to = `qd-${Source.slice(OLD_SOURCE_PREFIX.length)}`;
            await db.query(`UPDATE ${table} SET ${source} = ? WHERE ${source} = ?`, [to, Source]);
            result.historyRewritten++;
        }
    }
    return result;
}
