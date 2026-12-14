/**
 * The feed importer on both stores, from recorded RSS and Atom feeds (never the network): items become link articles,
 * deduped by link (any status: a hidden article is a tombstone), approval, summary cut, images flag, the request's
 * headers, failures kept in the source, jobs, and the feed parser itself.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { cutAtWord, parseFeed, parseXml, stripHtml, type ContentJobScheduler } from '../../plugins/content/index';
import { ADMIN, STORES, fixture, recordedFeeds, startContent, type Harness } from './content/content-test-helpers';

const RSS = 'https://feeds.example/ecb.xml';
const ATOM = 'https://feeds.example/bank.atom';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(kind: (typeof STORES)[number], feeds: Record<string, string | number>, jobs?: ContentJobScheduler) {
    const recorded = recordedFeeds(feeds);
    const h = await startContent(kind, {
        jobs,
        configure: (b) => {
            b.setFetcher(recorded.fetcher as any);
            b.addSource({ id: 'ecb', name: 'ECB', feedUrl: RSS, requireApproval: true, language: 'en', terms: { currencies: ['EUR'], Countries: ['DE'] } });
        },
    });
    harnesses.push(h);
    const api = {
        get: (path: string) => request(h.cli.app).get(`${ADMIN}${path}`),
        post: (path: string, body?: object) => request(h.cli.app).post(`${ADMIN}${path}`).send(body),
        put: (path: string, body?: object) => request(h.cli.app).put(`${ADMIN}${path}`).send(body),
        del: (path: string) => request(h.cli.app).delete(`${ADMIN}${path}`),
    };
    return { h, api, calls: recorded.calls };
}

describe('feed parser', () => {
    it('reads RSS 2.0: entities, CDATA, enclosure and media thumbnail, dates, items without links', () => {
        const items = parseFeed(fixture('rss.xml'));
        expect(items.map((i) => i.link)).toEqual(['https://example.org/news/ecb-rates', 'https://example.org/news/banknotes', 'https://example.org/news/known', '', 'javascript:alert(1)']);
        expect(items[0]).toMatchObject({ title: 'ECB leaves rates unchanged & signals patience', date: '2026-12-12T13:15:00.000Z', image: 'https://example.org/img/ecb.jpg' });
        expect(items[1]).toMatchObject({ title: 'Țara & Ärger: new euro banknotes', date: '2026-12-11T09:00:00.000Z', image: 'https://example.org/img/notes.png' });
        expect(items[2].date).toBeNull();
    });

    it('reads Atom 1.0: the alternate link, published else updated, summary else content', () => {
        const items = parseFeed(fixture('atom.xml'));
        expect(items.map((i) => i.link)).toEqual(['https://bank.example/news/policy-rate', 'https://bank.example/news/second']);
        expect(items[0]).toMatchObject({ date: '2026-12-12T09:30:00.000Z', image: 'https://bank.example/img/rate.png' });
        expect(items[1]).toMatchObject({ date: '2026-12-10T08:00:00.000Z', summary: 'Plain text content of the second entry.' });
    });

    it('refuses what is not a feed, and never expands DOCTYPE entities', () => {
        expect(() => parseFeed(fixture('not-a-feed.html'))).toThrow(/not an RSS or Atom feed|not XML/);
        expect(() => parseFeed('plain text')).toThrow();
        const xml = '<!DOCTYPE x [<!ENTITY a "AAAA">]><rss><channel><item><title>&a; &#233; &#x41;</title><link>https://e.x/1</link></item></channel></rss>';
        expect(parseFeed(xml)[0].title).toBe('&a; é A');
        expect(() => parseXml('<a>'.repeat(100))).toThrow(/deeply/);
    });

    it('strips HTML to plain text and cuts at a word boundary', () => {
        expect(stripHtml('<p>Hello <b>big</b>&nbsp;world</p><script>x()</script><style>p{}</style><br>Next &amp; more')).toBe('Hello big world Next & more');
        expect(cutAtWord('short', 300)).toBe('short');
        expect(cutAtWord('The quick brown fox jumps over', 12)).toBe('The quick…');
        expect(cutAtWord('The quick brown fox jumps over', 9)).toBe('The quick…');
        expect(cutAtWord('Supercalifragilistic', 5)).toBe('Super…');
        expect(cutAtWord('one two three', 7)).toBe('one two…');
    });
});

describe.each(STORES)('importer on %s', (kind) => {
    it('imports items as link articles: dedupe, skip invalid links, approval draft, source fields, the request headers', async () => {
        const { api, h, calls } = await start(kind, { [RSS]: fixture('rss.xml') });
        // an article already there with the same link (any status)
        await api.post('/articles', { kind: 'link', title: 'Known', sourceUrl: 'https://example.org/news/known' });
        const result = (await api.post('/sources/ecb/fetch')).body;
        expect(result).toEqual({ fetched: 5, added: 2, skipped: 3 });
        expect(calls).toHaveLength(1);
        expect(calls[0].headers['User-Agent']).toMatch(/^QodalisCLI-Content\/\S+$/);
        const items = (await api.get('/articles?source=ecb&sort=publishedAt')).body.items;
        expect(items.map((i: any) => i.title)).toEqual(['Țara & Ärger: new euro banknotes', 'ECB leaves rates unchanged & signals patience']);
        const ecb = (await api.get(`/articles/${items[1].id}`)).body;
        expect(ecb).toMatchObject({
            kind: 'link', status: 'draft', sourceUrl: 'https://example.org/news/ecb-rates', sourceId: 'ecb', language: 'en', createdBy: 'importer:ecb', body: null,
            publishedAt: '2026-12-12T13:15:00.000Z', coverUrl: null, revision: 1, slug: 'ecb-leaves-rates-unchanged-signals-patience',
            terms: { countries: ['DE'], currencies: ['EUR'] },
        });
        // HTML stripped, entities decoded, whitespace collapsed; shorter than summaryLength: not cut
        expect(ecb.excerpt).toBe('The Governing Council decided to keep the key interest rates unchanged. Inflation is expected to return to target — but the path remains uncertain, and officials stress that data will decide the next steps.');
        expect(ecb.excerpt).not.toMatch(/<|alert|&mdash;/);
        const source = (await api.get('/sources/ecb')).body;
        expect(source).toMatchObject({ lastFetchedAt: h.clock.now.toISOString(), lastError: null });
        expect((await api.get('/stats')).body.lastImport).toBe(h.clock.now.toISOString());
        // a second run adds nothing
        expect((await api.post('/sources/ecb/fetch')).body).toEqual({ fetched: 5, added: 0, skipped: 5 });
    });

    it('a hidden article is a tombstone, a deleted one is imported again', async () => {
        const { api } = await start(kind, { [RSS]: fixture('rss.xml') });
        await api.post('/sources/ecb/fetch');
        const [first] = (await api.get('/articles?source=ecb&sort=-publishedAt')).body.items;
        await api.post('/articles/bulk', { ids: [first.id], action: 'hide' });
        expect((await api.post('/sources/ecb/fetch')).body.added).toBe(0);
        await api.del(`/articles/${first.id}`);
        expect((await api.post('/sources/ecb/fetch')).body).toMatchObject({ added: 1 });
        const again = (await api.get('/articles?source=ecb')).body.items.find((i: any) => i.sourceUrl === first.sourceUrl);
        expect(again.id).not.toBe(first.id);
    });

    it('without approval items are published; images only with allowImages; summaryLength cuts', async () => {
        const { api } = await start(kind, { [RSS]: fixture('rss.xml') });
        await api.put('/sources/ecb', { requireApproval: false, allowImages: true, summaryLength: 40 });
        await api.post('/sources/ecb/fetch');
        const items = (await api.get('/articles?source=ecb&sort=publishedAt')).body.items;
        expect(items.map((i: any) => [i.status, i.coverUrl])).toEqual([['published', 'https://example.org/img/notes.png'], ['published', 'https://example.org/img/ecb.jpg'], ['published', null]]);
        expect(items[1].excerpt).toBe('The Governing Council decided to keep…');
        expect(items[0].excerpt).toBe('Short note.');
    });

    it('reads Atom, with the language and categories of the source', async () => {
        const { api } = await start(kind, { [ATOM]: fixture('atom.xml') });
        const cat = (await api.post('/categories', { name: 'Central banks' })).body;
        const created = await api.post('/sources', { id: 'bank', name: 'Bank', feedUrl: ATOM, requireApproval: false, language: 'ro', categories: ['central-banks'], terms: { banks: ['X'] }, intervalMinutes: 15 });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ id: 'bank', enabled: true, summaryLength: 300, allowImages: false, intervalMinutes: 15, lastFetchedAt: null });
        expect((await api.post('/sources/bank/fetch')).body).toEqual({ fetched: 2, added: 2, skipped: 0 });
        const items = (await api.get('/articles?source=bank&sort=-publishedAt')).body.items;
        expect(items.map((i: any) => [i.title, i.language, i.categories, i.excerpt])).toEqual([
            ['Policy rate decision', 'ro', [cat.id], 'The board raised the policy rate by 25 basis points.'],
            ['Second entry', 'ro', [cat.id], 'Plain text content of the second entry.'],
        ]);
    });

    it('a failure is the result error and the source keeps it; the next success clears it', async () => {
        const { api } = await start(kind, { [RSS]: 503, [ATOM]: fixture('not-a-feed.html') });
        const fail = (await api.post('/sources/ecb/fetch')).body;
        expect(fail).toEqual({ fetched: 0, added: 0, skipped: 0, error: 'the feed answered HTTP 503' });
        expect((await api.get('/sources/ecb')).body.lastError).toBe('the feed answered HTTP 503');
        await api.post('/sources', { id: 'bad', name: 'Bad', feedUrl: ATOM });
        expect((await api.post('/sources/bad/fetch')).body.error).toBe('not a valid RSS/Atom feed (HTTP 200, content-type unknown)');
        await api.post('/sources', { id: 'missing', name: 'Missing', feedUrl: 'https://feeds.example/none.xml' });
        expect((await api.post('/sources/missing/fetch')).body.error).toBe('the feed answered HTTP 404');
        expect((await api.post('/sources/nope/fetch')).status).toBe(404);
    });

    it('validates sources: http(s) URLs only, known fields, 409 for a duplicate id; code sources are upserted keeping the run state', async () => {
        const { api, h } = await start(kind, { [RSS]: fixture('rss.xml') });
        expect((await api.post('/sources', { name: 'x', feedUrl: 'file:///etc/passwd' })).body.field).toBe('feedUrl');
        expect((await api.post('/sources', { feedUrl: 'https://a.example/f' })).body.field).toBe('name');
        expect((await api.post('/sources', { id: 'ecb', name: 'x', feedUrl: 'https://a.example/f' })).status).toBe(409);
        expect((await api.post('/sources', { name: 'x', feedUrl: 'https://a.example/f', summaryLength: 5 })).body.field).toBe('summaryLength');
        await api.post('/sources/ecb/fetch');
        // restart: the code says a new name and URL, the stored run state stays
        await h.plugin.service.upsertCodeSources([{ id: 'ecb', feedUrl: RSS, name: 'ECB (code)' }]);
        expect((await api.get('/sources/ecb')).body).toMatchObject({ name: 'ECB (code)', requireApproval: true, language: 'en', lastFetchedAt: h.clock.now.toISOString() });
        await expect(h.plugin.service.upsertCodeSources([{ id: 'x', feedUrl: 'ftp://nope' }])).rejects.toThrow(/http or https/);
        expect((await api.get('/sources')).body.items.map((s: any) => s.id)).toEqual(['ecb']);
        expect((await api.del('/sources/ecb')).status).toBe(204);
        expect((await api.get('/sources/ecb')).status).toBe(404);
    });

    it('a run already going for the source is joined, not repeated', async () => {
        const { h, calls } = await start(kind, { [RSS]: fixture('rss.xml') });
        const [a, b] = await Promise.all([h.plugin.service.fetchSource('ecb'), h.plugin.service.fetchSource('ecb')]);
        expect(a).toEqual(b);
        expect(calls).toHaveLength(1);
    });

    it('registers a job per source and the scheduled publish job on the jobs plugin; the job runs the import', async () => {
        const jobs: Array<{ job: any; options: any }> = [];
        const scheduler: ContentJobScheduler = { register: (job, options) => (jobs.push({ job, options }), options.id!) };
        const { api, h } = await start(kind, { [RSS]: fixture('rss.xml') }, scheduler);
        expect(jobs.map((j) => j.options.id)).toEqual(['content-publish-scheduled', 'content-import:ecb']);
        expect(jobs[0].options).toMatchObject({ interval: '1m', group: 'content' });
        expect(jobs.map((j) => [j.options.name, j.options.tags])).toEqual([['Content: publish scheduled articles', ['content']], ['Content: import ECB', ['content', 'import']]]);
        expect(jobs[1].options).toMatchObject({ interval: '60m', group: 'content', tags: ['content', 'import'] });
        // a source made in the Console gets its job; changing the interval updates it (when the scheduler can)
        await api.post('/sources', { id: 'bank', name: 'Bank', feedUrl: ATOM, intervalMinutes: 5 });
        expect(jobs.map((j) => j.options.id)).toContain('content-import:bank');
        const props: Record<string, unknown> = {};
        const logs: string[] = [];
        await jobs[1].job.executeAsync({ properties: props, logger: { info: (m: string) => logs.push(m) }, discard() {} });
        expect(props).toEqual({ fetched: 5, added: 3, skipped: 2 });
        expect(logs[0]).toMatch(/Fetched 5 item/);
        // a disabled source is skipped by its job, a failing feed fails the run
        await api.put('/sources/ecb', { enabled: false });
        const quiet: Record<string, unknown> = {};
        await jobs[1].job.executeAsync({ properties: quiet, logger: { info() {} }, discard() {} });
        expect(quiet).toEqual({ fetched: 0, added: 0, skipped: 0 });
        await api.put('/sources/ecb', { enabled: true, feedUrl: 'https://feeds.example/gone.xml' });
        await expect(jobs[1].job.executeAsync({ properties: {}, logger: { info() {} }, discard() {} })).rejects.toThrow('the feed answered HTTP 404');
        // the publish job discards a run with nothing due
        let discarded = false;
        await jobs[0].job.executeAsync({ properties: {}, logger: { info() {} }, discard: () => (discarded = true) });
        expect(discarded).toBe(true);
        void h;
    });
});
