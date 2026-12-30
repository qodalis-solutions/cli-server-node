/**
 * A live site at the root answers its own 404 for every address no route serves (not /api, /ws, /qd); the server's page answers the rest;
 * maintenance answers sites with the server's 503 page.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { api, publish, startSite, type Harness } from './site/site-test-helpers';

const HTML = 'text/html';
describe('site: a root site and the server pages', () => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async (live = true) => {
        h = await startSite('memory');
        const a = api(h);
        const site = await a.site({ name: 'Plain', pathPrefix: '' });
        if (live) await publish(a, site.id, [site.homePageId]);
        return { a, site };
    };

    it('answers its own 404 page, for HTML and for other requests, and a route another plugin serves still wins', async () => {
        const { a } = await start();
        // mounted after the site handler, as a plugin installed later would be
        h.cli.app.get('/late', (_req, res) => void res.send('late route'));
        expect((await a.agent.get('/late')).text).toBe('late route');
        for (const accept of [HTML, undefined]) {
            const req = a.agent.get('/nothing/here');
            const res = accept ? await req.set('Accept', accept) : await req;
            expect(res.status).toBe(404);
            expect(res.headers['content-security-policy']).toContain("frame-src https://www.youtube-nocookie.com");
            expect(res.text).not.toContain('Cannot GET');
            expect(res.text).not.toContain('{{serverName}}');
        }
        expect((await a.agent.head('/nothing/here')).status).toBe(404);
    });

    it('/qd and /api and /ws are not the site\'s: the server page for a browser, the framework answer otherwise', async () => {
        const { a } = await start();
        const qd = await a.agent.get('/qd/nope').set('Accept', HTML);
        expect(qd.status).toBe(404);
        expect(qd.text).toContain('Page not found');
        expect(qd.headers['content-security-policy']).toContain("form-action 'none'");
        const apiRes = await a.agent.get('/api/nope').set('Accept', HTML);
        expect([apiRes.status, apiRes.body]).toEqual([404, { error: 'Not found', code: 'not_found' }]);
        expect((await a.agent.get('/ws/nope').set('Accept', HTML)).body).toEqual({ error: 'Not found', code: 'not_found' });
    });

    it('without a live site the server page answers', async () => {
        const { a } = await start(false);
        const res = await a.agent.get('/nothing').set('Accept', HTML);
        expect(res.status).toBe(404);
        expect(res.text).toContain('Page not found');
        expect(res.headers['content-security-policy']).toContain("form-action 'none'");
    });

    it('maintenance: the site answers the 503 page, /api still works', async () => {
        const { a, site } = await start();
        const pages = h.cli.builder.pluginServices.get<any>('server.errorPages');
        pages.maintenance = () => true;
        const home = await a.agent.get('/').set('Accept', HTML);
        expect([home.status, home.headers['retry-after']]).toEqual([503, '120']);
        expect(home.text).toContain('Maintenance');
        expect((await a.agent.get('/missing').set('Accept', HTML)).status).toBe(503);
        expect((await a.get(`/sites/${site.id}`)).status).toBe(200);
        pages.maintenance = () => false;
        expect((await a.agent.get('/').set('Accept', HTML)).status).toBe(200);
    });
});
