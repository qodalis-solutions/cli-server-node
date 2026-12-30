/**
 * A third-party storage that only has the original members of `IFileStorageProvider` still gets the whole filesystem API: the new
 * members (roots, etag, ranges, bytes, conditional write, search) come from the one helper, `storageOps` (cases `min-*` of
 * `plugins/filesystem/CONTRACT.md`).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { Readable } from 'stream';
import {
    FileEntry,
    FileStat,
    FileUsageRegistry,
    IFileStorageProvider,
    InMemoryFileStorageProvider,
    defaultEtag,
    storageOps,
} from '@qodalis/server-plugin-filesystem';
import { createFilesystemRouter } from '../controllers/filesystem-controller';
import { FileService } from '../filesystem/file-service';
import { getBytes, readZip } from './fs-contract-harness';

/** Only the members the interface had before the filesystem API grew: nothing else is reachable through it. */
function minimal(inner: IFileStorageProvider, delayMs = 0): IFileStorageProvider {
    const wait = () => (delayMs ? new Promise((r) => setTimeout(r, delayMs)) : undefined);
    return {
        name: 'minimal',
        // the entries and stats of such a storage have no etag or mime either
        list: async (p: string): Promise<FileEntry[]> => (await wait(), (await inner.list(p)).map(({ etag: _e, mime: _m, ...rest }) => rest)),
        readFile: (p: string) => inner.readFile(p),
        writeFile: (p: string, c: string | Buffer) => inner.writeFile(p, c),
        stat: async (p: string): Promise<FileStat> => {
            const { etag: _e, mime: _m, ...rest } = await inner.stat(p);
            return rest;
        },
        mkdir: (p: string, r?: boolean) => inner.mkdir(p, r),
        remove: (p: string, r?: boolean) => inner.remove(p, r),
        copy: (a: string, b: string) => inner.copy(a, b),
        move: (a: string, b: string) => inner.move(a, b),
        exists: (p: string) => inner.exists(p),
        getDownloadStream: (p: string): Promise<Readable> => inner.getDownloadStream(p),
        uploadFile: (p: string, c: Buffer) => inner.uploadFile(p, c),
    };
}

describe('a provider with only the original members', () => {
    let inner: InMemoryFileStorageProvider;
    let provider: IFileStorageProvider;
    const appWith = (options = {}, p: IFileStorageProvider = provider) => {
        const app = express();
        app.use(express.json());
        app.use('/fs', createFilesystemRouter(p, options, new FileService(p, options, new FileUsageRegistry())));
        return app;
    };

    beforeEach(async () => {
        inner = new InMemoryFileStorageProvider();
        provider = minimal(inner);
        await inner.mkdir('/data/sub', true);
        await inner.writeFile('/data/a.txt', '0123456789');
        await inner.writeFile('/data/sub/Report.md', 'r');
    });

    it('min-1: the provider really lacks the new members', () => {
        for (const member of ['roots', 'etag', 'readRange', 'readBytes', 'writeFileIf', 'search']) {
            expect((provider as unknown as Record<string, unknown>)[member]).toBeUndefined();
        }
    });

    it('min-2: roots default to one writable root /; the etag is hex SHA-256 of "<size>:<modified ISO>", 32 characters', async () => {
        expect((await request(appWith()).get('/fs/roots').expect(200)).body.items).toEqual([{ path: '/', name: '/', writable: true }]);
        const stat = await provider.stat('/data/a.txt');
        const expected = defaultEtag(stat.size, stat.modified);
        expect(expected).toMatch(/^[0-9a-f]{32}$/);
        expect(await storageOps(provider).etag('/data/a.txt')).toBe(expected);
        const res = await request(appWith()).get('/fs/stat').query({ path: '/data/a.txt' }).expect(200);
        expect(res.body.etag).toBe(expected);
        expect(res.headers.etag).toBe(`"${expected}"`);
        const listed = (await request(appWith()).get('/fs/ls').query({ path: '/data' })).body.entries.find((e: { name: string }) => e.name === 'a.txt');
        expect(listed.etag).toBe(expected);
    });

    it('min-3: ranges, 304 and cat work from the default readRange and readBytes', async () => {
        const url = `/fs/download?path=${encodeURIComponent('/data/a.txt')}`;
        expect((await getBytes(appWith(), url, { Range: 'bytes=2-4' }).expect(206)).body.toString()).toBe('234');
        expect((await getBytes(appWith(), url, { Range: 'bytes=-3' }).expect(206)).body.toString()).toBe('789');
        const etag = (await request(appWith()).get(url)).headers.etag;
        await request(appWith()).get(url).set('If-None-Match', etag).expect(304);
        expect((await request(appWith()).get('/fs/cat').query({ path: '/data/a.txt' }).expect(200)).body.content).toBe('0123456789');
        await request(appWith({ maxTextBytes: 5 })).get('/fs/cat').query({ path: '/data/a.txt' }).expect(413);
    });

    it('min-4: the conditional write compares the etag then writes; a stale one is 412; create-only is 409 on an existing file', async () => {
        const etag = (await request(appWith()).get('/fs/stat').query({ path: '/data/a.txt' })).body.etag;
        await request(appWith()).put('/fs/write').query({ path: '/data/a.txt' }).set('If-Match', '"stale"').set('Content-Type', 'text/plain').send('x').expect(412);
        const ok = await request(appWith()).put('/fs/write').query({ path: '/data/a.txt' }).set('If-Match', `"${etag}"`).set('Content-Type', 'text/plain').send('changed-content').expect(200);
        expect(ok.body.etag).not.toBe(etag);
        expect(await inner.readFile('/data/a.txt')).toBe('changed-content');
        await request(appWith()).put('/fs/write').query({ path: '/data/a.txt' }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('x').expect(409);
        await request(appWith()).put('/fs/write').query({ path: '/data/new.txt' }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('new').expect(200);
    });

    it('min-5: concurrent writes with one If-Match are serialised by the default lock: one wins, one conflicts', async () => {
        const etag = (await request(appWith()).get('/fs/stat').query({ path: '/data/a.txt' })).body.etag;
        const send = (body: string) => request(appWith()).put('/fs/write').query({ path: '/data/a.txt' }).set('If-Match', `"${etag}"`).set('Content-Type', 'text/plain').send(body);
        const results = await Promise.all([send('first-writer'), send('second-writer-longer'), send('third')]);
        expect(results.map((r) => r.status).sort()).toEqual([200, 412, 412]);
    });

    it('min-6: search is the bounded breadth-first walk over list; maxVisited truncates it', async () => {
        const found = await request(appWith()).get('/fs/search').query({ path: '/', q: 'report' }).expect(200);
        expect(found.body.items.map((e: { path: string }) => e.path)).toEqual(['/data/sub/Report.md']);
        const cut = await request(appWith({ maxVisited: 2 })).get('/fs/search').query({ path: '/', q: 'report' }).expect(200);
        expect(cut.body.truncated).toBe(true);
    });

    it('min-7: a search that runs past searchTimeoutMs stops and says truncated', async () => {
        const slow = minimal(inner, 25);
        const res = await request(appWith({ searchTimeoutMs: 40 }, slow)).get('/fs/search').query({ path: '/', q: 'nothing-matches' }).expect(200);
        expect(res.body.truncated).toBe(true);
    });

    it('min-8: zip, move, copy, rename, upload and rm go through the plain members', async () => {
        const zip = await request(appWith()).post('/fs/zip').send({ paths: ['/data'] }).buffer(true).parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
        }).expect(200);
        expect([...readZip(zip.body).keys()].sort()).toEqual(['data/', 'data/a.txt', 'data/sub/', 'data/sub/Report.md']);
        await request(appWith()).post('/fs/rename').send({ path: '/data/a.txt', name: 'b.txt' }).expect(200);
        await request(appWith()).post('/fs/copy').send({ from: ['/data/b.txt'], to: '/data/sub' }).expect(200);
        await request(appWith()).post('/fs/move').send({ from: ['/data/sub/b.txt'], to: '/' }).expect(200);
        await request(appWith()).post('/fs/upload').field('path', '/data').field('conflict', 'rename').attach('file', Buffer.from('u'), 'b.txt').expect(200);
        expect(await inner.exists('/data/b (2).txt')).toBe(true);
        await request(appWith()).delete('/fs/rm').query({ path: '/data' }).expect(200);
        expect(await inner.exists('/data')).toBe(false);
    });
});
