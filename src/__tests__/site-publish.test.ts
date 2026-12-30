/**
 * Publishing: the server path and the client path (bundle, build, upload) share one result; the stamp, the build checks, the
 * transaction, automatic redirects, rollback, version pruning, deleting, export.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { unzip } from '../../plugins/site/zip';
import { api, doc, engine, publish, publishOnClient, startSite, STORES, type Harness } from './site/site-test-helpers';

describe.each(STORES)('site: publishing (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async (configure?: Parameters<typeof startSite>[1]) => {
        h = await startSite(kind, configure);
        const a = api(h);
        const site = await a.site();
        const about = await a.page(site.id, { title: 'About', document: doc(['b1', 'About us']) });
        return { a, site, about };
    };
    const files = async (a: ReturnType<typeof api>, versionId: string) => {
        const zipRes = await a.agent.get(`/api/v1/qd/site/versions/${versionId}/export`).buffer(true).parse((res, cb) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        return zipRes;
    };

    it('the server path builds the whole site and makes the version active', async () => {
        const { a, site, about } = await start();
        const res = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId, about.id], note: 'First' });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ number: 1, active: true, note: 'First', siteId: site.id, engineVersion: engine.ENGINE_VERSION });
        expect(res.body.routes).toEqual([
            { pageId: site.homePageId, path: '/' },
            { pageId: about.id, path: '/about' },
        ]);
        expect(res.body.fileCount).toBeGreaterThanOrEqual(4); // /, /about, /404, the stylesheet, sitemap and robots
        expect((await a.get(`/sites/${site.id}`)).body).toMatchObject({ activeVersionId: res.body.id });
        expect((await a.get(`/pages/${about.id}`)).body).toMatchObject({ state: 'published', publishedRevision: 1 });
    });

    it('the client path gives the same files as the server path', async () => {
        const { a, site, about } = await start();
        const server = await publish(a, site.id, [site.homePageId, about.id]);
        const client = await publishOnClient(a, site.id, [], []);
        expect(client.status).toBe(201);
        expect(client.body).toMatchObject({ number: 2, active: true });
        expect(client.body.fileCount).toBe(server.fileCount);
        expect(client.body.routes).toEqual(server.routes);
    });

    it('/bundle returns the pages that would be published, the menus, forms and media, and a stamp that is stable', async () => {
        const { a, site, about } = await start();
        const first = await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, about.id] });
        expect(first.status).toBe(200);
        expect(first.body.bundle.pages.map((p: any) => p.path)).toEqual(['/', '/about']);
        expect(first.body.bundle).toMatchObject({ engine: 1, site: { basePath: '/demo' }, menus: [], forms: [], media: {} });
        expect(first.body.stamp).toMatch(/^[0-9a-f]{64}$/);
        const second = await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, about.id] });
        expect(second.body.stamp).toBe(first.body.stamp);
        // a different set of pages is a different stamp
        expect((await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId] })).body.stamp).not.toBe(first.body.stamp);
    });

    it('/bundle with draft: true holds every page at its current revision and no stamp', async () => {
        const { a, site, about } = await start();
        await a.page(site.id, { title: 'Draft only' });
        const res = await a.post(`/sites/${site.id}/bundle`, { draft: true });
        expect(res.status).toBe(200);
        expect(res.body.stamp).toBeUndefined();
        expect(res.body.bundle.pages.map((p: any) => p.path).sort()).toEqual(['/', '/about', '/draft-only']);
        expect(about.slug).toBe('about');
    });

    it('a changed site makes the stamp stale: 409 stale', async () => {
        const { a, site, about } = await start();
        const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, about.id] })).body;
        const built = engine.buildSite(bundle);
        await a.put(`/pages/${about.id}`, { revision: 1, title: 'Changed' });
        // the draft changed but the published set is the same revision: only a change of what the bundle holds is stale
        const stillFine = await a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId, about.id], files: built.files, routes: built.routes });
        expect([stillFine.status, stillFine.body.code]).toEqual([409, 'stale']); // `about` is published at its current revision (2), the bundle held 1
        const fresh = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, about.id] })).body;
        await a.put(`/sites/${site.id}`, { title: 'New title' });
        const stale = await a.post(`/sites/${site.id}/versions`, { stamp: fresh.stamp, publish: [site.homePageId, about.id], files: built.files, routes: built.routes });
        expect([stale.status, stale.body.code, stale.body.field]).toEqual([409, 'stale', 'stamp']);
    });

    it('a menu or theme change is part of the stamp too', async () => {
        const { a, site, about } = await start();
        const before = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, about.id] })).body.stamp;
        const menu = await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [{ label: 'About', link: { type: 'url', url: '/about' } }] });
        expect(menu.status).toBe(201);
        await a.put(`/sites/${site.id}`, { headerMenuId: menu.body.id });
        const after = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, about.id] })).body.stamp;
        expect(after).not.toBe(before);
    });

    it('the home page must be published; a publish naming a page twice, an unknown page or a bad list is 400/409', async () => {
        const { a, site, about } = await start();
        const noHome = await a.post(`/sites/${site.id}/publish`, { publish: [about.id] });
        expect([noHome.status, noHome.body.code]).toEqual([409, 'home_not_published']);
        const both = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId], unpublish: [site.homePageId] });
        expect([both.status, both.body.field]).toEqual([400, 'unpublish']);
        const unknown = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId, 'nope'] });
        expect([unknown.status, unknown.body.code]).toEqual([400, 'unknown_page']);
        const notList = await a.post(`/sites/${site.id}/publish`, { publish: 'x' });
        expect([notList.status, notList.body.field]).toEqual([400, 'publish']);
    });

    it('the pages of a publish are the named ones at their current revision and the others at their published revision', async () => {
        const { a, site, about } = await start();
        await publish(a, site.id, [site.homePageId, about.id]);
        await a.put(`/pages/${about.id}`, { revision: 1, document: doc(['b1', 'Edited, not published']) });
        const draft = await a.page(site.id, { title: 'Draft' });
        const { bundle } = (await a.post(`/sites/${site.id}/bundle`, { publish: [], unpublish: [] })).body;
        expect(bundle.pages.map((p: any) => p.path)).toEqual(['/', '/about']);
        expect(bundle.pages[1].document.blocks[0].settings.body).toBe('About us'); // the published revision
        const withDraft = (await a.post(`/sites/${site.id}/bundle`, { publish: [draft.id] })).body.bundle;
        expect(withDraft.pages.map((p: any) => p.path).sort()).toEqual(['/', '/about', '/draft']);
        const edited = (await a.post(`/sites/${site.id}/bundle`, { publish: [about.id] })).body.bundle;
        expect(edited.pages[1].document.blocks[0].settings.body).toBe('Edited, not published');
    });

    it('publishing again without pages builds the site again (a menu or theme change)', async () => {
        const { a, site, about } = await start();
        await publish(a, site.id, [site.homePageId, about.id]);
        const again = await publish(a, site.id);
        expect(again.number).toBe(2);
        expect(again.routes).toHaveLength(2);
    });

    it('the build checks of an uploaded build: paths, types, size, status, routes (400 invalid_build)', async () => {
        const { a, site, about } = await start();
        const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, about.id] })).body;
        const built = engine.buildSite(bundle);
        const upload = (files: unknown, routes: unknown = built.routes) => a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId, about.id], files, routes });
        const good = built.files;
        const mutate = (f: (files: any[]) => any[]) => f(structuredClone(good));
        const bad: Array<[string, unknown, unknown?]> = [
            ['files not a list', 'x'],
            ['a path with ..', mutate((f) => [...f, { path: '/a/../b', contentType: 'text/plain', content: 'x' }])],
            ['a path with //', mutate((f) => [...f, { path: '/a//b', contentType: 'text/plain', content: 'x' }])],
            ['a path without a leading slash', mutate((f) => [...f, { path: 'a.txt', contentType: 'text/plain', content: 'x' }])],
            ['a path with a space', mutate((f) => [...f, { path: '/a b', contentType: 'text/plain', content: 'x' }])],
            ['a content type that is not allowed', mutate((f) => [...f, { path: '/x.js', contentType: 'application/javascript', content: 'x' }])],
            ['a status on a path that is not /404', mutate((f) => f.map((x, i) => (i === 0 ? { ...x, status: 404 } : x)))],
            ['a status other than 404', mutate((f) => f.map((x) => (x.path === '/404' ? { ...x, status: 500 } : x)))],
            ['a route whose page has no file', good, [{ pageId: about.id, path: '/missing' }]],
            ['a route of a page that is not in the bundle', good, [...built.routes, { pageId: 'nope', path: '/about' }]],
            ['more than 2500 files', Array.from({ length: 2501 }, (_, i) => ({ path: `/f${i}`, contentType: 'text/plain', content: 'x' }))],
            ['more than 20 MB', [...good, { path: '/big.txt', contentType: 'text/plain', content: 'x'.repeat(20 * 1024 * 1024 + 1) }]],
        ];
        for (const [label, files, routes] of bad) {
            const res = await upload(files, routes ?? built.routes);
            expect([label, res.status, res.body.code]).toEqual([label, 400, 'invalid_build']);
        }
        // and the good one still goes through, a status 404 on /404 included
        expect(good.some((f) => f.path === '/404' && f.status === 404)).toBe(true);
        expect((await upload(good)).status).toBe(201);
    });

    it('a bundle the engine cannot build is 400 invalid_build on the server path', async () => {
        const { a, site } = await start();
        // an engine failure: a path prefix beyond what the engine accepts cannot be made through the API, so the site is changed in the store
        const stored = (await h.plugin.store.getSite(site.id))!;
        await h.plugin.store.saveSite({ ...stored, pathPrefix: '/Bad_Prefix' }, { create: false });
        const res = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] });
        expect([res.status, res.body.code]).toEqual([400, 'invalid_build']);
    });

    it('automatic redirects: a page that moves is redirected old -> new; a path that is live again loses its redirect', async () => {
        const { a, site, about } = await start();
        await publish(a, site.id, [site.homePageId, about.id]);
        await a.put(`/pages/${about.id}`, { revision: 1, slug: 'about-us' });
        const v2 = await publish(a, site.id, [about.id]);
        expect(v2.routes.map((r: any) => r.path)).toEqual(['/', '/about-us']);
        let redirects = (await a.get(`/sites/${site.id}/redirects`)).body;
        expect(redirects.items).toMatchObject([{ fromPath: '/about', toPath: '/about-us', auto: true }]);
        // a second move retargets: /about -> /team and /about-us -> /team
        await a.put(`/pages/${about.id}`, { revision: 2, slug: 'team' });
        await publish(a, site.id, [about.id]);
        redirects = (await a.get(`/sites/${site.id}/redirects`)).body;
        expect(redirects.items.map((r: any) => [r.fromPath, r.toPath, r.auto]).sort()).toEqual([
            ['/about', '/team', true],
            ['/about-us', '/team', true],
        ]);
        // moving it back to a path that has a redirect removes that redirect
        await a.put(`/pages/${about.id}`, { revision: 3, slug: 'about' });
        await publish(a, site.id, [about.id]);
        redirects = (await a.get(`/sites/${site.id}/redirects`)).body;
        expect(redirects.items.map((r: any) => [r.fromPath, r.toPath]).sort()).toEqual([
            ['/about-us', '/about'],
            ['/team', '/about'],
        ]);
    });

    it('manual redirects: created with a path or an absolute URL, listed paged, deleted; invalid ones are 400, a duplicate 409', async () => {
        const { a, site } = await start();
        const r = await a.post(`/sites/${site.id}/redirects`, { fromPath: '/old', toPath: '/about' });
        expect(r.status).toBe(201);
        expect(r.body).toMatchObject({ fromPath: '/old', toPath: '/about', auto: false, siteId: site.id });
        expect((await a.post(`/sites/${site.id}/redirects`, { fromPath: '/ext', toPath: 'https://example.com/x' })).status).toBe(201);
        const dup = await a.post(`/sites/${site.id}/redirects`, { fromPath: '/old', toPath: '/x' });
        expect([dup.status, dup.body.code]).toEqual([409, 'conflict']);
        for (const body of [
            { fromPath: '/', toPath: '/x' },
            { fromPath: 'old', toPath: '/x' },
            { fromPath: '/a/', toPath: '/x' },
            { fromPath: '/a/../b', toPath: '/x' },
            { fromPath: '/a', toPath: 'x' },
            { fromPath: '/a', toPath: 'javascript:alert(1)' },
            { fromPath: '/a', toPath: '/a' },
        ]) {
            const res = await a.post(`/sites/${site.id}/redirects`, body);
            expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), 400]);
        }
        expect((await a.get(`/sites/${site.id}/redirects?size=1`)).body).toMatchObject({ total: 2, items: [{ fromPath: expect.any(String) }] });
        expect((await a.del(`/redirects/${r.body.id}`)).status).toBe(204);
        expect((await a.del(`/redirects/${r.body.id}`)).status).toBe(404);
    });

    it('a manual redirect whose path becomes a live path is removed by the publish; a manual one is never overwritten by an automatic one', async () => {
        const { a, site, about } = await start();
        await a.post(`/sites/${site.id}/redirects`, { fromPath: '/about', toPath: '/elsewhere' });
        await publish(a, site.id, [site.homePageId, about.id]);
        expect((await a.get(`/sites/${site.id}/redirects`)).body.total).toBe(0);
        await a.post(`/sites/${site.id}/redirects`, { fromPath: '/about-us', toPath: '/keep' });
        await a.put(`/pages/${about.id}`, { revision: 1, slug: 'team' });
        // the page moved from /about to /team; the manual /about-us stays
        await publish(a, site.id, [about.id]);
        const items = (await a.get(`/sites/${site.id}/redirects`)).body.items;
        expect(items.map((r: any) => [r.fromPath, r.toPath, r.auto]).sort()).toEqual([
            ['/about', '/team', true],
            ['/about-us', '/keep', false],
        ]);
    });

    it('rollback: activating an older version switches what visitors see and leaves the pages as they are', async () => {
        const { a, site, about } = await start();
        const v1 = await publish(a, site.id, [site.homePageId, about.id]);
        await a.put(`/pages/${about.id}`, { revision: 1, title: 'Second' });
        const v2 = await publish(a, site.id, [about.id]);
        expect((await a.get(`/sites/${site.id}`)).body.activeVersionId).toBe(v2.id);
        const back = await a.post(`/versions/${v1.id}/activate`);
        expect(back.status).toBe(200);
        expect(back.body).toMatchObject({ id: v1.id, active: true });
        expect((await a.get(`/sites/${site.id}`)).body.activeVersionId).toBe(v1.id);
        expect((await a.get(`/versions/${v2.id}`)).body.active).toBe(false);
        expect((await a.get(`/pages/${about.id}`)).body).toMatchObject({ state: 'published', publishedRevision: 2, title: 'Second' });
        const list = (await a.get(`/sites/${site.id}/versions`)).body;
        expect(list.items.map((v: any) => [v.number, v.active])).toEqual([
            [2, false],
            [1, true],
        ]);
    });

    it('deleting a version: the active one is refused (409 active_version), another is removed', async () => {
        const { a, site, about } = await start();
        const v1 = await publish(a, site.id, [site.homePageId, about.id]);
        const v2 = await publish(a, site.id);
        const active = await a.del(`/versions/${v2.id}`);
        expect([active.status, active.body.code]).toEqual([409, 'active_version']);
        expect((await a.del(`/versions/${v1.id}`)).status).toBe(204);
        expect((await a.get(`/versions/${v1.id}`)).status).toBe(404);
        expect((await a.get(`/sites/${site.id}/versions`)).body.total).toBe(1);
        expect((await a.post(`/versions/nope/activate`)).status).toBe(404);
    });

    it('keeps the newest keepVersions versions and never deletes the active one', async () => {
        const { a, site, about } = await start({ configure: (b) => b.keepVersions(3) });
        const first = await publish(a, site.id, [site.homePageId, about.id]);
        for (let i = 0; i < 5; i++) await publish(a, site.id);
        const numbers = (await a.get(`/sites/${site.id}/versions`)).body.items.map((v: any) => v.number);
        expect(numbers).toEqual([6, 5, 4]);
        expect((await a.get(`/versions/${first.id}`)).status).toBe(404);
        // the active one is the newest after a publish, so pruning never meets it; an activated old version stays until the next publish
        const four = (await a.get(`/sites/${site.id}/versions`)).body.items.find((v: any) => v.number === 4);
        await a.post(`/versions/${four.id}/activate`);
        expect((await a.get(`/sites/${site.id}/versions`)).body.items.map((v: any) => v.number)).toEqual([6, 5, 4]);
        await publish(a, site.id);
        expect((await a.get(`/sites/${site.id}/versions`)).body.items.map((v: any) => v.number)).toEqual([7, 6, 5]);
    });

    it('version numbers go on counting and the list is paged', async () => {
        const { a, site, about } = await start();
        await publish(a, site.id, [site.homePageId, about.id]);
        for (let i = 0; i < 3; i++) await publish(a, site.id);
        const page = (await a.get(`/sites/${site.id}/versions?page=2&size=3`)).body;
        expect([page.total, page.items.map((v: any) => v.number)]).toEqual([4, [1]]);
        expect((await a.get(`/sites/${site.id}/versions?size=0`)).status).toBe(400);
    });

    it('publishing is audited and published as the event site:published', async () => {
        const events: any[] = [];
        const { a, site, about } = await start();
        h.cli.eventBus?.subscribe?.('site:published', (e: any) => events.push(e));
        await publish(a, site.id, [site.homePageId, about.id]);
        expect(h.audit.map((e) => e.event)).toEqual(expect.arrayContaining(['site.publish']));
        if (h.cli.eventBus) expect(events[0]?.data ?? events[0]).toMatchObject({ siteId: site.id, number: 1 });
    });

    it('the export is a zip of the active version: / -> index.html, /about -> about/index.html, /404 -> 404.html', async () => {
        const { a, site, about } = await start();
        const v = await publish(a, site.id, [site.homePageId, about.id]);
        const res = await files(a, v.id);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/zip/);
        expect(res.headers['content-disposition']).toMatch(/attachment; filename=".*\.zip"/);
        const entries: Array<{ name: string; data: Buffer }> = unzip(res.body);
        const names = entries.map((e) => e.name);
        expect(names).toEqual(expect.arrayContaining(['index.html', 'about/index.html', '404.html', 'robots.txt']));
        expect(names.some((n) => n.startsWith('assets/'))).toBe(true);
        expect(entries.find((e) => e.name === 'about/index.html')!.data.toString()).toContain('About us');
    });
});
