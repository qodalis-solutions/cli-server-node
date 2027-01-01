/**
 * Compression of the Console's static files: the admin plugin's Console (pages, assets, SPA fallback), a module's `extension.js` and the
 * shared helper (negotiation, `Vary`, ETag per encoding, Range, the cache and its bound).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import http from 'http';
import { brotliDecompressSync, gunzipSync } from 'zlib';
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { consoleModulePage, qdCompressedEtag, qdNegotiateEncoding, QdStaticCompressionCache } from '@qodalis/server-abstractions';
import { createQdServer } from '../create-qd-server';
import { QdAdminBuilder } from '../../plugins/admin';

const disposables: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
});

const BIG_JS = `export const x = ${JSON.stringify('qodalis console '.repeat(400))};\n`.repeat(20);
const SMALL_JS = 'export default 1;';

function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'qd-static-'));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function consoleBuild(): string {
    const dir = makeDir();
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), `<html><body>${'<p>console</p>'.repeat(200)}</body></html>`);
    writeFileSync(join(dir, 'assets', 'app-abc123.js'), BIG_JS);
    writeFileSync(join(dir, 'assets', 'tiny.js'), SMALL_JS);
    writeFileSync(join(dir, 'assets', 'logo.png'), Buffer.alloc(4000, 7));
    return dir;
}

interface RawResponse {
    status: number;
    headers: Record<string, string>;
    body: Buffer;
}

/** The request of a supertest `Test` sent again with `http`, so the body arrives as the server sent it (superagent decodes br and gzip). */
function raw(test: request.Test): Promise<RawResponse> & { expect(status: number): Promise<RawResponse> } {
    const t = test as unknown as { method: string; url: string; header: Record<string, string> };
    const promise = new Promise<RawResponse>((resolve, reject) => {
        const req = http.request(t.url, { method: t.method, headers: t.header }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers as Record<string, string>, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end();
    });
    return Object.assign(promise, {
        expect: (status: number) =>
            promise.then((r) => {
                expect(r.status).toBe(status);
                return r;
            }),
    });
}

const decode = (encoding: string | undefined, body: Buffer): string =>
    (encoding === 'br' ? brotliDecompressSync(body) : encoding === 'gzip' ? gunzipSync(body) : body).toString('utf8');

async function admin(consoleDir: string) {
    const cli = createQdServer();
    const admin = new QdAdminBuilder().setCredentials('admin', 'adminpass').setJwtSecret('static-compression').setConsoleDir(consoleDir).build({
        registry: cli.registry,
        eventSocketManager: cli.eventSocketManager,
        builder: cli.builder,
        broadcastFn: () => {},
    });
    cli.mountPlugin(admin);
    disposables.push(() => {
        admin.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    return cli.app;
}

describe('qdNegotiateEncoding', () => {
    it('prefers br, then gzip, honours q=0 and identity', () => {
        expect(qdNegotiateEncoding('gzip, deflate, br')).toBe('br');
        expect(qdNegotiateEncoding('gzip, deflate')).toBe('gzip');
        expect(qdNegotiateEncoding('br;q=0, gzip')).toBe('gzip');
        expect(qdNegotiateEncoding('br;q=0, gzip;q=0')).toBeUndefined();
        expect(qdNegotiateEncoding('identity')).toBeUndefined();
        expect(qdNegotiateEncoding('deflate')).toBeUndefined();
        expect(qdNegotiateEncoding('*')).toBe('br');
        expect(qdNegotiateEncoding('*;q=0')).toBeUndefined();
        expect(qdNegotiateEncoding('gzip;q=0.5, br;q=0.1')).toBe('br');
        expect(qdNegotiateEncoding(undefined)).toBeUndefined();
        expect(qdCompressedEtag('W/"a-b"', 'br')).toBe('W/"a-b-br"');
        expect(qdCompressedEtag('"abc"', 'gzip')).toBe('"abc-gz"');
    });
});

describe('the Console served by the admin plugin', () => {
    it('sends a script as br, gzip or identity by Accept-Encoding, with Vary and its cache headers', async () => {
        const app = await admin(consoleBuild());
        const url = '/qd/admin/assets/app-abc123.js';

        const plain = await raw(request(app).get(url).set('Accept-Encoding', 'identity')).expect(200);
        expect(plain.body.toString()).toBe(BIG_JS);
        expect(plain.headers['content-encoding']).toBeUndefined();
        expect(plain.headers.vary).toMatch(/Accept-Encoding/i);
        expect(plain.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(plain.headers['content-security-policy']).toContain("frame-ancestors 'self'");

        const br = await raw(request(app).get(url).set('Accept-Encoding', 'gzip, br')).expect(200);
        expect(br.headers['content-encoding']).toBe('br');
        expect(br.headers.vary).toMatch(/Accept-Encoding/i);
        expect(br.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(br.headers['content-security-policy']).toContain("frame-ancestors 'self'");
        expect(br.headers['content-type']).toMatch(/javascript/);
        expect(Number(br.headers['content-length'])).toBe(br.body.length);
        expect(br.body.length).toBeLessThan(BIG_JS.length / 5);
        expect(decode('br', br.body)).toBe(BIG_JS);

        const gz = await raw(request(app).get(url).set('Accept-Encoding', 'gzip, deflate')).expect(200);
        expect(gz.headers['content-encoding']).toBe('gzip');
        expect(decode('gzip', gz.body)).toBe(BIG_JS);

        const noBr = await raw(request(app).get(url).set('Accept-Encoding', 'br;q=0, gzip')).expect(200);
        expect(noBr.headers['content-encoding']).toBe('gzip');
        const none = await raw(request(app).get(url).set('Accept-Encoding', 'br;q=0, gzip;q=0')).expect(200);
        expect(none.headers['content-encoding']).toBeUndefined();
        expect(none.body.toString()).toBe(BIG_JS);

        // one tag per representation
        expect(new Set([plain.headers.etag, br.headers.etag, gz.headers.etag]).size).toBe(3);
        expect(br.headers.etag).toBe(qdCompressedEtag(plain.headers.etag, 'br'));
        expect(gz.headers.etag).toBe(qdCompressedEtag(plain.headers.etag, 'gzip'));
    });

    it('answers 304 to the ETag of the representation asked for', async () => {
        const app = await admin(consoleBuild());
        const url = '/qd/admin/assets/app-abc123.js';
        const br = await raw(request(app).get(url).set('Accept-Encoding', 'br')).expect(200);
        const again = await request(app).get(url).set('Accept-Encoding', 'br').set('If-None-Match', br.headers.etag).expect(304);
        expect(again.headers.vary).toMatch(/Accept-Encoding/i);
        // the tag of another encoding does not match
        const gz = await raw(request(app).get(url).set('Accept-Encoding', 'gzip')).expect(200);
        await raw(request(app).get(url).set('Accept-Encoding', 'br').set('If-None-Match', gz.headers.etag)).expect(200);
        // identity: the plain tag still works
        const plain = await request(app).get(url).set('Accept-Encoding', 'identity').expect(200);
        await request(app).get(url).set('Accept-Encoding', 'identity').set('If-None-Match', plain.headers.etag).expect(304);
    });

    it('HEAD has the same headers and no body; Range is served as before, uncompressed', async () => {
        const app = await admin(consoleBuild());
        const url = '/qd/admin/assets/app-abc123.js';
        const get = await raw(request(app).get(url).set('Accept-Encoding', 'br')).expect(200);
        const head = await request(app).head(url).set('Accept-Encoding', 'br').expect(200);
        expect(head.headers['content-encoding']).toBe('br');
        expect(head.headers['content-length']).toBe(get.headers['content-length']);
        expect(head.headers.etag).toBe(get.headers.etag);
        expect(head.text ?? '').toBe('');

        const range = await raw(request(app).get(url).set('Accept-Encoding', 'br').set('Range', 'bytes=0-9')).expect(206);
        expect(range.headers['content-encoding']).toBeUndefined();
        expect(range.headers.vary).toMatch(/Accept-Encoding/i);
        expect(range.body.toString()).toBe(BIG_JS.slice(0, 10));
    });

    it('leaves small and non-compressible files as they are', async () => {
        const app = await admin(consoleBuild());
        const tiny = await raw(request(app).get('/qd/admin/assets/tiny.js').set('Accept-Encoding', 'br')).expect(200);
        expect(tiny.headers['content-encoding']).toBeUndefined();
        expect(tiny.headers.vary ?? '').not.toMatch(/Accept-Encoding/i);
        expect(tiny.body.toString()).toBe(SMALL_JS);
        const png = await raw(request(app).get('/qd/admin/assets/logo.png').set('Accept-Encoding', 'br')).expect(200);
        expect(png.headers['content-encoding']).toBeUndefined();
        expect(png.headers.vary ?? '').not.toMatch(/Accept-Encoding/i);
        expect(png.body.length).toBe(4000);
    });

    it('compresses index.html (no-cache) on the file and on the SPA fallback; 404s and traversal are unchanged', async () => {
        const dir = consoleBuild();
        const app = await admin(dir);
        const html = readHtml(dir);
        for (const url of ['/qd/admin/', '/qd/admin/index.html', '/qd/admin/some/spa/route']) {
            const res = await raw(request(app).get(url).set('Accept-Encoding', 'br')).expect(200);
            expect(res.headers['content-encoding']).toBe('br');
            expect(res.headers['cache-control']).toBe('no-cache');
            expect(res.headers.vary).toMatch(/Accept-Encoding/i);
            expect(res.headers['content-security-policy']).toContain("frame-ancestors 'self'");
            expect(decode('br', res.body)).toBe(html);
        }
        const plain = await raw(request(app).get('/qd/admin/some/spa/route').set('Accept-Encoding', 'identity')).expect(200);
        expect(plain.body.toString()).toBe(html);
        expect(plain.headers['cache-control']).toBe('no-cache');
        await request(app).post('/qd/admin/assets/app-abc123.js').expect(404);
        const traversal = await raw(request(app).get('/qd/admin/..%2f..%2fpackage.json').set('Accept-Encoding', 'br'));
        // nothing outside the build is read: the SPA page answers
        expect(decode(traversal.headers['content-encoding'], traversal.body)).toBe(html);
    });
});

function readHtml(dir: string): string {
    return require('fs').readFileSync(join(dir, 'index.html'), 'utf8');
}

describe('a Console module', () => {
    function moduleApp(dir: string) {
        const page = consoleModulePage(dir, { id: 'demo', title: 'Demo' });
        const app = express();
        app.use(page.prefix, page.handler);
        app.use((_req, res) => void res.status(404).send('fallthrough'));
        return { app, page };
    }

    function moduleBuild(): string {
        const dir = makeDir();
        writeFileSync(join(dir, 'extension.js'), BIG_JS);
        writeFileSync(join(dir, 'extension.css'), '.a{color:red}'.repeat(300));
        writeFileSync(join(dir, 'small.js'), SMALL_JS);
        return dir;
    }

    it('sends extension.js compressed with the same headers as before, and the decompressed body equals the file', async () => {
        const { app, page } = moduleApp(moduleBuild());
        const hash = /v=([0-9a-f]+)/.exec(page.extension.entry)![1];
        const url = `/qd/modules/demo/extension.js?v=${hash}`;
        const br = await raw(request(app).get(url).set('Accept-Encoding', 'br')).expect(200);
        expect(br.headers['content-encoding']).toBe('br');
        expect(br.headers.vary).toMatch(/Accept-Encoding/i);
        expect(br.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(br.headers['x-content-type-options']).toBe('nosniff');
        expect(br.headers['content-type']).toBe('text/javascript; charset=utf-8');
        expect(Number(br.headers['content-length'])).toBe(br.body.length);
        expect(decode('br', br.body)).toBe(BIG_JS);

        const gz = await raw(request(app).get(url).set('Accept-Encoding', 'gzip')).expect(200);
        expect(decode('gzip', gz.body)).toBe(BIG_JS);
        const plain = await raw(request(app).get(url).set('Accept-Encoding', 'identity')).expect(200);
        expect(plain.headers['content-encoding']).toBeUndefined();
        expect(plain.headers.vary).toMatch(/Accept-Encoding/i);
        expect(plain.headers['content-length']).toBe(String(BIG_JS.length === Buffer.byteLength(BIG_JS) ? BIG_JS.length : Buffer.byteLength(BIG_JS)));
        expect(new Set([plain.headers.etag, br.headers.etag, gz.headers.etag]).size).toBe(3);

        await request(app).get(url).set('Accept-Encoding', 'br').set('If-None-Match', br.headers.etag).expect(304);
        await request(app).get(url).set('Accept-Encoding', 'identity').set('If-None-Match', plain.headers.etag).expect(304);
        const head = await request(app).head(url).set('Accept-Encoding', 'br').expect(200);
        expect(head.headers['content-encoding']).toBe('br');
        expect(head.headers['content-length']).toBe(br.headers['content-length']);
        const range = await raw(request(app).get(url).set('Accept-Encoding', 'br').set('Range', 'bytes=0-4'));
        expect(range.headers['content-encoding']).toBeUndefined();
        expect(range.body.toString()).toBe(BIG_JS);
    });

    it('sends the stylesheet compressed and a small script as it is', async () => {
        const { app } = moduleApp(moduleBuild());
        const css = await raw(request(app).get('/qd/modules/demo/extension.css').set('Accept-Encoding', 'gzip')).expect(200);
        expect(css.headers['content-encoding']).toBe('gzip');
        expect(css.headers['content-type']).toMatch(/^text\/css/);
        expect(decode('gzip', css.body)).toBe('.a{color:red}'.repeat(300));
        const small = await raw(request(app).get('/qd/modules/demo/small.js').set('Accept-Encoding', 'br')).expect(200);
        expect(small.headers['content-encoding']).toBeUndefined();
        expect(small.headers.vary ?? '').not.toMatch(/Accept-Encoding/i);
        expect(small.body.toString()).toBe(SMALL_JS);
    });
});

describe('QdStaticCompressionCache', () => {
    const stat = (file: string) => require('fs').statSync(file) as { size: number; mtimeMs: number };

    it('compresses once under concurrent requests and reuses the bytes', async () => {
        const dir = makeDir();
        const file = join(dir, 'a.js');
        writeFileSync(file, BIG_JS);
        const cache = new QdStaticCompressionCache();
        const [a, b, c] = await Promise.all([cache.get(file, 'br', stat(file)), cache.get(file, 'br', stat(file)), cache.get(file, 'br', stat(file))]);
        expect(b).toBe(a);
        expect(c).toBe(a);
        expect(await cache.get(file, 'br', stat(file))).toBe(a);
        expect(cache.count).toBe(1);
        expect(cache.bytes).toBe(a!.length);
        // another encoding is another entry
        const gz = await cache.get(file, 'gzip', stat(file));
        expect(gz).not.toBe(a);
        expect(cache.count).toBe(2);
    });

    it('compresses again when the file changes (size or mtime)', async () => {
        const dir = makeDir();
        const file = join(dir, 'a.js');
        writeFileSync(file, BIG_JS);
        const cache = new QdStaticCompressionCache();
        const first = await cache.get(file, 'gzip', stat(file));
        const later = new Date(Date.now() + 5000);
        utimesSync(file, later, later);
        const second = await cache.get(file, 'gzip', stat(file));
        expect(second).not.toBe(first);
        expect(second!.equals(first!)).toBe(true);
        writeFileSync(file, BIG_JS + '// more\n');
        const third = await cache.get(file, 'gzip', stat(file));
        expect(gunzipSync(third!).toString()).toBe(BIG_JS + '// more\n');
        expect(cache.count).toBe(1);
        // a stat that no longer matches the file is answered uncompressed, and not kept
        expect(await cache.get(file, 'gzip', { size: 5, mtimeMs: 1 })).toBeUndefined();
    });

    it('keeps its bytes under the bound, least recently used out first', async () => {
        const dir = makeDir();
        const files = ['a', 'b', 'c'].map((n, i) => {
            const file = join(dir, `${n}.js`);
            // incompressible-ish content of a known size
            writeFileSync(file, Buffer.from(Array.from({ length: 4000 }, (_, k) => (k * (i + 7) * 2654435761) % 251)));
            return file;
        });
        const probe = new QdStaticCompressionCache();
        const size = (await probe.get(files[0], 'gzip', stat(files[0])))!.length;
        const cache = new QdStaticCompressionCache(size * 2 + 10);
        const a = await cache.get(files[0], 'gzip', stat(files[0]));
        await cache.get(files[1], 'gzip', stat(files[1]));
        await cache.get(files[0], 'gzip', stat(files[0])); // a is now the most recent
        await cache.get(files[2], 'gzip', stat(files[2])); // b goes
        expect(cache.bytes).toBeLessThanOrEqual(cache.maxBytes);
        expect(cache.count).toBe(2);
        expect(await cache.get(files[0], 'gzip', stat(files[0]))).toBe(a);
    });
});
