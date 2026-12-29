import type { QdTableNameOptions } from '@qodalis/server-abstractions';
import type { QdSqlSession } from './connection';
import { quoteIdent, quoteTable, renameTable, tableExists } from './dialects';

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
}

export interface QdTableUpgradeResult {
    /** `Qcli<Base>` -> `Qd<Base>`, one entry per table renamed by this call. */
    renamed: Array<{ from: string; to: string }>;
    /** Migration history rows whose source was rewritten (`qcli-x` -> `qd-x`). */
    historyRewritten: number;
}

/** Tables named `<old prefix><Base>` in the schema (case-sensitive: `Qcli` followed by an upper-case letter). */
async function oldTables(db: QdSqlSession, schema?: string): Promise<string[]> {
    let rows: Array<{ name: string }>;
    switch (db.dialect) {
        case 'postgres':
            rows = await db.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = COALESCE(?, current_schema()) AND table_type = ?', [schema ?? null, 'BASE TABLE']);
            break;
        case 'mysql':
            rows = await db.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = ?', ['BASE TABLE']);
            break;
        case 'mssql':
            rows = await db.query('SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = COALESCE(?, SCHEMA_NAME()) AND TABLE_TYPE = ?', [schema ?? null, 'BASE TABLE']);
            break;
        case 'sqlite':
            rows = await db.query("SELECT name FROM sqlite_master WHERE type = 'table'");
            break;
    }
    return rows.map((r) => String((r as Record<string, unknown>).name ?? (r as Record<string, unknown>).NAME ?? (r as Record<string, unknown>).TABLE_NAME)).filter((n) => /^Qcli[A-Z]/.test(n));
}

const swap = (name: string): string => name.replace(OLD_TABLE_PREFIX, NEW_TABLE_PREFIX);

/** Renames the indexes and constraints of a renamed table that carry the old prefix in their name. */
async function renameIndexes(db: QdSqlSession, table: string, schema?: string): Promise<void> {
    const d = db.dialect;
    const schemaPrefix = schema && (d === 'postgres' || d === 'mssql') ? `${quoteIdent(d, schema)}.` : '';
    switch (d) {
        case 'postgres': {
            const rows = await db.query<{ indexname: string }>('SELECT indexname FROM pg_indexes WHERE tablename = ? AND schemaname = COALESCE(?, current_schema())', [table, schema ?? null]);
            for (const { indexname } of rows) {
                if (indexname.includes(OLD_TABLE_PREFIX)) await db.exec(`ALTER INDEX ${schemaPrefix}${quoteIdent(d, indexname)} RENAME TO ${quoteIdent(d, swap(indexname))}`);
            }
            return;
        }
        case 'mysql': {
            const rows = await db.query<{ name: string }>('SELECT DISTINCT index_name AS name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ?', [table]);
            for (const { name } of rows) {
                if (name !== 'PRIMARY' && name.includes(OLD_TABLE_PREFIX)) await db.exec(`ALTER TABLE ${quoteIdent(d, table)} RENAME INDEX ${quoteIdent(d, name)} TO ${quoteIdent(d, swap(name))}`);
            }
            return;
        }
        case 'mssql': {
            const qualified = `${schema ? `${schema}.` : ''}${table}`;
            const rows = await db.query<{ name: string; pk: boolean | number }>('SELECT name, is_primary_key AS pk FROM sys.indexes WHERE object_id = OBJECT_ID(?) AND name IS NOT NULL', [qualified]);
            for (const { name, pk } of rows) {
                if (!name.includes(OLD_TABLE_PREFIX)) continue;
                if (pk) await db.query('EXEC sp_rename ?, ?, ?', [`${schema ? `${schema}.` : ''}${name}`, swap(name), 'OBJECT']);
                else await db.query('EXEC sp_rename ?, ?, ?', [`${qualified}.${name}`, swap(name), 'INDEX']);
            }
            return;
        }
        case 'sqlite': {
            // SQLite cannot rename an index: drop it and create it again under the new name (the table's rows are untouched)
            const rows = await db.query<{ name: string; sql: string | null }>('SELECT name, sql FROM sqlite_master WHERE type = ? AND tbl_name = ? AND sql IS NOT NULL', ['index', table]);
            for (const { name, sql } of rows) {
                if (!name.includes(OLD_TABLE_PREFIX) || !sql) continue;
                await db.exec(`DROP INDEX ${quoteIdent(d, name)}`);
                await db.exec(sql.replace(quoteIdent(d, name), quoteIdent(d, swap(name))));
            }
            return;
        }
    }
}

/**
 * Brings a 3.0.0 database to the 3.1.0 names (the tables `Qcli<Base>` are `Qd<Base>`), once per table, so an
 * interrupted run is finished by the next one and a finished one does nothing:
 *
 * - only the default prefix is touched: a custom `tablePrefix` or a table named with `tables` is the host's own name;
 *   a host that manages its schema (`ownsSchema`) is left alone entirely;
 * - a table is renamed with its keys and indexes; when the new name exists too, nothing is changed and the error names both;
 * - the migration history (`Qd/QcliMigrations`) is rewritten: sources `qcli-<x>` become `qd-<x>`.
 */
export async function upgradeTablesFrom300(db: QdSqlSession, options: QdTableUpgradeOptions = {}): Promise<QdTableUpgradeResult> {
    const result: QdTableUpgradeResult = { renamed: [], historyRewritten: 0 };
    if (options.ownsSchema) return result;
    if (options.tablePrefix !== undefined && options.tablePrefix !== NEW_TABLE_PREFIX) return result;
    const overridden = new Set(Object.values(options.tables ?? {}));
    const candidates = (await oldTables(db, options.schema)).filter((name) => !overridden.has(name));
    // Refuse before changing anything when an old and a new table exist together
    for (const from of candidates) {
        const to = swap(from);
        if (await tableExists(db, to, options.schema)) throw new Error(`cannot rename table ${from} to ${to}: both exist; keep the one that holds the data and drop or rename the other, then start again`);
    }
    for (const from of candidates) {
        const to = swap(from);
        await renameTable(db, from, to, options.schema);
        await renameIndexes(db, to, options.schema);
        result.renamed.push({ from, to });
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
