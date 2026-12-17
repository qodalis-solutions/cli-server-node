/** One article per address: the canonical source URL, the importer's dedupe on it and the admin 409 check, on every store. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { canonicalSourceUrl } from '../../plugins/content/index';
import { ADMIN, STORES, recordedFeeds, startContent, type Harness } from './content/content-test-helpers';

const FEED = 'https://feeds.example/f.xml';
const rss = (links: string[]) =>
    `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${links.map((l, i) => `<item><title>Item ${i}</title><link>${l}</link></item>`).join('')}</channel></rss>`;

describe('canonicalSourceUrl', () => {
    it('makes https, collapses slashes, lower-cases the host, drops default ports and the fragment, keeps the query', () => {
        expect(canonicalSourceUrl('http://example.org/a')).toBe('https://example.org/a');
        expect(canonicalSourceUrl('https://www.ecb.europa.eu//press//x')).toBe('https://www.ecb.europa.eu/press/x');
        expect(canonicalSourceUrl('https://EXAMPLE.Org/Path')).toBe('https://example.org/Path');
        expect(canonicalSourceUrl('https://example.org:443/a')).toBe('https://example.org/a');
        expect(canonicalSourceUrl('http://example.org:80/a')).toBe('https://example.org/a');
        expect(canonicalSourceUrl('https://example.org:8443/a')).toBe('https://example.org:8443/a');
        expect(canonicalSourceUrl('https://example.org')).toBe('https://example.org/');
        expect(canonicalSourceUrl('https://example.org/a?x=1&y=//2#frag')).toBe('https://example.org/a?x=1&y=//2');
    });

    it('leaves what is not an absolute http(s) URL unchanged', () => {
        for (const v of ['ftp://example.org//a', 'javascript:alert(1)', '/relative//path', 'not a url', '']) expect(canonicalSourceUrl(v)).toBe(v);
    });
});

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe.each(STORES)('URL identity on %s', (kind) => {
    async function start(links: string[]) {
        const recorded = recordedFeeds({ [FEED]: rss(links) });
        const h = await startContent(kind, {
            configure: (b) => {
                b.setFetcher(recorded.fetcher as any);
                b.addSource({ id: 'ecb', name: 'ECB', feedUrl: FEED, requireApproval: false });
            },
        });
        harnesses.push(h);
        const api = {
            get: (path: string) => request(h.cli.app).get(`${ADMIN}${path}`),
            post: (path: string, body?: object) => request(h.cli.app).post(`${ADMIN}${path}`).send(body),
            put: (path: string, body?: object) => request(h.cli.app).put(`${ADMIN}${path}`).send(body),
        };
        return { h, api };
    }

    it('stores the imported address canonical and skips the // and http:// twins of an existing article', async () => {
        const { api } = await start(['https://www.ecb.europa.eu//press/a', 'http://www.ecb.europa.eu/press/a', 'http://bnm.example/n/1', 'https://bnm.example/n/1', 'https://new.example//x']);
        await api.post('/articles', { kind: 'link', title: 'A', sourceUrl: 'https://www.ecb.europa.eu/press/a' });
        const result = (await api.post('/sources/ecb/fetch')).body;
        // A exists (twins 1 and 2 skipped), the two bnm links are one item, new.example is new
        expect(result).toEqual({ fetched: 5, added: 2, skipped: 3 });
        const urls = (await api.get('/articles?source=ecb')).body.items.map((i: any) => i.sourceUrl).sort();
        expect(urls).toEqual(['https://bnm.example/n/1', 'https://new.example/x']);
        expect((await api.post('/sources/ecb/fetch')).body.added).toBe(0);
    });

    it('matches articles stored before canonical addresses (a // path, an http address)', async () => {
        const { h, api } = await start(['https://www.ecb.europa.eu/press/a', 'https://bnm.example/n/1']);
        for (const [title, stored] of [['A', 'http://www.ecb.europa.eu/press/a'], ['B', 'http://bnm.example/n/1']]) {
            const id = (await api.post('/articles', { kind: 'link', title, sourceUrl: `https://placeholder.example/${title}` })).body.id;
            const rec = (await h.plugin.store.getArticle(id))!;
            await h.plugin.store.saveArticle({ ...rec, sourceUrl: stored, revision: 2 }, {
                create: false, keepRevisions: 5,
                revision: { articleId: id, revision: 2, snapshot: {} as any, createdAt: rec.updatedAt, createdBy: 'test' },
            });
        }
        expect((await api.post('/sources/ecb/fetch')).body).toEqual({ fetched: 2, added: 0, skipped: 2 });
    });

    it('creating or updating an article stores sourceUrl canonical and answers 409 for a canonical twin', async () => {
        const { api } = await start([]);
        const a = await api.post('/articles', { kind: 'link', title: 'A', sourceUrl: 'http://Example.org//x#top' });
        expect(a.body.sourceUrl).toBe('https://example.org/x');
        expect((await api.post('/articles', { kind: 'link', title: 'B', sourceUrl: 'https://example.org//x' })).status).toBe(409);
        const b = await api.post('/articles', { kind: 'link', title: 'B', sourceUrl: 'https://example.org/y' });
        expect(b.status).toBe(201);
        const clash = await api.put(`/articles/${b.body.id}`, { sourceUrl: 'http://example.org/x' });
        expect(clash.status).toBe(409);
        const ok = await api.put(`/articles/${b.body.id}`, { sourceUrl: 'http://example.org//z' });
        expect(ok.body.sourceUrl).toBe('https://example.org/z');
    });
});
