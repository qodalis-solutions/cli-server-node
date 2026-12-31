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
