/**
 * Themes, step 5: what a published site sends of its theme. Built files are `/assets/theme.<hash>.<ext>` (and `/assets/pack.<id>.<hash>.<ext>` for a block pack); each is
 * sandboxed (`Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'`), never sniffed, cached for good, and nothing else of a package is served.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN, STORES, api, publish, startSite, type Harness, type StoreKind } from './site/site-test-helpers';
import { hasEngineThemes, packTheme } from './site/theme-fixtures';
import { expectedContentType, storedContentType } from '../../plugins/site/service';

const d = hasEngineThemes ? describe : describe.skip;
let h: Harness | undefined;
afterEach(async () => {
    await h?.dispose();
    h = undefined;
});

describe('the content types of built theme and pack files', () => {
    it('are the ones their extension says; text files get a charset, binary and SVG files do not', () => {
        expect(expectedContentType('/assets/theme.0123456789abcdef0123.js')).toBe('text/javascript');
        expect(expectedContentType('/assets/pack.shop.0123456789abcdef0123.svg')).toBe('image/svg+xml');
        expect(expectedContentType('/assets/theme.0123456789abcdef0123.woff2')).toBe('font/woff2');
        expect(storedContentType('/assets/theme.0123456789abcdef0123.js', 'text/javascript')).toBe('text/javascript; charset=utf-8');
        expect(storedContentType('/assets/theme.0123456789abcdef0123.png', 'image/png')).toBe('image/png');
        expect(storedContentType('/assets/theme.0123456789abcdef0123.svg', 'image/svg+xml')).toBe('image/svg+xml');
        // anything that is not a built theme or pack file stays unknown
        for (const path of ['/assets/x.js', '/assets/theme.js', '/assets/theme.xyz.js', '/assets/pack.Shop.0123456789abcdef0123.js', '/assets/theme.0123456789abcdef0123.exe', '/js/app.js']) expect([path, expectedContentType(path)]).toEqual([path, undefined]);
    });
});

d.each(STORES)('serving the files of a theme (%s store)', (kind: StoreKind) => {
    it('every built file of the theme is sandboxed, never sniffed and immutable; a request with the etag is 304; the rest of the package is 404', async () => {
        h = await startSite(kind);
        const a = api(h);
        await a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'h.zip', contentType: 'application/zip' });
        const site = await a.site({ pathPrefix: '/demo' });
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        const version = await publish(a, site.id, [site.homePageId]);
        const files = h.plugin.store ? await h.plugin.store.listVersionFiles(version.id) : [];
        const assets = files.filter((f: any) => /^\/assets\/theme\./.test(f.path));
        expect(assets.map((f: any) => f.path.split('.').pop()).sort()).toEqual(expect.arrayContaining(['js', 'woff2']));
        for (const f of assets) {
            const res = await a.agent.get(`/demo${f.path}`).buffer(true).parse((r, cb) => {
                const chunks: Buffer[] = [];
                r.on('data', (c: Buffer) => chunks.push(c));
                r.on('end', () => cb(null, Buffer.concat(chunks)));
            });
            expect([f.path, res.status]).toEqual([f.path, 200]);
            expect(res.headers['content-security-policy']).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
            expect(res.headers['x-content-type-options']).toBe('nosniff');
            expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
            expect(res.headers['content-type']).toBe(f.contentType);
            expect(res.body.length).toBe(f.encoding === 'base64' ? Buffer.from(f.content, 'base64').length : Buffer.byteLength(f.content));
            const again = await a.agent.get(`/demo${f.path}`).set('If-None-Match', res.headers.etag);
            expect(again.status).toBe(304);
        }
        // the site stylesheet keeps the site policy; a page that links a theme script gets the script policy (see the apply tests)
        const home = await a.agent.get('/demo');
        expect(home.headers['content-security-policy']).toContain('sandbox allow-scripts');
        // nothing else of the package is a file of the site
        for (const path of ['/demo/theme.json', '/demo/screenshots/cover.png', '/demo/blocks/hours.html', '/demo/js/harbor.js', '/demo/fonts/fraunces.woff2', '/demo/assets/hero-quay.svg', '/demo/assets/theme.0123456789abcdef0123.svg']) {
            const res = await a.agent.get(path);
            expect([path, res.status]).toEqual([path, 404]);
        }
    });
});
