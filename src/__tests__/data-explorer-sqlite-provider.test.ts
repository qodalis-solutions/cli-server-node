/**
 * The SQLite data explorer provider against real database files (a temp directory): the workbench operations
 * (objects, describe, browse, count, explain, batches, export), awkward names, values JSON cannot carry, the row
 * cap pushed down, and the worker thread (abort, event loop, dispose). Then through the executor and the routes.
 * Spec: web-cli docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md.
 */
import { confirmedRun } from './helpers/dx-confirm';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import Database from 'better-sqlite3';
import {
    DataExplorerExecutionContext,
    DataExplorerLanguage,
    DataExplorerObject,
    DataExplorerOperationContext,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
} from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { quoteIdent } from '../../plugins/data-explorer-sql/sql-engine';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import * as sqlEntry from '../../plugins/data-explorer-sql/plugin';

const DE = '/api/qcli/data-explorer';
const AWKWARD = 'we"ird';
const BIG = 9007199254740993n;

let dir: string;
let file: string;
const providers: SqlDataExplorerProvider[] = [];
const servers: CliServerResult[] = [];

function options(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'lite', description: 'SQLite', language: DataExplorerLanguage.Sql, dialect: 'sqlite', defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true, ...extra };
}

function provider(filename = file): SqlDataExplorerProvider {
    const created = new SqlDataExplorerProvider({ type: 'sqlite', filename });
    providers.push(created);
    return created;
}

function ctx(query: string, extra: Partial<DataExplorerExecutionContext> & { readOnly?: boolean } = {}): DataExplorerExecutionContext {
    const { readOnly, ...rest } = extra;
    return { query, parameters: {}, options: options({ readOnly: readOnly ?? true }), maxRows: 1000, ...rest };
}

function op(extra: { readOnly?: boolean; maxRows?: number; signal?: AbortSignal } = {}): DataExplorerOperationContext {
    return { options: options({ readOnly: extra.readOnly ?? true }), maxRows: extra.maxRows ?? 1000, signal: extra.signal };
}

const object = (name: string, type = 'table'): DataExplorerObject => ({ name, label: name, type });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function seed(filename: string): void {
    const db = new Database(filename);
    db.exec(`
        CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT UNIQUE);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), total REAL DEFAULT 0, status TEXT);
        CREATE INDEX orders_status ON orders (status) WHERE status IS NOT NULL;
        CREATE TABLE "order items" (id INTEGER PRIMARY KEY, order_id INTEGER, sku TEXT);
        CREATE TABLE ${quoteIdent(AWKWARD)} (k TEXT, v TEXT);
        CREATE TABLE kv (k TEXT NOT NULL, v TEXT, PRIMARY KEY (k)) WITHOUT ROWID;
        CREATE TABLE files (id INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE nums (n INTEGER);
        CREATE TABLE plain (a TEXT, b INTEGER);
        CREATE TABLE big (id INTEGER PRIMARY KEY, label TEXT);
        CREATE VIEW big_orders AS SELECT id, total FROM orders WHERE total > 10;
        INSERT INTO customers (name, email) VALUES ('ann', 'ann@x.io'), ('bob', 'bob@x.io'), ('cyd', NULL);
        INSERT INTO orders (customer_id, total, status) VALUES (1, 5, 'open'), (1, 20, 'paid'), (2, 30, NULL);
        INSERT INTO "order items" (order_id, sku) VALUES (1, 'a-1'), (1, 'b-2');
        INSERT INTO ${quoteIdent(AWKWARD)} VALUES ('x', 'y');
        INSERT INTO kv VALUES ('b', '2'), ('a', '1');
        INSERT INTO files VALUES (1, x'00ff10');
        INSERT INTO plain VALUES ('z', 1), ('y', 2);
        WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5000) INSERT INTO big SELECT n, 'row ' || n FROM c;
    `);
    db.prepare('INSERT INTO nums VALUES (?)').run(BIG);
    db.close();
}

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-sqlite-provider-'));
    file = path.join(dir, 'data.db');
    seed(file);
});

afterAll(async () => {
    // The worker threads end here: no test leaves one behind
    for (const p of providers) p.dispose();
    for (const s of servers) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('capabilities and schema', () => {
    it('declares browse by page with sort, parameters and request cancel', () => {
        expect(provider().capabilities).toEqual({ browse: 'page', browseSort: true, cancel: 'request', parameters: true });
    });

    it('lists tables and views in lower case, without SQLite internals, with columns and primary keys', async () => {
        const schema = await provider().getSchemaAsync(options());
        const names = schema.tables.map((t) => t.name);
        expect(names).toEqual(expect.arrayContaining(['customers', 'orders', 'order items', AWKWARD, 'kv', 'big_orders']));
        expect(names.some((n) => n.startsWith('sqlite_'))).toBe(false);
        expect(schema.tables.find((t) => t.name === 'big_orders')!.type).toBe('view');
        expect(schema.tables.find((t) => t.name === 'customers')!.type).toBe('table');
        const orders = schema.tables.find((t) => t.name === 'orders')!;
        expect(orders.columns).toEqual([
            { name: 'id', type: 'INTEGER', nullable: true, primaryKey: true },
            { name: 'customer_id', type: 'INTEGER', nullable: false, primaryKey: false },
            { name: 'total', type: 'REAL', nullable: true, primaryKey: false },
            { name: 'status', type: 'TEXT', nullable: true, primaryKey: false },
        ]);
    });
});

describe('describe', () => {
    it('reads fields, keys, references, indexes and properties', async () => {
        const details = await provider().describeObjectAsync!(object('orders'), op());
        expect(details.fields).toEqual([
            { name: 'id', type: 'INTEGER', nullable: false, key: 'primary' },
            { name: 'customer_id', type: 'INTEGER', nullable: false, key: 'foreign', references: { object: 'customers', field: 'id' } },
            { name: 'total', type: 'REAL', nullable: true, default: '0' },
            { name: 'status', type: 'TEXT', nullable: true },
        ]);
        expect(details.references).toEqual([{ fields: ['customer_id'], object: 'customers', referencedFields: ['id'] }]);
        expect(details.indexes).toContainEqual({ name: 'orders_status', fields: ['status'], unique: false, primary: false, type: 'partial' });
        // An INTEGER PRIMARY KEY has no index of its own: listed as the table's key
        expect(details.indexes).toContainEqual({ name: 'PRIMARY KEY', fields: ['id'], unique: true, primary: true });
        expect(details.properties).toContainEqual({ name: 'rows', value: '3' });
        expect(details.properties.find((p) => p.name === 'sql')!.value).toMatch(/^CREATE TABLE orders/);
    });

    it('lists a unique index and a primary key index', async () => {
        const customers = await provider().describeObjectAsync!(object('customers'), op());
        expect(customers.fields.find((f) => f.name === 'email')).toMatchObject({ key: 'unique', nullable: true });
        expect(customers.indexes.some((i) => i.unique && !i.primary && i.fields[0] === 'email')).toBe(true);
        const kv = await provider().describeObjectAsync!(object('kv'), op());
        expect(kv.indexes).toContainEqual(expect.objectContaining({ fields: ['k'], primary: true, unique: true }));
        expect(kv.fields[0]).toMatchObject({ name: 'k', key: 'primary', nullable: false });
    });

    it('describes names that are not plain identifiers, a view, and refuses an unknown object', async () => {
        const p = provider();
        expect((await p.describeObjectAsync!(object('order items'), op())).fields.map((f) => f.name)).toEqual(['id', 'order_id', 'sku']);
        expect((await p.describeObjectAsync!(object(AWKWARD), op())).fields.map((f) => f.name)).toEqual(['k', 'v']);
        const view = await p.describeObjectAsync!(object('big_orders', 'view'), op());
        expect(view.fields.map((f) => f.name)).toEqual(['id', 'total']);
        expect(view.properties.find((x) => x.name === 'definition')!.value).toMatch(/^CREATE VIEW big_orders/);
        expect(view.properties.some((x) => x.name === 'rows')).toBe(false);
        for (const name of ['nope', 'x"; DROP TABLE customers; --', "customers' OR '1'='1", 'sqlite_master;']) {
            await expect(p.describeObjectAsync!(object(name), op()), name).rejects.toThrow(/Unknown object/);
        }
        expect((await p.executeAsync(ctx('SELECT COUNT(*) AS n FROM customers'))).rows).toEqual([[3n]]);
    });
});

describe('browse and count', () => {
    it('pages with a total, column types and arrays', async () => {
        const p = provider();
        const first = await p.browseObjectAsync!(object('big'), { object: 'big', page: 1, size: 10 }, undefined, op());
        expect(first.columns).toEqual(['id', 'label']);
        expect(first.columnTypes).toEqual(['integer', 'text']);
        expect(first.rowCount).toBe(10);
        expect(first.page).toBe(1);
        expect(first.size).toBe(10);
        expect(first.total).toBe(5000);
        expect(first.rows[0]).toEqual([1n, 'row 1']);
        const third = await p.browseObjectAsync!(object('big'), { object: 'big', page: 3, size: 10 }, undefined, op());
        expect((third.rows as unknown[][])[0][0]).toBe(21n);
    });

    it('sorts by a field, ascending or descending, with a stable order', async () => {
        const p = provider();
        const desc = await p.browseObjectAsync!(object('orders'), { object: 'orders', size: 10, sort: { field: 'total', descending: true } }, undefined, op());
        expect((desc.rows as unknown[][]).map((r) => r[2])).toEqual([30, 20, 5]);
        const asc = await p.browseObjectAsync!(object('customers'), { object: 'customers', sort: { field: 'name' } }, ['name', 'id'], op());
        expect(asc.columns).toEqual(['name', 'id']);
        expect((asc.rows as unknown[][]).map((r) => r[0])).toEqual(['ann', 'bob', 'cyd']);
    });

    it('refuses a sort field or a field that is not a column, however it is spelled', async () => {
        const p = provider();
        for (const field of ['nope', 'name; DROP TABLE customers', 'name"', 'rowid', '1']) {
            await expect(p.browseObjectAsync!(object('customers'), { object: 'customers', sort: { field } }, undefined, op()), field).rejects.toThrow(/not a column/);
        }
        await expect(p.browseObjectAsync!(object('customers'), { object: 'customers' }, ['name, (SELECT 1)'], op())).rejects.toThrow(/Unknown column/);
        expect((await p.executeAsync(ctx('SELECT COUNT(*) AS n FROM customers'))).rows).toEqual([[3n]]);
    });

    it('quotes awkward names in browse and count, and reads a WITHOUT ROWID table and a view', async () => {
        const p = provider();
        const spaced = await p.browseObjectAsync!(object('order items'), { object: 'order items' }, undefined, op());
        expect(spaced.rows).toEqual([[1n, 1n, 'a-1'], [2n, 1n, 'b-2']]);
        const quoted = await p.browseObjectAsync!(object(AWKWARD), { object: AWKWARD }, undefined, op());
        expect(quoted.rows).toEqual([['x', 'y']]);
        const kv = await p.browseObjectAsync!(object('kv'), { object: 'kv' }, undefined, op());
        expect((kv.rows as unknown[][]).map((r) => r[0])).toEqual(['a', 'b']);
        const plain = await p.browseObjectAsync!(object('plain'), { object: 'plain', sort: { field: 'b', descending: true } }, undefined, op());
        expect((plain.rows as unknown[][]).map((r) => r[1])).toEqual([2n, 1n]);
        const view = await p.browseObjectAsync!(object('big_orders', 'view'), { object: 'big_orders' }, undefined, op());
        expect(view.total).toBe(2);
        expect(await p.countObjectAsync!(object('order items'), op())).toEqual({ count: 2, estimated: false });
        expect(await p.countObjectAsync!(object(AWKWARD), op())).toEqual({ count: 1, estimated: false });
        expect(await p.countObjectAsync!(object('big'), op())).toEqual({ count: 5000, estimated: false });
        await expect(p.countObjectAsync!(object('x"; DROP TABLE customers; --'), op())).rejects.toThrow(/Unknown object/);
        await expect(p.browseObjectAsync!(object('nope'), { object: 'nope' }, undefined, op())).rejects.toThrow(/Unknown object/);
    });
});

describe('execute', () => {
    it('keeps both columns of one name and both values', async () => {
        const res = await provider().executeAsync(ctx('SELECT c.id, o.id FROM customers c JOIN orders o ON o.customer_id = c.id ORDER BY o.id'));
        expect(res.success).toBe(true);
        expect(res.columns).toEqual(['id', 'id']);
        expect(res.rows).toEqual([[1n, 1n], [1n, 2n], [2n, 3n]]);
    });

    it('answers the columns of an empty result and the declared types', async () => {
        const res = await provider().executeAsync(ctx('SELECT id, name, 1 + 1 AS two FROM customers WHERE 0'));
        expect(res.columns).toEqual(['id', 'name', 'two']);
        expect(res.columnTypes).toEqual(['integer', 'text', null]);
        expect(res.rows).toEqual([]);
    });

    it('returns an integer beyond 2^53 as a BigInt, and a string through the executor', async () => {
        const p = provider();
        const res = await p.executeAsync(ctx('SELECT n FROM nums'));
        expect(res.rows).toEqual([[BIG]]);
        const registry = new DataExplorerRegistry();
        registry.register(p, options());
        const viaExecutor = await new DataExplorerExecutor(registry).executeAsync({ source: 'lite', query: 'SELECT n, 5 AS five FROM nums' });
        expect(viaExecutor.rows).toEqual([['9007199254740993', 5]]);
        expect(viaExecutor.columnTypes).toEqual(['integer', null].map((t, i) => (i === 0 ? 'integer' : 'number')));
    });

    it('returns a blob as bytes, and as {$binary,size} through the executor', async () => {
        const p = provider();
        const res = await p.executeAsync(ctx('SELECT data FROM files'));
        const cell = (res.rows as unknown[][])[0][0];
        expect(Buffer.isBuffer(cell)).toBe(true);
        expect([...(cell as Buffer)]).toEqual([0, 255, 16]);
        const registry = new DataExplorerRegistry();
        registry.register(p, options());
        const viaExecutor = await new DataExplorerExecutor(registry).executeAsync({ source: 'lite', query: 'SELECT data FROM files' });
        expect(viaExecutor.rows).toEqual([[{ $binary: 'AP8Q', size: 3 }]]);
    });

    it('stops reading at maxRows + 1 (the rest is never read)', async () => {
        const p = provider();
        const table = await p.executeAsync(ctx('SELECT id FROM big', { maxRows: 10 }));
        expect(table.rows).toHaveLength(11);
        // A query that never ends if it were read whole: only an iterator that stops can answer
        const endless = await p.executeAsync(ctx('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 1000000000000) SELECT n FROM c', { maxRows: 10 }));
        expect(endless.rows).toHaveLength(11);
        // Without a limit the whole table comes back
        expect((await p.executeAsync({ ...ctx('SELECT id FROM big'), maxRows: undefined })).rows).toHaveLength(5000);
    });

    it('answers a write with affectedRows and no rows; a read-only source refuses it', async () => {
        const writable = path.join(dir, 'writable.db');
        fs.copyFileSync(file, writable);
        const p = provider(writable);
        const update = await p.executeAsync(ctx("UPDATE orders SET status = 'x' WHERE total > 10", { readOnly: false }));
        expect(update).toMatchObject({ success: true, columns: [], rows: [], rowCount: 0, affectedRows: 2 });
        const ddl = await p.executeAsync(ctx('CREATE TABLE made (a)', { readOnly: false }));
        expect(ddl).toMatchObject({ success: true, affectedRows: 0, rows: [] });
        const refused = await p.executeAsync(ctx("UPDATE orders SET status = 'y'", { readOnly: true }));
        expect(refused.success).toBe(false);
        expect(refused.error).toMatch(/readonly|read-only|query_only/i);
        const check = new Database(writable, { readonly: true });
        expect(check.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'x'").get()).toEqual({ n: 2 });
        check.close();
    });

    it('binds named parameters, expands arrays, and reports a missing one', async () => {
        const p = provider();
        const res = await p.executeAsync(ctx('SELECT name FROM customers WHERE id IN (@ids) AND name != :skip ORDER BY id', { parameters: { ids: [1, 2, 3], skip: 'bob' } }));
        expect(res.rows).toEqual([['ann'], ['cyd']]);
        const attack = await p.executeAsync(ctx('SELECT COUNT(*) AS n FROM customers WHERE name = @n', { parameters: { n: "'; DROP TABLE customers; --" } }));
        expect(attack.rows).toEqual([[0n]]);
        const missing = await p.executeAsync(ctx('SELECT @a, @b', { parameters: { a: 1 } }));
        expect(missing).toMatchObject({ success: false, errorCode: 'missing_parameter' });
    });

    it('answers a SQL error in the result', async () => {
        const res = await provider().executeAsync(ctx('SELECT * FROM nope'));
        expect(res).toMatchObject({ success: false, columns: null, rows: [] });
        expect(res.error).toMatch(/no such table/);
    });
});

describe('batches', () => {
    it('runs three statements on a read-only source in one transaction and returns three sets', async () => {
        const sets = await provider().executeBatchAsync!(ctx('script'), ['SELECT COUNT(*) AS n FROM customers', 'SELECT name FROM customers ORDER BY id', 'SELECT 1 + 1 AS two']);
        expect(sets).toHaveLength(3);
        expect(sets.map((s) => s.statement)).toEqual(['SELECT COUNT(*) AS n FROM customers', 'SELECT name FROM customers ORDER BY id', 'SELECT 1 + 1 AS two']);
        expect(sets[0].rows).toEqual([[3n]]);
        expect(sets[1]).toMatchObject({ columns: ['name'], rowCount: 3 });
        expect(sets[2].rows).toEqual([[2n]]);
        expect(typeof sets[0].executionTime).toBe('number');
        // One transaction: a statement that begins another one fails and says which
        await expect(provider().executeBatchAsync!(ctx('script'), ['SELECT 1', 'BEGIN', 'SELECT 3'])).rejects.toThrow(/Statement 2 failed.*within a transaction/);
    });

    it('applies the row cap to every set and binds a parameter only to the statements that use it', async () => {
        const sets = await provider().executeBatchAsync!(ctx('script', { maxRows: 2, parameters: { lo: 4990 } }), ['SELECT id FROM big WHERE id > @lo', 'SELECT id FROM big']);
        expect(sets.map((s) => s.rows.length)).toEqual([3, 3]);
    });

    it('returns the sets that completed with the error of a failing statement, and rolls a writable source back', async () => {
        const writable = path.join(dir, 'batch-fail.db');
        fs.copyFileSync(file, writable);
        const p = provider(writable);
        const error = await p
            .executeBatchAsync!(ctx('script', { readOnly: false }), ["INSERT INTO customers (name) VALUES ('new')", 'SELECT * FROM nope', "INSERT INTO customers (name) VALUES ('never')"])
            .then(() => undefined, (e: Error & { results?: any[] }) => e);
        expect(error).toBeDefined();
        expect(error!.message).toMatch(/^Statement 2 failed: .*no such table/);
        expect(error!.results).toHaveLength(1);
        expect(error!.results![0]).toMatchObject({ affectedRows: 1, rows: [] });
        const check = new Database(writable, { readonly: true });
        expect(check.prepare('SELECT COUNT(*) AS n FROM customers').get()).toEqual({ n: 3 });
        check.close();
    });

    it('commits the writes of a writable source, and rolls back a read-only one that is somehow written', async () => {
        const writable = path.join(dir, 'batch-ok.db');
        fs.copyFileSync(file, writable);
        const p = provider(writable);
        const sets = await p.executeBatchAsync!(ctx('script', { readOnly: false }), ["INSERT INTO customers (name) VALUES ('d')", "INSERT INTO customers (name) VALUES ('e')", 'SELECT COUNT(*) FROM customers']);
        expect(sets.map((s) => s.affectedRows)).toEqual([1, 1, undefined]);
        expect(sets[2].rows).toEqual([[5n]]);
        const check = new Database(writable, { readonly: true });
        expect(check.prepare('SELECT COUNT(*) AS n FROM customers').get()).toEqual({ n: 5 });
        check.close();
        await expect(p.executeBatchAsync!(ctx('script', { readOnly: true }), ["INSERT INTO customers (name) VALUES ('f')"])).rejects.toThrow(/Statement 1 failed/);
    });
});

describe('explain', () => {
    it('answers a tree from EXPLAIN QUERY PLAN under a root labelled Query plan', async () => {
        const plan = await provider().explainAsync!(ctx('SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.total > 1 ORDER BY c.name'));
        expect(plan.format).toBe('tree');
        expect(plan.plan!.label).toBe('Query plan');
        const labels: string[] = [];
        const walk = (n: { label: string; children: any[] }) => (labels.push(n.label), n.children.forEach(walk));
        walk(plan.plan as any);
        expect(labels).toContain('SCAN');
        expect(labels).toContain('SEARCH');
        expect(labels).toContain('USE TEMP B-TREE');
        const scan = plan.plan!.children.find((c) => c.label === 'SCAN')!;
        expect(scan.detail).toMatch(/^(o|orders|c|customers)\b/);
        expect(Array.isArray(plan.raw)).toBe(true);
        expect((plan.raw as any[])[0]).toEqual(expect.objectContaining({ id: expect.any(Number), parent: expect.any(Number), detail: expect.any(String) }));
    });

    it('nests a subquery under its parent and binds the parameters', async () => {
        const plan = await provider().explainAsync!(ctx('SELECT * FROM customers WHERE id IN (SELECT customer_id FROM orders WHERE total > @t)', { parameters: { t: 3 } }));
        const list = plan.plan!.children.find((c) => c.label === 'LIST SUBQUERY');
        expect(list).toBeDefined();
        expect(list!.children.length).toBeGreaterThan(0);
        expect(plan.plan!.children[0].children).toBeDefined();
    });

    it('never runs the statement: a write on a writable source leaves the data as it was', async () => {
        const writable = path.join(dir, 'explain.db');
        fs.copyFileSync(file, writable);
        const p = provider(writable);
        const plan = await p.explainAsync!(ctx('DELETE FROM customers', { readOnly: false }));
        expect(plan.plan!.children.length).toBeGreaterThan(0);
        await p.explainAsync!(ctx("INSERT INTO customers (name) VALUES ('ghost')", { readOnly: false }));
        await p.explainAsync!(ctx('DROP TABLE orders', { readOnly: false }));
        const check = new Database(writable, { readonly: true });
        expect(check.prepare('SELECT COUNT(*) AS n FROM customers').get()).toEqual({ n: 3 });
        expect(check.prepare('SELECT COUNT(*) AS n FROM orders').get()).toEqual({ n: 3 });
        check.close();
    });
});

describe('export', () => {
    it('hands over chunks of 500 rows with the columns, one at a time', async () => {
        const chunks: { columns: string[] | null; rows: number; first: unknown }[] = [];
        let busy = false;
        let overlapped = false;
        await provider().exportRowsAsync!(ctx('SELECT id, label FROM big ORDER BY id', { maxRows: 10_000 }), async (columns, rows) => {
            if (busy) overlapped = true;
            busy = true;
            chunks.push({ columns, rows: rows.length, first: (rows as unknown[][])[0][0] });
            await sleep(5);
            busy = false;
        });
        expect(chunks.map((c) => c.rows)).toEqual([500, 500, 500, 500, 500, 500, 500, 500, 500, 500]);
        expect(chunks[0].columns).toEqual(['id', 'label']);
        expect(chunks.map((c) => c.first)).toEqual([1n, 501n, 1001n, 1501n, 2001n, 2501n, 3001n, 3501n, 4001n, 4501n]);
        expect(overlapped).toBe(false);
    });

    it('reads one row past the limit and keeps duplicate column names', async () => {
        let total = 0;
        let columns: string[] | null = null;
        await provider().exportRowsAsync!(ctx('SELECT a.id, b.id FROM big a JOIN big b ON a.id = b.id', { maxRows: 1200 }), async (cols, rows) => {
            columns = cols;
            total += rows.length;
        });
        expect(total).toBe(1201);
        expect(columns).toEqual(['id', 'id']);
    });

    it('stops when the signal aborts and leaves the provider usable', async () => {
        const p = provider();
        const controller = new AbortController();
        let calls = 0;
        await expect(
            p.exportRowsAsync!(ctx('SELECT id FROM big', { signal: controller.signal, maxRows: 10_000 }), async () => {
                calls++;
                controller.abort();
            }),
        ).rejects.toBeDefined();
        await sleep(50);
        expect(calls).toBe(1);
        expect((await p.executeAsync(ctx('SELECT 1 AS one'))).rows).toEqual([[1n]]);
    });

    it('fails when the receiver fails', async () => {
        const p = provider();
        await expect(p.exportRowsAsync!(ctx('SELECT id FROM big'), async () => { throw new Error('disk full'); })).rejects.toThrow('disk full');
        expect((await p.executeAsync(ctx('SELECT 1 AS one'))).success).toBe(true);
    });
});

describe('the worker thread', () => {
    const forever = 'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 100000000000) SELECT MAX(n) FROM c';

    it('rejects an aborted long statement promptly, keeps the event loop free, and serves the next request on a fresh worker', async () => {
        const p = provider();
        const runner = (p as unknown as { runner: { hasWorker: boolean } }).runner;
        expect((await p.executeAsync(ctx('SELECT 1'))).success).toBe(true);
        expect(runner.hasWorker).toBe(true);

        const controller = new AbortController();
        let ticks = 0;
        const timer = setInterval(() => ticks++, 10);
        const started = Date.now();
        const running = p.executeAsync(ctx(forever, { signal: controller.signal })).then(() => 'done', (e) => (e as Error).name);
        await sleep(300);
        const tickedWhileRunning = ticks;
        controller.abort();
        const outcome = await running;
        const rejectedAfter = Date.now() - started - 300;
        clearInterval(timer);

        expect(outcome).toBe('AbortError');
        expect(rejectedAfter).toBeLessThan(5000); // prompt, not instant: the statement would run for ever
        // The loop kept ticking while the statement ran (a blocked loop would have ticked about once)
        expect(tickedWhileRunning).toBeGreaterThan(3);
        expect(runner.hasWorker).toBe(false);

        const next = await p.executeAsync(ctx('SELECT 2 AS two'));
        expect(next.rows).toEqual([[2n]]);
        expect(runner.hasWorker).toBe(true);
    });

    it('rejects a request aborted while it waits in the queue without touching the running one', async () => {
        const p = provider();
        const first = p.executeAsync(ctx('SELECT COUNT(*) FROM big a JOIN big b'));
        const controller = new AbortController();
        const second = p.executeAsync(ctx('SELECT 2', { signal: controller.signal })).then(() => 'done', (e) => (e as Error).name);
        controller.abort();
        expect(await second).toBe('AbortError');
        expect((await first).success).toBe(true);
    });

    it('answers requests in order, one worker for all of them', async () => {
        const p = provider();
        const answers = await Promise.all([1, 2, 3, 4, 5].map((n) => p.executeAsync(ctx(`SELECT ${n} AS n`))));
        expect(answers.map((a) => (a.rows as unknown[][])[0][0])).toEqual([1n, 2n, 3n, 4n, 5n]);
    });

    it('ends the worker on dispose, rejects what is pending, and starts a new one for a later request', async () => {
        const p = provider();
        const runner = (p as unknown as { runner: { hasWorker: boolean } }).runner;
        await p.executeAsync(ctx('SELECT 1'));
        expect(runner.hasWorker).toBe(true);
        const pending = p.executeAsync(ctx(forever)).then((r) => r.error, (e) => (e as Error).message);
        await sleep(50);
        p.dispose();
        expect(await pending).toMatch(/closed/);
        expect(runner.hasWorker).toBe(false);
        expect((await p.executeAsync(ctx('SELECT 3 AS three'))).rows).toEqual([[3n]]);
        p.dispose();
        expect(runner.hasWorker).toBe(false);
    });

    it('does not abort a statement that finished before the signal', async () => {
        const p = provider();
        const controller = new AbortController();
        const res = await p.executeAsync(ctx('SELECT 1 AS one', { signal: controller.signal }));
        controller.abort();
        expect(res.success).toBe(true);
        expect((await p.executeAsync(ctx('SELECT 2 AS two'))).success).toBe(true);
    });
});

describe('through the executor', () => {
    function executor(readOnly = true) {
        const registry = new DataExplorerRegistry();
        registry.register(provider(), options({ readOnly }));
        return new DataExplorerExecutor(registry);
    }

    it('lists, describes, browses, counts and explains, with the object only ever one the source lists', async () => {
        const ex = executor();
        const objects = await ex.listObjects('lite', { q: 'order' });
        expect(objects).toMatchObject({ success: true });
        expect((objects as any).items.map((o: any) => o.name).sort()).toEqual(['big_orders', 'order items', 'orders']);
        const described = await ex.describeObject('lite', 'order items');
        expect(described).toMatchObject({ success: true, fields: expect.any(Array) });
        expect((described as any).sample.rowCount).toBe(2);
        const browsed = await ex.browseObject('lite', { object: 'big', page: 2, size: 5, sort: { field: 'id', descending: true } });
        expect(browsed).toMatchObject({ success: true, page: 2, size: 5, total: 5000, columns: ['id', 'label'] });
        expect((browsed as any).rows[0]).toEqual([4995, 'row 4995']);
        expect(await ex.countObject('lite', AWKWARD)).toMatchObject({ success: true, count: 1, estimated: false });
        expect(await ex.explain({ source: 'lite', query: 'SELECT * FROM big WHERE id = 3' })).toMatchObject({ success: true, format: 'tree' });
        expect(await ex.browseObject('lite', { object: 'x"; DROP TABLE customers; --' })).toMatchObject({ success: false, errorCode: 'unknown_object' });
        expect(await ex.browseObject('lite', { object: 'big', sort: { field: 'label"; --' } })).toMatchObject({ success: false });
    });

    it('runs two statements as two sets, and a failing second one answers the first', async () => {
        const ex = executor();
        const res = await ex.executeAsync({ source: 'lite', query: 'SELECT COUNT(*) AS n FROM customers; SELECT name FROM customers ORDER BY id' });
        expect(res.success).toBe(true);
        expect(res.results).toHaveLength(2);
        expect(res.results![0].rows).toEqual([[3]]);
        expect(res.results![1].rows).toEqual([['ann'], ['bob'], ['cyd']]);
        const failing = await ex.executeAsync({ source: 'lite', query: 'SELECT 1 AS a; SELECT * FROM nope' });
        expect(failing.success).toBe(false);
        expect(failing.error).toMatch(/Statement 2 failed/);
        // the set that completed, then the failing statement as a set of its own that carries the error
        expect(failing.results).toHaveLength(2);
        expect(failing.results![1].error).toMatch(/nope/);
    });

    it('answers a write with affectedRows and no changes row', async () => {
        const writable = path.join(dir, 'executor-write.db');
        fs.copyFileSync(file, writable);
        const registry = new DataExplorerRegistry();
        registry.register(provider(writable), options({ readOnly: false }));
        const res = await confirmedRun(new DataExplorerExecutor(registry), { source: 'lite', query: "UPDATE customers SET name = upper(name) WHERE id < 3" });
        expect(res).toMatchObject({ success: true, rows: [], rowCount: 0, affectedRows: 2 });
    });
});

describe('through the routes', () => {
    let cli: CliServerResult;
    let app: CliServerResult['app'];

    beforeAll(async () => {
        cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addDataExplorerProvider(provider(), options({ name: 'lite', exportPermissions: undefined }));
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();
        app = cli.app;
    });

    it('lists the sources with their capabilities', async () => {
        const res = await request(app).get(`${DE}/sources`).expect(200);
        expect(res.body[0]).toMatchObject({ name: 'lite', kind: 'relational', terms: { object: 'table', field: 'column' }, capabilities: { browse: 'page', browseSort: true, count: true, explain: true, cancel: 'request', multipleResults: true, parameters: true } });
    });

    it('serves objects, describe, browse with paging and sort, count and explain', async () => {
        const objects = (await request(app).get(`${DE}/objects?source=lite&q=order`).expect(200)).body;
        expect(objects.items.map((o: any) => o.name).sort()).toEqual(['big_orders', 'order items', 'orders']);
        const spaced = (await request(app).get(`${DE}/objects/describe?source=lite&object=${encodeURIComponent('order items')}`).expect(200)).body;
        expect(spaced.fields.map((f: any) => f.name)).toEqual(['id', 'order_id', 'sku']);
        expect(spaced.sample.rows).toHaveLength(2);
        const page = (await request(app).post(`${DE}/objects/browse`).send({ source: 'lite', object: 'big', page: 2, size: 3, sort: { field: 'id', descending: true } }).expect(200)).body;
        expect(page).toMatchObject({ success: true, columns: ['id', 'label'], page: 2, size: 3, total: 5000 });
        expect(page.rows).toEqual([[4997, 'row 4997'], [4996, 'row 4996'], [4995, 'row 4995']]);
        const awkward = (await request(app).post(`${DE}/objects/browse`).send({ source: 'lite', object: AWKWARD }).expect(200)).body;
        expect(awkward.rows).toEqual([['x', 'y']]);
        expect((await request(app).post(`${DE}/objects/count`).send({ source: 'lite', object: 'order items' }).expect(200)).body).toEqual({ source: 'lite', object: 'order items', count: 2, estimated: false });
        expect((await request(app).post(`${DE}/objects/browse`).send({ source: 'lite', object: 'x"; DROP TABLE customers; --' })).status).toBe(404);
        const explained = (await request(app).post(`${DE}/explain`).send({ source: 'lite', query: 'SELECT * FROM big WHERE id = 3' }).expect(200)).body;
        expect(explained).toMatchObject({ source: 'lite', format: 'tree', plan: { label: 'Query plan' } });
        expect(explained.plan.children[0].label).toBe('SEARCH');
    });

    it('executes two statements', async () => {
        const res = (await request(app).post(`${DE}/execute`).send({ source: 'lite', query: 'SELECT 1 AS a; SELECT 2 AS b, 3 AS c' }).expect(200)).body;
        expect(res.success).toBe(true);
        expect(res.results).toHaveLength(2);
        expect(res.results[1]).toMatchObject({ columns: ['b', 'c'], rows: [[2, 3]], rowCount: 1 });
        expect(res.messages).toEqual(['1 rows', '1 rows']);
    });

    it('exports a join with two columns of one name as CSV', async () => {
        const res = await request(app)
            .post(`${DE}/export`)
            .send({ source: 'lite', query: 'SELECT c.id, o.id FROM customers c JOIN orders o ON o.customer_id = c.id ORDER BY o.id', format: 'csv' })
            .buffer(true)
            .parse((r, done) => {
                const parts: Buffer[] = [];
                r.on('data', (c: Buffer) => parts.push(c));
                r.on('end', () => done(null, Buffer.concat(parts)));
            })
            .expect(200);
        const lines = (res.body as Buffer).toString('utf8').replace(/^﻿/, '').split('\r\n');
        expect(lines.slice(0, 4)).toEqual(['id,id', '1,1', '1,2', '2,3']);
    });
});

describe('when no worker can start', () => {
    it('serves every operation in the server thread with the same answers', async () => {
        const p = provider();
        (p as unknown as { runner: { inProcess: boolean } }).runner.inProcess = true;
        expect((await p.executeAsync(ctx('SELECT c.id, o.id FROM customers c JOIN orders o ON o.customer_id = c.id ORDER BY o.id'))).rows).toEqual([[1n, 1n], [1n, 2n], [2n, 3n]]);
        expect((await p.executeAsync(ctx('SELECT n FROM nums'))).rows).toEqual([[BIG]]);
        expect((await p.executeAsync(ctx('SELECT id FROM big', { maxRows: 10 }))).rows).toHaveLength(11);
        expect((await p.executeBatchAsync!(ctx('script'), ['SELECT 1', 'SELECT 2'])).map((x) => x.rowCount)).toEqual([1, 1]);
        expect((await p.browseObjectAsync!(object('order items'), { object: 'order items' }, undefined, op())).rows).toHaveLength(2);
        expect((await p.describeObjectAsync!(object('orders'), op())).references).toHaveLength(1);
        expect(await p.countObjectAsync!(object('big'), op())).toEqual({ count: 5000, estimated: false });
        expect((await p.explainAsync!(ctx('SELECT * FROM big'))).plan!.label).toBe('Query plan');
        let total = 0;
        await p.exportRowsAsync!(ctx('SELECT id FROM big', { maxRows: 10_000 }), async (_c, rows) => void (total += rows.length));
        expect(total).toBe(5000);
        expect((p as unknown as { runner: { hasWorker: boolean } }).runner.hasWorker).toBe(false);
    });

    it('falls back by itself when the worker file cannot be loaded', async () => {
        const p = provider();
        const runner = (p as unknown as { runner: { createWorker(): unknown; inProcess: boolean } }).runner;
        runner.createWorker = () => {
            throw new Error('no worker here');
        };
        expect((await p.executeAsync(ctx('SELECT 7 AS seven'))).rows).toEqual([[7n]]);
        expect(runner.inProcess).toBe(true);
    });
});

describe('the plugin entry', () => {
    function context(settings: Record<string, unknown>) {
        const warn = vi.fn();
        const added: unknown[][] = [];
        const shutdown: (() => unknown)[] = [];
        return {
            warn,
            added,
            shutdown,
            context: {
                dataDir: dir,
                logger: { warn, debug() {}, info() {}, error() {} },
                restart: { onShutdown: (_name: string, fn: () => unknown) => shutdown.push(fn) },
                builder: { addDataExplorerProvider: (...args: unknown[]) => added.push(args) },
                settings: async () => ({ value: (_scope: string, key: string) => settings[key] }),
                needsConfiguration: () => 'needs',
            } as any,
        };
    }

    it.each([
        ['postgres', '@qodalis/cli-server-plugin-data-explorer-postgres'],
        ['mysql', '@qodalis/cli-server-plugin-data-explorer-mysql'],
    ])('skips a %s source with one warning that names the right plugin', async (type, pkg) => {
        const { context: c, warn, added } = context({ name: 'old', type, connectionString: 'postgres://u:p@h/db' });
        await expect(sqlEntry.createPlugin(c)).resolves.toBeUndefined();
        expect(added).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain(pkg);
        expect(warn.mock.calls[0][0]).toContain("'old'");
        expect(warn.mock.calls[0][0]).not.toContain('postgres://');
        expect(sqlEntry.legacySettings.find((x) => x.key === 'type')!.validation!.options).toEqual(['sqlite']);
    });

    it('adds a sqlite source and ends its worker at shutdown', async () => {
        const { context: c, warn, added, shutdown } = context({ name: 'mine', type: 'sqlite', filename: file, readOnly: true });
        await sqlEntry.createPlugin(c);
        expect(warn).not.toHaveBeenCalled();
        expect(added).toHaveLength(1);
        const registered = added[0][0] as SqlDataExplorerProvider;
        expect(added[0][1]).toMatchObject({ name: 'mine', dialect: 'sqlite', readOnly: true });
        providers.push(registered);
        await registered.executeAsync(ctx('SELECT 1'));
        const runner = (registered as unknown as { runner: { hasWorker: boolean } }).runner;
        expect(runner.hasWorker).toBe(true);
        expect(shutdown).toHaveLength(1);
        shutdown[0]();
        expect(runner.hasWorker).toBe(false);
    });
});
