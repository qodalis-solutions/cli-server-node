/**
 * THE CONTRACT, part 16 (batch 16 rules 16a-16g; the ports copy them).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { scanRegions } from '../../plugins/site/regions';
import { siteMigrations } from '../../plugins/site/sql-store';
import { createContentSiteSource } from '../../plugins/content/site-source';
import { ContentError } from '../../plugins/content/model';
import { api, engine, publish, startSite, STORES, type Harness } from './site/site-test-helpers';

const docOf = (...blocks: unknown[]) => ({ version: 1, blocks });

describe('16a regions are scanned in linear time and a malformed marker is refused', () => {
    it('16a a 2 MB page of unclosed or repeated markers is judged in well under a second; well-formed regions are found; every malformed marker has an error', () => {
        const big = 2 * 1024 * 1024;
        const started = Date.now();
        for (const page of ['<!--qs:list {'.repeat(big / 13), '<!--qs:'.repeat(big / 7), '<!--qs:list {"a":1}-->'.repeat(big / 22), 'x<!--qs:item {'.repeat(big / 14)]) scanRegions(page);
        expect(Date.now() - started).toBeLessThan(1500);
        const ok = scanRegions('a<!--qs:list {"collection":"c/d"}-->b<!--qs:item {"collection":"e/f"}-->');
        expect(ok.error).toBeUndefined();
        expect(ok.regions.map((r) => [r.kind, r.json])).toEqual([['list', '{"collection":"c/d"}'], ['item', '{"collection":"e/f"}']]);
        for (const bad of ['<!--qs:list {', '<!--qs:list {"a":1}', '<!--qs:list []-->', '<!--qs:list {not json}-->', '<!--qs:list{}-->']) expect([bad, !!scanRegions(bad).error]).toEqual([bad, true]);
        expect(scanRegions('<!-- a comment --> <!--qs ... --><!--qs:each--><!--/qs:each--><!--qs:if x--><!--qs:pager--><!--qs:empty-->').regions).toEqual([]);
        expect(scanRegions('<!--qs:each--><!--qs:grid {}-->').error).toBeUndefined();
    });
});

describe.each(STORES)('site contract 16 (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async () => {
        h = await startSite(kind);
        return api(h);
    };

    it('16a an uploaded build whose page has an unclosed or malformed region marker is 400 invalid_build', async () => {
        const a = await start();
        const site = await a.site();
        const bundleRes = await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId], unpublish: [] });
        const built = engine.buildSite(bundleRes.body.bundle);
        const send = (suffix: string) =>
            a.post(`/sites/${site.id}/versions`, {
                stamp: bundleRes.body.stamp, publish: [site.homePageId], unpublish: [], routes: built.routes,
                files: built.files.map((f: any) => (f.path === '/' ? { ...f, content: f.content.replace('</body>', `${suffix}</body>`) } : f)),
            });
        for (const bad of ['<!--qs:list {', '<!--qs:list {"collection":"a/b"}', '<!--qs:item []-->', '<!--qs:list{}-->']) {
            const res = await send(bad);
            expect([bad, res.status, res.body.code]).toEqual([bad, 400, 'invalid_build']);
        }
        expect((await send('<!--qs:list {"collection":"a/b"}-->')).status).toBe(201);
    });

    it('16e item pages: two creates of an item page under one parent at the same moment give one 201 and one 409 item_page_exists', async () => {
        const a = await start();
        const site = await a.site();
        const parent = await a.page(site.id, { title: 'P', slug: 'p' });
        const store = h.plugin.service.store;
        // an item page needs an offered collection: the data set route is not needed, the form collection is
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'G', fields: [{ name: 'who', label: 'Who', type: 'text' }], publicFields: ['who'] })).body;
        const itemCollection = `forms/${form.id.toLowerCase()}`;
        const make = (slug: string) => a.agent.post(`/api/v1/qd/site/sites/${site.id}/pages`).send({ title: slug, slug, parentId: parent.id, kind: 'item', itemCollection });
        const results = await Promise.all([make('one'), make('two'), make('three')]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
        expect(results.filter((r) => r.status === 409).every((r) => r.body.code === 'item_page_exists')).toBe(true);
        expect((await store.listPages(site.id)).filter((p) => p.kind === 'item' && p.parentId === parent.id)).toHaveLength(1);
    });

    it('16f an external redirect target must start with http:// or https:// as written: http:evil.com and https:/evil.com are 400 invalid on toPath; a path or an absolute URL is fine', async () => {
        const a = await start();
        const site = await a.site();
        for (const toPath of ['http:evil.com', 'https:/evil.com', 'HTTP:evil.com', 'ftp://x.example/', 'javascript:alert(1)', '//evil.com', 'evil.com']) {
            const res = await a.post(`/sites/${site.id}/redirects`, { fromPath: '/old', toPath });
            expect([toPath, res.status, res.body.field]).toEqual([toPath, 400, 'toPath']);
        }
        for (const [fromPath, toPath] of [['/a', '/b'], ['/c', 'https://ok.example/x'], ['/d', 'HTTP://ok.example/y']]) expect((await a.post(`/sites/${site.id}/redirects`, { fromPath, toPath })).status).toBe(201);
    });

    it('16g the Location of an external redirect is the WHATWG serialisation: punycode host, percent-encoded path', async () => {
        const a = await start();
        const site = await a.site();
        await publish(a, site.id, [site.homePageId]);
        await a.post(`/sites/${site.id}/redirects`, { fromPath: '/books', toPath: 'https://bücher.example/päth?q=ä' });
        const res = await h.http().get('/demo/books');
        expect([res.status, res.headers.location]).toEqual([301, 'https://xn--bcher-kva.example/p%C3%A4th?q=%C3%A4']);
    });

    it('16c a drop during a listing or while the allowed map is worked out is not lost, and the listing of a source is one call at a time', async () => {
        let calls = 0;
        let listed = [{ id: 'one', label: 'One', fields: [{ name: 'a', label: 'A', type: 'text' }] }];
        const source = {
            id: 'slow',
            label: 'Slow',
            collections: async () => {
                calls++;
                const answer = listed;
                await new Promise((r) => setTimeout(r, 40));
                return answer;
            },
            rows: async () => [],
        };
        const services = { get: (n: string) => (n === 'site.sources:slow' ? source : undefined), names: (p = '') => ['site.sources:slow'].filter((n) => n.startsWith(p)), set() {} };
        h = await startSite(kind, { configure: (b) => b.useServices(services as any).dataCacheSeconds(30) });
        const a = api(h);
        const site = await a.site();
        await a.put(`/sites/${site.id}`, { dataCollections: ['slow/one', 'slow/two'] });
        const data = h.plugin.service.data;
        const record = (await h.plugin.service.store.getSite(site.id))!;
        const first = [data.allowed(record), data.allowed(record), data.allowed(record)];
        await new Promise((r) => setTimeout(r, 10));
        data.invalidate('slow');
        listed = [...listed, { id: 'two', label: 'Two', fields: [{ name: 'a', label: 'A', type: 'text' }] }];
        const answers = await Promise.all(first);
        expect(answers.map((m) => [...m.keys()].filter((k) => k.startsWith('slow/')))).toEqual([['slow/one'], ['slow/one'], ['slow/one']]);
        expect(calls).toBe(1);
        // the old answers were not kept: the next call sees the new listing
        const after = await data.allowed(record);
        expect([...after.keys()].filter((k) => k.startsWith('slow/')).sort()).toEqual(['slow/one', 'slow/two']);
    });
});

describe('16b SQL Server columns are 2x the validated length (nvarchar counts UTF-16 units)', () => {
    it('16b every text column validated in code points is at least 2x its limit wide on SQL Server; the third migration step alters existing tables, only on SQL Server, and can run again', async () => {
        const sql: string[] = [];
        const session = { dialect: 'mssql', query: async () => [], exec: async (s: string) => void sql.push(s) };
        const steps = await siteMigrations().load();
        expect(steps.map((s: any) => s.id)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
        for (const step of steps) await step.up(session as any);
        const ddl = sql.join('\n');
        const width = (table: string, column: string): number => {
            const create = new RegExp(`CREATE TABLE [^\\n]*${table}[^\\n]*`).exec(ddl)?.[0] ?? '';
            const m = new RegExp(`\\[${column}\\] nvarchar\\((\\d+|max)\\)`).exec(create) ?? new RegExp(`"${column}" nvarchar\\((\\d+|max)\\)`).exec(create);
            if (!m) throw new Error(`no column ${table}.${column}`);
            return m[1] === 'max' ? Infinity : Number(m[1]);
        };
        const limits: Array<[string, string, number]> = [
            ['SiteSites', 'Name', 200], ['SiteSites', 'Title', 200], ['SiteSites', 'Description', 500], ['SiteSites', 'BaseUrl', 500], ['SiteSites', 'Language', 35],
            ['SitePages', 'Title', 200], ['SitePages', 'Slug', 100], ['SitePages', 'SeoTitle', 200], ['SitePages', 'SeoDescription', 500], ['SitePages', 'SeoCanonicalUrl', 700], ['SitePages', 'CreatedBy', 200], ['SitePages', 'UpdatedBy', 200],             ['SiteRevisions', 'CreatedBy', 200], ['SiteMenus', 'Name', 100],
            ['SiteForms', 'Name', 100], ['SiteForms', 'SubmitLabel', 60], ['SiteForms', 'SuccessMessage', 500], ['SiteForms', 'ErrorMessage', 500], ['SiteForms', 'ConsentLabel', 300],
            ['SiteMedia', 'Alt', 500], ['SiteMedia', 'CreatedBy', 200], ['SiteVersions', 'Note', 500], ['SiteVersions', 'CreatedBy', 200], ['SiteRedirects', 'ToPath', 700],
            ['SiteDatasets', 'Name', 100], ['SiteDatasets', 'Source', 100],
        ];
        for (const [table, column, limit] of limits) {
            const w = width(table, column);
            // ASCII-validated columns (ids, hashes, content types, language tags) may be exactly the limit; free text is 2x
            const free = !['Language', 'Slug', 'ItemCollection', 'Source'].includes(column);
            expect([table, column, w >= (free ? limit * 2 : limit)]).toEqual([table, column, true]);
        }
        expect(sql.some((s) => /ADD \[?"?ItemCollection\]?"? nvarchar\(400\)/.test(s))).toBe(true);
        // on tables that exist (every table and column is there) the third step alters each free-text column to the new width; run twice it gives the same statements
        const altered: string[][] = [];
        for (let run = 0; run < 2; run++) {
            const list: string[] = [];
            await steps[2].up({ dialect: 'mssql', query: async () => [{ x: 1 }], exec: async (q: string) => void list.push(q) } as any);
            altered.push(list);
        }
        expect(altered[0]).toEqual(altered[1]);
        expect(altered[0].length).toBeGreaterThan(20);
        expect(altered[0].every((s) => /ALTER COLUMN .* nvarchar\((400|1000|1400)\)( COLLATE \S+)? (NOT )?NULL$/.test(s))).toBe(true);
        expect(altered[0].some((s) => /Name/.test(s) && /nvarchar\(400\) NOT NULL/.test(s))).toBe(true);
        // not on the other dialects
        for (const dialect of ['postgres', 'mysql', 'sqlite']) {
            const other: string[] = [];
            const s2 = { dialect, query: async () => [{ x: 1 }], exec: async (q: string) => void other.push(q) };
            await steps[2].up(s2 as any);
            expect(other).toEqual([]);
        }
    });
});

describe('16d the content source answers "no row" only for an article that is not found', () => {
    it('16d any other failure propagates (the site answers 503 and never caches a 404 for it)', async () => {
        const base = { feedArticles: async () => [], categoryNames: async () => new Map() };
        const missing = createContentSiteSource({ ...base, publicArticleBySlug: async () => { throw new ContentError('article not found', 404); } } as any);
        expect(await missing.get('articles', 'x')).toBeNull();
        const renamed = createContentSiteSource({ ...base, publicArticleBySlug: async () => ({ redirect: 'new' }) } as any);
        expect(await renamed.get('articles', 'x')).toBeNull();
        const down = createContentSiteSource({ ...base, publicArticleBySlug: async () => { throw new Error('database is down'); } } as any);
        await expect(down.get('articles', 'x')).rejects.toThrow('database is down');
        const other = createContentSiteSource({ ...base, publicArticleBySlug: async () => { throw new ContentError('boom', 500); } } as any);
        await expect(other.get('articles', 'x')).rejects.toThrow('boom');
    });
});
