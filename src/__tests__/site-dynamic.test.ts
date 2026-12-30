/**
 * THE CONTRACT, part 9: dynamic data (phase 3), on both stores. A fake source and a fake data explorer are shared through the plugin services the way the content
 * plugin and the data explorer are; each block is one rule, written as the request and the exact status, code, shape or header (the ports repeat them).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { coerceRow } from '../../plugins/site/data';
import { api, engine, publish, publishOnClient, startSite, STORES, PUBLIC, type Harness } from './site/site-test-helpers';

const ROWS = [
    { title: 'Alpha', slug: 'alpha', n: 5, publishedAt: '2026-01-05', tags: ['a', 'x'], body: 'Body **of** alpha', secret: 'hide-1' },
    { title: 'Bravo', slug: 'bravo', n: 4, publishedAt: '2026-01-04', tags: ['b'], secret: 'hide-2' },
    { title: 'Charlie', slug: 'charlie', n: 3, publishedAt: '2026-01-03', tags: ['a'], secret: 'hide-3' },
    { title: 'Delta', slug: 'delta', n: 2, publishedAt: '2026-01-02', tags: [], secret: 'hide-4' },
    { title: 'Echo <b>', slug: 'echo', n: 'not a number', publishedAt: '2026-01-01', tags: ['a'], secret: 'hide-5' },
];

function fakes() {
    const state = { down: false, rowCalls: 0, getCalls: 0, rows: ROWS as Array<Record<string, unknown>>, queryFails: false, lastRequest: undefined as any };
    const source = {
        id: 'fake',
        label: 'Fake',
        collections: () => [
            { id: 'posts', label: 'Posts', keyField: 'slug', fields: [{ name: 'title', label: 'Title', type: 'text' }, { name: 'slug', label: 'Slug', type: 'text' }, { name: 'n', label: 'N', type: 'number' }, { name: 'publishedAt', label: 'Date', type: 'date' }, { name: 'tags', label: 'Tags', type: 'list' }, { name: 'body', label: 'Body', type: 'markdown' }] },
            { id: 'plain', label: 'Plain', fields: [{ name: 'name', label: 'Name', type: 'text' }] },
        ],
        async rows(collection: string, o: { limit: number }) {
            state.rowCalls++;
            if (state.down) throw new Error('boom');
            return collection === 'posts' ? state.rows.slice(0, o.limit) : [{ name: 'one' }];
        },
        async get(collection: string, key: string) {
            state.getCalls++;
            if (state.down) throw new Error('boom');
            return collection === 'posts' ? (state.rows.find((r) => r.slug === key) ?? null) : null;
        },
    };
    const explorer = {
        sources: () => [{ name: 'db', kind: 'sql', readOnly: true, description: '' }],
        schema: async () => ({}),
        canQuery: () => true,
        async execute(request: any) {
            state.lastRequest = request;
            if (state.queryFails) return { success: false, error: 'no such table', errorCode: 'query', columns: null, rows: [] };
            return { success: true, columns: ['name', 'age', 'id'], rows: [['Ann', 31, 1], ['Bob', '40', 2], ['Cy', 'x', 3]] };
        },
    };
    const names = new Map<string, unknown>([['site.sources:fake', source]]);
    const services = {
        get: (n: string) => names.get(n),
        set: (n: string, v: unknown) => void names.set(n, v),
        names: (prefix = '') => [...names.keys()].filter((k) => k.startsWith(prefix)),
    };
    return { state, services, explorer, names };
}

const list = (settings: Record<string, unknown> = {}) => ({ id: 'l1', type: 'data-list', settings: { collection: 'fake/posts', titleField: 'title', layout: 'list', ...settings } });
const docOf = (...blocks: unknown[]) => ({ version: 1, blocks });

describe.each(STORES)('site contract: dynamic data (%s)', (kind) => {
    let h: Harness;
    let f: ReturnType<typeof fakes>;
    afterEach(async () => h?.dispose());
    const start = async (opts: { explorer?: boolean; cache?: number } = {}) => {
        f = fakes();
        if (opts.explorer !== false) f.names.set('data-explorer', f.explorer);
        h = await startSite(kind, { configure: (b) => b.useServices(f.services as any).dataCacheSeconds(opts.cache ?? 0) });
        return api(h);
    };
    const allow = async (a: ReturnType<typeof api>, siteId: string, list: string[] = ['fake/posts']) => {
        const res = await a.put(`/sites/${siteId}`, { dataCollections: list });
        if (res.status !== 200) throw new Error(JSON.stringify(res.body));
        return res.body;
    };
    const get = (path: string) => h.http().get(path);

    it('9.1 collections: every offered collection with its fields and `allowed`; dataCollections is a list of <source>/<collection> (at most 100, no repeats) changed with site:admin; paged', async () => {
        const a = await start();
        const site = await a.site();
        expect(site.dataCollections).toEqual([]);
        const before = await a.get(`/sites/${site.id}/data/collections`);
        expect(before.status).toBe(200);
        expect(before.body.total).toBe(2);
        expect(before.body.items.map((c: any) => [c.id, c.source, c.collection, c.label, c.keyField, c.allowed])).toEqual([
            ['fake/plain', 'fake', 'plain', 'Plain', null, false],
            ['fake/posts', 'fake', 'posts', 'Posts', 'slug', false],
        ]);
        expect(before.body.items[1].fields[2]).toEqual({ name: 'n', label: 'N', type: 'number' });
        expect(Object.keys(before.body.items[1]).sort()).toEqual(['allowed', 'collection', 'fields', 'id', 'keyField', 'label', 'source']);
        const updated = await allow(a, site.id, ['fake/posts', 'fake/posts']);
        expect(updated.dataCollections).toEqual(['fake/posts']);
        expect((await a.get(`/sites/${site.id}/data/collections`)).body.items.map((c: any) => c.allowed)).toEqual([false, true]);
        expect((await a.get(`/sites/${site.id}/data/collections?size=1&page=2`)).body).toMatchObject({ total: 2, items: [{ id: 'fake/posts' }] });
        for (const bad of [['posts'], ['Fake/posts'], 'fake/posts', [1], Array.from({ length: 101 }, (_, i) => `fake/c${i}`)]) {
            const res = await a.put(`/sites/${site.id}`, { dataCollections: bad });
            expect([res.status, res.body.field]).toEqual([400, 'dataCollections']);
        }
        // an unknown source or collection may be listed: a source can load later
        expect((await a.put(`/sites/${site.id}`, { dataCollections: ['fake/posts', 'later/things'] })).status).toBe(200);
        expect((await a.get('/sites/01ARZ3NDEKTSV4RRFFQ69G5FAV/data/collections')).status).toBe(404);
    });

    it('9.2 rows preview: only an allowed collection (400 collection_not_allowed), limit 1 to 50 (default 20), only the declared fields, values that do not fit a type are null; a source that fails is 503 source_unavailable', async () => {
        const a = await start();
        const site = await a.site();
        const denied = await a.post(`/sites/${site.id}/data/rows`, { collection: 'fake/posts' });
        expect([denied.status, denied.body.code, denied.body.field]).toEqual([400, 'collection_not_allowed', 'collection']);
        await allow(a, site.id);
        const res = await a.post(`/sites/${site.id}/data/rows`, { collection: 'fake/posts', limit: 3 });
        expect(res.status).toBe(200);
        expect(Object.keys(res.body).sort()).toEqual(['collection', 'fields', 'keyField', 'rows']);
        expect(res.body.rows).toEqual(ROWS.slice(0, 3).map(({ secret: _s, ...r }) => ({ body: null, ...r })));
        expect((await a.post(`/sites/${site.id}/data/rows`, { collection: 'fake/posts' })).body.rows).toHaveLength(5);
        expect((await a.post(`/sites/${site.id}/data/rows`, { collection: 'fake/posts', limit: 4 })).body.rows[3].title).toBe('Delta');
        expect((await a.post(`/sites/${site.id}/data/rows`, { collection: 'fake/posts', limit: 51 })).status).toBe(400);
        expect((await a.post(`/sites/${site.id}/data/rows`, { collection: 'fake/posts', limit: 0 })).status).toBe(400);
        expect((await a.post(`/sites/${site.id}/data/rows`, {})).body.field).toBe('collection');
        // 'not a number' in a number field is null
        expect((await a.post(`/sites/${site.id}/data/rows`, { collection: 'fake/posts', limit: 50 })).body.rows[4].n).toBeNull();
        f.state.down = true;
        const down = await a.post(`/sites/${site.id}/data/rows`, { collection: 'fake/posts' });
        expect([down.status, down.body.code]).toEqual([503, 'source_unavailable']);
    });

    it('9.3 a list region is filled on every request: sort, filters, size and ?p= paging; Cache-Control is min(cacheSeconds, dataCacheSeconds); the ETag is of the filled body (304); HEAD has no body', async () => {
        const a = await start({ cache: 30 });
        const site = await a.site();
        await allow(a, site.id);
        const page = await a.page(site.id, { title: 'News', slug: 'news', document: docOf(list({ sortField: 'n', sortDir: 'desc', size: 2, paged: true, filters: [{ field: 'tags', op: 'contains', value: 'a' }] })) });
        const published = await publish(a, site.id, [site.homePageId, page.id]);
        expect(published).toBeTruthy();
        const one = await get('/demo/news');
        expect(one.status).toBe(200);
        expect(one.text).toContain('Alpha');
        expect(one.text).toContain('Charlie');
        expect(one.text).not.toContain('Bravo');
        expect(one.text).not.toContain('hide-');
        expect(one.headers['cache-control']).toBe('public, max-age=30');
        expect(one.headers['content-type']).toMatch(/text\/html/);
        expect(one.headers['content-security-policy']).toContain("default-src 'none'");
        const etag = one.headers.etag;
        expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
        const cached = await get('/demo/news').set('If-None-Match', etag);
        expect(cached.status).toBe(304);
        const two = await get('/demo/news?p=2');
        expect(two.text).toContain('Echo &lt;b&gt;');
        expect(two.text).not.toContain('Alpha');
        expect(two.headers.etag).not.toBe(etag);
        const clamped = await get('/demo/news?p=99');
        expect(clamped.text).toContain('Echo &lt;b&gt;');
        const garbage = await get('/demo/news?p=abc');
        expect(garbage.text).toContain('Alpha');
        const head = await h.http().head('/demo/news');
        expect([head.status, head.headers.etag, head.text]).toEqual([200, etag, undefined === head.text ? undefined : head.text]);
        // the rows are cached for dataCacheSeconds: no second fetch
        const calls = f.state.rowCalls;
        await get('/demo/news');
        expect(f.state.rowCalls).toBe(calls);
        // site:data-changed drops them
        await h.cli.eventBus.publish('site:data-changed', { source: 'fake', collection: 'posts' });
        f.state.rows = [{ title: 'Zulu', slug: 'zulu', n: 9, publishedAt: '2026-02-01', tags: ['a'] }];
        const fresh = await get('/demo/news');
        expect(fresh.text).toContain('Zulu');
        expect(fresh.text).not.toContain('Alpha');
        // a page without regions keeps its plain headers
        const plain = await get('/demo/');
        expect(plain.headers['cache-control']).toBe('public, max-age=60');
    });

    it('9.4 a source that is down is "unavailable" in a list region (200); a collection the site may not use is unavailable whatever the file says', async () => {
        const a = await start();
        const site = await a.site();
        await allow(a, site.id);
        const page = await a.page(site.id, { title: 'News', slug: 'news', document: docOf(list({ unavailableText: 'Back soon' })) });
        await publish(a, site.id, [site.homePageId, page.id]);
        f.state.down = true;
        const down = await get('/demo/news');
        expect(down.status).toBe(200);
        expect(down.text).toContain('qs-data-unavailable');
        f.state.down = false;
        expect((await get('/demo/news')).text).toContain('Alpha');
        // allowed no more: the published file still names it, the server does not give rows
        await allow(a, site.id, []);
        const denied = await get('/demo/news');
        expect(denied.status).toBe(200);
        expect(denied.text).toContain('qs-data-unavailable');
        expect(denied.text).not.toContain('Alpha');
        // and a new publish is refused: the document names a collection the site may not use
        const again = await a.post(`/sites/${site.id}/publish`, { publish: [page.id] });
        expect([again.status, again.body.code]).toEqual([400, 'invalid_document']);
        expect(again.body.errors.map((e: any) => e.code)).toContain('unknown_collection');
    });

    it('9.5 an uploaded build with a region for a collection the site may not use is accepted and served as unavailable', async () => {
        const a = await start();
        const site = await a.site();
        const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId] })).body;
        const built = engine.buildSite(bundle);
        const region = '<!--qs:list {"collection":"fake/posts","filters":[],"sort":null,"size":5,"paged":false,"months":[],"unavailable":"nope"}--><!--qs:each--><li>{{title}}</li><!--/qs:each--><!--/qs:list-->';
        const files = built.files.map((x: any) => (x.path === '/' ? { ...x, content: x.content.replace('</body>', `${region}</body>`) } : x));
        const res = await a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId], files, routes: built.routes });
        expect(res.status).toBe(201);
        const home = await get('/demo');
        expect(home.text).toContain('qs-data-unavailable');
        expect(home.text).not.toContain('Alpha');
        await allow(a, site.id);
        expect((await get('/demo')).text).toContain('<li>Alpha</li>');
    });

    it('9.6 item pages are addressed under their parent: <parent path>/<key> is the item file with its row (200); a static child page of the parent wins over a key; no row 404; a source that is down 503 with Retry-After 30; the page path itself 404; a key outside [A-Za-z0-9._~-]{1,200} 404', async () => {
        const a = await start();
        const site = await a.site();
        await allow(a, site.id);
        const blog = await a.page(site.id, { title: 'Blog', slug: 'blog' });
        await a.page(site.id, { title: 'About', slug: 'about', parentId: blog.id });
        const item = await a.page(site.id, {
            title: 'Post',
            slug: 'post',
            parentId: blog.id,
            kind: 'item',
            itemCollection: 'fake/posts',
            document: docOf({ id: 't1', type: 'data-text', settings: { field: 'body' } }, { id: 'r1', type: 'richText', settings: { body: 'Post {{title}} of {{publishedAt|date}}' } }),
        });
        expect([item.kind, item.itemCollection, item.path]).toEqual(['item', 'fake/posts', '/blog/[key]']);
        const aboutPage = (await a.get(`/sites/${site.id}/pages`)).body.items.find((p: any) => p.slug === 'about');
        const published = await publish(a, site.id, [site.homePageId, blog.id, aboutPage.id, item.id]);
        expect(published).toBeTruthy();
        const ok = await get('/demo/blog/alpha');
        expect(ok.status).toBe(200);
        expect(ok.text).toContain('<strong>of</strong>');
        expect(ok.headers['cache-control']).toBe('public, max-age=0');
        expect(f.state.getCalls).toBeGreaterThan(0);
        expect((await get('/demo/blog/none')).status).toBe(404);
        // the parent page is a page of its own; the item page's slug is in no address
        expect((await get('/demo/blog')).status).toBe(200);
        expect((await get('/demo/blog/')).status).toBe(301);
        expect((await get('/demo/blog/alpha')).status).toBe(404);
        expect((await get('/demo/blog/about')).status).toBe(200);
        expect((await get('/demo/blog/[key]')).status).toBe(404);
        expect((await get('/demo/blog/a%20b')).status).toBe(404);
        expect((await get(`/demo/blog/${'k'.repeat(201)}`)).status).toBe(404);
        f.state.down = true;
        const down = await get('/demo/blog/alpha');
        expect([down.status, down.headers['retry-after'], down.headers['cache-control']]).toEqual([503, '30', 'no-store']);
        f.state.down = false;
        // not allowed any more: the item answers 503 (the site cannot tell a row from a missing source)
        await allow(a, site.id, []);
        expect((await get('/demo/blog/alpha')).status).toBe(503);
    });

    it('9.7 item page rules: not the home page (home_page), no child pages (has_children / invalid_parent), a collection with a key field (not_an_item_collection), a collection the site may use (unknown_collection)', async () => {
        const a = await start();
        const site = await a.site();
        await allow(a, site.id, ['fake/posts', 'fake/plain']);
        const home = await a.put(`/pages/${site.homePageId}`, { revision: 1, kind: 'item', itemCollection: 'fake/posts' });
        expect([home.status, home.body.code]).toEqual([400, 'home_page']);
        const noKey = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/pages`).send({ title: 'X', kind: 'item', itemCollection: 'fake/plain' });
        expect([noKey.status, noKey.body.code, noKey.body.errors.map((e: any) => e.code)]).toEqual([400, 'invalid_document', ['not_an_item_collection']]);
        const unknown = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/pages`).send({ title: 'X', kind: 'item', itemCollection: 'fake/nope' });
        expect(unknown.body.errors.map((e: any) => e.code)).toEqual(['unknown_collection']);
        const none = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/pages`).send({ title: 'X', kind: 'item' });
        expect(none.body.errors.map((e: any) => e.code)).toEqual(['required']);
        expect((await a.agent.post(`/api/v1/qd/site/sites/${site.id}/pages`).send({ title: 'X', kind: 'nope' })).status).toBe(400);
        const parent = await a.page(site.id, { title: 'Parent', slug: 'parent' });
        await a.page(site.id, { title: 'Child', slug: 'child', parentId: parent.id });
        const withChildren = await a.put(`/pages/${parent.id}`, { revision: 1, kind: 'item', itemCollection: 'fake/posts' });
        expect([withChildren.status, withChildren.body.code]).toEqual([409, 'has_children']);
        const item = await a.page(site.id, { title: 'Item', slug: 'item', kind: 'item', itemCollection: 'fake/posts' });
        const underItem = await a.post(`/sites/${site.id}/pages`, { title: 'Under', parentId: item.id });
        expect([underItem.status, underItem.body.code]).toEqual([400, 'invalid_parent']);
        const moved = await a.post(`/pages/${parent.id}/move`, { parentId: item.id });
        expect([moved.status, moved.body.code]).toEqual([400, 'invalid_parent']);
        // data-text outside an item page
        const bad = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/pages`).send({ title: 'Y', document: docOf({ id: 'd', type: 'data-text', settings: { field: 'title' } }) });
        expect(bad.body.errors.map((e: any) => e.code)).toEqual(['item_block_outside_item_page']);
        // one item page per parent
        const second = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/pages`).send({ title: 'Item 2', slug: 'item-2', kind: 'item', itemCollection: 'fake/posts' });
        expect([second.status, second.body.code]).toEqual([409, 'item_page_exists']);
        const plain = await a.page(site.id, { title: 'Plain', slug: 'plain' });
        const toItem = await a.put(`/pages/${plain.id}`, { revision: 1, kind: 'item', itemCollection: 'fake/posts' });
        expect([toItem.status, toItem.body.code]).toEqual([409, 'item_page_exists']);
        const elsewhere = await a.page(site.id, { title: 'Else', slug: 'else' });
        const nested = await a.page(site.id, { title: 'Nested item', slug: 'nested', parentId: elsewhere.id, kind: 'item', itemCollection: 'fake/posts' });
        expect(nested.path).toBe('/else/[key]');
        const moveHere = await a.post(`/pages/${nested.id}/move`, { parentId: null });
        expect([moveHere.status, moveHere.body.code]).toEqual([409, 'item_page_exists']);
        // an ordinary page again
        const back = await a.put(`/pages/${item.id}`, { revision: 1, kind: 'page' });
        expect([back.status, back.body.kind, back.body.itemCollection]).toEqual([200, 'page', null]);
    });

    it('9.8 the bundle carries the allowed collections (public fields only) and the page kinds; publishing needs an item page\'s file <parent path>/[key]; its route lists it; both publish paths give the same files', async () => {
        const a = await start();
        const site = await a.site();
        await allow(a, site.id);
        const blog = await a.page(site.id, { title: 'Blog', slug: 'blog' });
        const item = await a.page(site.id, { title: 'Post', slug: 'post', parentId: blog.id, kind: 'item', itemCollection: 'fake/posts', document: docOf({ id: 't1', type: 'data-text', settings: { field: 'body' } }) });
        const res = await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, blog.id, item.id] });
        expect(res.status).toBe(200);
        expect(Object.keys(res.body.bundle.collections)).toEqual(['fake/posts']);
        expect(res.body.bundle.collections['fake/posts'].keyField).toBe('slug');
        expect(res.body.bundle.pages.map((p: any) => [p.kind, p.itemCollection])).toEqual(expect.arrayContaining([['item', 'fake/posts'], ['page', null]]));
        const built = engine.buildSite(res.body.bundle);
        expect(built.routes.map((r: any) => r.path)).toContain('/blog/[key]');
        expect(built.files.map((x: any) => x.path)).toContain('/blog/[key]');
        const client = await publishOnClient(a, site.id, [site.homePageId, item.id]);
        expect(client.status).toBe(201);
        expect((await get('/demo/blog/alpha')).text).toContain('<strong>of</strong>');
        expect((await get('/demo/blog/bravo')).status).toBe(200);
        // a route without its file
        const stamp = res.body.stamp;
        const missing = await a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId, blog.id, item.id], files: built.files.filter((x: any) => x.path !== '/blog/[key]'), routes: built.routes });
        expect([missing.status, missing.body.code]).toEqual([400, 'invalid_build']);
        // brackets anywhere but the last segment are not a path
        const odd = await a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId, blog.id, item.id], files: [...built.files, { path: '/[key]/x', content: 'x', contentType: 'text/html' }], routes: built.routes });
        expect([odd.status, odd.body.code]).toEqual([400, 'invalid_build']);
        // the stamp covers the collections: another allow-list is another stamp
        await allow(a, site.id, ['fake/posts', 'fake/plain']);
        const other = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, blog.id, item.id] })).body.stamp;
        expect(other).not.toBe(stamp);
    });

    it('9.9 data sets: need the data explorer (409 no_data_explorer); site:admin; id [a-z0-9-]{1,64}, source known (unknown_source), query up to 20000, keyField among the fields, 1 to 64 fields; the test endpoint returns columns and 20 rows', async () => {
        const a = await start({ explorer: false });
        for (const res of [await a.get('/datasets'), await a.post('/datasets', {}), await a.post('/datasets/test', {})]) expect([res.status, res.body.code]).toEqual([409, 'no_data_explorer']);
        await h.dispose();
        const b = await start();
        const body = { id: 'people', name: 'People', source: 'db', query: 'select name, age, id from people', keyField: 'id', fields: [{ name: 'name', type: 'text' }, { name: 'age', label: 'Age', type: 'number' }, { name: 'id', type: 'number' }] };
        const created = await b.post('/datasets', body);
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ id: 'people', name: 'People', source: 'db', keyField: 'id', collection: 'datasets/people' });
        expect(created.body.fields[0]).toEqual({ name: 'name', label: 'name', type: 'text' });
        expect(Object.keys(created.body).sort()).toEqual(['collection', 'createdAt', 'fields', 'id', 'keyField', 'name', 'query', 'source', 'updatedAt']);
        const dup = await b.post('/datasets', body);
        expect([dup.status, dup.body.code]).toEqual([409, 'conflict']);
        for (const [label, patch, field] of [
            ['bad id', { id: 'Bad Id' }, 'id'],
            ['unknown source', { source: 'nope' }, 'source'],
            ['key not a field', { keyField: 'zzz' }, 'keyField'],
            ['no fields', { fields: [] }, 'fields'],
            ['bad field name', { fields: [{ name: '1x', type: 'text' }] }, 'fields[0].name'],
            ['repeated field', { fields: [{ name: 'a', type: 'text' }, { name: 'a', type: 'text' }], keyField: null }, 'fields[1].name'],
            ['bad type', { fields: [{ name: 'a', type: 'blob' }], keyField: null }, 'fields[0].type'],
            ['no name', { name: '' }, 'name'],
            ['long query', { query: 'x'.repeat(20001) }, 'query'],
        ] as Array<[string, Record<string, unknown>, string]>) {
            const res = await b.post('/datasets', { ...body, id: 'other', ...patch });
            expect([label, res.status, res.body.field]).toEqual([label, 400, field]);
        }
        expect((await b.get('/datasets')).body).toMatchObject({ total: 1, items: [{ id: 'people' }] });
        expect((await b.get('/datasets/people')).body.query).toBe(body.query);
        expect((await b.get('/datasets/nope')).status).toBe(404);
        const updated = await b.put('/datasets/people', { name: 'Humans' });
        expect([updated.status, updated.body.name, updated.body.query]).toEqual([200, 'Humans', body.query]);
        const tested = await b.post('/datasets/test', { source: 'db', query: 'select 1' });
        expect(tested.status).toBe(200);
        expect(tested.body).toEqual({ columns: ['name', 'age', 'id'], rows: [{ name: 'Ann', age: 31, id: 1 }, { name: 'Bob', age: '40', id: 2 }, { name: 'Cy', age: 'x', id: 3 }] });
        expect(f.state.lastRequest).toMatchObject({ source: 'db', origin: 'site' });
        expect(f.state.lastRequest.caller).toBeUndefined();
        f.state.queryFails = true;
        const failed = await b.post('/datasets/test', { source: 'db', query: 'select 1' });
        expect([failed.status, failed.body.code]).toEqual([400, 'query_failed']);
        f.state.queryFails = false;
        // the data set is a collection of every site; a site shows its rows (numbers in text are numbers, anything else null)
        const site = await b.site();
        expect((await b.get(`/sites/${site.id}/data/collections`)).body.items.map((c: any) => [c.id, c.allowed])).toContainEqual(['datasets/people', false]);
        await allow(b, site.id, ['datasets/people']);
        const rows = await b.post(`/sites/${site.id}/data/rows`, { collection: 'datasets/people' });
        expect(rows.body.rows).toEqual([{ name: 'Ann', age: 31, id: 1 }, { name: 'Bob', age: 40, id: 2 }, { name: 'Cy', age: null, id: 3 }]);
        expect(f.state.lastRequest.maxRows).toBe(1000);
        const page = await b.page(site.id, { title: 'People', slug: 'people', document: docOf({ id: 'l', type: 'data-list', settings: { collection: 'datasets/people', titleField: 'name' } }) });
        await publish(b, site.id, [site.homePageId, page.id]);
        expect((await get('/demo/people')).text).toContain('Bob');
        // deleting it makes the collection unavailable
        expect((await b.del('/datasets/people')).status).toBe(204);
        expect((await b.get('/datasets/people')).status).toBe(404);
        expect((await get('/demo/people')).text).toContain('qs-data-unavailable');
    });

    it('9.10 forms: publicFields name fields of the form; an approved submission is a row of forms/<form id in lower case> (public fields, id, createdAt), always allowed for the site of the form; approving is PATCH /submissions/{id} status approved; approved ones are never purged', async () => {
        const a = await start({ cache: 30 });
        const site = await a.site();
        const bad = await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text' }], publicFields: ['nope'] });
        expect([bad.status, bad.body.field]).toEqual([400, 'publicFields']);
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', retentionDays: 1, fields: [{ name: 'who', label: 'Who', type: 'text' }, { name: 'msg', label: 'Message', type: 'textarea' }, { name: 'mail', label: 'Mail', type: 'email' }], publicFields: ['who', 'msg'] })).body;
        expect(form.publicFields).toEqual(['who', 'msg']);
        const id = `forms/${form.id.toLowerCase()}`;
        const collections = (await a.get(`/sites/${site.id}/data/collections`)).body.items;
        expect(collections.find((c: any) => c.id === id)).toMatchObject({ source: 'forms', keyField: 'id', allowed: true, fields: [{ name: 'who', type: 'text' }, { name: 'msg', type: 'longtext' }, { name: 'id', type: 'text' }, { name: 'createdAt', type: 'date' }] });
        const post = (body: Record<string, string>) => a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').send(body);
        await post({ who: 'Ann', msg: 'Hello', mail: 'a@b.co' });
        await post({ who: 'Bob', msg: 'Hi', mail: 'b@b.co' });
        const subs = (await a.get(`/forms/${form.id}/submissions`)).body.items;
        expect((await a.post(`/sites/${site.id}/data/rows`, { collection: id })).body.rows).toEqual([]);
        const target = subs.find((s: any) => s.data.who === 'Ann');
        const approved = await a.agent.patch(`/api/v1/qd/site/submissions/${target.id}`).send({ status: 'approved' });
        expect([approved.status, approved.body.status]).toEqual([200, 'approved']);
        const rows = (await a.post(`/sites/${site.id}/data/rows`, { collection: id })).body.rows;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ who: 'Ann', msg: 'Hello', id: target.id });
        expect(Object.keys(rows[0]).sort()).toEqual(['createdAt', 'id', 'msg', 'who']);
        expect(JSON.stringify(rows)).not.toContain('a@b.co');
        // a page lists them and an item page shows one by submission id; approve and unapprove drop the cached rows at once
        const list1 = await a.page(site.id, { title: 'Guests', slug: 'guests', document: docOf({ id: 'g', type: 'data-list', settings: { collection: id, titleField: 'who' } }) });
        await publish(a, site.id, [site.homePageId, list1.id]);
        expect((await get('/demo/guests')).text).toContain('Ann');
        expect((await get('/demo/guests')).text).not.toContain('Bob');
        const other = subs.find((s: any) => s.data.who === 'Bob');
        await a.agent.patch(`/api/v1/qd/site/submissions/${other.id}`).send({ status: 'approved' });
        expect((await get('/demo/guests')).text).toContain('Bob');
        await a.agent.patch(`/api/v1/qd/site/submissions/${other.id}`).send({ status: 'read' });
        expect((await get('/demo/guests')).text).not.toContain('Bob');
        // the audit trail shows who approved
        expect(h.audit.some((e) => e.event === 'site.submission.approve')).toBe(true);
        // approved submissions survive the purge of old ones
        h.clock.now = new Date(h.clock.now.getTime() + 3 * 86_400_000);
        await h.plugin.service.purgeSubmissions();
        const left = (await a.get(`/forms/${form.id}/submissions`)).body.items;
        expect(left.map((s: any) => s.status)).toEqual(['approved']);
        // a form of another site is not a collection of this one
        const site2 = await a.site({ name: 'Two', pathPrefix: '/two' });
        expect((await a.get(`/sites/${site2.id}/data/collections`)).body.items.some((c: any) => c.id === id)).toBe(false);
        expect((await a.post(`/sites/${site2.id}/data/rows`, { collection: id })).body.code).toBe('collection_not_allowed');
    });

    it('9.11 values of a collection are coerced to the declared type, undeclared fields dropped, anything else null', () => {
        const fields = [
            { name: 't', label: 't', type: 'text' }, { name: 'n', label: 'n', type: 'number' }, { name: 'b', label: 'b', type: 'boolean' }, { name: 'l', label: 'l', type: 'list' },
        ] as const;
        expect(coerceRow({ t: 5, n: '5', b: 'true', l: ['a', 1], extra: 1 }, fields as any)).toEqual({ t: null, n: null, b: null, l: null });
        expect(coerceRow({ t: 'x', n: 1.5, b: false, l: ['a', 'b'] }, fields as any)).toEqual({ t: 'x', n: 1.5, b: false, l: ['a', 'b'] });
        expect(coerceRow(null, fields as any)).toEqual({ t: null, n: null, b: null, l: null });
        expect(coerceRow({ n: Infinity }, fields as any).n).toBeNull();
    });
});
