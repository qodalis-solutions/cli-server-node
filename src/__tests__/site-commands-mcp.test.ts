/** The site plugin's terminal commands and MCP tools: output, paging, errors, read-only, the client-render server, permissions. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { ADMIN, api, doc, publish, startSite, upload, PNG, type Harness } from './site/site-test-helpers';
import { protect, runCommand } from './command-test-helpers';

const MCP = '/api/qd/mcp';
const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(options: { mcp?: boolean; render?: 'client' } = {}) {
    const h = await startSite('memory', { server: options.mcp ? { mcp: true } : {}, configure: options.render ? (b) => b.render('client') : undefined });
    harnesses.push(h);
    const a = api(h);
    const site = await a.site({ name: 'Demo' });
    const about = await a.page(site.id, { title: 'About', document: doc(['b1', 'About us']) });
    return { h, a, site, about };
}
const json = (text: string) => JSON.parse(text.replace(/^[^{[]*/, ''));

describe('site terminal commands', () => {
    it('sites list: a table with the address and state, paging, --json, empty state', async () => {
        const h = await startSite('memory');
        harnesses.push(h);
        expect((await runCommand(h.cli, 'site sites list')).plain).toContain('No sites');
        const a = api(h);
        const s1 = await a.site({ name: 'One', pathPrefix: '/one' });
        await a.site({ name: 'Two', pathPrefix: '/two' });
        await publish(a, s1.id, [s1.homePageId]);
        const list = await runCommand(h.cli, 'site sites list', undefined, { outputVersion: 2 });
        const table = list.body.outputs.find((o: any) => o.type === 'table');
        expect(table.rows).toHaveLength(2);
        expect(list.plain).toMatch(/One/);
        expect(list.plain).toMatch(/live/);
        const paged = json((await runCommand(h.cli, 'site sites list --json --take 1 --skip 1')).text);
        expect([paged.items.length, paged.total]).toEqual([1, 2]);
        // a take above 100 is refused, not clamped
        const big = await runCommand(h.cli, 'site sites list --json --take 101');
        expect([big.exitCode, big.plain]).toEqual([1, expect.stringMatching(/from 1 to 100/)]);
        expect((await runCommand(h.cli, 'site sites list --json --take 100')).exitCode).toBe(0);
        // the bare command is the list
        expect((await runCommand(h.cli, 'site sites')).plain).toMatch(/One/);
    });

    it('pages list, with --state, --json, errors for a missing argument or site', async () => {
        const { h, site, about } = await start();
        const list = await runCommand(h.cli, `site pages list ${site.id}`);
        expect(list.plain).toMatch(/\/about/);
        expect((await runCommand(h.cli, `site pages list ${site.id} --state published`)).plain).toContain('No pages');
        expect(json((await runCommand(h.cli, `site pages list ${site.id} --json --take 1`)).text).items).toHaveLength(1);
        expect((await runCommand(h.cli, 'site pages list')).plain).toMatch(/usage: site (pages|parts) list <site>/);
        expect((await runCommand(h.cli, `site data collections ${site.id}`)).plain).toContain('No collections');
        expect((await runCommand(h.cli, 'site data sets')).plain).toMatch(/data explorer/);
        expect((await runCommand(h.cli, 'site pages list nope')).plain).toMatch(/Error: site not found/);
        expect((await runCommand(h.cli, `site pages list ${site.id} --state bogus`)).exitCode).toBe(1);
        expect(about.id).toBeDefined();
    });

    it('pages publish and unpublish take page ids (several, one publish per site); rm deletes drafts', async () => {
        const { h, a, site, about } = await start();
        const noHome = await runCommand(h.cli, `site pages publish ${about.id}`);
        expect(noHome.exitCode).toBe(1);
        expect(noHome.plain).toMatch(/home page must be published/);
        const ok = await runCommand(h.cli, `site pages publish ${site.homePageId} ${about.id}`);
        expect(ok.exitCode).toBe(0);
        expect(ok.plain).toMatch(/Published 2 page\(s\): version 1 is live/);
        expect((await a.agent.get('/demo/about')).status).toBe(200);
        expect((await runCommand(h.cli, `site pages unpublish ${about.id} --yes`)).plain).toMatch(/Unpublished 1 page\(s\): version 2/);
        expect((await a.agent.get('/demo/about')).status).toBe(404);
        expect((await runCommand(h.cli, `site pages rm ${about.id} --yes`)).plain).toMatch(/Deleted 1 page/);
        expect((await runCommand(h.cli, 'site pages rm nope --yes')).plain).toMatch(/Error: page not found/);
        expect((await runCommand(h.cli, 'site pages publish')).plain).toMatch(/usage: site pages publish/);
    });

    it('publish, versions list/activate', async () => {
        const { h, a, site, about } = await start();
        await publish(a, site.id, [site.homePageId, about.id]);
        expect((await runCommand(h.cli, `site publish ${site.id}`)).plain).toMatch(/Version 2 is live/);
        const versions = await runCommand(h.cli, `site versions list ${site.id}`);
        expect(versions.plain).toMatch(/live/);
        const first = (await a.get(`/sites/${site.id}/versions`)).body.items.find((v: any) => v.number === 1);
        expect((await runCommand(h.cli, `site versions activate ${first.id} --yes`)).plain).toMatch(/Version 1 is live/);
        expect((await a.get(`/sites/${site.id}`)).body.activeVersionId).toBe(first.id);
        expect((await runCommand(h.cli, 'site versions activate nope --yes')).plain).toMatch(/Error: version not found/);
        expect(json((await runCommand(h.cli, `site versions list ${site.id} --json`)).text).total).toBe(2);
    });

    it('parts list (paged, --kind, --q, --json), show (with the usage) and rm; a part in use is refused', async () => {
        const { h, a, site } = await start();
        const header = (await a.post(`/sites/${site.id}/parts`, { kind: 'header', name: 'Top bar' })).body;
        const shared = (await a.post(`/sites/${site.id}/parts`, { kind: 'shared', name: 'Signup' })).body;
        expect((await runCommand(h.cli, `site parts list ${site.id}`)).plain).toMatch(/Top bar/);
        expect(json((await runCommand(h.cli, `site parts list ${site.id} --kind shared --json`)).text).items.map((p: any) => p.name)).toEqual(['Signup']);
        expect(json((await runCommand(h.cli, `site parts list ${site.id} --q top --json`)).text).total).toBe(1);
        expect((await runCommand(h.cli, 'site parts list')).plain).toMatch(/usage: site (pages|parts) list <site>/);
        await a.put(`/sites/${site.id}`, { header: header.id });
        const shown = await runCommand(h.cli, `site parts show ${header.id}`);
        expect(shown.plain).toMatch(/Top bar \(header\)/);
        expect(shown.plain).toMatch(/site header/);
        expect((await runCommand(h.cli, `site parts rm ${header.id} --yes`)).plain).toMatch(/in use/);
        expect((await runCommand(h.cli, `site parts rm ${shared.id} --yes`)).plain).toMatch(/Deleted 1/);
    });

    it('redirects list, add and rm; forms list and submissions; media list and rm; export', async () => {
        const { h, a, site, about } = await start();
        expect((await runCommand(h.cli, `site redirects list ${site.id}`)).plain).toContain('No redirects');
        expect((await runCommand(h.cli, `site redirects add ${site.id} /old /about`)).plain).toMatch(/Redirect \/old -> \/about added/);
        const red = (await a.get(`/sites/${site.id}/redirects`)).body.items[0];
        expect((await runCommand(h.cli, `site redirects list ${site.id}`)).plain).toMatch(/\/old/);
        expect((await runCommand(h.cli, `site redirects add ${site.id} /x`)).plain).toMatch(/usage: site redirects add/);
        expect((await runCommand(h.cli, `site redirects add ${site.id} /old /again`)).exitCode).toBe(1);
        expect((await runCommand(h.cli, `site redirects rm ${red.id} --yes`)).plain).toMatch(/Redirect deleted/);

        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Contact', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        expect((await runCommand(h.cli, `site forms list ${site.id}`)).plain).toMatch(/Contact/);
        expect((await runCommand(h.cli, `site forms submissions ${form.id}`)).plain).toContain('No submissions');
        await a.agent.post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ a: 'hello there' });
        expect((await runCommand(h.cli, `site forms submissions ${form.id}`)).plain).toMatch(/hello there/);
        expect((await runCommand(h.cli, `site forms submissions ${form.id} --status spam`)).plain).toContain('No submissions');

        const media = (await upload(a, site.id, PNG, 'pic.png')).body;
        expect((await runCommand(h.cli, `site media list ${site.id}`)).plain).toMatch(/pic\.png/);
        expect((await runCommand(h.cli, `site media list ${site.id} --q nothing`)).plain).toContain('No files linked');
        expect((await runCommand(h.cli, `site media rm ${media.id} --yes`)).plain).toMatch(/Unlinked 1 file/);

        expect((await runCommand(h.cli, `site export ${site.id}`)).plain).toMatch(/has no live version/);
        await publish(a, site.id, [site.homePageId, about.id]);
        const active = (await a.get(`/sites/${site.id}`)).body.activeVersionId;
        expect((await runCommand(h.cli, `site export ${site.id}`)).plain.trim()).toBe(`${ADMIN}/versions/${active}/export`);
    });

    it('on a server that cannot render, the publishing commands end with 1 and say where to publish', async () => {
        const { h, site, about } = await start({ render: 'client' });
        for (const line of [`site publish ${site.id}`, `site pages publish ${about.id}`, `site pages unpublish ${about.id} --yes`]) {
            const res = await runCommand(h.cli, line);
            expect([line, res.exitCode]).toEqual([line, 1]);
            expect(res.plain).toMatch(/publish from the Console or with `site-engine publish`/);
        }
        // without --yes the question comes first: "Would ...", nothing about rendering
        const would = await runCommand(h.cli, `site pages unpublish ${about.id}`);
        expect([would.exitCode, would.plain]).toEqual([1, expect.stringMatching(/Would .*run it again with --yes/)]);
        expect(would.plain).not.toMatch(/site-engine publish/);
    });
});

describe('site MCP tools', () => {
    async function mcp(options: { readOnly?: boolean; render?: 'client' } = {}) {
        const { h, a, site, about } = await start({ mcp: true, render: options.render });
        let id = 1;
        const rpc = (method: string, params?: unknown, token?: string) => {
            const req = request(h.cli.app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
            if (token) req.set('Authorization', `Bearer ${token}`);
            return req.send({ jsonrpc: '2.0', id: id++, method, ...(params !== undefined ? { params } : {}) });
        };
        const own = new Set(h.plugin.mcpProviders[0].getTools().map((t) => t.name));
        const tools = async (token?: string): Promise<any[]> => (await rpc('tools/list', {}, token)).body.result.tools.filter((t: any) => own.has(t.name));
        const call = async (name: string, args: Record<string, unknown> = {}, token?: string) => {
            const res = (await rpc('tools/call', { name, arguments: args }, token)).body;
            // a protocol error (an unknown or hidden tool, arguments that do not match the schema) is an error result here too
            return res.result ?? { isError: true, content: [{ text: res.error?.message ?? 'no result' }] };
        };
        return { h, a, site, about, tools, call };
    }

    it('lists the twenty-one tools; the reading ones are read-only, the writing ones are not', async () => {
        const { tools } = await mcp();
        const list = await tools();
        expect(list.map((t) => t.name).sort()).toEqual(['site_actions_list', 'site_automations_list', 'site_block_packs_list', 'site_blocks_catalog', 'site_data_collections', 'site_datasets_list', 'site_form_submissions_list', 'site_maintenance_set', 'site_page_create', 'site_page_get', 'site_page_update', 'site_pages_list', 'site_part_get', 'site_parts_list', 'site_publish', 'site_script_presets_list', 'site_script_set', 'site_scripts_list', 'site_sites_list', 'site_theme_apply', 'site_themes_list', 'site_themes_store_list']);
        const hint = (name: string) => list.find((t) => t.name === name).annotations;
        for (const name of ['site_sites_list', 'site_actions_list', 'site_automations_list', 'site_scripts_list', 'site_pages_list', 'site_page_get', 'site_parts_list', 'site_part_get', 'site_blocks_catalog', 'site_block_packs_list', 'site_data_collections', 'site_datasets_list', 'site_form_submissions_list', 'site_themes_list', 'site_themes_store_list']) expect(hint(name)).toEqual({ readOnlyHint: true });
        for (const name of ['site_page_create', 'site_page_update', 'site_publish', 'site_theme_apply']) expect(hint(name)?.readOnlyHint).toBeUndefined();
    });

    it('site_script_set checks the revision like the route: a stale revision is a conflict, and a site changed between the read and the save is not overwritten', async () => {
        const { call, a, site } = await mcp();
        const script = { id: 'hello', name: 'Hello', enabled: true, kind: 'code', code: 'window.__h = 1;', placement: 'bodyEnd', pages: 'all', consent: 'none' };
        const before = (await a.get(`/sites/${site.id}`)).body.revision;
        // another change makes the revision the caller read stale
        expect((await a.put(`/sites/${site.id}`, { title: 'Changed' })).status).toBe(200);
        const stale = await call('site_script_set', { siteId: site.id, revision: before, script });
        expect(stale.isError).toBe(true);
        expect(JSON.stringify(stale.content)).toMatch(/changed by someone else|conflict/);
        expect((await a.get(`/sites/${site.id}/scripts`)).body.scripts).toEqual([]);
        // the current revision saves, and without a revision the one read by the call is used
        const current = (await a.get(`/sites/${site.id}`)).body.revision;
        expect((await call('site_script_set', { siteId: site.id, revision: current, script })).isError).toBeFalsy();
        expect((await call('site_script_set', { siteId: site.id, script: { ...script, id: 'second', name: 'Second' } })).isError).toBeFalsy();
        expect((await a.get(`/sites/${site.id}/scripts`)).body.scripts.map((x: any) => x.id).sort()).toEqual(['hello', 'second']);
    });

    it('site_parts_list filters and pages; site_part_get answers the document, revision and usage', async () => {
        const { call, a, site } = await mcp();
        const header = (await a.post(`/sites/${site.id}/parts`, { kind: 'header', name: 'Top' })).body;
        await a.post(`/sites/${site.id}/parts`, { kind: 'footer', name: 'Bottom' });
        await a.put(`/sites/${site.id}`, { header: header.id });
        const list = await call('site_parts_list', { siteId: site.id, kind: 'footer' });
        expect(list.structuredContent.items.map((p: any) => p.name)).toEqual(['Bottom']);
        const one = await call('site_part_get', { id: header.id });
        expect(one.structuredContent).toMatchObject({ id: header.id, revision: 1, usage: { siteFields: ['header'] } });
        expect((await call('site_part_get', { id: 'NOPE' })).isError).toBe(true);
    });

    it('lists sites and pages, reads a page and the catalogue', async () => {
        const { call, site, about, a } = await mcp();
        const sites = await call('site_sites_list', { size: 5 });
        expect(sites.structuredContent).toMatchObject({ total: 1, items: [{ id: site.id }] });
        const pages = await call('site_pages_list', { siteId: site.id, q: 'about' });
        expect(pages.structuredContent.items.map((p: any) => p.id)).toEqual([about.id]);
        expect(pages.content[0].text).toMatch(/\/about/);
        expect((await call('site_page_get', { id: about.id })).structuredContent).toMatchObject({ id: about.id, revision: 1, document: { version: 1 } });
        const catalog = await call('site_blocks_catalog');
        expect(catalog.structuredContent.blocks.map((b: any) => b.type)).toContain('hero');
        expect((await call('site_page_get', { id: 'nope' })).isError).toBe(true);
        const automations = await call('site_automations_list', { siteId: site.id });
        expect(automations.isError ?? false).toBe(false);
        expect(automations.structuredContent).toMatchObject({ total: 0, items: [] });
        const presets = await call('site_script_presets_list');
        expect(presets.isError ?? false).toBe(false);
        expect(presets.structuredContent.items.map((p: any) => p.id)).toEqual(expect.arrayContaining(['ga4', 'umami', 'matomo']));
        expect(presets.structuredContent.items.find((p: any) => p.id === 'umami').values.map((v: any) => v.name)).toEqual(['websiteId', 'scriptUrl']);
        expect(presets.structuredContent).toEqual((await a.get('/script-presets')).body);
        // maintenance: on with a message and a Retry-After, then off; bad input is an error result
        const on = await call('site_maintenance_set', { siteId: site.id, on: true, message: 'Back soon', retryAfter: 120 });
        expect([on.isError ?? false, on.structuredContent]).toEqual([false, expect.objectContaining({ maintenance: true, message: 'Back soon', retryAfter: 120 })]);
        expect((await call('site_maintenance_set', { siteId: site.id, on: true, retryAfter: 0 })).isError).toBe(true);
        expect((await call('site_maintenance_set', { siteId: site.id, on: false })).structuredContent).toMatchObject({ maintenance: false });
        expect((await call('site_pages_list', {})).isError).toBe(true);
    });

    it('creates and updates a page and publishes the site', async () => {
        const { call, site, h, a } = await mcp();
        const created = await call('site_page_create', { siteId: site.id, title: 'From MCP', template: 'landing' });
        expect(created.isError).toBe(false);
        const page = created.structuredContent;
        expect(page).toMatchObject({ title: 'From MCP', state: 'draft', revision: 1 });
        const updated = await call('site_page_update', { id: page.id, revision: 1, title: 'Renamed', inSitemap: false });
        expect(updated.structuredContent).toMatchObject({ title: 'Renamed', revision: 2, inSitemap: false });
        const stale = await call('site_page_update', { id: page.id, revision: 1, title: 'Late' });
        expect(stale.isError).toBe(true);
        expect(stale.content[0].text).toMatch(/changed by someone else/);
        const home = (await a.get(`/sites/${site.id}`)).body.homePageId;
        const published = await call('site_publish', { siteId: site.id, publish: [home, page.id], note: 'by mcp' });
        expect(published.isError).toBe(false);
        expect(published.structuredContent).toMatchObject({ number: 1, active: true, note: 'by mcp' });
        expect((await a.agent.get('/demo/from-mcp')).status).toBe(200);
        expect(h.audit.map((e) => e.event)).toEqual(expect.arrayContaining(['site.page.create', 'site.publish']));
        expect((await call('site_publish', { siteId: site.id, publish: ['nope'] })).isError).toBe(true);
    });

    it('site_publish is an error where the server cannot render', async () => {
        const { call, site } = await mcp({ render: 'client' });
        const res = await call('site_publish', { siteId: site.id });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toMatch(/does not render sites/);
    });

    it('lists form submissions with a status filter', async () => {
        const { call, a, site } = await mcp();
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        await a.agent.post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ a: 'via form' });
        const res = await call('site_form_submissions_list', { formId: form.id, status: 'new' });
        expect(res.structuredContent).toMatchObject({ total: 1, items: [{ data: { a: 'via form' } }] });
        expect((await call('site_form_submissions_list', { formId: form.id, status: 'spam' })).structuredContent.total).toBe(0);
        expect((await call('site_form_submissions_list', { formId: form.id, status: 'bogus' })).isError).toBe(true);
    });

    it('need the permissions on a protected server: hidden from the list and refused', async () => {
        const { h, tools, call, site, about } = await mcp();
        const { plugin, tokens } = await protect(h.cli, {
            reader: ['commands:execute', 'site:read'],
            editor: ['commands:execute', 'site:read', 'site:edit'],
            publisher: ['commands:execute', 'site:read', 'site:publish'],
            forms: ['commands:execute', 'site:forms'],
        });
        disposables.push(() => plugin.dispose());
        expect((await tools(tokens.reader)).map((t) => t.name).sort()).toEqual(['site_actions_list', 'site_automations_list', 'site_block_packs_list', 'site_blocks_catalog', 'site_data_collections', 'site_page_get', 'site_pages_list', 'site_part_get', 'site_parts_list', 'site_script_presets_list', 'site_scripts_list', 'site_sites_list', 'site_themes_list']);
        expect((await tools(tokens.editor)).map((t) => t.name).sort()).toEqual(['site_actions_list', 'site_automations_list', 'site_block_packs_list', 'site_blocks_catalog', 'site_data_collections', 'site_page_create', 'site_page_get', 'site_page_update', 'site_pages_list', 'site_part_get', 'site_parts_list', 'site_script_presets_list', 'site_scripts_list', 'site_sites_list', 'site_themes_list']);
        expect((await tools(tokens.publisher)).map((t) => t.name)).toContain('site_publish');
        expect((await tools(tokens.forms)).map((t) => t.name)).toEqual(['site_form_submissions_list']);
        const refused = await call('site_page_update', { id: about.id, revision: 1, title: 'x' }, tokens.reader);
        expect(refused.isError).toBe(true);
        expect(refused.content[0].text).toMatch(/site:edit|unknown tool|not found|permission/i);
        expect((await call('site_page_update', { id: about.id, revision: 1, title: 'x' }, tokens.editor)).isError).toBe(false);
        expect((await call('site_publish', { siteId: site.id, publish: [site.homePageId] }, tokens.editor)).isError).toBe(true);
        expect((await call('site_publish', { siteId: site.id, publish: [site.homePageId] }, tokens.publisher)).isError).toBe(false);
    });

    it('an unknown site names the sites the caller may read; a caller without site:read learns no name', async () => {
        const { h, a, call, site } = await mcp();
        await a.site({ name: 'Alpha', pathPrefix: '/alpha' });
        const missing = await call('site_pages_list', { siteId: 'my-site' });
        expect(missing.isError).toBe(true);
        expect(missing.content[0].text).toMatch(/^site not found: my-site; sites: Alpha \([0-9A-Z]{26}\), Demo \([0-9A-Z]{26}\)$/);
        expect(missing.content[0].text).toContain(`Demo (${site.id})`);
        const { plugin, tokens } = await protect(h.cli, { reader: ['commands:execute', 'site:read'], writer: ['commands:execute', 'site:edit'] });
        disposables.push(() => plugin.dispose());
        expect((await call('site_page_create', { siteId: 'nope', title: 'x' }, tokens.writer)).content[0].text).toBe('site not found: nope; there are no sites');
        expect((await call('site_pages_list', { siteId: 'nope' }, tokens.reader)).content[0].text).toMatch(/^site not found: nope; sites: Alpha .*Demo /);
        // a visitor's route says only "not found"
        const visitor = await request(h.cli.app).get('/api/qd/site/public/forms/nope');
        expect(visitor.status).toBe(404);
        expect(JSON.stringify(visitor.body)).not.toMatch(/Alpha|Demo|sites:/);
    });

    it('the list is capped at ten sites', async () => {
        const { a, call } = await mcp();
        for (let i = 0; i < 11; i++) await a.site({ name: `S${String(i).padStart(2, '0')}`, pathPrefix: `/s${i}` });
        const text = (await call('site_pages_list', { siteId: 'x' })).content[0].text as string;
        expect(text.endsWith(', …')).toBe(true);
        expect(text.match(/\(([0-9A-Z]{26})\)/g)).toHaveLength(10);
    });

    it('a read-only server leaves out the four writing tools', async () => {
        const h = await startSite('memory', { server: { mcp: { readOnly: true } as any } });
        harnesses.push(h);
        const res = await request(h.cli.app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
        const names: string[] = res.body.result.tools.map((t: any) => t.name).filter((n: string) => n.startsWith('site_'));
        // the read-only commands (marked read-only) are tools too: a read-only server lists every tool annotated read-only
        expect(names.sort()).toEqual(['site_actions_list', 'site_actions_recipes', 'site_actions_stats', 'site_actions_usage', 'site_automations_list', 'site_block_packs_list', 'site_blocks_catalog', 'site_blocks_list', 'site_data_collections', 'site_data_rows', 'site_data_sets_list', 'site_data_sets_show', 'site_datasets_list', 'site_export', 'site_flows', 'site_flows_list', 'site_form_submissions_list', 'site_forms_export', 'site_forms_list', 'site_forms_show', 'site_forms_submission_show', 'site_forms_submissions', 'site_info', 'site_media_list', 'site_media_show', 'site_media_usage', 'site_menus_items_get', 'site_menus_list', 'site_menus_show', 'site_page_get', 'site_pages_doc_get', 'site_pages_list', 'site_pages_revisions', 'site_pages_show', 'site_part_get', 'site_parts_doc_get', 'site_parts_list', 'site_parts_show', 'site_parts_usage', 'site_redirects_list', 'site_script_presets_list', 'site_scripts_list', 'site_scripts_presets', 'site_sites_check-address', 'site_sites_list', 'site_sites_show', 'site_stats', 'site_texts_list', 'site_theme_presets', 'site_theme_show', 'site_themes_download', 'site_themes_list', 'site_themes_preview', 'site_themes_show', 'site_themes_store', 'site_themes_store_list', 'site_versions_export', 'site_versions_list', 'site_versions_show']);
        for (const writing of ['site_page_create', 'site_page_update', 'site_publish', 'site_theme_apply', 'site_script_set', 'site_maintenance_set']) expect(names).not.toContain(writing);
    });
});
