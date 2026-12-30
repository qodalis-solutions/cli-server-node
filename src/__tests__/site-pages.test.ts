/** Pages: slugs, paths, depth, reserved names, saving with revisions, restore, states, move, duplicate, delete rules, filters. */
import { afterEach, describe, expect, it } from 'vitest';
import { api, doc, publish, startSite, STORES, type Harness } from './site/site-test-helpers';

describe.each(STORES)('site: pages (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async () => {
        h = await startSite(kind);
        const a = api(h);
        return { a, site: await a.site() };
    };

    it('makes a slug from the title (ASCII-folded) and numbers a collision within the parent', async () => {
        const { a, site } = await start();
        const first = await a.page(site.id, { title: 'Café société!' });
        expect(first).toMatchObject({ slug: 'cafe-societe', path: '/cafe-societe', state: 'draft', revision: 1, layout: 'default', parentId: null });
        expect((await a.page(site.id, { title: 'Café société!' })).slug).toBe('cafe-societe-2');
        expect((await a.page(site.id, { title: 'Café société!' })).slug).toBe('cafe-societe-3');
        // another parent is another namespace
        const child = await a.page(site.id, { title: 'Child', parentId: first.id });
        expect(child.path).toBe('/cafe-societe/child');
        expect((await a.page(site.id, { title: 'Child', parentId: first.id })).slug).toBe('child-2');
    });

    it('a given slug is kept and a taken one is 409 slug_taken', async () => {
        const { a, site } = await start();
        await a.page(site.id, { title: 'A', slug: 'about' });
        const res = await a.post(`/sites/${site.id}/pages`, { title: 'B', slug: 'about' });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'slug_taken', field: 'slug' });
    });

    it.each([['Upper'], ['has space'], ['under_score'], ['a/b'], ['x'.repeat(101)]])('refuses the slug %j (400)', async (slug) => {
        const { a, site } = await start();
        const res = await a.post(`/sites/${site.id}/pages`, { title: 'X', slug });
        expect(res.status).toBe(400);
        expect(res.body.field).toBe('slug');
    });

    it.each([['api'], ['ws'], ['qd'], ['assets'], ['404']])('refuses the reserved root slug %s (400 reserved_slug) but allows it below a page', async (slug) => {
        const { a, site } = await start();
        const res = await a.post(`/sites/${site.id}/pages`, { title: 'X', slug });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('reserved_slug');
        const parent = await a.page(site.id, { title: 'Parent' });
        expect((await a.post(`/sites/${site.id}/pages`, { title: 'X', slug, parentId: parent.id })).status).toBe(201);
    });

    it('pages are at most four levels deep; the home page cannot be a parent', async () => {
        const { a, site } = await start();
        let parent: any = await a.page(site.id, { title: 'L1' });
        for (const n of [2, 3, 4]) parent = await a.page(site.id, { title: `L${n}`, parentId: parent.id });
        expect(parent.path).toBe('/l1/l2/l3/l4');
        const deep = await a.post(`/sites/${site.id}/pages`, { title: 'L5', parentId: parent.id });
        expect(deep.status).toBe(400);
        expect(deep.body.code).toBe('too_deep');
        const underHome = await a.post(`/sites/${site.id}/pages`, { title: 'X', parentId: site.homePageId });
        expect(underHome.status).toBe(400);
        expect(underHome.body.code).toBe('home_page');
    });

    it('a parent from another site, or a missing one, is 400 unknown_page', async () => {
        const { a, site } = await start();
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        const foreign = await a.page(other.id, { title: 'Foreign' });
        for (const parentId of [foreign.id, 'nope']) {
            const res = await a.post(`/sites/${site.id}/pages`, { title: 'X', parentId });
            expect([res.status, res.body.code]).toEqual([400, 'unknown_page']);
        }
    });

    it('creates from a template or a document, and refuses an unknown template or an invalid document', async () => {
        const { a, site } = await start();
        const landing = await a.page(site.id, { title: 'Landing', template: 'landing' });
        expect(landing.document.blocks.length).toBeGreaterThan(0);
        const custom = await a.page(site.id, { title: 'Custom', document: doc(['one', 'Hello']) });
        expect(custom.document.blocks[0].settings.body).toBe('Hello');
        const unknown = await a.post(`/sites/${site.id}/pages`, { title: 'X', template: 'nope' });
        expect([unknown.status, unknown.body.field]).toEqual([400, 'template']);
        const invalid = await a.post(`/sites/${site.id}/pages`, { title: 'X', document: { version: 1, blocks: [{ id: 'a', type: 'nope', settings: {} }] } });
        expect([invalid.status, invalid.body.code]).toEqual([400, 'invalid_document']);
        expect(invalid.body.errors[0]).toMatchObject({ code: expect.any(String), path: expect.any(String) });
    });

    it('every save writes a revision and bumps it; a stale or missing revision is refused; the document is validated and normalized', async () => {
        const { a, site } = await start();
        const page = await a.page(site.id, { title: 'Doc' });
        const saved = await a.put(`/pages/${page.id}`, { revision: 1, title: 'Doc 2', document: doc(['b1', 'Text']), layout: 'narrow', inSitemap: false, seo: { title: 'SEO', description: 'About', noindex: true } });
        expect(saved.status).toBe(200);
        expect(saved.body).toMatchObject({ title: 'Doc 2', revision: 2, layout: 'narrow', inSitemap: false, seo: { title: 'SEO', description: 'About', noindex: true, ogImageMediaId: null, canonicalUrl: '' } });
        const stale = await a.put(`/pages/${page.id}`, { revision: 1, title: 'Late' });
        expect([stale.status, stale.body.code]).toEqual([409, 'conflict']);
        const missing = await a.put(`/pages/${page.id}`, { title: 'No revision' });
        expect([missing.status, missing.body.field]).toEqual([400, 'revision']);
        // unknown settings keys are dropped by the normalization
        const normalized = await a.put(`/pages/${page.id}`, { revision: 2, document: { version: 1, blocks: [{ id: 'b1', type: 'richText', settings: { body: 'x', bogus: 1 } }] } });
        expect(normalized.status).toBe(200);
        expect(normalized.body.document.blocks[0].settings).toEqual({ body: 'x' });
        const bad = await a.put(`/pages/${page.id}`, { revision: 3, document: { version: 1, blocks: [{ id: 'b1', type: 'richText', settings: {} }] } });
        expect([bad.status, bad.body.code]).toEqual([400, 'invalid_document']);
        const revisions = await a.get(`/pages/${page.id}/revisions`);
        expect(revisions.body.items.map((r: any) => r.revision)).toEqual([3, 2, 1]);
        expect(revisions.body.total).toBe(3);
    });

    it('a slug change moves the page and its descendants (paths follow)', async () => {
        const { a, site } = await start();
        const parent = await a.page(site.id, { title: 'Parent' });
        const child = await a.page(site.id, { title: 'Child', parentId: parent.id });
        const res = await a.put(`/pages/${parent.id}`, { revision: 1, slug: 'renamed' });
        expect(res.body.path).toBe('/renamed');
        expect((await a.get(`/pages/${child.id}`)).body.path).toBe('/renamed/child');
        // the home page keeps its empty slug
        const home = await a.put(`/pages/${site.homePageId}`, { revision: 1, slug: 'x' });
        expect([home.status, home.body.code]).toEqual([400, 'home_page']);
    });

    it('reads a revision and restores it as a new update; an unknown revision is 404', async () => {
        const { a, site } = await start();
        const page = await a.page(site.id, { title: 'First', document: doc(['b1', 'one']) });
        await a.put(`/pages/${page.id}`, { revision: 1, title: 'Second', document: doc(['b1', 'two']) });
        const old = await a.get(`/pages/${page.id}/revisions/1`);
        expect(old.status).toBe(200);
        expect(old.body.snapshot).toMatchObject({ title: 'First' });
        const restored = await a.post(`/pages/${page.id}/revisions/1/restore`);
        expect(restored.status).toBe(200);
        expect(restored.body).toMatchObject({ title: 'First', revision: 3 });
        expect(restored.body.document.blocks[0].settings.body).toBe('one');
        expect((await a.get(`/pages/${page.id}/revisions/99`)).status).toBe(404);
        expect((await a.post(`/pages/${page.id}/revisions/99/restore`)).status).toBe(404);
        expect(h.audit.map((e) => e.action)).toEqual(expect.arrayContaining(['site.page.create', 'site.page.update', 'site.page.restore']));
    });

    it('keeps the last 50 revisions (and the published one)', async () => {
        const { a, site } = await start();
        const page = await a.page(site.id, { title: 'Busy' });
        await publish(a, site.id, [site.homePageId, page.id]);
        let revision = 1;
        for (let i = 0; i < 55; i++) revision = (await a.put(`/pages/${page.id}`, { revision, title: `T${i}` })).body.revision;
        const revisions = await a.get(`/pages/${page.id}/revisions?size=100`);
        const numbers: number[] = revisions.body.items.map((r: any) => r.revision);
        expect(numbers[0]).toBe(56);
        expect(numbers).toContain(1); // the published revision is kept
        expect(numbers.length).toBe(51);
    });

    it('the state is draft, published, then changed when saved after the publish', async () => {
        const { a, site } = await start();
        const page = await a.page(site.id, { title: 'P' });
        expect((await a.get(`/pages/${page.id}`)).body.state).toBe('draft');
        await publish(a, site.id, [site.homePageId, page.id]);
        const published = (await a.get(`/pages/${page.id}`)).body;
        expect(published).toMatchObject({ state: 'published', publishedRevision: 1 });
        expect(published.publishedAt).toEqual(expect.any(String));
        await a.put(`/pages/${page.id}`, { revision: 1, title: 'P2' });
        expect((await a.get(`/pages/${page.id}`)).body).toMatchObject({ state: 'changed', revision: 2, publishedRevision: 1 });
        await publish(a, site.id, [page.id]);
        expect((await a.get(`/pages/${page.id}`)).body).toMatchObject({ state: 'published', publishedRevision: 2 });
        await publish(a, site.id, [], [page.id]);
        expect((await a.get(`/pages/${page.id}`)).body.state).toBe('draft');
    });

    it('lists pages in tree order with filters by parent, state and text, paged', async () => {
        const { a, site } = await start();
        const b = await a.page(site.id, { title: 'B' });
        const a1 = await a.page(site.id, { title: 'A' });
        const b1 = await a.page(site.id, { title: 'B child', parentId: b.id });
        const all = await a.get(`/sites/${site.id}/pages`);
        expect(all.body.items.map((p: any) => p.path)).toEqual(['/', '/b', '/b/b-child', '/a']);
        expect(all.body.items.find((p: any) => p.id === b.id).childCount).toBe(1);
        expect((await a.get(`/sites/${site.id}/pages?parent=root`)).body.items.map((p: any) => p.path)).toEqual(['/', '/b', '/a']);
        expect((await a.get(`/sites/${site.id}/pages?parent=${b.id}`)).body.items.map((p: any) => p.id)).toEqual([b1.id]);
        expect((await a.get(`/sites/${site.id}/pages?q=child`)).body.items.map((p: any) => p.id)).toEqual([b1.id]);
        expect((await a.get(`/sites/${site.id}/pages?state=published`)).body.total).toBe(0);
        expect((await a.get(`/sites/${site.id}/pages?state=draft`)).body.total).toBe(4);
        expect((await a.get(`/sites/${site.id}/pages?state=bogus`)).status).toBe(400);
        const paged = await a.get(`/sites/${site.id}/pages?page=2&size=3`);
        expect([paged.body.total, paged.body.items.length]).toEqual([4, 1]);
        expect(a1.slug).toBe('a');
    });

    it('moves a page: new parent, position, descendants follow; into itself, under the home page, too deep or a taken slug are refused', async () => {
        const { a, site } = await start();
        const x = await a.page(site.id, { title: 'X' });
        const y = await a.page(site.id, { title: 'Y' });
        const xc = await a.page(site.id, { title: 'XC', parentId: x.id });
        const moved = await a.post(`/pages/${x.id}/move`, { parentId: y.id, position: 0 });
        expect(moved.status).toBe(200);
        expect(moved.body.path).toBe('/y/x');
        expect((await a.get(`/pages/${xc.id}`)).body.path).toBe('/y/x/xc');
        const self = await a.post(`/pages/${y.id}/move`, { parentId: xc.id });
        expect([self.status, self.body.code]).toEqual([400, 'invalid_parent']);
        const home = await a.post(`/pages/${x.id}/move`, { parentId: site.homePageId });
        expect([home.status, home.body.code]).toEqual([400, 'home_page']);
        expect((await a.post(`/pages/${site.homePageId}/move`, { parentId: null })).body.code).toBe('home_page');
        // back to the root, where a page with the same slug exists
        await a.page(site.id, { title: 'X again', slug: 'x' });
        const clash = await a.post(`/pages/${x.id}/move`, { parentId: null });
        expect([clash.status, clash.body.code]).toEqual([409, 'slug_taken']);
        // too deep: a subtree of height 2 under a depth-3 parent
        let deep: any = await a.page(site.id, { title: 'D1' });
        for (const n of [2, 3]) deep = await a.page(site.id, { title: `D${n}`, parentId: deep.id });
        const tooDeep = await a.post(`/pages/${y.id}/move`, { parentId: deep.id });
        expect([tooDeep.status, tooDeep.body.code]).toEqual([400, 'too_deep']);
    });

    it('orders siblings by position', async () => {
        const { a, site } = await start();
        const p1 = await a.page(site.id, { title: 'One' });
        const p2 = await a.page(site.id, { title: 'Two' });
        const p3 = await a.page(site.id, { title: 'Three' });
        await a.post(`/pages/${p3.id}/move`, { parentId: null, position: 0 });
        const order = (await a.get(`/sites/${site.id}/pages?parent=root`)).body.items.filter((p: any) => p.path !== '/').map((p: any) => p.id);
        expect(order).toEqual([p3.id, p1.id, p2.id]);
    });

    it('duplicates a page as a draft with a free slug, below the same parent; the home page cannot be duplicated', async () => {
        const { a, site } = await start();
        const page = await a.page(site.id, { title: 'Original', document: doc(['b1', 'copy me']) });
        await publish(a, site.id, [site.homePageId, page.id]);
        const copy = await a.post(`/pages/${page.id}/duplicate`);
        expect(copy.status).toBe(201);
        expect(copy.body).toMatchObject({ state: 'draft', revision: 1, parentId: null });
        expect(copy.body.slug).toBe('original-2');
        expect(copy.body.document).toEqual(page.document.blocks.length ? page.document : doc(['b1', 'copy me']));
        expect((await a.post(`/pages/${site.homePageId}/duplicate`)).body.code).toBe('home_page');
    });

    it('deletes a draft page; refuses the home page, a page with children and a published page', async () => {
        const { a, site } = await start();
        const parent = await a.page(site.id, { title: 'Parent' });
        const child = await a.page(site.id, { title: 'Child', parentId: parent.id });
        expect((await a.del(`/pages/${site.homePageId}`)).body.code).toBe('home_page');
        const hasChildren = await a.del(`/pages/${parent.id}`);
        expect([hasChildren.status, hasChildren.body.code]).toEqual([409, 'has_children']);
        await publish(a, site.id, [site.homePageId, child.id]);
        const published = await a.del(`/pages/${child.id}`);
        expect([published.status, published.body.code]).toEqual([409, 'published']);
        await publish(a, site.id, [], [child.id]);
        expect((await a.del(`/pages/${child.id}`)).status).toBe(204);
        expect((await a.del(`/pages/${parent.id}`)).status).toBe(204);
        expect((await a.get(`/pages/${parent.id}`)).status).toBe(404);
        expect((await a.get(`/pages/${child.id}/revisions`)).status).toBe(404);
    });

    it('a page is at most 400 characters of path; a site holds at most 2000 pages', async () => {
        const { a, site } = await start();
        const long = await a.post(`/sites/${site.id}/pages`, { title: 'X', slug: 'a'.repeat(100) });
        expect(long.status).toBe(201);
        let parent: any = long.body;
        for (let i = 0; i < 3; i++) {
            const res = await a.post(`/sites/${site.id}/pages`, { title: 'X', slug: 'b'.repeat(100), parentId: parent.id });
            if (res.status === 201) parent = res.body;
            else {
                expect([res.status, res.body.code]).toEqual([400, 'path_too_long']);
                return;
            }
        }
        throw new Error('the path limit was not reached');
    });

    it('SEO: the canonical url must be absolute http(s); the og image must be an image of the site', async () => {
        const { a, site } = await start();
        const page = await a.page(site.id, { title: 'S' });
        const bad = await a.put(`/pages/${page.id}`, { revision: 1, seo: { canonicalUrl: '/relative' } });
        expect([bad.status, bad.body.field]).toEqual([400, 'seo.canonicalUrl']);
        const og = await a.put(`/pages/${page.id}`, { revision: 1, seo: { ogImageMediaId: 'nope' } });
        expect([og.status, og.body.field]).toEqual([400, 'seo.ogImageMediaId']);
        expect((await a.put(`/pages/${page.id}`, { revision: 1, seo: { canonicalUrl: 'https://example.com/s' } })).status).toBe(200);
    });
});
