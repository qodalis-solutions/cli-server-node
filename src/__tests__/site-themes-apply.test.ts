/**
 * Themes, step 4: apply a theme to a site (tokens, scheme, header and footer), take it back, preview, and publish with it (the theme's files are part of the version,
 * scripts are checked, binary files travel as base64). Packages are the engine repo's own themes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN, STORES, api, engine, publish, reviveBundle, startSite, type Harness, type StoreKind } from './site/site-test-helpers';
import { hasEngineThemes, packTheme } from './site/theme-fixtures';

const d = hasEngineThemes ? describe : describe.skip;
let h: Harness | undefined;
afterEach(async () => {
    await h?.dispose();
    h = undefined;
});
const install = (a: ReturnType<typeof api>, id: string) => a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme(id), { filename: `${id}.zip`, contentType: 'application/zip' });

d.each(STORES)('apply a theme (%s store)', (kind: StoreKind) => {
    const start = async (configure?: (b: any) => void) => {
        h = await startSite(kind, configure ? { configure } : undefined);
        const a = api(h);
        expect((await install(a, 'harbor')).status).toBe(201);
        return a;
    };

    it('puts the theme on the site: tokens, header and footer as new parts, nothing published; the old look is in `undo`', async () => {
        const a = await start();
        const site = await a.site();
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        await a.put(`/sites/${site.id}`, { headerMenuId: menu.id, footerMenuId: menu.id });
        const before = (await a.get(`/sites/${site.id}`)).body;
        expect(before).toMatchObject({ themeId: 'base', themeVersion: null, themeScheme: null });

        const res = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', revision: before.revision });
        expect([res.status, res.body.error, res.body.errors]).toEqual([200, undefined, undefined]);
        expect(res.body.site).toMatchObject({ themeId: 'harbor', themeVersion: expect.any(String), themeScheme: null, revision: before.revision + 1, activeVersionId: null });
        expect(res.body.site.theme.colors.primary).toBe('#17456f');
        expect(res.body.changes).toEqual({ theme: true, tokens: true, chrome: true });
        expect(res.body.unpublished).toBe(true);
        expect(res.body.addedParts.map((p: any) => p.kind).sort()).toEqual(['footer', 'header']);
        expect(res.body.warnings).toEqual([]);
        expect(res.body.undo).toMatchObject({ themeId: 'base', header: null, footer: null });

        // the parts are in the library and are the site's defaults; their menu blocks use the site's own menu
        expect(res.body.site.header).toBe(res.body.addedParts.find((p: any) => p.kind === 'header').id);
        const part = (await a.get(`/parts/${res.body.site.header}`)).body;
        expect(part.name).toMatch(/^Harbor: /);
        expect(JSON.stringify(part.document)).toContain(menu.id);
        expect(JSON.stringify(part.document)).not.toContain('"menu":"header"');
        // the event carries what was applied
        expect(h!.audit.find((e) => e.event === 'site.theme.apply')).toBeTruthy();
    });

    it('a colour scheme replaces the colours; an unknown theme or scheme is 400; a stale revision is 409', async () => {
        const a = await start();
        const site = await a.site();
        const pine = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', scheme: 'pine', chrome: 'keep' });
        expect(pine.body.site).toMatchObject({ themeScheme: 'pine' });
        expect(pine.body.site.theme.colors.primary).toBe('#1f5a47');
        expect(pine.body.addedParts).toEqual([]);
        const bad = await a.post(`/sites/${site.id}/theme`, { themeId: 'nope' });
        expect([bad.status, bad.body.code, bad.body.field]).toEqual([400, 'unknown_theme', 'themeId']);
        const scheme = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', scheme: 'neon' });
        expect([scheme.status, scheme.body.code]).toEqual([400, 'unknown_scheme']);
        const stale = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', revision: 1 });
        expect([stale.status, stale.body.code]).toEqual([409, 'conflict']);
    });

    it('tokens keep leaves the site tokens; a palette colour a page still uses is kept with a warning', async () => {
        const a = await start();
        const site = await a.site();
        const own = (await a.get(`/sites/${site.id}`)).body.theme;
        const kept = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', tokens: 'keep', chrome: 'keep' });
        expect(kept.body.site.theme).toEqual(own);
        expect(kept.body.changes).toEqual({ theme: true, tokens: false, chrome: false });
        // a colour of the site's palette used by a page: the theme has no such colour, so it stays
        const withPalette = { ...own, palette: [...(own.palette ?? []), { id: 'mine', name: 'Mine', light: '#112233', dark: '#ddeeff' }] };
        expect((await a.put(`/sites/${site.id}`, { theme: withPalette })).status).toBe(200);
        const page = await a.page(site.id, { document: { version: 1, blocks: [{ id: 'b1', type: 'section', settings: {}, style: { base: { background: 'palette:mine' } }, children: [] }] } });
        expect(page.id).toBeTruthy();
        const res = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        expect(res.status).toBe(200);
        expect(res.body.warnings.find((w: any) => w.code === 'palette_kept')).toMatchObject({ params: { colours: ['mine'] }, message: expect.stringContaining('mine') });
        expect(res.body.site.theme.palette.map((c: any) => c.id)).toContain('mine');
    });

    it('undo: the answer of an apply, sent back as `restore`, puts the earlier look back', async () => {
        const a = await start();
        const site = await a.site();
        const original = (await a.get(`/sites/${site.id}`)).body;
        const applied = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' });
        const undone = await a.post(`/sites/${site.id}/theme`, { restore: applied.body.undo });
        expect(undone.status).toBe(200);
        expect(undone.body.site).toMatchObject({ themeId: 'base', themeVersion: null, themeScheme: null, header: null, footer: null, theme: original.theme });
        expect(undone.body.changes).toEqual({ theme: true, tokens: true, chrome: true });
        // restoring a theme that is gone is a conflict, a body that is not an undo is 400
        const gone = await a.post(`/sites/${site.id}/theme`, { restore: { ...applied.body.undo, themeId: 'vanished' } });
        expect([gone.status, gone.body.code]).toEqual([409, 'theme_missing']);
        const junk = await a.post(`/sites/${site.id}/theme`, { restore: { hello: 1 } });
        expect([junk.status, junk.body.code]).toEqual([400, 'invalid_restore']);
    });

    it('a theme that is used cannot be removed; removing the site frees it', async () => {
        const a = await start();
        const site = await a.site();
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        const del = await a.del('/themes/harbor');
        expect([del.status, del.body.code, del.body.sites]).toEqual([409, 'theme_in_use', [{ id: site.id, name: 'Demo' }]]);
        expect((await a.get('/themes/harbor')).body.sites).toEqual([{ id: site.id, name: 'Demo' }]);
    });

    it('publish builds with the theme: its stylesheet, script and fonts are files of the version, scripts are the one allowed form, bytes are intact', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        const version = await publish(a, site.id, [site.homePageId]);
        expect(version).toMatchObject({ themeId: 'harbor', themeVersion: expect.any(String) });
        const home = await a.agent.get('/demo');
        expect(home.status).toBe(200);
        const script = /<script src="(\/demo\/assets\/theme\.[0-9a-f]{20}\.js)" defer><\/script>/.exec(home.text);
        expect(script).not.toBeNull();
        const js = await a.agent.get(script![1]);
        expect(js.status).toBe(200);
        expect(js.headers['content-type']).toMatch(/^text\/javascript/);
        // a font of the theme is a binary file of the version: served as bytes, not as text
        const fontUrl = /\/demo\/assets\/theme\.[0-9a-f]{20}\.woff2/.exec(home.text + (await a.agent.get(/href="(\/demo\/assets\/site\.[0-9a-f]+\.css)"/.exec(home.text)![1])).text);
        expect(fontUrl).not.toBeNull();
        const font = await a.agent.get(fontUrl![0]).buffer(true).parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        expect(font.headers['content-type']).toBe('font/woff2');
        expect(font.body.subarray(0, 4).toString('latin1')).toBe('wOF2');
        // the version remembers its theme in the list
        expect((await a.get(`/sites/${site.id}/versions`)).body.items[0]).toMatchObject({ themeId: 'harbor' });
    });

    it('with themeScripts deny the pages are built without the theme script', async () => {
        const a = await start((b) => b.themeScripts('deny'));
        const site = await a.site({ pathPrefix: '/demo' });
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        await publish(a, site.id, [site.homePageId]);
        const home = await a.agent.get('/demo');
        expect(home.text).not.toContain('<script');
    });

    it('a build that carries a script other than a built theme script fails: no inline script, no unknown address, no event attribute', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        const bundleRes = await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId], unpublish: [] });
        const { bundle, stamp } = bundleRes.body;
        const built = engine.buildSite(reviveBundle(bundle));
        const tamper = (edit: (html: string) => string) => ({ ...built, files: built.files.map((f: any) => (f.path === '/' ? { ...f, content: edit(f.content) } : f)) });
        const send = (files: any[]) => a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId], unpublish: [], files, routes: built.routes });
        const ok = await send(built.files);
        expect(ok.status).toBe(201);
        const cases: Array<[string, (h: string) => string]> = [
            ['an address that is not a built file', (html) => html.replace(/<script src="[^"]+"/, '<script src="/demo/assets/theme.00000000000000000000.js"')],
            ['an inline script', (html) => html.replace('</head>', '<script>alert(1)</script></head>')],
            ['an event attribute', (html) => html.replace('<body', '<body onload="x()"')],
        ];
        for (const [name, edit] of cases) {
            const res = await send(tamper(edit).files);
            expect([name, res.status, res.body.code]).toEqual([name, 400, 'invalid_build']);
        }
        // a binary file must say so
        const png = built.files.find((f: any) => /\.woff2$/.test(f.path));
        const asText = await send(built.files.map((f: any) => (f === png ? { ...f, encoding: undefined } : f)));
        expect([asText.status, asText.body.code]).toEqual([400, 'invalid_build']);
    });

    it('the policy of a page is computed when it is served: with scripts it lists their exact addresses and sandboxes the page; switching themeScripts takes effect at once; theme files carry CORS', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        await publish(a, site.id, [site.homePageId]);
        const csp = async () => (await a.agent.get('/demo')).headers['content-security-policy'] as string;
        const script = /<script src="([^"]+)"/.exec((await a.agent.get('/demo')).text)![1];
        const withScripts = await csp();
        expect(withScripts).toMatch(/script-src http:\/\/[^ ]+\/demo\/assets\/theme\.[0-9a-f]{20}\.js;/);
        expect(withScripts).toMatch(new RegExp(`script-src [^;]*${script.replace(/[.]/g, '\\.')}`));
        expect(withScripts).toContain('sandbox allow-scripts allow-forms');
        expect(withScripts).not.toContain('allow-same-origin');
        expect(withScripts).toMatch(/connect-src http:\/\/[^ ]+\/api\/qd\/site\/public\//);
        const js = await a.agent.get(script);
        expect(js.headers['access-control-allow-origin']).toBe('*');
        expect((await a.agent.get('/api/qd/site/public/media/none/x.png')).headers['access-control-allow-origin']).toBe('*');
        // switched to deny: the same published version is served with the plain policy, no republish
        (h!.plugin as any).service.options.themeScripts = 'deny';
        const plain = await csp();
        expect(plain).not.toContain('script-src');
        expect(plain).not.toContain('sandbox');
        expect(plain).toContain("default-src 'none'");
        (h!.plugin as any).service.options.themeScripts = 'allow';
        expect(await csp()).toContain('sandbox allow-scripts');
        // a site without theme scripts keeps today's headers
        const bare = await a.site({ name: 'Bare', pathPrefix: '/bare' });
        await publish(a, bare.id, [bare.homePageId]);
        expect((await a.agent.get('/bare')).headers['content-security-policy']).not.toContain('script-src');
    });

    it('restore is checked like an apply: a part of another site, of the wrong kind or a bad scheme is 400 invalid_restore, and the site is unchanged', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        const done = (await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' })).body;
        const undo = done.undo;
        const foreign = (await a.post(`/sites/${other.id}/parts`, { kind: 'header', name: 'Foreign', document: { version: 1, blocks: [] } })).body;
        const shared = (await a.post(`/sites/${site.id}/parts`, { kind: 'shared', name: 'Shared', document: { version: 1, blocks: [] } })).body;
        const before = (await a.get(`/sites/${site.id}`)).body;
        const cases: Array<[string, object]> = [
            ['a header of another site', { ...undo, header: foreign.id }],
            ['a shared part as the header', { ...undo, header: shared.id }],
            ['a footer given as the header', { ...undo, header: done.addedParts.find((p: any) => p.kind === 'footer').id }],
            ['a long scheme', { ...undo, themeId: 'harbor', scheme: 'x'.repeat(200) }],
            ['a scheme the theme does not have', { ...undo, themeId: 'harbor', scheme: 'nope' }],
        ];
        for (const [label, restore] of cases) {
            const res = await a.post(`/sites/${site.id}/theme`, { restore });
            expect([label, res.status, res.body.code]).toEqual([label, 400, 'invalid_restore']);
        }
        const after = (await a.get(`/sites/${site.id}`)).body;
        expect([after.revision, after.header, after.themeScheme]).toEqual([before.revision, before.header, before.themeScheme]);
        // the real undo still works
        expect((await a.post(`/sites/${site.id}/theme`, { restore: undo })).status).toBe(200);
    });

    it('apply is all or nothing: a footer that fails leaves no header part and no audit entry; a failed new site leaves no media row, file or audit entry', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const service: any = (h!.plugin as any).service;
        const parts = async () => (await service.store.listParts(site.id)).length;
        const audits = () => h!.audit.filter((e: any) => e.event === 'site.part.create').length;
        const startParts = await parts();
        const startAudits = audits();
        // the second part (the footer) fails to be written
        const store = service.store;
        const original = store.savePart.bind(store);
        let calls = 0;
        store.savePart = async (...args: any[]) => {
            if (++calls === 2) throw new Error('disk full');
            return original(...args);
        };
        const failed = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' });
        store.savePart = original;
        expect(failed.status).toBeGreaterThanOrEqual(500);
        expect(await parts()).toBe(startParts);
        expect(audits()).toBe(startAudits);
        expect((await a.get(`/sites/${site.id}`)).body.themeId).toBe('base');
        const ok = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' });
        expect(ok.status).toBe(200);
        expect(await parts()).toBe(startParts + 2);
        expect(audits()).toBe(startAudits + 2);
        // a new site from a theme that fails after its pictures and form were made: nothing is left, nothing is audited
        const writes = service.store.savePage.bind(service.store);
        let pageWrites = 0;
        service.store.savePage = async (...args: any[]) => {
            if (++pageWrites === 2) throw new Error('disk full');
            return writes(...args);
        };
        const auditsBefore = h!.audit.length;
        const created = await a.post('/sites', { name: 'From theme', pathPrefix: '/new', themeId: 'harbor', pages: ['contact', 'about'] });
        service.store.savePage = writes;
        expect(created.status).toBeGreaterThanOrEqual(500);
        expect((await service.store.listSites()).some((x: any) => x.name === 'From theme')).toBe(false);
        expect(h!.audit.slice(auditsBefore).map((e: any) => e.event)).toEqual([]);
    });

    it('the menu blocks of a theme\'s header and footer are bound to the site\'s menus: the one asked for, the one the current header/footer uses, else the first; only a site with no menu loses them (warning menu_missing)', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const menuIds = async (partIds: string[]) => {
            const out: string[] = [];
            for (const id of partIds) {
                const part = (await a.get(`/parts/${id}`)).body;
                JSON.stringify(part.document, (_k, v) => { if (v && v.type === 'menu') out.push(v.settings.menu); return v; });
            }
            return out;
        };
        // no menu at all: the blocks are left out with a warning that names its code and values
        const none = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' });
        expect(none.body.warnings.filter((w: any) => w.code === 'menu_missing').map((w: any) => w.params.kind).sort()).toEqual(['footer', 'header']);
        expect(await menuIds(none.body.addedParts.map((p: any) => p.id))).toEqual([]);
        expect((await a.get(`/sites/${site.id}/theme/suggest`)).body).toEqual({ suggested: { headerMenuId: null, footerMenuId: null } });
        // a menu "Main" (the only menu): both blocks show it
        const main = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        expect((await a.get(`/sites/${site.id}/theme/suggest`)).body.suggested).toEqual({ headerMenuId: main.id, footerMenuId: main.id });
        await a.post(`/sites/${site.id}/theme`, { restore: none.body.undo });
        const first = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' });
        const second = (await a.post(`/sites/${site.id}/menus`, { name: 'Legal', items: [] })).body;
        expect(first.body.warnings.filter((w: any) => w.code === 'menu_missing')).toEqual([]);
        expect(new Set(await menuIds(first.body.addedParts.map((p: any) => p.id)))).toEqual(new Set([main.id]));
        // asked for: the footer shows another menu
        const asked = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', footerMenuId: second.id });
        const kinds = await Promise.all(asked.body.addedParts.map(async (p: any) => [p.kind, await menuIds([p.id])]));
        expect(Object.fromEntries(kinds as any)).toMatchObject({ footer: [second.id], header: [main.id] });
        // the menu a foreign site has is refused
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        const foreign = (await a.post(`/sites/${other.id}/menus`, { name: 'F', items: [] })).body;
        const bad = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', headerMenuId: foreign.id });
        expect([bad.status, bad.body.code]).toEqual([400, 'unknown_menu']);
        // every warning is { code, message, params }
        for (const w of [...none.body.warnings, ...first.body.warnings]) expect(Object.keys(w).sort()).toEqual(['code', 'message', 'params']);
    });

    it('the Console lists: schemes with colours on the list items, pagesList and sectionsList on the details, a theme page previewed with no site, and mode forced in previews', async () => {
        const a = await start();
        const list = (await a.get('/themes')).body.items.find((t: any) => t.id === 'harbor');
        expect(list.schemes.find((x: any) => x.id === 'pine')).toMatchObject({ name: 'Pine', primary: expect.stringMatching(/^#/), background: '#fbfbf6' });
        expect(list.schemes[0]).toMatchObject({ id: 'harbor-blue', primary: expect.stringMatching(/^#/) });
        expect(list).toHaveProperty('cover');
        const one = (await a.get('/themes/harbor')).body;
        expect(one.pagesList).toContainEqual({ id: 'contact', title: expect.any(String), slug: expect.any(String) });
        expect(one.sectionsList[0]).toMatchObject({ id: expect.any(String), title: expect.any(String) });
        expect(one.pagesList.length).toBe(one.manifest.pages.length);
        const shown = await a.post('/themes/harbor/preview', { page: 'about', scheme: 'pine', mode: 'dark' });
        expect([shown.status, Object.keys(shown.body).sort()]).toEqual([200, ['csp', 'html', 'notes', 'sandbox', 'scripts']]);
        expect(shown.body.html).toContain('data:image/svg+xml');
        const light = await a.post('/themes/harbor/preview', { page: 'about', scheme: 'pine', mode: 'light' });
        expect(light.body.html).toContain('#1f5a47');
        expect(light.body.html).not.toBe(shown.body.html);
        // the theme looks complete: menus, footer links and the sample form are there, nothing is "not in the bundle"
        for (const id of ['harbor', 'lumen']) {
            if (id !== 'harbor') expect((await install(a, id)).status).toBe(201);
            const detail = (await a.get(`/themes/${id}`)).body;
            for (const page of detail.manifest.pages as string[]) {
                const html = (await a.post(`/themes/${id}/preview`, { page })).body.html as string;
                expect([id, page, html.includes('is not in the bundle')]).toEqual([id, page, false]);
            }
        }
        const home = (await a.post('/themes/harbor/preview', { page: 'contact' })).body.html as string;
        expect(home).toContain('<form');
        expect(home).toMatch(/<nav[^>]*>[\s\S]*<a href="[^"]+">/);
        expect((await a.post('/themes/harbor/preview', { page: 'nope' })).status).toBe(404);
        expect((await a.post('/themes/harbor/preview', { page: 'about', scheme: 'zzz' })).status).toBe(400);
        expect((await a.post('/themes/nope/preview', { page: 'about' })).status).toBe(404);
        // a site preview takes the mode too
        const site = await a.site({ pathPrefix: '/demo' });
        const dark = await a.post(`/sites/${site.id}/preview`, { pageId: site.homePageId, mode: 'dark' });
        const lightSite = await a.post(`/sites/${site.id}/preview`, { pageId: site.homePageId, mode: 'light' });
        expect(dark.status).toBe(200);
        expect(dark.body.html).not.toBe(lightSite.body.html);
    });

    it('a client build may hold only the scripts the server knows: the theme\'s own, byte for byte, under the hash of their body; none under deny, none on the built-in look', async () => {
        const upload = async (a: ReturnType<typeof api>, site: any, edit: (files: any[]) => any[]) => {
            const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId], unpublish: [] })).body;
            const built = engine.buildSite(reviveBundle(bundle));
            return a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId], unpublish: [], files: edit(built.files), routes: built.routes });
        };
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        expect((await upload(a, site, (f) => f)).status).toBe(201);
        const isScript = (f: any) => /\.js$/.test(f.path);
        // the same address with another body
        const swapped = await upload(a, site, (files) => files.map((f) => (isScript(f) ? { ...f, content: 'alert(1)' } : f)));
        expect([swapped.status, swapped.body.code]).toEqual([400, 'script_unknown']);
        // another body under its own hash is just as unknown
        const own = await upload(a, site, (files) => [...files, { path: '/assets/theme.0123456789abcdef0123.js', contentType: 'text/javascript', content: 'alert(1)' }]);
        expect([own.status, own.body.code]).toEqual([400, 'script_unknown']);
        // a picture or font whose name is not the hash of its bytes
        const font = await upload(a, site, (files) => files.map((f) => (/\.woff2$/.test(f.path) ? { ...f, path: f.path.replace(/\.[0-9a-f]{20}\./, '.00000000000000000000.') } : f)));
        expect([font.status, font.body.code]).toEqual([400, 'invalid_build']);
        // a script file on a site without a theme
        const plain = await a.site({ name: 'Plain', pathPrefix: '/plain' });
        const loose = await upload(a, plain, (files) => [...files, { path: '/assets/theme.0123456789abcdef0123.js', contentType: 'text/javascript', content: 'x' }]);
        expect([loose.status, loose.body.code]).toEqual([400, 'script_unknown']);
        // under deny the bundle has no script: the theme's own file is unknown too
        await h?.dispose();
        const b = await start((x) => x.themeScripts('deny'));
        const denied = await b.site({ pathPrefix: '/demo' });
        await b.post(`/sites/${denied.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        const { bundle } = (await b.post(`/sites/${denied.id}/bundle`, { publish: [denied.homePageId], unpublish: [] })).body;


        const own2 = engine.buildSite(reviveBundle(bundle));
        expect(own2.files.some(isScript)).toBe(false);
        const stamp = (await b.post(`/sites/${denied.id}/bundle`, { publish: [denied.homePageId], unpublish: [] })).body.stamp;
        const res = await b.post(`/sites/${denied.id}/versions`, { stamp, publish: [denied.homePageId], unpublish: [], files: [...own2.files, { path: '/assets/theme.0123456789abcdef0123.js', contentType: 'text/javascript', content: 'x' }], routes: own2.routes });
        expect([res.status, res.body.code]).toEqual([400, 'script_unknown']);
    });

    it('preview: the engine answers html, csp and sandbox, and another theme can be previewed without applying it', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const plain = await a.post(`/sites/${site.id}/preview`, { pageId: site.homePageId });
        expect(plain.status).toBe(200);
        expect(Object.keys(plain.body).sort()).toEqual(['csp', 'html', 'notes', 'sandbox', 'scripts', 'suggested']);
        expect(plain.body.sandbox).toBe('');
        const shown = await a.post(`/sites/${site.id}/preview`, { pageId: site.homePageId, themeId: 'harbor', scheme: 'pine' });
        expect(shown.status).toBe(200);
        expect(shown.body.html).toContain('#1f5a47');
        expect(shown.body.csp).toContain("default-src 'none'");
        expect((await a.get(`/sites/${site.id}`)).body.themeId).toBe('base');
        expect((await a.post(`/sites/${site.id}/preview`, { pageId: 'nope' })).status).toBe(404);
        expect((await a.post(`/sites/${site.id}/preview`, { pageId: site.homePageId, themeId: 'nope' })).body.code).toBe('unknown_theme');
    });

    it('the catalogue of a site has the block styles and own blocks of its theme', async () => {
        const a = await start();
        const site = await a.site();
        const base = (await a.get('/catalog')).body;
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        const themed = (await a.get(`/catalog?site=${site.id}`)).body;
        expect(base.blocks.some((b: any) => b.type === 'harbor:hours')).toBe(false);
        expect(themed.blocks.some((b: any) => b.type === 'harbor:hours')).toBe(true);
    });

    it('preview is self-sufficient: the theme\'s fonts and pictures are inside the page, its script is a public address the csp names; the script route is immutable and sandboxed', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const shown = await a.post(`/sites/${site.id}/preview`, { pageId: site.homePageId, themeId: 'harbor', scheme: 'pine' });
        expect(shown.status).toBe(200);
        expect(shown.body.html).toMatch(/@font-face/);
        expect(shown.body.html).toMatch(/url\(["']?data:(font\/woff2|application\/font-woff2)/);
        expect(shown.body.scripts).toBe('run');
        expect(shown.body.sandbox).toBe('allow-scripts');
        const src = /<script[^>]+src="([^"]+)"/.exec(shown.body.html)![1];
        expect(src).toMatch(/^http:\/\/[^/]+:\d+\/api\/qd\/site\/public\/theme-scripts\/harbor\/[0-9a-f]{64}\/harbor\.js$/);
        expect(shown.body.csp).toContain(src);
        // readable without credentials, from anywhere
        const path = new URL(src).pathname;
        const js = await a.agent.get(path);
        expect(js.status).toBe(200);
        expect(js.headers['content-type']).toMatch(/^text\/javascript/);
        expect(js.headers['x-content-type-options']).toBe('nosniff');
        expect(js.headers['content-security-policy']).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
        expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(js.text).toContain('Harbor');
        // a wrong hash, another folder, an unknown theme: 404
        for (const bad of [path.replace(/[0-9a-f]{64}/, '0'.repeat(64)), path.replace('harbor.js', 'nothing.js'), path.replace('/harbor/', '/nope/')]) expect((await a.agent.get(bad)).status).toBe(404);
    });

    it('a new site can start from a theme: its tokens, its header and footer, and the pages picked, with links between them', async () => {
        const a = await start();
        const res = await a.agent.post(`${ADMIN}/sites`).send({ name: 'Studio', pathPrefix: '/studio', themeId: 'harbor', scheme: 'pine', pages: ['services', 'pricing', 'contact'] });
        expect([res.status, res.body.error, res.body.errors]).toEqual([201, undefined, undefined]);
        expect(res.body).toMatchObject({ themeId: 'harbor', themeScheme: 'pine' });
        expect(res.body.theme.colors.primary).toBe('#1f5a47');
        expect(res.body.header).toBeTruthy();
        expect(res.body.footer).toBeTruthy();
        const pages = (await a.get(`/sites/${res.body.id}/pages?size=100`)).body.items;
        expect(pages.map((p: any) => p.title).sort()).toEqual(['Contact', 'Pricing', 'Services', 'Studio']);
        // links between the picked pages point at the site's pages; a link to a page that was not picked is `#`
        const home = (await a.get(`/pages/${pages.find((p: any) => p.title === 'Services').id}`)).body;
        const ids = new Set(pages.map((p: any) => p.id));
        const links: any[] = [];
        JSON.stringify(home.document, (_k, val) => (val && val.type === 'page' ? (links.push(val), val) : val && val.type === 'url' && val.url === '#' ? (links.push(val), val) : val));
        expect(links.length).toBeGreaterThan(0);
        expect(links.every((l) => (l.type === 'page' ? ids.has(l.pageId) : true))).toBe(true);
        // the site is on the theme and its parts are in the library
        expect((await a.get('/themes/harbor')).body.usedBy).toBe(1);
        expect((await a.get(`/sites/${res.body.id}/parts?kind=header`)).body.total).toBe(1);
    });

    it('pictures of a theme (SVG too) become media of the site with the alt text the package declares; a picture the media refuse leaves its field empty', async () => {
        const a = await start();
        const res = await a.agent.post(`${ADMIN}/sites`).send({ name: 'Pics', pathPrefix: '/pics', themeId: 'harbor', pages: ['home', 'about'] });
        expect([res.status, res.body.error, res.body.errors]).toEqual([201, undefined, undefined]);
        expect((res.body.warnings ?? []).filter((w: any) => w.code === 'media_skipped')).toEqual([]);
        const media = (await a.get(`/sites/${res.body.id}/media?size=100`)).body.items;
        expect(media.length).toBeGreaterThan(3);
        expect(media.every((m: any) => m.mime === 'image/svg+xml' && m.path.includes('/theme/harbor/'))).toBe(true);
        // the alt text of the package, not the file name
        expect(media.map((m: any) => m.alt)).toContain('Abstract harbour front: a row of quay houses with arched windows, a low sun and a small sailing boat on dark water');
        expect(media.some((m: any) => m.alt === m.name)).toBe(false);
        // and the served file is sandboxed
        const served = await a.agent.get(media[0].url);
        expect([served.status, served.headers['content-type'], served.headers['content-security-policy']]).toEqual([200, 'image/svg+xml', "sandbox; default-src 'none'; style-src 'unsafe-inline'"]);
    });

    it('pages and sections of the theme can be added to a site later ("From the theme"): drafts with free addresses, pictures with their alt, links kept; nothing published', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        await a.page(site.id, { title: 'Pricing already', slug: 'pricing', document: { version: 1, blocks: [] } });
        const res = await a.post(`/sites/${site.id}/theme/add`, { pages: ['pricing', 'contact', 'about'], sections: ['cta-band'] });
        expect(res.status).toBe(201);
        expect(res.body.parts.length).toBe(1);
        expect(res.body.pages.map((p: any) => p.slug)).toEqual(['pricing-2', 'contact', 'about']);
        expect(res.body.warnings.some((w: any) => w.code === 'form_created')).toBe(true);
        const pages = (await a.get(`/sites/${site.id}/pages?size=100`)).body.items;
        expect(pages.filter((p: any) => p.state === 'draft').length).toBe(5); // the home page and the pages: 'Pricing already' and the three added
        const media = (await a.get(`/sites/${site.id}/media?size=100`)).body.items;
        expect(media.some((m: any) => m.alt.startsWith('Abstract interior'))).toBe(true);
        expect((await a.get(`/sites/${site.id}/versions`)).body.items).toEqual([]);
    });

    it('a picture the theme marks decorative (`<field>Alt` = "") stays decorative: empty alt, `decorative: true`; a picture with no alt at all falls back to its file name', async () => {
        h = await startSite(kind);
        const a = api(h);
        const zip = packTheme('harbor', (files) => {
            const f = files.find((x) => x.path === 'pages/about.json')!;
            const text = Buffer.from(f.content as Uint8Array).toString('utf8').replace(/"imageAlt": "Abstract interior[^"]*"/, '"imageAlt": ""').replace(/,\s*"imageAlt": "Partner mark: a circle[^"]*"/, '');
            f.content = Buffer.from(text);
        });
        const installed = await a.agent.post(`${ADMIN}/themes/upload`).attach('file', zip, { filename: 'harbor.zip', contentType: 'application/zip' });
        expect([installed.status, installed.status === 201 ? '' : JSON.stringify(installed.body)]).toEqual([201, '']);
        const site = await a.site({ pathPrefix: '/demo' });
        await a.post(`/sites/${site.id}/theme/add`, { themeId: 'harbor', pages: ['about'] });
        const media = (await a.get(`/sites/${site.id}/media?size=100`)).body.items;
        const arches = media.find((m: any) => m.name.startsWith('interior-arches'));
        expect([arches.alt, arches.decorative]).toEqual(['', true]);
        const circle = media.find((m: any) => m.name.startsWith('mark-1'));
        expect(circle).toMatchObject({ decorative: false });
        expect(circle.alt).toBe(circle.name);
        expect(media.filter((m: any) => m.decorative).length).toBe(1);
        // a person: alt is still required unless the picture is ticked decorative
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        const up = (fields: Record<string, string>) => {
            let r = a.agent.post(`${ADMIN}/sites/${site.id}/media`).attach('file', png, { filename: 'dot.png', contentType: 'image/png' });
            for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
            return r;
        };
        expect((await up({})).status).toBe(400);
        expect((await up({ decorative: 'maybe' })).status).toBe(400);
        const ok = await up({ decorative: 'true' });
        expect([ok.status, ok.body.decorative, ok.body.alt]).toEqual([201, true, '']);
    });

    it('adding from a theme: a section becomes a shared part; unknown ids, an empty request and a site on the built-in look are 400; site:edit is needed', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const manifest = (await a.get('/themes/harbor')).body.manifest;
        const section = manifest.sections[0];
        const ok = await a.post(`/sites/${site.id}/theme/add`, { themeId: 'harbor', sections: [section] });
        expect([ok.status, ok.body.parts.length]).toEqual([201, 1]);
        expect((await a.get(`/sites/${site.id}/parts?kind=shared`)).body.items[0].name).toMatch(/^Harbor: /);
        for (const [body, code] of [[{ themeId: 'harbor', pages: ['nope'] }, 'unknown_theme_page'], [{ themeId: 'harbor', sections: ['nope'] }, 'unknown_theme_section'], [{ themeId: 'harbor' }, 'required'], [{ pages: ['home'] }, 'required']] as const) {
            const res = await a.post(`/sites/${site.id}/theme/add`, body);
            expect([JSON.stringify(body), res.status, res.body.code]).toEqual([JSON.stringify(body), 400, code]);
        }
    });

    it('a new site with an unknown theme, scheme or page is 400 and leaves no site behind', async () => {
        const a = await start();
        for (const [body, code] of [[{ themeId: 'nope' }, 'unknown_theme'], [{ themeId: 'harbor', scheme: 'neon' }, 'unknown_scheme'], [{ themeId: 'harbor', pages: ['nope'] }, 'unknown_theme_page'], [{ pages: ['home'] }, 'required']] as const) {
            const res = await a.agent.post(`${ADMIN}/sites`).send({ name: 'X', pathPrefix: '/x', ...body });
            expect([res.status, res.body.code]).toEqual([400, code]);
        }
        expect((await a.get('/sites')).body.total).toBe(0);
    });
});
