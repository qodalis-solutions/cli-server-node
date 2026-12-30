/** Review 2026-12-30, M4 and M5: the usage guard on truncated walks and on overwritten destinations. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { FileUsage, FileUsageProvider, FileUsageRegistry } from '@qodalis/server-plugin-filesystem';
import { Harness, appFor, makeHarness } from './fs-contract-harness';

function fakeUsage(used: Record<string, FileUsage[]>) {
    const calls = { moved: [] as Array<[string, string]>, removed: [] as string[], changed: [] as string[] };
    const provider: FileUsageProvider = {
        plugin: 'site',
        async usages(paths) {
            return new Map(paths.filter((p) => used[p]).map((p) => [p, used[p]]));
        },
        onMoved: (from, to) => void calls.moved.push([from, to]),
        onRemoved: (path) => void calls.removed.push(path),
        onChanged: (path) => void calls.changed.push(path),
    };
    return { provider, calls };
}
const use = (): FileUsage[] => [{ plugin: 'site', label: 'Site Blog: 1 page', link: '/sites/1' }];

describe.each(['in-memory', 'json'] as const)('usage guard (%s)', (kind) => {
    let h: Harness;
    let registry: FileUsageRegistry;
    beforeEach(async () => {
        h = await makeHarness(kind);
        registry = new FileUsageRegistry();
    });
    afterEach(() => h.cleanup());

    it('m4: a folder with more entries than maxVisited cannot be checked: delete and move say usage_unknown instead of silently skipping', async () => {
        for (let i = 0; i < 6; i++) await h.put(`big/f${i}.txt`, 'x');
        await h.put('big/zz/late.txt', 'x');
        await h.provider.mkdir(h.p('dest'), true);
        const { provider } = fakeUsage({ [h.p('big/zz/late.txt')]: use() });
        registry.register(provider);
        const app = appFor(h, { maxVisited: 3 }, registry).app;
        const moved = await request(app).post('/fs/move').send({ from: [h.p('big')], to: h.p('dest') });
        expect(moved.status).toBe(200);
        expect(moved.body.results[0].warning).toBe('usage_unknown');
        await h.put('big2/sub/a.txt', 'x');
        for (let i = 0; i < 6; i++) await h.put(`big2/f${i}.txt`, 'x');
        const removed = await request(app).delete('/fs/rm').query({ path: h.p('big2') });
        expect(removed.status).toBe(200);
        expect(removed.body.warning).toBe('usage_unknown');
    });

    it('m5: overwriting a used file or a folder of used files runs the delete guard and tells the provider', async () => {
        await h.put('src/doc', 'a file called doc');
        await h.put('dest/doc/inner.txt', 'used');
        const { provider, calls } = fakeUsage({ [h.p('dest/doc/inner.txt')]: use() });
        registry.register(provider);
        const app = appFor(h, {}, registry).app;
        const refused = await request(app).post('/fs/move').send({ from: [h.p('src/doc')], to: h.p('dest'), overwrite: true });
        expect(refused.status).toBe(409);
        expect(refused.body.results[0].code).toBe('in_use');
        expect(await h.provider.exists(h.p('src/doc'))).toBe(true);
        expect(await h.provider.exists(h.p('dest/doc/inner.txt'))).toBe(true);
        const copied = await request(app).post('/fs/copy').send({ from: [h.p('src/doc')], to: h.p('dest'), overwrite: true });
        expect(copied.body.results[0].code).toBe('in_use');
        expect(calls.removed).toEqual([]);
    });

    it('m5: a used destination file is overwritten (the content is replaced), the provider hears onChanged and the warning of a failing provider is kept on the item', async () => {
        await h.put('src/a.txt', 'new');
        await h.put('dest/a.txt', 'old');
        const { provider, calls } = fakeUsage({ [h.p('dest/a.txt')]: use() });
        registry.register(provider);
        const app = appFor(h, {}, registry).app;
        const res = await request(app).post('/fs/move').send({ from: [h.p('src/a.txt')], to: h.p('dest'), overwrite: true });
        expect(res.status).toBe(200);
        expect(calls.changed).toEqual([h.p('dest/a.txt')]);
        // a provider that throws in onChanged: the move goes through, the item carries the warning
        await h.put('src/b.txt', 'new');
        await h.put('dest/b.txt', 'old');
        registry.register({ plugin: 'site', usages: async (paths) => new Map(paths.map((p) => [p, use()])), onChanged: () => { throw new Error('boom'); } });
        const warned = await request(app).post('/fs/move').send({ from: [h.p('src/b.txt')], to: h.p('dest'), overwrite: true });
        expect(warned.status).toBe(200);
        expect(warned.body.results[0].warning).toBe('usage_unknown');
    });
});
