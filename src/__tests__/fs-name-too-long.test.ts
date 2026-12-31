/**
 * A name the OS storage cannot hold (Linux counts 255 BYTES per name, the contract 255 code points) is the caller's: 400 `invalid_name`, never a 500, and nothing is left half done. The error is
 * injected at the storage call, so the path is tested on every platform (macOS accepts such names; Linux does not).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import request from 'supertest';
import { appFor, makeHarness, type Harness } from './fs-contract-harness';
import { describeError } from '../filesystem/fs-errors';

const tooLong = () => Object.assign(new Error("ENAMETOOLONG: name too long, rename '/x/a.txt' -> '/x/😀'"), { code: 'ENAMETOOLONG', errno: -36, syscall: 'rename' });

describe('a name the OS storage refuses as too long', () => {
    let h: Harness;
    beforeEach(async () => {
        h = await makeHarness('os');
    });
    afterEach(() => h.cleanup());
    const refuse = (method: string) => {
        (h.provider as any)[method] = async () => {
            throw tooLong();
        };
    };

    it('describeError: ENAMETOOLONG (also wrapped, also errno 63 on macOS) is 400 invalid_name', () => {
        for (const err of [tooLong(), Object.assign(new Error('wrapped'), { cause: tooLong() }), Object.assign(new Error('ENAMETOOLONG'), { code: 'ENAMETOOLONG', errno: -63 })]) {
            expect(describeError(err)).toMatchObject({ status: 400, code: 'invalid_name', message: expect.stringContaining('does not take a name this long') });
        }
        expect(describeError(new Error('boom')).status).toBe(500);
    });

    it('rename, mkdir, write, move and copy answer 400 invalid_name, and the source stays where it was', async () => {
        await h.put('a.txt', 'a');
        await h.put('dest/keep.txt', 'k');
        const app = appFor(h).app;
        const exists = (rel: string) => fs.existsSync(path.join(h.dir!, rel));
        for (const m of ['rename', 'move', 'copy', 'mkdir', 'writeFile', 'writeStream']) refuse(m);
        const rename = await request(app).post('/fs/rename').send({ path: h.p('a.txt'), name: 'b.txt' });
        expect([rename.status, rename.body.code]).toEqual([400, 'invalid_name']);
        const mkdir = await request(app).post('/fs/mkdir').send({ path: h.p('d') });
        expect([mkdir.status, mkdir.body.code]).toEqual([400, 'invalid_name']);
        const write = await request(app).put('/fs/write').query({ path: h.p('new.txt') }).set('If-None-Match', '*').send('x');
        expect([write.status, write.body.code]).toEqual([400, 'invalid_name']);
        const move = await request(app).post('/fs/move').send({ from: [h.p('a.txt')], to: h.p('dest') });
        const copy = await request(app).post('/fs/copy').send({ from: [h.p('a.txt')], to: h.p('dest') });
        for (const res of [move, copy]) {
            expect(res.status).toBeLessThan(500);
            expect(JSON.stringify(res.body), JSON.stringify(res.body)).toContain('invalid_name');
            expect(JSON.stringify(res.body)).not.toContain('internal');
        }
        expect(exists('a.txt')).toBe(true);
    });
});
