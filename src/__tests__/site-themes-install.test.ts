/**
 * Themes, step 2: install and manage. Upload a package (zip), check it with the engine, store it; list, show, files, download (the same bytes), remove, replace.
 * The rules are in "Themes rules" of plugins/site/CHOICES.md; the ports copy them. The packages are the engine repo's own themes (`../site-engine/themes`), changed where a test needs it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN, STORES, api, startSite, type Harness, type StoreKind } from './site/site-test-helpers';
import { hasEngineThemes, packTheme, withVersion } from './site/theme-fixtures';
import { readArchive } from '../../plugins/site/theme-archive';
import { compareVersions } from '../../plugins/site/themes';

const d = hasEngineThemes ? describe : describe.skip;

let h: Harness | undefined;
afterEach(async () => {
    await h?.dispose();
    h = undefined;
});

const uploadTo = (a: ReturnType<typeof api>, path: string, bytes: Buffer, name = 'theme.zip') => a.agent.post(`${ADMIN}${path}`).attach('file', bytes, { filename: name, contentType: 'application/zip' });

describe('compareVersions', () => {
    it('orders semantic versions, pre-releases below their release', () => {
        expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
        expect(compareVersions('1.2.3', '1.10.0')).toBeLessThan(0);
        expect(compareVersions('2.0.0', '1.99.99')).toBeGreaterThan(0);
        expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBeLessThan(0);
        expect(compareVersions('1.0.0-rc.2', '1.0.0-rc.10')).toBeLessThan(0);
        expect(compareVersions('1.0.0-alpha', '1.0.0-1')).toBeGreaterThan(0);
        expect(compareVersions('1.0.0+build5', '1.0.0')).toBe(0);
    });
});

d.each(STORES)('themes: install and manage (%s store)', (kind: StoreKind) => {
    const start = async () => {
        h = await startSite(kind);
        return api(h);
    };

    it('a file name that is not ASCII (an accent, a byte-order mark, a backslash, capitals) is refused as invalid_path in a zip, as the store tarball reader refuses it as bad_path', async () => {
        const a = await start();
        for (const name of ['styles/caf\u00e9.css', '\ufeffstyles/x.css', 'styles\\x.css', 'styles/Main.css']) {
            const zip = packTheme('harbor', (files) => { files.push({ path: name, content: Buffer.from('a{}') } as never); });
            const res = await uploadTo(a, '/themes/check', zip);
            expect([name, res.status, res.body.errors?.[0]?.code]).toEqual([name, 200, 'invalid_path']);
            expect((await uploadTo(a, '/themes/upload', zip)).status).toBe(400);
        }
        expect((await a.get('/themes')).body.total).toBe(0);
    });

    it('paths equal when ASCII case is ignored, and a path below a file, are refused with the engine codes (duplicate_path; a file below a file is unknown_file), on check and on upload', async () => {
        const a = await start();
        const cases: Array<[string, string[], string]> = [
            ['duplicate_path', ['licenses/Foo.txt', 'licenses/foo.txt'], 'duplicate_path'],
            ['path_conflict', ['css/lone.css', 'css/lone.css/x.css'], 'unknown_file'], // the engine names a file below a file unknown (no part of a package) before it looks at the tree
        ];
        for (const [label, paths, code] of cases) {
            const zip = packTheme('harbor', (files) => { for (const p of paths) files.push({ path: p, content: Buffer.from('a{}') } as never); });
            const res = await uploadTo(a, '/themes/check', zip);
            expect([label, res.status, res.body.errors.map((e: any) => e.code).includes(code) ? code : JSON.stringify(res.body.errors)]).toEqual([label, 200, code]);
            expect((await uploadTo(a, '/themes/upload', zip)).status).toBe(400);
        }
        expect((await a.get('/themes')).body.total).toBe(0);
    });

    it('uploads a package: 201 with the item; list, show, files, download answer from what was stored', async () => {
        const a = await start();
        const bytes = packTheme('harbor');
        const res = await uploadTo(a, '/themes/upload', bytes);
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ id: 'harbor', name: 'Harbor', source: 'upload', hasScripts: true, usedBy: 0, update: null, builtin: false, warnings: expect.any(Array) });
        expect(res.body.cover).toBe(`${ADMIN}/themes/harbor/files/screenshots/cover.png`);
        expect(res.body.size).toBe(bytes.length);

        const list = await a.get('/themes');
        expect(list.status).toBe(200);
        expect(list.body.total).toBe(1);
        expect(list.body.items[0]).toMatchObject({ id: 'harbor', version: res.body.version, hasScripts: true });

        const show = await a.get('/themes/harbor');
        expect(show.status).toBe(200);
        expect(show.body.manifest.id).toBe('harbor');
        expect(show.body.integrity).toMatch(/^sha512-/);
        expect(show.body.sites).toEqual([]);
        expect(show.body.files.map((f: any) => f.path)).toContain('theme.json');
        expect(show.body.files.every((f: any) => /^[0-9a-f]{64}$/.test(f.hash))).toBe(true);
        expect(show.body.contents.pages).toBeGreaterThan(0);
        expect(show.body.screenshots[0]).toBe(res.body.cover);

        const download = await a.agent.get(`${ADMIN}/themes/harbor/download`).buffer(true).parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        expect(download.status).toBe(200);
        expect(download.headers['content-type']).toBe('application/zip');
        expect(download.headers['content-disposition']).toBe(`attachment; filename="harbor-${res.body.version}.zip"`);
        expect(Buffer.compare(download.body, bytes)).toBe(0);
        // the same files come back out of the archive
        expect(readArchive(download.body).files.map((f) => f.path).sort()).toEqual(show.body.files.map((f: any) => f.path).sort());
    });

    it('serves only the files a browser may be sent, sandboxed and never sniffed; the rest of the package is 404', async () => {
        const a = await start();
        await uploadTo(a, '/themes/upload', packTheme('harbor'));
        const cover = await a.get('/themes/harbor/files/screenshots/cover.png');
        expect(cover.status).toBe(200);
        expect(cover.headers['content-type']).toBe('image/png');
        expect(cover.headers['x-content-type-options']).toBe('nosniff');
        expect(cover.headers['content-security-policy']).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
        expect(cover.headers['etag']).toMatch(/^"[0-9a-f]{32}"$/);
        expect((await a.agent.get(`${ADMIN}/themes/harbor/files/screenshots/cover.png`).set('If-None-Match', cover.headers['etag'])).status).toBe(304);
        const css = await a.get('/themes/harbor/files/css/harbor.css');
        expect([css.status, css.headers['content-type']]).toEqual([200, 'text/css; charset=utf-8']);
        expect((await a.get('/themes/harbor/files/js/harbor.js')).headers['content-type']).toBe('text/javascript; charset=utf-8');
        for (const path of ['theme.json', 'package.json', 'blocks/opening-hours.html', 'parts/header.json', 'licenses/OFL.txt', 'css/missing.css', '../theme.json', 'README.md']) {
            expect((await a.get(`/themes/harbor/files/${path}`)).status).toBe(404);
        }
        expect((await a.get('/themes/nope/files/screenshots/cover.png')).status).toBe(404);
    });

    it('check: a good package is ok with its manifest; the files are not installed', async () => {
        const a = await start();
        const res = await uploadTo(a, '/themes/check', packTheme('harbor'));
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ok: true, manifest: { id: 'harbor' }, errors: [], warnings: expect.any(Array) });
        expect(res.body.replaces).toBeUndefined();
        expect((await a.get('/themes')).body.total).toBe(0);
        await uploadTo(a, '/themes/upload', packTheme('harbor'));
        const again = await uploadTo(a, '/themes/check', packTheme('harbor', withVersion('9.0.0')));
        expect(again.body.replaces).toMatchObject({ id: 'harbor', source: 'upload', usedBy: 0 });
    });

    it('check: a bad package is an answer with the engine\'s codes, files and lines, never an exception; a file that is not a zip too', async () => {
        const a = await start();
        const bad = await uploadTo(a, '/themes/check', packTheme('harbor', (files) => void files.push({ path: 'extra/evil.js', content: 'alert(1)' })));
        expect(bad.status).toBe(200);
        expect(bad.body.ok).toBe(false);
        expect(bad.body.errors.length).toBeGreaterThan(0);
        expect(bad.body.errors[0]).toEqual(expect.objectContaining({ path: expect.any(String), code: expect.any(String), message: expect.any(String) }));
        const notZip = await uploadTo(a, '/themes/check', Buffer.from('this is not a zip file at all'));
        expect(notZip.status).toBe(200);
        expect(notZip.body).toMatchObject({ ok: false, manifest: null, errors: [{ path: '', code: 'invalid_archive' }] });
        const none = await a.agent.post(`${ADMIN}/themes/check`);
        expect([none.status, none.body.code, none.body.field]).toEqual([400, 'required', 'file']);
    });

    it('upload of a bad package is 400 invalid_package with every engine error (code, message, file) and installs nothing', async () => {
        const a = await start();
        const res = await uploadTo(a, '/themes/upload', packTheme('harbor', (files) => void files.push({ path: 'extra/evil.js', content: 'alert(1)' })));
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_package');
        expect(res.body.field).toBe('file');
        expect(res.body.errors.map((e: any) => e.code)).toEqual(expect.arrayContaining([expect.any(String)]));
        expect(res.body.errors.every((e: any) => e.message && typeof e.path === 'string')).toBe(true);
        expect((await a.get('/themes')).body.total).toBe(0);
        const notZip = await uploadTo(a, '/themes/upload', Buffer.from('nope'));
        expect([notZip.status, notZip.body.code, notZip.body.errors[0].code]).toEqual([400, 'invalid_package', 'invalid_archive']);
    });

    it('an installed id is 409 theme_exists without replace; replace with a newer version is 200 and swaps the files; older is 409 theme_newer unless downgrade=1', async () => {
        const a = await start();
        const v1 = (await uploadTo(a, '/themes/upload', packTheme('harbor', withVersion('1.0.0')))).body;
        expect(v1.version).toBe('1.0.0');
        const dup = await uploadTo(a, '/themes/upload', packTheme('harbor', withVersion('1.1.0')));
        expect(dup.status).toBe(409);
        expect(dup.body).toMatchObject({ code: 'theme_exists', installed: { id: 'harbor', version: '1.0.0', source: 'upload' } });
        const up = await uploadTo(a, '/themes/upload?replace=1', packTheme('harbor', withVersion('1.1.0')));
        expect(up.status).toBe(200);
        expect(up.body).toMatchObject({ version: '1.1.0', previousVersion: '1.0.0' });
        expect((await a.get('/themes/harbor')).body.version).toBe('1.1.0');
        const older = await uploadTo(a, '/themes/upload?replace=1', packTheme('harbor', withVersion('1.0.5')));
        expect([older.status, older.body.code]).toEqual([409, 'theme_newer']);
        expect((await a.get('/themes/harbor')).body.version).toBe('1.1.0');
        const down = await uploadTo(a, '/themes/upload?replace=1&downgrade=1', packTheme('harbor', withVersion('1.0.5')));
        expect([down.status, down.body.version]).toEqual([200, '1.0.5']);
        const same = await uploadTo(a, '/themes/upload?replace=true', packTheme('harbor', withVersion('1.0.5')));
        // the same package again changes nothing and is not audited as an update
        expect([same.status, same.body.unchanged]).toEqual([200, true]);
        expect((await a.get('/themes')).body.total).toBe(1);
        expect(h!.audit.filter((e) => String(e.event).startsWith('site.theme.')).map((e) => e.event)).toEqual(['site.theme.install', 'site.theme.update', 'site.theme.update']);
    });

    it('lists paginated as { items, total } with q; a bad page or size is 400', async () => {
        const a = await start();
        for (const id of ['harbor', 'lumen', 'quill']) expect((await uploadTo(a, '/themes/upload', packTheme(id))).status).toBe(201);
        const first = await a.get('/themes?page=1&size=2');
        expect(first.body.total).toBe(3);
        expect(first.body.items.map((t: any) => t.id)).toEqual(['harbor', 'lumen']);
        expect((await a.get('/themes?page=2&size=2')).body.items.map((t: any) => t.id)).toEqual(['quill']);
        expect((await a.get('/themes?q=QUILL')).body).toMatchObject({ total: 1, items: [{ id: 'quill' }] });
        expect((await a.get('/themes?size=0')).status).toBe(400);
        expect((await a.get('/themes?page=x')).status).toBe(400);
    });

    it('removes a theme (204, audited); a missing one is 404; a theme a site uses is 409 theme_in_use with the sites', async () => {
        const a = await start();
        await uploadTo(a, '/themes/upload', packTheme('harbor'));
        await uploadTo(a, '/themes/upload', packTheme('lumen'));
        const site = await a.site({ name: 'Shop', pathPrefix: '/shop' });
        const record = (await h!.plugin.store.getSite(site.id))!;
        await h!.plugin.store.saveSite({ ...record, themeId: 'harbor', themeVersion: '3.1.1', revision: record.revision + 1 }, { create: false });
        const used = await a.del('/themes/harbor');
        expect(used.status).toBe(409);
        expect(used.body).toMatchObject({ code: 'theme_in_use', sites: [{ id: site.id, name: 'Shop' }] });
        expect((await a.get('/themes/harbor')).body).toMatchObject({ sites: [{ id: site.id, name: 'Shop' }], usedBy: 1 });
        expect((await a.get('/themes')).body.items.find((t: any) => t.id === 'harbor').usedBy).toBe(1);
        expect((await a.del('/themes/lumen')).status).toBe(204);
        expect((await a.get('/themes/lumen')).status).toBe(404);
        expect((await a.del('/themes/lumen')).status).toBe(404);
        expect((await a.del('/themes/base')).body.code).toBe('theme_builtin');
        expect(h!.audit.some((e) => e.event === 'site.theme.remove' && e.target === 'theme:lumen')).toBe(true);
    });

    it('a theme that does not exist is 404 on show, files and download; a malformed id too', async () => {
        const a = await start();
        for (const path of ['/themes/nope', '/themes/nope/download', '/themes/NOPE', '/themes/a%20b']) expect((await a.get(path)).status).toBe(404);
    });

    it('the reserved prefixes are the server\'s own: the Console and the mounts of the plugins are read from the server (`server.mounts`), not written in the plugin', async () => {
        const a = await start();
        h!.cli.builder.pluginServices.set('server.mounts', { segments: () => ['api', 'console-x', 'shop-api'] });
        const zip = packTheme('harbor', (files) => {
            const f = files.find((x) => x.path === 'pages/contact.json')!;
            const j = JSON.parse(Buffer.from(f.content as Uint8Array).toString('utf8'));
            j.slug = 'console-x';
            f.content = Buffer.from(JSON.stringify(j));
            const g = files.find((x) => x.path === 'parts/footer-columns.json')!;
            g.content = Buffer.from(Buffer.from(g.content as Uint8Array).toString('utf8').replace('https://example.com/harborstudio/instagram', '/shop-api/orders'));
        });
        const check = (await uploadTo(a, '/themes/check', zip)).body;
        expect(check.errors.map((e: any) => [e.path, e.code]).sort()).toEqual([['pages/contact.json', 'reserved_address'], ['parts/footer-columns.json', 'reserved_address']]);
    });

    it('the same id and version: the same bytes are a no-op (200, unchanged), other bytes are 409 theme_version_exists, a newer version replaces', async () => {
        const a = await start();
        const up = (zip: Buffer) => uploadTo(a, '/themes/upload?replace=1', zip);
        expect((await uploadTo(a, '/themes/upload', packTheme('harbor'))).status).toBe(201);
        const same = await up(packTheme('harbor'));
        expect([same.status, same.body.unchanged]).toEqual([200, true]);
        const other = await up(packTheme('harbor', (files) => {
            files.push({ path: 'css/extra.css', content: Buffer.from('/* more */') } as any);
        }));
        expect([other.status, other.body.code]).toEqual([409, 'theme_version_exists']);
        const newer = await up(packTheme('harbor', withVersion('99.0.0')));
        expect([newer.status, newer.body.version]).toEqual([200, '99.0.0']);
        // the list of the sites that use a theme is a page of its own; the item carries the first ten and the count
        const site = await a.site({ pathPrefix: '/demo' });
        await a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' });
        expect((await a.get('/themes/harbor')).body).toMatchObject({ usedBy: 1, sites: [{ id: site.id }] });
        expect((await a.get('/themes/harbor/sites?page=1&size=1')).body).toMatchObject({ total: 1, items: [{ id: site.id }] });
        const inUse = await a.del('/themes/harbor');
        expect([inUse.status, inUse.body.code, inUse.body.total]).toEqual([409, 'theme_in_use', 1]);
        // downloading packs the stored files again: a theme the engine accepts, with the same id and version
        const dl = await a.agent.get(`${ADMIN}/themes/harbor/download`).buffer(true).parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        expect([dl.status, (dl.body as Buffer).subarray(0, 2).toString('latin1')]).toEqual([200, 'PK']);
        const checked = await uploadTo(a, '/themes/check', dl.body as Buffer);
        expect([checked.body.ok, checked.body.manifest.id, checked.body.manifest.version]).toEqual([true, 'harbor', '99.0.0']);
    });

    it('removing a theme and applying it at the same moment: the site never ends up on a theme that is gone', async () => {
        const a = await start();
        await uploadTo(a, '/themes/upload', packTheme('harbor'));
        const site = await a.site({ pathPrefix: '/demo' });
        const results = await Promise.all([a.del('/themes/harbor'), a.post(`/sites/${site.id}/theme`, { themeId: 'harbor' })]);
        const themeNow = (await a.get(`/sites/${site.id}`)).body.themeId;
        const installed = (await a.get('/themes/harbor')).status === 200;
        // either the apply won (the theme stays, the delete is 409) or the delete won (the apply is 400/409): never a site on a missing theme
        expect(themeNow === 'harbor' ? installed : true).toBe(true);
        expect(results.map((r) => r.status).some((s) => s >= 400)).toBe(themeNow === 'harbor' || !installed);
    });

    it('the reserved check resolves the address as a browser does: dot segments, escapes, backslashes and double slashes', async () => {
        const { isReservedAddress } = await import('../../plugins/site/theme-apply');
        for (const url of ['/api/x', '/./api/x', '/x/../api/v1/qd/site', '/%2e/qd/admin', '/%2e%2e/api', '/\\api', '/a/%2e%2e/%2e%2e/ws', '/API/x', '/%61pi/x']) expect(isReservedAddress(url), url).toBe(true);
        for (const url of ['/', '/about', '/about/../contact', '/apiary', '/x?next=/api', '/x#/qd', '/a/./b']) expect(isReservedAddress(url), url).toBe(false);
        expect(isReservedAddress('/blog', ['blog'])).toBe(true);
    });

    it('apply and add check the address again: a theme stored with a page under a reserved prefix is refused at use (409 reserved_address), and a site at / does not take the prefix of another site', async () => {
        const a = await start();
        // stored directly (the install check would have refused it): the second check is what protects apply
        const bytes = packTheme('harbor', (files, manifest) => {
            void manifest;
            const f = files.find((x) => x.path === 'pages/contact.json')!;
            const j = JSON.parse(Buffer.from(f.content as Uint8Array).toString('utf8'));
            j.slug = 'api';
            f.content = Buffer.from(JSON.stringify(j));
        });
        const service: any = (h!.plugin as any).service;
        const archive = (await import('../../plugins/site/theme-archive')).readArchive(bytes);
        const { createRequire } = await import('module');
        const { readThemePackage } = createRequire(`${__dirname}/../../plugins/site/package.json`)('@qodalis/site-engine');
        const read = readThemePackage(archive.files, { packedSize: archive.packedSize });
        expect(read.errors).toEqual([]);
        await service.themes.install(read.manifest, archive.files, bytes, { name: 'test', can: () => true }, { source: 'upload' });
        const site = await a.site({ pathPrefix: '/demo' });
        const added = await a.post(`/sites/${site.id}/theme/add`, { themeId: 'harbor', pages: ['contact'] });
        expect([added.status, added.body.code]).toEqual([409, 'reserved_address']);
        const created = await a.agent.post(`${ADMIN}/sites`).send({ name: 'X', pathPrefix: '/x', themeId: 'harbor', pages: ['contact'] });
        expect([created.status, created.body.code]).toEqual([409, 'reserved_address']);
        expect((await uploadTo(a, '/themes/upload?replace=1', packTheme('harbor', withVersion('9.0.0')))).status).toBe(200);
        // a site at the root: the pages added cannot be named like the prefix of another site
        await a.agent.put(`${ADMIN}/sites/${site.id}`).send({ pathPrefix: '/contact' });
        const root = await a.site({ name: 'Root', pathPrefix: '' });
        const ok = await a.post(`/sites/${root.id}/theme/add`, { themeId: 'harbor', pages: ['contact'] });
        expect([ok.status, ok.body.pages?.[0]?.slug]).toEqual([201, 'contact-2']);
    });

    it('refuses a package whose page address or link target is under a reserved prefix of the server (reserved_address)', async () => {
        const a = await start();
        const mutate = (edit: (files: any[], m: any) => void) => packTheme('harbor', edit);
        const jsonOf = (f: any) => JSON.parse(Buffer.from(f.content).toString('utf8'));
        const bad = [
            mutate((files) => {
                const f = files.find((x) => x.path === 'pages/contact.json')!;
                const j = jsonOf(f);
                j.slug = 'api';
                f.content = Buffer.from(JSON.stringify(j));
            }),
            mutate((files) => {
                const f = files.find((x) => x.path === 'parts/footer-columns.json')!;
                const j = JSON.parse(Buffer.from(f.content as Uint8Array).toString('utf8'));
                const first = JSON.stringify(j).match(/"url":"[^"]*"/)![0];
                f.content = Buffer.from(JSON.stringify(j).replace(first, '"url":"/api/v1/qd/users"'));
            }),
        ];
        for (const zip of bad) {
            const check = (await uploadTo(a, '/themes/check', zip)).body;
            expect(check.ok).toBe(false);
            expect(check.errors.map((e: any) => e.code)).toContain('reserved_address');
            const up = await uploadTo(a, '/themes/upload', zip);
            expect([up.status, up.body.code]).toEqual([400, 'invalid_package']);
        }
    });
});

d('themes: the themeScripts policy', () => {
    it('deny: the install says the scripts do not run; the item has scriptsActive false; the package is unchanged', async () => {
        h = await startSite('memory', { configure: (b) => void b.themeScripts('deny') });
        const a = api(h);
        const bytes = packTheme('harbor');
        const res = await uploadTo(a, '/themes/upload', bytes);
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ hasScripts: true, scriptsActive: false });
        expect(res.body.notes[0]).toMatch(/themeScripts: deny/);
        expect(Buffer.compare(Buffer.from((await a.agent.get(`${ADMIN}/themes/harbor/download`).buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (x: Buffer) => c.push(x)); r.on('end', () => cb(null, Buffer.concat(c))); })).body), bytes)).toBe(0);
    });
    it('deny: a preview of the theme has no script, says so, and its script address is not served', async () => {
        h = await startSite('memory', { configure: (b) => void b.themeScripts('deny') });
        const a = api(h);
        await uploadTo(a, '/themes/upload', packTheme('harbor'));
        const site = await a.site({ pathPrefix: '/demo' });
        const shown = await a.post(`/sites/${site.id}/preview`, { pageId: site.homePageId, themeId: 'harbor' });
        expect(shown.status).toBe(200);
        expect(shown.body.html).not.toMatch(/<script[^>]+src=/);
        expect([shown.body.scripts, shown.body.sandbox]).toEqual(['off', '']);
        expect(shown.body.notes[0]).toMatch(/themeScripts: deny/);
        const hash = (await a.get('/themes/harbor')).body.files.find((f: any) => f.path === 'js/harbor.js').hash;
        expect((await a.agent.get(`/api/qd/site/public/theme-scripts/harbor/${hash}/harbor.js`)).status).toBe(404);
    });
    it('official: an uploaded theme with scripts does not run them', async () => {
        h = await startSite('memory', { configure: (b) => void b.themeScripts('official') });
        const res = await uploadTo(api(h), '/themes/upload', packTheme('harbor'));
        expect(res.body.scriptsActive).toBe(false);
    });
    it('allow (the default): the scripts run', async () => {
        h = await startSite('memory');
        const res = await uploadTo(api(h), '/themes/upload', packTheme('harbor'));
        expect(res.body.scriptsActive).toBe(true);
        expect(res.body.notes).toBeUndefined();
    });
});
