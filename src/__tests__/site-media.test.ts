/** Media = files of Files linked to a site: link and upload, status, usage and follow-up with the filesystem plugin, the public route, in-use unlinks; menus. */
import { afterEach, describe, expect, it } from 'vitest';
import { readOnlyFileStorage, InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import type { FileService } from '../filesystem/file-service';
import { PUBLIC, PNG, api, doc, imageBlock, publish, startSite, STORES, upload, type Harness } from './site/site-test-helpers';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypavif'), Buffer.from([0, 0, 0, 0]), Buffer.from('mif1avif')]);
const FS = '/api/qd/fs';

const binary = (r: any, cb: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c));
    r.on('end', () => cb(null, Buffer.concat(chunks)));
};

describe.each(STORES)('site: media (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => {
        await h?.dispose();
    });
    const start = async (configure?: Parameters<typeof startSite>[1]) => {
        h = await startSite(kind, configure);
        const a = api(h);
        return { a, site: await a.site() };
    };
    /** The file service of the server (the one the routes use): files are put in and read back through it. */
    const files = (): FileService => h.cli.builder.pluginServices.get('filesystem.files') as FileService;
    /** Writes straight into the storage, as someone editing the disk or the bucket would: the usage hooks of the API do not run. */
    const put = async (path: string, bytes: Buffer) => {
        await new Promise((r) => setTimeout(r, 4)); // the etag of the storages is size + modified time
        await files().provider.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', true);
        await files().provider.writeFile(path, bytes);
    };
    const drop = (path: string) => files().provider.remove(path);
    const link = (a: ReturnType<typeof api>, siteId: string, body: Record<string, unknown>) => a.post(`/sites/${siteId}/media`, body);

    it('uploads a PNG into the default media folder: the answer has the shape of the spec, the url is the public route', async () => {
        const { a, site } = await start();
        const res = await upload(a, site.id, PNG, 'My Photo (1).png', { alt: 'A photo', width: '1', height: '1' });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ siteId: site.id, path: '/site-media/demo/My-Photo-1.png', name: 'My-Photo-1.png', mime: 'image/png', size: PNG.length, width: 1, height: 1, alt: 'A photo', status: 'ok' });
        expect(res.body.url).toBe(`/api/qd/site/public/media/${res.body.id}/My-Photo-1.png`);
        expect(Object.keys(res.body).sort()).toEqual(['alt', 'createdAt', 'createdBy', 'decorative', 'etag', 'height', 'id', 'mime', 'name', 'path', 'siteId', 'size', 'status', 'url', 'width']);
        // the bytes are in Files, with the etag Files gives them
        const stat = await files().stat(res.body.path);
        expect([stat.size, stat.etag]).toEqual([PNG.length, res.body.etag]);
        // a second upload of the same name is renamed by Files
        const again = await upload(a, site.id, PNG, 'My Photo (1).png', { alt: 'Again' });
        expect([again.body.path, again.body.id === res.body.id]).toEqual(['/site-media/demo/My-Photo-1 (2).png', false]);
        expect(again.body.url).toBe(`/api/qd/site/public/media/${again.body.id}/My-Photo-1-2.png`);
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
        expect([res.body.mime, res.body.name]).toEqual([type, `whatever.${ext}`]);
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

    it('refuses HTML, text and an empty file with 415 unsupported_type, whatever the declared type; nothing is stored', async () => {
        const { a, site } = await start();
        for (const [bytes, name] of [[Buffer.from('<html></html>'), 'a.png'], [Buffer.from('hello'), 'a.pdf'], [Buffer.alloc(0), 'a.png']] as const) {
            const res = await a.agent
                .post(`/api/v1/qd/site/sites/${site.id}/media`)
                .field('alt', 'x')
                .attach('file', bytes, { filename: name, contentType: 'image/png' });
            expect([name, res.status, res.body.code]).toEqual([name, 415, 'unsupported_type']);
        }
        await expect(files().stat('/site-media')).rejects.toThrow();
    });

    it('a multipart request without a file is 400; width and height must be whole numbers', async () => {
        const { a, site } = await start();
        const none = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/media`).field('alt', 'x');
        expect([none.status, none.body.field]).toEqual([400, 'file']);
        for (const bad of ['0', '-1', '1.5', 'abc', '20001']) {
            const res = await upload(a, site.id, PNG, 'a.png', { alt: 'x', width: bad });
            expect([bad, res.status, res.body.field]).toEqual([bad, 400, 'width']);
        }
    });

    it('a file over maxUploadMb is 413 too_large, uploaded or linked', async () => {
        const { a, site } = await start({ configure: (b) => b.maxUploadMb(1) });
        const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
        const res = await upload(a, site.id, big, 'big.png');
        expect([res.status, res.body.code]).toEqual([413, 'too_large']);
        expect((await upload(a, site.id, Buffer.concat([PNG, Buffer.alloc(1024)]), 'ok.png')).status).toBe(201);
        await put('/in/big.png', big);
        const linked = await link(a, site.id, { path: '/in/big.png', alt: 'x' });
        expect([linked.status, linked.body.code]).toEqual([413, 'too_large']);
    });

    it('a font over 2 MB is 413; a woff2 font is accepted', async () => {
        const { a, site } = await start({ configure: (b) => b.maxUploadMb(10) });
        const woff2 = (n: number) => Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(n)]);
        expect((await upload(a, site.id, woff2(100), 'f.woff2', {})).body.mime).toBe('font/woff2');
        const big = await upload(a, site.id, woff2(2 * 1024 * 1024), 'f.woff2', {});
        expect([big.status, big.body.code]).toEqual([413, 'too_large']);
        await put('/in/f.woff2', woff2(2 * 1024 * 1024));
        expect((await link(a, site.id, { path: '/in/f.woff2' })).status).toBe(413);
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
        // alt: null is a type error (400), not a silent no-op; "" clears it only for a decorative picture
        const nulled = await a.put(`/media/${one.id}`, { alt: null });
        expect([nulled.status, nulled.body.field]).toEqual([400, 'alt']);
        expect((await a.get(`/media/${one.id}`)).body.alt).toBe('Light logo');
        expect((await a.put(`/media/${one.id}`, { alt: '' })).status).toBe(400);
        expect((await a.get('/media/nope')).status).toBe(404);
    });

    it('links an existing file: 201 with the item, 200 and the same id the second time (idempotent per site and path), alt updated when given', async () => {
        const { a, site } = await start();
        await put('/photos/trip/beach.png', PNG);
        const first = await link(a, site.id, { path: '/photos/trip/beach.png', alt: 'Beach', width: 1, height: 1 });
        expect(first.status).toBe(201);
        expect(first.body).toMatchObject({ siteId: site.id, path: '/photos/trip/beach.png', name: 'beach.png', mime: 'image/png', size: PNG.length, width: 1, height: 1, alt: 'Beach', status: 'ok' });
        const again = await link(a, site.id, { path: '/photos//trip/./beach.png' });
        expect([again.status, again.body.id, again.body.alt]).toEqual([200, first.body.id, 'Beach']);
        const renamed = await link(a, site.id, { path: '/photos/trip/beach.png', alt: 'Sandy beach' });
        expect([renamed.status, renamed.body.id, renamed.body.alt]).toEqual([200, first.body.id, 'Sandy beach']);
        expect((await a.get(`/sites/${site.id}/media`)).body.total).toBe(1);
        // another site links the same file: its own item
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        const second = await link(a, other.id, { path: '/photos/trip/beach.png', alt: 'Beach' });
        expect([second.status, second.body.id === first.body.id]).toEqual([201, false]);
    });

    it.each([
        ['a file that is not there', { path: '/nope/x.png', alt: 'x' }, 404, 'not_found'],
        ['a folder', { path: '/photos', alt: 'x' }, 400, 'not_a_file'],
        ['a file of a type a site refuses', { path: '/photos/note.txt', alt: 'x' }, 415, 'unsupported_type'],
        ['an image without alt', { path: '/photos/a.png' }, 400, undefined],
        ['a relative path', { path: 'photos/a.png', alt: 'x' }, 400, undefined],
        ['a path with ..', { path: '/photos/../photos/a.png', alt: 'x' }, 400, undefined],
        ['no path', { alt: 'x' }, 400, undefined],
        ['the root', { path: '/', alt: 'x' }, 400, undefined],
    ])('refuses to link %s', async (_l, body, status, code) => {
        const { a, site } = await start();
        await put('/photos/a.png', PNG);
        await put('/photos/note.txt', Buffer.from('hello'));
        const res = await link(a, site.id, body);
        expect(res.status).toBe(status);
        if (code) expect(res.body.code).toBe(code);
    });

    it('a PDF is linked without alt', async () => {
        const { a, site } = await start();
        await put('/docs/a.pdf', PDF);
        const res = await link(a, site.id, { path: '/docs/a.pdf' });
        expect([res.status, res.body.mime, res.body.alt]).toEqual([201, 'application/pdf', '']);
    });

    it('status: overwritten is `changed` once (refreshed), then ok; deleted is `missing`; back again refreshes', async () => {
        const { a, site } = await start();
        await put('/p/a.png', PNG);
        const item = (await link(a, site.id, { path: '/p/a.png', alt: 'x', width: 1, height: 1 })).body;
        // same size and type, new etag: still the same facts, dimensions kept
        await put('/p/a.png', Buffer.concat([PNG.subarray(0, PNG.length - 1), Buffer.from([1])]));
        const changed = (await a.get(`/sites/${site.id}/media`)).body.items[0];
        expect([changed.status, changed.etag === item.etag, changed.size, changed.width]).toEqual(['changed', false, PNG.length, 1]);
        expect((await a.get(`/media/${item.id}`)).body).toMatchObject({ status: 'ok', etag: changed.etag });
        // a bigger file: size refreshed, dimensions unknown again
        await put('/p/a.png', Buffer.concat([PNG, Buffer.alloc(100)]));
        const bigger = (await a.get(`/media/${item.id}`)).body;
        expect([bigger.status, bigger.size, bigger.width]).toEqual(['changed', PNG.length + 100, null]);
        // no longer a picture: missing, nothing changed in the item
        await put('/p/a.png', Buffer.from('plain text'));
        expect((await a.get(`/media/${item.id}`)).body).toMatchObject({ status: 'missing', size: PNG.length + 100, mime: 'image/png' });
        // gone
        await drop('/p/a.png');
        expect((await a.get(`/media/${item.id}`)).body.status).toBe('missing');
        // a picture again
        await put('/p/a.png', PNG);
        expect((await a.get(`/media/${item.id}`)).body).toMatchObject({ status: 'changed', size: PNG.length });
    });

    it('an upload onto a path that already has a link refreshes that link (200, same id) and leaves nothing orphaned', async () => {
        const { a, site } = await start();
        const first = await upload(a, site.id, PNG, 'real.png', { alt: 'First' });
        expect(first.status).toBe(201);
        await drop(first.body.path);
        expect((await a.get(`/media/${first.body.id}`)).body.status).toBe('missing');
        const again = await upload(a, site.id, Buffer.concat([PNG, Buffer.alloc(40)]), 'real.png', { alt: 'Second', width: '3', height: '4' });
        expect(again.status).toBe(200);
        expect(again.body).toMatchObject({ id: first.body.id, path: first.body.path, status: 'ok', alt: 'Second', size: PNG.length + 40, width: 3, height: 4 });
        const stat = await files().stat(first.body.path);
        expect(again.body.etag).toBe(stat.etag);
        const list = (await a.get(`/sites/${site.id}/media`)).body;
        expect([list.total, list.items.length, list.items[0].status]).toEqual([1, 1, 'ok']);
    });

    it('a missing file fails validation: a page that uses it is invalid (unknown media), a logo cannot point at it; changed ones still work', async () => {
        const { a, site } = await start();
        await put('/p/a.png', PNG);
        const item = (await link(a, site.id, { path: '/p/a.png', alt: 'x' })).body;
        const page = await a.page(site.id, { title: 'Pics', slug: 'pics', document: { version: 1, blocks: [imageBlock('img1', item.id)] } });
        await put('/p/a.png', Buffer.concat([PNG, Buffer.alloc(10)]));
        expect((await a.put(`/pages/${page.id}`, { revision: 1, title: 'Pics 2' })).status).toBe(200);
        expect((await a.put(`/sites/${site.id}`, { logoMediaId: item.id })).status).toBe(200);
        await drop('/p/a.png');
        const doc2 = { version: 1, blocks: [imageBlock('img1', item.id), { id: 't', type: 'richText', settings: { body: 'x' } }] };
        const res = await a.put(`/pages/${page.id}`, { revision: 2, document: doc2 });
        expect([res.status, res.body.code]).toEqual([400, 'invalid_document']);
        const create = await a.post(`/sites/${site.id}/pages`, { title: 'New', document: { version: 1, blocks: [imageBlock('i', item.id)] } });
        expect([create.status, create.body.code]).toEqual([400, 'invalid_document']);
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        await put('/p/b.png', PNG);
        const b = (await link(a, other.id, { path: '/p/b.png', alt: 'b' })).body;
        await drop('/p/b.png');
        const logo = await a.put(`/sites/${other.id}`, { logoMediaId: b.id });
        expect([logo.status, logo.body.code, logo.body.field]).toEqual([400, 'unknown_media', 'logoMediaId']);
    });

    it('a rename or a move in Files is followed: path and name change, the id and the public address stay', async () => {
        const { a, site } = await start();
        await put('/pics/trip/a.png', PNG);
        await put('/pics/trip/deep/b.png', PNG);
        const one = (await link(a, site.id, { path: '/pics/trip/a.png', alt: 'a' })).body;
        const two = (await link(a, site.id, { path: '/pics/trip/deep/b.png', alt: 'b' })).body;
        const rename = await h.cli.app && (await (await import('supertest')).default(h.cli.app).post(`${FS}/rename`).send({ path: '/pics/trip/a.png', name: 'renamed.png' }));
        expect(rename.status).toBe(200);
        expect((await a.get(`/media/${one.id}`)).body).toMatchObject({ path: '/pics/trip/renamed.png', name: 'renamed.png', status: 'ok' });
        const sup = (await import('supertest')).default(h.cli.app);
        await files().mkdir('/archive');
        const move = await sup.post(`${FS}/move`).send({ from: ['/pics/trip'], to: '/archive' });
        expect(move.status).toBe(200);
        expect((await a.get(`/media/${one.id}`)).body).toMatchObject({ path: '/archive/trip/renamed.png', status: 'ok' });
        expect((await a.get(`/media/${two.id}`)).body).toMatchObject({ path: '/archive/trip/deep/b.png', name: 'b.png', status: 'ok' });
        const bytes = await a.agent.get(`${PUBLIC}/media/${one.id}/a.png`).buffer(true).parse(binary);
        expect([bytes.status, Buffer.compare(bytes.body, PNG)]).toEqual([200, 0]);
    });

    it('Files knows where a file is used: POST /usage, the delete guard (409 in_use, force), folder queries', async () => {
        const { a, site } = await start();
        const sup = (await import('supertest')).default(h.cli.app);
        await put('/pics/a.png', PNG);
        await put('/pics/free.png', PNG);
        const item = (await link(a, site.id, { path: '/pics/a.png', alt: 'a' })).body;
        const page = await a.page(site.id, { title: 'Pics', slug: 'pics', document: { version: 1, blocks: [imageBlock('img1', item.id)] } });
        const usage = await sup.post(`${FS}/usage`).send({ paths: ['/pics/a.png', '/pics/free.png'] });
        expect(usage.body.items).toEqual([
            { path: '/pics/a.png', usages: [{ plugin: 'site', label: 'Site Demo: 1 page', link: `/qd/modules/site?site=${site.id}&tab=media` }] },
            { path: '/pics/free.png', usages: [] },
        ]);
        expect((await sup.post(`${FS}/usage`).send({ paths: ['/pics'] })).body.items[0].usages).toHaveLength(1);
        await a.put(`/pages/${page.id}`, { revision: 1, document: doc(['t', 'No image']) });
        expect((await sup.post(`${FS}/usage`).send({ paths: ['/pics/a.png'] })).body.items[0].usages[0].label).toBe('Site Demo: 0 pages');
        const refused = await sup.delete(`${FS}/rm`).query({ path: '/pics/a.png' });
        expect([refused.status, refused.body.code]).toEqual([409, 'in_use']);
        expect((await sup.delete(`${FS}/rm`).query({ path: '/pics/free.png' })).status).toBeLessThan(300);
        const forced = await sup.delete(`${FS}/rm`).query({ path: '/pics/a.png', force: '1' });
        expect(forced.status).toBeLessThan(300);
        expect((await a.get(`/media/${item.id}`)).body.status).toBe('missing');
    });

    it('an overwrite through Files refreshes the link (onChanged)', async () => {
        const { a, site } = await start();
        const sup = (await import('supertest')).default(h.cli.app);
        await put('/pics/a.png', PNG);
        const item = (await link(a, site.id, { path: '/pics/a.png', alt: 'a', width: 1, height: 1 })).body;
        const bigger = Buffer.concat([PNG, Buffer.alloc(7)]);
        const res = await sup.put(`${FS}/write`).query({ path: '/pics/a.png' }).set('If-Match', '*').set('Content-Type', 'application/octet-stream').send(bigger);
        expect(res.status).toBeLessThan(300);
        // already refreshed by the hook: the listing shows the new facts as ok
        expect((await a.get(`/media/${item.id}`)).body).toMatchObject({ status: 'ok', size: bigger.length, width: null });
    });

    it('the public route reads the file from Files: spec headers, ETag, 304, HEAD, ranges, cache rules by ?v; unknown id and missing file are 404', async () => {
        const { a, site } = await start();
        const m = (await upload(a, site.id, PNG)).body;
        const res = await a.agent.get(m.url).buffer(true).parse(binary);
        expect(res.status).toBe(200);
        expect(Buffer.compare(res.body, PNG)).toBe(0);
        expect(res.headers['content-type']).toBe('image/png');
        expect(res.headers['cache-control']).toBe('public, max-age=300');
        expect(res.headers['accept-ranges']).toBe('bytes');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
        expect(res.headers.etag).toBe(`"${m.etag}"`);
        const v = m.etag.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
        expect((await a.agent.get(`${m.url}?v=${v}`)).headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect((await a.agent.get(`${m.url}?v=stale000`)).headers['cache-control']).toBe('public, max-age=300');
        expect((await a.agent.get(m.url).set('If-None-Match', res.headers.etag)).status).toBe(304);
        const head = await a.agent.head(m.url);
        expect([head.status, head.headers['content-length']]).toEqual([200, String(PNG.length)]);
        const range = await a.agent.get(m.url).set('Range', 'bytes=2-5').buffer(true).parse(binary);
        expect([range.status, range.headers['content-range'], Buffer.compare(range.body, PNG.subarray(2, 6))]).toEqual([206, `bytes 2-5/${PNG.length}`, 0]);
        expect((await a.agent.get(m.url).set('Range', 'bytes=-4').buffer(true).parse(binary)).body.length).toBe(4);
        const bad = await a.agent.get(m.url).set('Range', `bytes=${PNG.length + 5}-`);
        expect([bad.status, bad.headers['content-range']]).toEqual([416, `bytes */${PNG.length}`]);
        const stale = await a.agent.get(m.url).set('Range', 'bytes=2-5').set('If-Range', '"other"').buffer(true).parse(binary);
        expect([stale.status, stale.body.length]).toEqual([200, PNG.length]);
        expect((await a.agent.get(`${PUBLIC}/media/01ARZ3NDEKTSV4RRFFQ69G5FAV/x.png`)).status).toBe(404);
        expect((await a.agent.get(`${PUBLIC}/media/not-an-id/x.png`)).status).toBe(404);
        // overwritten: the new bytes and etag are served, the old ?v= is no longer immutable
        const newer = Buffer.concat([PNG, Buffer.alloc(3)]);
        await put(m.path, newer);
        const fresh = await a.agent.get(`${m.url}?v=${v}`).buffer(true).parse(binary);
        expect([Buffer.compare(fresh.body, newer), fresh.headers['cache-control']]).toEqual([0, 'public, max-age=300']);
        // gone
        await drop(m.path);
        expect((await a.agent.get(m.url)).status).toBe(404);
    });

    it('the page and the bundle carry the media url with ?v=; the published page shows the image with its alt', async () => {
        const { a, site } = await start();
        const m = (await upload(a, site.id, PNG, 'hero.png', { alt: 'Hero alt', width: '1', height: '1' })).body;
        const page = await a.page(site.id, { title: 'Pics', slug: 'pics', document: { version: 1, blocks: [imageBlock('img1', m.id)] } });
        const bundle = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, page.id] })).body.bundle;
        const versioned = `${m.url}?v=${m.etag.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`;
        expect(bundle.media[m.id]).toMatchObject({ url: versioned, alt: 'Hero alt', width: 1, height: 1, contentType: 'image/png' });
        await publish(a, site.id, [site.homePageId, page.id]);
        const html = (await a.agent.get('/demo/pics')).text;
        expect(html).toContain(m.url);
        expect(html).toContain(`v=${m.etag.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`);
        expect(html).toContain('alt="Hero alt"');
        // the version's zip export carries the file
        const versions = (await a.get(`/sites/${site.id}/versions`)).body.items;
        const zip = await a.agent.get(`/api/v1/qd/site/versions/${versions[0].id}/export`).buffer(true).parse(binary);
        expect(zip.status).toBe(200);
        expect(zip.body.includes(Buffer.from(`media/${m.id}/hero.png`))).toBe(true);
    });

    it('usage and unlinking: a file used by a page (draft or published revision), as a logo, favicon or og image is 409 in_use; unlinking leaves the file in Files', async () => {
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
        // only the link went
        expect((await files().stat(m.path)).type).toBe('file');
        expect((await link(a, site.id, { path: m.path, alt: 'again' })).status).toBe(201);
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

    it('mediaFolder: uploads go there (created on the first upload); only a site admin changes it; it must be an absolute path without ..', async () => {
        const { a, site } = await start();
        expect(site.mediaFolder).toBe('');
        for (const bad of ['relative/dir', '/a/../b']) {
            const res = await a.put(`/sites/${site.id}`, { mediaFolder: bad });
            expect([bad, res.status, res.body.field]).toEqual([bad, 400, 'mediaFolder']);
        }
        const set = await a.put(`/sites/${site.id}`, { mediaFolder: '/brand//assets/' });
        expect([set.status, set.body.mediaFolder]).toEqual([200, '/brand/assets']);
        await expect(files().stat('/brand')).rejects.toThrow();
        const up = await upload(a, site.id, PNG, 'logo.png', { alt: 'Logo' });
        expect(up.body.path).toBe('/brand/assets/logo.png');
        expect((await files().stat('/brand/assets/logo.png')).type).toBe('file');
        expect((await a.put(`/sites/${site.id}`, { mediaFolder: '' })).body.mediaFolder).toBe('');
    });

    it('the default media folder is `<first writable root>/site-media/<slug of the name>`; with no writable root an upload is 409 no_writable_root, linking still works', async () => {
        const seed = new InMemoryFileStorageProvider();
        await seed.mkdir('/ro', true);
        await seed.writeFile('/ro/a.png', PNG);
        const { a, site } = await start({ server: { configure: (b) => b.setFileStorageProvider(readOnlyFileStorage(seed)) } });
        const up = await upload(a, site.id, PNG, 'x.png');
        expect([up.status, up.body.code, up.body.field]).toEqual([409, 'no_writable_root', 'mediaFolder']);
        expect((await link(a, site.id, { path: '/ro/a.png', alt: 'a' })).status).toBe(201);
        // an explicit folder on a read-only storage: the file service refuses
        await a.put(`/sites/${site.id}`, { mediaFolder: '/ro/up' });
        expect((await upload(a, site.id, PNG, 'y.png')).status).toBeGreaterThanOrEqual(400);
    });

    it('deleting a site removes its links, never the files', async () => {
        const { a, site } = await start();
        const m = (await upload(a, site.id, PNG, 'one.png')).body;
        await a.del(`/sites/${site.id}`);
        expect((await files().stat(m.path)).type).toBe('file');
        expect((await a.get(`/media/${m.id}`)).status).toBe(404);
    });

    it('without the filesystem service the media routes answer 503 files_unavailable and nothing is missing-marked by accident', async () => {
        const { a, site } = await start({ configure: (b) => b.useFiles(() => undefined) });
        const res = await upload(a, site.id, PNG);
        expect([res.status, res.body.code]).toEqual([503, 'files_unavailable']);
        expect((await link(a, site.id, { path: '/a.png', alt: 'x' })).status).toBe(503);
    });

    it('GET /sites/{id} has the read-only mediaFolderResolved: the set folder, the default, null without a writable root or without Files; never written, never in the list or the bundle', async () => {
        const { a, site } = await start();
        const got = async () => (await a.get(`/sites/${site.id}`)).body;
        expect((await got()).mediaFolderResolved).toBe('/site-media/demo');
        const set = await a.put(`/sites/${site.id}`, { mediaFolder: '/brand/assets', mediaFolderResolved: '/evil' });
        expect([set.status, set.body.mediaFolder]).toEqual([200, '/brand/assets']);
        expect((await got()).mediaFolderResolved).toBe('/brand/assets');
        await a.put(`/sites/${site.id}`, { mediaFolder: '' });
        expect((await got()).mediaFolderResolved).toBe('/site-media/demo');
        expect((await a.get('/sites')).body.items[0]).not.toHaveProperty('mediaFolderResolved');
        const bundle = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId] })).body.bundle;
        expect(JSON.stringify(bundle)).not.toContain('mediaFolderResolved');
    });

    it('mediaFolderResolved is null with no writable root and without the Files service', async () => {
        const seed = new InMemoryFileStorageProvider();
        let a = api(await (async () => { h = await startSite(kind, { server: { configure: (b) => b.setFileStorageProvider(readOnlyFileStorage(seed)) } }); return h; })());
        let site = await a.site();
        expect((await a.get(`/sites/${site.id}`)).body.mediaFolderResolved).toBeNull();
        await h.dispose();
        h = await startSite(kind, { configure: (b) => b.useFiles(() => undefined) });
        a = api(h);
        site = await a.site();
        expect((await a.get(`/sites/${site.id}`)).body.mediaFolderResolved).toBeNull();
    });

    it('audits upload, link, update and unlink', async () => {
        const { a, site } = await start();
        const m = (await upload(a, site.id, PNG)).body;
        await put('/x/l.png', PNG);
        await link(a, site.id, { path: '/x/l.png', alt: 'l' });
        await a.put(`/media/${m.id}`, { alt: 'new' });
        await a.del(`/media/${m.id}`);
        expect(h.audit.map((e) => e.event)).toEqual(expect.arrayContaining(['site.media.upload', 'site.media.link', 'site.media.update', 'site.media.delete']));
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
