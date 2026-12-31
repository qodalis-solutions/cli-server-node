/**
 * The contract of the filesystem API (`/api/qd/fs`), case by case, on every storage that runs without an external service:
 * the OS disk (a temp folder), in-memory, JSON file, SQLite, and the read-only wrapper. The case ids (`ls-3`, `write-5`, ...) are
 * those of `plugins/filesystem/CONTRACT.md`, which the Python and .NET servers are ported from.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import request from 'supertest';
import { ALL_KINDS, Harness, StorageKind, WRITABLE_KINDS, appFor, getBytes, makeHarness, readZip, sqliteWorks } from './fs-contract-harness';

const HAS_SQLITE = await sqliteWorks();
const usable = (kinds: StorageKind[]) => kinds.filter((k) => k !== 'sqlite' || HAS_SQLITE);

const ALL_BYTES = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

describe.each(usable(ALL_KINDS))('filesystem API contract on %s storage', (kind) => {
    let h: Harness;
    const writable = kind !== 'read-only';
    const app = (options = {}) => appFor(h, options).app;

    beforeEach(async () => {
        h = await makeHarness(kind);
    });
    afterEach(() => h.cleanup());

    // ------------------------------------------------------------------ roots
    it('roots-1: GET /roots lists the top-level folders with writable', async () => {
        const res = await request(app()).get('/fs/roots').expect(200);
        expect(res.body.items).toHaveLength(1);
        expect(res.body.items[0]).toEqual({ path: h.p(), name: kind === 'os' ? 'root' : '/', writable });
    });

    // ------------------------------------------------------------------ ls
    describe('ls', () => {
        beforeEach(async () => {
            await h.put('Zeta.txt', 'zz');
            await h.put('alpha.PNG', Buffer.from([1, 2, 3, 4, 5]));
            await h.put('beta.md', 'beta!');
            await h.put('.hidden', 'h');
            await h.put('clip.mp4', 'video');
            await h.put('doc.pdf', 'pdf');
            await h.put('font.woff2', 'font');
            await h.put('song.mp3', 'a');
            await h.put('noext', 'n');
            await h.put('unknown.zzz', 'u');
            await h.put('Dir B/inner.txt', 'i');
            await h.put('dir a/inner.txt', 'i');
        });

        it('ls-1: without page the answer is { entries } with every name; files carry etag and mime, folders neither', async () => {
            const res = await request(app()).get('/fs/ls').query({ path: h.p() }).expect(200);
            const names = res.body.entries.map((e: { name: string }) => e.name);
            expect(names).toContain('.hidden');
            expect(names).toContain('Zeta.txt');
            const byName = Object.fromEntries(res.body.entries.map((e: { name: string }) => [e.name, e]));
            expect(byName['alpha.PNG'].mime).toBe('image/png');
            expect(byName['beta.md'].mime).toBe('text/markdown');
            expect(byName['unknown.zzz'].mime).toBe('application/octet-stream');
            expect(byName['noext'].mime).toBe('application/octet-stream');
            expect(byName['.hidden'].mime).toBe('application/octet-stream');
            expect(byName['alpha.PNG'].etag).toMatch(/^[0-9A-Za-z._-]+$/);
            expect(byName['dir a'].etag).toBeUndefined();
            expect(byName['dir a'].mime).toBeUndefined();
            expect(res.body.items).toBeUndefined();
        });

        it('ls-2: with page the answer is { items, total }; folders first for every sort, then case-insensitive name', async () => {
            const res = await request(app()).get('/fs/ls').query({ path: h.p(), page: 1, size: 100 }).expect(200);
            expect(res.body.total).toBe(11);
            expect(res.body.items.map((e: { name: string }) => e.name)).toEqual([
                'dir a',
                'Dir B',
                'alpha.PNG',
                'beta.md',
                'clip.mp4',
                'doc.pdf',
                'font.woff2',
                'noext',
                'song.mp3',
                'unknown.zzz',
                'Zeta.txt',
            ]);
        });

        it('ls-3: page and size slice the ordered list; total is the whole', async () => {
            const res = await request(app()).get('/fs/ls').query({ path: h.p(), page: 2, size: 3 }).expect(200);
            expect(res.body.total).toBe(11);
            expect(res.body.items.map((e: { name: string }) => e.name)).toEqual(['beta.md', 'clip.mp4', 'doc.pdf']);
        });

        it('ls-4: sort=size|modified|type with dir=desc keeps folders first', async () => {
            const bySize = await request(app()).get('/fs/ls').query({ path: h.p(), page: 1, size: 100, sort: 'size', dir: 'desc' }).expect(200);
            const names = bySize.body.items.map((e: { name: string }) => e.name);
            expect(names.slice(0, 2).sort()).toEqual(['Dir B', 'dir a']);
            const files = bySize.body.items.filter((e: { type: string }) => e.type === 'file');
            const sizes = files.map((e: { size: number }) => e.size);
            expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
            const byType = await request(app()).get('/fs/ls').query({ path: h.p(), page: 1, size: 100, sort: 'type' }).expect(200);
            const exts = byType.body.items.filter((e: { type: string }) => e.type === 'file').map((e: { name: string }) => (e.name.lastIndexOf('.') > 0 ? e.name.slice(e.name.lastIndexOf('.') + 1).toLowerCase() : ''));
            expect(exts).toEqual([...exts].sort());
            const byModified = await request(app()).get('/fs/ls').query({ path: h.p(), page: 1, size: 100, sort: 'modified', dir: 'asc' }).expect(200);
            expect(byModified.body.items[0].type).toBe('directory');
        });

        it('ls-5: kind filters files by mime group and keeps folders (except file); directory keeps only folders', async () => {
            const names = async (kindValue: string) =>
                (await request(app()).get('/fs/ls').query({ path: h.p(), page: 1, size: 100, kind: kindValue }).expect(200)).body.items.map((e: { name: string }) => e.name);
            expect(await names('image')).toEqual(['dir a', 'Dir B', 'alpha.PNG']);
            expect(await names('video')).toEqual(['dir a', 'Dir B', 'clip.mp4']);
            expect(await names('audio')).toEqual(['dir a', 'Dir B', 'song.mp3']);
            expect(await names('font')).toEqual(['dir a', 'Dir B', 'font.woff2']);
            expect(await names('document')).toEqual(['dir a', 'Dir B', 'beta.md', 'doc.pdf', 'Zeta.txt']);
            expect(await names('directory')).toEqual(['dir a', 'Dir B']);
            expect(await names('file')).toEqual(['alpha.PNG', 'beta.md', 'clip.mp4', 'doc.pdf', 'font.woff2', 'noext', 'song.mp3', 'unknown.zzz', 'Zeta.txt']);
            expect((await names('all')).length).toBe(11);
        });

        it('ls-6: names starting with . are left out when paged unless hidden=1', async () => {
            const plain = await request(app()).get('/fs/ls').query({ path: h.p(), page: 1, size: 100 }).expect(200);
            expect(plain.body.items.map((e: { name: string }) => e.name)).not.toContain('.hidden');
            const shown = await request(app()).get('/fs/ls').query({ path: h.p(), page: 1, size: 100, hidden: 1 }).expect(200);
            expect(shown.body.total).toBe(12);
            expect(shown.body.items.map((e: { name: string }) => e.name)).toContain('.hidden');
            // unpaged: kind, sort and hidden apply only when given
            const unpaged = await request(app()).get('/fs/ls').query({ path: h.p(), hidden: 0, kind: 'file' }).expect(200);
            expect(unpaged.body.entries.map((e: { name: string }) => e.name)).not.toContain('.hidden');
        });

        it('ls-7: q is a case-insensitive part of the name, paged or not', async () => {
            const unpaged = await request(app()).get('/fs/ls').query({ path: h.p(), q: 'ZETA' }).expect(200);
            expect(unpaged.body.entries.map((e: { name: string }) => e.name)).toEqual(['Zeta.txt']);
            const paged = await request(app()).get('/fs/ls').query({ path: h.p(), q: 'dir', page: 1, size: 10 }).expect(200);
            expect(paged.body.total).toBe(2);
        });

        it('ls-8: a bad sort, dir, kind, hidden, page or size is 400 invalid_request; a missing path too; unknown path 404; a file 400', async () => {
            for (const query of [{ sort: 'colour' }, { dir: 'up' }, { kind: 'photo' }, { hidden: 'yes' }, { page: 0 }, { page: 1, size: 101 }, { page: 'x' }]) {
                const res = await request(app()).get('/fs/ls').query({ path: h.p(), ...query }).expect(400);
                expect(res.body.code).toBe('invalid_request');
            }
            expect((await request(app()).get('/fs/ls').expect(400)).body.code).toBe('invalid_request');
            expect((await request(app()).get('/fs/ls').query({ path: h.p('nope') }).expect(404)).body.code).toBe('not_found');
            expect((await request(app()).get('/fs/ls').query({ path: h.p('beta.md') }).expect(400)).body.code).toBe('not_a_directory');
        });
    });

    // ------------------------------------------------------------------ stat
    describe('stat and etag', () => {
        it('stat-1: a file has etag and mime and an ETag header; a folder has none', async () => {
            await h.put('a/pic.jpeg', 'jpegdata');
            const file = await request(app()).get('/fs/stat').query({ path: h.p('a/pic.jpeg') }).expect(200);
            expect(file.body).toMatchObject({ name: 'pic.jpeg', type: 'file', size: 8, mime: 'image/jpeg' });
            expect(file.body.etag).toMatch(/^[0-9A-Za-z._-]+$/);
            expect(file.headers.etag).toBe(`"${file.body.etag}"`);
            const dir = await request(app()).get('/fs/stat').query({ path: h.p('a') }).expect(200);
            expect(dir.body.type).toBe('directory');
            expect(dir.body.etag).toBeUndefined();
            expect(dir.body.mime).toBeUndefined();
            expect(dir.headers.etag ?? '').not.toMatch(/^"[0-9A-Za-z._-]+"$/);
        });

        it('stat-2: the etag is the same in ls, stat, cat and download, stable while unchanged, different after a change', async () => {
            await h.put('f.txt', 'one');
            const a = app();
            const first = (await request(a).get('/fs/stat').query({ path: h.p('f.txt') })).body.etag;
            const again = (await request(a).get('/fs/stat').query({ path: h.p('f.txt') })).body.etag;
            expect(again).toBe(first);
            const listed = (await request(a).get('/fs/ls').query({ path: h.p() })).body.entries.find((e: { name: string }) => e.name === 'f.txt');
            expect(listed.etag).toBe(first);
            expect((await request(a).get('/fs/cat').query({ path: h.p('f.txt') })).headers.etag).toBe(`"${first}"`);
            expect((await request(a).get('/fs/download').query({ path: h.p('f.txt') })).headers.etag).toBe(`"${first}"`);
            if (writable) {
                await h.put('f.txt', 'changed-longer');
                expect((await request(a).get('/fs/stat').query({ path: h.p('f.txt') })).body.etag).not.toBe(first);
            }
        });

        it('stat-3: a missing path is 404 not_found; no path is 400', async () => {
            expect((await request(app()).get('/fs/stat').query({ path: h.p('missing') }).expect(404)).body.code).toBe('not_found');
            expect((await request(app()).get('/fs/stat').expect(400)).body.code).toBe('invalid_request');
        });
    });

    // ------------------------------------------------------------------ cat
    describe('cat', () => {
        it('cat-1: a text file answers { content } with its ETag header', async () => {
            await h.put('t.txt', 'héllo\nwörld');
            const res = await request(app()).get('/fs/cat').query({ path: h.p('t.txt') }).expect(200);
            expect(res.body).toEqual({ content: 'héllo\nwörld' });
            expect(res.headers.etag).toMatch(/^"[0-9A-Za-z._-]+"$/);
        });

        it('cat-2: over maxTextBytes is 413 too_large (before reading); exactly the limit is fine', async () => {
            await h.put('big.txt', 'x'.repeat(101));
            await h.put('edge.txt', 'x'.repeat(100));
            const res = await request(app({ maxTextBytes: 100 })).get('/fs/cat').query({ path: h.p('big.txt') }).expect(413);
            expect(res.body).toMatchObject({ code: 'too_large', limit: 100 });
            await request(app({ maxTextBytes: 100 })).get('/fs/cat').query({ path: h.p('edge.txt') }).expect(200);
        });

        it('cat-3: bytes that are not valid UTF-8 are 415 not_text', async () => {
            await h.put('bin.dat', Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x81]));
            const res = await request(app()).get('/fs/cat').query({ path: h.p('bin.dat') }).expect(415);
            expect(res.body.code).toBe('not_text');
        });

        it('cat-4: a folder is 400 is_a_directory, a missing file 404, no path 400', async () => {
            await h.put('d/x.txt', 'x');
            expect((await request(app()).get('/fs/cat').query({ path: h.p('d') }).expect(400)).body.code).toBe('is_a_directory');
            expect((await request(app()).get('/fs/cat').query({ path: h.p('gone') }).expect(404)).body.code).toBe('not_found');
            expect((await request(app()).get('/fs/cat').expect(400)).body.code).toBe('invalid_request');
        });
    });

    // ------------------------------------------------------------------ download
    describe('download', () => {
        beforeEach(async () => {
            await h.put('r.txt', '0123456789');
            await h.put('all.bin', ALL_BYTES);
            await h.put('page.html', '<script>1</script>');
            await h.put('vector.svg', '<svg/>');
            await h.put('data.xml', '<a/>');
            await h.put('ünï "q".txt', 'u');
        });

        it('dl-1: 200 with the bytes, ETag, Accept-Ranges, Content-Length, Content-Type and an attachment disposition', async () => {
            const res = await getBytes(app(), `/fs/download?path=${encodeURIComponent(h.p('r.txt'))}`).expect(200);
            expect(res.body.toString()).toBe('0123456789');
            expect(res.headers['accept-ranges']).toBe('bytes');
            expect(res.headers['content-length']).toBe('10');
            expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
            expect(res.headers['content-disposition']).toBe('attachment; filename="r.txt"');
            expect(res.headers.etag).toMatch(/^"[0-9A-Za-z._-]+"$/);
            expect(res.headers['content-security-policy']).toBeUndefined();
        });

        it('dl-2: binary content comes back unchanged (all 256 byte values)', async () => {
            const res = await getBytes(app(), `/fs/download?path=${encodeURIComponent(h.p('all.bin'))}`).expect(200);
            expect(res.body.equals(ALL_BYTES)).toBe(true);
            expect(res.headers['content-type']).toBe('application/octet-stream');
        });

        it('dl-3: Range gives 206 with Content-Range: a-b, a-, -n, and an end past the size is clamped', async () => {
            const url = `/fs/download?path=${encodeURIComponent(h.p('r.txt'))}`;
            const ask = (range: string) => getBytes(app(), url, { Range: range });
            let res = await ask('bytes=2-4').expect(206);
            expect(res.body.toString()).toBe('234');
            expect(res.headers['content-range']).toBe('bytes 2-4/10');
            expect(res.headers['content-length']).toBe('3');
            res = await ask('bytes=7-').expect(206);
            expect(res.body.toString()).toBe('789');
            expect(res.headers['content-range']).toBe('bytes 7-9/10');
            res = await ask('bytes=-4').expect(206);
            expect(res.body.toString()).toBe('6789');
            res = await ask('bytes=8-999').expect(206);
            expect(res.body.toString()).toBe('89');
            expect(res.headers['content-range']).toBe('bytes 8-9/10');
            res = await ask('bytes=-999').expect(206);
            expect(res.body.toString()).toBe('0123456789');
            res = await ask('bytes=0-0').expect(206);
            expect(res.body.toString()).toBe('0');
        });

        it('dl-4: a range on binary data returns exactly those bytes', async () => {
            const res = await getBytes(app(), `/fs/download?path=${encodeURIComponent(h.p('all.bin'))}`, { Range: 'bytes=250-255' }).expect(206);
            expect(res.body.equals(ALL_BYTES.subarray(250))).toBe(true);
        });

        it('dl-5: a range that is not exactly one satisfiable range is 416 with Content-Range: bytes */size; another unit is ignored', async () => {
            const url = `/fs/download?path=${encodeURIComponent(h.p('r.txt'))}`;
            for (const range of ['bytes=10-', 'bytes=20-30', 'bytes=5-2', 'bytes=-0', 'bytes=0-1,3-4', 'bytes=abc', 'bytes=', 'bytes=1-2x', 'bytes= 1-2', 'bytes=1 -2', 'bytes=-', 'bytes=1-2-3', 'bytes=0x1-2', 'bytes=99999999999999999999-', 'nonsense']) {
                const res = await request(app()).get(url).set('Range', range).expect(416);
                expect(res.headers['content-range']).toBe('bytes */10');
                expect(res.body.code).toBe('range_not_satisfiable');
            }
            const other = await getBytes(app(), url, { Range: 'items=1-2' }).expect(200);
            expect(other.body.toString()).toBe('0123456789');
        });

        it('dl-6: If-None-Match with the etag (or *) is 304 without a body; another etag is 200', async () => {
            const url = `/fs/download?path=${encodeURIComponent(h.p('r.txt'))}`;
            const etag = (await request(app()).get(url)).headers.etag;
            const same = await request(app()).get(url).set('If-None-Match', etag).expect(304);
            expect(same.text ?? '').toBe('');
            expect(same.headers.etag).toBe(etag);
            await request(app()).get(url).set('If-None-Match', `W/${etag}`).expect(304);
            await request(app()).get(url).set('If-None-Match', '*').expect(304);
            await request(app()).get(url).set('If-None-Match', '"other"').expect(200);
            await request(app()).get(url).set('If-None-Match', `"other", ${etag}`).expect(304);
        });

        it('dl-7: If-Range with the etag keeps the range; another value gives the whole file', async () => {
            const url = `/fs/download?path=${encodeURIComponent(h.p('r.txt'))}`;
            const etag = (await request(app()).get(url)).headers.etag;
            const kept = await getBytes(app(), url, { Range: 'bytes=0-1', 'If-Range': etag }).expect(206);
            expect(kept.body.toString()).toBe('01');
            const whole = await getBytes(app(), url, { Range: 'bytes=0-1', 'If-Range': '"stale"' }).expect(200);
            expect(whole.body.toString()).toBe('0123456789');
            const weak = await getBytes(app(), url, { Range: 'bytes=0-1', 'If-Range': `W/${etag}` }).expect(200);
            expect(weak.body.toString()).toBe('0123456789');
        });

        it('dl-8: inline=1 is Content-Disposition: inline with nosniff and the sandbox policy, for every type; without it an attachment', async () => {
            for (const name of ['page.html', 'vector.svg', 'data.xml', 'r.txt']) {
                const url = `/fs/download?path=${encodeURIComponent(h.p(name))}`;
                const inline = await request(app()).get(`${url}&inline=1`).expect(200);
                expect(inline.headers['content-disposition']).toBe('inline');
                expect(inline.headers['x-content-type-options']).toBe('nosniff');
                expect(inline.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
                const attachment = await request(app()).get(url).expect(200);
                expect(attachment.headers['content-disposition']).toMatch(/^attachment; filename="/);
                expect(attachment.headers['content-security-policy']).toBeUndefined();
                const zero = await request(app()).get(`${url}&inline=0`).expect(200);
                expect(zero.headers['content-disposition']).toMatch(/^attachment/);
            }
        });

        it('dl-8b: an inline PDF has the same policy without `sandbox`; every other inline type keeps it; attachment=1 forces a download', async () => {
            await h.put('doc.pdf', '%PDF-1.4');
            await h.put('doc.PDF', '%PDF-1.4');
            for (const name of ['doc.pdf', 'doc.PDF']) {
                const inline = await request(app()).get(`/fs/download?path=${encodeURIComponent(h.p(name))}&inline=1`).expect(200);
                expect(inline.headers['content-type']).toBe('application/pdf');
                expect(inline.headers['content-disposition']).toBe('inline');
                expect(inline.headers['x-content-type-options']).toBe('nosniff');
                expect(inline.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'");
            }
            const forced = await request(app()).get(`/fs/download?path=${encodeURIComponent(h.p('doc.pdf'))}&inline=1&attachment=1`).expect(200);
            expect(forced.headers['content-disposition']).toMatch(/^attachment/);
            expect(forced.headers['content-security-policy']).toBeUndefined();
        });

        it('dl-9: a name that is not plain ASCII also has filename*; a folder is 400; a missing file 404', async () => {
            const res = await request(app()).get(`/fs/download?path=${encodeURIComponent(h.p('ünï "q".txt'))}`).expect(200);
            expect(res.headers['content-disposition']).toBe(`attachment; filename="_n_ _q_.txt"; filename*=UTF-8''%C3%BCn%C3%AF%20%22q%22.txt`);
            await h.put('dd/x', 'x');
            expect((await request(app()).get('/fs/download').query({ path: h.p('dd') }).expect(400)).body.code).toBe('is_a_directory');
            expect((await request(app()).get('/fs/download').query({ path: h.p('nope') }).expect(404)).body.code).toBe('not_found');
            expect((await request(app()).get('/fs/download').expect(400)).body.code).toBe('invalid_request');
        });
    });

    // ------------------------------------------------------------------ search
    describe('search', () => {
        beforeEach(async () => {
            await h.put('docs/Report.txt', 'r');
            await h.put('docs/deep/er/report-final.md', 'r');
            await h.put('docs/other.txt', 'o');
            await h.put('REPORTS/a.txt', 'a');
            await h.put('misc/x', 'x');
        });

        it('search-1: finds entries below the path by a case-insensitive part of the name, with full paths, pages and truncated', async () => {
            const res = await request(app()).get('/fs/search').query({ path: h.p(), q: 'report' }).expect(200);
            expect(res.body.truncated).toBe(false);
            expect(res.body.total).toBe(3);
            expect(res.body.items.map((e: { path: string }) => e.path)).toEqual([h.p('docs/deep/er/report-final.md'), h.p('docs/Report.txt'), h.p('REPORTS')].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)));
            const first = res.body.items.find((e: { name: string }) => e.name === 'Report.txt');
            expect(first).toMatchObject({ type: 'file', size: 1, mime: 'text/plain' });
            expect(first.etag).toMatch(/^[0-9A-Za-z._-]+$/);
            const page = await request(app()).get('/fs/search').query({ path: h.p(), q: 'report', page: 2, size: 2 }).expect(200);
            expect(page.body.items).toHaveLength(1);
            expect(page.body.total).toBe(3);
        });

        it('search-2: maxVisited stops the walk and says truncated: true', async () => {
            const res = await request(app({ maxVisited: 3 })).get('/fs/search').query({ path: h.p(), q: 'report' }).expect(200);
            expect(res.body.truncated).toBe(true);
            expect(res.body.total).toBeLessThanOrEqual(3);
        });

        it('search-3: no q is 400, no path 400, an unknown root 404', async () => {
            expect((await request(app()).get('/fs/search').query({ path: h.p() }).expect(400)).body.code).toBe('invalid_request');
            expect((await request(app()).get('/fs/search').query({ q: 'x' }).expect(400)).body.code).toBe('invalid_request');
            expect((await request(app()).get('/fs/search').query({ path: h.p('nope'), q: 'x' }).expect(404)).body.code).toBe('not_found');
        });

        it('search-4: a search below a folder stays below it', async () => {
            const res = await request(app()).get('/fs/search').query({ path: h.p('docs'), q: 'report' }).expect(200);
            expect(res.body.items.map((e: { name: string }) => e.name).sort()).toEqual(['Report.txt', 'report-final.md']);
        });
    });

    if (!writable) {
        // ------------------------------------------------------------------ read-only
        it('ro-1: every change is 403 forbidden and changes nothing; reads, ranges and search still work', async () => {
            await h.put('keep.txt', 'keep');
            await h.put('dest/x.txt', 'x');
            const a = app();
            const etag = (await request(a).get('/fs/stat').query({ path: h.p('keep.txt') })).body.etag;
            const refused = [
                await request(a).put('/fs/write').query({ path: h.p('keep.txt') }).set('If-Match', `"${etag}"`).send('new'),
                await request(a).put('/fs/write').query({ path: h.p('new.txt') }).set('If-None-Match', '*').send('new'),
                await request(a).post('/fs/mkdir').send({ path: h.p('d') }),
                await request(a).post('/fs/rename').send({ path: h.p('keep.txt'), name: 'x.txt' }),
                await request(a).post('/fs/move').send({ from: [h.p('keep.txt')], to: h.p('dest') }),
                await request(a).post('/fs/copy').send({ from: [h.p('keep.txt')], to: h.p() }),
                await request(a).delete('/fs/rm').query({ path: h.p('keep.txt') }),
                await request(a).post('/fs/upload').field('path', h.p()).field('conflict', 'fail').attach('file', Buffer.from('x'), 'u.txt'),
            ];
            expect(refused[0].status).toBe(403);
            expect(refused[0].body.code).toBe('forbidden');
            expect(refused[1].status).toBe(403);
            expect(refused[2].status).toBe(403);
            // batch answers: every item failed with forbidden, so the status is the first error's
            expect(refused[3].status).toBe(403);
            expect(refused[4].status).toBe(403);
            expect(refused[4].body.results[0].code).toBe('forbidden');
            expect(refused[5].status).toBe(403);
            expect(refused[6].status).toBe(403);
            expect(refused[7].status).toBe(403);
            expect(refused[7].body.results[0].code).toBe('forbidden');
            expect((await request(a).get('/fs/cat').query({ path: h.p('keep.txt') })).body.content).toBe('keep');
            expect((await getBytes(a, `/fs/download?path=${encodeURIComponent(h.p('keep.txt'))}`, { Range: 'bytes=1-2' })).body.toString()).toBe('ee');
            expect((await request(a).get('/fs/search').query({ path: h.p(), q: 'keep' })).body.total).toBe(1);
            expect((await request(a).get('/fs/ls').query({ path: h.p() })).body.entries).toHaveLength(2);
        });
        return;
    }

    // ------------------------------------------------------------------ write
    describe('write', () => {
        it('write-1: neither If-Match nor If-None-Match is 428 precondition_required and writes nothing', async () => {
            const res = await request(app()).put('/fs/write').query({ path: h.p('n.txt') }).set('Content-Type', 'application/octet-stream').send(Buffer.from('x')).expect(428);
            expect(res.body.code).toBe('precondition_required');
            expect(await h.provider.exists(h.p('n.txt'))).toBe(false);
        });

        it('write-2: If-None-Match: * creates a file from raw bytes (all 256 values) and answers { etag, size, modified } with an ETag header', async () => {
            const res = await request(app()).put('/fs/write').query({ path: h.p('new.bin') }).set('If-None-Match', '*').set('Content-Type', 'application/octet-stream').send(ALL_BYTES).expect(200);
            expect(res.body).toMatchObject({ size: 256 });
            expect(res.body.etag).toMatch(/^[0-9A-Za-z._-]+$/);
            expect(typeof res.body.modified).toBe('string');
            expect(res.headers.etag).toBe(`"${res.body.etag}"`);
            const back = await getBytes(app(), `/fs/download?path=${encodeURIComponent(h.p('new.bin'))}`).expect(200);
            expect(back.body.equals(ALL_BYTES)).toBe(true);
            expect((await request(app()).get('/fs/stat').query({ path: h.p('new.bin') })).body.etag).toBe(res.body.etag);
        });

        it('write-parents: a write or an upload to a path whose parent folders are missing creates them (every storage)', async () => {
            const res = await request(app()).put('/fs/write').query({ path: h.p('np/q/new.txt') }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('hello');
            expect(res.status).toBe(200);
            expect(await h.provider.readFile(h.p('np/q/new.txt'))).toBe('hello');
            expect((await h.provider.stat(h.p('np/q'))).type).toBe('directory');
            const legacy = await request(app()).post('/fs/upload').field('path', h.p('up/r/legacy.txt')).attach('file', Buffer.from('L'), 'legacy.txt');
            expect(legacy.status).toBe(200);
            expect(await h.provider.readFile(h.p('up/r/legacy.txt'))).toBe('L');
            const rel = await request(app()).post('/fs/upload').field('path', h.p()).field('relativePath', 'nu/v/rel.txt').attach('file', Buffer.from('R'), 'rel.txt');
            expect(rel.status).toBe(200);
            expect(await h.provider.readFile(h.p('nu/v/rel.txt'))).toBe('R');
        });

        it('write-3: If-None-Match: * on an existing file is 409 exists and leaves it unchanged', async () => {
            await h.put('e.txt', 'orig');
            const res = await request(app()).put('/fs/write').query({ path: h.p('e.txt') }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('new').expect(409);
            expect(res.body.code).toBe('exists');
            expect(await h.provider.readFile(h.p('e.txt'))).toBe('orig');
        });

        it('write-4: If-Match with the current etag overwrites (raw or JSON { content }) and the etag changes', async () => {
            await h.put('o.txt', 'v1');
            const a = app();
            const e1 = (await request(a).get('/fs/stat').query({ path: h.p('o.txt') })).body.etag;
            const second = await request(a).put('/fs/write').query({ path: h.p('o.txt') }).set('If-Match', `"${e1}"`).set('Content-Type', 'application/octet-stream').send(Buffer.from('version-2')).expect(200);
            expect(second.body.etag).not.toBe(e1);
            expect(second.body.size).toBe(9);
            expect(await h.provider.readFile(h.p('o.txt'))).toBe('version-2');
            const third = await request(a).put('/fs/write').query({ path: h.p('o.txt') }).set('If-Match', `"${second.body.etag}"`).send({ content: 'json body ✓' }).expect(200);
            expect(third.body.size).toBe(Buffer.byteLength('json body ✓'));
            expect(await h.provider.readFile(h.p('o.txt'))).toBe('json body ✓');
        });

        it('write-5: a stale If-Match is 412 conflict with the current etag and the file is untouched', async () => {
            await h.put('s.txt', 'v1');
            const a = app();
            const e1 = (await request(a).get('/fs/stat').query({ path: h.p('s.txt') })).body.etag;
            await h.put('s.txt', 'changed-by-someone');
            const current = (await request(a).get('/fs/stat').query({ path: h.p('s.txt') })).body.etag;
            const res = await request(a).put('/fs/write').query({ path: h.p('s.txt') }).set('If-Match', `"${e1}"`).send('mine').set('Content-Type', 'text/plain').expect(412);
            expect(res.body).toMatchObject({ code: 'conflict', etag: current });
            expect(await h.provider.readFile(h.p('s.txt'))).toBe('changed-by-someone');
        });

        it('write-6: If-Match on a file that is gone is 412 conflict with etag null', async () => {
            const res = await request(app()).put('/fs/write').query({ path: h.p('gone.txt') }).set('If-Match', '"abc"').set('Content-Type', 'text/plain').send('x').expect(412);
            expect(res.body).toMatchObject({ code: 'conflict', etag: null });
            expect(await h.provider.exists(h.p('gone.txt'))).toBe(false);
        });

        it('write-7: over maxUploadBytes is 413 too_large and writes nothing', async () => {
            const res = await request(app({ maxUploadBytes: 100 })).put('/fs/write').query({ path: h.p('big') }).set('If-None-Match', '*').set('Content-Type', 'application/octet-stream').send(Buffer.alloc(101, 1)).expect(413);
            expect(res.body).toMatchObject({ code: 'too_large', limit: 100 });
            expect(await h.provider.exists(h.p('big'))).toBe(false);
            await request(app({ maxUploadBytes: 100 })).put('/fs/write').query({ path: h.p('ok') }).set('If-None-Match', '*').set('Content-Type', 'application/octet-stream').send(Buffer.alloc(100, 1)).expect(200);
        });

        it('write-8: a bad file name is 400 invalid_name', async () => {
            for (const name of ['trailing.', ' lead', 'trail ', 'a\\b', '..']) {
                const res = await request(app()).put('/fs/write').query({ path: `${h.p()}/${name}`.replace('//', '/') }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('x');
                expect(res.status, name).toBe(400);
                expect(res.body.code, name).toBe('invalid_name');
            }
        });

        it('write-9: a JSON body without content is 400 invalid_request; a folder target 400 is_a_directory; two If-Match values 400', async () => {
            expect((await request(app()).put('/fs/write').query({ path: h.p('j.txt') }).set('If-None-Match', '*').send({ other: 1 }).expect(400)).body.code).toBe('invalid_request');
            await h.put('dir/x', 'x');
            expect((await request(app()).put('/fs/write').query({ path: h.p('dir') }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('x').expect(400)).body.code).toBe('is_a_directory');
            expect((await request(app()).put('/fs/write').query({ path: h.p('x.txt') }).set('If-Match', '"a", "b"').set('Content-Type', 'text/plain').send('x').expect(400)).body.code).toBe('invalid_request');
            expect((await request(app()).put('/fs/write').set('If-None-Match', '*').send('x').expect(400)).body.code).toBe('invalid_request');
        });

        it('write-10: two writers with the same If-Match: one wins (200), the other gets 412 conflict', async () => {
            await h.put('race.txt', 'v1');
            const a = app();
            const e1 = (await request(a).get('/fs/stat').query({ path: h.p('race.txt') })).body.etag;
            const send = (body: string) => request(a).put('/fs/write').query({ path: h.p('race.txt') }).set('If-Match', `"${e1}"`).set('Content-Type', 'text/plain').send(body);
            const results = await Promise.all([send('writer-one'), send('writer-two-longer')]);
            expect(results.map((r) => r.status).sort()).toEqual([200, 412]);
        });

        it('write-11: the etag in If-Match may be quoted, weak (W/) or bare', async () => {
            await h.put('q.txt', 'v1');
            const a = app();
            let etag = (await request(a).get('/fs/stat').query({ path: h.p('q.txt') })).body.etag;
            for (const form of [(e: string) => `"${e}"`, (e: string) => `W/"${e}"`, (e: string) => e]) {
                const res = await request(a).put('/fs/write').query({ path: h.p('q.txt') }).set('If-Match', form(etag)).set('Content-Type', 'text/plain').send(`v${Math.random()}-${'x'.repeat(Math.floor(Math.random() * 50))}`).expect(200);
                etag = res.body.etag;
            }
        });
    });

    // ------------------------------------------------------------------ mkdir
    it('mkdir-1: creates folders and parents and answers { path }; a bad final name is 400 invalid_name', async () => {
        const res = await request(app()).post('/fs/mkdir').send({ path: h.p('a/b/c') }).expect(200);
        expect(res.body).toEqual({ path: h.p('a/b/c') });
        expect((await h.provider.stat(h.p('a/b/c'))).type).toBe('directory');
        expect((await request(app()).post('/fs/mkdir').send({ path: h.p('x/bad.') }).expect(400)).body.code).toBe('invalid_name');
        expect((await request(app()).post('/fs/mkdir').send({}).expect(400)).body.code).toBe('invalid_request');
    });

    // ------------------------------------------------------------------ rename
    describe('rename', () => {
        it('rename-1: gives a file or folder a new name in the same folder', async () => {
            await h.put('docs/a.txt', 'a');
            await h.put('docs/sub/x.txt', 'x');
            const file = await request(app()).post('/fs/rename').send({ path: h.p('docs/a.txt'), name: 'b.txt' }).expect(200);
            expect(file.body).toEqual({ path: h.p('docs/b.txt') });
            expect(await h.provider.exists(h.p('docs/a.txt'))).toBe(false);
            expect(await h.provider.readFile(h.p('docs/b.txt'))).toBe('a');
            await request(app()).post('/fs/rename').send({ path: h.p('docs/sub'), name: 'renamed' }).expect(200);
            expect(await h.provider.readFile(h.p('docs/renamed/x.txt'))).toBe('x');
            // the same name is a no-op
            await request(app()).post('/fs/rename').send({ path: h.p('docs/b.txt'), name: 'b.txt' }).expect(200);
        });

        it('rename-2: a taken name is 409 exists; a missing path 404', async () => {
            await h.put('a.txt', 'a');
            await h.put('b.txt', 'b');
            const res = await request(app()).post('/fs/rename').send({ path: h.p('a.txt'), name: 'b.txt' }).expect(409);
            expect(res.body.code).toBe('exists');
            expect(await h.provider.readFile(h.p('b.txt'))).toBe('b');
            expect((await request(app()).post('/fs/rename').send({ path: h.p('zzz'), name: 'q' }).expect(404)).body.code).toBe('not_found');
        });

        it('name-255: a name of 255 ASCII characters (legal) can be written, uploaded and made as a folder on every storage', async () => {
            if (kind === 'read-only') return;
            const name = 'n'.repeat(251) + '.txt';
            expect(name.length).toBe(255);
            const a = app();
            const created = await request(a).put('/fs/write').query({ path: h.p(name) }).set('If-None-Match', '*').send('hello');
            expect([created.status, created.body.code]).toEqual([200, undefined]);
            expect((await request(a).get('/fs/cat').query({ path: h.p(name) }).expect(200)).body.content).toBe('hello');
            await request(a).put('/fs/write').query({ path: h.p(name) }).set('If-Match', String(created.headers.etag)).send('again').expect(200);
            const up = await request(a).post('/fs/upload').field('path', h.p('upl/' + 'u'.repeat(251) + '.txt')).attach('file', Buffer.from('up'), 'u.txt');
            expect(up.status, JSON.stringify(up.body)).toBe(200);
            const made = await request(a).post('/fs/mkdir').send({ path: h.p('d'.repeat(255)) });
            expect([made.status, made.body.code]).toEqual([200, undefined]);
            const listed = (await request(a).get('/fs/ls').query({ path: h.p() }).expect(200)).body.entries.map((e: { name: string }) => e.name);
            expect(listed).toEqual(expect.arrayContaining([name, 'd'.repeat(255)]));
            const uploaded = (await request(a).get('/fs/ls').query({ path: h.p('upl') }).expect(200)).body.entries.map((e: { name: string }) => e.name);
            expect(uploaded).toContain('u'.repeat(251) + '.txt');
            // no temp file is left beside them
            expect(listed.filter((n: string) => n.endsWith('.qdtmp'))).toEqual([]);
        });

        it('rename-3: the name rules: 1-255 code points, no / \\ NUL or control, not . or .., no leading or trailing space, no trailing dot', async () => {
            await h.put('a.txt', 'a');
            const bad = ['', '.', '..', 'a/b', 'a\\b', 'a\u0000b', 'a\u0007b', 'a\nb', 'a\u007fb', ' lead', 'trail ', 'dot.', 'x'.repeat(256), '😀'.repeat(256)];
            for (const name of bad) {
                const res = await request(app()).post('/fs/rename').send({ path: h.p('a.txt'), name });
                expect(res.status, JSON.stringify(name)).toBe(400);
                expect(res.body.code, JSON.stringify(name)).toBe('invalid_name');
            }
            expect((await request(app()).post('/fs/rename').send({ path: h.p('a.txt') }).expect(400)).body.code).toBe('invalid_request');
            for (const name of ['x'.repeat(255), 'with space.txt', '.dotfile', 'ünï.txt']) {
                await request(app()).post('/fs/rename').send({ path: h.p('a.txt'), name }).expect(200);
                await request(app()).post('/fs/rename').send({ path: `${h.p()}/${name}`.replace('//', '/'), name: 'a.txt' }).expect(200);
            }
            // 100 emoji are 100 code points (within the contract) and 400 bytes: Linux refuses that name as too long (255 BYTES), macOS takes it. The OS storage answers 200 or the 400 of an invalid
            // name, never a 500, and a refused rename leaves the file where it was; the other storages take it
            const long = '😀'.repeat(100);
            const res = await request(app()).post('/fs/rename').send({ path: h.p('a.txt'), name: long });
            if (kind === 'os' && res.status === 400) {
                expect(res.body.code).toBe('invalid_name');
                expect(fs.existsSync(path.join(h.dir!, 'a.txt'))).toBe(true);
            } else {
                expect(res.status).toBe(200);
                await request(app()).post('/fs/rename').send({ path: `${h.p()}/${long}`.replace('//', '/'), name: 'a.txt' }).expect(200);
            }
        });
    });

    // ------------------------------------------------------------------ move
    describe('move', () => {
        beforeEach(async () => {
            await h.put('src/a.txt', 'a');
            await h.put('src/b.txt', 'b');
            await h.put('src/folder/inner.txt', 'inner');
            await h.put('dest/keep.txt', 'k');
        });

        it('move-1: moves files and folders into a folder; per item results { from, path }', async () => {
            const res = await request(app()).post('/fs/move').send({ from: [h.p('src/a.txt'), h.p('src/folder')], to: h.p('dest') }).expect(200);
            expect(res.body.results).toEqual([
                { from: h.p('src/a.txt'), path: h.p('dest/a.txt') },
                { from: h.p('src/folder'), path: h.p('dest/folder') },
            ]);
            expect(await h.provider.exists(h.p('src/a.txt'))).toBe(false);
            expect(await h.provider.readFile(h.p('dest/folder/inner.txt'))).toBe('inner');
            expect(await h.provider.readFile(h.p('dest/a.txt'))).toBe('a');
        });

        it('move-2: some items failing is still 200 with the error on the item; all failing is the first error\'s status', async () => {
            const some = await request(app()).post('/fs/move').send({ from: [h.p('src/nope.txt'), h.p('src/b.txt')], to: h.p('dest') }).expect(200);
            expect(some.body.results[0]).toMatchObject({ from: h.p('src/nope.txt'), code: 'not_found' });
            expect(some.body.results[0].error).toEqual(expect.any(String));
            expect(some.body.results[1]).toEqual({ from: h.p('src/b.txt'), path: h.p('dest/b.txt') });
            const none = await request(app()).post('/fs/move').send({ from: [h.p('src/nope.txt'), h.p('src/nope2.txt')], to: h.p('dest') }).expect(404);
            expect(none.body.results.map((r: { code: string }) => r.code)).toEqual(['not_found', 'not_found']);
        });

        it('move-3: a folder into itself or below itself is invalid_target (400)', async () => {
            const itself = await request(app()).post('/fs/move').send({ from: [h.p('src/folder')], to: h.p('src/folder') }).expect(400);
            expect(itself.body.results[0].code).toBe('invalid_target');
            await h.put('src/folder/deep/x', 'x');
            const below = await request(app()).post('/fs/move').send({ from: [h.p('src/folder')], to: h.p('src/folder/deep') }).expect(400);
            expect(below.body.results[0].code).toBe('invalid_target');
            expect(await h.provider.exists(h.p('src/folder/inner.txt'))).toBe(true);
        });

        it('move-4: a name clash is 409 exists on the item; overwrite replaces; the same folder is a no-op', async () => {
            await h.put('dest/a.txt', 'old');
            const clash = await request(app()).post('/fs/move').send({ from: [h.p('src/a.txt')], to: h.p('dest') }).expect(409);
            expect(clash.body.results[0].code).toBe('exists');
            expect(await h.provider.readFile(h.p('dest/a.txt'))).toBe('old');
            await request(app()).post('/fs/move').send({ from: [h.p('src/a.txt')], to: h.p('dest'), overwrite: true }).expect(200);
            expect(await h.provider.readFile(h.p('dest/a.txt'))).toBe('a');
            expect(await h.provider.exists(h.p('src/a.txt'))).toBe(false);
            const same = await request(app()).post('/fs/move').send({ from: [h.p('src/b.txt')], to: h.p('src') }).expect(200);
            expect(same.body.results[0]).toEqual({ from: h.p('src/b.txt'), path: h.p('src/b.txt') });
            expect(await h.provider.readFile(h.p('src/b.txt'))).toBe('b');
        });

        it('move-5: a missing target folder is 404, a file as target 400 not_a_directory, a bad body 400 invalid_request', async () => {
            expect((await request(app()).post('/fs/move').send({ from: [h.p('src/a.txt')], to: h.p('nowhere') }).expect(404)).body.code).toBe('not_found');
            expect((await request(app()).post('/fs/move').send({ from: [h.p('src/a.txt')], to: h.p('src/b.txt') }).expect(400)).body.code).toBe('not_a_directory');
            for (const body of [{}, { from: [], to: h.p('dest') }, { from: 'x', to: h.p('dest') }, { from: [h.p('src/a.txt')] }, { from: [1], to: h.p('dest') }]) {
                expect((await request(app()).post('/fs/move').send(body).expect(400)).body.code).toBe('invalid_request');
            }
        });
    });

    // ------------------------------------------------------------------ copy
    describe('copy', () => {
        beforeEach(async () => {
            await h.put('src/a.txt', 'a');
            await h.put('src/.env', 'e');
            await h.put('src/docs/inner.txt', 'inner');
        });

        it('copy-1: copies files and folders into a folder and keeps the source', async () => {
            await h.provider.mkdir(h.p('dest'), true);
            const res = await request(app()).post('/fs/copy').send({ from: [h.p('src/a.txt'), h.p('src/docs')], to: h.p('dest') }).expect(200);
            expect(res.body.results).toEqual([
                { from: h.p('src/a.txt'), path: h.p('dest/a.txt') },
                { from: h.p('src/docs'), path: h.p('dest/docs') },
            ]);
            expect(await h.provider.readFile(h.p('src/a.txt'))).toBe('a');
            expect(await h.provider.readFile(h.p('dest/docs/inner.txt'))).toBe('inner');
        });

        it('copy-2: a name clash without overwrite gets " (2)", " (3)" before the extension (folders: after the name; a leading dot is no extension)', async () => {
            await h.provider.mkdir(h.p('src'), true);
            const twice = async (item: string) => {
                const results = [];
                for (let i = 0; i < 2; i++) results.push((await request(app()).post('/fs/copy').send({ from: [item], to: h.p('src') }).expect(200)).body.results[0].path);
                return results;
            };
            expect(await twice(h.p('src/a.txt'))).toEqual([h.p('src/a (2).txt'), h.p('src/a (3).txt')]);
            expect(await twice(h.p('src/docs'))).toEqual([h.p('src/docs (2)'), h.p('src/docs (3)')]);
            expect(await twice(h.p('src/.env'))).toEqual([h.p('src/.env (2)'), h.p('src/.env (3)')]);
            expect(await h.provider.readFile(h.p('src/a (3).txt'))).toBe('a');
        });

        it('copy-3: overwrite replaces the file at the destination', async () => {
            await h.put('dest/a.txt', 'old');
            const res = await request(app()).post('/fs/copy').send({ from: [h.p('src/a.txt')], to: h.p('dest'), overwrite: true }).expect(200);
            expect(res.body.results[0].path).toBe(h.p('dest/a.txt'));
            expect(await h.provider.readFile(h.p('dest/a.txt'))).toBe('a');
        });

        it('copy-4: a folder into itself or below itself is invalid_target (400); a missing source is 404', async () => {
            expect((await request(app()).post('/fs/copy').send({ from: [h.p('src/docs')], to: h.p('src/docs') }).expect(400)).body.results[0].code).toBe('invalid_target');
            expect((await request(app()).post('/fs/copy').send({ from: [h.p('src')], to: h.p('src/docs') }).expect(400)).body.results[0].code).toBe('invalid_target');
            expect((await request(app()).post('/fs/copy').send({ from: [h.p('nope')], to: h.p('src') }).expect(404)).body.results[0].code).toBe('not_found');
        });
    });

    // ------------------------------------------------------------------ rm
    describe('rm', () => {
        beforeEach(async () => {
            await h.put('d/a.txt', 'a');
            await h.put('d/sub/b.txt', 'b');
            await h.put('solo.txt', 's');
        });

        it('rm-1: DELETE /rm deletes a file or a whole folder (recursive by default) and answers { deleted }', async () => {
            expect((await request(app()).delete('/fs/rm').query({ path: h.p('solo.txt') }).expect(200)).body).toEqual({ deleted: h.p('solo.txt') });
            await request(app()).delete('/fs/rm').query({ path: h.p('d') }).expect(200);
            expect(await h.provider.exists(h.p('d'))).toBe(false);
            expect((await request(app()).delete('/fs/rm').query({ path: h.p('d') }).expect(404)).body.code).toBe('not_found');
            expect((await request(app()).delete('/fs/rm').expect(400)).body.code).toBe('invalid_request');
        });

        it('rm-2: recursive=0 refuses a folder with content (400 is_a_directory)', async () => {
            const res = await request(app()).delete('/fs/rm').query({ path: h.p('d'), recursive: 0 }).expect(400);
            expect(res.body.code).toBe('is_a_directory');
            expect(await h.provider.exists(h.p('d/a.txt'))).toBe(true);
        });

        it('rm-3: POST /rm deletes several with per item results; some failing is 200, all failing the first error\'s status', async () => {
            const some = await request(app()).post('/fs/rm').send({ paths: [h.p('solo.txt'), h.p('nope'), h.p('d')] }).expect(200);
            expect(some.body.results[0]).toEqual({ from: h.p('solo.txt'), path: h.p('solo.txt'), deleted: true });
            expect(some.body.results[1]).toMatchObject({ from: h.p('nope'), code: 'not_found' });
            expect(some.body.results[2]).toMatchObject({ deleted: true });
            expect(await h.provider.exists(h.p('d'))).toBe(false);
            await request(app()).post('/fs/rm').send({ paths: [h.p('nope')] }).expect(404);
            await request(app()).post('/fs/rm').send({ paths: [] }).expect(400);
        });
    });

    // ------------------------------------------------------------------ upload
    describe('upload', () => {
        beforeEach(async () => {
            await h.provider.mkdir(h.p('up'), true);
        });

        it('up-1: the form of before: one file, path is the file\'s own path, replaces what is there, answers { path, size }', async () => {
            await h.put('up/old.bin', 'old');
            const res = await request(app()).post('/fs/upload').field('path', h.p('up/old.bin')).attach('file', ALL_BYTES, 'ignored.bin').expect(200);
            expect(res.body).toEqual({ path: h.p('up/old.bin'), size: 256 });
            const back = await getBytes(app(), `/fs/download?path=${encodeURIComponent(h.p('up/old.bin'))}`).expect(200);
            expect(back.body.equals(ALL_BYTES)).toBe(true);
        });

        it('up-2: several files into a folder: per file results; the default conflict is fail (that file: 409 exists, the others still go)', async () => {
            const send = () => request(app()).post('/fs/upload').field('path', h.p('up')).attach('file', Buffer.from('one'), 'a.txt').attach('file', Buffer.from('two'), 'b.txt');
            const first = await send().expect(200);
            expect(first.body.results).toEqual([
                { from: 'a.txt', path: h.p('up/a.txt'), size: 3, etag: expect.stringMatching(/^[0-9A-Za-z._-]+$/) },
                { from: 'b.txt', path: h.p('up/b.txt'), size: 3, etag: expect.stringMatching(/^[0-9A-Za-z._-]+$/) },
            ]);
            const again = await send().expect(409);
            expect(again.body.results.map((r: { code: string }) => r.code)).toEqual(['exists', 'exists']);
            const partial = await request(app()).post('/fs/upload').field('path', h.p('up')).attach('file', Buffer.from('x'), 'a.txt').attach('file', Buffer.from('y'), 'c.txt').expect(200);
            expect(partial.body.results[0].code).toBe('exists');
            expect(partial.body.results[1].path).toBe(h.p('up/c.txt'));
            expect(await h.provider.readFile(h.p('up/a.txt'))).toBe('one');
        });

        it('up-3: conflict=replace overwrites; conflict=rename adds " (2)" before the extension', async () => {
            await h.put('up/a.txt', 'old');
            const replaced = await request(app()).post('/fs/upload').field('path', h.p('up')).field('conflict', 'replace').attach('file', Buffer.from('new'), 'a.txt').expect(200);
            expect(replaced.body.results[0].path).toBe(h.p('up/a.txt'));
            expect(await h.provider.readFile(h.p('up/a.txt'))).toBe('new');
            const renamed = await request(app()).post('/fs/upload').field('path', h.p('up')).field('conflict', 'rename').attach('file', Buffer.from('third'), 'a.txt').expect(200);
            expect(renamed.body.results[0]).toMatchObject({ from: 'a.txt', path: h.p('up/a (2).txt') });
            expect(await h.provider.readFile(h.p('up/a (2).txt'))).toBe('third');
            expect(await h.provider.readFile(h.p('up/a.txt'))).toBe('new');
        });

        it('up-4: relativePath (once per file, in order) creates the folders; each segment follows the name rules', async () => {
            const res = await request(app()).post('/fs/upload').field('path', h.p('up')).field('relativePath', 'pics/2026/a.png').field('relativePath', 'pics/b.png')
                .attach('file', Buffer.from('A'), 'a.png').attach('file', Buffer.from('B'), 'b.png').expect(200);
            expect(res.body.results.map((r: { path: string }) => r.path)).toEqual([h.p('up/pics/2026/a.png'), h.p('up/pics/b.png')]);
            expect(res.body.results[0].from).toBe('pics/2026/a.png');
            expect(await h.provider.readFile(h.p('up/pics/2026/a.png'))).toBe('A');
            for (const bad of ['../x.png', 'a/../x.png', './x.png', '/abs/x.png', 'a//x.png', 'a/ b/x.png', 'a/b./x.png', 'a\\b.png', 'dir/', 'a/\u0000/x.png']) {
                const r = await request(app()).post('/fs/upload').field('path', h.p('up')).field('relativePath', bad).attach('file', Buffer.from('z'), 'z.png');
                expect(r.status, bad).toBe(400);
                expect(r.body.results[0].code, bad).toBe('invalid_name');
            }
            expect(await h.provider.exists(h.p('x.png'))).toBe(false);
        });

        it('up-5: relativePath given for only some files is 400 invalid_request', async () => {
            const res = await request(app()).post('/fs/upload').field('path', h.p('up')).field('relativePath', 'a/x.png').attach('file', Buffer.from('1'), 'x.png').attach('file', Buffer.from('2'), 'y.png').expect(400);
            expect(res.body.code).toBe('invalid_request');
        });

        it('up-6: more files than maxUploadFiles is 400 too_many_files; a file over maxUploadBytes is 413 too_large; nothing is written', async () => {
            const many = await request(app({ maxUploadFiles: 2 })).post('/fs/upload').field('path', h.p('up')).attach('file', Buffer.from('1'), '1.txt').attach('file', Buffer.from('2'), '2.txt').attach('file', Buffer.from('3'), '3.txt').expect(400);
            expect(many.body.code).toBe('too_many_files');
            const big = await request(app({ maxUploadBytes: 4 })).post('/fs/upload').field('path', h.p('up')).attach('file', Buffer.from('ok'), 'ok.txt').attach('file', Buffer.from('toolarge'), 'big.txt').expect(413);
            expect(big.body.code).toBe('too_large');
            expect((await h.provider.list(h.p('up'))).length).toBe(0);
        });

        it('up-7: a missing folder is 404, a file as folder 400 not_a_directory, a bad conflict 400, no path 400, no file 400, a file name that breaks the rules is invalid_name', async () => {
            await h.put('plain.txt', 'p');
            expect((await request(app()).post('/fs/upload').field('path', h.p('nowhere')).field('conflict', 'fail').attach('file', Buffer.from('x'), 'x.txt').expect(404)).body.code).toBe('not_found');
            expect((await request(app()).post('/fs/upload').field('path', h.p('plain.txt')).field('conflict', 'fail').attach('file', Buffer.from('x'), 'x.txt').expect(400)).body.code).toBe('not_a_directory');
            expect((await request(app()).post('/fs/upload').field('path', h.p('up')).field('conflict', 'merge').attach('file', Buffer.from('x'), 'x.txt').expect(400)).body.code).toBe('invalid_request');
            expect((await request(app()).post('/fs/upload').attach('file', Buffer.from('x'), 'x.txt').expect(400)).body.code).toBe('invalid_request');
            expect((await request(app()).post('/fs/upload').field('path', h.p('up')).field('conflict', 'fail').expect(400)).body.code).toBe('invalid_request');
            const bad = await request(app()).post('/fs/upload').field('path', h.p('up')).field('conflict', 'fail').attach('file', Buffer.from('x'), 'bad.').expect(400);
            expect(bad.body.results[0].code).toBe('invalid_name');
        });

        it('up-8: binary content is stored unchanged', async () => {
            await request(app()).post('/fs/upload').field('path', h.p('up')).field('conflict', 'fail').attach('file', ALL_BYTES, 'all.bin').expect(200);
            const back = await getBytes(app(), `/fs/download?path=${encodeURIComponent(h.p('up/all.bin'))}`).expect(200);
            expect(back.body.equals(ALL_BYTES)).toBe(true);
            expect((await h.provider.stat(h.p('up/all.bin'))).size).toBe(256);
        });
    });

    // ------------------------------------------------------------------ zip
    describe('zip', () => {
        beforeEach(async () => {
            await h.put('z/a.txt', 'alpha');
            await h.put('z/bin.dat', ALL_BYTES);
            await h.put('z/dir/inner.txt', 'inner');
            await h.put('z/dir/sub/deep.txt', 'deep');
            await h.provider.mkdir(h.p('z/empty'), true);
            await h.put('other/x.txt', 'x');
        });

        const zipOf = async (paths: string[], options = {}, name?: string) => {
            const res = await request(app(options)).post('/fs/zip').send({ paths, ...(name ? { name } : {}) }).buffer(true).parse((r, cb) => {
                const chunks: Buffer[] = [];
                r.on('data', (c: Buffer) => chunks.push(c));
                r.on('end', () => cb(null, Buffer.concat(chunks)));
            });
            return res;
        };

        it('zip-1: streams a zip with the entries relative to their common folder (a folder keeps its name, empty folders are entries)', async () => {
            const res = await zipOf([h.p('z/a.txt'), h.p('z/bin.dat'), h.p('z/dir'), h.p('z/empty')]).then((r) => {
                expect(r.status).toBe(200);
                return r;
            });
            expect(res.headers['content-type']).toBe('application/zip');
            expect(res.headers['content-disposition']).toBe('attachment; filename="files.zip"');
            const files = readZip(res.body);
            expect([...files.keys()].sort()).toEqual(['a.txt', 'bin.dat', 'dir/', 'dir/inner.txt', 'dir/sub/', 'dir/sub/deep.txt', 'empty/']);
            expect(files.get('a.txt')!.toString()).toBe('alpha');
            expect(files.get('bin.dat')!.equals(ALL_BYTES)).toBe(true);
            expect(files.get('dir/sub/deep.txt')!.toString()).toBe('deep');
            expect(files.get('empty/')).toBeNull();
        });

        it('zip-2: the common folder is the closest shared one; one folder selected keeps its name; name is validated and gets .zip', async () => {
            let res = await zipOf([h.p('z/dir/inner.txt'), h.p('z/dir/sub')]);
            expect([...readZip(res.body).keys()].sort()).toEqual(['inner.txt', 'sub/', 'sub/deep.txt']);
            res = await zipOf([h.p('z/dir/inner.txt'), h.p('other/x.txt')]);
            expect([...readZip(res.body).keys()].sort()).toEqual(['other/x.txt', 'z/dir/inner.txt']);
            res = await zipOf([h.p('z/dir')]);
            expect(res.headers['content-disposition']).toBe('attachment; filename="dir.zip"');
            expect([...readZip(res.body).keys()].sort()).toEqual(['dir/', 'dir/inner.txt', 'dir/sub/', 'dir/sub/deep.txt']);
            res = await zipOf([h.p('z/a.txt')], {}, 'my archive');
            expect(res.headers['content-disposition']).toBe('attachment; filename="my archive.zip"');
            res = await zipOf([h.p('z/a.txt')], {}, 'named.ZIP');
            expect(res.headers['content-disposition']).toBe('attachment; filename="named.ZIP"');
        });

        it('zip-3: more than maxZipEntries or maxZipBytes is 413 too_large as JSON, before any zip byte', async () => {
            const entries = await zipOf([h.p('z')], { maxZipEntries: 3 });
            expect(entries.status).toBe(413);
            expect(entries.headers['content-type']).toMatch(/json/);
            expect(JSON.parse(entries.body.toString())).toMatchObject({ code: 'too_large', limit: 3 });
            const bytes = await zipOf([h.p('z')], { maxZipBytes: 100 });
            expect(bytes.status).toBe(413);
            expect(JSON.parse(bytes.body.toString())).toMatchObject({ code: 'too_large', limit: 100 });
            expect((await zipOf([h.p('z/a.txt')], { maxZipEntries: 1, maxZipBytes: 5 })).status).toBe(200);
        });

        it('zip-4: bad input: no paths 400, a missing path 404, a bad name 400 invalid_name, the root 400', async () => {
            expect((await zipOf([])).status).toBe(400);
            expect((await zipOf([h.p('z/missing')])).status).toBe(404);
            const badName = await zipOf([h.p('z/a.txt')], {}, 'bad/name');
            expect(badName.status).toBe(400);
            expect(JSON.parse(badName.body.toString()).code).toBe('invalid_name');
            expect((await zipOf(['/'])).status).toBe(400);
        });
    });

    // ------------------------------------------------------------------ rm / rename keep working with a symlink-free listing
    it('fs-1: every route refuses what the storage refuses (a path outside the storage is 403 forbidden, not a crash)', async () => {
        if (kind !== 'os') return;
        const outside = path.join(path.dirname(h.dir!), 'outside');
        fs.mkdirSync(outside, { recursive: true });
        fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
        const a = app();
        expect((await request(a).get('/fs/cat').query({ path: path.join(outside, 'secret.txt') })).status).toBe(403);
        expect((await request(a).get('/fs/stat').query({ path: path.join(outside, 'secret.txt') })).status).toBe(403);
        expect((await request(a).get('/fs/download').query({ path: path.join(outside, 'secret.txt') })).status).toBe(403);
        expect((await request(a).put('/fs/write').query({ path: path.join(outside, 'new.txt') }).set('If-None-Match', '*').send('x')).status).toBe(403);
        expect((await request(a).post('/fs/rename').send({ path: path.join(outside, 'secret.txt'), name: 'x' })).status).toBe(403);
        expect((await request(a).post('/fs/move').send({ from: [path.join(outside, 'secret.txt')], to: h.p() })).status).toBe(403);
        expect((await request(a).post('/fs/copy').send({ from: [path.join(outside, 'secret.txt')], to: h.p() })).status).toBe(403);
        expect((await request(a).post('/fs/zip').send({ paths: [path.join(outside, 'secret.txt')] })).status).toBe(403);
        expect((await request(a).get('/fs/search').query({ path: outside, q: 'secret' })).status).toBe(403);
        expect((await request(a).delete('/fs/rm').query({ path: path.join(outside, 'secret.txt') })).status).toBe(403);
        expect(fs.existsSync(path.join(outside, 'secret.txt'))).toBe(true);
        // `..` is resolved by the storage before its check
        expect((await request(a).get('/fs/cat').query({ path: `${h.p()}/../outside/secret.txt` })).status).toBe(403);
    });
});

// ---------------------------------------------------------------------- symlinks (OS storage)
describe('filesystem API contract: symbolic links never lead out of a root', () => {
    let h: Harness;
    beforeEach(async () => {
        h = await makeHarness('os');
        const outside = path.join(path.dirname(h.dir!), 'outside');
        fs.mkdirSync(outside, { recursive: true });
        fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
        await h.put('inside/real.txt', 'real');
        await h.put('inside/target/t.txt', 't');
        fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(h.dir!, 'inside', 'link-file'));
        fs.symlinkSync(outside, path.join(h.dir!, 'inside', 'link-dir'));
        fs.symlinkSync(path.join(h.dir!, 'inside', 'target'), path.join(h.dir!, 'inside', 'link-inner'));
    });
    afterEach(() => h.cleanup());

    it('sym-1: ls marks a link with symlink: true; reading through a link that leaves the root is 403', async () => {
        const res = await request(appFor(h).app).get('/fs/ls').query({ path: h.p('inside') }).expect(200);
        const links = res.body.entries.filter((e: { symlink?: boolean }) => e.symlink).map((e: { name: string }) => e.name).sort();
        expect(links).toEqual(['link-dir', 'link-file', 'link-inner']);
        expect((await request(appFor(h).app).get('/fs/cat').query({ path: h.p('inside/link-file') })).status).toBe(403);
        expect((await request(appFor(h).app).get('/fs/ls').query({ path: h.p('inside/link-dir') })).status).toBe(403);
    });

    it('sym-2: zip leaves links out (also those inside the root); selecting a link is 400 invalid_target', async () => {
        const res = await request(appFor(h).app).post('/fs/zip').send({ paths: [h.p('inside')] }).buffer(true).parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
        }).expect(200);
        const names = [...readZip(res.body).keys()].sort();
        expect(names).toEqual(['inside/', 'inside/real.txt', 'inside/target/', 'inside/target/t.txt']);
        expect([...readZip(res.body).values()].some((v) => v?.toString() === 'top secret')).toBe(false);
        const link = await request(appFor(h).app).post('/fs/zip').send({ paths: [h.p('inside/link-file')] }).expect(400);
        expect(link.body.code).toBe('invalid_target');
    });

    it('sym-3: search does not walk into a linked folder', async () => {
        const res = await request(appFor(h).app).get('/fs/search').query({ path: h.p(), q: 'secret' }).expect(200);
        expect(res.body.total).toBe(0);
        const t = await request(appFor(h).app).get('/fs/search').query({ path: h.p(), q: 't.txt' }).expect(200);
        expect(t.body.items.map((e: { path: string }) => e.path)).toEqual([h.p('inside/target/t.txt')]);
    });
});
