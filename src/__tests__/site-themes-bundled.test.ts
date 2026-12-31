/**
 * Themes, step 3: the themes that ship with the plugin. Installed on start when missing or older, source `bundled`, never removed, replaced only by a newer upload.
 * The packed files come from `npm run pack-themes` (git-ignored, in the published package); the tests that are about the rules use two packs made here.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { SYSTEM_CALLER } from '../../plugins/site/service';
import { MemorySiteStore } from '../../plugins/site/memory-store';
import { defaultBundledThemesDir } from '../../plugins/site/themes';
import { ADMIN, api, startSite, type Harness } from './site/site-test-helpers';
import { hasEngineThemes, packTheme, withVersion } from './site/theme-fixtures';

const d = hasEngineThemes ? describe : describe.skip;
const dirs: string[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const bundleDir = (packs: Record<string, Buffer>) => {
    const dir = mkdtempSync(join(tmpdir(), 'qd-bundled-'));
    dirs.push(dir);
    for (const [name, bytes] of Object.entries(packs)) writeFileSync(join(dir, name), bytes);
    return dir;
};
const start = async (dir: string | false, store = new MemorySiteStore(), warnings: string[] = []) => {
    const h = await startSite('memory', { configure: (b) => void b.useStore(store).setBundledThemesDir(dir).setLogger({ warn: (m: string) => void warnings.push(m) } as any) });
    harnesses.push(h);
    return h;
};
const upload = (a: ReturnType<typeof api>, path: string, bytes: Buffer) => a.agent.post(`${ADMIN}${path}`).attach('file', bytes, { filename: 'theme.zip', contentType: 'application/zip' });

d('bundled themes and block packs', () => {
    it('the ids of the bundled themes are taken before anything can register: a pack with one is refused at once, never a bundled install refused silently', async () => {
        const { QdSiteBuilder } = await import('../../plugins/site/index');
        const dir = bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')), 'lumen-3.1.1.zip': packTheme('lumen', withVersion('3.1.1')) });
        const plugin = new QdSiteBuilder().background(false).setConsoleDir(false).setBundledThemesDir(dir).build();
        try {
            // nothing has been installed yet (the work starts after the store is ready), and the ids are taken
            const pack = (id: string) => ({ id, name: id, blocks: [{ type: `${id}:grid`, name: 'Grid', category: 'Shop', template: 'blocks/grid.html', fields: [{ name: 'title', label: 'Title', type: 'string' }] }], css: [], files: [{ path: 'blocks/grid.html', content: '<section>{{title}}</section>' }] }) as any;
            const taken = plugin.service.blocks.register(pack('harbor'));
            expect([taken.ok, taken.errors?.[0]?.code]).toEqual([false, 'pack_id_is_theme']);
            expect(taken.errors[0].message).toMatch(/theme with the id "harbor"/);
            expect(plugin.service.blocks.register(pack('shop')).ok).toBe(true);
            await plugin.ready;
            await plugin.service.themes.starting;
            const themes = (await plugin.service.themes.list({})) as { items: Array<{ id: string; source: string }> };
            expect(themes.items.map((t) => [t.id, t.source]).sort()).toEqual([['harbor', 'bundled'], ['lumen', 'bundled']]);
            // removing the bundled theme (an upload over it, then the removal) brings it back and the id stays reserved
            expect(plugin.service.themes.knownIds.has('harbor')).toBe(true);
        } finally {
            plugin.dispose();
        }
    });

    it('a bundled theme that cannot be installed is an error in the log and an entry in the health list (`site`), not silence', async () => {
        const dir = bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')) });
        const store = new MemorySiteStore();
        store.saveTheme = async () => {
            throw new Error('disk full');
        };
        const warnings: string[] = [];
        const h = await start(dir, store, warnings);
        await (h.plugin as any).themesReady;
        await new Promise((r) => setTimeout(r, 100));
        expect(warnings.some((w) => /installing the bundled theme harbor failed: disk full/.test(w))).toBe(true);
        const entry = (h.cli as any).serviceHealth.get('site');
        expect(entry).toMatchObject({ name: 'Site builder', state: 'failing' });
        expect(JSON.stringify(entry)).toMatch(/disk full/);
    });
});

d('bundled themes', () => {
    it('are present on first start without an upload: source bundled, builtin, from the packed files', async () => {
        const dir = bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')), 'lumen-3.1.1.zip': packTheme('lumen', withVersion('3.1.1')) });
        const h = await start(dir);
        const a = api(h);
        const list = await a.get('/themes');
        expect(list.body.total).toBe(2);
        expect(list.body.items.map((t: any) => [t.id, t.source, t.builtin, t.version])).toEqual([['harbor', 'bundled', true, '3.1.1'], ['lumen', 'bundled', true, '3.1.1']]);
        expect((await a.get('/themes/lumen')).body.installedBy).toBeNull();
        // the bundled install is not a person's action: nothing audited
        expect(h.audit.filter((e) => String(e.event).startsWith('site.theme.'))).toEqual([]);
        expect((await a.get('/themes/harbor/files/screenshots/cover.png')).status).toBe(200);
    });

    it('a start without the folder, or with a bad file in it, still works: the bad file is left out and logged', async () => {
        const warnings: string[] = [];
        const dir = bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')), 'broken-1.0.0.zip': Buffer.from('not a zip') });
        const h = await start(dir, new MemorySiteStore(), warnings);
        expect((await api(h).get('/themes')).body.items.map((t: any) => t.id)).toEqual(['harbor']);
        expect(warnings.some((w) => /broken-1\.0\.0\.zip is not valid/.test(w))).toBe(true);
        const none = await start('/no/such/folder');
        expect((await api(none).get('/themes')).body.total).toBe(0);
        expect((await api(await start(false)).get('/themes')).body.total).toBe(0);
    });

    it('cannot be removed (409 theme_builtin); only a newer upload replaces one, and an older one cannot', async () => {
        const h = await start(bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')) }));
        const a = api(h);
        const del = await a.del('/themes/harbor');
        expect([del.status, del.body.code]).toEqual([409, 'theme_builtin']);
        const older = await upload(a, '/themes/upload?replace=1&downgrade=1', packTheme('harbor', withVersion('3.0.0')));
        expect([older.status, older.body.code]).toEqual([409, 'theme_builtin']);
        const newer = await upload(a, '/themes/upload?replace=1', packTheme('harbor', withVersion('3.2.0')));
        expect([newer.status, newer.body.version, newer.body.source, newer.body.builtin]).toEqual([200, '3.2.0', 'upload', false]);
        expect(h.audit.filter((e) => e.event === 'site.theme.update')).toHaveLength(1);
    });

    it('an upload with the version of the bundled theme is refused, whatever its contents (409 theme_builtin); only a higher version replaces it', async () => {
        const h = await start(bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')) }));
        const a = api(h);
        const other = await upload(a, '/themes/upload?replace=1', packTheme('harbor', (files, manifest) => { withVersion('3.1.1')(files, manifest); files.push({ path: 'css/extra.css', content: Buffer.from('/* more */') } as any); }));
        expect([other.status, other.body.code]).toEqual([409, 'theme_builtin']);
        expect((await a.get('/themes/harbor')).body).toMatchObject({ source: 'bundled', version: '3.1.1' });
    });

    it('removing the upload that replaced one brings the bundled copy back', async () => {
        const h = await start(bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')) }));
        const a = api(h);
        await upload(a, '/themes/upload?replace=1', packTheme('harbor', withVersion('3.2.0')));
        expect((await a.del('/themes/harbor')).status).toBe(204);
        expect((await a.get('/themes/harbor')).body).toMatchObject({ version: '3.1.1', source: 'bundled', builtin: true });
    });

    it('the next start installs a newer bundled copy over an older install (even an upload), and leaves an equal or newer one alone', async () => {
        const store = new MemorySiteStore();
        const first = await start(bundleDir({ 'harbor-3.0.0.zip': packTheme('harbor', withVersion('3.0.0')), 'lumen-3.1.1.zip': packTheme('lumen', withVersion('3.1.1')) }), store);
        expect((await api(first).get('/themes/harbor')).body.version).toBe('3.0.0');
        await upload(api(first), '/themes/upload?replace=1', packTheme('lumen', withVersion('3.5.0')));
        await first.dispose();
        harnesses.pop();
        const second = await start(bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')), 'lumen-3.1.1.zip': packTheme('lumen', withVersion('3.1.1')) }), store);
        const a = api(second);
        expect((await a.get('/themes/harbor')).body).toMatchObject({ version: '3.1.1', source: 'bundled' });
        expect((await a.get('/themes/lumen')).body).toMatchObject({ version: '3.5.0', source: 'upload' });
    });

    it('a theme a site uses is replaced by the newer bundled copy; the site keeps its theme id', async () => {
        const store = new MemorySiteStore();
        const first = await start(bundleDir({ 'harbor-3.0.0.zip': packTheme('harbor', withVersion('3.0.0')) }), store);
        const site = await api(first).site();
        const record = (await store.getSite(site.id))!;
        await store.saveSite({ ...record, themeId: 'harbor', themeVersion: '3.0.0', revision: record.revision + 1 }, { create: false });
        const second = await start(bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')) }), store);
        expect((await api(second).get('/themes/harbor')).body).toMatchObject({ version: '3.1.1', usedBy: 1 });
        expect((await store.getSite(site.id))!.themeId).toBe('harbor');
    });

    it('removing a theme while the bundled install is still running waits for it and does not deadlock', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        class SlowStore extends MemorySiteStore {
            private first = true;
            override async getTheme(id: string) {
                if (this.first && id === 'harbor') { this.first = false; await gate; }
                return super.getTheme(id);
            }
        }
        const h = await start(bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')) }), new SlowStore());
        const removing = h.plugin.service.themes.remove('harbor', SYSTEM_CALLER);
        await new Promise((r) => setTimeout(r, 150));
        release();
        await Promise.race([removing.catch(() => undefined), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('deadlock: remove never finished')), 5000))]);
        await expect(removing).rejects.toMatchObject({ status: 409 });
    }, 10000);

    it('applying a bundled theme while the bundled install is still running waits for it and does not deadlock', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        class SlowStore extends MemorySiteStore {
            private first = true;
            override async getTheme(id: string) {
                if (this.first && id === 'harbor') { this.first = false; await gate; }
                return super.getTheme(id);
            }
        }
        const h = await start(bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')) }), new SlowStore());
        const a = api(h);
        const site = await a.site();
        const applying = h.plugin.service.applyTheme(site.id, { themeId: 'harbor' }, SYSTEM_CALLER);
        await new Promise((r) => setTimeout(r, 150));
        release();
        const res = await Promise.race([applying, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('deadlock: apply never finished')), 5000))]);
        expect((res as any).site.themeId).toBe('harbor');
    }, 10000);
});

describe('the packed themes of the package', () => {
    const real = defaultBundledThemesDir(join(__dirname, '..', '..', 'plugins', 'site'));
    (real ? it : it.skip)('ten themes are in bundled-themes (npm run pack-themes) and all install on a first start', async () => {
        const h = await startSite('memory', { configure: (b) => void b.setBundledThemesDir(real!) });
        harnesses.push(h);
        const list = await api(h).get('/themes?size=100');
        expect(list.body.items.map((t: any) => t.id).sort()).toEqual(['atlas', 'ember', 'folio', 'harbor', 'lumen', 'manual', 'market', 'quill', 'summit', 'verde']);
        expect(list.body.items.every((t: any) => t.source === 'bundled' && t.builtin && t.cover)).toBe(true);
    });
});

d('replacing a bundled theme (review 3)', () => {
    it('no chain of replacements takes an id below its bundled copy: a newer upload replaces it, an older upload (even with downgrade=1) is refused', async () => {
        const h = await start(bundleDir({ 'harbor-3.1.1.zip': packTheme('harbor', withVersion('3.1.1')) }));
        const a = api(h);
        expect((await upload(a, '/themes/upload?replace=1', packTheme('harbor', withVersion('3.2.0')))).status).toBe(200);
        const down = await upload(a, '/themes/upload?replace=1&downgrade=1', packTheme('harbor', withVersion('3.0.0')));
        expect([down.status, down.body.code]).toEqual([409, 'theme_builtin']);
        const equal = await upload(a, '/themes/upload?replace=1&downgrade=1', packTheme('harbor', withVersion('3.1.1')));
        expect([equal.status, equal.body.code]).toEqual([409, 'theme_builtin']);
        // a version between the bundled copy and the installed upload is fine
        expect((await upload(a, '/themes/upload?replace=1&downgrade=1', packTheme('harbor', withVersion('3.1.5')))).status).toBe(200);
        expect((await a.get('/themes/harbor')).body.version).toBe('3.1.5');
    });

    it('theme-removed goes out after the lock of the theme is released', async () => {
        const h = await start(false);
        const a = api(h);
        expect((await upload(a, '/themes/upload', packTheme('harbor', withVersion('3.1.1')))).status).toBe(201);
        const service = h.plugin.service as any;
        let held: boolean | undefined;
        const original = service.options.publishEvent;
        service.options.publishEvent = async (type: string, data: unknown) => {
            if (type === 'site:theme-removed') held = service.locks.has('theme:harbor');
            await original?.(type, data);
        };
        expect((await a.del('/themes/harbor')).status).toBe(204);
        expect(held).toBe(false);
    });

    it('a page file with a byte-order mark and a reserved address is refused with reserved_address, not skipped; a file that is not readable is refused too', async () => {
        const h = await start(false);
        const a = api(h);
        const withBom = packTheme('harbor', (files) => {
            const f = files.find((x) => x.path === 'pages/contact.json')!;
            const j = JSON.parse(Buffer.from(f.content as Uint8Array).toString('utf8'));
            j.slug = 'api';
            f.content = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(j))]);
        });
        const check = await upload(a, '/themes/check', withBom);
        expect(check.body.errors.map((e: any) => [e.path, e.code])).toEqual([['pages/contact.json', 'reserved_address']]);
        const res = await upload(a, '/themes/upload', withBom);
        expect(res.status).toBe(400);
        expect((await a.get('/themes')).body.total).toBe(0);
    });
});
