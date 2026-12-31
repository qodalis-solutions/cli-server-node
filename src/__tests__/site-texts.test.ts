/** Site texts: named values that a block field shows through a binding; the step site.setting.set; a live site is built again when a page shows the changed text. */
import { afterEach, describe, expect, it } from 'vitest';
import { QdFlowsBuilder, SYSTEM_CALLER, type QdFlowsPluginResult } from '../../plugins/flows/index';
import { api, publish, startSite, type Harness } from './site/site-test-helpers';

describe('site texts', () => {
    let h: Harness;
    let flows: QdFlowsPluginResult | undefined;
    afterEach(async () => {
        await flows?.dispose();
        flows = undefined;
        await h?.dispose();
    });
    const start = async () => {
        h = await startSite('memory');
        flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).build();
        h.cli.mountPlugin(flows);
        await flows.ready;
        return api(h);
    };
    const bound = (id: string, name: string) => ({ id, type: 'richText', settings: { body: { bind: { text: name } } } });

    it('a text is set and listed; a block bound to it shows it; changing it builds the live site again; a page that does not use it costs no build', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        expect((await a.put(`/sites/${site.id}/texts/announcement`, { value: 'Open today' })).body).toMatchObject({ name: 'announcement', changed: true, rebuilt: false });
        const page = await a.page(site.id, { title: 'Bar', slug: 'bar', document: { version: 1, blocks: [bound('note', 'announcement')] } });
        await publish(a, site.id, [site.homePageId, page.id]);
        expect((await a.agent.get('/p/bar')).text).toContain('Open today');
        const versions = async () => (await a.get(`/sites/${site.id}/versions`)).body.total;
        const before = await versions();
        const changed = await a.put(`/sites/${site.id}/texts/announcement`, { value: 'Closed on Monday' });
        expect(changed.body).toMatchObject({ changed: true, rebuilt: true });
        // a text version is folded into its publish: the list of publishes is the same
        expect(await versions()).toBe(before);
        expect((await a.agent.get('/p/bar')).text).toContain('Closed on Monday');
        // the same value again, and a text no page shows: nothing is built
        expect((await a.put(`/sites/${site.id}/texts/announcement`, { value: 'Closed on Monday' })).body).toMatchObject({ changed: false, rebuilt: false });
        expect((await a.put(`/sites/${site.id}/texts/hours`, { value: '9 to 5' })).body).toMatchObject({ changed: true, rebuilt: false });
        expect(await versions()).toBe(before);
        expect((await a.get(`/sites/${site.id}/texts?size=1&page=1`)).body).toMatchObject({ total: 2, items: [{ name: 'announcement', value: 'Closed on Monday' }] });
        expect((await a.del(`/sites/${site.id}/texts/hours`)).status).toBe(204);
        expect((await a.del(`/sites/${site.id}/texts/hours`)).status).toBe(404);
    });

    it('names and values are checked (400 with the engine\'s code); limits: 100 texts', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        expect([(await a.put(`/sites/${site.id}/texts/Bad-Name`, { value: 'x' })).status, (await a.put(`/sites/${site.id}/texts/ok`, { value: 5 })).status]).toEqual([400, 400]);
        expect((await a.put(`/sites/${site.id}/texts/long`, { value: 'x'.repeat(2001) })).body.code).toBe('invalid_text_value');
        for (let i = 0; i < 100; i++) expect((await a.put(`/sites/${site.id}/texts/t${i}`, { value: 'v' })).status).toBe(200);
        const over = await a.put(`/sites/${site.id}/texts/one_more`, { value: 'v' });
        expect([over.status, over.body.code]).toEqual([400, 'too_many_texts']);
    });

    it('the step site.setting.set changes a text for a flow that grants site:edit and stays inside its site', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        const other = await a.site({ name: 'Other', pathPrefix: '/o' });
        const run = async (name: string, config: object, scope?: string) => {
            const definition = { schema: 1, permissions: ['site:edit'], ...(scope ? { scope: { plugin: 'site', id: scope } } : {}), nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 's', type: 'site.setting.set', config }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e0', from: 'trigger', to: 's', port: 'out' }, { id: 'e1', from: 's', to: 'done', port: 'out' }] };
            const flow = await flows!.service.create(SYSTEM_CALLER, { name, definition });
            await flows!.service.publish(SYSTEM_CALLER, flow.id, {});
            const { runId } = await flows!.service.startRun(flow.id, {}, SYSTEM_CALLER);
            return flows!.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 10, timeoutMs: 10_000 });
        };
        expect((await run('set-text', { site: site.id, name: 'announcement', value: 'Sale!' })).status).toBe('completed');
        expect((await a.get(`/sites/${site.id}/texts`)).body.items).toEqual([{ name: 'announcement', value: 'Sale!', usedBy: [] }]);
        expect((await run('foreign-text', { site: other.id, name: 'announcement', value: 'Sneaky' }, site.id)).status).toBe('failed');
        expect((await a.get(`/sites/${other.id}/texts`)).body.total).toBe(0);
    });

    it('a text says where it is used; deleting a used text is refused (409 text_in_use) unless force=1, which keeps its last value as plain text', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        await a.put(`/sites/${site.id}/texts/announcement`, { value: 'Open today' });
        await a.put(`/sites/${site.id}/texts/unused`, { value: 'x' });
        const page = await a.page(site.id, { title: 'Bar', slug: 'bar', document: { version: 1, blocks: [bound('note', 'announcement')] } });
        const part = (await a.post(`/sites/${site.id}/parts`, { kind: 'shared', name: 'Note', document: { version: 1, blocks: [bound('n2', 'announcement')] } })).body;
        const list = (await a.get(`/sites/${site.id}/texts`)).body.items;
        expect(list.find((t: any) => t.name === 'announcement').usedBy).toEqual(expect.arrayContaining([{ pageId: page.id, pageTitle: 'Bar' }, { partId: part.id, partName: 'Note' }]));
        expect(list.find((t: any) => t.name === 'unused').usedBy).toEqual([]);
        const refused = await a.del(`/sites/${site.id}/texts/announcement`);
        expect([refused.status, refused.body.code, refused.body.usedBy.length]).toEqual([409, 'text_in_use', 2]);
        expect((await a.del(`/sites/${site.id}/texts/unused`)).status).toBe(204);
        expect((await a.del(`/sites/${site.id}/texts/announcement?force=1`)).status).toBe(204);
        const after = (await a.get(`/pages/${page.id}`)).body;
        expect(JSON.stringify(after.document)).toContain('Open today');
        expect(JSON.stringify(after.document)).not.toContain('"bind"');
        expect(after.revision).toBe(page.revision + 1);
        expect(JSON.stringify((await a.get(`/parts/${part.id}`)).body.document)).not.toContain('"bind"');
        expect((await a.get(`/sites/${site.id}/texts`)).body.total).toBe(0);
    });

    it('a text change never publishes anything else: pending drafts, parts and settings stay unpublished; a version without a stored source says publish_needed', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        await a.put(`/sites/${site.id}/texts/announcement`, { value: 'v1' });
        const page = await a.page(site.id, { title: 'Bar', slug: 'bar', document: { version: 1, blocks: [bound('note', 'announcement')] } });
        await publish(a, site.id, [site.homePageId, page.id]);
        // pending: a new draft of the page, a new page, a new title of the site
        const current = (await a.get(`/pages/${page.id}`)).body;
        await a.put(`/pages/${page.id}`, { revision: current.revision, document: { version: 1, blocks: [bound('note', 'announcement'), { id: 'extra', type: 'richText', settings: { body: 'DRAFT ONLY' } }] } });
        const draftOnly = await a.page(site.id, { title: 'Hidden', slug: 'hidden' });
        await a.put(`/sites/${site.id}`, { title: 'A pending title', revision: (await a.get(`/sites/${site.id}`)).body.revision });
        const changed = await a.put(`/sites/${site.id}/texts/announcement`, { value: 'v2' });
        expect(changed.body).toMatchObject({ rebuilt: true, live: true });
        const live = (await a.agent.get('/p/bar')).text;
        expect(live).toContain('v2');
        expect(live).not.toContain('DRAFT ONLY');
        expect((await a.agent.get('/p/hidden')).status).toBe(404);
        expect((await a.get(`/pages/${draftOnly.id}`)).body.state).toBe('draft');
        expect((await a.get(`/pages/${page.id}`)).body.state).toBe('changed');
        expect(live).not.toContain('A pending title');
        // a flow-granted caller with site:edit only gets the same: no site:publish is needed
        const editor = (h.plugin as any).service;
        const sub = await editor.setText(site.id, 'announcement', { value: 'v3' }, { signedIn: true, can: (p: string) => p === 'site:edit' });
        expect(sub).toMatchObject({ rebuilt: true, live: true });
        // a version that has no stored source (made before it was kept) is not touched: the text waits for the next publish
        const active = (await a.get(`/sites/${site.id}`)).body.activeVersionId;
        (h.plugin as any).service.store.versionSources?.delete(active);
        const waiting = await a.put(`/sites/${site.id}/texts/announcement`, { value: 'v4' });
        expect(waiting.body).toMatchObject({ rebuilt: false, live: false, reason: 'publish_needed' });
        expect((await a.agent.get('/p/bar')).text).toContain('v3');
    });
});
