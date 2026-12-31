/** Findings of the Python port: a missing submission in the mark step, site:media-added only after the commit, and the real one-minute window of site:page-not-found. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QdFlowsBuilder, SYSTEM_CALLER, type QdFlowsPluginResult } from '../../plugins/flows/index';
import { ADMIN, api, doc, publish, startSite, type Harness } from './site/site-test-helpers';
import { hasEngineThemes, packTheme } from './site/theme-fixtures';

let h: Harness | undefined;
let flows: QdFlowsPluginResult | undefined;
afterEach(async () => {
    vi.restoreAllMocks();
    await flows?.dispose();
    flows = undefined;
    await h?.dispose();
    h = undefined;
});
const ALL = ['site:read', 'site:edit', 'site:design', 'site:publish', 'site:forms', 'site:admin', 'files:read'];
const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));

describe('site.submission.mark: a submission that is not there', () => {
    it('fails the step like the other submission steps do (not a raw 404 out of the engine)', async () => {
        h = await startSite('memory');
        flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).build();
        h.cli.mountPlugin(flows);
        await flows.ready;
        const a = api(h);
        const mine = await a.site({ name: 'Mine', pathPrefix: '/m' });
        let n = 0;
        const outcome = async (type: string, config: object) => {
            const definition = {
                schema: 1, permissions: ALL, scope: { plugin: 'site', id: mine.id },
                nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 's', type, config }, { id: 'done', type: 'control.end', config: {} }],
                edges: [{ id: 'e0', from: 'trigger', to: 's', port: 'out' }, { id: 'e1', from: 's', to: 'done', port: 'out' }],
            };
            const flow = await flows!.service.create(SYSTEM_CALLER, { name: `missing-${n++}`, definition });
            await flows!.service.publish(SYSTEM_CALLER, flow.id, {});
            const { runId } = await flows!.service.startRun(flow.id, {}, SYSTEM_CALLER);
            const result = await flows!.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 10, timeoutMs: 10_000 });
            return [result.status, (result.error as { code?: string } | null)?.code];
        };
        const get = await outcome('site.submission.get', { submission: 'nope' });
        const mark = await outcome('site.submission.mark', { submission: 'nope', status: 'read' });
        expect(get[0]).toBe('failed');
        expect(mark).toEqual(get);
        expect(mark[1]).not.toBeUndefined();
    });
});

(hasEngineThemes ? describe : describe.skip)('site:media-added after the commit', () => {
    const seen = (): Array<Record<string, unknown>> => [];
    it('a theme\'s pictures raise it once the site is made; a change that is taken back raises nothing', async () => {
        h = await startSite('memory');
        const a = api(h);
        expect((await a.agent.post(`${ADMIN}/themes/upload`).attach('file', packTheme('harbor'), { filename: 'harbor.zip', contentType: 'application/zip' })).status).toBe(201);
        const events = seen();
        h.cli.eventBus.subscribe('site:media-added', (e: any) => void events.push(e.data));
        const store = (h.plugin as any).service.store;
        // the last write of the staged change fails: everything it made is taken back
        const real = store.saveSite.bind(store);
        const spy = vi.spyOn(store, 'saveSite').mockImplementation(async (site: any, options: any) => {
            if (options?.create === false && site.themeId === 'harbor') throw new Error('disk full');
            return real(site, options);
        });
        const failed = await a.agent.post(`${ADMIN}/sites`).send({ name: 'Pics', pathPrefix: '/pics', themeId: 'harbor', pages: ['home', 'about'] });
        expect(failed.status).toBeGreaterThanOrEqual(500);
        await settle();
        expect(events).toEqual([]);
        spy.mockRestore();
        const ok = await a.agent.post(`${ADMIN}/sites`).send({ name: 'Pics2', pathPrefix: '/pics2', themeId: 'harbor', pages: ['home', 'about'] });
        expect(ok.status).toBe(201);
        await settle();
        expect(events.length).toBeGreaterThan(3);
        expect(events.every((e) => e.how === 'upload')).toBe(true);
    });
});

describe('site:page-not-found sampling', () => {
    it('is a real window of one minute: ten different addresses a minute at most, the same address once a minute, and the count starts again when the minute is over', async () => {
        h = await startSite('memory');
        const a = api(h);
        const site = await a.site({ name: 'Demo', pathPrefix: '/demo' });
        await publish(a, site.id, [site.homePageId]);
        const seen: string[] = [];
        h.cli.eventBus.subscribe('site:page-not-found', (e: any) => void seen.push(e.data.path));
        const miss = async (path: string) => {
            await h!.http().get(`/demo${path}`);
            await settle(20);
        };
        for (let i = 0; i < 12; i++) await miss(`/gone-${i}`);
        expect(seen).toHaveLength(10);
        // the same address again within the minute: nothing; and the cap holds for other addresses too
        await miss('/gone-0');
        await miss('/another');
        expect(seen).toHaveLength(10);
        // 30 seconds later the first ones are still inside the minute
        h.clock.now = new Date(h.clock.now.getTime() + 30_000);
        await miss('/gone-30s');
        expect(seen).toHaveLength(10);
        // after the minute they do not count: ten more are allowed
        h.clock.now = new Date(h.clock.now.getTime() + 31_000);
        for (let i = 0; i < 12; i++) await miss(`/later-${i}`);
        expect(seen).toHaveLength(20);
        // and the first address may be raised again
        h.clock.now = new Date(h.clock.now.getTime() + 61_000);
        await miss('/gone-0');
        expect(seen.at(-1)).toBe('/demo/gone-0');
    });
});

describe('a step without its permission answers the same for what exists and what does not', () => {
    it('every family: the refusal comes before any lookup (submission, page, site, content steps)', async () => {
        const { createSiteFlowSteps } = await import('../../plugins/site/flow-steps');
        h = await startSite('memory');
        const a = api(h);
        const site = await a.site({ name: 'Mine', pathPrefix: '/m' });
        const page = await a.page(site.id, { title: 'Offer', slug: 'offer', document: doc(['b1', 'Hi']) });
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        await a.agent.post(`/api/qd/site/public/forms/${form.id}`).type('form').send({ a: 'x' });
        const submission = (await a.get(`/forms/${form.id}/submissions`)).body.items[0].id;
        const steps = createSiteFlowSteps((h.plugin as any).service);
        const ctx = (config: object) => ({ config, flow: { id: 'f', version: 1 }, caller: { userName: 'nobody', userId: 'nobody', permissions: [] as string[], flow: undefined } }) as any;
        const outcome = async (type: string, config: object) => {
            const step = steps.find((s) => s.type === type)!;
            try {
                await step.execute!(ctx(config));
                return 'ran';
            } catch (err) {
                return `${(err as { code?: string }).code}: ${(err as Error).message}`;
            }
        };
        // [step, config naming what exists, the same naming what does not]
        const cases: Array<[string, object, object]> = [
            ['site.publish', { site: site.id }, { site: 'nope' }],
            ['site.rebuild', { site: site.id }, { site: 'nope' }],
            ['site.theme.apply', { site: site.id, theme: 'base' }, { site: 'nope', theme: 'base' }],
            ['site.page.unpublish', { site: site.id, page: page.id }, { site: site.id, page: 'nope' }],
            ['site.submission.mark', { submission, status: 'read' }, { submission: 'nope', status: 'read' }],
            ['site.submission.get', { submission }, { submission: 'nope' }],
            ['site.submission.set_status', { submission, status: 'approved' }, { submission: 'nope', status: 'approved' }],
            ['site.submission.delete', { submission }, { submission: 'nope' }],
            ['site.page.create', { site: site.id, title: 'X' }, { site: 'nope', title: 'X' }],
            ['site.page.update', { page: page.id, title: 'Y' }, { page: 'nope', title: 'Y' }],
            ['site.page.duplicate', { page: page.id }, { page: 'nope' }],
            ['site.page.delete', { page: page.id }, { page: 'nope' }],
            ['site.block.set', { page: page.id, block: 'b1', fields: { body: 'z' } }, { page: 'nope', block: 'b1', fields: { body: 'z' } }],
            ['site.menu.set_item', { site: site.id, menu: menu.id, op: 'add', label: 'L', url: 'https://example.com' }, { site: site.id, menu: 'nope', op: 'add', label: 'L', url: 'https://example.com' }],
            ['site.setting.set', { site: site.id, name: 'x', value: 'y' }, { site: 'nope', name: 'x', value: 'y' }],
            ['site.maintenance.set', { site: site.id, on: true }, { site: 'nope', on: true }],
        ];
        for (const [type, there, missing] of cases) {
            const present = await outcome(type, there);
            const absent = await outcome(type, missing);
            expect([type, present]).toEqual([type, expect.stringMatching(/^step_error: forbidden: missing permission site:/)]);
            expect([type, absent]).toEqual([type, present]);
        }
        // nothing happened
        expect((await a.get(`/sites/${site.id}`)).body.maintenance).toBeNull();
        expect((await a.get(`/pages/${page.id}`)).body.title).toBe('Offer');
    });
});
