/**
 * The file usage registry of the filesystem API (cases `usage-*` of `plugins/filesystem/CONTRACT.md`): a plugin that links to files
 * registers a provider; delete asks it, move and rename tell it, a failing provider never blocks the operation.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { FileUsage, FileUsageProvider, FileUsageRegistry } from '@qodalis/server-plugin-filesystem';
import { WRITABLE_KINDS, Harness, appFor, makeHarness, sqliteWorks } from './fs-contract-harness';

const HAS_SQLITE = await sqliteWorks();

/** A usage provider over a map `path -> usages`; records what it was told. */
function fakeUsage(plugin: string, used: Record<string, FileUsage[]>, extra: Partial<FileUsageProvider> = {}) {
    const calls = { usages: [] as string[][], under: [] as string[], moved: [] as Array<[string, string]>, removed: [] as string[], changed: [] as string[] };
    const provider: FileUsageProvider = {
        plugin,
        async usages(paths) {
            calls.usages.push(paths);
            return new Map(paths.filter((p) => used[p]).map((p) => [p, used[p]]));
        },
        onMoved: (from, to) => void calls.moved.push([from, to]),
        onRemoved: (path) => void calls.removed.push(path),
        onChanged: (path) => void calls.changed.push(path),
        ...extra,
    };
    return { provider, calls };
}

describe.each(WRITABLE_KINDS.filter((k) => k !== 'sqlite' || HAS_SQLITE))('file usage on %s storage', (kind) => {
    let h: Harness;
    let registry: FileUsageRegistry;
    const siteUsage = (n = 2): FileUsage[] => [{ plugin: 'site', label: `Site Blog: ${n} pages`, link: '/sites/1/media' }];

    beforeEach(async () => {
        h = await makeHarness(kind);
        registry = new FileUsageRegistry();
        await h.put('pics/hero.png', 'png');
        await h.put('pics/other.png', 'png2');
        await h.put('pics/sub/deep.jpg', 'jpg');
        await h.put('free.txt', 'free');
    });
    afterEach(() => h.cleanup());
    const app = () => appFor(h, {}, registry).app;

    it('usage-1: POST /usage answers where each path is used; a folder answers for the files below it; unused is an empty list', async () => {
        const { provider } = fakeUsage('site', { [h.p('pics/hero.png')]: siteUsage(2), [h.p('pics/sub/deep.jpg')]: siteUsage(1) });
        registry.register(provider);
        const res = await request(app()).post('/fs/usage').send({ paths: [h.p('pics/hero.png'), h.p('free.txt'), h.p('pics')] }).expect(200);
        expect(res.body.items).toEqual([
            { path: h.p('pics/hero.png'), usages: siteUsage(2) },
            { path: h.p('free.txt'), usages: [] },
            { path: h.p('pics'), usages: [...siteUsage(2), ...siteUsage(1)] },
        ]);
        expect((await request(app()).post('/fs/usage').send({ paths: [] }).expect(400)).body.code).toBe('invalid_request');
        expect((await request(app()).post('/fs/usage').send({ paths: [h.p('nope')] }).expect(404)).body.code).toBe('not_found');
    });

    it('usage-2: usagesUnder (a prefix query) is used for a folder when the provider has it', async () => {
        const under = async (folder: string) => new Map<string, FileUsage[]>([[`${folder}/hero.png`, siteUsage(3)]]);
        const { provider, calls } = fakeUsage('site', {}, { usagesUnder: under });
        registry.register(provider);
        const res = await request(app()).post('/fs/usage').send({ paths: [h.p('pics')] }).expect(200);
        expect(res.body.items[0].usages).toEqual(siteUsage(3));
        expect(calls.usages).toEqual([]);
    });

    it('usage-3: deleting a used file is 409 in_use with the usages; force=1 deletes it and tells the provider', async () => {
        const { provider, calls } = fakeUsage('site', { [h.p('pics/hero.png')]: siteUsage() });
        registry.register(provider);
        const refused = await request(app()).delete('/fs/rm').query({ path: h.p('pics/hero.png') }).expect(409);
        expect(refused.body).toMatchObject({ code: 'in_use', usages: [{ path: h.p('pics/hero.png'), usages: siteUsage() }] });
        expect(await h.provider.exists(h.p('pics/hero.png'))).toBe(true);
        expect(calls.removed).toEqual([]);
        await request(app()).delete('/fs/rm').query({ path: h.p('pics/hero.png'), force: 1 }).expect(200);
        expect(await h.provider.exists(h.p('pics/hero.png'))).toBe(false);
        expect(calls.removed).toEqual([h.p('pics/hero.png')]);
        // an unused file is deleted without any question
        await request(app()).delete('/fs/rm').query({ path: h.p('free.txt') }).expect(200);
    });

    it('usage-4: a folder with a used file inside is 409 in_use too; force deletes it and reports each used file removed', async () => {
        const { provider, calls } = fakeUsage('site', { [h.p('pics/sub/deep.jpg')]: siteUsage(1) });
        registry.register(provider);
        const refused = await request(app()).delete('/fs/rm').query({ path: h.p('pics') }).expect(409);
        expect(refused.body.usages).toEqual([{ path: h.p('pics/sub/deep.jpg'), usages: siteUsage(1) }]);
        expect(await h.provider.exists(h.p('pics/hero.png'))).toBe(true);
        await request(app()).delete('/fs/rm').query({ path: h.p('pics'), force: 1 }).expect(200);
        expect(calls.removed).toEqual([h.p('pics/sub/deep.jpg')]);
    });

    it('usage-5: POST /rm answers per item: the used one is in_use with its usages, the others go', async () => {
        const { provider } = fakeUsage('site', { [h.p('pics/hero.png')]: siteUsage() });
        registry.register(provider);
        const res = await request(app()).post('/fs/rm').send({ paths: [h.p('pics/hero.png'), h.p('free.txt')] }).expect(200);
        expect(res.body.results[0]).toMatchObject({ from: h.p('pics/hero.png'), code: 'in_use', usages: [{ path: h.p('pics/hero.png'), usages: siteUsage() }] });
        expect(res.body.results[1]).toMatchObject({ from: h.p('free.txt'), deleted: true });
        const forced = await request(app()).post('/fs/rm').send({ paths: [h.p('pics/hero.png')], force: true }).expect(200);
        expect(forced.body.results[0].deleted).toBe(true);
        const all = await request(app()).post('/fs/rm').send({ paths: [h.p('pics/other.png'), h.p('nope')] }).expect(200);
        expect(all.body.results[1].code).toBe('not_found');
    });

    it('usage-6: rename tells the provider the new path; the links follow', async () => {
        const { provider, calls } = fakeUsage('site', { [h.p('pics/hero.png')]: siteUsage() });
        registry.register(provider);
        await request(app()).post('/fs/rename').send({ path: h.p('pics/hero.png'), name: 'banner.png' }).expect(200);
        expect(calls.moved).toEqual([[h.p('pics/hero.png'), h.p('pics/banner.png')]]);
        // an unused file: no call
        await request(app()).post('/fs/rename').send({ path: h.p('free.txt'), name: 'freed.txt' }).expect(200);
        expect(calls.moved).toHaveLength(1);
    });

    it('usage-7: moving a file or a folder tells the provider every used file moved, found below the folder', async () => {
        const { provider, calls } = fakeUsage('site', { [h.p('pics/hero.png')]: siteUsage(), [h.p('pics/sub/deep.jpg')]: siteUsage(1) });
        registry.register(provider);
        await h.provider.mkdir(h.p('archive'), true);
        await request(app()).post('/fs/move').send({ from: [h.p('pics')], to: h.p('archive') }).expect(200);
        expect(calls.moved.sort()).toEqual([
            [h.p('pics/hero.png'), h.p('archive/pics/hero.png')],
            [h.p('pics/sub/deep.jpg'), h.p('archive/pics/sub/deep.jpg')],
        ].sort());
        expect(await h.provider.exists(h.p('archive/pics/hero.png'))).toBe(true);
    });

    it('usage-8: copy does not touch the usage; an overwriting write or upload tells the provider the file changed', async () => {
        const { provider, calls } = fakeUsage('site', { [h.p('pics/hero.png')]: siteUsage() });
        registry.register(provider);
        await request(app()).post('/fs/copy').send({ from: [h.p('pics/hero.png')], to: h.p('pics') }).expect(200);
        expect(calls.moved).toEqual([]);
        expect(calls.changed).toEqual([]);
        const etag = (await request(app()).get('/fs/stat').query({ path: h.p('pics/hero.png') })).body.etag;
        await request(app()).put('/fs/write').query({ path: h.p('pics/hero.png') }).set('If-Match', `"${etag}"`).set('Content-Type', 'application/octet-stream').send(Buffer.from('changed bytes')).expect(200);
        expect(calls.changed).toEqual([h.p('pics/hero.png')]);
        await request(app()).post('/fs/upload').field('path', h.p('pics')).field('conflict', 'replace').attach('file', Buffer.from('again'), 'hero.png').expect(200);
        expect(calls.changed).toEqual([h.p('pics/hero.png'), h.p('pics/hero.png')]);
        await request(app()).post('/fs/upload').field('path', h.p('pics')).field('conflict', 'replace').attach('file', Buffer.from('fresh'), 'unused.png').expect(200);
        expect(calls.changed).toHaveLength(2);
    });

    it('usage-9: a provider that throws never blocks the operation: it goes through with warning usage_unknown', async () => {
        const broken: FileUsageProvider = {
            plugin: 'broken',
            usages: async () => {
                throw new Error('boom');
            },
        };
        registry.register(broken);
        const renamed = await request(app()).post('/fs/rename').send({ path: h.p('free.txt'), name: 'r.txt' }).expect(200);
        expect(renamed.body).toEqual({ path: h.p('r.txt'), warning: 'usage_unknown' });
        const removed = await request(app()).delete('/fs/rm').query({ path: h.p('r.txt') }).expect(200);
        expect(removed.body).toEqual({ deleted: h.p('r.txt'), warning: 'usage_unknown' });
        const batch = await request(app()).post('/fs/rm').send({ paths: [h.p('pics/other.png')] }).expect(200);
        expect(batch.body.results[0]).toMatchObject({ deleted: true, warning: 'usage_unknown' });
        const asked = await request(app()).post('/fs/usage').send({ paths: [h.p('pics/hero.png')] }).expect(200);
        expect(asked.body).toMatchObject({ items: [{ path: h.p('pics/hero.png'), usages: [] }], warning: 'usage_unknown' });
        // a hook that throws after the move: the move stays
        const hooked = fakeUsage('hooked', { [h.p('pics/hero.png')]: siteUsage() }, {
            onMoved: () => {
                throw new Error('hook failed');
            },
        });
        registry.register(hooked.provider);
        const moved = await request(app()).post('/fs/rename').send({ path: h.p('pics/hero.png'), name: 'h2.png' }).expect(200);
        expect(moved.body.warning).toBe('usage_unknown');
        expect(await h.provider.exists(h.p('pics/h2.png'))).toBe(true);
    });

    it('usage-10: several plugins: their usages are merged, each is asked and told', async () => {
        const a = fakeUsage('site', { [h.p('pics/hero.png')]: siteUsage() });
        const b = fakeUsage('content', { [h.p('pics/hero.png')]: [{ plugin: 'content', label: 'Article Hello' }] });
        registry.register(a.provider);
        registry.register(b.provider);
        const res = await request(app()).post('/fs/usage').send({ paths: [h.p('pics/hero.png')] }).expect(200);
        expect(res.body.items[0].usages.map((u: FileUsage) => u.plugin)).toEqual(['site', 'content']);
        const refused = await request(app()).delete('/fs/rm').query({ path: h.p('pics/hero.png') }).expect(409);
        expect(refused.body.usages[0].usages).toHaveLength(2);
        await request(app()).post('/fs/rename').send({ path: h.p('pics/hero.png'), name: 'x.png' }).expect(200);
        expect(a.calls.moved).toHaveLength(1);
        expect(b.calls.moved).toHaveLength(1);
    });
});
