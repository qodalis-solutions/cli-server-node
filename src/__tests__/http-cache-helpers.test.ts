/** qdEtag, qdWeakEtag, QdCacheControl, qdNotModified, qdSendCached; the headers of the Console's static files and of the endpoints that use them. */
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { qdEtag, qdNotModified, qdSendCached, qdWeakEtag, QdCacheControl } from '@qodalis/server-abstractions';

describe('validators', () => {
    it('qdEtag is the quoted base64url of the first 16 bytes of the SHA-256; qdWeakEtag wraps a version', () => {
        // sha256("hello") = 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
        expect(qdEtag('hello')).toBe('"LPJNul-wow4m6Dsqxbning"');
        expect(qdEtag(Buffer.from('hello'))).toBe(qdEtag('hello'));
        expect(qdWeakEtag('1a-2b')).toBe('W/"1a-2b"');
        expect(QdCacheControl.publicShort).toBe('public, max-age=60, stale-while-revalidate=300');
        expect(QdCacheControl.revalidate).toBe('private, max-age=0, must-revalidate');
        expect(QdCacheControl.noStore).toBe('private, no-store');
        expect(QdCacheControl.immutable).toBe('public, max-age=31536000, immutable');
    });

    it('qdNotModified: If-None-Match with weak comparison, a list and *; If-Modified-Since only without it, in whole seconds', () => {
        const etag = '"abc"';
        expect(qdNotModified({ 'if-none-match': '"abc"' }, { etag })).toBe(true);
        expect(qdNotModified({ 'if-none-match': 'W/"abc"' }, { etag })).toBe(true);
        expect(qdNotModified({ 'if-none-match': '"x", W/"abc", "y"' }, { etag })).toBe(true);
        expect(qdNotModified({ 'if-none-match': '*' }, { etag })).toBe(true);
        expect(qdNotModified({ 'if-none-match': '"other"' }, { etag })).toBe(false);
        expect(qdNotModified({ 'if-none-match': '"abc"' }, {})).toBe(false);
        const modified = new Date('2026-12-25T10:00:00.900Z');
        expect(qdNotModified({ 'if-modified-since': 'Fri, 25 Dec 2026 10:00:00 GMT' }, { lastModified: modified })).toBe(true);
        expect(qdNotModified({ 'if-modified-since': 'Fri, 25 Dec 2026 09:59:59 GMT' }, { lastModified: modified })).toBe(false);
        // If-None-Match decides alone when present
        expect(qdNotModified({ 'if-none-match': '"other"', 'if-modified-since': 'Fri, 25 Dec 2026 10:00:00 GMT' }, { etag, lastModified: modified })).toBe(false);
        expect(qdNotModified({}, { etag })).toBe(false);
    });
});

describe('qdSendCached', () => {
    const app = express();
    let sends = 0;
    app.all('/x', (req, res) => void qdSendCached(req, res, { etag: qdEtag('body'), lastModified: new Date('2026-12-25T10:00:00Z'), cacheControl: QdCacheControl.publicShort, vary: 'Accept-Language' }, () => (sends++, res.send('body'))));

    it('sets the headers, sends the body, answers 304 without a body to a matching GET or HEAD, and never to other methods', async () => {
        const first = await request(app).get('/x');
        expect(first.status).toBe(200);
        expect(first.headers).toMatchObject({ etag: qdEtag('body'), 'cache-control': QdCacheControl.publicShort, vary: 'Accept-Language', 'last-modified': 'Fri, 25 Dec 2026 10:00:00 GMT' });
        const again = await request(app).get('/x').set('If-None-Match', first.headers.etag);
        expect(again.status).toBe(304);
        expect(again.text).toBe('');
        expect((await request(app).head('/x').set('If-None-Match', first.headers.etag)).status).toBe(304);
        expect((await request(app).get('/x').set('If-Modified-Since', 'Fri, 25 Dec 2026 10:00:00 GMT')).status).toBe(304);
        const before = sends;
        expect((await request(app).post('/x').set('If-None-Match', first.headers.etag)).status).toBe(200);
        expect(sends).toBe(before + 1);
    });
});
