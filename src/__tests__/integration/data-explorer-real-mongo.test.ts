/**
 * The data explorer against a real MongoDB, through the routes. Runs only when `DX_IT_MONGO` holds a connection URI
 * (for example `mongodb://127.0.0.1:27117`); uses the database `demo` with the sample collections `customers`
 * (a NumberLong `big` above 2^53, a Decimal128 `price`, dates, a nested `address`, arrays), `orders` (an index on
 * `status`) and `order items`. Everything it creates is named `it_...` and is dropped at the end.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { MongoClient, ObjectId, Long, Decimal128, Binary, Timestamp, MinKey, MaxKey, UUID, Int32, Double } from 'mongodb';
import { DataExplorerLanguage } from '@qodalis/cli-server-abstractions';
import { MongoDataExplorerProvider } from '../../../plugins/data-explorer-mongo/mongo-data-explorer-provider';
import { startRealServer, startServerWith, RealServer, firstSet, rid, sleep, textOf, confirmingRun } from './dx-real-helpers';

const URL_ = process.env.DX_IT_MONGO;
const DATABASE = 'demo';
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.skipIf(!URL_)('data explorer against a real MongoDB', () => {
    let s: RealServer;
    let client: MongoClient;

    const db = () => client.db(DATABASE);
    const count = (collection: string, filter: object = {}) => db().collection(collection).countDocuments(filter);
    /** The aggregations of the slow collection that the server is still running. */
    const slowOps = async (): Promise<number> => {
        const ops = (await client.db('admin').aggregate([{ $currentOp: { allUsers: true } }, { $match: { ns: `${DATABASE}.it_slow`, op: { $in: ['command', 'getmore'] } } }]).toArray()) as any[];
        return ops.filter((o) => JSON.stringify(o.command ?? {}).includes('$lookup')).length;
    };

    /** The updates of the slow collection that the server is still running. */
    const slowWrites = async (): Promise<number> => {
        const ops = (await client.db('admin').aggregate([{ $currentOp: { allUsers: true } }, { $match: { ns: `${DATABASE}.it_slow`, op: 'update' } }]).toArray()) as any[];
        return ops.length;
    };

    beforeAll(async () => {
        client = new MongoClient(URL_!);
        await client.connect();
        for (const name of ['it_items', 'it_big', 'it_slow', 'it_values', 'it_created']) await db().collection(name).drop().catch(() => undefined);
        await db().collection('it_items').insertMany([1, 2, 3, 4, 5].map((n) => ({ label: `row ${n}`, qty: n })));
        await db().collection('it_big').insertMany(Array.from({ length: 3500 }, (_, i) => ({ n: i + 1, label: `big ${i + 1}` })));
        await db().collection('it_slow').insertMany(Array.from({ length: 30000 }, (_, i) => ({ n: i, m: -i })));
        const id = new ObjectId('64b7f0c2a1b2c3d4e5f60718');
        await db().collection('it_values').insertOne({
            _id: id,
            int: new Int32(7),
            double: new Double(1.5),
            small: Long.fromNumber(42),
            big: Long.fromString('9007199254740993'),
            negative: Long.fromString('-9223372036854775808'),
            dec: Decimal128.fromString('12345678901234567890.123'),
            when: new Date('2026-01-02T03:04:05.000Z'),
            ts: new Timestamp({ t: 7, i: 9 }),
            lo: new MinKey(),
            hi: new MaxKey(),
            uuid: new UUID('11111111-2222-4333-8444-555555555555'),
            bin: new Binary(Buffer.from([1, 2, 3])),
            re: /ab+/i,
            nothing: null,
            nested: { deep: { big: Long.fromString('9007199254740993'), list: [Long.fromString('9007199254740993'), Decimal128.fromString('1.5'), { d: new Date('2026-01-02T00:00:00Z') }] } },
        });
        s = startRealServer({
            language: DataExplorerLanguage.Json,
            make: () => new MongoDataExplorerProvider({ connectionString: URL_!, database: DATABASE }),
            restricted: { allowedObjects: ['customers', 'it_items'], maskColumns: ['email', 'address.zip'] },
        });
    });

    afterAll(async () => {
        s?.dispose();
        if (client) {
            for (const name of ['it_items', 'it_big', 'it_slow', 'it_values', 'it_created']) await db().collection(name).drop().catch(() => undefined);
            await client.close();
        }
    });

    const run = (source: string, query: string, extra: Record<string, unknown> = {}) => confirmingRun(s, source, query, extra);

    describe('sources and objects', () => {
        it('declares a document source with its capabilities', async () => {
            const res = await s.get('/sources').expect(200);
            const ro = res.body.find((x: any) => x.name === 'ro');
            expect(ro).toMatchObject({ kind: 'document', terms: { object: 'collection', field: 'field' }, readOnly: true, maxRows: 1000 });
            expect(ro.capabilities).toMatchObject({ objects: true, describe: true, browse: 'page', browseSort: true, count: true, explain: true, cancel: 'database', multipleResults: false, parameters: false });
        });

        it('lists collections, pages them and searches by q', async () => {
            const all = (await s.get('/objects?source=ro&size=100').expect(200)).body;
            expect(all.items.map((o: any) => o.name)).toEqual(expect.arrayContaining(['customers', 'orders', 'order items', 'it_items']));
            expect(all.items.find((o: any) => o.name === 'customers')).toMatchObject({ type: 'collection', rows: 120 });
            const p1 = (await s.get('/objects?source=ro&size=2&page=1').expect(200)).body;
            const p2 = (await s.get('/objects?source=ro&size=2&page=2').expect(200)).body;
            expect(p1.items).toHaveLength(2);
            expect(p2.items[0].name).not.toBe(p1.items[0].name);
            expect(p1.total).toBe(all.total);
            const search = (await s.get('/objects?source=ro&q=order').expect(200)).body;
            expect(search.items.map((o: any) => o.name).sort()).toEqual(['order items', 'orders']);
        });

        it('describes a collection: fields inferred from a sample, indexes, properties', async () => {
            const res = (await s.get('/objects/describe?source=ro&object=customers').expect(200)).body;
            const byName = Object.fromEntries(res.fields.map((f: any) => [f.name, f]));
            expect(byName._id).toMatchObject({ type: 'objectId', key: 'primary' });
            expect(byName.big.type).toBe('long');
            expect(byName.price.type).toBe('decimal');
            expect(byName.joined.type).toBe('date');
            expect(byName['address.city']).toBeTruthy();
            expect(byName.tags.type).toBe('array');
            expect(res.indexes.some((i: any) => i.primary && i.fields.join() === '_id')).toBe(true);
            expect(res.properties.length).toBeGreaterThan(0);
            expect(res.sample.rows.length).toBeGreaterThan(0);
            const orders = (await s.get('/objects/describe?source=ro&object=orders').expect(200)).body;
            expect(orders.indexes.some((i: any) => i.name === 'status_1' && i.fields.join() === 'status')).toBe(true);
        });

        it('describes a collection whose name has a space', async () => {
            const res = (await s.get('/objects/describe?source=ro&object=' + encodeURIComponent('order items')).expect(200)).body;
            expect(res.fields.map((f: any) => f.name)).toEqual(['_id', 'note']);
        });

        it('answers 404 unknown_object for a collection that does not exist or is not a plain name', async () => {
            for (const name of ['nope', 'customers"; db.dropDatabase(); "', 'system.indexes']) {
                const res = await s.get('/objects/describe?source=ro&object=' + encodeURIComponent(name));
                expect(res.status, name).toBe(404);
                expect(res.body.errorCode).toBe('unknown_object');
            }
        });
    });

    describe('browse and count', () => {
        it('pages and counts', async () => {
            const p1 = (await s.post('/objects/browse', { source: 'ro', object: 'customers', page: 1, size: 10 }).expect(200)).body;
            expect(p1).toMatchObject({ success: true, page: 1, size: 10, rowCount: 10, total: 120, columns: null });
            expect(p1.rows[0].name).toBe('Customer 1');
            const p3 = (await s.post('/objects/browse', { source: 'ro', object: 'customers', page: 3, size: 50 }).expect(200)).body;
            expect(p3.rowCount).toBe(20);
            const count = (await s.post('/objects/count', { source: 'ro', object: 'customers' }).expect(200)).body;
            expect(count).toMatchObject({ object: 'customers', count: 120, estimated: true });
        });

        it('sorts ascending and descending', async () => {
            const asc = (await s.post('/objects/browse', { source: 'ro', object: 'it_big', size: 3, sort: { field: 'n' } }).expect(200)).body;
            const desc = (await s.post('/objects/browse', { source: 'ro', object: 'it_big', size: 3, sort: { field: 'n', descending: true } }).expect(200)).body;
            expect(asc.rows.map((r: any) => r.n)).toEqual([1, 2, 3]);
            expect(desc.rows.map((r: any) => r.n)).toEqual([3500, 3499, 3498]);
            const bad = (await s.post('/objects/browse', { source: 'ro', object: 'it_big', sort: { field: '$where' } }).expect(200)).body;
            expect(bad.success).toBe(false);
        });

        it('browses a name with a space', async () => {
            const res = (await s.post('/objects/browse', { source: 'ro', object: 'order items', size: 5 }).expect(200)).body;
            expect(res.rows[0].note).toBe('name with a space');
        });

        it('carries every BSON type as JSON can: 64-bit integers exact, decimals, dates, binary, ids', async () => {
            const res = (await s.post('/objects/browse', { source: 'ro', object: 'it_values' }).expect(200)).body;
            expect(res.rows[0]).toEqual({
                _id: '64b7f0c2a1b2c3d4e5f60718',
                int: 7,
                double: 1.5,
                small: 42,
                big: '9007199254740993',
                negative: '-9223372036854775808',
                dec: '12345678901234567890.123',
                when: '2026-01-02T03:04:05.000Z',
                ts: { $timestamp: { t: 7, i: 9 } },
                lo: { $minKey: 1 },
                hi: { $maxKey: 1 },
                uuid: '11111111-2222-4333-8444-555555555555',
                bin: { $binary: 'AQID', size: 3 },
                re: { $regex: 'ab+', $options: 'i' },
                nothing: null,
                nested: { deep: { big: '9007199254740993', list: ['9007199254740993', '1.5', { d: '2026-01-02T00:00:00.000Z' }] } },
            });
        });

        it('answers unknown_object for a collection that is not listed', async () => {
            const res = await s.post('/objects/browse', { source: 'ro', object: 'nope', size: 3 });
            expect(res.status).toBe(404);
            expect(res.body.errorCode).toBe('unknown_object');
        });
    });

    describe('execute', () => {
        it('runs a read', async () => {
            const set = firstSet({ body: (await run('ro', "db.customers.find({'address.city': 'Oslo'}).sort({name: 1}).limit(2)").expect(200)).body });
            expect(set.columns).toBeNull();
            expect(set.rowCount).toBe(2);
            expect(set.rows[0].address.city).toBe('Oslo');
        });

        it('carries a NumberLong, a Decimal128, a date and an ObjectId exact', async () => {
            const set = firstSet({ body: (await run('ro', 'db.customers.find({}, {name: 1, big: 1, price: 1, joined: 1}).sort({name: 1}).limit(1)').expect(200)).body });
            expect(set.rows[0]).toEqual({ _id: expect.stringMatching(/^[0-9a-f]{24}$/), name: 'Customer 1', big: '9007199254740993', price: '19.99', joined: '2025-01-01T00:00:00.000Z' });
            const values = firstSet({ body: (await run('ro', 'db.it_values.findOne({})').expect(200)).body });
            expect(values.rows[0].big).toBe('9007199254740993');
            expect(values.rows[0].nested.deep.list[0]).toBe('9007199254740993');
            const agg = firstSet({ body: (await run('ro', 'db.it_values.aggregate([{$project: {big: 1, nested: 1}}])').expect(200)).body });
            expect(agg.rows[0].nested.deep.big).toBe('9007199254740993');
            const distinct = firstSet({ body: (await run('ro', "db.it_values.distinct('big')").expect(200)).body });
            expect(distinct.rows).toEqual([{ value: '9007199254740993' }]);
        });

        it('runs counts and aggregations', async () => {
            expect(firstSet({ body: (await run('ro', 'db.customers.countDocuments({})').expect(200)).body }).rows).toEqual([[120]]);
            const agg = firstSet({ body: (await run('ro', 'db.orders.aggregate([{$group: {_id: "$status", n: {$sum: 1}}}, {$sort: {_id: 1}}])').expect(200)).body });
            expect(agg.rows.reduce((total: number, r: any) => total + r.n, 0)).toBe(600);
        });

        it('refuses a script of several statements and a source of parameters', async () => {
            const res = (await run('ro', 'db.customers.find({}); db.orders.find({})').expect(200)).body;
            expect(res.success).toBe(false);
        });

        it('does not run JavaScript in an argument', async () => {
            for (const query of ['db.customers.find({$where: "sleep(1000)"})', 'db.customers.find({a: (() => 1)()})', 'db.customers.aggregate([{$project: {x: {$function: {body: "function(){return 1}", args: [], lang: "js"}}}}])']) {
                expect((await run('ro', query).expect(200)).body.success, query).toBe(false);
            }
        });

        it('stops reading at maxRows and does not ask the database for the rest', async () => {
            const started = Date.now();
            const set = firstSet({ body: (await run('ro', 'db.it_big.find({})').expect(200)).body });
            expect(set.rowCount).toBe(1000);
            expect(set.truncated).toBe(true);
            expect(Date.now() - started).toBeLessThan(5000);
            const agg = firstSet({ body: (await run('ro', 'db.it_big.aggregate([{$match: {}}])').expect(200)).body });
            expect(agg.rowCount).toBe(1000);
            expect(agg.truncated).toBe(true);
        });
    });

    describe('writes', () => {
        it('inserts, updates and deletes with affected counts', async () => {
            const ins = (await run('rw', "db.it_items.insertMany([{label: 'w1', qty: 10}, {label: 'w2', qty: 10}, {label: 'w3', qty: 11}])").expect(200)).body;
            expect(ins).toMatchObject({ success: true, affectedRows: 3 });
            const one = (await run('rw', "db.it_items.insertOne({label: 'w4', qty: 12})").expect(200)).body;
            expect(one).toMatchObject({ success: true, affectedRows: 1 });
            const upd = (await run('rw', 'db.it_items.updateMany({qty: 10}, {$set: {qty: 99}})').expect(200)).body;
            expect(upd.affectedRows).toBe(2);
            expect(await count('it_items', { qty: 99 })).toBe(2);
            const del = (await run('rw', "db.it_items.deleteMany({label: {$regex: '^w'}})").expect(200)).body;
            expect(del.affectedRows).toBe(4);
            expect(await count('it_items')).toBe(5);
        });

        it('asks for confirmation, then runs the confirmed request', async () => {
            const query = 'db.it_items.updateMany({qty: {$lte: 5}}, {$inc: {qty: 100}})';
            const first = (await run('rw', query, { confirmWrites: true }).expect(200)).body;
            expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
            expect(first.confirmation.statements).toEqual([expect.objectContaining({ kind: expect.any(String), object: 'it_items' })]);
            expect(await count('it_items', { qty: { $gt: 100 } })).toBe(0);
            const second = (await run('rw', query, { confirmationToken: first.confirmation.token }).expect(200)).body;
            expect(second).toMatchObject({ success: true, affectedRows: 5 });
            await db().collection('it_items').updateMany({ qty: { $gt: 100 } }, { $inc: { qty: -100 } });
        });

        it('refuses a write on the read-only source and leaves the data alone', async () => {
            const before = await db().collection('it_items').find({}, { projection: { _id: 0 } }).sort({ qty: 1 }).toArray();
            for (const query of ["db.it_items.insertOne({label: 'x'})", 'db.it_items.updateMany({}, {$set: {qty: 0}})', 'db.it_items.deleteMany({})', 'db.it_items.drop()', "db.it_items.aggregate([{$match: {}}, {$out: 'it_created'}])"]) {
                const res = (await run('ro', query).expect(200)).body;
                expect(res.success, query).toBe(false);
            }
            expect(await db().collection('it_items').find({}, { projection: { _id: 0 } }).sort({ qty: 1 }).toArray()).toEqual(before);
            expect(await db().listCollections({ name: 'it_created' }).toArray()).toHaveLength(0);
        });
    });

    describe('policy on the restricted source', () => {
        it('lists and describes only the allowed collections', async () => {
            const list = (await s.get('/objects?source=restricted&size=100').expect(200)).body;
            expect(list.items.map((o: any) => o.name).sort()).toEqual(['customers', 'it_items']);
            expect((await s.get('/objects/describe?source=restricted&object=orders')).status).toBe(404);
            expect((await s.post('/objects/browse', { source: 'restricted', object: 'orders' })).status).toBe(404);
        });

        it('refuses a query on a collection outside allowedObjects', async () => {
            for (const query of ['db.orders.find({})', "db.getCollection('orders').find({})", 'db.customers.aggregate([{$lookup: {from: "orders", localField: "x", foreignField: "y", as: "o"}}])']) {
                expect((await run('restricted', query).expect(200)).body, query).toMatchObject({ success: false });
            }
            expect((await run('restricted', 'db.orders.find({})').expect(200)).body.errorCode).toBe('object_not_allowed');
        });

        it('masks the fields in browse, execute and describe', async () => {
            const browse = (await s.post('/objects/browse', { source: 'restricted', object: 'customers', size: 2 }).expect(200)).body;
            expect(browse.rows.map((r: any) => r.email)).toEqual(['***', '***']);
            expect(browse.rows[0].address).toEqual({ city: 'Oslo', zip: '***' });
            expect(browse.rows[0].name).toBe('Customer 1');
            const exec = firstSet({ body: (await run('restricted', 'db.customers.find({}).sort({name: 1}).limit(2)').expect(200)).body });
            expect(exec.rows.map((r: any) => r.email)).toEqual(['***', '***']);
            expect(JSON.stringify(exec.rows)).not.toContain('@example.com');
            const projected = (await run('restricted', 'db.customers.find({}, {email: 1}).limit(1)').expect(200)).body;
            expect(JSON.stringify(projected)).not.toContain('@example.com');
            const described = (await s.get('/objects/describe?source=restricted&object=customers').expect(200)).body;
            expect(described.fields.find((f: any) => f.name === 'email').masked).toBe(true);
            expect(JSON.stringify(described.sample)).not.toContain('@example.com');
        });

        it('allows a filter on a masked field (documented in the policy: Mongo does not refuse it) and still masks the answer', async () => {
            const res = (await run('restricted', "db.customers.find({email: 'c1@example.com'})").expect(200)).body;
            expect(res.success).toBe(true);
            expect(firstSet({ body: res }).rows.map((r: any) => r.email)).toEqual(['***']);
        });
    });

    describe('explain', () => {
        it('answers a plan tree for an indexed query and for a collection scan', async () => {
            const indexed = (await s.post('/explain', { source: 'ro', query: "db.orders.find({status: 'paid'})" }).expect(200)).body;
            expect(indexed.format).toBe('tree');
            expect(JSON.stringify(indexed.plan)).toMatch(/IXSCAN/);
            expect(JSON.stringify(indexed.plan)).toMatch(/status_1/);
            const plain = (await s.post('/explain', { source: 'ro', query: 'db.orders.find({total: 5})' }).expect(200)).body;
            expect(JSON.stringify(plain.plan)).toMatch(/COLLSCAN/);
            expect(JSON.stringify(plain.plan)).not.toMatch(/IXSCAN/);
            expect(plain.raw.queryPlanner).toBeTruthy();
        });

        it('does not run the statement', async () => {
            const before = await count('it_items');
            const res = await s.post('/explain', { source: 'rw', query: 'db.it_items.deleteMany({})' });
            expect(res.body.success === false || res.status === 200).toBe(true);
            expect(await count('it_items')).toBe(before);
        });
    });

    describe('cancel and timeout', () => {
        const SLOW = 'db.it_slow.aggregate([{$lookup: {from: "it_slow", localField: "n", foreignField: "m", as: "x"}}, {$count: "n"}])';

        it('stops a slow aggregation on POST /cancel and the database stops running it', async () => {
            const requestId = rid('mongo');
            const pending = Promise.resolve(run('rw', SLOW, { requestId }));
            for (let i = 0; i < 40 && (await slowOps()) === 0; i++) await sleep(100);
            expect(await slowOps()).toBeGreaterThan(0);
            const started = Date.now();
            await s.post('/cancel', { requestId }).expect(204);
            const res = (await pending).body;
            expect(Date.now() - started).toBeLessThan(5000);
            expect(res).toMatchObject({ success: false, errorCode: 'cancelled' });
            for (let i = 0; i < 40 && (await slowOps()) > 0; i++) await sleep(250);
            expect(await slowOps()).toBe(0);
        });

        it('answers 404 for a request id that is not running', async () => {
            await s.post('/cancel', { requestId: rid('none') }).expect(404);
        });

        it('answers timeout after the source timeout and the database stopped too', async () => {
            const started = Date.now();
            const res = (await run('short', SLOW).expect(200)).body;
            expect(Date.now() - started).toBeLessThan(5000);
            expect(res).toMatchObject({ success: false, errorCode: 'timeout' });
            for (let i = 0; i < 40 && (await slowOps()) > 0; i++) await sleep(250);
            expect(await slowOps()).toBe(0);
        });
    });

    describe('timeout of a write', () => {
        it('stops a slow write at the source timeout and the database stopped it too (the write carries the time limit)', async () => {
            const started = Date.now();
            const res = (await run('short', 'db.it_slow.updateMany({$where: "sleep(1) || true"}, {$set: {w: 1}})').expect(200)).body;
            expect(Date.now() - started).toBeLessThan(5000);
            expect(res).toMatchObject({ success: false, errorCode: 'timeout' });
            for (let i = 0; i < 40 && (await slowWrites()) > 0; i++) await sleep(250);
            expect(await slowWrites()).toBe(0);
        });
    });

    describe('export', () => {
        it('exports a query as CSV, JSON and NDJSON, more rows than one chunk', async () => {
            const body = { source: 'ro', query: 'db.it_big.find({}, {_id: 0, n: 1, label: 1}).sort({n: 1})' };
            const csv = await s.download({ ...body, format: 'csv' }).expect(200);
            expect(csv.headers['content-type']).toMatch(/csv/);
            expect(csv.headers['x-qcli-export-max-rows']).toBe('100000');
            const lines = textOf(csv).replace(/^﻿/, '').trim().split('\r\n');
            expect(lines[0]).toBe('n,label');
            expect(lines).toHaveLength(3501);
            expect(lines[3500]).toBe('3500,big 3500');
            const json = JSON.parse(textOf(await s.download({ ...body, format: 'json' }).expect(200)));
            expect(json).toHaveLength(3500);
            expect(json[3499]).toEqual({ n: 3500, label: 'big 3500' });
            const nd = textOf(await s.download({ ...body, format: 'ndjson' }).expect(200)).trim().split('\n');
            expect(nd).toHaveLength(3500);
            expect(JSON.parse(nd[0])).toEqual({ n: 1, label: 'big 1' });
        });

        it('exports a whole object', async () => {
            const res = await s.download({ source: 'ro', object: 'it_big', format: 'ndjson' }).expect(200);
            expect(textOf(res).trim().split('\n')).toHaveLength(3500);
        });

        it('exports exact 64-bit integers and decimals', async () => {
            const res = JSON.parse(textOf(await s.download({ source: 'ro', query: 'db.it_values.find({}, {_id: 0, big: 1, dec: 1})', format: 'json' }).expect(200)));
            expect(res).toEqual([{ big: '9007199254740993', dec: '12345678901234567890.123' }]);
        });

        it('stops at the export row limit and says which limit it was', async () => {
            const capped = startRealServer({
                language: DataExplorerLanguage.Json,
                make: () => new MongoDataExplorerProvider({ connectionString: URL_!, database: DATABASE }),
                restricted: {},
                common: { exportMaxRows: 1200 },
            });
            try {
                const res = await capped.download({ source: 'ro', query: 'db.it_big.find({}).sort({n: 1})', format: 'ndjson' }).expect(200);
                expect(res.headers['x-qcli-export-max-rows']).toBe('1200');
                expect(textOf(res).trim().split('\n')).toHaveLength(1200);
            } finally {
                capped.dispose();
            }
        });

        it('refuses to export a statement that is not a read, on the writable source too', async () => {
            const before = await count('it_items');
            const res = await s.download({ source: 'rw', query: 'db.it_items.deleteMany({})', format: 'csv' }).expect(200);
            expect(res.headers['content-type']).toMatch(/json/);
            expect(JSON.parse(textOf(res))).toMatchObject({ success: false, errorCode: 'not_supported' });
            expect(await count('it_items')).toBe(before);
        });
    });
});

// ── Access ──────────────────────────────────────────────────────────

describe.skipIf(!URL_)('access against a real MongoDB', () => {
    let s: RealServer;

    beforeAll(() => {
        s = startServerWith([
            { provider: new MongoDataExplorerProvider({ connectionString: URL_!, database: DATABASE }), options: { name: 'mongo', language: DataExplorerLanguage.Json } },
            { provider: new MongoDataExplorerProvider({ connectionString: URL_!, database: DATABASE }), options: { name: 'allow', language: DataExplorerLanguage.Json, allowedObjects: ['customers'] } },
        ]);
    });

    afterAll(() => s?.dispose());

    it('has no diagram (no declared relations) and says so', async () => {
        const sources = (await s.get('/sources').expect(200)).body;
        expect(sources.find((x: any) => x.name === 'mongo').capabilities).toMatchObject({ relations: false, access: true });
        const res = await s.get('/relations?source=mongo').expect(400);
        expect(res.body.errorCode).toBe('not_supported');
    });

    it('reports a connection without authentication: (no authentication), everything allowed', async () => {
        const res = (await s.get('/access?source=mongo&refresh=true').expect(200)).body;
        expect(res.account).toEqual({ name: '(no authentication)', database: DATABASE, superuser: true });
        expect(res.server).toMatchObject({ product: 'MongoDB' });
        expect(res.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(res.objects.items.map((o: any) => o.object)).toEqual(expect.arrayContaining(['customers', 'orders', 'order items']));
        expect(res.objects.items[0].privileges).toContain('find');
        expect(res.notes[0]).toContain('not authenticated');
    });

    it('lists only the objects allowedObjects allows', async () => {
        const res = (await s.get('/access?source=allow&refresh=true').expect(200)).body;
        expect(res.objects.items.map((o: any) => o.object)).toEqual(['customers']);
    });
});
