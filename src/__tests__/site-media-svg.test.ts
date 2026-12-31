/** SVG as site media: any source (upload, link to a file of Files, theme import) when the engine's svgProblem finds nothing; always served sandboxed; only ever shown in an <img>. */
import { afterEach, describe, expect, it } from 'vitest';
import type { FileService } from '../filesystem/file-service';
import { PUBLIC, api, imageBlock, publish, startSite, STORES, upload, type Harness } from './site/site-test-helpers';

const CLEAN = Buffer.from('<?xml version="1.0"?>\n<!-- a logo -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#c00"/></svg>');
const HOSTILE: Array<[string, string]> = [
    ['script', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ['onload', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>'],
    ['external href', '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>'],
    ['foreignObject', '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>hi</div></foreignObject></svg>'],
];
const SANDBOX = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
const binary = (r: any, cb: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c));
    r.on('end', () => cb(null, Buffer.concat(chunks)));
};

describe.each(STORES)('site media: SVG (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => {
        await h?.dispose();
    });
    const start = async () => {
        h = await startSite(kind);
        const a = api(h);
        return { a, site: await a.site() };
    };
    const files = (): FileService => h.cli.builder.pluginServices.get('filesystem.files') as FileService;
    const put = async (path: string, bytes: Buffer) => {
        await new Promise((r) => setTimeout(r, 4));
        await files().provider.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', true);
        await files().provider.writeFile(path, bytes);
    };

    it('a clean SVG goes up (whatever its name or declared type) and is served as image/svg+xml with the sandbox headers', async () => {
        const { a, site } = await start();
        const up = await upload(a, site.id, CLEAN, 'logo.png', { alt: 'Logo' });
        expect([up.status, up.body.mime, up.body.name]).toEqual([201, 'image/svg+xml', 'logo.svg']);
        const res = await a.agent.get(up.body.url).buffer(true).parse(binary);
        expect(res.status).toBe(200);
        expect(Buffer.compare(res.body, CLEAN)).toBe(0);
        expect(res.headers['content-type']).toBe('image/svg+xml');
        expect(res.headers['content-security-policy']).toBe(SANDBOX);
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['content-disposition']).toBeUndefined();
        expect((await a.get('/info')).body.mediaTypes).toContain('image/svg+xml');
    });

    it('a link to a file of Files works the same; a long comment before the root element does not hide it', async () => {
        const { a, site } = await start();
        await put('/in/long.svg', Buffer.from(`<!-- ${'x'.repeat(2000)} -->${CLEAN.toString().replace(/^[\s\S]*?(<svg)/, '$1')}`));
        const linked = await a.post(`/sites/${site.id}/media`, { path: '/in/long.svg', alt: 'Long' });
        expect([linked.status, linked.body.error, linked.body.mime]).toEqual([201, undefined, 'image/svg+xml']);
    });

    it('an HTML file never becomes media, whatever its name or declared type (upload and link); the one SVG that is served keeps sandbox, nosniff and no inline HTML type', async () => {
        const { a, site } = await start();
        const html = Buffer.from('<!doctype html><html><body><script>alert(document.domain)</script></body></html>');
        for (const name of ['page.html', 'page.svg', 'page.png', 'page.htm']) {
            const up = await upload(a, site.id, html, name, { alt: 'x' });
            expect([name, [400, 415].includes(up.status)]).toEqual([name, true]);
        }
        await put('/in/page.html', html);
        expect([400, 415]).toContain((await a.post(`/sites/${site.id}/media`, { path: '/in/page.html', alt: 'x' })).status);
        // an HTML page behind an SVG-looking start is not an SVG either
        const polyglot = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg><html><script>alert(1)</script></html>');
        expect([400, 415]).toContain((await upload(a, site.id, polyglot, 'poly.svg', { alt: 'x' })).status);
        // the served SVG: sandbox policy, nosniff, an image type (never text/html), on GET and on HEAD
        const svg = (await upload(a, site.id, CLEAN, 'logo.svg', { alt: 'Logo' })).body;
        for (const method of ['get', 'head'] as const) {
            const res = await (a.agent as any)[method](svg.url);
            expect([method, res.status, res.headers['content-type'], res.headers['x-content-type-options']]).toEqual([method, 200, 'image/svg+xml', 'nosniff']);
            expect(res.headers['content-security-policy']).toContain('sandbox');
            expect(res.headers['content-type']).not.toContain('html');
        }
    });

    it.each(HOSTILE)('an SVG with %s is refused with 400 unsafe_svg, on upload and on link', async (_name, text) => {
        const { a, site } = await start();
        const up = await upload(a, site.id, Buffer.from(text), 'bad.svg', { alt: 'x' });
        expect([up.status, up.body.code]).toEqual([400, 'unsafe_svg']);
        expect(typeof up.body.error).toBe('string');
        await put('/in/bad.svg', Buffer.from(text));
        const link = await a.post(`/sites/${site.id}/media`, { path: '/in/bad.svg', alt: 'x' });
        expect([link.status, link.body.code]).toEqual([400, 'unsafe_svg']);
    });

    it('an SVG replaced in Files by a hostile one reads changed and is still served only with the sandbox headers', async () => {
        const { a, site } = await start();
        await put('/in/logo.svg', CLEAN);
        const linked = (await a.post(`/sites/${site.id}/media`, { path: '/in/logo.svg', alt: 'Logo' })).body;
        await put('/in/logo.svg', Buffer.from(HOSTILE[0][1]));
        const shown = await a.get(`/media/${linked.id}`);
        expect(shown.body.status).toBe('changed');
        const res = await a.agent.get(linked.url).buffer(true).parse(binary);
        expect([res.status, res.headers['content-type'], res.headers['content-security-policy'], res.headers['x-content-type-options']]).toEqual([200, 'image/svg+xml', SANDBOX, 'nosniff']);
        // replaced by HTML: no longer a picture
        await put('/in/logo.svg', Buffer.from('<html><script>alert(1)</script></html>'));
        expect((await a.get(`/media/${linked.id}`)).body.status).toBe('missing');
        expect((await a.agent.get(linked.url)).status).toBe(404);
        void PUBLIC;
    });

    it('a built page shows an SVG picture only in an <img>, never inline, in an object or embed', async () => {
        const { a, site } = await start();
        const m = (await upload(a, site.id, CLEAN, 'logo.svg', { alt: 'Logo' })).body;
        const page = await a.page(site.id, { title: 'Pic', slug: 'pic', document: { version: 1, blocks: [imageBlock('i1', m.id)] } });
        await publish(a, site.id, [site.homePageId, page.id]);
        const html = (await a.agent.get(`${site.url ?? '/demo'}/pic`)).text;
        expect(html).toMatch(new RegExp(`<img[^>]+src="[^"]*${m.url.split('/')[5]}`));
        expect(html).not.toMatch(/<svg[\s>]/);
        expect(html).not.toMatch(/<(object|embed|iframe)\b/);
    });
});
