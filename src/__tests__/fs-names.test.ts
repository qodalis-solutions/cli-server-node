/** The name rule on every route that takes a name: U+0000-001F and U+007F-009F are refused with 400 invalid_name. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { appFor, makeHarness, Harness } from './fs-contract-harness';

const CONTROL_CHARS = [...Array.from({ length: 0x20 }, (_, i) => i), ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i)];
const label = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;

describe.each(['in-memory', 'os'] as const)('name rule: control characters (%s storage)', (kind) => {
    let h: Harness;
    const app = () => appFor(h).app;
    beforeEach(async () => {
        h = await makeHarness(kind);
        await h.put('keep/a.txt', 'a');
        await h.put('up/.keep', '');
    });
    afterEach(() => h.cleanup());

    it.each(CONTROL_CHARS.map((c) => [label(c), String.fromCharCode(c)]))('%s is refused by mkdir, write, rename, upload and zip', async (_label, ch) => {
        const bad = `bad${ch}name`;
        const mk = await request(app()).post('/fs/mkdir').send({ path: h.p(bad) });
        expect(mk.status).toBe(400);
        expect(mk.body.code).toBe('invalid_name');
        // an intermediate segment that would be created is checked too
        const nested = await request(app()).post('/fs/mkdir').send({ path: h.p(`${bad}/inner`) });
        expect([nested.status, nested.body.code]).toEqual([400, 'invalid_name']);

        const put = await request(app()).put('/fs/write').query({ path: h.p(bad) }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('x');
        expect([put.status, put.body.code]).toEqual([400, 'invalid_name']);

        const rename = await request(app()).post('/fs/rename').send({ path: h.p('keep/a.txt'), name: bad });
        expect([rename.status, rename.body.code]).toEqual([400, 'invalid_name']);

        const single = await request(app()).post('/fs/upload').field('path', h.p(bad)).attach('file', Buffer.from('z'), 'z.txt');
        expect([single.status, single.body.code]).toEqual([400, 'invalid_name']);
        const viaRelative = await request(app()).post('/fs/upload').field('path', h.p('up')).field('relativePath', `dir/${bad}`).attach('file', Buffer.from('z'), 'z.txt');
        expect(viaRelative.status).toBe(400);
        expect(viaRelative.body.results[0].code).toBe('invalid_name');
        const viaFolder = await request(app()).post('/fs/upload').field('path', h.p('up')).field('relativePath', `${bad}/z.txt`).attach('file', Buffer.from('z'), 'z.txt');
        expect(viaFolder.status).toBe(400);
        expect(viaFolder.body.results[0].code).toBe('invalid_name');

        const zip = await request(app()).post('/fs/zip').send({ paths: [h.p('keep/a.txt')], name: bad });
        expect(zip.status).toBe(400);

        // nothing was created
        expect((await h.provider.list(h.p('keep'))).map((e) => e.name)).toEqual(['a.txt']);
        expect((await h.provider.list(h.p('up'))).map((e) => e.name)).toEqual(['.keep']);
    });

    it('a multipart file name with a control character is refused (the names busboy keeps)', async () => {
        for (const c of CONTROL_CHARS.filter((x) => x !== 0x0a && x !== 0x0d && x !== 0x22 && x !== 0x00)) {
            const name = `f${String.fromCharCode(c)}.txt`;
            const res = await request(app()).post('/fs/upload').field('path', h.p('up')).field('conflict', 'fail').attach('file', Buffer.from('z'), { filename: name });
            // either refused as invalid_name, or the transport already stripped the character and the stored name is clean
            const stored = (await h.provider.list(h.p('up'))).map((e) => e.name).filter((n) => n !== '.keep');
            if (res.status === 200) {
                // eslint-disable-next-line no-control-regex
                expect(stored.every((n) => !/[\u0000-\u001f\u007f-\u009f]/.test(n)), label(c)).toBe(true);
                for (const n of stored) await h.provider.remove(h.p(`up/${n}`));
            } else {
                expect(res.body.results?.[0]?.code ?? res.body.code, label(c)).toBe('invalid_name');
                expect(stored, label(c)).toEqual([]);
            }
        }
    });

    it('the neighbours of the ranges are fine: U+0020, U+00A0 inside a name, and ordinary Unicode', async () => {
        for (const name of ['a b.txt', 'a\u00a0b.txt', 'ünï.txt', '日本語.txt', 'emoji-😀.txt']) {
            const res = await request(app()).put('/fs/write').query({ path: h.p(name) }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('x');
            expect(res.status, name).toBe(200);
        }
    });

    it('moving or copying into a folder that is not there is 404 and creates nothing', async () => {
        for (const op of ['move', 'copy']) {
            const res = await request(app()).post(`/fs/${op}`).send({ from: [h.p('keep/a.txt')], to: h.p('bad\u0001dir') });
            expect(res.status, op).toBe(404);
        }
        expect(await h.provider.exists(h.p('bad\u0001dir'))).toBe(false);
    });
});
