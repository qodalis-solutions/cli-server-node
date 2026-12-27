/**
 * The data explorer against a real MySQL, through the routes. Runs only when `DX_IT_MYSQL` holds a connection URI
 * (for example `mysql://root:<password>@127.0.0.1:13307/shop`); needs the sample tables `customers` (a bigint `big` above 2^53,
 * a decimal `balance`), `orders` (a JSON `meta`, a foreign key to customers, an index on `status`) and `order items`
 * (a blob `payload`). Everything it creates is named `it_...` and is dropped at the end.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import mysql from 'mysql2/promise';
import { DataExplorerLanguage } from '@qodalis/cli-server-abstractions';
import { MysqlDataExplorerProvider } from '../../../plugins/data-explorer-mysql/mysql-data-explorer-provider';
import { startRealServer, startServerWith, RealServer, firstSet, rid, sleep, textOf, confirmingRun } from './dx-real-helpers';

const URL_ = process.env.DX_IT_MYSQL;
vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

describe.skipIf(!URL_)('data explorer against a real MySQL', () => {
    let s: RealServer;
    let admin: mysql.Connection;

    /** Runs SQL on the database directly (setup, read-back and inspection; never through the explorer). */
    const sql = async (text: string, values: unknown[] = []): Promise<any[]> => (await admin.query(text, values))[0] as any[];
    const count = async (table: string, where = '1=1'): Promise<number> => Number((await sql(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))[0].n);

    beforeAll(async () => {
        admin = await mysql.createConnection({ uri: URL_! });
        await sql('DROP TABLE IF EXISTS it_items, it_big, it_created');
        await sql('CREATE TABLE it_items (id INT AUTO_INCREMENT PRIMARY KEY, label VARCHAR(40), qty INT) ENGINE=InnoDB');
        await sql("INSERT INTO it_items (label, qty) VALUES ('row 1', 1), ('row 2', 2), ('row 3', 3), ('row 4', 4), ('row 5', 5)");
        await sql('CREATE TABLE it_big (id INT PRIMARY KEY, label VARCHAR(40)) ENGINE=InnoDB');
        await sql("INSERT INTO it_big SELECT seq, CONCAT('big ', seq) FROM (SELECT (a.n + 10*b.n + 100*c.n + 1000*d.n) + 1 AS seq FROM (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a, (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b, (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) c, (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3) d) t WHERE seq <= 3500");
        await sql('ANALYZE TABLE it_big');
        s = startRealServer({
            language: DataExplorerLanguage.Sql,
            dialect: 'mysql',
            make: () => new MysqlDataExplorerProvider({ connectionString: URL_! }),
            restricted: { allowedObjects: ['customers', 'it_items'], maskColumns: ['email'], dropColumns: ['balance'] },
        });
    });

    afterAll(async () => {
        s?.dispose();
        if (admin) {
            await sql('DROP TABLE IF EXISTS it_items, it_big, it_created').catch(() => undefined);
            await admin.end();
        }
    });

    const run = (source: string, query: string, extra: Record<string, unknown> = {}) => confirmingRun(s, source, query, extra);

    describe('sources and objects', () => {
        it('declares a relational source with its capabilities', async () => {
            const res = await s.get('/sources').expect(200);
            const ro = res.body.find((x: any) => x.name === 'ro');
            expect(ro).toMatchObject({ kind: 'relational', terms: { object: 'table', field: 'column' }, readOnly: true, maxRows: 1000 });
            expect(ro.capabilities).toMatchObject({ objects: true, describe: true, browse: 'page', browseSort: true, count: true, explain: true, cancel: 'database', parameters: true, multipleResults: true });
        });

        it('lists objects, pages them and searches by q', async () => {
            const all = (await s.get('/objects?source=ro&size=100').expect(200)).body;
            const names = all.items.map((o: any) => o.name);
            expect(names).toEqual(expect.arrayContaining(['customers', 'orders', 'order items']));
            expect(all.items.every((o: any) => o.namespace === undefined)).toBe(true);
            expect(all.total).toBeGreaterThanOrEqual(5);
            const p1 = (await s.get('/objects?source=ro&size=2&page=1').expect(200)).body;
            const p2 = (await s.get('/objects?source=ro&size=2&page=2').expect(200)).body;
            expect(p1.items).toHaveLength(2);
            expect(p2.items[0].name).not.toBe(p1.items[0].name);
            expect(p1.total).toBe(all.total);
            const search = (await s.get('/objects?source=ro&q=order').expect(200)).body;
            expect(search.items.map((o: any) => o.name).sort()).toEqual(['order items', 'orders']);
        });

        it('describes a table: columns, keys, indexes, foreign keys, properties', async () => {
            const res = (await s.get('/objects/describe?source=ro&object=orders').expect(200)).body;
            const byName = Object.fromEntries(res.fields.map((f: any) => [f.name, f]));
            expect(byName.id).toMatchObject({ nullable: false, key: 'primary' });
            expect(byName.meta.type).toBe('json');
            expect(byName.customer_id).toMatchObject({ key: 'foreign' });
            expect(res.references).toEqual([expect.objectContaining({ fields: ['customer_id'], object: 'customers', referencedFields: ['id'] })]);
            expect(res.indexes.some((i: any) => i.primary && i.fields.join() === 'id')).toBe(true);
            expect(res.indexes.some((i: any) => i.name === 'orders_status_idx' && i.fields.join() === 'status' && !i.unique)).toBe(true);
            expect(res.properties.length).toBeGreaterThan(0);
            expect(res.sample.rows.length).toBeGreaterThan(0);
        });

        it('describes a table whose name has a space', async () => {
            const res = (await s.get('/objects/describe?source=ro&object=' + encodeURIComponent('order items')).expect(200)).body;
            expect(res.fields.map((f: any) => f.name)).toEqual(['id', 'order_id', 'sku', 'payload']);
            expect(res.fields.find((f: any) => f.name === 'payload').type).toBe('blob');
        });

        it('answers 404 unknown_object for an object that does not exist or is not a plain name', async () => {
            for (const name of ['nope', 'shop.nope', 'customers`; DROP TABLE x; --']) {
                const res = await s.get('/objects/describe?source=ro&object=' + encodeURIComponent(name));
                expect(res.status, name).toBe(404);
                expect(res.body.errorCode).toBe('unknown_object');
            }
        });
    });

    describe('browse and count', () => {
        it('pages and counts', async () => {
            const p1 = (await s.post('/objects/browse', { source: 'ro', object: 'customers', page: 1, size: 10 }).expect(200)).body;
            expect(p1).toMatchObject({ success: true, page: 1, size: 10, rowCount: 10 });
            expect(p1.columns).toEqual(['id', 'name', 'email', 'balance', 'big', 'created_at']);
            expect(p1.total).toBeGreaterThan(0);
            const p2 = (await s.post('/objects/browse', { source: 'ro', object: 'customers', page: 2, size: 100 }).expect(200)).body;
            expect(p2.rowCount).toBe(100);
            const count = (await s.post('/objects/count', { source: 'ro', object: 'customers' }).expect(200)).body;
            expect(count).toMatchObject({ object: 'customers', count: 200, estimated: false });
        });

        it('sorts ascending and descending, on a described field only', async () => {
            const asc = (await s.post('/objects/browse', { source: 'ro', object: 'customers', size: 3, sort: { field: 'id' } }).expect(200)).body;
            const desc = (await s.post('/objects/browse', { source: 'ro', object: 'customers', size: 3, sort: { field: 'id', descending: true } }).expect(200)).body;
            expect(asc.rows.map((r: any[]) => r[0])).toEqual([1, 2, 3]);
            expect(desc.rows.map((r: any[]) => r[0])).toEqual([200, 199, 198]);
            const bad = (await s.post('/objects/browse', { source: 'ro', object: 'customers', sort: { field: 'id`; DROP TABLE x' } }).expect(200)).body;
            expect(bad.success).toBe(false);
        });

        it('returns only the fields the source does not drop (dropColumns is the fields subset the provider is given)', async () => {
            const res = (await s.post('/objects/browse', { source: 'restricted', object: 'customers', size: 2 }).expect(200)).body;
            expect(res.columns).toEqual(['id', 'name', 'email', 'big', 'created_at']);
            expect(res.rows[0]).toHaveLength(5);
            const described = (await s.get('/objects/describe?source=restricted&object=customers').expect(200)).body;
            expect(described.fields.map((f: any) => f.name)).not.toContain('balance');
            const executed = firstSet({ body: (await run('restricted', 'SELECT id, balance FROM customers ORDER BY id LIMIT 1').expect(200)).body });
            expect(executed.columns).toEqual(['id']);
            expect(executed.rows).toEqual([[1]]);
        });

        it('browses a name with a space and a JSON column', async () => {
            const items = (await s.post('/objects/browse', { source: 'ro', object: 'order items', size: 5 }).expect(200)).body;
            expect(items.columns).toContain('payload');
            expect(items.rows[0][items.columns.indexOf('payload')]).toEqual({ $binary: '3q2+7w==', size: 4 });
            const orders = (await s.post('/objects/browse', { source: 'ro', object: 'orders', size: 3 }).expect(200)).body;
            expect(orders.rows[0][orders.columns.indexOf('meta')]).toEqual({ n: 1 });
        });

        it('answers unknown_object for an object that is not listed', async () => {
            const res = await s.post('/objects/browse', { source: 'ro', object: 'nope', size: 3 });
            expect(res.status).toBe(404);
            expect(res.body.errorCode).toBe('unknown_object');
        });
    });

    describe('execute', () => {
        it('runs a read and names the column types', async () => {
            const set = firstSet({ body: (await run('ro', 'SELECT id, name, balance, big, created_at FROM customers ORDER BY id LIMIT 2').expect(200)).body });
            expect(set.columns).toEqual(['id', 'name', 'balance', 'big', 'created_at']);
            expect(set.columnTypes).toEqual(['int', 'varchar', 'decimal', 'bigint', 'datetime']);
            expect(set.rowCount).toBe(2);
            expect(set.rows[0][3]).toBe('9007199254740994');
            expect(set.rows[0][2]).toBe('13.37');
            expect(set.rows[0][4]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/);
        });

        it('carries values JSON cannot: 64-bit integers, decimals, binary, dates, JSON, null', async () => {
            const mixed = firstSet({
                body: (
                    await run(
                        'ro',
                        `SELECT CAST(9007199254740993 AS SIGNED) AS a, CAST('12345678901234567890.123456789' AS DECIMAL(40,9)) AS b, X'DEADBEEF' AS c, CAST('{"a":[1,{"b":null}]}' AS JSON) AS d, NULL AS e, CAST(42 AS SIGNED) AS f, DATE '2026-01-02' AS g, 1.5e0 AS h, CAST(18446744073709551615 AS UNSIGNED) AS i, TIMESTAMP '2026-01-02 03:04:05' AS j`,
                    ).expect(200)
                ).body,
            });
            expect(mixed.rows[0]).toEqual(['9007199254740993', '12345678901234567890.123456789', { $binary: '3q2+7w==', size: 4 }, { a: [1, { b: null }] }, null, 42, '2026-01-02', 1.5, '18446744073709551615', '2026-01-02T03:04:05.000Z']);
        });

        it('keeps two columns with the same name', async () => {
            const set = firstSet({ body: (await run('ro', 'SELECT c.id, o.id FROM customers c JOIN orders o ON o.customer_id = c.id ORDER BY o.id LIMIT 2').expect(200)).body });
            expect(set.columns).toEqual(['id', 'id']);
            expect(Array.isArray(set.rows[0])).toBe(true);
            expect(set.rows[0]).toHaveLength(2);
        });

        it('binds named parameters', async () => {
            const res = (await run('ro', 'SELECT id, name FROM customers WHERE id = @id OR name = @name ORDER BY id', { parameters: { id: 2, name: 'Customer 5' } }).expect(200)).body;
            expect(firstSet({ body: res }).rows).toEqual([[2, 'Customer 2'], [5, 'Customer 5']]);
        });

        it('binds a string with quotes and backslashes, and a number, as data', async () => {
            const text = 'it\'s a \\ back"slash \';--';
            const res = (await run('ro', 'SELECT @s AS s, @n AS n', { parameters: { s: text, n: 5 } }).expect(200)).body;
            expect(firstSet({ body: res }).rows).toEqual([[text, 5]]);
        });

        it('returns every statement of a batch as its own set', async () => {
            const res = (await run('ro', 'SELECT 1 AS a; SELECT 2 AS b, 3 AS c').expect(200)).body;
            expect(res.results).toHaveLength(2);
            expect(res.results[1]).toMatchObject({ columns: ['b', 'c'], rows: [[2, 3]] });
        });

        it('returns the sets that completed and rolls everything back when a statement in the middle fails', async () => {
            const before = await count('it_items');
            const res = (await run('rw', "INSERT INTO it_items (label, qty) VALUES ('batch', 1); SELECT 1 AS ok; INSERT INTO it_items (id, label, qty) VALUES (1, 'dup', 1); INSERT INTO it_items (label, qty) VALUES ('batch2', 2)").expect(200)).body;
            expect(res.success).toBe(false);
            expect(res.error).toMatch(/duplicate/i);
            // the sets that completed, the failing statement, and the one after it reported as not run (nothing is skipped silently)
            expect(res.results).toHaveLength(4);
            expect(res.results[3].error).toMatch(/not run/i);
            expect(res.results[1]).toMatchObject({ columns: ['ok'], rows: [[1]] });
            expect(await count('it_items')).toBe(before);
        });

        it('stops reading at maxRows and does not ask the database for the rest', async () => {
            const started = Date.now();
            const res = (await run('ro', 'SELECT a.id, b.id AS b, c.id AS c FROM customers a, customers b, customers c').expect(200)).body;
            const set = firstSet({ body: res });
            expect(set.rowCount).toBe(1000);
            expect(set.truncated).toBe(true);
            expect(Date.now() - started).toBeLessThan(5000);
        });

        it('refuses a sleep on a read-only source', async () => {
            expect((await run('ro', 'SELECT SLEEP(1)').expect(200)).body.success).toBe(false);
        });
    });

    describe('writes', () => {
        it('inserts, updates and deletes with affected counts', async () => {
            const ins = (await run('rw', "INSERT INTO it_items (label, qty) VALUES ('w1', 10), ('w2', 10), ('w3', 11)").expect(200)).body;
            expect(ins).toMatchObject({ success: true, affectedRows: 3 });
            const upd = (await run('rw', 'UPDATE it_items SET qty = 99 WHERE qty = 10').expect(200)).body;
            expect(upd.affectedRows).toBe(2);
            expect(await count('it_items', 'qty = 99')).toBe(2);
            const del = (await run('rw', "DELETE FROM it_items WHERE label LIKE 'w%'").expect(200)).body;
            expect(del.affectedRows).toBe(3);
        });

        it('asks for confirmation with an estimate from the database, then runs the confirmed request', async () => {
            const query = 'UPDATE it_items SET qty = qty + 100 WHERE qty <= 5';
            const first = (await run('rw', query, { confirmWrites: true }).expect(200)).body;
            expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
            expect(first.confirmation.statements).toEqual([expect.objectContaining({ kind: expect.any(String), object: expect.stringMatching(/it_items/), estimatedRows: 5 })]);
            expect(await count('it_items', 'qty > 100')).toBe(0);
            const second = (await run('rw', query, { confirmationToken: first.confirmation.token }).expect(200)).body;
            expect(second).toMatchObject({ success: true, affectedRows: 5 });
            await sql('UPDATE it_items SET qty = qty - 100 WHERE qty > 100');
        });

        it('runs a session variable statement without a confirmation, and still asks for a write after it', async () => {
            const res = await run('rw', 'SET @x := 2; SELECT @x + 1', { confirmWrites: true }).expect(200);
            expect(res.body.success).toBe(true);
            const sets = res.body.results ?? [res.body];
            expect(Number(sets[sets.length - 1].rows[0][0])).toBe(3);
            const write = 'SET @x := 2; DELETE FROM it_items WHERE qty = -1';
            const first = (await run('rw', write, { confirmWrites: true }).expect(200)).body;
            expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        });

        it('creates and drops an object through the explorer', async () => {
            expect((await run('rw', 'CREATE TABLE it_created (id INT)').expect(200)).body.success).toBe(true);
            expect(await sql("SHOW TABLES LIKE 'it_created'")).toHaveLength(1);
            expect((await run('rw', 'DROP TABLE it_created').expect(200)).body.success).toBe(true);
        });

        it('refuses a write on the read-only source and leaves the data alone', async () => {
            const before = await sql('SELECT COUNT(*) AS n, SUM(qty) AS q FROM it_items');
            for (const query of ["INSERT INTO it_items (label, qty) VALUES ('x', 1)", 'UPDATE it_items SET qty = 0', 'DELETE FROM it_items', 'DROP TABLE it_items', 'TRUNCATE it_items']) {
                expect((await run('ro', query).expect(200)).body, query).toMatchObject({ success: false, errorCode: 'read_only' });
            }
            expect(await sql('SELECT COUNT(*) AS n, SUM(qty) AS q FROM it_items')).toEqual(before);
        });
    });

    describe('policy on the restricted source', () => {
        it('lists and describes only the allowed objects', async () => {
            const list = (await s.get('/objects?source=restricted&size=100').expect(200)).body;
            expect(list.items.map((o: any) => o.name).sort()).toEqual(['customers', 'it_items']);
            expect((await s.get('/objects/describe?source=restricted&object=' + encodeURIComponent('order items'))).status).toBe(404);
            expect((await s.post('/objects/browse', { source: 'restricted', object: 'orders' })).status).toBe(404);
        });

        it('refuses a query on a table outside allowedObjects', async () => {
            for (const query of ['SELECT * FROM orders', 'SELECT * FROM `order items`', 'SELECT * FROM customers c JOIN orders o ON o.customer_id = c.id', 'SELECT * FROM shop.orders']) {
                expect((await run('restricted', query).expect(200)).body, query).toMatchObject({ success: false, errorCode: 'object_not_allowed' });
            }
        });

        it('masks the column in browse, execute and describe', async () => {
            const browse = (await s.post('/objects/browse', { source: 'restricted', object: 'customers', size: 2 }).expect(200)).body;
            expect(browse.rows.map((r: any[]) => r[browse.columns.indexOf('email')])).toEqual(['***', '***']);
            expect(browse.rows[0][browse.columns.indexOf('name')]).toBe('Customer 1');
            const exec = firstSet({ body: (await run('restricted', 'SELECT id, email FROM customers ORDER BY id LIMIT 2').expect(200)).body });
            expect(exec.rows).toEqual([[1, '***'], [2, '***']]);
            expect(JSON.stringify((await run('restricted', 'SELECT email AS contact FROM customers LIMIT 1').expect(200)).body)).not.toContain('@example.com');
            const star = firstSet({ body: (await run('restricted', 'SELECT * FROM customers LIMIT 1').expect(200)).body });
            expect(star.rows[0][star.columns.indexOf('email')]).toBe('***');
            const described = (await s.get('/objects/describe?source=restricted&object=customers').expect(200)).body;
            expect(described.fields.find((f: any) => f.name === 'email').masked).toBe(true);
            expect(JSON.stringify(described.sample)).not.toContain('@example.com');
        });
    });

    describe('explain', () => {
        it('answers a plan tree for an indexed query and for a full scan', async () => {
            const indexed = (await s.post('/explain', { source: 'ro', query: "SELECT * FROM orders WHERE status = 'paid'" }).expect(200)).body;
            expect(indexed.format).toBe('tree');
            expect(JSON.stringify(indexed.plan)).toMatch(/orders_status_idx/);
            const plain = (await s.post('/explain', { source: 'ro', query: 'SELECT * FROM orders WHERE total = 3.5' }).expect(200)).body;
            expect(plain.format).toBe('tree');
            // MySQL names a full scan by its access type
            expect(JSON.stringify(plain.plan)).toMatch(/"label":"ALL on orders"/);
            expect(JSON.stringify(plain.plan)).not.toMatch(/orders_status_idx/);
            expect(plain.raw).toBeTruthy();
        });

        it('does not run the statement', async () => {
            const before = await count('it_items');
            const res = await s.post('/explain', { source: 'rw', query: 'DELETE FROM it_items' });
            expect(res.status).toBe(200);
            expect(await count('it_items')).toBe(before);
        });
    });

    describe('cancel and timeout', () => {
        const sleepers = async (): Promise<number> => (await sql("SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE '%SLEEP(20)%' AND INFO NOT LIKE '%PROCESSLIST%'"))[0].n as number;

        it('stops a slow statement on POST /cancel and the database stops running it', async () => {
            const requestId = rid('my');
            const pending = Promise.resolve(run('rw', 'SELECT SLEEP(20)', { requestId }));
            for (let i = 0; i < 40 && Number(await sleepers()) === 0; i++) await sleep(100);
            expect(Number(await sleepers())).toBe(1);
            const started = Date.now();
            await s.post('/cancel', { requestId }).expect(204);
            const res = (await pending).body;
            expect(Date.now() - started).toBeLessThan(3000);
            expect(res).toMatchObject({ success: false, errorCode: 'cancelled' });
            for (let i = 0; i < 20 && Number(await sleepers()) > 0; i++) await sleep(100);
            expect(Number(await sleepers())).toBe(0);
        });

        it('answers 404 for a request id that is not running', async () => {
            await s.post('/cancel', { requestId: rid('none') }).expect(404);
        });

        it('answers timeout after the source timeout and the database stopped too', async () => {
            const started = Date.now();
            const res = (await run('short', 'SELECT SLEEP(20)').expect(200)).body;
            expect(Date.now() - started).toBeLessThan(4000);
            expect(res).toMatchObject({ success: false, errorCode: 'timeout' });
            for (let i = 0; i < 20 && Number(await sleepers()) > 0; i++) await sleep(100);
            expect(Number(await sleepers())).toBe(0);
        });
    });

    describe('export', () => {
        it('exports a query as CSV, JSON and NDJSON, more rows than one chunk', async () => {
            const body = { source: 'ro', query: 'SELECT id, label FROM it_big ORDER BY id' };
            const csv = await s.download({ ...body, format: 'csv' }).expect(200);
            expect(csv.headers['content-type']).toMatch(/csv/);
            expect(csv.headers['x-qcli-export-max-rows']).toBe('100000');
            const lines = textOf(csv).replace(/^\uFEFF/, '').trim().split('\r\n');
            expect(lines[0]).toBe('id,label');
            expect(lines).toHaveLength(3501);
            expect(lines[3500]).toBe('3500,big 3500');
            const json = JSON.parse(textOf(await s.download({ ...body, format: 'json' }).expect(200)));
            expect(json).toHaveLength(3500);
            expect(json[3499]).toEqual({ id: 3500, label: 'big 3500' });
            const nd = textOf(await s.download({ ...body, format: 'ndjson' }).expect(200)).trim().split('\n');
            expect(nd).toHaveLength(3500);
            expect(JSON.parse(nd[0])).toEqual({ id: 1, label: 'big 1' });
        });

        it('exports a whole object', async () => {
            const res = await s.download({ source: 'ro', object: 'it_big', format: 'ndjson' }).expect(200);
            expect(textOf(res).trim().split('\n')).toHaveLength(3500);
        });

        it('exports exact 64-bit integers and decimals', async () => {
            const res = JSON.parse(textOf(await s.download({ source: 'ro', query: 'SELECT big, balance FROM customers ORDER BY id LIMIT 1', format: 'json' }).expect(200)));
            expect(res).toEqual([{ big: '9007199254740994', balance: '13.37' }]);
        });

        it('stops at the export row limit and says which limit it was', async () => {
            const capped = startRealServer({
                language: DataExplorerLanguage.Sql,
                dialect: 'mysql',
                make: () => new MysqlDataExplorerProvider({ connectionString: URL_! }),
                restricted: {},
                common: { exportMaxRows: 1200 },
            });
            try {
                const res = await capped.download({ source: 'ro', query: 'SELECT id FROM it_big ORDER BY id', format: 'ndjson' }).expect(200);
                expect(res.headers['x-qcli-export-max-rows']).toBe('1200');
                expect(textOf(res).trim().split('\n')).toHaveLength(1200);
            } finally {
                capped.dispose();
            }
        });

        it('refuses to export a statement that is not a read, on the writable source too', async () => {
            const before = await count('it_items');
            const res = await s.download({ source: 'rw', query: 'DELETE FROM it_items', format: 'csv' }).expect(200);
            expect(res.headers['content-type']).toMatch(/json/);
            expect(JSON.parse(textOf(res))).toMatchObject({ success: false, errorCode: 'not_supported' });
            expect(await count('it_items')).toBe(before);
        });
    });
});

// ── Relations and access ────────────────────────────────────────────

describe.skipIf(!URL_)('relations and access against a real MySQL', () => {
    const USER = 'it_rel_ro';
    const PASSWORD = 'it_rel_pw';
    let admin: mysql.Connection;
    let s: RealServer;

    const sql = async (text: string): Promise<any[]> => (await admin.query(text))[0] as any[];
    const urlFor = (user: string, password: string): string => {
        const url = new URL(URL_!);
        url.username = user;
        url.password = password;
        return url.toString();
    };

    beforeAll(async () => {
        admin = await mysql.createConnection({ uri: URL_! });
        await sql('DROP TABLE IF EXISTS it_rel_child, it_rel_parent');
        await sql(`DROP USER IF EXISTS '${USER}'@'%'`);
        await sql('CREATE TABLE it_rel_parent (a INT, b INT, note VARCHAR(20), PRIMARY KEY (a, b)) ENGINE=InnoDB');
        await sql(`CREATE TABLE it_rel_child (id INT PRIMARY KEY, pa INT, pb INT, up INT NULL,
            CONSTRAINT it_rel_self FOREIGN KEY (up) REFERENCES it_rel_child (id),
            CONSTRAINT it_rel_pair FOREIGN KEY (pa, pb) REFERENCES it_rel_parent (a, b) ON DELETE CASCADE ON UPDATE SET NULL) ENGINE=InnoDB`);
        await sql(`CREATE USER '${USER}'@'%' IDENTIFIED BY '${PASSWORD}'`);
        await sql(`GRANT SELECT ON shop.customers TO '${USER}'@'%'`);
        const common = { language: DataExplorerLanguage.Sql, dialect: 'mysql' as const };
        s = startServerWith([
            { provider: new MysqlDataExplorerProvider({ connectionString: URL_! }), options: { ...common, name: 'adm' } },
            { provider: new MysqlDataExplorerProvider({ connectionString: URL_! }), options: { ...common, name: 'allow', allowedObjects: ['customers', 'orders'] } },
            { provider: new MysqlDataExplorerProvider({ connectionString: URL_! }), options: { ...common, name: 'drop', dropColumns: ['customer_id'] } },
            { provider: new MysqlDataExplorerProvider({ connectionString: urlFor(USER, PASSWORD) }), options: { ...common, name: 'ro' } },
        ]);
    });

    afterAll(async () => {
        s?.dispose();
        if (admin) {
            await sql('DROP TABLE IF EXISTS it_rel_child, it_rel_parent').catch(() => undefined);
            await sql(`DROP USER IF EXISTS '${USER}'@'%'`).catch(() => undefined);
            await admin.end();
        }
    });

    it('lists the tables with their keys and the foreign keys among them', async () => {
        const res = (await s.get('/relations?source=adm').expect(200)).body;
        expect(res.truncated).toBe(false);
        const object = (name: string) => res.objects.find((o: any) => o.name === name);
        expect(object('customers').fields.find((f: any) => f.name === 'id')).toMatchObject({ key: 'primary', nullable: false });
        expect(object('orders').fields.find((f: any) => f.name === 'customer_id').key).toBe('foreign');
        expect(object('order items')).toMatchObject({ type: 'table' });
        expect(object('orders')).not.toHaveProperty('namespace');
        expect(res.relations).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ from: { object: 'orders', fields: ['customer_id'] }, to: { object: 'customers', fields: ['id'] } }),
                // a composite foreign key, in key order, with its rules
                { name: 'it_rel_pair', from: { object: 'it_rel_child', fields: ['pa', 'pb'] }, to: { object: 'it_rel_parent', fields: ['a', 'b'] }, onDelete: 'cascade', onUpdate: 'set null' },
                // a table that references itself
                expect.objectContaining({ name: 'it_rel_self', from: { object: 'it_rel_child', fields: ['up'] }, to: { object: 'it_rel_child', fields: ['id'] } }),
            ]),
        );
        expect(object('it_rel_parent').fields.filter((f: any) => f.key === 'primary').map((f: any) => f.name)).toEqual(['a', 'b']);
    });

    it('narrows by search text and limit, and applies allowedObjects and dropColumns', async () => {
        const search = (await s.get('/relations?source=adm&q=it_rel').expect(200)).body;
        expect(search.objects.map((o: any) => o.name)).toEqual(['it_rel_child', 'it_rel_parent']);
        expect(search.relations).toHaveLength(2);
        const one = (await s.get('/relations?source=adm&limit=1').expect(200)).body;
        expect(one).toMatchObject({ truncated: true });
        expect(one.objects).toHaveLength(1);
        expect(one.relations).toEqual([]);
        const allowed = (await s.get('/relations?source=allow').expect(200)).body;
        expect(allowed.objects.map((o: any) => o.name)).toEqual(['customers', 'orders']);
        expect(allowed.relations).toHaveLength(1);
        const dropped = (await s.get('/relations?source=drop').expect(200)).body;
        expect(dropped.objects.find((o: any) => o.name === 'orders').fields.map((f: any) => f.name)).not.toContain('customer_id');
        expect(dropped.relations.some((r: any) => r.from.object === 'orders')).toBe(false);
    });

    it('describes the administrator account: global privileges, everything', async () => {
        const res = (await s.get('/access?source=adm&refresh=true').expect(200)).body;
        expect(res.account).toMatchObject({ name: 'root', host: '%', database: 'shop', superuser: true });
        expect(res.server.product).toBe('MySQL');
        expect(res.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(res.grants.length).toBeGreaterThan(0);
        expect(res.objects.total).toBeGreaterThanOrEqual(5);
        expect(res.notes).toContain('The source is read-only here although the account may write.');
    });

    it('describes an account with a table grant: read some, write none, that table only', async () => {
        const res = (await s.get('/access?source=ro&refresh=true').expect(200)).body;
        expect(res.account).toMatchObject({ name: USER, host: '%', database: 'shop', superuser: false });
        expect(res.summary).toEqual({ read: 'some', write: 'none', ddl: 'no', admin: 'no' });
        expect(res.objects).toEqual({ items: [{ object: 'customers', privileges: ['select'] }], total: 1 });
        expect(res.grants).toEqual(expect.arrayContaining(['GRANT USAGE ON *.* TO `it_rel_ro`@`%`', 'GRANT SELECT ON `shop`.`customers` TO `it_rel_ro`@`%`']));
        expect(res.notes).toEqual([]);
    });
});
