/**
 * THE CONTRACT: what every server (Node, Python, .NET) must answer the same way. This file is the reference for the ports: each block is one
 * rule, written as the request and the exact status, code, field, shape or header. The detailed behaviour (every validation, permission and
 * edge) lives in the other site-*.test.ts files; what the three servers must share is pinned here, in one readable place.
 *
 *  1. error shape, status codes and error codes       5. serving: headers, 301/304/404, redirect targets
 *  2. paging                                            6. public routes: uploads, form posts (303, JSON mode)
 *  3. JSON shapes (the exact keys)                      7. limits and constants
 *  4. publishing: stamp, build checks, redirects        8. permissions
 */
import { afterEach, describe, expect, it } from 'vitest';
import { unsafeHtml } from '../../plugins/site/service';
import { LIMITS, RESERVED_ROOT_SLUGS, PAGE_LAYOUTS, SUBMISSION_STATUSES } from '../../plugins/site/model';
import { ADMIN, PNG, PUBLIC, api, doc, engine, formBlock, imageBlock, publish, publishOnClient, startSite, STORES, upload, type Harness } from './site/site-test-helpers';

const CSP = "default-src 'none'; img-src 'self' data: https:; font-src 'self'; style-src 'self'; frame-src https://www.youtube-nocookie.com https://player.vimeo.com; form-action 'self'; base-uri 'none'; frame-ancestors 'self'";
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

describe.each(STORES)('site contract (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async () => {
        h = await startSite(kind, { server: { allowedHosts: ['demo.example.com'] } });
        return api(h);
    };

    // ------------------------------------------------------------------ 1. errors

    it('1. every error is { error, code, field? } with camelCase JSON; the code defaults from the status', async () => {
        const a = await start();
        const site = await a.site();
        const cases: Array<[string, () => Promise<any>, number, string, string | undefined]> = [
            ['a missing site', () => a.get('/sites/01ARZ3NDEKTSV4RRFFQ69G5FAV'), 404, 'not_found', undefined],
            ['an id that is not an id', () => a.get('/sites/x'), 404, 'not_found', undefined],
            ['a body that is not an object', () => a.post('/sites', [1]), 400, 'invalid', undefined],
            ['a missing name', () => a.post('/sites', { pathPrefix: '/x' }), 400, 'invalid', 'name'],
            ['an invalid prefix', () => a.post('/sites', { name: 'X', pathPrefix: '/Bad' }), 400, 'invalid', 'pathPrefix'],
            ['an address taken', () => a.post('/sites', { name: 'X', pathPrefix: '/demo' }), 409, 'address_taken', 'pathPrefix'],
            ['a stale site revision', () => a.put(`/sites/${site.id}`, { revision: 99, title: 'x' }), 409, 'conflict', 'revision'],
            ['a missing page revision', () => a.put(`/pages/${site.homePageId}`, { title: 'x' }), 400, 'invalid', 'revision'],
            ['a stale page revision', () => a.put(`/pages/${site.homePageId}`, { revision: 9, title: 'x' }), 409, 'conflict', 'revision'],
            ['a reserved slug', () => a.post(`/sites/${site.id}/pages`, { title: 'x', slug: 'api' }), 400, 'reserved_slug', 'slug'],
            ['a taken slug', () => a.post(`/sites/${site.id}/pages`, { title: 'x', slug: 'dup' }).then(() => a.post(`/sites/${site.id}/pages`, { title: 'x', slug: 'dup' })), 409, 'slug_taken', 'slug'],
            ['the home page deleted', () => a.del(`/pages/${site.homePageId}`), 409, 'home_page', undefined],
            ['the home page moved', () => a.post(`/pages/${site.homePageId}/move`, { parentId: null }), 400, 'home_page', undefined],
            ['a bad document', () => a.post(`/sites/${site.id}/pages`, { title: 'x', document: { version: 2, blocks: [] } }), 400, 'invalid_document', 'document'],
            ['an unknown template', () => a.post(`/sites/${site.id}/pages`, { title: 'x', template: 'nope' }), 400, 'invalid', 'template'],
            ['the home page not published', () => a.post(`/sites/${site.id}/publish`, { publish: [] }), 409, 'home_not_published', undefined],
            ['a missing version', () => a.get('/versions/01ARZ3NDEKTSV4RRFFQ69G5FAV'), 404, 'not_found', undefined],
            ['a bad redirect', () => a.post(`/sites/${site.id}/redirects`, { fromPath: '/', toPath: '/x' }), 400, 'invalid', 'fromPath'],
            ['a missing submission', () => a.agent.patch(`${ADMIN}/submissions/01ARZ3NDEKTSV4RRFFQ69G5FAV`).send({ status: 'read' }), 404, 'not_found', undefined],
        ];
        for (const [label, run, status, code, field] of cases) {
            const res = await run();
            expect([label, res.status, res.body.code, res.body.field]).toEqual([label, status, code, field]);
            expect(typeof res.body.error).toBe('string');
            expect(res.headers['content-type']).toMatch(/application\/json/);
        }
    });

    // ------------------------------------------------------------------ 2. paging

    it('2. every list takes page (>= 1) and size (1..100, default 20) and answers { items, total }; anything else is 400 invalid, never clamped', async () => {
        const a = await start();
        const site = await a.site();
        const lists = ['/sites', `/sites/${site.id}/pages`, `/sites/${site.id}/versions`, `/sites/${site.id}/menus`, `/sites/${site.id}/forms`, `/sites/${site.id}/media`, `/sites/${site.id}/redirects`];
        for (const path of lists) {
            const ok = await a.get(path);
            expect([path, ok.status, Object.keys(ok.body).sort()]).toEqual([path, 200, ['items', 'total']]);
            for (const query of ['page=0', 'page=-1', 'page=1.5', 'page=a', 'size=0', 'size=101', 'size=-5', 'size=x']) {
                const bad = await a.get(`${path}?${query}`);
                expect([path, query, bad.status, bad.body.code]).toEqual([path, query, 400, 'invalid']);
            }
            expect((await a.get(`${path}?page=1&size=100`)).status).toBe(200);
            expect((await a.get(`${path}?page=999`)).body.items).toEqual([]);
        }
        for (let i = 0; i < 25; i++) await a.page(site.id, { title: `P${i}` });
        expect((await a.get(`/sites/${site.id}/pages`)).body.items).toHaveLength(20);
        expect((await a.get(`/sites/${site.id}/pages?page=2`)).body.items).toHaveLength(6);
        expect((await a.get(`/sites/${site.id}/pages`)).body.total).toBe(26);
    });

    // ------------------------------------------------------------------ 3. shapes

    it('3. the JSON shapes have exactly these keys; ids are uppercase ULIDs and times UTC ISO text; nulls are kept', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'About' });
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'M', items: [] })).body;
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const media = (await upload(a, site.id, PNG)).body;
        const redirect = (await a.post(`/sites/${site.id}/redirects`, { fromPath: '/old', toPath: '/new' })).body;
        const version = await publish(a, site.id, [site.homePageId, page.id]);
        await a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').send({ a: 'x' });
        const submission = (await a.get(`/forms/${form.id}/submissions`)).body.items[0];
        const summary = (await a.get(`/sites/${site.id}/pages`)).body.items[0];
        const keys = (o: object) => Object.keys(o).sort();
        const sorted = (list: string[]) => [...list].sort();
        expect(keys((await a.get(`/sites/${site.id}`)).body)).toEqual(
            sorted(['activeVersionId', 'baseUrl', 'consent', 'createdAt', 'dataCollections', 'description', 'faviconMediaId', 'footer', 'footerMenuId', 'footerText', 'header', 'headerMenuId', 'hosts', 'homePageId', 'id', 'indexable', 'isolateHost', 'language', 'logoMediaId', 'maintenance', 'mediaFolder', 'mediaFolderResolved', 'name', 'packWarnings', 'pageCount', 'pathPrefix', 'rebuildNeeded', 'revision', 'scripts', 'scriptsShareConsole', 'sharesConsoleAddress', 'theme', 'themeId', 'themeScheme', 'themeScripts', 'themeVersion', 'title', 'updatedAt', 'url']),
        );
        expect(keys(summary)).toEqual(sorted(['childCount', 'id', 'itemCollection', 'kind', 'layout', 'parentId', 'path', 'position', 'publishedAt', 'siteId', 'slug', 'state', 'title', 'updatedAt', 'updatedBy']));
        expect(keys((await a.get(`/pages/${page.id}`)).body)).toEqual(
            sorted(['childCount', 'createdAt', 'createdBy', 'document', 'footer', 'header', 'id', 'inSitemap', 'itemCollection', 'kind', 'layout', 'parentId', 'path', 'position', 'publishedAt', 'publishedRevision', 'revision', 'seo', 'siteId', 'slug', 'state', 'title', 'updatedAt', 'updatedBy']),
        );
        expect(keys((await a.get(`/pages/${page.id}`)).body.seo)).toEqual(sorted(['canonicalUrl', 'description', 'noindex', 'ogImageMediaId', 'title']));
        expect(keys(version)).toEqual(sorted(['active', 'createdAt', 'createdBy', 'engineVersion', 'fileCount', 'id', 'note', 'number', 'routes', 'siteId', 'siteRevision', 'warnings']));
        expect(keys(menu)).toEqual(sorted(['id', 'items', 'name', 'siteId', 'updatedAt']));
        expect(keys(form)).toEqual(sorted(['consentLabel', 'errorMessage', 'fields', 'id', 'moderation', 'name', 'newCount', 'notify', 'publicFields', 'retentionDays', 'siteId', 'submissionCount', 'submitLabel', 'successMessage', 'updatedAt']));
        expect(keys(submission)).toEqual(sorted(['createdAt', 'data', 'formId', 'id', 'pagePath', 'status']));
        expect(keys(media)).toEqual(sorted(['alt', 'createdAt', 'createdBy', 'decorative', 'etag', 'height', 'id', 'mime', 'name', 'path', 'siteId', 'size', 'status', 'url', 'width']));
        expect(keys(redirect)).toEqual(sorted(['auto', 'createdAt', 'fromPath', 'id', 'siteId', 'toPath']));
        for (const id of [site.id, site.homePageId, page.id, menu.id, form.id, media.id, redirect.id, version.id, submission.id]) expect(id).toMatch(ULID);
        for (const t of [site.createdAt, page.updatedAt, version.createdAt, media.createdAt, redirect.createdAt, submission.createdAt]) expect(t).toMatch(ISO);
        // nulls are kept, not dropped
        expect(site.logoMediaId).toBeNull();
        expect(summary.parentId).toBeNull();
        expect(summary.publishedAt).toMatch(ISO);
        const draft = await a.page(site.id, { title: 'Draft' });
        expect([draft.publishedAt, draft.publishedRevision, draft.state]).toEqual([null, null, 'draft']);
        expect(media.url).toBe(`/api/qd/site/public/media/${media.id}/pic.png`);
        expect(version.routes).toEqual([{ pageId: site.homePageId, path: '/' }, { pageId: page.id, path: '/about' }]);
        expect((await a.get('/stats')).body).toEqual({ sites: 1, pages: 3, newSubmissions: 1 });
    });

    it('3b. status codes of the actions: creates 201, publish and versions 201, reads and updates 200, move/activate/restore/bundle 200, deletes 204', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'P' });
        const status = async (p: Promise<{ status: number }>) => (await p).status;
        expect(await status(a.post('/sites', { name: 'Two', pathPrefix: '/two' }))).toBe(201);
        expect(await status(a.post(`/sites/${site.id}/pages`, { title: 'Q' }))).toBe(201);
        expect(await status(a.post(`/pages/${page.id}/duplicate`))).toBe(201);
        expect(await status(a.post(`/sites/${site.id}/menus`, { name: 'M', items: [] }))).toBe(201);
        expect(await status(a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] }))).toBe(201);
        expect(await status(upload(a, site.id, PNG))).toBe(201);
        expect(await status(a.post(`/sites/${site.id}/redirects`, { fromPath: '/a', toPath: '/b' }))).toBe(201);
        expect(await status(a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId, page.id] }))).toBe(201);
        expect(await status(a.put(`/pages/${page.id}`, { revision: 1, title: 'P2' }))).toBe(200);
        expect(await status(a.post(`/pages/${page.id}/move`, { parentId: null, position: 0 }))).toBe(200);
        expect(await status(a.post(`/pages/${page.id}/revisions/1/restore`))).toBe(200);
        expect(await status(a.post(`/sites/${site.id}/bundle`, { draft: true }))).toBe(200);
        const v = (await a.get(`/sites/${site.id}/versions`)).body.items[0];
        expect(await status(a.post(`/versions/${v.id}/activate`))).toBe(200);
        expect(await status(a.del(`/pages/${page.id}`))).toBe(409); // published
        expect(await status(a.del(`/sites/${site.id}`))).toBe(204);
    });

    // ------------------------------------------------------------------ 4. publishing

    it('4. the stamp is a SHA-256 hex of the bundle; a different stamp is 409 stale (field stamp); both paths give the same files', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'About', document: doc(['t', 'Hello']) });
        const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, page.id] })).body;
        expect(stamp).toMatch(/^[0-9a-f]{64}$/);
        expect(Object.keys(bundle).sort()).toEqual(['collections', 'engine', 'forms', 'media', 'menus', 'pages', 'parts', 'site']);
        expect(Object.keys(bundle.site).sort()).toEqual(['baseUrl', 'basePath', 'description', 'faviconMediaId', 'flows', 'footer', 'footerMenuId', 'footerText', 'header', 'headerMenuId', 'homePageId', 'id', 'indexable', 'language', 'logoMediaId', 'name', 'theme', 'title'].sort());
        expect(Object.keys(bundle.pages[0]).sort()).toEqual(['document', 'footer', 'header', 'id', 'inSitemap', 'itemCollection', 'kind', 'layout', 'path', 'seo', 'title', 'updatedAt']);
        const built = engine.buildSite(bundle);
        const stale = await a.post(`/sites/${site.id}/versions`, { stamp: 'f'.repeat(64), publish: [site.homePageId, page.id], files: built.files, routes: built.routes });
        expect([stale.status, stale.body.code, stale.body.field]).toEqual([409, 'stale', 'stamp']);
        const client = await a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId, page.id], files: built.files, routes: built.routes });
        expect([client.status, client.body.number]).toEqual([201, 1]);
        const server = await publish(a, site.id);
        expect([server.fileCount, server.routes]).toEqual([client.body.fileCount, client.body.routes]);
        expect((await publishOnClient(a, site.id)).status).toBe(201);
    });

    it('4b. the build checks give 400 invalid_build: 2500 files, 20 MB, paths, content types, status only 404 on /404, every route has a file', async () => {
        const a = await start();
        const site = await a.site();
        const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId] })).body;
        const built = engine.buildSite(bundle);
        const up = (files: unknown[], routes = built.routes) => a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId], files, routes });
        const file = (path: string, contentType = 'text/plain', extra: object = {}) => ({ path, contentType, content: 'x', ...extra });
        const bad: Array<[string, unknown[]]> = [
            ['2501 files', [...built.files, ...Array.from({ length: 2501 }, (_, i) => file(`/f${i}`))]],
            ['a path with ..', [...built.files, file('/a/../b')]],
            ['a path with //', [...built.files, file('/a//b')]],
            ['a path without a slash', [...built.files, file('a')]],
            ['a path with a space', [...built.files, file('/a b')]],
            ['a content type that is not allowed', [...built.files, file('/a.js', 'application/javascript')]],
            ['a status on /about', [...built.files, file('/about', 'text/html', { status: 404 })]],
            ['a status that is not 404', built.files.map((f: any) => (f.path === '/404' ? { ...f, status: 410 } : f))],
        ];
        for (const [label, files] of bad) {
            const res = await up(files);
            expect([label, res.status, res.body.code]).toEqual([label, 400, 'invalid_build']);
        }
        const noFile = await up(built.files.filter((f: any) => f.path !== '/'));
        expect([noFile.status, noFile.body.code]).toEqual([400, 'invalid_build']);
        expect((await up(built.files)).status).toBe(201);
    });

    it('4c. automatic redirects old -> new when a page path changes between versions; a live path loses its redirect; deleting the active version is 409 active_version', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'About' });
        const v1 = await publish(a, site.id, [site.homePageId, page.id]);
        await a.put(`/pages/${page.id}`, { revision: 1, slug: 'team' });
        const v2 = await publish(a, site.id, [page.id]);
        expect((await a.get(`/sites/${site.id}/redirects`)).body.items).toMatchObject([{ fromPath: '/about', toPath: '/team', auto: true }]);
        const active = await a.del(`/versions/${v2.id}`);
        expect([active.status, active.body.code]).toEqual([409, 'active_version']);
        expect((await a.del(`/versions/${v1.id}`)).status).toBe(204);
        // activating changes what visitors see, not the pages
        expect((await a.get(`/pages/${page.id}`)).body.path).toBe('/team');
    });

    it('4d. render on the client: /publish is 409 render_on_client', async () => {
        h = await startSite(kind, { configure: (b) => b.render('client') });
        const a = api(h);
        const site = await a.site();
        const res = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] });
        expect([res.status, res.body.code]).toEqual([409, 'render_on_client']);
        expect((await a.get('/info')).body.render).toBe('client');
    });

    it('4e. uses: deleting what is in use is 409 in_use with { usage: { pages: [{ id, title, path }], siteFields: [...] } }', async () => {
        const a = await start();
        const site = await a.site();
        const media = (await upload(a, site.id, PNG)).body;
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const page = await a.page(site.id, { title: 'Uses', slug: 'uses', document: { version: 1, blocks: [{ id: 'i', type: 'image', settings: { image: media.id } }, formBlock('f', form.id)] } });
        await a.put(`/sites/${site.id}`, { logoMediaId: media.id });
        const m = await a.del(`/media/${media.id}`);
        expect([m.status, m.body.code, m.body.usage]).toEqual([409, 'in_use', { pages: [{ id: page.id, title: 'Uses', path: '/uses' }], parts: [], siteFields: ['logoMediaId'] }]);
        const f = await a.del(`/forms/${form.id}`);
        expect([f.status, f.body.code, f.body.usage.pages]).toEqual([409, 'in_use', [{ id: page.id, title: 'Uses', path: '/uses' }]]);
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'M', items: [] })).body;
        await a.put(`/sites/${site.id}`, { headerMenuId: menu.id });
        expect((await a.del(`/menus/${menu.id}`)).body).toMatchObject({ code: 'in_use', usage: { pages: [], parts: [], siteFields: ['headerMenuId'] } });
    });

    // ------------------------------------------------------------------ 5. serving

    it('5. serving: the headers, 200/301/304/404, the redirect target and the cache rules', async () => {
        const a = await start();
        const site = await a.site({ hosts: ['demo.example.com'] });
        const page = await a.page(site.id, { title: 'About', slug: 'about' });
        await publish(a, site.id, [site.homePageId, page.id]);
        const get = (path: string) => a.agent.get(path).set('Host', 'demo.example.com').redirects(0);
        const home = await get('/demo');
        expect(home.status).toBe(200);
        expect(home.headers['content-security-policy']).toBe(CSP);
        expect(home.headers['x-content-type-options']).toBe('nosniff');
        expect(home.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
        expect(home.headers['cache-control']).toBe('public, max-age=60');
        expect(home.headers.etag).toBeTruthy();
        expect((await get('/demo').set('If-None-Match', home.headers.etag)).status).toBe(304);
        const css = /href="(\/demo\/assets\/[^"]+)"/.exec(home.text)![1];
        expect((await get(css)).headers['cache-control']).toBe('public, max-age=31536000, immutable');
        // a trailing slash: 301 to the path without it, the query string kept
        const slash = await get('/demo/about/?a=1');
        expect([slash.status, slash.headers.location]).toEqual([301, '/demo/about?a=1']);
        // an unknown path: the version's /404 file, status 404, the same headers
        const missing = await get('/demo/nope');
        expect([missing.status, missing.headers['content-security-policy']]).toEqual([404, CSP]);
        // never /api, /ws or /qd
        expect((await get('/api/qd/nothing-here')).headers['content-security-policy']).not.toBe(CSP);
        // GET and HEAD only
        expect((await a.agent.post('/demo/about').set('Host', 'demo.example.com').send({})).headers['content-security-policy']).not.toBe(CSP);
        // a redirect: 301 to the prefix + target; an external target as it is
        await a.post(`/sites/${site.id}/redirects`, { fromPath: '/old', toPath: '/about' });
        await a.post(`/sites/${site.id}/redirects`, { fromPath: '/away', toPath: 'https://example.com/x' });
        expect([(await get('/demo/old')).status, (await get('/demo/old')).headers.location]).toEqual([301, '/demo/about']);
        expect((await get('/demo/away')).headers.location).toBe('https://example.com/x');
    });

    it('5b. choosing the site: the host-listing site wins, then the longest prefix; a site with no prefix and no hosts answers its own 404 for what no route serves', async () => {
        const a = await start();
        const one = await a.site({ name: 'Plain', pathPrefix: '' });
        await publish(a, one.id, [one.homePageId]);
        expect((await a.agent.get('/')).status).toBe(200);
        // a root site has the server's not-found handler answer its own 404 page (it still hands the request on first, so a route of another plugin can serve it)
        const unknown = await a.agent.get('/unknown-path');
        expect([unknown.status, unknown.headers['content-security-policy']]).toEqual([404, CSP]);
        // the same prefix as another site is a conflict when either has no hosts; another prefix is fine, and the site listing the host wins
        expect((await a.post('/sites', { name: 'Clash', pathPrefix: '', hosts: ['demo.example.com'] })).body.code).toBe('address_taken');
        const hosted = await a.site({ name: 'Hosted', pathPrefix: '/x', hosts: ['demo.example.com'] });
        await publish(a, hosted.id, [hosted.homePageId]);
        const res = await a.agent.get('/x/unknown-path').set('Host', 'demo.example.com');
        expect([res.status, res.headers['content-security-policy']]).toEqual([404, CSP]);
        expect(/<title>([^<]*)<\/title>/.exec((await a.agent.get('/x').set('Host', 'demo.example.com')).text)![1]).toBe('Hosted');
        // for other hosts the plain site has no /x: it answers its own 404 (after every route)
        expect((await a.agent.get('/x')).status).toBe(404);
    });

    // ------------------------------------------------------------------ 6. public routes

    it('6. uploads: type by magic bytes (the declared type is ignored), 415 for the rest, 413 over maxUploadMb, alt required for images; the public file has the spec headers', async () => {
        const a = await start();
        const site = await a.site();
        const png = await upload(a, site.id, PNG, 'x.bin', { alt: 'ok' });
        expect([png.status, png.body.mime, png.body.name]).toEqual([201, 'image/png', 'x.png']);
        const svg = await upload(a, site.id, Buffer.from('hello'), 'a.svg', { alt: 'x' });
        expect([svg.status, svg.body.code]).toEqual([415, 'unsupported_type']);
        const noAlt = await upload(a, site.id, PNG, 'a.png', {});
        expect([noAlt.status, noAlt.body.field]).toEqual([400, 'alt']);
        const file = await a.agent.get(png.body.url);
        expect(file.headers['cache-control']).toBe('public, max-age=300');
        expect(file.headers['x-content-type-options']).toBe('nosniff');
        expect(file.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    });

    it('6b. form posts: 303 to prefix + _page + #block-sent / -error; Accept: application/json gives 201 { ok: true } or the error with 400 / 429; the honeypot is a success', async () => {
        const a = await start();
        const site = await a.site();
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'email', label: 'Email', type: 'email', required: true }, { name: 'ok', label: 'Ok', type: 'checkbox' }] })).body;
        const page = await a.page(site.id, { title: 'Contact', slug: 'contact', document: { version: 1, blocks: [formBlock('form-1', form.id)] } });
        await publish(a, site.id, [site.homePageId, page.id]);
        const post = (body: Record<string, string>, accept?: string) => {
            const r = a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').redirects(0);
            if (accept) r.set('Accept', accept);
            return r.send(body);
        };
        const sent = await post({ email: 'a@b.co', _page: '/contact', _block: 'form-1' });
        expect([sent.status, sent.headers.location]).toEqual([303, '/demo/contact#form-1-sent']);
        const failed = await post({ email: 'nope', _page: '/contact', _block: 'form-1' });
        expect([failed.status, failed.headers.location]).toEqual([303, '/demo/contact#form-1-error']);
        const elsewhere = await post({ email: 'a@b.co', _page: '/not-a-page', _block: '!bad' });
        expect([elsewhere.status, elsewhere.headers.location]).toEqual([303, '/demo']);
        expect((await post({ email: 'a@b.co' }, 'application/json')).body).toEqual({ ok: true });
        const invalid = await post({ email: 'nope' }, 'application/json');
        expect([invalid.status, invalid.body.code, invalid.body.field]).toEqual([400, 'invalid', 'email']);
        const missing = await post({}, 'application/json');
        expect([missing.status, missing.body.code, missing.body.field]).toEqual([400, 'required', 'email']);
        const spam = await post({ email: 'x', website: 'http://spam' }, 'application/json');
        expect([spam.status, spam.body]).toEqual([201, { ok: true }]);
        const data = (await a.get(`/forms/${form.id}/submissions`)).body.items.map((s: any) => [s.status, s.data]);
        expect(data).toEqual(expect.arrayContaining([['new', { email: 'a@b.co', ok: false }], ['spam', { email: 'x' }]]));
        expect((await a.agent.post(`${PUBLIC}/forms/01ARZ3NDEKTSV4RRFFQ69G5FAV`).type('form').send({})).status).toBe(404);
    });

    it('6c. the rate limit: more than submissionsPerHour (10) from one address to one form is 429 too_many_requests', async () => {
        const a = await start();
        const site = await a.site();
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const send = () => a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').set('Accept', 'application/json').send({ a: 'x' });
        for (let i = 0; i < 10; i++) expect((await send()).status).toBe(201);
        const limited = await send();
        expect([limited.status, limited.body.code]).toEqual([429, 'too_many_requests']);
    });

    // ------------------------------------------------------------------ 6d. review fixes: redirects stay on this server, publish records what it built, build checks

    it('9a. a request path that could mean another host is never redirected: after one decode it starts with // or /\\, or it has a backslash or a control character', async () => {
        const a = await start();
        const site = await a.site({ name: 'Plain', pathPrefix: '' });
        await publish(a, site.id, [site.homePageId]);
        const hostile = ['//evil.com/', '/\\evil.com/', '///evil.com//', '/%5Cevil.com/', '/%2F%2Fevil.com/', '/%2f%5cevil.com/', '/a%5Cb/', '/%00x/', '//evil.com', '/%ZZ/'];
        for (const path of hostile) {
            const res = await a.agent.get(path).redirects(0);
            expect([path, res.status === 301 || res.status === 302 || res.status === 303, res.headers.location]).toEqual([path, false, undefined]);
        }
        // a hosted site answers its own 404 (with the CSP) instead of passing the request on
        const hosted = await a.site({ name: 'Hosted', pathPrefix: '/h', hosts: ['demo.example.com'] });
        await publish(a, hosted.id, [hosted.homePageId]);
        for (const path of ['/h/%5Cevil.com/', '/h/a%5Cb/']) {
            const res = await a.agent.get(path).set('Host', 'demo.example.com').redirects(0);
            expect([path, res.status, res.headers.location, res.headers['content-security-policy']]).toEqual([path, 404, undefined, CSP]);
        }
        // the normal case is still a 301 to one slash and a name
        const ok = await a.agent.get('/h/x/').set('Host', 'demo.example.com').redirects(0);
        expect([ok.status, ok.headers.location]).toEqual([301, '/h/x']);
    });

    it('9b. every Location of an internal target is / or one / followed by a character that is not /, \\ or a control character; stored redirects are the same (a bad toPath is 400 and is never followed)', async () => {
        const a = await start();
        const site = await a.site({ name: 'Plain', pathPrefix: '' });
        await publish(a, site.id, [site.homePageId]);
        for (const toPath of ['/\\evil.com', '//evil.com', '/a//b', '/a\\b', '/a\tb', '/a b', '/a\u0001b', '/a\u007fb', 'evil.com', 'javascript:alert(1)', '']) {
            const res = await a.post(`/sites/${site.id}/redirects`, { fromPath: '/old', toPath });
            expect([JSON.stringify(toPath), res.status, res.body.field]).toEqual([JSON.stringify(toPath), 400, 'toPath']);
        }
        expect((await a.post(`/sites/${site.id}/redirects`, { fromPath: '/ok', toPath: '/new?x=1#top' })).status).toBe(201);
        expect((await a.post(`/sites/${site.id}/redirects`, { fromPath: '/ext', toPath: 'https://example.com/x' })).status).toBe(201);
        // a row written behind the API's back (an old version of the plugin, a restored backup) is still not followed
        await h.plugin.service.store.saveRedirect({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', siteId: site.id, fromPath: '/bad', toPath: '//evil.com', auto: false, createdAt: new Date().toISOString() });
        const bad = await a.agent.get('/bad').redirects(0);
        expect([bad.status === 301, bad.headers.location]).toEqual([false, undefined]);
        expect((await a.agent.get('/ok').redirects(0)).headers.location).toBe('/new?x=1#top');
        expect((await a.agent.get('/ext').redirects(0)).headers.location).toBe('https://example.com/x');
        // the form redirect: prefix + a path of the live version, else the root
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const res = await a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').redirects(0).send({ a: 'x', _page: '//evil.com', _block: 'b1' });
        expect([res.status, res.headers.location]).toEqual([303, '/#b1-sent']);
    });

    it('9c. a publish records the revisions it built from: a page saved while the publish runs is changed, not published, and the live page is the old one', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'About', slug: 'about', document: doc(['t1', 'Old text']) });
        const store = h.plugin.service.store;
        const original = store.commitPublish.bind(store);
        let saved = false;
        store.commitPublish = async (commit: any) => {
            if (!saved) {
                saved = true;
                const put = await a.put(`/pages/${page.id}`, { revision: page.revision, document: doc(['t1', 'New text']) });
                expect(put.status).toBe(200);
            }
            return original(commit);
        };
        await publish(a, site.id, [site.homePageId, page.id]);
        store.commitPublish = original;
        const after = (await a.get(`/pages/${page.id}`)).body;
        expect([after.state, after.publishedRevision, after.revision]).toEqual(['changed', page.revision, page.revision + 1]);
        const live = await a.agent.get('/demo/about');
        expect(live.text).toContain('Old text');
        expect(live.text).not.toContain('New text');
        await publish(a, site.id, [page.id]);
        expect((await a.agent.get('/demo/about')).text).toContain('New text');
        expect((await a.get(`/pages/${page.id}`)).body).toMatchObject({ state: 'published', publishedRevision: page.revision + 1 });
    });

    it('9d. an uploaded build is checked: the content type is the one the path implies, and the HTML has no script, http-equiv, base, javascript: address or iframe outside the two video hosts (400 invalid_build)', async () => {
        const a = await start();
        const site = await a.site();
        const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId] })).body;
        const built = engine.buildSite(bundle);
        const upload = (files: any[]) => a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId], files, routes: built.routes });
        const withHome = (extra: string) => built.files.map((f: any) => (f.path === '/' ? { ...f, content: f.content.replace('</body>', `${extra}</body>`) } : f));
        const add = (file: any) => [...built.files, file];
        const refused: Array<[string, any[]]> = [
            ['a page as text/plain', built.files.map((f: any) => (f.path === '/' ? { ...f, contentType: 'text/plain' } : f))],
            ['a .css as text/html', add({ path: '/assets/a.css', contentType: 'text/html', content: 'a{}' })],
            ['a .txt as text/css', add({ path: '/x.txt', contentType: 'text/css', content: 'x' })],
            ['an .xml as text/plain', add({ path: '/x.xml', contentType: 'text/plain', content: '<a/>' })],
            ['a file with another extension', add({ path: '/x.png', contentType: 'text/plain', content: 'x' })],
            ['a file with a dot in a page path', add({ path: '/a.b', contentType: 'text/html', content: 'x' })],
            ['<script', withHome('<script>alert(1)</script>')],
            ['<SCRIPT upper case', withHome('<SCRIPT src=/x.js></SCRIPT>')],
            ['http-equiv', withHome('<meta http-equiv="refresh" content="0;url=https://evil.com">')],
            ['<base', withHome('<base href="https://evil.com/">')],
            ['javascript: address', withHome('<a href="JavaScript:alert(1)">x</a>')],
            ['javascript: unquoted', withHome('<a href=javascript:alert(1)>x</a>')],
            ['an iframe on another host', withHome('<iframe src="https://evil.com/x"></iframe>')],
            ['an iframe without src', withHome('<iframe></iframe>')],
            ['an iframe on a look-alike host', withHome('<iframe src="https://www.youtube-nocookie.com.evil.com/x"></iframe>')],
        ];
        for (const [label, files] of refused) {
            const res = await upload(files);
            expect([label, res.status, res.body.code]).toEqual([label, 400, 'invalid_build']);
        }
        // the video hosts, text that merely names these things, and the engine's own files are fine
        const fine = withHome('<iframe src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"></iframe><iframe src="https://player.vimeo.com/video/123456789"></iframe><p>about &lt;script&gt; and javascript: in text</p>');
        const fineRes = await upload(fine);
        expect([fineRes.status, fineRes.body.error]).toEqual([201, undefined]);
    });

    it('9e. a form export has the _consent column only when the form asks for consent; the rate limit counts and saves in one step', async () => {
        const a = await start();
        const site = await a.site();
        const plain = (await a.post(`/sites/${site.id}/forms`, { name: 'Plain', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const consent = (await a.post(`/sites/${site.id}/forms`, { name: 'Consent', consentLabel: 'I agree', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        await a.agent.post(`${PUBLIC}/forms/${plain.id}`).type('form').send({ a: 'x' });
        await a.agent.post(`${PUBLIC}/forms/${consent.id}`).type('form').send({ a: 'x', _consent: 'on' });
        const header = async (id: string) => (await a.agent.get(`${ADMIN}/forms/${id}/submissions/export`)).text.split('\r\n')[0];
        expect(await header(plain.id)).toBe('id,createdAt,status,pagePath,a');
        expect(await header(consent.id)).toBe('id,createdAt,status,pagePath,a,_consent');
        // 25 posts at once: exactly submissionsPerHour (10) are stored, the rest are 429
        const results = await Promise.all(Array.from({ length: 25 }, () => a.agent.post(`${PUBLIC}/forms/${plain.id}`).type('form').set('Accept', 'application/json').send({ a: 'y' })));
        expect(results.filter((r) => r.status === 201).length).toBe(9); // one was already stored above
        expect(results.filter((r) => r.status === 429).length).toBe(16);
    });

    // ------------------------------------------------------------------ 6e. porter findings

    it('10a. the audit entry of a move records the position the page really has (never -1): to the front, the middle, appended, past the end', async () => {
        const a = await start();
        const site = await a.site();
        const [p1, p2, p3, p4] = [await a.page(site.id, { title: 'A' }), await a.page(site.id, { title: 'B' }), await a.page(site.id, { title: 'C' }), await a.page(site.id, { title: 'D' })];
        const position = async (body: object, id: string) => {
            expect((await a.post(`/pages/${id}/move`, body)).status).toBe(200);
            const entry = [...h.audit].reverse().find((e) => e.event === 'site.page.move')!;
            return entry.properties.position;
        };
        expect(await position({ parentId: null, position: 0 }, p4.id)).toBe(0);
        expect(await position({ parentId: null, position: 2 }, p4.id)).toBe(2);
        expect(await position({ parentId: null }, p1.id)).toBe(4); // appended: the home page is a root page too, so the five root pages are 0..4
        expect(await position({ parentId: null, position: 100 }, p2.id)).toBe(4);
        expect(await position({ parentId: p3.id }, p1.id)).toBe(0); // the only child of C
        expect(await position({ parentId: p3.id, position: 0 }, p2.id)).toBe(0);
    });

    it('10b. a move or a rename that would give the page or any descendant a path over 400 characters is 400 path_too_long (field parentId / slug); nothing changes', async () => {
        const a = await start();
        const site = await a.site();
        const slug = (c: string, n = 100) => c.repeat(n);
        const m = await a.page(site.id, { title: 'M', slug: slug('m') });
        const x = await a.page(site.id, { title: 'X', slug: slug('x') });
        const y = await a.page(site.id, { title: 'Y', slug: slug('y'), parentId: x.id });
        await a.page(site.id, { title: 'Z', slug: slug('z'), parentId: y.id }); // /x/y/z = 302 characters
        const move = await a.post(`/pages/${x.id}/move`, { parentId: m.id }); // /m/x/y/z = 403
        expect([move.status, move.body.code, move.body.field]).toEqual([400, 'path_too_long', 'parentId']);
        expect((await a.get(`/pages/${x.id}`)).body.parentId).toBeNull();
        const a1 = await a.page(site.id, { title: 'A', slug: 'a' });
        const b = await a.page(site.id, { title: 'B', slug: slug('b'), parentId: a1.id });
        const c = await a.page(site.id, { title: 'C', slug: slug('c'), parentId: b.id });
        await a.page(site.id, { title: 'D', slug: slug('d'), parentId: c.id }); // /a/b/c/d = 305
        const rename = await a.put(`/pages/${a1.id}`, { revision: a1.revision, slug: slug('a') }); // 404
        expect([rename.status, rename.body.code, rename.body.field]).toEqual([400, 'path_too_long', 'slug']);
        expect((await a.get(`/pages/${a1.id}`)).body.slug).toBe('a');
        expect((await a.put(`/pages/${a1.id}`, { revision: a1.revision, slug: slug('a', 90) })).status).toBe(200); // 5 + ... = 395: fine
    });

    it('10c. restoring a revision whose media or form was deleted since is refused: 400 invalid_document with the errors list, as a save is; the page does not change', async () => {
        const a = await start();
        const site = await a.site();
        const media = (await upload(a, site.id, PNG)).body;
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const page = await a.page(site.id, { title: 'P', document: { version: 1, blocks: [imageBlock('i1', media.id), formBlock('f1', form.id)] } });
        const saved = await a.put(`/pages/${page.id}`, { revision: page.revision, document: doc(['t1', 'Plain']) });
        expect(saved.status).toBe(200);
        expect((await a.del(`/media/${media.id}`)).status).toBe(204);
        expect((await a.del(`/forms/${form.id}`)).status).toBe(204);
        const restore = await a.post(`/pages/${page.id}/revisions/${page.revision}/restore`);
        expect([restore.status, restore.body.code]).toEqual([400, 'invalid_document']);
        expect(restore.body.errors.map((e: any) => e.code).sort()).toEqual(['unknown_form', 'unknown_media']);
        expect((await a.get(`/pages/${page.id}`)).body.revision).toBe(saved.body.revision);
        // a revision whose references are still there restores
        const okPage = await a.page(site.id, { title: 'Q', document: doc(['t1', 'One']) });
        await a.put(`/pages/${okPage.id}`, { revision: okPage.revision, document: doc(['t1', 'Two']) });
        expect((await a.post(`/pages/${okPage.id}/revisions/1/restore`)).status).toBe(200);
    });

    it('10d. publishing a site that does not exist is 404 not_found (server and client path); so are the bundle and the versions upload', async () => {
        const a = await start();
        const missing = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
        for (const [path, body] of [[`/sites/${missing}/publish`, { publish: [] }], [`/sites/${missing}/bundle`, { publish: [] }], [`/sites/${missing}/versions`, { stamp: 'x', files: [], routes: [] }]] as Array<[string, object]>) {
            const res = await a.post(path, body);
            expect([path, res.status, res.body.code]).toEqual([path, 404, 'not_found']);
        }
        expect((await a.post('/sites/not-an-id/publish', { publish: [] })).status).toBe(404);
    });

    it('10e. an uploaded build with two routes for one page, or for one path, is 400 invalid_build (field routes)', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'About', slug: 'about' });
        const ids = [site.homePageId, page.id];
        const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: ids })).body;
        const built = engine.buildSite(bundle);
        const upload2 = (routes: any[]) => a.post(`/sites/${site.id}/versions`, { stamp, publish: ids, files: built.files, routes });
        for (const routes of [[...built.routes, built.routes[0]], [...built.routes, { pageId: page.id, path: '/' }]]) {
            const res = await upload2(routes);
            expect([res.status, res.body.code, res.body.field]).toEqual([400, 'invalid_build', 'routes']);
        }
        expect((await upload2(built.routes)).status).toBe(201);
    });

    it('10f. creating a site, page, menu, form or media record with an id that exists is a StoreConflictError in both stores (HTTP: 409 conflict)', async () => {
        const a = await start();
        const site = await a.site();
        const store = h.plugin.service.store;
        const now = new Date().toISOString();
        const record = await store.getSite(site.id);
        await expect(store.saveSite(record!, { create: true })).rejects.toMatchObject({ name: 'StoreConflictError' });
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'M', items: [] })).body;
        await expect(store.saveMenu((await store.getMenu(menu.id))!, { create: true })).rejects.toMatchObject({ name: 'StoreConflictError' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        await expect(store.saveForm((await store.getForm(form.id))!, { create: true })).rejects.toMatchObject({ name: 'StoreConflictError' });
        const media = (await upload(a, site.id, PNG)).body;
        await expect(store.saveMedia((await store.getMedia(media.id))!, { create: true })).rejects.toMatchObject({ name: 'StoreConflictError' });
        void now;
        // the HTTP layer answers a StoreConflictError as 409 conflict
        const { siteErrorHandler } = await import('../../plugins/site/controller');
        const { StoreConflictError } = await import('../../plugins/site/model');
        let status = 0;
        let body: any;
        const res: any = { status: (s: number) => ((status = s), res), json: (b: unknown) => ((body = b), res) };
        siteErrorHandler(new StoreConflictError('site'), {} as any, res, () => undefined);
        expect([status, body.code]).toEqual([409, 'conflict']);
    });

    it('10g. a public form post: null (JSON) for a non-checkbox field is empty (required applies, an optional one is left out), not a 400 type error', async () => {
        const a = await start();
        const site = await a.site();
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'name', label: 'Name', type: 'text', required: true }, { name: 'note', label: 'Note', type: 'text' }] })).body;
        const post = (body: object) => a.agent.post(`${PUBLIC}/forms/${form.id}`).set('Accept', 'application/json').send(body);
        const required = await post({ name: null, note: null });
        expect([required.status, required.body.code, required.body.field]).toEqual([400, 'required', 'name']);
        const ok = await post({ name: 'Ann', note: null });
        expect(ok.status).toBe(201);
        expect((await a.get(`/forms/${form.id}/submissions`)).body.items[0].data).toEqual({ name: 'Ann' });
        const notOne = await post({ name: ['a', 'b'] });
        expect([notOne.status, notOne.body.field]).toEqual([400, 'name']);
    });

    it('10h. a date field takes a real calendar date YYYY-MM-DD: 2026-02-31, 2026-13-01, 2026-00-10, 2027-02-29, 2026-2-3 and 20260203 are 400 on the field; 2028-02-29 is fine', async () => {
        const a = await start();
        const site = await a.site();
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'day', label: 'Day', type: 'date' }] })).body;
        const post = (day: string) => a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').set('Accept', 'application/json').send({ day });
        for (const day of ['2026-02-31', '2026-13-01', '2026-00-10', '2027-02-29', '2026-04-31', '2026-2-3', '20260203', '2026-02-03T00:00']) {
            const res = await post(day);
            expect([day, res.status, res.body.field]).toEqual([day, 400, 'day']);
        }
        for (const day of ['2028-02-29', '2026-12-31', '2026-01-01']) expect([day, (await post(day)).status]).toEqual([day, 201]);
    });

    // ------------------------------------------------------------------ 7. limits

    it('7. the limits and constants', () => {
        expect(LIMITS).toMatchObject({ maxPagesPerSite: 2000, maxDepth: 4, maxHosts: 20, maxMenuItems: 50, maxFormFields: 30, maxSelectOptions: 50, maxBuildFiles: 2500, maxBuildBytes: 20 * 1024 * 1024, maxRevisions: 50, maxFormBodyBytes: 64 * 1024 });
        expect([...RESERVED_ROOT_SLUGS].sort()).toEqual(['404', 'api', 'assets', 'qd', 'ws']);
        expect([...PAGE_LAYOUTS]).toEqual(['default', 'narrow', 'landing']);
        expect([...SUBMISSION_STATUSES]).toEqual(['new', 'read', 'approved', 'rejected', 'spam', 'done']);
    });

    // ------------------------------------------------------------------ 8. permissions (the catalog; the walk of every route is site-permissions.test.ts)

    it('8. the permissions are site:read, site:edit, site:publish, site:design, site:forms, site:admin', async () => {
        const a = await start();
        const names = h.cli.builder.permissions.all().filter((p: any) => p.group === 'Site').map((p: any) => p.name);
        expect(names).toEqual(['site:read', 'site:edit', 'site:publish', 'site:design', 'site:forms', 'site:admin', 'site:scripts', 'site:themes']);
        expect(a).toBeDefined();
    });
});

// ------------------------------------------------------------------ 11. the build checks are linear

/** The checks as they were written first (regular expressions that start again at every candidate): the verdicts the linear scan must keep. */
function referenceUnsafeHtml(html: string): string | undefined {
    const hosts = ['https://www.youtube-nocookie.com/', 'https://player.vimeo.com/'];
    if (/<script[\s>/]/i.test(html) || /<script$/i.test(html)) return '<script>';
    if (/<meta\b[^>]*\bhttp-equiv/i.test(html)) return 'http-equiv';
    if (/<base[\s>/]/i.test(html)) return '<base>';
    if (/\b[\w:-]+\s*=\s*["']?\s*javascript:/i.test(html)) return 'a javascript: address';
    for (const m of html.matchAll(/<iframe\b[^>]*>/gi)) {
        // whole attribute names: `src` preceded by whitespace or `/` (so `-src`, `data-src` and `xsrc` are other attributes); the first one counts
        const src = /(?<=[\s/])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[0]);
        const value = (src?.[1] ?? src?.[2] ?? src?.[3] ?? '').trim();
        if (!hosts.some((p) => value.toLowerCase().startsWith(p))) return 'an <iframe> outside the video hosts';
    }
    return undefined;
}

describe('11. the build checks for unsafe HTML take time in proportion to the size of the page', () => {
    it('11a. a 2 MB adversarial page is judged in well under a second, for every check; the verdicts are the first implementation\'s on a thousand random pages', () => {
        const big = 2 * 1024 * 1024;
        const pages: Array<[string, string]> = [
            ['a-a-a- (the attribute-name check)', 'a-'.repeat(big / 2)],
            ['a:a:a: =', 'a:'.repeat(big / 2) + ' ='],
            ['words and spaces then an equals sign', 'a '.repeat(big / 2) + '='],
            ['<meta without a >', '<meta '.repeat(big / 6)],
            ['<meta http-equiv without a >', '<meta http-equiv'.repeat(big / 16)],
            ['<iframe without a >', '<iframe '.repeat(big / 8)],
            ['<iframe src= many', '<iframe src='.repeat(big / 12) + '>'],
            ['javascript: many, no name', 'javascript:'.repeat(big / 11)],
            ['javascript: after a long run of spaces', `x=${' '.repeat(big / 2)}javascript:`.repeat(2)],
            ['= and quotes', '="\' '.repeat(big / 4) + 'javascript:'],
            ['<scrip<scrip', '<scrip'.repeat(big / 6)],
        ];
        for (const [label, html] of pages) {
            const started = Date.now();
            unsafeHtml(html);
            expect([label, Date.now() - started < 1500]).toEqual([label, true]);
        }
        // the same verdicts as the regular expressions give, on small random pages made of the pieces the checks look for
        const pieces = ['<meta ', 'http-equiv', '=', '"', "'", ' ', '>', '<base', '<base ', '<script', '<iframe ', 'src=', 'https://player.vimeo.com/v', 'https://evil.example/', 'javascript:', 'JavaScript:', 'a', 'x-y', ':', '-', '\n', '<', 'href', 'onclick'];
        let seed = 12345;
        const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
        let unsafe = 0;
        for (let n = 0; n < 1000; n++) {
            const length = 1 + Math.floor(random() * 14);
            let html = '';
            for (let i = 0; i < length; i++) html += pieces[Math.floor(random() * pieces.length)];
            const expected = referenceUnsafeHtml(html);
            if (expected) unsafe++;
            expect([html, unsafeHtml(html)]).toEqual([html, expected]);
        }
        expect(unsafe).toBeGreaterThan(100);
    });
});
