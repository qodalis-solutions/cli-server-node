/** `siteRevision` on a version: the site's revision at the moment it was built; set once, untouched by activation. */
import { afterEach, describe, expect, it } from 'vitest';
import { api, publish, startSite, STORES, type Harness } from './site/site-test-helpers';

describe.each(STORES)('site: siteRevision of a version (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());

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
