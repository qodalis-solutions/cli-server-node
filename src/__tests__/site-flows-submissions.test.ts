/**
 * Form moderation, fields set by a flow, the statuses and the steps site.submission.get|set_status|update|delete, with the event site:submission-status-changed.
 */
import { coerceRow } from '../../plugins/site/data';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { QdFlowsBuilder, SYSTEM_CALLER, type QdFlowsPluginResult } from '../../plugins/flows/index';
import { api, publish, startSite, type Harness } from './site/site-test-helpers';

describe('submissions: moderation, flow fields, statuses and steps', () => {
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
    const fields = [
        { name: 'who', label: 'Name', type: 'text', required: true },
        { name: 'message', label: 'Message', type: 'textarea' },
        { name: 'estimate', label: 'Estimate', type: 'number', setByFlow: true },
    ];
    const run = async (name: string, nodes: Array<[string, string, object]>, input: object = {}) => {
        const definition = {
            schema: 1,
            permissions: ['site:forms'],
            nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, ...nodes.map(([id, type, config]) => ({ id, type, config })), { id: 'done', type: 'control.end', config: {} }],
            edges: [{ id: 'e0', from: 'trigger', to: nodes[0][0], port: 'out' }, ...nodes.map(([id], i) => ({ id: `e${i + 1}`, from: id, to: i + 1 < nodes.length ? nodes[i + 1][0] : 'done', port: 'out' }))],
        };
        const flow = await flows!.service.create(SYSTEM_CALLER, { name, definition });
        await flows!.service.publish(SYSTEM_CALLER, flow.id, {});
        const { runId } = await flows!.service.startRun(flow.id, input, SYSTEM_CALLER);
        return flows!.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 10, timeoutMs: 10_000 });
    };
    const submit = (a: ReturnType<typeof api>, formId: string, data: Record<string, string>) => a.agent.post(`/api/qd/site/public/forms/${formId}`).type('form').send(data).redirects(0);
    const listOf = async (a: ReturnType<typeof api>, site: any, collection: string) => (await a.post(`/sites/${site.id}/data/rows`, { collection })).body;

    it('moderation on (the default): a public list shows approved submissions only; off: everything but spam and rejected; the form answers `moderation`', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields, publicFields: ['who', 'message'] })).body;
        expect(form.moderation).toBe(true);
        await a.put(`/sites/${site.id}`, { dataCollections: [`forms/${form.id.toLowerCase()}`] });
        await submit(a, form.id, { who: 'Ada', message: 'one' });
        await submit(a, form.id, { who: 'Bob', message: 'two' });
        await submit(a, form.id, { who: 'Eve', message: 'three' });
        const subs = (await a.get(`/forms/${form.id}/submissions?size=10`)).body.items;
        const byWho = (who: string) => subs.find((s: any) => s.data.who === who);
        await a.agent.patch(`/api/v1/qd/site/submissions/${byWho('Ada').id}`).send({ status: 'approved' });
        await a.agent.patch(`/api/v1/qd/site/submissions/${byWho('Bob').id}`).send({ status: 'rejected' });
        const rows = async () => ((await listOf(a, site, `forms/${form.id.toLowerCase()}`)).rows ?? []).map((r: any) => r.who).sort();
        expect(await rows()).toEqual(['Ada']);
        expect((await a.put(`/forms/${form.id}`, { moderation: false })).body.moderation).toBe(false);
        expect(await rows()).toEqual(['Ada', 'Eve']);
        await a.agent.patch(`/api/v1/qd/site/submissions/${byWho('Eve').id}`).send({ status: 'spam' });
        expect(await rows()).toEqual(['Ada']);
        expect((await a.agent.patch(`/api/v1/qd/site/submissions/${byWho('Eve').id}`).send({ status: 'bogus' })).status).toBe(400);
    });

    it('a field set by a flow is not on the public form, is not taken from a visitor, and is written by site.submission.update only', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Quote', fields, publicFields: ['who', 'estimate'] })).body;
        expect(form.fields.find((f: any) => f.name === 'estimate')).toMatchObject({ setByFlow: true, required: false });
        const bundle = (await a.post(`/sites/${site.id}/bundle`, { draft: true })).body.bundle;
        expect(bundle.forms.find((f: any) => f.id === form.id).fields.map((f: any) => f.name)).toEqual(['who', 'message']);
        await submit(a, form.id, { who: 'Ada', estimate: '999' });
        const sub = (await a.get(`/forms/${form.id}/submissions`)).body.items[0];
        expect(sub.data).toEqual({ who: 'Ada' });
        const ok = await run('set-estimate', [['u', 'site.submission.update', { submission: sub.id, values: { estimate: 290 } }]]);
        expect(ok.status).toBe('completed');
        expect((await a.get(`/forms/${form.id}/submissions`)).body.items[0].data).toEqual({ who: 'Ada', estimate: '290' });
        // a flow writes text: the public list reads it as the number it is
        expect(coerceRow({ who: 'Ada', estimate: '290' }, [{ name: 'estimate', label: 'E', type: 'number' } as any], true)).toEqual({ estimate: 290 });
        expect(coerceRow({ estimate: '-1.5' }, [{ name: 'estimate', label: 'E', type: 'number' } as any], true)).toEqual({ estimate: -1.5 });
        for (const bad of ['', ' 1', '1e3', '0x10', '1,5', 'lots', '1.', '.5']) expect(coerceRow({ estimate: bad }, [{ name: 'estimate', label: 'E', type: 'number' } as any], true)).toEqual({ estimate: null });
        const bad = await run('set-who', [['u', 'site.submission.update', { submission: sub.id, values: { who: 'Mallory' } }]]);
        expect(bad.status).toBe('failed');
        expect((await a.get(`/forms/${form.id}/submissions`)).body.items[0].data.who).toBe('Ada');
        const notNumber = await run('set-text', [['u', 'site.submission.update', { submission: sub.id, values: { estimate: 'lots' } }]]);
        expect(notNumber.status).toBe('failed');
    });

    it('statuses: set_status raises site:submission-status-changed; get reads; delete removes; a flow scoped to another site is refused', async () => {
        const a = await start();
        const seen: any[] = [];
        h.cli.eventBus.subscribe('site:submission-status-changed', (e: any) => void seen.push(e.data));
        const site = await a.site({ pathPrefix: '/p' });
        const other = await a.site({ name: 'Other', pathPrefix: '/o' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields, publicFields: ['who'] })).body;
        await submit(a, form.id, { who: 'Ada' });
        const sub = (await a.get(`/forms/${form.id}/submissions`)).body.items[0];
        const read = await run('get-sub', [['g', 'site.submission.get', { submission: sub.id }]]);
        expect(read.status).toBe('completed');
        const set = await run('approve-sub', [['s', 'site.submission.set_status', { submission: sub.id, status: 'approved' }]]);
        expect(set.status).toBe('completed');
        await new Promise((r) => setTimeout(r, 30));
        expect(seen).toEqual([expect.objectContaining({ siteId: site.id, formId: form.id, submissionId: sub.id, status: 'approved', previousStatus: 'new', formName: 'Guestbook' })]);
        // a flow of another site may not touch it
        const scoped = await flows!.service.create(SYSTEM_CALLER, {
            name: 'other-site-flow',
            definition: { schema: 1, permissions: ['site:forms'], scope: { plugin: 'site', id: other.id }, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'd', type: 'site.submission.delete', config: { submission: sub.id } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e0', from: 'trigger', to: 'd', port: 'out' }, { id: 'e1', from: 'd', to: 'done', port: 'out' }] },
        });
        await flows!.service.publish(SYSTEM_CALLER, scoped.id, {});
        const { runId } = await flows!.service.startRun(scoped.id, {}, SYSTEM_CALLER);
        expect((await flows!.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 10, timeoutMs: 10_000 })).status).toBe('failed');
        expect((await a.get(`/forms/${form.id}/submissions`)).body.total).toBe(1);
        const del = await run('delete-sub', [['d', 'site.submission.delete', { submission: sub.id }]]);
        expect(del.status).toBe('completed');
        expect((await a.get(`/forms/${form.id}/submissions`)).body.total).toBe(0);
        void request; void publish;
    });

    it('a bulk status change: many submissions of one form at once; the ones that are not the form\'s or are unknown are listed with a code', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields })).body;
        const other = (await a.post(`/sites/${site.id}/forms`, { name: 'Other', fields })).body;
        for (const who of ['Ada', 'Bob', 'Cy']) await submit(a, form.id, { who });
        await submit(a, other.id, { who: 'Zed' });
        const ids = (await a.get(`/forms/${form.id}/submissions?size=10`)).body.items.map((s: any) => s.id);
        const foreign = (await a.get(`/forms/${other.id}/submissions`)).body.items[0].id;
        const res = await a.post(`/sites/${site.id}/forms/${form.id}/submissions/status`, { ids: [...ids, foreign, 'nope'], status: 'approved' });
        expect(res.status).toBe(200);
        expect(res.body.changed).toBe(3);
        expect(res.body.failed).toEqual([{ id: foreign, code: 'not_found' }, { id: 'nope', code: 'not_found' }]);
        expect((await a.get(`/forms/${form.id}/submissions?size=10`)).body.items.every((s: any) => s.status === 'approved')).toBe(true);
        // the same status again changes nothing; bad bodies are 400
        expect((await a.post(`/sites/${site.id}/forms/${form.id}/submissions/status`, { ids, status: 'approved' })).body.changed).toBe(0);
        expect((await a.post(`/sites/${site.id}/forms/${form.id}/submissions/status`, { ids: [], status: 'approved' })).status).toBe(400);
        expect((await a.post(`/sites/${site.id}/forms/${form.id}/submissions/status`, { ids: Array(201).fill('x'), status: 'approved' })).status).toBe(400);
        expect((await a.post(`/sites/${site.id}/forms/${form.id}/submissions/status`, { ids, status: 'bogus' })).status).toBe(400);
        expect((await a.post(`/sites/${other.id}/forms/${form.id}/submissions/status`, { ids, status: 'new' })).status).toBe(404);
    });
});
