/** The shared HTTP action against a local server (loopback allowed only through the injected client), and its refusals. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { AddressInfo } from 'net';
import { CliActionError, GuardedFetchFn, guardedFetch, hostAllowed, runHttpAction } from '@qodalis/cli-server-abstractions';

const local: GuardedFetchFn = (url, options) => guardedFetch(url, { ...options, allowPrivate: true });
const deps = { fetch: local };

let server: http.Server;
let base: string;
let seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string } | undefined;

beforeAll(async () => {
    server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
            const path = req.url ?? '/';
            if (path === '/json') {
                res.writeHead(200, { 'Content-Type': 'application/json', 'X-Custom-Header': 'Yes' });
                res.end(JSON.stringify({ a: 1 }));
            } else if (path === '/text') {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('plain words');
            } else if (path === '/badjson') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{not json');
            } else if (path === '/redirect') {
                res.writeHead(302, { Location: '/json' });
                res.end();
            } else if (path === '/big') {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('x'.repeat(300 * 1024));
            } else if (path === '/exact') {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('y'.repeat(256 * 1024));
            } else if (path === '/missing') {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end('{"error":"nope"}');
            } else if (path === '/hang') {
                // never answers
            } else {
                res.writeHead(200);
                res.end('ok');
            }
        });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
});

const fails = async (p: Promise<unknown>): Promise<CliActionError> => {
    try {
        await p;
    } catch (err) {
        expect(err).toBeInstanceOf(CliActionError);
        return err as CliActionError;
    }
    throw new Error('expected an error');
};

describe('http action', () => {
    it('GET is the default method and an empty body is not sent', async () => {
        const res = await runHttpAction(deps, { url: `${base}/plain` });
        expect(res.status).toBe(200);
        expect(seen).toMatchObject({ method: 'GET', url: '/plain', body: '' });
    });

    it('a null body sends no body and no content type', async () => {
        await runHttpAction(deps, { method: 'POST', url: `${base}/x`, body: null });
        expect(seen).toMatchObject({ method: 'POST', body: '' });
        expect(seen!.headers['content-type']).toBeUndefined();
        await runHttpAction(deps, { method: 'POST', url: `${base}/x`, body: 0 });
        expect(seen!.body).toBe('0');
    });

    it('a string body is sent as is', async () => {
        await runHttpAction(deps, { method: 'post', url: `${base}/x`, body: 'a=1&b=2', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        expect(seen).toMatchObject({ method: 'POST', body: 'a=1&b=2' });
        expect(seen!.headers['content-type']).toBe('application/x-www-form-urlencoded');
    });

    it('an object body is sent as JSON with a content type', async () => {
        await runHttpAction(deps, { method: 'POST', url: `${base}/x`, body: { a: [1, 2] } });
        expect(seen!.body).toBe('{"a":[1,2]}');
        expect(seen!.headers['content-type']).toBe('application/json');
    });

    it('a header overrides the content type', async () => {
        await runHttpAction(deps, { method: 'POST', url: `${base}/x`, body: { a: 1 }, headers: { 'content-type': 'application/vnd.api+json' } });
        expect(seen!.headers['content-type']).toBe('application/vnd.api+json');
        expect(seen!.body).toBe('{"a":1}');
    });

    it('sends the idempotency key as Idempotency-Key', async () => {
        await runHttpAction(deps, { method: 'POST', url: `${base}/x`, idempotencyKey: 'run1:node:0' });
        expect(seen!.headers['idempotency-key']).toBe('run1:node:0');
    });

    it('parses a JSON answer and gives lower-case header names', async () => {
        const res = await runHttpAction(deps, { url: `${base}/json` });
        expect(res.body).toEqual({ a: 1 });
        expect(res.headers['x-custom-header']).toBe('Yes');
        expect(res.headers['content-type']).toBe('application/json');
        expect(Object.keys(res.headers).every((k) => k === k.toLowerCase())).toBe(true);
    });

    it('keeps a non-JSON answer as text, and a JSON answer that does not parse', async () => {
        expect((await runHttpAction(deps, { url: `${base}/text` })).body).toBe('plain words');
        expect((await runHttpAction(deps, { url: `${base}/badjson` })).body).toBe('{not json');
    });

    it('does not follow a redirect: the 3xx is the answer, as an http_status error carrying it', async () => {
        const err = await fails(runHttpAction(deps, { url: `${base}/redirect` }));
        expect(err.code).toBe('http_status');
        expect(err.message).toBe('HTTP 302');
        expect(err.output).toMatchObject({ status: 302, headers: { location: '/json' } });
        const ok = await runHttpAction(deps, { url: `${base}/redirect`, expectStatus: ['3xx'] });
        expect(ok.status).toBe(302);
    });

    it('expectStatus takes classes, numbers and strings', async () => {
        expect((await runHttpAction(deps, { url: `${base}/json`, expectStatus: ['2xx'] })).status).toBe(200);
        expect((await runHttpAction(deps, { url: `${base}/json`, expectStatus: [200] })).status).toBe(200);
        expect((await runHttpAction(deps, { url: `${base}/missing`, expectStatus: ['200', '404'] })).status).toBe(404);
        const err = await fails(runHttpAction(deps, { url: `${base}/missing` }));
        expect(err).toMatchObject({ code: 'http_status', message: 'HTTP 404', output: { status: 404, body: { error: 'nope' } } });
        await fails(runHttpAction(deps, { url: `${base}/json`, expectStatus: [201] }));
    });

    it('truncates an answer over 256 KB with truncated: true, and not one of exactly 256 KB', async () => {
        const big = await runHttpAction(deps, { url: `${base}/big` });
        expect(big.truncated).toBe(true);
        expect((big.body as string).length).toBe(256 * 1024);
        const exact = await runHttpAction(deps, { url: `${base}/exact` });
        expect(exact.truncated).toBeUndefined();
        expect((exact.body as string).length).toBe(256 * 1024);
    });

    it('a connection that is refused is http_error', async () => {
        const closed = http.createServer();
        await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
        const port = (closed.address() as AddressInfo).port;
        await new Promise<void>((r) => closed.close(() => r()));
        expect((await fails(runHttpAction(deps, { url: `http://127.0.0.1:${port}/` }))).code).toBe('http_error');
    });

    it('a request that takes longer than timeoutMs is http_error', async () => {
        const err = await fails(runHttpAction(deps, { url: `${base}/hang`, timeoutMs: 100 }));
        expect(err).toMatchObject({ code: 'http_error', message: 'the request timed out' });
    });

    it('http action refuses a private address and a host outside allowedHosts', async () => {
        for (const url of ['http://127.0.0.1:1/', 'http://localhost:1/', 'http://10.0.0.5/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://192.168.1.1/']) {
            expect((await fails(runHttpAction({}, { url }))).code).toBe('http_blocked');
        }
        expect((await fails(runHttpAction(deps, { url: `${base}/json`, allowedHosts: ['api.example.com'] }))).code).toBe('http_blocked');
    });

    it('refuses a scheme that is not http or https, and a URL that is not valid', async () => {
        for (const url of ['ftp://example.com/x', 'file:///etc/passwd', 'gopher://example.com', 'not a url']) {
            expect((await fails(runHttpAction({}, { url }))).code).toBe('http_blocked');
        }
    });

    it('allowedHosts: exact host, and *.example.com matches sub.example.com but not example.com', async () => {
        expect(hostAllowed('API.example.com', ['api.example.com'])).toBe(true);
        expect(hostAllowed('sub.example.com', ['*.example.com'])).toBe(true);
        expect(hostAllowed('a.b.example.com', ['*.example.com'])).toBe(true);
        expect(hostAllowed('example.com', ['*.example.com'])).toBe(false);
        expect(hostAllowed('notexample.com', ['*.example.com'])).toBe(false);
        expect(hostAllowed('example.com.evil.io', ['*.example.com'])).toBe(false);
        const calls: string[] = [];
        const stub: GuardedFetchFn = async (url) => (calls.push(url), { ok: true, status: 200, headers: { get: () => null }, headerValues: {}, text: 'fine' });
        const allow = ['*.example.com'];
        await runHttpAction({ fetch: stub }, { url: 'https://sub.example.com/x', allowedHosts: allow });
        expect((await fails(runHttpAction({ fetch: stub }, { url: 'https://example.com/x', allowedHosts: allow }))).code).toBe('http_blocked');
        expect(calls).toEqual(['https://sub.example.com/x']);
    });
});
