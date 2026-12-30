/** The site commands for publishing, versions, redirects, export, flows and data: success, validation error, permission refusal, not found, --yes. */
import { afterEach, describe, expect, it } from 'vitest';
import { QdFlowsBuilder, SYSTEM_CALLER, type QdFlowsPluginResult } from '../../plugins/flows/index';
import { runCommand, protect } from './command-test-helpers';
import { cleanup, json } from './site/commands-helpers';
import { api, startSite, type Harness } from './site/site-test-helpers';

const t = cleanup();
const READER = ['commands:execute', 'site:read'];

describe('site publish, versions, redirects, export', () => {
    it('publish: pages, --all, --unpublish (needs --yes), --note, the client-render refusal; versions show/activate/rm/export by <site>:<number>', async () => {
        const { run, a, site } = await t.start();
        expect((await run('site publish Demo --pages /missing')).plain).toMatch(/page not found/);
        // a page is named by <site>:<path>, the site by its name or its address, or by id
        expect((await run('site publish Demo --pages Demo:/about,/demo:/ --note First')).plain).toMatch(/Version 1 is live \(\d+ files\)/);
        expect((await a.get(`/sites/${site.id}/versions`)).body.items[0].note).toBe('First');
        await run('site pages create Demo Blog slug=blog');
        expect((await run('site publish Demo --all --note Second')).plain).toMatch(/Version 2 is live/);
        expect((await a.agent.get('/demo/blog')).status).toBe(200);
        const guard = await run('site publish Demo --unpublish Demo:/blog');
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would take 1 page\(s\) off the live site/);
        expect((await run('site publish Demo --unpublish Demo:/blog --yes')).plain).toMatch(/Version 3 is live/);
        expect((await a.agent.get('/demo/blog')).status).toBe(404);
        expect((await run('site publish')).plain).toMatch(/usage: site publish <site>/);
        expect((await run('site publish nothing')).plain).toMatch(/site not found/);

        const versions = json((await run('site versions list Demo --json --size 2')).text);
        expect([versions.items.length, versions.total]).toEqual([2, 3]);
        expect((await run('site versions show Demo:1')).plain).toMatch(/Number: 1/);
        expect(json((await run('site versions show Demo:2 --json')).text)).toMatchObject({ number: 2, note: 'Second' });
        expect((await run('site versions show Demo:9')).plain).toMatch(/version not found: 9 of Demo/);
        expect((await run('site versions show nope')).plain).toMatch(/version not found/);
        const guardActivate = await run('site versions activate Demo:1');
        expect(guardActivate.exitCode).toBe(1);
        expect(guardActivate.plain).toMatch(/Would make version 1 the live one/);
        expect((await run('site versions activate Demo:1 --yes')).plain).toMatch(/Version 1 is live/);
        expect((await run('site versions rm Demo:1 --yes')).plain).toMatch(/active version cannot be deleted/);
        expect((await run('site versions rm Demo:2')).plain).toMatch(/Would delete version 2/);
        expect((await run('site versions rm Demo:2 --yes')).plain).toMatch(/Version 2 deleted/);
        const v1 = json((await run('site versions show Demo:1 --json')).text);
        expect((await run('site versions export Demo:1')).plain.trim()).toBe(`/api/v1/qd/site/versions/${v1.id}/export`);
        expect((await run('site export Demo')).plain.trim()).toBe(`/api/v1/qd/site/versions/${v1.id}/export`);
    });

    it('publish on a server that cannot render says where to publish; permissions name site:publish and site:admin', async () => {
        const client = await t.start({ render: 'client' });
        const res = await client.run('site publish Demo');
        expect(res.exitCode).toBe(1);
        expect(res.plain).toMatch(/publish from the Console or with `site-engine publish`/);
        const { h, run, a, site } = await t.start();
        await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId] });
        const tokens = await t.protectServer(h, { reader: READER, publisher: [...READER, 'site:publish'] });
        for (const [line, permission] of [['site publish Demo', 'site:publish'], ['site versions activate Demo:1 --yes', 'site:publish'], ['site versions rm Demo:1 --yes', 'site:admin'], ['site export Demo', 'site:admin'], ['site versions export Demo:1', 'site:admin'], ['site redirects add Demo /a /b', 'site:publish']]) {
            const out = await run(line, tokens.reader);
            expect(out.plain + JSON.stringify(out.body), line).toMatch(new RegExp(permission));
        }
        expect((await run('site versions list Demo', tokens.reader)).exitCode).toBe(0);
        expect((await run('site publish Demo', tokens.publisher)).exitCode).toBe(0);
    });

    it('redirects: add, list (paged), rm needs --yes; validation errors', async () => {
        const { run } = await t.start();
        expect((await run('site redirects list Demo')).plain).toContain('No redirects');
        expect((await run('site redirects add Demo /old /about')).plain).toMatch(/Redirect \/old -> \/about added/);
        expect((await run('site redirects add Demo /older https://example.com/x')).exitCode).toBe(0);
        const list = json((await run('site redirects list Demo --json --size 1')).text);
        expect([list.items.length, list.total]).toEqual([1, 2]);
        expect((await run('site redirects add Demo /old /again')).plain).toMatch(/redirect from this path already|exists/i);
        expect((await run('site redirects add Demo old /x')).plain).toMatch(/fromPath must be a path/);
        expect((await run('site redirects add Demo /x')).plain).toMatch(/usage: site redirects add/);
        const id = list.items[0].id;
        const guard = await run(`site redirects rm ${id}`);
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would delete the redirect/);
        expect((await run(`site redirects rm ${id} --yes`)).plain).toMatch(/Redirect deleted/);
        expect((await run(`site redirects rm ${id} --yes`)).plain).toMatch(/redirect not found/);
    });
});

describe('site flows', () => {
    let h: Harness;
    let flows: QdFlowsPluginResult | undefined;
    afterEach(async () => {
        await flows?.dispose();
        flows = undefined;
        await h?.dispose();
    });
    it('lists the flows scoped to a site; says so when the flows plugin is not loaded', async () => {
        h = await startSite('memory');
        const a = api(h);
        const site = await a.site({ name: 'Demo' });
        const none = await runCommand(h.cli, 'site flows list Demo');
        expect(none.exitCode).toBe(1);
        expect(none.plain).toMatch(/flows plugin is not loaded/);
        flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).build();
        h.cli.mountPlugin(flows);
        await flows.ready;
        expect((await runCommand(h.cli, 'site flows list Demo')).plain).toContain('No flows for this site');
        const definition = { schema: 1, permissions: [], scope: { plugin: 'site', id: site.id }, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e0', from: 'trigger', to: 'done', port: 'out' }] };
        await flows.service.create(SYSTEM_CALLER, { name: 'site-flow', definition });
        const list = await runCommand(h.cli, 'site flows list Demo --json');
        expect(json(list.text)).toMatchObject({ total: 1, items: [{ name: 'site-flow' }] });
        expect((await runCommand(h.cli, 'site flows list nothing')).plain).toMatch(/site not found/);
        const { plugin, tokens } = await protect(h.cli, { nobody: ['commands:execute', 'site:read'] });
        try {
            const refused = await runCommand(h.cli, 'site flows list Demo', tokens.nobody);
            expect(refused.exitCode).toBe(1);
            expect(refused.plain).toMatch(/flows:read/);
        } finally {
            plugin.dispose();
        }
    });
});

describe('site data', () => {
    const fake = () => {
        const explorer = {
            sources: () => [{ name: 'db', kind: 'sql', readOnly: true, description: '' }],
            schema: async () => ({}),
            canQuery: () => true,
            async execute() {
                return { success: true, columns: ['name', 'age', 'id'], rows: [['Ann', 31, 1], ['Bob', '40', 2]] };
            },
        };
        const names = new Map<string, unknown>([['data-explorer', explorer], ['site.sources:fake', { id: 'fake', label: 'Fake', collections: () => [{ id: 'plain', label: 'Plain', fields: [{ name: 'name', label: 'Name', type: 'text' }] }], rows: async () => [{ name: 'one' }, { name: 'two' }], get: async () => null }]]);
        return { get: (n: string) => names.get(n), set: (n: string, v: unknown) => void names.set(n, v), names: (prefix = '') => [...names.keys()].filter((k) => k.startsWith(prefix)) };
    };
    const startData = async (withExplorer = true) => {
        const services = fake();
        if (!withExplorer) services.set('data-explorer', undefined);
        h = await startSite('memory', { configure: (b) => b.useServices(services as never) });
        const a = api(h);
        await a.site({ name: 'Demo' });
        return { a, run: (line: string, token?: string) => runCommand(h.cli, line, token) };
    };
    const fields = '[{"name":"name","type":"text"},{"name":"age","label":"Age","type":"number"},{"name":"id","type":"number"}]';
    afterEach(async () => h?.dispose());
    let h: Harness;

    it('collections and rows of a site', async () => {
        const { run, a } = await startData();
        expect((await run('site data collections Demo')).plain).toMatch(/fake\/plain/);
        expect(json((await run('site data collections Demo --json --size 1')).text).total).toBeGreaterThanOrEqual(1);
        const site = (await a.get('/sites')).body.items[0];
        await a.put(`/sites/${site.id}`, { dataCollections: ['fake/plain'] });
        expect((await run('site data rows Demo fake/plain')).plain).toMatch(/one/);
        expect(json((await run('site data rows Demo fake/plain --limit 1 --json')).text).rows).toHaveLength(1);
        expect((await run('site data rows Demo content/none')).exitCode).toBe(1);
        expect((await run('site data rows Demo')).plain).toMatch(/usage: site data rows/);
        expect((await run('site data collections')).plain).toMatch(/usage: site data collections/);
    });

    it('data sets: create, list, show, set, the round trip, test, rm; errors and the permission', async () => {
        const { run } = await startData();
        expect((await run('site data sets')).plain).toContain('No data sets');
        const made = await run(`site data sets create people name=People source=db query="select name, age, id from people" key=id --json '${fields}'`);
        expect(made.plain).toMatch(/Data set "People" created: collection datasets\/people/);
        expect(json((await run('site data sets list --json')).text).total).toBe(1);
        expect((await run('site data sets list')).plain).toMatch(/people/);
        const shown = (await run('site data sets show people --json')).text;
        expect(json(shown)).toMatchObject({ id: 'people', source: 'db', keyField: 'id' });
        expect((await run('site data sets show people')).plain).toMatch(/select name, age, id from people/);
        expect((await run(`site data sets set people --json '${shown.replace(/'/g, "'\\''")}'`)).plain).toMatch(/No change/);
        expect((await run('site data sets set people name=Humans')).plain).toMatch(/Data set "Humans" saved/);
        expect((await run('site data sets set people name=Humans')).plain).toMatch(/No change/);
        expect((await run('site data sets set people')).plain).toMatch(/nothing to change/);
        expect((await run('site data sets set people colour=red')).plain).toMatch(/unknown key "colour"; the keys are: name, source, query, key/);
        expect((await run('site data sets set people source=nope')).plain).toMatch(/no source nope/);
        expect((await run('site data sets set people query="a; b"')).plain).toMatch(/one statement/);
        expect((await run('site data sets create Bad_Id name=x source=db query="select 1"')).plain).toMatch(/id must be/);
        expect((await run('site data sets create people name=x source=db query="select 1"')).plain).toMatch(/fields must be a list/);
        expect((await run('site data sets show nope')).plain).toMatch(/data set not found/);
        const test = await run('site data sets test source=db query="select name from people"');
        expect(test.plain).toMatch(/Ann/);
        expect((await run('site data sets test source=db')).plain).toMatch(/query is required/);
        const guard = await run('site data sets rm people');
        expect(guard.exitCode).toBe(1);
        expect(guard.plain).toMatch(/Would delete the data set "Humans"/);
        expect((await run('site data sets rm people --yes')).plain).toMatch(/Data set "Humans" deleted/);
        expect((await run('site data sets rm people --yes')).plain).toMatch(/data set not found/);
    });

    it('data sets need the data explorer (409) and site:admin', async () => {
        const { run } = await startData(false);
        const res = await run('site data sets list');
        expect(res.exitCode).toBe(1);
        expect(res.plain).toMatch(/data explorer is not loaded/);
        const { plugin, tokens } = await protect(h.cli, { reader: READER });
        try {
            const refused = await run('site data sets list', tokens.reader);
            expect(refused.plain + JSON.stringify(refused.body)).toMatch(/site:admin/);
        } finally {
            plugin.dispose();
        }
    });
});
