/**
 * A file of a version that is not a page is never filled and never gets the page policy: an `.xml` with a region marker and a script link (what a client could upload before) is refused
 * at upload, and when such a file is forced into a version through the store it is sent as it is, sandboxed and never sniffed. Only a `text/html` file is filled.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { STORES, api, publish, startSite, engine, reviveBundle, type Harness } from './site/site-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const EVIL = '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><!--qs:list {"collection":"x"}--><script src="https://evil.example/x.js"></script></html>';

describe.each(STORES)('files of a version that are not pages (%s store)', (kind) => {
    it('an upload with a region marker in a non-HTML file is refused 400 (an .xml, a .css, a .txt); a file type that is no kind of site file (.xhtml, .svg, .htm) is refused too', async () => {
        const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
        harnesses.push(h);
        const a = api(h);
        const site = await a.site({ name: 'Shop', pathPrefix: '' });
        await publish(a, site.id, [site.homePageId]);
        const bundleRes = await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId], unpublish: [] });
        const built = engine.buildSite(reviveBundle(bundleRes.body.bundle));
        const send = (extra: Array<{ path: string; contentType: string; content: string }>) => a.post(`/sites/${site.id}/versions`, { stamp: bundleRes.body.stamp, publish: [site.homePageId], unpublish: [], files: [...built.files, ...extra], routes: built.routes });
        for (const [path, contentType] of [['/evil.xml', 'application/xml'], ['/evil.css', 'text/css'], ['/evil.txt', 'text/plain']] as const) {
            const res = await send([{ path, contentType, content: EVIL }]);
            expect([path, res.status, res.body.code]).toEqual([path, 400, 'invalid_build']);
        }
        for (const [path, contentType] of [['/evil.xhtml', 'application/xhtml+xml'], ['/evil.svg', 'image/svg+xml'], ['/evil.htm', 'text/html']] as const) {
            expect([path, (await send([{ path, contentType, content: EVIL }])).status]).toEqual([path, 400]);
        }
        // a clean .xml is fine
        expect((await send([{ path: '/feed.xml', contentType: 'application/xml', content: '<?xml version="1.0"?><feed/>' }])).status).toBe(201);
    });

    it('a non-HTML file that is in a version anyway is sent as it is: not filled, no page policy, sandbox policy and nosniff; a page is still filled', async () => {
        const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
        harnesses.push(h);
        const a = api(h);
        const site = await a.site({ name: 'Shop', pathPrefix: '' });
        await publish(a, site.id, [site.homePageId]);
        const store = h.plugin.service.store as any;
        const real = store.getVersionFile.bind(store);
        store.getVersionFile = async (versionId: string, path: string) => {
            if (path === '/evil.xml') return { path, contentType: 'application/xml; charset=utf-8', content: EVIL, etag: '"e1"', status: 200 };
            return real(versionId, path);
        };
        const res = await request(h.cli.app).get('/evil.xml').set({ Accept: '*/*' });
        expect(res.status).toBe(200);
        expect(res.text).toBe(EVIL);
        expect(res.headers['content-security-policy']).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
        expect(res.headers['content-security-policy']).not.toContain('evil.example');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['content-type']).toContain('application/xml');
        // the home page still goes the normal way
        expect((await request(h.cli.app).get('/').set({ Accept: 'text/html' })).headers['content-type']).toContain('text/html');
    });
});
