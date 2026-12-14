/**
 * The content plugin's articles, on the in-memory store and on SQLite (through the databases plugin): slugs (generation,
 * collision, redirect), statuses and scheduling, revisions and restore, categories, tags, taxonomies, filters, bulk, audit.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { slugify } from '../../plugins/content/index';
import { ADMIN, PUBLIC, STORES, startContent, type Harness } from './content/content-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});
async function start(kind: (typeof STORES)[number]) {
    const h = await startContent(kind);
    harnesses.push(h);
    const api = {
        post: (path: string, body?: object) => request(h.cli.app).post(`${ADMIN}${path}`).send(body),
        put: (path: string, body?: object) => request(h.cli.app).put(`${ADMIN}${path}`).send(body),
        get: (path: string) => request(h.cli.app).get(`${ADMIN}${path}`),
        del: (path: string) => request(h.cli.app).delete(`${ADMIN}${path}`),
    };
    return { h, api };
}

describe('slugify', () => {
    it('folds to ASCII, lowercases and joins with dashes', () => {
        expect(slugify('Țara Ärger: Straße & Ødegård!')).toBe('tara-arger-strasse-odegard');
        expect(slugify('  --Hello,   World--  ')).toBe('hello-world');
        expect(slugify('日本語')).toBe('');
        expect(slugify('a'.repeat(300)).length).toBe(200);
    });
});

describe.each(STORES)('articles on %s', (kind) => {
    it('creates an article with a generated slug, suffixing collisions with -2, -3', async () => {
        const { api } = await start(kind);
        const a = await api.post('/articles', { kind: 'article', title: 'Țara și Ärger', body: '# Hi' });
        expect(a.status).toBe(201);
        expect(a.body).toMatchObject({ slug: 'tara-si-arger', status: 'draft', revision: 1, kind: 'article', language: 'en', commentsMode: 'open', commentCount: 0, oldSlugs: [] });
        expect((await api.post('/articles', { kind: 'article', title: 'Țara și Ärger' })).body.slug).toBe('tara-si-arger-2');
        expect((await api.post('/articles', { kind: 'article', title: 'Țara și Ärger' })).body.slug).toBe('tara-si-arger-3');
    });

    it('refuses a taken explicit slug with 409 and bad input with 400 naming the field', async () => {
        const { api } = await start(kind);
        await api.post('/articles', { kind: 'article', title: 'One', slug: 'one' });
        expect((await api.post('/articles', { kind: 'article', title: 'Two', slug: 'one' })).status).toBe(409);
        const bad = await api.post('/articles', { kind: 'article', title: 'Two', slug: 'Not Valid' });
        expect([bad.status, bad.body.field]).toEqual([400, 'slug']);
        expect((await api.post('/articles', { kind: 'article' })).body.field).toBe('title');
        expect((await api.post('/articles', { kind: 'link', title: 'L' })).body.field).toBe('sourceUrl');
        expect((await api.post('/articles', { kind: 'article', title: 'S', status: 'scheduled' })).body.field).toBe('publishAt');
        expect((await api.post('/articles', { kind: 'article', title: 'C', categories: ['nope'] })).body.field).toBe('categories');
        expect((await api.post('/articles', 'not an object' as any)).status).toBe(400);
    });

    it('a slug change keeps the old slug: admin answers redirectedFrom, public answers 301', async () => {
        const { api, h } = await start(kind);
        const a = (await api.post('/articles', { kind: 'article', title: 'Old name', status: 'published' })).body;
        const updated = await api.put(`/articles/${a.id}`, { slug: 'new-name', revision: 1 });
        expect(updated.body).toMatchObject({ slug: 'new-name', oldSlugs: ['old-name'], revision: 2 });
        const viaOld = await api.get('/articles/old-name');
        expect(viaOld.body).toMatchObject({ id: a.id, slug: 'new-name', redirectedFrom: 'old-name' });
        expect((await api.get('/articles/new-name')).body.redirectedFrom).toBeUndefined();
        const pub = await request(h.cli.app).get(`${PUBLIC}/articles/old-name`).redirects(0);
        expect(pub.status).toBe(301);
        expect(pub.headers.location).toBe(`${PUBLIC}/articles/new-name`);
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/new-name`)).status).toBe(200);
        // an old slug cannot be taken by another article
        expect((await api.post('/articles', { kind: 'article', title: 'x', slug: 'old-name' })).status).toBe(409);
        // ... but the same article may take it back
        const back = await api.put(`/articles/${a.id}`, { slug: 'old-name' });
        expect(back.body).toMatchObject({ slug: 'old-name', oldSlugs: ['new-name'] });
    });

    it('published without a date gets PublishedAt now; scheduled articles are published by publishDue with PublishedAt = PublishAt', async () => {
        const { api, h } = await start(kind);
        const pub = (await api.post('/articles', { kind: 'article', title: 'Now', status: 'published' })).body;
        expect(pub.publishedAt).toBe(h.clock.now.toISOString());
        const at = new Date(h.clock.now.getTime() + 3_600_000).toISOString();
        const sched = (await api.post('/articles', { kind: 'article', title: 'Later', status: 'scheduled', publishAt: at })).body;
        expect([sched.status, sched.publishedAt]).toEqual(['scheduled', null]);
        // not public yet, nothing due
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/later`)).status).toBe(404);
        expect(await h.plugin.service.publishDue()).toBe(0);
        h.clock.now = new Date(h.clock.now.getTime() + 2 * 3_600_000);
        expect(await h.plugin.service.publishDue()).toBe(1);
        const after = (await api.get(`/articles/${sched.id}`)).body;
        expect([after.status, after.publishedAt, after.revision]).toEqual(['published', at, 2]);
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/later`)).status).toBe(200);
        expect(await h.plugin.service.publishDue()).toBe(0);
    });

    it('every update is a revision; a stale revision is 409; restore is itself a new revision', async () => {
        const { api } = await start(kind);
        const a = (await api.post('/articles', { kind: 'article', title: 'First', body: 'v1', tags: ['B', ' a ', 'b'] })).body;
        expect(a.tags).toEqual(['a', 'b']);
        const v2 = (await api.put(`/articles/${a.id}`, { title: 'Second', body: 'v2', revision: 1 })).body;
        expect([v2.revision, v2.slug]).toEqual([2, 'first']);
        expect((await api.put(`/articles/${a.id}`, { body: 'v3', revision: 1 })).status).toBe(409);
        const v3 = (await api.put(`/articles/${a.id}`, { body: 'v3', revision: 2 })).body;
        const list = (await api.get(`/articles/${a.id}/revisions`)).body.items;
        expect(list.map((r: any) => r.revision)).toEqual([3, 2, 1]);
        const rev1 = (await api.get(`/articles/${a.id}/revisions/1`)).body;
        expect(rev1.snapshot).toMatchObject({ title: 'First', body: 'v1', tags: ['a', 'b'] });
        expect((await api.get(`/articles/${a.id}/revisions/99`)).status).toBe(404);
        const restored = (await api.post(`/articles/${a.id}/revisions/1/restore`)).body;
        expect(restored).toMatchObject({ title: 'First', body: 'v1', revision: v3.revision + 1 });
        expect((await api.get(`/articles/${a.id}/revisions`)).body.items.map((r: any) => r.revision)).toEqual([4, 3, 2, 1]);
    });

    it('keeps only the last 50 revisions', async () => {
        const { api } = await start(kind);
        const a = (await api.post('/articles', { kind: 'article', title: 'Busy' })).body;
        for (let i = 0; i < 54; i++) await api.put(`/articles/${a.id}`, { body: `v${i}` });
        const revisions = (await api.get(`/articles/${a.id}/revisions?size=50`)).body.items.map((r: any) => r.revision);
        expect(revisions).toHaveLength(50);
        expect([revisions[0], revisions[49]]).toEqual([55, 6]);
    });

    it('categories form a tree with counts; tags and taxonomies are filterable; q searches title, excerpt and body', async () => {
        const { api } = await start(kind);
        const root = (await api.post('/categories', { name: 'Finance' })).body;
        const child = (await api.post('/categories', { name: 'Rates & FX', parentId: root.id })).body;
        expect(child).toMatchObject({ slug: 'rates-fx', parentId: root.id, articleCount: 0 });
        expect((await api.post('/categories', { name: 'x', parentId: 'nope' })).body.field).toBe('parentId');
        expect((await api.put(`/categories/${root.id}`, { parentId: child.id })).status).toBe(400); // a cycle
        const a = (await api.post('/articles', { kind: 'article', title: 'EUR outlook', excerpt: 'Euro rates', body: 'Deep dive on the ECB', categories: [child.slug], tags: ['ecb'], terms: { Countries: ['DE', 'FR'], currencies: ['EUR'] }, language: 'en', status: 'published' })).body;
        await api.post('/articles', { kind: 'article', title: 'Leu', body: 'RON news', terms: { currencies: ['RON'] }, language: 'ro' });
        expect(a.categories).toEqual([child.id]);
        expect(a.terms).toEqual({ countries: ['DE', 'FR'], currencies: ['EUR'] });
        const ids = async (q: string) => (await api.get(`/articles?${q}`)).body.items.map((i: any) => i.title);
        expect(await ids('category=rates-fx')).toEqual(['EUR outlook']);
        expect(await ids(`category=${child.id}`)).toEqual(['EUR outlook']);
        expect(await ids('tag=ECB')).toEqual(['EUR outlook']);
        expect(await ids('taxonomy.countries=de')).toEqual(['EUR outlook']);
        expect(await ids('taxonomy.currencies=RON')).toEqual(['Leu']);
        expect(await ids('language=ro')).toEqual(['Leu']);
        expect(await ids('status=published')).toEqual(['EUR outlook']);
        expect(await ids('kind=link')).toEqual([]);
        expect(await ids('q=DEEP DIVE')).toEqual(['EUR outlook']);
        expect(await ids('q=euro')).toEqual(['EUR outlook']);
        expect(await ids('q=100%25')).toEqual([]);
        expect((await api.get('/articles?status=nope')).status).toBe(400);
        expect((await api.get('/articles?sort=nope')).status).toBe(400);
        expect((await api.get('/categories')).body.items.find((c: any) => c.id === child.id).articleCount).toBe(1);
        const tax = (await api.get('/taxonomies')).body.items;
        expect(tax).toEqual([
            { key: 'countries', valueCount: 2, values: [{ value: 'DE', count: 1 }, { value: 'FR', count: 1 }] },
            { key: 'currencies', valueCount: 2, values: [{ value: 'EUR', count: 1 }, { value: 'RON', count: 1 }] },
        ]);
        // deleting a category unlinks it and moves its children up
        expect((await api.del(`/categories/${root.id}`)).status).toBe(204);
        expect((await api.get('/categories')).body.items[0]).toMatchObject({ id: child.id, parentId: null });
        expect((await api.del(`/categories/${root.id}`)).status).toBe(404);
    });

    it('pages and sorts the list; the total is of the whole filtered set', async () => {
        const { api } = await start(kind);
        for (const t of ['Charlie', 'alpha', 'Bravo']) await api.post('/articles', { kind: 'article', title: t });
        const page1 = (await api.get('/articles?sort=title&size=2&page=1')).body;
        expect([page1.items.map((i: any) => i.title), page1.total]).toEqual([['alpha', 'Bravo'], 3]);
        const page2 = (await api.get('/articles?sort=title&size=2&page=2')).body;
        expect(page2.items.map((i: any) => i.title)).toEqual(['Charlie']);
        expect((await api.get('/articles?page=0')).status).toBe(400);
    });

    it('bulk publish, hide, archive, draft and delete; delete removes the rows', async () => {
        const { api, h } = await start(kind);
        const a = (await api.post('/articles', { kind: 'article', title: 'A' })).body;
        const b = (await api.post('/articles', { kind: 'article', title: 'B' })).body;
        expect((await api.post('/articles/bulk', { ids: [a.id, b.id, 'missing'], action: 'publish' })).body).toEqual({ updated: 2 });
        expect((await api.get(`/articles/${a.id}`)).body.status).toBe('published');
        expect((await api.post('/articles/bulk', { ids: [a.id], action: 'publish' })).body).toEqual({ updated: 0 });
        await api.post('/articles/bulk', { ids: [a.id], action: 'hide' });
        expect((await api.get(`/articles/${a.id}`)).body.status).toBe('hidden');
        await api.post('/articles/bulk', { ids: [a.id], action: 'archive' });
        await api.post('/articles/bulk', { ids: [a.id], action: 'draft' });
        expect((await api.get(`/articles/${a.id}`)).body.status).toBe('draft');
        expect((await api.post('/articles/bulk', { ids: [], action: 'publish' })).status).toBe(400);
        expect((await api.post('/articles/bulk', { ids: [a.id], action: 'burn' })).body.field).toBe('action');
        expect((await api.post('/articles/bulk', { ids: [a.id, b.id], action: 'delete' })).body).toEqual({ updated: 2 });
        expect((await api.get(`/articles/${a.id}`)).status).toBe(404);
        expect((await api.get(`/articles/${a.id}/revisions`)).status).toBe(404);
        expect((await api.del(`/articles/${a.id}`)).status).toBe(404);
        expect(h.audit.filter((e) => e.event === 'content.article.delete')).toHaveLength(2);
    });

    it('audits create, update, publish, hide, restore, delete', async () => {
        const { api, h } = await start(kind);
        const a = (await api.post('/articles', { kind: 'article', title: 'Audited' })).body;
        await api.put(`/articles/${a.id}`, { body: 'x' });
        await api.put(`/articles/${a.id}`, { status: 'published' });
        await api.put(`/articles/${a.id}`, { status: 'hidden' });
        await api.post(`/articles/${a.id}/revisions/1/restore`);
        await api.del(`/articles/${a.id}`);
        expect(h.audit.map((e) => e.event)).toEqual([
            'content.article.create',
            'content.article.update',
            'content.article.publish',
            'content.article.hide',
            'content.article.restore',
            'content.article.delete',
        ]);
        expect(h.audit[0]).toMatchObject({ target: `content:article/${a.id}`, username: 'system' });
    });

    it('a link needs an http(s) sourceUrl, is unique by it and has no body', async () => {
        const { api } = await start(kind);
        const l = await api.post('/articles', { kind: 'link', title: 'External', sourceUrl: 'https://example.org/x', body: 'ignored' });
        expect(l.body).toMatchObject({ kind: 'link', sourceUrl: 'https://example.org/x', body: null });
        expect((await api.post('/articles', { kind: 'link', title: 'Dup', sourceUrl: 'https://example.org/x' })).status).toBe(409);
        expect((await api.post('/articles', { kind: 'link', title: 'Bad', sourceUrl: 'ftp://example.org/x' })).body.field).toBe('sourceUrl');
    });

    it('settings: defaults, partial update with validation, audited', async () => {
        const { api, h } = await start(kind);
        expect((await api.get('/settings')).body).toEqual({ allowGuests: false, autoApproveUsers: false, wordFilter: [], maxLinks: 2, guestRateLimitPerHour: 5, editWindowMinutes: 15, reportThreshold: 3, defaultCommentsMode: 'open' });
        const put = await api.put('/settings', { allowGuests: true, wordFilter: ['Viagra', ' casino '], defaultCommentsMode: 'closed' });
        expect(put.body).toMatchObject({ allowGuests: true, wordFilter: ['Viagra', 'casino'], defaultCommentsMode: 'closed', maxLinks: 2 });
        expect((await api.get('/settings')).body.allowGuests).toBe(true);
        expect((await api.put('/settings', { maxLinks: -1 })).body.field).toBe('maxLinks');
        expect((await api.put('/settings', { defaultCommentsMode: 'x' })).status).toBe(400);
        expect((await api.post('/articles', { kind: 'article', title: 'Closed by default' })).body.commentsMode).toBe('closed');
        expect(h.audit.some((e) => e.event === 'content.settings.update')).toBe(true);
    });

    it('stats count articles per status, pending comments, sources and the last import', async () => {
        const { api } = await start(kind);
        await api.post('/articles', { kind: 'article', title: 'D' });
        await api.post('/articles', { kind: 'article', title: 'P', status: 'published' });
        expect((await api.get('/stats')).body).toEqual({ articles: { draft: 1, scheduled: 0, published: 1, hidden: 0, archived: 0 }, pendingComments: 0, sources: 0, lastImport: null });
    });
});
