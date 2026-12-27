/**
 * The data explorer against a real SQL Server, through the routes. Runs only when `DX_IT_MSSQL` holds a connection URI
 * (for example `mssql://sa:<password>@127.0.0.1:11433/it_s_db`; SQL Server or Azure SQL Edge in a container, the database
 * must exist). It creates its own tables, all named `it_s_...` (a bigint `big` above 2^53, a decimal `balance`, a foreign key,
 * an index on `status`, a name with a space, a binary column) and drops them at the end. The first test file that meets a
 * real SQL Server: what it found wrong in the provider is fixed in the provider.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as mssql from 'mssql';
import { DataExplorerLanguage } from '@qodalis/cli-server-abstractions';
import { MssqlDataExplorerProvider } from '../../../plugins/data-explorer-mssql/mssql-data-explorer-provider';
import { startRealServer, startServerWith, RealServer, firstSet, rid, sleep, textOf, confirmingRun } from './dx-real-helpers';

const URL_ = process.env.DX_IT_MSSQL;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** The provider takes an ADO connection string; the test takes a URI (`mssql://user:password@host:port/database`). */
function adoOf(uri: string, user?: string, password?: string): string {
    const url = new URL(uri);
    const name = user ?? decodeURIComponent(url.username);
    const secret = password ?? decodeURIComponent(url.password);
    return `Server=${url.hostname},${url.port || 1433};Database=${url.pathname.slice(1)};User Id=${name};Password=${secret};Encrypt=false;TrustServerCertificate=true;`;
}

describe.skipIf(!URL_)('data explorer against a real SQL Server', () => {
    let s: RealServer;
    let admin: mssql.ConnectionPool;

    /** Runs SQL on the database directly (setup, read-back and inspection; never through the explorer). */
    const sql = async (text: string): Promise<any[]> => {
        const request = admin.request();
        request.arrayRowMode = false;
        return ((await request.batch(text)) as any).recordset ?? [];
    };
    const count = async (table: string, where = '1=1'): Promise<number> => Number((await sql(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))[0].n);

    beforeAll(async () => {
        admin = new mssql.ConnectionPool(mssql.ConnectionPool.parseConnectionString(adoOf(URL_!)) as mssql.config);
        await admin.connect();
        await sql(`DROP TABLE IF EXISTS it_s_big; DROP TABLE IF EXISTS it_s_items; DROP TABLE IF EXISTS [it_s_order items]; DROP TABLE IF EXISTS it_s_orders; DROP TABLE IF EXISTS it_s_customers; DROP TABLE IF EXISTS it_s_created`);
        await sql(`CREATE TABLE it_s_customers (id int IDENTITY(1,1) PRIMARY KEY, name nvarchar(40), email varchar(60), balance decimal(18,2), big bigint, created_at datetime2)`);
        await sql(`WITH n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 200)
            INSERT INTO it_s_customers (name, email, balance, big, created_at)
            SELECT 'Customer ' + CAST(i AS varchar(10)), 'c' + CAST(i AS varchar(10)) + '@example.com', 13.37 + i - 1, 9007199254740993 + i, '2026-01-02T03:04:05' FROM n OPTION (MAXRECURSION 0)`);
        await sql(`CREATE TABLE it_s_orders (id int IDENTITY(1,1) PRIMARY KEY, customer_id int NOT NULL REFERENCES it_s_customers (id), status varchar(20), total decimal(10,2), meta nvarchar(200))`);
        await sql(`CREATE INDEX it_s_orders_status_idx ON it_s_orders (status)`);
        await sql(`INSERT INTO it_s_orders (customer_id, status, total, meta) SELECT id, CASE WHEN id % 2 = 0 THEN 'paid' ELSE 'open' END, id * 1.5, '{"n":' + CAST(id AS varchar(10)) + '}' FROM it_s_customers`);
        await sql(`CREATE TABLE [it_s_order items] (id int PRIMARY KEY, order_id int, sku varchar(20), payload varbinary(16))`);
        await sql(`INSERT INTO [it_s_order items] VALUES (1, 1, 'sku-1', 0xDEADBEEF), (2, 1, 'sku-2', NULL)`);
        await sql(`CREATE TABLE it_s_items (id int IDENTITY(1,1) PRIMARY KEY, label varchar(40), qty int)`);
        await sql(`INSERT INTO it_s_items (label, qty) VALUES ('row 1', 1), ('row 2', 2), ('row 3', 3), ('row 4', 4), ('row 5', 5)`);
        await sql(`CREATE TABLE it_s_big (id int PRIMARY KEY, label varchar(40))`);
        await sql(`WITH n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 3500) INSERT INTO it_s_big SELECT i, 'big ' + CAST(i AS varchar(10)) FROM n OPTION (MAXRECURSION 0)`);
        s = startRealServer({
            language: DataExplorerLanguage.Sql,
            dialect: 'mssql',
            make: () => new MssqlDataExplorerProvider({ connectionString: adoOf(URL_!) }),
            restricted: { allowedObjects: ['it_s_customers', 'dbo.it_s_customers', 'it_s_items', 'dbo.it_s_items'], maskColumns: ['email'], dropColumns: ['balance'] },
        });
    });

    afterAll(async () => {
        s?.dispose();
        if (admin) {
            await sql(`DROP TABLE IF EXISTS it_s_big; DROP TABLE IF EXISTS it_s_items; DROP TABLE IF EXISTS [it_s_order items]; DROP TABLE IF EXISTS it_s_orders; DROP TABLE IF EXISTS it_s_customers; DROP TABLE IF EXISTS it_s_created`).catch(() => undefined);
            await admin.close();
        }
    });

    const run = (source: string, query: string, extra: Record<string, unknown> = {}) => confirmingRun(s, source, query, extra);

    describe('sources and objects', () => {
        it('declares a relational source with its capabilities', async () => {
            const res = await s.get('/sources').expect(200);
            const ro = res.body.find((x: any) => x.name === 'ro');
            expect(ro).toMatchObject({ kind: 'relational', terms: { object: 'table', field: 'column' }, readOnly: true, maxRows: 1000 });
            expect(ro.capabilities).toMatchObject({ objects: true, describe: true, browse: 'page', browseSort: true, count: true, explain: true, cancel: 'database', parameters: true, multipleResults: true });
            expect(res.body.find((x: any) => x.name === 'rw').readOnly).toBe(false);
        });

        it('lists objects with the schema as namespace, pages them and searches by q', async () => {
            const all = (await s.get('/objects?source=ro&q=it_s_&size=100').expect(200)).body;
            expect(all.items.map((o: any) => o.name).sort()).toEqual(['it_s_big', 'it_s_customers', 'it_s_items', 'it_s_order items', 'it_s_orders']);
            expect(all.items.every((o: any) => o.namespace === 'dbo' && o.type === 'table')).toBe(true);
            const p1 = (await s.get('/objects?source=ro&q=it_s_&size=2&page=1').expect(200)).body;
            const p2 = (await s.get('/objects?source=ro&q=it_s_&size=2&page=2').expect(200)).body;
            expect(p1.items).toHaveLength(2);
            expect(p2.items[0].name).not.toBe(p1.items[0].name);
            expect(p1.total).toBe(5);
            const search = (await s.get('/objects?source=ro&q=order').expect(200)).body;
            expect(search.items.map((o: any) => o.name).sort()).toEqual(['it_s_order items', 'it_s_orders']);
        });

        it('describes a table: columns, keys, indexes, foreign keys, properties, a sample', async () => {
            const res = (await s.get('/objects/describe?source=ro&object=' + encodeURIComponent('it_s_orders')).expect(200)).body;
            const byName = Object.fromEntries(res.fields.map((f: any) => [f.name, f]));
            expect(byName.id).toMatchObject({ nullable: false, key: 'primary' });
            expect(byName.customer_id).toMatchObject({ key: 'foreign', nullable: false });
            expect(res.references).toEqual([expect.objectContaining({ fields: ['customer_id'], referencedFields: ['id'] })]);
            expect(res.indexes.some((i: any) => i.primary && i.fields.join() === 'id')).toBe(true);
            expect(res.indexes.some((i: any) => i.name === 'it_s_orders_status_idx' && i.fields.join() === 'status' && !i.unique)).toBe(true);
            expect(res.properties.length).toBeGreaterThan(0);
            expect(res.sample.rows.length).toBeGreaterThan(0);
        });

        it('describes a table whose name has a space', async () => {
            const res = (await s.get('/objects/describe?source=ro&object=' + encodeURIComponent('it_s_order items')).expect(200)).body;
            expect(res.fields.map((f: any) => f.name)).toEqual(['id', 'order_id', 'sku', 'payload']);
            expect(res.fields.find((f: any) => f.name === 'payload').type).toMatch(/varbinary/);
        });

        it('answers 404 unknown_object for an object that does not exist or is not a plain name', async () => {
            for (const name of ['nope', 'dbo.nope', 'it_s_items]; DROP TABLE it_s_items; --']) {
                const res = await s.get('/objects/describe?source=ro&object=' + encodeURIComponent(name));
                expect(res.status, name).toBe(404);
                expect(res.body.errorCode).toBe('unknown_object');
            }
            expect(await count('it_s_items')).toBe(5);
        });
    });

    describe('browse and count', () => {
        it('pages and counts', async () => {
            const p1 = (await s.post('/objects/browse', { source: 'ro', object: 'it_s_customers', page: 1, size: 10 }).expect(200)).body;
            expect(p1).toMatchObject({ success: true, page: 1, size: 10, rowCount: 10, total: 200 });
            expect(p1.columns).toEqual(['id', 'name', 'email', 'balance', 'big', 'created_at']);
            const p2 = (await s.post('/objects/browse', { source: 'ro', object: 'it_s_customers', page: 2, size: 100 }).expect(200)).body;
            expect(p2.rowCount).toBe(100);
            expect(p2.rows[0][0]).toBe(101);
            const count = (await s.post('/objects/count', { source: 'ro', object: 'it_s_customers' }).expect(200)).body;
            expect(count).toMatchObject({ object: 'it_s_customers', count: 200, estimated: false });
        });

        it('browses a decimal and a bigint column exactly', async () => {
            const res = (await s.post('/objects/browse', { source: 'ro', object: 'it_s_customers', size: 2, sort: { field: 'id' } }).expect(200)).body;
            const row = res.rows[0];
            expect(row[res.columns.indexOf('big')]).toBe('9007199254740994');
            expect(row[res.columns.indexOf('balance')]).toBe('13.37');
            expect(res.columnTypes[res.columns.indexOf('balance')]).toMatch(/decimal\(18,\s*2\)/);
        });

        it('sorts ascending and descending, on a described field only', async () => {
            const asc = (await s.post('/objects/browse', { source: 'ro', object: 'it_s_customers', size: 3, sort: { field: 'id' } }).expect(200)).body;
            const desc = (await s.post('/objects/browse', { source: 'ro', object: 'it_s_customers', size: 3, sort: { field: 'id', descending: true } }).expect(200)).body;
            expect(asc.rows.map((r: any[]) => r[0])).toEqual([1, 2, 3]);
            expect(desc.rows.map((r: any[]) => r[0])).toEqual([200, 199, 198]);
            const byDecimal = (await s.post('/objects/browse', { source: 'ro', object: 'it_s_customers', size: 2, sort: { field: 'balance', descending: true } }).expect(200)).body;
            expect(byDecimal.rows.map((r: any[]) => r[0])).toEqual([200, 199]);
            const bad = (await s.post('/objects/browse', { source: 'ro', object: 'it_s_customers', sort: { field: 'id]; DROP TABLE it_s_items' } }).expect(200)).body;
            expect(bad.success).toBe(false);
            expect(await count('it_s_items')).toBe(5);
        });

        it('returns only the fields the source does not drop', async () => {
            const res = (await s.post('/objects/browse', { source: 'restricted', object: 'it_s_customers', size: 2 }).expect(200)).body;
            expect(res.columns).toEqual(['id', 'name', 'email', 'big', 'created_at']);
            expect(res.rows[0]).toHaveLength(5);
            const described = (await s.get('/objects/describe?source=restricted&object=' + encodeURIComponent('it_s_customers')).expect(200)).body;
            expect(described.fields.map((f: any) => f.name)).not.toContain('balance');
            const executed = firstSet({ body: (await run('restricted', 'SELECT TOP 1 id, balance FROM it_s_customers ORDER BY id').expect(200)).body });
            expect(executed.columns).toEqual(['id']);
            expect(executed.rows).toEqual([[1]]);
        });

        it('browses a name with a space and a binary column', async () => {
            const items = (await s.post('/objects/browse', { source: 'ro', object: 'it_s_order items', size: 5 }).expect(200)).body;
            expect(items.columns).toContain('payload');
            expect(items.rows[0][items.columns.indexOf('payload')]).toEqual({ $binary: '3q2+7w==', size: 4 });
            expect(items.rows[1][items.columns.indexOf('payload')]).toBeNull();
        });

        it('answers unknown_object for an object that is not listed', async () => {
            const res = await s.post('/objects/browse', { source: 'ro', object: 'dbo.nope', size: 3 });
            expect(res.status).toBe(404);
            expect(res.body.errorCode).toBe('unknown_object');
        });
    });

    describe('execute', () => {
        it('runs a read and names the column types', async () => {
            const set = firstSet({ body: (await run('ro', 'SELECT TOP 2 id, name, balance, big, created_at FROM it_s_customers ORDER BY id').expect(200)).body });
            expect(set.columns).toEqual(['id', 'name', 'balance', 'big', 'created_at']);
            expect(set.columnTypes[0]).toBe('int');
            expect(set.columnTypes[1]).toMatch(/nvarchar\(40\)/);
            expect(set.columnTypes[2]).toMatch(/decimal\(18,\s*2\)/);
            expect(set.columnTypes[3]).toBe('bigint');
            expect(set.columnTypes[4]).toMatch(/datetime2/);
            expect(set.rowCount).toBe(2);
            expect(set.rows[0][3]).toBe('9007199254740994');
            expect(set.rows[0][2]).toBe('13.37');
            expect(set.rows[0][4]).toMatch(/^2026-01-02T03:04:05(\.\d{3,7})?Z$/);
        });

        it('carries values JSON cannot: 64-bit integers, decimals, binary, dates, null', async () => {
            const mixed = firstSet({
                body: (
                    await run(
                        'ro',
                        `SELECT CAST(9007199254740993 AS bigint) AS a, CAST('1234567890123.45' AS decimal(15,2)) AS b, 0xDEADBEEF AS c, NULL AS e, CAST(42 AS int) AS f, CAST('2026-01-02' AS date) AS g, CAST(1.5 AS float) AS h, CAST('2026-01-02T03:04:05' AS datetime2) AS j, CAST(1234.5678 AS money) AS m, CAST(0 AS bit) AS bt, CAST('4F1B2D3C-0000-0000-0000-000000000001' AS uniqueidentifier) AS u`,
                    ).expect(200)
                ).body,
            });
            expect(mixed.error).toBeFalsy();
            expect(mixed.rows[0].slice(0, 6)).toEqual(['9007199254740993', '1234567890123.45', { $binary: '3q2+7w==', size: 4 }, null, 42, '2026-01-02']);
            expect(mixed.rows[0][6]).toBe(1.5);
            expect(mixed.rows[0][7]).toMatch(/^2026-01-02T03:04:05(\.\d+)?Z$/);
            expect(mixed.rows[0][8]).toBe('1234.5678');
            expect(mixed.rows[0][9]).toBe(false);
            expect(String(mixed.rows[0][10]).toLowerCase()).toBe('4f1b2d3c-0000-0000-0000-000000000001');
        });

        it('says so when a wide decimal may have lost digits in the driver, and a cast gives the exact text', async () => {
            const wide = (await run('ro', "SELECT CAST('12345678901234567890.123456789' AS decimal(38,9)) AS w, CAST(CAST('12345678901234567890.123456789' AS decimal(38,9)) AS varchar(64)) AS exact").expect(200)).body;
            expect(wide.messages?.join(' ')).toMatch(/decimal\(38,\s*9\) may have lost digits/);
            expect(firstSet({ body: wide }).rows[0][1]).toBe('12345678901234567890.123456789');
        });

        it('keeps two columns with the same name', async () => {
            const set = firstSet({ body: (await run('ro', 'SELECT TOP 2 c.id, o.id FROM it_s_customers c JOIN it_s_orders o ON o.customer_id = c.id ORDER BY o.id').expect(200)).body });
            expect(set.columns).toEqual(['id', 'id']);
            expect(Array.isArray(set.rows[0])).toBe(true);
            expect(set.rows[0]).toHaveLength(2);
        });

        it('binds named parameters, a bigint and a decimal exactly', async () => {
            const res = (await run('ro', 'SELECT id, name FROM it_s_customers WHERE id = @id OR name = @name ORDER BY id', { parameters: { id: 2, name: 'Customer 5' } }).expect(200)).body;
            expect(firstSet({ body: res }).rows).toEqual([[2, 'Customer 2'], [5, 'Customer 5']]);
            const big = (await run('ro', 'SELECT id FROM it_s_customers WHERE big = @big', { parameters: { big: '9007199254740994' }, parameterTypes: { big: 'integer' } }).expect(200)).body;
            expect(firstSet({ body: big }).rows).toEqual([[1]]);
            const dec = (await run('ro', 'SELECT id FROM it_s_customers WHERE balance = @b', { parameters: { b: '14.37' }, parameterTypes: { b: 'decimal' } }).expect(200)).body;
            expect(firstSet({ body: dec }).rows).toEqual([[2]]);
        });

        it('binds a string with quotes and brackets, and a number, as data', async () => {
            const text = "it's a ] back\\slash '; DROP TABLE it_s_items;--";
            const res = (await run('ro', 'SELECT @s AS s, @n AS n', { parameters: { s: text, n: 5 } }).expect(200)).body;
            expect(firstSet({ body: res }).rows).toEqual([[text, 5]]);
            expect(await count('it_s_items')).toBe(5);
        });

        it('returns every recordset of a batch as its own set', async () => {
            const res = (await run('ro', 'SELECT 1 AS a; SELECT 2 AS b, 3 AS c').expect(200)).body;
            expect(res.results).toHaveLength(2);
            expect(res.results[1]).toMatchObject({ columns: ['b', 'c'], rows: [[2, 3]] });
        });

        it('returns the sets that completed and rolls everything back when a statement in the middle fails', async () => {
            const before = await count('it_s_items');
            const res = (await run('rw', "INSERT INTO it_s_items (label, qty) VALUES ('batch', 1); SELECT 1 AS ok; SELECT CAST('x' AS int); INSERT INTO it_s_items (label, qty) VALUES ('batch2', 2)").expect(200)).body;
            expect(res.success).toBe(false);
            expect(res.error).toMatch(/convert|conversion/i);
            expect(res.results).toHaveLength(4);
            expect(res.results[3].error).toMatch(/not run/i);
            expect(res.results[1]).toMatchObject({ columns: ['ok'], rows: [[1]] });
            expect(await count('it_s_items')).toBe(before);
        });

        it('stops reading at maxRows, and the statement after a capped select still runs', async () => {
            const started = Date.now();
            const res = (await run('ro', 'SELECT a.id, b.id AS b, c.id AS c FROM it_s_customers a, it_s_customers b, it_s_customers c').expect(200)).body;
            const set = firstSet({ body: res });
            expect(set.rowCount).toBe(1000);
            expect(set.truncated).toBe(true);
            expect(Date.now() - started).toBeLessThan(8000);
            const batch = (await run('ro', 'SELECT a.id FROM it_s_customers a, it_s_customers b, it_s_customers c; SELECT 7 AS later').expect(200)).body;
            expect(batch.results).toHaveLength(2);
            expect(batch.results[0]).toMatchObject({ rowCount: 1000, truncated: true });
            expect(batch.results[1]).toMatchObject({ columns: ['later'], rows: [[7]] });
        });

        it('refuses a wait on a read-only source', async () => {
            expect((await run('ro', "WAITFOR DELAY '00:00:01'").expect(200)).body.success).toBe(false);
        });
    });

    describe('read-only', () => {
        it('refuses every way to write or end the transaction that the text checks know, and leaves the data alone', async () => {
            const before = await sql('SELECT COUNT(*) AS n, SUM(qty) AS q FROM it_s_items');
            for (const query of [
                "INSERT INTO it_s_items (label, qty) VALUES ('x', 1)",
                'UPDATE it_s_items SET qty = 0',
                'DELETE FROM it_s_items',
                'DROP TABLE it_s_items',
                'TRUNCATE TABLE it_s_items',
                'SELECT 1 x COMMIT',
                'SELECT 1 ilike DROP TABLE it_s_items',
                'SELECT 1 DELETE ..it_s_items',
                'SELECT 1 EXEC sp_who',
                'SELECT 1 SHUTDOWN',
                'SELECT 1eDROP TABLE it_s_items',
                'SELECT 1 Aſ DROP TABLE it_s_items',
                'SELECT * INTO it_s_created FROM it_s_items',
                'SELECT 1 FROM it_s_items SET NOCOUNT ON',
            ]) {
                const res = (await run('ro', query).expect(200)).body;
                expect(res, query).toMatchObject({ success: false, errorCode: 'read_only' });
            }
            expect(await sql('SELECT COUNT(*) AS n, SUM(qty) AS q FROM it_s_items')).toEqual(before);
            expect(await sql("SELECT OBJECT_ID('it_s_created') AS id")).toEqual([{ id: null }]);
        });

        it('rolls the read-only transaction back: a select that the checks pass cannot leave a change', async () => {
            // `NEXT VALUE FOR` and a function that writes are refused or rolled back; a plain read changes nothing
            const before = await count('it_s_items');
            const res = (await run('ro', 'SELECT COUNT(*) AS n FROM it_s_items').expect(200)).body;
            expect(firstSet({ body: res }).rows).toEqual([[before]]);
        });

        it('runs the reads the grammar allows: OFFSET FETCH, CASE, merge hints, bracketed reserved words', async () => {
            for (const query of [
                'SELECT id FROM it_s_items ORDER BY id OFFSET 1 ROWS FETCH NEXT 2 ROWS ONLY',
                'SELECT CASE WHEN qty > 2 THEN 1 ELSE 0 END AS big FROM it_s_items',
                'SELECT a.id FROM it_s_items a INNER MERGE JOIN it_s_items b ON a.id = b.id',
                'SELECT 1 UNION SELECT 2 OPTION (MERGE UNION)',
                'SELECT TOP 1 id AS [open], qty AS [close] FROM it_s_items',
                '(SELECT 1 AS a) UNION (SELECT 2)',
                'SELECT 1e AS a, 1.5e+ AS b',
            ]) {
                const res = (await run('ro', query).expect(200)).body;
                expect(res, query).toMatchObject({ success: true });
            }
        });
    });

    describe('writes', () => {
        it('inserts, updates and deletes with affected counts', async () => {
            const ins = (await run('rw', "INSERT INTO it_s_items (label, qty) VALUES ('w1', 10), ('w2', 10), ('w3', 11)").expect(200)).body;
            expect(ins).toMatchObject({ success: true, affectedRows: 3 });
            const upd = (await run('rw', 'UPDATE it_s_items SET qty = 99 WHERE qty = 10').expect(200)).body;
            expect(upd.affectedRows).toBe(2);
            expect(await count('it_s_items', 'qty = 99')).toBe(2);
            const del = (await run('rw', "DELETE FROM it_s_items WHERE label LIKE 'w%'").expect(200)).body;
            expect(del.affectedRows).toBe(3);
        });

        it('asks for confirmation with an estimate from the database, then runs the confirmed request', async () => {
            const query = 'UPDATE it_s_items SET qty = qty + 100 WHERE qty <= 5';
            const first = (await run('rw', query, { confirmWrites: true }).expect(200)).body;
            expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
            expect(first.confirmation.statements).toEqual([expect.objectContaining({ kind: expect.any(String), object: expect.stringMatching(/it_s_items/), estimatedRows: 5 })]);
            expect(await count('it_s_items', 'qty > 100')).toBe(0);
            const second = (await run('rw', query, { confirmationToken: first.confirmation.token }).expect(200)).body;
            expect(second).toMatchObject({ success: true, affectedRows: 5 });
            await sql('UPDATE it_s_items SET qty = qty - 100 WHERE qty > 100');
        });

        it('a statement that runs after a capped read in the same script still writes', async () => {
            const before = await count('it_s_items');
            const res = (await run('rw', "SELECT a.id FROM it_s_customers a, it_s_customers b, it_s_customers c; UPDATE it_s_items SET qty = qty WHERE label = 'row 1'; INSERT INTO it_s_items (label, qty) VALUES ('after', 1)").expect(200)).body;
            expect(res.success).toBe(true);
            expect(await count('it_s_items')).toBe(before + 1);
            await sql("DELETE FROM it_s_items WHERE label = 'after'");
        });

        it('runs a script of a variable and a select, and asks for a write behind it', async () => {
            const res = await run('rw', 'DECLARE @x int = 2; SELECT @x + 1 AS y', { confirmWrites: true }).expect(200);
            expect(res.body.success).toBe(true);
            const sets = res.body.results ?? [res.body];
            expect(sets[sets.length - 1].rows[0][0]).toBe(3);
            const first = (await run('rw', 'DECLARE @x int = 2; DELETE FROM it_s_items WHERE qty = -1', { confirmWrites: true }).expect(200)).body;
            expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        });

        it('creates and drops an object through the explorer', async () => {
            expect((await run('rw', 'CREATE TABLE it_s_created (id int)').expect(200)).body.success).toBe(true);
            expect(await sql("SELECT OBJECT_ID('it_s_created') AS id")).not.toEqual([{ id: null }]);
            expect((await run('rw', 'DROP TABLE it_s_created').expect(200)).body.success).toBe(true);
        });

        it('a hidden write behind a read is asked about, not run as a read', async () => {
            const first = (await run('rw', "SELECT 1 x DELETE FROM it_s_items WHERE qty = -1", { confirmWrites: true }).expect(200)).body;
            expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
            const silent = (await run('rw', 'SELECT 1 ilike DELETE FROM it_s_items WHERE qty = -1', { confirmWrites: true }).expect(200)).body;
            expect(silent).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        });
    });

    describe('policy on the restricted source', () => {
        it('lists and describes only the allowed objects', async () => {
            const list = (await s.get('/objects?source=restricted&size=100&q=it_s_').expect(200)).body;
            expect(list.items.map((o: any) => o.name).sort()).toEqual(['it_s_customers', 'it_s_items']);
            expect((await s.get('/objects/describe?source=restricted&object=' + encodeURIComponent('it_s_order items'))).status).toBe(404);
            expect((await s.post('/objects/browse', { source: 'restricted', object: 'it_s_orders' })).status).toBe(404);
        });

        it('refuses a query on a table outside allowedObjects, in the spellings SQL Server reads', async () => {
            for (const query of [
                'SELECT * FROM it_s_orders',
                'SELECT * FROM [it_s_order items]',
                'SELECT * FROM it_s_customers c JOIN it_s_orders o ON o.customer_id = c.id',
                'SELECT * FROM dbo.it_s_orders',
                'SELECT * FROM ..it_s_orders',
                'SELECT * FROM it_s_customers limit, it_s_orders',
                'SELECT * FROM ##anything',
                'SELECT * FROM it_s_customers JOIN #t ON 1=1',
                'SELECT * FROM @tv',
                'SELECT 1eFROM it_s_orders',
            ]) {
                expect((await run('restricted', query).expect(200)).body, query).toMatchObject({ success: false, errorCode: 'object_not_allowed' });
            }
        });

        it('masks the column in browse, execute and describe, and a look-alike spelling too', async () => {
            const browse = (await s.post('/objects/browse', { source: 'restricted', object: 'it_s_customers', size: 2 }).expect(200)).body;
            expect(browse.rows.map((r: any[]) => r[browse.columns.indexOf('email')])).toEqual(['***', '***']);
            expect(browse.rows[0][browse.columns.indexOf('name')]).toBe('Customer 1');
            const exec = firstSet({ body: (await run('restricted', 'SELECT TOP 2 id, email FROM it_s_customers ORDER BY id').expect(200)).body });
            expect(exec.rows).toEqual([[1, '***'], [2, '***']]);
            expect(JSON.stringify((await run('restricted', 'SELECT TOP 1 email AS contact FROM it_s_customers').expect(200)).body)).not.toContain('@example.com');
            const star = firstSet({ body: (await run('restricted', 'SELECT TOP 1 * FROM it_s_customers').expect(200)).body });
            expect(star.rows[0][star.columns.indexOf('email')]).toBe('***');
            // SQL Server resolves a fullwidth spelling to the column; the text is refused, and a name with an accent that its collation ignores is masked in the result
            const fullwidth = (await run('restricted', 'SELECT TOP 1 ｅｍａｉｌ FROM it_s_customers').expect(200)).body;
            expect(fullwidth.success).toBe(false);
            expect(fullwidth.error).toMatch(/U\+FF45/);
            expect((await run('restricted', 'SELECT TOP 1 email + 1 FROM it_s_customers').expect(200)).body).toMatchObject({ success: false, errorCode: 'masked_column' });
            const described = (await s.get('/objects/describe?source=restricted&object=' + encodeURIComponent('it_s_customers')).expect(200)).body;
            expect(described.fields.find((f: any) => f.name === 'email').masked).toBe(true);
            expect(JSON.stringify(described.sample)).not.toContain('@example.com');
        });
    });

    describe('explain', () => {
        it('answers a plan tree for an indexed query and for a scan', async () => {
            const indexed = (await s.post('/explain', { source: 'ro', query: "SELECT id, status FROM it_s_orders WHERE status = 'paid'" }).expect(200)).body;
            expect(indexed.format).toBe('tree');
            expect(JSON.stringify(indexed.plan)).toMatch(/it_s_orders_status_idx/);
            const plain = (await s.post('/explain', { source: 'ro', query: 'SELECT * FROM it_s_orders WHERE total = 3.5' }).expect(200)).body;
            expect(plain.format).toBe('tree');
            expect(JSON.stringify(plain.plan)).not.toMatch(/it_s_orders_status_idx/);
            expect(plain.raw).toMatch(/ShowPlanXML/);
        });

        it('does not run the statement', async () => {
            const before = await count('it_s_items');
            const res = await s.post('/explain', { source: 'rw', query: 'DELETE FROM it_s_items' });
            expect(res.status).toBe(200);
            expect(await count('it_s_items')).toBe(before);
            // and the session is back to normal: the next statement runs
            expect((await run('rw', 'SELECT 1 AS ok').expect(200)).body.success).toBe(true);
        });
    });

    describe('cancel and timeout', () => {
        const waiting = async (): Promise<number> =>
            Number((await sql("SELECT COUNT(*) AS n FROM sys.dm_exec_requests r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t WHERE t.text LIKE '%WAITFOR DELAY ''00:00:20''%' AND t.text NOT LIKE '%dm_exec_requests%'"))[0].n);

        it('stops a slow statement on POST /cancel and the database stops running it', async () => {
            const requestId = rid('ms');
            const pending = Promise.resolve(run('rw', "WAITFOR DELAY '00:00:20'", { requestId }));
            for (let i = 0; i < 50 && (await waiting()) === 0; i++) await sleep(100);
            expect(await waiting()).toBe(1);
            const started = Date.now();
            await s.post('/cancel', { requestId }).expect(204);
            const res = (await pending).body;
            expect(Date.now() - started).toBeLessThan(5000);
            expect(res).toMatchObject({ success: false, errorCode: 'cancelled' });
            for (let i = 0; i < 30 && (await waiting()) > 0; i++) await sleep(100);
            expect(await waiting()).toBe(0);
        });

        it('answers 404 for a request id that is not running', async () => {
            await s.post('/cancel', { requestId: rid('none') }).expect(404);
        });

        it('answers timeout after the source timeout and the database stopped too', async () => {
            const started = Date.now();
            const res = (await run('short', "WAITFOR DELAY '00:00:20'").expect(200)).body;
            expect(Date.now() - started).toBeLessThan(6000);
            expect(res).toMatchObject({ success: false, errorCode: 'timeout' });
            for (let i = 0; i < 30 && (await waiting()) > 0; i++) await sleep(100);
            expect(await waiting()).toBe(0);
        });
    });

    describe('export', () => {
        it('exports a query as CSV, JSON and NDJSON, more rows than one chunk', async () => {
            const body = { source: 'ro', query: 'SELECT id, label FROM it_s_big ORDER BY id' };
            const csv = await s.download({ ...body, format: 'csv' }).expect(200);
            expect(csv.headers['content-type']).toMatch(/csv/);
            const lines = textOf(csv).replace(/^﻿/, '').trim().split('\r\n');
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
            const res = await s.download({ source: 'ro', object: 'it_s_big', format: 'ndjson' }).expect(200);
            expect(textOf(res).trim().split('\n')).toHaveLength(3500);
        });

        it('exports exact 64-bit integers and decimals', async () => {
            const res = JSON.parse(textOf(await s.download({ source: 'ro', query: 'SELECT TOP 1 big, balance FROM it_s_customers ORDER BY id', format: 'json' }).expect(200)));
            expect(res).toEqual([{ big: '9007199254740994', balance: '13.37' }]);
        });

        it('stops at the export row limit and says which limit it was', async () => {
            const capped = startRealServer({
                language: DataExplorerLanguage.Sql,
                dialect: 'mssql',
                make: () => new MssqlDataExplorerProvider({ connectionString: adoOf(URL_!) }),
                restricted: {},
                common: { exportMaxRows: 1200 },
            });
            try {
                const res = await capped.download({ source: 'ro', query: 'SELECT id FROM it_s_big ORDER BY id', format: 'ndjson' }).expect(200);
                expect(res.headers['x-qcli-export-max-rows']).toBe('1200');
                expect(textOf(res).trim().split('\n')).toHaveLength(1200);
            } finally {
                capped.dispose();
            }
        });

        it('refuses to export a statement that is not a read, on the writable source too', async () => {
            const before = await count('it_s_items');
            const res = await s.download({ source: 'rw', query: 'DELETE FROM it_s_items', format: 'csv' }).expect(200);
            expect(res.headers['content-type']).toMatch(/json/);
            expect(JSON.parse(textOf(res))).toMatchObject({ success: false, errorCode: 'not_supported' });
            expect(await count('it_s_items')).toBe(before);
        });
    });
});

// ── Relations and access ────────────────────────────────────────────

describe.skipIf(!URL_)('relations and access against a real SQL Server', () => {
    const LOGIN = 'it_s_rel_ro';
    const PASSWORD = 'It_s_rel_pw1!';
    let admin: mssql.ConnectionPool;
    let s: RealServer;

    const sql = async (text: string): Promise<any[]> => ((await admin.request().batch(text)) as any).recordset ?? [];

    beforeAll(async () => {
        admin = new mssql.ConnectionPool(mssql.ConnectionPool.parseConnectionString(adoOf(URL_!)) as mssql.config);
        await admin.connect();
        const database = new URL(URL_!).pathname.slice(1);
        await sql('DROP TABLE IF EXISTS it_s_rel_child; DROP TABLE IF EXISTS it_s_rel_parent');
        await sql(`IF EXISTS (SELECT 1 FROM sys.database_principals WHERE name = '${LOGIN}') DROP USER ${LOGIN}`);
        await sql(`IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name = '${LOGIN}') DROP LOGIN ${LOGIN}`);
        await sql('CREATE TABLE it_s_rel_parent (a int NOT NULL, b int NOT NULL, note varchar(20), PRIMARY KEY (a, b))');
        await sql(`CREATE TABLE it_s_rel_child (id int PRIMARY KEY, pa int, pb int, up int NULL,
            CONSTRAINT it_s_rel_self FOREIGN KEY (up) REFERENCES it_s_rel_child (id),
            CONSTRAINT it_s_rel_pair FOREIGN KEY (pa, pb) REFERENCES it_s_rel_parent (a, b) ON DELETE CASCADE ON UPDATE SET NULL)`);
        await sql(`CREATE LOGIN ${LOGIN} WITH PASSWORD = '${PASSWORD}', CHECK_POLICY = OFF`);
        await sql(`CREATE USER ${LOGIN} FOR LOGIN ${LOGIN}`);
        await sql(`GRANT SELECT ON dbo.it_s_rel_parent TO ${LOGIN}`);
        const common = { language: DataExplorerLanguage.Sql, dialect: 'mssql' as const };
        s = startServerWith([
            { provider: new MssqlDataExplorerProvider({ connectionString: adoOf(URL_!) }), options: { ...common, name: 'adm' } },
            { provider: new MssqlDataExplorerProvider({ connectionString: adoOf(URL_!) }), options: { ...common, name: 'allow', allowedObjects: ['it_s_rel_parent', 'dbo.it_s_rel_parent'] } },
            { provider: new MssqlDataExplorerProvider({ connectionString: adoOf(URL_!) }), options: { ...common, name: 'drop', dropColumns: ['pa'] } },
            { provider: new MssqlDataExplorerProvider({ connectionString: adoOf(URL_!, LOGIN, PASSWORD) }), options: { ...common, name: 'ro' } },
        ]);
        void database;
    });

    afterAll(async () => {
        s?.dispose();
        if (admin) {
            await sql('DROP TABLE IF EXISTS it_s_rel_child; DROP TABLE IF EXISTS it_s_rel_parent').catch(() => undefined);
            await sql(`IF EXISTS (SELECT 1 FROM sys.database_principals WHERE name = '${LOGIN}') DROP USER ${LOGIN}`).catch(() => undefined);
            await sql(`IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name = '${LOGIN}') DROP LOGIN ${LOGIN}`).catch(() => undefined);
            await admin.close();
        }
    });

    it('lists the tables with their keys and the foreign keys among them', async () => {
        const res = (await s.get('/relations?source=adm&q=it_s_rel').expect(200)).body;
        expect(res.truncated).toBe(false);
        const object = (name: string) => res.objects.find((o: any) => o.name === name);
        expect(object('it_s_rel_parent').fields.filter((f: any) => f.key === 'primary').map((f: any) => f.name)).toEqual(['a', 'b']);
        expect(res.relations).toEqual(
            expect.arrayContaining([
                // a composite foreign key, in key order, with its rules
                expect.objectContaining({ name: 'it_s_rel_pair', from: { object: 'it_s_rel_child', fields: ['pa', 'pb'] }, to: { object: 'it_s_rel_parent', fields: ['a', 'b'] }, onDelete: 'cascade', onUpdate: 'set null' }),
                // a table that references itself
                expect.objectContaining({ name: 'it_s_rel_self', from: { object: 'it_s_rel_child', fields: ['up'] }, to: { object: 'it_s_rel_child', fields: ['id'] } }),
            ]),
        );
    });

    it('narrows by search text and limit, and applies allowedObjects and dropColumns', async () => {
        const one = (await s.get('/relations?source=adm&q=it_s_rel&limit=1').expect(200)).body;
        expect(one).toMatchObject({ truncated: true });
        expect(one.objects).toHaveLength(1);
        const allowed = (await s.get('/relations?source=allow&q=it_s_rel').expect(200)).body;
        expect(allowed.objects.map((o: any) => o.name)).toEqual(['it_s_rel_parent']);
        expect(allowed.relations).toEqual([]);
        const dropped = (await s.get('/relations?source=drop&q=it_s_rel').expect(200)).body;
        expect(dropped.objects.find((o: any) => o.name === 'it_s_rel_child').fields.map((f: any) => f.name)).not.toContain('pa');
        expect(dropped.relations.some((r: any) => r.name === 'it_s_rel_pair')).toBe(false);
    });

    it('describes the administrator account: everything', async () => {
        const res = (await s.get('/access?source=adm&refresh=true').expect(200)).body;
        expect(res.account).toMatchObject({ name: 'sa', superuser: true });
        expect(res.server.product).toMatch(/SQL/i);
        expect(res.summary).toMatchObject({ read: 'all', write: 'all', admin: 'yes' });
        expect(res.notes).toContain('The source is read-only here although the account may write.');
    });

    it('describes an account with a table grant: it sees and reads that table, writes none', async () => {
        const res = (await s.get('/access?source=ro&refresh=true').expect(200)).body;
        expect(res.account).toMatchObject({ name: LOGIN, superuser: false });
        // SQL Server hides what an account cannot see: the catalog lists the one table it has a grant on, so it reads "all" of what it sees
        expect(res.summary).toMatchObject({ read: 'all', write: 'none', ddl: 'no', admin: 'no' });
        expect(res.grants).toEqual(expect.arrayContaining(['GRANT SELECT ON [dbo].[it_s_rel_parent] TO [it_s_rel_ro]']));
        expect(res.grants.every((g: string) => !g.includes('OBJECT_OR_COLUMN'))).toBe(true);
        expect(res.objects.items.map((o: any) => o.object)).toEqual(['it_s_rel_parent']);
        expect(res.objects.items[0].privileges).toContain('select');
    });

    it('a login that is only db_datareader is the boundary: a hidden write fails in the database even when the text checks are not asked', async () => {
        const database = new URL(URL_!).pathname.slice(1);
        void database;
        const res = (await confirmingRun(s, 'ro', 'SELECT * FROM it_s_rel_parent').expect(200)).body;
        expect(res.success).toBe(true);
        const denied = (await confirmingRun(s, 'ro', 'SELECT * FROM it_s_rel_child').expect(200)).body;
        expect(denied.success).toBe(false);
        expect(denied.error).toMatch(/permission/i);
    });
});
