/** Sites: create, read, update (per-field permissions are in site-permissions), delete, addresses, paging, info, catalog, stats. */
import { afterEach, describe, expect, it } from 'vitest';
import { api, startSite, STORES, type Harness } from './site/site-test-helpers';

describe.each(STORES)('site: sites (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async () => {
        h = await startSite(kind);
        return api(h);
    };

    it('creates a site with a home page, the default theme and its address', async () => {
        const a = await start();
        const site = await a.site({ name: 'My site', pathPrefix: '/blog', language: 'fr' });
        expect(site).toMatchObject({ name: 'My site', pathPrefix: '/blog', hosts: [], baseUrl: '', language: 'fr', title: 'My site', indexable: true, revision: 1, activeVersionId: null, pageCount: 1, url: '/blog' });
        expect(site.theme.colors.primary).toMatch(/^#/);
        const home = await a.get(`/pages/${site.homePageId}`);
        expect(home.body).toMatchObject({ slug: '', path: '/', state: 'draft', parentId: null, revision: 1 });
        expect(home.body.document).toEqual({ version: 1, blocks: [] });
    });

    it('answers the shape of the spec on read and the list is paged', async () => {
        const a = await start();
        for (const n of [1, 2, 3]) await a.site({ name: `S${n}`, pathPrefix: `/s${n}` });
        const res = await a.get('/sites?page=2&size=2');
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(3);
        expect(res.body.items).toHaveLength(1);
        expect(Object.keys(res.body.items[0]).sort()).toEqual(
            ['id', 'name', 'pathPrefix', 'hosts', 'baseUrl', 'language', 'title', 'description', 'logoMediaId', 'faviconMediaId', 'headerMenuId', 'footerMenuId', 'footerText', 'mediaFolder', 'header', 'footer', 'indexable', 'theme', 'themeId', 'themeVersion', 'themeScheme', 'dataCollections', 'scripts', 'consent', 'maintenance', 'homePageId', 'activeVersionId', 'isolateHost', 'sharesConsoleAddress', 'scriptsShareConsole', 'rebuildNeeded', 'revision', 'createdAt', 'updatedAt', 'pageCount', 'url'].sort(),
        );
    });

    it('the list can be searched by name, path or host (q, case-insensitive, any part), and the total is of the matches', async () => {
        const a = await start();
        await a.site({ name: 'Docs', pathPrefix: '/docs' });
        await a.site({ name: 'Shop', pathPrefix: '/shop', hosts: ['store.example.com'] });
        await a.site({ name: 'Blog', pathPrefix: '/news' });
        const names = async (q: string) => ((await a.get(`/sites?q=${encodeURIComponent(q)}`)).body.items as any[]).map((s) => s.name).sort();
        expect(await names('DOC')).toEqual(['Docs']);
        expect(await names('news')).toEqual(['Blog']);
        expect(await names('store.example')).toEqual(['Shop']);
        expect(await names('')).toEqual(['Blog', 'Docs', 'Shop']);
        expect(await names('zzz')).toEqual([]);
        const paged = await a.get('/sites?q=o&size=1');
        expect(paged.body.total).toBe(3);
        expect(paged.body.items).toHaveLength(1);
    });

    it.each([['page=0'], ['page=x'], ['size=0'], ['size=101'], ['size=abc'], ['page=-1']])('a bad paging query (%s) is 400 and never clamped', async (query) => {
        const a = await start();
        const res = await a.get(`/sites?${query}`);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid');
    });

    it('two sites conflict (409 address_taken) when their prefixes are equal and either has no hosts or they share a host', async () => {
        const a = await start();
        await a.site({ pathPrefix: '/a', hosts: ['a.example.com'] });
        // the same prefix, and the new site has no hosts
        const noHosts = await a.post('/sites', { name: 'B', pathPrefix: '/a' });
        expect(noHosts.status).toBe(409);
        expect(noHosts.body.code).toBe('address_taken');
        // the same prefix and a shared host
        const shared = await a.post('/sites', { name: 'C', pathPrefix: '/a', hosts: ['x.example.com', 'a.example.com'] });
        expect(shared.status).toBe(409);
        expect(shared.body.code).toBe('address_taken');
        // the same prefix on other hosts, another prefix on the same host: other addresses
        expect((await a.post('/sites', { name: 'D', pathPrefix: '/a', hosts: ['d.example.com'] })).status).toBe(201);
        expect((await a.post('/sites', { name: 'E', pathPrefix: '/e', hosts: ['a.example.com'] })).status).toBe(201);
        // a site with no hosts at a prefix blocks every site at that prefix
        await a.site({ name: 'F', pathPrefix: '/f' });
        expect((await a.post('/sites', { name: 'G', pathPrefix: '/f', hosts: ['g.example.com'] })).status).toBe(409);
    });

    it.each([
        ['a prefix with a capital', { pathPrefix: '/Blog' }, 'pathPrefix'],
        ['a prefix without a slash', { pathPrefix: 'blog' }, 'pathPrefix'],
        ['a prefix with a trailing slash', { pathPrefix: '/blog/' }, 'pathPrefix'],
        ['a prefix four segments deep', { pathPrefix: '/a/b/c/d' }, 'pathPrefix'],
        ['the reserved /api', { pathPrefix: '/api' }, 'pathPrefix'],
        ['the reserved /qd', { pathPrefix: '/qd/x' }, 'pathPrefix'],
        ['the reserved /ws', { pathPrefix: '/ws' }, 'pathPrefix'],
        ['a host with a port', { hosts: ['a.example.com:8080'] }, 'hosts'],
        ['a host that is not a name', { hosts: ['not a host'] }, 'hosts'],
        ['hosts that are not a list', { hosts: 'a.example.com' }, 'hosts'],
        ['twenty-one hosts', { hosts: Array.from({ length: 21 }, (_, i) => `h${i}.example.com`) }, 'hosts'],
        ['a baseUrl that is not http', { baseUrl: 'ftp://x.example.com' }, 'baseUrl'],
        ['a baseUrl with a trailing slash', { baseUrl: 'https://x.example.com/' }, 'baseUrl'],
        ['an empty name', { name: '' }, 'name'],
        ['a language that is not a tag', { language: 'en_US' }, 'language'],
    ])('refuses %s (400)', async (_label, body, field) => {
        const a = await start();
        const res = await a.post('/sites', { name: 'X', pathPrefix: '/x', ...body });
        expect(res.status).toBe(400);
        expect(res.body.field).toBe(field);
    });

    it('a site with no prefix and no host is the whole server (the empty prefix)', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '' });
        expect(site.pathPrefix).toBe('');
        expect(site.url).toBe('/');
        const again = await a.post('/sites', { name: 'Second', pathPrefix: '' });
        expect(again.status).toBe(409);
    });

    it('baseUrl, when set, is the url', async () => {
        const a = await start();
        const site = await a.site({ baseUrl: 'https://example.com/demo' });
        expect(site.url).toBe('https://example.com/demo');
    });

    it('updates a site with the revision it read; an old revision is a 409 conflict; a bad theme is 400 invalid_theme', async () => {
        const a = await start();
        const site = await a.site();
        const saved = await a.put(`/sites/${site.id}`, { revision: 1, title: 'Hello', footerText: 'Bye', theme: { ...site.theme, colors: { ...site.theme.colors, primary: '#112233' } } });
        expect(saved.status).toBe(200);
        expect(saved.body).toMatchObject({ title: 'Hello', footerText: 'Bye', revision: 2 });
        expect(saved.body.theme.colors.primary).toBe('#112233');
        const stale = await a.put(`/sites/${site.id}`, { revision: 1, title: 'Late' });
        expect(stale.status).toBe(409);
        expect(stale.body.code).toBe('conflict');
        const bad = await a.put(`/sites/${site.id}`, { revision: 2, theme: { colors: { primary: 'red' } } });
        expect(bad.status).toBe(400);
        expect(bad.body.code).toBe('invalid_theme');
        expect(bad.body.errors.length).toBeGreaterThan(0);
    });

    it('changing the address to one another site has is a conflict; the site itself may keep its own', async () => {
        const a = await start();
        const one = await a.site({ pathPrefix: '/one' });
        await a.site({ name: 'Two', pathPrefix: '/two' });
        expect((await a.put(`/sites/${one.id}`, { pathPrefix: '/two' })).body.code).toBe('address_taken');
        expect((await a.put(`/sites/${one.id}`, { pathPrefix: '/one', title: 'Same address' })).status).toBe(200);
    });

    it('deletes a site with everything in it; a missing site is 404', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'About' });
        expect((await a.del(`/sites/${site.id}`)).status).toBe(204);
        expect((await a.get(`/sites/${site.id}`)).status).toBe(404);
        expect((await a.get(`/pages/${page.id}`)).status).toBe(404);
        expect((await a.get('/sites')).body.total).toBe(0);
        const gone = await a.get(`/sites/${site.id}`);
        expect(gone.body).toMatchObject({ code: 'not_found' });
    });

    it('info, catalog and stats', async () => {
        const a = await start();
        const info = await a.get('/info');
        expect(info.status).toBe(200);
        expect(info.body).toMatchObject({ engine: 1, render: 'server', maxUploadBytes: 10 * 1024 * 1024 });
        expect(typeof info.body.engineVersion).toBe('string');
        expect(info.body.mediaTypes).toEqual(expect.arrayContaining(['image/png', 'application/pdf']));
        const catalog = await a.get('/catalog');
        expect(catalog.status).toBe(200);
        expect(JSON.stringify(catalog.body)).toContain('"hero"');
        await a.site();
        const stats = await a.get('/stats');
        expect(stats.body).toEqual({ sites: 1, pages: 1, newSubmissions: 0 });
    });

    it('audits create, update and delete as site.site.*', async () => {
        const a = await start();
        const site = await a.site();
        await a.put(`/sites/${site.id}`, { title: 'T' });
        await a.del(`/sites/${site.id}`);
        expect(h.audit.map((e) => e.event)).toEqual(expect.arrayContaining(['site.site.create', 'site.site.update', 'site.site.delete']));
    });
});
