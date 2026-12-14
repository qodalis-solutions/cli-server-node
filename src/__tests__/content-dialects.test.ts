/**
 * Values that differ only in case, and fields at their longest, on every store the tests run on: memory and SQLite always,
 * PostgreSQL and MySQL when CONTENT_TEST_PG / CONTENT_TEST_MYSQL are set (see content-test-helpers).
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, STORES, startContent, type Harness } from './content/content-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe.each(STORES)('case variants and limits on %s', (kind) => {
    it('links, terms and taxonomy values that differ only in case are different values', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const post = (body: object) => request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'link', ...body });
        expect((await post({ title: 'Lower', sourceUrl: 'https://example.org/Path/a' })).status).toBe(201);
        expect((await post({ title: 'Upper', sourceUrl: 'https://example.org/Path/A' })).status).toBe(201);
        expect((await post({ title: 'Same', sourceUrl: 'https://example.org/Path/A' })).status).toBe(409);
        await post({ title: 'DE', sourceUrl: 'https://example.org/1', terms: { Countries: ['DE'] } });
        await post({ title: 'de', sourceUrl: 'https://example.org/2', terms: { countries: ['de'] } });
        const taxonomies = (await request(h.cli.app).get(`${ADMIN}/taxonomies`)).body.items;
        expect(taxonomies).toHaveLength(1);
        expect(taxonomies[0].values.map((v: any) => [v.value, v.count]).sort()).toEqual([['DE', 1], ['de', 1]]);
        // the filter is case-insensitive on the value, as before
        expect((await request(h.cli.app).get(`${ADMIN}/articles?taxonomy.countries=De`)).body.total).toBe(2);
        expect(await h.plugin.store.findBySourceUrl('https://example.org/Path/a')).toMatchObject({ status: 'draft' });
        expect(await h.plugin.store.findBySourceUrl('https://example.org/path/a')).toBeUndefined();
    });

    it('stores every field at its longest, in every dialect', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const body = {
            kind: 'link',
            title: 'T'.repeat(500),
            excerpt: 'e'.repeat(5000),
            sourceUrl: `https://example.org/${'s'.repeat(680)}`,
            coverUrl: `https://example.org/${'c'.repeat(680)}`,
            canonicalUrl: `https://example.org/${'k'.repeat(680)}`,
            ogImageUrl: `https://example.org/${'o'.repeat(680)}`,
            metaTitle: 'm'.repeat(300),
            metaDescription: 'd'.repeat(1000),
            language: 'zh-Hant-TW-x-' + 'a'.repeat(8),
            authors: ['a'.repeat(200)],
            tags: ['t'.repeat(64)],
            terms: { ['x'.repeat(64)]: ['v'.repeat(200)] },
            slug: 's'.repeat(200),
        };
        const created = await request(h.cli.app).post(`${ADMIN}/articles`).send(body);
        expect(created.status).toBe(201);
        const back = (await request(h.cli.app).get(`${ADMIN}/articles/${created.body.id}`)).body;
        for (const key of ['title', 'excerpt', 'sourceUrl', 'coverUrl', 'canonicalUrl', 'ogImageUrl', 'metaTitle', 'metaDescription', 'slug', 'language'] as const) expect([key, back[key]]).toEqual([key, (body as any)[key]]);
        expect([back.authors, back.tags, back.terms]).toEqual([body.authors, body.tags, body.terms]);
        // the signed-in name is cut to the column
        const actor = await h.plugin.service.createArticle({ kind: 'article', title: 'Actor' }, { name: 'n'.repeat(400), signedIn: true, can: () => true });
        expect(actor.createdBy).toHaveLength(200);
        const source = await request(h.cli.app).post(`${ADMIN}/sources`).send({ id: 'i'.repeat(64), name: 'n'.repeat(200), feedUrl: `https://f.example/${'f'.repeat(1980)}`, language: 'en' });
        expect(source.status).toBe(201);
        expect((await request(h.cli.app).get(`${ADMIN}/sources/${'i'.repeat(64)}`)).body.feedUrl).toHaveLength(1998);
    });
});
