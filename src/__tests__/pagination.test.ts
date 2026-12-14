/** Every list endpoint pages: page ≥ 1 and size 1..100 (default 20, else 400), `{ items, total }`, the last page, past the end. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN as CONTENT_ADMIN, PUBLIC as CONTENT_PUBLIC, STORES as CONTENT_STORES, startContent, type Harness as ContentHarness } from './content/content-test-helpers';
import { ADMIN as MSG_ADMIN, STORES as MSG_STORES, FakeProvider, startMessaging, type Harness as MsgHarness } from './messaging/messaging-test-helpers';

const content: ContentHarness[] = [];
const messaging: MsgHarness[] = [];
afterEach(async () => {
    while (content.length) await content.pop()!.dispose();
    while (messaging.length) await messaging.pop()!.dispose();
});

/** The checks every list shares, on a list that holds `expected` items. */
async function checkPaging(app: Parameters<typeof request>[0], url: string, expected: number, headers: Record<string, string> = {}) {
    const get = (qs: string) => request(app).get(`${url}${url.includes('?') ? '&' : '?'}${qs}`).set(headers);
    const first = await get('page=1&size=2');
    expect([url, first.status]).toEqual([url, 200]);
    expect([url, first.body.total, first.body.items.length]).toEqual([url, expected, Math.min(2, expected)]);
    // the last page holds the rest, one past it is empty with the same total
    const lastPage = Math.ceil(expected / 2);
    const last = await get(`page=${lastPage}&size=2`);
    expect([url, last.body.items.length, last.body.total]).toEqual([url, expected - (lastPage - 1) * 2, expected]);
    const beyond = await get(`page=${lastPage + 1}&size=2`);
    expect([url, beyond.status, beyond.body.items.length, beyond.body.total]).toEqual([url, 200, 0, expected]);
    // pages do not overlap: the ids/keys of all pages are distinct
    const seen: string[] = [];
    for (let p = 1; p <= lastPage; p++) seen.push(...(await get(`page=${p}&size=2`)).body.items.map((i: any) => JSON.stringify(i.id ?? i.key ?? i.address ?? i.revision ?? i.value)));
    expect([url, new Set(seen).size]).toEqual([url, expected]);
    // the default size is 20 and the largest is 100; anything else is a 400
    expect((await get('size=100')).status).toBe(200);
    for (const bad of ['size=101', 'size=0', 'size=-1', 'size=x', 'size=1.5', 'page=0', 'page=-2', 'page=x']) expect([url, bad, (await get(bad)).status]).toEqual([url, bad, 400]);
    expect([url, (await get('')).body.items.length]).toEqual([url, Math.min(20, expected)]);
}

describe.each(CONTENT_STORES)('content lists page (%s)', (kind) => {
    it('articles, comments, sources, categories, taxonomies (and their values), revisions, public articles and comments', async () => {
        const h = await startContent(kind);
        content.push(h);
        const post = (path: string, body: object) => request(h.cli.app).post(`${CONTENT_ADMIN}${path}`).send(body);
        for (let i = 0; i < 5; i++) await post('/articles', { kind: 'article', title: `Article ${i}`, status: 'published', terms: { [`tax${i}`]: ['v'] } });
        const article = (await request(h.cli.app).get(`${CONTENT_ADMIN}/articles?size=1`)).body.items[0];
        await checkPaging(h.cli.app, `${CONTENT_ADMIN}/articles`, 5);
        await checkPaging(h.cli.app, `${CONTENT_PUBLIC}/articles`, 5);
        for (let i = 0; i < 5; i++) await post('/categories', { name: `Category ${i}` });
        await checkPaging(h.cli.app, `${CONTENT_ADMIN}/categories`, 5);
        for (let i = 0; i < 5; i++) await post('/sources', { id: `src${i}`, name: `Source ${i}`, feedUrl: `https://f.example/${i}.xml` });
        await checkPaging(h.cli.app, `${CONTENT_ADMIN}/sources`, 5);
        await checkPaging(h.cli.app, `${CONTENT_ADMIN}/taxonomies`, 5);
        for (let i = 0; i < 4; i++) await request(h.cli.app).put(`${CONTENT_ADMIN}/articles/${article.id}`).send({ body: `v${i}` });
        await checkPaging(h.cli.app, `${CONTENT_ADMIN}/articles/${article.id}/revisions`, 5);
        // the values of one taxonomy
        for (let i = 0; i < 5; i++) await post('/articles', { kind: 'article', title: `V${i}`, terms: { shared: [`value-${i}`] } });
        await checkPaging(h.cli.app, `${CONTENT_ADMIN}/taxonomies/shared/values`, 5);
        expect((await request(h.cli.app).get(`${CONTENT_ADMIN}/taxonomies/nope/values`)).status).toBe(404);
        // q: prefix matches first, then contains, case-insensitive
        await post('/articles', { kind: 'article', title: 'Q article', terms: { qtax: ['alpha', 'zalpha', 'beta', 'ALPHABET'] } });
        const qv = await request(h.cli.app).get(`${CONTENT_ADMIN}/taxonomies/qtax/values?q=ALPHA`);
        expect([qv.body.total, qv.body.items.length, qv.body.items[qv.body.items.length - 1].value]).toEqual([3, 3, 'zalpha']);
        expect((await request(h.cli.app).get(`${CONTENT_ADMIN}/taxonomies?q=QTA`)).body.items.map((t: any) => t.key)).toEqual(['qtax']);
        expect((await request(h.cli.app).get(`${CONTENT_ADMIN}/taxonomies?q=zzz`)).body).toEqual({ items: [], total: 0 });
        // comments: public and admin
        await request(h.cli.app).put(`${CONTENT_ADMIN}/settings`).send({ allowGuests: true, guestRateLimitPerHour: 1000, autoApproveUsers: true });
        for (let i = 0; i < 5; i++) {
            const r = await request(h.cli.app).post(`${CONTENT_PUBLIC}/articles/${article.slug}/comments`).send({ body: `Comment ${i}`, authorName: 'Guest', authorEmail: 'g@example.com', name: 'Guest', email: 'g@example.com' });
            if (r.status !== 201) throw new Error(`comment ${i}: ${r.status} ${JSON.stringify(r.body)}`);
        }
        const adminTotal = (await request(h.cli.app).get(`${CONTENT_ADMIN}/comments`)).body.total;
        expect(adminTotal).toBe(5);
        await checkPaging(h.cli.app, `${CONTENT_ADMIN}/comments`, adminTotal);
        const ids = (await request(h.cli.app).get(`${CONTENT_ADMIN}/comments?size=100`)).body.items.map((c: any) => c.id);
        await post('/comments/bulk', { ids, action: 'approve' });
        await checkPaging(h.cli.app, `${CONTENT_PUBLIC}/articles/${article.slug}/comments`, 5);
        // an empty list: total 0, no items, still 200
        const empty = await request(h.cli.app).get(`${CONTENT_ADMIN}/articles?status=archived`);
        expect([empty.status, empty.body]).toEqual([200, { items: [], total: 0 }]);
    });
});

describe.each(MSG_STORES)('messaging lists page (%s)', (kind) => {
    it('messages, templates, providers, suppressions and capture', async () => {
        const h = await startMessaging(kind, {
            configure: (b) => {
                b.addProvider(new FakeProvider('p0'), 1).addProvider(new FakeProvider('p1'), 2).addProvider(new FakeProvider('p2'), 3).addProvider(new FakeProvider('p3'), 4).addProvider(new FakeProvider('p4'), 5);
                for (let i = 0; i < 5; i++) b.addTemplate({ key: `tpl.${i}`, channel: 'email', subject: 'S', text: 'T' });
            },
        });
        messaging.push(h);
        const send = (n: number) => request(h.cli.app).post(`${MSG_ADMIN}/send`).send({ channel: 'email', to: [`u${n}@example.com`], subject: 'S', text: 'T' });
        for (let i = 0; i < 5; i++) await send(i);
        await checkPaging(h.cli.app, `${MSG_ADMIN}/messages`, 5);
        await checkPaging(h.cli.app, `${MSG_ADMIN}/templates`, 5);
        await checkPaging(h.cli.app, `${MSG_ADMIN}/providers`, 5);
        for (let i = 0; i < 5; i++) await request(h.cli.app).post(`${MSG_ADMIN}/suppressions`).send({ channel: 'email', address: `s${i}@example.com`, reason: 'manual' });
        await checkPaging(h.cli.app, `${MSG_ADMIN}/suppressions`, 5);
        h.plugin.service.addBuiltinProvider('capture', 'capture', 0);
        await h.plugin.service.tick();
        await checkPaging(h.cli.app, `${MSG_ADMIN}/capture`, 5);
    });
});
