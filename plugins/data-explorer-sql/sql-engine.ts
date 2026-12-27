/**
 * The SQLite work of the data explorer provider: every operation opens the database file, runs on it with
 * better-sqlite3 and closes it again. It is synchronous native code, so the provider runs it in a worker thread
 * (`sql-worker.ts`) and only falls back to calling it in the server's own thread when a worker cannot start.
 *
 * This file depends on `better-sqlite3` and Node only (a worker loads it without the server's path aliases), so
 * its requests carry values the provider already prepared: statement text with its parameters bound.
 */
import { existsSync } from 'fs';
import Database from 'better-sqlite3';
import { readAccessFacts, readRelationRows } from './sql-relations';

/** A statement the provider prepared: text and the named values it uses. */
export interface EngineStatement {
    text: string;
    params: Record<string, unknown>;
}

/** What a request needs about the database. */
export interface EngineTarget {
    filename: string;
    /** The source only reads: the connection is opened read-only (when the file exists) and `query_only` is on. */
    readOnly: boolean;
}

/** A query result set as the engine builds it (the provider adds nothing to it). */
export interface EngineSet {
    columns: string[];
    columnTypes: (string | null)[];
    rows: unknown[][];
    rowCount: number;
    truncated: boolean;
    affectedRows?: number;
    statement?: string;
    executionTime: number;
}

export type EngineRequest =
    | { op: 'execute'; target: EngineTarget; statement: EngineStatement; limit: number }
    | { op: 'batch'; target: EngineTarget; statements: EngineStatement[]; limit: number }
    | { op: 'schema'; target: EngineTarget }
    | { op: 'describe'; target: EngineTarget; name: string }
    | { op: 'browse'; target: EngineTarget; name: string; fields?: string[]; page: number; size: number; sort?: { field: string; descending?: boolean } }
    | { op: 'count'; target: EngineTarget; name: string }
    | { op: 'relations'; target: EngineTarget }
    | { op: 'access'; target: EngineTarget }
    | { op: 'explain'; target: EngineTarget; statement: EngineStatement }
    | { op: 'export'; target: EngineTarget; statement: EngineStatement; limit: number };

/** What the engine calls back while it runs. */
export interface EngineHooks {
    /** Hands over a chunk of an export and resolves when the receiver is ready for the next one. */
    emit(columns: string[], rows: unknown[][]): Promise<void>;
    /** True once the request was cancelled (an export then stops after its current chunk). */
    cancelled(): boolean;
}

/** Rows handed over per chunk of an export. */
export const EXPORT_CHUNK_ROWS = 500;

/** An object whose row count is read for `describe` is skipped when it holds more rows than this. */
const DESCRIBE_COUNT_LIMIT = 1_000_000;

/** Quotes an identifier for SQLite: double quotes, an embedded double quote doubled. Every name goes through it. */
export function quoteIdent(name: string): string {
    return `"${String(name).replace(/"/g, '""')}"`;
}

/** An error that carries the result sets of the statements that completed before it. */
function batchError(message: string, results: EngineSet[]): Error {
    return Object.assign(new Error(message), { results });
}

function open(target: EngineTarget, forceReadOnly: boolean): Database.Database {
    const readOnly = forceReadOnly || target.readOnly;
    // A missing file is created as before (an empty database); only an existing one is opened with the read-only flag
    const flag = readOnly && target.filename !== ':memory:' && existsSync(target.filename);
    const db = new Database(target.filename, flag ? { readonly: true } : undefined);
    if (readOnly) db.pragma('query_only = ON');
    return db;
}

/** Runs one request. Throws what the database throws; a failed batch throws an error with `results`. */
export async function handleRequest(request: EngineRequest, hooks: EngineHooks): Promise<unknown> {
    // Metadata, browse, count and explain never write: their connection is read-only whatever the source says
    const metadata = request.op === 'schema' || request.op === 'relations' || request.op === 'access' || request.op === 'describe' || request.op === 'browse' || request.op === 'count' || request.op === 'explain';
    const db = open(request.target, metadata);
    try {
        switch (request.op) {
            case 'execute':
                return runStatement(db, request.statement, request.limit);
            case 'batch':
                return runBatch(db, request.target.readOnly, request.statements, request.limit);
            case 'schema':
                return readSchema(db);
            case 'relations':
                return readRelationRows(db);
            case 'access':
                return readAccessFacts(db, request.target.filename);
            case 'describe':
                return describe(db, request.name);
            case 'browse':
                return browse(db, request);
            case 'count':
                return count(db, request.name);
            case 'explain':
                return explain(db, request.statement);
            case 'export':
                return await exportRows(db, request.statement, request.limit, hooks);
        }
    } finally {
        db.close();
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Statements

/** The declared type of a result column, lower case, or null when it is not a plain table column. */
function typeOf(type: string | null | undefined): string | null {
    return type ? type.toLowerCase() : null;
}

function bindingOf(statement: EngineStatement): [Record<string, unknown>] | [] {
    return Object.keys(statement.params).length > 0 ? [statement.params] : [];
}

/**
 * Runs one statement: a reader is read with an iterator up to `limit` rows, 0 meaning no limit (a table of millions of rows is never
 * loaded whole), raw, so two columns of one name keep both values. Integers arrive as BigInt, so values beyond
 * 2^53 survive. Anything else is run and reports the rows it changed.
 */
function runStatement(db: Database.Database, statement: EngineStatement, limit: number): EngineSet {
    const started = Date.now();
    const stmt = db.prepare(statement.text);
    const binding = bindingOf(statement);
    if (stmt.reader) {
        stmt.safeIntegers(true);
        stmt.raw(true);
        const columns = stmt.columns();
        const rows: unknown[][] = [];
        for (const row of stmt.iterate(...binding) as IterableIterator<unknown[]>) {
            rows.push(row);
            if (limit > 0 && rows.length >= limit) break;
        }
        return {
            columns: columns.map((c) => c.name),
            columnTypes: columns.map((c) => typeOf(c.type)),
            rows,
            rowCount: rows.length,
            truncated: false,
            executionTime: Date.now() - started,
        };
    }
    const info = stmt.run(...binding);
    return { columns: [], columnTypes: [], rows: [], rowCount: 0, truncated: false, affectedRows: Number(info.changes), executionTime: Date.now() - started };
}

/**
 * Runs the statements in order on this connection inside one transaction: rolled back at the end for a read-only
 * source, committed for a writable one unless a statement failed.
 */
function runBatch(db: Database.Database, readOnly: boolean, statements: EngineStatement[], limit: number): EngineSet[] {
    const results: EngineSet[] = [];
    db.exec('BEGIN');
    let failed: Error | undefined;
    try {
        for (let i = 0; i < statements.length; i++) {
            try {
                const set = runStatement(db, statements[i], limit);
                set.statement = statements[i].text;
                results.push(set);
            } catch (error) {
                failed = batchError(`Statement ${i + 1} failed: ${error instanceof Error ? error.message : String(error)}`, results);
                break;
            }
        }
    } finally {
        // ROLLBACK can fail when a statement already ended the transaction; the connection closes either way
        try {
            db.exec(readOnly || failed ? 'ROLLBACK' : 'COMMIT');
        } catch {
            /* the transaction is gone */
        }
    }
    if (failed) throw failed;
    return results;
}

async function exportRows(db: Database.Database, statement: EngineStatement, limit: number, hooks: EngineHooks): Promise<{ rows: number }> {
    const stmt = db.prepare(statement.text);
    if (!stmt.reader) throw new Error('Only a query that returns rows can be exported');
    stmt.safeIntegers(true);
    stmt.raw(true);
    const columns = stmt.columns().map((c) => c.name);
    let chunk: unknown[][] = [];
    let total = 0;
    for (const row of stmt.iterate(...bindingOf(statement)) as IterableIterator<unknown[]>) {
        chunk.push(row);
        total++;
        if (chunk.length >= EXPORT_CHUNK_ROWS) {
            await hooks.emit(columns, chunk);
            chunk = [];
            if (hooks.cancelled()) return { rows: total };
        }
        if (limit > 0 && total >= limit) break;
    }
    if (chunk.length > 0 && !hooks.cancelled()) await hooks.emit(columns, chunk);
    return { rows: total };
}

// ---------------------------------------------------------------------------------------------------------------
// Catalog

interface ColumnInfo {
    cid: number;
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
    hidden: number;
}

/** The catalog row of a table or view, or an error when the database has none of that name (a name is only ever bound). */
function findObject(db: Database.Database, name: string): { type: string; sql: string | null } {
    const found = db.prepare("SELECT type, sql FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')").get(name) as { type: string; sql: string | null } | undefined;
    if (!found) throw new Error(`Unknown object: ${name}`);
    return found;
}

function columnsOf(db: Database.Database, name: string): ColumnInfo[] {
    return db.prepare('SELECT cid, name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid').all(name) as ColumnInfo[];
}

function readSchema(db: Database.Database): { name: string; type: string; columns: { name: string; type: string; nullable: boolean; primaryKey: boolean }[] }[] {
    const objects = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all() as { name: string; type: string }[];
    return objects.map((o) => ({
        name: o.name,
        type: o.type,
        columns: columnsOf(db, o.name)
            .filter((c) => c.hidden !== 1)
            .map((c) => ({ name: c.name, type: c.type || 'TEXT', nullable: c.notnull === 0, primaryKey: c.pk > 0 })),
    }));
}

/** The marker a column's declaration adds to its type. */
function hiddenSuffix(hidden: number): string {
    return hidden === 1 ? ' (hidden)' : hidden === 2 ? ' (generated)' : hidden === 3 ? ' (generated, stored)' : '';
}

function describe(db: Database.Database, name: string) {
    const object = findObject(db, name);
    const columns = columnsOf(db, name);
    const foreignKeys = db.prepare('SELECT id, seq, "table", "from", "to" FROM pragma_foreign_key_list(?) ORDER BY id, seq').all(name) as {
        id: number;
        seq: number;
        table: string;
        from: string;
        to: string | null;
    }[];

    // A foreign key written without a target column points at the parent's primary key
    const parentKeys = new Map<string, string[]>();
    const parentKey = (table: string): string[] => {
        let key = parentKeys.get(table);
        if (!key) {
            key = (db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk').all(table) as { name: string }[]).map((c) => c.name);
            parentKeys.set(table, key);
        }
        return key;
    };
    const referencedField = (fk: { seq: number; table: string; to: string | null }) => fk.to ?? parentKey(fk.table)[fk.seq] ?? '';

    const groups = new Map<number, typeof foreignKeys>();
    for (const fk of foreignKeys) groups.set(fk.id, [...(groups.get(fk.id) ?? []), fk]);
    const references = [...groups.values()].map((group) => ({
        fields: group.map((fk) => fk.from),
        object: group[0].table,
        referencedFields: group.map(referencedField),
    }));

    const indexList = db.prepare('SELECT name, "unique", origin, partial FROM pragma_index_list(?) ORDER BY seq').all(name) as {
        name: string;
        unique: number;
        origin: string;
        partial: number;
    }[];
    const indexes = indexList.map((index) => ({
        name: index.name,
        fields: (db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name) as { name: string | null }[]).map((c) => c.name ?? '<expression>'),
        unique: index.unique === 1,
        primary: index.origin === 'pk',
        ...(index.partial === 1 ? { type: 'partial' } : {}),
    }));
    // A table keyed by an INTEGER PRIMARY KEY has no index for its key: list the key as the table's own
    const keyColumns = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    if (object.type === 'table' && keyColumns.length > 0 && !indexes.some((i) => i.primary)) {
        indexes.unshift({ name: 'PRIMARY KEY', fields: keyColumns, unique: true, primary: true });
    }

    const foreignColumns = new Map(foreignKeys.map((fk) => [fk.from, { object: fk.table, field: referencedField(fk) }]));
    const uniqueColumns = new Set(indexes.filter((i) => i.unique && !i.primary && i.fields.length === 1).map((i) => i.fields[0]));
    const fields = columns.map((c) => {
        const foreign = foreignColumns.get(c.name);
        const key = c.pk > 0 ? 'primary' : foreign ? 'foreign' : uniqueColumns.has(c.name) ? 'unique' : undefined;
        return {
            name: c.name,
            type: (c.type || '') + hiddenSuffix(c.hidden),
            nullable: c.notnull === 0 && c.pk === 0,
            ...(key ? { key: key as 'primary' | 'foreign' | 'unique' } : {}),
            ...(c.dflt_value !== null ? { default: c.dflt_value } : {}),
            ...(foreign && c.pk === 0 ? { references: foreign } : {}),
        };
    });

    const properties: { name: string; value: string }[] = [];
    if (object.type === 'table') {
        // SQLite cannot interrupt a count, so the work is bounded by rows: a table past the limit has no `rows`
        const counted = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${quoteIdent(name)} LIMIT ?)`).get(DESCRIBE_COUNT_LIMIT + 1) as { n: number };
        if (counted.n <= DESCRIBE_COUNT_LIMIT) properties.push({ name: 'rows', value: String(counted.n) });
        try {
            const stat = db.prepare('SELECT COUNT(*) AS pages, SUM(pgsize) AS size FROM dbstat WHERE name = ?').get(name) as { pages: number; size: number | null };
            if (stat.pages > 0) {
                properties.push({ name: 'pages', value: String(stat.pages) });
                properties.push({ name: 'size', value: `${stat.size ?? 0} bytes` });
            }
        } catch {
            // dbstat is not compiled into every SQLite build
        }
    }
    if (object.sql) properties.push({ name: object.type === 'view' ? 'definition' : 'sql', value: object.sql });

    return { fields, indexes, references, properties };
}

// ---------------------------------------------------------------------------------------------------------------
// Browse, count, explain

function count(db: Database.Database, name: string): { count: number; estimated: boolean } {
    findObject(db, name);
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(name)}`).get() as { n: number };
    return { count: Number(row.n), estimated: false };
}

function browse(db: Database.Database, request: Extract<EngineRequest, { op: 'browse' }>) {
    const started = Date.now();
    const { name } = request;
    const object = findObject(db, name);
    const columns = columnsOf(db, name);
    const names = new Set(columns.map((c) => c.name));
    for (const field of request.fields ?? []) {
        if (!names.has(field)) throw new Error(`Unknown column: ${field}`);
    }
    if (request.sort && !names.has(request.sort.field)) throw new Error(`Cannot sort by ${request.sort.field}: not a column of ${name}`);

    // The key that makes a page stable: the primary key, else the rowid (a table that has one), else the first column
    const key = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => quoteIdent(c.name));
    let tieBreak = key;
    if (tieBreak.length === 0 && object.type === 'table') {
        try {
            db.prepare(`SELECT rowid FROM ${quoteIdent(name)} LIMIT 0`);
            tieBreak = ['rowid'];
        } catch {
            // WITHOUT ROWID (its key is the primary key, handled above)
        }
    }
    const order: string[] = [];
    if (request.sort) order.push(`${quoteIdent(request.sort.field)} ${request.sort.descending ? 'DESC' : 'ASC'}`);
    for (const part of tieBreak) if (!request.sort || part !== quoteIdent(request.sort.field)) order.push(part);
    if (order.length === 0 && columns.length > 0) order.push(quoteIdent(columns[0].name));

    const select = request.fields && request.fields.length > 0 ? request.fields.map(quoteIdent).join(', ') : '*';
    const size = Math.max(1, Math.floor(request.size));
    const page = Math.max(1, Math.floor(request.page));
    const stmt = db.prepare(`SELECT ${select} FROM ${quoteIdent(name)}${order.length ? ` ORDER BY ${order.join(', ')}` : ''} LIMIT ? OFFSET ?`);
    stmt.safeIntegers(true);
    stmt.raw(true);
    const result = stmt.columns();
    const rows = stmt.all(size, (page - 1) * size) as unknown[][];
    const total = count(db, name).count;
    return {
        columns: result.map((c) => c.name),
        columnTypes: result.map((c) => typeOf(c.type)),
        rows,
        rowCount: rows.length,
        truncated: false,
        page,
        size,
        total,
        executionTime: Date.now() - started,
    };
}

interface PlanNode {
    label: string;
    detail?: string;
    children: PlanNode[];
}

/** The operations `EXPLAIN QUERY PLAN` names at the start of a detail, longest first. */
const PLAN_OPERATIONS = [
    'CORRELATED SCALAR SUBQUERY',
    'SCALAR SUBQUERY',
    'LEFT-MOST SUBQUERY',
    'MULTI-INDEX OR',
    'COMPOUND QUERY',
    'USE TEMP B-TREE',
    'LIST SUBQUERY',
    'RECURSIVE STEP',
    'BLOOM FILTER',
    'MATERIALIZE',
    'CO-ROUTINE',
    'UNION ALL',
    'INTERSECT',
    'EXCEPT',
    'SEARCH',
    'UNION',
    'SCAN',
    'MERGE',
    'SETUP',
    'RIGHT',
    'LEFT',
];

function planNode(detail: string): PlanNode {
    const upper = detail.toUpperCase();
    for (const operation of PLAN_OPERATIONS) {
        if (upper.startsWith(operation) && (upper.length === operation.length || /[^A-Z0-9_]/.test(upper[operation.length]))) {
            const rest = detail.slice(operation.length).trim();
            return { label: detail.slice(0, operation.length), ...(rest ? { detail: rest } : {}), children: [] };
        }
    }
    return { label: detail, children: [] };
}

function explain(db: Database.Database, statement: EngineStatement) {
    // Planning only: the statement itself never runs (and this connection cannot write)
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${statement.text}`).all(...bindingOf(statement)) as { id: number; parent: number; notused: number; detail: string }[];
    const root: PlanNode = { label: 'Query plan', children: [] };
    const nodes = new Map<number, PlanNode>();
    for (const row of rows) nodes.set(row.id, planNode(String(row.detail)));
    for (const row of rows) (nodes.get(row.parent) ?? root).children.push(nodes.get(row.id)!);
    return { format: 'tree' as const, plan: root, raw: rows };
}
