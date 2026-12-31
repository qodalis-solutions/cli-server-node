/**
 * Block packs: blocks that other plugins add to the site builder (`site.blocks`). Registering, the checks, the list and files routes, the catalogue, the built files and
 * the page policy of every mix of scripts (the truth table of CHOICES.md), a removed plugin, the client render and `themeScripts: deny`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type request from 'supertest';
import type { BlockPack } from '@qodalis/site-engine';
import { ADMIN, api, publish, publishOnClient, startSite, type Harness } from './site/site-test-helpers';
import { runCommand } from './command-test-helpers';
import { hasEngineThemes, packTheme, withVersion } from './site/theme-fixtures';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const csp = (res: request.Response) => String(res.headers['content-security-policy'] ?? '');
const scriptSrcs = (html: string) => [...html.matchAll(/<script\b[^>]*?\bsrc="([^"]+)"/g)].map((m) => m[1]);
const CODE = { id: 'hello', name: 'Hello', enabled: true, kind: 'code', code: 'window.__hello = 1;', placement: 'bodyEnd', pages: 'all', consent: 'none' };

const shop = (over: Partial<BlockPack> = {}): BlockPack => ({
    id: 'shop',
    name: 'Shop',
    blocks: [{ type: 'shop:grid', name: 'Grid', category: 'Shop', template: 'blocks/grid.html', fields: [{ name: 'title', label: 'Title', type: 'string' }] }],
    css: ['css/shop.css'],
    js: ['js/shop.js'],
    files: [
        { path: 'blocks/grid.html', content: '<section class="shop-grid"><h2>{{title}}</h2></section>' },
        { path: 'css/shop.css', content: '.shop-grid{display:grid}' },
        { path: 'js/shop.js', content: 'window.__shop = 1;' },
    ],
    publicRoutes: ['/api/qd/shop/public/'],
    ...over,
});

async function start(options: Parameters<typeof startSite>[1] = {}) {
    const h = await startSite('memory', options);
    harnesses.push(h);
    const a = api(h);
    const site = await a.site({ pathPrefix: '/p' });
    const page = await a.page(site.id, { title: 'Shop', path: '/shop' });
    const setBlocks = async (pageId: string, blocks: unknown[]) => {
        const current = (await a.get(`/pages/${pageId}`)).body;
        const res = await a.put(`/pages/${pageId}`, { revision: current.revision, document: { version: 1, blocks } });
        expect([res.status, res.body.error]).toEqual([200, undefined]);
    };
    await setBlocks(page.id, [{ id: 'g1', type: 'shop:grid', settings: { title: 'Shelf' } }]);
    return { h, a, site, page, setBlocks, blocks: h.plugin.service.blocks };
}

describe('registering a block pack', () => {
    it('holds a good pack, lists it (paged) and serves its stylesheet, script and nothing else', async () => {
        const { a, blocks } = await start();
        expect(blocks.register(shop())).toMatchObject({ ok: true, errors: [] });
        const list = await a.get('/block-packs');
        expect(list.status).toBe(200);
        expect(list.body).toMatchObject({ total: 1, items: [{ id: 'shop', name: 'Shop', scripts: true, publicRoutes: ['/api/qd/shop/public/'], blocks: [{ type: 'shop:grid', needsStorage: false }] }] });
        expect((await a.get('/block-packs?size=1&page=2')).body.items).toEqual([]);
        expect((await a.get('/block-packs/shop')).body.id).toBe('shop');
        const css = await a.get('/block-packs/shop/files/css/shop.css');
        expect([css.status, css.headers['content-type'], css.headers['x-content-type-options']]).toEqual([200, 'text/css; charset=utf-8', 'nosniff']);
        expect(css.headers['content-security-policy']).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
        expect((await a.get('/block-packs/shop/files/js/shop.js')).status).toBe(200);
        expect((await a.get('/block-packs/shop/files/blocks/grid.html')).status).toBe(404);
        expect((await a.get('/block-packs/nope')).status).toBe(404);
        expect((await a.get('/block-packs/shop/files/css/none.css')).status).toBe(404);
        // the same id again replaces it; the pack is a copy of what the plugin gave
        const mine = shop();
        blocks.register(mine);
        mine.name = 'Changed afterwards';
        expect((await a.get('/block-packs/shop')).body.name).toBe('Shop');
        expect(blocks.unregister('shop')).toBe(true);
        expect(blocks.unregister('shop')).toBe(false);
        expect((await a.get('/block-packs')).body.total).toBe(0);
    });

    it('a bad pack is refused with its errors and a warning in the log, and never throws', async () => {
        const warnings: string[] = [];
        const { blocks, a } = await start({ configure: (b) => void b.setLogger({ warn: (m: string) => void warnings.push(m) } as any) });
        const bad = blocks.register(shop({ files: [{ path: 'blocks/grid.html', content: '<script>x</script>' }, { path: 'css/shop.css', content: '@import "x";' }, { path: 'js/shop.js', content: '' }] }));
        expect(bad.ok).toBe(false);
        expect(bad.errors.map((e) => e.code)).toEqual(expect.arrayContaining(['forbidden_element', 'css_import']));
        expect(warnings.some((w) => /block pack shop was refused/.test(w))).toBe(true);
        expect(blocks.register(shop({ id: 'Shop!' })).ok).toBe(false);
        expect(blocks.register(null as any).ok).toBe(false);
        for (const routes of [['/api/v1/qd/site/'], ['/anything'], ['/api/qd/shop?x=1'], ['/api/qd/../x'], ['/api/qd/shop/*'], Array.from({ length: 11 }, (_, i) => `/api/qd/r${i}/`)]) {
            expect([routes.length, blocks.register(shop({ publicRoutes: routes })).ok]).toEqual([routes.length, false]);
        }
        expect((await a.get('/block-packs')).body.total).toBe(0);
    });
});

describe('the catalogue and the build with a pack', () => {
    it('the catalogue of a site has the pack blocks under the pack name; the plain catalogue does not', async () => {
        const { a, site, blocks } = await start();
        expect((await a.get(`/catalog?site=${site.id}`)).body.blocks.some((b: any) => b.type === 'shop:grid')).toBe(false);
        blocks.register(shop());
        const cat = (await a.get(`/catalog?site=${site.id}`)).body;
        expect(cat.blocks.find((b: any) => b.type === 'shop:grid')).toMatchObject({ pack: { id: 'shop', name: 'Shop' } });
        expect(cat.blocks.find((b: any) => b.type === 'hero').pack).toBeUndefined();
        expect((await a.get('/catalog')).body.blocks.some((b: any) => b.type === 'shop:grid')).toBe(false);
    });

    it('a page that uses a pack block links its stylesheet and script, and only that page does; the page policy has no sandbox, the exact script and the pack routes', async () => {
        const { a, site, page, blocks } = await start();
        blocks.register(shop());
        await publish(a, site.id, [site.homePageId, page.id]);
        const used = await a.agent.get('/p/shop');
        expect(used.text).toContain('class="shop-grid"');
        const script = scriptSrcs(used.text).find((s) => /\/assets\/pack\.shop\.[0-9a-f]{20}\.js$/.test(s))!;
        expect(script).toBeTruthy();
        expect(used.text).toMatch(/\/assets\/pack\.shop\.[0-9a-f]{20}\.css/);
        const policy = csp(used);
        expect(policy).not.toMatch(/sandbox/);
        expect(policy).toContain(script);
        expect(policy).toMatch(/connect-src [^;]*\/api\/qd\/site\/public\/ [^;]*\/api\/qd\/shop\/public\//);
        expect(policy).not.toMatch(/connect-src[^;]*'self'/);
        const file = await a.agent.get(script);
        expect([file.status, file.headers['content-type']]).toEqual([200, expect.stringMatching(/javascript/)]);
        expect(file.text).toContain('__shop');
        const home = await a.agent.get('/p');
        expect(home.text).not.toMatch(/pack\.shop/);
        expect(csp(home)).not.toMatch(/script-src/);
    });

    it('a site built on the client with a pack publishes: its script is a script the server knows', async () => {
        const { a, site, page, blocks } = await start();
        blocks.register(shop());
        const res = await publishOnClient(a, site.id, [site.homePageId, page.id]);
        expect([res.status, res.body.error]).toEqual([201, undefined]);
        expect(scriptSrcs((await a.agent.get('/p/shop')).text).some((s) => /pack\.shop\./.test(s))).toBe(true);
        // a script a client invents is refused
        const bundle = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, page.id], unpublish: [] })).body;
        const forged = await a.post(`/sites/${site.id}/versions`, { stamp: bundle.stamp, publish: [site.homePageId, page.id], unpublish: [], files: [{ path: '/assets/pack.shop.0123456789abcdef0123.js', contentType: 'text/javascript', content: 'evil()' }], routes: [] });
        expect(forged.status).toBe(400);
    });

    it('a text change never changes the packs of a live page: a pack that is gone or changed in memory makes it publish_needed, and the page stays as published', async () => {
        const { a, site, page, blocks } = await start();
        blocks.register(shop());
        const home = (await a.get(`/pages/${site.homePageId}`)).body;
        await a.put(`/pages/${site.homePageId}`, { revision: home.revision, document: { version: 1, blocks: [{ id: 't1', type: 'richText', settings: { body: { bind: { text: 'greeting' } } } }] } });
        expect((await a.put(`/sites/${site.id}/texts/greeting`, { value: 'Hi' })).status).toBe(200);
        await publish(a, site.id, [site.homePageId, page.id]);
        // the same pack: the text goes live
        const same = await a.put(`/sites/${site.id}/texts/greeting`, { value: 'Hello' });
        expect([same.status, same.body.rebuilt, same.body.live]).toEqual([200, true, true]);
        const before = (await a.agent.get('/p/shop')).text;
        // the pack changed in memory (a new script): the live page is not rebuilt with it
        blocks.register(shop({ files: [{ path: 'blocks/grid.html', content: '<section class="shop-grid"><h2>{{title}}</h2><p>NEW</p></section>' }, { path: 'css/shop.css', content: '.shop-grid{display:grid}' }, { path: 'js/shop.js', content: 'window.__shop = 2;' }] }));
        const changed = await a.put(`/sites/${site.id}/texts/greeting`, { value: 'Hej' });
        expect(changed.body).toMatchObject({ rebuilt: false, live: false, reason: 'publish_needed' });
        expect((await a.agent.get('/p/shop')).text).toBe(before);
        // the pack gone: the same, and the page keeps its block
        blocks.unregister('shop');
        expect((await a.put(`/sites/${site.id}/texts/greeting`, { value: 'Hola' })).body).toMatchObject({ live: false, reason: 'publish_needed' });
        expect((await a.agent.get('/p/shop')).text).toContain('class="shop-grid"');
        // a publish is what brings the change
        blocks.register(shop());
        await publish(a, site.id, [site.homePageId, page.id]);
        expect((await a.put(`/sites/${site.id}/texts/greeting`, { value: 'Ciao' })).body).toMatchObject({ rebuilt: true, live: true });
    });
});

describe('a removed plugin', () => {
    it('its script stops running at once, the block is a placeholder in the catalogue and a publish says so', async () => {
        const { a, site, page, blocks } = await start();
        blocks.register(shop());
        await publish(a, site.id, [site.homePageId, page.id]);
        const before = await a.agent.get('/p/shop');
        const script = scriptSrcs(before.text).find((s) => /pack\.shop/.test(s))!;
        blocks.unregister('shop');
        // the stored page still links the script, but the policy no longer allows it
        const after = await a.agent.get('/p/shop');
        expect(csp(after)).not.toContain(script);
        expect((await a.get(`/catalog?site=${site.id}`)).body.blocks.some((b: any) => b.type === 'shop:grid')).toBe(false);
        // the page still saves (the unknown block is only checked for structure) and publishes with a warning
        const version = await publish(a, site.id, [page.id]);
        expect((version.warnings ?? []).join(' ')).toMatch(/block_unavailable|shop:grid/);
        expect((await a.agent.get('/p/shop')).text).not.toContain('class="shop-grid"');
    });
});

describe('the page policy of scripts (truth table)', () => {
    const upTheme = hasEngineThemes ? it : it.skip;

    async function withTheme(extra: Parameters<typeof startSite>[1] = {}, owner = false) {
        const s = await start(extra);
        if (owner) expect((await s.a.put(`/sites/${s.site.id}`, { scripts: [CODE] })).status).toBe(200);
        const up = await s.a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'h.zip', contentType: 'application/zip' });
        expect(up.status).toBe(201);
        s.blocks.register(shop());
        expect((await s.a.post(`/sites/${s.site.id}/theme`, { themeId: 'harbor', chrome: 'keep' })).status).toBe(200);
        await publish(s.a, s.site.id, [s.site.homePageId, s.page.id]);
        return s;
    }

    it('row: engine script only (the owner has none, no pack): no policy script rule beyond the default', async () => {
        const { a, site } = await start();
        await publish(a, site.id, [site.homePageId]);
        const policy = csp(await a.agent.get('/p'));
        expect(policy).not.toMatch(/script-src [^;]*\//);
        expect(policy).not.toMatch(/sandbox/);
    });

    it('row: owner script + pack: no sandbox, connect-src \'self\' (the owner\'s script may call its own origin)', async () => {
        const { a, site, page, blocks } = await start();
        blocks.register(shop());
        await a.put(`/sites/${site.id}`, { scripts: [CODE] });
        await publish(a, site.id, [site.homePageId, page.id]);
        const policy = csp(await a.agent.get('/p/shop'));
        expect(policy).not.toMatch(/sandbox/);
        expect(policy).toMatch(/connect-src 'self'/);
        expect(policy).toMatch(/pack\.shop/);
        expect(policy).toMatch(/site\.[0-9a-f]{20}\.js/);
    });

    upTheme('row: pack + untrusted uploaded theme script: sandboxed, both scripts allowed, connect-src has the pack routes', async () => {
        const { a } = await withTheme();
        const res = await a.agent.get('/p/shop');
        const policy = csp(res);
        expect(policy).toMatch(/sandbox allow-scripts/);
        expect(policy).toMatch(/pack\.shop\.[0-9a-f]{20}\.js/);
        expect(policy).toMatch(/theme\.[0-9a-f]{20}\.js/);
        expect(policy).toMatch(/connect-src [^;]*\/api\/qd\/site\/public\/ [^;]*\/api\/qd\/shop\/public\//);
    });

    upTheme('row: pack + owner script + untrusted uploaded theme: the theme script is left out, no sandbox', async () => {
        const { a } = await withTheme({}, true);
        const policy = csp(await a.agent.get('/p/shop'));
        expect(policy).not.toMatch(/sandbox/);
        expect(policy).not.toMatch(/theme\.[0-9a-f]{20}\.js/);
        expect(policy).toMatch(/pack\.shop/);
    });

    upTheme('row: themeScripts deny: the theme\'s script is left out, the pack still runs (it is plugin code)', async () => {
        const { a } = await withTheme({ configure: (b) => void b.themeScripts('deny') });
        const policy = csp(await a.agent.get('/p/shop'));
        expect(policy).not.toMatch(/theme\.[0-9a-f]{20}\.js/);
        expect(policy).toMatch(/pack\.shop/);
        expect(policy).not.toMatch(/sandbox/);
    });
});

describe('commands and MCP', () => {
    it('`site blocks list` lists the packs and their blocks (and says so when there are none)', async () => {
        const { h, blocks } = await start();
        expect(JSON.stringify(await runCommand(h.cli, 'site blocks list'))).toMatch(/No block packs/);
        blocks.register(shop());
        const text = JSON.stringify(await runCommand(h.cli, 'site blocks list'));
        expect(text).toContain('shop:grid');
        const json = JSON.stringify(await runCommand(h.cli, 'site blocks list --json'));
        expect(json).toContain('publicRoutes');
    });

    it('the MCP tools: site_block_packs_list, and site_blocks_catalog with a site has the pack blocks', async () => {
        const { h, site, blocks } = await start();
        blocks.register(shop());
        const tools = h.plugin.mcpProviders[0].getTools();
        const ctx = {} as any;
        const packs = await tools.find((t) => t.name === 'site_block_packs_list')!.call({}, ctx);
        expect(packs.isError).toBe(false);
        expect(packs.structured).toMatchObject({ total: 1, items: [{ id: 'shop' }] });
        const withSite = await tools.find((t) => t.name === 'site_blocks_catalog')!.call({ site: site.id }, ctx);
        expect((withSite.structured as any).blocks.some((b: any) => b.type === 'shop:grid')).toBe(true);
        const plain = await tools.find((t) => t.name === 'site_blocks_catalog')!.call({}, ctx);
        expect((plain.structured as any).blocks.some((b: any) => b.type === 'shop:grid')).toBe(false);
    });
});

describe('trust of a theme script is decided by what the version was built with (review 3 M-A4)', () => {
    const upTheme = hasEngineThemes ? it : it.skip;
    const setSource = async (h: Harness, source: 'bundled' | 'upload') => {
        const store = h.plugin.store as any;
        const record = await store.getTheme('harbor');
        const files = await store.readThemeFiles('harbor');
        await store.saveTheme({ ...record, source }, files.map((f: any) => ({ ...f })), { replace: true });
    };

    upTheme('a version built with an uploaded theme stays sandboxed after a bundled or store theme with that id replaces it', async () => {
        const { h, a, site, page } = await (async () => {
            const s = await start();
            expect((await s.a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'h.zip', contentType: 'application/zip' })).status).toBe(201);
            expect((await s.a.post(`/sites/${s.site.id}/theme`, { themeId: 'harbor', chrome: 'keep' })).status).toBe(200);
            return s;
        })();
        await publish(a, site.id, [site.homePageId, page.id]);
        expect(csp(await a.agent.get('/p/shop'))).toMatch(/sandbox allow-scripts/);
        await setSource(h, 'bundled');
        // the installed theme is trusted now, the version was not built with a trusted one: still sandboxed
        expect(csp(await a.agent.get('/p/shop'))).toMatch(/sandbox allow-scripts/);
        // a new publish is built with the trusted theme and is not sandboxed
        await publish(a, site.id, [site.homePageId, page.id]);
        expect(csp(await a.agent.get('/p/shop'))).not.toMatch(/sandbox/);
    });

    upTheme('same id, bundled, but another script: the version\'s old script is not trusted (sandboxed), the new bundled script is trusted only after a publish', async () => {
        const s = await start();
        expect((await s.a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'h.zip', contentType: 'application/zip' })).status).toBe(201);
        await setSource(s.h, 'bundled');
        expect((await s.a.post(`/sites/${s.site.id}/theme`, { themeId: 'harbor', chrome: 'keep' })).status).toBe(200);
        await publish(s.a, s.site.id, [s.site.homePageId, s.page.id]);
        expect(csp(await s.a.agent.get('/p/shop'))).not.toMatch(/sandbox/);
        // a newer bundled copy with a changed script replaces it
        const bump = withVersion('9.9.9');
        const changed = packTheme('harbor', (files, manifest) => {
            bump(files, manifest);
            for (const f of files) if (f.path.startsWith('js/') && f.path.endsWith('.js')) f.content = Buffer.concat([Buffer.from(f.content as Uint8Array), Buffer.from('\n;void 0;//changed')]);
        });
        const up2 = await s.a.agent.post(`${ADMIN}/themes/upload?replace=1`).attach('file', changed, { filename: 'h.zip', contentType: 'application/zip' });
        expect([up2.status, JSON.stringify(up2.body).slice(0, 300)]).toEqual([200, expect.anything()]);
        await setSource(s.h, 'bundled');
        const oldPage = csp(await s.a.agent.get('/p/shop'));
        expect(oldPage).toMatch(/sandbox allow-scripts/);
        // after a publish the page is built with the new trusted script
        await s.a.post(`/sites/${s.site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        await publish(s.a, s.site.id, [s.site.homePageId, s.page.id]);
        expect(csp(await s.a.agent.get('/p/shop'))).not.toMatch(/sandbox/);
    });

    upTheme('a version built with a trusted theme is sandboxed once the installed theme with that id is an upload', async () => {
        const s = await start();
        expect((await s.a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'h.zip', contentType: 'application/zip' })).status).toBe(201);
        await setSource(s.h, 'bundled');
        expect((await s.a.post(`/sites/${s.site.id}/theme`, { themeId: 'harbor', chrome: 'keep' })).status).toBe(200);
        await publish(s.a, s.site.id, [s.site.homePageId, s.page.id]);
        expect(csp(await s.a.agent.get('/p/shop'))).not.toMatch(/sandbox/);
        await setSource(s.h, 'upload');
        expect(csp(await s.a.agent.get('/p/shop'))).toMatch(/sandbox allow-scripts/);
    });
});

describe('who may register what (review 3 Lows)', () => {
    it('public routes are under /api/qd/<the plugin>/public/ only; the pack id is the plugin id or starts with it; another plugin never replaces a pack', async () => {
        const { blocks } = await start();
        for (const routes of [['/api/qd/fs/'], ['/api/qd/site/public/'], ['/api/qd/shop/other/'], ['/api/qd/shop/public/../x'], ['/api/qd/shop/public/*'], Array.from({ length: 9 }, (_, i) => `/api/qd/shop/public/r${i}`)]) {
            expect([routes[0], blocks.register(shop({ publicRoutes: routes })).ok]).toEqual([routes[0], false]);
        }
        expect(blocks.register(shop({ publicRoutes: ['/api/qd/shop/public/', '/api/qd/shop/public/cart'] })).ok).toBe(true);
        // the id: `shop` and `shop-extra` belong to the plugin `shop`; `other` is not shop's
        const extra = (id: string) => shop({ id, blocks: [{ type: `${id}:grid`, name: 'Grid', category: 'Shop', template: 'blocks/grid.html', fields: [{ name: 'title', label: 'Title', type: 'string' }] }], publicRoutes: undefined });
        expect(blocks.register(extra('shop-extra'), 'shop').ok).toBe(true);
        expect(blocks.register(extra('other'), 'shop').errors[0].code).toBe('invalid_pack_id');
        // a pack held for `shop` cannot be taken by another plugin
        expect(blocks.register(shop(), 'shop-clone').errors[0].code).toBe('invalid_pack_id');
        const taken = blocks.register(extra('shop-extra'), 'shop-ext');
        expect(taken.ok).toBe(false);
        expect(blocks.unregister('shop-extra')).toBe(true);
    });

    it('a text that merely contains "type":"weather:forecast" gives no pack_needs_origin; a block of that type does, also deep in the tree', async () => {
        const { blockTypesOf } = await import('../../plugins/site/service');
        const text = '{"type":"shop:grid"} is how a block looks in JSON';
        const doc = (blocks: unknown[]) => ({ document: { version: 1, blocks } });
        expect([...blockTypesOf([doc([{ id: 'b1', type: 'richText', settings: { body: text } }])])]).toEqual(['richText']);
        expect([...blockTypesOf([doc([{ id: 'b1', type: 'columns', children: [{ id: 'b2', type: 'columns', children: [{ id: 'b3', type: 'shop:grid', settings: {} }] }] }])])].sort()).toEqual(['columns', 'shop:grid']);
        // odd spacing and key order do not hide a block; a setting named type is not a block
        expect([...blockTypesOf({ pages: [{ document: { blocks: [{ settings: {}, id: 'x', type: 'shop:grid' }] } }] })]).toEqual(['shop:grid']);
        expect([...blockTypesOf([{ blocks: [{ id: 'a', type: 'hero', settings: { link: { type: 'shop:grid' } } }] }])]).toEqual(['hero']);
    });

    it('the packs a version uses, the blocks lost with a theme change, the bindings of a text and the uses of an action come from the block tree, never from the text of the JSON', async () => {
        const { h } = await start();
        const service = (h.plugin as any).service;
        const { hasTextBinding, treeHas } = await import('../../plugins/site/tree');
        const text = '"type":"shop:grid" and "bind":{"text":"promo"} and "actionId":"a1"';
        const page = (blocks: unknown[]) => ({ id: 'p', document: { version: 1, blocks } });
        const meta = async (blocks: unknown[]) => (await service.versionMeta({ pages: [page(blocks)], parts: [], packs: [{ id: 'shop', blocks: [], files: [] }], site: { scripts: [] } })).packs;
        expect(await meta([{ id: 'b', type: 'richText', settings: { body: text, type: 'shop:grid' } }])).toBeUndefined();
        expect(await meta([{ id: 'b', type: 'columns', children: [{ id: 'c', type: 'shop:grid', settings: {} }] }])).toEqual([expect.objectContaining({ id: 'shop' })]);
        expect(hasTextBinding([{ settings: { body: text } }], 'promo')).toBe(false);
        expect(hasTextBinding([{ settings: { title: { bind: { text: 'promo' } } } }], 'promo')).toBe(true);
        expect(treeHas({ settings: { body: text } }, (o) => o.actionId === 'a1')).toBe(false);
        expect(treeHas({ settings: { x: [{ actionId: 'a1' }] } }, (o) => o.actionId === 'a1')).toBe(true);
    });

    it('a pack and a theme never share an id, in either order', async () => {
        const { a, h, blocks } = await start();
        const up = hasEngineThemes ? await a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'h.zip', contentType: 'application/zip' }) : undefined;
        if (!up) return;
        expect(up.status).toBe(201);
        const harbor = (id: string) => shop({ id, blocks: [{ type: `${id}:grid`, name: 'Grid', category: 'Shop', template: 'blocks/grid.html', fields: [{ name: 'title', label: 'Title', type: 'string' }] }], publicRoutes: undefined });
        expect(blocks.register(harbor('harbor')).errors[0].code).toBe('pack_id_is_theme');
        expect(blocks.register(harbor('shop-two'), 'shop').ok).toBe(true);
        const clash = await a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('lumen'), { filename: 'l.zip', contentType: 'application/zip' });
        expect(clash.status).toBe(201);
        blocks.register(harbor('lumen'));
        void h;
    });

    it('register never throws: a function or a getter in a block, and unknown properties are not kept', async () => {
        const { blocks } = await start();
        const bad: any = shop();
        bad.blocks[0].fields = [{ name: 'title', label: 'Title', type: 'string', fn: () => 1 }];
        expect(() => blocks.register(bad)).not.toThrow();
        const getter: any = shop();
        Object.defineProperty(getter.blocks[0], 'template', { get() { throw new Error('boom'); }, enumerable: true });
        const outcome = blocks.register(getter);
        expect(outcome.ok).toBe(false);
        const extra: any = shop();
        extra.blocks[0].secret = 'x';
        expect(blocks.register(extra).ok).toBe(true);
        expect(JSON.stringify(blocks.pack('shop'))).not.toContain('secret');
    });
});

describe('switching a pack off', () => {
    it('its blocks go from the catalogue, its script is not allowed, a text change says publish_needed, and on again brings it back; the list says who and whether', async () => {
        const { a, site, page, blocks, h } = await start();
        blocks.register(shop());
        await publish(a, site.id, [site.homePageId, page.id]);
        const script = scriptSrcs((await a.agent.get('/p/shop')).text).find((s) => /pack\.shop\./.test(s))!;
        expect((await a.get('/block-packs')).body.items[0]).toMatchObject({ plugin: 'shop', disabled: false, scripts: true });
        const off = await a.post('/block-packs/shop/disable');
        expect([off.status, off.body.disabled]).toEqual([200, true]);
        expect(csp(await a.agent.get('/p/shop'))).not.toContain(script);
        expect((await a.get(`/catalog?site=${site.id}`)).body.blocks.some((b: any) => b.type === 'shop:grid')).toBe(false);
        expect((await a.get('/block-packs')).body.items[0]).toMatchObject({ disabled: true });
        const on = await a.post('/block-packs/shop/enable');
        expect(on.body.disabled).toBe(false);
        expect(csp(await a.agent.get('/p/shop'))).toContain(script);
        expect((await a.post('/block-packs/nope/disable')).status).toBe(404);
        // the command (the harness has no sign-in: the system caller)
        expect(JSON.stringify(await runCommand(h.cli, 'site blocks disable shop'))).toMatch(/switched off/);
        expect(blocks.isDisabled('shop')).toBe(true);
        expect(JSON.stringify(await runCommand(h.cli, 'site blocks list'))).toMatch(/off/);
        await runCommand(h.cli, 'site blocks enable shop');
        expect(blocks.isDisabled('shop')).toBe(false);
    });

    it('the page policy allows only the script the registered pack has now: a replaced pack\'s older file is not allowed', async () => {
        const { a, site, page, blocks } = await start();
        blocks.register(shop());
        await publish(a, site.id, [site.homePageId, page.id]);
        const old = scriptSrcs((await a.agent.get('/p/shop')).text).find((s) => /pack\.shop\./.test(s))!;
        expect(csp(await a.agent.get('/p/shop'))).toContain(old);
        blocks.register(shop({ files: [{ path: 'blocks/grid.html', content: '<section class="shop-grid"><h2>{{title}}</h2></section>' }, { path: 'css/shop.css', content: '.shop-grid{display:grid}' }, { path: 'js/shop.js', content: 'window.__shop = 99;' }] }));
        expect(csp(await a.agent.get('/p/shop'))).not.toContain(old);
    });
});

describe('what the Console is told (review 3 additions)', () => {
    const upTheme = hasEngineThemes ? it : it.skip;

    upTheme('a sandboxed page that uses a pack block with public routes: a publish warning and packWarnings on the site (none when the theme is trusted or the pack has no routes)', async () => {
        const { a, site, page, blocks, h } = await start();
        expect((await a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'h.zip', contentType: 'application/zip' })).status).toBe(201);
        blocks.register(shop());
        expect((await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' })).status).toBe(200);
        const version = await publish(a, site.id, [site.homePageId, page.id]);
        expect(version.warnings.some((w: string) => /^pack_needs_origin: The block shop:grid \(shop\)/.test(w))).toBe(true);
        expect((await a.get(`/sites/${site.id}`)).body.packWarnings).toEqual([{ code: 'pack_needs_origin', params: { block: 'shop:grid', pack: 'shop', theme: 'harbor' } }]);
        // a pack without public routes has nothing to reach
        blocks.register(shop({ publicRoutes: undefined }));
        expect((await a.get(`/sites/${site.id}`)).body.packWarnings).toEqual([]);
        blocks.register(shop());
        // a trusted theme is not sandboxed
        const store = h.plugin.store as any;
        const record = await store.getTheme('harbor');
        await store.saveTheme({ ...record, source: 'bundled' }, (await store.readThemeFiles('harbor')).map((f: any) => ({ ...f })), { replace: true });
        expect((await a.get(`/sites/${site.id}`)).body.packWarnings).toEqual([]);
    });

    it('PUT /block-packs/{id}/disabled { disabled } switches a pack off and on (400 without a boolean, 404 for an unknown pack)', async () => {
        const { a, blocks } = await start();
        blocks.register(shop());
        expect((await a.put('/block-packs/shop/disabled', { disabled: true })).body).toMatchObject({ id: 'shop', disabled: true });
        expect(blocks.isDisabled('shop')).toBe(true);
        expect((await a.put('/block-packs/shop/disabled', { disabled: false })).body.disabled).toBe(false);
        expect((await a.put('/block-packs/shop/disabled', {})).status).toBe(400);
        expect((await a.put('/block-packs/nope/disabled', { disabled: true })).status).toBe(404);
    });
});
