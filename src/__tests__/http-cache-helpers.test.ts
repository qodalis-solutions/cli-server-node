/** cliEtag, cliWeakEtag, CliCacheControl, cliNotModified, cliSendCached; the headers of the Console's static files and of the endpoints that use them. */
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { cliEtag, cliNotModified, cliSendCached, cliWeakEtag, CliCacheControl } from '@qodalis/cli-server-abstractions';

describe('validators', () => {
    it('cliEtag is the quoted base64url of the first 16 bytes of the SHA-256; cliWeakEtag wraps a version', () => {
        // sha256("hello") = 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
        expect(cliEtag('hello')).toBe('"LPJNul-wow4m6Dsqxbning"');
        expect(cliEtag(Buffer.from('hello'))).toBe(cliEtag('hello'));
        expect(cliWeakEtag('1a-2b')).toBe('W/"1a-2b"');
        expect(CliCacheControl.publicShort).toBe('public, max-age=60, stale-while-revalidate=300');
        expect(CliCacheControl.revalidate).toBe('private, max-age=0, must-revalidate');
        expect(CliCacheControl.noStore).toBe('private, no-store');
        expect(CliCacheControl.immutable).toBe('public, max-age=31536000, immutable');
    });

    it('cliNotModified: If-None-Match with weak comparison, a list and *; If-Modified-Since only without it, in whole seconds', () => {
        const etag = '"abc"';
        expect(cliNotModified({ 'if-none-match': '"abc"' }, { etag })).toBe(true);
        expect(cliNotModified({ 'if-none-match': 'W/"abc"' }, { etag })).toBe(true);
        expect(cliNotModified({ 'if-none-match': '"x", W/"abc", "y"' }, { etag })).toBe(true);
        expect(cliNotModified({ 'if-none-match': '*' }, { etag })).toBe(true);
        expect(cliNotModified({ 'if-none-match': '"other"' }, { etag })).toBe(false);
        expect(cliNotModified({ 'if-none-match': '"abc"' }, {})).toBe(false);
        const modified = new Date('2026-12-25T10:00:00.900Z');
        expect(cliNotModified({ 'if-modified-since': 'Fri, 25 Dec 2026 10:00:00 GMT' }, { lastModified: modified })).toBe(true);
        expect(cliNotModified({ 'if-modified-since': 'Fri, 25 Dec 2026 09:59:59 GMT' }, { lastModified: modified })).toBe(false);
        // If-None-Match decides alone when present
        expect(cliNotModified({ 'if-none-match': '"other"', 'if-modified-since': 'Fri, 25 Dec 2026 10:00:00 GMT' }, { etag, lastModified: modified })).toBe(false);
        expect(cliNotModified({}, { etag })).toBe(false);
    });
});

describe('cliSendCached', () => {
    const app = express();
    let sends = 0;
    app.all('/x', (req, res) => void cliSendCached(req, res, { etag: cliEtag('body'), lastModified: new Date('2026-12-25T10:00:00Z'), cacheControl: CliCacheControl.publicShort, vary: 'Accept-Language' }, () => (sends++, res.send('body'))));

    it('sets the headers, sends the body, answers 304 without a body to a matching GET or HEAD, and never to other methods', async () => {
        const first = await request(app).get('/x');
        expect(first.status).toBe(200);
        expect(first.headers).toMatchObject({ etag: cliEtag('body'), 'cache-control': CliCacheControl.publicShort, vary: 'Accept-Language', 'last-modified': 'Fri, 25 Dec 2026 10:00:00 GMT' });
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
