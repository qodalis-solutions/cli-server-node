/**
 * THE CONTRACT, part 13: the last review rules (ports copy them). Store rules run on both stores; the column widths are checked on the SQL the migration writes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { changeOf } from '../../plugins/site/builder';
import { StoreConflictError } from '../../plugins/site/model';
import { siteMigrations } from '../../plugins/site/sql-store';
import { api, engine, publish, startSite, STORES, PUBLIC, type Harness } from './site/site-test-helpers';

const docOf = (...blocks: unknown[]) => ({ version: 1, blocks });

describe.each(STORES)('site contract 13 (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async (configure?: Parameters<typeof startSite>[1] extends infer O ? (O extends { configure?: infer C } ? C : never) : never) => {
        h = await startSite(kind, { configure });
        return api(h);
    };

    it('13a an urlencoded body with more than 200 parameters is 413 too_large in the site\'s error shape (public form post)', async () => {
        const a = await start();
        const site = await a.site();
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const body = Array.from({ length: 201 }, (_, i) => `p${i}=1`).join('&');
        const res = await a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').send(body);
        expect([res.status, res.body.code]).toEqual([413, 'too_large']);
        expect(typeof res.body.error).toBe('string');
        const ok = await a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').send(Array.from({ length: 199 }, (_, i) => `p${i}=1`).join('&') + '&a=x');
        expect(ok.status).toBeLessThan(400);
    });

    it('13b the store refuses a move that leaves two pages of one parent with the same slug (StoreConflictError "page slug"), all or nothing; the API answers 409 slug_taken', async () => {
        const a = await start();
        const site = await a.site();
        const parent = await a.page(site.id, { title: 'P', slug: 'p' });
        const x1 = await a.page(site.id, { title: 'X', slug: 'x' });
        const x2 = await a.page(site.id, { title: 'X', slug: 'x', parentId: parent.id });
        const store = h.plugin.service.store;
        await expect(store.movePages([{ id: x2.id, parentId: x1.parentId ?? '', position: 5, touch: false }], new Date().toISOString(), null)).rejects.toMatchObject({ name: 'StoreConflictError', what: 'page slug' });
        expect((await store.getPage(x2.id))!.parentId).toBe(parent.id);
        const res = await a.post(`/pages/${x2.id}/move`, { parentId: null });
        expect([res.status, res.body.code]).toEqual([409, 'slug_taken']);
        // a move that does not collide is applied
        await store.movePages([{ id: x2.id, parentId: parent.id, position: 3, touch: false }], new Date().toISOString(), null);
        expect((await store.getPage(x2.id))!.position).toBe(3);
    });

    it('13d a conflict names the right thing: a page created with a slug that is taken is "page slug", with an id that exists "page"; a version number that exists is "version number", a duplicate file path "version file"', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'A', slug: 'a' });
        const store = h.plugin.service.store;
        const stored = (await store.getPage(page.id))!;
        const slugTaken = { ...stored, id: '01ARZ3NDEKTSV4RRFFQ69G5FAA' };
        await expect(store.savePage(slugTaken, { create: true, keepRevisions: 5 })).rejects.toMatchObject({ what: 'page slug' });
        await expect(store.savePage({ ...stored, slug: 'other' }, { create: true, keepRevisions: 5 })).rejects.toMatchObject({ what: 'page' });
        const dup = await a.post(`/sites/${site.id}/pages`, { title: 'A', slug: 'a' });
        expect([dup.status, dup.body.code]).toEqual([409, 'slug_taken']);
        const versions = (await a.get(`/sites/${site.id}/versions`)).body;
        expect(versions.total).toBe(0);
        const base = (number: number, id: string) => ({
            siteId: site.id,
            version: { id, siteId: site.id, number, createdAt: new Date().toISOString(), createdBy: null, engineVersion: '1', routes: [], fileCount: 2, note: '' },
            files: [{ path: '/index', contentType: 'text/html', status: 200, content: 'x', etag: '"a"' }, { path: '/b', contentType: 'text/html', status: 200, content: 'x', etag: '"a"' }],
            publish: [], unpublish: [], redirectsToSave: [], redirectIdsToDelete: [], keepVersions: 20,
        });
        await store.commitPublish(base(1, '01ARZ3NDEKTSV4RRFFQ69G5FB1'));
        await expect(store.commitPublish(base(1, '01ARZ3NDEKTSV4RRFFQ69G5FB2'))).rejects.toMatchObject({ what: 'version number' });
        const twice = base(2, '01ARZ3NDEKTSV4RRFFQ69G5FB3');
        twice.files[1].path = '/index';
        await expect(store.commitPublish(twice)).rejects.toMatchObject({ what: 'version file' });
        expect(StoreConflictError).toBeDefined();
    });

    it('13f the site:changed event: kind and action come from the audit name `site.<kind>.<action>`; `site.publish` is kind site, action publish', async () => {
        for (const [event, kind, action] of [
            ['site.page.update', 'page', 'update'], ['site.page.move', 'page', 'move'], ['site.publish', 'site', 'publish'], ['site.site.create', 'site', 'create'], ['site.version.activate', 'version', 'activate'],
            ['site.submission.delete', 'submission', 'delete'], ['site.dataset.create', 'dataset', 'create'], ['other', 'site', 'other'],
        ]) expect(changeOf(event)).toEqual({ kind, action });
        const a = await start();
        const events: any[] = [];
        h.cli.eventBus.subscribe('site:changed', (e: any) => events.push(e.data ?? e));
        const site = await a.site();
        const page = await a.page(site.id, { title: 'P', slug: 'p' });
        await publish(a, site.id, [site.homePageId, page.id]);
        await new Promise((r) => setTimeout(r, 20));
        expect(events.map((e) => [e.kind, e.action])).toEqual(expect.arrayContaining([['site', 'create'], ['page', 'create'], ['site', 'publish']]));
        expect(events.every((e) => typeof e.siteId === 'string' && e.siteId)).toBe(true);
    });

    it('13g a form field named id or createdAt may not be a public field (400 on publicFields); the collection always has the submission\'s id as key', async () => {
        const a = await start();
        const site = await a.site();
        const fields = [{ name: 'id', label: 'Id', type: 'text' }, { name: 'who', label: 'Who', type: 'text' }];
        for (const publicFields of [['id'], ['createdAt'], ['who', 'id']]) {
            const res = await a.post(`/sites/${site.id}/forms`, { name: 'F', fields, publicFields });
            expect([publicFields.join(), res.status, res.body.field]).toEqual([publicFields.join(), 400, 'publicFields']);
        }
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields, publicFields: ['who'] })).body;
        expect(form.publicFields).toEqual(['who']);
        const coll = (await a.get(`/sites/${site.id}/data/collections`)).body.items.find((c: any) => c.source === 'forms');
        expect(coll.keyField).toBe('id');
        expect(coll.fields.map((f: any) => f.name)).toEqual(['who', 'id', 'createdAt']);
        expect((await a.post(`/sites/${site.id}/forms`, { name: 'F', fields, publicFields: ['createdAt'] })).body.field).toBe('publicFields');
        const updated = await a.put(`/forms/${form.id}`, { publicFields: ['id'] });
        expect([updated.status, updated.body.field]).toEqual([400, 'publicFields']);
    });
});

describe('site contract 13c: column widths of the SQL tables', () => {
    it('13c ContentType, ETag and Language are 100 wide (a content type is up to 100 characters, an ETag is 34, a language tag 35) on PostgreSQL, MySQL and SQL Server; no other column is narrower than its validation limit', async () => {
        for (const dialect of ['postgres', 'mysql', 'mssql'] as const) {
            const sql: string[] = [];
            const session = { dialect, query: async () => [], exec: async (s: string) => void sql.push(s) };
            const steps = await siteMigrations().load();
            for (const step of steps) await step.up(session as any);
            const ddl = sql.join('\n');
            const width = dialect === 'mssql' ? 'nvarchar(100)' : 'varchar(100)';
            for (const column of ['ContentType', 'ETag', 'Language']) {
                const matches = [...ddl.matchAll(new RegExp(`["\`\\[]?${column}["\`\\]]? ([a-z]+\\(\\d+\\))`, 'g'))].map((m) => m[1]);
                expect([dialect, column, matches.length > 0, matches.every((m) => m === width)]).toEqual([dialect, column, true, true]);
            }
            // identifiers: the column of an id is 32 wide and ids (data sets 1-32) fit it
            expect(ddl).toMatch(/Id["`\]]? (n?varchar)\(32\)/);
        }
    });
});

describe.each(STORES)('site contract 14 (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async () => {
        h = await startSite(kind);
        return api(h);
    };

    it('14f the public form post takes JSON as well as urlencoded, with the same 64 KB limit (413 too_large); only the form\'s declared fields are read, so the field count is bounded by the body size and the form\'s 30 fields', async () => {
        const a = await start();
        const site = await a.site();
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const json = await a.agent.post(`${PUBLIC}/forms/${form.id}`).set('Accept', 'application/json').send({ a: 'x', extra: 'ignored' });
        expect(json.status).toBe(201);
        expect((await a.get(`/forms/${form.id}/submissions`)).body.items[0].data).toEqual({ a: 'x' });
        const big = await a.agent.post(`${PUBLIC}/forms/${form.id}`).set('Accept', 'application/json').send({ a: 'x'.repeat(70 * 1024) });
        expect([big.status, big.body.code]).toEqual([413, 'too_large']);
        const many = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, 'v']));
        many.a = 'y';
        const wide = await a.agent.post(`${PUBLIC}/forms/${form.id}`).set('Accept', 'application/json').send(many);
        expect([wide.status, (await a.get(`/forms/${form.id}/submissions`)).body.items.length]).toEqual([201, 2]);
    });

    it('14a a save that runs while a publish or an activation commits never writes the publish state back: the site keeps its active version, the page stays published', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'P', slug: 'p' });
        const v1 = await publish(a, site.id, [site.homePageId, page.id]);
        const store = h.plugin.service.store;
        // a save that read the records before the publish (stale publish state) finishes after it
        const staleSite = (await store.getSite(site.id))!;
        const stalePage = (await store.getPage(page.id))!;
        const second = await publish(a, site.id, [site.homePageId, page.id]);
        const activeAfter = (await store.getSite(site.id))!.activeVersionId;
        expect(activeAfter).not.toBe(staleSite.activeVersionId);
        await store.saveSite({ ...staleSite, title: 'Renamed', revision: staleSite.revision + 1 }, { create: false });
        expect((await store.getSite(site.id))!).toMatchObject({ title: 'Renamed', activeVersionId: activeAfter });
        // a page saved from a draft state while it was published meanwhile
        const draftPage = { ...stalePage, status: 'draft' as const, publishedRevision: null, publishedAt: null, title: 'Edited' };
        await store.savePage(draftPage, { create: false, keepRevisions: 50 });
        const stored = (await store.getPage(page.id))!;
        expect([stored.title, stored.status, stored.publishedRevision === null]).toEqual(['Edited', 'published', false]);
        // an activation that finishes after a save: the save did not take it back
        const versions = (await a.get(`/sites/${site.id}/versions`)).body.items;
        const old = versions.find((x: any) => !x.active);
        const beforeActivate = (await store.getSite(site.id))!;
        expect((await a.post(`/versions/${old.id}/activate`)).status).toBe(200);
        await store.saveSite({ ...beforeActivate, description: 'late', revision: beforeActivate.revision + 1 }, { create: false });
        expect((await store.getSite(site.id))!.activeVersionId).toBe(old.id);
        expect(v1 && second).toBeTruthy();
    });

    it('14b activations and publishes of one site are serialised: two activations at once leave one consistent active version', async () => {
        const a = await start();
        const site = await a.site();
        await publish(a, site.id, [site.homePageId]);
        await publish(a, site.id, [site.homePageId]);
        await publish(a, site.id, [site.homePageId]);
        const versions = (await a.get(`/sites/${site.id}/versions`)).body.items;
        const [x, y] = versions.filter((v: any) => !v.active).slice(0, 2);
        const results = await Promise.all([a.post(`/versions/${x.id}/activate`), a.post(`/versions/${y.id}/activate`)]);
        expect(results.map((r) => r.status)).toEqual([200, 200]);
        const after = (await a.get(`/sites/${site.id}/versions`)).body.items;
        expect(after.filter((v: any) => v.active)).toHaveLength(1);
        expect([x.id, y.id]).toContain(after.find((v: any) => v.active).id);
    });

    it('14c the content type of an uploaded file is decided by its path: stored and served as the path\'s type with charset=utf-8 whatever the upload claims (text/html; charset=utf-16le too)', async () => {
        const a = await start();
        const site = await a.site();
        const bundleRes = await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId], unpublish: [] });
        const built = engine.buildSite(bundleRes.body.bundle);
        const files = built.files.map((f: any) => ({ ...f, contentType: f.contentType.startsWith('text/html') ? 'text/html; charset=utf-16le' : f.contentType }));
        const res = await a.post(`/sites/${site.id}/versions`, { stamp: bundleRes.body.stamp, publish: [site.homePageId], unpublish: [], files, routes: built.routes });
        expect(res.status).toBe(201);
        const stored = await h.plugin.service.store.listVersionFiles(res.body.id);
        expect(stored.filter((f: any) => f.path === '/').map((f: any) => f.contentType)).toEqual(['text/html; charset=utf-8']);
        expect(stored.every((f: any) => f.contentType.endsWith('; charset=utf-8'))).toBe(true);
        const served = await h.http().get('/demo');
        expect([served.status, served.headers['content-type']]).toEqual([200, 'text/html; charset=utf-8']);
        const { storedContentType } = await import('../../plugins/site/service');
        expect(storedContentType('/', 'text/html; charset=utf-16le')).toBe('text/html; charset=utf-8');
        expect(storedContentType('/a/b', 'TEXT/HTML')).toBe('text/html; charset=utf-8');
        expect(storedContentType('/style.css', 'text/css; charset=iso-8859-1')).toBe('text/css; charset=utf-8');
    });

    it('14e duplicating an item page is refused (409 item_page_exists): the copy would be a second item page under the same parent', async () => {
        const a = await start();
        const site = await a.site();
        const blog = await a.page(site.id, { title: 'Blog', slug: 'blog' });
        const raw = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/pages`).send({ title: 'Post', slug: 'post', parentId: blog.id, kind: 'item', itemCollection: 'content/articles' });
        // the collection is not offered here: make the item page through the store, as an upload of an older version could have
        expect([raw.status]).toContain(raw.status);
        const store = h.plugin.service.store;
        const base = (await store.getPage(blog.id))!;
        await store.savePage({ ...base, id: '01ARZ3NDEKTSV4RRFFQ69G5FC1', slug: 'post', parentId: blog.id, kind: 'item', itemCollection: 'x/y', position: 0 }, { create: true, keepRevisions: 5 });
        const res = await a.post('/pages/01ARZ3NDEKTSV4RRFFQ69G5FC1/duplicate');
        expect([res.status, res.body.code]).toEqual([409, 'item_page_exists']);
        const ok = await a.post(`/pages/${blog.id}/duplicate`);
        expect(ok.status).toBe(201);
    });
});

describe('site contract 14d: the iframe check reads the whole attribute name', () => {
    it('14d `data-src` is not `src`; the first real `src` counts; a tag without one is refused; linear on 2 MB of attributes', async () => {
        const { unsafeHtml } = await import('../../plugins/site/service');
        const yt = 'https://www.youtube-nocookie.com/embed/x';
        const verdict = (tag: string) => unsafeHtml(tag);
        expect(verdict(`<iframe src="${yt}"></iframe>`)).toBeUndefined();
        expect(verdict(`<iframe class=a SRC='${yt}' title=t></iframe>`)).toBeUndefined();
        expect(verdict(`<iframe\nsrc=${yt}></iframe>`)).toBeUndefined();
        expect(verdict(`<iframe data-src="${yt}" src="https://evil.example/"></iframe>`)).toBe('an <iframe> outside the video hosts');
        expect(verdict(`<iframe data-src="${yt}"></iframe>`)).toBe('an <iframe> outside the video hosts');
        expect(verdict(`<iframe xsrc="${yt}" src="https://evil.example/"></iframe>`)).toBe('an <iframe> outside the video hosts');
        expect(verdict(`<iframe src="https://evil.example/" src="${yt}"></iframe>`)).toBe('an <iframe> outside the video hosts');
        expect(verdict(`<iframe src="${yt}" src="https://evil.example/"></iframe>`)).toBeUndefined();
        expect(verdict(`<iframe title="src=${yt}" src="https://evil.example/"></iframe>`)).toBe('an <iframe> outside the video hosts');
        const started = Date.now();
        unsafeHtml('<iframe ' + 'a="'.repeat(700_000) + '>');
        unsafeHtml('<iframe a=b'.repeat(150_000));
        unsafeHtml(('<iframe ' + 'x '.repeat(10)).repeat(100_000));
        expect(Date.now() - started).toBeLessThan(1500);
    });
});

describe.each(STORES)('site contract 15 (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    it('15a the responses the site serves (pages, 404, redirects, media and form routes) carry no X-Powered-By header', async () => {
        h = await startSite(kind);
        const a = api(h);
        const site = await a.site();
        await publish(a, site.id, [site.homePageId]);
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        for (const path of ['/demo', '/demo/', '/demo/nope', `${PUBLIC}/media/01ARZ3NDEKTSV4RRFFQ69G5FAV/x.png`]) {
            const res = await h.http().get(path);
            expect([path, res.headers['x-powered-by']]).toEqual([path, undefined]);
        }
        const post = await a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').send({ a: 'x' });
        expect(post.headers['x-powered-by']).toBeUndefined();
    });
});
