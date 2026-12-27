/**
 * The Elasticsearch data explorer provider over a fake `@elastic/elasticsearch` client: the row cap pushed into a
 * search, hit columns, engine errors, abort and timeout, and the workbench operations (objects, describe, browse,
 * count, explain, export). The fake records every request with the options it got and answers from a route table.
 * Nothing here talks to a cluster.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import {
    DataExplorerExecutionContext,
    DataExplorerLanguage,
    DataExplorerObject,
    DataExplorerOperationContext,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
} from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { ElasticsearchDataExplorerProvider } from '../../plugins/data-explorer-elasticsearch/elasticsearch-data-explorer-provider';

interface Sent {
    params: { method: string; path: string; body?: any; querystring?: Record<string, string> };
    options: any;
}

const h = vi.hoisted(() => {
    const state = {
        sent: [] as any[],
        /** Answers a request, or returns undefined for "no route" (the fake then answers `{}`). */
        route: undefined as undefined | ((params: any, options: any) => unknown),
    };
    return { state };
});

vi.mock('@elastic/elasticsearch', () => ({
    // the provider extends the client's serializer to read big integers exactly; the real one is not needed here
    Serializer: class {},
    Client: vi.fn(function (this: any) {
        this.transport = {
            request: async (params: any, options?: any) => {
                h.state.sent.push({ params, options });
                const answer = h.state.route?.(params, options);
                return answer === undefined ? {} : answer;
            },
        };
    }),
}));

const OPTIONS: DataExplorerProviderOptions = {
    name: 'es',
    description: 'ES',
    language: DataExplorerLanguage.Elasticsearch,
    defaultOutputFormat: DataExplorerOutputFormat.Json,
    maxRows: 100,
    timeout: 7000,
} as DataExplorerProviderOptions;

const provider = () => new ElasticsearchDataExplorerProvider({ node: 'http://localhost:9200' });
const opctx = (extra: Partial<DataExplorerOperationContext> = {}): DataExplorerOperationContext => ({ options: OPTIONS, maxRows: 100, ...extra });
const ctx = (query: string, extra: Partial<DataExplorerExecutionContext> = {}): DataExplorerExecutionContext =>
    ({ query, parameters: {}, options: OPTIONS, maxRows: 100, ...extra }) as DataExplorerExecutionContext;
const index = (name: string): DataExplorerObject => ({ name, label: name, type: 'index' });

const sent = (): Sent[] => h.state.sent;
const last = (): Sent => h.state.sent.at(-1);

function responseError(status: number, body: unknown): Error {
    return Object.assign(new Error(`Response Error`), { name: 'ResponseError', statusCode: status, body, meta: { statusCode: status, body } });
}

const hit = (id: string, source: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ _id: id, _index: 'docs', _score: 1, _source: source, ...extra });

beforeEach(() => {
    h.state.sent = [];
    h.state.route = undefined;
});

// ── execute ─────────────────────────────────────────────────────────

describe('the client', () => {
    it('reads answers with its own serializer so big integers stay exact (found against a real cluster)', async () => {
        const { Client } = await import('@elastic/elasticsearch');
        new ElasticsearchDataExplorerProvider({ node: 'http://localhost:9200' });
        const config = (Client as any).mock.calls.at(-1)[0];
        expect(config).toMatchObject({ node: 'http://localhost:9200' });
        expect(typeof config.Serializer).toBe('function');
        const serializer = new (config.Serializer as any)();
        // the fake base class has no deserialize of its own; the subclass reads JSON through the exact parser
        // a big integer is a bigint (the engine writes its digits and names the type `bigint`), a request writes it as a string
        const answer = serializer.deserialize('{"big":9007199254740993,"price":1.0}');
        expect(answer).toEqual({ big: 9007199254740993n, price: 1 });
        expect(serializer.serialize({ sort: [9007199254740993n, 5] })).toBe('{"sort":["9007199254740993",5]}');
    });

    it('shows a response that is no table as the text the engine sent, numbers as it wrote them', async () => {
        const { Client } = await import('@elastic/elasticsearch');
        const text = '{"_id":"1","_source":{"price":1.0,"big":9007199254740993,"exp":1.0E21}}';
        const provided = provider();
        const serializer = new ((Client as any).mock.calls.at(-1)[0].Serializer as any)();
        h.state.route = () => serializer.deserialize(text);
        const result = await provided.executeAsync(ctx('GET /ix/_doc/1'));
        expect(result.columns).toEqual(['response']);
        expect(result.rows).toEqual([[text]]);
    });
});

describe('executeAsync: search requests', () => {
    it('pushes the row cap down as size = maxRows + 1 when the body has none', async () => {
        h.state.route = () => ({ hits: { total: { value: 2, relation: 'eq' }, hits: [] } });
        await provider().executeAsync(ctx('POST /docs/_search\n{"query":{"match_all":{}}}'));
        expect(last().params.body).toMatchObject({ query: { match_all: {} }, size: 101 });
    });

    it('caps the pushed size at 10,000', async () => {
        h.state.route = () => ({ hits: { hits: [] } });
        await provider().executeAsync(ctx('POST /docs/_search\n{}', { maxRows: 50000 }));
        expect(last().params.body.size).toBe(10000);
    });

    it('keeps a size the user wrote (body or URL)', async () => {
        h.state.route = () => ({ hits: { hits: [] } });
        await provider().executeAsync(ctx('POST /docs/_search\n{"size": 7}'));
        expect(last().params.body.size).toBe(7);
        await provider().executeAsync(ctx('GET /docs/_search?size=3'));
        expect(last().params.querystring).toMatchObject({ size: '3' });
        expect(last().params.body).toBeUndefined();
    });

    it('puts the size in the URL when a search has no body', async () => {
        h.state.route = () => ({ hits: { hits: [] } });
        await provider().executeAsync(ctx('GET /docs/_search'));
        expect(last().params.querystring).toMatchObject({ size: '101', timeout: '7000ms' });
        expect(last().params.body).toBeUndefined();
    });

    it('adds a timeout to the body when the user set none, and keeps theirs', async () => {
        h.state.route = () => ({ hits: { hits: [] } });
        await provider().executeAsync(ctx('POST /docs/_search\n{"query":{"match_all":{}}}'));
        expect(last().params.body.timeout).toBe('7000ms');
        await provider().executeAsync(ctx('POST /docs/_search\n{"timeout":"1s"}'));
        expect(last().params.body.timeout).toBe('1s');
    });

    it('does not touch other requests', async () => {
        await provider().executeAsync(ctx('GET /_cluster/health'));
        expect(last().params.body).toBeUndefined();
        expect(last().params.querystring).toEqual({});
        await provider().executeAsync(ctx('POST /docs/_count\n{"query":{"match_all":{}}}'));
        expect(last().params.body).toEqual({ query: { match_all: {} } });
    });

    it('sets truncated when fewer hits came back than matched', async () => {
        h.state.route = () => ({ hits: { total: { value: 500, relation: 'eq' }, hits: [hit('1', { a: 1 }), hit('2', { a: 2 })] } });
        const r = await provider().executeAsync(ctx('POST /docs/_search\n{"size": 2}'));
        expect(r.truncated).toBe(true);
        expect(r.rowCount).toBe(2);
    });

    it('is not truncated when every match came back', async () => {
        h.state.route = () => ({ hits: { total: { value: 2, relation: 'eq' }, hits: [hit('1', { a: 1 }), hit('2', { a: 2 })] } });
        expect((await provider().executeAsync(ctx('POST /docs/_search\n{}'))).truncated).toBe(false);
    });

    it('is truncated when the total is a lower bound (relation gte)', async () => {
        h.state.route = () => ({ hits: { total: { value: 2, relation: 'gte' }, hits: [hit('1', { a: 1 }), hit('2', { a: 2 })] } });
        expect((await provider().executeAsync(ctx('POST /docs/_search\n{}'))).truncated).toBe(true);
    });

    it('is not truncated by a size 0 request', async () => {
        h.state.route = () => ({ hits: { total: { value: 9, relation: 'eq' }, hits: [] } });
        expect((await provider().executeAsync(ctx('POST /docs/_search\n{"size": 0}'))).truncated).toBe(false);
    });

    it('cuts the rows at maxRows and says so', async () => {
        h.state.route = () => ({ hits: { total: { value: 3, relation: 'eq' }, hits: [hit('1', { a: 1 }), hit('2', { a: 2 }), hit('3', { a: 3 })] } });
        const r = await provider().executeAsync(ctx('POST /docs/_search\n{}', { maxRows: 2 }));
        expect(r.rows).toHaveLength(2);
        expect(r.truncated).toBe(true);
    });

    it('answers _id, _index, _score then the _source keys in first-seen order, and fields, highlight, sort', async () => {
        h.state.route = () => ({
            hits: {
                hits: [
                    hit('1', { b: 1, a: 2 }, { sort: [5], highlight: { a: ['<em>x</em>'] } }),
                    hit('2', { c: 3, a: 4 }, { fields: { d: [1] } }),
                ],
            },
        });
        const r = await provider().executeAsync(ctx('POST /docs/_search\n{}'));
        expect(r.columns).toEqual(['_id', '_index', '_score', 'b', 'a', 'c', 'fields', 'highlight', 'sort']);
        expect(r.rows[0]).toEqual(['1', 'docs', 1, 1, 2, undefined, undefined, { a: ['<em>x</em>'] }, [5]]);
        expect(r.rows[1]).toEqual(['2', 'docs', 1, undefined, 4, 3, { d: [1] }, undefined, undefined]);
    });

    it('answers the whole response when a size 0 search has aggregations and no hits', async () => {
        const response = { hits: { total: { value: 4, relation: 'eq' }, hits: [] }, aggregations: { by_tag: { buckets: [] } } };
        h.state.route = () => response;
        const r = await provider().executeAsync(ctx('POST /docs/_search\n{"size":0,"aggs":{"by_tag":{"terms":{"field":"tag"}}}}'));
        expect(r.columns).toEqual(['response']);
        expect(JSON.parse(r.rows[0][0] as string)).toEqual(response);
    });

    it('answers hits and aggregations as two result sets: the hits, then one row per top-level aggregation', async () => {
        const by_tag = { buckets: [{ key: 'a', doc_count: 2 }] };
        h.state.route = () => ({ hits: { hits: [hit('1', { a: 1 })] }, aggregations: { by_tag, total: { value: 3 } } });
        const r = await provider().executeAsync(ctx('POST /docs/_search\n{"aggs":{}}'));
        // the top-level fields mirror the hits
        expect(r.columns).toEqual(['_id', '_index', '_score', 'a']);
        expect(r.rows).toEqual([['1', 'docs', 1, 1]]);
        expect(r.messages).toBeUndefined();
        expect(r.results).toHaveLength(2);
        expect(r.results![0]).toMatchObject({ statement: 'hits', columns: ['_id', '_index', '_score', 'a'], rows: [['1', 'docs', 1, 1]], rowCount: 1 });
        expect(r.results![1]).toMatchObject({
            statement: 'aggregations',
            columns: ['aggregation', 'value'],
            rows: [['by_tag', by_tag], ['total', { value: 3 }]],
            rowCount: 2,
            truncated: false,
        });
    });

    it('a search with hits and no aggregations has no results array of its own', async () => {
        h.state.route = () => ({ hits: { hits: [hit('1', { a: 1 })] } });
        expect((await provider().executeAsync(ctx('POST /docs/_search\n{}'))).results).toBeUndefined();
    });

    it('answers every other response as one response column and _cat as records', async () => {
        h.state.route = () => ({ status: 'green' });
        const r = await provider().executeAsync(ctx('GET /_cluster/health'));
        expect(r.columns).toEqual(['response']);
        h.state.route = () => [{ index: 'a', health: 'green' }];
        const cat = await provider().executeAsync(ctx('GET /_cat/indices'));
        expect(cat.columns).toEqual(['index', 'health']);
        expect(last().params.querystring).toEqual({ format: 'json' });
    });

    it('keeps the URL parameters of the request line apart from the path', async () => {
        h.state.route = () => [];
        await provider().executeAsync(ctx('GET /_cat/indices?h=index,health&v=true'));
        expect(last().params.path).toBe('/_cat/indices');
        expect(last().params.querystring).toEqual({ h: 'index,health', v: 'true', format: 'json' });
    });
});

describe('executeAsync: errors, abort and timeout', () => {
    it('turns a 400 into an error result with the engine reason and the status', async () => {
        h.state.route = () => {
            throw responseError(400, { error: { type: 'parsing_exception', reason: 'unknown query [bogus]' }, status: 400 });
        };
        const r = await provider().executeAsync(ctx('POST /docs/_search\n{"query":{"bogus":{}}}'));
        expect(r.success).toBe(false);
        expect(r.error).toBe('Elasticsearch answered 400: unknown query [bogus] (parsing_exception)');
        expect(r.rows).toEqual([]);
    });

    it('turns a 500 into an error result', async () => {
        h.state.route = () => {
            throw responseError(500, { error: { type: 'search_phase_execution_exception', reason: 'all shards failed' } });
        };
        const r = await provider().executeAsync(ctx('GET /docs/_search'));
        expect(r.success).toBe(false);
        expect(r.error).toMatch(/^Elasticsearch answered 500: all shards failed/);
    });

    it('falls back to the type when the engine gave no reason, and reads a text error', async () => {
        h.state.route = () => {
            throw responseError(404, { error: { type: 'index_not_found_exception' } });
        };
        expect((await provider().executeAsync(ctx('GET /nope/_search'))).error).toBe('Elasticsearch answered 404: index_not_found_exception');
        h.state.route = () => {
            throw responseError(405, { error: 'Incorrect HTTP method' });
        };
        expect((await provider().executeAsync(ctx('GET /_x'))).error).toBe('Elasticsearch answered 405: Incorrect HTTP method');
    });

    it('passes the abort signal and the source timeout to the transport', async () => {
        const controller = new AbortController();
        h.state.route = () => ({ hits: { hits: [] } });
        await provider().executeAsync(ctx('GET /docs/_search', { signal: controller.signal }));
        expect(last().options).toEqual({ signal: controller.signal, requestTimeout: 7000 });
    });

    it('rejects, not answers, when the signal aborted', async () => {
        const controller = new AbortController();
        h.state.route = () => {
            controller.abort();
            throw new Error('Request aborted');
        };
        await expect(provider().executeAsync(ctx('GET /docs/_search', { signal: controller.signal }))).rejects.toThrow('Request aborted');
    });

    it('does not send when the signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(provider().executeAsync(ctx('GET /docs/_search', { signal: controller.signal }))).rejects.toThrow(/abort/i);
        expect(sent()).toHaveLength(0);
    });

    it('still answers a bad request line or body as an error result', async () => {
        expect((await provider().executeAsync(ctx('PATCH /x'))).error).toMatch(/unsupported http method/i);
        expect((await provider().executeAsync(ctx('POST /x/_search\n{nope'))).success).toBe(false);
        expect(sent()).toHaveLength(0);
    });
});

// ── objects ─────────────────────────────────────────────────────────

const CAT = [
    { index: 'orders', health: 'green', status: 'open', 'docs.count': '120', 'store.size': '1mb', pri: '1', rep: '1' },
    { index: '.kibana', health: 'green', status: 'open', 'docs.count': '3', 'store.size': '10kb', pri: '1', rep: '0' },
    { index: 'logs-2024', health: 'yellow', status: 'open', 'docs.count': '9000', 'store.size': '5mb', pri: '2', rep: '1' },
    { index: 'Archive', health: 'red', status: 'open', 'docs.count': null, 'store.size': null, pri: '1', rep: '1' },
    { index: 'users', health: 'green', status: 'open', 'docs.count': '7', 'store.size': '2kb', pri: '1', rep: '1' },
];

describe('listObjectsAsync', () => {
    beforeEach(() => {
        h.state.route = (p) => (p.path === '/_cat/indices' ? CAT : undefined);
    });

    it('asks _cat/indices for the columns it needs, open indices only', async () => {
        await provider().listObjectsAsync({}, opctx());
        expect(last().params).toMatchObject({ method: 'GET', path: '/_cat/indices', querystring: { format: 'json', h: 'index,health,status,docs.count,store.size,pri,rep', expand_wildcards: 'open' } });
    });

    it('skips dot-indices, sorts by name and answers the total, rows and health', async () => {
        const page = await provider().listObjectsAsync({}, opctx());
        expect(page.items.map((i) => i.name)).toEqual(['Archive', 'logs-2024', 'orders', 'users']);
        expect(page.total).toBe(4);
        expect(page.nextCursor).toBeUndefined();
        expect(page.items[2]).toEqual({ name: 'orders', label: 'orders', type: 'index', subtype: 'green', rows: 120 });
        expect(page.items[0].rows).toBeUndefined();
    });

    it('filters by q as a case-insensitive substring', async () => {
        const page = await provider().listObjectsAsync({ q: 'ARCH' }, opctx());
        expect(page.items.map((i) => i.name)).toEqual(['Archive']);
        expect(page.total).toBe(1);
    });

    it('pages, with the total of all matches', async () => {
        const second = await provider().listObjectsAsync({ page: 2, size: 3 }, opctx());
        expect(second.items.map((i) => i.name)).toEqual(['users']);
        expect(second.total).toBe(4);
    });

    it('resolves an index by exact name through _cat/indices/<name>, encoded', async () => {
        h.state.route = (p) => (p.path === '/_cat/indices/orders' ? [CAT[0]] : undefined);
        expect(await provider().resolveObjectAsync('orders', opctx())).toMatchObject({ name: 'orders', type: 'index' });
        expect(last().params.path).toBe('/_cat/indices/orders');
    });

    it('does not resolve a dot-index, an alias, a pattern or a missing index', async () => {
        expect(await provider().resolveObjectAsync('.kibana', opctx())).toBeUndefined();
        expect(sent()).toHaveLength(0);
        h.state.route = () => [CAT[0], CAT[2]];
        expect(await provider().resolveObjectAsync('logs*', opctx())).toBeUndefined();
        expect(last().params.path).toBe('/_cat/indices/logs*');
        h.state.route = () => {
            throw responseError(404, { error: { type: 'index_not_found_exception', reason: 'no such index' } });
        };
        expect(await provider().resolveObjectAsync('gone', opctx())).toBeUndefined();
    });

    it('encodes an index name that needs it', async () => {
        h.state.route = () => [];
        await provider().resolveObjectAsync('a/b c,d?e#f', opctx());
        expect(last().params.path).toBe('/_cat/indices/a%2Fb%20c%2Cd%3Fe%23f');
    });
});

// ── describe ────────────────────────────────────────────────────────

describe('describeObjectAsync', () => {
    const MAPPING = {
        docs: {
            mappings: {
                properties: {
                    title: { type: 'text', fields: { keyword: { type: 'keyword', ignore_above: 256 } } },
                    price: { type: 'float' },
                    user: { properties: { name: { type: 'keyword' }, geo: { properties: { lat: { type: 'double' } } } } },
                    tags: { type: 'nested', properties: { label: { type: 'keyword' } } },
                    meta: { type: 'object' },
                },
            },
        },
    };

    const routes = (overrides: Record<string, unknown> = {}) =>
        (p: any) => {
            if (p.path in overrides) {
                const answer = overrides[p.path];
                if (answer instanceof Error) throw answer;
                return answer;
            }
            switch (p.path) {
                case '/docs/_mapping':
                    return MAPPING;
                case '/_cat/indices/docs':
                    return [{ index: 'docs', health: 'yellow', status: 'open', 'docs.count': '42', 'store.size': '12kb', pri: '2', rep: '1' }];
                case '/docs/_alias':
                    return { docs: { aliases: { current: {}, all: {} } } };
                case '/docs/_settings':
                    return { docs: { settings: { index: { creation_date: '1700000000000', number_of_shards: '2', number_of_replicas: '1' } } } };
                default:
                    return undefined;
            }
        };

    it('flattens objects, nested properties and multi-fields with dots, _id first as the primary key', async () => {
        h.state.route = routes();
        const d = await provider().describeObjectAsync(index('docs'), opctx());
        expect(d.fields.map((f) => [f.name, f.type])).toEqual([
            ['_id', 'keyword'],
            ['title', 'text'],
            ['title.keyword', 'keyword'],
            ['price', 'float'],
            ['user.name', 'keyword'],
            ['user.geo.lat', 'double'],
            ['tags.label', 'keyword'],
            ['meta', 'object'],
        ]);
        expect(d.fields[0]).toMatchObject({ key: 'primary', nullable: false });
        expect(d.indexes).toEqual([]);
        expect(d.references).toEqual([]);
    });

    it('answers documents, store size, shards, replicas, health, status, aliases and creation date', async () => {
        h.state.route = routes();
        const d = await provider().describeObjectAsync(index('docs'), opctx());
        expect(Object.fromEntries(d.properties.map((p) => [p.name, p.value]))).toEqual({
            documents: '42',
            'store size': '12kb',
            'primary shards': '2',
            replicas: '1',
            health: 'yellow',
            status: 'open',
            aliases: 'current, all',
            created: '2023-11-14T22:13:20.000Z',
        });
    });

    it('omits the properties of a call that failed and keeps the rest', async () => {
        h.state.route = routes({ '/docs/_alias': responseError(403, { error: { reason: 'forbidden' } }), '/_cat/indices/docs': responseError(500, {}) });
        const d = await provider().describeObjectAsync(index('docs'), opctx());
        const names = d.properties.map((p) => p.name);
        expect(names).toEqual(['primary shards', 'replicas', 'created']);
        expect(d.properties.find((p) => p.name === 'primary shards')!.value).toBe('2');
        expect(d.fields.length).toBeGreaterThan(1);
    });

    it('keeps only _id when the mapping call failed', async () => {
        h.state.route = routes({ '/docs/_mapping': responseError(500, {}) });
        const d = await provider().describeObjectAsync(index('docs'), opctx());
        expect(d.fields.map((f) => f.name)).toEqual(['_id']);
    });

    it('encodes the index name in every call', async () => {
        h.state.route = () => ({});
        await provider().describeObjectAsync(index('we ird/name'), opctx());
        expect(sent().map((s) => s.params.path).sort()).toEqual([
            '/_cat/indices/we%20ird%2Fname',
            '/we%20ird%2Fname/_alias',
            '/we%20ird%2Fname/_mapping',
            '/we%20ird%2Fname/_settings',
        ]);
    });

    it('rejects when the signal aborts', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(provider().describeObjectAsync(index('docs'), opctx({ signal: controller.signal }))).rejects.toThrow(/abort/i);
    });

    it('getSchemaAsync flattens with dots, puts _id first as the key and skips dot-indices', async () => {
        h.state.route = (p) => {
            if (p.path === '/_cat/indices') return [{ index: 'docs' }, { index: '.kibana' }];
            if (p.path === '/docs/_mapping') return MAPPING;
            return undefined;
        };
        const schema = await provider().getSchemaAsync(OPTIONS);
        expect(schema.tables.map((t) => t.name)).toEqual(['docs']);
        expect(schema.tables[0].columns[0]).toMatchObject({ name: '_id', primaryKey: true });
        expect(schema.tables[0].columns.map((c) => c.name)).toContain('user.geo.lat');
        expect(sent().some((s) => s.params.path.includes('.kibana'))).toBe(false);
    });
});

// ── browse ──────────────────────────────────────────────────────────

describe('browseObjectAsync', () => {
    const MAPPING = {
        docs: { mappings: { properties: { title: { type: 'text', fields: { keyword: { type: 'keyword' } } }, body: { type: 'text' }, n: { type: 'long' }, tag: { type: 'keyword' } } } },
    };
    const page = (hits: any[], total = 250) => ({ hits: { total: { value: total, relation: 'eq' }, hits } });

    beforeEach(() => {
        h.state.route = (p) => {
            if (p.path === '/docs/_mapping') return MAPPING;
            if (p.path === '/docs/_search') return page([hit('1', { title: 'A', n: 1, obj: { x: 1 } }), hit('2', { title: 'B', extra: true })]);
            return undefined;
        };
    });

    it('searches with from, size, track_total_hits, the default _doc sort and match_all', async () => {
        const r = await provider().browseObjectAsync(index('docs'), { object: 'docs', page: 3, size: 50 }, undefined, opctx());
        expect(last().params.method).toBe('POST');
        expect(last().params.path).toBe('/docs/_search');
        expect(last().params.body).toEqual({ from: 100, size: 50, track_total_hits: true, sort: ['_doc'], _source: true, query: { match_all: {} }, timeout: '7000ms' });
        expect(r).toMatchObject({ page: 3, size: 50, total: 250, rowCount: 2, truncated: false });
    });

    it('answers _id then the top-level _source keys, objects stay objects', async () => {
        const r = await provider().browseObjectAsync(index('docs'), { object: 'docs', size: 10 }, undefined, opctx());
        expect(r.columns).toEqual(['_id', 'title', 'n', 'obj', 'extra']);
        expect(r.rows).toEqual([['1', 'A', 1, { x: 1 }, undefined], ['2', 'B', undefined, undefined, true]]);
    });

    it('limits _source to the fields asked for', async () => {
        await provider().browseObjectAsync(index('docs'), { object: 'docs', size: 10 }, ['_id', 'title', 'n'], opctx());
        expect(last().params.body._source).toEqual(['title', 'n']);
        await provider().browseObjectAsync(index('docs'), { object: 'docs', size: 10 }, ['_id'], opctx());
        expect(last().params.body._source).toBe(false);
    });

    it('sorts a keyword or number field', async () => {
        await provider().browseObjectAsync(index('docs'), { object: 'docs', size: 10, sort: { field: 'tag' } }, undefined, opctx());
        expect(last().params.body.sort).toEqual([{ tag: { order: 'asc' } }]);
        await provider().browseObjectAsync(index('docs'), { object: 'docs', size: 10, sort: { field: 'n', descending: true } }, undefined, opctx());
        expect(last().params.body.sort).toEqual([{ n: { order: 'desc' } }]);
    });

    it('sorts a text field through its .keyword sub-field', async () => {
        await provider().browseObjectAsync(index('docs'), { object: 'docs', size: 10, sort: { field: 'title' } }, undefined, opctx());
        expect(last().params.body.sort).toEqual([{ 'title.keyword': { order: 'asc' } }]);
    });

    it('refuses to sort a text field that has no keyword sub-field', async () => {
        await expect(provider().browseObjectAsync(index('docs'), { object: 'docs', size: 10, sort: { field: 'body' } }, undefined, opctx())).rejects.toThrow(/text field without a keyword sub-field/);
        expect(sent().some((s) => s.params.path === '/docs/_search')).toBe(false);
    });

    it('refuses a sort field the mapping does not have, and _id, without searching', async () => {
        for (const field of ['nope', 'x"; DROP', 'a.b', '_id']) {
            await expect(provider().browseObjectAsync(index('docs'), { object: 'docs', size: 10, sort: { field } }, undefined, opctx())).rejects.toThrow(/Cannot sort/);
        }
        expect(sent().some((s) => s.params.path === '/docs/_search')).toBe(false);
    });

    it('refuses a page that reaches past 10,000 documents, and allows the last one', async () => {
        await expect(provider().browseObjectAsync(index('docs'), { object: 'docs', page: 101, size: 100 }, undefined, opctx())).rejects.toThrow('Elasticsearch pages stop at 10,000 documents. Write a query with a filter or use search_after.');
        expect(sent()).toHaveLength(0);
        await provider().browseObjectAsync(index('docs'), { object: 'docs', page: 100, size: 100 }, undefined, opctx());
        expect(last().params.body.from).toBe(9900);
    });

    it('encodes the index in the path', async () => {
        h.state.route = () => page([]);
        await provider().browseObjectAsync(index('a b/c'), { object: 'a b/c', size: 5 }, undefined, opctx());
        expect(last().params.path).toBe('/a%20b%2Fc/_search');
    });

    it('passes the signal and timeout', async () => {
        const controller = new AbortController();
        await provider().browseObjectAsync(index('docs'), { object: 'docs', size: 5 }, undefined, opctx({ signal: controller.signal }));
        expect(last().options).toEqual({ signal: controller.signal, requestTimeout: 7000 });
    });
});

describe('countObjectAsync', () => {
    it('answers the count of GET /<index>/_count, exact', async () => {
        h.state.route = () => ({ count: 1234, _shards: {} });
        expect(await provider().countObjectAsync(index('we ird'), opctx())).toEqual({ count: 1234, estimated: false });
        expect(last().params).toMatchObject({ method: 'GET', path: '/we%20ird/_count' });
    });

    it('rejects an answer without a count', async () => {
        h.state.route = () => ({});
        await expect(provider().countObjectAsync(index('docs'), opctx())).rejects.toThrow(/count/);
    });
});

// ── explain ─────────────────────────────────────────────────────────

describe('explainAsync', () => {
    it('validates the query of a search with explain and rewrite', async () => {
        const raw = { valid: true, explanations: [{ index: 'docs', valid: true, explanation: '+title:a #*:*' }, { index: 'docs2', valid: true, explanation: '*:*' }] };
        h.state.route = () => raw;
        const plan = await provider().explainAsync(ctx('POST /docs,docs2/_search\n{"query":{"match":{"title":"a"}},"size":5}'));
        expect(last().params).toEqual({
            method: 'GET',
            path: '/docs,docs2/_validate/query',
            querystring: { explain: 'true', rewrite: 'true' },
            body: { query: { match: { title: 'a' } } },
        });
        expect(plan).toEqual({ format: 'text', text: 'docs: +title:a #*:*\ndocs2: *:*', raw });
    });

    it('explains match_all for a search without a body or a query, on every index', async () => {
        h.state.route = () => ({ valid: true, explanations: [] });
        const plan = await provider().explainAsync(ctx('GET /_search'));
        expect(last().params.path).toBe('/_validate/query');
        expect(last().params.body).toEqual({ query: { match_all: {} } });
        expect(plan.text).toBe('valid: true');
    });

    it('says valid: false with the error for an invalid query', async () => {
        h.state.route = () => ({ valid: false, explanations: [{ index: 'docs', valid: false, error: 'org.apache.lucene.queryparser.classic.ParseException' }] });
        const plan = await provider().explainAsync(ctx('POST /docs/_search\n{"query":{"query_string":{"query":"a:("}}}'));
        expect(plan.text).toBe('docs: valid: false, org.apache.lucene.queryparser.classic.ParseException');
    });

    it('refuses a request that is not a search', async () => {
        for (const query of ['GET /_cluster/health', 'POST /docs/_count\n{}', 'GET /_cat/indices', 'PUT /docs/_doc/1\n{}']) {
            await expect(provider().explainAsync(ctx(query))).rejects.toThrow(/not supported for this request/);
        }
        expect(sent()).toHaveLength(0);
    });
});

// ── export ──────────────────────────────────────────────────────────

describe('exportRowsAsync', () => {
    const docs = (from: number, n: number) => Array.from({ length: n }, (_, i) => hit(String(from + i), { n: from + i }, { sort: [from + i] }));

    /** A cluster of `total` documents that can (or cannot) give a point in time. */
    function cluster(total: number, pit: boolean) {
        h.state.route = (p) => {
            if (p.path === '/docs/_pit') {
                if (!pit) throw responseError(400, { error: { reason: 'no pit' } });
                return { id: 'pit-1' };
            }
            if (p.path === '/_pit') return { succeeded: true };
            if (p.path === '/_search') {
                const after = p.body.search_after?.[0] ?? -1;
                const from = after + 1;
                return { pit_id: 'pit-2', hits: { hits: docs(from, Math.max(0, Math.min(p.body.size, total - from))) } };
            }
            if (p.path === '/docs/_search') {
                const from = p.body.from;
                return { hits: { hits: docs(from, Math.max(0, Math.min(p.body.size, total - from))) } };
            }
            return undefined;
        };
    }

    const run = async (query: string, extra: Partial<DataExplorerExecutionContext> = {}) => {
        const chunks: { columns: string[] | null; rows: unknown[][] }[] = [];
        await provider().exportRowsAsync(ctx(query, { maxRows: 5000, ...extra }), async (columns, rows) => void chunks.push({ columns, rows: rows as unknown[][] }));
        return chunks;
    };

    it('pages with search_after on a point in time in chunks of 500, and closes the point in time', async () => {
        cluster(1200, true);
        const chunks = await run('POST /docs/_search\n{"query":{"match_all":{}},"size":3,"from":9}');
        expect(chunks.map((c) => c.rows.length)).toEqual([500, 500, 200]);
        const searches = sent().filter((s) => s.params.path === '/_search');
        expect(searches[0].params.body).toMatchObject({ size: 500, pit: { id: 'pit-1', keep_alive: '1m' }, sort: [{ _shard_doc: 'asc' }], query: { match_all: {} } });
        expect(searches[0].params.body.from).toBeUndefined();
        expect(searches[1].params.body.search_after).toEqual([499]);
        expect(searches[1].params.body.pit.id).toBe('pit-2');
        const open = sent().find((s) => s.params.path === '/docs/_pit')!;
        expect(open.params).toMatchObject({ method: 'POST', querystring: { keep_alive: '1m' } });
        expect(last().params).toEqual({ method: 'DELETE', path: '/_pit', body: { id: 'pit-2' } });
    });

    it('keeps the columns of the first chunk and does not show the sort values', async () => {
        cluster(600, true);
        const chunks = await run('POST /docs/_search\n{}');
        expect(chunks[0].columns).toEqual(['_id', '_index', '_score', 'n']);
        expect(chunks[1].columns).toEqual(chunks[0].columns);
        expect(chunks[0].rows[0]).toEqual(['0', 'docs', 1, 0]);
    });

    it('keeps a sort of the user and adds _shard_doc as the tiebreaker', async () => {
        cluster(10, true);
        await run('POST /docs/_search\n{"sort":[{"n":"desc"}]}');
        expect(sent().find((s) => s.params.path === '/_search')!.params.body.sort).toEqual([{ n: 'desc' }, { _shard_doc: 'asc' }]);
    });

    it('offers maxRows + 1 rows so the server can tell it was cut, and closes the point in time', async () => {
        cluster(5000, true);
        const chunks = await run('POST /docs/_search\n{}', { maxRows: 700 });
        expect(chunks.reduce((n, c) => n + c.rows.length, 0)).toBe(701);
        expect(last().params.path).toBe('/_pit');
    });

    it('falls back to from/size when a point in time cannot be opened', async () => {
        cluster(1100, false);
        const chunks = await run('POST /docs/_search\n{"query":{"match_all":{}}}');
        expect(chunks.map((c) => c.rows.length)).toEqual([500, 500, 100]);
        const searches = sent().filter((s) => s.params.path === '/docs/_search');
        expect(searches.map((s) => [s.params.body.from, s.params.body.size])).toEqual([[0, 500], [500, 500], [1000, 500]]);
        expect(sent().some((s) => s.params.path === '/_pit')).toBe(false);
    });

    it('stops the from/size fallback at 10,000 documents', async () => {
        cluster(50000, false);
        const chunks = await run('POST /docs/_search\n{}', { maxRows: 50000 });
        expect(chunks.reduce((n, c) => n + c.rows.length, 0)).toBe(10000);
    });

    it('uses from/size, not a point in time, when the request has URL parameters', async () => {
        cluster(10, true);
        await run('POST /docs/_search?routing=a\n{}');
        expect(sent().some((s) => s.params.path.endsWith('/_pit'))).toBe(false);
        expect(sent().find((s) => s.params.path === '/docs/_search')!.params.querystring).toEqual({ routing: 'a' });
    });

    it('closes the point in time when a search fails', async () => {
        cluster(1000, true);
        const base = h.state.route!;
        let n = 0;
        h.state.route = (p, o) => {
            if (p.path === '/_search' && ++n === 2) throw responseError(500, { error: { reason: 'shard failure' } });
            return base(p, o);
        };
        await expect(run('POST /docs/_search\n{}')).rejects.toThrow(/shard failure/);
        expect(last().params).toMatchObject({ method: 'DELETE', path: '/_pit' });
    });

    it('stops when the signal aborts, after closing the point in time', async () => {
        cluster(5000, true);
        const controller = new AbortController();
        const chunks: number[] = [];
        await provider().exportRowsAsync(ctx('POST /docs/_search\n{}', { maxRows: 5000, signal: controller.signal }), async (_c, rows) => {
            chunks.push(rows.length);
            controller.abort();
        });
        expect(chunks).toEqual([500]);
        expect(sent().filter((s) => s.params.path === '/_search')).toHaveLength(1);
    });

    it('runs any other request as one execute', async () => {
        h.state.route = () => [{ index: 'a' }, { index: 'b' }];
        const chunks = await run('GET /_cat/indices');
        expect(chunks).toEqual([{ columns: ['index'], rows: [['a'], ['b']] }]);
    });

    it('fails with the engine error of a request that fails', async () => {
        h.state.route = () => {
            throw responseError(400, { error: { reason: 'bad' } });
        };
        await expect(run('GET /_cluster/health')).rejects.toThrow(/answered 400: bad/);
    });
});

// ── through the routes ──────────────────────────────────────────────

describe('through the data explorer routes', () => {
    let cli: CliServerResult;
    const DE = '/api/qcli/data-explorer';

    beforeAll(() => {
        cli = createCliServer({
            configure: (b) => {
                b.addDataExplorerProvider(provider(), { ...OPTIONS, name: 'es' });
            },
        });
    });

    afterAll(() => {
        cli?.eventSocketManager.dispose();
        cli?.logSocketManager.dispose();
    });

    beforeEach(() => {
        h.state.route = (p) => {
            if (p.path === '/_cat/indices') return CAT;
            if (p.path.startsWith('/_cat/indices/')) return CAT.filter((r) => p.path === `/_cat/indices/${r.index}`);
            if (p.path === '/orders/_mapping') return { orders: { mappings: { properties: { sku: { type: 'keyword' }, note: { type: 'text' } } } } };
            if (p.path === '/orders/_search') return { hits: { total: { value: 120, relation: 'eq' }, hits: [hit('a', { sku: 'z' }), hit('b', { sku: 'y' })] } };
            if (p.path === '/orders/_validate/query') return { valid: true, explanations: [{ index: 'orders', valid: true, explanation: '*:*' }] };
            if (p.path === '/orders/_count') return { count: 120 };
            return undefined;
        };
    });

    it('/sources declares the search capabilities', async () => {
        const res = await request(cli.app).get(`${DE}/sources`).expect(200);
        const source = res.body.find((s: any) => s.name === 'es');
        expect(source).toMatchObject({ kind: 'search', terms: { object: 'index', field: 'field' } });
        expect(source.capabilities).toMatchObject({ objects: true, describe: true, browse: 'page', browseSort: true, count: true, explain: true, cancel: 'request' });
    });

    it('/objects lists the indices with a total', async () => {
        const res = await request(cli.app).get(`${DE}/objects`).query({ source: 'es', q: 'o' }).expect(200);
        expect(res.body.items.map((i: any) => i.name)).toEqual(['logs-2024', 'orders']);
        expect(res.body.total).toBe(2);
    });

    it('/objects/browse sorts by a keyword field and pages', async () => {
        const res = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'es', object: 'orders', page: 1, size: 2, sort: { field: 'sku', descending: true } }).expect(200);
        expect(res.body).toMatchObject({ success: true, columns: ['_id', 'sku'], total: 120, page: 1, size: 2 });
        expect(res.body.rows).toEqual([['a', 'z'], ['b', 'y']]);
        expect(sent().find((s) => s.params.path === '/orders/_search')!.params.body.sort).toEqual([{ sku: { order: 'desc' } }]);
    });

    it('/objects/browse answers an error for a sort on a text field, and 404 for an unknown index', async () => {
        const text = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'es', object: 'orders', sort: { field: 'note' } });
        expect(text.body.success).toBe(false);
        expect(text.body.error).toMatch(/text field/);
        const unknown = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'es', object: 'nope' });
        expect(unknown.status).toBe(404);
    });

    it('/objects/count answers the count', async () => {
        const res = await request(cli.app).post(`${DE}/objects/count`).send({ source: 'es', object: 'orders' }).expect(200);
        expect(res.body).toMatchObject({ object: 'orders', count: 120, estimated: false });
    });

    it('/explain answers a text plan for a search', async () => {
        const res = await request(cli.app).post(`${DE}/explain`).send({ source: 'es', query: 'POST /orders/_search\n{"query":{"match_all":{}}}' }).expect(200);
        expect(res.body).toMatchObject({ source: 'es', format: 'text', text: 'orders: *:*' });
    });

    it('/execute answers an engine error as an error result', async () => {
        h.state.route = () => {
            throw responseError(400, { error: { reason: 'bad query' } });
        };
        const res = await request(cli.app).post(`${DE}/execute`).send({ source: 'es', query: 'GET /orders/_search' }).expect(200);
        expect(res.body.success).toBe(false);
        expect(res.body.error).toMatch(/answered 400: bad query/);
    });
});

// ── access ──────────────────────────────────────────────────────────

describe('describeAccessAsync', () => {
    const PRIVILEGES = ['read', 'write', 'create_index', 'delete_index', 'manage'];
    const HELLO = { name: 'node', version: { number: '8.15.3' }, tagline: 'You Know, for Search' };
    /** A cluster with security: the user, and what `_has_privileges` answers for the indices and the cluster. */
    function secured(user: Record<string, unknown>, index: Record<string, Record<string, boolean>>, cluster: Record<string, boolean> = {}): void {
        h.state.route = (params) => {
            if (params.path === '/') return HELLO;
            if (params.path === '/_security/_authenticate') return user;
            if (params.path === '/_security/user/_has_privileges') return { has_all_requested: false, username: user.username, index, cluster };
            return undefined;
        };
    }
    const priv = (...granted: string[]) => Object.fromEntries(PRIVILEGES.map((p) => [p, granted.includes(p)]));
    const access = (...names: string[]) => provider().describeAccessAsync!({ objects: async () => names.map(index), allowed: () => true }, opctx());

    it('reads _security/_authenticate, then _has_privileges for the listed indices and some cluster privileges, with the names in the body', async () => {
        secured({ username: 'it_rel_ro', roles: ['readers'], enabled: true }, { logs: priv('read'), 'we ird': priv('read') });
        const result = await access('logs', 'we ird');
        expect(sent().map((s) => `${s.params.method} ${s.params.path}`)).toEqual(['GET /_security/_authenticate', 'GET /', 'POST /_security/user/_has_privileges']);
        expect(last().params.body).toEqual({ cluster: ['all', 'manage', 'manage_security', 'monitor'], index: [{ names: ['logs', 'we ird'], privileges: PRIVILEGES }] });
        expect(result.account).toEqual({ name: 'it_rel_ro', superuser: false });
        expect(result.roles).toEqual(['readers']);
        expect(result.server).toEqual({ product: 'Elasticsearch', version: '8.15.3' });
        expect(result.objects).toEqual([{ object: 'logs', privileges: ['read'] }, { object: 'we ird', privileges: ['read'] }]);
        expect(result.summary).toEqual({ read: 'all', write: 'none', ddl: 'no', admin: 'no' });
        expect(result.grants?.[0]).toContain('"username":"it_rel_ro"');
    });

    it('says read some and write some for mixed index privileges, and ddl yes for manage on an index', async () => {
        secured({ username: 'app', roles: [] }, { logs: priv('read', 'write'), audit: priv(), orders: priv('read', 'manage') });
        const result = await access('logs', 'audit', 'orders');
        expect(result.summary).toEqual({ read: 'some', write: 'some', ddl: 'yes', admin: 'no' });
    });

    it('says everything for the superuser role or the all cluster privilege', async () => {
        secured({ username: 'elastic', roles: ['superuser'] }, {}, { all: true, manage: true, manage_security: true, monitor: true });
        const result = await access();
        expect(result.account).toEqual({ name: 'elastic', superuser: true });
        expect(result.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        // no index listed: _has_privileges is still asked for the cluster
        expect(last().params.body).toEqual({ cluster: ['all', 'manage', 'manage_security', 'monitor'] });
    });

    it('with security disabled names the account (security disabled) and allows everything', async () => {
        // a cluster without security has no handler for the endpoint (found against a real 8.15: 405)
        h.state.route = (params) => {
            if (params.path === '/') return HELLO;
            throw responseError(405, { error: 'Incorrect HTTP method for uri [/_security/_authenticate] and method [GET], allowed: [POST]', status: 405 });
        };
        const result = await access('logs');
        expect(result.account).toEqual({ name: '(security disabled)', superuser: true });
        expect(result.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(result.objects[0].object).toBe('logs');
        expect(result.notes).toEqual(['Security is not enabled on this cluster: every request is allowed.']);
        expect(sent().some((s) => s.params.path.includes('_has_privileges'))).toBe(false);
        for (const status of [400, 404]) {
            h.state.route = (params) => {
                if (params.path === '/') return HELLO;
                throw responseError(status, { error: 'no handler found for uri' });
            };
            expect((await access()).account.name).toBe('(security disabled)');
        }
    });

    it('degrades a failure (401, a failing _has_privileges) to unknown and a note instead of failing', async () => {
        h.state.route = (params) => {
            if (params.path === '/') return HELLO;
            throw responseError(401, { error: { type: 'security_exception', reason: 'missing authentication credentials' } });
        };
        const unauthenticated = await access('logs');
        expect(unauthenticated.account.name).toBe('(unknown)');
        expect(unauthenticated.summary).toEqual({ read: 'unknown', write: 'unknown', ddl: 'unknown', admin: 'unknown' });
        expect(unauthenticated.notes[0]).toContain('Could not read the account: Elasticsearch answered 401');
        h.state.route = (params) => {
            if (params.path === '/') return HELLO;
            if (params.path === '/_security/_authenticate') return { username: 'app', roles: ['r'] };
            throw responseError(403, { error: { type: 'security_exception', reason: 'action denied' } });
        };
        const noPrivileges = await access('logs');
        expect(noPrivileges.account.name).toBe('app');
        expect(noPrivileges.summary).toEqual({ read: 'unknown', write: 'unknown', ddl: 'unknown', admin: 'unknown' });
        expect(noPrivileges.notes[0]).toContain('Could not read the privileges');
    });
});

describe('paths with dot segments (unconfirmed item b)', () => {
    const PATHS = ['GET /../secret/_search', 'GET /orders/../secret/_search', 'POST /orders/./_search', 'GET /%2e%2e/secret/_search', 'GET /orders/%2E%2E/secret/_search', 'GET /orders/%252e%252e/secret/_search', 'POST /..%2fsecret/_search'];
    const allowed = { ...OPTIONS, allowedObjects: ['orders'] } as DataExplorerProviderOptions;
    const registryFor = async (options: DataExplorerProviderOptions) => {
        const { DataExplorerRegistry } = await import('../../plugins/data-explorer/data-explorer-registry');
        const { DataExplorerExecutor } = await import('../../plugins/data-explorer/data-explorer-executor');
        const registry = new DataExplorerRegistry();
        registry.register(provider(), options);
        return new DataExplorerExecutor(registry);
    };

    it.each(PATHS)('%s is refused by the policy on a read-only source and on a source with allowed objects, in execute, explain and export, and nothing is sent', async (query) => {
        for (const options of [OPTIONS, allowed]) {
            const executor = await registryFor({ ...options, readOnly: options === OPTIONS ? true : false } as DataExplorerProviderOptions);
            h.state.sent = [];
            const run = await executor.executeAsync({ source: 'es', query });
            const explain = await executor.explain({ source: 'es', query });
            const exported = await executor.exportRows({ source: 'es', query }, undefined, {}, async () => undefined);
            for (const answer of [run, explain, exported]) expect(answer.success, `${query} ${JSON.stringify(answer)}`).toBe(false);
            expect(sent(), query).toEqual([]);
        }
    });

    it('the provider itself refuses them on a writable source without restrictions (before anything is sent)', async () => {
        for (const query of PATHS.filter((q) => !q.includes('%2f'))) {
            h.state.sent = [];
            const result = await provider().executeAsync(ctx(query));
            expect(result.success, query).toBe(false);
            expect(result.error).toMatch(/"\." or "\.\." segment/);
            expect(sent()).toEqual([]);
        }
    });
});

describe('the row cap bounds a search the query sized itself (bounded-read audit)', () => {
    it('lowers an explicit size above the cap to the cap plus one, in the body and in the query string, and leaves a smaller one alone', async () => {
        h.state.route = () => ({ hits: { total: { value: 1000, relation: 'eq' }, hits: [] } });
        await provider().executeAsync(ctx('POST /docs/_search\n{"size": 10000, "query": {"match_all": {}}}'));
        expect(last().params.body.size).toBe(101);
        await provider().executeAsync(ctx('GET /docs/_search?size=5000'));
        expect(last().params.querystring!.size).toBe('101');
        await provider().executeAsync(ctx('POST /docs/_search\n{"size": 10}'));
        expect(last().params.body.size).toBe(10);
    });
});
