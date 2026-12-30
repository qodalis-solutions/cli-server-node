/** Every batch route (move, copy, POST rm, upload) answers { results: [...] }: one entry per input, in request order. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { appFor, makeHarness, Harness } from './fs-contract-harness';

type Item = { from: string; path?: string; error?: string; code?: string; deleted?: boolean; size?: number; etag?: string };

describe.each(['in-memory', 'os'] as const)('batch answers (%s storage)', (kind) => {
    let h: Harness;
    const app = () => appFor(h).app;
    beforeEach(async () => {
        h = await makeHarness(kind);
        await h.put('a.txt', 'a');
        await h.put('b.txt', 'b');
        await h.put('c.txt', 'c');
        await h.put('dest/.keep', '');
    });
    afterEach(() => h.cleanup());

    /** The invariants of an answer to `inputs`: the key, the length, the order, `from` echoing the input, and ok/failed items. */
    function check(body: { results: Item[] } & Record<string, unknown>, inputs: string[], failing: string[]): void {
        expect(Object.keys(body)).toEqual(['results']);
        expect(body.results).toHaveLength(inputs.length);
        body.results.forEach((r, i) => {
            expect(r.from, `item ${i}`).toBe(inputs[i]);
            if (failing.includes(inputs[i])) {
                expect(typeof r.error, `item ${i}`).toBe('string');
                expect(typeof r.code, `item ${i}`).toBe('string');
                expect(r.path, `item ${i}`).toBeUndefined();
            } else {
                expect(r.error, `item ${i}`).toBeUndefined();
                expect(r.code, `item ${i}`).toBeUndefined();
                expect(typeof r.path, `item ${i}`).toBe('string');
            }
        });
    }

    it('move: results in request order, a missing item fails alone (200), all failing takes the first error status', async () => {
        const from = [h.p('c.txt'), h.p('missing.txt'), h.p('a.txt')];
        const res = await request(app()).post('/fs/move').send({ from, to: h.p('dest') }).expect(200);
        check(res.body, from, [h.p('missing.txt')]);
        expect(res.body.results[1].code).toBe('not_found');
        expect(res.body.results.map((r: Item) => r.path)).toEqual([h.p('dest/c.txt'), undefined, h.p('dest/a.txt')]);
        const none = await request(app()).post('/fs/move').send({ from: [h.p('nope1'), h.p('nope2')], to: h.p('dest') }).expect(404);
        check(none.body, [h.p('nope1'), h.p('nope2')], [h.p('nope1'), h.p('nope2')]);
    });

    it('copy: the same shape; the same input twice is two results', async () => {
        const from = [h.p('a.txt'), h.p('a.txt'), h.p('nope')];
        const res = await request(app()).post('/fs/copy').send({ from, to: h.p('dest') }).expect(200);
        check(res.body, from, [h.p('nope')]);
        expect(res.body.results[0].path).toBe(h.p('dest/a.txt'));
        expect(res.body.results[1].path).toBe(h.p('dest/a (2).txt'));
    });

    it('POST /rm: per item { from, path, deleted: true } or the error', async () => {
        const paths = [h.p('b.txt'), h.p('missing'), h.p('c.txt')];
        const res = await request(app()).post('/fs/rm').send({ paths }).expect(200);
        check(res.body, paths, [h.p('missing')]);
        expect(res.body.results.filter((r: Item) => !r.error).every((r: Item) => r.deleted === true)).toBe(true);
        const none = await request(app()).post('/fs/rm').send({ paths: [h.p('x'), h.p('y')] }).expect(404);
        check(none.body, [h.p('x'), h.p('y')], [h.p('x'), h.p('y')]);
    });

    it('upload: one result per file in request order, from = relativePath or the file name, with size and etag; a clash fails alone', async () => {
        const res = await request(app())
            .post('/fs/upload')
            .field('path', h.p('dest'))
            .field('relativePath', 'x/one.txt')
            .field('relativePath', 'two.txt')
            .field('relativePath', 'three.txt')
            .attach('file', Buffer.from('1'), 'one.txt')
            .attach('file', Buffer.from('22'), 'two.txt')
            .attach('file', Buffer.from('333'), 'three.txt')
            .expect(200);
        check(res.body, ['x/one.txt', 'two.txt', 'three.txt'], []);
        expect(res.body.results.map((r: Item) => r.size)).toEqual([1, 2, 3]);
        expect(res.body.results.every((r: Item) => typeof r.etag === 'string' && r.etag.length > 0)).toBe(true);
        const again = await request(app()).post('/fs/upload').field('path', h.p('dest')).attach('file', Buffer.from('n'), 'new.txt').attach('file', Buffer.from('2'), 'two.txt').expect(200);
        check(again.body, ['new.txt', 'two.txt'], ['two.txt']);
        expect(again.body.results[1].code).toBe('exists');
        const allClash = await request(app()).post('/fs/upload').field('path', h.p('dest')).attach('file', Buffer.from('2'), 'two.txt').attach('file', Buffer.from('3'), 'three.txt').field('conflict', 'fail').expect(409);
        check(allClash.body, ['two.txt', 'three.txt'], ['two.txt', 'three.txt']);
    });

    it('a bad list is 400 invalid_request with { error, code } and no results, for every batch route', async () => {
        const requests: Array<[string, Record<string, unknown>]> = [
            ['move', { to: h.p('dest') }],
            ['move', { from: [], to: h.p('dest') }],
            ['move', { from: 'a.txt', to: h.p('dest') }],
            ['move', { from: [h.p('a.txt'), ''], to: h.p('dest') }],
            ['copy', { from: [1], to: h.p('dest') }],
            ['copy', { from: Array.from({ length: 1001 }, (_, i) => `/f${i}`), to: h.p('dest') }],
            ['rm', { paths: [] }],
            ['rm', {}],
            ['rm', { paths: 'a.txt' }],
        ];
        for (const [op, body] of requests) {
            const res = await request(app()).post(`/fs/${op}`).send(body);
            expect(res.status, `${op} ${JSON.stringify(body).slice(0, 40)}`).toBe(400);
            expect(res.body.code).toBe('invalid_request');
            expect(res.body.results).toBeUndefined();
        }
        const noFile = await request(app()).post('/fs/upload').field('path', h.p('dest'));
        expect([noFile.status, noFile.body.code, noFile.body.results]).toEqual([400, 'invalid_request', undefined]);
    });

    it('exactly 1000 items is accepted', async () => {
        const paths = Array.from({ length: 1000 }, (_, i) => h.p(`none${i}`));
        const res = await request(app()).post('/fs/rm').send({ paths }).expect(404);
        expect(res.body.results).toHaveLength(1000);
    });
});
