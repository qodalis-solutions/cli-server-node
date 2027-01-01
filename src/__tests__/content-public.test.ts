/**
 * The public read API on both stores: only published articles with PublishedAt <= now, filters and paging, the shapes
 * (no internals), ETag / If-None-Match 304 and Cache-Control, the RSS and Atom feeds, the sitemap.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { parseXml } from '../../plugins/content/index';
import { ADMIN, PUBLIC, STORES, startContent, type Harness } from './content/content-test-helpers';

// These tests send domain Host headers to servers without sign-in: they accept every host name (the host rule has its own tests in allowed-hosts.test.ts)
process.env.QD_ALLOWED_HOSTS = '*';


const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(kind: (typeof STORES)[number], base = 'https://example.com/blog') {
    const h = await startContent(kind, { configure: (b) => b.publicBaseUrl(base).publicApiBaseUrl('https://api.example.com').feed('Example blog', 'Notes & news').cacheSeconds(90) });
    harnesses.push(h);
    const admin = (method: 'post' | 'put', path: string, body?: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
    const pub = (path: string) => request(h.cli.app).get(`${PUBLIC}${path}`);
    return { h, admin, pub };
}

describe.each(STORES)('public API on %s', (kind) => {
    async function seed(h: Harness, admin: ReturnType<typeof start> extends Promise<infer R> ? (R extends { admin: infer A } ? A : never) : never) {
        const cat = (await admin('post', '/categories', { name: 'Rates' })).body;
        const mk = async (body: object) => (await admin('post', '/articles', { kind: 'article', status: 'published', ...body })).body;
        const a = await mk({ title: 'First post', excerpt: 'About <rates> & more', body: '# First', authors: ['Ann'], tags: ['ecb'], categories: [cat.id], terms: { countries: ['DE'] }, language: 'en', metaTitle: 'SEO first', canonicalUrl: 'https://example.com/blog/first-post', ogImageUrl: 'https://example.com/og.png' });
        h.clock.now = new Date(h.clock.now.getTime() + 60_000);
        const b = await mk({ title: 'Al doilea', language: 'ro', terms: { countries: ['MD'] }, body: 'Salut' });
        h.clock.now = new Date(h.clock.now.getTime() + 60_000);
        const c = await mk({ kind: 'link', title: 'A link', sourceUrl: 'https://news.example/x', excerpt: 'External' });
        await admin('post', '/articles', { kind: 'article', title: 'Hidden one', status: 'hidden' });
        await admin('post', '/articles', { kind: 'article', title: 'Draft one' });
        await admin('post', '/articles', { kind: 'article', title: 'Later one', status: 'scheduled', publishAt: new Date(h.clock.now.getTime() + 86_400_000).toISOString() });
        return { cat, a, b, c };
    }

    it('lists only published articles, newest first, without internals; filters and pages', async () => {
        const { h, admin, pub } = await start(kind);
        const { cat, a, b, c } = await seed(h, admin);
        const all = (await pub('/articles')).body;
        expect(all.total).toBe(3);
        expect(all.items.map((i: any) => i.title)).toEqual(['A link', 'Al doilea', 'First post']);
        expect(Object.keys(all.items[2]).sort()).toEqual(['authors', 'categories', 'commentCount', 'coverUrl', 'excerpt', 'id', 'kind', 'language', 'publishedAt', 'slug', 'source', 'sourceUrl', 'tags', 'terms', 'title']);
        expect(all.items[2]).toMatchObject({ authors: ['Ann'], categories: [cat.id], tags: ['ecb'], terms: { countries: ['DE'] }, slug: 'first-post' });
        const ids = async (q: string) => (await pub(`/articles?${q}`)).body.items.map((i: any) => i.title);
        expect(await ids(`category=${cat.id}`)).toEqual(['First post']);
        expect(await ids('category=rates')).toEqual(['First post']);
        expect(await ids('tag=ecb')).toEqual(['First post']);
        expect(await ids('taxonomy.countries=md')).toEqual(['Al doilea']);
        expect(await ids('language=ro')).toEqual(['Al doilea']);
        expect(await ids('kind=link')).toEqual(['A link']);
        expect(await ids('q=salut')).toEqual(['Al doilea']);
        expect(await ids('q=rates')).toEqual(['First post']);
        expect(await ids(`from=${encodeURIComponent(b.publishedAt)}`)).toEqual(['A link', 'Al doilea']);
        expect(await ids(`to=${encodeURIComponent(b.publishedAt)}`)).toEqual(['First post']);
        expect(await ids(`from=${encodeURIComponent(a.publishedAt)}&to=${encodeURIComponent(c.publishedAt)}`)).toEqual(['Al doilea', 'First post']);
        expect(await ids('size=2&page=2')).toEqual(['First post']);
        expect((await pub('/articles?size=101')).status).toBe(400); // over the limit is refused, not clamped
        expect((await pub('/articles?size=100')).status).toBe(200);
        expect((await pub('/articles?from=yesterday')).status).toBe(400);
        // the admin-only filters do nothing here
        expect(await ids('status=draft&source=x')).toHaveLength(3);
    });

    it('one article: body, SEO fields; drafts, hidden and future ones are 404; the shape has no internals', async () => {
        const { h, admin, pub } = await start(kind);
        await seed(h, admin);
        const one = (await pub('/articles/first-post')).body;
        expect(one).toMatchObject({ title: 'First post', body: '# First', metaTitle: 'SEO first', metaDescription: null, canonicalUrl: 'https://example.com/blog/first-post', ogImageUrl: 'https://example.com/og.png', commentsMode: 'open' });
        for (const internal of ['status', 'publishAt', 'sourceId', 'updatedAt', 'revision', 'createdBy', 'updatedBy', 'oldSlugs']) expect(one[internal], internal).toBeUndefined();
        for (const slug of ['draft-one', 'hidden-one', 'later-one', 'missing']) expect([slug, (await pub(`/articles/${slug}`)).status]).toEqual([slug, 404]);
        // the scheduled one appears once its time has come and the job ran
        h.clock.now = new Date(h.clock.now.getTime() + 2 * 86_400_000);
        await h.plugin.service.publishDue();
        expect((await pub('/articles/later-one')).status).toBe(200);
        // an article dated in the future is not public even when published
        const future = (await admin('post', '/articles', { kind: 'article', title: 'Future', status: 'published' })).body;
        await h.plugin.store.saveArticle({ ...(await h.plugin.store.getArticle(future.id))!, publishedAt: new Date(h.clock.now.getTime() + 3_600_000).toISOString() }, { create: false, keepRevisions: 50 });
        expect((await pub('/articles/future')).status).toBe(404);
        expect((await pub('/articles')).body.items.map((i: any) => i.title)).not.toContain('Future');
    });

    it('answers ETag and Cache-Control, and 304 for If-None-Match; the tag changes with the content', async () => {
        const { h, admin, pub } = await start(kind);
        await seed(h, admin);
        for (const path of ['/articles', '/articles/first-post', '/feed.xml', '/atom.xml', '/sitemap.xml']) {
            const first = await pub(path);
            expect([path, first.status]).toEqual([path, 200]);
            expect(first.headers['cache-control']).toBe('public, max-age=90');
            expect(first.headers.etag).toMatch(/^"[\w-]+"$/);
            const again = await request(h.cli.app).get(`${PUBLIC}${path}`).set('If-None-Match', first.headers.etag);
            expect([path, again.status, again.text]).toEqual([path, 304, '']);
            expect((await request(h.cli.app).get(`${PUBLIC}${path}`).set('If-None-Match', '"other"')).status).toBe(200);
            expect((await request(h.cli.app).get(`${PUBLIC}${path}`).set('If-None-Match', `"x", ${first.headers.etag}`)).status).toBe(304);
        }
        const before = (await pub('/articles')).headers.etag;
        await admin('post', '/articles', { kind: 'article', title: 'Brand new', status: 'published' });
        expect((await pub('/articles')).headers.etag).not.toBe(before);
    });

    it('serves the RSS 2.0 feed: newest 50, escaped, absolute links from the public base URL, filters', async () => {
        const { h, admin, pub } = await start(kind);
        await seed(h, admin);
        const res = await pub('/feed.xml');
        expect(res.headers['content-type']).toMatch(/^application\/rss\+xml/);
        const root = parseXml(res.text);
        expect(root.name).toBe('rss');
        const channel = root.children[0];
        const text = (n: any, name: string) => n.children.find((c: any) => c.name === name)?.text;
        expect([text(channel, 'title'), text(channel, 'link'), text(channel, 'description')]).toEqual(['Example blog', 'https://example.com/blog', 'Notes & news']);
        // the feed's own address is the API's, the channel link the site's
        expect(channel.children.find((c: any) => c.name === 'link' && c.attrs.rel === 'self').attrs).toMatchObject({ rel: 'self', href: 'https://api.example.com/api/qd/content/public/feed.xml' });
        const items = channel.children.filter((c: any) => c.name === 'item');
        expect(items.map((i: any) => text(i, 'title'))).toEqual(['A link', 'Al doilea', 'First post']);
        expect(items.map((i: any) => text(i, 'link'))).toEqual(['https://example.com/blog/a-link', 'https://example.com/blog/al-doilea', 'https://example.com/blog/first-post']);
        expect(text(items[2], 'description')).toBe('About <rates> & more');
        expect(res.text).toContain('About &lt;rates&gt; &amp; more');
        expect(text(items[2], 'pubDate')).toMatch(/^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/);
        expect(items[2].children.filter((c: any) => c.name === 'category').map((c: any) => c.text)).toEqual(['Rates', 'ecb']);
        const ro = parseXml((await pub('/feed.xml?language=ro')).text).children[0].children.filter((c: any) => c.name === 'item');
        expect(ro.map((i: any) => text(i, 'title'))).toEqual(['Al doilea']);
        const cat = parseXml((await pub('/feed.xml?category=rates')).text).children[0].children.filter((c: any) => c.name === 'item');
        expect(cat.map((i: any) => text(i, 'title'))).toEqual(['First post']);
    });

    it('limits a feed to the newest 50', async () => {
        const { h, admin, pub } = await start(kind);
        for (let i = 0; i < 55; i++) {
            h.clock.now = new Date(h.clock.now.getTime() + 1000);
            await admin('post', '/articles', { kind: 'article', title: `Post ${i}`, status: 'published' });
        }
        const items = parseXml((await pub('/feed.xml')).text).children[0].children.filter((c: any) => c.name === 'item');
        expect(items).toHaveLength(50);
        expect(items[0].children.find((c: any) => c.name === 'title').text).toBe('Post 54');
    }, 30_000);

    it('serves the Atom 1.0 feed and the sitemap', async () => {
        const { h, admin, pub } = await start(kind);
        const { b } = await seed(h, admin);
        const atom = await pub('/atom.xml');
        expect(atom.headers['content-type']).toMatch(/^application\/atom\+xml/);
        const feed = parseXml(atom.text);
        expect(feed.name).toBe('feed');
        const entries = feed.children.filter((c: any) => c.name === 'entry');
        expect(entries.map((e: any) => e.children.find((c: any) => c.name === 'title').text)).toEqual(['A link', 'Al doilea', 'First post']);
        expect(entries[1].children.find((c: any) => c.name === 'link').attrs.href).toBe('https://example.com/blog/al-doilea');
        const links = feed.children.filter((c: any) => c.name === 'link').map((l: any) => [l.attrs.rel ?? 'alternate', l.attrs.href]);
        expect(links).toEqual([['alternate', 'https://example.com/blog'], ['self', 'https://api.example.com/api/qd/content/public/atom.xml']]);
        expect(feed.children.find((c: any) => c.name === 'id').text).toBe('https://example.com/blog');
        expect(entries[1].children.find((c: any) => c.name === 'published').text).toBe(b.publishedAt);
        const sitemap = await pub('/sitemap.xml');
        expect(sitemap.headers['content-type']).toMatch(/^application\/xml/);
        const urlset = parseXml(sitemap.text);
        expect(urlset.name).toBe('urlset');
        expect(sitemap.text).toContain('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"');
        const urls = urlset.children.map((u: any) => [u.children.find((c: any) => c.name === 'loc').text, u.children.find((c: any) => c.name === 'lastmod').text.slice(0, 4)]);
        // lastmod is the day the entries were written: this run's year
        const year = String(new Date().getUTCFullYear());
        expect(urls).toEqual([['https://example.com/blog/a-link', year], ['https://example.com/blog/al-doilea', year], ['https://example.com/blog/first-post', year]]);
    });

    it('feeds: no description or summary elements for empty text, the channel description defaults to the title, invalid XML characters are dropped, self comes from the request without publicApiBaseUrl', async () => {
        const h = await startContent(kind, { configure: (b) => b.publicBaseUrl('https://example.com/blog').feed('Only title') });
        harnesses.push(h);
        await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 'Bell\u0007 and \u0000null', status: 'published' });
        const rss = (await request(h.cli.app).get(`${PUBLIC}/feed.xml`).set('Host', 'api.test')).text;
        const root = parseXml(rss);
        const channel = root.children[0];
        const text = (n: any, name: string) => n.children.find((c: any) => c.name === name)?.text;
        expect(text(channel, 'description')).toBe('Only title');
        const item = channel.children.find((c: any) => c.name === 'item');
        expect(text(item, 'title')).toBe('Bell and null');
        expect(item.children.some((c: any) => c.name === 'description')).toBe(false);
        expect(channel.children.find((c: any) => c.name === 'link' && c.attrs.rel === 'self').attrs.href).toBe('http://api.test/api/qd/content/public/feed.xml');
        const atom = (await request(h.cli.app).get(`${PUBLIC}/atom.xml`).set('Host', 'api.test')).text;
        const feed = parseXml(atom);
        expect(feed.children.some((c: any) => c.name === 'subtitle')).toBe(false);
        expect(feed.children.find((c: any) => c.name === 'entry').children.some((c: any) => c.name === 'summary')).toBe(false);
        expect(rss).not.toMatch(/[\u0000-\u0008]/);
        // a NUL is dropped on the way in (PostgreSQL cannot store it)
        expect((await request(h.cli.app).get(`${PUBLIC}/articles`)).body.items[0].title).toBe('Bell\u0007 and null');
    });

    it('without a public base URL the links use the request origin', async () => {
        const h = await startContent(kind, { configure: (b) => b.feed('T') });
        harnesses.push(h);
        await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 'Local', status: 'published' });
        const res = await request(h.cli.app).get(`${PUBLIC}/sitemap.xml`).set('Host', 'blog.test');
        expect(res.text).toContain('<loc>http://blog.test/local</loc>');
    });
});
