/**
 * Moving a live site: a change of the address (path prefix, base URL) builds the site again for it in the same step; a failing build leaves the address as it was.
 * A live site at the root wins over the admin plugin's "redirect / to the Console" setting, in either mounting order.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { QdAdminBuilder } from '../../plugins/admin/index';
import { QdSiteBuilder } from '../../plugins/site/index';
import { SiteError } from '../../plugins/site/model';
import { createQdServer } from '../create-qd-server';
import { api, doc, publish, startSite, STORES, type Harness } from './site/site-test-helpers';

const links = (html: string) => [...html.matchAll(/\b(?:href|src)="([^"]*)"/g)].map((m) => m[1]);

describe.each(STORES)('site: moving a live site (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async (published = true) => {
        h = await startSite(kind);
        const a = api(h);
        const site = await a.site({ name: 'Move', pathPrefix: '/site' });
        const landing = await a.page(site.id, { title: 'Landing', document: doc(['b1', 'Landing text']) });
        if (published) await publish(a, site.id, [site.homePageId, landing.id]);
        return { a, site, landing };
    };

    it('builds the site again for the new address: nothing links to the old prefix, the old address is gone', async () => {
        const { a, site } = await start();
        const res = await a.put(`/sites/${site.id}`, { pathPrefix: '' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ pathPrefix: '', rebuilt: true, version: { note: 'Address changed', active: true } });
        expect(res.body.rebuildNeeded).toBe(false); // rebuilt with the address: the pages are current
        const home = await a.agent.get('/');
        expect(home.status).toBe(200);
        const all = links(home.text).filter((l) => l.startsWith('/'));
        expect(all.some((l) => l.startsWith('/site/') || l === '/site')).toBe(false);
        const css = all.find((l) => l.endsWith('.css'))!;
        expect((await a.agent.get(css)).status).toBe(200);
        expect((await a.agent.get('/landing')).status).toBe(200);
        expect((await a.agent.get('/site')).status).toBe(404);
        // The pages are published at the revisions they had, the version count went up by one
        const versions = await a.get(`/sites/${site.id}/versions`);
        expect(versions.body.total).toBe(2);
        // And back
        const back = await a.put(`/sites/${site.id}`, { pathPrefix: '/site' });
        expect(back.body).toMatchObject({ pathPrefix: '/site', rebuilt: true });
        const again = await a.agent.get('/site');
        expect(again.status).toBe(200);
        expect(links(again.text).filter((l) => l.endsWith('.css')).every((l) => l.startsWith('/site/assets/'))).toBe(true);
        expect((await a.agent.get('/site/landing')).status).toBe(200);
        expect((await a.agent.get('/landing')).status).toBe(404);
    });

    it('a site that was never published has nothing to rebuild', async () => {
        const { a, site } = await start(false);
        const res = await a.put(`/sites/${site.id}`, { pathPrefix: '/other' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ pathPrefix: '/other', rebuilt: false });
        expect(res.body.version).toBeUndefined();
        expect((await a.get(`/sites/${site.id}/versions`)).body.total).toBe(0);
    });

    it('a change that is not baked into the files does not build again', async () => {
        const { a, site } = await start();
        const res = await a.put(`/sites/${site.id}`, { name: 'Renamed', hosts: ['site.example.com'] });
        expect(res.status).toBe(200);
        expect(res.body.rebuilt).toBe(false);
        expect((await a.get(`/sites/${site.id}/versions`)).body.total).toBe(1);
    });

    it('a failing build does not save the address and says why', async () => {
        const { a, site } = await start();
        (h.plugin.service as any).buildOrThrow = () => {
            throw new SiteError('the site cannot be built: boom', 400, undefined, 'invalid_build');
        };
        const res = await a.put(`/sites/${site.id}`, { pathPrefix: '' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_build');
        expect(res.body.error ?? res.body.message).toContain('boom');
        expect((await a.get(`/sites/${site.id}`)).body.pathPrefix).toBe('/site');
        expect((await a.agent.get('/site')).status).toBe(200);
        expect((await a.get(`/sites/${site.id}/versions`)).body.total).toBe(1);
    });

    it('a server that does not render answers rebuildNeeded and keeps the old version', async () => {
        h = await startSite(kind, { configure: (b) => b.render('client') });
        const a = api(h);
        const site = await a.site({ name: 'Client', pathPrefix: '/site' });
        const { publishOnClient } = await import('./site/site-test-helpers');
        const v = await publishOnClient(a, site.id, [site.homePageId]);
        expect(v.status).toBe(201);
        const res = await a.put(`/sites/${site.id}`, { pathPrefix: '/moved' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ pathPrefix: '/moved', rebuilt: false, rebuildNeeded: true });
        expect((await a.get(`/sites/${site.id}/versions`)).body.total).toBe(1);
    });
});

describe('site: a live site at the root and the Console redirect of /', () => {
    const disposables: Array<() => void> = [];
    afterEach(() => {
        for (const d of disposables.splice(0)) d();
    });

    async function setup(order: 'admin-first' | 'site-first', rootSite: boolean) {
        const cli = createQdServer();
        const admin = new QdAdminBuilder().setCredentials('admin', 'adminpass').setJwtSecret('root-site-test').setRedirectRoot(true).build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
        const sitePlugin = new QdSiteBuilder().background(false).setConsoleDir(false).useServices(cli.builder.pluginServices).build();
        await sitePlugin.ready;
        if (order === 'admin-first') {
            cli.mountPlugin(admin);
            cli.mountPlugin(sitePlugin);
        } else {
            cli.mountPlugin(sitePlugin);
            cli.mountPlugin(admin);
        }
        disposables.push(() => {
            admin.dispose();
            sitePlugin.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        });
        const h = { cli } as unknown as Harness;
        const a = api(h);
        const site = await a.site({ name: 'Root', pathPrefix: rootSite ? '' : '/blog' });
        await publish(a, site.id, [site.homePageId]);
        return { a, app: cli.app };
    }

    it.each(['admin-first', 'site-first'] as const)('a live root site wins over the redirect (%s); the Console stays at /qd/admin', async (order) => {
        const { app } = await setup(order, true);
        const res = await request(app).get('/');
        expect(res.status).toBe(200);
        expect(res.text).toContain('<!doctype html>');
        expect((await request(app).get('/qd/admin/')).status).not.toBe(404);
    });

    it.each(['admin-first', 'site-first'] as const)('without a live root site the redirect works as before (%s)', async (order) => {
        const { app } = await setup(order, false);
        const res = await request(app).get('/');
        expect(res.status).toBe(302);
        expect(res.headers.location).toBe('/qd/admin/');
    });

    it('the address check notes the redirect for the root address only', async () => {
        const { a } = await setup('admin-first', false);
        expect((await a.post('/sites/address-check', { pathPrefix: '' })).body.notes).toEqual(['console_root_redirect']);
        expect((await a.post('/sites/address-check', { pathPrefix: '/blog2' })).body.notes).toEqual([]);
    });

    it('the address check has no notes while the redirect is off', async () => {
        const h = await startSite('memory');
        try {
            expect((await api(h).post('/sites/address-check', { pathPrefix: '' })).body.notes).toEqual([]);
        } finally {
            await h.dispose();
        }
    });
});
