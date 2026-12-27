/**
 * MySQL catalog queries and the shaping of their rows into data explorer objects, fields, indexes and references.
 * MySQL has no schemas inside a database: every query is about the connection's current database (`DATABASE()`), and
 * the table name is a bound parameter.
 */
import { referentialRuleOf } from '@qodalis/cli-server-abstractions';
import type {
    DataExplorerAccessObject,
    DataExplorerAccessResult,
    DataExplorerObject,
    DataExplorerRelation,
    DataExplorerRelationField,
    DataExplorerRelationsResult,
    DataExplorerField,
    DataExplorerIndex,
    DataExplorerProperty,
    DataExplorerReference,
    DataExplorerSchemaTable,
} from '@qodalis/cli-server-abstractions';

/** A name quoted for MySQL: backticks, a backtick inside the name doubled. */
export function quoteIdent(name: string): string {
    return `\`${name.replace(/`/g, '``')}\``;
}

/** A catalog row by column name. */
export type CatalogRow = Record<string, unknown>;

/** Every table and view of the current database with its columns and primary key, in one query. */
export const SCHEMA_SQL = `SELECT t.TABLE_NAME AS table_name, t.TABLE_TYPE AS table_type, c.COLUMN_NAME AS column_name,
       c.COLUMN_TYPE AS column_type, c.IS_NULLABLE AS is_nullable, c.COLUMN_KEY AS column_key
FROM information_schema.TABLES t
LEFT JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
WHERE t.TABLE_SCHEMA = DATABASE()
ORDER BY t.TABLE_NAME, c.ORDINAL_POSITION`;

/** The columns of one table. */
export const COLUMNS_SQL = `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS default_value,
       COLUMN_KEY AS column_key, EXTRA AS extra
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
ORDER BY ORDINAL_POSITION`;

/** The foreign keys of one table, one row per column. */
export const FOREIGN_KEYS_SQL = `SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS column_name, REFERENCED_TABLE_SCHEMA AS ref_schema,
       REFERENCED_TABLE_NAME AS ref_table, REFERENCED_COLUMN_NAME AS ref_column,
       (REFERENCED_TABLE_SCHEMA = DATABASE()) AS same_database
FROM information_schema.KEY_COLUMN_USAGE
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`;

/** The indexes of one table, one row per indexed column. */
export const INDEXES_SQL = `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS column_name, INDEX_TYPE AS index_type
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
ORDER BY INDEX_NAME, SEQ_IN_INDEX`;

/** Engine, collation, estimated rows, sizes and comment of one table or view. */
export const PROPERTIES_SQL = `SELECT TABLE_TYPE AS table_type, ENGINE AS engine, TABLE_ROWS AS table_rows, DATA_LENGTH AS data_length,
       INDEX_LENGTH AS index_length, TABLE_COLLATION AS collation, TABLE_COMMENT AS comment
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`;

/** The definition of one view. */
export const VIEW_SQL = `SELECT VIEW_DEFINITION AS definition
FROM information_schema.VIEWS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`;

/** The columns of one table in order, and the position of each in the primary key (0 when it is not part of it). */
export const BROWSE_COLUMNS_SQL = `SELECT c.COLUMN_NAME AS name, COALESCE(k.ORDINAL_POSITION, 0) AS pk_position
FROM information_schema.COLUMNS c
LEFT JOIN information_schema.KEY_COLUMN_USAGE k ON k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME
     AND k.COLUMN_NAME = c.COLUMN_NAME AND k.CONSTRAINT_NAME = 'PRIMARY'
WHERE c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME = ?
ORDER BY c.ORDINAL_POSITION`;

/** The engine's row estimate of one table (null for a view). */
export const ESTIMATE_SQL = `SELECT TABLE_ROWS AS table_rows
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`;

/** Shapes the rows of `SCHEMA_SQL`: one entry per table, columns in order. */
export function schemaTablesOf(rows: CatalogRow[]): DataExplorerSchemaTable[] {
    const tables = new Map<string, DataExplorerSchemaTable>();
    for (const row of rows) {
        const name = String(row.table_name);
        let entry = tables.get(name);
        if (!entry) {
            entry = { name, type: String(row.table_type).includes('VIEW') ? 'view' : 'table', columns: [] };
            tables.set(name, entry);
        }
        if (row.column_name !== null && row.column_name !== undefined) {
            entry.columns.push({
                name: String(row.column_name),
                type: String(row.column_type),
                nullable: row.is_nullable === 'YES',
                primaryKey: row.column_key === 'PRI',
            });
        }
    }
    return [...tables.values()];
}

/** The text of a field's type: the database's type plus an auto increment or generated marker. */
function fieldType(row: CatalogRow): string {
    let type = String(row.type);
    const extra = String(row.extra ?? '').toLowerCase();
    if (extra.includes('auto_increment')) type += ' (auto_increment)';
    if (extra.includes('stored generated')) type += ' (generated, stored)';
    else if (extra.includes('virtual generated')) type += ' (generated)';
    return type;
}

/** A size in bytes as text. */
function sizeText(bytes: unknown): string | undefined {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return undefined;
    const units = ['bytes', 'kB', 'MB', 'GB', 'TB'];
    let value = n;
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
    foreignKeys: CatalogRow[];
    indexes: CatalogRow[];
    properties: CatalogRow | undefined;
    definition: string | undefined;
}): { fields: DataExplorerField[]; indexes: DataExplorerIndex[]; references: DataExplorerReference[]; properties: DataExplorerProperty[] } {
    const foreign = new Map<string, { object: string; field: string }>();
    const grouped = new Map<string, DataExplorerReference>();
    for (const row of input.foreignKeys) {
        const object = row.same_database === 1 || row.same_database === true || row.same_database === '1' ? String(row.ref_table) : `${row.ref_schema}.${row.ref_table}`;
        const column = String(row.column_name);
        const referenced = String(row.ref_column);
        foreign.set(column, { object, field: referenced });
        const name = String(row.name);
        const reference = grouped.get(name) ?? { name, fields: [], object, referencedFields: [] };
        reference.fields.push(column);
        reference.referencedFields.push(referenced);
        grouped.set(name, reference);
    }
    const indexByName = new Map<string, { index: DataExplorerIndex }>();
    for (const row of input.indexes) {
        const name = String(row.name);
        let entry = indexByName.get(name);
        if (!entry) {
            const type = row.index_type === null || row.index_type === undefined ? undefined : String(row.index_type).toLowerCase();
            entry = { index: { name, fields: [], unique: Number(row.non_unique) === 0, primary: name === 'PRIMARY', ...(type ? { type } : {}) } };
            indexByName.set(name, entry);
        }
        entry.index.fields.push(row.column_name === null || row.column_name === undefined ? '<expression>' : String(row.column_name));
    }
    const indexes = [...indexByName.values()].map((e) => e.index);
    const uniqueSingle = new Set(indexes.filter((i) => i.unique && !i.primary && i.fields.length === 1).map((i) => i.fields[0]));
    const fields: DataExplorerField[] = input.columns.map((row) => {
        const name = String(row.name);
        const field: DataExplorerField = { name, type: fieldType(row), nullable: row.nullable === 'YES' };
        if (row.default_value !== null && row.default_value !== undefined) field.default = String(row.default_value);
        if (row.column_key === 'PRI') field.key = 'primary';
        else if (foreign.has(name)) {
            field.key = 'foreign';
            field.references = foreign.get(name);
        } else if (uniqueSingle.has(name)) field.key = 'unique';
        return field;
    });
    const properties: DataExplorerProperty[] = [];
    const info = input.properties;
    if (info) {
        if (info.table_type !== null && info.table_type !== undefined) properties.push({ name: 'type', value: String(info.table_type).includes('VIEW') ? 'view' : 'table' });
        if (info.engine !== null && info.engine !== undefined) properties.push({ name: 'engine', value: String(info.engine) });
        if (info.collation !== null && info.collation !== undefined) properties.push({ name: 'collation', value: String(info.collation) });
        if (info.table_rows !== null && info.table_rows !== undefined) properties.push({ name: 'estimated rows', value: String(Number(info.table_rows)) });
        const data = sizeText(info.data_length);
        const index = sizeText(info.index_length);
        if (data !== undefined && info.data_length !== null) properties.push({ name: 'data size', value: data });
        if (index !== undefined && info.index_length !== null) properties.push({ name: 'index size', value: index });
        if (typeof info.comment === 'string' && info.comment !== '' && info.comment !== 'VIEW') properties.push({ name: 'comment', value: info.comment });
    }
    if (input.definition !== undefined) properties.push({ name: 'definition', value: input.definition });
    return { fields, indexes, references: [...grouped.values()], properties };
}

/** MySQL's name for a result column's type, from the protocol's type code, the character set and the field flags. */
export function typeNameOf(field: { columnType?: number; type?: number; characterSet?: number; flags?: number }): string | null {
    const code = field.columnType ?? field.type;
    if (code === undefined || code === null) return null;
    const binary = field.characterSet === 63;
    const unsigned = typeof field.flags === 'number' && (field.flags & 32) !== 0;
    const suffix = unsigned ? ' unsigned' : '';
    switch (code) {
        case 0:
        case 246:
            return `decimal${suffix}`;
        case 1:
            return `tinyint${suffix}`;
        case 2:
            return `smallint${suffix}`;
        case 3:
            return `int${suffix}`;
        case 4:
            return `float${suffix}`;
        case 5:
            return `double${suffix}`;
        case 6:
            return 'null';
        case 7:
            return 'timestamp';
        case 8:
            return `bigint${suffix}`;
        case 9:
            return `mediumint${suffix}`;
        case 10:
        case 14:
            return 'date';
        case 11:
            return 'time';
        case 12:
            return 'datetime';
        case 13:
            return 'year';
        case 15:
        case 253:
            return binary ? 'varbinary' : 'varchar';
        case 16:
            return 'bit';
        case 245:
            return 'json';
        case 247:
            return 'enum';
        case 248:
            return 'set';
        case 249:
            return binary ? 'tinyblob' : 'tinytext';
        case 250:
            return binary ? 'mediumblob' : 'mediumtext';
        case 251:
            return binary ? 'longblob' : 'longtext';
        case 252:
            return binary ? 'blob' : 'text';
        case 254:
            return binary ? 'binary' : 'char';
        case 255:
            return 'geometry';
        default:
            return `type:${code}`;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Relations: one query for the tables and columns, one for the indexes (primary and unique keys), one for the foreign keys.

/** Tables, views and their columns of the current database. */
export const RELATIONS_COLUMNS_SQL = `SELECT t.TABLE_NAME AS table_name, t.TABLE_TYPE AS table_type, c.COLUMN_NAME AS column_name,
       c.COLUMN_TYPE AS column_type, c.IS_NULLABLE AS is_nullable
FROM information_schema.TABLES t
LEFT JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
WHERE t.TABLE_SCHEMA = DATABASE()
ORDER BY t.TABLE_NAME, c.ORDINAL_POSITION`;

/** The columns of every index of the current database in index order, to find the primary and the single-column unique keys. */
export const RELATIONS_KEYS_SQL = `SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name, NON_UNIQUE AS non_unique, COLUMN_NAME AS column_name
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`;

/** Foreign keys of the current database, one row per column pair in key order, with their ON DELETE and ON UPDATE rules. */
export const RELATIONS_FOREIGN_KEYS_SQL = `SELECT k.TABLE_NAME AS table_name, k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS column_name,
       k.REFERENCED_TABLE_SCHEMA AS ref_schema, k.REFERENCED_TABLE_NAME AS ref_table, k.REFERENCED_COLUMN_NAME AS ref_column,
       (k.REFERENCED_TABLE_SCHEMA = DATABASE()) AS same_database, r.DELETE_RULE AS on_delete, r.UPDATE_RULE AS on_update
FROM information_schema.KEY_COLUMN_USAGE k
JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL
ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`;

/** The name a foreign key target has in the listing: bare in the current database, `database.table` elsewhere. */
function targetName(row: CatalogRow): string {
    const same = row.same_database === 1 || row.same_database === true || row.same_database === '1';
    return same ? String(row.ref_table) : `${row.ref_schema}.${row.ref_table}`;
}

/** Shapes the answers of the three relations queries. Composite keys keep their order. */
export function relationsOf(input: { columns: CatalogRow[]; keys: CatalogRow[]; foreignKeys: CatalogRow[] }): DataExplorerRelationsResult {
    const indexColumns = new Map<string, { table: string; unique: boolean; columns: string[] }>();
    for (const row of input.keys) {
        const id = `${row.table_name}\u0000${row.index_name}`;
        const entry = indexColumns.get(id) ?? { table: String(row.table_name), unique: Number(row.non_unique) === 0, columns: [] as string[] };
        entry.columns.push(String(row.column_name));
        indexColumns.set(id, entry);
    }
    const primary = new Set<string>();
    const unique = new Set<string>();
    for (const [id, entry] of indexColumns) {
        if (id.endsWith('\u0000PRIMARY')) entry.columns.forEach((c) => primary.add(`${entry.table}\u0000${c}`));
        else if (entry.unique && entry.columns.length === 1) unique.add(`${entry.table}\u0000${entry.columns[0]}`);
    }
    const grouped = new Map<string, DataExplorerRelation>();
    const foreign = new Set<string>();
    for (const row of input.foreignKeys) {
        const table = String(row.table_name);
        const id = `${table}\u0000${row.name}`;
        let relation = grouped.get(id);
        if (!relation) {
            const onDelete = referentialRuleOf(row.on_delete);
            const onUpdate = referentialRuleOf(row.on_update);
            relation = { name: String(row.name), from: { object: table, fields: [] }, to: { object: targetName(row), fields: [] }, ...(onDelete ? { onDelete } : {}), ...(onUpdate ? { onUpdate } : {}) };
            grouped.set(id, relation);
        }
        relation.from.fields.push(String(row.column_name));
        relation.to.fields.push(String(row.ref_column));
        foreign.add(`${table}\u0000${row.column_name}`);
    }
    const objects = new Map<string, DataExplorerRelationsResult['objects'][number]>();
    for (const row of input.columns) {
        const name = String(row.table_name);
        let object = objects.get(name);
        if (!object) {
            object = { name, type: String(row.table_type).includes('VIEW') ? 'view' : 'table', fields: [] };
            objects.set(name, object);
        }
        if (row.column_name === null || row.column_name === undefined) continue;
        const column = String(row.column_name);
        const id = `${name}\u0000${column}`;
        const field: DataExplorerRelationField = { name: column, type: String(row.column_type), nullable: row.is_nullable === 'YES' && !primary.has(id) };
        if (primary.has(id)) field.key = 'primary';
        else if (foreign.has(id)) field.key = 'foreign';
        else if (unique.has(id)) field.key = 'unique';
        object.fields.push(field);
    }
    return { objects: [...objects.values()], relations: [...grouped.values()] };
}

// ---------------------------------------------------------------------------------------------------------------
// Access

/** Who the connection is: the account that matched (`user@host`), the database and the server's version. */
export const ACCESS_IDENTITY_SQL = `SELECT CURRENT_USER() AS account, DATABASE() AS db, VERSION() AS version`;

/** The statements that give the account its privileges (`SHOW GRANTS` of the current account). */
export const ACCESS_GRANTS_SQL = 'SHOW GRANTS';

/** The privileges of the account with the roles it holds applied (MySQL 8); `{roles}` is a list of quoted `role`@`host` names. */
export function grantsUsingSql(roles: string[]): string {
    return `SHOW GRANTS FOR CURRENT_USER() USING ${roles.join(', ')}`;
}

/** The privileges MySQL has on a table or view. `ALL PRIVILEGES` stands for all of them. */
export const TABLE_PRIVILEGES = ['select', 'insert', 'update', 'delete', 'create', 'drop', 'alter', 'index', 'references', 'trigger', 'create view', 'show view'];

/** Privileges that make an account an administrator when granted on `*.*`. */
const ADMIN_PRIVILEGES = new Set(['super', 'create user', 'shutdown', 'file', 'process', 'reload', 'grant option', 'replication slave', 'replication client', 'create role', 'drop role']);

/** One privilege statement, read from a line of `SHOW GRANTS`. */
export interface ParsedGrant {
    /** Lower-case privileges; `all privileges` stays as it is; column lists are cut off. */
    privileges: string[];
    /** Whether any privilege names columns (`SELECT (a, b)`): it does not count for the table. */
    columnLevel: boolean;
    scope: { kind: 'global' } | { kind: 'database'; database: string } | { kind: 'table'; database: string; table: string } | { kind: 'other' };
    grantOption: boolean;
}

/** Reads one backtick-quoted name from `text` at `at`: the name and the index after it, or undefined. */
function readQuoted(text: string, at: number): { name: string; end: number } | undefined {
    if (text[at] !== '`') return undefined;
    let name = '';
    let i = at + 1;
    while (i < text.length) {
        if (text[i] === '`') {
            if (text[i + 1] === '`') {
                name += '`';
                i += 2;
                continue;
            }
            return { name, end: i + 1 };
        }
        name += text[i++];
    }
    return undefined;
}

/** Reads `` `a`.`b` ``, `` `a`.* `` or `*.*` at `at`: its parts (`*` or a name) and the index after it. */
function readScope(text: string, at: number): { parts: string[]; end: number } | undefined {
    const parts: string[] = [];
    let i = at;
    for (;;) {
        if (text[i] === '*') {
            parts.push('*');
            i++;
        } else {
            const quoted = readQuoted(text, i);
            if (!quoted) return undefined;
            parts.push(quoted.name);
            i = quoted.end;
        }
        if (text[i] === '.') {
            i++;
            continue;
        }
        return { parts, end: i };
    }
}

/** Splits the privilege list at commas outside parentheses. */
function splitPrivileges(text: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let current = '';
    for (const ch of text) {
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (ch === ',' && depth === 0) {
            parts.push(current.trim());
            current = '';
        } else current += ch;
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

/**
 * Reads one line of `SHOW GRANTS`: `GRANT <privileges> ON <scope> TO <account> [WITH GRANT OPTION]`. A line that is
 * not a privilege grant (a role granted to the account: `GRANT role TO account`, a `PROXY` grant, a routine grant) is
 * `undefined` or of kind `other`.
 */
export function parseGrant(line: string): ParsedGrant | undefined {
    const match = /^GRANT\s+([\s\S]*?)\s+ON\s+(TABLE\s+|FUNCTION\s+|PROCEDURE\s+)?/i.exec(line);
    if (!match) return undefined;
    const withOption = /\sWITH\s+GRANT\s+OPTION\s*$/i.test(line);
    const privileges: string[] = [];
    let columnLevel = false;
    for (const raw of splitPrivileges(match[1])) {
        if (raw.includes('(')) columnLevel = true;
        const name = raw.replace(/\s*\([\s\S]*\)\s*$/, '').trim().toLowerCase();
        if (name) privileges.push(name === 'all' ? 'all privileges' : name);
    }
    const isRoutine = !!match[2] && !/^TABLE/i.test(match[2]);
    const read = isRoutine ? undefined : readScope(line, match[0].length);
    const parts = read && /^\s+TO\s/i.test(line.slice(read.end)) ? read.parts : undefined;
    let scope: ParsedGrant['scope'] = { kind: 'other' };
    if (parts?.length === 2) {
        if (parts[0] === '*' && parts[1] === '*') scope = { kind: 'global' };
        else if (parts[1] === '*') scope = { kind: 'database', database: parts[0] };
        else if (parts[0] !== '*') scope = { kind: 'table', database: parts[0], table: parts[1] };
    }
    return { privileges, columnLevel, scope, grantOption: withOption || privileges.includes('grant option') };
}

/** The roles a `GRANT `r`@`%` TO `u`@`%`` line (a grant with no `ON`) gives the account, each as a quoted name pair. */
export function rolesOfGrant(line: string): { label: string; quoted: string }[] {
    const match = /^GRANT\s+([\s\S]*?)\s+TO\s+/i.exec(line);
    if (!match || /\sON\s/i.test(match[1]) || /^\s*(PROXY)\b/i.test(match[1])) return [];
    const found: { label: string; quoted: string }[] = [];
    const text = match[1];
    let i = 0;
    while (i < text.length) {
        const name = readQuoted(text, i);
        if (!name) {
            i++;
            continue;
        }
        let host = '%';
        let end = name.end;
        if (text[end] === '@') {
            const hostPart = readQuoted(text, end + 1);
            if (hostPart) {
                host = hostPart.name;
                end = hostPart.end;
            }
        }
        found.push({ label: host === '%' ? name.name : `${name.name}@${host}`, quoted: `${quoteIdent(name.name)}@${quoteIdent(host)}` });
        i = end;
    }
    return found;
}

/** A database name of a grant as a pattern: `_` and `%` are wildcards unless escaped with a backslash. */
function databaseMatches(pattern: string, database: string): boolean {
    let source = '';
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '\\' && i + 1 < pattern.length) source += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        else if (ch === '%') source += '.*';
        else if (ch === '_') source += '.';
        else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${source}$`, 'i').test(database);
}

/** The table-level privileges a list of privileges stands for. */
function tableVerbs(privileges: string[]): string[] {
    return privileges.includes('all privileges') ? TABLE_PRIVILEGES : privileges.filter((p) => TABLE_PRIVILEGES.includes(p));
}

/**
 * The access answer from `SHOW GRANTS`. How the summary is decided: the grants are expanded per object, the effective
 * privileges of a table being the union of the global (`*.*`), the database (`db.*`, a wildcard database name
 * included) and the table grants that apply to it; a column-level grant counts for nothing.
 * - read: `all` when the account holds `select` on `*.*` or on the whole database; `some` when it holds it only on
 *   tables (MySQL shows an account just the tables it may use, so a table grant cannot be called all); else `none`.
 * - write: `all` when `*.*` or the database grants insert, update and delete; `some` when any write privilege is
 *   granted anywhere (also on a table only); else `none`.
 * - ddl: `yes` when the applicable grants (global, this database, a table of it) include create, alter or drop.
 * - admin: `yes` for `ALL PRIVILEGES` or SUPER, CREATE USER, SHUTDOWN, FILE, PROCESS, RELOAD, GRANT OPTION,
 *   REPLICATION or any `..._ADMIN` privilege on `*.*`; else `no`.
 * - superuser: `ALL PRIVILEGES` on `*.*`, or (MySQL 8 spells it out next to dynamic privileges) select, insert, update, delete,
 *   create, drop, alter and SUPER with the grant option on `*.*`.
 * A `WITH GRANT OPTION` shows as the verb `grant option` on the objects it covers.
 */
export function accessOf(input: {
    identity: CatalogRow | undefined;
    grants: string[] | undefined;
    roles: string[];
    objects: DataExplorerObject[];
    notes: string[];
    product?: string;
}): DataExplorerAccessResult {
    const accountText = input.identity ? String(input.identity.account) : '';
    const at = accountText.lastIndexOf('@');
    const name = input.identity ? (at > 0 ? accountText.slice(0, at) : accountText) : '(unknown)';
    const host = input.identity && at > 0 ? accountText.slice(at + 1) : undefined;
    const database = input.identity && input.identity.db !== null && input.identity.db !== undefined ? String(input.identity.db) : undefined;
    const parsed = (input.grants ?? []).map(parseGrant).filter((g): g is ParsedGrant => !!g && !g.columnLevel);
    const known = input.grants !== undefined;
    const global = parsed.filter((g) => g.scope.kind === 'global');
    const forDatabase = parsed.filter((g) => g.scope.kind === 'database' && database !== undefined && databaseMatches(g.scope.database, database));
    const tableGrants = parsed.filter((g): g is ParsedGrant & { scope: { kind: 'table'; database: string; table: string } } => g.scope.kind === 'table' && database !== undefined && databaseMatches(g.scope.database, database));

    const objects: DataExplorerAccessObject[] = input.objects.map((o) => {
        const applicable = [...global, ...forDatabase, ...tableGrants.filter((g) => g.scope.table.toLowerCase() === o.name.toLowerCase())];
        const verbs = new Set(applicable.flatMap((g) => tableVerbs(g.privileges)));
        const privileges = TABLE_PRIVILEGES.filter((v) => verbs.has(v));
        if (applicable.some((g) => g.grantOption)) privileges.push('grant option');
        return { object: o.name, privileges };
    });
    const globalPrivileges = new Set(global.flatMap((g) => g.privileges));
    // MySQL 8 spells ALL PRIVILEGES out when the account also holds dynamic privileges: the static ones with SUPER and the grant option count as it
    const globalAll =
        globalPrivileges.has('all privileges') ||
        (['select', 'insert', 'update', 'delete', 'create', 'drop', 'alter', 'super'].every((v) => globalPrivileges.has(v)) && global.some((g) => g.grantOption));
    const broad = [...global, ...forDatabase].flatMap((g) => tableVerbs(g.privileges));
    const onTables = tableGrants.flatMap((g) => tableVerbs(g.privileges));
    const writeVerbs = ['insert', 'update', 'delete'];
    // MySQL shows an account only the tables it has a privilege on, so the summary reasons with the scope of the grants
    const levels = known
        ? {
              read: broad.includes('select') ? ('all' as const) : onTables.includes('select') ? ('some' as const) : ('none' as const),
              write: writeVerbs.every((v) => broad.includes(v))
                  ? ('all' as const)
                  : writeVerbs.some((v) => broad.includes(v) || onTables.includes(v))
                    ? ('some' as const)
                    : ('none' as const),
          }
        : { read: 'unknown' as const, write: 'unknown' as const };
    const applicableVerbs = new Set([...broad, ...tableGrants.flatMap((g) => tableVerbs(g.privileges))]);
    const ddl = !known ? 'unknown' : ['create', 'alter', 'drop'].some((v) => applicableVerbs.has(v)) ? 'yes' : 'no';
    const admin = !known
        ? 'unknown'
        : globalAll || global.some((g) => g.grantOption) || [...globalPrivileges].some((p) => ADMIN_PRIVILEGES.has(p) || p.endsWith('_admin') || p.endsWith(' admin'))
          ? 'yes'
          : 'no';
    return {
        account: { name, ...(host ? { host } : {}), ...(database ? { database } : {}), ...(known ? { superuser: globalAll } : {}) },
        ...(input.grants ? { roles: input.roles } : {}),
        server: { product: input.product ?? 'MySQL', version: input.identity ? String(input.identity.version) : '' },
        summary: { read: levels.read, write: levels.write, ddl, admin },
        objects,
        ...(input.grants ? { grants: input.grants } : {}),
        notes: input.notes,
    };
}
