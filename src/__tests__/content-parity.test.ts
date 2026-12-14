/** Rules shared with the .NET server (the content spec's parity rules): comment totals, cache headers, limits, atomic counts, races, the importer's network rules. */
import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { decodeXml, isPublicAddress, parseFeed, safeFetch } from '../../plugins/content/index';
import { isDeadlock, isUniqueViolation } from '../../plugins/content/db-errors';
import { ADMIN, PUBLIC, STORES, startContent, type Harness } from './content/content-test-helpers';
import { protect } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    while (disposables.length) await disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe.each(STORES)('parity rules (%s)', (kind) => {
    async function protectedServer(configure?: Parameters<typeof startContent>[1]) {
        const h = await startContent(kind, configure);
        harnesses.push(h);
        const { plugin, tokens } = await protect(h.cli, {
            mod: ['comments:moderate', 'content:read', 'content:write', 'content:publish', 'content:admin', 'content:sources'],
            alice: [],
            bob: [],
            carol: [],
        });
        disposables.push(() => plugin.dispose());
        const admin = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
            const r = request(h.cli.app)[method](`${ADMIN}${path}`).set('Authorization', `Bearer ${tokens.mod}`);
            return body ? r.send(body) : r;
        };
        const article = (await admin('post', '/articles', { kind: 'article', title: 'Parity', status: 'published' })).body;
        return { h, tokens, admin, article };
    }

    it("the comment list total includes the caller's own pending comments when they are listed", async () => {
        const { h, tokens, admin, article } = await protectedServer();
        await admin('put', '/settings', { allowGuests: false });
        const url = `${PUBLIC}/articles/${article.slug}/comments`;
        await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'pending one' });
        await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'pending two' });
        const own = (await request(h.cli.app).get(url).set('Authorization', `Bearer ${tokens.alice}`)).body;
        expect([own.items.length, own.total]).toEqual([2, 2]);
        const other = (await request(h.cli.app).get(url).set('Authorization', `Bearer ${tokens.bob}`)).body;
        expect([other.items.length, other.total]).toEqual([0, 0]);
    });

    it('public POST, PATCH and DELETE answer Cache-Control: no-store (also errors); a 301 carries the article cache header; reads are public', async () => {
        const { h, tokens, admin, article } = await protectedServer();
        await admin('put', '/settings', { autoApproveUsers: true });
        const url = `${PUBLIC}/articles/${article.slug}/comments`;
        const posted = await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'hello' });
        expect([posted.status, posted.headers['cache-control']]).toEqual([201, 'no-store']);
        expect((await request(h.cli.app).post(url).send({})).headers['cache-control']).toBe('no-store');
        const patched = await request(h.cli.app).patch(`${PUBLIC}/comments/${posted.body.id}`).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'edited' });
        expect([patched.status, patched.headers['cache-control']]).toEqual([200, 'no-store']);
        expect((await request(h.cli.app).post(`${PUBLIC}/comments/${posted.body.id}/report`).send({ reason: 'x' })).headers['cache-control']).toBe('no-store');
        const deleted = await request(h.cli.app).delete(`${PUBLIC}/comments/${posted.body.id}`).set('Authorization', `Bearer ${tokens.alice}`);
        expect([deleted.status, deleted.headers['cache-control']]).toEqual([204, 'no-store']);
        // an old slug: 301 with the cache header of the article
        await admin('put', `/articles/${article.id}`, { slug: 'parity-renamed' });
        const moved = await request(h.cli.app).get(`${PUBLIC}/articles/${article.slug}`).redirects(0);
        expect([moved.status, moved.headers['cache-control'], moved.headers.location]).toEqual([301, 'public, max-age=60', `${PUBLIC}/articles/parity-renamed`]);
        expect((await request(h.cli.app).get(`${PUBLIC}/articles/parity-renamed`)).headers['cache-control']).toBe('public, max-age=60');
    });

    it("an author's edit of an approved comment re-runs the filters (pending, recount, notification); reporting needs a public article", async () => {
        const { h, tokens, admin, article } = await protectedServer();
        await admin('put', '/settings', { autoApproveUsers: true, wordFilter: ['casino'] });
        const url = `${PUBLIC}/articles/${article.slug}/comments`;
        const c = (await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'fine' })).body;
        expect((await admin('get', `/articles/${article.id}`)).body.commentCount).toBe(1);
        const edited = await request(h.cli.app).patch(`${PUBLIC}/comments/${c.id}`).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'visit my casino' });
        expect(edited.status).toBe(200);
        const row = (await admin('get', '/comments')).body.items.find((x: any) => x.id === c.id);
        expect(row.status).toBe('pending');
        expect((await admin('get', `/articles/${article.id}`)).body.commentCount).toBe(0);
        // a comment reported on an article that is no longer public is a 404
        const d = (await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'clean' })).body;
        await admin('put', `/articles/${article.id}`, { status: 'draft' });
        expect((await request(h.cli.app).post(`${PUBLIC}/comments/${d.id}/report`).send({ reason: 'x' })).status).toBe(404);
    });

    it('limits: excerpt up to 2000, summaryLength 20..2000; tags are lowercased, term values keep the first spelling, both filters ignore case', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const api = (method: 'post' | 'put' | 'get', path: string, body?: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
        expect((await api('post', '/articles', { kind: 'article', title: 'E', excerpt: 'e'.repeat(2001) })).body.field).toBe('excerpt');
        expect((await api('post', '/articles', { kind: 'article', title: 'E', excerpt: 'e'.repeat(2000) })).status).toBe(201);
        expect((await api('post', '/sources', { name: 's', feedUrl: 'https://f.example/1', summaryLength: 2001 })).body.field).toBe('summaryLength');
        expect((await api('post', '/sources', { name: 's', feedUrl: 'https://f.example/1', summaryLength: 19 })).body.field).toBe('summaryLength');
        expect((await api('post', '/sources', { name: 's', feedUrl: 'https://f.example/1', summaryLength: 2000 })).status).toBe(201);
        const a = (await api('post', '/articles', { kind: 'article', title: 'Cased', status: 'published', tags: ['ECB', 'Rates'], terms: { Countries: ['Deutschland', 'deutschland', 'FR'] } })).body;
        expect([a.tags, a.terms]).toEqual([['ecb', 'rates'], { countries: ['Deutschland', 'FR'] }]);
        for (const q of ['tag=ECB', 'tag=ecb', 'taxonomy.countries=DEUTSCHLAND', 'taxonomy.COUNTRIES=fr']) {
            expect([q, (await api('get', `/articles?${q}`)).body.total]).toEqual([q, 1]);
        }
        expect((await request(h.cli.app).get(`${PUBLIC}/articles?tag=Rates`)).body.total).toBe(1);
    });

    it('atomic counts: many reporters at once give one count each and one move to moderation; a report never overrides a moderator; the comment count follows', async () => {
        const { h, tokens, admin, article } = await protectedServer();
        await admin('put', '/settings', { autoApproveUsers: true, reportThreshold: 3, guestRateLimitPerHour: 1000 });
        const url = `${PUBLIC}/articles/${article.slug}/comments`;
        const c = (await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'reported' })).body;
        const reports = await Promise.all(
            [tokens.alice, tokens.bob, tokens.carol, tokens.mod, tokens.root].map((t) => request(h.cli.app).post(`${PUBLIC}/comments/${c.id}/report`).set('Authorization', `Bearer ${t}`).send({ reason: 'bad' })),
        );
        // once it is back in moderation a report is a 404 (only an approved comment can be reported)
        expect(reports.map((r) => r.status).filter((s) => s !== 204 && s !== 404)).toEqual([]);
        const row = (await admin('get', '/comments')).body.items.find((x: any) => x.id === c.id);
        expect(row.status).toBe('pending');
        expect(row.reportCount).toBeGreaterThanOrEqual(3);
        expect(row.reportCount).toBe(reports.filter((r) => r.status === 204).length);
        expect(h.audit.filter((e) => e.event === 'content.comment.reported')).toHaveLength(1);
        expect((await admin('get', `/articles/${article.id}`)).body.commentCount).toBe(0);
        // the same reporter at the same moment: one report, every call 204
        const d = (await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.bob}`).send({ body: 'twice' })).body;
        const same = await Promise.all(Array.from({ length: 5 }, () => request(h.cli.app).post(`${PUBLIC}/comments/${d.id}/report`).set('Authorization', `Bearer ${tokens.carol}`).send({ reason: 'bad' })));
        expect(same.map((r) => r.status)).toEqual([204, 204, 204, 204, 204]);
        expect((await admin('get', '/comments')).body.items.find((x: any) => x.id === d.id).reportCount).toBe(1);
        // a conditional move: only a comment that is still approved goes to pending
        const e = (await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'spammy' })).body;
        await admin('post', '/comments/bulk', { ids: [e.id], action: 'spam' });
        expect(await h.plugin.store.setCommentStatus([e.id], 'pending', 'approved')).toEqual([]);
        expect((await h.plugin.store.getComment(e.id))!.status).toBe('spam');
        // two moderators at once: the count is the approved comments, whatever the order
        const more = await Promise.all([1, 2, 3, 4].map((n) => request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: `m${n}` })));
        await Promise.all(more.map((m) => admin('post', '/comments/bulk', { ids: [m.body.id], action: 'approve' })));
        await Promise.all(more.slice(0, 2).map((m) => admin('post', '/comments/bulk', { ids: [m.body.id], action: 'spam' })));
        const approved = (await admin('get', '/comments?status=approved')).body.items.length;
        expect((await admin('get', `/articles/${article.id}`)).body.commentCount).toBe(approved);
        expect(approved).toBe(3); // the second comment of bob and two of the four
    });

    it('two writers at once: a unique key or primary key that loses is a 409, never a 500', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const make = () => request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'link', title: 'Same', slug: 'same-slug', sourceUrl: 'https://example.org/same' });
        const results = await Promise.all(Array.from({ length: 6 }, make));
        const statuses = results.map((r) => r.status).sort();
        expect(statuses.filter((s) => s === 201)).toHaveLength(1);
        expect(statuses.filter((s) => s !== 201 && s !== 409)).toEqual([]);
        const cats = await Promise.all(Array.from({ length: 6 }, () => request(h.cli.app).post(`${ADMIN}/categories`).send({ name: 'Cat', slug: 'cat' })));
        expect(cats.map((r) => r.status).filter((s) => s !== 201 && s !== 409)).toEqual([]);
        expect(cats.filter((r) => r.status === 201)).toHaveLength(1);
        const sources = await Promise.all(Array.from({ length: 4 }, () => request(h.cli.app).post(`${ADMIN}/sources`).send({ id: 'dup', name: 'Dup', feedUrl: 'https://f.example/dup.xml' })));
        expect(sources.map((r) => r.status).filter((s) => s !== 201 && s !== 409)).toEqual([]);
        expect(sources.filter((r) => r.status === 201)).toHaveLength(1);
    });
});

describe.each(STORES)('API limits (%s)', (kind) => {
    it('title is at most 500, every URL field at most 700, validated on the API with the field named', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const post = (body: object) => request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 't', ...body });
        const url = (n: number) => `https://example.org/${'u'.repeat(n - 20)}`;
        expect((await post({ title: 't'.repeat(501) })).body.field).toBe('title');
        expect((await post({ title: 't'.repeat(500) })).status).toBe(201);
        for (const field of ['coverUrl', 'sourceUrl', 'canonicalUrl', 'ogImageUrl']) {
            expect([field, (await post({ kind: 'link', [field]: url(701), sourceUrl: field === 'sourceUrl' ? url(701) : url(100) })).body.field]).toEqual([field, field]);
        }
        expect((await post({ coverUrl: url(700), canonicalUrl: url(700), ogImageUrl: url(700) })).status).toBe(201);
        expect((await post({ kind: 'link', sourceUrl: url(700) })).status).toBe(201);
        // an update is validated the same way
        const id = (await post({})).body.id;
        expect((await request(h.cli.app).put(`${ADMIN}/articles/${id}`).send({ coverUrl: url(701) })).body.field).toBe('coverUrl');
        expect((await request(h.cli.app).put(`${ADMIN}/articles/${id}`).send({ title: 't'.repeat(501) })).body.field).toBe('title');
    });
});

describe.each(STORES)('parity with the Python server (%s)', (kind) => {
    it('feeds carry the category names as <category> besides the tags', async () => {
        const h = await startContent(kind, { configure: (b) => b.publicBaseUrl('https://example.com/blog').feed('T', 'D') });
        harnesses.push(h);
        const cat = (await request(h.cli.app).post(`${ADMIN}/categories`).send({ name: 'Central banks' })).body;
        await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 'A', status: 'published', categories: [cat.id], tags: ['ECB'] });
        const rss = (await request(h.cli.app).get(`${PUBLIC}/feed.xml`)).text;
        expect(rss).toContain('<category>Central banks</category><category>ecb</category>');
        const atom = (await request(h.cli.app).get(`${PUBLIC}/atom.xml`)).text;
        expect(atom).toContain('<category term="Central banks"/><category term="ecb"/>');
    });
});

describe.each(STORES)('page size (%s)', (kind) => {
    it('size outside 1..100 is a 400 on admin and public lists, comments included; page is not capped', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        for (const base of [`${ADMIN}/articles`, `${PUBLIC}/articles`, `${ADMIN}/comments`]) {
            for (const size of ['101', '200', '0', 'x']) expect([base, size, (await request(h.cli.app).get(`${base}?size=${size}`)).status]).toEqual([base, size, 400]);
            expect((await request(h.cli.app).get(`${base}?size=100`)).status).toBe(200);
        }
    });
});

describe.each(STORES)('default list order (%s)', (kind) => {
    it('the admin article list is newest-updated first; the public one newest-published first', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const make = async (title: string) => {
            h.clock.now = new Date(h.clock.now.getTime() + 1000);
            return (await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title, status: 'published' })).body;
        };
        const a = await make('A');
        await make('B');
        await make('C');
        h.clock.now = new Date(h.clock.now.getTime() + 1000);
        await request(h.cli.app).put(`${ADMIN}/articles/${a.id}`).send({ body: 'edited' });
        const titles = async (base: string) => (await request(h.cli.app).get(`${base}/articles`)).body.items.map((x: any) => x.title);
        expect(await titles(ADMIN)).toEqual(['A', 'C', 'B']);
        expect(await titles(PUBLIC)).toEqual(['C', 'B', 'A']);
    });
});

describe.each(STORES)('taxonomy keys (%s)', (kind) => {
    it('a taxonomy name is [A-Za-z0-9_-]{1,50}: 50 characters pass, 51 and other characters are a 400', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const post = (terms: object) => request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 'T', terms });
        expect((await post({ ['k'.repeat(50)]: ['v'] })).status).toBe(201);
        const long = await post({ ['k'.repeat(51)]: ['v'] });
        expect([long.status, long.body.field]).toEqual([400, 'terms']);
        expect((await post({ '_-x': ['v'], A1: ['v'] })).status).toBe(201);
        for (const bad of ['a b', 'a.b', 'é', '']) expect([bad, (await post({ [bad]: ['v'] })).status]).toEqual([bad, 400]);
    });
});

describe('database errors', () => {
    it('recognises deadlocks and serialization failures of every dialect', () => {
        expect([{ code: '40P01' }, { code: '40001' }, { code: 'ER_LOCK_DEADLOCK' }, { errno: 1213 }, { number: 1205 }, { originalError: { number: 1205 } }].every(isDeadlock)).toBe(true);
        expect([{ code: '23505' }, new Error('x'), null].some(isDeadlock)).toBe(false);
    });

    it('recognises the unique and primary key errors of every dialect', () => {
        expect(isUniqueViolation({ code: '23505' })).toBe(true);
        expect(isUniqueViolation({ code: 'ER_DUP_ENTRY', errno: 1062 })).toBe(true);
        expect(isUniqueViolation({ number: 2627 })).toBe(true);
        expect(isUniqueViolation({ originalError: { number: 2601 } })).toBe(true);
        expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed: x.y' })).toBe(true);
        expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY', message: 'PRIMARY KEY' })).toBe(true);
        expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_NOTNULL', message: 'NOT NULL constraint failed' })).toBe(false);
        expect(isUniqueViolation({ code: '23503' })).toBe(false);
        expect(isUniqueViolation(new Error('boom'))).toBe(false);
        expect(isUniqueViolation(null)).toBe(false);
    });
});

describe('feed download rules', () => {
    it('judges IPv6 forms that carry an IPv4 address by that address; refuses 100::/64 and 2001:db8::/32', () => {
        const blocked = [
            // NAT64 64:ff9b::/96 and local-use 64:ff9b:1::/48 (RFC 6052 positions)
            '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', '64:ff9b::a9fe:a9fe', '64:ff9b:1:0:0:a00:0:0', '64:ff9b:1::7f:0:0',
            // 6to4
            '2002:7f00:1::', '2002:a00:1::1', '2002:c0a8:101::1',
            // IPv4-compatible, mapped, translated
            '::10.1.2.3', '::127.0.0.1', '::ffff:192.168.0.1', '::ffff:0:10.0.0.1', '::ffff:0:7f00:1',
            // Teredo with a private server or an inverted private client
            '2001:0:a00:1::1', '2001:0:808:808::f5ff:f5ff', '2001:0:4136:e378:8000:63bf:3fff:fdd2',
            // discard-only and documentation
            '100::1', '100::ffff:1', '2001:db8::1', '2001:db8:ffff::1',
        ];
        for (const ip of blocked) expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
        const allowed = ['64:ff9b::808:808', '2002:808:808::1', '::ffff:8.8.8.8', '::8.8.8.8', '::ffff:0:8.8.8.8', '2001:0:808:808::f7f7:f7f7', '2606:4700:4700::1111', '100:0:0:1::1', '2001:4860::1'];
        for (const ip of allowed) expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
    });

    const servers: http.Server[] = [];
    afterEach(async () => {
        await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r(undefined)); })));
    });
    const listen = (handler: http.RequestListener) =>
        new Promise<number>((resolve) => {
            const server = http.createServer(handler);
            servers.push(server);
            server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
        });

    it('decodes by the XML declaration or the byte order mark; unknown labels fall back to UTF-8', () => {
        const rss = (decl: string, body: string) => `${decl}<rss><channel><item><title>${body}</title><link>https://e.x/1</link></item></channel></rss>`;
        const latin1 = Buffer.from(rss('<?xml version="1.0" encoding="ISO-8859-1"?>', 'Café Ünïcode'), 'latin1');
        expect(parseFeed(decodeXml(latin1))[0].title).toBe('Café Ünïcode');
        const utf8 = Buffer.from(rss('<?xml version="1.0" encoding="UTF-8"?>', 'Café 日本'), 'utf8');
        expect(parseFeed(decodeXml(utf8))[0].title).toBe('Café 日本');
        const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(rss('', 'Bom ü'), 'utf8')]);
        expect(parseFeed(decodeXml(bom))[0].title).toBe('Bom ü');
        const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(rss('', 'Wide ü'), 'utf16le')]);
        expect(parseFeed(decodeXml(utf16))[0].title).toBe('Wide ü');
        const [before, after] = rss('<?xml version="1.0" encoding="windows-1251"?>', '@').split('@');
        const win = Buffer.concat([Buffer.from(before, 'latin1'), Buffer.from([0xcf]), Buffer.from(after, 'latin1')]); // П in windows-1251
        expect(parseFeed(decodeXml(win))[0].title).toBe('П');
        expect(parseFeed(decodeXml(Buffer.from(rss('<?xml version="1.0" encoding="no-such-charset"?>', 'Ünï'), 'utf8')))[0].title).toBe('Ünï');
    });

    it('a DOCTYPE is ignored: the feed is read, entities are not expanded and nothing is fetched', () => {
        const xml = '<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd"><!ENTITY big "AAAA">]><rss><channel><item><title>T &xxe; &big;</title><link>https://e.x/1</link></item></channel></rss>';
        const [item] = parseFeed(xml);
        expect(item.title).not.toContain('root:');
        expect(item.title).not.toContain('AAAA');
    });

    it('the whole download is bounded by the timeout: a body that never ends is cut, not only a server that never answers', async () => {
        const port = await listen((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
            res.write('<rss>');
            const t = setInterval(() => res.write(' '), 20);
            res.on('close', () => clearInterval(t));
        });
        const h = await startContent('memory', {
            configure: (b) => {
                b.allowPrivateFeedHosts().importTimeoutMs(300).addSource({ id: 'slow', name: 'Slow', feedUrl: `http://127.0.0.1:${port}/feed`, requireApproval: false });
            },
        });
        const started = Date.now();
        const result = await h.plugin.service.fetchSource('slow');
        await h.dispose();
        expect(result.error).toBe('the feed did not answer within 0 s');
        expect(Date.now() - started).toBeLessThan(5000);
    });

    it('does not use a proxy from the environment', async () => {
        const port = await listen((_req, res) => void res.end('direct'));
        const saved = { HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY };
        process.env.HTTP_PROXY = process.env.http_proxy = 'http://127.0.0.1:1';
        process.env.NODE_USE_ENV_PROXY = '1';
        try {
            const res = await safeFetch(`http://127.0.0.1:${port}/`, { headers: {}, allowPrivate: true });
            expect(await res.text()).toBe('direct');
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    it('the importer skips what does not fit (a long link, per item), drops a long image address and cuts a long title', async () => {
        const long = `https://example.org/${'x'.repeat(701)}`;
        const items = [
            `<item><title>${'T'.repeat(800)}</title><link>https://example.org/a</link><description>${'w '.repeat(3000)}</description><enclosure url="https://img.example/${'i'.repeat(720)}.png" type="image/png"/></item>`,
            `<item><title>Too long link</title><link>${long}</link></item>`,
            '<item><title>Fine</title><link>https://example.org/fine</link></item>',
        ];
        const feed = `<?xml version="1.0"?><rss><channel>${items.join('')}</channel></rss>`;
        const h = await startContent('memory', {
            configure: (b) => b.setFetcher(async () => ({ ok: true, status: 200, text: async () => feed })).addSource({ id: 'f', name: 'F', feedUrl: 'https://f.example/feed', requireApproval: false, allowImages: true, summaryLength: 2000 }),
        });
        harnesses.push(h);
        const result = await h.plugin.service.fetchSource('f');
        expect(result).toMatchObject({ fetched: 3, added: 2, skipped: 1 });
        const list = (await request(h.cli.app).get(`${ADMIN}/articles?size=10`)).body.items;
        const first = (await request(h.cli.app).get(`${ADMIN}/articles/${list.find((a: any) => a.title.startsWith('TTT')).id}`)).body;
        expect([first.title.length, first.coverUrl, first.excerpt.length <= 2000]).toEqual([500, null, true]);
    });
});

