/** The content plugin's public endpoints go through the response cache: hits, 304, never with credentials, invalidated by a change or by the event of another copy. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { ADMIN, PUBLIC, startContent, type Harness } from './content/content-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('content public API and the response cache', () => {
    async function start() {
        const h = await startContent('memory', { configure: (b) => b.cacheSeconds(90) });
        harnesses.push(h);
        const admin = (method: 'post' | 'put' | 'delete', path: string, body?: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
        const pub = (path: string) => request(h.cli.app).get(`${PUBLIC}${path}`);
        await admin('post', '/articles', { kind: 'article', status: 'published', title: 'First post', body: 'one' });
        return { h, admin, pub };
    }

    it('a second read is a hit with the same ETag, 304 to a matching If-None-Match, never for a request with credentials', async () => {
        const { pub } = await start();
        const first = await pub('/articles');
        expect(first.headers['x-cache']).toBe('MISS');
        await settle();
        const hit = await pub('/articles');
        expect(hit.headers['x-cache']).toBe('HIT');
        expect(hit.headers.etag).toBe(first.headers.etag);
        expect(hit.headers['cache-control']).toBe('public, max-age=90');
        expect(hit.body).toEqual(first.body);
        expect((await pub('/articles').set('If-None-Match', hit.headers.etag)).status).toBe(304);
        for (const headers of [{ Authorization: 'Bearer x' }, { Cookie: 'a=b' }, { 'X-Api-Key': 'k' }]) {
            const bypass = await pub('/articles').set(headers);
            expect(bypass.headers['x-cache']).toBeUndefined();
        }
    });

    it('the feeds and the sitemap hold the request\'s own address unless the server has a public URL: without one they are sent no-store, with one they are cached (contract 22)', async () => {
        const without = await start();
        for (const path of ['/feed.xml', '/atom.xml', '/sitemap.xml']) {
            await without.pub(path);
            await settle();
            const again = await without.pub(path);
            expect(again.headers['cache-control']).toBe('no-store');
            expect(again.headers['x-cache']).not.toBe('HIT');
        }
        const h = await startContent('memory', { configure: (b) => b.cacheSeconds(90).publicBaseUrl('https://example.com/blog').publicApiBaseUrl('https://api.example.com') });
        harnesses.push(h);
        await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', status: 'published', title: 'First post', body: 'one' });
        for (const path of ['/feed.xml', '/atom.xml', '/sitemap.xml']) {
            await request(h.cli.app).get(`${PUBLIC}${path}`);
            await settle();
            expect((await request(h.cli.app).get(`${PUBLIC}${path}`)).headers['x-cache']).toBe('HIT');
        }
    });

    it('a change drops the cached answers at once: a published article is in the next list and the one article page follows its edits', async () => {
        const { admin, pub } = await start();
        await pub('/articles');
        await pub('/articles/first-post');
        await settle();
        expect((await pub('/articles/first-post')).headers['x-cache']).toBe('HIT');
        await admin('post', '/articles', { kind: 'article', status: 'published', title: 'Second post', body: 'two' });
        const list = await pub('/articles');
        expect(list.headers['x-cache']).toBe('MISS');
        expect(list.body.items.map((i: { title: string }) => i.title).sort()).toEqual(['First post', 'Second post']);
        expect((await pub('/articles/first-post')).headers['x-cache']).toBe('MISS');
    });

    it('the event content:changed of another copy drops the answers of this one', async () => {
        const { h, pub } = await start();
        await h.cli.startEvents();
        await pub('/articles');
        await settle();
        expect((await pub('/articles')).headers['x-cache']).toBe('HIT');
        await h.cli.eventBus.publish('content:changed', { kind: 'article', action: 'update' });
        await h.cli.eventBus.idle();
        await settle();
        expect((await pub('/articles')).headers['x-cache']).toBe('MISS');
    });
});
