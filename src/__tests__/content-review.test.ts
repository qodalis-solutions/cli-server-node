/**
 * Review fixes of the content plugin: optional sign-in on the public API, the schema (column sizes, case-sensitive
 * collations), case-insensitive dedupe, one report per reporter with a rate limit, the importer's SSRF protection,
 * the public prefix rules of mountPlugin, audit events and optimistic concurrency.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { Router } from 'express';
import request from 'supertest';
import { ArticleConflictError, contentMigrations, isPublicAddress, safeFetch } from '../../plugins/content/index';
import { createCliServer } from '../create-cli-server';
import { ADMIN, PUBLIC, STORES, fixture, startContent, type Harness } from './content/content-test-helpers';
import { protect } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    while (disposables.length) await disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function protectedServer(kind: (typeof STORES)[number], configure?: Parameters<typeof startContent>[1]) {
    const h = await startContent(kind, configure);
    harnesses.push(h);
    const { plugin, tokens } = await protect(h.cli, {
        mod: ['comments:moderate', 'content:read', 'content:write', 'content:publish', 'content:admin', 'content:sources'],
        alice: [],
        bob: [],
    });
    disposables.push(() => plugin.dispose());
    const admin = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`).set('Authorization', `Bearer ${tokens.mod}`);
        return body ? r.send(body) : r;
    };
    const article = (await admin('post', '/articles', { kind: 'article', title: 'Optional auth', status: 'published' })).body;
    return { h, tokens, admin, article };
}

describe.each(STORES)('optional sign-in on the public API (%s)', (kind) => {
    it('guests comment on a protected server with allowGuests; a valid token identifies the user; a bad token is anonymous', async () => {
        const { h, tokens, admin, article } = await protectedServer(kind);
        const url = `${PUBLIC}/articles/${article.slug}/comments`;
        expect((await request(h.cli.app).post(url).send({ body: 'hi', authorName: 'g' })).status).toBe(401); // allowGuests is off
        await admin('put', '/settings', { allowGuests: true });
        const guest = await request(h.cli.app).post(url).send({ body: 'hi', authorName: 'Guest' });
        expect([guest.status, guest.body.status]).toEqual([201, 'pending']);
        // a bad token is not refused: the caller is a guest
        const bad = await request(h.cli.app).post(url).set('Authorization', 'Bearer nonsense').send({ body: 'hi again', authorName: 'Guest' });
        expect(bad.status).toBe(201);
        // a valid one identifies the user, whose name is the author's
        const alice = await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'from alice', authorName: 'ignored' });
        expect(alice.body).toMatchObject({ authorName: 'alice', status: 'pending' });
        // the admin routes are still behind the sign-in
        expect((await request(h.cli.app).get(`${ADMIN}/articles`)).status).toBe(401);
        expect((await request(h.cli.app).get(`${ADMIN}/articles`).set('Authorization', 'Bearer nonsense')).status).toBe(401);
    });

    it("GET comments shows the identified reader's own pending comments, then is private and not cached; an anonymous GET is cacheable", async () => {
        const { h, tokens, article } = await protectedServer(kind);
        const url = `${PUBLIC}/articles/${article.slug}/comments`;
        await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'mine, pending' });
        const own = await request(h.cli.app).get(url).set('Authorization', `Bearer ${tokens.alice}`);
        expect(own.body.items.map((c: any) => [c.body, c.status])).toEqual([['mine, pending', 'pending']]);
        expect(own.headers['cache-control']).toBe('private, no-store');
        const other = await request(h.cli.app).get(url).set('Authorization', `Bearer ${tokens.bob}`);
        expect(other.body.items).toEqual([]);
        const anon = await request(h.cli.app).get(url);
        expect(anon.body.items).toEqual([]);
        expect(anon.headers['cache-control']).toBe('public, max-age=60');
    });

    it('guests cannot edit or delete; users change only their own; anyone may report', async () => {
        const { h, tokens, admin, article } = await protectedServer(kind);
        await admin('put', '/settings', { allowGuests: true, autoApproveUsers: true });
        const url = `${PUBLIC}/articles/${article.slug}/comments`;
        const mine = (await request(h.cli.app).post(url).set('Authorization', `Bearer ${tokens.alice}`).send({ body: 'alice' })).body;
        expect(mine.status).toBe('approved');
        expect((await request(h.cli.app).patch(`${PUBLIC}/comments/${mine.id}`).send({ body: 'x' })).status).toBe(401);
        expect((await request(h.cli.app).delete(`${PUBLIC}/comments/${mine.id}`)).status).toBe(401);
        expect((await request(h.cli.app).patch(`${PUBLIC}/comments/${mine.id}`).set('Authorization', `Bearer ${tokens.bob}`).send({ body: 'x' })).status).toBe(403);
        expect((await request(h.cli.app).post(`${PUBLIC}/comments/${mine.id}/report`).send({ reason: 'rude' })).status).toBe(204);
        expect((await request(h.cli.app).delete(`${PUBLIC}/comments/${mine.id}`).set('Authorization', `Bearer ${tokens.alice}`)).status).toBe(204);
        // the author's own delete is audited with the actor
        expect(h.audit.find((e) => e.event === 'content.comment.delete')).toMatchObject({ actor: 'alice', username: 'alice', properties: { byAuthor: true } });
    });
});

describe('reports', () => {
    it.each(STORES)('count distinct reporters, ignore a repeat, rate-limit per address, audit the move to moderation (%s)', async (kind) => {
        const { h, tokens, admin, article } = await protectedServer(kind);
        await admin('put', '/settings', { allowGuests: true, autoApproveUsers: true, reportThreshold: 3, guestRateLimitPerHour: 4 });
        const post = async (n: number) => (await request(h.cli.app).post(`${PUBLIC}/articles/${article.slug}/comments`).set('Authorization', `Bearer ${tokens.alice}`).send({ body: `c${n}` })).body;
        const c = await post(1);
        const report = (id: string, token?: string) => {
            const r = request(h.cli.app).post(`${PUBLIC}/comments/${id}/report`);
            if (token) r.set('Authorization', `Bearer ${token}`);
            return r.send({ reason: 'bad' });
        };
        const reports = async () => (await admin('get', '/comments')).body.items.find((x: any) => x.id === c.id).reportCount;
        expect((await report(c.id, tokens.bob)).status).toBe(204);
        expect((await report(c.id, tokens.bob)).status).toBe(204);
        expect(await reports()).toBe(1);
        // an anonymous reporter is one reporter (their address), however often they report
        expect((await report(c.id)).status).toBe(204);
        expect((await report(c.id)).status).toBe(204);
        expect(await reports()).toBe(2);
        expect((await report(c.id, tokens.alice)).status).toBe(204);
        expect(await reports()).toBe(3);
        expect((await admin('get', '/comments?status=pending')).body.items.map((x: any) => x.id)).toEqual([c.id]);
        expect(h.audit.find((e) => e.event === 'content.comment.reported')).toMatchObject({ properties: { reports: 3 } });
        // the rate limit counts reports (4 an hour per address; the repeats were not reports)
        const others = [await post(2), await post(3)];
        expect((await report(others[0].id, tokens.bob)).status).toBe(204);
        expect((await report(others[1].id, tokens.bob)).status).toBe(429);
        h.clock.now = new Date(h.clock.now.getTime() + 61 * 60_000);
        expect((await report(others[1].id, tokens.bob)).status).toBe(204);
    });
});

describe.each(STORES)('validation and concurrency (%s)', (kind) => {
    it('drops duplicates ignoring case, keeping the first spelling; long actors are cut to the column', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const body = { kind: 'article', title: 'Dedupe', tags: ['ECB', 'ecb', 'Rates'], terms: { Currencies: ['EUR', 'eur', 'Usd'], currencies2: ['x'] }, authors: ['Ann', 'ann'] };
        const created = (await request(h.cli.app).post(`${ADMIN}/articles`).send(body)).body;
        expect(created.tags).toEqual(['ecb', 'rates']);
        expect(created.terms).toEqual({ currencies: ['EUR', 'Usd'], currencies2: ['x'] });
        const long = 'n'.repeat(500);
        const article = await h.plugin.service.createArticle({ kind: 'article', title: 'Long actor' }, { name: long, signedIn: true, can: () => true });
        expect(article.createdBy).toHaveLength(200);
        // fields at their limits are stored whole
        const full = await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 't'.repeat(500), metaDescription: 'd'.repeat(1000), metaTitle: 'm'.repeat(300), excerpt: "e".repeat(2000), coverUrl: `https://x.example/${'c'.repeat(682)}` });
        expect(full.status).toBe(201);
        const back = (await request(h.cli.app).get(`${ADMIN}/articles/${full.body.id}`)).body;
        expect([back.title.length, back.metaDescription.length, back.metaTitle.length, back.excerpt.length, back.coverUrl.length]).toEqual([500, 1000, 300, 2000, 700]);
        expect((await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 't', metaDescription: 'd'.repeat(1001) })).body.field).toBe('metaDescription');
        const source = await request(h.cli.app).post(`${ADMIN}/sources`).send({ id: 'long', name: 'L', feedUrl: `https://f.example/${'f'.repeat(1980)}` });
        expect(source.status).toBe(201);
        expect((await request(h.cli.app).post(`${ADMIN}/sources`).send({ name: 'L', feedUrl: `https://f.example/${'f'.repeat(2000)}` })).body.field).toBe('feedUrl');
        await request(h.cli.app).put(`${ADMIN}/settings`).send({ allowGuests: true });
        await request(h.cli.app).put(`${ADMIN}/articles/${created.id}`).send({ status: 'published' });
        const email = `${'e'.repeat(300)}@example.org`;
        expect((await request(h.cli.app).post(`${PUBLIC}/articles/dedupe/comments`).send({ body: 'x', authorName: 'g', authorEmail: email })).status).toBe(201);
        expect((await request(h.cli.app).post(`${PUBLIC}/articles/dedupe/comments`).send({ body: 'x', authorName: 'g', authorEmail: `${'e'.repeat(330)}@example.org` })).body.field).toBe('authorEmail');
    });

    it('a stale write is refused at the store; two concurrent updates: one wins, one is 409; the scheduler skips a changed article', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const a = (await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 'Race' })).body;
        const current = (await h.plugin.store.getArticle(a.id))!;
        await expect(h.plugin.store.saveArticle({ ...current, revision: 5, title: 'Stale' }, { create: false, keepRevisions: 50, expectedRevision: 4 })).rejects.toBeInstanceOf(ArticleConflictError);
        expect((await h.plugin.store.getArticle(a.id))!.title).toBe('Race');
        const caller = { signedIn: false, can: () => true };
        const results = await Promise.allSettled([1, 2, 3].map((n) => h.plugin.service.updateArticle(a.id, { body: `v${n}` }, caller)));
        // A call that starts after another one committed reads the new revision and may legitimately win too: what must hold is that
        // nobody is lost (revision = 1 + winners) and every loser is a 409 on the revision
        const won = results.filter((r) => r.status === 'fulfilled').length;
        expect(won).toBeGreaterThanOrEqual(1);
        const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(refused.map((r) => [r.reason.status, r.reason.field])).toEqual(Array.from({ length: 3 - won }, () => [409, 'revision']));
        expect((await h.plugin.store.getArticle(a.id))!.revision).toBe(1 + won);
        // a due scheduled article edited between the read and the write is left for the next run
        const at = new Date(h.clock.now.getTime() + 1000).toISOString();
        const s = (await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 'Sched', status: 'scheduled', publishAt: at })).body;
        h.clock.now = new Date(h.clock.now.getTime() + 5000);
        const real = h.plugin.store.getArticle.bind(h.plugin.store);
        let bumped = false;
        h.plugin.store.getArticle = async (id: string) => {
            const got = await real(id);
            if (id === s.id && !bumped) {
                bumped = true;
                await h.plugin.store.saveArticle({ ...got!, revision: got!.revision + 1, body: 'edited meanwhile' }, { create: false, keepRevisions: 50, expectedRevision: got!.revision });
            }
            return got;
        };
        expect(await h.plugin.service.publishDue()).toBe(0);
        expect((await real(s.id))!.status).toBe('scheduled');
        expect(await h.plugin.service.publishDue()).toBe(1);
    });

    it('audits category changes', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const cat = (await request(h.cli.app).post(`${ADMIN}/categories`).send({ name: 'News' })).body;
        await request(h.cli.app).put(`${ADMIN}/categories/${cat.id}`).send({ name: 'Headlines' });
        await request(h.cli.app).delete(`${ADMIN}/categories/${cat.id}`);
        expect(h.audit.map((e) => e.event)).toEqual(['content.category.create', 'content.category.update', 'content.category.delete']);
        expect(h.audit[0]).toMatchObject({ target: `content:category/${cat.id}` });
    });
});

describe('schema', () => {
    async function ddl(dialect: 'postgres' | 'mysql' | 'mssql' | 'sqlite'): Promise<string> {
        const statements: string[] = [];
        const session = { dialect, query: async () => [], exec: async (sql: string) => void statements.push(sql) };
        const [migration] = await contentMigrations().load();
        await (migration.up as (db: typeof session) => Promise<void>)(session);
        return statements.join('\n');
    }
    const column = (sql: string, table: string, name: string) => new RegExp(`CREATE TABLE [^(]*${table}[^(]*\\(.*?[\`"\\[]${name}[\`"\\]] ([^,]*?)(?:,|\\)$)`, 's').exec(sql)?.[1] ?? '';

    it.each(['postgres', 'mysql', 'mssql'] as const)('%s: columns hold what is validated', async (dialect) => {
        const sql = await ddl(dialect);
        const size = (table: string, name: string) => /\((\d+|max)\)/.exec(column(sql, table, name))?.[1];
        expect(size('QcliContentArticles', 'MetaDescription')).toBe('1000');
        expect(size('QcliContentSources', 'FeedUrl')).toBe('2000');
        expect(size('QcliContentComments', 'AuthorEmail')).toBe('320');
        expect(size('QcliContentArticles', 'CreatedBy')).toBe('200');
        expect(size('QcliContentArticles', 'Title')).toBe('500');
        expect(size('QcliContentArticles', 'CoverUrl')).toBe('700');
    });

    it('MySQL and SQL Server compare slugs, links, tags and terms case-sensitively; the others need nothing', async () => {
        const cased = [['ContentArticles', 'Slug'], ['ContentArticles', 'SourceUrl'], ['ContentSlugs', 'Slug'], ['ContentCategories', 'Slug'], ['ContentTags', 'Tag'], ['ContentTerms', 'Taxonomy'], ['ContentTerms', 'Value']];
        const mysql = await ddl('mysql');
        const mssql = await ddl('mssql');
        for (const [table, name] of cased) {
            expect([table, name, column(mysql, table, name)].join(' ')).toContain('COLLATE utf8mb4_bin');
            expect([table, name, column(mssql, table, name)].join(' ')).toContain('COLLATE Latin1_General_100_BIN2_UTF8');
        }
        expect(column(mysql, 'ContentArticles', 'Title')).not.toContain('COLLATE');
        for (const d of ['postgres', 'sqlite'] as const) expect(await ddl(d)).not.toContain('COLLATE');
        // reports: one per reporter and comment
        expect(mysql).toContain('UNIQUE INDEX `UX_QcliContentReports_CommentId_ReporterKey`');
    });
});

describe('importer: SSRF protection', () => {
    const servers: http.Server[] = [];
    afterEach(async () => {
        await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
    });
    const listen = (handler: http.RequestListener) =>
        new Promise<number>((resolve) => {
            const server = http.createServer(handler);
            servers.push(server);
            server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
        });
    const headers = { 'User-Agent': 'test' };

    it('classifies addresses: only public unicast ones are allowed, IPv4 and IPv6, mapped forms included', () => {
        const blocked = [
            '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.1.2.3', '169.254.169.254', '172.16.0.1', '172.31.255.255',
            '192.0.0.1', '192.0.2.5', '192.168.1.1', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
            '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', 'fc00::1', 'fd12:3456::1', 'fe80::1',
            'fe80::1%eth0', 'febf::1', 'ff02::1', '2001:db8::1', '2002:7f00:1::1', '[::1]', 'not an ip',
        ];
        for (const ip of blocked) expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
        const allowed = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.0.1', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.0.1.1', '198.17.0.1', '198.20.0.1', '223.255.255.255', '2606:4700:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1'];
        for (const ip of allowed) expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
    });

    it('refuses private hosts by default (IP literal, localhost by name, IPv4-mapped), allows them with allowPrivate', async () => {
        const port = await listen((_req, res) => res.end('<rss/>'));
        for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, `http://[::1]:${port}/`, 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/', 'http://0.0.0.0/']) {
            await expect(safeFetch(url, { headers }), url).rejects.toThrow(/private or special address/);
        }
        const ok = await safeFetch(`http://127.0.0.1:${port}/`, { headers, allowPrivate: true });
        expect([ok.ok, await ok.text()]).toEqual([true, '<rss/>']);
        await expect(safeFetch('file:///etc/passwd', { headers })).rejects.toThrow(/http or https/);
    });

    it('follows redirects by hand, checking every hop, at most 5; a redirect to a private address is refused', async () => {
        const port = await listen((req, res) => {
            const n = Number(/^\/hop(\d+)$/.exec(req.url ?? '')?.[1] ?? NaN);
            if (req.url === '/to-metadata') return void res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }).end();
            if (req.url === '/to-file') return void res.writeHead(302, { Location: 'file:///etc/passwd' }).end();
            if (req.url === '/relative') return void res.writeHead(301, { Location: '/final' }).end();
            if (req.url === '/final') return void res.end('final');
            if (req.url === '/loop') return void res.writeHead(302, { Location: '/loop' }).end();
            if (Number.isFinite(n) && n < 5) return void res.writeHead(302, { Location: `/hop${n + 1}` }).end();
            res.end('root');
        });
        // only the local server is allowed, as a stand-in for a public host: the redirect target is not
        const allowAddress = (a: string) => a === '127.0.0.1';
        const base = `http://127.0.0.1:${port}`;
        await expect(safeFetch(`${base}/to-metadata`, { headers, allowAddress })).rejects.toThrow(/private or special address/);
        await expect(safeFetch(`${base}/to-file`, { headers, allowAddress })).rejects.toThrow(/http or https/);
        expect(await (await safeFetch(`${base}/relative`, { headers, allowAddress })).text()).toBe('final');
        await expect(safeFetch(`${base}/loop`, { headers, allowAddress })).rejects.toThrow(/redirects more than 5 times/);
        // five redirects are followed, a sixth is not
        expect(await (await safeFetch(`${base}/hop0`, { headers, allowAddress })).text()).toBe('root');
        await expect(safeFetch(`${base}/hop0`, { headers, allowAddress, maxRedirects: 4 })).rejects.toThrow(/redirects more than 4 times/);
    });

    it('caps the body while streaming it', async () => {
        const port = await listen((_req, res) => {
            res.write('x'.repeat(600_000));
            res.end('y'.repeat(600_000));
        });
        const res = await safeFetch(`http://127.0.0.1:${port}/`, { headers, allowPrivate: true, maxBytes: 1_000_000 });
        await expect(res.text()).rejects.toThrow(/larger than/);
        const small = await safeFetch(`http://127.0.0.1:${port}/`, { headers, allowPrivate: true, maxBytes: 2_000_000 });
        expect((await small.text()).length).toBe(1_200_000);
    });

    it.each(STORES)('the importer refuses a private source by default, fetches it when allowed, and never echoes a non-feed answer (%s)', async (kind) => {
        const secret = 'SECRET-INTERNAL-PAGE';
        const port = await listen((req, res) => {
            if (req.url === '/feed.xml') return void res.setHeader('Content-Type', 'application/rss+xml').end(fixture('rss.xml'));
            res.setHeader('Content-Type', 'text/html; charset=utf-8').end(`<html>${secret}</html>`);
        });
        const make = async (allow: boolean) => {
            const h = await startContent(kind, {
                configure: (b) => {
                    if (allow) b.allowPrivateFeedHosts();
                    b.addSource({ id: 'local', name: 'Local', feedUrl: `http://127.0.0.1:${port}/feed.xml`, requireApproval: false });
                    b.addSource({ id: 'page', name: 'Page', feedUrl: `http://127.0.0.1:${port}/page`, requireApproval: false });
                },
            });
            harnesses.push(h);
            return h;
        };
        const closed = await make(false);
        expect(await closed.plugin.service.fetchSource('local')).toEqual({ fetched: 0, added: 0, skipped: 0, error: 'the feed host is a private or special address' });
        const open = await make(true);
        expect(await open.plugin.service.fetchSource('local')).toMatchObject({ fetched: 5, added: 3 });
        const page = await open.plugin.service.fetchSource('page');
        expect(page.error).toBe('not a valid RSS/Atom feed (HTTP 200, content-type text/html)');
        expect(JSON.stringify(page)).not.toContain(secret);
    });
});

describe('mountPlugin: public prefixes', () => {
    const plugin = (prefix: string, publicPrefix: string, extra: object = {}) => ({ prefix, router: Router(), assetRoutes: [{ prefix: publicPrefix, handler: Router() }], publicRoutes: [`GET ${publicPrefix}/*`], ...extra });

    it.each([
        '/api/v1/qcli/content',
        '/api/v1/qcli',
        '/api/qcli/fs',
        '/api/qcli/fs/files',
        '/api/qcli/data-explorer',
        '/api/qcli/mcp',
        '/api/qcli/execute',
        '/api/qcli/commands',
        '/api/qcli',
        '/api',
        '/ws/v1/qcli/events',
    ])('refuses %s', (publicPrefix) => {
        const cli = createCliServer({ mcp: true });
        const bad = plugin('/api/v1/qcli/thing', publicPrefix);
        expect(() => cli.mountPlugin(bad as any)).toThrow(`invalid public route: GET ${publicPrefix}/*`);
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });

    it('is independent of the mount order: a mount that lies under, or over, a public prefix opened earlier is refused too', () => {
        for (const mounted of ['/api/qcli/one/public/deeper', '/api/qcli/one/public', '/api/qcli/one']) {
            const cli = createCliServer();
            cli.mountPlugin(plugin('/api/v1/qcli/one', '/api/qcli/one/public') as any);
            expect(() => cli.mountPlugin({ prefix: '/api/v1/qcli/two', router: Router(), assetRoutes: [{ prefix: mounted, handler: Router() }] } as any), mounted).toThrow(/overlaps the public route prefix/);
            // the same two plugins in the other order fail the same way
            const other = createCliServer();
            other.mountPlugin({ prefix: '/api/v1/qcli/two', router: Router(), assetRoutes: [{ prefix: mounted, handler: Router() }] } as any);
            expect(() => other.mountPlugin(plugin('/api/v1/qcli/one', '/api/qcli/one/public') as any), mounted).toThrow(/invalid public route/);
            for (const c of [cli, other]) {
                c.eventSocketManager.dispose();
                c.logSocketManager.dispose();
            }
        }
    });

    it("refuses another plugin's mount, or one that covers it; accepts its own and a free one", () => {
        const cli = createCliServer();
        cli.mountPlugin({ prefix: '/api/v1/qcli/one', router: Router(), assetRoutes: [{ prefix: '/api/qcli/one/public', handler: Router() }] } as any);
        expect(() => cli.mountPlugin(plugin('/api/v1/qcli/two', '/api/qcli/one/public/more') as any)).toThrow(/invalid public route/);
        expect(() => cli.mountPlugin(plugin('/api/v1/qcli/two', '/api/qcli/one') as any)).toThrow(/invalid public route/);
        expect(() => cli.mountPlugin(plugin('/api/v1/qcli/three', '/api/qcli') as any)).toThrow(/invalid public route/);
        cli.mountPlugin(plugin('/api/v1/qcli/four', '/api/qcli/four/public') as any);
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
});
