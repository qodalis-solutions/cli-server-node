/**
 * "A site and the Console on one address": a site with `isolateHost` answers its hosts only with the site (pages, files, redirects, its own public routes, the public routes of enabled
 * packs, its 404 page), before every other route and every WebSocket upgrade; the two fields `sharesConsoleAddress` and `scriptsShareConsole`; the lock-out refusal. The rule is in
 * "A site-only host" of plugins/site/CHOICES.md.
 */
import { afterEach, describe, expect, it } from 'vitest';
import http from 'http';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'net';
import request from 'supertest';
import type { BlockPack } from '@qodalis/site-engine';
import { STORES, api, startSite, publish, upload, type Harness, type StoreKind } from './site/site-test-helpers';

const SHOP = 'shop.example.com';
const OTHER = 'other.example.com';
const CONSOLE = 'console.example.com';

const harnesses: Harness[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
    while (servers.length) servers.pop()!.close();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const pack = (): BlockPack => ({
    id: 'shopx',
    name: 'Shopx',
    blocks: [{ type: 'shopx:grid', name: 'Grid', category: 'Shop', template: 'blocks/grid.html', fields: [{ name: 'title', label: 'Title', type: 'string' }] }],
    js: ['js/shopx.js'],
    files: [{ path: 'blocks/grid.html', content: '<section>{{title}}</section>' }, { path: 'js/shopx.js', content: 'window.__shopx = 1;' }],
    publicRoutes: ['/api/qd/shopx/public/'],
} as BlockPack);

async function start(kind: StoreKind) {
    const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
    harnesses.push(h);
    const a = api(h);
    // the server's own routes the gate must keep off an isolated host, and a route a pack declares
    h.cli.app.get('/api/qd/shopx/public/ping', (_req, res) => void res.json({ pong: true }));
    const site = await a.site({ name: 'Shop', pathPrefix: '', hosts: [SHOP] });
    const other = await a.site({ name: 'Other', pathPrefix: '', hosts: [OTHER] });
    const page = await a.page(site.id, { title: 'About', slug: 'about' });
    await publish(a, site.id, [site.homePageId, page.id]);
    await publish(a, other.id, [other.homePageId]);
    const on = (host: string) => ({ Host: host, Accept: 'text/html' });
    const get = (host: string, path: string, headers: Record<string, string> = {}) => request(h.cli.app).get(path).set({ ...on(host), ...headers });
    const isolate = (value: boolean, host = CONSOLE, id = site.id) => request(h.cli.app).put(`/api/v1/qd/site/sites/${id}`).set({ Host: host }).send({ isolateHost: value });
    return { h, a, site, other, page, get, isolate };
}

describe.each(STORES)('a site-only host (%s store)', (kind) => {
    it('turning it on needs a host (400 on isolateHost), is refused from one of the site\'s own hosts (409 would_lock_out), and so is adding the request\'s own host later', async () => {
        const { a, h, site, isolate } = await start(kind);
        const bare = await a.site({ name: 'Bare', pathPrefix: '/bare' });
        const noHost = await isolate(true, CONSOLE, bare.id);
        expect([noHost.status, noHost.body.field, noHost.body.code]).toEqual([400, 'isolateHost', 'hosts_required']);
        const lock = await isolate(true, SHOP);
        expect([lock.status, lock.body.code]).toEqual([409, 'would_lock_out']);
        // the same request with a different name for the same host (case, port, trailing dot) is the same host
        for (const host of [`${SHOP.toUpperCase()}`, `${SHOP}:8443`, `${SHOP}.`]) expect([host, (await isolate(true, host)).status]).toEqual([host, 409]);
        expect((await isolate(true, CONSOLE)).status).toBe(200);
        const shown = (await a.get(`/sites/${site.id}`)).body;
        expect(shown).toMatchObject({ isolateHost: true, sharesConsoleAddress: false });
        // a site that has it on cannot lose its last host, and cannot get the request's own host
        const lastHost = await request(h.cli.app).put(`/api/v1/qd/site/sites/${site.id}`).set({ Host: CONSOLE }).send({ hosts: [] });
        expect([lastHost.status, lastHost.body.field]).toEqual([400, 'isolateHost']);
        const own = await request(h.cli.app).put(`/api/v1/qd/site/sites/${site.id}`).set({ Host: CONSOLE }).send({ hosts: [SHOP, CONSOLE] });
        expect([own.status, own.body.code]).toEqual([409, 'would_lock_out']);
        // the way out: turning it off is never refused, from anywhere (a terminal has no request at all)
        // from the isolated host itself the API does not answer at all; from the Console's host it is never refused
        expect((await isolate(false, SHOP)).status).toBe(404);
        expect((await isolate(false, CONSOLE)).status).toBe(200);
        expect((await a.get(`/sites/${site.id}`)).body).toMatchObject({ isolateHost: false, sharesConsoleAddress: true });
    });

    it('an isolated host answers the site only: its pages, 404 page, files and redirects; everything the Console and the private API are is the site\'s 404', async () => {
        const { h, site, get, isolate } = await start(kind);
        // before: the host also serves the server
        expect((await get(SHOP, '/api/v1/qd/site/sites')).status).not.toBe(404);
        expect((await isolate(true)).status).toBe(200);
        for (const path of ['/', '/about']) expect([path, (await get(SHOP, path)).status]).toEqual([path, 200]);
        const missing = await get(SHOP, '/no-such-page');
        expect(missing.status).toBe(404);
        expect(missing.text).toContain('<html');
        // every route family that is not the site: the same 404 page as an unknown address
        for (const path of ['/qd/admin/', '/qd/admin/index.html', '/api/v1/qd/site/sites', '/api/v1/qd/version', '/api/qd/versions', '/api/v1/qd/commands', '/api/qd/mcp', '/ws/qd/events', '/ws/v1/qd/shell', '/qd/portal/', '/api/qd/fs/ls', '/api/qd/site/public/theme-scripts/x/y/z']) {
            const res = await get(SHOP, path);
            expect([path, res.status, res.text]).toEqual([path, 404, missing.text]);
        }
        for (const [method, path] of [['post', '/api/v1/qd/execute'], ['put', `/api/v1/qd/site/sites/${site.id}`], ['delete', `/api/v1/qd/site/sites/${site.id}`], ['post', '/api/v1/qd/users/sessions']] as const) {
            const res = await (request(h.cli.app) as any)[method](path).set({ Host: SHOP }).send({});
            expect([method, path, res.status]).toEqual([method, path, 404]);
        }
        // the same paths on another host are untouched (the Console's own host and a site that is not isolated)
        expect((await get(CONSOLE, '/api/v1/qd/version')).status).toBe(200);
        expect((await get(OTHER, '/api/v1/qd/version')).status).toBe(200);
    });

    it('the host is matched whatever its spelling, and a header that only names it cannot switch isolation off: case, port, trailing dot, X-Forwarded-Host', async () => {
        const { h, get, isolate } = await start(kind);
        expect((await isolate(true)).status).toBe(200);
        for (const host of [SHOP.toUpperCase(), `${SHOP}:8443`, `${SHOP}.`, `${SHOP.toUpperCase()}.:80`]) expect([host, (await get(host, '/api/v1/qd/version')).status]).toEqual([host, 404]);
        // a forwarded host that is the site's host isolates the request too; a spoofed other name does not make the real host's requests open
        expect((await get(CONSOLE, '/api/v1/qd/version', { 'X-Forwarded-Host': SHOP })).status).toBe(404);
        expect((await get(SHOP, '/api/v1/qd/version', { 'X-Forwarded-Host': CONSOLE })).status).toBe(404);
        // every value of the header counts, a list or a repeated header, whichever place the site's host has
        for (const value of [`${OTHER}.test, ${SHOP}`, `${SHOP}, ${CONSOLE}`, `${CONSOLE},${SHOP}:8080`]) expect([value, (await get(CONSOLE, '/api/v1/qd/version', { 'X-Forwarded-Host': value })).status]).toEqual([value, 404]);
        // a header sent twice (two lines): Node joins them, and the second one is the site's host
        const server = http.createServer(h.cli.app);
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const twice = (values: string[]) =>
            new Promise<number>((resolve) => {
                const req = http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: '/api/v1/qd/version', headers: { Host: CONSOLE, 'X-Forwarded-Host': values } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
                req.end();
            });
        expect(await twice(['first.example.com', SHOP])).toBe(404);
        expect(await twice(['first.example.com', 'second.example.com'])).toBe(200);
        expect((await get(CONSOLE, '/api/v1/qd/version', { 'X-Forwarded-Host': 'first.example.com, second.example.com' })).status).toBe(200);
    });

    it('its own public routes work and another site\'s do not: a form post, a file of its media; and the routes of enabled packs only', async () => {
        const { a, h, site, other, get, isolate } = await start(kind);
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text', required: true }] })).body;
        const otherForm = (await a.post(`/sites/${other.id}/forms`, { name: 'Elsewhere', fields: [{ name: 'who', label: 'Who', type: 'text', required: true }] })).body;
        expect((await isolate(true)).status).toBe(200);
        const post = (host: string, id: string) => request(h.cli.app).post(`/api/qd/site/public/forms/${id}`).set({ Host: host, Accept: 'application/json' }).type('form').send({ who: 'Ada' });
        expect((await post(SHOP, form.id)).status).toBe(201);
        // the form of another site is not found on this host, and this site's form is not found on the other site's isolated host
        expect((await post(SHOP, otherForm.id)).status).toBe(404);
        expect((await isolate(true, CONSOLE, other.id)).status).toBe(200);
        expect((await post(OTHER, form.id)).status).toBe(404);
        expect((await post(OTHER, otherForm.id)).status).toBe(201);
        // an action press of another site's id is refused on this host
        expect((await request(h.cli.app).post(`/api/qd/site/public/sites/${other.id}/actions/act-x`).set({ Host: SHOP }).type('form').send({})).status).toBe(404);
        // a route a pack declares answers while the pack is enabled, and not when it is off or unknown
        expect((await get(SHOP, '/api/qd/shopx/public/ping')).status).toBe(404);
        h.plugin.service.blocks.register(pack());
        expect((await get(SHOP, '/api/qd/shopx/public/ping')).body).toEqual({ pong: true });
        expect((await a.post('/block-packs/shopx/disable')).status).toBe(200);
        expect((await get(SHOP, '/api/qd/shopx/public/ping')).status).toBe(404);
        // the Console's own host still has the route
        expect((await get(CONSOLE, '/api/qd/shopx/public/ping')).status).toBe(200);
    });

    it('a WebSocket upgrade on an isolated host is refused with 404 before any socket manager looks at it; on another host it is not', async () => {
        const { h, isolate } = await start(kind);
        const server = http.createServer(h.cli.app);
        servers.push(server);
        h.cli.eventSocketManager.attach(server);
        h.cli.logSocketManager.attach(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const upgrade = (host: string, path: string): Promise<number> =>
            new Promise((resolve) => {
                const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { Host: host } });
                ws.on('open', () => (ws.close(), resolve(101)));
                ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
                ws.on('error', () => undefined);
            });
        expect(await upgrade(CONSOLE, '/ws/v1/qd/events')).toBe(101);
        expect((await isolate(true)).status).toBe(200);
        for (const path of ['/ws/v1/qd/events', '/ws/qd/events', '/ws/v1/qd/shell', '/ws/v1/qd/logs']) expect([path, await upgrade(SHOP, path)]).toEqual([path, 404]);
        expect(await upgrade(CONSOLE, '/ws/v1/qd/events')).toBe(101);
    });

    it('the command: `site sites set <site> isolate-host=on|off` turns it on and off (audited)', async () => {
        const { h, a, site } = await start(kind);
        const { runCommand } = await import('./command-test-helpers');
        expect(JSON.stringify(await runCommand(h.cli, `site sites set ${site.id} isolate-host=on`))).toMatch(/changed/);
        expect((await a.get(`/sites/${site.id}`)).body.isolateHost).toBe(true);
        expect(h.audit.some((e) => e.event === 'site.isolate-host')).toBe(true);
        expect(JSON.stringify(await runCommand(h.cli, `site sites set ${site.id} isolate-host=off`))).toMatch(/changed/);
        expect((await a.get(`/sites/${site.id}`)).body.isolateHost).toBe(false);
    });

    it('a host with a trailing dot is the same host for the gate and for the page lookup: it serves the page and never the Console', async () => {
        const { get, isolate } = await start(kind);
        expect((await isolate(true)).status).toBe(200);
        for (const host of [`${SHOP}.`, `${SHOP.toUpperCase()}.`, `${SHOP}.:8080`]) {
            expect([host, (await get(host, '/')).status, (await get(host, '/about')).status]).toEqual([host, 200, 200]);
            expect([host, (await get(host, '/api/v1/qd/version')).status]).toEqual([host, 404]);
        }
    });

    it('a site that is isolated but has no live version still keeps the Console off its host (its answer is a plain 404)', async () => {
        const { a, get, isolate } = await start(kind);
        const draft = await a.site({ name: 'Draft', pathPrefix: '', hosts: ['draft.example.com'] });
        expect((await isolate(true, CONSOLE, draft.id)).status).toBe(200);
        for (const path of ['/', '/api/v1/qd/version', '/qd/admin/']) expect([path, (await get('draft.example.com', path)).status]).toEqual([path, 404]);
        expect((await get(CONSOLE, '/api/v1/qd/version')).status).toBe(200);
    });

    it('a pack route is allowed exactly, or as a prefix when it ends in a slash', async () => {
        const { h, get, isolate } = await start(kind);
        h.cli.app.get('/api/qd/shopx/public/exact', (_req, res) => void res.json({ exact: true }));
        h.cli.app.get('/api/qd/shopx/public/exact/more', (_req, res) => void res.json({ more: true }));
        h.plugin.service.blocks.register({ ...pack(), publicRoutes: ['/api/qd/shopx/public/ping', '/api/qd/shopx/public/exact'] } as BlockPack);
        expect((await isolate(true)).status).toBe(200);
        expect((await get(SHOP, '/api/qd/shopx/public/ping')).status).toBe(200);
        expect((await get(SHOP, '/api/qd/shopx/public/exact')).status).toBe(200);
        expect((await get(SHOP, '/api/qd/shopx/public/exact/more')).status).toBe(404);
        // the same pack with a prefix route (ending in a slash) allows what is below it
        h.plugin.service.blocks.register({ ...pack(), publicRoutes: ['/api/qd/shopx/public/'] } as BlockPack);
        expect((await get(SHOP, '/api/qd/shopx/public/exact/more')).status).toBe(200);
    });
});

describe.each(STORES)('an isolated host never serves another site (%s store)', (kind) => {
    it('a site without hosts (it matches every host) does not answer on a site-only host: the isolated site\'s own 404 does', async () => {
        const { a, get, isolate } = await start(kind);
        const prefixed = await a.site({ name: 'Prefixed', pathPrefix: '/shop', hosts: ['pre.example.com'] });
        const hostless = await a.site({ name: 'Hostless', pathPrefix: '/hl' });
        const secret = await a.page(hostless.id, { title: 'Secret', slug: 'secret' });
        await publish(a, prefixed.id, [prefixed.homePageId]);
        await publish(a, hostless.id, [hostless.homePageId, secret.id]);
        // before: the host-less site answers on the shared address
        expect((await get('pre.example.com', '/hl/secret')).text).toContain('Secret');
        expect((await isolate(true, CONSOLE, prefixed.id)).status).toBe(200);
        const res = await get('pre.example.com', '/hl/secret');
        expect(res.status).toBe(404);
        expect(res.text).not.toContain('Secret');
        expect((await get('pre.example.com', '/hl')).status).toBe(404);
    });

    it('HEAD of the site\'s own media answers like GET (headers, no body), as the media route does', async () => {
        const { a, h, site, isolate } = await start(kind);
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
        const media = (await upload(a, site.id, png, 'pic.png', { alt: 'A' })).body;
        expect((await isolate(true)).status).toBe(200);
        const url = `/api/qd/site/public/media/${media.id}/pic.png`;
        const get = await request(h.cli.app).get(url).set({ Host: SHOP });
        const head = await request(h.cli.app).head(url).set({ Host: SHOP });
        expect([get.status, head.status]).toEqual([200, 200]);
        expect(head.headers['content-length']).toBe(get.headers['content-length']);
        expect(head.text ?? '').toBe('');
    });

    it('the lock-out refusal sees every name of the request: a forwarded host that is the site\'s own host cannot be added by the one who sits on it', async () => {
        const { a, h, site } = await start(kind);
        const bare = await a.site({ name: 'Bare', pathPrefix: '/bare', hosts: ['bare.example.com'] });
        // the request's Host is the Console's, but the proxy forwarded the host the site would take over
        const turnOn = request(h.cli.app).put(`/api/v1/qd/site/sites/${bare.id}`).set({ Host: CONSOLE, 'X-Forwarded-Host': 'bare.example.com' }).send({ isolateHost: true });
        const res = await turnOn;
        expect([res.status, res.body.code]).toEqual([409, 'would_lock_out']);
        expect((await request(h.cli.app).put(`/api/v1/qd/site/sites/${bare.id}`).set({ Host: CONSOLE }).send({ isolateHost: true })).status).toBe(200);
        expect(site.id).toBeTruthy();
    });
});

describe.each(STORES)('the cache headers of the site-only gate (%s store)', (kind) => {
    it('a refusal of the gate is no-store and every isolated answer varies on Host and X-Forwarded-Host; the site\'s ordinary 404 on its own host keeps its caching', async () => {
        const { get, isolate } = await start(kind);
        expect((await isolate(true)).status).toBe(200);
        // the Console's address with a forged forwarded host: a refusal that no shared cache may keep
        const forged = await get(CONSOLE, '/api/v1/qd/version', { 'X-Forwarded-Host': SHOP });
        expect(forged.status).toBe(404);
        expect(forged.headers['cache-control']).toBe('no-store');
        expect(String(forged.headers.vary)).toMatch(/Host/i);
        expect(String(forged.headers.vary)).toMatch(/X-Forwarded-Host/i);
        // a POST refusal and a private route on the site's own host
        expect((await get(SHOP, '/api/v1/qd/site/sites')).headers['cache-control']).toBe('no-store');
        // the site's ordinary 404 (a page that does not exist) keeps its caching
        const missing = await get(SHOP, '/no-such-page');
        expect(missing.status).toBe(404);
        expect(missing.headers['cache-control']).toMatch(/^public, max-age=/);
        expect(String(missing.headers.vary)).toMatch(/X-Forwarded-Host/i);
    });
});

describe.each(STORES)('sharesConsoleAddress and scriptsShareConsole (%s store)', (kind) => {
    const script = { id: 'hello', name: 'Hello', enabled: true, kind: 'code', code: 'window.__hello = 1;', placement: 'bodyEnd', pages: 'all', consent: 'none' };

    it('sharesConsoleAddress is the host fact: no hosts, or isolateHost off; scriptsShareConsole needs a script that runs without the sandbox on top', async () => {
        const { a, site, isolate } = await start(kind);
        const field = async (id: string) => (await a.get(`/sites/${id}`)).body as { sharesConsoleAddress: boolean; scriptsShareConsole: boolean };
        const list = async (id: string) => ((await a.get('/sites')).body.items as any[]).find((s) => s.id === id);
        // no script: shares the address, nothing runs on it
        expect(await field(site.id)).toMatchObject({ sharesConsoleAddress: true, scriptsShareConsole: false });
        // a site without hosts shares it too
        const bare = await a.site({ name: 'Bare', pathPrefix: '/bare' });
        expect(await field(bare.id)).toMatchObject({ sharesConsoleAddress: true, scriptsShareConsole: false });
        // an owner script that is not live yet changes nothing; once published it runs on the shared address
        expect((await a.put(`/sites/${site.id}`, { scripts: [script] })).status).toBe(200);
        expect(await field(site.id)).toMatchObject({ sharesConsoleAddress: true, scriptsShareConsole: false });
        await publish(a, site.id, [site.homePageId]);
        expect(await field(site.id)).toMatchObject({ sharesConsoleAddress: true, scriptsShareConsole: true });
        expect(await list(site.id)).toMatchObject({ sharesConsoleAddress: true, scriptsShareConsole: true, isolateHost: false });
        // isolated: it no longer shares, whatever runs
        expect((await isolate(true)).status).toBe(200);
        expect(await field(site.id)).toMatchObject({ sharesConsoleAddress: false, scriptsShareConsole: false });
        expect(await list(site.id)).toMatchObject({ sharesConsoleAddress: false, scriptsShareConsole: false, isolateHost: true });
        expect((await isolate(false)).status).toBe(200);
        expect(await field(site.id)).toMatchObject({ sharesConsoleAddress: true, scriptsShareConsole: true });
    });

    it('a pack script runs unsandboxed on the shared address; the two files of the engine alone do not count', async () => {
        const { a, h, site, page } = await start(kind);
        h.plugin.service.blocks.register(pack());
        const doc = { version: 1, blocks: [{ id: 'g1', type: 'shopx:grid', settings: { title: 'Grid' } }] };
        await publish(a, site.id, [site.homePageId]);
        expect((await a.get(`/sites/${site.id}`)).body.scriptsShareConsole).toBe(false);
        expect((await a.put(`/pages/${page.id}`, { revision: (await a.get(`/pages/${page.id}`)).body.revision, document: doc })).status).toBe(200);
        await publish(a, site.id, [site.homePageId, page.id]);
        expect((await a.get(`/sites/${site.id}`)).body).toMatchObject({ sharesConsoleAddress: true, scriptsShareConsole: true });
    });
});

describe.each(STORES)('the site-only gate when the site database cannot be read (%s store)', (kind) => {
    it('the last good table stays in force, an unknown table passes (nothing is known), the Console and the health probes are never taken down, and the health list says so', async () => {
        const problems: Array<string | undefined> = [];
        const h = await startSite(kind, { server: { allowedHosts: ['*'] }, configure: (b) => void 0 });
        harnesses.push(h);
        (h.plugin.service.options as { isolationHealth?: (p: string | undefined) => void }).isolationHealth = (p) => void problems.push(p);
        const a = api(h);
        const site = await a.site({ name: 'Shop', pathPrefix: '', hosts: [SHOP] });
        await publish(a, site.id, [site.homePageId]);
        const get = (host: string, path: string) => request(h.cli.app).get(path).set({ Host: host, Accept: 'text/html' });
        expect((await request(h.cli.app).put(`/api/v1/qd/site/sites/${site.id}`).set({ Host: CONSOLE }).send({ isolateHost: true })).status).toBe(200);
        expect((await get(SHOP, '/api/v1/qd/version')).status).toBe(404);
        // the database goes away: the table is asked again once the cache has run out
        const store = h.plugin.store as { isolatedHosts: () => Promise<unknown> };
        const real = store.isolatedHosts.bind(store);
        store.isolatedHosts = async () => {
            throw new Error('connection lost');
        };
        h.plugin.service.invalidateRouting();
        // known isolated host: still isolated (fail closed); every other host and the probes: answered as ever
        expect((await get(SHOP, '/api/v1/qd/version')).status).toBe(404);
        expect((await get(CONSOLE, '/api/v1/qd/version')).status).toBe(200);
        expect((await get(CONSOLE, '/api/v1/qd/status/live')).status).toBeLessThan(500);
        expect(problems).toEqual([expect.stringContaining('cannot be read')]);
        // it comes back: reported once
        store.isolatedHosts = real;
        h.plugin.service.invalidateRouting();
        expect((await get(SHOP, '/api/v1/qd/version')).status).toBe(404);
        expect(problems).toEqual([expect.stringContaining('cannot be read'), undefined]);
    });

    it('with no table ever read nothing is known: requests pass as not isolated (and the failure is reported)', async () => {
        const problems: Array<string | undefined> = [];
        const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
        harnesses.push(h);
        (h.plugin.service.options as { isolationHealth?: (p: string | undefined) => void }).isolationHealth = (p) => void problems.push(p);
        (h.plugin.store as { isolatedHosts: () => Promise<unknown> }).isolatedHosts = async () => {
            throw new Error('down');
        };
        h.plugin.service.invalidateRouting();
        expect((await request(h.cli.app).get('/api/v1/qd/version').set({ Host: SHOP })).status).toBe(200);
        expect(problems).toHaveLength(1);
    });
});
