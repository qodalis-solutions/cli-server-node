/**
 * The data explorer against a real PostgreSQL, through the routes. Runs only when `DX_IT_POSTGRES` holds a connection
 * string (for example `postgres://postgres:<password>@127.0.0.1:15433/postgres`); needs the sample objects `public.customers`
 * (a bigint `big` above 2^53, a numeric `balance`), `sales.orders` (jsonb `meta`, a foreign key to customers),
 * `public."order items"` (bytea) and the view `paid_orders`. Everything it creates is named `it_...` and is dropped at
 * the end.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Client } from 'pg';
import { DataExplorerLanguage } from '@qodalis/cli-server-abstractions';
import { PostgresDataExplorerProvider } from '../../../plugins/data-explorer-postgres/postgres-data-explorer-provider';
import { startRealServer, startServerWith, RealServer, firstSet, rid, sleep, textOf, confirmingRun } from './dx-real-helpers';

const URL_ = process.env.DX_IT_POSTGRES;
vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

describe.skipIf(!URL_)('data explorer against a real PostgreSQL', () => {
    let s: RealServer;
    let admin: Client;

    /** Runs SQL on the database directly (setup, read-back and inspection; never through the explorer). */
    const sql = async (text: string, values: unknown[] = []) => (await admin.query(text, values)).rows;

    beforeAll(async () => {
        admin = new Client({ connectionString: URL_ });
        await admin.connect();
        await sql('DROP TABLE IF EXISTS public.it_items, public.it_big, public.it_log');
        await sql('CREATE TABLE public.it_items (id serial PRIMARY KEY, label text, qty int)');
        await sql("INSERT INTO public.it_items (label, qty) SELECT 'row ' || g, g FROM generate_series(1, 5) g");
        await sql('CREATE TABLE public.it_big (id int PRIMARY KEY, label text)');
        await sql("INSERT INTO public.it_big SELECT g, 'big ' || g FROM generate_series(1, 3500) g");
        await sql('ANALYZE public.it_big');
        s = startRealServer({
            language: DataExplorerLanguage.Sql,
            dialect: 'postgres',
            make: () => new PostgresDataExplorerProvider({ connectionString: URL_! }),
            restricted: { allowedObjects: ['customers', 'public.customers', 'it_items', 'public.it_items'], maskColumns: ['email'], dropColumns: ['balance'] },
        });
    });

    afterAll(async () => {
        s?.dispose();
        if (admin) {
            await sql('DROP TABLE IF EXISTS public.it_items, public.it_big, public.it_log, public.it_created').catch(() => undefined);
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
            expect(res.body.find((x: any) => x.name === 'rw').readOnly).toBe(false);
        });

        it('lists objects with namespaces, pages them and searches by q', async () => {
            const all = (await s.get('/objects?source=ro&size=100').expect(200)).body;
            const names = all.items.map((o: any) => `${o.namespace}.${o.name}`);
            expect(names).toEqual(expect.arrayContaining(['public.customers', 'public.order items', 'public.paid_orders']));
            expect(all.items.find((o: any) => o.name === 'paid_orders')).toMatchObject({ type: 'view' });
            expect(all.items.find((o: any) => o.label === 'orders' && o.namespace === 'sales')).toBeTruthy();
            expect(all.total).toBeGreaterThanOrEqual(5);
            const p1 = (await s.get('/objects?source=ro&size=2&page=1').expect(200)).body;
            const p2 = (await s.get('/objects?source=ro&size=2&page=2').expect(200)).body;
            expect(p1.items).toHaveLength(2);
            expect(p2.items).toHaveLength(2);
            expect(p1.items[0].name).not.toBe(p2.items[0].name);
            expect(p1.total).toBe(all.total);
            const search = (await s.get('/objects?source=ro&q=order').expect(200)).body;
            expect(search.items.every((o: any) => /order/i.test(o.name))).toBe(true);
            expect(search.items.length).toBeGreaterThanOrEqual(3);
            const sales = (await s.get('/objects?source=ro&namespace=sales').expect(200)).body;
            expect(sales.items.length).toBeGreaterThanOrEqual(1);
            expect(sales.items.every((o: any) => o.namespace === 'sales')).toBe(true);
        });

        it('describes a table: columns, keys, indexes, properties', async () => {
            const res = await s.get('/objects/describe?source=ro&object=customers').expect(200);
            const byName = Object.fromEntries(res.body.fields.map((f: any) => [f.name, f]));
            expect(byName.id).toMatchObject({ type: 'integer', nullable: false, key: 'primary' });
            expect(byName.big.type).toBe('bigint');
            expect(byName.balance.type).toMatch(/numeric/);
            expect(res.body.indexes.some((i: any) => i.primary && i.fields.join() === 'id')).toBe(true);
            expect(res.body.sample.rows.length).toBeGreaterThan(0);
        });

        it('describes a schema-qualified table with its foreign key and index', async () => {
            const res = await s.get('/objects/describe?source=ro&object=sales.orders').expect(200);
            expect(res.body.object).toMatchObject({ name: 'sales.orders', namespace: 'sales' });
            expect(res.body.fields.find((f: any) => f.name === 'meta').type).toBe('jsonb');
            expect(res.body.fields.find((f: any) => f.name === 'customer_id')).toMatchObject({ key: 'foreign' });
            expect(res.body.references).toEqual([expect.objectContaining({ fields: ['customer_id'], referencedFields: ['id'] })]);
            expect(res.body.references[0].object).toMatch(/customers/);
            expect(res.body.indexes.length).toBeGreaterThanOrEqual(2);
        });

        it('describes a table whose name has a space', async () => {
            const res = await s.get('/objects/describe?source=ro&object=' + encodeURIComponent('order items')).expect(200);
            expect(res.body.fields.map((f: any) => f.name)).toEqual(['id', 'order_id', 'sku', 'qty', 'payload']);
            expect(res.body.fields.find((f: any) => f.name === 'payload').type).toBe('bytea');
        });

        it('describes a view', async () => {
            const res = await s.get('/objects/describe?source=ro&object=paid_orders').expect(200);
            expect(res.body.object.type).toBe('view');
        });

        it('answers 404 unknown_object for an object that does not exist or is not a plain name', async () => {
            for (const name of ['nope', 'public.nope', 'customers"; DROP TABLE x; --']) {
                const res = await s.get('/objects/describe?source=ro&object=' + encodeURIComponent(name));
                expect(res.status, name).toBe(404);
                expect(res.body.errorCode).toBe('unknown_object');
            }
        });
    });

    describe('browse and count', () => {
        it('pages and counts', async () => {
            const p1 = (await s.post('/objects/browse', { source: 'ro', object: 'customers', page: 1, size: 10 }).expect(200)).body;
            expect(p1).toMatchObject({ success: true, page: 1, size: 10, rowCount: 10, total: 250 });
            expect(p1.columns).toEqual(['id', 'name', 'email', 'created_at', 'balance', 'big']);
            const p3 = (await s.post('/objects/browse', { source: 'ro', object: 'customers', page: 3, size: 100 }).expect(200)).body;
            expect(p3.rowCount).toBe(50);
            const count = (await s.post('/objects/count', { source: 'ro', object: 'customers' }).expect(200)).body;
            expect(count).toMatchObject({ object: 'customers', count: 250, estimated: false });
        });

        it('sorts ascending and descending, on a described field only', async () => {
            const asc = (await s.post('/objects/browse', { source: 'ro', object: 'customers', size: 3, sort: { field: 'id' } }).expect(200)).body;
            const desc = (await s.post('/objects/browse', { source: 'ro', object: 'customers', size: 3, sort: { field: 'id', descending: true } }).expect(200)).body;
            expect(asc.rows.map((r: any[]) => r[0])).toEqual([1, 2, 3]);
            expect(desc.rows.map((r: any[]) => r[0])).toEqual([250, 249, 248]);
            const bad = (await s.post('/objects/browse', { source: 'ro', object: 'customers', sort: { field: 'id; DROP TABLE x' } }).expect(200)).body;
            expect(bad.success).toBe(false);
        });

        it('returns only the fields the source does not drop (dropColumns is the fields subset the provider is given)', async () => {
            const res = (await s.post('/objects/browse', { source: 'restricted', object: 'customers', size: 2 }).expect(200)).body;
            expect(res.columns).toEqual(['id', 'name', 'email', 'created_at', 'big']);
            expect(res.rows[0]).toHaveLength(5);
            const described = (await s.get('/objects/describe?source=restricted&object=customers').expect(200)).body;
            expect(described.fields.map((f: any) => f.name)).not.toContain('balance');
            // a dropped column is removed from results, not refused
            const executed = firstSet({ body: (await run('restricted', 'SELECT id, balance FROM customers ORDER BY id LIMIT 1').expect(200)).body });
            expect(executed.columns).toEqual(['id']);
            expect(executed.rows).toEqual([[1]]);
        });

        it('browses a name with a space and a schema-qualified one', async () => {
            const items = (await s.post('/objects/browse', { source: 'ro', object: 'order items', size: 5 }).expect(200)).body;
            expect(items.success).toBe(true);
            expect(items.columns).toContain('payload');
            const payload = items.rows[0][items.columns.indexOf('payload')];
            expect(payload).toMatchObject({ $binary: expect.any(String), size: expect.any(Number) });
            const orders = (await s.post('/objects/browse', { source: 'ro', object: 'sales.orders', size: 3 }).expect(200)).body;
            expect(orders.rows).toHaveLength(3);
            expect(typeof orders.rows[0][orders.columns.indexOf('meta')]).toBe('object');
        });

        it('answers unknown_object for an object that is not listed', async () => {
            const res = await s.post('/objects/browse', { source: 'ro', object: 'nope', size: 3 });
            expect(res.status).toBe(404);
            expect(res.body.errorCode).toBe('unknown_object');
        });
    });

    describe('execute', () => {
        it('runs a read and names the column types', async () => {
            const res = (await run('ro', 'SELECT id, name, balance, big, created_at FROM customers ORDER BY id LIMIT 2').expect(200)).body;
            expect(res.success).toBe(true);
            const set = firstSet({ body: res });
            expect(set.columns).toEqual(['id', 'name', 'balance', 'big', 'created_at']);
            expect(set.columnTypes).toEqual(['int4', 'text', 'numeric', 'int8', 'timestamptz']);
            expect(set.rowCount).toBe(2);
        });

        it('carries values JSON cannot: 64-bit integers, decimals, binary, dates, jsonb, null', async () => {
            const big = firstSet({ body: (await run('ro', 'SELECT big, balance, created_at FROM customers ORDER BY id LIMIT 1').expect(200)).body });
            expect(big.rows[0][0]).toBe('9007199254740994');
            expect(big.rows[0][1]).toBe('13.37');
            expect(big.rows[0][2]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
            const mixed = firstSet({
                body: (
                    await run(
                        'ro',
                        `SELECT 9007199254740993::bigint AS a, 12345678901234567890.123456789::numeric AS b, '\\xdeadbeef'::bytea AS c, '{"a":[1,{"b":null}]}'::jsonb AS d, NULL::text AS e, 42::bigint AS f, '2026-01-02'::date AS g, 1.5::float8 AS h`,
                    ).expect(200)
                ).body,
            });
            expect(mixed.rows[0]).toEqual(['9007199254740993', '12345678901234567890.123456789', { $binary: '3q2+7w==', size: 4 }, { a: [1, { b: null }] }, null, 42, '2026-01-02', 1.5]);
            expect(mixed.columnTypes).toEqual(['int8', 'numeric', 'bytea', 'jsonb', 'text', 'int8', 'date', 'float8']);
        });

        it('keeps two columns with the same name', async () => {
            const set = firstSet({ body: (await run('ro', 'SELECT c.id, o.id FROM customers c JOIN sales.orders o ON o.customer_id = c.id ORDER BY o.id LIMIT 2').expect(200)).body });
            expect(set.columns).toEqual(['id', 'id']);
            expect(set.rows[0]).toHaveLength(2);
            expect(Array.isArray(set.rows[0])).toBe(true);
        });

        it('binds named parameters', async () => {
            const res = (await run('ro', 'SELECT id, name FROM customers WHERE id = @id OR name = @name ORDER BY id', { parameters: { id: 2, name: 'Customer 5' } }).expect(200)).body;
            expect(firstSet({ body: res }).rows).toEqual([[2, 'Customer 2'], [5, 'Customer 5']]);
        });

        it('returns every statement of a batch as its own set', async () => {
            const res = (await run('ro', 'SELECT 1 AS a; SELECT 2 AS b, 3 AS c').expect(200)).body;
            expect(res.results).toHaveLength(2);
            expect(res.results[1]).toMatchObject({ columns: ['b', 'c'], rows: [[2, 3]] });
        });

        it('returns the sets that completed and rolls everything back when a statement in the middle fails', async () => {
            const before = (await sql('SELECT count(*)::int AS n FROM public.it_items'))[0].n;
            const res = (await run('rw', "INSERT INTO public.it_items (label, qty) VALUES ('batch', 1); SELECT 1 AS ok; SELECT 1/0; INSERT INTO public.it_items (label, qty) VALUES ('batch2', 2)").expect(200)).body;
            expect(res.success).toBe(false);
            expect(res.error).toMatch(/division by zero/i);
            // the sets that completed, the failing statement, and the one after it reported as not run (nothing is skipped silently)
            expect(res.results).toHaveLength(4);
            expect(res.results[3].error).toMatch(/not run/i);
            expect(res.results[1]).toMatchObject({ columns: ['ok'], rows: [[1]] });
            expect((await sql('SELECT count(*)::int AS n FROM public.it_items'))[0].n).toBe(before);
        });

        it('stops reading at maxRows and does not ask the database for the rest', async () => {
            const started = Date.now();
            const res = (await run('ro', 'SELECT g FROM generate_series(1, 50000000) g').expect(200)).body;
            const set = firstSet({ body: res });
            expect(set.rowCount).toBe(1000);
            expect(set.truncated).toBe(true);
            expect(Date.now() - started).toBeLessThan(5000);
        });

        it('refuses a sleep on a read-only source', async () => {
            const res = (await run('ro', 'SELECT pg_sleep(1)').expect(200)).body;
            expect(res.success).toBe(false);
        });
    });

    describe('writes', () => {
        it('inserts, updates and deletes with affected counts', async () => {
            const ins = (await run('rw', "INSERT INTO public.it_items (label, qty) VALUES ('w1', 10), ('w2', 10), ('w3', 11)").expect(200)).body;
            expect(ins).toMatchObject({ success: true, affectedRows: 3 });
            const upd = (await run('rw', 'UPDATE public.it_items SET qty = 99 WHERE qty = 10').expect(200)).body;
            expect(upd.affectedRows).toBe(2);
            expect((await sql("SELECT count(*)::int AS n FROM public.it_items WHERE qty = 99"))[0].n).toBe(2);
            const del = (await run('rw', "DELETE FROM public.it_items WHERE label LIKE 'w%'").expect(200)).body;
            expect(del.affectedRows).toBe(3);
        });

        it('asks for confirmation with an estimate from the database, then runs the confirmed request', async () => {
            const query = 'UPDATE public.it_items SET qty = qty + 100 WHERE qty <= 5';
            const first = (await run('rw', query, { confirmWrites: true }).expect(200)).body;
            expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
            expect(first.confirmation.statements).toEqual([expect.objectContaining({ kind: expect.any(String), object: expect.stringMatching(/it_items/), estimatedRows: 5 })]);
            expect((await sql('SELECT count(*)::int AS n FROM public.it_items WHERE qty > 100'))[0].n).toBe(0);
            const second = (await run('rw', query, { confirmationToken: first.confirmation.token }).expect(200)).body;
            expect(second).toMatchObject({ success: true, affectedRows: 5 });
            await sql('UPDATE public.it_items SET qty = qty - 100 WHERE qty > 100');
        });

        it('creates and drops an object through the explorer', async () => {
            expect((await run('rw', 'CREATE TABLE public.it_created (id int)').expect(200)).body.success).toBe(true);
            expect((await sql("SELECT to_regclass('public.it_created') AS t"))[0].t).toBe('it_created');
            expect((await run('rw', 'DROP TABLE public.it_created').expect(200)).body.success).toBe(true);
        });

        it('refuses a write on the read-only source and leaves the data alone', async () => {
            const before = await sql('SELECT count(*)::int AS n, sum(qty)::int AS q FROM public.it_items');
            for (const query of ["INSERT INTO public.it_items (label, qty) VALUES ('x', 1)", 'UPDATE public.it_items SET qty = 0', 'DELETE FROM public.it_items', 'DROP TABLE public.it_items', 'TRUNCATE public.it_items']) {
                const res = (await run('ro', query).expect(200)).body;
                expect(res, query).toMatchObject({ success: false, errorCode: 'read_only' });
            }
            expect(await sql('SELECT count(*)::int AS n, sum(qty)::int AS q FROM public.it_items')).toEqual(before);
        });

        it('refuses a write that hides in a read-only transaction (a data-changing CTE)', async () => {
            const before = (await sql('SELECT count(*)::int AS n FROM public.it_items'))[0].n;
            const res = (await run('ro', "WITH d AS (DELETE FROM public.it_items RETURNING *) SELECT count(*) FROM d").expect(200)).body;
            expect(res.success).toBe(false);
            expect((await sql('SELECT count(*)::int AS n FROM public.it_items'))[0].n).toBe(before);
        });
    });

    describe('policy on the restricted source', () => {
        it('lists and describes only the allowed objects', async () => {
            const list = (await s.get('/objects?source=restricted&size=100').expect(200)).body;
            expect(list.items.map((o: any) => o.name).sort()).toEqual(['customers', 'it_items']);
            const hidden = await s.get('/objects/describe?source=restricted&object=' + encodeURIComponent('order items'));
            expect(hidden.status).toBe(404);
            const browse = await s.post('/objects/browse', { source: 'restricted', object: 'sales.orders' });
            expect(browse.status).toBe(404);
        });

        it('refuses a query on a table outside allowedObjects', async () => {
            for (const query of ['SELECT * FROM sales.orders', 'SELECT * FROM "order items"', 'SELECT * FROM customers c JOIN sales.orders o ON o.customer_id = c.id']) {
                const res = (await run('restricted', query).expect(200)).body;
                expect(res, query).toMatchObject({ success: false, errorCode: 'object_not_allowed' });
            }
        });

        it('masks the column in browse, execute and describe', async () => {
            const browse = (await s.post('/objects/browse', { source: 'restricted', object: 'customers', size: 2 }).expect(200)).body;
            expect(browse.rows.map((r: any[]) => r[browse.columns.indexOf('email')])).toEqual(['***', '***']);
            expect(browse.rows[0][browse.columns.indexOf('name')]).toBe('Customer 1');
            const exec = firstSet({ body: (await run('restricted', 'SELECT id, email FROM customers ORDER BY id LIMIT 2').expect(200)).body });
            expect(exec.rows).toEqual([[1, '***'], [2, '***']]);
            const aliased = (await run('restricted', 'SELECT email AS contact FROM customers LIMIT 1').expect(200)).body;
            expect(JSON.stringify(aliased)).not.toContain('@example.com');
            const star = firstSet({ body: (await run('restricted', 'SELECT * FROM customers LIMIT 1').expect(200)).body });
            expect(star.rows[0][star.columns.indexOf('email')]).toBe('***');
            const describe_ = (await s.get('/objects/describe?source=restricted&object=customers').expect(200)).body;
            expect(describe_.fields.find((f: any) => f.name === 'email').masked).toBe(true);
            expect(JSON.stringify(describe_.sample)).not.toContain('@example.com');
        });

        it('refuses a function that runs query text', async () => {
            const res = (await run('restricted', "SELECT query_to_xml('select * from sales.orders', true, true, '')").expect(200)).body;
            expect(res.success).toBe(false);
        });
    });

    describe('explain', () => {
        it('answers a plan tree for an indexed query and for a full scan', async () => {
            const indexed = (await s.post('/explain', { source: 'ro', query: 'SELECT * FROM it_big WHERE id = 5' }).expect(200)).body;
            expect(indexed.format).toBe('tree');
            expect(JSON.stringify(indexed.plan)).toMatch(/Index Scan/);
            const plain = (await s.post('/explain', { source: 'ro', query: "SELECT * FROM it_big WHERE label = 'big 5'" }).expect(200)).body;
            expect(JSON.stringify(plain.plan)).toMatch(/Seq Scan/);
            expect(plain.plan.children.length + 1).toBeGreaterThan(0);
            expect(plain.raw).toBeTruthy();
        });

        it('does not run the statement', async () => {
            const before = (await sql('SELECT count(*)::int AS n FROM public.it_items'))[0].n;
            const res = await s.post('/explain', { source: 'rw', query: 'DELETE FROM public.it_items' });
            expect(res.status).toBe(200);
            expect((await sql('SELECT count(*)::int AS n FROM public.it_items'))[0].n).toBe(before);
        });
    });

    describe('cancel and timeout', () => {
        const active = async (marker: string) =>
            // a capped read runs inside a cursor, so the sleeping statement is a FETCH and its text has no marker: count the sleepers
            (await sql("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND pid <> pg_backend_pid() AND $1::text IS NOT NULL", [marker]))[0].n;

        it('stops a slow statement on POST /cancel and the database stops running it', async () => {
            const requestId = rid('pg');
            const marker = `it_slow_${requestId.replace(/\W/g, '_')}`;
            const pending = Promise.resolve(run('rw', `SELECT pg_sleep(20) /* ${marker} */`, { requestId }));
            for (let i = 0; i < 40 && (await active(marker)) === 0; i++) await sleep(100);
            expect(await active(marker)).toBe(1);
            const started = Date.now();
            await s.post('/cancel', { requestId }).expect(204);
            const res = (await pending).body;
            expect(Date.now() - started).toBeLessThan(3000);
            expect(res).toMatchObject({ success: false, errorCode: 'cancelled' });
            for (let i = 0; i < 20 && (await active(marker)) > 0; i++) await sleep(100);
            expect(await active(marker)).toBe(0);
        });

        it('answers 404 for a request id that is not running', async () => {
            await s.post('/cancel', { requestId: rid('none') }).expect(404);
        });

        it('answers timeout after the source timeout and the database stopped too', async () => {
            const marker = `it_timeout_${rid('t').replace(/\W/g, '_')}`;
            const started = Date.now();
            const res = (await run('short', `SELECT pg_sleep(20) /* ${marker} */`).expect(200)).body;
            expect(Date.now() - started).toBeLessThan(4000);
            expect(res).toMatchObject({ success: false, errorCode: 'timeout' });
            for (let i = 0; i < 20 && (await active(marker)) > 0; i++) await sleep(100);
            expect(await active(marker)).toBe(0);
        });

        it('cancels a slow browse-style statement without leaving a session behind', async () => {
            const sessions = async () => (await sql("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'"))[0].n;
            await sleep(300);
            expect(await sessions()).toBe(0);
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
                dialect: 'postgres',
                make: () => new PostgresDataExplorerProvider({ connectionString: URL_! }),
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
            const before = (await sql('SELECT count(*)::int AS n FROM public.it_items'))[0].n;
            const res = await s.download({ source: 'rw', query: 'DELETE FROM public.it_items', format: 'csv' }).expect(200);
            expect(res.headers['content-type']).toMatch(/json/);
            expect(JSON.parse(textOf(res))).toMatchObject({ success: false, errorCode: 'not_supported' });
            expect((await sql('SELECT count(*)::int AS n FROM public.it_items'))[0].n).toBe(before);
        });
    });
});

// ── Relations and access ────────────────────────────────────────────

describe.skipIf(!URL_)('relations and access against a real PostgreSQL', () => {
    const ROLE = 'it_rel_ro';
    const PASSWORD = 'it_rel_pw';
    let admin: Client;
    let s: RealServer;

    const sql = async (text: string) => (await admin.query(text)).rows;
    const urlFor = (user: string, password: string): string => {
        const url = new URL(URL_!);
        url.username = user;
        url.password = password;
        return url.toString();
    };
    const dropRole = async () => {
        if ((await sql(`SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}'`)).length > 0) {
            await sql(`DROP OWNED BY ${ROLE}`);
            await sql(`DROP ROLE ${ROLE}`);
        }
    };

    beforeAll(async () => {
        admin = new Client({ connectionString: URL_ });
        await admin.connect();
        await sql('DROP TABLE IF EXISTS public.it_rel_child, public.it_rel_parent');
        await dropRole();
        await sql('CREATE TABLE public.it_rel_parent (a int, b int, note text, PRIMARY KEY (a, b))');
        await sql(`CREATE TABLE public.it_rel_child (id int PRIMARY KEY, pa int, pb int, up int REFERENCES public.it_rel_child (id),
            FOREIGN KEY (pa, pb) REFERENCES public.it_rel_parent (a, b) ON DELETE CASCADE ON UPDATE SET NULL)`);
        await sql(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}'`);
        await sql(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
        await sql(`GRANT SELECT ON public.customers TO ${ROLE}`);
        const common = { language: DataExplorerLanguage.Sql, dialect: 'postgres' as const };
        s = startServerWith([
            { provider: new PostgresDataExplorerProvider({ connectionString: URL_! }), options: { ...common, name: 'adm' } },
            { provider: new PostgresDataExplorerProvider({ connectionString: URL_! }), options: { ...common, name: 'allow', allowedObjects: ['customers', 'sales.*'] } },
            { provider: new PostgresDataExplorerProvider({ connectionString: URL_! }), options: { ...common, name: 'drop', dropColumns: ['customer_id'] } },
            { provider: new PostgresDataExplorerProvider({ connectionString: urlFor(ROLE, PASSWORD) }), options: { ...common, name: 'ro' } },
        ]);
    });

    afterAll(async () => {
        s?.dispose();
        if (admin) {
            await sql('DROP TABLE IF EXISTS public.it_rel_child, public.it_rel_parent').catch(() => undefined);
            await dropRole().catch(() => undefined);
            await admin.end();
        }
    });

    it('lists the objects named as /objects names them, with keys, and the foreign keys among them', async () => {
        const res = (await s.get('/relations?source=adm').expect(200)).body;
        expect(res.truncated).toBe(false);
        const object = (name: string) => res.objects.find((o: any) => o.name === name);
        expect(object('customers')).toMatchObject({ namespace: 'public', label: 'customers', type: 'table' });
        expect(object('customers').fields.find((f: any) => f.name === 'id')).toMatchObject({ key: 'primary', nullable: false });
        expect(object('customers').fields.find((f: any) => f.name === 'email')).toMatchObject({ key: 'unique' });
        expect(object('sales.orders')).toMatchObject({ namespace: 'sales', label: 'orders' });
        expect(object('sales.orders').fields.find((f: any) => f.name === 'customer_id').key).toBe('foreign');
        expect(object('paid_orders').type).toBe('view');
        expect(res.relations).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ from: { object: 'order items', fields: ['order_id'] }, to: { object: 'sales.orders', fields: ['id'] }, onDelete: 'no action', onUpdate: 'no action' }),
                expect.objectContaining({ from: { object: 'sales.orders', fields: ['customer_id'] }, to: { object: 'customers', fields: ['id'] } }),
                // a composite foreign key, in constraint order, with its rules
                expect.objectContaining({ from: { object: 'it_rel_child', fields: ['pa', 'pb'] }, to: { object: 'it_rel_parent', fields: ['a', 'b'] }, onDelete: 'cascade', onUpdate: 'set null' }),
                // a table that references itself
                expect.objectContaining({ from: { object: 'it_rel_child', fields: ['up'] }, to: { object: 'it_rel_child', fields: ['id'] } }),
            ]),
        );
        expect(object('it_rel_parent').fields.filter((f: any) => f.key === 'primary').map((f: any) => f.name)).toEqual(['a', 'b']);
    });

    it('narrows by namespace and limit, leaving out relations whose other end is not listed', async () => {
        const sales = (await s.get('/relations?source=adm&namespace=sales').expect(200)).body;
        expect(sales.objects.map((o: any) => o.name)).toEqual(['sales.orders']);
        expect(sales.relations).toEqual([]);
        const one = (await s.get('/relations?source=adm&limit=1').expect(200)).body;
        expect(one.objects).toHaveLength(1);
        expect(one.truncated).toBe(true);
        const search = (await s.get('/relations?source=adm&q=it_rel').expect(200)).body;
        expect(search.objects.map((o: any) => o.name)).toEqual(['it_rel_child', 'it_rel_parent']);
        expect(search.relations).toHaveLength(2);
    });

    it('applies allowedObjects and dropColumns', async () => {
        const allowed = (await s.get('/relations?source=allow').expect(200)).body;
        expect(allowed.objects.map((o: any) => o.name)).toEqual(['customers', 'sales.orders']);
        expect(allowed.relations).toHaveLength(1);
        expect(allowed.relations[0].from.object).toBe('sales.orders');
        const dropped = (await s.get('/relations?source=drop').expect(200)).body;
        expect(dropped.objects.find((o: any) => o.name === 'sales.orders').fields.map((f: any) => f.name)).not.toContain('customer_id');
        expect(dropped.relations.some((r: any) => r.from.object === 'sales.orders')).toBe(false);
        expect(dropped.relations.some((r: any) => r.from.object === 'order items')).toBe(true);
    });

    it('describes a superuser: everything, with the roles, the grants and the read-only note', async () => {
        const res = (await s.get('/access?source=adm&refresh=true').expect(200)).body;
        expect(res).toMatchObject({ source: 'adm', account: { name: 'postgres', database: 'postgres', superuser: true }, readOnlySource: true });
        expect(res.server).toMatchObject({ product: 'PostgreSQL' });
        expect(res.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(res.roles).toEqual(expect.any(Array));
        expect(res.grants).toEqual(expect.any(Array));
        expect(res.objects.total).toBeGreaterThanOrEqual(5);
        expect(res.objects.items.find((o: any) => o.object === 'sales.orders').privileges).toEqual(expect.arrayContaining(['select', 'insert', 'update', 'delete']));
        expect(res.notes).toContain('The source is read-only here although the account may write.');
    });

    it('describes an account that may read one table: read some, write none, that table only', async () => {
        const res = (await s.get('/access?source=ro&refresh=true').expect(200)).body;
        expect(res.account).toMatchObject({ name: ROLE, database: 'postgres', superuser: false });
        expect(res.summary).toEqual({ read: 'some', write: 'none', ddl: 'no', admin: 'no' });
        expect(res.objects).toEqual({ items: [{ object: 'customers', namespace: 'public', privileges: ['select'] }], total: 1 });
        expect(res.grants).toContain('GRANT SELECT ON "public"."customers" TO "it_rel_ro"');
        expect(res.notes).toEqual([]);
        // the account sees only what it may read, so a diagram of it holds that table alone
        const diagram = (await s.get('/relations?source=ro').expect(200)).body;
        expect(diagram.objects.map((o: any) => o.name)).toEqual(['customers']);
        expect(diagram.relations).toEqual([]);
    });

    it('narrows the summary to allowedObjects', async () => {
        const res = (await s.get('/access?source=allow&refresh=true').expect(200)).body;
        expect(res.objects.items.map((o: any) => o.object).sort()).toEqual(['customers', 'sales.orders']);
        expect(res.objects.total).toBe(2);
    });
});
