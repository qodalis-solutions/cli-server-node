/** Review 2026-12-30, low findings L1, L3, L6, L7, L9, L10, L11. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { InMemoryFileStorageProvider, createFilesystemFlowSteps } from '@qodalis/server-plugin-filesystem';
import { requiredServerPermissions } from '../auth/qd-server-auth-gate';
import { FileService } from '../filesystem/file-service';
import { FilesystemMcpToolProvider } from '../mcp/providers/filesystem-provider';
import { appFor, makeHarness, readZip, binary, Harness } from './fs-contract-harness';

describe('l1: zip limits stay inside the zip format (no ZIP64)', () => {
    it('the effective limits are at most 65 535 entries and 4 GiB whatever the settings say', () => {
        const service = new FileService(new InMemoryFileStorageProvider(), { maxZipEntries: 1_000_000, maxZipBytes: 100 * 1024 ** 3 });
        expect(service.maxZipEntries).toBe(65_535);
        expect(service.maxZipBytes).toBeLessThanOrEqual(4 * 1024 ** 3);
        expect(service.maxZipBytes).toBeGreaterThan(4 * 1024 ** 3 - 128 * 1024 ** 2);
        const small = new FileService(new InMemoryFileStorageProvider(), { maxZipEntries: 10, maxZipBytes: 99 });
        expect([small.maxZipEntries, small.maxZipBytes]).toEqual([10, 99]);
    });
});

describe.each(['os'] as const)('names of folders a write creates (l3, %s)', (kind) => {
    let h: Harness;
    beforeEach(async () => {
        h = await makeHarness(kind);
        await h.put('keep/a.txt', 'a');
    });
    afterEach(() => h.cleanup());

    it('l3-http: PUT /write and the legacy upload refuse a new parent folder with a bad name and create nothing', async () => {
        const app = appFor(h).app;
        const bad = h.p('new\u0001dir/x.txt');
        const put = await request(app).put('/fs/write').query({ path: bad }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('x');
        expect([put.status, put.body.code]).toEqual([400, 'invalid_name']);
        const up = await request(app).post('/fs/upload').field('path', h.p('trail /x.txt')).attach('file', Buffer.from('z'), 'x.txt');
        expect([up.status, up.body.code]).toEqual([400, 'invalid_name']);
        expect((await h.provider.list(h.p())).map((e) => e.name)).toEqual(['keep']);
    });

    it('l3-mcp: fs_write refuses it too, and a folder that exists already is not checked again', async () => {
        const tool = new FilesystemMcpToolProvider(h.provider, new FileService(h.provider)).getTools().find((t) => t.name === 'fs_write')!;
        const res = (await tool.call({ path: h.p('bad\u0001/x.txt'), content: 'x' }, {} as never)) as { isError?: boolean };
        expect(res.isError).toBe(true);
        expect((await h.provider.list(h.p())).map((e) => e.name)).toEqual(['keep']);
        const ok = (await tool.call({ path: h.p('keep/b.txt'), content: 'x' }, {} as never)) as { isError?: boolean };
        expect(ok.isError).toBeFalsy();
    });
});

describe('l3-flow: the flow step writes through the file service when it is given one', () => {
    it('a bad parent name is refused and the step uses the writer', async () => {
        const h = await makeHarness('os');
        const storage = h.provider;
        const service = new FileService(storage);
        const step = createFilesystemFlowSteps(storage, (path, bytes, overwrite) => service.write(path, bytes, overwrite ? { unconditional: true } : { ifNoneMatch: '*' }).then(() => undefined)).find((s) => s.type === 'filesystem.write')!;
        const ctx = (path: string) => ({ config: { path, content: 'x' }, caller: { permissions: ['files:write'] } }) as never;
        await expect(step.execute(ctx(h.p('bad\u0001/x.txt')))).rejects.toThrow();
        expect(await storage.exists(h.p('bad\u0001'))).toBe(false);
        await step.execute(ctx(h.p('good/x.txt')));
        expect(await storage.exists(h.p('good/x.txt'))).toBe(true);
        h.cleanup();
    });
});

describe('l6: HEAD download needs only files:read', () => {
    it('HEAD /download is files:read like GET', () => {
        const options = { registry: {}, qdPrefixes: ['/api/v1/qd'] } as never;
        expect(requiredServerPermissions('HEAD', '/api/qd/fs/download', undefined, options)).toEqual(['files:read']);
        expect(requiredServerPermissions('HEAD', '/api/qd/fs/ls', undefined, options)).toEqual(['files:read']);
        expect(requiredServerPermissions('DELETE', '/api/qd/fs/rm', undefined, options)).toEqual(['files:write']);
    });
});

describe('l7: the ticket flag check comes before any file access', () => {
    it('a ticket without inline=1 or attachment=1 is 400 invalid_request also for a missing file', async () => {
        const h = await makeHarness('in-memory');
        try {
            const res = await request(appFor(h).app).get('/fs/download').query({ path: h.p('missing.txt'), ticket: 'abc' });
            expect([res.status, res.body.code]).toEqual([400, 'invalid_request']);
        } finally {
            h.cleanup();
        }
    });
});

describe('l9: a 500 answers a generic message', () => {
    it('the storage error text (paths, SQL) stays in the log', async () => {
        const h = await makeHarness('in-memory');
        try {
            h.provider.list = async () => {
                throw new Error("SQLITE_ERROR: no such table: Qd_files at /srv/secret/db.sqlite");
            };
            const res = await request(appFor(h).app).get('/fs/ls').query({ path: '/' });
            expect([res.status, res.body.code]).toEqual([500, 'internal']);
            expect(JSON.stringify(res.body)).not.toMatch(/SQLITE|secret/);
        } finally {
            h.cleanup();
        }
    });
});

describe('l10: a json move keeps the etag', () => {
    it('the etag of a moved file is the one it had', async () => {
        const h = await makeHarness('json');
        try {
            await h.put('a/f.txt', 'content');
            await h.provider.mkdir('/b', true);
            const before = (await new FileService(h.provider).stat('/a/f.txt')).etag;
            await h.provider.move('/a/f.txt', '/b/f.txt');
            expect((await new FileService(h.provider).stat('/b/f.txt')).etag).toBe(before);
            const copied = await (async () => {
                await h.provider.copy('/b/f.txt', '/b/g.txt');
                return (await new FileService(h.provider).stat('/b/g.txt')).etag;
            })();
            expect(copied).not.toBe(before);
        } finally {
            h.cleanup();
        }
    });
});

describe('l11: zip entry names are safe to unpack', () => {
    it('a backslash in a name does not make a path of its own; . and .. segments are dropped', async () => {
        const h = await makeHarness('in-memory');
        try {
            await h.provider.mkdir('/z', true);
            await h.provider.writeFile('/z/..\\..\\evil.txt', 'e');
            await h.provider.writeFile('/z/ok.txt', 'o');
            const res = await request(appFor(h).app).post('/fs/zip').send({ paths: ['/z'] }).buffer(true).parse(binary);
            const names = [...readZip(res.body as Buffer).keys()];
            expect(names.some((n) => n.includes('\\'))).toBe(false);
            expect(names.some((n) => n.split('/').includes('..'))).toBe(false);
            expect(names).toContain('z/ok.txt');
            expect(names.some((n) => n.endsWith('evil.txt'))).toBe(true);
        } finally {
            h.cleanup();
        }
    });
});
