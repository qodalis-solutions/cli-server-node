/** Uploads (type by bytes, size, alt, names, disk), the public file route, usage and in-use deletes; menus. */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { PUBLIC, PNG, api, doc, imageBlock, publish, startSite, STORES, upload, type Harness } from './site/site-test-helpers';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypavif'), Buffer.from([0, 0, 0, 0]), Buffer.from('mif1avif')]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

describe.each(STORES)('site: media (%s)', (kind) => {
    let h: Harness;
    const dirs: string[] = [];
    afterEach(async () => {
        await h?.dispose();
        while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
    });
    const start = async (configure?: Parameters<typeof startSite>[1]) => {
        h = await startSite(kind, configure);
        const a = api(h);
        return { a, site: await a.site() };
    };

    it('uploads a PNG: the answer has the shape of the spec, the url is the public route', async () => {
        const { a, site } = await start();
        const res = await upload(a, site.id, PNG, 'My Photo (1).png', { alt: 'A photo', width: '1', height: '1' });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ siteId: site.id, fileName: 'My-Photo-1.png', contentType: 'image/png', size: PNG.length, width: 1, height: 1, alt: 'A photo' });
        expect(res.body.url).toBe(`/api/qd/site/public/media/${res.body.id}/My-Photo-1.png`);
        expect(Object.keys(res.body).sort()).toEqual(['alt', 'contentType', 'createdAt', 'createdBy', 'fileName', 'height', 'id', 'siteId', 'size', 'url', 'width']);
    });

    it.each([
        ['JPEG', JPEG, 'image/jpeg', 'jpg'],
        ['GIF', GIF, 'image/gif', 'gif'],
        ['WebP', WEBP, 'image/webp', 'webp'],
        ['AVIF', AVIF, 'image/avif', 'avif'],
        ['PDF', PDF, 'application/pdf', 'pdf'],
    ])('recognises %s by its first bytes and gives the file the extension of its type, whatever it was called', async (_n, bytes, type, ext) => {
        const { a, site } = await start();
        const res = await upload(a, site.id, bytes, 'whatever.txt', { alt: 'x' });
        expect(res.status).toBe(201);
        expect([res.body.contentType, res.body.fileName]).toEqual([type, `whatever.${ext}`]);
    });

    it('a PDF needs no alt and has no dimensions; an image needs an alt (1 to 500)', async () => {
        const { a, site } = await start();
        const pdf = await upload(a, site.id, PDF, 'doc.pdf', {});
        expect([pdf.status, pdf.body.alt, pdf.body.width]).toEqual([201, '', null]);
        const noAlt = await upload(a, site.id, PNG, 'a.png', {});
        expect([noAlt.status, noAlt.body.field]).toEqual([400, 'alt']);
        expect((await upload(a, site.id, PNG, 'a.png', { alt: '   ' })).status).toBe(400);
        expect((await upload(a, site.id, PNG, 'a.png', { alt: 'x'.repeat(501) })).status).toBe(400);
        expect((await upload(a, site.id, PNG, 'a.png', { alt: 'x'.repeat(500) })).status).toBe(201);
    });

    it('refuses SVG, HTML, text and an empty file with 415 unsupported_type, whatever the declared type', async () => {
        const { a, site } = await start();
        for (const [bytes, name] of [[SVG, 'a.svg'], [Buffer.from('<html></html>'), 'a.png'], [Buffer.from('hello'), 'a.pdf'], [Buffer.alloc(0), 'a.png']] as const) {
            const res = await a.agent
                .post(`/api/v1/qd/site/sites/${site.id}/media`)
                .field('alt', 'x')
                .attach('file', bytes, { filename: name, contentType: 'image/png' });
            expect([name, res.status, res.body.code]).toEqual([name, 415, 'unsupported_type']);
        }
    });

    it('a request without a file is 400; width and height must be whole numbers', async () => {
        const { a, site } = await start();
        const none = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/media`).field('alt', 'x');
        expect([none.status, none.body.field]).toEqual([400, 'file']);
        for (const bad of ['0', '-1', '1.5', 'abc', '20001']) {
            const res = await upload(a, site.id, PNG, 'a.png', { alt: 'x', width: bad });
            expect([bad, res.status, res.body.field]).toEqual([bad, 400, 'width']);
        }
    });

    it('a file over maxUploadMb is 413 too_large', async () => {
        const { a, site } = await start({ configure: (b) => b.maxUploadMb(1) });
        const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
        const res = await upload(a, site.id, big, 'big.png');
        expect([res.status, res.body.code]).toEqual([413, 'too_large']);
        expect((await upload(a, site.id, Buffer.concat([PNG, Buffer.alloc(1024)]), 'ok.png')).status).toBe(201);
    });

    it('an upload to a site that does not exist is 404', async () => {
        const { a } = await start();
        expect((await upload(a, '01ARZ3NDEKTSV4RRFFQ69G5FAV', PNG)).status).toBe(404);
    });

    it('lists, searches by file name or alt, pages; reads one; changes the alt', async () => {
        const { a, site } = await start();
        const one = (await upload(a, site.id, PNG, 'logo-dark.png', { alt: 'Dark logo' })).body;
        await upload(a, site.id, JPEG, 'team.jpg', { alt: 'Our team' });
        expect((await a.get(`/sites/${site.id}/media`)).body.total).toBe(2);
        expect((await a.get(`/sites/${site.id}/media?q=logo`)).body.items.map((m: any) => m.id)).toEqual([one.id]);
        expect((await a.get(`/sites/${site.id}/media?q=our%20team`)).body.total).toBe(1);
        expect((await a.get(`/sites/${site.id}/media?size=1&page=2`)).body.items).toHaveLength(1);
        expect((await a.get(`/sites/${site.id}/media?size=0`)).status).toBe(400);
        expect((await a.get(`/media/${one.id}`)).body.alt).toBe('Dark logo');
        const changed = await a.put(`/media/${one.id}`, { alt: 'Light logo' });
        expect(changed.body.alt).toBe('Light logo');
        expect((await a.put(`/media/${one.id}`, { alt: '' })).status).toBe(400);
        expect((await a.get('/media/nope')).status).toBe(404);
    });

    it('the public route serves the bytes with the spec headers; 304 on If-None-Match; HEAD; an unknown id is 404', async () => {
        const { a, site } = await start();
        const m = (await upload(a, site.id, PNG)).body;
        const res = await a.agent.get(m.url).buffer(true).parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        expect(res.status).toBe(200);
        expect(Buffer.compare(res.body, PNG)).toBe(0);
        expect(res.headers['content-type']).toBe('image/png');
        expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
        expect((await a.agent.get(m.url).set('If-None-Match', res.headers.etag)).status).toBe(304);
        expect((await a.agent.head(m.url)).status).toBe(200);
        expect((await a.agent.get(`${PUBLIC}/media/01ARZ3NDEKTSV4RRFFQ69G5FAV/x.png`)).status).toBe(404);
        expect((await a.agent.get(`${PUBLIC}/media/not-an-id/x.png`)).status).toBe(404);
    });

    it('the page and the bundle carry the same media url; the published page shows the image with its alt', async () => {
        const { a, site } = await start();
        const m = (await upload(a, site.id, PNG, 'hero.png', { alt: 'Hero alt', width: '1', height: '1' })).body;
        const page = await a.page(site.id, { title: 'Pics', slug: 'pics', document: { version: 1, blocks: [imageBlock('img1', m.id)] } });
        const bundle = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, page.id] })).body.bundle;
        expect(bundle.media[m.id]).toMatchObject({ url: m.url, alt: 'Hero alt', width: 1, height: 1, contentType: 'image/png' });
        await publish(a, site.id, [site.homePageId, page.id]);
        const html = (await a.agent.get('/demo/pics')).text;
        expect(html).toContain(m.url);
        expect(html).toContain('alt="Hero alt"');
    });

    it('usage and deleting: a file used by a page (draft or published revision), as a logo, favicon or og image is 409 in_use with the usage', async () => {
        const { a, site } = await start();
        const m = (await upload(a, site.id, PNG, 'u.png')).body;
        expect((await a.get(`/media/${m.id}/usage`)).body).toEqual({ pages: [], parts: [], siteFields: [] });
        const page = await a.page(site.id, { title: 'Pics', slug: 'pics', document: { version: 1, blocks: [imageBlock('img1', m.id)] } });
        expect((await a.get(`/media/${m.id}/usage`)).body).toEqual({ pages: [{ id: page.id, title: 'Pics', path: '/pics' }], parts: [], siteFields: [] });
        const inPage = await a.del(`/media/${m.id}`);
        expect([inPage.status, inPage.body.code]).toEqual([409, 'in_use']);
        expect(inPage.body.usage.pages).toHaveLength(1);
        // publish, then remove it from the draft: the published revision still uses it
        await publish(a, site.id, [site.homePageId, page.id]);
        await a.put(`/pages/${page.id}`, { revision: 1, document: doc(['t', 'No image now']) });
        expect((await a.del(`/media/${m.id}`)).status).toBe(409);
        await publish(a, site.id, [page.id]);
        expect((await a.get(`/media/${m.id}/usage`)).body.pages).toEqual([]);
        // as a logo, a favicon and an og image
        const fields = await a.put(`/sites/${site.id}`, { logoMediaId: m.id, faviconMediaId: m.id });
        expect(fields.status).toBe(200);
        expect((await a.get(`/media/${m.id}/usage`)).body.siteFields.sort()).toEqual(['faviconMediaId', 'logoMediaId']);
        expect((await a.del(`/media/${m.id}`)).body.usage.siteFields.sort()).toEqual(['faviconMediaId', 'logoMediaId']);
        await a.put(`/sites/${site.id}`, { logoMediaId: null, faviconMediaId: null });
        await a.put(`/pages/${page.id}`, { revision: 2, seo: { ogImageMediaId: m.id } });
        expect((await a.del(`/media/${m.id}`)).status).toBe(409);
        await a.put(`/pages/${page.id}`, { revision: 3, seo: { ogImageMediaId: null } });
        await publish(a, site.id, [page.id]);
        expect((await a.del(`/media/${m.id}`)).status).toBe(204);
        expect((await a.get(m.url)).status).toBe(404);
    });

    it('the logo must be an image of the site', async () => {
        const { a, site } = await start();
        const pdf = (await upload(a, site.id, PDF, 'a.pdf', {})).body;
        const res = await a.put(`/sites/${site.id}`, { logoMediaId: pdf.id });
        expect([res.status, res.body.code, res.body.field]).toEqual([400, 'unknown_media', 'logoMediaId']);
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        const foreign = (await upload(a, other.id, PNG, 'f.png')).body;
        expect((await a.put(`/sites/${site.id}`, { logoMediaId: foreign.id })).status).toBe(400);
    });

    it('a document that references a file of another site or a missing file is invalid', async () => {
        const { a, site } = await start();
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        const foreign = (await upload(a, other.id, PNG, 'f.png')).body;
        const res = await a.post(`/sites/${site.id}/pages`, { title: 'X', document: { version: 1, blocks: [imageBlock('i', foreign.id)] } });
        expect([res.status, res.body.code]).toEqual([400, 'invalid_document']);
    });

    it('keeps the bytes on disk under mediaDir, one file per media id, and removes them with the media and the site', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qd-site-media-'));
        dirs.push(dir);
        const { a, site } = await start({ configure: (b) => b.mediaDir(dir) });
        const m1 = (await upload(a, site.id, PNG, 'one.png')).body;
        const m2 = (await upload(a, site.id, JPEG, 'two.jpg')).body;
        expect(readdirSync(dir).sort()).toEqual([m1.id, m2.id].sort());
        await a.del(`/media/${m1.id}`);
        expect(existsSync(join(dir, m1.id))).toBe(false);
        await a.del(`/sites/${site.id}`);
        expect(readdirSync(dir)).toEqual([]);
    });

    it('audits upload, update and delete', async () => {
        const { a, site } = await start();
        const m = (await upload(a, site.id, PNG)).body;
        await a.put(`/media/${m.id}`, { alt: 'new' });
        await a.del(`/media/${m.id}`);
        expect(h.audit.map((e) => e.event)).toEqual(expect.arrayContaining(['site.media.upload', 'site.media.update', 'site.media.delete']));
    });
});

describe.each(STORES)('site: menus (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async () => {
        h = await startSite(kind);
        const a = api(h);
        return { a, site: await a.site() };
    };
    const ITEMS = [
        { label: 'Home', link: { type: 'url', url: '/' } },
        { label: 'More', link: { type: 'url', url: 'https://example.com' }, children: [{ label: 'Mail', link: { type: 'url', url: 'mailto:a@example.com' } }] },
    ];

    it('creates, reads, lists (paged), updates and deletes a menu', async () => {
        const { a, site } = await start();
        const menu = await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: ITEMS });
        expect(menu.status).toBe(201);
        expect(menu.body).toMatchObject({ siteId: site.id, name: 'Main', items: ITEMS });
        expect((await a.get(`/sites/${site.id}/menus`)).body).toMatchObject({ total: 1 });
        expect((await a.get(`/menus/${menu.body.id}`)).body.name).toBe('Main');
        const updated = await a.put(`/menus/${menu.body.id}`, { name: 'Primary', items: [ITEMS[0]] });
        expect(updated.body).toMatchObject({ name: 'Primary', items: [ITEMS[0]] });
        expect((await a.del(`/menus/${menu.body.id}`)).status).toBe(204);
        expect((await a.get(`/menus/${menu.body.id}`)).status).toBe(404);
    });

    it.each([
        ['more than 50 items', { items: Array.from({ length: 51 }, (_, i) => ({ label: `L${i}`, link: { type: 'url', url: '/' } })) }, 'too_many_items'],
        ['two levels of children', { items: [{ label: 'A', link: { type: 'url', url: '/' }, children: [{ label: 'B', link: { type: 'url', url: '/' }, children: [{ label: 'C', link: { type: 'url', url: '/' } }] }] }] }, undefined],
        ['a javascript: link', { items: [{ label: 'A', link: { type: 'url', url: 'javascript:alert(1)' } }] }, 'invalid_link'],
        ['a page link to a page that does not exist', { items: [{ label: 'A', link: { type: 'page', pageId: 'nope' } }] }, 'unknown_page'],
        ['a link with no type', { items: [{ label: 'A', link: {} }] }, 'invalid_link'],
        ['items that are not a list', { items: 'x' }, undefined],
    ])('refuses a menu with %s (400)', async (_l, body, code) => {
        const { a, site } = await start();
        const res = await a.post(`/sites/${site.id}/menus`, { name: 'Bad', ...body });
        expect(res.status).toBe(400);
        if (code) expect(res.body.code).toBe(code);
    });

    it('50 items (children counted) are accepted', async () => {
        const { a, site } = await start();
        const items = Array.from({ length: 50 }, (_, i) => ({ label: `L${i}`, link: { type: 'url', url: '/' } }));
        expect((await a.post(`/sites/${site.id}/menus`, { name: 'Full', items })).status).toBe(201);
    });

    it('a menu used as the header or footer is 409 in_use on delete; the site refuses a menu of another site', async () => {
        const { a, site } = await start();
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: ITEMS })).body;
        await a.put(`/sites/${site.id}`, { headerMenuId: menu.id, footerMenuId: menu.id });
        const res = await a.del(`/menus/${menu.id}`);
        expect([res.status, res.body.code]).toEqual([409, 'in_use']);
        expect(res.body.usage.siteFields.sort()).toEqual(['footerMenuId', 'headerMenuId']);
        await a.put(`/sites/${site.id}`, { headerMenuId: null, footerMenuId: null });
        expect((await a.del(`/menus/${menu.id}`)).status).toBe(204);
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        const foreign = (await a.post(`/sites/${other.id}/menus`, { name: 'F', items: [] })).body;
        const bad = await a.put(`/sites/${site.id}`, { headerMenuId: foreign.id });
        expect([bad.status, bad.body.field]).toEqual([400, 'headerMenuId']);
    });

    it('a page link to an unpublished page is left out of the published menu; a page link to a published page is shown', async () => {
        const { a, site } = await start();
        const live = await a.page(site.id, { title: 'Live', slug: 'live' });
        const draft = await a.page(site.id, { title: 'Draft', slug: 'draft' });
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [{ label: 'Live link', link: { type: 'page', pageId: live.id } }, { label: 'Draft link', link: { type: 'page', pageId: draft.id } }] })).body;
        await a.put(`/sites/${site.id}`, { headerMenuId: menu.id });
        await publish(a, site.id, [site.homePageId, live.id]);
        const html = (await a.agent.get('/demo')).text;
        expect(html).toContain('Live link');
        expect(html).not.toContain('Draft link');
        const bundle = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, live.id] })).body.bundle;
        expect(bundle.menus[0].items).toHaveLength(1);
    });
});
