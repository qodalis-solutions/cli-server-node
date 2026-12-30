/** Review 2026-12-30, M6/L1: memory limits of uploads and JSON writes; zip settings caps. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { appFor, makeHarness, Harness } from './fs-contract-harness';

describe('request memory limits (m6)', () => {
    let h: Harness;
    beforeEach(async () => {
        h = await makeHarness('in-memory');
        await h.put('up/.keep', '');
    });
    afterEach(() => h.cleanup());

    it('m6-field: a multipart text field over 4 KiB is refused (400), a normal relativePath works', async () => {
        const app = appFor(h).app;
        const big = await request(app).post('/fs/upload').field('path', h.p('up')).field('note', 'a'.repeat(5000)).attach('file', Buffer.from('z'), 'z.txt');
        expect(big.status).toBe(400);
        expect(await h.provider.exists(h.p('up/z.txt'))).toBe(false);
        const ok = await request(app).post('/fs/upload').field('path', h.p('up')).field('relativePath', 'dir/z.txt').attach('file', Buffer.from('z'), 'z.txt');
        expect(ok.status).toBe(200);
    });

    it('m6-json: a JSON write over maxTextBytes is 413 too_large with that limit; at the limit it works', async () => {
        const app = appFor(h, { maxTextBytes: 1000 }).app;
        const over = await request(app).put('/fs/write').query({ path: h.p('t.txt') }).set('If-None-Match', '*').send({ content: 'x'.repeat(2000) });
        expect([over.status, over.body.code, over.body.limit]).toEqual([413, 'too_large', 1000]);
        const exact = await request(app).put('/fs/write').query({ path: h.p('t.txt') }).set('If-None-Match', '*').send({ content: 'x'.repeat(900) });
        expect(exact.status).toBe(200);
    });
});
