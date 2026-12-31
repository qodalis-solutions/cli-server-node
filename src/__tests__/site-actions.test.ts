/** Buttons that start a flow: recipes, actions, the public press with its checks and limits, counters, automations, test runs. Run for real on the site, flows and messaging plugins in memory. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { QdFlowsBuilder } from '../../plugins/flows/index';
import { QdMessagingBuilder } from '../../plugins/messaging/index';
import { QdTasksBuilder, SYSTEM_CALLER as TASKS_CALLER } from '../../plugins/tasks/index';
import { api, publish, startSite, type Harness } from './site/site-test-helpers';
import { runCommand } from './command-test-helpers';
import { ipKey, ipWideKey, MAX_VISITOR_KEYS, PressLimiter } from '../../plugins/site/actions';

let h: Harness | undefined;
let flows: ReturnType<QdFlowsBuilder['build']> | undefined;
let messaging: ReturnType<QdMessagingBuilder['build']> | undefined;
let tasks: ReturnType<QdTasksBuilder['build']> | undefined;
afterEach(async () => {
    await flows?.dispose();
    await messaging?.dispose?.();
    await h?.dispose();
    h = flows = messaging = tasks = undefined;
});

const settle = async <T>(read: () => Promise<T | undefined>, ms = 6000): Promise<T | undefined> => {
    for (let i = 0; i < ms / 25; i++) {
        const v = await read();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 25));
    }
    return undefined;
};

const HOST = 'shop.example.com';
const notified: any[] = [];
const notes = { notify: (input: any) => void notified.push(input), resolve: () => true, resolveMissing: () => 0, get: () => undefined };

async function world(kind: 'memory' | 'sqlite' = 'memory', options: { messaging?: boolean } = {}) {
    notified.length = 0;
    h = await startSite(kind, { server: { allowedHosts: [HOST] } });
    const a = api(h);
    flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).setNotifications(() => notes as any).setEventCatalog(() => ({ find: (type: string) => { const e = (h!.plugin as any).events.find((x: any) => x.type === type); return e ? { ...e, source: 'site' } : undefined; } }) as any).setScheduler({ register: () => 'job', unregister: () => true, updateOptionsAsync: async () => undefined } as any).build();
    messaging = new QdMessagingBuilder().useMemory().setConsoleDir(false).build();
    messaging.service.addBuiltinProvider('capture');
    tasks = new QdTasksBuilder().useMemory().build();
    if (options.messaging !== false) h.cli.mountPlugin(messaging);
    h.cli.mountPlugin(tasks);
    h.cli.mountPlugin(flows);
    await Promise.all([messaging.ready, tasks.ready, flows.ready]);
    await tasks.service.createProject(TASKS_CALLER, { key: 'DEMO', name: 'Demo project' });
    const demo = await tasks.store.getProject({ key: 'DEMO' });
    await tasks.store.replaceMembers(demo.id, [{ projectId: demo.id, kind: 'user', subjectId: 'owner', role: 'admin' }], new Date().toISOString());
    const site = await a.site({ name: 'Shop', pathPrefix: '/shop' });
    const page = await a.page(site.id, { title: 'Pricing', slug: 'pricing' });
    await publish(a, site.id, [site.homePageId]);
    await h.cli.startEvents();
    await new Promise((r) => setTimeout(r, 100));
    const press = (actionId: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
        a.agent.post(`/api/qd/site/public/sites/${site.id}/actions/${actionId}`).set({ Host: HOST, Origin: `https://${HOST}`, Accept: 'application/json', ...headers }).type('form').send(body);
    const runsOf = async (flowId: string) => ((await request(h!.cli.app).get(`/api/v1/qd/flows/runs?flow=${flowId}&size=50`)).body.items ?? []) as any[];
    const notifyRecipe = (extra: Record<string, unknown> = {}) => a.post(`/sites/${site.id}/actions/from-recipe`, { recipe: 'notify-me', params: { message: 'Someone wants a callback' }, target: { kind: 'button', pageId: page.id, blockId: 'cta', field: 'primaryLink' }, name: 'Request a callback', ...extra });
    const setBlocks = async (blocks: unknown[]) => {
        const current = (await a.get(`/pages/${page.id}`)).body;
        const res = await a.put(`/pages/${page.id}`, { revision: current.revision, document: { version: 1, blocks } });
        expect([res.status, res.body.error]).toEqual([200, undefined]);
    };
    return { a, site, page, press, runsOf, notifyRecipe, setBlocks };
}

describe.each(['memory', 'sqlite'] as const)('site actions (%s store)', (kind) => {
    it('recipes: the catalogue says what each needs; unknown, unmet needs and bad values are refused with their codes', async () => {
        const w = await world(kind);
        const list = (await w.a.get('/action-recipes')).body.items;
        expect(list.map((r: any) => r.id)).toEqual(['email-me', 'notify-me', 'create-task', 'call-url', 'run-flow', 'add-row', 'entry-approved', 'page-not-found', 'publish-failed']);
        const notify = list.find((r: any) => r.id === 'notify-me');
        expect(notify.needs.every((n: any) => n.installed)).toBe(true);
        expect(list.find((r: any) => r.id === 'add-row').needs.some((n: any) => !n.installed)).toBe(true);
        const target = { kind: 'button', pageId: w.page.id, blockId: 'b', field: 'primaryLink' };
        expect((await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'nope', params: {}, target })).body.code).toBe('recipe_unknown');
        const needs = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'add-row', params: {}, target });
        expect([needs.status, needs.body.code, needs.body.needs.length > 0]).toEqual([409, 'recipe_needs', true]);
        const bad = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'notify-me', params: { nonsense: 'x' }, target });
        expect([bad.status, bad.body.code, bad.body.errors[0].field]).toEqual([400, 'invalid_params', 'nonsense']);
        expect((await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'notify-me', params: {}, target: { kind: 'button', pageId: 'zzz', blockId: 'b', field: 'x' } })).body.code).toBe('unknown_page');
    });

    it('a button made from a recipe: action, flow and link; the page writes a small form; a press starts the flow with the fields, and the counters follow', async () => {
        const w = await world(kind);
        const made = await w.notifyRecipe({ success: { type: 'message', text: 'We will call you' }, confirm: 'Sure?' });
        expect(made.status).toBe(201);
        const AID: string = made.body.action.id;
        expect(made.body).toMatchObject({ link: { type: 'action', actionId: expect.stringMatching(/^act-[0-9a-f]{12}$/) }, flow: { id: expect.any(String), name: expect.stringMatching(/^site-/) }, action: { name: 'Request a callback', enabled: true } });
        const flow = (await request(h!.cli.app).get(`/api/v1/qd/flows/${made.body.flow.id}`)).body;
        expect(flow).toMatchObject({ enabled: true, recipe: { recipe: 'notify-me', params: { message: 'Someone wants a callback' } }, scope: { plugin: 'site', id: w.site.id } });
        await w.a.put(`/sites/${w.site.id}/actions/${AID}`, { ...made.body.action, fields: [{ name: 'plan', type: 'text', maxLength: 10 }, { name: 'seats', type: 'number', maxLength: 5 }] });
        // the page shows the button as a form
        await w.setBlocks([{ id: 'cta', type: 'hero', settings: { title: 'Prices', primaryLabel: 'Call me', primaryLink: { type: 'action', actionId: AID, values: { plan: 'pro' } } } }]);
        await publish(w.a, w.site.id, [w.site.homePageId, w.page.id]);
        const html = (await w.a.agent.get('/shop/pricing')).text;
        expect(html).toContain(`<form class="qs-action" method="post" action="/api/qd/site/public/sites/${w.site.id}/actions/${AID}"`);
        // a press
        const ok = await w.press(AID, { plan: 'pro', seats: '3', _page: '/pricing', _t: '5000', other: 'dropped' });
        expect([ok.status, ok.body]).toEqual([200, { ok: true, message: 'We will call you', redirect: null }]);
        const run = await settle(async () => (await w.runsOf(made.body.flow.id)).find((r) => r.status === 'completed'));
        expect(run).toBeTruthy();
        const detail = (await request(h!.cli.app).get(`/api/v1/qd/flows/runs/${run.id}`)).body;
        expect(detail.trigger.data).toMatchObject({ actionId: AID, actionName: 'Request a callback', pagePath: '/pricing', fields: { plan: 'pro', seats: 3 }, visitor: { addressHash: expect.any(String) } });
        expect(detail.trigger.data.fields.other).toBeUndefined();
        expect(notified.at(-1)).toMatchObject({ title: 'Request a callback', message: 'Someone wants a callback' });
        // the counters and the automations
        const one = (await w.a.get(`/sites/${w.site.id}/actions/${AID}`)).body;
        expect(one).toMatchObject({ stats: { total: 1, last7Days: 1 }, flow: { state: 'on', name: made.body.flow.name } });
        const autos = (await w.a.get(`/sites/${w.site.id}/automations`)).body;
        expect(autos.items).toContainEqual(expect.objectContaining({ kind: 'action', enabled: true, editable: 'recipe', recipe: { id: 'notify-me', params: { message: 'Someone wants a callback' } }, when: expect.objectContaining({ kind: 'action', label: 'Request a callback', actionId: AID, pageId: w.page.id }), then: { text: 'notify me in the Console' }, usedBy: [{ pageId: w.page.id, pageTitle: 'Pricing', blockId: 'cta' }] }));
        expect((await w.a.get(`/sites/${w.site.id}/automations?actionId=nope`)).body.total).toBe(0);
        expect((await w.a.get(`/sites/${w.site.id}/actions/${AID}/usage`)).body.items).toHaveLength(1);
    });

    it('a browser form posts without a script (no _t): 303 back to the page with a short cookie; a success page redirects there', async () => {
        const w = await world(kind);
        const made = await w.notifyRecipe({ success: { type: 'page', pageId: undefined } }).catch(() => undefined);
        void made;
        const created = (await w.notifyRecipe({ name: 'Plain' })).body;
        // only a page that is live in the site goes back to itself; a path the visitor made up, or a page not published, goes to the site's root
        const made_up = await w.press(created.action.id, { _page: '/pricing' }, { Accept: 'text/html' });
        expect([made_up.status, made_up.headers.location]).toEqual([303, '/shop']);
        expect((await w.press(created.action.id, { _page: '/nowhere/at/all' }, { Accept: 'text/html' })).headers.location).toBe('/shop');
        await publish(w.a, w.site.id, [w.site.homePageId, w.page.id]);
        const res = await w.press(created.action.id, { _page: '/pricing' }, { Accept: 'text/html' });
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe('/shop/pricing');
        expect(String(res.headers['set-cookie'])).toMatch(/qs_action=ok:Done\./);
        await w.a.put(`/sites/${w.site.id}/actions/${created.action.id}`, { ...created.action, success: { pageId: w.site.homePageId } });
        await publish(w.a, w.site.id, [w.site.homePageId]);
        expect((await w.press(created.action.id, { _page: '/pricing' }, { Accept: 'text/html' })).headers.location).toBe('/shop');
    });

    it('what a recipe was given is shown only to someone who may read flows: the others get the recipe and a sentence without the values (actions list, one action, automations)', async () => {
        const w = await world(kind);
        const made = (await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'email-me', params: { to: 'secret.person@example.com' }, target: { kind: 'button', pageId: w.page.id, blockId: 'cta', field: 'primaryLink' }, name: 'Mail me' })).body;
        const service = (h!.plugin as any).service;
        const reader = { name: 'r', signedIn: true, can: (p: string) => p === 'site:read' };
        const flowsReader = { name: 'f', signedIn: true, can: (p: string) => p === 'site:read' || p === 'flows:read' };
        const dump = async (caller: any) => JSON.stringify([await service.actions.list(w.site.id, {}, caller), await service.actions.get(w.site.id, made.action.id, caller), await service.actions.automations(w.site.id, {}, caller)]);
        expect(await dump(flowsReader)).toContain('secret.person@example.com');
        const masked = await dump(reader);
        expect(masked).not.toContain('secret.person');
        expect(masked).toContain('"masked":true');
        expect(masked).toContain('send an email');
        const row = (await service.actions.automations(w.site.id, {}, reader)).items.find((r: any) => r.id === `action:${made.action.id}`);
        expect([row.recipe.id, row.recipe.params, row.then.text]).toEqual(['email-me', {}, 'send an email']);
    });

    it('the origin of a press is compared whole: another port, or http for a site asked over https, is refused; the site\'s own origin and baseUrl pass', async () => {
        const w = await world(kind);
        const created = (await w.notifyRecipe()).body;
        const press = (origin: string, host = HOST) => w.press(created.action.id, {}, { Origin: origin, Host: host });
        // the host the request came to names the port; supertest asks over http
        expect((await press(`https://${HOST}`)).body.ok).toBe(true);
        expect((await press(`http://${HOST}`)).body.ok).toBe(true);
        for (const other of [`https://${HOST}:8443`, `http://${HOST}:81`, `https://evil.example.org`, `https://${HOST}.evil.example.org`]) {
            const res = await press(other);
            expect([other, res.status, res.body.code]).toEqual([other, 403, 'refused']);
        }
        // a host with a port: the same port only
        const withPort = `${HOST}:8443`;
        const w2 = await w.a.put(`/sites/${w.site.id}`, { hosts: [HOST] });
        expect(w2.status).toBe(200);
        await publish(w.a, w.site.id, [w.site.homePageId]);
        expect((await press(`https://${HOST}:8443`, withPort)).body.ok).toBe(true);
        expect((await press(`https://${HOST}`, withPort)).body.code).toBe('refused');
        expect((await press(`https://${HOST}:9000`, withPort)).body.code).toBe('refused');
        // the site's baseUrl counts as an origin of its own
        await w.a.put(`/sites/${w.site.id}`, { baseUrl: 'https://www.shop.example.org' });
        await publish(w.a, w.site.id, [w.site.homePageId]);
        expect((await press('https://www.shop.example.org')).body.ok).toBe(true);
        expect((await press('http://www.shop.example.org')).body.code).toBe('refused');
    });

    it('a press for a site that is not published sends a browser back to the root, never to the visitor\'s page; a Host that names the default port of http still compares with its port', async () => {
        const w = await world(kind);
        const other = await w.a.site({ name: 'Draft', pathPrefix: '/draft' });
        const otherPage = await w.a.page(other.id, { title: 'P', slug: 'p' });
        const made = await w.a.post(`/sites/${other.id}/actions/from-recipe`, { recipe: 'notify-me', params: { message: 'x' }, target: { kind: 'button', pageId: otherPage.id, blockId: 'cta', field: 'primaryLink' }, name: 'Draft action' });
        expect(made.status).toBeLessThan(300);
        const res = await w.a.agent.post(`/api/qd/site/public/sites/${other.id}/actions/${made.body.action.id}`).set({ Host: HOST, Origin: `https://${HOST}`, Accept: 'text/html' }).type('form').send({ _page: '/evil/path' });
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe('/draft');
        // `shop:80` is the port 80, which is not the default of https: https://shop.example.com is another origin than https://shop.example.com:80
        const created = (await w.notifyRecipe()).body;
        await w.a.put(`/sites/${w.site.id}`, { hosts: [HOST] });
        await publish(w.a, w.site.id, [w.site.homePageId]);
        const at80 = `${HOST}:80`;
        expect((await w.press(created.action.id, {}, { Origin: `https://${HOST}`, Host: at80 })).body.code).toBe('refused');
        expect((await w.press(created.action.id, {}, { Origin: `https://${HOST}:80`, Host: at80 })).body.ok).toBe(true);
        expect((await w.press(created.action.id, {}, { Origin: `http://${HOST}`, Host: at80 })).body.ok).toBe(true);
    });

    it('the robot trap works the same for urlencoded and multipart bodies, with and without Accept json: the answer looks like success, nothing is stored, no flow runs', async () => {
        const w = await world(kind);
        const created = (await w.notifyRecipe()).body;
        const form = (await w.a.post(`/sites/${w.site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text', required: true }] })).body;
        const base = async () => ({ runs: (await w.runsOf(created.flow.id)).length, subs: (await h!.plugin.store.listSubmissions(form.id, ['new', 'read', 'approved', 'done'], 0, 500)).total, spam: (await h!.plugin.store.listSubmissions(form.id, 'spam', 0, 500)).total, events: h!.events.filter((e) => e.type === 'site:form-submitted').length });
        const start = await base();
        let cleanRuns = 0;
        let cleanSubs = 0;
        let trapPosts = 0;
        for (const target of ['press', 'form'] as const) {
            for (const encoding of ['urlencoded', 'multipart'] as const) {
                for (const accept of ['application/json', 'text/html']) {
                    for (const trap of [true, false]) {
                        const fields: Record<string, string> = { ...(target === 'form' ? { who: 'Ada' } : {}), _page: '/', _block: 'cb', _t: '2214', website: trap ? 'bot' : '' };
                        const url = target === 'press' ? `/api/qd/site/public/sites/${w.site.id}/actions/${created.action.id}` : `/api/qd/site/public/forms/${form.id}`;
                        let req = w.a.agent.post(url).set({ Host: HOST, Origin: `https://${HOST}`, Accept: accept });
                        if (encoding === 'urlencoded') req = req.type('form').send(fields);
                        else for (const [k, val] of Object.entries(fields)) req = req.field(k, val);
                        const eventsBefore = (await base()).events;
                        const res = await req;
                        const label = [target, encoding, accept, trap ? 'trap' : 'clean'].join(' ');
                        // success-looking in every case: JSON 200/201 ok:true, a browser form 303
                        if (accept === 'application/json') expect([label, res.status < 300, res.body.ok]).toEqual([label, true, true]);
                        else expect([label, res.status]).toEqual([label, 303]);
                        await new Promise((r) => setTimeout(r, 40));
                        const now = await base();
                        const wantRuns = start.runs + (target === 'press' && !trap ? 1 : 0);
                        const wantSubs = start.subs + (target === 'form' && !trap ? 1 : 0);
                        // the clean ones count up; compare the delta only for the trapped ones (a clean press or post is stored)
                        if (trap) {
                            // nothing real is stored and no flow, event or notification starts; a trapped form post is kept apart as `spam` (the same for both encodings)
                            if (target === 'form') trapPosts++;
                            expect([label, now.runs, now.subs, now.events - eventsBefore, now.spam]).toEqual([label, start.runs + cleanRuns, start.subs + cleanSubs, 0, start.spam + trapPosts]);
                        } else {
                            if (target === 'press') cleanRuns++;
                            else cleanSubs++;
                            expect([label, now.runs >= wantRuns, now.subs >= wantSubs]).toEqual([label, true, true]);
                        }
                    }
                }
            }
        }
        expect(cleanRuns).toBeGreaterThan(0);
        expect(cleanSubs).toBeGreaterThan(0);
    });

    it('a press refused because the flow is not there or is off does not use the visitor\'s budget', async () => {
        const w = await world(kind);
        const created = (await w.notifyRecipe()).body;
        const id = created.action.id;
        await w.a.put(`/sites/${w.site.id}/actions/${id}`, { ...created.action, limit: { perVisitor: 1 } });
        await publish(w.a, w.site.id, [w.site.homePageId]);
        expect((await w.a.put(`/sites/${w.site.id}/actions/${id}`, { ...created.action, limit: { perVisitor: 1 }, enabled: true })).status).toBe(200);
        await request(h!.cli.app).post(`/api/v1/qd/flows/${created.flow.id}/disable`).send({});
        await flows!.service.setEnabled({ userId: 'system', userName: 'system', can: () => true } as any, created.flow.id, false);
        for (let i = 0; i < 3; i++) expect((await w.press(id)).status).toBe(503);
        await flows!.service.setEnabled({ userId: 'system', userName: 'system', can: () => true } as any, created.flow.id, true);
        const first = await w.press(id);
        expect([first.status, first.body.ok]).toEqual([200, true]);
        // and now the budget of one is used
        expect((await w.press(id)).status).toBe(429);
    });

    it('removing an action switches off every flow that starts from it, of any scope, and leaves everything as it was when one of them cannot be switched off', async () => {
        const w = await world(kind);
        const made = (await w.notifyRecipe()).body;
        const id = made.action.id;
        const sys = { userId: 'system', userName: 'system', can: () => true } as any;
        const definition = (scope?: { plugin: string; id: string }) => ({ schema: 1, permissions: ['site:edit'], ...(scope ? { scope } : {}), nodes: [{ id: 'trigger', type: 'trigger.event', config: { event: 'site:action-pressed', filter: `data.actionId == '${id}'` } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e', from: 'trigger', to: 'done', port: 'out' }] });
        const unscoped = await flows!.service.create(sys, { name: 'global-on-button', definition: definition() });
        await flows!.service.publish(sys, unscoped.id, {});
        await flows!.service.setEnabled(sys, unscoped.id, true);
        const other = await flows!.service.create(sys, { name: 'other-site-on-button', definition: definition({ plugin: 'site', id: 'someone-else' }) });
        await flows!.service.publish(sys, other.id, {});
        await flows!.service.setEnabled(sys, other.id, true);
        const enabled = async (flowId: string) => (await request(h!.cli.app).get(`/api/v1/qd/flows/${flowId}`)).body.enabled;
        // one of them cannot be switched off: the action stays, the flows that were switched off are on again
        const real = flows!.service.setEnabled.bind(flows!.service);
        const spy = vi.spyOn(flows!.service, 'setEnabled').mockImplementation(async (caller: any, flowId: string, on: boolean) => {
            if (flowId === other.id && on === false) throw new Error('flows are busy');
            return real(caller, flowId, on);
        });
        const failed = await w.a.del(`/sites/${w.site.id}/actions/${id}?flow=1`);
        expect(failed.status).toBeGreaterThanOrEqual(400);
        spy.mockRestore();
        expect((await w.a.get(`/sites/${w.site.id}/actions/${id}`)).status).toBe(200);
        expect([await enabled(made.flow.id), await enabled(unscoped.id), await enabled(other.id)]).toEqual([true, true, true]);
        // all of it works: the recipe flow is gone, the others are off
        expect((await w.a.del(`/sites/${w.site.id}/actions/${id}`)).status).toBe(204);
        expect((await request(h!.cli.app).get(`/api/v1/qd/flows/${made.flow.id}`)).status).toBe(404);
        expect([await enabled(unscoped.id), await enabled(other.id)]).toEqual([false, false]);
    });

    it('removing an action: a recipe flow that cannot be removed afterwards stays, switched off, and the action is gone', async () => {
        const w = await world(kind);
        const made = (await w.notifyRecipe()).body;
        const spy = vi.spyOn(flows!.service, 'remove').mockImplementation(async () => {
            throw new Error('cannot remove');
        });
        expect((await w.a.del(`/sites/${w.site.id}/actions/${made.action.id}`)).status).toBe(204);
        spy.mockRestore();
        expect((await w.a.get(`/sites/${w.site.id}/actions/${made.action.id}`)).status).toBe(404);
        const left = (await request(h!.cli.app).get(`/api/v1/qd/flows/${made.flow.id}`)).body;
        expect(left.enabled).toBe(false);
    });

    it('an event recipe whose effect is an email, on a server without the messaging plugin, is 409 recipe_needs (not a parameter error)', async () => {
        const w = await world(kind, { messaging: false });
        const res = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'publish-failed', params: { do: 'email-me', to: 'a@b.co' }, target: { kind: 'event', event: 'site:publish-failed' } });
        expect([res.status, res.body.code]).toEqual([409, 'recipe_needs']);
        const bare = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'publish-failed', params: { do: 'email-me' }, target: { kind: 'event', event: 'site:publish-failed' } });
        expect([bare.status, bare.body.code]).toEqual([409, 'recipe_needs']);
    });

    it('from the terminal: site actions usage, and site automations list, set, remove and test (every operation of the routes)', async () => {
        const w = await world(kind);
        const run = (line: string) => runCommand(h!.cli, line);
        const made = (await w.notifyRecipe()).body;
        const id = made.action.id;
        await w.setBlocks([{ id: 'cta', type: 'hero', settings: { title: 'T', primaryLabel: 'Go', primaryLink: { type: 'action', actionId: id } } }]);
        // usage
        expect((await run(`site actions usage ${w.site.id} ${id}`)).plain).toMatch(/page Pricing\s*\|\s*cta/);
        expect(JSON.parse((await run(`site actions usage ${w.site.id} ${id} --json`)).text.replace(/^[^{[]*/, '')).total).toBe(1);
        expect((await run(`site actions usage ${w.site.id} nope`)).plain).toMatch(/no action/);
        // list
        const listed = JSON.parse((await run(`site automations list ${w.site.id} --json`)).text.replace(/^[^{[]*/, ''));
        expect(listed.items.map((r: any) => [r.id, r.kind])).toEqual([[`action:${id}`, 'action']]);
        expect((await run(`site automations list ${w.site.id}`)).plain).toMatch(new RegExp(`action:${id}\\s*\\|\\s*action\\s*\\|\\s*Request a callback`));
        expect(JSON.parse((await run(`site automations list ${w.site.id} kind=form --json`)).text.replace(/^[^{[]*/, '')).total).toBe(0);
        expect((await run(`site automations list ${w.site.id} colour=red`)).plain).toMatch(/unknown setting "colour"/);
        // set: the values of the recipe's flow
        expect((await run(`site automations set ${w.site.id} action:${id} param-message="Call me please"`)).plain).toMatch(/Automation "action:.*" changed/);
        const flow = (await request(h!.cli.app).get(`/api/v1/qd/flows/${made.flow.id}`)).body;
        expect(JSON.stringify(flow.definition)).toContain('Call me please');
        expect((await run(`site automations set ${w.site.id} action:${id}`)).plain).toMatch(/usage|param-/);
        expect((await run(`site automations set ${w.site.id} action:${id} colour=red`)).plain).toMatch(/unknown setting/);
        // test of a form's flow
        const form = (await w.a.post(`/sites/${w.site.id}/forms`, { name: 'Contact', fields: [{ name: 'email', label: 'Email', type: 'email' }] })).body;
        const formFlow = (await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'notify-me', params: {}, target: { kind: 'form', formId: form.id } })).body.flow;
        const tested = await run(`site automations test ${w.site.id} ${form.id} ${formFlow.id} email=a@b.co`);
        expect(tested.plain).toMatch(/Test run .* started/);
        expect((await run(`site automations test ${w.site.id} ${form.id}`)).plain).toMatch(/usage: site automations test/);
        // remove: asks first; an action a button uses is refused; a flow of a form goes
        expect((await run(`site automations remove ${w.site.id} flow:${formFlow.id}`)).plain).toMatch(/--yes/);
        expect((await run(`site automations remove ${w.site.id} flow:${formFlow.id} --yes`)).plain).toMatch(/removed/);
        expect((await request(h!.cli.app).get(`/api/v1/qd/flows/${formFlow.id}`)).status).toBe(404);
        const used = await run(`site automations remove ${w.site.id} action:${id} --yes`);
        expect(used.exitCode).not.toBe(0);
        await w.setBlocks([]);
        expect((await run(`site automations remove ${w.site.id} action:${id} --yes`)).plain).toMatch(/removed/);
        expect((await w.a.get(`/sites/${w.site.id}/actions/${id}`)).status).toBe(404);
    });

    it('a site in maintenance answers 503 with Retry-After to public form posts and action presses: nothing stored, no flow started; after it, they work again', async () => {
        const w = await world(kind);
        const created = (await w.notifyRecipe()).body;
        const form = (await w.a.post(`/sites/${w.site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text', required: true }] })).body;
        expect((await w.a.post(`/sites/${w.site.id}/maintenance`, { on: true, message: 'Back soon' })).status).toBe(200);
        const post = (accept?: string) => w.a.agent.post(`/api/qd/site/public/forms/${form.id}`).set(accept ? { Accept: accept } : {}).type('form').send({ who: 'Ada' });
        for (const accept of ['application/json', 'text/html']) {
            const res = await post(accept);
            expect([accept, res.status, res.headers['retry-after'], res.body.code]).toEqual([accept, 503, '300', 'maintenance']);
        }
        const pressed = await w.press(created.action.id);
        expect([pressed.status, pressed.headers['retry-after'], pressed.body.code]).toEqual([503, '300', 'maintenance']);
        expect((await w.a.get(`/forms/${form.id}/submissions`)).body.total).toBe(0);
        expect(await w.runsOf(created.flow.id)).toHaveLength(0);
        // the body is not read first: a body no parser could read is still answered 503 (a parser first would have answered 400)
        const broken = await w.a.agent.post(`/api/qd/site/public/forms/${form.id}`).set('Content-Type', 'application/json').send('{not json');
        expect([broken.status, broken.body.code]).toEqual([503, 'maintenance']);
        const brokenPress = await w.a.agent.post(`/api/qd/site/public/sites/${w.site.id}/actions/${created.action.id}`).set({ Host: HOST, Origin: `https://${HOST}`, 'Content-Type': 'application/json' }).send('{not json');
        expect([brokenPress.status, brokenPress.body.code]).toEqual([503, 'maintenance']);
        expect((await w.a.post(`/sites/${w.site.id}/maintenance`, { on: false })).status).toBe(200);
        expect((await post('application/json')).status).toBeLessThan(400);
        expect((await w.press(created.action.id)).body.ok).toBe(true);
    });

    it('refusals: another origin, a filled honeypot (told it worked, nothing starts), too fast, bad fields, the limits per visitor; the last refusal is counted', async () => {
        const w = await world(kind);
        const created = (await w.notifyRecipe()).body;
        const id = created.action.id;
        await w.a.put(`/sites/${w.site.id}/actions/${id}`, { ...created.action, fields: [{ name: 'n', type: 'number', maxLength: 5 }, { name: 't', type: 'text', maxLength: 3 }], limit: { perVisitor: 2 } });
        expect((await w.press(id, {}, { Origin: 'https://evil.example.org' })).body).toMatchObject({ ok: false, code: 'refused' });
        expect((await w.press(id, {}, { Origin: '' })).status).toBe(403);
        expect((await w.press(id, { website: 'http://spam' })).body.ok).toBe(true);
        expect((await w.press(id, { _t: '50' })).body).toMatchObject({ ok: false, code: 'refused' });
        expect((await w.press(id, { n: 'abc' })).body).toMatchObject({ ok: false, code: 'refused' });
        expect((await w.press(id, { t: 'toolong' })).body).toMatchObject({ ok: false, code: 'refused' });
        expect((await w.press(id, { n: '1' })).status).toBe(200);
        expect((await w.press(id, { n: '2' })).status).toBe(200);
        const limited = await w.press(id, {});
        expect([limited.status, limited.body.code]).toEqual([429, 'refused']);
        const stats = (await w.a.get(`/sites/${w.site.id}/actions/${id}`)).body.stats;
        expect(stats).toMatchObject({ total: 2, lastRefused: { reason: 'limit_visitor' } });
        // nothing but the two real presses started a run
        await settle(async () => ((await w.runsOf(created.flow.id)).length >= 2 ? true : undefined));
        expect((await w.runsOf(created.flow.id)).length).toBe(2);
        // unknown and switched-off actions are 404
        expect((await w.press('nope')).status).toBe(404);
        expect((await w.a.put(`/sites/${w.site.id}/actions/${id}/enabled`, { enabled: false })).body.enabled).toBe(false);
        expect((await w.press(id)).status).toBe(404);
    });

    it('a flow that is gone or off answers the failure message and counts as failed', async () => {
        const w = await world(kind);
        const created = (await w.notifyRecipe({ failure: 'Call us instead' })).body;
        await request(h!.cli.app).post(`/api/v1/qd/flows/${created.flow.id}/disable`);
        const off = await w.press(created.action.id);
        expect([off.status, off.body]).toEqual([503, { ok: false, message: 'Call us instead', redirect: null, code: 'refused' }]);
        expect((await w.a.get(`/sites/${w.site.id}/actions/${created.action.id}`)).body.flow.state).toBe('off');
    });

    it('actions are checked: the engine\'s validation, an unknown flow, the permission to name one; delete is refused while a button uses it', async () => {
        const w = await world(kind);
        const bad = await w.a.post(`/sites/${w.site.id}/actions`, { name: '', enabled: true, flowId: null });
        expect([bad.status, bad.body.code]).toEqual([400, 'invalid_action']);
        const ghost = await w.a.post(`/sites/${w.site.id}/actions`, { name: 'Ghost', enabled: true, flowId: 'no-such-flow' });
        expect([ghost.status, ghost.body.code]).toEqual([400, 'unknown_flow']);
        const unbound = await w.a.post(`/sites/${w.site.id}/actions`, { name: 'Later', enabled: true });
        expect(unbound.status).toBe(201);
        expect((await w.a.put(`/sites/${w.site.id}/actions/made-up`, { name: 'Made up', enabled: true })).status).toBe(404);
        expect(unbound.body).toMatchObject({ id: expect.stringMatching(/^act-/), flowId: null, flow: { state: 'unbound' } });
        const created = (await w.notifyRecipe()).body;
        await w.setBlocks([{ id: 'cta', type: 'hero', settings: { title: 'T', primaryLabel: 'Go', primaryLink: { type: 'action', actionId: created.action.id } } }]);
        const used = await w.a.del(`/sites/${w.site.id}/actions/${created.action.id}`);
        expect([used.status, used.body.code]).toEqual([409, 'in_use']);
        await w.setBlocks([]);
        expect((await w.a.del(`/sites/${w.site.id}/actions/${created.action.id}?flow=1`)).status).toBe(204);
        expect((await request(h!.cli.app).get(`/api/v1/qd/flows/${created.flow.id}`)).status).toBe(404);
        expect((await w.a.get(`/sites/${w.site.id}/actions`)).body.total).toBe(1);
    });

    it('a test run marks test: true, is not counted and ignores the limits; the recipe form edits the flow until it is changed elsewhere', async () => {
        const w = await world(kind);
        const created = (await w.notifyRecipe()).body;
        const test = await w.a.post(`/sites/${w.site.id}/actions/${created.action.id}/test`);
        expect([test.status, test.body.status]).toEqual([200, 'queued']);
        const run = await settle(async () => ((await request(h!.cli.app).get(`/api/v1/qd/flows/runs/${test.body.runId}`)).body.status === 'completed' ? (await request(h!.cli.app).get(`/api/v1/qd/flows/runs/${test.body.runId}`)).body : undefined));
        expect(run.input).toMatchObject({ test: true, actionId: created.action.id });
        expect((await w.a.get(`/sites/${w.site.id}/actions/${created.action.id}`)).body.stats.total).toBe(0);
        // the recipe form
        const edited = await w.a.put(`/sites/${w.site.id}/actions/${created.action.id}/recipe`, { params: { message: 'New text' } });
        expect(edited.status).toBe(200);
        const flow = (await request(h!.cli.app).get(`/api/v1/qd/flows/${created.flow.id}`)).body;
        expect(flow.recipe.params).toEqual({ message: 'New text' });
        expect(JSON.stringify(flow.definition)).toContain('New text');
        // changed in the flow editor: the marker goes
        await request(h!.cli.app).put(`/api/v1/qd/flows/${created.flow.id}`).send({ definition: { ...flow.definition, variables: { x: 1 } }, expectedRevision: flow.draftRevision });
        const detached = await w.a.put(`/sites/${w.site.id}/actions/${created.action.id}/recipe`, { params: { message: 'Again' } });
        expect([detached.status, detached.body.code]).toEqual([409, 'recipe_detached']);
        expect((await w.a.get(`/sites/${w.site.id}/automations`)).body.items[0].editable).toBe('flow');
    });

    it('a form recipe makes a flow only; its test run takes sample values; the flow is removed through the site', async () => {
        const w = await world(kind);
        const form = (await w.a.post(`/sites/${w.site.id}/forms`, { name: 'Contact', fields: [{ name: 'email', label: 'Email', type: 'email', required: true }] })).body;
        const made = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'notify-me', params: {}, target: { kind: 'form', formId: form.id } });
        expect([made.status, Object.keys(made.body)]).toEqual([201, ['flow']]);
        const autos = (await w.a.get(`/sites/${w.site.id}/automations?formId=${form.id}`)).body;
        expect(autos.items).toEqual([expect.objectContaining({ kind: 'form', when: expect.objectContaining({ kind: 'form', formId: form.id, formName: 'Contact' }), editable: 'recipe' })]);
        const test = await w.a.post(`/sites/${w.site.id}/forms/${form.id}/flows/${made.body.flow.id}/test`, { values: { email: 'a@b.co' } });
        expect(test.status).toBe(200);
        const run = await settle(async () => { const r = (await request(h!.cli.app).get(`/api/v1/qd/flows/runs/${test.body.runId}`)).body; return r.status === 'completed' ? r : undefined; });
        expect(run.input).toMatchObject({ test: true, formId: form.id, data: { email: 'a@b.co' } });
        expect((await w.a.del(`/sites/${w.site.id}/automations/flow:${made.body.flow.id}`)).status).toBe(204);
        expect((await w.a.get(`/sites/${w.site.id}/automations`)).body.total).toBe(0);
    });

    it('commands: recipes, add from a recipe, list, set, disable, stats, test, remove', async () => {
        const w = await world(kind);
        const run = (line: string) => runCommand(h!.cli, line);
        expect((await run('site actions recipes')).plain).toMatch(/notify-me[\s\S]*add-row/);
        const added = await run(`site actions add ${w.site.id} recipe=notify-me page=${w.page.id} name="Call me" message="Thanks"`);
        expect([added.exitCode, added.plain]).toEqual([0, expect.stringMatching(/Action "Call me" \(act-[0-9a-f]{12}\) made/)]);
        const CM: string = (await w.a.get(`/sites/${w.site.id}/actions`)).body.items[0].id;
        expect((await run(`site actions list ${w.site.id}`)).plain).toMatch(/act-[0-9a-f]{12}[\s\S]*Call me/);
        expect((await run(`site actions set ${w.site.id} ${CM} per-visitor=3 failure="Try later"`)).exitCode).toBe(0);
        expect((await w.a.get(`/sites/${w.site.id}/actions/${CM}`)).body).toMatchObject({ limit: { perVisitor: 3 }, failure: 'Try later', success: { message: 'Thanks' } });
        expect((await run(`site actions set ${w.site.id} ${CM} param-message="Hello"`)).exitCode).toBe(0);
        expect((await w.a.get(`/sites/${w.site.id}/automations`)).body.items[0].recipe.params).toEqual({ message: 'Hello' });
        expect((await run(`site actions disable ${w.site.id} ${CM}`)).exitCode).toBe(0);
        expect((await w.a.get(`/sites/${w.site.id}/actions/${CM}`)).body.enabled).toBe(false);
        expect((await run(`site actions stats ${w.site.id} ${CM}`)).plain).toMatch(/Pressed 0 time/);
        expect((await run(`site actions test ${w.site.id} ${CM}`)).plain).toMatch(/Test run .* started/);
        expect((await run(`site actions remove ${w.site.id} ${CM} flow=1`)).plain).toMatch(/Would remove/);
        expect((await run(`site actions remove ${w.site.id} ${CM} flow=1 --yes`)).exitCode).toBe(0);
        expect((await w.a.get(`/sites/${w.site.id}/actions`)).body.total).toBe(0);
    });

    it('event recipes: three are offered; one makes a flow only, filtered to the event of the site; the effect decides what else it needs; they are listed as events', async () => {
        const w = await world(kind);
        const list = (await w.a.get('/action-recipes')).body.items;
        const events = list.filter((r: any) => r.for.includes('event')).map((r: any) => r.id);
        expect(events).toEqual(['entry-approved', 'page-not-found', 'publish-failed']);
        expect(list.find((r: any) => r.id === 'entry-approved').fields.map((f: any) => f.name)).toEqual(['do', 'to', 'subject', 'message', 'project', 'title']);
        const form = (await w.a.post(`/sites/${w.site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text', required: true }] })).body;
        const made = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'entry-approved', params: { do: 'notify-me', message: 'An entry is live' }, target: { kind: 'event', event: 'site:submission-status-changed', formId: form.id } });
        expect([made.status, Object.keys(made.body)]).toEqual([201, ['flow']]);
        const flow = (await request(h!.cli.app).get(`/api/v1/qd/flows/${made.body.flow.id}`)).body;
        expect(flow).toMatchObject({ enabled: true, recipe: { recipe: 'entry-approved', params: { do: 'notify-me', message: 'An entry is live' } }, trigger: { event: 'site:submission-status-changed' } });
        expect(flow.trigger.filter).toContain(`data.status == 'approved'`);
        expect(flow.trigger.filter).toContain(form.id);
        // it runs when an entry is approved
        const sub = await w.a.agent.post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ who: 'Ada' });
        expect(sub.status).toBeLessThan(400);
        const entry = (await w.a.get(`/forms/${form.id}/submissions`)).body.items[0];
        await w.a.agent.patch(`/api/v1/qd/site/submissions/${entry.id}`).send({ status: 'approved' });
        expect(await settle(async () => (await w.runsOf(made.body.flow.id)).find((r) => r.status === 'completed'))).toBeTruthy();
        expect(notified.at(-1)).toMatchObject({ message: 'An entry is live' });
        const autos = (await w.a.get(`/sites/${w.site.id}/automations?kind=event`)).body.items;
        expect(autos).toEqual([expect.objectContaining({ kind: 'event', editable: 'recipe', when: expect.objectContaining({ label: 'An entry is approved', event: 'site:submission-status-changed', formId: form.id }), then: { text: 'notify me in the Console' } })]);
        // page-not-found with no form; a wrong event, a form where it makes no sense, an unmet effect
        const nf = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'page-not-found', params: { do: 'notify-me' }, target: { kind: 'event', event: 'site:page-not-found' } });
        expect(nf.status).toBe(201);
        expect((await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'page-not-found', params: { do: 'notify-me' }, target: { kind: 'event', event: 'site:published' } })).body.code).toBe('invalid_target');
        expect((await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'publish-failed', params: { do: 'notify-me' }, target: { kind: 'event', event: 'site:publish-failed', formId: form.id } })).body.code).toBe('invalid_target');
        const bad = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'publish-failed', params: { do: 'email-me' }, target: { kind: 'event', event: 'site:publish-failed' } });
        expect([bad.status, bad.body.code]).toEqual([400, 'invalid_params']);
    });

    it('the page of a press comes from the Referer when the form has no _page; the event carries pageId, pagePath and pageTitle', async () => {
        const w = await world(kind);
        const made = (await w.notifyRecipe()).body;
        await w.setBlocks([{ id: 'cta', type: 'hero', settings: { title: 'T', primaryLabel: 'Go', primaryLink: { type: 'action', actionId: made.action.id } } }]);
        await publish(w.a, w.site.id, [w.site.homePageId, w.page.id]);
        const res = await w.press(made.action.id, { _t: '4000' }, { Referer: `https://${HOST}/shop/pricing` });
        expect(res.status).toBe(200);
        const run = await settle(async () => (await w.runsOf(made.flow.id)).find((r) => r.status === 'completed'));
        const detail = (await request(h!.cli.app).get(`/api/v1/qd/flows/runs/${run.id}`)).body;
        expect(detail.trigger.data).toMatchObject({ pageId: w.page.id, pagePath: '/pricing', pageTitle: 'Pricing' });
        // a page the site does not have, or another site's path, is left out
        const other = await w.press(made.action.id, { _t: '4000' }, { Referer: `https://${HOST}/elsewhere/x` });
        expect(other.status).toBe(200);
        const second = await settle(async () => ((await w.runsOf(made.flow.id)).length >= 2 ? await w.runsOf(made.flow.id) : undefined));
        const runs = await Promise.all(second.map(async (r: any) => (await request(h!.cli.app).get(`/api/v1/qd/flows/runs/${r.id}`)).body.trigger.data.pagePath));
        expect(runs.sort()).toEqual(['', '/pricing']);
    });

    it('sentences and labels are plain: no {{ }}, events and schedules in words, runs of the last 7 days counted for event rows', async () => {
        const w = await world(kind);
        const made = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'create-task', params: { project: 'DEMO', title: 'Call back a visitor of {{ trigger.data.pagePath }}' }, target: { kind: 'button', pageId: w.page.id, blockId: 'b', field: 'primaryLink' }, name: 'Call me' });
        expect([made.status, made.body.error]).toEqual([201, undefined]);
        const defn = (cron: string, event?: string) => ({ schema: 1, permissions: ['site:read', 'site:edit'], scope: { plugin: 'site', id: w.site.id }, nodes: [{ id: 'trigger', type: event ? 'trigger.event' : 'trigger.schedule', config: event ? { event, filter: `data.siteId == '${w.site.id}'` } : { cron } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e', from: 'trigger', to: 'done', port: 'out' }] });
        for (const [name, d] of [['own-monday', defn('0 3 * * 1')], ['own-published', defn('', 'site:page-published')], ['own-pressed', defn('', 'site:action-pressed')]] as const) {
            const f = await flows!.service.create({ userId: 'system', userName: 'system', can: () => true }, { name, definition: d });
            await flows!.service.publish({ userId: 'system', userName: 'system', can: () => true }, f.id, {});
            await flows!.service.setEnabled({ userId: 'system', userName: 'system', can: () => true }, f.id, true);
        }
        const rows = (await w.a.get(`/sites/${w.site.id}/automations`)).body.items;
        const label = (name: string) => rows.find((r: any) => r.flow.name === name).when;
        expect(label('own-monday')).toMatchObject({ kind: 'schedule', label: 'Every Monday at 03:00', schedule: '0 3 * * 1' });
        expect(label('own-published')).toMatchObject({ kind: 'event', label: 'A page is published', event: 'site:page-published' });
        expect(label('own-pressed').label).toBe('A button is pressed');
        expect(JSON.stringify(rows.map((r: any) => [r.when, r.then, r.flow.title]))).not.toContain('{{');
        expect(rows.find((r: any) => r.kind === 'action').then.text).toBe('create a task "Call back a visitor of the page" in DEMO');
        // a run of an event flow in the last 7 days is counted
        const id = rows.find((r: any) => r.flow.name === 'own-monday').flow.id;
        await flows!.service.startRun(id, {}, { userId: 'system', userName: 'system', can: () => true });
        const after = (await w.a.get(`/sites/${w.site.id}/automations`)).body.items.find((r: any) => r.flow.name === 'own-monday');
        expect(after.stats.last7Days).toBe(1);
    });

    it('a create-task recipe adds its flow to the project\'s members itself; a person who may not manage the project is told who can; deleting the flow takes the membership away', async () => {
        const w = await world(kind);
        const target = { kind: 'button', pageId: w.page.id, blockId: 'b', field: 'primaryLink' };
        const made = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'create-task', params: { project: 'DEMO', title: 'Follow up' }, target, name: 'Task me' });
        expect(made.status).toBe(201);
        const members = async () => ((await tasks!.service.getMembers(TASKS_CALLER, 'DEMO')) as any).items as Array<{ kind: string; subjectId: string }>;
        expect((await members()).some((m) => m.kind === 'flow' && m.subjectId === made.body.flow.id)).toBe(true);
        // an event recipe whose effect is create-task does the same
        const ev = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'publish-failed', params: { do: 'create-task', project: 'DEMO', title: 'Fix publishing' }, target: { kind: 'event', event: 'site:publish-failed' } });
        expect(ev.status).toBe(201);
        expect((await members()).filter((m) => m.kind === 'flow')).toHaveLength(2);
        // unknown project
        const nope = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'create-task', params: { project: 'NOPE', title: 'x' }, target, name: 'Nope' });
        expect([nope.status, nope.body.code]).toEqual([400, 'invalid_params']);
        // a person who may not manage the members: refused with the need, and nothing is left behind
        const service = (h!.plugin as any).service;
        const real = service.options.tasks;
        service.options.tasks = () => ({ getMembers: async () => ({ items: [] }), setMembers: async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); } });
        const before = ((await request(h!.cli.app).get(`/api/v1/qd/flows?scope=site:${w.site.id}&size=50`)).body.total) as number;
        const refused = await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'create-task', params: { project: 'DEMO', title: 'y' }, target, name: 'Refused' });
        expect([refused.status, refused.body.code, refused.body.needs[0].plugin]).toEqual([409, 'recipe_needs', 'tasks']);
        expect(((await request(h!.cli.app).get(`/api/v1/qd/flows?scope=site:${w.site.id}&size=50`)).body.total)).toBe(before);
        service.options.tasks = real;
        // removing the recipe-made flow removes the membership
        expect((await w.a.del(`/sites/${w.site.id}/actions/${made.body.action.id}?flow=1`)).status).toBe(204);
        await settle(async () => ((await members()).filter((m) => m.kind === 'flow').length === 1 ? true : undefined));
        expect((await members()).some((m) => m.subjectId === made.body.flow.id)).toBe(false);
    });

    it('moving a recipe to another project takes the flow out of the old one as the person asking, never as the system', async () => {
        const w = await world(kind);
        const service = (h!.plugin as any).service;
        const real = service.options.tasks;
        const calls: Array<{ op: string; project: string; can: boolean }> = [];
        service.options.tasks = () => ({
            getMembers: async (tc: any, project: string) => (calls.push({ op: 'get', project, can: tc.can('anything') }), { items: [{ kind: 'flow', subjectId: 'f1', role: 'member' }] }),
            setMembers: async (tc: any, project: string) => (calls.push({ op: 'set', project, can: tc.can('anything') }), {}),
        });
        try {
            await service.actions.moveProject('f1', 'OLD', 'NEW', { signedIn: true, userId: 'u1', name: 'ann', can: () => false });
        } finally {
            service.options.tasks = real;
        }
        const old = calls.filter((c) => c.project === 'OLD');
        expect(old.map((c) => c.op)).toEqual(['get', 'set']);
        expect(old.every((c) => c.can === false)).toBe(true);
        expect(w.site.id).toBeTruthy();
    });

    it('the recipe of an event flow or a form flow is edited through the automation (409 recipe_detached once changed elsewhere; 404 for a flow of another kind)', async () => {
        const w = await world(kind);
        const form = (await w.a.post(`/sites/${w.site.id}/forms`, { name: 'Contact', fields: [{ name: 'email', label: 'Email', type: 'email', required: true }] })).body;
        const ev = (await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'entry-approved', params: { do: 'notify-me', message: 'one' }, target: { kind: 'event', event: 'site:submission-status-changed', formId: form.id } })).body;
        const fm = (await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'notify-me', params: { message: 'form one' }, target: { kind: 'form', formId: form.id } })).body;
        const edit = (id: string, params: object) => w.a.put(`/sites/${w.site.id}/automations/flow:${id}/recipe`, { params });
        const a = await edit(ev.flow.id, { do: 'notify-me', message: 'two' });
        expect([a.status, a.body.recipe]).toEqual([200, { id: 'entry-approved', params: { do: 'notify-me', message: 'two' } }]);
        const flowOf = async (id: string) => (await request(h!.cli.app).get(`/api/v1/qd/flows/${id}`)).body;
        expect(JSON.stringify((await flowOf(ev.flow.id)).definition)).toContain('two');
        expect((await flowOf(ev.flow.id)).trigger.filter).toContain(form.id);
        const b = await edit(fm.flow.id, { message: 'form two' });
        expect([b.status, (await flowOf(fm.flow.id)).recipe.params]).toEqual([200, { message: 'form two' }]);
        expect((await edit(ev.flow.id, { do: 'bogus' })).body.code).toBe('invalid_params');
        const f = await flowOf(ev.flow.id);
        await request(h!.cli.app).put(`/api/v1/qd/flows/${ev.flow.id}`).send({ definition: { ...f.definition, variables: { x: 1 } }, expectedRevision: f.draftRevision });
        const detached = await edit(ev.flow.id, { do: 'notify-me', message: 'three' });
        expect([detached.status, detached.body.code]).toEqual([409, 'recipe_detached']);
        expect((await w.a.put(`/sites/${w.site.id}/automations/flow:nope/recipe`, { params: {} })).status).toBe(404);
    });

    it('refused presses are not stored: a storm of them moves one counter row, answers one generic body, and the lists stay as cheap as before', async () => {
        const w = await world(kind);
        const made = (await w.notifyRecipe()).body;
        const id = made.action.id;
        const bodies = new Set<string>();
        for (let i = 0; i < 300; i++) {
            const res = await w.press(id, {}, { Origin: i % 2 ? 'https://evil.example.org' : '', Referer: '' });
            bodies.add(JSON.stringify(res.body));
        }
        expect([...bodies]).toEqual([JSON.stringify({ ok: false, message: 'That did not work. Please try again later.', redirect: null, code: 'refused' })]);
        const stats = (await w.a.get(`/sites/${w.site.id}/actions/${id}`)).body.stats;
        expect(stats).toMatchObject({ total: 0, last7Days: 0, refused: 300, lastRefused: { reason: 'origin' } });
        if (kind === 'sqlite') {
            const count = (table: string) => (h!.db!.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
            expect(count('QdSiteActionPresses')).toBe(0);
            expect(count('QdSiteActionCounters')).toBeLessThanOrEqual(1);
        }
        // accepted presses are rows and counted; a refusal after them does not hide them
        expect((await w.press(id, { _t: '5000' })).status).toBe(200);
        expect((await w.a.get(`/sites/${w.site.id}/actions/${id}`)).body.stats).toMatchObject({ total: 1, last7Days: 1, refused: 300 });
    });

    it('what decides where something goes is a literal: no placeholder in to, url, flow or project; the url passes the allowed hosts; subject and title are one line; limits are capped', async () => {
        const w = await world(kind);
        const target = { kind: 'button', pageId: w.page.id, blockId: 'b', field: 'primaryLink' };
        const make = (recipe: string, params: object) => w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe, params, target, name: `T ${Math.random().toString(36).slice(2, 8)}` });
        const field = (res: any) => [res.status, res.body.code, res.body.errors?.[0]?.field];
        expect(field(await make('email-me', { to: '{{ trigger.data.fields.email }}' }))).toEqual([400, 'invalid_params', 'to']);
        expect(field(await make('email-me', { to: 'a@b.co, c@d.co, e@f.co, g@h.co, i@j.co, k@l.co' }))).toEqual([400, 'invalid_params', 'to']);
        expect((await make('email-me', { to: 'a@b.co; c@d.co', subject: 'Hi\r\nBcc: x@y.z' })).status).toBe(201);
        const mail = (await w.a.get(`/sites/${w.site.id}/automations`)).body.items.find((r: any) => r.recipe?.id === 'email-me');
        expect(mail.recipe.params).toEqual({ to: 'a@b.co, c@d.co', subject: 'Hi Bcc: x@y.z' });
        expect(field(await make('call-url', { url: '{{ trigger.data.fields.u }}' }))).toEqual([400, 'invalid_params', 'url']);
        expect(field(await make('call-url', { url: 'http://insecure.example.com/x' }))).toEqual([400, 'invalid_params', 'url']);
        (flows!.service as any).options.httpAllowedHosts = () => ['api.example.com'];
        expect(field(await make('call-url', { url: 'https://other.example.org/x' }))).toEqual([400, 'invalid_params', 'url']);
        expect((await make('call-url', { url: 'https://api.example.com/x' })).status).toBe(201);
        expect(field(await make('run-flow', { flow: '{{ trigger.data.fields.f }}' }))).toEqual([400, 'invalid_params', 'flow']);
        expect(field(await make('run-flow', { flow: 'no-such-flow' }))).toEqual([400, 'invalid_params', 'flow']);
        expect(field(await make('create-task', { project: '{{ x }}', title: 'T' }))).toEqual([400, 'invalid_params', 'project']);
        // a limit above the cap
        const made = (await w.notifyRecipe()).body;
        const raised = await w.a.put(`/sites/${w.site.id}/actions/${made.action.id}`, { ...made.action, limit: { perVisitor: 5000 } });
        expect([raised.status, raised.body.code]).toEqual([400, 'invalid_action']);
    });

    it('the recipe marker cannot be set through the flows HTTP API: a forged one is dropped, and the site does not offer to edit or remove such a flow', async () => {
        const w = await world(kind);
        const definition = { schema: 1, permissions: ['site:edit'], scope: { plugin: 'site', id: w.site.id }, nodes: [{ id: 'trigger', type: 'trigger.event', config: { event: 'site:action-pressed', filter: `data.siteId == '${w.site.id}'` } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e', from: 'trigger', to: 'done', port: 'out' }] };
        const forged = (await request(h!.cli.app).post('/api/v1/qd/flows').send({ name: 'forged', definition, recipe: { recipe: 'email-me', params: { to: 'owner@example.com' } } })).body;
        expect(forged.name).toBe('forged');
        expect(forged.recipe).toBeUndefined();
        expect((await request(h!.cli.app).get(`/api/v1/qd/flows/${forged.id}`)).body.recipe).toBeUndefined();
        const made = (await w.notifyRecipe()).body;
        const flow = (await request(h!.cli.app).get(`/api/v1/qd/flows/${made.flow.id}`)).body;
        const changed = (await request(h!.cli.app).put(`/api/v1/qd/flows/${made.flow.id}`).send({ definition: { ...flow.definition, variables: { x: 1 } }, expectedRevision: flow.draftRevision, recipe: flow.recipe })).body;
        expect(changed.recipe).toBeUndefined();
        expect((await w.a.del(`/sites/${w.site.id}/automations/flow:${forged.id}`)).status).toBe(409);
    });

    it('removing an action: refused with 403 before anything changes when the person may not remove its flow; otherwise its recipe-made flow goes too and any other flow that filters on it is switched off; the id is never given again', async () => {
        const w = await world(kind);
        const made = (await w.notifyRecipe()).body;
        const id = made.action.id;
        const custom = { schema: 1, permissions: ['site:edit'], scope: { plugin: 'site', id: w.site.id }, nodes: [{ id: 'trigger', type: 'trigger.event', config: { event: 'site:action-pressed', filter: `data.siteId == '${w.site.id}' && data.actionId == '${id}'` } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e', from: 'trigger', to: 'done', port: 'out' }] };
        const sys = { userId: 'system', userName: 'system', can: () => true };
        const own = await flows!.service.create(sys, { name: 'mine-on-button', definition: custom });
        await flows!.service.publish(sys, own.id, {});
        await flows!.service.setEnabled(sys, own.id, true);
        const unrelated = await flows!.service.create(sys, { name: 'unrelated', definition: { ...custom, nodes: [{ ...custom.nodes[0], config: { event: 'site:action-pressed', filter: `data.siteId == '${w.site.id}' && data.actionId == 'some-other'` } }, custom.nodes[1]] } });
        await flows!.service.publish(sys, unrelated.id, {});
        await flows!.service.setEnabled(sys, unrelated.id, true);
        const service = (h!.plugin as any).service;
        const noFlowsEdit = { name: 'p', signedIn: true, can: (p: string) => p !== 'flows:edit' };
        await expect(service.actions.remove(w.site.id, id, {}, noFlowsEdit)).rejects.toMatchObject({ status: 403 });
        expect((await w.a.get(`/sites/${w.site.id}/actions/${id}`)).status).toBe(200);
        expect((await request(h!.cli.app).get(`/api/v1/qd/flows/${made.flow.id}`)).status).toBe(200);
        expect((await w.a.del(`/sites/${w.site.id}/actions/${id}`)).status).toBe(204);
        expect((await request(h!.cli.app).get(`/api/v1/qd/flows/${made.flow.id}`)).status).toBe(404);
        expect((await request(h!.cli.app).get(`/api/v1/qd/flows/${own.id}`)).body.enabled).toBe(false);
        expect((await request(h!.cli.app).get(`/api/v1/qd/flows/${unrelated.id}`)).body.enabled).toBe(true);
        // the same name again is a new id
        const again = (await w.notifyRecipe()).body;
        expect(again.action.id).not.toBe(id);
    });

    it('the last error of a flow is shown only to someone who may read flows', async () => {
        const w = await world(kind);
        const sys = { userId: 'system', userName: 'system', can: () => true };
        const definition = { schema: 1, permissions: ['site:read'], scope: { plugin: 'site', id: w.site.id }, nodes: [{ id: 'trigger', type: 'trigger.event', config: { event: 'site:page-published', filter: `data.siteId == '${w.site.id}'` } }, { id: 'boom', type: 'control.fail', config: { message: 'secret provider answer' } }], edges: [{ id: 'e', from: 'trigger', to: 'boom', port: 'out' }] };
        const flow = await flows!.service.create(sys, { name: 'fails', definition });
        await flows!.service.publish(sys, flow.id, {});
        await flows!.service.setEnabled(sys, flow.id, true);
        const { runId } = await flows!.service.startRun(flow.id, {}, sys);
        await flows!.service.waitForRun(sys, runId, { pollMs: 10, timeoutMs: 10_000 });
        const service = (h!.plugin as any).service;
        const row = (rows: any) => rows.items.find((r: any) => r.flow.name === 'fails');
        const seen = row(await service.actions.automations(w.site.id, {}, { signedIn: true, can: () => true }));
        expect(seen.stats.lastRun).toMatchObject({ status: 'failed', error: expect.objectContaining({ message: expect.stringContaining('secret provider answer') }) });
        const hidden = row(await service.actions.automations(w.site.id, {}, { signedIn: true, can: (p: string) => p === 'site:read' }));
        expect(hidden.stats.lastRun).toMatchObject({ status: 'failed', error: null });
    });

    it('the limits count an IPv6 visitor by its /56 and a second bucket by its /48; a recipe moved to another project leaves the old one', async () => {
        const w = await world(kind);
        expect(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(ipKey('2001:db8:1:2::1'));
        expect(ipKey('2001:db8:1:2::1')).toBe(ipKey('2001:db8:1:3::1')); // the same /56
        expect(ipKey('2001:db8:1:2::1')).not.toBe(ipKey('2001:db8:1:100::1'));
        expect(ipWideKey('2001:db8:1:2::1')).toBe(ipWideKey('2001:db8:1:ff00::1'));
        expect(ipWideKey('2001:db8:2::1')).not.toBe(ipWideKey('2001:db8:1::1'));
        expect(ipWideKey('192.0.2.7')).toBeUndefined();
        expect(ipKey('::ffff:10.0.0.1')).toBe('10.0.0.1');
        expect(ipKey('192.0.2.7')).toBe('192.0.2.7');
        // two projects, the flow follows the recipe
        await tasks!.service.createProject(TASKS_CALLER, { key: 'OTHER', name: 'Other' });
        const other = await tasks!.store.getProject({ key: 'OTHER' });
        await tasks!.store.replaceMembers(other.id, [{ projectId: other.id, kind: 'user', subjectId: 'owner', role: 'admin' }], new Date().toISOString());
        const made = (await w.a.post(`/sites/${w.site.id}/actions/from-recipe`, { recipe: 'create-task', params: { project: 'DEMO', title: 'T' }, target: { kind: 'button', pageId: w.page.id, blockId: 'b', field: 'primaryLink' }, name: 'Move me' })).body;
        const members = async (key: string) => ((await tasks!.service.getMembers(TASKS_CALLER, key)) as any).items as Array<{ kind: string; subjectId: string }>;
        expect((await members('DEMO')).some((m) => m.subjectId === made.flow.id)).toBe(true);
        expect((await w.a.put(`/sites/${w.site.id}/automations/action:${made.action.id}/recipe`, { params: { project: 'OTHER', title: 'T' } })).status).toBe(200);
        expect((await members('OTHER')).some((m) => m.subjectId === made.flow.id)).toBe(true);
        expect((await members('DEMO')).some((m) => m.subjectId === made.flow.id)).toBe(false);
    });
});

describe('the press limiter', () => {
    const NOW = Date.UTC(2026, 11, 31, 10, 30);
    const limits = { perVisitor: 3, perSite: 50 };

    it('a flood of addresses cannot reset the site budget: its total lives in its own entry, and a full visitor map fails closed', () => {
        const l = new PressLimiter();
        for (let i = 0; i < 50; i++) expect(l.hit('s', 'a', `v${i}`, undefined, limits, NOW)).toBe('ok');
        expect(l.hit('s', 'a', 'v50', undefined, limits, NOW)).toBe('limit_site');
        // 20,000 more distinct visitors, each refused by the site budget: the budget does not start again
        for (let i = 0; i < 2 * MAX_VISITOR_KEYS; i++) l.hit('s', 'a', `flood${i}`, undefined, limits, NOW);
        expect(l.hit('s', 'a', 'another', undefined, limits, NOW)).toBe('limit_site');
        // another site's visitors are not touched by the flood
        expect(l.hit('t', 'a', 'v0', undefined, limits, NOW)).toBe('ok');
        // the next hour is a new budget
        expect(l.hit('s', 'a', 'v0', undefined, limits, NOW + 3_600_000)).toBe('ok');
    });

    it('when the visitor map of an action is full, new visitors share one overflow bucket with the per-visitor limit', () => {
        const l = new PressLimiter();
        const big = { perVisitor: 3, perSite: 1_000_000 };
        for (let i = 0; i < MAX_VISITOR_KEYS; i++) l.hit('s', 'a', `v${i}`, undefined, big, NOW);
        const outcomes = ['n1', 'n2', 'n3', 'n4', 'n5'].map((v) => l.hit('s', 'a', v, undefined, big, NOW));
        expect(outcomes).toEqual(['ok', 'ok', 'ok', 'limit_visitor', 'limit_visitor']);
        // a visitor already known still has its own budget
        expect(l.hit('s', 'a', 'v0', undefined, big, NOW)).toBe('ok');
    });

    it('the /48 bucket allows ten times the per-visitor limit across the /56s inside it', () => {
        const l = new PressLimiter();
        const big = { perVisitor: 3, perSite: 1_000 };
        const out: string[] = [];
        for (let i = 0; i < 32; i++) out.push(l.hit('s', 'a', `p${i}`, 'w', big, NOW));
        expect(out.filter((o) => o === 'ok')).toHaveLength(30);
        expect(out[30]).toBe('limit_visitor');
    });
});
