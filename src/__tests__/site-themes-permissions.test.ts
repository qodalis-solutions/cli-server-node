/**
 * Themes on a protected server: reading needs site:read; installing, checking, downloading and removing a theme need site:themes (checked before the upload is read);
 * applying a theme, previewing, exporting: site:design, site:read, site:design + site:themes; adding its pages and sections: site:edit; a new site from a theme: site:admin. 403 comes before 400.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { ADMIN, startSite, type Harness } from './site/site-test-helpers';
import { protect } from './command-test-helpers';
import { hasEngineThemes, packTheme } from './site/theme-fixtures';

const d = hasEngineThemes ? describe : describe.skip;
const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const ROLES = {
    none: ['commands:execute'],
    reader: ['commands:execute', 'site:read'],
    designer: ['commands:execute', 'site:read', 'site:design'],
    themes: ['commands:execute', 'site:read', 'site:themes'],
    designThemes: ['commands:execute', 'site:read', 'site:design', 'site:themes'],
    admin: ['commands:execute', 'site:read', 'site:admin'],
    // the permission without the route gate (site:read) is refused by the gate
    themesOnly: ['commands:execute', 'site:themes', 'site:design'],
    everything: ['commands:execute', 'site:read', 'site:edit', 'site:publish', 'site:design', 'site:forms', 'site:admin', 'site:themes'],
};

d('theme permissions', () => {
    it('every theme route against every role', async () => {
        const h = await startSite('memory');
        harnesses.push(h);
        const { plugin, tokens } = await protect(h.cli, ROLES);
        disposables.push(() => plugin.dispose());
        const call = (method: 'get' | 'post' | 'delete', path: string, token?: string, body?: object, attach?: Buffer) => {
            const r = request(h.cli.app)[method](`${ADMIN}${path}`);
            if (token) r.set('Authorization', `Bearer ${token}`);
            if (attach) return r.attach('file', attach, { filename: 't.zip', contentType: 'application/zip' });
            return body ? r.send(body) : r;
        };
        const as = tokens.everything;
        const zip = packTheme('harbor');
        expect((await call('post', '/themes/upload', as, undefined, zip)).status).toBe(201);
        const site = (await call('post', '/sites', as, { name: 'Demo', pathPrefix: '/demo' })).body;

        type Route = [method: 'get' | 'post' | 'delete', path: string, body: object | undefined, allowed: string[], attach?: Buffer];
        const read = ['reader', 'designer', 'themes', 'designThemes', 'admin'];
        const themes = ['themes', 'designThemes'];
        const routes: Route[] = [
            ['get', '/themes', undefined, read],
            ['get', '/themes/harbor', undefined, read],
            ['get', '/themes/harbor/files/screenshots/cover.png', undefined, read],
            ['get', '/themes/harbor/download', undefined, themes],
            // (a tiny body: the server answers a denied upload before it reads the body, and a big one would meet a closed socket)
            ['post', '/themes/check', undefined, themes, Buffer.from('x')],
            ['post', `/sites/${site.id}/preview`, { pageId: site.homePageId }, read],
            ['post', `/sites/${site.id}/theme`, { themeId: 'harbor', chrome: 'keep' }, ['designer', 'designThemes']],
            ['post', `/sites/${site.id}/theme`, { themeId: 'base', chrome: 'keep' }, ['designer', 'designThemes']],
            ['post', `/sites/${site.id}/theme/export`, { id: 'x-copy', name: 'X', version: '1.0.0', author: 'A' }, ['designThemes']],
            ['post', '/themes/harbor/preview', { page: 'about' }, read],
            ['post', `/sites/${site.id}/theme/add`, { themeId: 'harbor', pages: ['contact'] }, []],
            ['post', '/sites', { name: 'From theme', pathPrefix: '/from', themeId: 'harbor', pages: ['contact'] }, ['admin']],
            ['post', '/themes/upload', undefined, themes, Buffer.from('x')],
            ['delete', '/themes/harbor', undefined, themes],
        ];
        for (const [method, path, body, allowed, attach] of routes) {
            const label = `${method} ${path}`;
            expect([label, (await call(method, path, undefined, body, attach)).status]).toEqual([label, 401]);
            for (const role of Object.keys(ROLES)) {
                const status = (await call(method, path, tokens[role], body, attach)).status;
                const mayDo = role === 'everything' || allowed.includes(role);
                if (mayDo) expect([label, role, status === 403 || status === 401]).toEqual([label, role, false]);
                else expect([label, role, status]).toEqual([label, role, 403]);
            }
        }
    });

    it('403 before 400: a role without the permission is refused before the body is looked at', async () => {
        const h = await startSite('memory');
        harnesses.push(h);
        const { plugin, tokens } = await protect(h.cli, ROLES);
        disposables.push(() => plugin.dispose());
        const site = (await request(h.cli.app).post(`${ADMIN}/sites`).set('Authorization', `Bearer ${tokens.everything}`).send({ name: 'Demo', pathPrefix: '/demo' })).body;
        const post = (path: string, role: string, body: object) => request(h.cli.app).post(`${ADMIN}${path}`).set('Authorization', `Bearer ${tokens[role]}`).send(body);
        expect((await post(`/sites/${site.id}/theme`, 'reader', { themeId: 12 })).status).toBe(403);
        expect((await post(`/sites/${site.id}/theme`, 'designer', { themeId: 12 })).status).toBe(400);
        expect((await post(`/sites/${site.id}/theme/export`, 'designer', { id: 'BAD' })).status).toBe(403);
        expect((await post(`/sites/${site.id}/theme/export`, 'themes', { id: 'BAD' })).status).toBe(403);
        expect((await post(`/sites/${site.id}/theme/export`, 'designThemes', { id: 'BAD' })).status).toBe(400);
        expect((await post('/sites', 'designer', { name: 'X', themeId: 'nope' })).status).toBe(403);
    });
});
