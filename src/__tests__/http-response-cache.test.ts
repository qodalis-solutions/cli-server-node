/** The response cache (contract 12.1): hits and misses, the never rules, what is stored, the key, invalidation. */
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { cliEtag, cliResponseCache, cliResponseCacheKey, cliResponseNotStoredReason } from '@qodalis/cli-server-abstractions';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';
import { CliEventBus } from '../services/cli-event-bus';

function rig(options: { vary?: string[]; maxEntryBytes?: number; afterGuard?: boolean } = {}) {
    const cache = new CliCache({ store: new MemoryCacheStore() });
    const calls = { n: 0 };
    const app = express();
    const mw = cliResponseCache({ cache, ttl: 60, tags: (req) => ['things', `thing:${req.url.split('?')[0].slice(1)}`], ...options });
    app.use((req, _res, next) => {
        if (req.headers['x-principal']) (req as unknown as { qcliServerAuth: unknown }).qcliServerAuth = { userId: 'u' };
        next();
    });
    app.use('/api', mw as never);
    app.all('/api/thing', (_req, res) => {
        calls.n++;
        res.setHeader('Cache-Control', 'public, max-age=30');
        res.setHeader('Vary', 'Accept-Language');
        res.json({ n: calls.n });
    });
    app.get('/api/other', (_req, res) => void (calls.n++, res.json({ other: true })));
    app.get('/api/missing', (_req, res) => void (calls.n++, res.status(404).json({ error: 'nope' })));
    app.get('/api/cookie', (_req, res) => void (calls.n++, res.cookie('s', '1').json({ ok: 1 })));
    app.get('/api/private', (_req, res) => void (calls.n++, res.setHeader('Cache-Control', 'private, max-age=10'), res.json({ ok: 1 })));
    app.get('/api/nostore', (_req, res) => void (calls.n++, res.setHeader('Cache-Control', 'no-store'), res.json({ ok: 1 })));
    app.get('/api/nocache', (_req, res) => void (calls.n++, res.setHeader('Cache-Control', 'public, no-cache'), res.json({ ok: 1 })));
    app.get('/api/big', (_req, res) => void (calls.n++, res.type('text/plain').send('x'.repeat(5000))));
    app.get('/api/binary', (_req, res) => void (calls.n++, res.type('application/octet-stream').send(Buffer.from([0xff, 0xfe, 0x00, 0x80]))));
    return { app, cache, calls };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('the key and what is stored (vectors)', () => {
    it('key: GET, path, the query sorted by name then value, the lower-case values of the vary headers', () => {
        expect(cliResponseCacheKey({ path: '/a/b', query: 'z=1&a=2&a=1' })).toBe('http:GET:/a/b?a=1&a=2&z=1|');
        expect(cliResponseCacheKey({ path: '/a', query: '', headers: { 'accept-language': 'RO-ro' } })).toBe('http:GET:/a?|ro-ro');
        expect(cliResponseCacheKey({ path: '/a', headers: { 'accept-language': 'en', 'x-tenant': 'ACME' }, vary: ['accept-language', 'x-tenant', 'accept-encoding'] })).toBe('http:GET:/a?|en|acme');
    });

    it('stored only with status 200, no Set-Cookie, no private / no-store / no-cache and a body within the limit', () => {
        const ok = { status: 200, headers: {}, bytes: 10 };
        expect(cliResponseNotStoredReason(ok)).toBeUndefined();
        expect(cliResponseNotStoredReason({ ...ok, headers: { 'cache-control': 'public, max-age=60' } })).toBeUndefined();
        expect(cliResponseNotStoredReason({ ...ok, status: 404 })).toBe('status');
        expect(cliResponseNotStoredReason({ ...ok, status: 304 })).toBe('status');
        expect(cliResponseNotStoredReason({ ...ok, headers: { 'set-cookie': 'a=b' } })).toBe('set-cookie');
        for (const value of ['private', 'no-store', 'public, no-cache', 'max-age=0, PRIVATE', 'no-cache="set-cookie"']) expect(cliResponseNotStoredReason({ ...ok, headers: { 'cache-control': value } }), value).toBe('cache-control');
        expect(cliResponseNotStoredReason({ ...ok, bytes: 2000 }, 1000)).toBe('size');
    });
});

describe('the middleware', () => {
    it('a miss answers X-Cache: MISS and stores; a hit answers the stored status, type, body, ETag, Cache-Control, Vary, Age and X-Cache: HIT; HEAD is answered from the entry', async () => {
        const { app, calls } = rig();
        const first = await request(app).get('/api/thing');
        expect(first.headers['x-cache']).toBe('MISS');
        expect(first.body).toEqual({ n: 1 });
        await settle();
        const hit = await request(app).get('/api/thing');
        expect(hit.status).toBe(200);
        expect(hit.body).toEqual({ n: 1 });
        expect(hit.headers).toMatchObject({ 'x-cache': 'HIT', etag: cliEtag('{"n":1}'), 'cache-control': 'public, max-age=30', vary: 'Accept-Language' });
        expect(hit.headers['content-type']).toMatch(/application\/json/);
        expect(Number(hit.headers.age)).toBeGreaterThanOrEqual(0);
        expect(first.headers.etag).toBe(hit.headers.etag);
        expect(calls.n).toBe(1);
        const head = await request(app).head('/api/thing');
        expect(head.headers['x-cache']).toBe('HIT');
        expect(head.text ?? '').toBe('');
        expect(calls.n).toBe(1);
        const conditional = await request(app).get('/api/thing').set('If-None-Match', hit.headers.etag);
        expect(conditional.status).toBe(304);
        expect(conditional.headers['x-cache']).toBe('HIT');
        expect(calls.n).toBe(1);
    });

    it('binary and large-enough bodies survive the round trip; a body over the limit is not stored', async () => {
        const { app, calls } = rig({ maxEntryBytes: 1000 });
        const a = await request(app).get('/api/binary').buffer(true).parse((res, cb) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        await settle();
        const b = await request(app).get('/api/binary').buffer(true).parse((res, cb) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        expect(b.headers['x-cache']).toBe('HIT');
        expect(Buffer.from(b.body).equals(Buffer.from(a.body))).toBe(true);
        expect([...Buffer.from(b.body)]).toEqual([0xff, 0xfe, 0x00, 0x80]);
        await request(app).get('/api/big');
        await settle();
        expect((await request(app).get('/api/big')).headers['x-cache']).toBe('MISS');
        expect(calls.n).toBe(3);
    });

    it.each([
        ['Authorization', { Authorization: 'Bearer t' }],
        ['Cookie', { Cookie: 'sid=1' }],
        ['X-Api-Key', { 'X-Api-Key': 'k' }],
        ['a resolved principal', { 'X-Principal': '1' }],
    ])('never stores or serves a request with %s: it passes through untouched, with no X-Cache header', async (_name, headers) => {
        const { app, calls } = rig();
        // a plain request fills the entry; the credentialed ones never read it
        await request(app).get('/api/thing');
        await settle();
        const before = calls.n;
        const first = await request(app).get('/api/thing').set(headers);
        const second = await request(app).get('/api/thing').set(headers);
        expect(first.headers['x-cache']).toBeUndefined();
        expect(second.headers['x-cache']).toBeUndefined();
        expect(calls.n).toBe(before + 2);
        expect(second.body.n).toBe(before + 2);
        // and what they got was not stored for the others
        await settle();
        expect((await request(app).get('/api/thing')).body).toEqual({ n: 1 });
    });

    it('a credentialed request on an empty cache stores nothing for anonymous callers', async () => {
        const { app, cache } = rig();
        await request(app).get('/api/thing').set('Authorization', 'Bearer t');
        await settle();
        expect((await cache.statistics()).entries).toBe(0);
    });

    it('other methods pass through untouched', async () => {
        const { app, calls } = rig();
        const a = await request(app).post('/api/thing');
        const b = await request(app).post('/api/thing');
        expect(a.headers['x-cache']).toBeUndefined();
        expect(b.body.n).toBe(2);
        expect(calls.n).toBe(2);
    });

    it.each(['/api/missing', '/api/cookie', '/api/private', '/api/nostore', '/api/nocache'])('%s is not stored', async (path) => {
        const { app, calls } = rig();
        const a = await request(app).get(path);
        await settle();
        const b = await request(app).get(path);
        expect(a.headers['x-cache']).toBe('MISS');
        expect(b.headers['x-cache']).toBe('MISS');
        expect(calls.n).toBe(2);
    });

    it('the key: query order does not matter, a different query or Accept-Language is another entry', async () => {
        const { app, calls } = rig();
        await request(app).get('/api/thing?b=2&a=1');
        await settle();
        expect((await request(app).get('/api/thing?a=1&b=2')).headers['x-cache']).toBe('HIT');
        expect((await request(app).get('/api/thing?a=1')).headers['x-cache']).toBe('MISS');
        await settle();
        await request(app).get('/api/thing').set('Accept-Language', 'ro');
        await settle();
        expect((await request(app).get('/api/thing').set('Accept-Language', 'RO')).headers['x-cache']).toBe('HIT');
        expect((await request(app).get('/api/thing').set('Accept-Language', 'de')).headers['x-cache']).toBe('MISS');
        // Accept-Encoding never separates entries
        await settle();
        expect((await request(app).get('/api/thing?a=1').set('Accept-Encoding', 'gzip')).headers['x-cache']).toBe('HIT');
        expect(calls.n).toBe(4);
    });

    it('entries are tagged and drop by tag, by the `http` tag, and through an event with invalidateOn', async () => {
        const { app, cache, calls } = rig();
        const bus = new CliEventBus();
        cache.attachBus(bus);
        cache.invalidateOn('thing:*', () => ['thing:thing']);
        await request(app).get('/api/thing');
        await request(app).get('/api/other');
        await settle();
        expect((await request(app).get('/api/thing')).headers['x-cache']).toBe('HIT');
        await bus.publish('thing:changed', {});
        await bus.idle();
        await settle();
        expect((await request(app).get('/api/thing')).headers['x-cache']).toBe('MISS');
        expect((await request(app).get('/api/other')).headers['x-cache']).toBe('HIT');
        await settle();
        expect(await cache.deleteByTag('http')).toBeGreaterThanOrEqual(2);
        expect((await request(app).get('/api/other')).headers['x-cache']).toBe('MISS');
        expect(calls.n).toBeGreaterThan(3);
    });

    it('afterGuard: Authorization, X-Api-Key and a principal no longer keep a route out (the guard counted it), Cookie still does', async () => {
        const { app, calls } = rig({ afterGuard: true });
        await request(app).get('/api/thing').set('Authorization', 'Bearer t');
        await settle();
        const hit = await request(app).get('/api/thing').set('X-Api-Key', 'other');
        expect(hit.headers['x-cache']).toBe('HIT');
        const cookie = await request(app).get('/api/thing').set('Cookie', 'sid=1');
        expect(cookie.headers['x-cache']).toBeUndefined();
        expect(calls.n).toBe(2);
    });
});
