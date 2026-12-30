/** `site themes ...`: list, show, install, download, rm, apply, preview, export; success, validation error, permission refusal, not found, --yes. */
import { describe, expect, it } from 'vitest';
import { cleanup, json } from './site/commands-helpers';
import { hasEngineThemes, packTheme } from './site/theme-fixtures';
import type { FileService } from './../filesystem/file-service';

const t = cleanup();
const d = hasEngineThemes ? describe : describe.skip;
const READER = ['commands:execute', 'site:read'];
const files = (h: { cli: { builder: { pluginServices: { get(name: string): unknown } } } }) => h.cli.builder.pluginServices.get('filesystem.files') as FileService;
const put = async (h: Parameters<typeof files>[0], path: string, content: Buffer) => {
    await files(h).provider.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', true);
    await files(h).provider.writeFile(path, content);
};

d('site themes', () => {
    it('install from Files, list, show, apply, preview, export, rm, with the guards', async () => {
        const { h, run, a, site, about } = await t.start();
        await put(h, '/themes/harbor.zip', packTheme('harbor'));
        // install
        expect((await run('site themes install')).plain).toMatch(/usage: site themes install <file>/);
        expect((await run('site themes install /themes/none.zip')).plain).toMatch(/file not found/);
        await put(h, '/themes/bad.zip', Buffer.from('not a zip'));
        expect((await run('site themes install /themes/bad.zip')).plain).toMatch(/not valid|invalid/i);
        const ok = await run('site themes install /themes/harbor.zip');
        expect(ok.plain).toMatch(/Theme "Harbor" .* installed/);
        expect((await run('site themes install /themes/harbor.zip')).plain).toMatch(/is installed/);
        expect((await run('site themes install /themes/harbor.zip --replace')).plain).toMatch(/updated from/);
        // list and show
        const list = json((await run('site themes list --json')).text);
        expect(list.items.map((x: any) => x.id)).toEqual(['harbor']);
        expect((await run('site themes list')).plain).toMatch(/harbor/);
        expect((await run('site themes list --q nothing')).plain).toMatch(/No themes installed/);
        expect((await run('site themes list --size 0')).plain).toMatch(/size must be/);
        expect((await run('site themes show harbor')).plain).toMatch(/Harbor/);
        expect(json((await run('site themes show harbor --json')).text)).toMatchObject({ id: 'harbor', source: 'upload' });
        expect((await run('site themes show nope')).plain).toMatch(/theme not found/);
        // apply
        expect((await run('site themes apply Demo harbor --scheme nope')).plain).toMatch(/scheme/i);
        const applied = await run('site themes apply Demo harbor --scheme pine');
        expect(applied.plain).toMatch(/Theme harbor is on "Demo"/);
        expect((await a.get(`/sites/${site.id}`)).body).toMatchObject({ themeId: 'harbor', themeScheme: 'pine' });
        expect((await run('site themes apply Demo nope')).plain).toMatch(/unknown|not found|theme/i);
        expect((await run('site themes apply Demo')).plain).toMatch(/usage: site themes apply/);
        // add ready pages and sections
        expect((await run('site themes add Demo harbor')).plain).toMatch(/name at least one page or section/);
        expect((await run('site themes add Demo harbor --pages nope')).plain).toMatch(/no page "nope"/);
        const added = await run('site themes add Demo harbor --pages pricing --sections cta-band');
        expect(added.plain).toMatch(/Added 1 page\(s\) and 1 section\(s\)/);
        expect((await run('site themes apply Demo harbor --keep-tokens --keep-chrome --pages contact')).plain).toMatch(/Added 1 page/);
        // the theme is in use
        const guard = await run('site themes rm harbor');
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would remove the theme harbor/);
        expect((await run('site themes rm harbor --yes')).plain).toMatch(/used by 1 site/);
        // preview
        const preview = await run(`site themes preview Demo ${about.id} harbor`);
        expect(preview.plain).toMatch(/<html|<!doctype/i);
        expect(json((await run(`site themes preview Demo ${about.id} --json`)).text)).toHaveProperty('html');
        // export, download address
        expect((await run('site themes export Demo my-look')).plain).toMatch(/usage: site themes export/);
        const exported = await run('site themes export Demo my-look --name "My look" --author Me --pages /,/about');
        expect(exported.plain).toMatch(/saved as the theme "My look" 1\.0\.0 \(installed\)/);
        expect((await run('site themes download my-look')).plain.trim()).toBe('/api/v1/qd/site/themes/my-look/download');
        expect((await run('site themes download nope')).plain).toMatch(/theme not found/);
        expect((await run('site themes export Demo my-look --name "My look" --author Me')).plain).toMatch(/is installed/);
        // rm: the one that nothing uses
        expect((await run('site themes rm my-look --yes')).plain).toMatch(/Theme my-look removed/);
        expect((await run('site themes rm my-look --yes')).plain).toMatch(/theme not found/);
        expect((await run('site themes rm')).plain).toMatch(/usage: site themes rm/);
    });

    it('permissions: reads need site:read; install, download and rm need site:themes; apply site:design; export both', async () => {
        const { h, run } = await t.start();
        await put(h, '/themes/harbor.zip', packTheme('harbor'));
        const tokens = await t.protectServer(h, {
            reader: READER,
            themes: [...READER, 'site:themes', 'files:read'],
            designer: [...READER, 'site:design'],
            both: [...READER, 'site:design', 'site:themes', 'files:read'],
        });
        const refused = async (line: string, token: string, perm: string) => {
            const res = await run(line, token);
            expect(res.plain + JSON.stringify(res.body), line).toMatch(new RegExp(perm));
        };
        await refused('site themes install /themes/harbor.zip', tokens.reader, 'site:themes');
        expect((await run('site themes install /themes/harbor.zip', tokens.themes)).plain).toMatch(/installed/);
        expect((await run('site themes list', tokens.reader)).exitCode).toBe(0);
        expect((await run('site themes show harbor', tokens.reader)).exitCode).toBe(0);
        await refused('site themes download harbor', tokens.reader, 'site:themes');
        await refused('site themes rm harbor --yes', tokens.reader, 'site:themes');
        await refused('site themes apply Demo harbor', tokens.reader, 'site:design');
        expect((await run('site themes apply Demo harbor', tokens.designer)).plain).toMatch(/is on "Demo"/);
        await refused('site themes export Demo x-copy --name X --author Me', tokens.designer, 'site:themes');
        await refused('site themes export Demo x-copy --name X --author Me', tokens.themes, 'site:design');
        expect((await run('site themes export Demo x-copy --name X --author Me', tokens.both)).plain).toMatch(/saved as the theme/);
    });
});
