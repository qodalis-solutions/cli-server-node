/** The site commands for sites, the theme, info and stats: every command's success, validation error, permission refusal and not-found; targets, paging, --yes. */
import { describe, expect, it } from 'vitest';
import { cleanup, json } from './site/commands-helpers';

const t = cleanup();
const READER = ['commands:execute', 'site:read'];

describe('site info and stats', () => {
    it('print the engine and the counts, as JSON too', async () => {
        const { run } = await t.start();
        expect((await run('site info')).plain).toMatch(/Engine/);
        expect(json((await run('site info --json')).text).render).toBe('server');
        expect(json((await run('site stats --json')).text)).toMatchObject({ sites: 1, pages: 2 });
        expect((await run('site stats')).plain).toMatch(/Sites/);
    });
    it('the bare site command lists the groups', async () => {
        const { run } = await t.start();
        const res = await run('site');
        for (const g of ['sites', 'pages', 'parts', 'menus', 'media', 'forms', 'data', 'theme', 'publish', 'versions', 'redirects', 'export']) expect(res.plain).toContain(g);
    });
});

describe('site sites', () => {
    it('show by id, name and address; --json is what set accepts; not found', async () => {
        const { run, site } = await t.start();
        for (const ref of [site.id, 'Demo', '/demo', 'demo']) expect((await run(`site sites show ${ref}`)).plain, ref).toMatch(/Demo/);
        const shown = json((await run('site sites show Demo --json')).text);
        expect(shown).toMatchObject({ id: site.id, name: 'Demo', pathPrefix: '/demo' });
        const missing = await run('site sites show nothing');
        expect(missing.exitCode).toBe(1);
        expect(missing.plain).toMatch(/site not found: nothing; sites: Demo \([0-9A-Z]{26}\)/);
        expect((await run('site sites show')).plain).toMatch(/usage: site sites show <site>/);
    });

    it('an ambiguous name is an error that lists the candidates', async () => {
        const { run, a, site } = await t.start();
        const other = await a.site({ name: 'Demo', pathPrefix: '/other' });
        const res = await run('site sites show Demo');
        expect(res.exitCode).toBe(1);
        expect(res.plain).toMatch(/names more than one site/);
        expect(res.plain).toContain(site.id);
        expect(res.plain).toContain(other.id);
        expect((await run(`site sites show ${other.id}`)).exitCode).toBe(0);
        expect((await run('site sites show /other')).plain).toContain(other.id);
    });

    it('list: paging by --page/--size and --skip/--take, --q, --json, the total', async () => {
        const { run, a } = await t.start();
        await a.site({ name: 'Two', pathPrefix: '/two' });
        await a.site({ name: 'Three', pathPrefix: '/three' });
        const p1 = json((await run('site sites list --json --size 2')).text);
        expect([p1.items.length, p1.total]).toEqual([2, 3]);
        const p2 = json((await run('site sites list --json --size 2 --page 2')).text);
        expect(p2.items).toHaveLength(1);
        expect(json((await run('site sites list --json --take 1 --skip 2')).text).items).toHaveLength(1);
        expect(json((await run('site sites list --json --q thr')).text).total).toBe(1);
        const bad = await run('site sites list --size 500');
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toMatch(/size must be/);
    });

    it('create from key=value words and from --json; a validation error; a refusal without site:admin', async () => {
        const { h, run } = await t.start();
        const made = await run('site sites create Shop path=/shop language=de hosts=shop.example.com indexable=false');
        expect(made.exitCode).toBe(0);
        expect(made.plain).toMatch(/Site "Shop" created/);
        const shop = json((await run('site sites show Shop --json')).text);
        expect(shop).toMatchObject({ pathPrefix: '/shop', language: 'de', hosts: ['shop.example.com'], indexable: false });
        expect((await run('site sites create Blog --json \'{"pathPrefix":"/blog","title":"The blog"}\'')).plain).toMatch(/Site "Blog" created/);
        expect(json((await run('site sites show Blog --json')).text).title).toBe('The blog');
        const clash = await run('site sites create Again path=/shop hosts=shop.example.com');
        expect(clash.exitCode).toBe(1);
        expect(clash.plain).toMatch(/already has this address/);
        const unknown = await run('site sites create X colour=red');
        expect(unknown.plain).toMatch(/unknown key "colour"; the keys are: name, title/);
        expect((await run('site sites create')).plain).toMatch(/name is required/);
        expect((await run('site sites create X --json {bad')).plain).toMatch(/--json is not valid JSON/);
        const tokens = await t.protectServer(h, { reader: READER });
        const refused = await run('site sites create Nope', tokens.reader);
        expect(refused.status === 403 || refused.exitCode === 1).toBe(true);
        expect(refused.plain + refused.text + JSON.stringify(refused.body)).toMatch(/site:admin/);
    });

    it('set: pairs, a no-op, the revision, a refusal naming the permission, a move of a live site needs --yes', async () => {
        const { h, run, a, site } = await t.start();
        const ok = await run('site sites set Demo name="Demo shop" language=de footer-text="Bye"');
        expect(ok.plain).toMatch(/Site "Demo shop" changed \(revision 2\)/);
        expect(json((await run(`site sites show ${site.id} --json`)).text)).toMatchObject({ name: 'Demo shop', language: 'de', footerText: 'Bye', revision: 2 });
        expect((await run(`site sites set ${site.id} name="Demo shop"`)).plain).toMatch(/No change/);
        const stale = await run(`site sites set ${site.id} name=Other --revision 1`);
        expect(stale.exitCode).toBe(1);
        expect(stale.plain).toMatch(/changed by someone else/);
        expect((await run(`site sites set ${site.id}`)).plain).toMatch(/nothing to change/);
        expect((await run(`site sites set ${site.id} language=!!`)).plain).toMatch(/language/);
        expect((await run(`site sites set ${site.id} indexable=maybe`)).plain).toMatch(/indexable must be true or false/);
        expect((await run('site sites set nothing name=x')).plain).toMatch(/site not found/);
        // a live site: moving it needs --yes and says it was rebuilt
        await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] });
        const guard = await run(`site sites set ${site.id} path=/moved`);
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would move the live site/);
        expect((await a.get(`/sites/${site.id}`)).body.pathPrefix).toBe('/demo');
        const moved = await run(`site sites set ${site.id} path=/moved --yes`);
        expect(moved.plain).toMatch(/built again at the new address: version 2 is live/);
        // the permission of the field
        const tokens = await t.protectServer(h, { designer: [...READER, 'site:design'] });
        const refused = await run(`site sites set ${site.id} hosts=a.example.com --yes`, tokens.designer);
        expect(refused.exitCode).toBe(1);
        expect(refused.plain).toMatch(/needs permission site:admin/);
        expect((await run(`site sites set ${site.id} title=Designed`, tokens.designer)).exitCode).toBe(0);
        expect((await run(`site sites set ${site.id} hosts=a.example.com --yes`, tokens.root)).exitCode).toBe(0);
    });

    it('logo, favicon, header and menus are named by file, part and menu names', async () => {
        const { run, a, site } = await t.start();
        const header = (await a.post(`/sites/${site.id}/parts`, { kind: 'header', name: 'Top bar' })).body;
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        expect((await run('site sites set Demo header="Top bar" header-menu=Main')).exitCode).toBe(0);
        expect(json((await run('site sites show Demo --json')).text)).toMatchObject({ header: header.id, headerMenuId: menu.id });
        expect((await run('site sites set Demo header=none header-menu=')).exitCode).toBe(0);
        expect(json((await run('site sites show Demo --json')).text)).toMatchObject({ header: null, headerMenuId: null });
        expect((await run('site sites set Demo header="Nope"')).plain).toMatch(/part not found/);
    });

    it('rm needs --yes, says what it would do, and deletes; not found; refused without site:admin', async () => {
        const { h, run } = await t.start();
        const guard = await run('site sites rm Demo');
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would delete the site "Demo" with its 2 page\(s\)/);
        expect(json((await run('site sites list --json')).text).total).toBe(1);
        const tokens = await t.protectServer(h, { reader: READER });
        const refused = await run('site sites rm Demo --yes', tokens.reader);
        expect(refused.plain + JSON.stringify(refused.body)).toMatch(/site:admin/);
        expect((await run('site sites rm Demo --yes', tokens.root)).plain).toMatch(/Site "Demo" deleted/);
        expect(json((await run('site sites list --json', tokens.root)).text).total).toBe(0);
        expect((await run('site sites rm Demo --yes', tokens.root)).plain).toMatch(/site not found/);
    });

    it('check-address: free, taken, invalid', async () => {
        const { run, site } = await t.start();
        expect((await run('site sites check-address path=/free')).plain).toMatch(/served/);
        const taken = await run('site sites check-address path=/demo');
        expect(taken.exitCode).toBe(1);
        expect(taken.plain).toMatch(/already has this address/);
        expect((await run(`site sites check-address path=/demo site=${site.id}`)).exitCode).toBe(0);
        expect(json((await run('site sites check-address path=/x --json')).text).ok).toBe(true);
        expect((await run('site sites check-address path=Bad')).exitCode).toBe(1);
    });
});

describe('site theme', () => {
    it('show, presets, apply-preset, set (a round trip changes nothing), validation, permission', async () => {
        const { h, run } = await t.start();
        const theme = json((await run('site theme show Demo')).text);
        expect(theme).toBeTruthy();
        const presets = await run('site theme presets --json');
        const list = json(presets.text);
        expect(list.length).toBeGreaterThan(1);
        expect((await run('site theme presets')).plain).toContain(list[1].id);
        // round trip: show prints what set accepts
        expect((await run(`site theme set Demo --json '${JSON.stringify(theme)}'`)).plain).toMatch(/No change/);
        const applied = await run(`site theme apply-preset Demo ${list[1].id}`);
        expect(applied.plain).toMatch(/applied to "Demo"/);
        expect(json((await run('site theme show Demo')).text)).not.toEqual(theme);
        expect((await run('site theme apply-preset Demo nope')).plain).toMatch(/preset not found: nope; the presets are/);
        const bad = await run('site theme set Demo --json \'{"colors":1}\'');
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toMatch(/theme is not valid/);
        expect((await run('site theme set Demo')).plain).toMatch(/usage: site theme set/);
        expect((await run('site theme show nothing')).plain).toMatch(/site not found/);
        const tokens = await t.protectServer(h, { reader: READER });
        const refused = await run(`site theme apply-preset Demo ${list[0].id}`, tokens.reader);
        expect(refused.plain + JSON.stringify(refused.body)).toMatch(/site:design/);
    });
});
