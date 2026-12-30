import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryFileStorageProvider, IFileStorageProvider, OsFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { createFilesystemRouter } from '../controllers/filesystem-controller';

/** Uploads are spooled to temp files and streamed to the storage: limits on the stream, no leftovers (stream-1 ... stream-8). */
let tmp: string;
let oldTmp: string | undefined;
beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'qd-stream-test-'));
    oldTmp = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
});
afterEach(() => {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
    fs.rmSync(tmp, { recursive: true, force: true });
});
const leftovers = () => fs.readdirSync(tmp);

/** A storage that records how it was written: streams are counted, buffers are not allowed. */
function spy(): { provider: IFileStorageProvider; streamed: string[]; buffered: string[]; mem: InMemoryFileStorageProvider } {
    const mem = new InMemoryFileStorageProvider();
    const streamed: string[] = [];
    const buffered: string[] = [];
    const provider = new Proxy(mem, {
        get(target, prop, receiver) {
            if (prop === 'writeStream') {
                return async (p: string, content: Readable, size: number) => {
                    streamed.push(p);
                    const chunks: Buffer[] = [];
                    for await (const c of content) chunks.push(c as Buffer);
                    expect(Buffer.concat(chunks).length).toBe(size);
                    await target.writeFile(p, Buffer.concat(chunks));
                };
            }
            if (prop === 'uploadFile' || prop === 'writeFile') {
                return (p: string, c: unknown) => {
                    buffered.push(p);
                    return (target as never as Record<string, (...a: unknown[]) => unknown>)[prop as string](p, c);
                };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
        },
    }) as IFileStorageProvider;
    return { provider, streamed, buffered, mem };
}
const appOf = (provider: IFileStorageProvider, options = {}) => {
    const app = express();
    app.use('/fs', createFilesystemRouter(provider, options));
    return app;
};
const big = (n: number) => Buffer.alloc(n, 7);

describe('streamed uploads', () => {
    it('stream-1: a multi-file upload reaches the storage as streams (never uploadFile / writeFile) and the temp folder is empty after', async () => {
        const s = spy();
        await s.mem.mkdir('/d', true);
        const res = await request(appOf(s.provider)).post('/fs/upload').field('path', '/d').attach('file', big(300_000), 'a.bin').attach('file', Buffer.from('hi'), 'b.txt');
        expect(res.status).toBe(200);
        expect(res.body.results.map((r: { size: number }) => r.size)).toEqual([300_000, 2]);
        expect(s.streamed).toEqual(['/d/a.bin', '/d/b.txt']);
        expect(s.buffered).toEqual([]);
        expect((await s.mem.getDownloadStream('/d/a.bin').then((st) => st.toArray())).reduce((n, c) => n + (c as Buffer).length, 0)).toBe(300_000);
        expect(leftovers()).toEqual([]);
    });

    it('stream-2: the legacy single-file form is streamed too', async () => {
        const s = spy();
        const res = await request(appOf(s.provider)).post('/fs/upload').field('path', '/one.bin').attach('file', big(1000), 'x.bin');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ path: '/one.bin', size: 1000 });
        expect(s.streamed).toEqual(['/one.bin']);
        expect(leftovers()).toEqual([]);
    });

    it('stream-3: the per-file limit stops the stream (413, nothing written, no temp files)', async () => {
        const s = spy();
        const res = await request(appOf(s.provider, { maxUploadBytes: 1000 })).post('/fs/upload').field('path', '/d').attach('file', big(5000), 'a.bin');
        expect(res.status).toBe(413);
        expect(res.body.code).toBe('too_large');
        expect(s.streamed).toEqual([]);
        expect(leftovers()).toEqual([]);
    });

    it('stream-4: the total limit is enforced on the stream, not only on Content-Length (413, nothing written, no temp files)', async () => {
        const s = spy();
        await s.mem.mkdir('/d', true);
        const app = appOf(s.provider, { maxUploadBytes: 100_000, maxUploadTotalBytes: 150_000 });
        const res = await request(app).post('/fs/upload').field('path', '/d').attach('file', big(90_000), 'a.bin').attach('file', big(90_000), 'b.bin');
        expect(res.status).toBe(413);
        expect(res.body.code).toBe('too_large');
        expect(s.streamed).toEqual([]);
        expect(leftovers()).toEqual([]);
    });

    it('stream-4b: the total passes on the third file: 413 too_large, the two files before it are not stored either, the folder stays empty', async () => {
        const s = spy();
        await s.mem.mkdir('/d', true);
        const app = appOf(s.provider, { maxUploadBytes: 100_000, maxUploadTotalBytes: 200_000 });
        const res = await request(app)
            .post('/fs/upload')
            .field('path', '/d')
            .field('conflict', 'replace')
            .attach('file', big(80_000), 'a.bin')
            .attach('file', big(80_000), 'b.bin')
            .attach('file', big(80_000), 'c.bin');
        expect(res.status).toBe(413);
        expect(res.body).toMatchObject({ code: 'too_large', limit: 200_000 });
        expect(await s.mem.list('/d')).toEqual([]);
        expect(leftovers()).toEqual([]);
        // exactly at the limit is accepted
        const ok = await request(app).post('/fs/upload').field('path', '/d').attach('file', big(100_000), 'a.bin').attach('file', big(100_000), 'b.bin');
        expect(ok.status).toBe(200);
        expect((await s.mem.list('/d')).map((e) => e.name)).toEqual(['a.bin', 'b.bin']);
    });

    it('stream-5: a client that aborts in the middle of an upload leaves no temp file', async () => {
        const s = spy();
        const server = http.createServer(appOf(s.provider)).listen(0);
        try {
            const port = (server.address() as { port: number }).port;
            const boundary = 'xBOUNDARYx';
            await new Promise<void>((resolve) => {
                const req = http.request({ port, method: 'POST', path: '/fs/upload', headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': '5000000' } });
                req.on('error', () => resolve());
                req.write(`--${boundary}\r\nContent-Disposition: form-data; name="path"\r\n\r\n/d\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
                req.write(big(200_000));
                setTimeout(() => {
                    req.destroy();
                    resolve();
                }, 150);
            });
            await new Promise((r) => setTimeout(r, 300));
            expect(leftovers()).toEqual([]);
            expect(s.streamed).toEqual([]);
        } finally {
            server.close();
        }
    });

    it('stream-6: PUT /write streams a body over 8 MiB to the storage under the lock; the condition still applies; no temp files', async () => {
        const s = spy();
        const app = appOf(s.provider, { maxUploadBytes: 20 * 1024 * 1024 });
        const body = big(9 * 1024 * 1024);
        const created = await request(app).put('/fs/write?path=/big.bin').set('If-None-Match', '*').set('Content-Type', 'application/octet-stream').send(body);
        expect(created.status).toBe(200);
        expect(created.body.size).toBe(body.length);
        expect(s.streamed).toEqual(['/big.bin']);
        const again = await request(app).put('/fs/write?path=/big.bin').set('If-None-Match', '*').set('Content-Type', 'application/octet-stream').send(body);
        expect(again.status).toBe(409);
        const stale = await request(app).put('/fs/write?path=/big.bin').set('If-Match', '"nope"').set('Content-Type', 'application/octet-stream').send(body);
        expect(stale.status).toBe(412);
        expect(stale.body.etag).toBe(created.body.etag);
        const ok = await request(app).put('/fs/write?path=/big.bin').set('If-Match', `"${created.body.etag}"`).set('Content-Type', 'application/octet-stream').send(big(9 * 1024 * 1024 + 1));
        expect(ok.status).toBe(200);
        expect(leftovers()).toEqual([]);
    });

    it('stream-7: PUT /write over the limit is 413 while streaming, and without a condition 428 before the body is read; no temp files', async () => {
        const s = spy();
        const app = appOf(s.provider, { maxUploadBytes: 1000 });
        const over = await request(app).put('/fs/write?path=/a.bin').set('If-None-Match', '*').set('Content-Type', 'application/octet-stream').send(big(5000));
        expect(over.status).toBe(413);
        expect(over.body.limit).toBe(1000);
        expect((await request(app).put('/fs/write?path=/a.bin').set('Content-Type', 'application/octet-stream').send(big(10))).status).toBe(428);
        expect(await s.mem.exists('/a.bin')).toBe(false);
        expect(leftovers()).toEqual([]);
    });

    it('stream-8: the OS storage streams into a temp file beside the target and renames it; a stream that fails leaves nothing behind and the old file stays', async () => {
        const root = fs.mkdtempSync(path.join(tmp, 'root-'));
        const provider = new OsFileStorageProvider({ allowedPaths: [root] });
        const target = path.join(root, 'sub', 'f.bin');
        await provider.writeStream!(target, Readable.from([Buffer.from('abc'), Buffer.from('def')]), 6);
        expect(fs.readFileSync(target, 'utf-8')).toBe('abcdef');
        const failing = new Readable({
            read() {
                this.destroy(new Error('boom'));
            },
        });
        await expect(provider.writeStream!(target, failing, 6)).rejects.toThrow('boom');
        expect(fs.readFileSync(target, 'utf-8')).toBe('abcdef');
        expect(fs.readdirSync(path.dirname(target))).toEqual(['f.bin']);
        await expect(provider.writeStream!(path.join(root, 'sub'), Readable.from([Buffer.from('x')]), 1)).rejects.toThrow();
    });

    it('stream-9: a storage with only the original members still gets the upload (the default buffers the stream into uploadFile)', async () => {
        const mem = new InMemoryFileStorageProvider();
        const written: string[] = [];
        const minimal = {
            name: 'minimal',
            list: (p: string) => mem.list(p),
            readFile: (p: string) => mem.readFile(p),
            writeFile: (p: string, c: string | Buffer) => mem.writeFile(p, c),
            stat: (p: string) => mem.stat(p),
            mkdir: (p: string, r?: boolean) => mem.mkdir(p, r),
            remove: (p: string, r?: boolean) => mem.remove(p, r),
            copy: (a: string, b: string) => mem.copy(a, b),
            move: (a: string, b: string) => mem.move(a, b),
            exists: (p: string) => mem.exists(p),
            getDownloadStream: (p: string) => mem.getDownloadStream(p),
            uploadFile: async (p: string, c: Buffer) => (written.push(p), mem.uploadFile(p, c)),
        } as IFileStorageProvider;
        const res = await request(appOf(minimal)).post('/fs/upload').field('path', '/m.bin').attach('file', big(4000), 'm.bin');
        expect(res.status).toBe(200);
        expect(written).toEqual(['/m.bin']);
        expect(leftovers()).toEqual([]);
    });
});
