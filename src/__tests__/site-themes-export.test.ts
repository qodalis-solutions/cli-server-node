/**
 * Themes, step 6: a site as a theme package. The result is installed with source `export`, downloads like any theme and is accepted again by the upload of step 2.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN, PNG, STORES, api, startSite, upload, type Harness, type StoreKind } from './site/site-test-helpers';
import { hasEngineThemes, packTheme } from './site/theme-fixtures';
import { readArchive } from '../../plugins/site/theme-archive';

const d = hasEngineThemes ? describe : describe.skip;
let h: Harness | undefined;
afterEach(async () => {
    await h?.dispose();
    h = undefined;
});
const raw = (r: any, cb: (e: Error | null, b: Buffer) => void) => {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c));
    r.on('end', () => cb(null, Buffer.concat(chunks)));
};

d.each(STORES)('export a site as a theme (%s store)', (kind: StoreKind) => {
    const start = async () => {
        h = await startSite(kind);
        const a = api(h);
        await a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'h.zip', contentType: 'application/zip' });
        return a;
    };

    it('exports tokens, header and footer, the chosen pages and their pictures; the package is accepted again and keeps the theme the site was on', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        await a.put(`/sites/${site.id}`, { headerMenuId: menu.id });
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', scheme: 'pine' });
        const picRes = await upload(a, site.id, PNG, 'logo.png', { alt: 'The logo' });
        const pic = picRes.body.item ?? picRes.body;
        const about = await a.page(site.id, { title: 'About us', document: { version: 1, blocks: [{ id: 'i1', type: 'image', settings: { image: pic.id } }, { id: 'r1', type: 'richText', settings: { body: 'Hello' } }] } });

        const res = await a.post(`/sites/${site.id}/theme/export`, { id: 'my-look', name: 'My look', version: '1.0.0', author: 'Me', description: 'Mine', pages: [site.homePageId, about.id] });
        expect([res.status, res.body.error, res.body.errors]).toEqual([201, undefined, undefined]);
        expect(res.body).toMatchObject({ id: 'my-look', source: 'export', version: '1.0.0', hasScripts: true, builtin: false });

        const download = await a.agent.get(`${ADMIN}/themes/my-look/download`).buffer(true).parse(raw);
        const files = readArchive(download.body).files;
        const names = files.map((f) => f.path);
        expect(names).toEqual(expect.arrayContaining(['theme.json', 'package.json', 'screenshots/cover.png', 'parts/header.json', 'parts/footer.json', 'pages/home.json', 'pages/about-us.json', 'assets/logo.png', 'js/harbor.js', 'css/harbor.css', 'blocks/hours.html']));
        const manifest = JSON.parse(Buffer.from(files.find((f) => f.path === 'theme.json')!.content as Uint8Array).toString('utf8'));
        expect(manifest).toMatchObject({ id: 'my-look', engine: expect.stringMatching(/^\^\d+\.\d+\.0$/), defaults: { header: 'header', footer: 'footer', home: 'home' }, pages: ['home', 'about-us'] });
        expect(manifest.tokens.colors.primary).toBe('#1f5a47');
        // the own blocks of the theme the site was on keep working, under the id of the copy
        expect(manifest.blocks.map((b: any) => b.type)).toContain('my-look:hours');
        // the picture is a package file with its alt text next to the field; the page link and the menu are the package's
        const page = JSON.parse(Buffer.from(files.find((f) => f.path === 'pages/about-us.json')!.content as Uint8Array).toString('utf8'));
        expect(page.document.blocks[0].settings).toMatchObject({ image: 'assets/logo.png', imageAlt: 'The logo' });
        expect(JSON.stringify(JSON.parse(Buffer.from(files.find((f) => f.path === 'parts/header.json')!.content as Uint8Array).toString('utf8')))).toContain('"menu":"header"');

        // an export is a package like any other: the same bytes go through the upload (replace: it is installed already)
        const again = await a.agent.post(`${ADMIN}/themes/upload?replace=1`).attach('file', download.body, { filename: 'my-look.zip', contentType: 'application/zip' });
        expect([again.status, again.body.id]).toEqual([200, 'my-look']);
        // and can start a site
        const fresh = await a.agent.post(`${ADMIN}/sites`).send({ name: 'Copy', pathPrefix: '/copy', themeId: 'my-look', pages: ['home', 'about-us'] });
        expect([fresh.status, fresh.body.error, fresh.body.errors]).toEqual([201, undefined, undefined]);
        expect(h!.audit.some((e) => e.event === 'site.theme.export')).toBe(true);
    });

    it('the fonts the site uploaded travel with the theme (font_included, licence optional); a shared block is replaced by a copy of its part', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const WOFF2 = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(60)]);
        const fontRes = await upload(a, site.id, WOFF2, 'brand.woff2', { alt: '' });
        const font = fontRes.body.item ?? fontRes.body;
        expect(fontRes.status).toBe(201);
        const theme = { ...site.theme, fontBody: 'custom:brand', fonts: { custom: [{ id: 'brand', family: 'Brand Sans', media: font.id, weight: 400 }] } };
        expect((await a.put(`/sites/${site.id}`, { theme })).status).toBe(200);
        const shared = (await a.post(`/sites/${site.id}/parts`, { kind: 'shared', name: 'Promo', document: { version: 1, blocks: [{ id: 'p1', type: 'richText', settings: { body: 'Promo text' } }] } })).body;
        const page = await a.page(site.id, { title: 'Landing', document: { version: 1, blocks: [{ id: 's1', type: 'shared', settings: { part: shared.id } }, { id: 's2', type: 'shared', settings: { part: shared.id } }] } });

        const res = await a.post(`/sites/${site.id}/theme/export`, { id: 'with-font', name: 'With font', version: '1.0.0', author: 'Me', pages: [page.id], licence: 'OFL 1.1 - the font may be redistributed.' });
        expect([res.status, res.body.error, res.body.errors]).toEqual([201, undefined, undefined]);
        const codes = res.body.warnings.map((w: any) => w.code);
        expect(codes).toContain('font_included');
        expect(codes).toContain('shared_inlined');
        expect(res.body.warnings.find((w: any) => w.code === 'font_included').message).toMatch(/This theme includes the font Brand Sans\. Make sure its licence allows redistribution/);
        const download = await a.agent.get(`${ADMIN}/themes/with-font/download`).buffer(true).parse(raw);
        const files = readArchive(download.body).files;
        const names = files.map((f) => f.path);
        expect(names).toEqual(expect.arrayContaining(['fonts/site-brand.woff2', 'css/site-fonts.css', 'licenses/site-brand.txt']));
        const text = (p: string) => Buffer.from(files.find((f) => f.path === p)!.content as Uint8Array).toString('utf8');
        expect(text('css/site-fonts.css')).toContain('--qs-font-body: "Brand Sans"');
        const manifest = JSON.parse(text('theme.json'));
        expect(manifest.fonts).toContainEqual({ family: 'Brand Sans', file: 'fonts/site-brand.woff2', weight: '400', style: 'normal' });
        expect(manifest.css).toContain('css/site-fonts.css');
        expect(manifest.tokens.fonts).toBeUndefined();
        const doc = JSON.parse(text('pages/landing.json')).document;
        expect(doc.blocks.map((b: any) => b.type)).toEqual(['richText', 'richText']);
        expect(new Set(doc.blocks.map((b: any) => b.id)).size).toBe(2);
        // and without a licence text the export still works
        const again = await a.post(`/sites/${site.id}/theme/export`, { id: 'with-font-2', name: 'With font 2', version: '1.0.0', author: 'Me', pages: [page.id] });
        expect(again.status).toBe(201);
    });

    it('a site on the built-in look exports with a generated cover; the id must be free (409) unless replace; bad input is 400', async () => {
        const a = await start();
        const site = await a.site();
        const ok = await a.post(`/sites/${site.id}/theme/export`, { id: 'plain', name: 'Plain', version: '0.1.0', author: 'Me' });
        expect([ok.status, ok.body.code, ok.body.errors]).toEqual([201, undefined, undefined]);
        expect(ok.body.hasScripts).toBe(false);
        const again = await a.post(`/sites/${site.id}/theme/export`, { id: 'plain', name: 'Plain', version: '0.1.0', author: 'Me' });
        expect([again.status, again.body.code]).toEqual([409, 'theme_exists']);
        const replaced = await a.post(`/sites/${site.id}/theme/export`, { id: 'plain', name: 'Plain', version: '0.1.1', author: 'Me', replace: true });
        expect([replaced.status, replaced.body.version]).toEqual([200, '0.1.1']);
        for (const [body, field] of [[{ id: 'Bad Id' }, 'id'], [{ id: 'base' }, 'id'], [{ id: 'ok-id', version: '1' }, 'version'], [{ id: 'ok-id', pages: ['nope'] }, 'pages']] as const) {
            const res = await a.post(`/sites/${site.id}/theme/export`, { name: 'X', version: '1.0.0', author: 'Me', ...body });
            expect([res.status, res.body.field]).toEqual([400, field]);
        }
    });
});

d.each(STORES)('export: links, pictures and restore (%s store)', (kind: StoreKind) => {
    const start = async () => {
        h = await startSite(kind);
        const a = api(h);
        await a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'h.zip', contentType: 'application/zip' });
        return a;
    };
    const link = (pageId: string) => ({ type: 'page', pageId });
    const pagesOf = (files: Array<{ path: string; content: Uint8Array | string }>) => Object.fromEntries(files.filter((f) => f.path.startsWith('pages/')).map((f) => [f.path, JSON.parse(Buffer.from(f.content as Uint8Array).toString('utf8'))]));

    it('page links hold the exported page ids (buttons, cards, list rows), a link to a page that is not exported is `#` with the warning link_left_out naming it, and the installed copy links to its own pages', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const about = await a.page(site.id, { title: 'About us' });
        const secret = await a.page(site.id, { title: 'Secret page' });
        const set = async (pageId: string, blocks: unknown[]) => {
            const cur = (await a.get(`/pages/${pageId}`)).body;
            const res = await a.put(`/pages/${pageId}`, { revision: cur.revision, document: { version: 1, blocks } });
            expect([res.status, res.body.error]).toEqual([200, undefined]);
        };
        await set(site.homePageId, [
            { id: 'hero', type: 'hero', settings: { title: 'Welcome', primaryLabel: 'About', primaryLink: link(about.id), secondaryLabel: 'Secret', secondaryLink: link(secret.id) } },
            { id: 'cta', type: 'cta', settings: { title: 'More', primaryLabel: 'Read', primaryLink: link(about.id) } },
        ]);
        const res = await a.post(`/sites/${site.id}/theme/export`, { id: 'linked', name: 'Linked', version: '1.0.0', author: 'Me', pages: [site.homePageId, about.id] });
        expect([res.status, res.body.error]).toEqual([201, undefined]);
        const warnings = (res.body.warnings as Array<{ code: string; message: string; params?: any }>).filter((w) => w.code === 'link_left_out');
        expect(warnings).toHaveLength(1);
        expect(warnings[0].message).toContain('Secret page');
        const download = await a.agent.get(`${ADMIN}/themes/linked/download`).buffer(true).parse(raw);
        const pages = pagesOf(readArchive(download.body).files);
        const home = pages['pages/home.json'].document.blocks;
        expect(home[0].settings.primaryLink).toEqual({ type: 'page', pageId: 'about-us' });
        expect(home[0].settings.secondaryLink).toEqual({ type: 'url', url: '#' });
        expect(home[1].settings.primaryLink).toEqual({ type: 'page', pageId: 'about-us' });
        // installed on another site, the link goes to that site's own page
        const fresh = await a.agent.post(`${ADMIN}/sites`).send({ name: 'Copy', pathPrefix: '/copy', themeId: 'linked', pages: ['home', 'about-us'] });
        expect([fresh.status, fresh.body.error]).toEqual([201, undefined]);
        const list = (await a.get(`/sites/${fresh.body.id}/pages?size=50`)).body.items;
        const aboutCopy = list.find((p: any) => p.title === 'About us');
        const homeCopy = (await a.get(`/pages/${fresh.body.homePageId}`)).body;
        expect(homeCopy.document.blocks[0].settings.primaryLink).toEqual({ type: 'page', pageId: aboutCopy.id });
    });

    it('an empty picture value is not a dropped picture', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const cur = (await a.get(`/pages/${site.homePageId}`)).body;
        await a.put(`/pages/${site.homePageId}`, { revision: cur.revision, document: { version: 1, blocks: [{ id: 'hero', type: 'hero', settings: { title: 'Hi', image: '' } }] } });
        const res = await a.post(`/sites/${site.id}/theme/export`, { id: 'empty-pic', name: 'Empty pic', version: '1.0.0', author: 'Me', pages: [site.homePageId] });
        expect(res.status).toBe(201);
        expect((res.body.warnings as Array<{ code: string }>).some((w) => w.code === 'picture_left_out')).toBe(false);
    });

    it('every way a restore can be wrong is 400 invalid_restore, the tokens too', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/demo' });
        const done = (await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' })).body;
        const badTokens = await a.post(`/sites/${site.id}/theme`, { restore: { ...done.undo, tokens: { colors: { primary: 'not-a-colour' } } } });
        expect([badTokens.status, badTokens.body.code]).toEqual([400, 'invalid_restore']);
        const noTokens = await a.post(`/sites/${site.id}/theme`, { restore: { ...done.undo, tokens: undefined } });
        expect([noTokens.status, noTokens.body.code]).toEqual([400, 'invalid_restore']);
    });
});
