/**
 * `rebuildNeeded` of a site (and of its list item): true when something that feeds the live pages changed after the source of the live version was read and the live pages were not
 * built again for it. The store raises `sourceRevision` in the same transaction as the change; a version records the value read before its bundle was made. One test per feed
 * (raises), one per non-feed (does not), a change during a build, a rollback, no live version, the automatic rebuild after a text change. The rule is in "Out-of-date live pages" of
 * plugins/site/CHOICES.md.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BlockPack } from '@qodalis/site-engine';
import { STORES, api, engine, publish, publishOnClient, reviveBundle, startSite, type Harness, type StoreKind } from './site/site-test-helpers';
import { hasEngineThemes, packTheme, withVersion } from './site/theme-fixtures';
import { ADMIN } from './site/site-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const shop = (): BlockPack => ({
    id: 'shop',
    name: 'Shop',
    blocks: [{ type: 'shop:grid', name: 'Grid', category: 'Shop', template: 'blocks/grid.html', fields: [{ name: 'title', label: 'Title', type: 'string' }] }],
    files: [{ path: 'blocks/grid.html', content: '<section class="shop-grid"><h2>{{title}}</h2></section>' }],
} as BlockPack);

const bound = (id: string, name: string) => ({ id, type: 'richText', settings: { body: { bind: { text: name } } } });

async function start(kind: StoreKind, configure: (b: any) => void = () => undefined, options: { render?: 'client' } = {}) {
    const h = await startSite(kind, { configure: (b) => { configure(b); if (options.render) b.render(options.render); } });
    harnesses.push(h);
    const a = api(h);
    const site = await a.site({ pathPrefix: '/p' });
    const page = await a.page(site.id, { title: 'Bar', slug: 'bar' });
    const needed = async () => (await a.get(`/sites/${site.id}`)).body.rebuildNeeded as boolean;
    const listed = async () => (await a.get('/sites')).body.items.find((s: any) => s.id === site.id).rebuildNeeded as boolean;
    const counter = async () => (await h.plugin.store.getSite(site.id))!.sourceRevision;
    return { h, a, site, page, needed, listed, counter };
}

describe.each(STORES)('rebuildNeeded (%s store)', (kind) => {
    it('a site without a live version is never out of date; the first publish is current; a list item says the same as the site', async () => {
        const { a, site, page, needed, listed } = await start(kind);
        await a.put(`/sites/${site.id}`, { title: 'Changed' });
        expect([await needed(), await listed()]).toEqual([false, false]);
        await publish(a, site.id, [site.homePageId, page.id]);
        expect([await needed(), await listed()]).toEqual([false, false]);
        await a.put(`/sites/${site.id}`, { title: 'Again' });
        expect([await needed(), await listed()]).toEqual([true, true]);
    });

    it('every site setting that reaches the pages raises it, and a publish clears it', async () => {
        const { a, site, page, needed } = await start(kind);
        await publish(a, site.id, [site.homePageId, page.id]);
        const changes: Array<Record<string, unknown>> = [
            { name: 'Renamed' }, { title: 'Title' }, { description: 'Words' }, { language: 'de' }, { indexable: false }, { footerText: 'Footer' },
        ];
        for (const change of changes) {
            expect([JSON.stringify(change), await needed()]).toEqual([JSON.stringify(change), false]);
            expect((await a.put(`/sites/${site.id}`, change)).status).toBe(200);
            expect([JSON.stringify(change), await needed()]).toEqual([JSON.stringify(change), true]);
            await publish(a, site.id, [site.homePageId]);
        }
        expect(await needed()).toBe(false);
    });

    it('a save that changes nothing, and the settings that do not reach pages (maintenance, hosts), do not raise it', async () => {
        const { a, site, page, needed, counter } = await start(kind);
        await publish(a, site.id, [site.homePageId, page.id]);
        const before = await counter();
        await a.put(`/sites/${site.id}`, { name: 'Demo' });
        expect((await a.post(`/sites/${site.id}/maintenance`, { on: true, message: 'Soon' })).status).toBe(200);
        expect((await a.post(`/sites/${site.id}/maintenance`, { on: false })).status).toBe(200);
        expect(await needed()).toBe(false);
        expect(await counter()).toBe(before);
    });

    it('a menu (create, change, delete) raises it', async () => {
        const { a, site, page, needed } = await start(kind);
        await publish(a, site.id, [site.homePageId, page.id]);
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        expect(await needed()).toBe(true);
        await publish(a, site.id, [site.homePageId]);
        expect((await a.put(`/menus/${menu.id}`, { name: 'Main 2' })).status).toBe(200);
        expect(await needed()).toBe(true);
        await publish(a, site.id, [site.homePageId]);
        expect((await a.del(`/menus/${menu.id}`)).status).toBeLessThan(300);
        expect(await needed()).toBe(true);
    });

    it('a part the engine renders (shared, header, footer) raises it; a snippet or a template, which are library items of the editor, do not', async () => {
        const { a, site, page, needed } = await start(kind);
        await publish(a, site.id, [site.homePageId, page.id]);
        for (const partKind of ['snippet', 'template']) {
            const part = (await a.post(`/sites/${site.id}/parts`, { kind: partKind, name: `Lib ${partKind}` })).body;
            expect([partKind, await needed()]).toEqual([partKind, false]);
            expect((await a.put(`/parts/${part.id}`, { revision: part.revision, name: `Lib ${partKind} 2` })).status).toBe(200);
            await a.del(`/parts/${part.id}`);
            expect([partKind, await needed()]).toEqual([partKind, false]);
        }
        for (const partKind of ['shared', 'header', 'footer']) {
            const part = (await a.post(`/sites/${site.id}/parts`, { kind: partKind, name: `Box ${partKind}` })).body;
            expect([partKind, await needed()]).toEqual([partKind, true]);
            await publish(a, site.id, [site.homePageId]);
            expect((await a.put(`/parts/${part.id}`, { revision: part.revision, name: `Box ${partKind} 2` })).status).toBe(200);
            expect([partKind, await needed()]).toEqual([partKind, true]);
            await publish(a, site.id, [site.homePageId]);
            expect((await a.del(`/parts/${part.id}`)).status).toBeLessThan(300);
            expect([partKind, await needed()]).toEqual([partKind, true]);
            await publish(a, site.id, [site.homePageId]);
        }
    });

    it('a media file replaced (other bytes) or moved raises it; a new alt text does not', async () => {
        const { a, h, site, page, needed } = await start(kind);
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
        const up = await a.agent.post(`${ADMIN}/sites/${site.id}/media`).field('alt', 'One').attach('file', png, { filename: 'pic.png', contentType: 'application/octet-stream' });
        expect(up.status).toBe(201);
        const id = up.body.id ?? up.body.item?.id;
        await publish(a, site.id, [site.homePageId, page.id]);
        expect((await a.put(`/media/${id}`, { alt: 'Two' })).status).toBe(200);
        expect(await needed()).toBe(false);
        // the file changed in Files: the link is refreshed (what a listing or a build does) with the new etag and size
        await h.plugin.store.patchMedia(id, { etag: '"changed"', size: 99 });
        expect(await needed()).toBe(true);
        await publish(a, site.id, [site.homePageId]);
        await h.plugin.store.patchMedia(id, { path: 'moved/pic.png' });
        expect(await needed()).toBe(true);
    });

    it('a block pack switched off or on raises it for the sites that show its blocks, and only those', async () => {
        const { a, h, site, page, needed } = await start(kind);
        h.plugin.service.blocks.register(shop());
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        await publish(a, other.id, [other.homePageId]);
        const doc = { version: 1, blocks: [{ id: 'g1', type: 'shop:grid', settings: { title: 'Grid' } }] };
        expect((await a.put(`/pages/${page.id}`, { revision: (await a.get(`/pages/${page.id}`)).body.revision, document: doc })).status).toBe(200);
        await publish(a, site.id, [site.homePageId, page.id]);
        expect(await needed()).toBe(false);
        expect((await a.post('/block-packs/shop/disable')).status).toBe(200);
        expect(await needed()).toBe(true);
        expect((await a.get(`/sites/${other.id}`)).body.rebuildNeeded).toBe(false);
        await publish(a, site.id, [site.homePageId]);
        expect((await a.post('/block-packs/shop/enable')).status).toBe(200);
        expect(await needed()).toBe(true);
        // the same state again changes nothing
        await publish(a, site.id, [site.homePageId]);
        expect((await a.post('/block-packs/shop/enable')).status).toBe(200);
        expect(await needed()).toBe(false);
    });

    it('a change of a draft page, a form and its submissions, redirects and the media alt are not feeds', async () => {
        const { a, site, page, needed, counter } = await start(kind);
        await publish(a, site.id, [site.homePageId, page.id]);
        const before = await counter();
        const draft = await a.page(site.id, { title: 'Draft', slug: 'draft' });
        await a.put(`/pages/${draft.id}`, { revision: draft.revision, title: 'Draft 2' });
        const form = await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text', required: true }] });
        expect(form.status).toBeLessThan(300);
        expect((await a.post(`/sites/${site.id}/redirects`, { fromPath: '/old', toPath: '/bar' })).status).toBeLessThan(300);
        expect(await needed()).toBe(false);
        expect(await counter()).toBe(before);
    });

    it('a change made while a publish builds still counts: the version records the value read before its bundle was made', async () => {
        const { h, a, site, page, needed } = await start(kind);
        await publish(a, site.id, [site.homePageId, page.id]);
        const store = h.plugin.store as any;
        const original = store.listMenus.bind(store);
        let armed = true;
        store.listMenus = async (siteId: string) => {
            if (armed) {
                armed = false;
                // the bundle is being made: a menu is created now (the bundle may or may not have read it)
                await store.saveMenu({ id: 'late-menu', siteId, name: 'Late', items: [], updatedAt: new Date().toISOString() }, { create: true });
            }
            return original(siteId);
        };
        await publish(a, site.id, [site.homePageId]);
        store.listMenus = original;
        expect(await needed()).toBe(true);
        await publish(a, site.id, [site.homePageId]);
        expect(await needed()).toBe(false);
    });

    it('activating an older version compares with that version\'s own value, and activating the newer one clears it again', async () => {
        const { a, site, page, needed } = await start(kind);
        const first = await publish(a, site.id, [site.homePageId, page.id]);
        await a.put(`/sites/${site.id}`, { title: 'Second' });
        const second = await publish(a, site.id, [site.homePageId]);
        expect(await needed()).toBe(false);
        expect((await a.post(`/versions/${first.id}/activate`)).status).toBe(200);
        expect(await needed()).toBe(true);
        expect((await a.post(`/versions/${second.id}/activate`)).status).toBe(200);
        expect(await needed()).toBe(false);
    });

    it('a version of before the field counts as built from 0, the value every site had then: no alarm after an upgrade, an alarm for the next change', async () => {
        const { h, a, site, page, needed } = await start(kind);
        await publish(a, site.id, [site.homePageId, page.id]);
        const store = h.plugin.store as any;
        const live = (await store.getSite(site.id)).activeVersionId;
        // a version without the value (what an upgraded row reads as)
        const real = store.getVersion.bind(store);
        store.getVersion = async (id: string) => {
            const v = await real(id);
            if (v && id === live) delete v.sourceRevision;
            return v;
        };
        expect(await needed()).toBe(false);
        await a.put(`/sites/${site.id}`, { title: 'After the upgrade' });
        expect(await needed()).toBe(true);
        store.getVersion = real;
    });

    it('an address change that is rebuilt with the same step is not out of date; on a client-rendered site it is', async () => {
        const server = await start(kind);
        await publish(server.a, server.site.id, [server.site.homePageId, server.page.id]);
        expect((await server.a.put(`/sites/${server.site.id}`, { pathPrefix: '/moved' })).body).toMatchObject({ rebuilt: true });
        expect(await server.needed()).toBe(false);
        const client = await start(kind, () => undefined, { render: 'client' });
        await publishOnClient(client.a, client.site.id, [client.site.homePageId, client.page.id]);
        expect(await client.needed()).toBe(false);
        const put = await client.a.put(`/sites/${client.site.id}`, { pathPrefix: '/moved' });
        expect(put.body).toMatchObject({ rebuildNeeded: true });
        expect(await client.needed()).toBe(true);
        await publishOnClient(client.a, client.site.id, [client.site.homePageId]);
        expect(await client.needed()).toBe(false);
    });

    it('the Console and the commands read the same value: show --json and the MCP list carry it', async () => {
        const { h, a, site, page } = await start(kind);
        await publish(a, site.id, [site.homePageId, page.id]);
        await a.put(`/sites/${site.id}`, { title: 'Out of date' });
        const { runCommand } = await import('./command-test-helpers');
        expect(JSON.stringify(await runCommand(h.cli, `site sites show ${site.id} --json`))).toMatch(/"rebuildNeeded\\?": ?true/);
        expect(JSON.stringify(await runCommand(h.cli, `site sites show ${site.id}`))).toMatch(/out of date/i);
        // what show prints is what set accepts: the read-only field is ignored
        expect((await a.put(`/sites/${site.id}`, { title: 'Back', rebuildNeeded: false })).status).toBe(200);
    });
});

describe.each(STORES)('a client upload never records a value the server did not read (%s store)', (kind) => {
    /** The bundle a client gets, a change, then the client's upload with the stamp it was given. */
    const staleUpload = async (change: (ctx: Awaited<ReturnType<typeof start>>) => Promise<void>) => {
        const ctx = await start(kind, () => undefined, { render: 'client' });
        const { a, site, page } = ctx;
        await publishOnClient(a, site.id, [site.homePageId, page.id]);
        const pages = [site.homePageId, page.id];
        const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: pages, unpublish: [] })).body;
        const built = engine.buildSite(reviveBundle(bundle));
        await change(ctx);
        const res = await a.post(`/sites/${site.id}/versions`, { stamp, publish: pages, unpublish: [], files: built.files, routes: built.routes });
        return { ...ctx, res };
    };
    const feeds: Record<string, (c: Awaited<ReturnType<typeof start>>) => Promise<void>> = {
        'a site setting': async ({ a, site }) => void (await a.put(`/sites/${site.id}`, { title: 'Between' })),
        'a menu': async ({ a, site }) => void (await a.post(`/sites/${site.id}/menus`, { name: 'Between', items: [] })),
        'a shared part': async ({ a, site }) => void (await a.post(`/sites/${site.id}/parts`, { kind: 'shared', name: 'Between' })),
        'a media link whose file changed (not in the bundle)': async ({ a, h, site }) => {
            const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
            const up = await a.agent.post(`${ADMIN}/sites/${site.id}/media`).field('alt', 'x').attach('file', png, { filename: 'b.png', contentType: 'application/octet-stream' });
            await h.plugin.store.patchMedia(up.body.id ?? up.body.item?.id, { etag: '"between"', size: 7 });
        },
    };
    for (const [what, change] of Object.entries(feeds)) {
        it(`${what} between the bundle and the upload is never lost: the stamp is stale (409), or the version is out of date`, async () => {
            const { res, needed } = await staleUpload(change);
            if (res.status === 201) expect(await needed()).toBe(true);
            else expect([res.status, res.body.code]).toEqual([409, 'stale']);
        });
    }

    it('with nothing changed the upload is accepted and current; a change that feeds nothing (a snippet part) does not make it stale', async () => {
        const quiet = await staleUpload(async () => undefined);
        expect(quiet.res.status).toBe(201);
        expect(await quiet.needed()).toBe(false);
        const snippet = await staleUpload(async ({ a, site }) => void (await a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: 'Between' })));
        expect(snippet.res.status).toBe(201);
        expect(await snippet.needed()).toBe(false);
    });
});

describe('which fields of a site feed the live pages', () => {
    it('exactly the fields of the bundle and the theme choice raise it; hosts, the media folder, maintenance, the publish state and the timestamps do not', async () => {
        const { SITE_FEED_FIELDS, siteFeedsDiffer } = await import('../../plugins/site/model');
        const base: any = { id: 's', name: 'N', pathPrefix: '', hosts: [], baseUrl: '', language: 'en', title: '', description: '', logoMediaId: null, faviconMediaId: null, headerMenuId: null, footerMenuId: null, footerText: '', mediaFolder: '', indexable: true, theme: {}, homePageId: 'h', header: null, footer: null, dataCollections: [], themeId: null, themeVersion: null, themeScheme: null, activeVersionId: null, revision: 1, sourceRevision: 0, createdAt: 'a', updatedAt: 'a' };
        const changed: Record<string, unknown> = { name: 'M', language: 'de', baseUrl: 'https://x.example', pathPrefix: '/x', title: 't', description: 'd', logoMediaId: 'm', faviconMediaId: 'm', headerMenuId: 'm', footerMenuId: 'm', footerText: 'f', indexable: false, theme: { colors: {} , fonts: { body: 'x' } }, homePageId: 'h2', header: 'p', footer: 'p', dataCollections: ['a/b'], themeId: 'harbor', themeVersion: '1.0.0', themeScheme: 'pine', texts: { a: 'b' }, scripts: [{ id: 's' }], consent: { title: 'x' }, actions: [{ id: 'a' }] };
        expect(Object.keys(changed).sort()).toEqual([...SITE_FEED_FIELDS].sort());
        for (const [field, value] of Object.entries(changed)) expect([field, siteFeedsDiffer(base, { ...base, [field]: value })]).toEqual([field, true]);
        for (const [field, value] of Object.entries({ hosts: ['a.example'], mediaFolder: 'x', maintenance: { message: 'm' }, activeVersionId: 'v', revision: 9, updatedAt: 'b', sourceRevision: 5 })) expect([field, siteFeedsDiffer(base, { ...base, [field]: value })]).toEqual([field, false]);
        // an absent list or object is the same as an empty one
        expect(siteFeedsDiffer({ ...base, texts: {} }, { ...base, texts: undefined })).toBe(false);
        expect(siteFeedsDiffer({ ...base, scripts: [] }, base)).toBe(false);
    });
});

describe.each(STORES)('rebuildNeeded after a text change (%s store)', (kind) => {
    const withText = async (configure?: (b: any) => void) => {
        const ctx = await start(kind, configure);
        await ctx.a.put(`/sites/${ctx.site.id}/texts/note`, { value: 'v0' });
        await ctx.a.put(`/sites/${ctx.site.id}/texts/unused`, { value: 'u0' });
        const bar = await ctx.a.page(ctx.site.id, { title: 'Text', slug: 'text', document: { version: 1, blocks: [bound('n', 'note')] } });
        await publish(ctx.a, ctx.site.id, [ctx.site.homePageId, bar.id]);
        return ctx;
    };

    it('a text the live pages show is built at once, and the pages are not out of date; a text they do not show changes nothing', async () => {
        const { a, site, needed, counter } = await withText();
        const before = await counter();
        expect((await a.put(`/sites/${site.id}/texts/note`, { value: 'v1' })).body).toMatchObject({ rebuilt: true });
        expect(await needed()).toBe(false);
        const afterShown = await counter();
        expect(afterShown).toBe(before + 1);
        await a.put(`/sites/${site.id}/texts/unused`, { value: 'u1' });
        expect(await needed()).toBe(false);
        expect(await counter()).toBe(afterShown);
    });

    it('the build covers the text changes only: a title changed before stays pending', async () => {
        const { a, site, needed } = await withText();
        await a.put(`/sites/${site.id}`, { title: 'Pending title' });
        expect(await needed()).toBe(true);
        expect((await a.put(`/sites/${site.id}/texts/note`, { value: 'v1' })).body).toMatchObject({ rebuilt: true });
        expect(await needed()).toBe(true);
        await publish(a, site.id, [site.homePageId]);
        expect(await needed()).toBe(false);
    });

    it('a build that is scheduled (a second change within the interval) leaves the pages out of date until it ran', async () => {
        const { h, a, site, needed } = await withText((b) => b.textRebuildSeconds(1));
        expect((await a.put(`/sites/${site.id}/texts/note`, { value: 'v1' })).body).toMatchObject({ rebuilt: true });
        const second = await a.put(`/sites/${site.id}/texts/note`, { value: 'v2' });
        expect(second.body).toMatchObject({ rebuilt: false, reason: 'scheduled' });
        expect(await needed()).toBe(true);
        for (let i = 0; i < 40 && (await needed()); i++) await new Promise((r) => setTimeout(r, 100));
        expect(await needed()).toBe(false);
        void h;
    });

    it('a text change the site cannot build again (no stored source for the live version) leaves the pages out of date', async () => {
        const { h, a, site, needed } = await withText();
        const store = h.plugin.store as any;
        const real = store.getVersionSource.bind(store);
        store.getVersionSource = async () => undefined;
        const res = await a.put(`/sites/${site.id}/texts/note`, { value: 'v1' });
        store.getVersionSource = real;
        expect(res.body).toMatchObject({ rebuilt: false, reason: 'publish_needed' });
        expect(await needed()).toBe(true);
        await publish(a, site.id, [site.homePageId]);
        expect(await needed()).toBe(false);
    });
});

(hasEngineThemes ? describe.each(STORES) : describe.skip.each(STORES))('rebuildNeeded and installed themes (%s store)', (kind) => {
    it('applying a theme, then updating that theme\'s files raises it for every site that uses it, and not for one that does not', async () => {
        const { a, site, page, needed } = await start(kind);
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        await publish(a, other.id, [other.homePageId]);
        const upload = (version: string, query = '') => a.agent.post(`${ADMIN}/themes/upload${query}`).attach('file', packTheme('harbor', withVersion(version)), { filename: 'harbor.zip', contentType: 'application/zip' });
        expect((await upload('1.0.0')).status).toBe(201);
        await publish(a, site.id, [site.homePageId, page.id]);
        expect((await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' })).status).toBe(200);
        expect(await needed()).toBe(true);
        await publish(a, site.id, [site.homePageId]);
        expect(await needed()).toBe(false);
        expect((await upload('1.1.0', '?replace=1')).status).toBeLessThan(300);
        expect(await needed()).toBe(true);
        expect((await a.get(`/sites/${other.id}`)).body.rebuildNeeded).toBe(false);
        await publish(a, site.id, [site.homePageId]);
        expect(await needed()).toBe(false);
    });

    it('a change of the trust of a theme that has scripts raises it for the sites that use it; the same decision again does not', async () => {
        const { h, a, site, page, needed } = await start(kind);
        expect((await a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'harbor.zip', contentType: 'application/zip' })).status).toBe(201);
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' });
        await publish(a, site.id, [site.homePageId, page.id]);
        const store = h.plugin.store as any;
        const theme = await store.getTheme('harbor');
        expect(theme.hasScripts).toBe(true);
        await store.setThemeTrust('harbor', { trusted: true, givenBy: 'admin', at: new Date().toISOString() });
        expect(await needed()).toBe(true);
        await publish(a, site.id, [site.homePageId]);
        await store.setThemeTrust('harbor', { trusted: true, givenBy: 'admin', at: new Date().toISOString() });
        expect(await needed()).toBe(false);
        await store.setThemeTrust('harbor', { trusted: false, givenBy: 'admin', at: new Date().toISOString() });
        expect(await needed()).toBe(true);
    });
});
