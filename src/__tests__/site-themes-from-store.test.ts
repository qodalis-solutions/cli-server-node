/**
 * Themes from the Plugin store (kind `site-theme`): the list, the install through the one store client, the integrity and size checks, the trust of the scripts and the updates,
 * against the fake store of the marketplace test helpers.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { QdSiteBuilder, type QdSitePluginResult } from '../../plugins/site/index';
import { FakeServerNet, cleanupServerHosts, startServer, type ServerHost } from './server-marketplace-test-helpers';
import { hasEngineThemes, themeFiles, withVersion, withVersionAndScript } from './site/theme-fixtures';
import { runCommand } from './command-test-helpers';
import { ADMIN, startSite, api as siteApi, publish, type Harness } from './site/site-test-helpers';

const d = hasEngineThemes ? describe : describe.skip;
const NAME = '@acme/site-theme-harbor';
let plain: Harness | undefined;
afterEach(async () => {
    cleanupServerHosts();
    await plain?.dispose();
    plain = undefined;
});

interface Env {
    h: ServerHost;
    site: QdSitePluginResult;
    net: FakeServerNet;
    audit: Array<Record<string, any>>;
    clock: { now: Date };
    get(path: string): request.Test;
    post(path: string, body?: object): request.Test;
}

async function start(net = new FakeServerNet()): Promise<Env> {
    let site!: QdSitePluginResult;
    const audit: Array<Record<string, any>> = [];
    const clock = { now: new Date() };
    const h = await startServer({
        net,
        configure: (cli) => {
            cli.builder.setFileStorageProvider(new InMemoryFileStorageProvider());
            site = new QdSiteBuilder().setClock(() => clock.now).setAudit(async (entry) => void audit.push(entry)).background(false).setConsoleDir(false).setBundledThemesDir(false).textRebuildSeconds(0).build();
            cli.mountPlugin(site);
        },
    });
    await site.ready;
    return { h, site, net, audit, clock, get: (path) => request(h.cli.app).get(`${ADMIN}${path}`), post: (path, body) => request(h.cli.app).post(`${ADMIN}${path}`).send(body ?? {}) };
}

const integrityOf = async (env: Env, id = 'harbor'): Promise<string> => (await env.get(`/themes/${id}`)).body.integrity;
const harbor = (version: string) => themeFiles('harbor', withVersion(version));

d('themes from the Plugin store', () => {
    it('lists the store\'s themes (paged, q), each marked installed and update; no store configured and an unreachable store are 503 store_unavailable', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', versions: [{ version: '3.1.1', files: harbor('3.1.1') }, { version: '3.2.0', files: harbor('3.2.0') }] });
        net.publishTheme('@acme/site-theme-other', { themeId: 'other', versions: [{ version: '1.0.0', files: harbor('1.0.0') }] });
        const env = await start(net);
        const list = await env.get('/themes/store?size=10');
        expect(list.status).toBe(200);
        expect(list.body).toMatchObject({ total: 2, page: 1, size: 10 });
        expect(list.body.items.map((i: any) => [i.name, i.installed, i.update])).toEqual([[NAME, null, false], ['@acme/site-theme-other', null, false]]);
        expect((await env.get('/themes/store?q=harbor')).body.items.map((i: any) => i.name)).toEqual([NAME]);
        // after installing 3.1.1 the newer 3.2.0 is an update
        expect((await env.post('/themes/store/install', { name: NAME, version: '3.1.1' })).status).toBe(201);
        const after = (await env.get('/themes/store')).body.items.find((i: any) => i.name === NAME);
        expect(after).toMatchObject({ installed: { version: '3.1.1' }, update: true });
        net.marketplaceDown = true;
        const down = await env.get('/themes/store');
        expect([down.status, down.body.code, down.body.reason]).toEqual([503, 'store_unavailable', 'unreachable']);
        plain = await startSite('memory');
        const none = await siteApi(plain).get('/themes/store');
        expect([none.status, none.body.code, none.body.reason]).toEqual([503, 'store_unavailable', 'not_configured']);
    });

    it('installs a store theme through the upload path: source store set by the server, the package recorded, audited; the replace rules apply', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }, { version: '3.2.0', files: harbor('3.2.0'), hasScripts: true }] });
        const env = await start(net);
        // the client cannot pick the source
        const res = await env.post('/themes/store/install', { name: NAME, version: '3.1.1', source: 'bundled', trust: { trusted: true } });
        expect([res.status, res.body.error]).toEqual([201, undefined]);
        expect(res.body).toMatchObject({ id: 'harbor', version: '3.1.1', source: 'store', package: NAME, builtin: false, trusted: true, store: { name: NAME, verified: true, trusted: true } });
        const installed = env.audit.find((e) => e.event === 'site.theme.install');
        expect(JSON.stringify(installed)).toContain(NAME);
        // again: 409 without replace; the same version with replace is a no-op; a newer one replaces
        expect((await env.post('/themes/store/install', { name: NAME, version: '3.1.1' })).body.code).toBe('theme_exists');
        expect((await env.post('/themes/store/install', { name: NAME, version: '3.1.1', replace: true })).body.unchanged).toBe(true);
        const newer = await env.post('/themes/store/install', { name: NAME, replace: true });
        expect([newer.status, newer.body.version]).toEqual([200, '3.2.0']);
        // an older one needs downgrade
        expect((await env.post('/themes/store/install', { name: NAME, version: '3.1.1', replace: true })).body.code).toBe('theme_newer');
        expect((await env.post('/themes/store/install', { name: NAME, version: '3.1.1', replace: true, downgrade: true })).status).toBe(200);
        // bad input
        expect((await env.post('/themes/store/install', { name: 'Not A Name' })).status).toBe(400);
        expect((await env.post('/themes/store/install', { name: NAME, version: '9.9.9' })).body.code).toBe('theme_not_found');
        expect((await env.post('/themes/store/install', { name: '@acme/nope' })).status).toBe(404);
        net.publishTheme('@acme/future', { themeId: 'harbor', incompatible: 'needs siteThemeApi 2', versions: [{ version: '1.0.0', files: harbor('1.0.0') }] });
        const future = await env.post('/themes/store/install', { name: '@acme/future' });
        expect([future.status, future.body.code]).toEqual([409, 'theme_incompatible']);
    });

    it('refuses a wrong integrity, other bytes than described, an oversized tarball, an address the store may not send, a path that leaves the folder, another top folder and a package that is not a theme', async () => {
        const net = new FakeServerNet();
        const files = harbor('3.1.1');
        net.publishTheme('@acme/bad-integrity', { themeId: 'harbor', versions: [{ version: '3.1.1', files, storeIntegrity: `sha512-${'A'.repeat(86)}==` }] });
        net.publishTheme('@acme/tampered', { themeId: 'harbor', versions: [{ version: '3.1.1', files, tampered: true }] });
        net.publishTheme('@acme/huge', { themeId: 'harbor', versions: [{ version: '3.1.1', files, served: Buffer.alloc(21 * 1024 * 1024) }] });
        net.publishTheme('@acme/elsewhere', { themeId: 'harbor', versions: [{ version: '3.1.1', files, tarballUrl: 'https://evil.test/theme.tgz' }] });
        net.publishTheme('@acme/traversal', { themeId: 'harbor', versions: [{ version: '3.1.1', files: [...files, { path: '../evil.json', content: '{}' }] }] });
        net.publishTheme('@acme/not-a-theme', { themeId: 'x', versions: [{ version: '1.0.0', files: [{ path: 'package.json', content: JSON.stringify({ name: 'x', version: '1.0.0' }) }, { path: 'index.js', content: 'x' }] }] });
        net.publishTheme('@acme/no-kind', { themeId: 'harbor', versions: [{ version: '3.1.1', files: files.filter((f) => f.path !== 'package.json').concat([{ path: 'package.json', content: JSON.stringify({ name: 'x', version: '3.1.1' }) }]) }] });
        const env = await start(net);
        const codes: Record<string, string> = {};
        for (const name of ['@acme/bad-integrity', '@acme/tampered', '@acme/huge', '@acme/elsewhere', '@acme/traversal', '@acme/not-a-theme', '@acme/no-kind']) {
            const res = await env.post('/themes/store/install', { name });
            codes[name] = `${res.status} ${res.body.code}`;
        }
        expect(codes).toEqual({
            '@acme/bad-integrity': '502 integrity_mismatch',
            '@acme/tampered': '502 integrity_mismatch',
            '@acme/huge': '413 too_large',
            '@acme/elsewhere': '502 download_refused',
            '@acme/traversal': '400 invalid_package',
            '@acme/not-a-theme': '400 not_a_theme',
            '@acme/no-kind': '400 not_a_theme',
        });
        expect((await env.get('/themes')).body.total).toBe(0);
        // the tarball of the host that is not allowed was never asked for
        expect(net.calls.some((c) => c.startsWith('https://evil.test'))).toBe(false);
        // another top folder than `package/` is an invalid archive
        const { makeTarball, sha512 } = await import('./server-marketplace-test-helpers');
        const odd = makeTarball({ 'package/package.json': '{}', 'evil/theme.json': '{}' });
        net.themes.set('@acme/two-folders', { title: 'x', verified: true, themeId: 'x', versions: [{ version: '1.0.0', integrity: sha512(odd), tarball: 'https://registry.test/-/tarballs/odd', size: odd.length, hasScripts: false }] });
        net.npm.set('odd', { record: {}, tarball: odd, served: odd });
        const two = await env.post('/themes/store/install', { name: '@acme/two-folders' });
        expect([two.status, two.body.code]).toEqual([400, 'invalid_package']);
    });
});

d('trust of a store theme and its updates', () => {
    const csp = (res: request.Response) => String(res.headers['content-security-policy'] ?? '');
    async function withSite(env: Env, name: string) {
        expect((await env.post('/themes/store/install', { name })).status).toBe(201);
        const site = (await env.post('/sites', { name: 'Demo', pathPrefix: '/demo' })).body;
        expect((await env.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' })).status).toBe(200);
        expect((await env.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] })).status).toBe(201);
        return site;
    }

    it('a theme with scripts from an unverified publisher is installed untrusted (sandboxed); verified and reviewed is trusted; reviewed:false is not', async () => {
        const net = new FakeServerNet();
        net.publishTheme('@acme/unverified', { themeId: 'harbor', verified: false, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }] });
        const env = await start(net);
        const res = await env.post('/themes/store/install', { name: '@acme/unverified' });
        expect(res.body).toMatchObject({ source: 'store', trusted: false, hasScripts: true, store: { verified: false, trusted: false } });
        const site = (await env.post('/sites', { name: 'Demo', pathPrefix: '/demo' })).body;
        await env.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        await env.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] });
        expect(csp(await request(env.h.cli.app).get('/demo'))).toMatch(/sandbox allow-scripts/);

        const net2 = new FakeServerNet();
        net2.publishTheme('@acme/verified', { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }] });
        const ok = await start(net2);
        const site2 = await withSite(ok, '@acme/verified');
        void site2;
        expect(csp(await request(ok.h.cli.app).get('/demo'))).not.toMatch(/sandbox/);

        const net3 = new FakeServerNet();
        net3.publishTheme('@acme/unreviewed', { themeId: 'harbor', verified: true, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }] });
        const no = await start(net3);
        expect((await no.post('/themes/store/install', { name: '@acme/unreviewed' })).body).toMatchObject({ trusted: false, store: { verified: true, reviewed: false, trusted: false } });
    });

    it('an administrator marks an installed theme trusted (site:admin, audited): new builds run unsandboxed, the version built before stays sandboxed; a bundled theme cannot be changed', async () => {
        const net = new FakeServerNet();
        net.publishTheme('@acme/unverified', { themeId: 'harbor', verified: false, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }] });
        const env = await start(net);
        const site = await withSite(env, '@acme/unverified');
        const get = () => request(env.h.cli.app).get('/demo');
        expect(csp(await get())).toMatch(/sandbox allow-scripts/);
        const bad = await env.post('/themes/harbor/trust', { trusted: 'yes', version: '3.1.1', integrity: await integrityOf(env) });
        expect(bad.status).toBe(400);
        const trusted = await env.post('/themes/harbor/trust', { trusted: true, version: '3.1.1', integrity: await integrityOf(env) });
        expect([trusted.status, trusted.body.trusted]).toEqual([200, true]);
        // the version built before the decision keeps what it was built with
        expect(csp(await get())).toMatch(/sandbox allow-scripts/);
        expect((await env.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] })).status).toBe(201);
        expect(csp(await get())).not.toMatch(/sandbox/);
        // and taking it back is at once
        await env.post('/themes/harbor/trust', { trusted: false, version: '3.1.1', integrity: await integrityOf(env) });
        expect(csp(await get())).toMatch(/sandbox allow-scripts/);
        expect(env.audit.some((e) => e.event === 'site.theme.trust')).toBe(true);
    });

    it('lists an update for a store theme (never waiting for the store) and POST /themes/{id}/update installs it, keeping an administrator\'s trust', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }] });
        const env = await start(net);
        expect((await env.post('/themes/store/install', { name: NAME })).status).toBe(201);
        await env.post('/themes/harbor/trust', { trusted: true, version: '3.1.1', integrity: await integrityOf(env) });
        // nothing newer yet
        expect((await env.get('/themes')).body.items[0].update).toBeNull();
        const published = harbor('3.2.0');
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }, { version: '3.2.0', files: published, hasScripts: true }] });
        // the kept answer is old: the list does not wait; after the refresh it says so
        await env.get('/themes');
        await new Promise((r) => setTimeout(r, 20));
        const kept = (await env.get('/themes')).body.items[0].update;
        expect(kept === null || kept.version === '3.2.0').toBe(true);
        const done = await env.post('/themes/harbor/update');
        expect([done.status, done.body.updated, done.body.version, done.body.previousVersion]).toEqual([200, true, '3.2.0', '3.1.1']);
        expect(done.body.trusted).toBe(true);
        expect((await env.post('/themes/harbor/update')).body).toMatchObject({ updated: false, version: '3.2.0' });
        // a theme that did not come from the store
        const upload = await env.post('/themes/store/install', { name: NAME, replace: true });
        expect(upload.status).toBe(200);
    });
});

d('trust is bound to the script bytes (review C1, H1, L5, M4)', () => {
    const evil = (version: string) => themeFiles('harbor', withVersionAndScript(version, 'new unreviewed code'));
    const sandboxed = async (env: Env) => {
        const site = (await env.post('/sites', { name: 'Demo', pathPrefix: '/demo' })).body;
        await env.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        await env.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] });
        return /sandbox allow-scripts/.test(String((await request(env.h.cli.app).get('/demo')).headers['content-security-policy'] ?? ''));
    };

    it('H1: an administrator\'s trust is for the scripts they saw: an update with other scripts (by a site:themes user) drops it and audits "scripts changed"; identical scripts keep it', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
        const env = await start(net);
        expect((await env.post('/themes/store/install', { name: NAME })).body.trusted).toBe(false);
        expect((await env.post('/themes/harbor/trust', { trusted: true, version: '1.0.0', integrity: await integrityOf(env) })).body.trusted).toBe(true);
        // 1.0.1: the same scripts (hashes) keeps the decision
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }, { version: '1.0.1', files: harbor('1.0.1'), hasScripts: true }] });
        expect((await env.post('/themes/harbor/update')).body).toMatchObject({ version: '1.0.1', trusted: true });
        // 1.1.0: new JavaScript nobody reviewed
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }, { version: '1.0.1', files: harbor('1.0.1'), hasScripts: true }, { version: '1.1.0', files: evil('1.1.0'), hasScripts: true }] });
        const done = await env.post('/themes/harbor/update');
        expect(done.body).toMatchObject({ version: '1.1.0', trusted: false });
        expect(env.audit.some((e) => e.event === 'site.theme.trust' && /scripts changed/.test(String(e.details ?? e.description ?? JSON.stringify(e))))).toBe(true);
        expect((await sandboxed(env))).toBe(true);
    });

    it('L5: an administrator\'s "no" stays across an update and a later store review', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
        const env = await start(net);
        expect((await env.post('/themes/store/install', { name: NAME })).body.trusted).toBe(true);
        expect((await env.post('/themes/harbor/trust', { trusted: false, version: '1.0.0', integrity: await integrityOf(env) })).body.trusted).toBe(false);
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }, { version: '1.0.1', files: harbor('1.0.1'), hasScripts: true }] });
        expect((await env.post('/themes/harbor/update')).body).toMatchObject({ version: '1.0.1', trusted: false });
        // until the administrator changes it
        expect((await env.post('/themes/harbor/trust', { trusted: true, version: '1.0.1', integrity: await integrityOf(env) })).body.trusted).toBe(true);
    });

    it('the store\'s review counts only for the scripts it lists: none listed, other hashes (a tarball that reads differently), an extra or a missing script are all untrusted', async () => {
        const files = harbor('1.0.0');
        const real = themeFiles('harbor', withVersion('1.0.0')).filter((f) => f.path === 'js/harbor.js')[0];
        const hash = (b: string | Uint8Array) => require('crypto').createHash('sha256').update(Buffer.from(b)).digest('hex');
        const cases: Record<string, any> = {
            '@acme/no-list': 'omit',
            '@acme/other-hash': [{ path: 'js/harbor.js', sha256: hash('/* benign */') }],
            '@acme/extra': [{ path: 'js/harbor.js', sha256: hash(real.content) }, { path: 'js/more.js', sha256: hash('x') }],
            '@acme/missing': [],
        };
        const net = new FakeServerNet();
        for (const [name, scripts] of Object.entries(cases)) net.publishTheme(name, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files, hasScripts: true, scripts }] });
        net.publishTheme('@acme/exact', { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files, hasScripts: true }] });
        const env = await start(net);
        for (const name of Object.keys(cases)) {
            const res = await env.post('/themes/store/install', { name, replace: true });
            expect([name, res.body.trusted]).toEqual([name, false]);
        }
        expect((await env.post('/themes/store/install', { name: '@acme/exact', replace: true })).body.trusted).toBe(true);
    });

    it('M4: trust is for the version the administrator saw (409 theme_changed otherwise; version is required), also when an update lands at the same moment', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }, { version: '1.1.0', files: evil('1.1.0'), hasScripts: true }] });
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME, version: '1.0.0' });
        expect((await env.post('/themes/harbor/trust', { trusted: true })).status).toBe(400);
        expect((await env.post('/themes/harbor/trust', { trusted: true, version: '1.0.0' })).status).toBe(400);
        const wrong = await env.post('/themes/harbor/trust', { trusted: true, version: '0.9.0', integrity: await integrityOf(env) });
        expect([wrong.status, wrong.body.code]).toEqual([409, 'theme_changed']);
        const [t, u] = await Promise.all([env.post('/themes/harbor/trust', { trusted: true, version: '1.0.0', integrity: await integrityOf(env) }), env.post('/themes/store/install', { name: NAME, version: '1.1.0', replace: true })]);
        expect([200, 409]).toContain(t.status);
        expect(u.status).toBe(200);
        const now = (await env.get('/themes/harbor')).body;
        expect(now.version).toBe('1.1.0');
        // whichever came first, the new scripts are not trusted
        expect(now.trusted).toBe(false);
    });

    it('M4: the version is compared inside the lock: with an update queued before the trust call, the trust call sees the new version (409 theme_changed) and writes nothing', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }, { version: '1.1.0', files: evil('1.1.0'), hasScripts: true }] });
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME, version: '1.0.0' });
        const service = (env.site as any).service;
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        // the lock of the theme id is held; the update is queued first, then the trust call (which names 1.0.0, what the administrator saw)
        const held = service.locked('theme:harbor', () => gate);
        const update = env.post('/themes/store/install', { name: NAME, version: '1.1.0', replace: true }).then((r) => r);
        await new Promise((r) => setTimeout(r, 200));
        const trust = env.post('/themes/harbor/trust', { trusted: true, version: '1.0.0', integrity: await integrityOf(env) }).then((r) => r);
        await new Promise((r) => setTimeout(r, 200));
        release();
        await held;
        const [u, t] = await Promise.all([update, trust]);
        expect(u.status).toBe(200);
        expect([t.status, t.body.code]).toEqual([409, 'theme_changed']);
        const now = (await env.get('/themes/harbor')).body;
        expect([now.version, now.trusted]).toEqual(['1.1.0', false]);
    });

    it('M2-new: trust is for the bytes looked at, not the version label: a theme removed and uploaded again under the same version is not trusted by the old call', async () => {
        const { packTheme } = await import('./site/theme-fixtures');
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME, version: '1.0.0' });
        // the administrator opens the theme and reads it
        const seen = (await env.get('/themes/harbor')).body;
        expect(seen.integrity).toMatch(/^sha512-/);
        // meanwhile a user with site:themes removes it and uploads other bytes as the same version
        expect((await request(env.h.cli.app).delete(`${ADMIN}/themes/harbor`)).status).toBe(204);
        const again = await request(env.h.cli.app).post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor', withVersionAndScript('1.0.0', 'malicious')), 'harbor.zip');
        expect([again.status, again.body.version]).toEqual([201, '1.0.0']);
        const late = await env.post('/themes/harbor/trust', { trusted: true, version: seen.version, integrity: seen.integrity });
        expect([late.status, late.body.code]).toEqual([409, 'theme_changed']);
        expect((await env.get('/themes/harbor')).body.trusted).toBe(false);
        // looking again gives the new integrity, and then the call works
        const now = (await env.get('/themes/harbor')).body;
        expect((await env.post('/themes/harbor/trust', { trusted: true, version: now.version, integrity: now.integrity })).body.trusted).toBe(true);
    });

    it('M3: the store\'s word is not taken over a plain-http store (installed, sandboxed)', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
        net.storeBase = 'http://market.test';
        const env = await start(net);
        const res = await env.post('/themes/store/install', { name: NAME });
        expect([res.status, res.body.trusted]).toEqual([201, false]);
    });
});

d('trust the store gave is not a snapshot (review M2)', () => {
    const reviewedAt = (net: FakeServerNet, reviewed: boolean | undefined, versions = ['1.0.0']) =>
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, ...(reviewed === undefined ? {} : { reviewed }), versions: versions.map((version) => ({ version, files: harbor(version), hasScripts: true })) });

    const check = (env: Env) => (env.site as any).service.themeStore.checkTrust() as Promise<void>;

    it('the check withdraws trust (audited) on every answer but a positive one of the store: not reviewed, version unlisted, flagged, plugin taken down, other scripts, not offered; only an unreachable store keeps it', async () => {
        const cases: Record<string, (net: FakeServerNet) => void> = {
            unreviewed: (net) => reviewedAt(net, false),
            'version unlisted': (net) => net.setThemeStatus(NAME, 'unlisted', '1.0.0'),
            'version flagged': (net) => net.setThemeStatus(NAME, 'flagged', '1.0.0'),
            'plugin taken down': (net) => net.setThemeStatus(NAME, 'taken_down'),
            'other scripts': (net) => net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true, scripts: [{ path: 'js/harbor.js', sha256: 'a'.repeat(64) }] }] }),
            'not offered to this server': (net) => net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, incompatible: 'needs site theme API 2', versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] }),
        };
        for (const [what, change] of Object.entries(cases)) {
            const net = new FakeServerNet();
            reviewedAt(net, true);
            const env = await start(net);
            expect((await env.post('/themes/store/install', { name: NAME })).body.trusted).toBe(true);
            await check(env);
            expect([what, 'still trusted', (await env.get('/themes/harbor')).body.trusted]).toEqual([what, 'still trusted', true]);
            change(net);
            await check(env);
            expect([what, (await env.get('/themes/harbor')).body.trusted]).toEqual([what, false]);
            expect(env.audit.some((e) => e.event === 'site.theme.trust' && /withdrawn/.test(JSON.stringify(e)))).toBe(true);
            await cleanupServerHosts();
        }
        for (const outage of ['network', 'server error'] as const) {
            const net = new FakeServerNet();
            reviewedAt(net, true);
            const env = await start(net);
            await env.post('/themes/store/install', { name: NAME });
            net.resolveAnswer = () => (outage === 'network' ? 'network' : { status: 503, body: { error: 'down' } });
            await check(env);
            expect([outage, (await env.get('/themes/harbor')).body.trusted]).toEqual([outage, true]);
            await cleanupServerHosts();
        }
    });

    const days = (env: Env, n: number) => (env.clock.now = new Date(env.clock.now.getTime() + n * 86_400_000));
    const trustOf = async (env: Env) => (await env.get('/themes/harbor')).body;

    it('an answer of "I do not know" (404, an empty list, another package, an unknown shape) keeps the trust and notes since when; seven days of nothing else withdraw it; a definite answer or a hiccup of the network changes the count not at all', async () => {
        const net = new FakeServerNet();
        reviewedAt(net, true);
        const env = await start(net);
        expect((await env.post('/themes/store/install', { name: NAME })).body.trusted).toBe(true);
        const store = (env.site as any).service.themeStore;
        // the reviewer's scratch scenario: the store is emptied, then restored
        net.resolveAnswer = () => ({ status: 404, body: { error: 'not found' } });
        await store.checkTrust();
        const first = (await trustOf(env)).trust.unconfirmedSince;
        expect([(await trustOf(env)).trusted, typeof first]).toEqual([true, 'string']);
        days(env, 3);
        net.resolveAnswer = () => ({ status: 200, body: { matches: [] } });
        await store.checkTrust();
        expect([(await trustOf(env)).trusted, (await trustOf(env)).trust.unconfirmedSince]).toEqual([true, first]);
        // a network failure neither counts nor resets
        days(env, 3);
        net.resolveAnswer = () => 'network';
        await store.checkTrust();
        net.resolveAnswer = () => ({ status: 503, body: {} });
        await store.checkTrust();
        expect([(await trustOf(env)).trusted, (await trustOf(env)).trust.unconfirmedSince]).toEqual([true, first]);
        // the store is healthy again: confirmed, the note is gone, the trust never left
        net.resolveAnswer = undefined;
        await store.checkTrust();
        expect([(await trustOf(env)).trusted, (await trustOf(env)).trust.unconfirmedSince]).toEqual([true, undefined]);
        expect(env.audit.filter((e) => e.event === 'site.theme.trust').map((e) => String(e.details))).toEqual([expect.stringMatching(/cannot confirm it .*kept for 7 days/), expect.stringMatching(/confirmed it again/)]);
        // nothing but unknown answers for seven days: withdrawn
        net.resolveAnswer = () => ({ status: 200, body: { matches: [{ name: '@other/pkg', version: '1.0.0' }] } });
        await store.checkTrust();
        days(env, 6);
        await store.checkTrust();
        expect((await trustOf(env)).trusted).toBe(true);
        days(env, 1.01);
        await store.checkTrust();
        expect((await trustOf(env)).trusted).toBe(false);
        expect(env.audit.at(-1)).toMatchObject({ event: 'site.theme.trust' });
        expect(String(env.audit.at(-1)!.details)).toMatch(/could not confirm it for 7 days/);
    });

    it('trust the store withdrew comes back on a later positive answer for exactly the installed scripts; an administrator\'s no is never overridden; an administrator\'s yes is not touched', async () => {
        const net = new FakeServerNet();
        reviewedAt(net, true);
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        const store = (env.site as any).service.themeStore;
        reviewedAt(net, false);
        await store.checkTrust();
        expect((await trustOf(env)).trusted).toBe(false);
        // still unreviewed: nothing changes; reviewed again with other scripts: nothing; with the installed ones: given back (audited)
        await store.checkTrust();
        expect((await trustOf(env)).trusted).toBe(false);
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true, scripts: [{ path: 'js/harbor.js', sha256: 'b'.repeat(64) }] }] });
        await store.checkTrust();
        expect((await trustOf(env)).trusted).toBe(false);
        reviewedAt(net, true);
        await store.checkTrust();
        expect(await trustOf(env)).toMatchObject({ trusted: true, trust: { givenBy: 'store', storeReviewed: true } });
        expect(String(env.audit.at(-1)!.details)).toMatch(/given back/);
        // an administrator's no stays whatever the store says, an administrator's yes is left alone when the store turns negative
        const t = await trustOf(env);
        await env.post('/themes/harbor/trust', { trusted: false, version: t.version, integrity: t.integrity });
        await store.checkTrust();
        expect((await trustOf(env)).trusted).toBe(false);
        expect((await trustOf(env)).trust.givenBy).toBe('admin');
        const t2 = await trustOf(env);
        await env.post('/themes/harbor/trust', { trusted: true, version: t2.version, integrity: t2.integrity });
        reviewedAt(net, false);
        await store.checkTrust();
        expect(await trustOf(env)).toMatchObject({ trusted: true, trust: { givenBy: 'admin' } });
    });

    it('a check acts only on the record it looked at: an update that landed in between is not touched', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }, { version: '1.0.1', files: harbor('1.0.1'), hasScripts: true }] });
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME, version: '1.0.0' });
        const old = (await trustOf(env));
        await env.post('/themes/store/install', { name: NAME, version: '1.0.1', replace: true });
        expect((await trustOf(env)).trusted).toBe(true);
        // the withdrawal of what was checked (1.0.0) arrives now
        const themes = (env.site as any).service.themes;
        const wrote = await themes.changeStoreTrust('harbor', { version: old.version, integrity: old.integrity }, (t: any) => ({ trust: { ...t, trusted: false }, note: 'withdrawn: test' }), { name: 'system', can: () => true });
        expect(wrote).toBe(false);
        expect((await trustOf(env)).trusted).toBe(true);
    });

    it('the check runs on a timer, without anyone listing themes, and ends with stop()', async () => {
        const net = new FakeServerNet();
        reviewedAt(net, true);
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        const store = (env.site as any).service.themeStore;
        store.start(Promise.resolve(), 30);
        reviewedAt(net, false);
        for (let i = 0; i < 40 && (await env.get('/themes/harbor')).body.trusted; i++) await new Promise((r) => setTimeout(r, 50));
        expect((await env.get('/themes/harbor')).body.trusted).toBe(false);
        store.stop();
        // stopped: a later change of the store is not looked at (nothing to withdraw here, so ask for the calls)
        const before = net.calls.length;
        await new Promise((r) => setTimeout(r, 120));
        expect(net.calls.length).toBe(before);
    });

    it('re-installing the same version refreshes the trust from the store\'s answer of now', async () => {
        const net = new FakeServerNet();
        reviewedAt(net, true);
        const env = await start(net);
        expect((await env.post('/themes/store/install', { name: NAME })).body.trusted).toBe(true);
        reviewedAt(net, false);
        const again = await env.post('/themes/store/install', { name: NAME, replace: true });
        expect([again.status, again.body.unchanged, again.body.trusted]).toEqual([200, true, false]);
        expect((await env.get('/themes/harbor')).body.trusted).toBe(false);
    });
});

d('downloads follow at most three checked hops (review M3)', () => {
    const published = (net: FakeServerNet, name: string, tarballUrl: string) => net.publishTheme(name, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true, tarballUrl }] });
    const REG = 'https://registry.test/-/tarballs';

    it('a redirect to an allowed https host is followed; to another host, to http, to an IP literal, to an address with credentials, or more than three times is refused, and the upstream answer is never echoed', async () => {
        const net = new FakeServerNet();
        const real = `${REG}/${encodeURIComponent(`${NAME}@1.0.0`)}`;
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
        published(net, '@acme/hop', `${REG}/hop1`);
        net.redirects.set(`${REG}/hop1`, real);
        net.npm.set(`${NAME}@1.0.0`, net.npm.get(`${NAME}@1.0.0`)!);
        const bad: Record<string, string> = {
            '@acme/elsewhere': 'https://evil.test/x.tgz',
            '@acme/plain-http': 'http://registry.test/x.tgz',
            '@acme/ip': 'https://127.0.0.1/x.tgz',
            '@acme/ipv6': 'https://[::1]/x.tgz',
            '@acme/credentials': 'https://user:pw@registry.test/x.tgz',
        };
        for (const [name, to] of Object.entries(bad)) {
            published(net, name, `${REG}/start-${name.slice(6)}`);
            net.redirects.set(`${REG}/start-${name.slice(6)}`, to);
        }
        published(net, '@acme/loop', `${REG}/loop0`);
        for (let i = 0; i < 6; i++) net.redirects.set(`${REG}/loop${i}`, `${REG}/loop${i + 1}`);
        published(net, '@acme/ip-start', 'https://10.0.0.5/theme.tgz');
        const env = await start(net);
        const hop = await env.post('/themes/store/install', { name: '@acme/hop' });
        expect(hop.status).toBe(201);
        for (const name of [...Object.keys(bad), '@acme/loop', '@acme/ip-start']) {
            const res = await env.post('/themes/store/install', { name });
            expect([name, res.status, res.body.code]).toEqual([name, 502, 'download_refused']);
            expect(JSON.stringify(res.body)).not.toMatch(/302|<html/i);
        }
        expect(net.calls.some((c) => c.startsWith('https://evil.test') || c.includes('127.0.0.1') || c.includes('10.0.0.5'))).toBe(false);
    });
});

d('lows of the review (L1 to L4, L6)', () => {
    it('L1: an integrity that is not sha512 is a clear error', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', versions: [{ version: '1.0.0', files: harbor('1.0.0'), storeIntegrity: `sha256-${'A'.repeat(43)}=` }] });
        const res = await (await start(net)).post('/themes/store/install', { name: NAME });
        expect([res.status, res.body.code]).toEqual([502, 'integrity_unsupported']);
        expect(res.body.error ?? res.body.message).toMatch(/only sha512/);
    });

    it('L2: installs go one at a time and still all succeed; a tarball of far too many files is refused before it is copied', async () => {
        const net = new FakeServerNet();
        net.publishTheme('@acme/one', { themeId: 'harbor', versions: [{ version: '1.0.0', files: harbor('1.0.0') }] });
        net.publishTheme('@acme/two', { themeId: 'atlas', versions: [{ version: '1.0.0', files: themeFiles('atlas', withVersion('1.0.0')) }] });
        const many = harbor('1.0.0').concat(Array.from({ length: 5000 }, (_, i) => ({ path: `assets/f${i}.txt`, content: 'x' })));
        net.publishTheme('@acme/many', { themeId: 'harbor', versions: [{ version: '1.0.0', files: many }] });
        const env = await start(net);
        const [a, b] = await Promise.all([env.post('/themes/store/install', { name: '@acme/one' }), env.post('/themes/store/install', { name: '@acme/two' })]);
        expect([a.status, b.status]).toEqual([201, 201]);
        const big = await env.post('/themes/store/install', { name: '@acme/many', replace: true });
        expect([big.status, big.body.code]).toEqual([400, 'invalid_package']);
    });

    it('L3: a theme cannot take the id store, check or upload (check, upload and install)', async () => {
        const net = new FakeServerNet();
        net.publishTheme('@acme/sneaky', { themeId: 'store', versions: [{ version: '1.0.0', files: themeFiles('harbor', (f, m) => { m.id = 'store'; withVersion('1.0.0')(f, m); }) }] });
        const env = await start(net);
        const res = await env.post('/themes/store/install', { name: '@acme/sneaky' });
        expect([400, 409]).toContain(res.status);
        expect(JSON.stringify(res.body)).toMatch(/reserved_id/);
        expect((await env.get('/themes/store')).status).toBe(200);
        const { packTheme } = await import('./site/theme-fixtures');
        const check = await request(env.h.cli.app).post(`${ADMIN}/themes/check`).attach('file', packTheme('harbor', (_f, m) => { m.id = 'upload'; }), 'x.zip');
        expect(check.body.ok).toBe(false);
        expect(JSON.stringify(check.body.errors)).toMatch(/reserved_id/);
    });

    it('L4: the store list passes named fields only (adminNote, tarball and integrity do not reach the client; theme.scripts and scriptsReviewed do)', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
        const env = await start(net);
        const item = (await env.get('/themes/store')).body.items[0];
        expect(item).not.toHaveProperty('adminNote');
        expect(item).not.toHaveProperty('tarball');
        expect(item).not.toHaveProperty('integrity');
        expect(item).toMatchObject({ name: NAME, shortName: 'harbor', publisher: { verified: true }, theme: { id: 'harbor', hasScripts: true, validatedBy: 'engine', scriptsReviewed: true, scripts: [{ path: 'js/harbor.js' }] }, installed: null, update: false });
        // the colour dots of a card: schemes as the store sends them, checked
        expect(item.theme.schemes).toEqual([{ id: 'light', name: 'Light', primary: '#17456f', background: '#fbfaf6' }, { id: 'pine', name: 'Pine', primary: '#1f5a47', background: '#fbfbf6' }]);
    });

    it('L4: schemes that are not {id, name, primary, background} with hex colours are left out, and at most 40 pass', async () => {
        const bad = [{ id: 'ok', name: 'Ok', primary: '#fff', background: '#000000' }, { id: 'x', primary: 'red', background: '#000' }, { id: 5, primary: '#000', background: '#fff' }, 'str', null, { id: 'nm', primary: '#123456', background: '#abcdef' }, ...Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, name: `S${i}`, primary: '#000', background: '#fff' }))];
        const picked = (await import('../../plugins/site/theme-store')).pickStoreItem({ name: NAME, theme: { schemes: bad } } as any) as any;
        expect(picked.theme.schemes.slice(0, 2)).toEqual([{ id: 'ok', name: 'Ok', primary: '#fff', background: '#000000' }, { id: 'nm', name: 'nm', primary: '#123456', background: '#abcdef' }]);
        expect(picked.theme.schemes).toHaveLength(40);
    });

    it('L6: the page origin is the request host only when it is a host of the site; else the site\'s own address', async () => {
        const { requestOrigin } = await import('../../plugins/site/serve');
        const req = (host: string) => ({ protocol: 'https', get: () => host });
        const site = { hosts: ['shop.example.com'] };
        expect(requestOrigin(req('shop.example.com'), site)).toBe('https://shop.example.com');
        expect(requestOrigin(req('shop.example.com:8443'), site)).toBe('https://shop.example.com:8443');
        expect(requestOrigin(req('evil.example.net'), site)).toBe('https://shop.example.com');
        expect(requestOrigin(req('evil.example.net'), { hosts: ['shop.example.com'], baseUrl: 'https://www.shop.example.com/' })).toBe('https://www.shop.example.com');
        expect(requestOrigin(req('evil.example.net'), { hosts: [], baseUrl: 'https://own.example.org' })).toBe('https://own.example.org');
        // no hosts and no baseUrl: the server's own address, whatever plain host the request names
        expect(requestOrigin(req('server.local:8047'), { hosts: [] })).toBe('https://server.local:8047');
        expect(requestOrigin(req('a.com; script-src *'), site)).toBe('https://shop.example.com');
    });
});

d('willTrustScripts on the store list', () => {
    it('is what the install would do for the item: https and scriptsReviewed and listed scripts; false over http, unreviewed, or without scripts', async () => {
        for (const https of [true, false]) {
            const net = new FakeServerNet();
            if (!https) net.storeBase = 'http://market.test';
            net.publishTheme('@acme/reviewed', { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
            net.publishTheme('@acme/unreviewed', { themeId: 'harbor', verified: true, reviewed: false, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
            net.publishTheme('@acme/no-list', { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true, scripts: 'omit' }] });
            net.publishTheme('@acme/no-scripts', { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0').filter((f) => !f.path.startsWith('js/')), hasScripts: false }] });
            const env = await start(net);
            const items = (await env.get('/themes/store')).body.items as Array<{ name: string; willTrustScripts: boolean }>;
            const seen = Object.fromEntries(items.map((i) => [i.name, i.willTrustScripts]));
            expect([https, seen]).toEqual([https, { '@acme/reviewed': https, '@acme/unreviewed': false, '@acme/no-list': false, '@acme/no-scripts': false }]);
            // and the install does what the list said
            for (const name of ['@acme/reviewed', '@acme/unreviewed']) {
                const res = await env.post('/themes/store/install', { name, replace: true });
                expect([https, name, res.body.trusted]).toEqual([https, name, seen[name]]);
            }
            await cleanupServerHosts();
        }
    });
});

d('L2 and L3 of review 2', () => {
    it('L2: the same bytes installed as an upload do not receive store trust: install --store is refused (409 theme_exists), the record stays an upload', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
        const env = await start(net);
        expect((await env.post('/themes/store/install', { name: NAME })).body.trusted).toBe(true);
        const zip = (await request(env.h.cli.app).get(`${ADMIN}/themes/harbor/download`).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); })).body as Buffer;
        expect((await request(env.h.cli.app).delete(`${ADMIN}/themes/harbor`)).status).toBe(204);
        const up = await request(env.h.cli.app).post(`${ADMIN}/themes/upload`).attach('file', zip, 'harbor.zip');
        expect([up.status, up.body.source]).toEqual([201, 'upload']);
        const again = await env.post('/themes/store/install', { name: NAME, replace: true });
        expect([again.status, again.body.code]).toEqual([409, 'theme_exists']);
        const now = (await env.get('/themes/harbor')).body;
        expect([now.source, now.trusted]).toEqual(['upload', false]);
    });

    it('L3: the store\'s JSON is asked for with redirect "error" (never followed), the download with a manual redirect', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        const store = [...net.redirectModes].filter(([u]) => u.startsWith('https://market.test'));
        expect(store.length).toBeGreaterThan(0);
        expect(store.every(([, mode]) => mode === 'error')).toBe(true);
        const tarball = [...net.redirectModes].filter(([u]) => u.includes('/-/tarballs/'));
        expect(tarball.every(([, mode]) => mode === 'manual')).toBe(true);
    });
});

d('what the routes send of a store theme (the Console needs integrity and who gave trust)', () => {
    it('GET /themes and GET /themes/{id} carry integrity and trust.givenBy/by/at after the install and after an administrator\'s decision; a trust call without integrity is 400', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        const shapes = async () => {
            const list = (await env.get('/themes?page=1&size=50')).body.items.find((t: any) => t.id === 'harbor');
            const one = (await env.get('/themes/harbor')).body;
            return { list, one };
        };
        let { list, one } = await shapes();
        for (const item of [list, one]) {
            expect(item.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
            expect(item).toMatchObject({ trusted: false, source: 'store', package: NAME, trust: { verified: false, storeReviewed: false } });
            // an install that ends untrusted has made no decision: nobody vouched, nobody is named
            expect(Object.keys(item.trust)).not.toEqual(expect.arrayContaining(['givenBy']));
            expect(Object.keys(item.trust).filter((k) => ['givenBy', 'by', 'at'].includes(k))).toEqual([]);
        }
        expect(list.integrity).toBe(one.integrity);
        expect((await env.post('/themes/harbor/trust', { trusted: true, version: one.version })).status).toBe(400);
        expect((await env.post('/themes/harbor/trust', { trusted: true, version: one.version, integrity: one.integrity })).status).toBe(200);
        ({ list, one } = await shapes());
        for (const item of [list, one]) expect(item).toMatchObject({ trusted: true, integrity: one.integrity, trust: { givenBy: 'admin', at: expect.any(String) } });
    });
});

d('pictures of store themes are sent by this server', () => {
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
    const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 2)]);
    const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
    const AVIF = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif'), Buffer.alloc(20)]);
    const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const pic = (env: Env, query: string) => request(env.h.cli.app).get(`${ADMIN}/themes/store/pictures?${query}`).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    const q = (o: Record<string, string>) => new URLSearchParams({ name: NAME, ...o }).toString();

    it('the list sends the addresses of this route, never the store\'s own; the route sends the bytes with the headers of a picture; the CDN and the store host are allowed', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, {
            themeId: 'harbor', versions: [{ version: '1.0.0', files: harbor('1.0.0') }],
            cover: { url: 'https://cdn.jsdelivr.net/npm/@acme/site-theme-harbor@1.0.0/screenshots/cover.png', bytes: PNG },
            screenshots: [{ url: 'https://market.test/files/home.jpg', bytes: JPEG }, { url: 'https://cdn.jsdelivr.net/x/pricing.webp', bytes: WEBP }, { url: 'https://cdn.jsdelivr.net/x/photo.avif', bytes: AVIF }],
        });
        const env = await start(net);
        const item = (await env.get('/themes/store')).body.items[0];
        expect(item.theme.cover).toBe(`/api/v1/qd/site/themes/store/pictures?name=${encodeURIComponent(NAME)}&version=1.0.0&file=cover`);
        expect(item.theme.screenshots).toEqual(['home.jpg', 'pricing.webp', 'photo.avif'].map((f) => `/api/v1/qd/site/themes/store/pictures?name=${encodeURIComponent(NAME)}&version=1.0.0&file=${f}`));
        expect(JSON.stringify(item)).not.toMatch(/jsdelivr|market\.test\/files/);
        for (const [file, bytes, type] of [['cover', PNG, 'image/png'], ['home.jpg', JPEG, 'image/jpeg'], ['pricing.webp', WEBP, 'image/webp'], ['photo.avif', AVIF, 'image/avif']] as const) {
            const res = await pic(env, q({ version: '1.0.0', file }));
            expect([file, res.status, res.headers['content-type']]).toEqual([file, 200, type]);
            expect(Buffer.compare(res.body as Buffer, bytes)).toBe(0);
            expect(res.headers['cache-control']).toBe('private, max-age=3600');
            expect(res.headers['x-content-type-options']).toBe('nosniff');
            expect(res.headers['content-security-policy']).toMatch(/^sandbox; default-src 'none'/);
        }
        // the second request for a picture is served from the cache: the store is not asked again
        const calls = net.calls.length;
        expect((await pic(env, q({ version: '1.0.0', file: 'cover' }))).status).toBe(200);
        expect(net.calls.length).toBe(calls);
    });

    it('refuses: an address the store sent that is not an allowed host, a file that is not an image, one larger than 2 MB, an SVG, a picture the store does not list, a client\'s own address, bad input', async () => {
        const net = new FakeServerNet();
        const files = harbor('1.0.0');
        net.publishTheme('@acme/elsewhere', { themeId: 'harbor', versions: [{ version: '1.0.0', files }], cover: { url: 'https://evil.test/cover.png', bytes: PNG } });
        net.publishTheme('@acme/text', { themeId: 'harbor', versions: [{ version: '1.0.0', files }], cover: { url: 'https://market.test/files/cover.png', bytes: Buffer.from('<html>not a picture</html>') } });
        net.publishTheme('@acme/huge', { themeId: 'harbor', versions: [{ version: '1.0.0', files }], cover: { url: 'https://market.test/files/huge.png', bytes: Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]) } });
        net.publishTheme('@acme/svg', { themeId: 'harbor', versions: [{ version: '1.0.0', files }], cover: { url: 'https://market.test/files/cover.svg', bytes: SVG }, screenshots: [{ url: 'https://market.test/files/art.png', bytes: SVG }] });
        net.publishTheme('@acme/none', { themeId: 'harbor', versions: [{ version: '1.0.0', files }] });
        const env = await start(net);
        const code = async (name: string, extra: Record<string, string> = { file: 'cover' }) => {
            const res = await pic(env, new URLSearchParams({ name, ...extra }).toString());
            return [res.status, (JSON.parse(Buffer.from(res.body as Buffer).toString('utf8') || '{}') as { code?: string }).code];
        };
        expect(await code('@acme/elsewhere')).toEqual([502, 'download_refused']);
        expect(net.calls.some((c) => c.startsWith('https://evil.test'))).toBe(false);
        expect(await code('@acme/text')).toEqual([415, 'not_an_image']);
        expect(await code('@acme/huge')).toEqual([413, 'too_large']);
        expect(await code('@acme/svg')).toEqual([415, 'not_an_image']);
        expect(await code('@acme/svg', { file: 'art.png' })).toEqual([415, 'not_an_image']);
        expect(await code('@acme/none')).toEqual([404, 'picture_not_found']);
        expect(await code(NAME)).toEqual([404, 'theme_not_found']);
        // an address of the client's is not looked at; the file name must be one the store lists
        expect(await code('@acme/none', { file: 'https://evil.test/x.png' })).toEqual([400, 'invalid_file']);
        expect(await code('@acme/none', { file: '../x.png' })).toEqual([400, 'invalid_file']);
        expect(await code('@acme/none', { file: 'secret.png' })).toEqual([404, 'picture_not_found']);
        expect(await code('Not A Name')).toEqual([400, 'invalid_name']);
        expect(await code('@acme/none', { file: 'cover', version: '1' })).toEqual([400, 'invalid_version']);
    });

    it('needs site:read', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', versions: [{ version: '1.0.0', files: harbor('1.0.0') }], cover: { url: 'https://market.test/files/cover.png', bytes: PNG } });
        const env = await start(net);
        const caller = { name: 'nobody', can: () => false } as any;
        await expect((env.site as any).service.themeStore.picture({ name: NAME, file: 'cover' }, caller)).rejects.toMatchObject({ status: 403 });
    });
});

d('site themes store commands', () => {
    it('store, install --store, update and trust', async () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }] });
        const env = await start(net);
        const run = (line: string) => runCommand(env.h.cli, line, env.h.token);
        expect((await run('site themes store')).plain).toContain(NAME);
        expect((await run('site themes store nomatch')).plain).toMatch(/no themes/i);
        expect((await run('site themes install --store')).plain).toMatch(/usage: site themes install/);
        const done = await run(`site themes install ${NAME}@3.1.1 --store`);
        expect(done.plain).toMatch(/Theme "Harbor" 3.1.1 installed from the Plugin store; its scripts run in the sandbox/);
        expect((await run('site themes store')).plain).toMatch(/3\.1\.1/);
        expect((await run('site themes update harbor')).plain).toMatch(/up to date \(3\.1\.1\)/);
        net.publishTheme(NAME, { themeId: 'harbor', verified: false, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }, { version: '3.2.0', files: harbor('3.2.0'), hasScripts: true }] });
        expect((await run('site themes update harbor')).plain).toMatch(/updated from 3\.1\.1 to 3\.2\.0/);
        expect((await run('site themes trust harbor on')).plain).toMatch(/are trusted/);
        expect((await env.get('/themes/harbor')).body.trusted).toBe(true);
        expect((await run('site themes trust harbor maybe')).plain).toMatch(/on\|off/);
        expect((await run('site themes trust harbor off')).plain).toMatch(/no longer trusted/);
    });
});

d('origin of the page policy and the 404 page (findings of the Python port)', () => {
    it('a Host that is not a plain host never reaches the policy; the 404 page carries the page policy too; alt null is 400', async () => {
        const { requestOrigin } = await import('../../plugins/site/serve');
        const req = (host: string | undefined, protocol = 'https') => ({ protocol, get: () => host });
        expect(requestOrigin(req('example.com'))).toBe('https://example.com');
        expect(requestOrigin(req('127.0.0.1:8047', 'http'))).toBe('http://127.0.0.1:8047');
        expect(requestOrigin(req('[::1]:8047', 'http'))).toBe('http://[::1]:8047');
        for (const bad of ['a.com; script-src *', 'a.com script-src', 'a.com,b.com', "a.com'", 'a.com/x', '', undefined, 'a..com:99999x']) expect(requestOrigin(req(bad as string))).toBe('');
        expect(requestOrigin(req('x y'), { baseUrl: 'https://site.example/' })).toBe('https://site.example');
        expect(requestOrigin(req('x;y'), undefined, 'http://localhost')).toBe('http://localhost');

        const net = new FakeServerNet();
        net.publishTheme('@acme/unverified', { themeId: 'harbor', verified: false, versions: [{ version: '3.1.1', files: harbor('3.1.1'), hasScripts: true }] });
        const env = await start(net);
        expect((await env.post('/themes/store/install', { name: '@acme/unverified' })).status).toBe(201);
        const site = (await env.post('/sites', { name: 'Demo', pathPrefix: '/demo' })).body;
        await env.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        await env.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] });
        const hostile = await request(env.h.cli.app).get('/demo').set('Host', 'a.com; script-src *');
        const policy = String(hostile.headers['content-security-policy'] ?? '');
        // the server's own host filter (allowedHosts) answers 403 first; when a deployment lets the host through, the policy still must not carry it
        if (hostile.status === 200) {
            expect(policy).not.toContain('script-src *');
            expect(policy).not.toContain('a.com');
        }
        const missing = await request(env.h.cli.app).get('/demo/nope');
        expect(missing.status).toBe(404);
        expect(missing.text).toMatch(/<script/);
        expect(String(missing.headers['content-security-policy'])).toMatch(/sandbox allow-scripts/);
    });
});

void publish;

describe('proxy and equality of script lists', () => {
    it('envProxyConfigured: only NODE_USE_ENV_PROXY with an https proxy', async () => {
        const { envProxyConfigured } = await import('../../plugins/admin/services/server-plugin-marketplace');
        expect(envProxyConfigured({})).toBe(false);
        expect(envProxyConfigured({ HTTPS_PROXY: 'http://p:3128' })).toBe(false);
        expect(envProxyConfigured({ NODE_USE_ENV_PROXY: '1' })).toBe(false);
        expect(envProxyConfigured({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://p:3128' })).toBe(true);
        expect(envProxyConfigured({ NODE_USE_ENV_PROXY: 'true', https_proxy: 'http://p:3128' })).toBe(true);
        // the flag on the command line or in NODE_OPTIONS
        expect(envProxyConfigured({ HTTPS_PROXY: 'http://p:3128' }, ['--use-env-proxy'])).toBe(true);
        expect(envProxyConfigured({ HTTPS_PROXY: 'http://p:3128', NODE_OPTIONS: '--max-old-space-size=512 --use-env-proxy' })).toBe(true);
        expect(envProxyConfigured({ NODE_OPTIONS: '--use-env-proxy' })).toBe(false);
        expect(envProxyConfigured({ HTTPS_PROXY: 'http://p:3128', NODE_OPTIONS: '--max-old-space-size=512' }, ['--inspect'])).toBe(false);
    });

    it('sameScripts is equal as sets in both directions: a repeated entry on either side is not the other list', async () => {
        const { sameScripts } = await import('../../plugins/site/themes');
        const x = { path: 'js/a.js', sha256: 'a'.repeat(64) };
        const y = { path: 'js/b.js', sha256: 'b'.repeat(64) };
        expect(sameScripts([x, y], [y, x])).toBe(true);
        expect(sameScripts([x, y], [x, x])).toBe(false);
        expect(sameScripts([x, x], [x, y])).toBe(false);
        expect(sameScripts([x, x], [x, x])).toBe(false);
        expect(sameScripts([x], [x, y])).toBe(false);
        expect(sameScripts(undefined, [x])).toBe(false);
        expect(sameScripts([x], undefined)).toBe(false);
    });
});

describe('private addresses a download must not go to', () => {
    it('isPrivateAddress', async () => {
        const { isPrivateAddress } = await import('../../plugins/admin/services/server-plugin-marketplace');
        for (const a of ['64:ff9b::7f00:1', '64:ff9b::a00:1', '64:ff9b:1::1', '::7f00:1', '::10.0.0.1', '2002:7f00:1::1', '2002:a00:1::', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '::ffff:7f00:1', '::ffff:a00:1', '198.18.0.1', '198.19.255.255', '192.0.2.1', '203.0.113.5', 'fec0::1', 'fe80::1%en0', '2001:db8::1', 'zzz']) expect([a, isPrivateAddress(a)]).toEqual([a, true]);
        for (const a of ['64:ff9b::808:808', '2002:808:808::1', '::ffff:808:808', '198.20.0.1', '2606:4700::1']) expect([a, isPrivateAddress(a)]).toEqual([a, false]);
        for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) expect([a, isPrivateAddress(a)]).toEqual([a, true]);
        for (const a of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) expect([a, isPrivateAddress(a)]).toEqual([a, false]);
    });
});

d('review 4: trust record fields, installed lookup, exact pictures, first grant', () => {
    const publish = (net: FakeServerNet, reviewed: boolean, name = NAME, themeId = 'harbor') =>
        net.publishTheme(name, { themeId, verified: true, reviewed, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
    const theme = async (env: Env) => (await env.get('/themes/harbor')).body;

    it('an administrator\'s decision is a fresh record: no unconfirmedSince or withdrawnAt of the store stays, its facts do', async () => {
        const net = new FakeServerNet();
        publish(net, true);
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        net.resolveAnswer = () => ({ status: 404, body: { error: 'not found' } });
        await (env.site as any).service.themeStore.checkTrust();
        expect(typeof (await theme(env)).trust.unconfirmedSince).toBe('string');
        const t = await theme(env);
        expect((await env.post('/themes/harbor/trust', { trusted: true, version: t.version, integrity: t.integrity })).status).toBe(200);
        expect((await theme(env)).trust).toMatchObject({ givenBy: 'admin', verified: true, storeReviewed: true });
        expect(Object.keys((await theme(env)).trust)).not.toEqual(expect.arrayContaining(['unconfirmedSince']));
        expect(Object.keys((await theme(env)).trust)).not.toEqual(expect.arrayContaining(['withdrawnAt']));
        expect(Object.keys((await theme(env)).trust)).not.toContain('reviewed');
    });

    it('the list marks a theme installed under another package name by the theme id the item shows (theme.id, shortName)', async () => {
        const net = new FakeServerNet();
        publish(net, true);
        publish(net, true, '@acme/site-theme-harbor-next');
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        const items = (await env.get('/themes/store')).body.items as any[];
        expect(items.find((i) => i.name === NAME).installed).toMatchObject({ id: 'harbor' });
        expect(items.find((i) => i.name === '@acme/site-theme-harbor-next').installed).toMatchObject({ id: 'harbor' });
    });

    it('a picture is answered only for the exact version asked: an unknown version is picture_not_found, not the newest version\'s picture', async () => {
        const net = new FakeServerNet();
        const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
        net.publishTheme(NAME, { themeId: 'harbor', versions: [{ version: '1.0.0', files: harbor('1.0.0') }], cover: { url: 'https://market.test/files/cover.png', bytes: PNG } });
        const env = await start(net);
        const get = (version: string) => request(env.h.cli.app).get(`${ADMIN}/themes/store/pictures?${new URLSearchParams({ name: NAME, version, file: 'cover' })}`);
        expect((await get('1.0.0')).status).toBe(200);
        // a store that answers the newest listed item for a version it does not have (the resolve contract allows it): the item is not the one asked for
        const entry = net.themes.get(NAME)!;
        const newest = (net as any).themeItem(NAME, entry, entry.versions[0], '1.0.0');
        net.resolveAnswer = (u) => (u.searchParams.get('version') === '9.9.9' ? { status: 200, body: { matches: [newest] } } : undefined);
        const other = await get('9.9.9');
        expect([other.status, other.body.code]).toEqual([404, 'picture_not_found']);
    });

    it('over a plain-http store the record says what the store said as storeReviewed, and trusted false is the server\'s decision', async () => {
        const net = new FakeServerNet();
        publish(net, true);
        net.storeBase = 'http://market.test';
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        const t = await theme(env);
        expect(t).toMatchObject({ trusted: false, trust: { storeReviewed: true } });
        expect(Object.keys(t.trust)).not.toContain('givenBy');
        expect(Object.keys(t.trust)).not.toContain('reviewed');
    });

    it('a first grant (installed untrusted, the store reviews later) is "granted"; only a trust the store withdrew is "given back"', async () => {
        const net = new FakeServerNet();
        publish(net, false);
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        expect((await theme(env)).trusted).toBe(false);
        publish(net, true);
        const store = (env.site as any).service.themeStore;
        await store.checkTrust();
        expect((await theme(env)).trusted).toBe(true);
        expect(String(env.audit.at(-1)!.details)).toMatch(/granted/);
        expect(String(env.audit.at(-1)!.details)).not.toMatch(/given back/);
        publish(net, false);
        await store.checkTrust();
        expect((await theme(env)).trust.withdrawnAt).toEqual(expect.any(String));
        publish(net, true);
        await store.checkTrust();
        expect(String(env.audit.at(-1)!.details)).toMatch(/given back/);
        expect(Object.keys((await theme(env)).trust)).not.toContain('withdrawnAt');
    });
});

d('the exact trust record the routes send, in every state', () => {
    const publish = (net: FakeServerNet, reviewed: boolean) =>
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }] });
    const trustOf = async (env: Env) => (await env.get('/themes/harbor')).body;
    const keys = (t: any) => Object.keys(t.trust).sort();

    it('untrusted install over http: no decision (no givenBy, by, at); trusted install over https: the store\'s; withdrawal; give-back; admin yes and no; nothing is sent as null', async () => {
        // http: reviewed item, but the server does not take the word
        const http = new FakeServerNet();
        publish(http, true);
        http.storeBase = 'http://market.test';
        const e1 = await start(http);
        await e1.post('/themes/store/install', { name: NAME });
        let t = await trustOf(e1);
        expect(t.trusted).toBe(false);
        expect(keys(t)).toEqual(['publisher', 'storeReviewed', 'verified']);
        expect(t.trust).toMatchObject({ verified: true, storeReviewed: true });

        // https: trusted by the store's review
        const net = new FakeServerNet();
        publish(net, true);
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        t = await trustOf(env);
        expect(t).toMatchObject({ trusted: true, trust: { givenBy: 'store', verified: true, storeReviewed: true, at: expect.any(String) } });
        expect(Object.keys(t.trust)).not.toContain('by');
        // the store withdraws
        publish(net, false);
        const store = (env.site as any).service.themeStore;
        await store.checkTrust();
        t = await trustOf(env);
        expect(t).toMatchObject({ trusted: false, trust: { givenBy: 'store', storeReviewed: false, withdrawnAt: expect.any(String), at: expect.any(String) } });
        expect(JSON.stringify(t.trust)).not.toContain('null');
        // given back
        publish(net, true);
        await store.checkTrust();
        t = await trustOf(env);
        expect(t).toMatchObject({ trusted: true, trust: { givenBy: 'store', storeReviewed: true } });
        expect(JSON.stringify(t.trust)).not.toContain('null');
        expect(Object.keys(t.trust)).not.toContain('withdrawnAt');
        // an administrator's yes (here over a theme the store no longer vouches for) and no
        publish(net, false);
        await store.checkTrust();
        t = await trustOf(env);
        await env.post('/themes/harbor/trust', { trusted: true, version: t.version, integrity: t.integrity });
        t = await trustOf(env);
        expect([t.trusted, t.trust.givenBy, typeof t.trust.at]).toEqual([true, 'admin', 'string']);
        expect(Object.keys(t.trust)).not.toContain('withdrawnAt');
        await env.post('/themes/harbor/trust', { trusted: false, version: t.version, integrity: t.integrity });
        t = await trustOf(env);
        expect([t.trusted, t.trust.givenBy]).toEqual([false, 'admin']);
        expect(JSON.stringify(t.trust)).not.toContain('null');
    });
    it('an update with the same scripts keeps the administrator\'s decision field by field and takes the store\'s facts fresh (the review flipped); no null is stored', async () => {
        const net = new FakeServerNet();
        publish(net, true);
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        let t = await trustOf(env);
        expect((await env.post('/themes/harbor/trust', { trusted: true, version: t.version, integrity: t.integrity })).status).toBe(200);
        t = await trustOf(env);
        const decided = t.trust;
        expect(decided).toMatchObject({ givenBy: 'admin', storeReviewed: true });
        expect(Object.keys(decided)).not.toContain('by'); // the harness has no account name: the field is left out, never null
        // the store now says its review is gone, and has a new version with the same scripts
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: false, versions: [{ version: '1.0.0', files: harbor('1.0.0'), hasScripts: true }, { version: '1.1.0', files: harbor('1.1.0'), hasScripts: true }] });
        expect((await env.post('/themes/harbor/update')).status).toBeLessThan(300);
        t = await trustOf(env);
        expect(t.version).toBe('1.1.0');
        expect(t).toMatchObject({ trusted: true, trust: { givenBy: 'admin', at: decided.at, storeReviewed: false, verified: true } });
        expect(JSON.stringify(t.trust)).not.toContain('null');
    });
});
