/**
 * SQL Server catalog queries and the shaping of their rows into data explorer objects, fields, indexes and
 * references. Every query takes the schema (`@p1`) and the table (`@p2`) as bound parameters; nothing is spliced.
 */
import { accessLevelsOf, referentialRuleOf } from '@qodalis/cli-server-abstractions';
import type {
    DataExplorerAccessObject,
    DataExplorerAccessResult,
    DataExplorerRelation,
    DataExplorerRelationField,
    DataExplorerRelationsResult,
    DataExplorerField,
    DataExplorerIndex,
    DataExplorerObject,
    DataExplorerProperty,
    DataExplorerReference,
    DataExplorerSchemaTable,
} from '@qodalis/cli-server-abstractions';

/** Tables of this schema keep their bare name; the tables of every other schema are named `schema.table`. */
export const DEFAULT_SCHEMA = 'dbo';

/** A name quoted for SQL Server: brackets, a closing bracket inside the name doubled. */
export function quoteIdent(name: string): string {
    return `[${name.replace(/]/g, ']]')}]`;
}

/** The schema and table an object is in. */
export interface MssqlObjectRef {
    schema: string;
    table: string;
}

/** The name this source gives a table: bare in the default schema, `schema.table` elsewhere. */
export function objectNameOf(schema: string, table: string): string {
    return schema === DEFAULT_SCHEMA ? table : `${schema}.${table}`;
}

/** Splits a listed object back into schema and table (the object comes from this provider's own listing). */
export function objectRefOf(object: Pick<DataExplorerObject, 'name' | 'namespace'>): MssqlObjectRef {
    const schema = object.namespace ?? DEFAULT_SCHEMA;
    const prefix = `${schema}.`;
    const table = schema !== DEFAULT_SCHEMA && object.name.startsWith(prefix) ? object.name.slice(prefix.length) : object.name;
    return { schema, table };
}

/** A qualified table name with each part quoted separately. */
export function qualifiedName(ref: MssqlObjectRef): string {
    return `${quoteIdent(ref.schema)}.${quoteIdent(ref.table)}`;
}

/** A catalog row by column name. */
export type CatalogRow = Record<string, unknown>;

/**
 * Every table and view of every schema the account can see (the system schemas and the fixed database-role schemas
 * left out) with its columns and primary key, in one query. The primary key comes from `sys.indexes.is_primary_key`.
 */
export const SCHEMA_SQL = `SELECT s.name AS schema_name, o.name AS table_name, o.type AS kind, c.name AS column_name,
       ty.name AS type_name, c.max_length AS max_length, c.precision AS precision, c.scale AS scale, c.is_nullable AS is_nullable,
       CASE WHEN ic.column_id IS NULL THEN 0 ELSE 1 END AS is_primary
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
LEFT JOIN sys.columns c ON c.object_id = o.object_id
LEFT JOIN sys.types ty ON ty.user_type_id = c.user_type_id
LEFT JOIN sys.indexes pk ON pk.object_id = o.object_id AND pk.is_primary_key = 1
LEFT JOIN sys.index_columns ic ON ic.object_id = pk.object_id AND ic.index_id = pk.index_id AND ic.column_id = c.column_id
WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
  AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') AND s.name NOT LIKE 'db[_]%'
ORDER BY s.name, o.name, c.column_id`;

/** The kind, description and (for a view) definition of one table or view; no row when the object does not exist. */
export const PROPERTIES_SQL = `SELECT o.type AS kind, CAST(ep.value AS nvarchar(4000)) AS comment,
       CASE WHEN o.type = 'V' THEN OBJECT_DEFINITION(o.object_id) END AS definition
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
WHERE s.name = @p1 AND o.name = @p2 AND o.type IN ('U', 'V')`;

/** Row estimate and sizes of one table from the partition statistics (this needs the VIEW DATABASE STATE permission). */
export const STATS_SQL = `SELECT SUM(CASE WHEN ps.index_id IN (0, 1) THEN ps.row_count END) AS row_count,
       SUM(CASE WHEN ps.index_id IN (0, 1) THEN ps.in_row_data_page_count + ps.lob_used_page_count + ps.row_overflow_used_page_count END) AS data_pages,
       SUM(ps.used_page_count) AS used_pages
FROM sys.dm_db_partition_stats ps
JOIN sys.objects o ON o.object_id = ps.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
WHERE s.name = @p1 AND o.name = @p2`;

/** The columns of one table, with identity and computed markers. */
export const COLUMNS_SQL = `SELECT c.name AS name, ty.name AS type_name, c.max_length AS max_length, c.precision AS precision, c.scale AS scale,
       c.is_nullable AS is_nullable, c.is_identity AS is_identity, c.is_computed AS is_computed, cc.is_persisted AS is_persisted,
       dc.definition AS default_value
FROM sys.columns c
JOIN sys.objects o ON o.object_id = c.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.types ty ON ty.user_type_id = c.user_type_id
LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
WHERE s.name = @p1 AND o.name = @p2
ORDER BY c.column_id`;

/** The indexes of one table, one row per key column. */
export const INDEXES_SQL = `SELECT i.name AS index_name, i.is_unique AS is_unique, i.is_primary_key AS is_primary_key, i.type_desc AS type_desc, c.name AS column_name
FROM sys.indexes i
JOIN sys.objects o ON o.object_id = i.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
WHERE s.name = @p1 AND o.name = @p2 AND i.type > 0
ORDER BY i.index_id, ic.key_ordinal, ic.index_column_id`;

/** The foreign keys of one table, one row per column. */
export const FOREIGN_KEYS_SQL = `SELECT fk.name AS name, pc.name AS column_name, rs.name AS ref_schema, ro.name AS ref_table, rc.name AS ref_column
FROM sys.foreign_keys fk
JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
JOIN sys.objects o ON o.object_id = fk.parent_object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
JOIN sys.objects ro ON ro.object_id = fkc.referenced_object_id
JOIN sys.schemas rs ON rs.schema_id = ro.schema_id
JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
WHERE s.name = @p1 AND o.name = @p2
ORDER BY fk.name, fkc.constraint_column_id`;

/** The columns of one table in order, and the position of each in the primary key (0 when it is not part of it). */
export const BROWSE_COLUMNS_SQL = `SELECT c.name AS name, ISNULL(ic.key_ordinal, 0) AS pk_position, ty.name AS type_name, c.precision AS precision, c.scale AS scale
FROM sys.columns c
JOIN sys.objects o ON o.object_id = c.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.types ty ON ty.user_type_id = c.user_type_id
LEFT JOIN sys.indexes pk ON pk.object_id = o.object_id AND pk.is_primary_key = 1
LEFT JOIN sys.index_columns ic ON ic.object_id = pk.object_id AND ic.index_id = pk.index_id AND ic.column_id = c.column_id
WHERE s.name = @p1 AND o.name = @p2 AND o.type IN ('U', 'V')
ORDER BY c.column_id`;

/** The partition statistics' row estimate of one table (null for a view). */
export const ESTIMATE_SQL = `SELECT SUM(ps.row_count) AS estimated_rows
FROM sys.dm_db_partition_stats ps
JOIN sys.objects o ON o.object_id = ps.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
WHERE s.name = @p1 AND o.name = @p2 AND ps.index_id IN (0, 1)`;

/** A column's type as SQL Server writes it: `varchar(120)`, `nvarchar(max)`, `numeric(10,2)`, `datetime2(3)`. */
export function typeText(row: { type_name?: unknown; max_length?: unknown; precision?: unknown; scale?: unknown }): string {
    const name = String(row.type_name);
    const length = Number(row.max_length);
    switch (name) {
        case 'char':
        case 'varchar':
        case 'binary':
        case 'varbinary':
            return `${name}(${length === -1 ? 'max' : length})`;
        case 'nchar':
        case 'nvarchar':
            return `${name}(${length === -1 ? 'max' : length / 2})`;
        case 'decimal':
        case 'numeric':
            return `${name}(${Number(row.precision)},${Number(row.scale)})`;
        case 'datetime2':
        case 'datetimeoffset':
        case 'time':
            return `${name}(${Number(row.scale)})`;
        default:
            return name;
    }
}

const KIND_TYPES: Record<string, string> = { U: 'table', V: 'view' };

/** Shapes the rows of `SCHEMA_SQL`: one entry per table, columns in order. */
export function schemaTablesOf(rows: CatalogRow[]): DataExplorerSchemaTable[] {
    const tables = new Map<string, DataExplorerSchemaTable>();
    for (const row of rows) {
        const schema = String(row.schema_name);
        const table = String(row.table_name);
        const key = `${schema}\u0000${table}`;
        let entry = tables.get(key);
        if (!entry) {
            entry = { name: objectNameOf(schema, table), namespace: schema, type: KIND_TYPES[String(row.kind).trim()] ?? 'table', columns: [] };
            tables.set(key, entry);
        }
        if (row.column_name !== null && row.column_name !== undefined) {
            entry.columns.push({
                name: String(row.column_name),
                type: typeText(row),
                nullable: row.is_nullable === true || row.is_nullable === 1,
                primaryKey: row.is_primary === 1 || row.is_primary === true,
            });
        }
    }
    return [...tables.values()];
}

/** A size in pages of 8 kB as text. */
function pagesText(pages: unknown): string | undefined {
    const n = Number(pages);
    if (pages === null || pages === undefined || !Number.isFinite(n) || n < 0) return undefined;
    const bytes = n * 8192;
    const units = ['bytes', 'kB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return unit === 0 ? `${value} bytes` : `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/** Shapes the catalog answers for one table into the parts of an object description. */
export function describeParts(input: {
    columns: CatalogRow[];
    indexes: CatalogRow[];
    foreignKeys: CatalogRow[];
    properties: CatalogRow;
    stats: CatalogRow | undefined;
}): { fields: DataExplorerField[]; indexes: DataExplorerIndex[]; references: DataExplorerReference[]; properties: DataExplorerProperty[] } {
    const indexByName = new Map<string, DataExplorerIndex>();
    for (const row of input.indexes) {
        const name = String(row.index_name);
        let index = indexByName.get(name);
        if (!index) {
            index = {
                name,
                fields: [],
                unique: row.is_unique === true || row.is_unique === 1,
                primary: row.is_primary_key === true || row.is_primary_key === 1,
                type: String(row.type_desc).toLowerCase().replace(/_/g, ' '),
            };
            indexByName.set(name, index);
        }
        index.fields.push(String(row.column_name));
    }
    const indexes = [...indexByName.values()];
    const primary = new Set(indexes.filter((i) => i.primary).flatMap((i) => i.fields));
    const uniqueSingle = new Set(indexes.filter((i) => i.unique && !i.primary && i.fields.length === 1).map((i) => i.fields[0]));
    const foreign = new Map<string, { object: string; field: string }>();
    const grouped = new Map<string, DataExplorerReference>();
    for (const row of input.foreignKeys) {
        const object = objectNameOf(String(row.ref_schema), String(row.ref_table));
        const column = String(row.column_name);
        const referenced = String(row.ref_column);
        foreign.set(column, { object, field: referenced });
        const name = String(row.name);
        const reference = grouped.get(name) ?? { name, fields: [], object, referencedFields: [] };
        reference.fields.push(column);
        reference.referencedFields.push(referenced);
        grouped.set(name, reference);
    }
    const fields: DataExplorerField[] = input.columns.map((row) => {
        const name = String(row.name);
        let type = typeText(row);
        if (row.is_identity === true || row.is_identity === 1) type += ' (identity)';
        if (row.is_computed === true || row.is_computed === 1) type += row.is_persisted === true || row.is_persisted === 1 ? ' (computed, persisted)' : ' (computed)';
        const field: DataExplorerField = { name, type, nullable: (row.is_nullable === true || row.is_nullable === 1) && !primary.has(name) };
        if (row.default_value !== null && row.default_value !== undefined) field.default = String(row.default_value);
        if (primary.has(name)) field.key = 'primary';
        else if (foreign.has(name)) {
            field.key = 'foreign';
            field.references = foreign.get(name);
        } else if (uniqueSingle.has(name)) field.key = 'unique';
        return field;
    });
    const properties: DataExplorerProperty[] = [{ name: 'type', value: KIND_TYPES[String(input.properties.kind).trim()] ?? 'table' }];
    const stats = input.stats;
    if (stats) {
        if (stats.row_count !== null && stats.row_count !== undefined) properties.push({ name: 'estimated rows', value: String(Number(stats.row_count)) });
        const data = pagesText(stats.data_pages);
        if (data !== undefined) properties.push({ name: 'data size', value: data });
        const index = stats.used_pages !== null && stats.data_pages !== null ? pagesText(Number(stats.used_pages) - Number(stats.data_pages)) : undefined;
        if (index !== undefined) properties.push({ name: 'index size', value: index });
    }
    if (typeof input.properties.comment === 'string' && input.properties.comment !== '') properties.push({ name: 'comment', value: input.properties.comment });
    if (input.properties.definition !== null && input.properties.definition !== undefined) properties.push({ name: 'definition', value: String(input.properties.definition) });
    return { fields, indexes, references: [...grouped.values()], properties };
}

/** A result column as `mssql` describes it (array row mode). */
export interface ColumnMeta {
    name: string;
    type?: { declaration?: string; name?: string } | ((...args: never[]) => unknown);
    length?: number;
    precision?: number;
    scale?: number;
}

/** The database's name for a result column's type, with its length, precision or scale where the driver gives it. */
export function columnTypeName(column: ColumnMeta): string | null {
    const type = column.type as { declaration?: string; name?: string } | undefined;
    const declaration = type?.declaration ?? type?.name;
    if (!declaration) return null;
    const name = declaration.toLowerCase();
    const length = column.length;
    // The driver reports the length in bytes; a max type reports 65535 or more, and text, ntext and image have no length
    const isMax = typeof length === 'number' && (length >= 65535 || length < 0);
    switch (name) {
        case 'char':
        case 'varchar':
        case 'binary':
        case 'varbinary':
            return typeof length === 'number' ? `${name}(${isMax ? 'max' : length})` : name;
        case 'nchar':
        case 'nvarchar':
            return typeof length === 'number' ? `${name}(${isMax ? 'max' : length / 2})` : name;
        case 'decimal':
        case 'numeric':
            return typeof column.precision === 'number' ? `${name}(${column.precision},${column.scale ?? 0})` : name;
        case 'datetime2':
        case 'datetimeoffset':
        case 'time':
            return typeof column.scale === 'number' ? `${name}(${column.scale})` : name;
        default:
            return name;
    }
}

/**
 * A `time` as SQL Server writes it: `HH:mm:ss` and the fraction up to 100 ns (`03:04:05.1234567`) with its trailing zeros trimmed (no fraction
 * when there is none). The driver reads a `time` as a `Date` on 1970-01-01 (UTC) that holds the milliseconds and, in `nanosecondsDelta`, the
 * fraction of a millisecond in seconds.
 */
export function timeText(value: Date): string {
    const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
    const delta = (value as Date & { nanosecondsDelta?: number }).nanosecondsDelta ?? 0;
    // 100 ns units of the second: the milliseconds, then the rest the driver kept
    const fraction = String(value.getUTCMilliseconds() * 10000 + Math.round(delta * 1e7) % 10000).padStart(7, '0').replace(/0+$/, '');
    return `${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}${fraction ? `.${fraction}` : ''}`;
}

/** The types whose values the driver reads as JavaScript numbers (`tedious` has no option to read them as text). */
export const DECIMAL_TYPES = new Set(['decimal', 'numeric', 'money', 'smallmoney']);

/** Significant digits a JavaScript number holds exactly: a decimal column with more digits can come back rounded. */
export const EXACT_DECIMAL_DIGITS = 15;

/** The scale of a decimal-like column: `money` and `smallmoney` have four decimals. */
export function decimalScale(typeName: string, scale: number | undefined): number {
    return typeName === 'money' || typeName === 'smallmoney' ? 4 : (scale ?? 0);
}

/**
 * A number the driver read from a decimal-like column, written as the decimal text with the column's scale (`12.50`,
 * not `12.5`). Exact for columns of up to {@link EXACT_DECIMAL_DIGITS} digits; a wider value was already rounded by the
 * driver when it became a number, and the text is that number's value.
 */
export function decimalText(value: number, scale: number): string {
    if (!Number.isFinite(value)) return String(value);
    if (Math.abs(value) < 1e21) return value.toFixed(Math.min(scale, 100));
    return BigInt(value).toString() + (scale > 0 ? `.${'0'.repeat(scale)}` : '');
}

/**
 * The columns whose values may have lost digits: decimal-like types with more than {@link EXACT_DECIMAL_DIGITS} digits (a
 * `money` has up to 19). One notice names them, for a result of a query the server cannot rewrite.
 */
export function inexactDecimalNotice(meta: ColumnMeta[]): string | undefined {
    const wide = meta.filter((column) => {
        const type = column.type as { declaration?: string; name?: string } | undefined;
        const name = (type?.declaration ?? type?.name ?? '').toLowerCase();
        const precision = name === 'money' ? 19 : name === 'smallmoney' ? 10 : column.precision;
        return DECIMAL_TYPES.has(name) && typeof precision === 'number' && precision > EXACT_DECIMAL_DIGITS;
    });
    if (wide.length === 0) return undefined;
    return `SQL Server's driver reads decimal and money values as numbers, which hold ${EXACT_DECIMAL_DIGITS} digits exactly: ${wide.map((c) => columnTypeName(c) ?? c.name).join(', ')} may have lost digits. CAST such a column to varchar for the exact value.`;
}

/**
 * The values of one row as the other servers give them: a `time` as its SQL Server text (see {@link timeText}), a `uniqueidentifier` in lower
 * case with dashes (the driver writes it in upper case), a `date` as `YYYY-MM-DD` and a `decimal`, `numeric`, `money` or `smallmoney` as decimal text with the column's
 * scale (see {@link decimalText}). Every other value is left to the engine.
 */
export function convertRow(meta: ColumnMeta[], row: unknown[]): unknown[] {
    return row.map((value, i) => {
        const type = meta[i]?.type as { declaration?: string; name?: string } | undefined;
        const name = (type?.declaration ?? type?.name ?? '').toLowerCase();
        if (name === 'time' && value instanceof Date) return timeText(value);
        // A `date` has no time of day: the driver builds a UTC midnight Date, which is written as the calendar date (as the other servers do)
        if (name === 'date' && value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
        if (name === 'uniqueidentifier' && typeof value === 'string') return value.toLowerCase();
        if (DECIMAL_TYPES.has(name) && typeof value === 'number') return decimalText(value, decimalScale(name, meta[i]?.scale));
        return value;
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Relations: one query for the tables and columns, one for the primary and unique keys, one for the foreign keys.
// `@p1` is the schema to read, or null for every schema.

/** Tables, views and their columns (the objects `SCHEMA_SQL` lists), narrowed to one schema when `@p1` is set. */
export const RELATIONS_COLUMNS_SQL = `SELECT s.name AS schema_name, o.name AS table_name, o.type AS kind, c.name AS column_name,
       ty.name AS type_name, c.max_length AS max_length, c.precision AS precision, c.scale AS scale, c.is_nullable AS is_nullable
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
LEFT JOIN sys.columns c ON c.object_id = o.object_id
LEFT JOIN sys.types ty ON ty.user_type_id = c.user_type_id
WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
  AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') AND s.name NOT LIKE 'db[_]%'
  AND (@p1 IS NULL OR s.name = @p1)
ORDER BY s.name, o.name, c.column_id`;

/** Primary key and unique indexes and constraints, one row per key column in key order. */
export const RELATIONS_KEYS_SQL = `SELECT s.name AS schema_name, o.name AS table_name, i.name AS index_name, i.is_primary_key AS is_primary_key,
       c.name AS column_name
FROM sys.indexes i
JOIN sys.objects o ON o.object_id = i.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
WHERE (i.is_primary_key = 1 OR i.is_unique = 1) AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0
  AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') AND s.name NOT LIKE 'db[_]%'
  AND (@p1 IS NULL OR s.name = @p1)
ORDER BY s.name, o.name, i.name, ic.key_ordinal`;

/** Foreign keys, one row per column pair in key order, with their ON DELETE and ON UPDATE actions. */
export const RELATIONS_FOREIGN_KEYS_SQL = `SELECT s.name AS schema_name, o.name AS table_name, fk.name AS name, pc.name AS column_name,
       rs.name AS ref_schema, ro.name AS ref_table, rc.name AS ref_column,
       fk.delete_referential_action_desc AS on_delete, fk.update_referential_action_desc AS on_update
FROM sys.foreign_keys fk
JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
JOIN sys.objects o ON o.object_id = fk.parent_object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
JOIN sys.objects ro ON ro.object_id = fkc.referenced_object_id
JOIN sys.schemas rs ON rs.schema_id = ro.schema_id
JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
WHERE (@p1 IS NULL OR s.name = @p1)
ORDER BY s.name, o.name, fk.name, fkc.constraint_column_id`;

/** Shapes the answers of the three relations queries. Names are the ones `/objects` gives; composite keys keep their order. */
export function relationsOf(input: { columns: CatalogRow[]; keys: CatalogRow[]; foreignKeys: CatalogRow[] }): DataExplorerRelationsResult {
    const indexes = new Map<string, { table: string; primary: boolean; columns: string[] }>();
    for (const row of input.keys) {
        const table = objectNameOf(String(row.schema_name), String(row.table_name));
        const id = `${table}\u0000${row.index_name}`;
        const entry = indexes.get(id) ?? { table, primary: row.is_primary_key === true || row.is_primary_key === 1, columns: [] as string[] };
        entry.columns.push(String(row.column_name));
        indexes.set(id, entry);
    }
    const primary = new Set<string>();
    const unique = new Set<string>();
    for (const entry of indexes.values()) {
        if (entry.primary) entry.columns.forEach((c) => primary.add(`${entry.table}\u0000${c}`));
        else if (entry.columns.length === 1) unique.add(`${entry.table}\u0000${entry.columns[0]}`);
    }
    const grouped = new Map<string, DataExplorerRelation>();
    const foreign = new Set<string>();
    for (const row of input.foreignKeys) {
        const table = objectNameOf(String(row.schema_name), String(row.table_name));
        const id = `${table}\u0000${row.name}`;
        let relation = grouped.get(id);
        if (!relation) {
            const onDelete = referentialRuleOf(row.on_delete);
            const onUpdate = referentialRuleOf(row.on_update);
            relation = {
                name: String(row.name),
                from: { object: table, fields: [] },
                to: { object: objectNameOf(String(row.ref_schema), String(row.ref_table)), fields: [] },
                ...(onDelete ? { onDelete } : {}),
                ...(onUpdate ? { onUpdate } : {}),
            };
            grouped.set(id, relation);
        }
        relation.from.fields.push(String(row.column_name));
        relation.to.fields.push(String(row.ref_column));
        foreign.add(`${table}\u0000${row.column_name}`);
    }
    const objects = new Map<string, DataExplorerRelationsResult['objects'][number]>();
    for (const row of input.columns) {
        const schema = String(row.schema_name);
        const name = objectNameOf(schema, String(row.table_name));
        let object = objects.get(name);
        if (!object) {
            object = { name, namespace: schema, type: KIND_TYPES[String(row.kind).trim()] ?? 'table', fields: [] };
            objects.set(name, object);
        }
        if (row.column_name === null || row.column_name === undefined) continue;
        const column = String(row.column_name);
        const id = `${name}\u0000${column}`;
        const field: DataExplorerRelationField = { name: column, type: typeText(row), nullable: (row.is_nullable === true || row.is_nullable === 1) && !primary.has(id) };
        if (primary.has(id)) field.key = 'primary';
        else if (foreign.has(id)) field.key = 'foreign';
        else if (unique.has(id)) field.key = 'unique';
        object.fields.push(field);
    }
    return { objects: [...objects.values()], relations: [...grouped.values()] };
}

// ---------------------------------------------------------------------------------------------------------------
// Access

/** Who the connection is: the login and the database user, the server role and the version. */
export const ACCESS_IDENTITY_SQL = `SELECT SUSER_SNAME() AS login_name, USER_NAME() AS user_name, DB_NAME() AS db,
       IS_SRVROLEMEMBER('sysadmin') AS is_sysadmin, IS_MEMBER('db_owner') AS is_db_owner,
       CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS version`;

/** The database permissions of the current user (`fn_my_permissions`), through its roles. */
export const ACCESS_DATABASE_PERMISSIONS_SQL = `SELECT permission_name FROM fn_my_permissions(NULL, 'DATABASE')`;

/** The database roles the current user belongs to. */
export const ACCESS_ROLES_SQL = `SELECT r.name AS role_name
FROM sys.database_role_members m
JOIN sys.database_principals r ON r.principal_id = m.role_principal_id
JOIN sys.database_principals u ON u.principal_id = m.member_principal_id
WHERE u.name = USER_NAME()
ORDER BY r.name`;

/** The effective permissions of the current user on every table and view (`HAS_PERMS_BY_NAME`), also those it cannot use (all 0): the summary is about all of them. */
export const ACCESS_OBJECTS_SQL = `SELECT s.name AS schema_name, o.name AS table_name,
       HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'SELECT') AS can_select,
       HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'INSERT') AS can_insert,
       HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'UPDATE') AS can_update,
       HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'DELETE') AS can_delete,
       HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'REFERENCES') AS can_references,
       HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'ALTER') AS can_alter,
       HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'CONTROL') AS can_control
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
  AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') AND s.name NOT LIKE 'db[_]%'
ORDER BY s.name, o.name`;

/**
 * The permissions granted or denied to the current user and to the roles it is in, at most 500 rows. The grants of `public` on system objects
 * (hundreds of rows that have no name to show) are left out: they are not the account's own grants and would fill the 500.
 */
export const ACCESS_GRANTS_SQL = `SELECT TOP 500 p.state_desc AS state, p.permission_name AS permission, p.class_desc AS class_desc,
       s.name AS schema_name, o.name AS object_name, gr.name AS grantee
FROM sys.database_permissions p
JOIN sys.database_principals gr ON gr.principal_id = p.grantee_principal_id
LEFT JOIN sys.objects o ON p.class = 1 AND o.object_id = p.major_id
LEFT JOIN sys.schemas s ON s.schema_id = o.schema_id
WHERE (gr.name = USER_NAME() OR IS_MEMBER(gr.name) = 1)
  AND (p.class <> 1 OR o.object_id IS NOT NULL)
ORDER BY gr.name, s.name, o.name, p.permission_name`;

const PRIVILEGE_COLUMNS: [string, string][] = [
    ['can_select', 'select'],
    ['can_insert', 'insert'],
    ['can_update', 'update'],
    ['can_delete', 'delete'],
    ['can_references', 'references'],
    ['can_alter', 'alter'],
    ['can_control', 'control'],
];

const truthy = (value: unknown): boolean => value === true || value === 1 || value === '1';

/** Database permissions that let the user create or change objects. */
const DDL_PERMISSIONS = new Set(['CREATE TABLE', 'CREATE VIEW', 'CREATE PROCEDURE', 'CREATE FUNCTION', 'CREATE SCHEMA', 'ALTER ANY SCHEMA', 'ALTER', 'CONTROL']);
/** Database permissions that make the user an administrator of the database. */
const ADMIN_PERMISSIONS = new Set(['CONTROL', 'ALTER ANY USER', 'ALTER ANY ROLE', 'ALTER ANY DATABASE DDL TRIGGER', 'TAKE OWNERSHIP']);

/** The GRANT, DENY and REVOKE-style statements the permission rows stand for. */
export function grantStatementsOf(rows: CatalogRow[]): string[] {
    return rows.map((row) => {
        const verb = String(row.state).startsWith('GRANT') ? 'GRANT' : String(row.state);
        const target =
            row.object_name !== null && row.object_name !== undefined
                ? ` ON ${qualifiedName({ schema: String(row.schema_name), table: String(row.object_name) })}`
                : row.class_desc && row.class_desc !== 'DATABASE'
                  ? ` ON ${String(row.class_desc)}`
                  : '';
        const withOption = String(row.state) === 'GRANT_WITH_GRANT_OPTION' ? ' WITH GRANT OPTION' : '';
        return `${verb} ${String(row.permission)}${target} TO ${quoteIdent(String(row.grantee))}${withOption}`;
    });
}

/**
 * The access answer from the catalog rows, each `undefined` when its query failed (the matching words are then
 * `unknown`). How the summary is decided:
 * - read: `HAS_PERMS_BY_NAME(..., 'SELECT')` on every table and view the source allows (`all`), some (`some`), none
 *   (`none`); with no objects `all` for a sysadmin or db_owner and `unknown` otherwise.
 * - write: `all` when every object has insert, update and delete, `some` when any has one, else `none`.
 * - ddl: `yes` for a sysadmin or db_owner, with a database permission to create or alter objects (CREATE TABLE, CREATE
 *   VIEW, ALTER ANY SCHEMA, ALTER, CONTROL, ...) or with ALTER or CONTROL on a listed object; else `no`.
 * - admin: `yes` for a sysadmin or db_owner or with CONTROL, ALTER ANY USER, ALTER ANY ROLE or TAKE OWNERSHIP on the
 *   database; else `no`.
 */
export function accessOf(input: {
    identity: CatalogRow | undefined;
    permissions: CatalogRow[] | undefined;
    roles: CatalogRow[] | undefined;
    objects: CatalogRow[] | undefined;
    grants: CatalogRow[] | undefined;
    /** Whether `allowedObjects` allows an object. */
    allowed?: (object: { name: string; namespace?: string }) => boolean;
    notes: string[];
}): DataExplorerAccessResult {
    const identity = input.identity;
    const sysadmin = identity ? truthy(identity.is_sysadmin) : undefined;
    const dbOwner = identity ? truthy(identity.is_db_owner) : undefined;
    const objects: DataExplorerAccessObject[] = [];
    for (const row of input.objects ?? []) {
        const schema = String(row.schema_name);
        const name = objectNameOf(schema, String(row.table_name));
        if (input.allowed?.({ name, namespace: schema }) === false) continue;
        objects.push({ object: name, namespace: schema, privileges: PRIVILEGE_COLUMNS.filter(([column]) => truthy(row[column])).map(([, verb]) => verb) });
    }
    const powerful = sysadmin === true || dbOwner === true;
    const levels = input.objects
        ? accessLevelsOf(objects, powerful ? { read: 'all', write: 'all' } : { read: 'unknown', write: 'unknown' })
        : { read: 'unknown' as const, write: 'unknown' as const };
    const permissions = input.permissions ? new Set(input.permissions.map((r) => String(r.permission_name).toUpperCase())) : undefined;
    const objectDdl = objects.some((o) => o.privileges.includes('alter') || o.privileges.includes('control'));
    const ddl = powerful || objectDdl || [...(permissions ?? [])].some((p) => DDL_PERMISSIONS.has(p)) ? 'yes' : !identity || !permissions ? 'unknown' : 'no';
    const admin = powerful || [...(permissions ?? [])].some((p) => ADMIN_PERMISSIONS.has(p)) ? 'yes' : !identity || !permissions ? 'unknown' : 'no';
    const roles = input.roles ? input.roles.map((r) => String(r.role_name)) : undefined;
    if (roles && sysadmin) roles.unshift('sysadmin');
    return {
        account: {
            name: identity ? String(identity.login_name ?? identity.user_name) : '(unknown)',
            ...(identity ? { database: String(identity.db), superuser: sysadmin === true } : {}),
        },
        ...(roles ? { roles } : {}),
        server: { product: 'SQL Server', version: identity ? String(identity.version) : '' },
        summary: { ...levels, ddl, admin },
        objects,
        ...(input.grants ? { grants: grantStatementsOf(input.grants) } : {}),
        notes: input.notes,
    };
}
