/** The update check on the cache service (contract 35.5): one copy checks, the others read; the file stays as the cold start. */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UpdateChecker, UPDATES_FILE, type UpdateCheckerDeps } from '../../plugins/admin/index';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';
import { response } from './console-marketplace-test-helpers';

const REGISTRY = 'https://registry.test';
const CORE = '@qodalis/cli-server-node';
const HOUR = 3_600_000;

/** A store both copies share, as Redis is. */
class SharedMemory extends MemoryCacheStore {
    override readonly shared = true;
}

const dirs: string[] = [];
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function copy(store: MemoryCacheStore, over: Partial<UpdateCheckerDeps> = {}, intervalMs = 6 * HOUR) {
    const fetch = vi.fn(async (url: string) => (url === `${REGISTRY}/${CORE.replace('/', '%2f')}/latest` ? response(200, { name: CORE, version: '1.0.0-beta.99' }) : response(404, {})));
    const cache = new CliCache({ store });
    const checker = new UpdateChecker({ serverVersion: () => '1.0.0-beta.33', npmRegistry: REGISTRY, fetch, cache: () => cache.namespace('admin'), ...over } as UpdateCheckerDeps, { intervalMs });
    return { checker, fetch, cache };
}

describe('the update check on the cache service', () => {
    it('the checking copy writes admin:updates for twice the interval; another copy reads it without asking npm', async () => {
        const store = new SharedMemory();
        const a = copy(store);
        const b = copy(store);
        const done = await a.checker.check();
        expect(done.server).toMatchObject({ latest: '1.0.0-beta.99', updateAvailable: true });
        expect(a.fetch).toHaveBeenCalledTimes(1);
        const entry = await a.cache.entry('admin:updates');
        expect(entry).toBeDefined();
        const ttl = Date.parse(entry!.expiresAt) - Date.now();
        expect(ttl).toBeGreaterThan(12 * HOUR - 60_000);
        expect(ttl).toBeLessThanOrEqual(12 * HOUR);
        // the other copy has never checked: it answers what A kept
        expect(b.checker.result().checkedAt).toBeNull();
        const read = await b.checker.current();
        expect(read.checkedAt).toBe(done.checkedAt);
        expect(read.server?.latest).toBe('1.0.0-beta.99');
        expect(b.fetch).not.toHaveBeenCalled();
    });

    it('a scheduled check is skipped when the kept result is recent, and runs when it is old; a forced check always runs', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const store = new SharedMemory();
            const a = copy(store);
            const b = copy(store);
            await a.checker.check();
            await b.checker.checkIfDue();
            expect(b.fetch).not.toHaveBeenCalled();
            vi.setSystemTime(Date.now() + 5.7 * HOUR);
            await b.checker.checkIfDue();
            expect(b.fetch).toHaveBeenCalledTimes(1);
            // A reads what B just wrote
            expect((await a.checker.current()).checkedAt).toBe(b.checker.result().checkedAt);
            await a.checker.check();
            expect(a.fetch).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('without a cache, or when the file is the only memory, the checker works as before (the file is the cold start)', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-updates-cache-'));
        dirs.push(dir);
        const file = join(dir, UPDATES_FILE);
        writeFileSync(file, JSON.stringify({ checkedAt: '2026-12-20T10:00:00.000Z', server: null, consolePlugins: [], serverPlugins: [], codePlugins: [], count: 0 }));
        const a = copy(new MemoryCacheStore(), { file, cache: undefined });
        expect(a.checker.result().checkedAt).toBe('2026-12-20T10:00:00.000Z');
        expect((await a.checker.current()).checkedAt).toBe('2026-12-20T10:00:00.000Z');
        const withCache = copy(new MemoryCacheStore(), { file });
        // nothing kept yet: the file's result stands
        expect((await withCache.checker.current()).checkedAt).toBe('2026-12-20T10:00:00.000Z');
        await withCache.checker.check();
        expect((await withCache.checker.current()).checkedAt).not.toBe('2026-12-20T10:00:00.000Z');
    });

    it('shows on the cache stats under the admin namespace', async () => {
        const store = new SharedMemory();
        const a = copy(store);
        await a.checker.check();
        const stats = await a.cache.statistics();
        expect(stats.namespaces.find((n) => n.name === 'admin')).toMatchObject({ entries: 1 });
    });
});
