/**
 * Import options (spec 2026-12-16): the source fields (validation, storage), the importer (future dates, age, URL patterns,
 * image fallback, the import hook), `background: false`, and the public API (`source`, multi-value taxonomy, `match`, `languageFallback`).
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { SqlContentStore, type ContentImportContext, type ContentJobScheduler } from '../../plugins/content/index';
import { ADMIN, PUBLIC, STORES, recordedFeeds, startContent, type Harness } from './content/content-test-helpers';

const FEED = 'https://feeds.example/f.xml';
const NOW = new Date('2026-12-16T12:00:00.000Z');

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

interface FeedItem {
    title: string;
    link: string;
    date?: string;
    description?: string;
    encoded?: string;
}
const rss = (items: FeedItem[]) =>
    `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>t</title>${items
        .map(
            (i) =>
                `<item><title>${i.title}</title><link>${i.link}</link>${i.date ? `<pubDate>${new Date(i.date).toUTCString()}</pubDate>` : ''}` +
                `${i.description ? `<description><![CDATA[${i.description}]]></description>` : ''}${i.encoded ? `<content:encoded><![CDATA[${i.encoded}]]></content:encoded>` : ''}</item>`,
        )
        .join('')}</channel></rss>`;

interface StartOptions {
    feed?: string;
    source?: Record<string, unknown>;
    onImport?: (ctx: ContentImportContext) => void | Promise<void>;
    background?: boolean;
    jobs?: ContentJobScheduler;
}

async function start(kind: (typeof STORES)[number], options: StartOptions = {}) {
    const recorded = recordedFeeds({ [FEED]: options.feed ?? rss([]) });
    const h = await startContent(kind, {
        jobs: options.jobs,
        configure: (b) => {
            b.setFetcher(recorded.fetcher as any);
            if (options.onImport) b.onImport(options.onImport);
            if (options.background === false) b.background(false);
            if (options.source) b.addSource({ id: 's1', name: 'S1', feedUrl: FEED, requireApproval: false, language: 'en', ...options.source } as any);
        },
    });
    h.clock.now = NOW;
    harnesses.push(h);
    const admin = (path: string) => request(h.cli.app).get(`${ADMIN}${path}`);
    const pub = (path: string) => request(h.cli.app).get(`${PUBLIC}${path}`);
    const fetchNow = async (id = 's1') => (await request(h.cli.app).post(`${ADMIN}/sources/${id}/fetch`).send({})).body;
    return { h, admin, pub, fetchNow };
}

const titles = async (get: (p: string) => request.Test, q = '') => (await get(`/articles?size=100${q}`)).body.items.map((i: any) => i.title).sort();

describe.each(STORES)('content import options on %s', (kind) => {
    describe('source fields', () => {
        it('validates every new field', async () => {
            const { h } = await start(kind);
            const post = (body: object) => request(h.cli.app).post(`${ADMIN}/sources`).send({ name: 'X', feedUrl: FEED, ...body });
            const bad = async (body: object, field: string) => {
                const res = await post(body);
                expect(res.status, JSON.stringify(body)).toBe(400);
                expect(res.body.field).toBe(field);
            };
            await bad({ excludeUrlPatterns: Array.from({ length: 21 }, (_, i) => `p${i}`) }, 'excludeUrlPatterns');
            await bad({ excludeUrlPatterns: ['x'.repeat(201)] }, 'excludeUrlPatterns');
            await bad({ excludeUrlPatterns: 'a' }, 'excludeUrlPatterns');
            await bad({ maxAgeDays: 0 }, 'maxAgeDays');
            await bad({ maxAgeDays: 3651 }, 'maxAgeDays');
            await bad({ maxAgeDays: 1.5 }, 'maxAgeDays');
            await bad({ shortName: 'x'.repeat(33) }, 'shortName');
            await bad({ color: 'red' }, 'color');
            await bad({ color: '#12345' }, 'color');
            await bad({ website: 'ftp://x.y' }, 'website');
            await bad({ website: `https://x.y/${'a'.repeat(300)}` }, 'website');
            await bad({ group: '-bad' }, 'group');
            await bad({ group: 'a'.repeat(65) }, 'group');
            const ok = await post({ id: 'ok', excludeUrlPatterns: ['/video/', '/Live'], maxAgeDays: 3650, shortName: 'ECB', color: '#0A1b2C', website: 'https://ecb.example', group: 'ecb.main' });
            expect(ok.status).toBe(201);
        });

        it('stores them (create, update, clear, defaults) and keeps code sources in step', async () => {
            const { h, admin } = await start(kind, { source: { excludeUrlPatterns: ['/x/'], maxAgeDays: 30, shortName: 'S', color: '#112233', website: 'https://s.example', group: 'g' } });
            expect((await admin('/sources/s1')).body).toMatchObject({ excludeUrlPatterns: ['/x/'], maxAgeDays: 30, shortName: 'S', color: '#112233', website: 'https://s.example', group: 'g' });
            const created = await request(h.cli.app).post(`${ADMIN}/sources`).send({ id: 'plain', name: 'P', feedUrl: FEED });
            expect(created.body).toMatchObject({ excludeUrlPatterns: [], maxAgeDays: null, shortName: null, color: null, website: null, group: null });
            const put = await request(h.cli.app).put(`${ADMIN}/sources/s1`).send({ maxAgeDays: null, shortName: null, group: null, excludeUrlPatterns: ['/a/', '/b/'] });
            expect(put.status).toBe(200);
            expect((await admin('/sources/s1')).body).toMatchObject({ excludeUrlPatterns: ['/a/', '/b/'], maxAgeDays: null, shortName: null, color: '#112233', website: 'https://s.example', group: null });
            const listed = (await admin('/sources')).body.items.find((s: any) => s.id === 's1');
            expect(listed.excludeUrlPatterns).toEqual(['/a/', '/b/']);
            // The store itself round-trips them
            expect(await h.plugin.store.getSource('s1')).toMatchObject({ excludeUrlPatterns: ['/a/', '/b/'], maxAgeDays: null, color: '#112233', website: 'https://s.example' });
        });

        it('refuses a bad field of a code source', async () => {
            await expect(start(kind, { source: { color: 'nope' } })).rejects.toThrow(/color/);
        });
    });

    describe('importer', () => {
        it('clamps a future date to now', async () => {
            const { fetchNow, pub } = await start(kind, {
                source: {},
                feed: rss([
                    { title: 'Future', link: 'https://e.x/future', date: '2026-12-20T00:00:00Z' },
                    { title: 'Past', link: 'https://e.x/past', date: '2026-12-10T00:00:00Z' },
                ]),
            });
            expect((await fetchNow()).added).toBe(2);
            const items = (await pub('/articles')).body.items;
            expect(items.map((i: any) => [i.title, i.publishedAt])).toEqual([
                ['Future', NOW.toISOString()],
                ['Past', '2026-12-10T00:00:00.000Z'],
            ]);
        });

        it('skips items older than maxAgeDays (undated ones stay), without storing them', async () => {
            const { fetchNow, admin } = await start(kind, {
                source: { maxAgeDays: 10 },
                feed: rss([
                    { title: 'Old', link: 'https://e.x/old', date: '2026-12-01T00:00:00Z' },
                    { title: 'Edge', link: 'https://e.x/edge', date: '2026-12-07T00:00:00Z' },
                    { title: 'Undated', link: 'https://e.x/undated' },
                ]),
            });
            expect(await fetchNow()).toMatchObject({ fetched: 3, added: 2, skipped: 1 });
            expect(await titles(admin)).toEqual(['Edge', 'Undated']);
        });

        it('skips links containing an exclude pattern, ignoring case, and does not tombstone them', async () => {
            const { fetchNow, admin, h } = await start(kind, {
                source: { excludeUrlPatterns: ['/VIDEO/', 'live-'] },
                feed: rss([
                    { title: 'V', link: 'https://e.x/video/1' },
                    { title: 'L', link: 'https://e.x/a/Live-blog' },
                    { title: 'N', link: 'https://e.x/news/1' },
                ]),
            });
            expect(await fetchNow()).toMatchObject({ added: 1, skipped: 2 });
            expect(await titles(admin)).toEqual(['N']);
            expect(await h.plugin.store.findBySourceUrl('https://e.x/video/1')).toBeUndefined();
        });

        it('takes the first <img> of the description or content as the cover (absolute http(s), max 700), only with allowImages', async () => {
            const long = `https://e.x/${'a'.repeat(700)}.png`;
            const feed = rss([
                { title: 'D', link: 'https://e.x/d', description: '<p>Hi</p><img src="https://img.example/d.jpg?a=1&amp;b=2" alt="">' },
                { title: 'E', link: 'https://e.x/e', description: 'text', encoded: "<div><img class='x' src='https://img.example/e.png'></div>" },
                { title: 'R', link: 'https://e.x/r', description: '<img src="/relative.png">' },
                { title: 'L', link: 'https://e.x/l', description: `<img src="${long}">` },
                { title: 'N', link: 'https://e.x/n', description: 'no image' },
            ]);
            const on = await start(kind, { source: { allowImages: true }, feed });
            await on.fetchNow();
            const covers = Object.fromEntries((await on.admin('/articles?size=100')).body.items.map((i: any) => [i.title, i.coverUrl]));
            expect(covers).toEqual({ D: 'https://img.example/d.jpg?a=1&b=2', E: 'https://img.example/e.png', R: null, L: null, N: null });
            const off = await start(kind, { source: { allowImages: false }, feed });
            await off.fetchNow();
            expect((await off.admin('/articles?size=100')).body.items.every((i: any) => i.coverUrl === null)).toBe(true);
        });

        it('runs the hook for every new item: it can add terms, or skip', async () => {
            const seen: string[] = [];
            const { fetchNow, admin } = await start(kind, {
                source: { terms: { currencies: ['EUR'] } },
                feed: rss([
                    { title: 'Dollar rises', link: 'https://e.x/usd' },
                    { title: 'Sports', link: 'https://e.x/sport' },
                    { title: 'Plain', link: 'https://e.x/plain' },
                ]),
                onImport: (ctx) => {
                    seen.push(ctx.sourceUrl);
                    expect(ctx.source.id).toBe('s1');
                    expect(ctx.language).toBe('en');
                    expect(ctx.terms.currencies).toEqual(['EUR']);
                    if (/dollar/i.test(ctx.title)) (ctx.terms.currencies as string[]).push('USD');
                    if (ctx.title === 'Sports') ctx.skip = true;
                },
            });
            expect(await fetchNow()).toMatchObject({ added: 2, skipped: 1 });
            expect(seen.sort()).toEqual(['https://e.x/plain', 'https://e.x/sport', 'https://e.x/usd']);
            const byTitle = Object.fromEntries((await admin('/articles?size=100')).body.items.map((i: any) => [i.title, i.terms]));
            expect(byTitle).toEqual({ 'Dollar rises': { currencies: ['EUR', 'USD'] }, Plain: { currencies: ['EUR'] } });
        });

        it('a hook that throws fails that item only and shows in the source', async () => {
            const { fetchNow, admin } = await start(kind, {
                source: {},
                feed: rss([
                    { title: 'Boom', link: 'https://e.x/boom' },
                    { title: 'Fine', link: 'https://e.x/fine' },
                ]),
                onImport: (ctx) => {
                    if (ctx.title === 'Boom') throw new Error('bad hook');
                },
            });
            const result = await fetchNow();
            expect(result).toMatchObject({ fetched: 2, added: 1, skipped: 1, failed: 1 });
            expect(result.error).toBeUndefined();
            expect(await titles(admin)).toEqual(['Fine']);
            expect((await admin('/sources/s1')).body.lastError).toMatch(/1 item\(s\) failed.*bad hook/);
        });
    });

    describe('background', () => {
        it('false registers no jobs and starts no timer; fetch now still imports', async () => {
            const registered: string[] = [];
            const jobs: ContentJobScheduler = { register: (_job, options) => (registered.push(options.id!), options.id!) };
            const feed = rss([{ title: 'One', link: 'https://e.x/1' }]);
            const off = await start(kind, { source: {}, feed, jobs, background: false });
            expect(registered).toEqual([]);
            expect(await off.fetchNow()).toMatchObject({ added: 1 });
            // A source created later gets no job either
            await request(off.h.cli.app).post(`${ADMIN}/sources`).send({ id: 'late', name: 'L', feedUrl: FEED });
            expect(registered).toEqual([]);
            // The default registers them
            await start(kind, { source: {}, feed, jobs });
            expect(registered.sort()).toEqual(['content-import:s1', 'content-publish-scheduled']);
        });
    });

    describe('public API', () => {
        const seedSources = async (h: Harness) => {
            const store = h.plugin.store;
            const mk = (id: string, extra: object) => h.plugin.service.upsertCodeSources([{ id, name: id.toUpperCase(), feedUrl: FEED, ...extra } as any]);
            await mk('bbc-en', { language: 'en', group: 'bbc', shortName: 'BBC', color: '#bb1919', website: 'https://bbc.example' });
            await mk('bbc-ro', { language: 'ro', group: 'bbc' });
            await mk('bbc-ru', { language: 'ru', group: 'bbc' });
            await mk('solo-ru', { language: 'ru' });
            await mk('duo-a', { language: 'de', group: 'duo' });
            await mk('duo-b', { language: 'fr', group: 'duo' });
            await mk('nolang', { language: null });
            const add = async (title: string, sourceId: string | null, language: string, terms: Record<string, string[]> = {}) => {
                const now = NOW.toISOString();
                await store.saveArticle(
                    {
                        id: `${title}-id`, kind: 'link', slug: title.toLowerCase().replace(/\s/g, '-'), title, excerpt: null, body: null, sourceUrl: `https://e.x/${title}`, sourceId, coverUrl: null, language, authors: [],
                        status: 'published', publishAt: null, publishedAt: now, createdAt: now, updatedAt: now, createdBy: null, updatedBy: null, metaTitle: null, metaDescription: null, canonicalUrl: null, ogImageUrl: null,
                        commentsMode: 'open', commentCount: 0, revision: 1, categories: [], tags: [], terms,
                    },
                    { create: true, keepRevisions: 5 },
                );
            };
            await add('BBC EN', 'bbc-en', 'en', { currency: ['MDL'], country: ['MD'] });
            await add('BBC RO', 'bbc-ro', 'ro', { currency: ['EUR'] });
            await add('BBC RU', 'bbc-ru', 'ru', { country: ['RO'] });
            await add('Solo RU', 'solo-ru', 'ru');
            await add('Duo A', 'duo-a', 'de');
            await add('Duo B', 'duo-b', 'fr');
            await add('Own EN', null, 'en');
            await add('Own RO', null, 'ro');
            await add('No Lang', 'nolang', 'en');
        };

        it('returns the source block of imported articles (list and single), null otherwise', async () => {
            const { h, pub } = await start(kind);
            await seedSources(h);
            const items = (await pub('/articles?size=100')).body.items;
            const by = (t: string) => items.find((i: any) => i.title === t);
            expect(by('BBC EN').source).toEqual({ id: 'bbc-en', name: 'BBC-EN', shortName: 'BBC', color: '#bb1919', website: 'https://bbc.example' });
            expect(by('BBC RO').source).toEqual({ id: 'bbc-ro', name: 'BBC-RO', shortName: null, color: null, website: null });
            expect(by('Own EN').source).toBeNull();
            expect((await pub('/articles/bbc-en')).body.source).toMatchObject({ id: 'bbc-en', shortName: 'BBC' });
            expect((await pub('/articles/own-en')).body.source).toBeNull();
            // A deleted source leaves null
            await h.plugin.store.deleteSource('bbc-ro');
            expect((await pub('/articles/bbc-ro')).body.source).toBeNull();
        });

        it('accepts several taxonomy values (OR) and match=any|all, 400 on another match', async () => {
            const { h, pub } = await start(kind);
            await seedSources(h);
            expect(await titles(pub, '&taxonomy.currency=MDL,EUR')).toEqual(['BBC EN', 'BBC RO']);
            expect(await titles(pub, '&taxonomy.currency=mdl')).toEqual(['BBC EN']);
            expect(await titles(pub, '&taxonomy.currency=MDL,EUR&taxonomy.country=RO')).toEqual([]);
            expect(await titles(pub, '&taxonomy.currency=MDL,EUR&taxonomy.country=RO&match=all')).toEqual([]);
            expect(await titles(pub, '&taxonomy.currency=MDL,EUR&taxonomy.country=RO&match=any')).toEqual(['BBC EN', 'BBC RO', 'BBC RU']);
            const res = await pub('/articles?match=bad');
            expect(res.status).toBe(400);
            expect(res.body.field).toBe('match');
        });

        it('languageFallback: per group the sources of the language, else the fallback, else the first; ungrouped articles by language', async () => {
            const { h, pub } = await start(kind);
            await seedSources(h);
            // ro: bbc has ro; solo-ru has neither ro nor en, so its own first source; duo neither: duo-a; own articles by language
            expect(await titles(pub, '&language=ro&languageFallback=en')).toEqual(['BBC RO', 'Duo A', 'No Lang', 'Own RO', 'Solo RU']);
            // en: bbc has en; duo has none, fallback fr gives duo-b; Own EN
            expect(await titles(pub, '&language=en&languageFallback=fr')).toEqual(['BBC EN', 'Duo B', 'No Lang', 'Own EN', 'Solo RU']);
            // pt with fallback ru: bbc-ru, solo-ru, duo-a (first); no own pt article
            expect(await titles(pub, '&language=pt&languageFallback=ru')).toEqual(['BBC RU', 'Duo A', 'No Lang', 'Solo RU']);
            // Without the fallback: the plain language filter
            expect(await titles(pub, '&language=ro')).toEqual(['BBC RO', 'Own RO']);
            // The fallback alone does nothing
            expect((await titles(pub, '&languageFallback=en')).length).toBe(9);
        });
    });
});

describe('upgrading a database from before the import options', () => {
    it('adds the source columns (migration 2) and reads old rows as defaults', async () => {
        const db = new Database(':memory:');
        // The ContentSources table as it was before: no new columns, one row
        db.exec(`CREATE TABLE "QcliContentSources" ("Id" TEXT NOT NULL, "Name" TEXT NOT NULL, "FeedUrl" TEXT NOT NULL, "Enabled" INTEGER NOT NULL, "RequireApproval" INTEGER NOT NULL, "SummaryLength" INTEGER NOT NULL,
            "AllowImages" INTEGER NOT NULL, "Language" TEXT NULL, "Terms" TEXT NOT NULL, "Categories" TEXT NOT NULL, "IntervalMinutes" INTEGER NOT NULL, "LastFetchedAt" TEXT NULL, "LastError" TEXT NULL, CONSTRAINT "PK_QcliContentSources" PRIMARY KEY ("Id"))`);
        db.exec(`INSERT INTO "QcliContentSources" VALUES ('old', 'Old', 'https://f.x/o', 1, 1, 300, 0, 'en', '{}', '[]', 60, NULL, NULL)`);
        const connection = sqliteConnection(db);
        const store = new SqlContentStore({ connection });
        await store.ready;
        expect(await store.getSource('old')).toMatchObject({ excludeUrlPatterns: [], maxAgeDays: null, shortName: null, color: null, website: null, group: null });
        await store.saveSource({ ...(await store.getSource('old'))!, group: 'g', maxAgeDays: 5, excludeUrlPatterns: ['/x'] });
        expect(await store.getSource('old')).toMatchObject({ group: 'g', maxAgeDays: 5, excludeUrlPatterns: ['/x'] });
        // A second store on the same database applies nothing again
        const again = new SqlContentStore({ connection });
        await again.ready;
        expect((await again.getSource('old'))!.group).toBe('g');
        db.close();
    });
});

describe.each(STORES)('content import on start on %s', (kind) => {
    const runOnStartOf = async (importOnStart: boolean | undefined) => {
        const seen: Record<string, boolean | undefined> = {};
        const jobs: ContentJobScheduler = { register: (_job, options) => ((seen[options.id!] = options.runOnStart), options.id!) };
        const recorded = recordedFeeds({ [FEED]: rss([]) });
        const h = await startContent(kind, {
            jobs,
            configure: (b) => {
                b.setFetcher(recorded.fetcher as any);
                if (importOnStart !== undefined) b.importOnStart(importOnStart);
                b.addSource({ id: 's1', name: 'S1', feedUrl: FEED, language: 'en' } as any);
            },
        });
        harnesses.push(h);
        return seen;
    };

    it('registers the import jobs with run-on-start when true, unchanged when false', async () => {
        expect((await runOnStartOf(true))['content-import:s1']).toBe(true);
        expect((await runOnStartOf(false))['content-import:s1']).toBeUndefined();
        expect((await runOnStartOf(undefined))['content-import:s1']).toBeUndefined();
    });

    it('without a jobs registry runs the first import at start only when true', async () => {
        const run = async (on: boolean) => {
            const recorded = recordedFeeds({ [FEED]: rss([{ title: 'One', link: 'https://e.x/1' }]) });
            const h = await startContent(kind, {
                configure: (b) => {
                    b.setFetcher(recorded.fetcher as any);
                    if (on) b.importOnStart();
                    b.addSource({ id: 's1', name: 'S1', feedUrl: FEED, requireApproval: false, language: 'en' } as any);
                },
            });
            harnesses.push(h);
            await new Promise((r) => setTimeout(r, 100));
            return (await request(h.cli.app).get(`${PUBLIC}/articles?size=100`)).body.total ?? 0;
        };
        expect(await run(true)).toBe(1);
        expect(await run(false)).toBe(0);
    });

    it('answers of the public comment list always send Vary: Authorization, Cookie', async () => {
        const h = await startContent(kind, { configure: (b) => b.addSource({ id: 's1', name: 'S1', feedUrl: FEED } as any) });
        harnesses.push(h);
        const res = await request(h.cli.app).get(`${PUBLIC}/articles/nope/comments`);
        expect(res.headers.vary ?? '').toMatch(/Authorization/i);
        expect(res.headers.vary ?? '').toMatch(/Cookie/i);
    });
});
