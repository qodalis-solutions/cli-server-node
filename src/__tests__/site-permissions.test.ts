/**
 * The site plugin on a protected server: the permission catalog; every admin route against every role (the route gate is site:read, the
 * service checks the permission of each action); per-field checks of PUT /sites/{id}; public routes and served pages need no sign-in.
 */
import { afterEach, describe, expect, it } from 'vitest';
import http from 'http';
import request from 'supertest';
import { ADMIN, PNG, PUBLIC, doc, formBlock, startSite, type Harness } from './site/site-test-helpers';
import { protect, runCommand, subPermissions } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const ROLES = {
    none: ['commands:execute'],
    reader: ['commands:execute', 'site:read'],
    editor: ['commands:execute', 'site:read', 'site:edit'],
    publisher: ['commands:execute', 'site:read', 'site:publish'],
    designer: ['commands:execute', 'site:read', 'site:design'],
    forms: ['commands:execute', 'site:read', 'site:forms'],
    admin: ['commands:execute', 'site:read', 'site:admin'],
    // a role with the permission of the action but not site:read is refused by the route gate
    writeOnly: ['commands:execute', 'site:edit', 'site:publish', 'site:forms', 'site:admin'],
    everything: ['commands:execute', 'site:read', 'site:edit', 'site:publish', 'site:design', 'site:forms', 'site:admin', 'files:read'],
};

async function protectedServer(options: { mcp?: boolean } = {}) {
    const h = await startSite('memory', { server: options.mcp ? { mcp: true } : {} });
    harnesses.push(h);
    const { plugin, tokens } = await protect(h.cli, ROLES);
    disposables.push(() => plugin.dispose());
    const call = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, token?: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        if (token) r.set('Authorization', `Bearer ${token}`);
        return body ? r.send(body) : r;
    };
    const as = tokens.everything;
    const site = (await call('post', '/sites', as, { name: 'Demo', pathPrefix: '/demo' })).body;
    const page = (await call('post', `/sites/${site.id}/pages`, as, { title: 'About', document: doc(['b1', 'Hi']) })).body;
    const menu = (await call('post', `/sites/${site.id}/menus`, as, { name: 'Main', items: [] })).body;
    const form = (await call('post', `/sites/${site.id}/forms`, as, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
    const media = (await request(h.cli.app).post(`${ADMIN}/sites/${site.id}/media`).set('Authorization', `Bearer ${as}`).field('alt', 'x').attach('file', PNG, 'a.png')).body;
    await request(h.cli.app).post(`${PUBLIC}/forms/${form.id}`).type('form').send({ a: 'hello' });
    const submission = (await call('get', `/forms/${form.id}/submissions`, as)).body.items[0];
    const redirect = (await call('post', `/sites/${site.id}/redirects`, as, { fromPath: '/old', toPath: '/about' })).body;
    const version = (await call('post', `/sites/${site.id}/publish`, as, { publish: [site.homePageId] })).body;
    return { h, tokens, call, site, page, menu, form, media, submission, redirect, version };
}

let counter = 0;
/** A value for the site field that differs from the current one (a change that leaves the value as it is needs no permission). */
function different(current: any, key: string, extra: { menuId?: string; mediaId?: string }): unknown {
    counter++;
    switch (key) {
        case 'indexable': return !current[key];
        case 'dataCollections': return [`src/c${counter}`];
        case 'hosts': return [`h${counter}.example.com`];
        case 'baseUrl': return `https://x${counter}.example.com/demo`;
        case 'pathPrefix': return `/p${counter}`;
        case 'theme': return { ...current.theme, radius: 4 + (counter % 20) };
        case 'logoMediaId': return current.logoMediaId ? null : extra.mediaId;
        case 'faviconMediaId': return current.faviconMediaId ? null : extra.mediaId;
        case 'headerMenuId': return current.headerMenuId ? null : extra.menuId;
        case 'footerMenuId': return current.footerMenuId ? null : extra.menuId;
        default: return `${key}-${counter}`;
    }
}

describe('site permissions', () => {
    it('the eight permissions are in the catalog, group Site, with their texts', async () => {
        const h = await startSite('memory');
        harnesses.push(h);
        const entries = h.cli.builder.permissions.all().filter((p: any) => p.group === 'Site');
        expect(entries.map((p: any) => [p.name, p.surface])).toEqual([
            ['site:read', 'cli'],
            ['site:edit', 'cli'],
            ['site:publish', 'cli'],
            ['site:design', 'cli'],
            ['site:forms', 'cli'],
            ['site:admin', 'cli'],
            ['site:scripts', 'cli'],
            ['site:themes', 'cli'],
        ]);
        expect(entries.every((p: any) => p.description.length > 10)).toBe(true);
    });

    it('every admin route refuses a missing session (401), a role without site:read (403) and a role without its permission (403)', async () => {
        const { tokens, call, site, page, menu, form, media, submission, redirect, version } = await protectedServer();
        type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
        type Route = [method: Method, path: string, body: object | (() => object) | undefined, allowed: string[]];
        const read = ['reader', 'editor', 'publisher', 'designer', 'forms', 'admin'];
        const edit = ['editor'];
        const publish = ['publisher'];
        const forms = ['forms'];
        const admin = ['admin'];
        // The routes that change data come last in the list, so a delete does not hide a later route
        const routes: Route[] = [
            ['get', '/info', undefined, read],
            ['get', '/catalog', undefined, read],
            ['get', '/stats', undefined, read],
            ['get', '/sites', undefined, read],
            ['get', `/sites/${site.id}`, undefined, read],
            ['get', `/sites/${site.id}/pages`, undefined, read],
            ['get', `/pages/${page.id}`, undefined, read],
            ['get', `/pages/${page.id}/revisions`, undefined, read],
            ['get', `/pages/${page.id}/revisions/1`, undefined, read],
            ['post', `/sites/${site.id}/bundle`, { draft: true }, read],
            ['post', `/sites/${site.id}/bundle`, { publish: [site.homePageId] }, publish],
            ['get', `/sites/${site.id}/versions`, undefined, read],
            ['get', `/versions/${version.id}`, undefined, read],
            ['get', `/sites/${site.id}/menus`, undefined, read],
            ['get', `/menus/${menu.id}`, undefined, read],
            ['get', `/sites/${site.id}/forms`, undefined, read],
            ['get', `/forms/${form.id}`, undefined, read],
            ['get', `/sites/${site.id}/media`, undefined, read],
            ['get', `/media/${media.id}`, undefined, read],
            ['get', `/media/${media.id}/usage`, undefined, read],
            ['get', `/sites/${site.id}/redirects`, undefined, read],
            ['get', `/sites/${site.id}/data/collections`, undefined, read],
            ['post', `/sites/${site.id}/data/rows`, { collection: 'fake/none' }, read],
            ['get', '/datasets', undefined, admin],
            ['get', '/datasets/x', undefined, admin],
            ['post', '/datasets', {}, admin],
            ['post', '/datasets/test', {}, admin],
            ['put', '/datasets/x', {}, admin],
            ['delete', '/datasets/x', undefined, admin],
            ['get', `/forms/${form.id}/submissions`, undefined, forms],
            ['get', `/forms/${form.id}/submissions/export`, undefined, forms],
            ['get', `/versions/${version.id}/export`, undefined, admin],
            ['post', '/sites', { name: 'More', pathPrefix: '/more' }, admin],
            ['post', `/sites/${site.id}/pages`, { title: 'New' }, edit],
            ['put', `/pages/${page.id}`, { revision: 99, title: 'x' }, edit],
            ['post', `/pages/${page.id}/move`, { parentId: null }, edit],
            ['post', `/pages/${page.id}/duplicate`, undefined, edit],
            ['post', `/pages/${page.id}/revisions/1/restore`, undefined, edit],
            ['post', `/sites/${site.id}/publish`, { publish: [], unpublish: [] }, publish],
            ['post', `/versions/${version.id}/activate`, undefined, publish],
            ['post', `/sites/${site.id}/menus`, { name: 'M2', items: [] }, edit],
            ['put', `/menus/${menu.id}`, { name: 'M3' }, edit],
            ['post', `/sites/${site.id}/forms`, { name: 'F2', fields: [{ name: 'a', label: 'A', type: 'text' }] }, edit],
            ['put', `/forms/${form.id}`, { name: 'F3' }, edit],
            ['patch', `/submissions/${submission.id}`, { status: 'read' }, forms],
            ['put', `/media/${media.id}`, { alt: 'new alt' }, edit],
            ['post', `/sites/${site.id}/redirects`, { fromPath: '/r', toPath: '/about' }, publish],
            ['put', `/sites/${site.id}`, () => ({ footerText: `f${++counter}` }), ['designer']],
            ['put', `/sites/${site.id}`, () => ({ hosts: [`h${++counter}.example.com`] }), admin],
            ['put', `/sites/${site.id}`, () => ({ pathPrefix: `/q${++counter}` }), admin],
            // deletes
            ['delete', `/redirects/${redirect.id}`, undefined, publish],
            ['delete', `/submissions/${submission.id}`, undefined, forms],
            ['delete', `/media/${media.id}`, undefined, edit],
            ['delete', `/forms/${form.id}`, undefined, edit],
            ['delete', `/menus/${menu.id}`, undefined, edit],
            ['delete', `/pages/${page.id}`, undefined, edit],
            ['delete', `/versions/${version.id}`, undefined, admin],
            ['delete', `/sites/${site.id}`, undefined, admin],
        ];
        for (const [method, path, makeBody, allowed] of routes) {
            const label = `${method} ${path} ${typeof makeBody === 'function' ? 'varying' : JSON.stringify(makeBody ?? {})}`;
            const next = () => (typeof makeBody === 'function' ? makeBody() : makeBody);
            expect([label, (await call(method, path, undefined, next())).status]).toEqual([label, 401]);
            for (const role of Object.keys(ROLES)) {
                const status = (await call(method, path, tokens[role], next())).status;
                const mayDo = role === 'everything' || allowed.includes(role);
                if (mayDo) expect([label, role, status === 403 || status === 401]).toEqual([label, role, false]);
                else expect([label, role, status]).toEqual([label, role, 403]);
            }
        }
    });

    it('PUT /sites/{id} checks the permission per changed field: addresses need site:admin, the rest site:design', async () => {
        const { tokens, call, site, menu, media } = await protectedServer();
        const extra = { menuId: menu.id, mediaId: media.id };
        const put = async (role: string, key: string) => {
            const current = (await call('get', `/sites/${site.id}`, tokens.everything)).body;
            return call('put', `/sites/${site.id}`, tokens[role], { [key]: different(current, key, extra) });
        };
        for (const key of ['name', 'title', 'description', 'language', 'footerText', 'theme', 'logoMediaId', 'faviconMediaId', 'headerMenuId', 'footerMenuId']) {
            if (key === 'language') continue; // needs a language tag, tested below
            const refused = [await put('admin', key), await put('editor', key), await put('forms', key), await put('publisher', key), await put('reader', key)];
            expect([key, refused.map((r) => r.status)]).toEqual([key, [403, 403, 403, 403, 403]]);
            expect([key, refused[0].body.field]).toEqual([key, key]);
            expect([key, (await put('designer', key)).status]).toEqual([key, 200]);
        }
        expect((await call('put', `/sites/${site.id}`, tokens.designer, { language: 'ro' })).status).toBe(200);
        expect((await call('put', `/sites/${site.id}`, tokens.admin, { language: 'de' })).status).toBe(403);
        for (const key of ['pathPrefix', 'hosts', 'baseUrl', 'indexable', 'dataCollections']) {
            const designer = await put('designer', key);
            expect([key, designer.status, designer.body.field]).toEqual([key, 403, key]);
            expect([key, (await put('editor', key)).status]).toEqual([key, 403]);
            expect([key, (await put('admin', key)).status]).toEqual([key, 200]);
        }
        // a mixed change needs both
        const mixed = async () => ({ title: `t${++counter}`, indexable: !(await call('get', `/sites/${site.id}`, tokens.everything)).body.indexable });
        expect((await call('put', `/sites/${site.id}`, tokens.designer, await mixed())).status).toBe(403);
        expect((await call('put', `/sites/${site.id}`, tokens.admin, await mixed())).status).toBe(403);
        expect((await call('put', `/sites/${site.id}`, tokens.everything, await mixed())).status).toBe(200);
    });

    it('a change that leaves a value as it is needs no permission for that field', async () => {
        const { tokens, call, site } = await protectedServer();
        const current = (await call('get', `/sites/${site.id}`, tokens.everything)).body;
        const res = await call('put', `/sites/${site.id}`, tokens.reader, { title: current.title, indexable: current.indexable });
        expect(res.status).toBe(200);
        expect(res.body.revision).toBe(current.revision);
    });

    it('a menu in use also needs site:design to be edited; a menu not in use needs only site:edit', async () => {
        const { tokens, call, site, menu } = await protectedServer();
        expect((await call('put', `/menus/${menu.id}`, tokens.editor, { name: 'Free' })).status).toBe(200);
        await call('put', `/sites/${site.id}`, tokens.designer, { headerMenuId: menu.id });
        expect((await call('put', `/menus/${menu.id}`, tokens.editor, { name: 'In use' })).status).toBe(403);
        expect((await call('put', `/menus/${menu.id}`, tokens.everything, { name: 'In use' })).status).toBe(200);
    });

    it('a draft bundle needs site:read, a publishing bundle site:publish', async () => {
        const { tokens, call, site } = await protectedServer();
        expect((await call('post', `/sites/${site.id}/bundle`, tokens.reader, { draft: true })).status).toBe(200);
        expect((await call('post', `/sites/${site.id}/bundle`, tokens.reader, { publish: [] })).status).toBe(403);
        expect((await call('post', `/sites/${site.id}/bundle`, tokens.publisher, { publish: [] })).status).toBe(200);
    });

    it('submissions are the only data a reader cannot see: the forms list and counts are readable, the submissions are not', async () => {
        const { tokens, call, form } = await protectedServer();
        expect((await call('get', `/forms/${form.id}`, tokens.reader)).body.submissionCount).toBe(1);
        expect((await call('get', `/forms/${form.id}/submissions`, tokens.reader)).status).toBe(403);
        expect((await call('get', `/forms/${form.id}/submissions`, tokens.forms)).status).toBe(200);
    });

    it('public routes need no session: uploads and the form post; the admin API and other paths do', async () => {
        const { h, media, form, tokens } = await protectedServer();
        expect((await request(h.cli.app).get(media.url)).status).toBe(200);
        const post = await request(h.cli.app).post(`${PUBLIC}/forms/${form.id}`).type('form').set('Accept', 'application/json').send({ a: 'again' });
        expect([post.status, post.body]).toEqual([201, { ok: true }]);
        // not public: anything else under the site API
        expect((await request(h.cli.app).get(`${ADMIN}/sites`)).status).toBe(401);
        expect((await request(h.cli.app).get('/api/v1/qd/commands')).status).toBe(401);
        expect((await request(h.cli.app).get(`${PUBLIC}/nothing`)).status).toBe(404);
        // a visitor with the wrong token is still a visitor on the public routes
        expect((await request(h.cli.app).get(media.url).set('Authorization', 'Bearer nope')).status).toBeLessThan(500);
        expect(tokens.none).toBeDefined();
    });

    it('published pages are served without a session; the unpublished and the unknown are not', async () => {
        const { h } = await protectedServer();
        const home = await request(h.cli.app).get('/demo');
        expect(home.status).toBe(200);
        expect(home.text).toContain('<!doctype html>');
        expect((await request(h.cli.app).get('/demo/nothing')).status).toBe(404);
    });

    it('terminal commands carry the permissions of their actions', async () => {
        const { h, tokens } = await protectedServer();
        const site = h.cli.registry.findProcessor('site')!;
        const perms = (name: string) => Object.fromEntries(site.processors!.find((p) => p.command === name)!.processors!.map((p) => [p.command, p.requiredPermissions]));
        // the sites group also has show, create, set, rm and check-address, each with the permission of its action (the service checks the finer ones)
        expect(perms('sites')).toMatchObject({ list: ['site:read'] });
        expect(perms('pages')).toMatchObject({ list: ['site:read'], publish: ['site:publish'], unpublish: ['site:publish'], rm: ['site:edit'] });
        expect(perms('versions')).toMatchObject({ list: ['site:read'], activate: ['site:publish'] });
        expect(perms('redirects')).toMatchObject({ list: ['site:read'], add: ['site:publish'], rm: ['site:publish'] });
        expect(perms('forms')).toMatchObject({ list: ['site:read'], submissions: ['site:forms'] });
        expect(perms('media')).toMatchObject({ list: ['site:read'], rm: ['site:edit'] });
        expect(subPermissions(h.cli, 'site')).toMatchObject({ publish: ['site:publish'], export: ['site:admin'] });
        expect((await runCommand(h.cli, 'site sites list', tokens.none)).status).toBe(403);
        expect((await runCommand(h.cli, 'site sites list', tokens.reader)).status).toBe(200);
        expect((await runCommand(h.cli, 'site forms submissions x', tokens.reader)).status).toBe(403);
    });

    it('a form post on a protected server, and a block id in the page, still work', async () => {
        const { h, call, site, form, tokens } = await protectedServer();
        const page = (await call('post', `/sites/${site.id}/pages`, tokens.everything, { title: 'Contact', slug: 'contact', document: { version: 1, blocks: [formBlock('cf', form.id)] } })).body;
        await call('post', `/sites/${site.id}/publish`, tokens.everything, { publish: [site.homePageId, page.id] });
        const res = await request(h.cli.app).post(`${PUBLIC}/forms/${form.id}`).type('form').send({ a: 'x', _page: '/contact', _block: 'cf' }).redirects(0);
        expect([res.status, res.headers.location]).toEqual([303, '/demo/contact#cf-sent']);
    });

    it('a build upload checks site:publish before its body is read: a reader gets 403 for a body far over the limit, a publisher would get 413', async () => {
        const { h, tokens, site } = await protectedServer();
        const big = Buffer.from(JSON.stringify({ stamp: 'x', files: [], routes: [], pad: 'a'.repeat(28 * 1024 * 1024) }));
        const server = http.createServer(h.cli.app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        // The server answers before it has read the body, so the client's write may end in EPIPE/ECONNRESET: the pass condition is the status line (and the body when it arrives), never the whole body being written
        const post = (token: string) =>
            new Promise<{ status: number; body: any }>((resolve, reject) => {
                const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `${ADMIN}/sites/${site.id}/versions`, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': big.length } });
                let settled = false;
                const done = (status: number, text: string) => {
                    if (settled) return;
                    settled = true;
                    let body: any = {};
                    try {
                        body = JSON.parse(text);
                    } catch {
                        // a reset can cut the body
                    }
                    resolve({ status, body });
                };
                req.on('response', (res) => {
                    const chunks: Buffer[] = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => done(res.statusCode ?? 0, Buffer.concat(chunks).toString('utf8')));
                    res.on('error', () => done(res.statusCode ?? 0, Buffer.concat(chunks).toString('utf8')));
                    res.on('close', () => done(res.statusCode ?? 0, Buffer.concat(chunks).toString('utf8')));
                });
                req.on('error', (err) => {
                    if (!settled) setTimeout(() => !settled && reject(err), 200);
                });
                req.end(big);
            });
        try {
            const reader = await post(tokens.reader);
            expect(reader.status).toBe(403);
            if (reader.body.code !== undefined) expect(reader.body.code).toBe('forbidden');
            expect((await post(tokens.publisher)).status).toBe(413);
        } finally {
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
        }
    }, 30_000);

    it('linking a file needs site:edit and files:read, checked before the body: 403 before 400; an upload needs only site:edit', async () => {
        const { h, tokens, call, site } = await protectedServer();
        for (const role of ['reader', 'editor', 'publisher', 'none']) {
            const withBody = await call('post', `/sites/${site.id}/media`, tokens[role], { path: '/nope.png', alt: 'x' });
            const badBody = await call('post', `/sites/${site.id}/media`, tokens[role], { nonsense: true });
            expect([role, withBody.status, badBody.status]).toEqual([role, 403, 403]);
        }
        const missing = await call('post', `/sites/${site.id}/media`, tokens.everything, { path: '/nope.png', alt: 'x' });
        expect([missing.status, missing.body.code]).toEqual([404, 'not_found']);
        expect((await call('post', `/sites/${site.id}/media`, tokens.everything, { nonsense: true })).status).toBe(400);
        const up = await request(h.cli.app).post(`${ADMIN}/sites/${site.id}/media`).set('Authorization', `Bearer ${tokens.editor}`).field('alt', 'x').attach('file', PNG, 'e.png');
        expect(up.status).toBe(201);
    });

    it('a media upload checks site:edit before its body is read: a reader gets 403 for a file far over the limit, an editor gets 413', async () => {
        const { h, tokens, site } = await protectedServer();
        const boundary = 'xBOUNDARYx';
        const file = Buffer.alloc(11 * 1024 * 1024, 1);
        const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`), file, Buffer.from(`\r\n--${boundary}--\r\n`)]);
        const server = http.createServer(h.cli.app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        const post = (token: string) =>
            new Promise<number>((resolve, reject) => {
                const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `${ADMIN}/sites/${site.id}/media`, headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } });
                let settled = false;
                const done = (status: number) => {
                    if (!settled) {
                        settled = true;
                        resolve(status);
                    }
                };
                req.on('response', (res) => {
                    res.resume();
                    done(res.statusCode ?? 0);
                });
                req.on('error', (err) => {
                    if (!settled) setTimeout(() => !settled && reject(err), 200);
                });
                req.end(body);
            });
        try {
            expect(await post(tokens.reader)).toBe(403);
            expect(await post(tokens.editor)).toBe(413);
        } finally {
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
        }
    });

    it('16e the permission is checked before anything about a page is looked up: a reader gets 403 on update, move, duplicate and create for an existing and a missing page id alike', async () => {
        const { tokens, call, site, page } = await protectedServer();
        const missing = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
        for (const id of [page.id, missing]) {
            for (const [method, path, body] of [
                ['put', `/pages/${id}`, { revision: 1, title: 'x' }],
                ['post', `/pages/${id}/move`, { parentId: null }],
                ['post', `/pages/${id}/duplicate`, undefined],
            ] as Array<['put' | 'post', string, object | undefined]>) {
                for (const role of [tokens.reader, tokens.publisher]) {
                    const res = await call(method, path, role, body);
                    expect([method, path, res.status, res.body.code]).toEqual([method, path, 403, 'forbidden']);
                }
            }
        }
        expect((await call('post', `/sites/${site.id}/pages`, tokens.reader, { title: 'x' })).status).toBe(403);
        // the editor sees the difference only after the permission passed
        expect((await call('put', `/pages/${missing}`, tokens.editor, { revision: 1, title: 'x' })).status).toBe(404);
    });

    it('P4 parts: reading needs site:read; writing needs site:edit and answers 403 before the part is looked up (an existing and a missing id alike); header and footer parts, the site\'s header and footer fields and the menus of a header or footer part need site:design', async () => {
        const { tokens, call, site, menu } = await protectedServer();
        const everything = tokens.everything;
        const header = (await call('post', `/sites/${site.id}/parts`, everything, { kind: 'header', name: 'H', document: { version: 1, blocks: [{ id: 'm1', type: 'menu', settings: { menu: menu.id } }] } })).body;
        const shared = (await call('post', `/sites/${site.id}/parts`, tokens.editor, { kind: 'shared', name: 'S' })).body;
        expect([header.id, shared.id].every(Boolean)).toBe(true);
        const missing = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
        for (const id of [header.id, shared.id, missing]) {
            for (const [method, path, body] of [
                ['put', `/parts/${id}`, { revision: 1, name: 'x' }],
                ['post', `/parts/${id}/duplicate`, undefined],
                ['delete', `/parts/${id}`, undefined],
            ] as Array<['put' | 'post' | 'delete', string, object | undefined]>) {
                for (const role of [tokens.reader, tokens.publisher, tokens.designer, tokens.forms, tokens.admin]) {
                    const res = await call(method, path, role, body);
                    expect([method, path, res.status]).toEqual([method, path, 403]);
                }
            }
        }
        expect((await call('post', `/sites/${site.id}/parts`, tokens.reader, { kind: 'shared', name: 'R' })).status).toBe(403);
        for (const path of [`/sites/${site.id}/parts`, `/parts/${header.id}`, `/parts/${header.id}/usage`]) expect([path, (await call('get', path, tokens.reader)).status]).toEqual([path, 200]);
        // A missing part is 404 for someone who may edit
        expect((await call('put', `/parts/${missing}`, tokens.editor, { revision: 1 })).status).toBe(404);
        // Header and footer parts are design: an editor may not create, change, copy or delete them
        expect((await call('post', `/sites/${site.id}/parts`, tokens.editor, { kind: 'footer', name: 'F' })).status).toBe(403);
        expect((await call('put', `/parts/${header.id}`, tokens.editor, { revision: 1, name: 'Z' })).status).toBe(403);
        expect((await call('post', `/parts/${header.id}/duplicate`, tokens.editor)).status).toBe(403);
        expect((await call('delete', `/parts/${header.id}`, tokens.editor)).status).toBe(403);
        // The other kinds are content: edit is enough
        expect((await call('put', `/parts/${shared.id}`, tokens.editor, { revision: 1, name: 'S2' })).status).toBe(200);
        const copy = await call('post', `/parts/${shared.id}/duplicate`, tokens.editor);
        expect(copy.status).toBe(201);
        expect((await call('delete', `/parts/${copy.body.id}`, tokens.editor)).status).toBe(204);
        // The site's own choice is design too
        expect((await call('put', `/sites/${site.id}`, tokens.editor, { header: header.id })).status).toBe(403);
        expect((await call('put', `/sites/${site.id}`, tokens.designer, { header: header.id })).status).toBe(200);
        // A menu shown by a header part (the site's or not) is design as well: change and delete need it
        expect((await call('put', `/menus/${menu.id}`, tokens.editor, { name: 'Renamed' })).status).toBe(403);
        expect((await call('delete', `/menus/${menu.id}`, tokens.editor)).status).toBe(403);
        expect((await call('put', `/menus/${menu.id}`, everything, { name: 'Renamed' })).status).toBe(200);
        // Order of checks of the site update: the permission before any validation (403 before 400), the revision before the palette
        expect((await call('put', `/sites/${site.id}`, tokens.editor, { theme: 'no' })).status).toBe(403);
        expect((await call('put', `/sites/${site.id}`, tokens.editor, { header: 5 })).status).toBe(403);
        expect((await call('put', `/sites/${site.id}`, tokens.designer, { theme: 'no' })).status).toBe(400);
    });
});
