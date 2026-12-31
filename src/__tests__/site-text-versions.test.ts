/**
 * Text changes and the version history (review 3, M-A2): a text rebuild is a `text` version that replaces the earlier one of its publish and is folded into it; retention counts
 * publishes only; at most one build per interval per site (the last values win); a flow may cause 60 an hour.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { api, publish, startSite, type Harness } from './site/site-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});
const bound = (id: string, name: string) => ({ id, type: 'richText', settings: { body: { bind: { text: name } } } });

async function start(kind: 'memory' | 'sqlite', configure: (b: any) => void = () => undefined) {
    const h = await startSite(kind, { configure: (b) => { configure(b); } });
    harnesses.push(h);
    const a = api(h);
    const site = await a.site({ pathPrefix: '/p' });
    await a.put(`/sites/${site.id}/texts/note`, { value: 'v0' });
    const page = await a.page(site.id, { title: 'Bar', slug: 'bar', document: { version: 1, blocks: [bound('n', 'note')] } });
    await publish(a, site.id, [site.homePageId, page.id]);
    const versions = async () => (await a.get(`/sites/${site.id}/versions?size=100`)).body;
    const all = async () => (await h.plugin.store.listVersions(site.id, 0, 1000)).total + (await variantCount(h, site.id));
    return { h, a, site, page, versions, all };
}
async function variantCount(h: Harness, siteId: string): Promise<number> {
    const publishes = (await h.plugin.store.listVersions(siteId, 0, 1000)).items;
    let n = 0;
    for (const p of publishes) if (await h.plugin.store.findTextVariant(p.id)) n++;
    return n;
}

describe.each(['memory', 'sqlite'] as const)('text versions (%s store)', (kind) => {
    it('30 text changes in a row leave the publish history intact: one text version, folded into its publish', async () => {
        const { h, a, site, versions } = await start(kind, (b) => b.keepVersions(5));
        for (let i = 0; i < 4; i++) await publish(a, site.id, [site.homePageId]);
        const before = (await versions()).items.map((v: any) => v.id);
        expect(before).toHaveLength(5);
        for (let i = 1; i <= 30; i++) expect((await a.put(`/sites/${site.id}/texts/note`, { value: `v${i}` })).body).toMatchObject({ rebuilt: true, live: true });
        const after = await versions();
        expect(after.items.map((v: any) => v.id)).toEqual(before);
        expect(after.total).toBe(5);
        expect((await a.agent.get('/p/bar')).text).toContain('v30');
        // one text variant exists, of the newest publish; the active publish is that publish
        expect(await variantCount(h, site.id)).toBe(1);
        expect(after.items[0].active).toBe(true);
        // the next publish prunes by publishes only; the variant of a pruned publish goes with it
        await publish(a, site.id, [site.homePageId]);
        const next = await versions();
        expect(next.total).toBe(5);
        expect(await variantCount(h, site.id)).toBe(1);
    });

    it('activating a publish gives its text variant (the latest texts); deleting a publish deletes its variant; the active one cannot be deleted', async () => {
        const { h, a, site, versions } = await start(kind);
        const first = (await versions()).items[0];
        await a.put(`/sites/${site.id}/texts/note`, { value: 'first text' });
        await publish(a, site.id, [site.homePageId]);
        await a.put(`/sites/${site.id}/texts/note`, { value: 'second text' });
        const act = await a.post(`/versions/${first.id}/activate`);
        expect(act.status).toBe(200);
        expect(act.body).toMatchObject({ id: first.id, active: true });
        expect((await a.agent.get('/p/bar')).text).toContain('first text');
        expect((await a.del(`/versions/${first.id}`)).status).toBe(409);
        const newest = (await versions()).items[0];
        await a.post(`/versions/${newest.id}/activate`);
        expect((await a.del(`/versions/${first.id}`)).status).toBe(204);
        expect(await h.plugin.store.findTextVariant(first.id)).toBeUndefined();
    });
});

describe('the rate of text builds', () => {
    it('a change inside the interval is saved and one build is scheduled for the end of it; the last values win', async () => {
        const { h, a, site } = await start('memory', (b) => b.textRebuildSeconds(10));
        const first = await a.put(`/sites/${site.id}/texts/note`, { value: 'one' });
        expect(first.body).toMatchObject({ rebuilt: true, live: true });
        const second = await a.put(`/sites/${site.id}/texts/note`, { value: 'two' });
        expect(second.body).toMatchObject({ changed: true, rebuilt: false, live: false, reason: 'scheduled' });
        expect((await a.put(`/sites/${site.id}/texts/note`, { value: 'three' })).body).toMatchObject({ reason: 'scheduled' });
        expect((await a.agent.get('/p/bar')).text).toContain('one');
        expect((await a.get(`/sites/${site.id}/texts`)).body.items[0].value).toBe('three');
        // when the interval is over, the next change builds (it carries every text saved meanwhile)
        h.clock.now = new Date(h.clock.now.getTime() + 11_000);
        expect((await a.put(`/sites/${site.id}/texts/note`, { value: 'four' })).body).toMatchObject({ rebuilt: true, live: true });
        expect((await a.agent.get('/p/bar')).text).toContain('four');
    });

    it('a flow may cause 60 builds an hour; after that the text is saved and says rate_limited', async () => {
        const { h, a, site } = await start('memory');
        const service = h.plugin.service as any;
        let last: any;
        for (let i = 0; i < 61; i++) last = await service.withFlow({ id: 'f', hops: 0, correlationId: 'c' }, () => service.setText(site.id, 'note', { value: `flow ${i}` }, { signedIn: false, can: () => true }));
        expect(last).toMatchObject({ rebuilt: false, live: false, reason: 'rate_limited' });
        // a person is not limited by it
        expect((await a.put(`/sites/${site.id}/texts/note`, { value: 'person' })).body).toMatchObject({ rebuilt: true, live: true });
    });
});

describe('joining a queued build (review 3 L-A2)', () => {
    it('the queued build carries the deepest chain of the callers that joined it', async () => {
        const { h, site } = await start('memory');
        const service = h.plugin.service as any;
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const seen: Array<number | undefined> = [];
        const first = service.withFlow({ id: 'f', hops: 1, correlationId: 'c1' }, () => service.coalesced(`t:${site.id}`, async () => { await gate; }));
        const low = service.withFlow({ id: 'f', hops: 2, correlationId: 'c2' }, () => service.coalesced(`t:${site.id}`, async () => { seen.push(service.cause.getStore()?.hops); }));
        const high = service.withFlow({ id: 'f', hops: 6, correlationId: 'c3' }, () => service.coalesced(`t:${site.id}`, async () => { seen.push(-1); }));
        release();
        await Promise.all([first, low, high]);
        expect(seen).toEqual([6]);
    });
});
