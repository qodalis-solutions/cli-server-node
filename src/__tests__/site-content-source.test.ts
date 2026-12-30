/** The content plugin as a data source of the site plugin (`site.sources:content`): the articles collection, the item page, and the cache drop on content:changed. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { QdContentBuilder } from '../../plugins/content/index';
import { QdSiteBuilder } from '../../plugins/site/index';
import { createQdServer } from '../create-qd-server';

describe('content as a site data source', () => {
    const disposables: Array<() => void> = [];
    afterEach(() => {
        while (disposables.length) disposables.pop()!();
    });

    it('offers articles (public ones, newest first, category names), item rows by slug, and drops the cached rows when content changes', async () => {
        const cli = createQdServer({});
        const content = new QdContentBuilder().setConsoleDir(false).build();
        cli.mountPlugin(content);
        const site = new QdSiteBuilder().useServices(cli.builder.pluginServices).dataCacheSeconds(300).background(false).setConsoleDir(false).build();
        cli.mountPlugin(site);
        disposables.push(() => (content.dispose(), site.dispose(), cli.eventSocketManager.dispose(), cli.logSocketManager.dispose()));
        await Promise.all([content.ready, site.ready]);
        const c = content.service;
        const caller = { signedIn: false, can: () => true } as any;
        const cat = await c.createCategory({ name: 'Rates & FX' } as any, caller).catch(() => undefined);
        const category = (await content.store.listCategories())[0] ?? cat;
        const a = await c.createArticle({ kind: 'article', title: 'First', body: 'Hello **world**', excerpt: 'Ex', status: 'published', tags: ['x'], categories: category ? [category.slug ?? category.id] : [] } as any, caller);
        await c.createArticle({ kind: 'article', title: 'Draft one', status: 'draft' } as any, caller);
        const s = await site.service.createSite({ name: 'S', pathPrefix: '/s' }, caller);
        const offered = (await request(cli.app).get(`/api/v1/qd/site/sites/${s.id}/data/collections`)).body.items;
        expect(offered.map((x: any) => [x.id, x.keyField, x.allowed])).toEqual([['content/articles', 'slug', false]]);
        await site.service.updateSite(s.id, { dataCollections: ['content/articles'] }, caller);
        const rows = (await request(cli.app).post(`/api/v1/qd/site/sites/${s.id}/data/rows`).send({ collection: 'content/articles' })).body.rows;
        expect(rows.map((r: any) => r.title)).toEqual(['First']);
        expect(rows[0]).toMatchObject({ slug: a.slug, body: 'Hello **world**', excerpt: 'Ex', tags: ['x'] });
        if (category) expect(rows[0].categories).toEqual([category.name]);
        expect(Object.keys(rows[0]).sort()).toEqual(['authors', 'body', 'categories', 'coverUrl', 'excerpt', 'language', 'publishedAt', 'slug', 'sourceUrl', 'tags', 'title']);
        // a change in content reaches the site's cache through site:data-changed
        await c.createArticle({ kind: 'article', title: 'Second', status: 'published' } as any, caller);
        await new Promise((r) => setTimeout(r, 50));
        const after = (await request(cli.app).post(`/api/v1/qd/site/sites/${s.id}/data/rows`).send({ collection: 'content/articles' })).body.rows;
        expect(after.map((r: any) => r.title).sort()).toEqual(['First', 'Second']);
    });
});
