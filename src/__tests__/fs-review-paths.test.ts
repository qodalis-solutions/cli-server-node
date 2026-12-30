/** Review 2026-12-30, H2/M2: path canonicalization, overwrite onto an ancestor or alias of the source, deleting the root. */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { appFor, makeHarness, Harness, StorageKind } from './fs-contract-harness';

const KINDS: StorageKind[] = ['in-memory', 'json', 'sqlite', 'os'];

describe.each(KINDS)('paths and overwrite (%s storage)', (kind) => {
    let h: Harness;
    const app = () => appFor(h).app;
    beforeEach(async () => {
        h = await makeHarness(kind);
        await h.put('r/d/e/d/f.txt', 'deep');
        await h.put('a/x.txt', 'x');
        await h.put('b/keep.txt', 'k');
    });
    afterEach(() => h.cleanup());

    it('h2-a: copy/move with overwrite where the destination is an ancestor of the source refuses and keeps the source', async () => {
        for (const op of ['copy', 'move']) {
            const res = await request(app()).post(`/fs/${op}`).send({ from: [h.p('r/d/e/d')], to: h.p('r'), overwrite: true });
            expect(res.status, op).toBe(400);
            expect(res.body.results[0].code, op).toBe('invalid_target');
            expect(await h.provider.exists(h.p('r/d/e/d/f.txt')), op).toBe(true);
        }
    });

    it('h2-b: a . or .. segment is refused on every route with 403 forbidden', async () => {
        const bad = [h.p('a/./x.txt'), h.p('a/../a/x.txt'), `${h.p('a')}/..`];
        for (const p of bad) {
            expect((await request(app()).get('/fs/stat').query({ path: p })).body.code, p).toBe('forbidden');
            expect((await request(app()).get('/fs/ls').query({ path: p })).body.code, p).toBe('forbidden');
            expect(['forbidden', 'invalid_name'], p).toContain((await request(app()).post('/fs/mkdir').send({ path: p })).body.code);
            expect((await request(app()).delete('/fs/rm').query({ path: p })).body.code, p).toBe('forbidden');
        }
        const mv = await request(app()).post('/fs/move').send({ from: [h.p('a/x.txt')], to: h.p('a/.'), overwrite: true });
        expect([mv.status, mv.body.code]).toEqual([403, 'forbidden']);
        expect(await h.provider.exists(h.p('a/x.txt'))).toBe(true);
        const into = await request(app()).post('/fs/copy').send({ from: [h.p('r')], to: h.p('r/x/../d/e') });
        expect(into.status).toBe(403);
        expect(await h.provider.exists(h.p('r/d/e/d/f.txt'))).toBe(true);
    });

    it('h2-c: duplicate slashes are collapsed', async () => {
        const res = await request(app()).get('/fs/stat').query({ path: h.p('a') + '//x.txt' });
        expect(res.status).toBe(200);
    });
});

describe('os aliases (h2-os)', () => {
    let h: Harness;
    beforeEach(async () => {
        h = await makeHarness('os');
        await h.put('f/a/x.txt', 'x');
        fs.symlinkSync(path.join(h.dir!, 'f', 'a'), path.join(h.dir!, 'f', 'alias'));
    });
    afterEach(() => h.cleanup());

    it('moving onto a symlink alias of the source folder with overwrite keeps the source', async () => {
        const res = await request(appFor(h).app).post('/fs/move').send({ from: [h.p('f/a/x.txt')], to: h.p('f/alias'), overwrite: true });
        expect(fs.existsSync(path.join(h.dir!, 'f', 'a', 'x.txt'))).toBe(true);
        expect(res.status).toBe(400);
    });

    it('copying a folder into itself through an alias is 400 invalid_target', async () => {
        const res = await request(appFor(h).app).post('/fs/copy').send({ from: [h.p('f/a')], to: h.p('f/alias') });
        expect([res.status, res.body.results[0].code]).toEqual([400, 'invalid_target']);
    });
});
