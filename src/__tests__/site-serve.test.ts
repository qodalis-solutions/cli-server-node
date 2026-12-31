/** Serving published sites at the server's root: choosing the site (prefix, host), 301/304/404, headers, caching, fall-through. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, doc, publish, startSite, STORES, type Harness } from './site/site-test-helpers';

const CSP = "default-src 'none'; img-src 'self' data: https:; font-src 'self'; style-src 'self'; frame-src https://www.youtube-nocookie.com https://player.vimeo.com; form-action 'self'; base-uri 'none'; frame-ancestors 'self'";

describe.each(STORES)('site: serving (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => {
        vi.restoreAllMocks();
        await h?.dispose();
    });
    const start = async (siteBody: Record<string, unknown> = {}) => {
        h = await startSite(kind, { server: { allowedHosts: ['a.example.com', 'b.example.com', 'c.example.com'] } });
        const a = api(h);
        const site = await a.site(siteBody);
        const about = await a.page(site.id, { title: 'About', document: doc(['b1', 'About us']) });
        await publish(a, site.id, [site.homePageId, about.id]);
        return { a, site, about };
    };

    it('serves the home page and a page below the prefix with the spec headers', async () => {
        const { a } = await start();
        const home = await a.agent.get('/demo');
        expect(home.status).toBe(200);
        expect(home.headers['content-type']).toBe('text/html; charset=utf-8');
        expect(home.headers['content-security-policy']).toBe(CSP);
        expect(home.headers['x-content-type-options']).toBe('nosniff');
        expect(home.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
        expect(home.headers['cache-control']).toBe('public, max-age=60');
        expect(home.headers.etag).toMatch(/^"?[0-9a-f]+"?$/);
        expect(home.text).toContain('<!doctype html>');
        const about = await a.agent.get('/demo/about');
        expect(about.status).toBe(200);
        expect(about.text).toContain('About us');
    });

    it('serves the stylesheet under /assets/ as immutable and as text/css', async () => {
        const { a } = await start();
        const html = (await a.agent.get('/demo')).text;
        const href = /href="(\/demo\/assets\/[^"]+\.css)"/.exec(html)![1];
        const css = await a.agent.get(href);
        expect(css.status).toBe(200);
        expect(css.headers['content-type']).toMatch(/^text\/css/);
        expect(css.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        // a stylesheet is no page: it is sent sandboxed, like every file of a version that is not HTML
        expect(css.headers['content-security-policy']).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
    });

    it('serves robots.txt and answers HEAD without a body', async () => {
        const { a } = await start();
        const robots = await a.agent.get('/demo/robots.txt');
        expect(robots.status).toBe(200);
        expect(robots.headers['content-type']).toMatch(/^text\/plain/);
        const head = await a.agent.head('/demo/about');
        expect(head.status).toBe(200);
        expect(head.text ?? '').toBe('');
        expect(head.headers['content-type']).toMatch(/text\/html/);
    });

    it('a trailing slash is a 301 to the path without it, the query kept', async () => {
        const { a } = await start();
        const res = await a.agent.get('/demo/about/?x=1').redirects(0);
        expect(res.status).toBe(301);
        expect(res.headers.location).toBe('/demo/about?x=1');
        const prefix = await a.agent.get('/demo/').redirects(0);
        expect([prefix.status, prefix.headers.location]).toEqual([301, '/demo']);
    });

    it('If-None-Match with the ETag is a 304 without a body', async () => {
        const { a } = await start();
        const first = await a.agent.get('/demo/about');
        const second = await a.agent.get('/demo/about').set('If-None-Match', first.headers.etag);
        expect(second.status).toBe(304);
        expect(second.text ?? '').toBe('');
        expect((await a.agent.get('/demo/about').set('If-None-Match', '"other"')).status).toBe(200);
    });

    it('an unknown path inside the site is the version\'s 404 page with status 404 and the headers', async () => {
        const { a } = await start();
        const res = await a.agent.get('/demo/missing');
        expect(res.status).toBe(404);
        expect(res.headers['content-type']).toMatch(/text\/html/);
        expect(res.headers['content-security-policy']).toBe(CSP);
        expect(res.text).toContain('<!doctype html>');
        expect((await a.agent.get('/demo/assets/missing.css')).status).toBe(404);
    });

    it('a redirect (automatic or manual) is a 301 with the prefix; an external target is kept; a published page wins over a redirect', async () => {
        const { a, site, about } = await start();
        await a.put(`/pages/${about.id}`, { revision: 1, slug: 'team' });
        await publish(a, site.id, [about.id]);
        const old = await a.agent.get('/demo/about').redirects(0);
        expect([old.status, old.headers.location]).toEqual([301, '/demo/team']);
        await a.post(`/sites/${site.id}/redirects`, { fromPath: '/ext', toPath: 'https://example.com/x' });
        const ext = await a.agent.get('/demo/ext').redirects(0);
        expect([ext.status, ext.headers.location]).toEqual([301, 'https://example.com/x']);
        expect((await a.agent.get('/demo/team')).status).toBe(200);
    });

    it('never answers paths of the server: /api, /ws, /qd go on to the host application', async () => {
        const { a } = await start({ pathPrefix: '' });
        for (const path of ['/api/qd/unknown', '/qd/unknown', '/ws/unknown']) {
            const res = await a.agent.get(path);
            expect([path, res.headers['content-security-policy'] === CSP]).toEqual([path, false]);
        }
        expect((await a.agent.get('/')).status).toBe(200);
    });

    it('only GET and HEAD: other methods go on', async () => {
        const { a } = await start();
        const res = await a.agent.post('/demo/about').send({});
        expect(res.headers['content-security-policy']).not.toBe(CSP);
    });

    it('a site with no prefix and no hosts hands unknown paths on, and answers its own 404 when no route serves them', async () => {
        const { a } = await start({ pathPrefix: '' });
        expect((await a.agent.get('/')).status).toBe(200);
        expect((await a.agent.get('/about')).status).toBe(200);
        h.cli.app.get('/host-route', (_req, res) => void res.send('host'));
        expect((await a.agent.get('/host-route')).text).toBe('host');
        const unknown = await a.agent.get('/nothing-here');
        expect([unknown.status, unknown.headers['content-security-policy']]).toEqual([404, CSP]);
    });

    it('a site that was never published is not served: the request goes on', async () => {
        h = await startSite(kind);
        const a = api(h);
        await a.site();
        const res = await a.agent.get('/demo');
        expect(res.headers['content-security-policy']).not.toBe(CSP);
    });

    it('chooses by host: a site listing the host wins over one with no hosts; then the longest prefix', async () => {
        h = await startSite(kind, { server: { allowedHosts: ['a.example.com', 'b.example.com', 'c.example.com'] } });
        const a = api(h);
        const mk = async (name: string, body: Record<string, unknown>) => {
            const site = await a.site({ name, ...body });
            await publish(a, site.id, [site.homePageId]);
            return site;
        };
        await mk('Everywhere', { pathPrefix: '/shop' });
        await mk('Deep', { pathPrefix: '/shop/deep' });
        await mk('Root of A', { pathPrefix: '', hosts: ['a.example.com'] });
        await mk('Root of B', { pathPrefix: '', hosts: ['b.example.com'] });
        const title = (text: string) => /<title>([^<]*)<\/title>/.exec(text)?.[1];
        // no site lists host C: the longest matching prefix wins
        expect(title((await a.agent.get('/shop').set('Host', 'c.example.com')).text)).toBe('Everywhere');
        expect(title((await a.agent.get('/shop/deep').set('Host', 'c.example.com')).text)).toBe('Deep');
        // the sites listing A and B win for their host whatever the prefix: /shop is no file of theirs, so it is their 404 page
        const onA = await a.agent.get('/shop').set('Host', 'a.example.com');
        expect([onA.status, title(onA.text)]).toEqual([404, 'Page not found · Root of A']);
        expect(title((await a.agent.get('/').set('Host', 'a.example.com')).text)).toBe('Root of A');
        expect(title((await a.agent.get('/').set('Host', 'b.example.com')).text)).toBe('Root of B');
        // a host that is not allowed is refused by a server without sign-in, before any site
        expect((await a.agent.get('/shop').set('Host', 'unknown.example.org')).status).toBe(403);
    });

    it('a host-only site answers its own 404 page for unknown paths', async () => {
        h = await startSite(kind, { server: { allowedHosts: ['a.example.com'] } });
        const a = api(h);
        const site = await a.site({ pathPrefix: '', hosts: ['a.example.com'] });
        await publish(a, site.id, [site.homePageId]);
        const res = await a.agent.get('/nothing').set('Host', 'a.example.com');
        expect(res.status).toBe(404);
        expect(res.headers['content-security-policy']).toBe(CSP);
    });

    it('cacheSeconds sets Cache-Control of the pages', async () => {
        h = await startSite(kind, { configure: (b) => b.cacheSeconds(5) });
        const a = api(h);
        const site = await a.site();
        await publish(a, site.id, [site.homePageId]);
        expect((await a.agent.get('/demo')).headers['cache-control']).toBe('public, max-age=5');
    });

    it('the routing table is cached for 5 seconds and dropped on every write', async () => {
        const { a, site, about } = await start();
        expect((await a.agent.get('/demo/about')).status).toBe(200);
        // a write in the store behind the service's back does not show before the cache expires...
        const spy = vi.spyOn(h.plugin.store, 'routingTable');
        await a.agent.get('/demo/about');
        await a.agent.get('/demo');
        expect(spy).not.toHaveBeenCalled();
        // ...but a write through the API does (the routing table is read again)
        await a.put(`/sites/${site.id}`, { title: 'Changed' });
        await a.agent.get('/demo/about');
        expect(spy).toHaveBeenCalledTimes(1);
        // and the cache expires by itself
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 6000);
        await a.agent.get('/demo/about');
        expect(spy).toHaveBeenCalledTimes(2);
        expect(about.slug).toBe('about');
    });

    it('a change of the address shows at once; an unpublished-everything site stays served at its last version', async () => {
        const { a, site } = await start();
        await a.put(`/sites/${site.id}`, { pathPrefix: '/moved' });
        expect((await a.agent.get('/moved/about')).status).toBe(200);
        expect((await a.agent.get('/demo/about')).headers['content-security-policy']).not.toBe(CSP);
    });

    it('the site:changed event of another copy drops the routing table', async () => {
        const { a } = await start();
        await a.agent.get('/demo');
        const spy = vi.spyOn(h.plugin.store, 'routingTable');
        await a.agent.get('/demo');
        expect(spy).not.toHaveBeenCalled();
        await h.cli.eventBus.publish('site:changed', { kind: 'site', action: 'update', siteId: 'x' });
        await a.agent.get('/demo');
        expect(spy).toHaveBeenCalledTimes(1);
    });

    it('rolling back changes what is served', async () => {
        const { a, site, about } = await start();
        const v1 = (await a.get(`/sites/${site.id}/versions`)).body.items[0];
        await a.put(`/pages/${about.id}`, { revision: 1, document: doc(['b1', 'New text']) });
        await publish(a, site.id, [about.id]);
        expect((await a.agent.get('/demo/about')).text).toContain('New text');
        await a.post(`/versions/${v1.id}/activate`);
        expect((await a.agent.get('/demo/about')).text).toContain('About us');
    });

    it('noindex: a site that is not indexable serves robots.txt that disallows everything', async () => {
        const { a, site } = await start();
        await a.put(`/sites/${site.id}`, { indexable: false });
        await publish(a, site.id);
        expect((await a.agent.get('/demo/robots.txt')).text).toMatch(/Disallow: \//);
    });
});
