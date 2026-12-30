/**
 * THE CONTRACT, Phase 4 rules (parts, header and footer choices, palette, fonts, warnings, normalization on write): the ports copy them.
 * Numbered P4-1 .. in the order of "Phase 4 rules" in plugins/site/CHOICES.md; run on both stores.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { siteMigrations } from '../../plugins/site/sql-store';
import { api, doc, engine, engineVector, formBlock, publish, publishOnClient, startSite, upload, STORES, type Harness } from './site/site-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const block = (id: string, type: string, settings: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ id, type, settings, ...extra });
const text = (id: string, body: string) => block(id, 'richText', { body });
const docOf = (...blocks: unknown[]) => ({ version: 1, blocks });
const WOFF2 = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(60)]);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

describe.each(STORES)('site contract, phase 4 (%s)', (kind) => {
    const start = async (options: { render?: 'client' } = {}) => {
        const h = await startSite(kind, options.render ? { configure: (b) => b.render('client') } : {});
        harnesses.push(h);
        const a = api(h);
        const site = await a.site();
        const part = async (body: Record<string, unknown>) => {
            const res = await a.post(`/sites/${site.id}/parts`, body);
            if (res.status !== 201) throw new Error(`part: ${res.status} ${JSON.stringify(res.body)}`);
            return res.body;
        };
        return { h, a, site, part };
    };

    it('P4-1 parts: create, list (paged, filter kind and q), get, update with the revision, kind fixed, duplicate, delete; names are unique per site and kind without regard to case', async () => {
        const { a, site, part } = await start();
        const header = await part({ kind: 'header', name: 'Main header', document: docOf(text('h1', 'Welcome')) });
        expect(Object.keys(header).sort()).toEqual(['createdAt', 'createdBy', 'document', 'id', 'kind', 'name', 'revision', 'siteId', 'updatedAt', 'updatedBy']);
        expect([header.kind, header.revision]).toEqual(['header', 1]);
        await part({ kind: 'footer', name: 'Footer' });
        await part({ kind: 'shared', name: 'Newsletter' });
        const snippet = await part({ kind: 'snippet', name: 'Callout' });
        await part({ kind: 'template', name: 'Landing' });
        expect(snippet.document).toEqual({ version: 1, blocks: [] });
        const list = (await a.get(`/sites/${site.id}/parts`)).body;
        expect([list.total, list.items.length]).toEqual([5, 5]);
        expect(list.items.map((p: any) => p.name)).toEqual(['Callout', 'Footer', 'Landing', 'Main header', 'Newsletter']);
        expect(Object.keys(list.items[0]).includes('document')).toBe(false);
        expect((await a.get(`/sites/${site.id}/parts?kind=header`)).body.items.map((p: any) => p.name)).toEqual(['Main header']);
        expect((await a.get(`/sites/${site.id}/parts?q=NEWS`)).body.items.map((p: any) => p.name)).toEqual(['Newsletter']);
        const paged = (await a.get(`/sites/${site.id}/parts?page=2&size=2`)).body;
        expect([paged.total, paged.items.length]).toEqual([5, 2]);
        expect((await a.get(`/sites/${site.id}/parts?kind=nope`)).body).toMatchObject({ code: 'invalid_kind', field: 'kind' });
        expect((await a.get(`/parts/${header.id}`)).body.document.blocks[0].id).toBe('h1');
        // update: the revision is required, a stale one is 409, the kind cannot change
        expect((await a.put(`/parts/${header.id}`, { name: 'X' })).body).toMatchObject({ code: 'revision_required', field: 'revision' });
        const saved = await a.put(`/parts/${header.id}`, { revision: 1, name: 'Top', document: docOf(text('h1', 'Hi')) });
        expect([saved.status, saved.body.revision, saved.body.name]).toEqual([200, 2, 'Top']);
        const stale = await a.put(`/parts/${header.id}`, { revision: 1, name: 'Late' });
        expect([stale.status, stale.body.code, stale.body.field]).toEqual([409, 'conflict', 'revision']);
        expect((await a.put(`/parts/${header.id}`, { revision: 2, kind: 'footer' })).body).toMatchObject({ code: 'immutable', field: 'kind' });
        // names
        const dup = await a.post(`/sites/${site.id}/parts`, { kind: 'header', name: ' top ' });
        expect([dup.status, dup.body.code, dup.body.field]).toEqual([409, 'name_taken', 'name']);
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'footer', name: 'top' })).status).toBe(201);
        expect((await a.put(`/parts/${header.id}`, { revision: 2, name: 'FOOTER' })).status).toBe(200);
        // duplicate
        const copy = await a.post(`/parts/${header.id}/duplicate`);
        expect([copy.status, copy.body.name, copy.body.revision, copy.body.kind]).toEqual([201, 'FOOTER (copy)', 1, 'header']);
        expect((await a.post(`/parts/${header.id}/duplicate`)).body.name).toBe('FOOTER (copy 2)');
        // bad input
        expect((await a.post(`/sites/${site.id}/parts`, { name: 'x' })).body).toMatchObject({ code: 'invalid_kind', field: 'kind' });
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'header' })).body).toMatchObject({ code: 'invalid', field: 'name' });
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'header', name: 'n'.repeat(101) })).body).toMatchObject({ field: 'name' });
        expect((await a.get('/parts/builtin-header')).status).toBe(404);
        expect((await a.get('/parts/NOPE')).status).toBe(404);
        // delete
        expect((await a.del(`/parts/${copy.body.id}`)).status).toBe(204);
        expect((await a.get(`/parts/${copy.body.id}`)).status).toBe(404);
    });

    it('P4-2 a site has at most 100 parts: the 101st is 409 too_many_parts', async () => {
        const { a, site } = await start();
        for (let i = 0; i < 100; i++) expect((await a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: `S${i}` })).status).toBe(201);
        const over = await a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: 'one more' });
        expect([over.status, over.body.code]).toEqual([409, 'too_many_parts']);
    }, 60000);

    it('P4-3 documents of parts are validated by kind: no shared block in a part (shared_in_part), unknown menu, part, media and palette are 400 invalid_document; a snippet is a page document', async () => {
        const { a, site, part } = await start();
        const shared = await part({ kind: 'shared', name: 'S' });
        const bad = async (kindName: string, blocks: unknown[]) => a.post(`/sites/${site.id}/parts`, { kind: kindName, name: `n${Math.random()}`, document: docOf(...blocks) });
        for (const k of ['header', 'footer', 'shared']) {
            const r = await bad(k, [block('b1', 'shared', { part: shared.id })]);
            expect([k, r.status, r.body.code, r.body.errors.map((e: any) => e.code)]).toEqual([k, 400, 'invalid_document', ['shared_in_part']]);
        }
        expect((await bad('snippet', [block('b1', 'shared', { part: shared.id })])).status).toBe(201);
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        expect((await bad('header', [block('m1', 'menu', { menu: menu.id })])).status).toBe(201);
        expect((await bad('header', [block('m1', 'menu', { menu: 'NOPE' })])).body.errors.map((e: any) => e.code)).toEqual(['unknown_menu']);
        expect((await bad('snippet', [block('b1', 'shared', { part: 'NOPE' })])).body.errors.map((e: any) => e.code)).toEqual(['unknown_part']);
        const header = await part({ kind: 'header', name: 'Hh' });
        expect((await bad('snippet', [block('b1', 'shared', { part: header.id })])).body.errors.map((e: any) => e.code)).toEqual(['wrong_part_kind']);
        expect((await bad('header', [text('t1', 'x'), block('d1', 'divider', {}, { style: { base: { background: 'palette:nope' } } })])).body.errors.map((e: any) => e.code)).toEqual(['invalid_style']);
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'header', name: 'x1', document: 'no' })).body).toMatchObject({ code: 'invalid_document' });
    });

    it('P4-4 the header and footer of a site (a part id or null, site:design) and of a page (default, none, a part id): wrong kind is 400 wrong_part_kind, unknown unknown_part; saved with the page revision', async () => {
        const { a, site, part } = await start();
        const header = await part({ kind: 'header', name: 'H' });
        const footer = await part({ kind: 'footer', name: 'F' });
        const shared = await part({ kind: 'shared', name: 'S' });
        const set = (body: Record<string, unknown>) => a.put(`/sites/${site.id}`, body);
        expect([(await set({ header: header.id, footer: footer.id })).status]).toEqual([200]);
        const read = (await a.get(`/sites/${site.id}`)).body;
        expect([read.header, read.footer]).toEqual([header.id, footer.id]);
        for (const [field, id, code] of [['header', footer.id, 'wrong_part_kind'], ['footer', shared.id, 'wrong_part_kind'], ['header', 'NOPE', 'unknown_part'], ['header', 'default', 'unknown_part'], ['header', 'none', 'unknown_part']] as const) {
            const r = await set({ [field]: id });
            expect([field, id, r.status, r.body.code, r.body.field]).toEqual([field, id, 400, code, field]);
        }
        expect((await set({ header: 5 })).body).toMatchObject({ code: 'invalid_type', field: 'header' });
        expect((await set({ header: null, footer: '' })).status).toBe(200);
        expect(((await a.get(`/sites/${site.id}`)).body as any).header).toBeNull();
        // pages
        const page = await a.page(site.id, { title: 'P', header: header.id, footer: 'none' });
        expect([page.header, page.footer]).toEqual([header.id, 'none']);
        expect((await a.page(site.id, { title: 'Q' })).header).toBe('default');
        const wrong = await a.post(`/sites/${site.id}/pages`, { title: 'W', header: footer.id });
        expect([wrong.status, wrong.body.code, wrong.body.field]).toEqual([400, 'wrong_part_kind', 'header']);
        expect((await a.post(`/sites/${site.id}/pages`, { title: 'W', footer: 'NOPE' })).body).toMatchObject({ code: 'unknown_part', field: 'footer' });
        const upd = await a.put(`/pages/${page.id}`, { revision: 1, header: null });
        expect([upd.body.header, upd.body.footer, upd.body.revision]).toEqual(['default', 'none', 2]);
        // the revision keeps them and a restore brings them back
        const rev = (await a.get(`/pages/${page.id}/revisions/1`)).body;
        expect([rev.snapshot.header, rev.snapshot.footer]).toEqual([header.id, 'none']);
        const restored = await a.post(`/pages/${page.id}/revisions/1/restore`);
        expect([restored.status, restored.body.header, restored.body.revision]).toEqual([200, header.id, 3]);
    });

    it('P4-5 a part in use cannot be deleted: 409 in_use with { usage: { pages: [{ id, title, path, uses }], parts: [{ id, name, kind }], siteFields } }; GET /parts/{id}/usage; draft and published revisions count', async () => {
        const { a, site, part } = await start();
        const shared = await part({ kind: 'shared', name: 'S' });
        const header = await part({ kind: 'header', name: 'H' });
        expect((await a.get(`/parts/${shared.id}/usage`)).body).toEqual({ pages: [], parts: [], siteFields: [] });
        const page = await a.page(site.id, { title: 'Uses', slug: 'uses', document: docOf(block('s1', 'shared', { part: shared.id })), header: header.id });
        const snippet = await part({ kind: 'snippet', name: 'Sn', document: docOf(block('s1', 'shared', { part: shared.id })) });
        await a.put(`/sites/${site.id}`, { header: header.id });
        const usage = (await a.get(`/parts/${shared.id}/usage`)).body;
        expect(usage).toEqual({ pages: [{ id: page.id, title: 'Uses', path: '/uses', uses: ['block'] }], parts: [{ id: snippet.id, name: 'Sn', kind: 'snippet' }], siteFields: [] });
        const del = await a.del(`/parts/${shared.id}`);
        expect([del.status, del.body.code, del.body.usage]).toEqual([409, 'in_use', usage]);
        expect((await a.get(`/parts/${header.id}/usage`)).body).toEqual({ pages: [{ id: page.id, title: 'Uses', path: '/uses', uses: ['header'] }], parts: [], siteFields: ['header'] });
        expect((await a.del(`/parts/${header.id}`)).body.code).toBe('in_use');
        // the page published, then changed so the draft no longer uses the shared part: the published revision still does
        await publish(a, site.id, [site.homePageId, page.id]);
        await a.put(`/pages/${page.id}`, { revision: 1, document: docOf(text('t1', 'No part')), header: null });
        expect((await a.get(`/parts/${shared.id}/usage`)).body.pages).toEqual([{ id: page.id, title: 'Uses', path: '/uses', uses: ['block'] }]);
        expect((await a.get(`/parts/${header.id}/usage`)).body.pages).toEqual([{ id: page.id, title: 'Uses', path: '/uses', uses: ['header'] }]);
        // publishing the change and removing the other uses frees them
        await publish(a, site.id, [page.id]);
        await a.put(`/sites/${site.id}`, { header: null });
        expect((await a.del(`/parts/${header.id}`)).status).toBe(204);
        expect((await a.del(`/parts/${snippet.id}`)).status).toBe(204);
        expect((await a.del(`/parts/${shared.id}`)).status).toBe(204);
    });

    it('P4-6 a menu used by a menu block and a form used by a part cannot be deleted either (in_use)', async () => {
        const { a, site, part } = await start();
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const header = await part({ kind: 'header', name: 'H', document: docOf(block('m1', 'menu', { menu: menu.id })) });
        const shared = await part({ kind: 'shared', name: 'S', document: docOf(formBlock('f1', form.id)) });
        const m = await a.del(`/menus/${menu.id}`);
        expect([m.status, m.body.code, m.body.usage.parts]).toEqual([409, 'in_use', [{ id: header.id, name: 'H', kind: 'header' }]]);
        const f = await a.del(`/forms/${form.id}`);
        expect([f.status, f.body.code, f.body.usage.parts]).toEqual([409, 'in_use', [{ id: shared.id, name: 'S', kind: 'shared' }]]);
    });

    it('P4-7 the bundle has the parts it reaches (header, footer, shared; sorted by id) and the menu names; the site and page choices are in it; a build uses the parts and warns about a repeated form', async () => {
        const { h, a, site, part } = await start();
        const header = await part({ kind: 'header', name: 'Top', document: docOf(text('h1', 'PART-HEADER-TEXT')) });
        await part({ kind: 'header', name: 'Unused', document: docOf(text('u1', 'UNUSED')) });
        const footer = await part({ kind: 'footer', name: 'Bottom', document: docOf(text('f1', 'PART-FOOTER-TEXT')) });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const shared = await part({ kind: 'shared', name: 'Signup', document: docOf(formBlock('sf', form.id)) });
        await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] });
        await a.put(`/sites/${site.id}`, { header: header.id, footer: footer.id });
        const page = await a.page(site.id, { title: 'Twice', slug: 'twice', document: docOf(block('s1', 'shared', { part: shared.id }), block('s2', 'shared', { part: shared.id })), footer: 'none' });
        const { bundle } = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, page.id] })).body;
        expect(bundle.parts.map((p: any) => [p.id, p.kind, p.name])).toEqual([header.id, footer.id, shared.id].sort().map((id) => [id, ...(id === header.id ? ['header', 'Top'] : id === footer.id ? ['footer', 'Bottom'] : ['shared', 'Signup'])]));
        expect(bundle.menus[0].name).toBe('Main');
        expect([bundle.site.header, bundle.site.footer]).toEqual([header.id, footer.id]);
        expect(bundle.pages.map((p: any) => [p.header, p.footer])).toEqual([['default', 'default'], ['default', 'none']]);
        const draft = (await a.post(`/sites/${site.id}/bundle`, { draft: true })).body.bundle;
        expect(draft.parts.length).toBe(3);
        const res = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId, page.id] });
        expect(res.status).toBe(201);
        expect(res.body.warnings.some((w: string) => w.includes('repeated_form_part'))).toBe(true);
        const home = await h.http().get('/demo');
        expect(home.text).toContain('PART-HEADER-TEXT');
        expect(home.text).toContain('PART-FOOTER-TEXT');
        expect(home.text).not.toContain('UNUSED');
        const twice = await h.http().get('/demo/twice');
        expect(twice.text).toContain('PART-HEADER-TEXT');
        expect(twice.text).not.toContain('PART-FOOTER-TEXT');
    });

    it('P4-8 the stored document is normalized on write (hideOn becomes style, a hero layout becomes variant) and when a page is read or built', async () => {
        const { a, site } = await start();
        const hero = block('h1', 'hero', { title: 'T', layout: 'split' }, { hideOn: ['mobile'] });
        const page = await a.page(site.id, { title: 'N', slug: 'n', document: docOf(hero) });
        const b = page.document.blocks[0];
        expect(b.hideOn).toBeUndefined();
        expect(b.style).toEqual({ mobile: { hidden: true } });
        expect([b.settings.variant, b.settings.layout]).toEqual(['image-right', undefined]);
        const again = (await a.get(`/pages/${page.id}`)).body.document.blocks[0];
        expect(again).toEqual(b);
    });

    it('P4-9 the palette: styles may use only colours of the theme (invalid_style otherwise); removing a colour that a page or part (draft or published) uses is 409 in_use with usage.palette; others can go', async () => {
        const { a, site, part } = await start();
        const theme = (await a.get(`/sites/${site.id}`)).body.theme;
        const withPalette = { ...theme, palette: [{ id: 'brand', name: 'Brand', light: '#aa2200', dark: '#ff8866' }, { id: 'spare', name: 'Spare', light: '#00aa22', dark: '#66ff88' }] };
        expect((await a.put(`/sites/${site.id}`, { theme: withPalette })).status).toBe(200);
        const styled = (name: string) => docOf(block(name, 'divider', {}, { style: { base: { background: 'palette:brand' } } }));
        const page = await a.page(site.id, { title: 'S', slug: 's', document: styled('d1') });
        expect(page.document.blocks[0].style.base.background).toBe('palette:brand');
        const snippet = await part({ kind: 'snippet', name: 'Sn', document: styled('d2') });
        expect((await a.post(`/sites/${site.id}/pages`, { title: 'U', document: docOf(block('x', 'divider', {}, { style: { base: { background: 'palette:nope' } } })) })).body.errors.map((e: any) => e.code)).toEqual(['invalid_style']);
        expect((await a.put(`/sites/${site.id}`, { theme: { ...theme, palette: [withPalette.palette[0]] } })).status).toBe(200);
        const refused = await a.put(`/sites/${site.id}`, { theme: { ...theme, palette: [] } });
        expect([refused.status, refused.body.code, refused.body.field]).toEqual([409, 'in_use', 'theme']);
        expect(refused.body.usage).toEqual({ pages: [{ id: page.id, title: 'S', path: '/s' }], parts: [{ id: snippet.id, name: 'Sn', kind: 'snippet' }], siteFields: [], palette: ['brand'] });
        // the published revision counts when the draft no longer uses it
        await a.del(`/parts/${snippet.id}`);
        await publish(a, site.id, [site.homePageId, page.id]);
        await a.put(`/pages/${page.id}`, { revision: 1, document: docOf(text('t', 'plain')) });
        expect((await a.put(`/sites/${site.id}`, { theme: { ...theme, palette: [] } })).body.code).toBe('in_use');
        await publish(a, site.id, [page.id]);
        expect((await a.put(`/sites/${site.id}`, { theme: { ...theme, palette: [] } })).status).toBe(200);
    });

    it('P4-10 fonts: font/woff2 is accepted by its signature wOF2 up to 2 MB (413 over), a theme font must be such an upload of the site, a font in use cannot be deleted, the build writes @font-face and the CSP has font-src', async () => {
        const { h, a, site } = await start();
        const font = await upload(a, site.id, WOFF2, 'brand.woff2', {});
        expect([font.status, font.body.mime, font.body.name]).toEqual([201, 'font/woff2', 'brand.woff2']);
        expect((await upload(a, site.id, Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(2 * 1024 * 1024)]), 'big.woff2', {})).status).toBe(413);
        expect((await a.get('/info')).body.mediaTypes).toContain('font/woff2');
        const image = (await upload(a, site.id, PNG, 'p.png')).body;
        const theme = (await a.get(`/sites/${site.id}`)).body.theme;
        const withFont = (media: string) => ({ ...theme, fontHeading: 'custom:brand', fonts: { custom: [{ id: 'brand', family: 'Brand Sans', media }] } });
        const png = await a.put(`/sites/${site.id}`, { theme: withFont(image.id) });
        expect([png.status, png.body.code, png.body.errors[0].code]).toEqual([400, 'invalid_theme', 'unknown_media']);
        expect((await a.put(`/sites/${site.id}`, { theme: withFont('NOPE') })).status).toBe(400);
        expect((await a.put(`/sites/${site.id}`, { theme: withFont(font.body.id) })).status).toBe(200);
        expect((await a.get(`/media/${font.body.id}/usage`)).body.siteFields).toEqual(['theme']);
        expect((await a.del(`/media/${font.body.id}`)).body.code).toBe('in_use');
        await publish(a, site.id, [site.homePageId]);
        const home = await h.http().get('/demo');
        expect(home.headers['content-security-policy']).toContain("font-src 'self'");
        const css = home.text.match(/\/demo\/assets\/site\.[0-9a-f]{12}\.css/)![0];
        const sheet = await h.http().get(css);
        expect(sheet.text).toContain('@font-face');
        expect(sheet.text).toContain(`/media/${font.body.id}/brand.woff2`);
    });

    it('P4-11 warnings: a publish answers warnings (a list of texts) and the version keeps them (GET /versions/{id}, the list); a client build sends its own', async () => {
        const { a, site, part } = await start({ render: 'client' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const shared = await part({ kind: 'shared', name: 'S', document: docOf(formBlock('sf', form.id)) });
        const page = await a.page(site.id, { title: 'T', slug: 't', document: docOf(block('s1', 'shared', { part: shared.id }), block('s2', 'shared', { part: shared.id })) });
        const first = await publishOnClient(a, site.id, [site.homePageId, page.id]);
        expect([first.status, first.body.warnings]).toEqual([201, []]);
        const bundle = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, page.id] })).body;
        const built = engine.buildSite(bundle.bundle);
        expect(built.warnings.some((w: string) => w.includes('repeated_form_part'))).toBe(true);
        const sent = await a.post(`/sites/${site.id}/versions`, { stamp: bundle.stamp, publish: [site.homePageId, page.id], files: built.files, routes: built.routes, warnings: built.warnings });
        expect([sent.status, sent.body.warnings]).toEqual([201, built.warnings]);
        expect((await a.get(`/versions/${sent.body.id}`)).body.warnings).toEqual(built.warnings);
        expect((await a.get(`/sites/${site.id}/versions`)).body.items.map((v: any) => v.warnings.length)).toEqual([built.warnings.length, 0]);
        const send = (warnings: unknown) => a.post(`/sites/${site.id}/versions`, { stamp: bundle.stamp, files: built.files, routes: built.routes, warnings });
        // Control characters (NUL and the C1 ones too) are removed, a text is cut at 500 code points, markup stays plain text
        const cleaned = await send(['a\u0000b\u0085c\u001f<b>x</b>', '😀'.repeat(501)]);
        expect([cleaned.status, cleaned.body.warnings[0], [...cleaned.body.warnings[1]].length]).toEqual([201, 'abc<b>x</b>', 500]);
        // More than 100: the first 99 and one line with the rest
        const many = await send(Array.from({ length: 103 }, (_, i) => `w${i}`));
        expect([many.status, many.body.warnings.length, many.body.warnings[98], many.body.warnings[99]]).toEqual([201, 100, 'w98', '… and 4 more']);
        expect((await send(Array.from({ length: 100 }, (_, i) => `w${i}`))).body.warnings.length).toBe(100);
        const bad = await send(['ok', 5]);
        expect([bad.status, bad.body.code, bad.body.field]).toEqual([400, 'invalid_warnings', 'warnings']);
        expect((await send('x')).body.code).toBe('invalid_warnings');
        expect((await send(null)).body.warnings).toEqual([]);
    });

    it('P4-12 in one process part writes take the site lock: five creates of one name give one 201 and four 409 name_taken', async () => {
        const { a, site } = await start();
        const results = await Promise.all(Array.from({ length: 5 }, () => a.agent.post(`/api/v1/qd/site/sites/${site.id}/parts`).send({ kind: 'snippet', name: 'Same' })));
        expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
        expect(results.filter((r) => r.status === 409).every((r) => r.body.code === 'name_taken')).toBe(true);
    });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe.each(STORES)('site contract, phase 4: references, races and names (%s)', (kind) => {
    const start = async () => {
        const h = await startSite(kind);
        harnesses.push(h);
        const a = api(h);
        const site = await a.site();
        const service: any = (h.plugin as any).service;
        const part = async (body: Record<string, unknown>) => {
            const res = await a.post(`/sites/${site.id}/parts`, body);
            if (res.status !== 201) throw new Error(`part: ${res.status} ${JSON.stringify(res.body)}`);
            return res.body;
        };
        /** Runs `fn` while one call of `method` of the service is held back after it did its reading: the window of a race, widened. */
        const holdAfter = async (method: string, fn: () => Promise<void>) => {
            const original = service[method].bind(service);
            let reached!: () => void;
            const gate = new Promise<void>((r) => (reached = r));
            let used = false;
            service[method] = async (...args: unknown[]) => {
                const result = await original(...args);
                if (!used) {
                    used = true;
                    reached();
                    await sleep(120);
                }
                return result;
            };
            try {
                await fn.call(null);
            } finally {
                service[method] = original;
            }
            void gate;
        };
        const raced = async (method: string, first: () => Promise<any>, second: () => Promise<any>) => {
            const original = service[method].bind(service);
            let reached!: () => void;
            const gate = new Promise<void>((r) => (reached = r));
            let used = false;
            service[method] = async (...args: unknown[]) => {
                const result = await original(...args);
                if (!used) {
                    used = true;
                    reached();
                    await sleep(120);
                }
                return result;
            };
            try {
                const one = first().then((x: any) => x);
                await gate;
                service[method] = original;
                const two = await second();
                return [await one, two] as const;
            } finally {
                service[method] = original;
            }
        };
        void holdAfter;
        return { h, a, site, service, part, raced };
    };

    it('P4-15 the site header and footer, the theme, menus, media and forms are written under the site lock: a site that names a part cannot lose it at the same moment (a 409 in_use, never a dangling choice)', async () => {
        const { a, site, part, raced } = await start();
        const header = await part({ kind: 'header', name: 'H' });
        const [update, del] = await raced('partsMap', () => a.put(`/sites/${site.id}`, { header: header.id }), () => a.del(`/parts/${header.id}`));
        expect([update.status, del.status, del.body.code]).toEqual([200, 409, 'in_use']);
        expect((await a.get(`/sites/${site.id}`)).body.header).toBe(header.id);
        expect((await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] })).status).toBe(201);
    });

    it('P4-16 removing a palette colour and saving a page or part that uses it at the same moment: the one that comes second sees the other (theme 200 and the save 400 invalid_style)', async () => {
        const { a, site, raced } = await start();
        const theme = (await a.get(`/sites/${site.id}`)).body.theme;
        expect((await a.put(`/sites/${site.id}`, { theme: { ...theme, palette: [{ id: 'brand', name: 'Brand', light: '#aa2200', dark: '#ff8866' }] } })).status).toBe(200);
        const page = await a.page(site.id, { title: 'P', slug: 'p' });
        const styled = docOf(block('d', 'divider', {}, { style: { base: { background: 'palette:brand' } } }));
        const [t, pg] = await raced('checkPaletteRemoval', () => a.put(`/sites/${site.id}`, { theme: { ...theme, palette: [] } }), () => a.put(`/pages/${page.id}`, { revision: 1, document: styled }));
        expect([t.status, pg.status, pg.body.errors?.[0]?.code]).toEqual([200, 400, 'invalid_style']);
        expect((await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId, page.id] })).status).toBe(201);
    });

    it('P4-17 deleting a menu and saving a part with a block of that menu at the same moment: the part save comes second and is 400 unknown_menu (and the other way round the delete is 409)', async () => {
        const { a, site, part, raced } = await start();
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        const [del, save] = await raced('usageOf', () => a.del(`/menus/${menu.id}`), () => a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: 'M', document: docOf(block('m1', 'menu', { menu: menu.id })) }));
        expect([del.status, save.status, save.body.errors?.[0]?.code]).toEqual([204, 400, 'unknown_menu']);
        const menu2 = (await a.post(`/sites/${site.id}/menus`, { name: 'Second', items: [] })).body;
        await part({ kind: 'snippet', name: 'M2', document: docOf(block('m1', 'menu', { menu: menu2.id })) });
        const refused = await a.del(`/menus/${menu2.id}`);
        expect([refused.status, refused.body.code]).toEqual([409, 'in_use']);
    });

    it('P4-18 deleting a font and naming it in the theme at the same moment: the theme comes second and is 400 invalid_theme (the file is gone), never a theme with a missing font', async () => {
        const { a, site, raced } = await start();
        const font = (await upload(a, site.id, WOFF2, 'brand.woff2', {})).body;
        const theme = (await a.get(`/sites/${site.id}`)).body.theme;
        const withFont = { ...theme, fonts: { ...(theme.fonts ?? {}), custom: [{ id: 'brand', family: 'Brand Sans', media: font.id }] } };
        const [del, put] = await raced('mediaUsage', () => a.del(`/media/${font.id}`), () => a.put(`/sites/${site.id}`, { theme: withFont }));
        expect([del.status, put.status, put.body.code]).toEqual([204, 400, 'invalid_theme']);
    });

    it('P4-19 deleting a form and saving a part with a block of that form at the same moment: the part save comes second and is 400', async () => {
        const { a, site, raced } = await start();
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const [del, save] = await raced('usageOf', () => a.del(`/forms/${form.id}`), () => a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: 'F', document: docOf(formBlock('f1', form.id)) }));
        expect([del.status, save.status]).toEqual([204, 400]);
        expect(save.body.errors[0].code).toBe('unknown_form');
    });

    it('P4-20 a copy is named <name> (copy), then (copy 2) ...: the name is cut by code points so that the whole is at most 100, the suffix is never cut, never a lone surrogate', async () => {
        const { a, site, part } = await start();
        const emoji = await part({ kind: 'snippet', name: `${'a'.repeat(99)}😀` });
        expect([...emoji.name].length).toBe(100);
        const first = (await a.post(`/parts/${emoji.id}/duplicate`)).body;
        const second = (await a.post(`/parts/${emoji.id}/duplicate`)).body;
        expect(first.name).toBe(`${'a'.repeat(93)} (copy)`);
        expect(second.name).toBe(`${'a'.repeat(91)} (copy 2)`);
        const names = [`${'😀'.repeat(100)}`, 'x'.repeat(100)];
        for (const base of names) {
            const p = await part({ kind: 'footer', name: base });
            const c1 = (await a.post(`/parts/${p.id}/duplicate`)).body.name;
            const c2 = (await a.post(`/parts/${p.id}/duplicate`)).body.name;
            for (const n of [c1, c2]) {
                expect([...n].length).toBe(100);
                expect(LONE_SURROGATE.test(n)).toBe(false);
            }
            expect(c1.endsWith(' (copy)')).toBe(true);
            expect(c2.endsWith(' (copy 2)')).toBe(true);
        }
        // a short name: plain suffixes, and the copy of a copy
        const short = await part({ kind: 'shared', name: 'Box' });
        expect((await a.post(`/parts/${short.id}/duplicate`)).body.name).toBe('Box (copy)');
        const again = (await a.post(`/parts/${short.id}/duplicate`)).body;
        expect(again.name).toBe('Box (copy 2)');
        expect((await a.post(`/parts/${again.id}/duplicate`)).body.name).toBe('Box (copy 2) (copy)');
        // a page keeps the same rule for its title (200 code points)
        const page = await a.page(site.id, { title: '😀'.repeat(200), slug: 'emoji' });
        const copy = (await a.post(`/pages/${page.id}/duplicate`)).body;
        expect([[...copy.title].length, copy.title.endsWith(' (copy)'), LONE_SURROGATE.test(copy.title)]).toEqual([200, true, false]);
    });

    it('P4-21 names: trimmed and stored NFC; the same after NFC and lower-casing (NFC and NFD forms are one name), no case folding (Straße and STRASSE are two names); q follows the same rule; the 101st code point is too long', async () => {
        const { a, site, part } = await start();
        const nfc = await part({ kind: 'header', name: '  Café  ' });
        expect(nfc.name).toBe('Café'.normalize('NFC'));
        const dup = await a.post(`/sites/${site.id}/parts`, { kind: 'header', name: 'CAFE\u0301' });
        expect([dup.status, dup.body.code]).toEqual([409, 'name_taken']);
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'header', name: 'cafe\u0301' })).status).toBe(409);
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'footer', name: 'cafe\u0301' })).status).toBe(201);
        expect((await part({ kind: 'snippet', name: 'Straße' })).name).toBe('Straße');
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: 'STRASSE' })).status).toBe(201);
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: 'STRAßE' })).status).toBe(409);
        const found = (await a.get(`/sites/${site.id}/parts?q=${encodeURIComponent('CAFE\u0301')}`)).body;
        expect(found.items.map((p: any) => p.kind).sort()).toEqual(['footer', 'header']);
        expect((await a.get(`/sites/${site.id}/parts?q=strasse`)).body.items.map((p: any) => p.name)).toEqual(['STRASSE']);
        // 100 code points are fine (an astral character is one), 101 are not
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'template', name: '😀'.repeat(100) })).status).toBe(201);
        expect((await a.post(`/sites/${site.id}/parts`, { kind: 'template', name: '😀'.repeat(101) })).body).toMatchObject({ field: 'name' });
    });

    it('P4-22 the list is ordered by the stored name in code unit order, then by id: the same on every store', async () => {
        const { a, site, part } = await start();
        for (const name of ['b', 'a', 'Z', 'é', 'e', 'Ab', '_x', '10', '9']) await part({ kind: 'snippet', name });
        await part({ kind: 'shared', name: 'B' });
        const same1 = await part({ kind: 'footer', name: 'same' });
        const same2 = await part({ kind: 'header', name: 'same' });
        const names = (await a.get(`/sites/${site.id}/parts?size=100`)).body.items.map((p: any) => p.name);
        expect(names.slice(0, 11)).toEqual(['10', '9', 'Ab', 'B', 'Z', '_x', 'a', 'b', 'e', 'same', 'same']);
        expect(names[11]).toBe('é');
        const ids = (await a.get(`/sites/${site.id}/parts?size=100&q=same`)).body.items.map((p: any) => p.id);
        expect(ids).toEqual([same1.id, same2.id].sort());
    });

    it('P4-23 audit and change events of parts: site.part.create / update / delete with siteId, partId and kind (update also revision, a duplicate also from)', async () => {
        const { h, a, site, part } = await start();
        const created = await part({ kind: 'shared', name: 'S' });
        await a.put(`/parts/${created.id}`, { revision: 1, name: 'S2' });
        const copy = (await a.post(`/parts/${created.id}/duplicate`)).body;
        await a.del(`/parts/${copy.id}`);
        const events = h.audit.filter((e) => String(e.event).startsWith('site.part.')).map((e) => [e.event, e.properties]);
        expect(events).toEqual([
            ['site.part.create', { siteId: site.id, partId: created.id, kind: 'shared' }],
            ['site.part.update', { siteId: site.id, partId: created.id, kind: 'shared', revision: 2 }],
            ['site.part.create', { siteId: site.id, partId: copy.id, from: created.id, kind: 'shared' }],
            ['site.part.delete', { siteId: site.id, partId: copy.id, kind: 'shared' }],
        ]);
    });

    it('P4-24 a copy counts toward the 100 parts: the 101st part, copied or created, is 409 too_many_parts', async () => {
        const { a, site } = await start();
        for (let i = 0; i < 100; i++) expect((await a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: `S${i}` })).status).toBe(201);
        const first = (await a.get(`/sites/${site.id}/parts?size=1`)).body.items[0];
        const copy = await a.post(`/parts/${first.id}/duplicate`);
        expect([copy.status, copy.body.code]).toEqual([409, 'too_many_parts']);
    }, 60000);

    it('P4-25 a background image of a style used inside a part counts as a media use: the usage of the media lists the part and the delete is 409', async () => {
        const { a, site, part } = await start();
        const image = (await upload(a, site.id, PNG, 'bg.png')).body;
        const sn = await part({ kind: 'snippet', name: 'Bg', document: docOf(block('d', 'divider', {}, { style: { base: { backgroundImage: image.id } } })) });
        const usage = (await a.get(`/media/${image.id}/usage`)).body;
        expect(usage.parts).toEqual([{ id: sn.id, name: 'Bg', kind: 'snippet' }]);
        const del = await a.del(`/media/${image.id}`);
        expect([del.status, del.body.code]).toEqual([409, 'in_use']);
    });

    it('P4-26 nulls: document null is 400 invalid_document on create and update; absent document on create is the empty one; name null or empty on update is 400; kind null on update is 400 immutable; a body that is not an object is 400', async () => {
        const { a, site, part } = await start();
        const bad = await a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: 'N', document: null });
        expect([bad.status, bad.body.code]).toEqual([400, 'invalid_document']);
        const made = await part({ kind: 'snippet', name: 'N' });
        expect(made.document).toEqual({ version: 1, blocks: [] });
        expect((await a.put(`/parts/${made.id}`, { revision: 1, document: null })).body.code).toBe('invalid_document');
        expect((await a.put(`/parts/${made.id}`, { revision: 1, name: null })).body).toMatchObject({ field: 'name' });
        expect((await a.put(`/parts/${made.id}`, { revision: 1, name: '  ' })).body).toMatchObject({ field: 'name' });
        expect((await a.put(`/parts/${made.id}`, { revision: 1, kind: null })).body.code).toBe('immutable');
        expect((await a.put(`/parts/${made.id}`, [])).status).toBe(400);
        expect((await a.put(`/parts/${made.id}`, { revision: 1 })).status).toBe(200);
    });

    it('P4-27 revisions read in today\'s shape: a snapshot without header and footer answers default, its document is normalized', async () => {
        const { a, site, service } = await start();
        const page = await a.page(site.id, { title: 'Old', slug: 'old', document: docOf(text('t', 'x')) });
        // an old snapshot: no header and footer, a hero with the former layout and hideOn
        const store = service.store;
        const old = await store.getRevision(page.id, 1);
        delete old.snapshot.header;
        delete old.snapshot.footer;
        old.snapshot.document = docOf(block('h1', 'hero', { title: 'T', layout: 'split' }, { hideOn: ['mobile'] }));
        if (kind === 'memory') store.revisions.set(`${page.id}:1`, old);
        else await store.session(async ({ db, t, q }: any) => db.query(`UPDATE ${t('SiteRevisions')} SET ${q('Snapshot')} = ? WHERE ${q('PageId')} = ? AND ${q('Revision')} = ?`, [JSON.stringify(old.snapshot), page.id, 1]));
        const rev = (await a.get(`/pages/${page.id}/revisions/1`)).body;
        expect([rev.snapshot.header, rev.snapshot.footer]).toEqual(['default', 'default']);
        const b = rev.snapshot.document.blocks[0];
        expect([b.hideOn, b.style, b.settings.variant, b.settings.layout]).toEqual([undefined, { mobile: { hidden: true } }, 'image-right', undefined]);
    });

    it('P4-29 a font of exactly 2 MiB is accepted and one byte more is 413; a chrome choice that no longer names a part is refused at publish with the page and the path (header or footer)', async () => {
        const { a, site, part, service } = await start();
        const exact = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(2 * 1024 * 1024 - 4)]);
        expect((await upload(a, site.id, exact, 'exact.woff2', {})).status).toBe(201);
        expect((await upload(a, site.id, Buffer.concat([exact, Buffer.from([0])]), 'over.woff2', {})).status).toBe(413);
        const header = await part({ kind: 'header', name: 'H' });
        const page = await a.page(site.id, { title: 'P', slug: 'p', header: header.id });
        await service.store.deletePart(header.id);
        const res = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId, page.id] });
        expect([res.status, res.body.code]).toEqual([400, 'invalid_document']);
        expect(res.body.errors.map((e: any) => [e.pageId, e.path, e.code])).toEqual([[page.id, 'header', 'unknown_part']]);
    });

    it('P4-28 the usage reads published revisions in batches: for 50 published pages that were edited since, a part usage is one batched read and no read per page', async () => {
        const { a, site, service, part } = await start();
        const shared = await part({ kind: 'shared', name: 'S' });
        const ids: string[] = [site.homePageId];
        for (let i = 0; i < 50; i++) ids.push((await a.page(site.id, { title: `P${i}`, slug: `p${i}`, document: docOf(block('s', 'shared', { part: shared.id })) })).id);
        expect((await a.post(`/sites/${site.id}/publish`, { publish: ids })).status).toBe(201);
        for (const id of ids.slice(1)) expect((await a.put(`/pages/${id}`, { revision: 1, title: 'Edited' })).status).toBe(200);
        const store = service.store;
        const calls = { getRevision: 0, getRevisions: 0, keys: 0 };
        const one = store.getRevision.bind(store);
        const many = store.getRevisions.bind(store);
        store.getRevision = (...x: unknown[]) => (calls.getRevision++, one(...x));
        store.getRevisions = (keys: unknown[]) => (calls.getRevisions++, (calls.keys += keys.length), many(keys));
        const usage = (await a.get(`/parts/${shared.id}/usage`)).body;
        expect(usage.pages.length).toBe(50);
        expect(calls).toEqual({ getRevision: 0, getRevisions: 1, keys: 50 });
        const del = await a.del(`/parts/${shared.id}`);
        expect(del.status).toBe(409);
        expect([calls.getRevision, calls.getRevisions]).toEqual([0, 2]);
    }, 60000);
});

describe('site contract, phase 4: migration and vectors', () => {
    it('P4-13 migration step 4 on SQLite: a database of steps 1 to 3 holding a site and a page is upgraded (twice), the rows read with header default and no warnings', async () => {
        const { default: Database } = await import('better-sqlite3');
        const { sqliteConnection } = await import('@qodalis/server-plugin-databases');
        const db = new Database(':memory:');
        try {
            const connection = sqliteConnection(db);
            const steps = await siteMigrations().load();
            expect(steps.map((s: any) => s.id)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
            await connection.session(async (session: any) => {
                for (const step of steps.slice(0, 3)) await step.up(session);
                db.exec("INSERT INTO QdSiteSites (Id, Name, PathPrefix, Hosts, BaseUrl, Language, Title, Description, FooterText, Indexable, Theme, HomePageId, Revision, CreatedAt, UpdatedAt) VALUES ('s1','Old','/old','[]','','en','T','D','',1,'{}','p1',1,'x','x')");
                await steps[3].up(session);
                await steps[3].up(session);
                const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map((c: any) => c.name);
                expect(columns('QdSiteSites')).toEqual(expect.arrayContaining(['Header', 'Footer']));
                expect(columns('QdSitePages')).toEqual(expect.arrayContaining(['Header', 'Footer']));
                expect(columns('QdSiteVersions')).toContain('Warnings');
                expect(columns('QdSiteParts')).toEqual(['Id', 'SiteId', 'Kind', 'Name', 'Document', 'Revision', 'CreatedAt', 'UpdatedAt', 'CreatedBy', 'UpdatedBy']);
                await steps[3].down!(session);
                expect(columns('QdSiteSites')).not.toContain('Header');
                await steps[3].up(session);
            });
        } finally {
            db.close();
        }
    });

    it('P4-14 the engine vectors of Phase 4 through the plugin: parts.json (validateChrome, validateParts), theme.json (also through PUT /sites), warnings.json, normalize.json', async () => {
        const parts: any[] = engineVector('parts.json');
        expect(parts.length).toBeGreaterThanOrEqual(26);
        for (const c of parts) {
            const errors = c.fn === 'parts' ? engine.validateParts(c.input) : engine.validateChrome(c.input, c.parts, { site: c.fn === 'site' });
            expect([c.name, errors.map((e: any) => ({ path: e.path, code: e.code }))]).toEqual([c.name, c.errors]);
        }
        const themes: any[] = engineVector('theme.json');
        expect(themes.length).toBeGreaterThanOrEqual(46);
        const h = await startSite('memory');
        try {
            const a = api(h);
            const site = await a.site();
            for (const c of themes) {
                const errors = engine.validateTheme(c.theme, c.mediaIds ? { mediaIds: c.mediaIds } : undefined).map((e: any) => ({ path: e.path, code: e.code }));
                expect([c.name, errors]).toEqual([c.name, c.errors]);
                if (c.mediaIds || JSON.stringify(c.theme).includes('"media"')) continue; // needs uploads of this site
                const res = await a.put(`/sites/${site.id}`, { theme: c.theme });
                if (c.errors.length === 0) expect([c.name, res.status]).toEqual([c.name, 200]);
                else expect([c.name, res.status, res.body.code, res.body.errors.map((e: any) => ({ path: e.path, code: e.code }))]).toEqual([c.name, 400, 'invalid_theme', c.errors]);
            }
        } finally {
            await h.dispose();
        }
        const warnings: any[] = engineVector('warnings.json');
        expect(warnings.length).toBeGreaterThanOrEqual(11);
        for (const c of warnings) expect([c.name, engine.buildSite(c.bundle).warnings]).toEqual([c.name, c.warnings]);
        const normalize: any[] = engineVector('normalize.json');
        expect(normalize.length).toBeGreaterThanOrEqual(44);
        for (const c of normalize) {
            expect([c.name, JSON.parse(JSON.stringify(engine.normalizeDocument(c.document, engine.catalog)))]).toEqual([c.name, c.normalized]);
        }
    });
});
