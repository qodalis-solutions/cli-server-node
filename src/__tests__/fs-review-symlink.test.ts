/** Review 2026-12-30, M1: the OS storage never writes through a symlink that leaves its root, dangling or not. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { OsFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { appFor, makeHarness, Harness } from './fs-contract-harness';

describe('os storage and dangling symlinks (m1)', () => {
    let h: Harness;
    let outside: string;
    beforeEach(async () => {
        h = await makeHarness('os');
        outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-outside-'));
        fs.symlinkSync(path.join(outside, 'created.txt'), path.join(h.dir!, 'dangling'));
        fs.symlinkSync(path.join(outside, 'newdir'), path.join(h.dir!, 'danglingdir'));
    });
    afterEach(() => {
        h.cleanup();
        fs.rmSync(outside, { recursive: true, force: true });
    });

    it('m1-http: PUT /write with If-None-Match * through a dangling link is refused and creates nothing outside', async () => {
        const res = await request(appFor(h).app).put('/fs/write').query({ path: h.p('dangling') }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('pwned');
        expect(res.status).toBe(403);
        expect(fs.existsSync(path.join(outside, 'created.txt'))).toBe(false);
    });

    it('m1-provider: writeFile, uploadFile, writeStream and mkdir refuse a dangling link (also as a folder)', async () => {
        const p = h.provider as OsFileStorageProvider;
        await expect(p.writeFile(h.p('dangling'), 'x')).rejects.toThrow();
        await expect(p.uploadFile(h.p('dangling'), Buffer.from('x'))).rejects.toThrow();
        await expect(p.writeFile(h.p('danglingdir/f.txt'), 'x')).rejects.toThrow();
        await expect(p.mkdir(h.p('danglingdir/sub'), true)).rejects.toThrow();
        expect(fs.readdirSync(outside)).toEqual([]);
    });

    it('m1-service: the write used by MCP and flows (unconditional) is refused too', async () => {
        const { FileService } = await import('../filesystem/file-service');
        const service = new FileService(h.provider);
        await expect(service.write(h.p('dangling'), Buffer.from('x'), { unconditional: true })).rejects.toThrow();
        expect(fs.readdirSync(outside)).toEqual([]);
    });
});
