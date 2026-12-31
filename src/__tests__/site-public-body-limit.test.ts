/**
 * One total body limit (64 KB) for a public form post and a button press in every encoding, enforced while the body streams: a chunked body declares no length and the multipart
 * parser has no total limit of its own, so each is counted as it is read and answered 413 at the limit.
 */
import { afterEach, describe, expect, it } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { STORES, api, publish, startSite, type Harness } from './site/site-test-helpers';

const harnesses: Harness[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
    while (servers.length) servers.pop()!.close();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe.each(STORES)('the public body limit (%s store)', (kind) => {
    it('a chunked body over 64 KB is refused 413 for a form and a press, as multipart, urlencoded and JSON; a small one of each still works', async () => {
        const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
        harnesses.push(h);
        const a = api(h);
        const site = await a.site({ name: 'Shop', pathPrefix: '' });
        await publish(a, site.id, [site.homePageId]);
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text', required: true }] })).body;
        const server = http.createServer(h.cli.app);
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const boundary = 'xBOUNDARYx';
        const multipart = (fields: Array<[string, string]>) => `${fields.map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('')}--${boundary}--\r\n`;
        const post = (path: string, type: string, body: string, chunked: boolean): Promise<number> =>
            new Promise((resolve) => {
                const headers: Record<string, string> = { 'Content-Type': type, Accept: 'application/json' };
                if (chunked) headers['Transfer-Encoding'] = 'chunked';
                else headers['Content-Length'] = String(Buffer.byteLength(body));
                const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
                req.on('error', () => resolve(0));
                // in pieces, so a body that is cut off does not need to be sent whole
                for (let i = 0; i < body.length; i += 16_384) req.write(body.slice(i, i + 16_384));
                req.end();
            });
        const targets = [`/api/qd/site/public/forms/${form.id}`, `/api/qd/site/public/sites/${site.id}/actions/act-none`];
        const big = 'x'.repeat(8_000);
        for (const target of targets) {
            const manyFields: Array<[string, string]> = Array.from({ length: 40 }, (_, i) => [`f${i}`, big]);
            const bodies: Record<string, [string, string]> = {
                multipart: [`multipart/form-data; boundary=${boundary}`, multipart(manyFields)],
                urlencoded: ['application/x-www-form-urlencoded', manyFields.map(([k, v]) => `${k}=${v}`).join('&')],
                json: ['application/json', JSON.stringify(Object.fromEntries(manyFields))],
            };
            for (const [encoding, [type, body]] of Object.entries(bodies)) {
                expect([target, encoding, 'chunked', await post(target, type, body, true)]).toEqual([target, encoding, 'chunked', 413]);
                expect([target, encoding, 'declared', await post(target, type, body, false)]).toEqual([target, encoding, 'declared', 413]);
            }
        }
        // a small body of each encoding is read and judged as before (the form is stored; the press is 404: no such action)
        const small = (type: string, body: string) => post(targets[0], type, body, true);
        expect(await small(`multipart/form-data; boundary=${boundary}`, multipart([['who', 'Ada']]))).toBe(201);
        expect(await small('application/x-www-form-urlencoded', 'who=Ada')).toBe(201);
        expect(await small('application/json', '{"who":"Ada"}')).toBe(201);
    });
});

describe.each(STORES)('the public body limit on a path spelled in capitals (%s store)', (kind) => {
    it('`/API/qd/site/public/forms/<id>` skips the 1 MB global parser like the lower case path, so the 64 KB limit answers 413 for a chunked 100 KB body (a global parser that read it first would count nothing)', async () => {
        const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
        harnesses.push(h);
        const a = api(h);
        const site = await a.site({ name: 'Shop', pathPrefix: '' });
        await publish(a, site.id, [site.homePageId]);
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text', required: true }] })).body;
        const server = http.createServer(h.cli.app);
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const body = JSON.stringify({ who: 'x'.repeat(100_000) });
        const status = (path: string) =>
            new Promise<number>((resolve) => {
                const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Transfer-Encoding': 'chunked' } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
                req.on('error', () => resolve(0));
                req.end(body);
            });
        expect(await status(`/api/qd/site/public/forms/${form.id}`)).toBe(413);
        expect(await status(`/API/qd/site/public/forms/${form.id}`)).toBe(413);
        expect(await status(`/Api/QD/Site/Public/Forms/${form.id}`)).toBe(413);
    });
});
