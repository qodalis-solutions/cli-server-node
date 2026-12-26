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
    private readonly held = new Map<string, { until: number; token: object }>();
    /** The cross-copy lock a Redis store has: one holder at a time, released or expired. */
    async lock(key: string, ms: number): Promise<(() => Promise<void>) | undefined> {
        const current = this.held.get(key);
        if (current && current.until > Date.now()) return undefined;
        const token = {};
        this.held.set(key, { until: Date.now() + ms, token });
        return async () => {
            if (this.held.get(key)?.token === token) this.held.delete(key);
        };
    }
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
            // a forced check runs (a check that another copy finished in the last second is the one it takes)
            vi.setSystemTime(Date.now() + 2_000);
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

    it('shows on the cache stats under the admin namespace (the result, and the one-second marker the waiting copies take)', async () => {
        const store = new SharedMemory();
        const a = copy(store);
        await a.checker.check();
        const stats = await a.cache.statistics();
        expect(stats.namespaces.find((n) => n.name === 'admin')).toMatchObject({ entries: 2 });
        expect(await a.cache.entry('admin:updates')).toBeDefined();
    });

    describe('one copy checks (contract 36)', () => {
        it('two copies that tick together: one asks npm, both end with the result', async () => {
            const store = new SharedMemory();
            let release!: () => void;
            const gate = new Promise<void>((r) => (release = r));
            const a = copy(store);
            const b = copy(store);
            const inner = a.fetch.getMockImplementation()!;
            for (const c of [a, b]) c.fetch.mockImplementation(async (url: string) => (await gate, inner(url)));
            const first = a.checker.checkIfDue();
            const second = b.checker.checkIfDue();
            // Some copy is inside the check (its fetch waits on the gate); nothing is timed: the other one is either waiting for the lock or, without the lock, has fetched too
            await vi.waitFor(() => expect(a.fetch.mock.calls.length + b.fetch.mock.calls.length).toBeGreaterThanOrEqual(1));
            release();
            const [ra, rb] = await Promise.all([first, second]);
            expect(a.fetch.mock.calls.length + b.fetch.mock.calls.length).toBe(1);
            expect(ra.server?.latest).toBe('1.0.0-beta.99');
            expect(rb.server?.latest).toBe('1.0.0-beta.99');
        });

        it('the factory timeout covers the fetches summed and the lock outlives it (contract 38)', async () => {
            const store = new SharedMemory();
            const a = copy(store, { timeoutMs: 20_000 });
            const getOrCreate = vi.spyOn(a.cache, 'getOrCreate');
            const lock = vi.spyOn(store, 'lock');
            await a.checker.check();
            const options = getOrCreate.mock.calls.find((c) => String(c[0]).endsWith('updates-check'))?.[2] as { factoryTimeout: number; lockSeconds: number };
            // The Console store and the server store: up to 10 pages each, and npm; 21 fetches of 20 s
            expect(options.factoryTimeout).toBeGreaterThanOrEqual(21 * 20);
            expect(options.lockSeconds).toBeGreaterThan(options.factoryTimeout);
            expect(lock.mock.calls[0][1]).toBe(options.lockSeconds * 1000);
        });

        it('takes the cache lock, held past the check\'s budget, before it fetches and does not delete the kept result first', async () => {
            const store = new SharedMemory();
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                const lock = vi.spyOn(store, 'lock');
                const a = copy(store);
                await a.checker.check();
                const del = vi.spyOn(a.cache, 'delete');
                vi.setSystemTime(Date.now() + 2_000); // the one-second marker of the first check is gone
                await a.checker.check();
                expect(a.fetch).toHaveBeenCalledTimes(2);
                expect(lock).toHaveBeenCalled();
                expect(lock.mock.calls[0][1]).toBe((21 * 15 + 30) * 1000);
                expect(del).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        });

        it('a copy that checks late reads what the other stored instead of fetching', async () => {
            const store = new SharedMemory();
            const a = copy(store);
            const b = copy(store);
            await a.checker.checkIfDue();
            // b read "nothing kept" before a stored (it holds an old copy of the question), then asks: the kept result answers
            const read = await b.checker.checkIfDue();
            expect(b.fetch).not.toHaveBeenCalled();
            expect(read.server?.latest).toBe('1.0.0-beta.99');
        });

        it('a check that failed is not stored', async () => {
            const store = new SharedMemory();
            const a = copy(store);
            a.fetch.mockImplementation(async () => {
                throw new Error('npm is down');
            });
            const result = await a.checker.check();
            expect(result.error).toBeTruthy();
            expect(await a.cache.entry('admin:updates')).toBeUndefined();
        });
    });
});
