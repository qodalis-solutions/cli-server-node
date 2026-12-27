/**
 * The data explorer against a real Elasticsearch, through the routes. Runs only when `DX_IT_ELASTICSEARCH` holds the
 * node URL (for example `http://127.0.0.1:19200`, no security); uses the sample index `products` (a text `name` with a
 * `name.keyword`, a keyword `category`, a float `price`, `contact.email`, a date `added`) and `logs-2026`.
 * Everything it creates is named `it_...` and is deleted at the end.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { Client } from '@elastic/elasticsearch';
import { DataExplorerLanguage } from '@qodalis/cli-server-abstractions';
import { ElasticsearchDataExplorerProvider } from '../../../plugins/data-explorer-elasticsearch/elasticsearch-data-explorer-provider';
import { startRealServer, startServerWith, RealServer, firstSet, rid, sleep, textOf, confirmingRun } from './dx-real-helpers';

const NODE = process.env.DX_IT_ELASTICSEARCH;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.skipIf(!NODE)('data explorer against a real Elasticsearch', () => {
    let s: RealServer;
    let es: Client;

    const INDICES = ['it_items', 'it_big', 'it_slow', 'it_values', 'it_created'];
    const count = async (index: string): Promise<number> => {
        await es.indices.refresh({ index });
        return (await es.count({ index })).count;
    };
    /** Search tasks the cluster is running on the slow index. */
    const slowTasks = async (): Promise<number> => {
        const res = (await es.tasks.list({ actions: '*search*', detailed: true })) as any;
        return Object.values(res.nodes ?? {})
            .flatMap((node: any) => Object.values(node.tasks ?? {}))
            .filter((task: any) => String(task.description ?? '').includes('it_slow') && !task.parent_task_id).length;
    };

    /**
     * Waits until the cluster runs no search on the slow index. A cancelled search task only stops at its next
     * cancellation check, so the one a test cancelled can still be listed when the next test starts (that was the flake:
     * the timeout test counted the cancel test's leftover). Any leftover is cancelled again, then the wait is long
     * enough for the check to come.
     */
    const settle = async (): Promise<void> => {
        for (let i = 0; i < 240 && (await slowTasks()) > 0; i++) {
            if (i % 8 === 0) await es.tasks.cancel({ actions: '*search*' }).catch(() => undefined);
            await sleep(250);
        }
        expect(await slowTasks()).toBe(0);
    };

    beforeAll(async () => {
        es = new Client({ node: NODE! });
        for (const index of INDICES) await es.indices.delete({ index, ignore_unavailable: true });
        await es.indices.create({ index: 'it_items', mappings: { properties: { label: { type: 'keyword' }, qty: { type: 'integer' } } } });
        await es.bulk({ refresh: true, operations: [1, 2, 3, 4, 5].flatMap((n) => [{ index: { _index: 'it_items', _id: `i${n}` } }, { label: `row ${n}`, qty: n }]) });
        await es.indices.create({ index: 'it_big', mappings: { properties: { n: { type: 'integer' }, label: { type: 'keyword' } } } });
        for (let start = 0; start < 3500; start += 1000) {
            await es.bulk({ refresh: false, operations: Array.from({ length: 1000 }, (_, i) => start + i + 1).filter((n) => n <= 3500).flatMap((n) => [{ index: { _index: 'it_big', _id: String(n) } }, { n, label: `big ${n}` }]) });
        }
        await es.indices.create({ index: 'it_slow', settings: { number_of_shards: 1 }, mappings: { properties: { n: { type: 'integer' } } } });
        for (let start = 0; start < 20000; start += 5000) {
            await es.bulk({ refresh: false, operations: Array.from({ length: 5000 }, (_, i) => start + i).flatMap((n) => [{ index: { _index: 'it_slow' } }, { n }]) });
        }
        await es.indices.refresh({ index: 'it_slow' });
        await es.indices.create({ index: 'it_values', mappings: { properties: { big: { type: 'long' }, price: { type: 'scaled_float', scaling_factor: 100 }, when: { type: 'date' }, bin: { type: 'binary' }, nothing: { type: 'keyword' } } } });
        await es.index({ index: 'it_values', id: 'v1', refresh: true, document: { big: '9007199254740993', price: 12.34, when: '2026-01-02T03:04:05.000Z', bin: 'AQID', nothing: null, nested: { deep: { list: [1, 2, null], obj: { x: 1 } } } } });
        await es.indices.refresh({ index: 'it_big' });
        s = startRealServer({
            language: DataExplorerLanguage.Elasticsearch,
            make: () => new ElasticsearchDataExplorerProvider({ node: NODE! }),
            restricted: { allowedObjects: ['products', 'it_items'], maskColumns: ['contact.email'] },
        });
    });

    afterAll(async () => {
        s?.dispose();
        if (es) {
            for (const index of INDICES) await es.indices.delete({ index, ignore_unavailable: true }).catch(() => undefined);
            await es.close();
        }
    });

    const run = (source: string, query: string, extra: Record<string, unknown> = {}) => confirmingRun(s, source, query, extra);
    const browse = (source: string, object: string, extra: object = {}) => s.post('/objects/browse', { source, object, ...extra });

    describe('sources and objects', () => {
        it('declares a search source with its capabilities', async () => {
            const res = await s.get('/sources').expect(200);
            const ro = res.body.find((x: any) => x.name === 'ro');
            expect(ro).toMatchObject({ kind: 'search', terms: { object: 'index', field: 'field' }, readOnly: true, maxRows: 1000 });
            expect(ro.capabilities).toMatchObject({ objects: true, describe: true, browse: 'page', browseSort: true, count: true, explain: true, cancel: 'request' });
        });

        it('lists indices, pages them and searches by q', async () => {
            const all = (await s.get('/objects?source=ro&size=100').expect(200)).body;
            const names = all.items.map((o: any) => o.name);
            expect(names).toEqual(expect.arrayContaining(['products', 'logs-2026', 'it_items']));
            expect(names.every((n: string) => !n.startsWith('.'))).toBe(true);
            expect(all.items.find((o: any) => o.name === 'products')).toMatchObject({ type: 'index', rows: 300 });
            expect(all.items.find((o: any) => o.name === 'products').subtype).toMatch(/green|yellow|red/);
            const p1 = (await s.get('/objects?source=ro&size=2&page=1').expect(200)).body;
            const p2 = (await s.get('/objects?source=ro&size=2&page=2').expect(200)).body;
            expect(p1.items).toHaveLength(2);
            expect(p2.items[0].name).not.toBe(p1.items[0].name);
            expect(p1.total).toBe(all.total);
            const search = (await s.get('/objects?source=ro&q=LOGS').expect(200)).body;
            expect(search.items.map((o: any) => o.name)).toEqual(['logs-2026']);
        });

        it('describes an index: fields, multi-fields, nested fields, properties', async () => {
            const res = (await s.get('/objects/describe?source=ro&object=products').expect(200)).body;
            const byName = Object.fromEntries(res.fields.map((f: any) => [f.name, f]));
            expect(res.fields[0]).toMatchObject({ name: '_id', key: 'primary' });
            expect(byName.name.type).toBe('text');
            expect(byName['name.keyword'].type).toBe('keyword');
            expect(byName.category.type).toBe('keyword');
            expect(byName.price.type).toBe('float');
            expect(byName['contact.email'].type).toBe('keyword');
            expect(byName.added.type).toBe('date');
            const prop = (name: string) => res.properties.find((p: any) => p.name.toLowerCase() === name)?.value;
            expect(res.properties.length).toBeGreaterThan(2);
            expect(prop('documents') ?? prop('docs')).toBeTruthy();
            expect(res.sample.rows.length).toBeGreaterThan(0);
        });

        it('answers 404 unknown_object for an index that does not exist or is not a plain name', async () => {
            for (const name of ['nope', 'products/_search', '*', '_all', 'products,logs-2026', '../_cluster/settings']) {
                const res = await s.get('/objects/describe?source=ro&object=' + encodeURIComponent(name));
                expect(res.status, name).toBe(404);
                expect(res.body.errorCode).toBe('unknown_object');
            }
        });
    });

    describe('browse and count', () => {
        it('pages and counts', async () => {
            const p1 = (await browse('ro', 'products', { page: 1, size: 10 }).expect(200)).body;
            expect(p1).toMatchObject({ success: true, page: 1, size: 10, rowCount: 10, total: 300 });
            expect(p1.columns.slice(0, 2)).toEqual(['_id', 'name']);
            const p3 = (await browse('ro', 'products', { page: 3, size: 100 }).expect(200)).body;
            expect(p3.rowCount).toBe(100);
            expect(p3.rows[0][0]).not.toBe(p1.rows[0][0]);
            const count = (await s.post('/objects/count', { source: 'ro', object: 'products' }).expect(200)).body;
            expect(count).toMatchObject({ object: 'products', count: 300, estimated: false });
        });

        it('sorts ascending and descending, a text field by its keyword sibling', async () => {
            const price = (descending: boolean) => browse('ro', 'products', { size: 3, sort: { field: 'price', descending } }).expect(200);
            const asc = (await price(false)).body;
            const desc = (await price(true)).body;
            const col = asc.columns.indexOf('price');
            expect(asc.rows.map((r: any[]) => r[col])).toEqual([1.25, 2.5, 3.75]);
            expect(desc.rows.map((r: any[]) => r[col])).toEqual([375, 373.75, 372.5]);
            const byName = (await browse('ro', 'products', { size: 3, sort: { field: 'name' } }).expect(200)).body;
            expect(byName.success).toBe(true);
            const nameCol = byName.columns.indexOf('name');
            expect(byName.rows.map((r: any[]) => r[nameCol])).toEqual(['Product 1', 'Product 10', 'Product 100']);
            const byNameDesc = (await browse('ro', 'products', { size: 2, sort: { field: 'name', descending: true } }).expect(200)).body;
            expect(byNameDesc.rows.map((r: any[]) => r[nameCol])).toEqual(['Product 99', 'Product 98']);
            const bad = (await browse('ro', 'products', { sort: { field: 'nope' } }).expect(200)).body;
            expect(bad.success).toBe(false);
        });

        it('refuses a page past 10,000 documents and says how to continue', async () => {
            const res = (await browse('ro', 'products', { page: 101, size: 100 }).expect(200)).body;
            expect(res.success).toBe(false);
            expect(res.error).toMatch(/10,000/);
            // the last page of 3,500 documents is the 35th, the 36th is empty
            expect((await browse('ro', 'it_big', { page: 35, size: 100 }).expect(200)).body).toMatchObject({ success: true, rowCount: 100, total: 3500 });
            expect((await browse('ro', 'it_big', { page: 36, size: 100 }).expect(200)).body).toMatchObject({ success: true, rowCount: 0 });
            expect((await browse('ro', 'it_big', { page: 100, size: 100 }).expect(200)).body.success).toBe(true);
        });

        it('keeps nested objects as objects and answers dates as the index holds them', async () => {
            const res = (await browse('ro', 'products', { size: 1, sort: { field: 'price' } }).expect(200)).body;
            expect(res.rows[0][res.columns.indexOf('contact')]).toEqual({ email: 'p1@example.com' });
            expect(res.rows[0][res.columns.indexOf('added')]).toBe('2026-01-02');
        });

        it('answers unknown_object for an index that is not listed', async () => {
            const res = await browse('ro', 'nope');
            expect(res.status).toBe(404);
            expect(res.body.errorCode).toBe('unknown_object');
        });
    });

    describe('execute', () => {
        it('runs a search and answers hits and aggregations as two sets', async () => {
            const res = (await run('ro', 'GET /products/_search\n{"query":{"term":{"category":"books"}},"size":3,"aggs":{"c":{"terms":{"field":"category"}}}}').expect(200)).body;
            expect(res.results).toHaveLength(2);
            expect(res.results[0]).toMatchObject({ statement: 'hits' });
            expect(res.results[0].columns.slice(0, 3)).toEqual(['_id', '_index', '_score']);
            expect(res.results[0].rowCount).toBe(3);
            expect(res.results[1]).toMatchObject({ statement: 'aggregations', columns: ['aggregation', 'value'] });
            expect(res.results[1].rows[0][1].buckets[0]).toEqual({ key: 'books', doc_count: 100 });
        });

        it('runs _count, _cat and other endpoints', async () => {
            expect(firstSet({ body: (await run('ro', 'GET /products/_count').expect(200)).body }).rows[0]).toBeTruthy();
            const cat = firstSet({ body: (await run('ro', 'GET _cat/indices').expect(200)).body });
            expect(cat.columns).toContain('index');
            expect(cat.rows.length).toBeGreaterThan(1);
            const bare = firstSet({ body: (await run('ro', '_cat/indices').expect(200)).body });
            expect(bare.columns).toContain('index');
        });

        it('carries values JSON cannot: a long above 2^53, scaled floats, dates, binary, null, nested arrays', async () => {
            const set = firstSet({ body: (await run('ro', 'GET /it_values/_search\n{"query":{"match_all":{}}}').expect(200)).body });
            const row = Object.fromEntries(set.columns.map((c: string, i: number) => [c, set.rows[0][i]]));
            expect(row.big).toBe('9007199254740993');
            expect(row.price).toBe(12.34);
            expect(row.when).toBe('2026-01-02T03:04:05.000Z');
            expect(row.bin).toBe('AQID');
            expect(row.nothing).toBeNull();
            expect(row.nested).toEqual({ deep: { list: [1, 2, null], obj: { x: 1 } } });
        });

        it('answers the engine error for a bad request, as an error', async () => {
            const res = (await run('ro', 'GET /products/_search\n{"query":{"nope":{}}}').expect(200)).body;
            expect(res.success).toBe(false);
            expect(res.error).toMatch(/nope|parsing/i);
            const missing = (await run('ro', 'GET /does-not-exist/_search').expect(200)).body;
            expect(missing.success).toBe(false);
            expect(missing.error).toMatch(/no such index|index_not_found/i);
        });

        it('stops at maxRows and pushes the cap into the search', async () => {
            const set = firstSet({ body: (await run('ro', 'GET /it_big/_search\n{"query":{"match_all":{}}}').expect(200)).body });
            expect(set.rowCount).toBe(1000);
            expect(set.truncated).toBe(true);
        });

        it('refuses a method that writes on the read-only source', async () => {
            for (const query of ['PUT /it_items/_doc/x\n{"label":"x"}', 'POST /it_items/_doc\n{"label":"x"}', 'DELETE /it_items', 'POST /it_items/_delete_by_query\n{"query":{"match_all":{}}}', 'POST /it_items/_update_by_query\n{"query":{"match_all":{}}}']) {
                expect((await run('ro', query).expect(200)).body, query).toMatchObject({ success: false, errorCode: 'read_only' });
            }
            expect(await count('it_items')).toBe(5);
        });
    });

    describe('writes', () => {
        it('indexes, updates and deletes documents and says how many', async () => {
            const ins = (await run('rw', 'POST /it_items/_doc?refresh=true\n{"label":"w1","qty":10}').expect(200)).body;
            expect(ins.success).toBe(true);
            await run('rw', 'PUT /it_items/_doc/w2?refresh=true\n{"label":"w2","qty":10}').expect(200);
            expect(await count('it_items')).toBe(7);
            const upd = (await run('rw', 'POST /it_items/_update_by_query?refresh=true\n{"query":{"term":{"qty":10}},"script":{"source":"ctx._source.qty = 99","lang":"painless"}}').expect(200)).body;
            expect(upd.success).toBe(true);
            expect((await es.count({ index: 'it_items', query: { term: { qty: 99 } } })).count).toBe(2);
            const del = (await run('rw', 'POST /it_items/_delete_by_query?refresh=true\n{"query":{"term":{"qty":99}}}').expect(200)).body;
            expect(del.success).toBe(true);
            expect(await count('it_items')).toBe(5);
        });

        it('asks for confirmation, then runs the confirmed request', async () => {
            const query = 'POST /it_items/_delete_by_query?refresh=true\n{"query":{"range":{"qty":{"lte":2}}}}';
            const first = (await run('rw', query, { confirmWrites: true }).expect(200)).body;
            expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
            expect(first.confirmation.statements).toEqual([expect.objectContaining({ kind: expect.any(String) })]);
            expect(await count('it_items')).toBe(5);
            const second = (await run('rw', query, { confirmationToken: first.confirmation.token }).expect(200)).body;
            expect(second.success).toBe(true);
            expect(await count('it_items')).toBe(3);
            await es.bulk({ refresh: true, operations: [1, 2].flatMap((n) => [{ index: { _index: 'it_items', _id: `i${n}` } }, { label: `row ${n}`, qty: n }]) });
        });

        it('creates and deletes an index through the explorer', async () => {
            expect((await run('rw', 'PUT /it_created\n{"mappings":{"properties":{"a":{"type":"keyword"}}}}').expect(200)).body.success).toBe(true);
            expect(await es.indices.exists({ index: 'it_created' })).toBe(true);
            expect((await run('rw', 'DELETE /it_created').expect(200)).body.success).toBe(true);
            expect(await es.indices.exists({ index: 'it_created' })).toBe(false);
        });
    });

    describe('policy on the restricted source', () => {
        it('lists and describes only the allowed indices', async () => {
            const list = (await s.get('/objects?source=restricted&size=100').expect(200)).body;
            expect(list.items.map((o: any) => o.name).sort()).toEqual(['it_items', 'products']);
            expect((await s.get('/objects/describe?source=restricted&object=logs-2026')).status).toBe(404);
            expect((await browse('restricted', 'logs-2026')).status).toBe(404);
        });

        it('refuses a request on an index outside allowedObjects', async () => {
            for (const query of ['GET /logs-2026/_search', 'GET /_search', 'GET /*/_search', 'GET /products,logs-2026/_search', 'GET _cat/indices', 'GET /logs-*/_search']) {
                expect((await run('restricted', query).expect(200)).body.success, query).toBe(false);
            }
            expect((await run('restricted', 'GET /logs-2026/_search').expect(200)).body.errorCode).toBe('object_not_allowed');
            expect((await run('restricted', 'GET /products/_search').expect(200)).body.success).toBe(true);
        });

        it('masks the field in browse, execute, aggregation-free searches and describe', async () => {
            const res = (await browse('restricted', 'products', { size: 2 }).expect(200)).body;
            expect(JSON.stringify(res.rows)).not.toContain('@example.com');
            expect(res.rows[0][res.columns.indexOf('contact')]).toEqual({ email: '***' });
            const set = firstSet({ body: (await run('restricted', 'GET /products/_search\n{"size":2}').expect(200)).body });
            expect(JSON.stringify(set.rows)).not.toContain('@example.com');
            const fields = firstSet({ body: (await run('restricted', 'GET /products/_search\n{"size":1,"_source":false,"fields":["contact.email"]}').expect(200)).body });
            expect(JSON.stringify(fields)).not.toContain('@example.com');
            const described = (await s.get('/objects/describe?source=restricted&object=products').expect(200)).body;
            expect(described.fields.find((f: any) => f.name === 'contact.email').masked).toBe(true);
            expect(JSON.stringify(described.sample)).not.toContain('@example.com');
        });
    });

    describe('explain', () => {
        it('answers the rewritten query as text, for a term and a text query', async () => {
            const term = (await s.post('/explain', { source: 'ro', query: 'GET /products/_search\n{"query":{"term":{"category":"books"}}}' }).expect(200)).body;
            expect(term.format).toBe('text');
            expect(term.text).toMatch(/products/);
            expect(term.text).toMatch(/category:books/);
            expect(term.raw.valid).toBe(true);
            const match = (await s.post('/explain', { source: 'ro', query: 'GET /products/_search\n{"query":{"match":{"name":"product 5"}}}' }).expect(200)).body;
            expect(match.text).toMatch(/name:product/);
        });

        it('refuses a request that is not a search, and does not run anything', async () => {
            const before = await count('it_items');
            const res = await s.post('/explain', { source: 'rw', query: 'POST /it_items/_delete_by_query\n{"query":{"match_all":{}}}' });
            expect(res.status).toBe(200);
            expect(res.body.success).toBe(false);
            expect(await count('it_items')).toBe(before);
        });
    });

    describe('cancel and timeout', () => {
        // A script that burns CPU for every one of 20,000 documents: over 30 seconds on any machine, and a legitimate read
        // (Painless limits one script run to about a million loop steps, so the length comes from the number of documents).
        const SCRIPT = "double s = 0; for (int i = 0; i < 300000; i++) { s += Math.sqrt(i + doc['n'].value); } return s;";
        beforeEach(settle, 70_000);
        afterEach(settle, 70_000);
        const SLOW = `POST /it_slow/_search\n${JSON.stringify({ size: 1, query: { script_score: { query: { match_all: {} }, script: { source: SCRIPT } } } })}`;

        it('stops a slow search on POST /cancel and the cluster stops running it', async () => {
            const requestId = rid('es');
            const pending = Promise.resolve(run('rw', SLOW, { requestId }));
            for (let i = 0; i < 40 && (await slowTasks()) === 0; i++) await sleep(100);
            expect(await slowTasks()).toBeGreaterThan(0);
            const started = Date.now();
            await s.post('/cancel', { requestId }).expect(204);
            const res = (await pending).body;
            expect(Date.now() - started).toBeLessThan(3000);
            expect(res).toMatchObject({ success: false, errorCode: 'cancelled' });
            await settle();
        });

        it('answers 404 for a request id that is not running', async () => {
            await s.post('/cancel', { requestId: rid('none') }).expect(404);
        });

        it('answers timeout after the source timeout and the cluster stopped too', async () => {
            const started = Date.now();
            const res = (await run('short', SLOW).expect(200)).body;
            expect(Date.now() - started).toBeLessThan(4000);
            expect(res).toMatchObject({ success: false, errorCode: 'timeout' });
            await settle();
        });
    });

    describe('export', () => {
        it('exports a search as CSV, JSON and NDJSON, more hits than one chunk', async () => {
            const body = { source: 'ro', query: 'GET /it_big/_search\n{"query":{"match_all":{}},"sort":[{"n":"asc"}],"_source":["n","label"]}' };
            const csv = await s.download({ ...body, format: 'csv' }).expect(200);
            expect(csv.headers['content-type']).toMatch(/csv/);
            expect(csv.headers['x-qcli-export-max-rows']).toBe('100000');
            const lines = textOf(csv).replace(/^﻿/, '').trim().split('\r\n');
            // a search with a sort answers the sort values of each hit as a column
            expect(lines[0]).toBe('_id,_index,_score,n,label,sort');
            expect(lines).toHaveLength(3501);
            const json = JSON.parse(textOf(await s.download({ ...body, format: 'json' }).expect(200)));
            expect(json).toHaveLength(3500);
            expect(json[0]).toMatchObject({ n: 1, label: 'big 1' });
            expect(json[3499]).toMatchObject({ n: 3500, label: 'big 3500' });
            const nd = textOf(await s.download({ ...body, format: 'ndjson' }).expect(200)).trim().split('\n');
            expect(nd).toHaveLength(3500);
            expect(new Set(nd.map((l) => JSON.parse(l)._id)).size).toBe(3500);
        });

        it('exports a whole index', async () => {
            const res = await s.download({ source: 'ro', object: 'it_big', format: 'ndjson' }).expect(200);
            expect(textOf(res).trim().split('\n')).toHaveLength(3500);
        });

        it('exports a long above 2^53 exactly', async () => {
            const res = JSON.parse(textOf(await s.download({ source: 'ro', query: 'GET /it_values/_search\n{"_source":["big"]}', format: 'json' }).expect(200)));
            expect(res[0].big).toBe('9007199254740993');
        });

        it('stops at the export row limit and says which limit it was', async () => {
            const capped = startRealServer({
                language: DataExplorerLanguage.Elasticsearch,
                make: () => new ElasticsearchDataExplorerProvider({ node: NODE! }),
                restricted: {},
                common: { exportMaxRows: 1200 },
            });
            try {
                const res = await capped.download({ source: 'ro', query: 'GET /it_big/_search\n{"query":{"match_all":{}}}', format: 'ndjson' }).expect(200);
                expect(res.headers['x-qcli-export-max-rows']).toBe('1200');
                expect(textOf(res).trim().split('\n')).toHaveLength(1200);
            } finally {
                capped.dispose();
            }
        });

        it('refuses to export a request that is not a read, on the writable source too', async () => {
            const before = await count('it_items');
            const res = await s.download({ source: 'rw', query: 'POST /it_items/_delete_by_query\n{"query":{"match_all":{}}}', format: 'csv' }).expect(200);
            expect(res.headers['content-type']).toMatch(/json/);
            expect(JSON.parse(textOf(res))).toMatchObject({ success: false, errorCode: 'not_supported' });
            expect(await count('it_items')).toBe(before);
        });
    });
});

// ── Access ──────────────────────────────────────────────────────────

describe.skipIf(!NODE)('access against a real Elasticsearch', () => {
    let s: RealServer;

    beforeAll(() => {
        s = startServerWith([
            { provider: new ElasticsearchDataExplorerProvider({ node: NODE! }), options: { name: 'es', language: DataExplorerLanguage.Elasticsearch } },
            { provider: new ElasticsearchDataExplorerProvider({ node: NODE! }), options: { name: 'allow', language: DataExplorerLanguage.Elasticsearch, allowedObjects: ['products'] } },
        ]);
    });

    afterAll(() => s?.dispose());

    it('has no diagram', async () => {
        const sources = (await s.get('/sources').expect(200)).body;
        expect(sources.find((x: any) => x.name === 'es').capabilities).toMatchObject({ relations: false, access: true });
        expect((await s.get('/relations?source=es').expect(400)).body.errorCode).toBe('not_supported');
    });

    it('reports a cluster without security: (security disabled), everything allowed', async () => {
        const res = (await s.get('/access?source=es&refresh=true').expect(200)).body;
        expect(res.account).toEqual({ name: '(security disabled)', superuser: true });
        expect(res.server).toMatchObject({ product: 'Elasticsearch', version: expect.stringMatching(/^\d+\./) });
        expect(res.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(res.objects.items.map((o: any) => o.object)).toEqual(expect.arrayContaining(['products', 'logs-2026']));
        expect(res.notes).toContain('Security is not enabled on this cluster: every request is allowed.');
    });

    it('lists only the objects allowedObjects allows', async () => {
        const res = (await s.get('/access?source=allow&refresh=true').expect(200)).body;
        expect(res.objects.items.map((o: any) => o.object)).toEqual(['products']);
    });
});
