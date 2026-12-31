/** `siteRevision` on a version: the site's revision at the moment it was built; set once, untouched by activation. */
import { afterEach, describe, expect, it } from 'vitest';
import { api, publish, startSite, STORES, type Harness } from './site/site-test-helpers';

describe.each(STORES)('site: siteRevision of a version (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());

    it('a version made before the field answers without it', async () => {
        h = await startSite(kind);
        const a = api(h);
        const site = await a.site();
        const v1 = await publish(a, site.id, [site.homePageId]);
        // a version of before: no value stored (memory: the record loses the key; SQL: the column is NULL)
        if (h.db) h.db.exec('UPDATE QdSiteVersions SET SiteRevision = NULL');
        else if (h.real) {
            const quote = (n: string) => (kind === 'mysql' ? `\`${n}\`` : kind === 'mssql' ? `[${n}]` : `"${n}"`);
            const sql = `UPDATE ${quote(`${h.real.prefix}SiteVersions`)} SET ${quote('SiteRevision')} = NULL`;
            if (kind === 'mssql') await h.real.pool.request().query(sql);
            else await h.real.pool.query(sql);
        } else delete ((h.plugin.service.store as any).versions.get(v1.id) as any).siteRevision;
        const one = (await a.get(`/versions/${v1.id}`)).body;
        expect('siteRevision' in one).toBe(false);
        const list = (await a.get(`/sites/${site.id}/versions`)).body.items[0];
        expect('siteRevision' in list).toBe(false);
    });

    it('is the site revision at publish, listed and fetched, and activation leaves it alone', async () => {
        h = await startSite(kind);
        const a = api(h);
        const site = await a.site();
        const v1 = await publish(a, site.id, [site.homePageId]);
        const r1 = (await a.get(`/sites/${site.id}`)).body.revision;
        expect(v1.siteRevision).toBe(r1);
        await a.put(`/sites/${site.id}`, { title: 'Saved later' });
        const r2 = (await a.get(`/sites/${site.id}`)).body.revision;
        expect(r2).toBeGreaterThan(r1);
        const v2 = await publish(a, site.id, []);
        expect(v2.siteRevision).toBe(r2);
        await a.post(`/versions/${v1.id}/activate`);
        expect((await a.get(`/versions/${v1.id}`)).body.siteRevision).toBe(r1);
        const list = (await a.get(`/sites/${site.id}/versions`)).body.items as Array<{ number: number; siteRevision: number }>;
        expect(list.map((x) => [x.number, x.siteRevision])).toEqual(expect.arrayContaining([[1, r1], [2, r2]]));
    });
});
