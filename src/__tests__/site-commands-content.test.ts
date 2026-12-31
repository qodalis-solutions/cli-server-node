/** The site commands for menus, media and forms: success, validation error, permission refusal, not found, the round trips, --yes, targets. */
import { describe, expect, it } from 'vitest';
import type { FileService } from './../filesystem/file-service';
import { PNG, publish } from './site/site-test-helpers';
import { cleanup, json } from './site/commands-helpers';

const t = cleanup();
const READER = ['commands:execute', 'site:read'];
const files = (h: { cli: { builder: { pluginServices: { get(name: string): unknown } } } }) => h.cli.builder.pluginServices.get('filesystem.files') as FileService;
const put = async (h: Parameters<typeof files>[0], path: string, content: string | Buffer) => {
    await files(h).provider.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', true);
    await files(h).provider.writeFile(path, Buffer.from(content));
};
const shell = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

describe('site menus', () => {
    it('create with items, list, show by name, set, items get/set round trips, rm', async () => {
        const { run, about } = await t.start();
        const items = [{ label: 'About', link: { type: 'page', pageId: about.id } }, { label: 'Docs', link: { type: 'url', url: 'https://example.com/docs' }, children: [{ label: 'API', link: { type: 'url', url: '/api' } }] }];
        expect((await run(`site menus create Demo Main --json ${shell(JSON.stringify(items))}`)).plain).toMatch(/Menu "Main" created/);
        expect(json((await run('site menus list Demo --json')).text).total).toBe(1);
        expect((await run('site menus list Demo')).plain).toMatch(/Main/);
        const menu = json((await run('site menus show Demo:Main --json')).text);
        expect(menu.items).toHaveLength(2);
        expect((await run('site menus show Demo:Main')).plain).toMatch(/3 item\(s\)/);
        // round trips: what show --json prints, set --json accepts; the same for items get/set
        expect((await run(`site menus set Demo:Main --json ${shell(JSON.stringify(menu))}`)).plain).toMatch(/No change/);
        expect((await run(`site menus items set Demo:Main --json ${shell((await run('site menus items get Demo:Main')).text)}`)).plain).toMatch(/No change/);
        expect((await run('site menus set Demo:Main name="Main menu"')).plain).toMatch(/Menu "Main menu" saved/);
        expect((await run('site menus items set Demo:"Main menu" --json \'[{"label":"Home","link":{"type":"url","url":"/"}}]\'')).plain).toMatch(/has 1 item/);
        // errors
        expect((await run('site menus items set Demo:"Main menu" --json \'[{"label":"x","link":{"type":"url","url":"javascript:1"}}]\'')).plain).toMatch(/URL must be http/);
        expect((await run('site menus items set Demo:"Main menu" --json {}')).plain).toMatch(/must be a JSON list/);
        expect((await run('site menus items set Demo:"Main menu"')).plain).toMatch(/usage: site menus items set/);
        expect((await run('site menus set Demo:"Main menu"')).plain).toMatch(/nothing to change/);
        expect((await run('site menus create Demo')).plain).toMatch(/usage: site menus create/);
        expect((await run('site menus show Demo:Nothing')).plain).toMatch(/menu not found: Nothing/);
        const guard = await run('site menus rm Demo:"Main menu"');
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would delete the menu "Main menu"/);
        expect((await run('site menus rm Demo:"Main menu" --yes')).plain).toMatch(/Menu "Main menu" deleted/);
        expect((await run('site menus rm Demo:"Main menu" --yes')).plain).toMatch(/menu not found/);
    });

    it('a menu the site uses is refused for deletion; permissions: edit for menus, design when the site uses the menu', async () => {
        const { h, run, a, site } = await t.start();
        await a.post(`/sites/${site.id}/menus`, { name: 'Head', items: [] });
        await run('site sites set Demo header-menu=Head');
        expect((await run('site menus rm Demo:Head --yes')).plain).toMatch(/in use/);
        const tokens = await t.protectServer(h, { reader: READER, editor: [...READER, 'site:edit'] });
        for (const line of ['site menus create Demo X', 'site menus set Demo:Head name=Y']) {
            const res = await run(line, tokens.reader);
            expect(res.plain + JSON.stringify(res.body), line).toMatch(/site:edit/);
        }
        const design = await run('site menus set Demo:Head name=Y', tokens.editor);
        expect(design.plain).toMatch(/missing permission site:design/);
        expect((await run('site menus show Demo:Head', tokens.reader)).exitCode).toBe(0);
    });
});

describe('site media', () => {
    it('link, list, show by path, set alt, usage, rm (--yes); validation, not found', async () => {
        const { h, run, a, site } = await t.start();
        await put(h, '/pics/logo.png', PNG);
        const linked = await run('site media link Demo /pics/logo.png alt="Shop logo" width=1 height=1');
        expect(linked.plain).toMatch(/Linked: \/pics\/logo\.png/);
        expect((await run('site media link Demo /pics/logo.png')).plain).toMatch(/Already linked/);
        expect(json((await run('site media list Demo --json')).text).total).toBe(1);
        expect(json((await run('site media list Demo --q shop --json')).text).total).toBe(1);
        expect((await run('site media list Demo --q nothing')).plain).toContain('No files linked');
        const shown = json((await run('site media show Demo:/pics/logo.png --json')).text);
        expect(shown).toMatchObject({ path: '/pics/logo.png', alt: 'Shop logo', mime: 'image/png' });
        expect((await run('site media show Demo:logo.png')).plain).toMatch(/Shop logo/);
        expect((await run('site media set Demo:logo.png alt="New alt"')).plain).toMatch(/Alt text of \/pics\/logo\.png saved/);
        expect((await run('site media set Demo:logo.png alt="New alt"')).plain).toMatch(/No change/);
        expect((await run('site media set Demo:logo.png alt=')).plain).toMatch(/alt is required for images/);
        expect((await run('site media set Demo:logo.png')).plain).toMatch(/nothing to change/);
        expect((await run('site media usage Demo:logo.png')).plain).toMatch(/used by: nothing/);
        // errors
        expect((await run('site media link Demo /pics/logo.png')).exitCode).toBe(0);
        expect((await run('site media link Demo /pics/missing.png alt=x')).plain).toMatch(/does not exist|not found|missing/i);
        expect((await run('site media link Demo pics/logo.png alt=x')).plain).toMatch(/absolute path/);
        expect((await run('site media link Demo')).plain).toMatch(/usage: site media link/);
        await put(h, '/pics/other.png', PNG);
        expect((await run('site media link Demo /pics/other.png')).plain).toMatch(/alt is required for images/);
        expect((await run('site media show Demo:/pics/none.png')).plain).toMatch(/file not found/);
        // in use: the logo of the site
        await run('site sites set Demo logo=/pics/logo.png');
        expect((await run('site media usage Demo:logo.png')).plain).toMatch(/site logoMediaId/);
        expect((await run('site media rm Demo:logo.png --yes')).plain).toMatch(/in use/);
        await run('site sites set Demo logo=none');
        const guard = await run('site media rm Demo:logo.png');
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would unlink 1 file\(s\)/);
        expect((await run('site media rm Demo:logo.png --yes')).plain).toMatch(/Unlinked 1 file/);
        expect((await a.get(`/sites/${site.id}/media`)).body.total).toBe(0);
    });

    it('permissions: link needs site:edit and files:read; reads need site:read', async () => {
        const { h, run } = await t.start();
        await put(h, '/pics/logo.png', PNG);
        const tokens = await t.protectServer(h, { reader: READER, editor: [...READER, 'site:edit'], full: [...READER, 'site:edit', 'files:read'] });
        const noEdit = await run('site media link Demo /pics/logo.png alt=x', tokens.reader);
        expect(noEdit.plain + JSON.stringify(noEdit.body)).toMatch(/site:edit/);
        const noFiles = await run('site media link Demo /pics/logo.png alt=x', tokens.editor);
        expect(noFiles.plain).toMatch(/missing permission files:read/);
        expect((await run('site media link Demo /pics/logo.png alt=x', tokens.full)).plain).toMatch(/Linked/);
        expect((await run('site media list Demo', tokens.reader)).exitCode).toBe(0);
        const rm = await run('site media rm Demo:logo.png --yes', tokens.reader);
        expect(rm.plain + JSON.stringify(rm.body)).toMatch(/site:edit/);
    });
});

describe('site forms', () => {
    const fields = [{ name: 'email', label: 'Email', type: 'email', required: true }, { name: 'message', label: 'Message', type: 'textarea' }];
    it('create from --json (a list of fields) and --file, list, show, set pairs, the round trip, rm; validation errors', async () => {
        const { h, run } = await t.start();
        expect((await run(`site forms create Demo Contact --json ${shell(JSON.stringify(fields))}`)).plain).toMatch(/Form "Contact" created .* with 2 field/);
        await put(h, '/forms/news.json', JSON.stringify({ name: 'Newsletter', fields: [{ name: 'email', label: 'Email', type: 'email' }], submitLabel: 'Join' }));
        expect((await run('site forms create Demo --file /forms/news.json')).plain).toMatch(/Form "Newsletter" created/);
        expect(json((await run('site forms list Demo --json')).text).total).toBe(2);
        // an unknown form names the forms of the site
        expect((await run('site forms show Demo:Nope')).plain).toMatch(/form not found: Nope; forms of Demo: Contact \([0-9A-Z]{26}\), Newsletter \([0-9A-Z]{26}\)/);
        expect((await run('site forms list Demo')).plain).toMatch(/Contact/);
        const form = json((await run('site forms show Demo:Contact --json')).text);
        expect(form).toMatchObject({ name: 'Contact', submitLabel: 'Send' });
        expect((await run('site forms show Demo:Contact')).plain).toMatch(/email/);
        expect((await run(`site forms set Demo:Contact --json ${shell(JSON.stringify(form))}`)).plain).toMatch(/No change/);
        expect((await run('site forms set Demo:Contact submit-label=Go notify=true retention-days=30 public-fields=message')).plain).toMatch(/Form "Contact" saved/);
        expect(json((await run('site forms show Demo:Contact --json')).text)).toMatchObject({ submitLabel: 'Go', notify: true, retentionDays: 30, publicFields: ['message'] });
        expect((await run('site forms set Demo:Contact submit-label=Go')).plain).toMatch(/No change/);
        expect((await run('site forms set Demo:Contact')).plain).toMatch(/nothing to change/);
        expect((await run('site forms set Demo:Contact colour=red')).plain).toMatch(/unknown key "colour"; the keys are: name, submit-label/);
        expect((await run('site forms set Demo:Contact notify=maybe')).plain).toMatch(/notify must be true or false/);
        expect((await run('site forms set Demo:Contact retention-days=x')).plain).toMatch(/whole number/);
        expect((await run('site forms create Demo Broken --json \'[{"name":"A b","label":"x","type":"text"}]\'')).plain).toMatch(/fields\[0\]\.name/);
        expect((await run('site forms create Demo NoFields')).plain).toMatch(/1 to \d+ fields/);
        expect((await run('site forms show Demo:Nothing')).plain).toMatch(/form not found/);
        const guard = await run('site forms rm Demo:Newsletter');
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would delete the form "Newsletter" with its 0 submission/);
        expect((await run('site forms rm Demo:Newsletter --yes')).plain).toMatch(/Form "Newsletter" deleted/);
    });

    it('submissions: list, show, mark, rm, export; permission site:forms; not found; --yes', async () => {
        const { h, run, a } = await t.start();
        await run(`site forms create Demo Contact --json ${shell(JSON.stringify(fields))}`);
        const form = json((await run('site forms show Demo:Contact --json')).text);
        for (const email of ['a@x.io', 'b@x.io']) expect((await a.agent.post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ email, message: 'Hi there' })).status).toBeLessThan(400);
        const list = json((await run('site forms submissions Demo:Contact --json')).text);
        expect(list.total).toBe(2);
        expect(json((await run('site forms submissions Demo:Contact --json --size 1 --page 2')).text).items).toHaveLength(1);
        expect((await run('site forms submissions Demo:Contact --status spam')).plain).toContain('No submissions');
        expect((await run('site forms submissions Demo:Contact --status bogus')).plain).toMatch(/status must be one of/);
        const [first, second] = list.items;
        expect((await run(`site forms submission show Demo:Contact ${first.id}`)).plain).toContain(first.data.email);
        expect(json((await run(`site forms submission show Demo:Contact ${first.id} --json`)).text).id).toBe(first.id);
        expect((await run('site forms submission show Demo:Contact 00000000000000000000000000')).plain).toMatch(/submission not found/);
        expect((await run(`site forms submission mark read ${first.id} ${second.id}`)).plain).toMatch(/2 submission\(s\) marked read/);
        expect(json((await run('site forms submissions Demo:Contact --json --status read')).text).total).toBe(2);
        expect((await run(`site forms submission mark bogus ${first.id}`)).plain).toMatch(/status must be one of/);
        expect((await run('site forms submission mark read')).plain).toMatch(/usage: site forms submission mark/);
        const csv = await run('site forms export Demo:Contact');
        expect(csv.text).toMatch(/^id,createdAt,status,pagePath,email,message/);
        expect(csv.text).toContain('a@x.io');
        const guard = await run(`site forms submission rm ${first.id}`);
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would delete 1 submission/);
        expect((await run(`site forms submission rm ${first.id} --yes`)).plain).toMatch(/Deleted 1 submission/);
        expect((await run(`site forms submission rm ${first.id} --yes`)).plain).toMatch(/submission not found/);
        const tokens = await t.protectServer(h, { reader: READER, forms: ['commands:execute', 'site:forms'] });
        for (const line of ['site forms submissions Demo:Contact', 'site forms export Demo:Contact', `site forms submission mark read ${second.id}`, `site forms submission rm ${second.id} --yes`]) {
            const res = await run(line, tokens.reader);
            expect(res.plain + JSON.stringify(res.body), line).toMatch(/site:forms/);
        }
        expect((await run('site forms export Demo:Contact', tokens.forms)).exitCode).toBe(0);
        const noEdit = await run('site forms rm Demo:Contact --yes', tokens.reader);
        expect(noEdit.plain + JSON.stringify(noEdit.body)).toMatch(/site:edit/);
    });
});

describe('site maintenance', () => {
    it('shows the state, turns it on with a message and a Retry-After, answers 503 with them, turns it off; refuses what is not valid', async () => {
        const { h, a, run, site } = await t.start();
        expect((await run('site maintenance Demo')).plain).toMatch(/is not in maintenance/);
        expect(json((await run('site maintenance Demo --json')).text)).toEqual({ siteId: site.id, maintenance: false, message: '', retryAfter: null });
        expect((await run('site maintenance')).plain).toMatch(/usage: site maintenance/);
        expect((await run('site maintenance Demo maybe')).plain).toMatch(/site maintenance <site> \[on\|off\]/);
        expect((await run('site maintenance Demo on --retry-after soon')).plain).toMatch(/whole number of seconds/);
        expect((await run('site maintenance Demo on --retry-after 0')).plain).toMatch(/1 to 86400/);
        expect((await run('site maintenance nope on')).plain).toMatch(/site not found/);
        const on = await run('site maintenance Demo on --message "Back at noon" --retry-after 3600');
        expect(on.plain).toMatch(/in maintenance \(503, Retry-After 3600\)/);
        expect((await run('site maintenance Demo')).plain).toMatch(/Retry-After 3600\): Back at noon/);
        expect(json((await run('site maintenance Demo --json')).text)).toMatchObject({ maintenance: true, message: 'Back at noon', retryAfter: 3600 });
        // published sites answer 503 with it
        await run('site maintenance Demo off');
        await publish(a, site.id, [site.homePageId]);
        await run('site maintenance Demo on --message "Back at noon" --retry-after 3600');
        const down = await h.http().get('/demo');
        expect([down.status, down.headers['retry-after']]).toEqual([503, '3600']);
        expect((await run('site maintenance Demo off')).plain).toMatch(/out of maintenance/);
        expect(json((await run('site maintenance Demo --json')).text).maintenance).toBe(false);
        // without a Retry-After the answer is 300
        await run('site maintenance Demo on');
        expect((await h.http().get('/demo')).headers['retry-after']).toBe('300');
    });

    it('needs site:read to look and site:admin to change', async () => {
        const { h, run } = await t.start();
        const tokens = await t.protectServer(h, { reader: ['commands:execute', 'site:read'], admin: ['commands:execute', 'site:read', 'site:admin'] });
        expect((await run('site maintenance Demo', tokens.reader)).plain).toMatch(/not in maintenance/);
        expect((await run('site maintenance Demo on', tokens.reader)).plain).toMatch(/forbidden|permission/i);
        expect((await run('site maintenance Demo on', tokens.admin)).plain).toMatch(/in maintenance/);
    });
});
