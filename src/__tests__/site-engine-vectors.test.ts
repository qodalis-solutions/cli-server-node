/**
 * The engine's shared vectors through this server: the validation vectors run through the engine (a smoke check that the plugin runs the
 * engine the vectors were made for) and, as the page API receives them, through POST /pages (the server validates what it stores).
 * Also the helpers the plugin keeps beside the engine: the stamp, the zip writer, uploads' types and names, slugs.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson, collectRefs, stampOf } from '../../plugins/site/bundle';
import { crc32, unzip, zip } from '../../plugins/site/zip';
import { safeFileName, sniffMediaType } from '../../plugins/site/media-type';
import { slugify, uniqueSlug } from '../../plugins/site/slug';
import { expectedContentType, unsafeHtml } from '../../plugins/site/service';
import { api, engine, engineVector, startSite, type Harness } from './site/site-test-helpers';

const vectors: Array<{ name: string; document: unknown; errors: Array<{ path: string; code: string }>; catalog?: any; refs?: any; page?: any }> = engineVector('validation.json');

describe('engine validation vectors', () => {
    it('are the ones this engine was made for: every vector gives its errors through the engine the plugin uses', () => {
        expect(vectors.length).toBeGreaterThanOrEqual(60);
        for (const v of vectors) {
            const errors = engine.validateDocument(v.document as any, v.catalog ?? engine.catalog, v.refs, v.page).map((e: any) => ({ path: e.path, code: e.code }));
            expect([v.name, errors]).toEqual([v.name, v.errors]);
        }
    });

    describe('as page documents (POST /pages)', () => {
        let h: Harness;
        afterEach(async () => h?.dispose());
        it('the server accepts the valid ones and gives the errors of the invalid ones (paths and codes), the references aside', async () => {
            h = await startSite('memory');
            const a = api(h);
            const site = await a.site();
            let checked = 0;
            for (const v of vectors) {
                if (v.catalog || v.refs || v.page) continue; // another catalogue, or references only the engine's test context knows
                if (JSON.stringify(v.document).includes('"palette:')) continue; // a palette colour the site's theme does not have
                const res = await a.post(`/sites/${site.id}/pages`, { title: 'Vector', document: v.document });
                const expected = v.errors;
                if (res.status === 201) {
                    expect([v.name, expected]).toEqual([v.name, []]);
                } else {
                    expect([v.name, res.status, res.body.code]).toEqual([v.name, 400, 'invalid_document']);
                    const got = (res.body.errors as Array<{ path: string; code: string }>).filter((e) => !e.code.startsWith('unknown_')).map((e) => ({ path: e.path, code: e.code }));
                    const want = expected.filter((e) => !e.code.startsWith('unknown_'));
                    expect([v.name, got]).toEqual([v.name, want]);
                }
                checked++;
            }
            expect(checked).toBeGreaterThan(40);
        });

        it('the engine output of every valid vector document passes the build checks (content types by path, no script, base, http-equiv, javascript: or foreign iframe)', async () => {
            h = await startSite('memory');
            const a = api(h);
            const site = await a.site();
            const ids: string[] = [];
            for (const v of vectors) {
                if (v.catalog || v.refs || v.page) continue;
                const res = await a.post(`/sites/${site.id}/pages`, { title: `Vector ${ids.length}`, document: v.document });
                if (res.status === 201) ids.push(res.body.id);
            }
            expect(ids.length).toBeGreaterThan(20);
            const published = await a.post(`/sites/${site.id}/publish`, { publish: [site.homePageId, ...ids] });
            expect([published.status, published.body.code]).toEqual([201, undefined]);
            // and the same files through the client path
            const { bundle, stamp } = (await a.post(`/sites/${site.id}/bundle`, { publish: [site.homePageId, ...ids] })).body;
            const built = engine.buildSite(bundle);
            for (const f of built.files) {
                expect([f.path, expectedContentType(f.path)]).toEqual([f.path, f.contentType]);
                if (f.contentType === 'text/html') expect([f.path, unsafeHtml(f.content)]).toEqual([f.path, undefined]);
            }
            const client = await a.post(`/sites/${site.id}/versions`, { stamp, publish: [site.homePageId, ...ids], files: built.files, routes: built.routes });
            expect(client.status).toBe(201);
        });

        it('the anchor field type and the 512 KB limit: invalid_anchor, duplicate_anchor and too_long at path "" are 400 invalid_document', async () => {
            h = await startSite('memory');
            const a = api(h);
            const site = await a.site();
            const section = (id: string, anchor: string) => ({ id, type: 'section', settings: { anchor }, children: [] });
            const bad = await a.post(`/sites/${site.id}/pages`, { title: 'A', document: { version: 1, blocks: [section('s1', 'Bad Anchor!')] } });
            expect([bad.status, bad.body.code, bad.body.errors.map((e: any) => e.code)]).toEqual([400, 'invalid_document', ['invalid_anchor']]);
            const dup = await a.post(`/sites/${site.id}/pages`, { title: 'B', document: { version: 1, blocks: [section('s1', 'team'), section('s2', 'team')] } });
            expect([dup.status, dup.body.errors.map((e: any) => e.code)]).toEqual([400, ['duplicate_anchor']]);
            const ok = await a.post(`/sites/${site.id}/pages`, { title: 'C', document: { version: 1, blocks: [section('s1', 'team'), section('s2', 'contact')] } });
            expect(ok.status).toBe(201);
            const huge = { version: 1, blocks: Array.from({ length: 300 }, (_, i) => ({ id: `t${i}`, type: 'text', settings: { text: 'x'.repeat(2000) } })) };
            const res = await a.post(`/sites/${site.id}/pages`, { title: 'Huge', document: huge });
            expect(res.status).toBe(400);
            expect(res.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ path: '', code: 'too_long' })]));
        });
    });
});

describe('references of a document', () => {
    it('collectRefs finds the media, forms and pages named by the catalogue field types, in blocks, children and lists', () => {
        const refs = collectRefs({
            version: 1,
            blocks: [
                { id: 'a', type: 'image', settings: { image: 'M1', link: { type: 'page', pageId: 'P1' } } },
                { id: 'b', type: 'section', settings: {}, children: [{ id: 'c', type: 'form', settings: { form: 'F1' } }, { id: 'd', type: 'cta', settings: { primaryLink: { type: 'url', url: '/x' } } }] },
            ],
        } as any);
        expect([...refs.media]).toEqual(['M1']);
        expect([...refs.forms]).toEqual(['F1']);
        expect([...refs.pages]).toEqual(['P1']);
    });
});

describe('the stamp', () => {
    it('canonicalJson sorts keys at every depth and the stamp is a SHA-256 of it', () => {
        expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
        const one = { a: 1, b: [1, 2] };
        const two = { b: [1, 2], a: 1 };
        expect(stampOf(one as any)).toBe(stampOf(two as any));
        expect(stampOf(one as any)).toMatch(/^[0-9a-f]{64}$/);
        expect(stampOf({ a: 2, b: [1, 2] } as any)).not.toBe(stampOf(one as any));
        expect(engine.sha256Hex(canonicalJson(one))).toBe(stampOf(one as any));
    });
});

describe('zip', () => {
    it('crc32 matches the known check values', () => {
        expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
        expect(crc32(Buffer.alloc(0))).toBe(0);
    });

    it('writes a stored, UTF-8 archive that reads back with every name and byte, and is deterministic', () => {
        const entries = [
            { name: 'index.html', data: Buffer.from('<h1>Hi</h1>') },
            { name: 'about/index.html', data: Buffer.from('About ünïcode ✓') },
            { name: 'assets/big.bin', data: Buffer.alloc(300_000, 7) },
            { name: 'empty.txt', data: Buffer.alloc(0) },
        ];
        const at = new Date('2026-12-30T10:00:00Z');
        const archive = zip(entries, at);
        expect(archive.readUInt32LE(0)).toBe(0x04034b50);
        const back = unzip(archive);
        expect(back.map((e) => e.name)).toEqual(entries.map((e) => e.name));
        for (const [i, e] of entries.entries()) expect(Buffer.compare(back[i].data, e.data)).toBe(0);
        expect(Buffer.compare(zip(entries, at), archive)).toBe(0);
    });

    it('unzip refuses an archive whose checksum is wrong', () => {
        const archive = zip([{ name: 'a.txt', data: Buffer.from('hello') }], new Date(0));
        archive[archive.indexOf('hello')] ^= 1;
        expect(() => unzip(archive)).toThrow();
    });

    it('is read by the system unzip when there is one', async () => {
        const { execFileSync } = await import('child_process');
        const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('fs');
        const { tmpdir } = await import('os');
        const { join } = await import('path');
        const dir = mkdtempSync(join(tmpdir(), 'qd-zip-'));
        try {
            const file = join(dir, 'a.zip');
            writeFileSync(file, zip([{ name: 'dir/a.txt', data: Buffer.from('hello zip') }], new Date('2026-01-01T00:00:00Z')));
            try {
                execFileSync('unzip', ['-q', file, '-d', join(dir, 'out')]);
            } catch (err: any) {
                if (err.code === 'ENOENT') return; // no unzip here
                throw err;
            }
            expect(readFileSync(join(dir, 'out', 'dir', 'a.txt'), 'utf8')).toBe('hello zip');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('upload types and names', () => {
    it('recognises the types by their first bytes and nothing else', () => {
        expect(sniffMediaType(Buffer.from('%PDF-1.7'))?.contentType).toBe('application/pdf');
        expect(sniffMediaType(Buffer.from([0xff, 0xd8, 0xff]))?.contentType).toBe('image/jpeg');
        expect(sniffMediaType(Buffer.from('<svg'))).toBeUndefined();
        expect(sniffMediaType(Buffer.from('RIFF....WAVE'))).toBeUndefined();
        expect(sniffMediaType(Buffer.alloc(0))).toBeUndefined();
        // an ISO media file that is not AVIF (a MP4)
        const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.from([0, 0, 0, 0]), Buffer.from('isomiso2')]);
        expect(sniffMediaType(mp4)).toBeUndefined();
    });

    it('reduces names to [A-Za-z0-9._-], at most 100 characters, with the extension of the type', () => {
        const png = sniffMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))!;
        expect(safeFileName('../../etc/passwd', png)).toBe('passwd.png');
        expect(safeFileName('C:\\Users\\me\\Fotó (1).JPG', png)).toBe('Fot-1.png');
        expect(safeFileName('', png)).toBe('file.png');
        expect(safeFileName('...', png)).toBe('file.png');
        const long = safeFileName(`${'a'.repeat(300)}.png`, png);
        expect(long.length).toBeLessThanOrEqual(100);
        expect(long.endsWith('.png')).toBe(true);
        expect(safeFileName('x'.repeat(200), png)).toMatch(/^[A-Za-z0-9._-]{1,100}$/);
    });
});

describe('slugs', () => {
    it('folds accents, lowers, hyphenates, trims and cuts at 100', () => {
        expect(slugify('Café Société!')).toBe('cafe-societe');
        expect(slugify('  --Hello,   World--  ')).toBe('hello-world');
        expect(slugify('Ünïcödé Straße')).toMatch(/^unicode-stra/);
        expect(slugify('x'.repeat(150)).length).toBe(100);
        expect(slugify('日本語')).toBe('');
    });

    it('numbers a collision -2, -3 and keeps the cut within 100', async () => {
        const taken = new Set(['about', 'about-2']);
        expect(await uniqueSlug('about', (s) => taken.has(s))).toBe('about-3');
        expect(await uniqueSlug('free', (s) => taken.has(s))).toBe('free');
        const long = 'a'.repeat(100);
        const result = await uniqueSlug(long, (s) => s === long);
        expect(result.length).toBeLessThanOrEqual(100);
        expect(result.endsWith('-2')).toBe(true);
    });
});
