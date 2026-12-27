/**
 * PostgreSQL catalog queries and the shaping of their rows into data explorer objects, fields, indexes and
 * references. Every query takes the schema and the table as bound parameters (`$1`, `$2`); nothing is spliced.
 */
import {
    accessLevelsOf,
    referentialRuleOf,
} from '@qodalis/cli-server-abstractions';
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
export const DEFAULT_SCHEMA = 'public';

/** A name quoted for PostgreSQL: double quotes, a quote inside the name doubled. */
export function quoteIdent(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
}

/** The schema and table an object is in. */
export interface PostgresObjectRef {
    schema: string;
    table: string;
}

/** The name this source gives a table: bare in the default schema, `schema.table` elsewhere. */
export function objectNameOf(schema: string, table: string): string {
    return schema === DEFAULT_SCHEMA ? table : `${schema}.${table}`;
}

/** Splits a listed object back into schema and table (the object comes from this provider's own listing). */
export function objectRefOf(object: Pick<DataExplorerObject, 'name' | 'namespace'>): PostgresObjectRef {
    const schema = object.namespace ?? DEFAULT_SCHEMA;
    const prefix = `${schema}.`;
    const table = schema !== DEFAULT_SCHEMA && object.name.startsWith(prefix) ? object.name.slice(prefix.length) : object.name;
    return { schema, table };
}

/** A qualified table name with each part quoted separately. */
export function qualifiedName(ref: PostgresObjectRef): string {
    return `${quoteIdent(ref.schema)}.${quoteIdent(ref.table)}`;
}

/**
 * Every table, view and similar object of every schema the account can use (system schemas left out) with its
 * columns and primary key, in one query. A table with no column answers one row whose column is null.
 */
export const SCHEMA_SQL = `SELECT n.nspname::text AS schema_name, c.relname::text AS table_name, c.relkind::text AS kind,
       a.attname::text AS column_name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
       NOT a.attnotnull AS nullable,
       COALESCE(a.attnum = ANY (pk.conkey), false) AS is_primary
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
LEFT JOIN pg_catalog.pg_constraint pk ON pk.conrelid = c.oid AND pk.contype = 'p'
WHERE c.relkind IN ('r', 'v', 'm', 'f', 'p')
  AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
  AND pg_catalog.has_any_column_privilege(c.oid, 'SELECT')
ORDER BY n.nspname, c.relname, a.attnum`;

/** The columns of one table, with identity and generated markers. */
export const COLUMNS_SQL = `SELECT a.attname::text AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
       NOT a.attnotnull AS nullable, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value,
       a.attidentity::text AS identity, a.attgenerated::text AS generated
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum`;

/** The primary key, unique and foreign key constraints of one table, columns in constraint order. */
export const CONSTRAINTS_SQL = `SELECT con.conname::text AS name, con.contype::text AS kind,
       ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns,
       fn.nspname::text AS ref_schema, fc.relname::text AS ref_table,
       ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord) AS ref_columns
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid
LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
WHERE n.nspname = $1 AND c.relname = $2 AND con.contype IN ('p', 'u', 'f')
ORDER BY con.contype, con.conname`;

/** The indexes of one table: key columns (or expressions) in order, access method, unique and primary flags. */
export const INDEXES_SQL = `SELECT i.relname::text AS name, ix.indisunique AS is_unique, ix.indisprimary AS is_primary,
       am.amname::text AS method,
       ARRAY(SELECT pg_catalog.pg_get_indexdef(ix.indexrelid, g.n, true) FROM pg_catalog.generate_series(1, ix.indnkeyatts::int) AS g(n) ORDER BY g.n) AS columns
FROM pg_catalog.pg_index ix
JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
JOIN pg_catalog.pg_am am ON am.oid = i.relam
WHERE n.nspname = $1 AND t.relname = $2
ORDER BY i.relname`;

/** Row estimate, sizes, comment and (for a view) definition of one object. */
export const PROPERTIES_SQL = `SELECT c.relkind::text AS kind, c.reltuples::float8 AS estimated_rows,
       CASE WHEN c.relkind IN ('r', 'm') THEN pg_catalog.pg_size_pretty(pg_catalog.pg_total_relation_size(c.oid)) END AS total_size,
       CASE WHEN c.relkind IN ('r', 'm') THEN pg_catalog.pg_size_pretty(pg_catalog.pg_relation_size(c.oid)) END AS table_size,
       CASE WHEN c.relkind IN ('r', 'm') THEN pg_catalog.pg_size_pretty(pg_catalog.pg_indexes_size(c.oid)) END AS index_size,
       pg_catalog.obj_description(c.oid, 'pg_class') AS comment,
       CASE WHEN c.relkind IN ('v', 'm') THEN pg_catalog.pg_get_viewdef(c.oid, true) END AS definition
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relname = $2`;

/** The columns of one table in order, and the position of each in the primary key (0 when it is not part of it). */
export const BROWSE_COLUMNS_SQL = `SELECT a.attname::text AS name, COALESCE(pg_catalog.array_position(pk.conkey, a.attnum), 0)::int AS pk_position
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_constraint pk ON pk.conrelid = c.oid AND pk.contype = 'p'
WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum`;

/** The planner's row estimate of one table (`-1` when it was never analysed). */
export const ESTIMATE_SQL = `SELECT c.reltuples::float8 AS estimated_rows
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relname = $2`;

const KIND_TYPES: Record<string, string> = {
    r: 'table',
    v: 'view',
    m: 'materialized view',
    f: 'foreign table',
    p: 'partitioned table',
};

/** A catalog row, as the driver returns it in array mode (or, for a hand-made fake, as an object). */
export type CatalogRow = Record<string, unknown>;

/** Shapes the rows of `SCHEMA_SQL`: one entry per table, columns in order. */
export function schemaTablesOf(rows: CatalogRow[]): DataExplorerSchemaTable[] {
    const tables = new Map<string, DataExplorerSchemaTable>();
    for (const row of rows) {
        const schema = String(row.schema_name);
        const table = String(row.table_name);
        const key = `${schema}\u0000${table}`;
        let entry = tables.get(key);
        if (!entry) {
            entry = { name: objectNameOf(schema, table), namespace: schema, type: KIND_TYPES[String(row.kind)] ?? 'table', columns: [] };
            tables.set(key, entry);
        }
        if (row.column_name !== null && row.column_name !== undefined) {
            entry.columns.push({
                name: String(row.column_name),
                type: String(row.data_type),
                nullable: row.nullable === true,
                primaryKey: row.is_primary === true,
            });
        }
    }
    return [...tables.values()];
}

/** The text of a field's type: the database's type plus an identity or generated marker. */
function fieldType(row: CatalogRow): string {
    let type = String(row.type);
    if (row.identity === 'a') type += ' (identity always)';
    else if (row.identity === 'd') type += ' (identity by default)';
    if (row.generated === 's') type += ' (generated, stored)';
    return type;
}

/** Shapes the catalog answers for one table into the parts of an object description. */
export function describeParts(input: {
    columns: CatalogRow[];
    constraints: CatalogRow[];
    indexes: CatalogRow[];
    properties: CatalogRow | undefined;
}): { fields: DataExplorerField[]; indexes: DataExplorerIndex[]; references: DataExplorerReference[]; properties: DataExplorerProperty[] } {
    const primary = new Set<string>();
    const unique = new Set<string>();
    const foreign = new Map<string, { object: string; field: string }>();
    const references: DataExplorerReference[] = [];
    for (const constraint of input.constraints) {
        const columns = (constraint.columns as string[] | null) ?? [];
        if (constraint.kind === 'p') columns.forEach((c) => primary.add(c));
        else if (constraint.kind === 'u' && columns.length === 1) unique.add(columns[0]);
        else if (constraint.kind === 'f') {
            const object = objectNameOf(String(constraint.ref_schema), String(constraint.ref_table));
            const referenced = (constraint.ref_columns as string[] | null) ?? [];
            columns.forEach((c, i) => foreign.set(c, { object, field: referenced[i] }));
            references.push({ name: String(constraint.name), fields: columns, object, referencedFields: referenced });
        }
    }
    const fields: DataExplorerField[] = input.columns.map((row) => {
        const name = String(row.name);
        const field: DataExplorerField = { name, type: fieldType(row), nullable: row.nullable === true && !primary.has(name) };
        if (row.default_value !== null && row.default_value !== undefined) field.default = String(row.default_value);
        if (primary.has(name)) field.key = 'primary';
        else if (foreign.has(name)) {
            field.key = 'foreign';
            field.references = foreign.get(name);
        } else if (unique.has(name)) field.key = 'unique';
        return field;
    });
    const indexes: DataExplorerIndex[] = input.indexes.map((row) => ({
        name: String(row.name),
        fields: (row.columns as string[] | null) ?? [],
        unique: row.is_unique === true,
        primary: row.is_primary === true,
        type: String(row.method),
    }));
    const properties: DataExplorerProperty[] = [];
    const info = input.properties;
    if (info) {
        const estimate = Number(info.estimated_rows);
        if (Number.isFinite(estimate) && estimate >= 0) properties.push({ name: 'estimated rows', value: String(Math.round(estimate)) });
        for (const [key, name] of [['total_size', 'total size'], ['table_size', 'table size'], ['index_size', 'index size']] as const) {
            if (info[key] !== null && info[key] !== undefined) properties.push({ name, value: String(info[key]) });
        }
        if (info.comment !== null && info.comment !== undefined && info.comment !== '') properties.push({ name: 'comment', value: String(info.comment) });
        if (info.definition !== null && info.definition !== undefined) properties.push({ name: 'definition', value: String(info.definition) });
    }
    return { fields, indexes, references, properties };
}

/** The object type name for a `pg_class.relkind` letter. */
export function typeOfKind(kind: unknown): string {
    return KIND_TYPES[String(kind)] ?? 'table';
}

// ---------------------------------------------------------------------------------------------------------------
// Relations: one query for the tables and columns, one for the primary and unique keys, one for the foreign keys.
// `$1` is the schema to read, or null for every schema the account can use.

/** Tables, views and their columns (the same objects `SCHEMA_SQL` lists), narrowed to one schema when `$1` is set. */
export const RELATIONS_COLUMNS_SQL = `SELECT n.nspname::text AS schema_name, c.relname::text AS table_name, c.relkind::text AS kind,
       a.attname::text AS column_name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
       NOT a.attnotnull AS nullable
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE c.relkind IN ('r', 'v', 'm', 'f', 'p')
  AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
  AND pg_catalog.has_any_column_privilege(c.oid, 'SELECT')
  AND ($1::text IS NULL OR n.nspname = $1::text)
ORDER BY n.nspname, c.relname, a.attnum`;

/** Primary and unique key constraints with their columns in constraint order. */
export const RELATIONS_KEYS_SQL = `SELECT n.nspname::text AS schema_name, c.relname::text AS table_name, con.conname::text AS name, con.contype::text AS kind,
       ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE con.contype IN ('p', 'u')
  AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  AND ($1::text IS NULL OR n.nspname = $1::text)
ORDER BY n.nspname, c.relname, con.conname`;

/** Foreign keys with both column lists in constraint order and the ON DELETE and ON UPDATE rules (`a` no action, `r` restrict, `c` cascade, `n` set null, `d` set default). */
export const RELATIONS_FOREIGN_KEYS_SQL = `SELECT n.nspname::text AS schema_name, c.relname::text AS table_name, con.conname::text AS name,
       ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns,
       fn.nspname::text AS ref_schema, fc.relname::text AS ref_table,
       ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord) AS ref_columns,
       con.confdeltype::text AS on_delete, con.confupdtype::text AS on_update
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid
JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
WHERE con.contype = 'f'
  AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  AND ($1::text IS NULL OR n.nspname = $1::text)
ORDER BY n.nspname, c.relname, con.conname`;

const FOREIGN_KEY_RULES: Record<string, string> = { a: 'no action', r: 'restrict', c: 'cascade', n: 'set null', d: 'set default' };

/** Shapes the answers of the three relations queries. Names are the ones `/objects` gives; composite keys keep their order. */
export function relationsOf(input: { columns: CatalogRow[]; keys: CatalogRow[]; foreignKeys: CatalogRow[] }): DataExplorerRelationsResult {
    const primary = new Set<string>();
    const unique = new Set<string>();
    for (const key of input.keys) {
        const table = objectNameOf(String(key.schema_name), String(key.table_name));
        const columns = (key.columns as string[] | null) ?? [];
        if (key.kind === 'p') columns.forEach((c) => primary.add(`${table}\u0000${c}`));
        else if (columns.length === 1) unique.add(`${table}\u0000${columns[0]}`);
    }
    const foreign = new Set<string>();
    const relations: DataExplorerRelation[] = input.foreignKeys.map((fk) => {
        const from = objectNameOf(String(fk.schema_name), String(fk.table_name));
        const columns = (fk.columns as string[] | null) ?? [];
        columns.forEach((c) => foreign.add(`${from}\u0000${c}`));
        return {
            name: String(fk.name),
            from: { object: from, fields: columns },
            to: { object: objectNameOf(String(fk.ref_schema), String(fk.ref_table)), fields: (fk.ref_columns as string[] | null) ?? [] },
            ...(FOREIGN_KEY_RULES[String(fk.on_delete)] ? { onDelete: FOREIGN_KEY_RULES[String(fk.on_delete)] } : {}),
            ...(FOREIGN_KEY_RULES[String(fk.on_update)] ? { onUpdate: FOREIGN_KEY_RULES[String(fk.on_update)] } : {}),
        };
    });
    const objects = new Map<string, DataExplorerRelationsResult['objects'][number]>();
    for (const row of input.columns) {
        const schema = String(row.schema_name);
        const name = objectNameOf(schema, String(row.table_name));
        let object = objects.get(name);
        if (!object) {
            object = { name, namespace: schema, type: typeOfKind(row.kind), fields: [] };
            objects.set(name, object);
        }
        if (row.column_name === null || row.column_name === undefined) continue;
        const column = String(row.column_name);
        const id = `${name}\u0000${column}`;
        const field: DataExplorerRelationField = { name: column, type: String(row.data_type), nullable: row.nullable === true && !primary.has(id) };
        if (primary.has(id)) field.key = 'primary';
        else if (foreign.has(id)) field.key = 'foreign';
        else if (unique.has(id)) field.key = 'unique';
        object.fields.push(field);
    }
    return { objects: [...objects.values()], relations };
}

// ---------------------------------------------------------------------------------------------------------------
// Access

/** Who the connection is, what the role may do at the server level, and the server's name and version. */
export const ACCESS_IDENTITY_SQL = `SELECT r.rolname::text AS name, r.rolsuper AS superuser, r.rolcreaterole AS create_role, r.rolcreatedb AS create_db,
       r.rolreplication AS replication, r.rolbypassrls AS bypass_rls,
       pg_catalog.current_database()::text AS database,
       pg_catalog.current_setting('server_version') AS version,
       pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE') AS can_create_in_database,
       EXISTS (SELECT 1 FROM pg_catalog.pg_namespace s WHERE s.nspname <> 'information_schema' AND s.nspname !~ '^pg_'
                 AND pg_catalog.has_schema_privilege(s.oid, 'CREATE')) AS can_create_in_schema
FROM pg_catalog.pg_roles r
WHERE r.rolname = current_user`;

/** The roles the account belongs to, directly or through other roles. */
export const ACCESS_ROLES_SQL = `WITH RECURSIVE member_of(oid) AS (
    SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
    UNION
    SELECT m.roleid FROM pg_catalog.pg_auth_members m JOIN member_of ON m.member = member_of.oid
)
SELECT g.rolname::text AS role_name FROM member_of JOIN pg_catalog.pg_roles g ON g.oid = member_of.oid
WHERE g.rolname <> current_user ORDER BY g.rolname`;

/**
 * The effective table privileges of the account on every table, view and similar object of the non-system schemas, through
 * ownership, grants and roles (`has_table_privilege`), also on the objects it cannot use (all `false`): the summary
 * is about all of them. A schema without USAGE makes every privilege on its objects `false`.
 */
export const ACCESS_OBJECTS_SQL = `SELECT n.nspname::text AS schema_name, c.relname::text AS table_name,
       pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_table_privilege(c.oid, 'SELECT') AS can_select,
       pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_table_privilege(c.oid, 'INSERT') AS can_insert,
       pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_table_privilege(c.oid, 'UPDATE') AS can_update,
       pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_table_privilege(c.oid, 'DELETE') AS can_delete,
       pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_table_privilege(c.oid, 'TRUNCATE') AS can_truncate,
       pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_table_privilege(c.oid, 'REFERENCES') AS can_references,
       pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_table_privilege(c.oid, 'TRIGGER') AS can_trigger
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'v', 'm', 'f', 'p') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
ORDER BY n.nspname, c.relname`;

/** The grants (access control list entries) that apply to the account or to PUBLIC, at most 500, one row per table and grantee. */
export const ACCESS_GRANTS_SQL = `SELECT n.nspname::text AS schema_name, c.relname::text AS table_name,
       CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE g.rolname::text END AS grantee,
       pg_catalog.array_agg(DISTINCT a.privilege_type::text ORDER BY a.privilege_type::text) AS privileges
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
WHERE c.relacl IS NOT NULL AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
  AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  AND (a.grantee = 0 OR pg_catalog.pg_has_role(current_user, a.grantee, 'MEMBER'))
GROUP BY n.nspname, c.relname, a.grantee, g.rolname
ORDER BY n.nspname, c.relname, 3
LIMIT 500`;

const PRIVILEGE_COLUMNS: [string, string][] = [
    ['can_select', 'select'],
    ['can_insert', 'insert'],
    ['can_update', 'update'],
    ['can_delete', 'delete'],
    ['can_truncate', 'truncate'],
    ['can_references', 'references'],
    ['can_trigger', 'trigger'],
];

/** The per-object privileges from `ACCESS_OBJECTS_SQL`, named as `/objects` names them. */
export function accessObjectsOf(rows: CatalogRow[]): DataExplorerAccessObject[] {
    return rows.map((row) => {
        const schema = String(row.schema_name);
        return {
            object: objectNameOf(schema, String(row.table_name)),
            namespace: schema,
            privileges: PRIVILEGE_COLUMNS.filter(([column]) => row[column] === true).map(([, verb]) => verb),
        };
    });
}

/** The GRANT statements the account's ACL entries stand for, one per table and grantee. */
export function grantStatementsOf(rows: CatalogRow[]): string[] {
    return rows.map((row) => {
        const privileges = ((row.privileges as string[] | null) ?? []).join(', ');
        const grantee = String(row.grantee) === 'PUBLIC' ? 'PUBLIC' : quoteIdent(String(row.grantee));
        return `GRANT ${privileges} ON ${qualifiedName({ schema: String(row.schema_name), table: String(row.table_name) })} TO ${grantee}`;
    });
}

/**
 * The access answer from the catalog rows, each kind of row `undefined` when its query failed (the matching words are
 * then `unknown`). How the summary is decided:
 * - read: `select` on every object (`all`), on some (`some`), on none (`none`), by `has_table_privilege` over the listed
 *   objects; with no objects it is `all` for a superuser and `unknown` otherwise.
 * - write: `all` when every object has insert, update and delete, `some` when any object has one of them, else `none`.
 * - ddl: `yes` for a superuser, with CREATE on the database, or with CREATE on any non-system schema; else `no`.
 * - admin: `yes` for a superuser or a role with CREATEROLE, REPLICATION or BYPASSRLS; else `no`.
 */
export function accessOf(input: {
    identity: CatalogRow | undefined;
    roles: CatalogRow[] | undefined;
    objects: CatalogRow[] | undefined;
    grants: CatalogRow[] | undefined;
    notes: string[];
    /** Whether `allowedObjects` allows an object. */
    allowed?: (object: { name: string; namespace?: string }) => boolean;
}): DataExplorerAccessResult {
    const identity = input.identity;
    const superuser = identity ? identity.superuser === true : undefined;
    const objects = input.objects ? accessObjectsOf(input.objects).filter((o) => input.allowed?.({ name: o.object, namespace: o.namespace }) !== false) : [];
    const levels = input.objects
        ? accessLevelsOf(objects, superuser ? { read: 'all', write: 'all' } : { read: 'unknown', write: 'unknown' })
        : { read: 'unknown' as const, write: 'unknown' as const };
    const ddl = !identity ? 'unknown' : superuser || identity.can_create_in_database === true || identity.can_create_in_schema === true ? 'yes' : 'no';
    const admin = !identity ? 'unknown' : superuser || identity.create_role === true || identity.replication === true || identity.bypass_rls === true ? 'yes' : 'no';
    return {
        account: {
            name: identity ? String(identity.name) : '(unknown)',
            ...(identity ? { database: String(identity.database), superuser: superuser === true } : {}),
        },
        ...(input.roles ? { roles: input.roles.map((r) => String(r.role_name)) } : {}),
        server: { product: 'PostgreSQL', version: identity ? String(identity.version) : '' },
        summary: { ...levels, ddl, admin },
        objects,
        ...(input.grants ? { grants: grantStatementsOf(input.grants) } : {}),
        notes: input.notes,
    };
}
