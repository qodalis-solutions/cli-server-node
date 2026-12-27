/**
 * The SQLite relations and access reads of the data explorer provider. Like `sql-engine.ts` this file depends on
 * `better-sqlite3` and Node only (a worker loads it without the server's path aliases), so it imports types only.
 */
import { accessSync, constants, existsSync } from 'fs';
import type Database from 'better-sqlite3';
import type { DataExplorerRelation, DataExplorerRelationField, DataExplorerRelationsResult } from '@qodalis/cli-server-abstractions';

/** The rows of the three relations queries. */
export interface SqliteRelationRows {
    columns: { table_name: string; kind: string; column_name: string | null; data_type: string | null; not_null: number | null; pk: number | null }[];
    unique: { table_name: string; index_name: string; column_name: string | null }[];
    foreignKeys: { table_name: string; id: number; seq: number; ref_table: string; from_column: string; to_column: string | null; on_update: string; on_delete: string }[];
}

/** Tables, views and their visible columns, in one query (a table-valued pragma joined to the catalog). */
export const RELATIONS_COLUMNS_SQL = `SELECT m.name AS table_name, m.type AS kind, c.name AS column_name, c.type AS data_type, c."notnull" AS not_null, c.pk AS pk
FROM sqlite_master m
LEFT JOIN pragma_table_xinfo(m.name) c ON c.hidden <> 1
WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
ORDER BY m.name, c.cid`;

/** The columns of every unique index (a table's own primary key is read from the column rows), in index order. */
export const RELATIONS_UNIQUE_SQL = `SELECT m.name AS table_name, il.name AS index_name, ii.name AS column_name
FROM sqlite_master m
JOIN pragma_index_list(m.name) il
JOIN pragma_index_info(il.name) ii
WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND il."unique" = 1 AND il.partial = 0 AND il.origin <> 'pk'
ORDER BY m.name, il.name, ii.seqno`;

/** The foreign keys of every table, one row per column pair in key order. */
export const RELATIONS_FOREIGN_KEYS_SQL = `SELECT m.name AS table_name, f.id AS id, f.seq AS seq, f."table" AS ref_table, f."from" AS from_column, f."to" AS to_column,
       f.on_update AS on_update, f.on_delete AS on_delete
FROM sqlite_master m
JOIN pragma_foreign_key_list(m.name) f
WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
ORDER BY m.name, f.id, f.seq`;

/** Runs the three queries. */
export function readRelationRows(db: Database.Database): SqliteRelationRows {
    return {
        columns: db.prepare(RELATIONS_COLUMNS_SQL).all() as SqliteRelationRows['columns'],
        unique: db.prepare(RELATIONS_UNIQUE_SQL).all() as SqliteRelationRows['unique'],
        foreignKeys: db.prepare(RELATIONS_FOREIGN_KEYS_SQL).all() as SqliteRelationRows['foreignKeys'],
    };
}

const rule = (value: string | null | undefined): string | undefined => {
    const text = (value ?? '').trim().toLowerCase();
    return text === '' ? undefined : text;
};

/**
 * Shapes the rows. A foreign key written without a target column points at the parent's primary key, found in the
 * parent's column rows (in key order). SQLite names no foreign key, so a relation has no `name`.
 */
export function relationsOf(rows: SqliteRelationRows): DataExplorerRelationsResult {
    const primaryOf = (table: string): string[] =>
        rows.columns
            .filter((c) => c.table_name === table && c.column_name !== null && (c.pk ?? 0) > 0)
            .sort((a, b) => (a.pk ?? 0) - (b.pk ?? 0))
            .map((c) => String(c.column_name));
    const primary = new Set(rows.columns.filter((c) => c.column_name !== null && (c.pk ?? 0) > 0).map((c) => `${c.table_name}\u0000${c.column_name}`));
    const uniqueGroups = new Map<string, { table: string; columns: string[] }>();
    for (const u of rows.unique) {
        const id = `${u.table_name}\u0000${u.index_name}`;
        const group = uniqueGroups.get(id) ?? { table: u.table_name, columns: [] as string[] };
        if (u.column_name !== null) group.columns.push(u.column_name);
        uniqueGroups.set(id, group);
    }
    const unique = new Set([...uniqueGroups.values()].filter((g) => g.columns.length === 1).map((g) => `${g.table}\u0000${g.columns[0]}`));
    const grouped = new Map<string, DataExplorerRelation>();
    const foreign = new Set<string>();
    for (const fk of rows.foreignKeys) {
        const id = `${fk.table_name}\u0000${fk.id}`;
        let relation = grouped.get(id);
        if (!relation) {
            const onDelete = rule(fk.on_delete);
            const onUpdate = rule(fk.on_update);
            relation = { from: { object: fk.table_name, fields: [] }, to: { object: fk.ref_table, fields: [] }, ...(onDelete ? { onDelete } : {}), ...(onUpdate ? { onUpdate } : {}) };
            grouped.set(id, relation);
        }
        relation.from.fields.push(fk.from_column);
        relation.to.fields.push(fk.to_column ?? primaryOf(fk.ref_table)[fk.seq] ?? '');
        foreign.add(`${fk.table_name}\u0000${fk.from_column}`);
    }
    const objects = new Map<string, DataExplorerRelationsResult['objects'][number]>();
    for (const row of rows.columns) {
        let object = objects.get(row.table_name);
        if (!object) {
            object = { name: row.table_name, type: row.kind, fields: [] };
            objects.set(row.table_name, object);
        }
        if (row.column_name === null) continue;
        const id = `${row.table_name}\u0000${row.column_name}`;
        const field: DataExplorerRelationField = { name: row.column_name, type: row.data_type || 'TEXT', nullable: row.not_null === 0 && !primary.has(id) };
        if (primary.has(id)) field.key = 'primary';
        else if (foreign.has(id)) field.key = 'foreign';
        else if (unique.has(id)) field.key = 'unique';
        object.fields.push(field);
    }
    return { objects: [...objects.values()], relations: [...grouped.values()] };
}

/** What the file system says about the database file. */
export interface SqliteAccessFacts {
    /** The file's name, or `:memory:`. */
    name: string;
    memory: boolean;
    exists: boolean;
    /** The process may write to the file (a file that does not exist yet counts as writable when its folder is). */
    writable: boolean;
    version: string;
}

/** Reads the file's facts and the engine's version. */
export function readAccessFacts(db: Database.Database, filename: string): SqliteAccessFacts {
    const memory = filename === ':memory:' || filename === '';
    const exists = !memory && existsSync(filename);
    let writable = memory;
    if (exists) {
        try {
            accessSync(filename, constants.W_OK);
            writable = true;
        } catch {
            writable = false;
        }
    }
    const row = db.prepare('SELECT sqlite_version() AS version').get() as { version: string };
    return { name: memory ? ':memory:' : filename.split(/[\\/]/).pop() || filename, memory, exists, writable, version: row.version };
}
