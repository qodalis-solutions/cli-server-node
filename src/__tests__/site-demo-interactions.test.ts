/**
 * The visitor-to-flow interactions of the demo site (demo/src/demo-site-interactions.ts), run for real on the site, flows, messaging and tasks plugins in memory:
 * every form starts its flow with the submitted values, and each flow has its visible outcome.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { QdFlowsBuilder, SYSTEM_CALLER as FLOWS_CALLER } from '../../plugins/flows/index';
import { QdMessagingBuilder } from '../../plugins/messaging/index';
import { QdTasksBuilder, SYSTEM_CALLER as TASKS_CALLER } from '../../plugins/tasks/index';
import { SYSTEM_CALLER } from '../../plugins/site/index';
import { seedSiteInteractions } from '../../demo/src/demo-site-interactions';
import { api, startSite, type Harness } from './site/site-test-helpers';

let h: Harness | undefined;
afterEach(async () => {
    await h?.dispose();
    h = undefined;
});

const settle = async <T>(read: () => Promise<T | undefined>, ms = 6000): Promise<T | undefined> => {
    for (let i = 0; i < ms / 25; i++) {
        const v = await read();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 25));
    }
    return undefined;
};

const notes = { notify: (input: any) => input, resolve: () => true, resolveMissing: () => 0, get: () => undefined };

async function world() {
    h = await startSite('memory');
    const a = api(h);
    const flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).setNotifications(() => notes as any).setEventCatalog(() => ({ find: (type: string) => { const e = (h!.plugin as any).events.find((x: any) => x.type === type); return e ? { ...e, source: 'site' } : undefined; } }) as any).setScheduler({ register: () => 'job', unregister: () => true, updateOptionsAsync: async () => undefined } as any).build();
    const messaging = new QdMessagingBuilder().useMemory().setConsoleDir(false).build();
    messaging.service.addBuiltinProvider('capture');
    const tasks = new QdTasksBuilder().useMemory().build();
    h.cli.mountPlugin(messaging);
    h.cli.mountPlugin(tasks);
    h.cli.mountPlugin(flows);
    await Promise.all([messaging.ready, tasks.ready, flows.ready]);
    await tasks.service.createProject(TASKS_CALLER, { key: 'DEMO', name: 'Demo project' });
    const site = await a.site({ name: 'Harbor', pathPrefix: '/site' });
    await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] });
    await seedSiteInteractions({ sitePlugin: h.plugin as any, flowsPlugin: flows, tasksPlugin: tasks, flowsCaller: FLOWS_CALLER, siteCaller: SYSTEM_CALLER });
    await h.cli.startEvents();
    await new Promise((r) => setTimeout(r, 100));
    const forms = (await a.get(`/sites/${site.id}/forms?size=100`)).body.items as Array<{ id: string; name: string }>;
    const submit = (name: string, fields: Record<string, string>) => a.agent.post(`/api/qd/site/public/forms/${forms.find((f) => f.name === name)!.id}`).type('form').send(fields).redirects(0);
    const captured = async () => ((await request(h!.cli.app).get('/api/v1/qd/messaging/capture')).body.items ?? []) as any[];
    const runsOf = async (flow: string) => {
        const id = (await flows.store.getFlow(flow))!.id;
        return ((await request(h!.cli.app).get(`/api/v1/qd/flows/runs?flow=${id}&size=50`)).body.items ?? []) as any[];
    };
    const taskList = async () => ((await tasks.service.listTasks(TASKS_CALLER, { project: 'DEMO' } as any)) as any).items ?? [];
    return { a, site, flows, tasks, submit, captured, runsOf, taskList, dispose: async () => { await flows.dispose(); await messaging.dispose?.(); } };
}

describe('demo site interactions', () => {
    it('seeds the forms, the pages in the menu and the nine flows, once', async () => {
        const w = await world();
        try {
            const pages = (await w.a.get(`/sites/${w.site.id}/pages?size=100`)).body.items.map((p: any) => p.slug);
            expect(pages).toEqual(expect.arrayContaining(['contact', 'newsletter', 'guestbook', 'quote', 'callback']));
            const menu = (await w.a.get(`/sites/${w.site.id}/menus`)).body.items.find((m: any) => m.name === 'Main');
            expect(menu.items.map((i: any) => i.label)).toEqual(expect.arrayContaining(['Contact', 'Newsletter', 'Guestbook', 'Quote']));
            const list = (await request(h!.cli.app).get(`/api/v1/qd/flows?scope=site:${w.site.id}&size=50`)).body;
            expect(list.items.map((f: any) => String(f.name).replace(/^site-act-[0-9a-f]{12}$/, 'site-callback-task')).sort()).toEqual(['site-callback-task', 'site-demo-callback-email', 'site-demo-contact', 'site-demo-guestbook', 'site-demo-newsletter', 'site-demo-published', 'site-demo-quote', 'site-demo-rebuild', 'site-demo-site-published']);
            expect(list.items.every((f: any) => f.enabled)).toBe(true);
            await seedSiteInteractions({ sitePlugin: h!.plugin as any, flowsPlugin: w.flows, tasksPlugin: w.tasks, flowsCaller: FLOWS_CALLER, siteCaller: SYSTEM_CALLER });
            expect((await request(h!.cli.app).get(`/api/v1/qd/flows?scope=site:${w.site.id}&size=50`)).body.total).toBe(9);
        } finally {
            await w.dispose();
        }
    });

    it('contact: sales sends a captured email and makes a task, support an urgent task, other a notification, break fails the run', async () => {
        const w = await world();
        try {
            const base = { name: 'Ada', email: 'ada@example.com', message: 'Hello', _consent: 'on' };
            await w.submit('Contact', { ...base, topic: 'sales' });
            const mail = await settle(async () => (await w.captured()).find((m) => JSON.stringify(m).includes('sales message from Ada')));
            expect(mail).toBeTruthy();
            await w.submit('Contact', { ...base, topic: 'support' });
            await w.submit('Contact', { ...base, topic: 'break' });
            const tasks = await settle(async () => ((await w.taskList()).length >= 2 ? await w.taskList() : undefined));
            expect(tasks.map((t: any) => `${t.title}:${t.priority}`).sort()).toEqual(['Answer Ada (sales):medium', 'Support: Ada:high']);
            const failed = await settle(async () => (await w.runsOf('site-demo-contact')).find((r) => r.status === 'failed'));
            expect(failed).toBeTruthy();
            await w.submit('Contact', { ...base, topic: 'other' });
            const done = await settle(async () => ((await w.runsOf('site-demo-contact')).filter((r) => r.status === 'completed').length >= 3 ? true : undefined));
            expect(done).toBe(true);
        } finally {
            await w.dispose();
        }
    });

    it('callback: a press of the button makes a task in DEMO and a captured email, from the recipe flow and the flow of its own', async () => {
        const w = await world();
        try {
            const actions = (await w.a.get(`/sites/${w.site.id}/actions`)).body.items;
            const CB: string = actions[0].id;
            expect(actions).toEqual([expect.objectContaining({ id: expect.stringMatching(/^act-/), name: 'Request a callback', enabled: true, flow: expect.objectContaining({ state: 'on' }) })]);
            const html = (await w.a.agent.get('/site/callback')).text;
            expect(html).toContain(`/actions/${CB}"`);
            const press = await w.a.agent.post(`/api/qd/site/public/sites/${w.site.id}/actions/${CB}`).set({ Host: 'localhost', Origin: 'http://localhost', Accept: 'application/json' }).type('form').send({ _page: '/callback', _t: '4000' });
            expect(press.body).toEqual({ ok: true, message: 'Thank you: we will call you back.', redirect: null });
            const tasks = await settle(async () => ((await w.taskList()).length >= 1 ? await w.taskList() : undefined));
            expect(tasks.map((t: any) => t.title)).toEqual(['Call back a visitor of /callback']);
            expect(await settle(async () => (await w.captured()).find((m) => JSON.stringify(m).includes('Callback requested')))).toBeTruthy();
            expect((await w.a.get(`/sites/${w.site.id}/actions/${CB}`)).body.stats.total).toBe(1);
        } finally {
            await w.dispose();
        }
    });

    it('newsletter: the run waits (a timed step) after the submission', async () => {
        const w = await world();
        try {
            await w.submit('Newsletter', { email: 'new@example.com', _consent: 'on' });
            const run = await settle(async () => (await w.runsOf('site-demo-newsletter'))[0]);
            expect(['waiting', 'running', 'queued']).toContain(run.status);
            expect(await w.captured()).toEqual([]);
        } finally {
            await w.dispose();
        }
    });

    it('guestbook: an approval task is made, the flow waits; Done approves the entry, Cancelled hides it', async () => {
        const w = await world();
        try {
            await w.submit('Guestbook', { who: 'Grace', message: 'Lovely' });
            await w.submit('Guestbook', { who: 'Mallory', message: 'Spam' });
            const tasks = await settle(async () => ((await w.taskList()).length >= 2 ? await w.taskList() : undefined));
            const project = (await w.tasks.store.getProject({ key: 'DEMO' }))!;
            const statuses = await w.tasks.store.listStatuses(project.id);
            const move = (t: any, to: string) => w.tasks.service.moveTask(TASKS_CALLER, t.ref, { statusId: statuses.find((s) => s.name === to)!.id } as any);
            await move(tasks.find((t: any) => t.title.includes('Grace')), 'Done');
            await move(tasks.find((t: any) => t.title.includes('Mallory')), 'Cancelled');
            const form = (await w.a.get(`/sites/${w.site.id}/forms?size=100`)).body.items.find((f: any) => f.name === 'Guestbook');
            const seen = await settle(async () => {
                const items = (await w.a.get(`/forms/${form.id}/submissions?size=50`)).body.items as any[];
                const g = items.find((s) => s.data.who === 'Grace');
                const m = items.find((s) => s.data.who === 'Mallory');
                return g?.status === 'approved' && m?.status === 'rejected' ? true : undefined;
            });
            expect(seen).toBe(true);
        } finally {
            await w.dispose();
        }
    });

    it('quote: the flow computes the estimate (seats times the price of the plan) into the captured email and approves the request', async () => {
        const w = await world();
        try {
            await w.submit('Quote request', { name: 'Linus', email: 'linus@example.com', product: 'pro', seats: '10' });
            const mail = await settle(async () => (await w.captured()).find((m) => JSON.stringify(m).includes('Your Harbor quote')));
            expect(JSON.stringify(mail)).toContain('290 EUR');
            const form = (await w.a.get(`/sites/${w.site.id}/forms?size=100`)).body.items.find((f: any) => f.name === 'Quote request');
            const done = await settle(async () => {
                const sub = (await w.a.get(`/forms/${form.id}/submissions?size=5`)).body.items[0];
                return sub?.status === 'approved' ? sub : undefined;
            });
            // the estimate the flow computed is written into the request (a field only a flow sets)
            expect(done?.data).toMatchObject({ product: 'pro', estimate: '290 EUR per month' });
        } finally {
            await w.dispose();
        }
    });

    it('page published: the flow runs with the page in its payload', async () => {
        const w = await world();
        try {
            const page = (await w.a.post(`/sites/${w.site.id}/pages`, { title: 'News', slug: 'news' })).body;
            await w.a.post(`/sites/${w.site.id}/publish`, { publish: [page.id] });
            const run = await settle(async () => (await w.runsOf('site-demo-published')).find((r) => r.status === 'completed' || r.status === 'failed'));
            expect(run?.status).toBe('completed');
            // ... and it set the site text the announcement bar shows
            const text = await settle(async () => (await w.a.get(`/sites/${w.site.id}/texts`)).body.items.find((t: any) => t.name === 'announcement' && t.value === 'New on the site: News'));
            expect(text).toBeTruthy();
        } finally {
            await w.dispose();
        }
    });
});
