/**
 * The server's own pages (404, 403, 500, 503): negotiation, headers, languages, the escaped tokens, customized pages and the refusals on save, builder defaults,
 * the Maintenance switch, and a 500 that shows no detail.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createQdServer } from '../create-qd-server';
import { QdAdminBuilder } from '../../plugins/admin/index';
import { defaultErrorPage, errorPageRefusal, pickLanguage } from '../error-pages/error-pages';

const V1 = '/api/v1/qd';
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'";
const HTML = 'text/html,application/xhtml+xml';
const disposables: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
});

async function setup(configure: (admin: QdAdminBuilder) => void = () => {}, app: { name?: string } = { name: 'Demo Server' }) {
    const cli = createQdServer({ app });
    const builder = new QdAdminBuilder().setCredentials('admin', 'adminpass').setJwtSecret('error-pages-test');
    configure(builder);
    const admin = builder.build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
    cli.mountPlugin(admin);
    disposables.push(() => {
        admin.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    const token = (await request(cli.app).post(`${V1}/auth/login`).send({ username: 'admin', password: 'adminpass' })).body.token as string;
    const auth = { Authorization: `Bearer ${token}` };
    const save = (changes: Record<string, unknown>) => request(cli.app).patch(`${V1}/config/console/errorPages`).set(auth).send({ changes });
    return { cli, app: cli.app, auth, save };
}

describe('the server answers its own page for a browser', () => {
    it('404: HTML for a request that accepts it, with the specified headers and no script', async () => {
        const { app } = await setup();
        const res = await request(app).get('/nope').set('Accept', HTML);
        expect(res.status).toBe(404);
        expect(res.headers['content-type']).toMatch(/^text\/html/);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['content-security-policy']).toBe(PAGE_CSP);
        expect(res.text).toContain('Page not found');
        expect(res.text).toContain('Demo Server');
        expect(res.text).toContain('/nope');
        expect(res.text).toContain('prefers-color-scheme:dark');
        expect(res.text).not.toMatch(/<script/i);
        expect(res.text).toContain('href="/qd/admin/"');
        expect(res.text).not.toContain('Cannot GET');
    });

    it('HEAD has the headers and no body', async () => {
        const { app } = await setup();
        const res = await request(app).head('/nope').set('Accept', HTML);
        expect([res.status, res.text ?? '']).toEqual([404, '']);
        expect(res.headers['content-security-policy']).toBeDefined();
    });

    it('a request that does not accept HTML, /api and /ws keep the framework answers', async () => {
        const { app } = await setup();
        for (const [path, accept] of [['/nope', undefined], ['/nope', 'application/json'], ['/nope', '*/*'], ] as const) {
            const req = request(app).get(path);
            const res = accept ? await req.set('Accept', accept) : await req;
            expect([path, accept, res.status, res.headers['content-security-policy'] === PAGE_CSP]).toEqual([path, accept, 404, false]);
            expect(res.text).toContain('Cannot GET');
        }
        // /api and /ws answer JSON, never the HTML page
        for (const path of ['/api/nope', '/api/v1/qd/nope', '/ws/nope']) {
            const res = await request(app).get(path).set('Accept', HTML);
            expect([res.status, res.body]).toEqual([404, { error: 'Not found', code: 'not_found' }]);
        }
        // not a GET: also the framework's
        expect((await request(app).post('/nope').set('Accept', HTML)).text).toContain('Cannot POST');
    });

    it('/qd/nope answers the page too (the Console is under /qd/admin)', async () => {
        const { app } = await setup();
        const res = await request(app).get('/qd/nope').set('Accept', HTML);
        expect(res.status).toBe(404);
        expect(res.text).toContain('Page not found');
    });

    it('the address is escaped, also a hostile one', async () => {
        const { app } = await setup();
        const res = await request(app).get('/%3Cscript%3Ealert(1)%3C/script%3E%22%27').set('Accept', HTML);
        expect(res.status).toBe(404);
        expect(res.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;');
        expect(res.text).not.toMatch(/<script/i);
    });

    it('is translated by Accept-Language into the Console languages, English for the others', async () => {
        const { app } = await setup();
        const get = async (lang: string) => (await request(app).get('/nope').set('Accept', HTML).set('Accept-Language', lang)).text;
        expect(await get('de-DE,de;q=0.9,en;q=0.5')).toContain('Seite nicht gefunden');
        expect(await get('ro')).toContain('Pagina nu a fost găsită');
        expect(await get('xx-YY, ja;q=0.8')).toContain('ページが見つかりません');
        expect(await get('sv')).toContain('Page not found');
        expect(pickLanguage('en;q=0.2, fr;q=0.9')).toBe('fr');
        expect(pickLanguage('*')).toBe('en');
        for (const lang of ['en', 'de', 'es', 'fr', 'it', 'ja', 'ko', 'pt', 'ro', 'ru', 'zh'] as const) {
            for (const status of [404, 403, 500, 503] as const) expect(errorPageRefusal(defaultErrorPage(status, lang))).toBeUndefined();
        }
    });
});

describe('500', () => {
    it('shows a page without the cause for a browser; JSON clients keep the framework answer', async () => {
        const { app, cli } = await setup();
        cli.app.get('/boom', () => {
            throw new Error('database password is hunter2');
        });
        const html = await request(app).get('/boom').set('Accept', HTML);
        expect(html.status).toBe(500);
        expect(html.text).toContain('Something went wrong');
        expect(html.text).not.toContain('hunter2');
        expect(html.headers['content-security-policy']).toContain("default-src 'none'");
        const json = await request(app).get('/boom').set('Accept', 'application/json');
        expect(json.status).toBe(500);
        expect(json.headers['content-security-policy']).not.toBe(PAGE_CSP);
    });
});

describe('customized pages (console / errorPages)', () => {
    it('a stored page is used with its tokens filled in escaped, and reset brings the default back', async () => {
        const { app, save } = await setup();
        const html = '<!doctype html><title>{{status}}</title><h1>{{serverName}}</h1><p>{{path}}</p><a href="{{homeUrl}}">home</a>{{status}}';
        expect((await save({ notFound: html })).status).toBe(200);
        const res = await request(app).get('/a%3Cb%3E').set('Accept', HTML);
        expect(res.status).toBe(404);
        expect(res.text).toBe('<!doctype html><title>404</title><h1>Demo Server</h1><p>/a&lt;b&gt;</p><a href="/qd/admin/">home</a>404');
        // a value is never read as a token again
        expect((await request(app).get('/%7B%7Bstatus%7D%7D').set('Accept', HTML)).text).toContain('<p>/{{status}}</p>');
        expect((await save({ notFound: null })).status).toBe(200);
        expect((await request(app).get('/a').set('Accept', HTML)).text).toContain('Page not found');
    });

    it('the refusals on save: script, iframe, object, embed, base, http-equiv, on* attributes, more than 256 KB', async () => {
        const { save, app } = await setup();
        const bad: Array<[string, string]> = [
            ['<p><script>x()</script></p>', 'script'],
            ['<IFRAME src=x></iframe>', 'iframe'],
            ['<object data=x></object>', 'object'],
            ['<embed src=x>', 'embed'],
            ['<base href="/">', 'base'],
            ['<meta http-equiv="refresh" content="0">', 'http-equiv'],
            ['<body onload="x()">', 'on'],
            ['<a title=">" onclick=x>t</a>', 'on'],
            ['a'.repeat(256 * 1024 + 1), '256 KB'],
        ];
        for (const [html, word] of bad) {
            const res = await save({ serverError: html });
            expect([word, res.status]).toEqual([word, 400]);
            expect(JSON.stringify(res.body)).toContain(word);
        }
        // text that only looks like it is fine, and exactly 256 KB is allowed
        expect((await save({ serverError: '<p>one = two, a once = 1, scripts are fine</p>' })).status).toBe(200);
        expect((await save({ serverError: 'a'.repeat(256 * 1024) })).status).toBe(200);
        // nothing refused was kept
        expect((await request(app).get('/nope').set('Accept', HTML)).status).toBe(404);
    });

    it('setErrorPage sets the default of a kind; a stored page wins; a refused page makes build() throw', async () => {
        const { app, save } = await setup((a) => a.setErrorPage(404, '<h1>custom {{status}} {{path}}</h1>'));
        expect((await request(app).get('/x').set('Accept', HTML)).text).toBe('<h1>custom 404 /x</h1>');
        await save({ notFound: '<h1>stored</h1>' });
        expect((await request(app).get('/x').set('Accept', HTML)).text).toBe('<h1>stored</h1>');
        await save({ notFound: null });
        expect((await request(app).get('/x').set('Accept', HTML)).text).toBe('<h1>custom 404 /x</h1>');
        await expect(setup((a) => a.setErrorPage(503, '<script>1</script>'))).rejects.toThrow(/503 page must not contain <script>/);
        expect(() => new QdAdminBuilder().setErrorPage(418 as 404, 'x')).toThrow();
    });

    it('the built-in pages are offered for the editor, in the visitor language', async () => {
        const { app, auth } = await setup();
        const res = await request(app).get(`${V1}/console/error-pages/defaults?language=de`).set(auth).expect(200);
        expect(res.body.total).toBe(4);
        expect(res.body.items.map((i: any) => i.status)).toEqual([404, 403, 500, 503]);
        expect(res.body.items[0].html).toContain('Seite nicht gefunden');
        expect(res.body.items[0].html).toContain('{{path}}');
        await request(app).get(`${V1}/console/error-pages/defaults`).expect(401);
    });

    it('is a setting of the console provider: five entries, the pages are strings with an html editor', async () => {
        const { app, auth } = await setup();
        const provider = (await request(app).get(`${V1}/config`).set(auth).expect(200)).body.providers.find((p: any) => p.id === 'console');
        const section = provider.sections.find((s: any) => s.id === 'errorPages');
        expect(section.entries.map((e: any) => [e.key, e.type])).toEqual([['notFound', 'string'], ['noAccess', 'string'], ['serverError', 'string'], ['maintenancePage', 'string'], ['maintenance', 'boolean']]);
        expect(section.entries[0].editor).toBe('html');
    });
});

describe('Maintenance', () => {
    it('503 with Retry-After for unmatched addresses while /qd, /api and /ws keep working; off again after', async () => {
        const { app, cli, save } = await setup();
        cli.app.get('/served', (_req, res) => void res.send('a route of the host'));
        expect((await save({ maintenance: true })).status).toBe(200);
        const res = await request(app).get('/anything').set('Accept', HTML);
        expect(res.status).toBe(503);
        expect(res.headers['retry-after']).toBe('120');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.text).toContain('Maintenance');
        expect((await request(app).get('/qd/nope').set('Accept', HTML)).status).toBe(404);
        expect((await request(app).get('/api/nope').set('Accept', HTML)).status).toBe(404);
        expect((await request(app).get(`${V1}/version`)).status).toBe(200);
        expect((await request(app).get('/served')).text).toBe('a route of the host');
        // a custom maintenance page
        await save({ maintenancePage: '<h1>Back at {{status}}</h1>' });
        expect((await request(app).get('/anything').set('Accept', HTML)).text).toBe('<h1>Back at 503</h1>');
        await save({ maintenance: false });
        expect((await request(app).get('/anything').set('Accept', HTML)).status).toBe(404);
    });
});
