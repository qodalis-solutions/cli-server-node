/**
 * Site flows, server side: the events in the catalogue (every one with siteId and siteName), the steps site.publish, site.page.unpublish, site.rebuild and
 * site.submission.mark (with the flows plugin; without it the site plugin is unchanged), flows scoped to a site, and deleting a site disables them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { QdFlowsBuilder, SYSTEM_CALLER, type QdFlowsPluginResult, type FlowsCaller } from '../../plugins/flows/index';
import { QdMessagingBuilder } from '../../plugins/messaging/index';
import { api, doc, formBlock, publish, startSite, type Harness } from './site/site-test-helpers';

const F = '/api/v1/qd/flows';
const EVENTS = ['site:form-submitted', 'site:published', 'site:page-saved', 'site:page-published', 'site:theme-applied', 'site:address-changed'];

describe('site flows', () => {
    let h: Harness;
    let flows: QdFlowsPluginResult | undefined;
    afterEach(async () => {
        await flows?.dispose();
        flows = undefined;
        await h?.dispose();
    });
    const start = async (withFlows = true) => {
        h = await startSite('memory');
        if (withFlows) {
            flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).build();
            h.cli.mountPlugin(flows);
            await flows.ready;
        }
        return api(h);
    };
    const flowOf = (nodes: Array<[string, string, object]>, permissions: string[], extra: object = {}) => ({
        schema: 1,
        permissions,
        ...extra,
        nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, ...nodes.map(([id, type, config]) => ({ id, type, config })), { id: 'done', type: 'control.end', config: {} }],
        edges: [{ id: 'e0', from: 'trigger', to: nodes[0][0], port: 'out' }, ...nodes.map(([id], i) => ({ id: `e${i + 1}`, from: id, to: i + 1 < nodes.length ? nodes[i + 1][0] : 'done', port: 'out' }))],
    });
    const run = async (name: string, definition: object, input: object = {}, caller: FlowsCaller = SYSTEM_CALLER) => {
        const flow = await flows!.service.create(SYSTEM_CALLER, { name, definition });
        await flows!.service.publish(SYSTEM_CALLER, flow.id, {}).catch((e) => {
            throw new Error(`${e.message} ${JSON.stringify(e.details)}`);
        });
        const { runId } = await flows!.service.startRun(flow.id, input, caller);
        return flows!.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 10, timeoutMs: 10_000 });
    };

    it('the six events are in the catalogue, with siteId and siteName', async () => {
        const a = await start(false);
        const catalog = (await a.agent.get('/api/v1/qd/events/catalog?q=site:&size=100')).body;
        const list: any[] = Array.isArray(catalog) ? catalog : (catalog.items ?? catalog.events ?? []);
        for (const type of EVENTS) {
            const e = list.find((x) => x.type === type);
            expect(e, type).toBeTruthy();
            expect(Object.keys(e.schema.properties)).toEqual(expect.arrayContaining(['siteId', 'siteName']));
        }
        expect(Object.keys(list.find((x) => x.type === 'site:form-submitted').schema.properties)).toEqual(expect.arrayContaining(['formId', 'formName', 'submissionId', 'data', 'pagePath']));
    });

    it('the events are raised after the change, each with siteId and siteName', async () => {
        const a = await start(false);
        const seen: Array<{ type: string; data: any }> = [];
        h.cli.eventBus.subscribe('site:*', (e: any) => void seen.push({ type: e.type, data: e.data }));
        const site = await a.site({ name: 'Shop', pathPrefix: '/shop' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Contact', fields: [{ name: 'email', label: 'Email', type: 'text' }] })).body;
        const page = await a.page(site.id, { title: 'About', slug: 'about', document: { version: 1, blocks: [formBlock('b1', form.id)] } });
        await a.put(`/pages/${page.id}`, { revision: 1, title: 'About us' });
        await publish(a, site.id, [site.homePageId, page.id]);
        await a.agent.post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ email: 'ana@example.com', _page: '/about' }).redirects(0);
        await a.put(`/sites/${site.id}`, { theme: { ...(await a.get(`/sites/${site.id}`)).body.theme, radius: 4 } });
        await a.put(`/sites/${site.id}`, { pathPrefix: '/store' });
        await new Promise((r) => setTimeout(r, 20));
        const by = (type: string) => seen.filter((e) => e.type === type).map((e) => e.data);
        for (const type of EVENTS) expect(by(type).length, type).toBeGreaterThan(0);
        for (const e of seen.filter((x) => EVENTS.includes(x.type))) expect(e.data).toMatchObject({ siteId: site.id });
        expect(by('site:published')[0]).toMatchObject({ siteName: 'Shop', number: 1 });
        expect(by('site:page-saved').map((d) => d.action)).toEqual(expect.arrayContaining(['create', 'update']));
        const copy = await a.post(`/pages/${page.id}/duplicate`, {});
        expect(copy.status).toBe(201);
        await new Promise((r) => setTimeout(r, 20));
        expect(by('site:page-saved').map((d) => d.action)).toContain('duplicate');
        expect(by('site:page-published').map((d) => d.path).sort()).toEqual(['/', '/about']);
        expect(by('site:form-submitted')[0]).toMatchObject({ siteName: 'Shop', formName: 'Contact', pagePath: '/about', data: { email: 'ana@example.com' } });
        expect(by('site:address-changed')[0]).toMatchObject({ pathPrefix: '/store', previousPathPrefix: '/shop', rebuilt: true });
        expect(by('site:theme-applied')[0]).toMatchObject({ siteName: 'Shop' });
        // spam raises no form event
        const before = by('site:form-submitted').length;
        await a.agent.post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ email: 'x', website: 'spam' }).redirects(0);
        expect(by('site:form-submitted').length).toBe(before);
    });

    it('without the flows plugin the site plugin loads and works, and nothing breaks', async () => {
        const a = await start(false);
        const site = await a.site();
        const v = await publish(a, site.id, [site.homePageId]);
        expect(v.number).toBe(1);
        expect((await a.agent.get(`${F}/steps`)).status).toBe(404);
        expect((await a.del(`/sites/${site.id}`)).status).toBe(204);
    });

    it('the steps are listed with their group, permission and settings', async () => {
        await start();
        const steps = (await request(h.cli.app).get(`${F}/steps`)).body as any[];
        for (const type of ['site.publish', 'site.page.unpublish', 'site.rebuild', 'site.theme.apply', 'site.submission.mark']) {
            expect(steps.find((s) => s.type === type), type).toMatchObject({ group: 'Site', available: true });
        }
        expect(steps.find((s) => s.type === 'site.publish').requiredPermissions).toEqual(['site:publish']);
        expect(steps.find((s) => s.type === 'site.submission.mark').requiredPermissions).toEqual(['site:forms']);
        expect(steps.find((s) => s.type === 'site.theme.apply').requiredPermissions).toEqual(['site:design']);
        expect(steps.find((s) => s.type === 'site.publish').configSchema.required).toEqual(['site']);
    });

    it('site.publish publishes the drafts and changed pages (or the pages chosen), site.page.unpublish takes one offline, site.rebuild builds again', async () => {
        const a = await start();
        const site = await a.site({ name: 'Shop', pathPrefix: '/shop' });
        const about = await a.page(site.id, { title: 'About', slug: 'about', document: doc(['b1', 'About us']) });
        const team = await a.page(site.id, { title: 'Team', slug: 'team', document: doc(['b1', 'Team']) });
        const grant = ['site:publish'];
        const one = await run('publish-chosen', flowOf([['p', 'site.publish', { site: site.id, pages: ['/', '/about'], note: 'chosen' }]], grant));
        expect(one.status).toBe('completed');
        expect((await a.get(`/pages/${about.id}`)).body.state).toBe('published');
        expect((await a.get(`/pages/${team.id}`)).body.state).toBe('draft');
        // by the site's name, every draft and changed page
        const all = await run('publish-all', flowOf([['p', 'site.publish', { site: 'Shop' }]], grant));
        expect(all.status).toBe('completed');
        expect((await a.get(`/pages/${team.id}`)).body.state).toBe('published');
        expect((await a.get(`/sites/${site.id}/versions`)).body.items.map((v: any) => v.number)).toEqual([2, 1]);
        const off = await run('unpublish', flowOf([['u', 'site.page.unpublish', { site: site.id, page: '/team' }]], grant));
        expect(off.status).toBe('completed');
        expect((await a.get(`/pages/${team.id}`)).body.state).toBe('draft');
        expect((await a.get(`/pages/${about.id}`)).body.state).toBe('published');
        expect((await a.put(`/pages/${about.id}`, { revision: 1, title: 'Edited, not published' })).status).toBe(200);
        const rebuilt = await run('rebuild', flowOf([['r', 'site.rebuild', { site: site.id }]], grant));
        expect(rebuilt.status).toBe('completed');
        expect((await a.get(`/versions/${rebuilt.output?.versionId ?? (await a.get(`/sites/${site.id}/versions`)).body.items[0].id}`)).body.note).toBe('Rebuilt');
        // a rebuild publishes no draft: the edited page is still "changed"
        expect((await a.get(`/pages/${about.id}`)).body.state).toBe('changed');
    });

    it('site.theme.apply puts a bundled theme on a site and publishes nothing', async () => {
        const a = await start();
        const site = await a.site({ name: 'Shop', pathPrefix: '/shop' });
        const run1 = await run('theme', flowOf([['t', 'site.theme.apply', { site: 'Shop', theme: 'base', chrome: 'keep' }]], ['site:design']));
        expect(run1.status).toBe('completed');
        const bad = await run('theme-bad', flowOf([['t', 'site.theme.apply', { site: site.id, theme: 'nope' }]], ['site:design']));
        expect(bad.status).not.toBe('completed');
        expect((await a.get(`/sites/${site.id}/versions`)).body.items).toEqual([]);
    });

    it('a step runs as the flow: without the permission it fails; a wrong site or page is a config error', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        // a flow that does not grant site:publish cannot be published (the step lists it as required)
        const draft = await flows!.service.create(SYSTEM_CALLER, { name: 'no-permission', definition: flowOf([['p', 'site.publish', { site: site.id }]], []) });
        await expect(flows!.service.publish(SYSTEM_CALLER, draft.id, {})).rejects.toMatchObject({ code: 'invalid_definition' });
        expect((await a.get(`/sites/${site.id}/versions`)).body.total).toBe(0);
        const ghost = await run('ghost-site', flowOf([['p', 'site.publish', { site: 'nope' }]], ['site:publish']));
        expect([ghost.status, ghost.error?.code]).toEqual(['failed', 'config_error']);
        const page = await run('ghost-page', flowOf([['u', 'site.page.unpublish', { site: site.id, page: '/missing' }]], ['site:publish']));
        expect([page.status, page.error?.code]).toEqual(['failed', 'config_error']);
    });

    it('site.submission.mark marks a submission read or spam, from a flow started by site:form-submitted', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Contact', fields: [{ name: 'email', label: 'Email', type: 'text' }] })).body;
        const flow = await flows!.service.create(SYSTEM_CALLER, {
            name: 'mark-spam',
            definition: {
                schema: 1,
                permissions: ['site:forms'],
                nodes: [
                    { id: 'trigger', type: 'trigger.event', config: { event: 'site:form-submitted', filter: `data.siteId == "${site.id}"` } },
                    { id: 'mark', type: 'site.submission.mark', config: { submission: '{{ trigger.data.submissionId }}', status: 'spam' } },
                    { id: 'done', type: 'control.end', config: {} },
                ],
                edges: [{ id: 'e1', from: 'trigger', to: 'mark', port: 'out' }, { id: 'e2', from: 'mark', to: 'done', port: 'out' }],
            },
        });
        await flows!.service.publish(SYSTEM_CALLER, flow.id, {});
        await flows!.service.setEnabled(SYSTEM_CALLER, flow.id, true);
        await h.cli.startEvents();
        await new Promise((r) => setTimeout(r, 100));
        await a.agent.post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ email: 'ana@example.com' }).redirects(0);
        let status = 'new';
        for (let i = 0; i < 200 && status === 'new'; i++) {
            await new Promise((r) => setTimeout(r, 25));
            status = (await a.get(`/forms/${form.id}/submissions`)).body.items[0]?.status ?? 'new';
        }
        if (status === 'new') {
            const row = (await request(h.cli.app).get(`${F}/${flow.id}`)).body;
            throw new Error(`not started: ${JSON.stringify({ err: row.lastTriggerError, runs: (await request(h.cli.app).get(`${F}/runs?flow=${flow.id}`)).body.items.map((r: any) => [r.status, r.error]) })}`);
        }
        expect(status).toBe('spam');
        const sub = (await a.get(`/forms/${form.id}/submissions`)).body.items[0];
        const read = await run('mark-read', flowOf([['m', 'site.submission.mark', { submission: sub.id, status: 'read' }]], ['site:forms']));
        expect(read.status).toBe('completed');
        expect((await a.get(`/forms/${form.id}/submissions`)).body.items[0].status).toBe('read');
        // approved (what a moderation flow does: the entry then shows in a public list) works; another status is refused when the flow is saved for publishing
        const approved = await run('mark-approved', flowOf([['m', 'site.submission.mark', { submission: sub.id, status: 'approved' }]], ['site:forms']));
        expect(approved.status).toBe('completed');
        expect((await a.get(`/forms/${form.id}/submissions`)).body.items[0].status).toBe('approved');
        const bad = await flows!.service.create(SYSTEM_CALLER, { name: 'mark-bad', definition: flowOf([['m', 'site.submission.mark', { submission: sub.id, status: 'new' }]], ['site:forms']) });
        expect(bad.issues.map((i: any) => [i.code, i.field])).toContainEqual(['invalid_field', 'status']);
    });

    it('the demo\'s contact flow: a submission of the Contact form (only that form) starts a flow scoped to the site, and its email lands in the capture inbox with the submitted values', async () => {
        const a = await start();
        const messaging = new QdMessagingBuilder().useMemory().setConsoleDir(false).build();
        messaging.service.addBuiltinProvider('capture');
        h.cli.mountPlugin(messaging);
        await messaging.ready;
        const site = await a.site({ pathPrefix: '/p' });
        const contact = (await a.post(`/sites/${site.id}/forms`, { name: 'Contact', fields: [{ name: 'name', label: 'Name', type: 'text' }, { name: 'email', label: 'Email', type: 'email' }, { name: 'message', label: 'Message', type: 'textarea' }] })).body;
        const other = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'message', label: 'Message', type: 'textarea' }] })).body;
        const flow = await flows!.service.create(SYSTEM_CALLER, {
            name: 'site-demo-contact',
            definition: {
                schema: 1,
                permissions: ['messaging:send'],
                scope: { plugin: 'site', id: site.id },
                nodes: [
                    { id: 'trigger', type: 'trigger.event', config: { event: 'site:form-submitted', filter: `data.siteId == '${site.id}' && data.formId == '${contact.id}'` } },
                    { id: 'email_me', type: 'messaging.send', config: { channel: 'email', to: 'owner@harbor.example', subject: 'New message from {{ trigger.data.data.name }}', body: '{{ trigger.data.data.email }}: {{ trigger.data.data.message }}' } },
                    { id: 'done', type: 'control.end', config: {} },
                ],
                edges: [{ id: 'e1', from: 'trigger', to: 'email_me', port: 'out' }, { id: 'e2', from: 'email_me', to: 'done', port: 'out' }],
            },
        });
        await flows!.service.publish(SYSTEM_CALLER, flow.id, {});
        await flows!.service.setEnabled(SYSTEM_CALLER, flow.id, true);
        await h.cli.startEvents();
        await new Promise((r) => setTimeout(r, 100));
        await a.agent.post(`/api/qd/site/public/forms/${other.id}`).type('form').send({ message: 'not for the flow' }).redirects(0);
        await a.agent.post(`/api/qd/site/public/forms/${contact.id}`).type('form').send({ name: 'Ada', email: 'ada@example.com', message: 'Hello Harbor' }).redirects(0);
        let inbox: any[] = [];
        for (let i = 0; i < 200 && inbox.length === 0; i++) {
            await new Promise((r) => setTimeout(r, 25));
            const res = await request(h.cli.app).get('/api/v1/qd/messaging/capture');
            inbox = res.body.items ?? [];
        }
        expect(inbox.length).toBe(1);
        expect(JSON.stringify(inbox[0])).toContain('New message from Ada');
        expect(JSON.stringify(inbox[0])).toContain('ada@example.com: Hello Harbor');
        const runs = (await request(h.cli.app).get(`${F}/runs?flow=${flow.id}`)).body.items;
        expect(runs.length).toBe(1);
        await messaging.dispose?.();
    });

    describe('flows scoped to a site', () => {
        const scoped = (site: string, extra: object = {}) => ({ ...flowOf([['s', 'control.set', { values: { a: 1 } }]], []), scope: { plugin: 'site', id: site }, ...extra });

        it('scope is validated, kept by canonicalization and YAML, listed and filtered with paging', async () => {
            const a = await start();
            const s1 = await a.site({ name: 'One', pathPrefix: '/one' });
            const s2 = await a.site({ name: 'Two', pathPrefix: '/two' });
            const f1 = await flows!.service.create(SYSTEM_CALLER, { name: 'one-a', definition: scoped(s1.id) });
            await flows!.service.create(SYSTEM_CALLER, { name: 'one-b', definition: scoped(s1.id) });
            await flows!.service.create(SYSTEM_CALLER, { name: 'two-a', definition: scoped(s2.id) });
            await flows!.service.create(SYSTEM_CALLER, { name: 'loose', definition: flowOf([['s', 'control.set', { values: { a: 1 } }]], []) });
            expect(f1.definition.scope).toEqual({ plugin: 'site', id: s1.id });
            const list = (await request(h.cli.app).get(`${F}?scope=site:${s1.id}&size=1&page=1`)).body;
            expect([list.total, list.items.length, list.items[0].scope]).toEqual([2, 1, { plugin: 'site', id: s1.id }]);
            const page2 = (await request(h.cli.app).get(`${F}?scope=site:${s1.id}&size=1&page=2`)).body;
            expect(page2.items.map((i: any) => i.name)).toEqual(['one-b']);
            expect((await request(h.cli.app).get(`${F}?scope=site:${s2.id}`)).body.items.map((i: any) => i.name)).toEqual(['two-a']);
            expect((await request(h.cli.app).get(`${F}`)).body.items.find((i: any) => i.name === 'loose').scope).toBeNull();
            expect((await request(h.cli.app).get(`${F}?scope=nothing`)).status).toBe(400);
            expect((await request(h.cli.app).get(`${F}?scope=Bad:x`)).status).toBe(400);
            // refused definitions
            let n = 0;
            for (const bad of [{ plugin: 'site' }, { plugin: 'Site', id: 'x' }, { plugin: 'site', id: 'a b' }, { plugin: 'site', id: 'x', more: 1 }, 'site:x']) {
                const view = await flows!.service.create(SYSTEM_CALLER, { name: `bad-${n++}`, definition: scoped('x', { scope: bad }) });
                expect(view.issues.map((i: any) => [i.code, i.field]), JSON.stringify(bad)).toContainEqual(['invalid_field', 'scope']);
                // a malformed scope belongs to nothing: it is not listed under any scope
                expect(view.scope).toBeNull();
            }
            // YAML keeps it
            const yaml = (await flows!.service.toYaml(SYSTEM_CALLER, { ids: [f1.id] })).yaml;
            expect(yaml).toMatch(/scope:\n\s+plugin: site\n\s+id: /);
        });

        it('deleting a site with more than 200 flows disables every one of them (the pages of the list are not skipped while it shrinks)', async () => {
            const a = await start();
            const site = await a.site({ pathPrefix: '/many' });
            for (let i = 0; i < 450; i++) {
                const flow = await flows!.service.create(SYSTEM_CALLER, { name: `many-${i}`, definition: scoped(site.id) });
                await flows!.service.publish(SYSTEM_CALLER, flow.id, {});
                await flows!.service.setEnabled(SYSTEM_CALLER, flow.id, true);
            }
            const res = await a.del(`/sites/${site.id}`);
            expect(res.status).toBeLessThan(300);
            const left = (await request(h.cli.app).get(`${F}?scope=site:${site.id}&enabled=true&size=1`)).body;
            expect(left.total).toBe(0);
        }, 60_000);

        it('deleting a site disables its flows and the answer says how many; flows of other sites and unscoped flows stay', async () => {
            const a = await start();
            const s1 = await a.site({ name: 'One', pathPrefix: '/one' });
            const s2 = await a.site({ name: 'Two', pathPrefix: '/two' });
            const enable = async (name: string, definition: object) => {
                const f = await flows!.service.create(SYSTEM_CALLER, { name, definition });
                await flows!.service.publish(SYSTEM_CALLER, f.id, {});
                await flows!.service.setEnabled(SYSTEM_CALLER, f.id, true);
                return f;
            };
            const a1 = await enable('one-a', scoped(s1.id));
            await enable('one-b', scoped(s1.id));
            const off = await enable('one-off', scoped(s1.id));
            await flows!.service.setEnabled(SYSTEM_CALLER, off.id, false);
            const other = await enable('two-a', scoped(s2.id));
            const loose = await enable('loose', flowOf([['s', 'control.set', { values: { a: 1 } }]], []));
            const res = await a.del(`/sites/${s1.id}`);
            expect([res.status, res.body]).toEqual([200, { disabledFlows: 2 }]);
            const state = async (id: string) => (await request(h.cli.app).get(`${F}/${id}`)).body.enabled;
            expect(await state(a1.id)).toBe(false);
            expect(await state(other.id)).toBe(true);
            expect(await state(loose.id)).toBe(true);
            // still there, still scoped (they can be read and moved)
            expect((await request(h.cli.app).get(`${F}?scope=site:${s1.id}`)).body.total).toBe(3);
            // a site without flows is a 204
            expect((await a.del(`/sites/${s2.id}`)).status).toBe(200);
            const s3 = await a.site({ name: 'Three', pathPrefix: '/three' });
            expect((await a.del(`/sites/${s3.id}`)).status).toBe(204);
        });
    });
});
