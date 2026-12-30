/**
 * The steps site.page.create|update|duplicate|delete, site.block.set, site.menu.set_item, site.media.add and site.maintenance.set, and the events site:page-unpublished,
 * site:publish-failed, site:media-added and site:page-not-found.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { QdFlowsBuilder, SYSTEM_CALLER, type QdFlowsPluginResult } from '../../plugins/flows/index';
import type { FileService } from '../filesystem/file-service';
import { PNG, api, doc, publish, startSite, type Harness } from './site/site-test-helpers';

describe('site flow steps: pages, blocks, menus, media, maintenance', () => {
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
    const run = async (name: string, nodes: Array<[string, string, object]>, permissions: string[], scope?: string) => {
        const definition = {
            schema: 1,
            permissions,
            ...(scope ? { scope: { plugin: 'site', id: scope } } : {}),
            nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, ...nodes.map(([id, type, config]) => ({ id, type, config })), { id: 'done', type: 'control.end', config: {} }],
            edges: [{ id: 'e0', from: 'trigger', to: nodes[0][0], port: 'out' }, ...nodes.map(([id], i) => ({ id: `e${i + 1}`, from: id, to: i + 1 < nodes.length ? nodes[i + 1][0] : 'done', port: 'out' }))],
        };
        const flow = await flows!.service.create(SYSTEM_CALLER, { name, definition });
        await flows!.service.publish(SYSTEM_CALLER, flow.id, {}).catch((e) => {
            throw new Error(`${e.message} ${JSON.stringify(e.details)}`);
        });
        const { runId } = await flows!.service.startRun(flow.id, {}, SYSTEM_CALLER);
        return flows!.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 10, timeoutMs: 10_000 });
    };
    const textBlock = (id: string, body: string) => ({ id, type: 'richText', settings: { body, align: 'left', width: 'normal' } });

    it('pages: create (a draft with its own address), update (title, seo, fields of a block), duplicate and delete; a flow scoped to another site is refused', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        const other = await a.site({ name: 'Other', pathPrefix: '/o' });
        const made = await run('make', [['c', 'site.page.create', { site: site.id, title: 'News', document: { version: 1, blocks: [textBlock('intro', 'Hello')] } }]], ['site:edit']);
        expect(made.status).toBe('completed');
        const news = (await a.get(`/sites/${site.id}/pages?size=50`)).body.items.find((p: any) => p.title === 'News');
        expect([news.path, news.state]).toEqual(['/news', 'draft']);
        const changed = await run('change', [['u', 'site.page.update', { site: site.id, page: '/news', title: 'Latest news', seoTitle: 'Latest', blocks: { intro: { body: 'Closed on Monday' } } }]], ['site:edit']);
        expect(changed.status).toBe('completed');
        const page = (await a.get(`/pages/${news.id}`)).body;
        expect([page.title, page.seo?.title ?? page.seoTitle, JSON.stringify(page.document)]).toEqual(['Latest news', 'Latest', expect.stringContaining('Closed on Monday')]);
        const bad = await run('bad-block', [['u', 'site.page.update', { page: news.id, blocks: { nope: { body: 'x' } } }]], ['site:edit']);
        expect(bad.status).toBe('failed');
        const copy = await run('copy', [['d', 'site.page.duplicate', { page: news.id }]], ['site:edit']);
        expect(copy.status).toBe('completed');
        expect((await a.get(`/sites/${site.id}/pages?size=50`)).body.items.length).toBe(3);
        const drop = await run('drop', [['d', 'site.page.delete', { site: site.id, page: '/news' }]], ['site:edit']);
        expect(drop.status).toBe('completed');
        expect((await a.get(`/sites/${site.id}/pages?size=50`)).body.items.length).toBe(2);
        // permission: the flow must grant site:edit
        expect((await run('no-grant', [['c', 'site.page.create', { site: site.id, title: 'X' }]], []).catch((e) => ({ status: `rejected: ${e.message}` }))).status).not.toBe('completed');
        // scope
        const foreign = await run('foreign', [['c', 'site.page.create', { site: other.id, title: 'Sneaky' }]], ['site:edit'], site.id);
        expect(foreign.status).toBe('failed');
        expect((await a.get(`/sites/${other.id}/pages?size=50`)).body.items.length).toBe(1);
    });

    it('block.set changes a block of a page or of a shared part; menu.set_item adds, changes and removes an item', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        const part = (await a.post(`/sites/${site.id}/parts`, { kind: 'shared', name: 'Bar', document: { version: 1, blocks: [textBlock('bar', 'Open')] } })).body;
        const set = await run('set-part', [['s', 'site.block.set', { part: part.id, block: 'bar', fields: { body: 'Closed' } }]], ['site:edit']);
        expect(set.status).toBe('completed');
        expect(JSON.stringify((await a.get(`/parts/${part.id}`)).body.document)).toContain('Closed');
        const menu = (await a.post(`/sites/${site.id}/menus`, { name: 'Main', items: [] })).body;
        const add = await run('add-item', [['m', 'site.menu.set_item', { site: site.id, menu: 'Main', op: 'add', label: 'Home', url: '/' }]], ['site:edit']);
        expect(add.status, JSON.stringify(add.error)).toBe('completed');
        await run('add-ext', [['m', 'site.menu.set_item', { site: site.id, menu: menu.id, op: 'add', label: 'Docs', url: 'https://example.com/docs' }]], ['site:edit']);
        await run('rename', [['m', 'site.menu.set_item', { site: site.id, menu: 'Main', op: 'set', label: 'Docs', newLabel: 'Documentation' }]], ['site:edit']);
        expect((await a.get(`/menus/${menu.id}`)).body.items.map((i: any) => i.label)).toEqual(['Home', 'Documentation']);
        const dup = await run('dup-item', [['m', 'site.menu.set_item', { site: site.id, menu: 'Main', op: 'add', label: 'Home', url: '/' }]], ['site:edit']);
        expect(dup.status).toBe('failed');
        await run('rm-item', [['m', 'site.menu.set_item', { site: site.id, menu: 'Main', op: 'remove', label: 'Home' }]], ['site:edit']);
        expect((await a.get(`/menus/${menu.id}`)).body.items.map((i: any) => i.label)).toEqual(['Documentation']);
    });

    it('media.add links a file of Files and raises site:media-added; a picture without a description is refused unless decorative', async () => {
        const a = await start();
        const seen: any[] = [];
        h.cli.eventBus.subscribe('site:media-added', (e: any) => void seen.push(e.data));
        const site = await a.site({ pathPrefix: '/p' });
        const files = h.cli.builder.pluginServices.get('filesystem.files') as FileService;
        await files.provider.mkdir('/data/photos', true);
        await files.provider.writeFile('/data/photos/team.png', PNG);
        const bare = await run('bare', [['m', 'site.media.add', { site: site.id, path: '/data/photos/team.png' }]], ['site:edit', 'files:read']);
        expect(bare.status).toBe('failed');
        const ok = await run('with-alt', [['m', 'site.media.add', { site: site.id, path: '/data/photos/team.png', alt: 'The team' }]], ['site:edit', 'files:read']);
        expect(ok.status).toBe('completed');
        await new Promise((r) => setTimeout(r, 30));
        expect(seen).toEqual([expect.objectContaining({ siteId: site.id, path: '/data/photos/team.png', name: 'team.png', contentType: 'image/png', how: 'link' })]);
    });

    it('maintenance: one site answers 503 with the message and comes back; the others are not touched', async () => {
        const a = await start();
        const site = await a.site({ pathPrefix: '/p' });
        const other = await a.site({ name: 'Other', pathPrefix: '/o' });
        await publish(a, site.id, [site.homePageId]);
        await publish(a, other.id, [other.homePageId]);
        expect((await a.agent.get('/p')).status).toBe(200);
        const on = await run('down', [['m', 'site.maintenance.set', { site: site.id, on: true, message: 'Back at noon <b>' }]], ['site:admin']);
        expect(on.status).toBe('completed');
        const down = await a.agent.get('/p');
        expect([down.status, down.headers['retry-after']]).toEqual([503, '300']);
        expect(down.text).toContain('Back at noon &lt;b&gt;');
        expect((await a.agent.get('/o')).status).toBe(200);
        await run('up', [['m', 'site.maintenance.set', { site: site.id, on: false }]], ['site:admin']);
        expect((await a.agent.get('/p')).status).toBe(200);
        // needs site:admin
        expect((await run('weak', [['m', 'site.maintenance.set', { site: site.id, on: true }]], ['site:edit']).catch((e) => ({ status: 'rejected' }))).status).not.toBe('completed');
    });

    it('events: page-unpublished and publish-failed with their fields; page-not-found is sampled (once a minute per address, none for files)', async () => {
        const a = await start();
        const seen: Array<{ type: string; data: any }> = [];
        h.cli.eventBus.subscribe('site:*', (e: any) => void seen.push({ type: e.type, data: e.data }));
        const site = await a.site({ pathPrefix: '/p' });
        const page = await a.page(site.id, { title: 'Offer', slug: 'offer', document: doc() });
        await publish(a, site.id, [site.homePageId, page.id]);
        const down = await a.agent.post(`/api/v1/qd/site/sites/${site.id}/publish`).send({ publish: [], unpublish: [page.id] });
        expect(down.status).toBe(201);
        await new Promise((r) => setTimeout(r, 30));
        expect(seen.filter((e) => e.type === 'site:page-unpublished').map((e) => e.data)).toEqual([expect.objectContaining({ siteId: site.id, pageId: page.id, title: 'Offer', path: '/offer' })]);
        // a publish that fails: the home page is not published for a site that has none
        const fresh = await a.site({ name: 'Fresh', pathPrefix: '/f' });
        const fail = await a.agent.post(`/api/v1/qd/site/sites/${fresh.id}/publish`).send({ publish: [], unpublish: [] });
        expect(fail.status).toBeGreaterThanOrEqual(400);
        await new Promise((r) => setTimeout(r, 30));
        expect(seen.filter((e) => e.type === 'site:publish-failed').map((e) => e.data)).toEqual([expect.objectContaining({ siteId: fresh.id, code: expect.any(String), error: expect.any(String) })]);
        // broken links
        for (let i = 0; i < 3; i++) await request(h.cli.app).get('/p/old-offer').set('Referer', 'https://example.com/x');
        await request(h.cli.app).get('/p/missing.png');
        await request(h.cli.app).get('/p/other-gone');
        await new Promise((r) => setTimeout(r, 50));
        expect(seen.filter((e) => e.type === 'site:page-not-found').map((e) => e.data)).toEqual([
            expect.objectContaining({ siteId: site.id, path: '/p/old-offer', referrer: 'https://example.com/x' }),
            expect.objectContaining({ path: '/p/other-gone' }),
        ]);
    });
});
