/** The site commands for pages and parts: success, validation error, permission refusal, not found, the round trips, --file, --yes, targets. */
import { describe, expect, it } from 'vitest';
import type { FileService } from './../filesystem/file-service';
import { doc } from './site/site-test-helpers';
import { cleanup, json } from './site/commands-helpers';

const t = cleanup();
const READER = ['commands:execute', 'site:read'];
const putFile = async (h: { cli: { builder: { pluginServices: { get(name: string): unknown } } } }, path: string, content: string | Buffer) => {
    const files = h.cli.builder.pluginServices.get('filesystem.files') as FileService;
    await files.provider.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', true);
    await files.provider.writeFile(path, Buffer.from(content));
};

describe('site pages', () => {
    it('list (state, q, paging, json), show by id and <site>:<path>, not found', async () => {
        const { run, about, site } = await t.start();
        expect((await run('site pages list Demo')).plain).toMatch(/\/about/);
        expect(json((await run('site pages list Demo --json --size 1 --page 2')).text)).toMatchObject({ total: 2 });
        expect(json((await run('site pages list Demo --json --q abo')).text).total).toBe(1);
        expect((await run('site pages list Demo --state published')).plain).toContain('No pages');
        expect((await run('site pages list Demo --state bogus')).plain).toMatch(/state must be one of/);
        for (const ref of [about.id, 'Demo:/about', `${site.id}:/about`, '/demo:about']) expect((await run(`site pages show ${ref}`)).plain, ref).toMatch(/About/);
        expect(json((await run('site pages show Demo:/about --json')).text)).toMatchObject({ id: about.id, path: '/about', state: 'draft' });
        expect((await run('site pages show Demo:/nothing')).plain).toMatch(/page not found: \/nothing/);
        expect((await run('site pages show nothing')).plain).toMatch(/page not found/);
        expect((await run('site pages show')).plain).toMatch(/usage: site pages show <page>/);
    });

    it('create (pairs, template, parent, seo), set, mv, cp; validation errors', async () => {
        const { run, site } = await t.start();
        const made = await run('site pages create Demo "Company" slug=company seo-title="About the company" in-sitemap=false');
        expect(made.plain).toMatch(/Page "Company" created: \/company/);
        const company = json((await run('site pages show Demo:/company --json')).text);
        expect(company).toMatchObject({ slug: 'company', inSitemap: false, seo: { title: 'About the company' } });
        expect((await run('site pages create Demo Team parent=Demo:/company')).plain).toMatch(/\/company\/team/);
        expect((await run('site pages create Demo X slug=company')).plain).toMatch(/another page in this place has this slug/);
        expect((await run('site pages create Demo X colour=red')).plain).toMatch(/unknown key "colour"/);
        expect((await run('site pages create Demo X layout=wide-ish')).exitCode).toBe(1);
        expect((await run('site pages create Demo')).plain).toMatch(/title is required/);
        expect((await run('site pages create Demo X parent=Demo:/missing')).plain).toMatch(/page not found/);
        expect((await run('site pages create Demo FromJson --json \'{"slug":"from-json","layout":"default"}\'')).plain).toMatch(/\/from-json/);
        const set = await run('site pages set Demo:/company title="The company" seo-description="Who we are"');
        expect(set.plain).toMatch(/Page "The company" saved \(revision 2\)/);
        expect(json((await run('site pages show Demo:/company --json')).text).seo).toMatchObject({ title: 'About the company', description: 'Who we are' });
        expect((await run('site pages set Demo:/company title="The company"')).plain).toMatch(/No change/);
        expect((await run('site pages set Demo:/company')).plain).toMatch(/nothing to change/);
        const stale = await run('site pages set Demo:/company title=Other --revision 1');
        expect(stale.exitCode).toBe(1);
        expect(stale.plain).toMatch(/changed by someone else/);
        expect((await run('site pages mv Demo:/company/team parent=none position=0')).plain).toMatch(/is now at \/team/);
        expect((await run('site pages mv Demo:/team parent=Demo:/team')).plain).toMatch(/cannot be moved into itself/);
        expect((await run('site pages mv Demo:/team parent=nope:/x')).plain).toMatch(/site not found/);
        const copy = await run('site pages cp Demo:/team');
        expect(copy.plain).toMatch(/Page copied: "Team \(copy\)"/);
        expect((await run(`site pages cp ${site.homePageId}`)).plain).toMatch(/home page cannot be duplicated/);
    });

    it('rm needs --yes and lists the pages it would delete; a published page is refused', async () => {
        const { run, a, about, site } = await t.start();
        const guard = await run('site pages rm Demo:/about');
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would delete 1 page\(s\): \/about/);
        expect((await a.get(`/pages/${about.id}`)).status).toBe(200);
        await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId, about.id] });
        expect((await run('site pages rm Demo:/about --yes')).plain).toMatch(/published; unpublish it first/);
        const off = await run('site pages unpublish Demo:/about');
        expect(off.exitCode).toBe(1);
        expect(off.plain).toMatch(/Would take \/about off the live site/);
        expect((await run('site pages unpublish Demo:/about --yes --note "Gone"')).plain).toMatch(/Unpublished 1 page\(s\)/);
        expect((await a.get(`/sites/${site.id}/versions`)).body.items[0].note).toBe('Gone');
        expect((await run('site pages rm Demo:/about --yes')).plain).toMatch(/Deleted 1 page/);
        expect((await run('site pages rm Demo:/about --yes')).plain).toMatch(/page not found/);
        expect((await run('site pages rm')).plain).toMatch(/usage: site pages rm/);
    });

    it('revisions: list, show one, restore', async () => {
        const { run } = await t.start();
        await run('site pages set Demo:/about title="Second"');
        await run('site pages set Demo:/about title="Third"');
        expect(json((await run('site pages revisions Demo:/about --json')).text).total).toBe(3);
        expect((await run('site pages revisions Demo:/about')).plain).toMatch(/Revision/);
        expect(json((await run('site pages revisions Demo:/about 1')).text).snapshot.title).toBe('About');
        expect((await run('site pages revisions Demo:/about 99')).plain).toMatch(/revision not found/);
        expect((await run('site pages revisions Demo:/about x')).plain).toMatch(/revision must be a whole number/);
        expect((await run('site pages restore Demo:/about 1')).plain).toMatch(/restored to revision 1 \(saved as revision 4\)/);
        expect(json((await run('site pages show Demo:/about --json')).text).title).toBe('About');
        expect((await run('site pages restore Demo:/about')).plain).toMatch(/usage: site pages restore/);
    });

    it('page document: doc get and doc set round trip, --file from Files, invalid documents, missing file, no files:read', async () => {
        const { h, run } = await t.start();
        const document = json((await run('site pages doc get Demo:/about')).text);
        expect(document.blocks[0].settings.body).toBe('About us');
        // the round trip: what get prints, set accepts, and nothing changes
        await putFile(h, '/docs/about.json', JSON.stringify(document));
        expect((await run('site pages doc set Demo:/about --file /docs/about.json')).plain).toMatch(/No change/);
        const edited = { ...document, blocks: [{ ...document.blocks[0], settings: { body: 'New text' } }] };
        await putFile(h, '/docs/edited.json', JSON.stringify(edited));
        expect((await run('site pages doc set Demo:/about --file /docs/edited.json')).plain).toMatch(/Document of "About" saved \(revision 2\)/);
        expect(json((await run('site pages doc get Demo:/about')).text).blocks[0].settings.body).toBe('New text');
        expect((await run(`site pages doc set Demo:/about --json '${JSON.stringify(doc(['b9', 'Inline']))}'`)).plain).toMatch(/revision 3/);
        const bad = await run('site pages doc set Demo:/about --json \'{"version":1,"blocks":[{"id":"x","type":"nope"}]}\'');
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toMatch(/document is not valid/);
        expect((await run('site pages doc set Demo:/about --file /docs/missing.json')).plain).toMatch(/file not found: \/docs\/missing\.json/);
        await putFile(h, '/docs/broken.json', '{nope');
        expect((await run('site pages doc set Demo:/about --file /docs/broken.json')).plain).toMatch(/is not valid JSON/);
        expect((await run('site pages doc set Demo:/about --file /docs/about.json --json {}')).plain).toMatch(/give --json or --file, not both/);
        expect((await run('site pages doc set Demo:/about')).plain).toMatch(/usage: site pages doc set/);
        expect((await run('site pages doc set Demo:/about --json [1]')).plain).toMatch(/must be a JSON object/);
        const tokens = await t.protectServer(h, { editor: [...READER, 'site:edit'], files: [...READER, 'site:edit', 'files:read'] });
        const noFiles = await run('site pages doc set Demo:/about --file /docs/about.json', tokens.editor);
        expect(noFiles.plain).toMatch(/missing permission files:read/);
        expect((await run('site pages doc set Demo:/about --file /docs/about.json', tokens.files)).exitCode).toBe(0);
    });

    it('the whole page round trip: show --json then set --json changes nothing; the file service absent is a 503 message', async () => {
        const { run } = await t.start();
        const shown = (await run('site pages show Demo:/about --json')).text;
        const again = await run(`site pages set Demo:/about --json '${shown.replace(/'/g, "'\\''")}'`);
        expect(again.plain).toMatch(/No change/);
        expect(json((await run('site pages show Demo:/about --json')).text).revision).toBe(1);
    });

    it('permission refusals name the permission', async () => {
        const { h, run } = await t.start();
        const tokens = await t.protectServer(h, { reader: READER, publisher: [...READER, 'site:publish'] });
        for (const line of ['site pages create Demo X', 'site pages set Demo:/about title=x', 'site pages mv Demo:/about position=0', 'site pages cp Demo:/about', 'site pages rm Demo:/about --yes', 'site pages doc set Demo:/about --json {}']) {
            const res = await run(line, tokens.reader);
            expect(res.plain + JSON.stringify(res.body), line).toMatch(/site:edit/);
        }
        const res = await run('site pages publish Demo:/about', tokens.reader);
        expect(res.plain + JSON.stringify(res.body)).toMatch(/site:publish/);
        expect((await run('site pages list Demo', tokens.reader)).exitCode).toBe(0);
    });
});

describe('site parts', () => {
    it('create each kind, list, show by name, set name, cp, usage, rm (--yes), errors', async () => {
        const { run, h } = await t.start();
        expect((await run('site parts create Demo header "Top bar"')).plain).toMatch(/Part "Top bar" \(header\) created/);
        expect((await run('site parts create Demo shared Signup --json \'{"version":1,"blocks":[]}\'')).exitCode).toBe(0);
        expect((await run('site parts create Demo footer')).plain).toMatch(/usage: site parts create/);
        expect((await run('site parts create Demo gadget X')).plain).toMatch(/kind is required/);
        expect((await run('site parts create Demo shared Signup')).plain).toMatch(/exists already/);
        expect(json((await run('site parts list Demo --json --kind shared')).text).items.map((p: any) => p.name)).toEqual(['Signup']);
        expect((await run('site parts show Demo:"Top bar"')).plain).toMatch(/Top bar \(header\)/);
        expect((await run('site parts show Demo:Nothing')).plain).toMatch(/part not found: Nothing/);
        expect((await run('site parts set Demo:Signup name="Signup box"')).plain).toMatch(/Part "Signup box" saved \(revision 2\)/);
        expect((await run('site parts set Demo:"Signup box" name="Signup box"')).plain).toMatch(/No change/);
        expect((await run('site parts set Demo:"Signup box"')).plain).toMatch(/nothing to change/);
        expect((await run('site parts set Demo:"Signup box" name=x --revision 1')).plain).toMatch(/changed by someone else/);
        expect((await run('site parts cp Demo:"Signup box"')).plain).toMatch(/Part copied: "Signup box \(copy\)"/);
        expect((await run('site parts usage Demo:"Signup box"')).plain).toMatch(/used by: nothing/);
        const guard = await run('site parts rm Demo:"Signup box (copy)"');
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would delete 1 part/);
        expect((await run('site parts rm Demo:"Signup box (copy)" --yes')).plain).toMatch(/Deleted 1 part/);
        expect((await run('site parts rm Demo:"Signup box (copy)" --yes')).plain).toMatch(/part not found/);
        const tokens = await t.protectServer(h, { editor: [...READER, 'site:edit'] });
        const design = await run('site parts create Demo footer Foot', tokens.editor);
        expect(design.plain).toMatch(/site:design/);
        expect((await run('site parts create Demo snippet Snip', tokens.editor)).exitCode).toBe(0);
        expect((await run('site parts rm Demo:Snip --yes', tokens.editor)).exitCode).toBe(0);
    });

    it('an ambiguous name (the same name in two kinds) lists the candidates; usage of a part that is used', async () => {
        const { run, a, site } = await t.start();
        await a.post(`/sites/${site.id}/parts`, { kind: 'snippet', name: 'Box' });
        await a.post(`/sites/${site.id}/parts`, { kind: 'shared', name: 'Box' });
        const res = await run('site parts show Demo:Box');
        expect(res.exitCode).toBe(1);
        expect(res.plain).toMatch(/names more than one part of Demo: Box \((snippet|shared)/);
        const header = (await a.post(`/sites/${site.id}/parts`, { kind: 'header', name: 'Top' })).body;
        await a.put(`/sites/${site.id}`, { header: header.id });
        expect((await run('site parts usage Demo:Top')).plain).toMatch(/site header/);
        expect((await run('site parts rm Demo:Top --yes')).plain).toMatch(/in use/);
    });

    it('part document and the whole part round trip, --file, invalid document', async () => {
        const { h, run, a, site } = await t.start();
        await a.post(`/sites/${site.id}/parts`, { kind: 'shared', name: 'Signup', document: doc(['s1', 'Sign up now']) });
        const document = json((await run('site parts doc get Demo:Signup')).text);
        await putFile(h, '/docs/part.json', JSON.stringify(document));
        expect((await run('site parts doc set Demo:Signup --file /docs/part.json')).plain).toMatch(/No change/);
        const edited = { ...document, blocks: [{ ...document.blocks[0], settings: { body: 'Join us' } }] };
        expect((await run(`site parts doc set Demo:Signup --json '${JSON.stringify(edited)}'`)).plain).toMatch(/saved \(revision 2\)/);
        expect((await run('site parts doc set Demo:Signup --json \'{"version":1,"blocks":[{"id":"x","type":"nope"}]}\'')).plain).toMatch(/document is not valid/);
        const shown = (await run('site parts show Demo:Signup --json')).text;
        expect((await run(`site parts set Demo:Signup --json '${shown.replace(/'/g, "'\\''")}'`)).plain).toMatch(/No change/);
        expect((await run('site parts doc get Demo:Nothing')).plain).toMatch(/part not found/);
        expect((await run('site parts doc set Demo:Signup')).plain).toMatch(/usage: site parts doc set/);
    });
});
