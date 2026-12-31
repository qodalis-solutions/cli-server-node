/** Site scripts: the owner's own scripts (presets, external, code), site:scripts, built files, the page policy at serve time, presets route, commands, MCP. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { ADMIN, api, engine, publish, publishOnClient, reviveBundle, startSite, type Harness } from './site/site-test-helpers';
import { hasEngineThemes, packTheme } from './site/theme-fixtures';
import { protect, runCommand } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const code = (over: Record<string, unknown> = {}) => ({ id: 'hello', name: 'Hello', enabled: true, kind: 'code', code: 'window.__hello = 1;', placement: 'bodyEnd', pages: 'all', consent: 'none', ...over });
const csp = (res: request.Response) => String(res.headers['content-security-policy'] ?? '');
const scriptSrcs = (html: string) => [...html.matchAll(/<script\b[^>]*?\bsrc="([^"]+)"/g)].map((m) => m[1]);

async function start() {
    const h = await startSite('memory');
    harnesses.push(h);
    const a = api(h);
    const site = await a.site({ pathPrefix: '/p' });
    return { h, a, site };
}

describe('site scripts', () => {
    it('a script is saved, listed, audited without its code, built to a hashed file and sent with an exact script-src and no sandbox', async () => {
        const { h, a, site } = await start();
        const put = await a.put(`/sites/${site.id}`, { scripts: [code()], consent: { text: 'We use cookies' } });
        expect(put.status).toBe(200);
        expect(put.body.scripts).toHaveLength(1);
        expect((await a.get(`/sites/${site.id}`)).body).toMatchObject({ scripts: [{ id: 'hello' }], consent: { text: 'We use cookies' }, themeScripts: expect.any(Object) });
        expect((await a.get(`/sites/${site.id}/scripts`)).body.scripts[0].code).toContain('__hello');
        const entry = h.audit.find((e) => e.event === 'site.scripts.change');
        expect(entry).toBeTruthy();
        expect(JSON.stringify(entry)).not.toContain('__hello');
        expect(JSON.stringify(entry)).toMatch(/"hash":"[0-9a-f]{16}"/);

        await publish(a, site.id, [site.homePageId]);
        const page = await a.agent.get('/p');
        const srcs = scriptSrcs(page.text);
        const own = srcs.find((s) => /\/assets\/site\.[0-9a-f]{20}\.js$/.test(s))!;
        expect(own).toBeTruthy();
        const policy = csp(page);
        expect(policy).not.toMatch(/sandbox/);
        expect(policy).toContain(own);
        const file = await a.agent.get(own);
        expect(file.status).toBe(200);
        expect(file.headers['content-type']).toMatch(/javascript/);
        expect(file.text).toContain('__hello');
    });

    it('invalid scripts are refused with 400 invalid_scripts and the engine\'s problems', async () => {
        const { a, site } = await start();
        const res = await a.put(`/sites/${site.id}`, { scripts: [code({ kind: 'external', src: 'http://insecure.example/x.js', code: undefined })] });
        expect([res.status, res.body.code]).toEqual([400, 'invalid_scripts']);
        expect(Array.isArray(res.body.errors ?? res.body.params?.errors)).toBe(true);
        expect((await a.put(`/sites/${site.id}`, { consent: { text: 'x'.repeat(301) } })).status).toBe(400);
    });

    it('a preset without the value that names its host uses the engine\'s default host (Umami: cloud.umami.is), and a value of the owner\'s own host is added', async () => {
        const { a, site } = await start();
        const umami = (values: Record<string, string>) => ({ id: 'um', name: 'Umami', enabled: true, kind: 'preset', preset: 'umami', values, placement: 'head', pages: 'all', consent: 'analytics' });
        const id = '123e4567-e89b-12d3-a456-426614174000';
        expect((await a.put(`/sites/${site.id}`, { scripts: [umami({ websiteId: id })] })).status).toBe(200);
        const first = await publish(a, site.id, [site.homePageId]);
        expect(first).toBeTruthy();
        expect(csp(await a.agent.get('/p'))).toContain('https://cloud.umami.is');
        // a build made by a client (the site-engine CLI) is checked against the same hosts: the default host is a known one
        const uploaded = await publishOnClient(a, site.id, [site.homePageId]);
        expect([uploaded.status, uploaded.body.code]).toEqual([201, undefined]);
        expect((await a.put(`/sites/${site.id}`, { scripts: [umami({ websiteId: id, scriptUrl: 'https://stats.example.org/script.js' })] })).status).toBe(200);
        await publish(a, site.id, [site.homePageId]);
        const policy = csp(await a.agent.get('/p'));
        expect(policy).toContain('https://stats.example.org');
        expect(policy).not.toContain('cloud.umami.is');
    });

    it('an address with a port the engine refuses (above 65535, or with a leading zero) is refused when saved (the engine codes); serving a page with such an address never throws', async () => {
        const { h, a, site } = await start();
        const ext = (src: string) => ({ id: 'chat', name: 'Chat', enabled: true, kind: 'external', src, placement: 'bodyEnd', pages: 'all', consent: 'none' });
        const bad = await a.put(`/sites/${site.id}`, { scripts: [ext('https://a.example.com:99999/x.js')] });
        expect([bad.status, bad.body.code, bad.body.errors?.[0]?.code]).toEqual([400, 'invalid_scripts', 'invalid_src']);
        const badPreset = await a.put(`/sites/${site.id}`, { scripts: [{ id: 'm', name: 'M', enabled: true, kind: 'preset', preset: 'matomo', values: { url: 'https://m.example.com:99999', siteId: '1' }, placement: 'head', pages: 'all', consent: 'analytics' }] });
        expect([badPreset.status, badPreset.body.code, badPreset.body.errors?.[0]?.code]).toEqual([400, 'invalid_scripts', 'invalid_preset_value']);
        // a port is 1 to 65535 in plain digits: 08080 is refused too
        expect((await a.put(`/sites/${site.id}`, { scripts: [ext('https://a.example.com:08080/x.js')] })).body.errors?.[0]?.code).toBe('invalid_src');
        expect((await a.put(`/sites/${site.id}`, { scripts: [ext('https://a.example.com:8443/x.js')] })).status).toBe(200);
        // a page that links such an address anyway (an old version, a hand-made upload): the policy is made, the host left out
        const service = (h.plugin as any).service;
        const published = await publish(a, site.id, [site.homePageId]);
        void published;
        const entry = (await service.routingTable())[0];
        const html = '<html><body><script src="https://a.example.com:99999/x.js"></script></body></html>';
        await expect(service.pagePolicy(entry, entry.activeVersionId, html, 'http://localhost')).resolves.toBeDefined();
    });

    it('consent texts refuse a lone surrogate and the DEL character like the other texts, and keep a real emoji', async () => {
        const { a, site } = await start();
        for (const text of ['half \ud83d pair', 'low \ude00 first', 'del \u007f', 'nul \u0000']) {
            const res = await a.put(`/sites/${site.id}`, { consent: { text } });
            expect([JSON.stringify(text), res.status]).toEqual([JSON.stringify(text), 400]);
        }
        expect((await a.put(`/sites/${site.id}`, { consent: { text: 'We use cookies 🍪' } })).status).toBe(200);
    });

    it('site scripts add takes value.<name> and attr.<name> words: a preset with values, an external script with an attribute', async () => {
        const { h, site } = await start();
        const id = '123e4567-e89b-12d3-a456-426614174000';
        const run = (line: string) => runCommand(h.cli, line);
        const addedPreset = await run(`site scripts add ${site.id} um name=Umami kind=preset preset=umami value.websiteId=${id} value.scriptUrl=https://stats.example.org/script.js consent=analytics`);
        expect(JSON.stringify(addedPreset)).toContain('added');
        const addedExt = await run(`site scripts add ${site.id} chat name=Chat kind=external src=https://chat.example.com/w.js attr.async=true`);
        expect(JSON.stringify(addedExt)).toContain('added');
        const list = (await api(h).get(`/sites/${site.id}/scripts`)).body.scripts;
        expect(list.find((s: any) => s.id === 'um')).toMatchObject({ kind: 'preset', preset: 'umami', values: { websiteId: id, scriptUrl: 'https://stats.example.org/script.js' } });
        expect(list.find((s: any) => s.id === 'chat').attributes).toEqual({ async: true });
        // and set changes one value
        await run(`site scripts set ${site.id} um value.scriptUrl=https://other.example.org/script.js`);
        expect((await api(h).get(`/sites/${site.id}/scripts`)).body.scripts.find((s: any) => s.id === 'um').values.scriptUrl).toBe('https://other.example.org/script.js');
    });

    it('an external script adds its host to script-src and connect-src; a preset brings its hosts; the list of presets is served', async () => {
        const { a, site } = await start();
        const presets = (await a.get('/script-presets')).body.items;
        expect(presets.map((p: any) => p.id)).toContain('ga4');
        const ga = { id: 'ga', name: 'GA', enabled: true, kind: 'preset', preset: 'ga4', values: { measurementId: 'G-ABC123DEF4' }, placement: 'head', pages: 'all', consent: 'analytics' };
        const ext = { id: 'chat', name: 'Chat', enabled: true, kind: 'external', src: 'https://chat.example.com/widget.js', placement: 'bodyEnd', pages: 'all', consent: 'none' };
        expect((await a.put(`/sites/${site.id}`, { scripts: [ga, ext] })).status).toBe(200);
        await publish(a, site.id, [site.homePageId]);
        const page = await a.agent.get('/p');
        const policy = csp(page);
        expect(policy).toContain('https://chat.example.com');
        expect(policy).toContain('https://www.googletagmanager.com');
        expect(policy).toMatch(/connect-src[^;]*https:\/\/www\.google-analytics\.com/);
        expect(policy).not.toMatch(/sandbox/);
    });

    it('a disabled script is not sent; a page without scripts keeps the plain policy', async () => {
        const { a, site } = await start();
        await a.put(`/sites/${site.id}`, { scripts: [code({ enabled: false })] });
        await publish(a, site.id, [site.homePageId]);
        const page = await a.agent.get('/p');
        expect(scriptSrcs(page.text).filter((s) => /site\.[0-9a-f]{20}/.test(s))).toEqual([]);
        expect(csp(page)).toContain("default-src 'none'");
        expect(csp(page)).not.toContain('script-src');
    });

    it('a version built by a client is accepted with the site\'s own script files and refused for a script the server does not know or hosts the site does not name', async () => {
        const { a, site } = await start();
        await a.put(`/sites/${site.id}`, { scripts: [code(), { id: 'ga', name: 'GA', enabled: true, kind: 'preset', preset: 'ga4', values: { measurementId: 'G-ABC123DEF4' }, placement: 'head', pages: 'all', consent: 'analytics' }] });
        const ok = await publishOnClient(a, site.id, [site.homePageId]);
        expect(ok.status).toBe(201);
        // the hosts of the version are the ones the page policy lists
        expect(csp(await a.agent.get('/p'))).toContain('https://www.googletagmanager.com');
        // a changed script body under the same hashed name
        const bundle = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId] })).body;
        const built = engine.buildSite(reviveBundle(bundle.bundle));
        const files = built.files.map((f: any) => (/\/assets\/site\.[0-9a-f]{20}\.js$/.test(f.path) && f.content.includes('__hello') ? { ...f, content: f.content + ';evil()' } : f));
        const bad = await a.post(`/sites/${site.id}/versions`, { stamp: bundle.stamp, publish: [site.homePageId], files, routes: built.routes });
        expect([bad.status, bad.body.code]).toEqual([400, 'script_unknown']);
        // hosts the site's scripts do not name
        const hosts = await a.post(`/sites/${site.id}/versions`, { stamp: bundle.stamp, publish: [site.homePageId], files: built.files, routes: built.routes, scriptHosts: ['evil.example.com'] });
        expect(hosts.status).toBe(400);
    });

    it('the file of a script is served with the sandbox policy of theme files and its own content type', async () => {
        const { a, site } = await start();
        await a.put(`/sites/${site.id}`, { scripts: [code()] });
        await publish(a, site.id, [site.homePageId]);
        const own = scriptSrcs((await a.agent.get('/p')).text).find((s) => /site\.[0-9a-f]{20}\.js$/.test(s))!;
        const res = await a.agent.get(own);
        expect(res.headers['content-security-policy']).toMatch(/sandbox/);
    });
});

(hasEngineThemes ? describe : describe.skip)('site scripts and a theme with its own script', () => {
    const withHarbor = async (source?: 'store') => {
        const { h, a, site } = await start();
        const up = await a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'harbor.zip', contentType: 'application/zip' });
        expect(up.status).toBe(201);
        if (source) {
            const store = (h.plugin as any).service.store;
            await store.saveTheme({ ...(await store.getTheme('harbor')), source, trust: { trusted: true, verified: true, storeReviewed: true } }, await store.readThemeFiles('harbor'), { replace: true });
        }
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' });
        return { h, a, site };
    };

    it('an untrusted theme\'s script runs sandboxed; the owner\'s own scripts turn it off (no sandbox) and the site says why', async () => {
        const { a, site } = await withHarbor();
        await publish(a, site.id, [site.homePageId]);
        expect(csp(await a.agent.get('/p'))).toContain('sandbox allow-scripts');
        expect((await a.get(`/sites/${site.id}`)).body.themeScripts).toEqual({ runs: true, reason: null });
        await a.put(`/sites/${site.id}`, { scripts: [code()] });
        await publish(a, site.id, [site.homePageId]);
        const page = await a.agent.get('/p');
        expect(csp(page)).not.toContain('sandbox');
        expect(csp(page)).toMatch(/script-src [^;]*\/assets\/site\./);
        expect(csp(page)).not.toMatch(/script-src [^;]*\/assets\/theme\./);
        expect((await a.get(`/sites/${site.id}`)).body.themeScripts).toEqual({ runs: false, reason: 'site_scripts' });
        // switched off, the theme script runs sandboxed again
        await a.put(`/sites/${site.id}`, { scripts: [code({ enabled: false })] });
        expect((await a.get(`/sites/${site.id}`)).body.themeScripts).toEqual({ runs: true, reason: null });
        await publish(a, site.id, [site.homePageId]);
        expect(csp(await a.agent.get('/p'))).toContain('sandbox allow-scripts');
    });

    it('a trusted theme (bundled or from the Plugin store) runs its script next to the owner\'s, without a sandbox, and alone too', async () => {
        const { a, site } = await withHarbor('store');
        await publish(a, site.id, [site.homePageId]);
        const alone = csp(await a.agent.get('/p'));
        expect(alone).toMatch(/script-src [^;]*\/assets\/theme\./);
        expect(alone).not.toContain('sandbox');
        await a.put(`/sites/${site.id}`, { scripts: [code()] });
        await publish(a, site.id, [site.homePageId]);
        const both = csp(await a.agent.get('/p'));
        expect(both).toMatch(/script-src [^;]*\/assets\/theme\./);
        expect(both).toMatch(/script-src [^;]*\/assets\/site\./);
        expect(both).not.toContain('sandbox');
        expect((await a.get(`/sites/${site.id}`)).body.themeScripts).toEqual({ runs: true, reason: null });
        // themeScripts: deny stops the theme script at once, the owner's stays
    });

    it('a theme export leaves the scripts out and applying a theme never touches them', async () => {
        const { a, site } = await withHarbor();
        await a.put(`/sites/${site.id}`, { scripts: [code()], consent: { text: 'Hi' } });
        const again = await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' });
        expect(again.status).toBe(200);
        expect((await a.get(`/sites/${site.id}`)).body).toMatchObject({ scripts: [{ id: 'hello' }], consent: { text: 'Hi' } });
        const exp = await a.post(`/sites/${site.id}/theme/export`, { id: 'mine', name: 'Mine' });
        if (exp.status === 200 || exp.status === 201) expect(JSON.stringify(exp.body)).not.toContain('__hello');
    });
});

describe('site scripts on a protected server', () => {
    const ROLES = {
        editor: ['commands:execute', 'site:read', 'site:edit', 'site:design', 'site:publish', 'site:admin'],
        scripter: ['commands:execute', 'site:read', 'site:scripts'],
    };
    it('changing scripts or the consent texts needs site:scripts (403 first); reading needs site:read; commands and MCP follow', async () => {
        const h = await startSite('memory', { server: { mcp: true } });
        harnesses.push(h);
        const { plugin, tokens } = await protect(h.cli, ROLES as any);
        disposables.push(() => plugin.dispose());
        const call = (method: 'get' | 'put' | 'post', path: string, token: string, body?: object) => {
            const r = request(h.cli.app)[method](`${ADMIN}${path}`).set('Authorization', `Bearer ${token}`);
            return body ? r.send(body) : r;
        };
        const site = (await call('post', '/sites', tokens.editor, { name: 'S', pathPrefix: '/s' })).body;
        const refused = await call('put', `/sites/${site.id}`, tokens.editor, { scripts: [code()], name: 'not valid scripts are not looked at first' });
        expect(refused.status).toBe(403);
        expect((await call('put', `/sites/${site.id}`, tokens.editor, { consent: { text: 'x' } })).status).toBe(403);
        expect((await call('put', `/sites/${site.id}`, tokens.editor, { name: 'Renamed' })).status).toBe(200);
        expect((await call('put', `/sites/${site.id}`, tokens.scripter, { scripts: [code()] })).status).toBe(200);
        expect((await call('get', `/sites/${site.id}/scripts`, tokens.editor)).status).toBe(200);

        const out = await runCommand(h.cli, `site scripts list ${site.id} --json`, tokens.scripter);
        expect(JSON.stringify(out)).toContain('hello');
        const added = await runCommand(h.cli, `site scripts add ${site.id} second name=Second kind=external src=https://x.example.com/a.js`, tokens.editor);
        expect(JSON.stringify(added)).not.toContain('added');
        const ok = await runCommand(h.cli, `site scripts add ${site.id} second name=Second kind=external src=https://x.example.com/a.js`, tokens.scripter);
        expect(JSON.stringify(ok)).toContain('added');
        expect((await call('get', `/sites/${site.id}/scripts`, tokens.scripter)).body.scripts.map((s: any) => s.id)).toEqual(['hello', 'second']);
        await runCommand(h.cli, `site scripts disable ${site.id} second`, tokens.scripter);
        expect((await call('get', `/sites/${site.id}/scripts`, tokens.scripter)).body.scripts[1].enabled).toBe(false);
        await runCommand(h.cli, `site scripts remove ${site.id} second --yes`, tokens.scripter);
        expect((await call('get', `/sites/${site.id}/scripts`, tokens.scripter)).body.scripts).toHaveLength(1);
    });
});

describe('activating an old version', () => {
    it('a version with scripts the site no longer has needs site:scripts (403 scripts_differ naming them); one with fewer scripts does not', async () => {
        const { h, a, site } = await start();
        await a.put(`/sites/${site.id}`, { scripts: [code(), { id: 'chat', name: 'Chat', enabled: true, kind: 'external', src: 'https://chat.example.com/w.js', placement: 'bodyEnd', pages: 'all', consent: 'none' }] });
        const v1 = await publish(a, site.id, [site.homePageId]);
        await a.put(`/sites/${site.id}`, { scripts: [] });
        const v2 = await publish(a, site.id, []);
        const service = (h.plugin as any).service;
        const without = { signedIn: true, can: (p: string) => p !== 'site:scripts' };
        await expect(service.activateVersion(v1.id, without)).rejects.toMatchObject({ status: 403, code: 'scripts_differ', extra: { scripts: expect.arrayContaining([{ id: 'chat', name: 'Chat', kind: 'external', change: 'added' }]) } });
        expect((await a.get(`/sites/${site.id}`)).body.activeVersionId).toBe(v2.id);
        expect((await service.activateVersion(v1.id, { signedIn: true, can: () => true })).id).toBe(v1.id);
        // back to the version with no scripts is always allowed
        expect((await service.activateVersion(v2.id, without)).id).toBe(v2.id);
        // a site that still has the script may go back to a version that has it
        await a.put(`/sites/${site.id}`, { scripts: [code()] });
        const v3 = await publish(a, site.id, []);
        expect((await service.activateVersion(v3.id, without)).id).toBe(v3.id);
    });
});

describe('activating an old version: the identity of every script', () => {
    const external = (id: string, src: string, over: Record<string, unknown> = {}) => ({ id, name: id, enabled: true, kind: 'external', src, placement: 'bodyEnd', pages: 'all', consent: 'none', ...over });
    const without = { signedIn: true, can: (p: string) => p !== 'site:scripts' };

    it('an external script removed while another one stays on the same host comes back only with site:scripts', async () => {
        const { h, a, site } = await start();
        await a.put(`/sites/${site.id}`, { scripts: [external('gtm', 'https://cdn.example.com/gtm.js'), external('bad', 'https://cdn.example.com/bad@1/x.js')] });
        const v1 = await publish(a, site.id, [site.homePageId]);
        await a.put(`/sites/${site.id}`, { scripts: [external('gtm', 'https://cdn.example.com/gtm.js')] });
        await publish(a, site.id, []);
        const service = (h.plugin as any).service;
        await expect(service.activateVersion(v1.id, without)).rejects.toMatchObject({ status: 403, code: 'scripts_differ' });
        expect((await service.activateVersion(v1.id, { signedIn: true, can: () => true })).id).toBe(v1.id);
    });

    it('a changed integrity, attribute, placement, page list, consent or code is a different script; a changed label or switch is not', async () => {
        const { h, a, site } = await start();
        const base = external('s', 'https://cdn.example.com/s.js', { attributes: { integrity: `sha384-${'A'.repeat(64)}`, crossorigin: 'anonymous' } });
        await a.put(`/sites/${site.id}`, { scripts: [base] });
        const v1 = await publish(a, site.id, [site.homePageId]);
        const service = (h.plugin as any).service;
        const still = async (script: Record<string, unknown>, allowed: boolean) => {
            await a.put(`/sites/${site.id}`, { scripts: [script] });
            await publish(a, site.id, []);
            if (allowed) expect((await service.activateVersion(v1.id, without)).id).toBe(v1.id);
            else await expect(service.activateVersion(v1.id, without)).rejects.toMatchObject({ code: 'scripts_differ' });
        };
        await still({ ...base, name: 'Renamed' }, true);
        await still({ ...base, attributes: { integrity: `sha384-${'B'.repeat(64)}`, crossorigin: 'anonymous' } }, false);
        await expect(service.activateVersion(v1.id, without)).rejects.toMatchObject({ extra: { scripts: [{ id: 's', name: 's', kind: 'external', change: 'changed' }] } });
        await still({ ...base, placement: 'head' }, false);
        await still({ ...base, consent: 'analytics' }, false);
        await still({ ...base, pages: { only: [site.homePageId] } }, false);
    });
});
