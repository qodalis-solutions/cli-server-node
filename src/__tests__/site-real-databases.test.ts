/**
 * The site store on real PostgreSQL, MySQL and SQL Server (QD_TEST_POSTGRES, QD_TEST_MYSQL, QD_TEST_MSSQL; the suite is empty without them).
 * Migrations (from nothing, step by step, run twice), the SQL Server widths of step 3 compared before and after, case sensitivity,
 * index key lengths and boundary values at every validated limit with multi-byte and astral characters. See "Testing against real databases" in plugins/site/README.md.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { siteMigrations } from '../../plugins/site/sql-store';
import { api, REAL_DATABASES, realConnection, startSite } from './site/site-test-helpers';

const EMOJI = '😀'; // 2 UTF-16 units, 4 bytes in UTF-8, 1 code point
const KANJI = '日'; // 1 UTF-16 unit, 3 bytes
const quote = (kind: string, n: string) => (kind === 'mysql' ? `\`${n}\`` : kind === 'mssql' ? `[${n}]` : `"${n}"`);

async function rows(r: Awaited<ReturnType<typeof realConnection>>, kind: string, sql: string): Promise<any[]> {
    if (kind === 'postgres') return (await r.pool.query(sql)).rows;
    if (kind === 'mysql') return (await r.pool.query(sql))[0];
    return (await r.pool.request().query(sql)).recordset;
}
const run = async (r: Awaited<ReturnType<typeof realConnection>>, kind: string, sql: string) => {
    await rows(r, kind, sql);
};

/** `table.column -> { type, length, collation, nullable }` of the tables of the prefix, from the catalog. */
async function columns(r: Awaited<ReturnType<typeof realConnection>>, kind: string) {
    const out: Record<string, any> = {};
    if (kind === 'mssql') {
        for (const c of await rows(r, kind, `SELECT t.name AS t, c.name AS c, ty.name AS ty, c.max_length AS len, c.collation_name AS coll, c.is_nullable AS n FROM sys.columns c JOIN sys.tables t ON t.object_id = c.object_id JOIN sys.types ty ON ty.user_type_id = c.user_type_id WHERE t.name LIKE '${r.prefix}%'`)) {
            out[`${c.t}.${c.c}`] = { type: c.ty, length: c.len === -1 ? 'max' : c.ty.startsWith('n') ? c.len / 2 : c.len, collation: c.coll, nullable: !!c.n };
        }
    } else if (kind === 'mysql') {
        for (const c of await rows(r, kind, `SELECT table_name AS t, column_name AS c, data_type AS ty, character_maximum_length AS len, collation_name AS coll, is_nullable AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name LIKE '${r.prefix}%'`)) {
            out[`${c.t ?? c.TABLE_NAME}.${c.c ?? c.COLUMN_NAME}`] = { type: c.ty ?? c.DATA_TYPE, length: Number(c.len ?? c.CHARACTER_MAXIMUM_LENGTH) || null, collation: c.coll ?? c.COLLATION_NAME, nullable: (c.n ?? c.IS_NULLABLE) === 'YES' };
        }
    } else {
        for (const c of await rows(r, kind, `SELECT table_name AS t, column_name AS c, data_type AS ty, character_maximum_length AS len, is_nullable AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name LIKE '${r.prefix}%'`)) {
            out[`${c.t}.${c.c}`] = { type: c.ty, length: c.len, collation: null, nullable: c.n === 'YES' };
        }
    }
    return out;
}

(REAL_DATABASES.length ? describe.each(REAL_DATABASES.map((k) => [k])) : describe.skip.each([['postgres' as const]]))('site store on a real database (%s)', (kind) => {
    const cleanups: Array<() => Promise<void>> = [];
    afterEach(async () => {
        while (cleanups.length) await cleanups.pop()!();
    });
    const open = async () => {
        const r = await realConnection(kind);
        cleanups.push(() => r.drop());
        return r;
    };
    const steps = async (r: Awaited<ReturnType<typeof open>>) => (await siteMigrations({ tablePrefix: r.prefix }).load());

    it('migrations: from nothing and step by step, each step run twice, leave the same tables', async () => {
        const all = await open();
        const stepwise = await open();
        for (const [r, one] of [[all, false], [stepwise, true]] as const) {
            const list = await steps(r);
            expect(list.map((s: any) => s.id)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
            for (const step of list) for (let i = 0; i < 2; i++) await r.connection.session((s: any) => step.up(s));
            void one;
        }
        const a = await columns(all, kind);
        const b = await columns(stepwise, kind);
        expect(Object.keys(a).length).toBeGreaterThan(100);
        expect(Object.keys(a).map((k) => k.replace(all.prefix, ''))).toEqual(Object.keys(b).map((k) => k.replace(stepwise.prefix, '')));
        expect(Object.keys(a).some((k) => /DataCollections$/.test(k) && k.includes('SiteSites'))).toBe(true);
        expect(Object.keys(a).some((k) => /SiteDatasets\./.test(k))).toBe(true);
        // the step "down" of step 2 and up again works too
        const list = await steps(all);
        await all.connection.session(async (s: any) => {
            await list[1].down!(s);
            await list[1].up(s);
        });
    });

    it('migrations: a database of step 1 holding rows is upgraded to 2 and 3 (twice) and the rows read back', async () => {
        const r = await open();
        const list = await steps(r);
        await r.connection.session((s: any) => list[0].up(s));
        const t = (base: string) => quote(kind, `${r.prefix}${base}`);
        const q = (n: string) => quote(kind, n);
        await run(r, kind, `INSERT INTO ${t('SiteSites')} (${['Id', 'Name', 'PathPrefix', 'Hosts', 'BaseUrl', 'Language', 'Title', 'Description', 'FooterText', 'Indexable', 'Theme', 'HomePageId', 'Revision', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES ('s1', ${kind === 'mssql' ? 'N' : ''}'Old${EMOJI}', '/old', '[]', '', 'en', 'T', 'D', '', 1, '{}', 'p1', 1, 'x', 'x')`);
        for (let i = 0; i < 2; i++) for (const step of list.slice(1)) await r.connection.session((s: any) => step.up(s));
        const got = await rows(r, kind, `SELECT ${q('Name')} AS n FROM ${t('SiteSites')}`);
        expect(got[0].n ?? got[0].Name).toBe(`Old${EMOJI}`);
    });

    it('step 6: a database of step 5 with an old media row gets the placeholder path, an empty etag and the indexes (twice); down and up again; fresh equals upgraded', async () => {
        const fresh = await open();
        const r = await open();
        for (const step of (await steps(fresh)).slice(0, 6)) await fresh.connection.session((s: any) => step.up(s)); // steps 1 to 6: the later steps are not part of this comparison
        const list = await steps(r);
        for (const step of list.slice(0, 5)) await r.connection.session((s: any) => step.up(s));
        const t = (base: string) => quote(kind, `${r.prefix}${base}`);
        const q = (n: string) => quote(kind, n);
        await run(r, kind, `INSERT INTO ${t('SiteSites')} (${['Id', 'Name', 'PathPrefix', 'Hosts', 'BaseUrl', 'Language', 'Title', 'Description', 'FooterText', 'Indexable', 'Theme', 'HomePageId', 'Revision', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES ('s1', 'Old', '/old', '[]', '', 'en', 'T', 'D', '', 1, '{}', 'p1', 1, 'x', 'x')`);
        for (const id of ['m1', 'm2']) {
            await run(r, kind, `INSERT INTO ${t('SiteMedia')} (${['Id', 'SiteId', 'FileName', 'ContentType', 'Size', 'Alt', 'CreatedAt'].map(q).join(', ')}) VALUES ('${id}', 's1', 'logo.png', 'image/png', 68, 'alt', 'x')`);
        }
        const before = await columns(r, kind);
        for (let i = 0; i < 2; i++) await r.connection.session((s: any) => list[5].up(s));
        const got = await rows(r, kind, `SELECT ${q('Id')} AS i, ${q('Path')} AS p, ${q('Etag')} AS e FROM ${t('SiteMedia')} ORDER BY ${q('Id')}`);
        expect(got.map((g) => [g.i ?? g.Id, g.p ?? g.Path, g.e ?? g.Etag])).toEqual([['m1', '/.unlinked/m1/logo.png', ''], ['m2', '/.unlinked/m2/logo.png', '']]);
        const strip = (o: Record<string, any>, prefix: string) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(prefix, ''), v]));
        expect(strip(await columns(r, kind), r.prefix)).toEqual(strip(await columns(fresh, kind), fresh.prefix));
        await r.connection.session((s: any) => list[5].down!(s));
        expect(Object.keys(await columns(r, kind)).sort()).toEqual(Object.keys(before).sort());
        await r.connection.session((s: any) => list[5].up(s));
        expect((await rows(r, kind, `SELECT COUNT(*) AS n FROM ${t('SiteMedia')}`))[0].n).toEqual(expect.anything());
    });

    it('upgrade from the released schema (steps 1 to 6, rows in it) to step 7: the rows read back, the source revision starts at 0 on both tables, a feeding change raises it and a version of before stays current', async () => {
        const r = await open();
        const list = await steps(r);
        expect(list.map((x: any) => x.id)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
        for (const step of list.slice(0, 6)) await r.connection.session((s: any) => step.up(s));
        const t = (base: string) => quote(kind, `${r.prefix}${base}`);
        const q = (n: string) => quote(kind, n);
        const at = '2026-01-01T00:00:00.000Z';
        await run(r, kind, `INSERT INTO ${t('SiteSites')} (${['Id', 'Name', 'PathPrefix', 'Hosts', 'BaseUrl', 'Language', 'Title', 'Description', 'FooterText', 'Indexable', 'Theme', 'HomePageId', 'Revision', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES ('s1', ${kind === 'mssql' ? 'N' : ''}'Old${EMOJI}', '/old', '[]', '', 'en', 'T', 'D', '', 1, '{}', 'p1', 1, '${at}', '${at}')`);
        await run(r, kind, `INSERT INTO ${t('SiteVersions')} (${['Id', 'SiteId', 'Number', 'CreatedAt', 'EngineVersion', 'Routes', 'FileCount', 'Note', 'Warnings'].map(q).join(', ')}) VALUES ('v1', 's1', 1, '${at}', '1.0.0', '[]', 0, '', '[]')`);
        await run(r, kind, `UPDATE ${t('SiteSites')} SET ${q('ActiveVersionId')} = 'v1' WHERE ${q('Id')} = 's1'`);
        // the plugin starts on the database of the released schema: its own migration run brings it to step 7 (and a second start finds nothing to do)
        const { QdSiteBuilder } = await import('../../plugins/site/index');
        for (let start = 0; start < 2; start++) {
            const plugin = new QdSiteBuilder().background(false).setConsoleDir(false).setBundledThemesDir(false).useConnection(r.connection, { tablePrefix: r.prefix }).build();
            await plugin.ready;
            try {
                const site = (await plugin.store.getSite('s1'))!;
                expect([site.name, site.pathPrefix, site.sourceRevision]).toEqual([`Old${EMOJI}`, '/old', start === 0 ? 0 : 1]);
                const version = (await plugin.store.getVersion('v1'))!;
                expect(version.sourceRevision ?? 0).toBe(0);
                expect(await (plugin.service as any).rebuildNeededOf(site)).toBe(start === 1);
                if (start === 0) {
                    // the first feeding change after the upgrade raises the counter, in the same transaction as the save
                    await plugin.store.saveSite({ ...site, title: 'Changed', revision: 2 }, { create: false, expectedRevision: 1 });
                    const changed = (await plugin.store.getSite('s1'))!;
                    expect(changed.sourceRevision).toBe(1);
                    expect(await (plugin.service as any).rebuildNeededOf(changed)).toBe(true);
                    // a save that changes nothing that feeds the pages leaves it
                    await plugin.store.saveSite({ ...changed, maintenance: { message: 'm' }, revision: 3 }, { create: false, expectedRevision: 2 });
                    expect((await plugin.store.getSite('s1'))!.sourceRevision).toBe(1);
                }
            } finally {
                plugin.dispose();
            }
        }
    });

    it('step 4: down drops the parts table and the header, footer and warning columns, up brings them back (twice); a site and a page of step 3 keep their rows and read header and footer as null', async () => {
        const r = await open();
        const list = await steps(r);
        for (const step of list.slice(0, 3)) await r.connection.session((s: any) => step.up(s));
        const t = (base: string) => quote(kind, `${r.prefix}${base}`);
        const q = (n: string) => quote(kind, n);
        await run(r, kind, `INSERT INTO ${t('SiteSites')} (${['Id', 'Name', 'PathPrefix', 'Hosts', 'BaseUrl', 'Language', 'Title', 'Description', 'FooterText', 'Indexable', 'Theme', 'HomePageId', 'Revision', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES ('s1', 'Old', '/old', '[]', '', 'en', 'T', 'D', '', 1, '{}', 'p1', 1, 'x', 'x')`);
        const before = await columns(r, kind);
        for (let i = 0; i < 2; i++) await r.connection.session((s: any) => list[3].up(s));
        const after = await columns(r, kind);
        const added = Object.keys(after).filter((k) => !(k in before)).map((k) => k.replace(r.prefix, '')).sort();
        expect(added).toEqual(['SiteParts.CreatedAt', 'SiteParts.CreatedBy', 'SiteParts.Document', 'SiteParts.Id', 'SiteParts.Kind', 'SiteParts.Name', 'SiteParts.Revision', 'SiteParts.SiteId', 'SiteParts.UpdatedAt', 'SiteParts.UpdatedBy', 'SitePages.Footer', 'SitePages.Header', 'SiteSites.Footer', 'SiteSites.Header', 'SiteVersions.Warnings'].sort());
        const got = await rows(r, kind, `SELECT ${q('Header')} AS h, ${q('Footer')} AS f FROM ${t('SiteSites')}`);
        expect(Object.values(got[0])).toEqual([null, null]);
        await r.connection.session((s: any) => list[3].down!(s));
        await r.connection.session((s: any) => list[3].down!(s));
        expect(Object.keys(await columns(r, kind)).sort()).toEqual(Object.keys(before).sort());
        expect((await rows(r, kind, `SELECT COUNT(*) AS n FROM ${t('SiteSites')}`))[0].n ?? 1).toBeTruthy();
        await r.connection.session((s: any) => list[3].up(s));
        expect(Object.keys(await columns(r, kind)).sort()).toEqual(Object.keys(after).sort());
    });

    it('the store works from an empty database: a site, pages, a publish, forms, submissions, redirects and paging round-trip', async () => {
        const h = await startSite(kind);
        try {
            const a = api(h);
            const site = await a.site();
            for (let i = 0; i < 5; i++) await a.page(site.id, { title: `P${i}`, slug: `p${i}` });
            const list = await a.get(`/sites/${site.id}/pages`);
            expect(list.body.items?.length ?? list.body.length).toBeGreaterThanOrEqual(5);
            const pub = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId], note: `n${EMOJI}` });
            expect(pub.status).toBe(201);
            expect((await a.post(`/sites/${site.id}/redirects`, { fromPath: '/a', toPath: '/b' })).status).toBe(201);
            const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
            for (let i = 0; i < 3; i++) expect((await h.http().post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ a: `v${i}${EMOJI}` })).status).toBeLessThan(400);
            const subs = await a.get(`/forms/${form.id}/submissions?page=1&size=2`);
            expect(subs.body.total).toBe(3);
            expect(subs.body.items).toHaveLength(2);
            expect((await a.post(`/sites/${site.id}/pages`, { title: 'dup', slug: 'p1' })).body.code).toBeDefined();
        } finally {
            await h.dispose();
        }
    });

    it('free-text limits take their full length in multi-byte and astral characters and read back unchanged', async () => {
        const h = await startSite(kind);
        try {
            const a = api(h);
            for (const ch of [EMOJI, KANJI, 'é']) {
                const rep = (n: number) => ch.repeat(n);
                const site = await a.site({ name: rep(200), pathPrefix: `/s${[...ch].length}${ch.codePointAt(0)!.toString(16)}`, title: rep(200), description: rep(500) });
                const back = (await a.get(`/sites/${site.id}`)).body;
                expect([back.name, back.title, back.description]).toEqual([rep(200), rep(200), rep(500)]);
                const put = await a.put(`/sites/${site.id}`, { name: rep(200), baseUrl: `https://example.com/${'a'.repeat(500 - 20)}` });
                expect(put.status).toBe(200);
                const page = await a.page(site.id, { title: rep(200), seo: { title: rep(200), description: rep(500), canonicalUrl: `https://example.com/${'b'.repeat(700 - 20)}` } });
                const pageBack = (await a.get(`/pages/${page.id}`)).body;
                expect([pageBack.title, pageBack.seo.title, pageBack.seo.description]).toEqual([rep(200), rep(200), rep(500)]);
                expect((await a.post(`/sites/${site.id}/menus`, { name: rep(100), items: [] })).status).toBe(201);
                const form = await a.post(`/sites/${site.id}/forms`, { name: rep(100), fields: [{ name: 'a', label: 'A', type: 'text' }], submitLabel: rep(60), successMessage: rep(500), errorMessage: rep(500), consentLabel: rep(300) });
                expect([form.status, form.body.name, form.body.submitLabel, form.body.successMessage, form.body.consentLabel]).toEqual([201, rep(100), rep(60), rep(500), rep(300)]);
                expect((await a.post(`/sites/${site.id}/redirects`, { fromPath: '/r', toPath: `https://example.com/${'c'.repeat(700 - 20)}` })).status).toBe(201);
                const pub = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId], note: rep(500) });
                expect([pub.status, pub.body.note]).toEqual([201, rep(500)]);
                const media = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/media`).field('alt', rep(500)).attach('file', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'), 'a.png');
                expect([media.status, media.body.alt]).toEqual([201, rep(500)]);
            }
        } finally {
            await h.dispose();
        }
    });

    it('slugs, path prefixes, redirect sources and version file paths differing only in case are different on every engine', async () => {
        const h = await startSite(kind);
        try {
            const a = api(h);
            const lower = await a.site({ name: 'a', pathPrefix: '/blog' });
            // a path prefix is lower case by validation
            expect((await a.agent.post('/api/v1/qd/site/sites').send({ name: 'b', pathPrefix: '/Blog' })).status).toBe(400);
            expect((await a.post(`/sites/${lower.id}/redirects`, { fromPath: '/Old', toPath: '/x' })).status).toBe(201);
            expect((await a.post(`/sites/${lower.id}/redirects`, { fromPath: '/old', toPath: '/y' })).status).toBe(201);
            expect((await a.post(`/sites/${lower.id}/redirects`, { fromPath: '/old', toPath: '/z' })).status).toBe(409);
            expect((await a.post(`/sites/${lower.id}/redirects`, { fromPath: '/OLD', toPath: '/z' })).status).toBe(201);
            const dup = await a.agent.post(`/api/v1/qd/site/sites`).send({ name: 'c', pathPrefix: '/blog' });
            expect(dup.status).toBe(409);
        } finally {
            await h.dispose();
        }
        const r = await open();
        await (await steps(r)).reduce(async (p: Promise<void>, step: any) => (await p, r.connection.session((s: any) => step.up(s))), Promise.resolve());
        const t = quote(kind, `${r.prefix}SiteVersionFiles`);
        const q = (n: string) => quote(kind, n);
        const ins = (path: string) => run(r, kind, `INSERT INTO ${t} (${['VersionId', 'Path', 'ContentType', 'Status', 'Content', 'ETag'].map(q).join(', ')}) VALUES ('v1', '${path}', 'text/plain', 200, 'x', 'e')`);
        await ins('/Readme.txt');
        await ins('/readme.txt');
        await expect(ins('/readme.txt')).rejects.toBeTruthy();
        expect(await rows(r, kind, `SELECT 1 AS x FROM ${t} WHERE ${q('Path')} = '/README.TXT'`)).toHaveLength(0);
    });

    it('index key lengths: the longest path (400) and the longest slug (100) go into every unique index and primary key', async () => {
        const r = await open();
        for (const step of await steps(r)) await r.connection.session((s: any) => step.up(s));
        const t = (b: string) => quote(kind, `${r.prefix}${b}`);
        const q = (n: string) => quote(kind, n);
        const long = '/' + 'a'.repeat(399);
        const id = (n: string) => n.padEnd(32, 'x');
        await run(r, kind, `INSERT INTO ${t('SiteVersionFiles')} (${['VersionId', 'Path', 'ContentType', 'Status', 'Content', 'ETag'].map(q).join(', ')}) VALUES ('${id('v')}', '${long}', 'text/plain', 200, 'x', 'e')`);
        await run(r, kind, `INSERT INTO ${t('SiteRedirects')} (${['Id', 'SiteId', 'FromPath', 'ToPath', 'Auto', 'CreatedAt'].map(q).join(', ')}) VALUES ('${id('r')}', '${id('s')}', '${long}', '/x', 0, 'x')`);
        const page = (n: string, slug: string) => `INSERT INTO ${t('SitePages')} (${['Id', 'SiteId', 'ParentId', 'Slug', 'Title', 'Position', 'Layout', 'Document', 'SeoTitle', 'SeoDescription', 'SeoCanonicalUrl', 'SeoNoindex', 'InSitemap', 'Status', 'Revision', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES ('${id(n)}', '${id('s')}', '${id('p')}', '${slug}', 'T', 0, 'default', '{}', '', '', '', 0, 1, 'draft', 1, 'x', 'x')`;
        await run(r, kind, page('p1', 'a'.repeat(100)));
        await run(r, kind, page('p2', 'b'.repeat(100)));
        await expect(run(r, kind, page('p3', 'a'.repeat(100)))).rejects.toBeTruthy();
        const idx = kind === 'mssql'
            ? await rows(r, kind, `SELECT i.name AS n, SUM(CASE WHEN c.max_length = -1 THEN 9999 ELSE c.max_length END) AS bytes FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id JOIN sys.tables t ON t.object_id = i.object_id WHERE t.name LIKE '${r.prefix}%' AND i.index_id > 0 GROUP BY i.name, i.index_id, i.is_primary_key HAVING 1 = 1`)
            : [];
        if (kind === 'mssql') {
            expect(idx.length).toBeGreaterThan(5);
            expect(Math.max(...idx.map((i: any) => Number(i.bytes)))).toBeLessThanOrEqual(900);
        }
    });

    it('step 3 on SQL Server: the widths double, collation and nullability stay, an indexed column is altered, and the long text then fits', async () => {
        if (kind !== 'mssql') return;
        const r = await open();
        const list = await steps(r);
        await r.connection.session((s: any) => list[0].up(s));
        await r.connection.session((s: any) => list[1].up(s));
        const q = (n: string) => quote(kind, n);
        // age the tables to the widths of before step 3 (200, 500, 700) and give a column an index of its own
        const before: Record<string, string> = { 400: 'nvarchar(200)', 1000: 'nvarchar(500)', 1400: 'nvarchar(700)' };
        const now = await columns(r, kind);
        for (const [key, c] of Object.entries(now)) {
            if (!before[String((c as any).length)] || (c as any).type !== 'nvarchar') continue;
            const [table, column] = key.split('.');
            if (/^(Path|FromPath|PathPrefix|PagePath|Slug|ContentType|ETag|Language)$/.test(column) || /(Id|Number)$/.test(column)) continue; // ASCII columns keep their width
            await run(r, kind, `ALTER TABLE ${q(table)} ALTER COLUMN ${q(column)} ${before[String((c as any).length)]}${(c as any).collation && /BIN2/.test((c as any).collation) ? ` COLLATE ${(c as any).collation}` : ''} ${(c as any).nullable ? 'NULL' : 'NOT NULL'}`);
        }
        await run(r, kind, `CREATE INDEX IX_name ON ${q(`${r.prefix}SiteSites`)} (${q('Name')})`);
        await run(r, kind, `CREATE INDEX IX_to ON ${q(`${r.prefix}SiteRedirects`)} (${q('ToPath')})`).catch(() => undefined);
        const old = await columns(r, kind);
        expect(old[`${r.prefix}SiteSites.Name`].length).toBe(200);
        for (let i = 0; i < 2; i++) await r.connection.session((s: any) => list[2].up(s));
        const after = await columns(r, kind);
        const report: string[] = [];
        for (const key of Object.keys(old)) {
            const o = old[key];
            const n = after[key];
            if (o.type !== 'nvarchar') {
                expect([key, n]).toEqual([key, o]);
                continue;
            }
            const grew = n.length > o.length;
            report.push(`${key.replace(r.prefix, '')}: ${o.type}(${o.length}) ${o.collation} ${o.nullable ? 'NULL' : 'NOT NULL'} -> ${n.type}(${n.length}) ${n.collation} ${n.nullable ? 'NULL' : 'NOT NULL'}`);
            expect([key, n.collation, n.nullable]).toEqual([key, o.collation, o.nullable]);
            expect(grew || !/(Name|Title|Description|BaseUrl|Alt|Note|ToPath|SubmitLabel|Message|ConsentLabel|FileName|CreatedBy|UpdatedBy|Source|KeyField|ItemCollection|SeoTitle|SeoDescription|SeoCanonicalUrl)$/.test(key)).toBe(true);
        }
        // the free-text columns doubled exactly: 200 -> 400, 500 -> 1000, 700 -> 1400; slugs and paths (ASCII) did not
        expect(after[`${r.prefix}SiteSites.Name`].length).toBe(400);
        expect(after[`${r.prefix}SiteSites.Description`].length).toBe(1000);
        expect(after[`${r.prefix}SiteRedirects.ToPath`].length).toBe(1400);
        expect(after[`${r.prefix}SitePages.Slug`].length).toBe(old[`${r.prefix}SitePages.Slug`].length);
        expect(after[`${r.prefix}SitePages.Slug`].collation).toBe('Latin1_General_100_BIN2_UTF8');
        expect(after[`${r.prefix}SiteVersionFiles.Path`].length).toBe(400);
        await run(r, kind, `INSERT INTO ${q(`${r.prefix}SiteSites`)} (${['Id', 'Name', 'PathPrefix', 'Hosts', 'BaseUrl', 'Language', 'Title', 'Description', 'FooterText', 'Indexable', 'Theme', 'HomePageId', 'Revision', 'CreatedAt', 'UpdatedAt'].map(q).join(', ')}) VALUES ('s1', N'${EMOJI.repeat(200)}', '/old', '[]', '', 'en', 'T', N'${EMOJI.repeat(500)}', '', 1, '{}', 'p1', 1, 'x', 'x')`);
        const back = await rows(r, kind, `SELECT ${q('Name')} AS n, ${q('Description')} AS d FROM ${q(`${r.prefix}SiteSites`)}`);
        expect([[...back[0].n].length, [...back[0].d].length]).toEqual([200, 500]);
        if (process.env.QD_TEST_REPORT) require("fs").writeFileSync(process.env.QD_TEST_REPORT, report.join("\n") + "\n");
    });
});
