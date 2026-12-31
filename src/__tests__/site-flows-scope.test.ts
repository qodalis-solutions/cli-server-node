/** A flow scoped to a site stays inside it: every site step refuses what belongs to another site (out_of_scope), judged by the scope of the running version. */
import { afterEach, expect, it } from 'vitest';
import { QdFlowsBuilder, SYSTEM_CALLER, type QdFlowsPluginResult } from '../../plugins/flows/index';
import { api, doc, publish, startSite, type Harness } from './site/site-test-helpers';

let h: Harness;
let flows: QdFlowsPluginResult | undefined;
afterEach(async () => {
    await flows?.dispose();
    flows = undefined;
    await h?.dispose();
});

const ALL = ['site:read', 'site:edit', 'site:design', 'site:publish', 'site:forms', 'site:admin', 'files:read'];

it('every site step refuses another site than the one its flow is scoped to', async () => {
    h = await startSite('memory');
    flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).build();
    h.cli.mountPlugin(flows);
    await flows.ready;
    const a = api(h);
    const mine = await a.site({ name: 'Mine', pathPrefix: '/m' });
    const theirs = await a.site({ name: 'Theirs', pathPrefix: '/t' });
    const page = await a.page(theirs.id, { title: 'Offer', slug: 'offer', document: doc(['b1', 'Hi']) });
    const menu = (await a.post(`/sites/${theirs.id}/menus`, { name: 'Main', items: [] })).body;
    const form = (await a.post(`/sites/${theirs.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
    await a.agent.post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ a: 'x' });
    const submission = (await a.get(`/forms/${form.id}/submissions`)).body.items[0].id;
    const steps: Array<[string, object]> = [
        ['site.publish', { site: theirs.id }],
        ['site.page.unpublish', { site: theirs.id, page: page.id }],
        ['site.theme.apply', { site: theirs.id, theme: 'base' }],
        ['site.rebuild', { site: theirs.id }],
        ['site.submission.mark', { submission, status: 'read' }],
        ['site.submission.get', { submission }],
        ['site.submission.set_status', { submission, status: 'approved' }],
        ['site.submission.delete', { submission }],
        ['site.page.create', { site: theirs.id, title: 'X' }],
        ['site.page.update', { page: page.id, title: 'Y' }],
        ['site.page.duplicate', { page: page.id }],
        ['site.page.delete', { page: page.id }],
        ['site.block.set', { page: page.id, block: 'b1', fields: { body: 'z' } }],
        ['site.menu.set_item', { site: theirs.id, menu: menu.id, op: 'add', label: 'L', url: 'https://example.com' }],
        ['site.setting.set', { site: theirs.id, name: 'x', value: 'y' }],
        ['site.maintenance.set', { site: theirs.id, on: true }],
    ];
    let n = 0;
    for (const [type, config] of steps) {
        const definition = {
            schema: 1, permissions: ALL, scope: { plugin: 'site', id: mine.id },
            nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 's', type, config }, { id: 'done', type: 'control.end', config: {} }],
            edges: [{ id: 'e0', from: 'trigger', to: 's', port: 'out' }, { id: 'e1', from: 's', to: 'done', port: 'out' }],
        };
        const flow = await flows.service.create(SYSTEM_CALLER, { name: `scoped-${n++}`, definition });
        await flows.service.publish(SYSTEM_CALLER, flow.id, {}).catch((e) => {
            throw new Error(`${type}: ${e.message} ${JSON.stringify(e.details ?? e.issues)}`);
        });
        const { runId } = await flows.service.startRun(flow.id, {}, SYSTEM_CALLER);
        const result = await flows.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 10, timeoutMs: 10_000 });
        expect([type, result.status, (result.error as { code?: string } | null)?.code]).toEqual([type, 'failed', 'out_of_scope']);
    }
    // nothing of the other site changed
    expect((await a.get(`/sites/${theirs.id}`)).body.activeVersionId).toBeNull();
    expect((await a.get(`/sites/${theirs.id}`)).body.maintenance).toBeNull();
    expect((await a.get(`/pages/${page.id}`)).body.title).toBe('Offer');
    // the scope is the running version's: a draft that widens it does not
    const own = await flows.service.create(SYSTEM_CALLER, { name: 'widen', definition: { schema: 1, permissions: ALL, scope: { plugin: 'site', id: mine.id }, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 's', type: 'site.maintenance.set', config: { site: theirs.id, on: true } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e0', from: 'trigger', to: 's', port: 'out' }, { id: 'e1', from: 's', to: 'done', port: 'out' }] } });
    await flows.service.publish(SYSTEM_CALLER, own.id, {});
    const draft = await flows.service.get(SYSTEM_CALLER, own.id);
    await flows.service.saveDraft(SYSTEM_CALLER, own.id, { definition: { ...draft.definition, scope: { plugin: 'site', id: theirs.id } }, expectedRevision: draft.draftRevision });
    const { runId } = await flows.service.startRun(own.id, {}, SYSTEM_CALLER);
    expect((await flows.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 10, timeoutMs: 10_000 })).status).toBe('failed');
    void publish;
});
