/** A flow whose step raises the event that starts it stops at the flows plugin's hop limit: the site's events carry the run's depth. */
import { afterEach, expect, it } from 'vitest';
import request from 'supertest';
import { QdFlowsBuilder } from '../../plugins/flows/index';
import { api, publish, startSite, type Harness } from './site/site-test-helpers';

let h: Harness | undefined;
let flows: ReturnType<QdFlowsBuilder['build']> | undefined;
afterEach(async () => {
    await flows?.dispose();
    await h?.dispose();
    h = flows = undefined;
});

const system = { userId: 'system', userName: 'system', can: () => true };

it('a flow that saves the page it was started by stops at the hop limit; the event of a site published by a flow says cause: flow', async () => {
    h = await startSite('memory');
    const a = api(h);
    flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).setEventCatalog(() => ({ find: (type: string) => { const e = (h!.plugin as any).events.find((x: any) => x.type === type); return e ? { ...e, source: 'site' } : undefined; } }) as any).setScheduler({ register: () => 'job', unregister: () => true, updateOptionsAsync: async () => undefined } as any).build();
    h.cli.mountPlugin(flows);
    await flows.ready;
    const site = await a.site({ pathPrefix: '/p' });
    const page = await a.page(site.id, { title: 'Loop', slug: 'loop' });
    await h.cli.startEvents();
    const definition = {
        schema: 1, permissions: ['site:edit', 'site:read'], scope: { plugin: 'site', id: site.id },
        nodes: [
            { id: 'trigger', type: 'trigger.event', config: { event: 'site:page-saved', filter: `data.siteId == '${site.id}'` } },
            { id: 'save', type: 'site.page.update', config: { page: '{{ trigger.data.pageId }}', seoDescription: 'looped' } },
            { id: 'done', type: 'control.end', config: {} },
        ],
        edges: [{ id: 'e0', from: 'trigger', to: 'save', port: 'out' }, { id: 'e1', from: 'save', to: 'done', port: 'out' }],
    };
    const flow = await flows.service.create(system, { name: 'loop', definition });
    await flows.service.publish(system, flow.id, {});
    await flows.service.setEnabled(system, flow.id, true);
    // one person's save starts it
    const current = (await a.get(`/pages/${page.id}`)).body;
    await a.put(`/pages/${page.id}`, { revision: current.revision, title: 'Loop 2' });
    const runs = async () => ((await request(h!.cli.app).get(`/api/v1/qd/flows/runs?flow=${flow.id}&size=100`)).body.items ?? []) as any[];
    await new Promise((r) => setTimeout(r, 1500));
    const first = (await runs()).length;
    await new Promise((r) => setTimeout(r, 700));
    const second = (await runs()).length;
    expect(first).toBeGreaterThan(1);
    expect(first).toBeLessThanOrEqual(9);
    expect(second).toBe(first);
    // a publish a flow causes is marked
    const seen: Array<Record<string, unknown>> = [];
    h.cli.builder; // keep the harness referenced
    (h.plugin as any).service.options.publishEvent = async (type: string, data: Record<string, unknown>, chain?: { hops: number }) => void seen.push({ type, ...data, chain });
    await (h.plugin as any).service.withFlow({ hops: 3, correlationId: 'run-1' }, () => (h!.plugin as any).service.publish(site.id, { publish: [site.homePageId], unpublish: [] }, { signedIn: true, can: () => true }));
    expect(seen.find((e) => e.type === 'site:published')).toMatchObject({ cause: 'flow', chain: { hops: 4, correlationId: 'run-1' } });
    void publish;
});
