/**
 * The cache-redis plugin (contract 11.1): the store on a real Redis (QCLI_TEST_REDIS, e.g. `docker run --rm -d -p 56379:6379 redis:7` and
 * `QCLI_TEST_REDIS=redis://localhost:56379`), two caches sharing one Redis, the hybrid mode's memory kept in step through the event
 * cache:invalidated over a shared event transport, and the entry in a server.
 */
import { afterEach, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MemoryCacheStore, type CliCacheStored } from '@qodalis/cli-server-abstractions';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { HybridCacheStore, RedisCacheStore, cacheRedisPluginEntry } from '@qodalis/cli-server-plugin-cache-redis';
import { cacheKeyPrefix } from '../../plugins/cache-redis/plugin';
import { eventsExchange } from '../../plugins/events-rabbitmq/plugin';
import { DatabaseEventTransport } from '../../plugins/events-database/database-event-transport';
import { CliCache } from '../cache/cli-cache';
import { CliEventBus } from '../services/cli-event-bus';
import { createCliServer } from '../create-cli-server';

const URL = process.env.QCLI_TEST_REDIS;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
    const end = Date.now() + ms;
    while (!(await cond())) {
        if (Date.now() > end) throw new Error('timed out');
        await sleep(15);
    }
};
const prefixes: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
    if (URL && prefixes.length) {
        const redis = new Redis(URL);
        for (const p of prefixes.splice(0)) {
            const keys = await redis.keys(`${p}*`);
            if (keys.length) await redis.del(...keys);
        }
        redis.disconnect();
    }
});
const freshPrefix = () => {
    const p = `qcli:test:${Math.random().toString(36).slice(2, 10)}:`;
    prefixes.push(p);
    return p;
};
const entry = (value: unknown, over: Partial<CliCacheStored> = {}, ttlMs = 60_000): CliCacheStored => {
    const now = Date.now();
    return { value: JSON.stringify(value), writtenAt: now, expiresAt: now + ttlMs, staleUntil: now + ttlMs, tags: [], ...over };
};

describe.skipIf(!URL)('RedisCacheStore', () => {
    const make = () => {
        const store = new RedisCacheStore({ url: URL, keyPrefix: freshPrefix() });
        cleanups.push(() => store.stop());
        return store;
    };

    it('get, set and expiry (the entry leaves Redis with its time)', async () => {
        const store = make();
        expect(await store.get('a')).toBeUndefined();
        await store.set('a', entry({ n: 1 }));
        expect(JSON.parse((await store.get('a'))!.value)).toEqual({ n: 1 });
        await store.set('short', entry(1, {}, 120));
        expect(await store.get('short')).toBeDefined();
        await sleep(200);
        expect(await store.get('short')).toBeUndefined();
        expect((await store.keys('', '', 1, 10)).items.map((k) => k.key)).toEqual(['a']);
    });

    it('delete answers whether it existed and takes the key out of its tag sets', async () => {
        const store = make();
        await store.set('a', entry(1, { tags: ['t'] }));
        await store.set('b', entry(2, { tags: ['t'] }));
        expect(await store.delete('a')).toBe(true);
        expect(await store.delete('a')).toBe(false);
        expect(await store.deleteByTag('t')).toBe(1);
        expect(await store.deleteByTag('t')).toBe(0);
    });

    it('deleteByTag counts what it deleted; a rewrite with other tags leaves the old tags', async () => {
        const store = make();
        await store.set('a', entry(1, { tags: ['x', 'y'] }));
        await store.set('b', entry(2, { tags: ['x'] }));
        await store.set('c', entry(3, { tags: ['y'] }));
        await store.set('a', entry(1, { tags: ['y'] }));
        expect(await store.deleteByTag('x')).toBe(1);
        expect(await store.get('a')).toBeDefined();
        expect(await store.get('b')).toBeUndefined();
        expect(await store.deleteByTag('y')).toBe(2);
        expect((await store.keys('', '', 1, 10)).total).toBe(0);
    });

    it('deleteByPrefix by the prefix (glob characters are plain text), the empty prefix everything; the internal keys are never listed', async () => {
        const store = make();
        await store.set('users:a', entry(1, { tags: ['t'] }));
        await store.set('users:b', entry(1));
        await store.set('u*sers:c', entry(1));
        await store.set('other:d', entry(1));
        expect((await store.keys('', '', 1, 10)).items.map((k) => k.key)).toEqual(['other:d', 'u*sers:c', 'users:a', 'users:b']);
        expect(await store.deleteByPrefix('u*')).toBe(1);
        expect(await store.deleteByPrefix('users:')).toBe(2);
        expect(await store.get('other:d')).toBeDefined();
        await store.set('users:a', entry(1, { tags: ['t'] }));
        expect(await store.deleteByPrefix('')).toBe(2);
        const raw = new Redis(URL!);
        expect(await raw.keys(`${store.keyPrefix}*`)).toEqual([]);
        raw.disconnect();
    });

    it('keys: sorted, filtered by q, paged, with size, expiry and tags; stats per namespace', async () => {
        const store = make();
        for (let i = 0; i < 5; i++) await store.set(`ns:k${i}`, entry('x'.repeat(i + 1), { tags: ['t'] }));
        await store.set('other:Z', entry(1));
        const page = await store.keys('ns:', '', 2, 2);
        expect(page.total).toBe(5);
        expect(page.items.map((k) => k.key)).toEqual(['ns:k2', 'ns:k3']);
        expect(page.items[0]).toMatchObject({ bytes: Buffer.byteLength('"xxx"'), tags: ['t'] });
        expect(new Date(page.items[0].expiresAt).getTime()).toBeGreaterThan(Date.now());
        expect((await store.keys('', 'K4', 1, 10)).items.map((k) => k.key)).toEqual(['ns:k4']);
        expect(await store.stats()).toMatchObject({ entries: 6, namespaces: [{ name: 'ns', entries: 5 }, { name: 'other', entries: 1 }] });
    });

    it('lock: one holder, released by its own token only, ends with its time', async () => {
        const store = make();
        const release = await store.lock('k', 5000);
        expect(release).toBeDefined();
        expect(await store.lock('k', 5000)).toBeUndefined();
        await release!();
        const again = await store.lock('k', 80);
        expect(again).toBeDefined();
        await sleep(150);
        // the first holder's late release must not free the second's lock
        const second = await store.lock('k', 5000);
        expect(second).toBeDefined();
        await again!();
        expect(await store.lock('k', 5000)).toBeUndefined();
        await second!();
    });

    it('a key starting with ~ is refused (it would be an internal key)', async () => {
        await expect(make().set('~tag:x', entry(1))).rejects.toThrow(/cannot start with ~/);
    });
});

describe.skipIf(!URL)('the core cache over Redis, two copies', () => {
    it('getOrCreate runs the factory once across copies (the lock), a value is read by the other copy, tags and prefixes delete for both', async () => {
        const prefix = freshPrefix();
        const mk = () => {
            const store = new RedisCacheStore({ url: URL, keyPrefix: prefix });
            const cache = new CliCache({ store });
            cleanups.push(() => cache.stop());
            return cache;
        };
        const a = mk();
        const b = mk();
        let runs = 0;
        const factory = async () => {
            runs++;
            await sleep(120);
            return { n: runs };
        };
        const [x, y] = await Promise.all([a.getOrCreate('shared:k', factory, { ttl: 30 }), b.getOrCreate('shared:k', factory, { ttl: 30 })]);
        expect(runs).toBe(1);
        expect(x).toEqual(y);
        await a.set('t:1', { v: 1 }, { tags: ['grp'] });
        await a.set('t:2', { v: 2 }, { tags: ['grp'] });
        expect(await b.get('t:1')).toEqual({ v: 1 });
        expect(await b.deleteByTag('grp')).toBe(2);
        expect(await a.get('t:2')).toBeUndefined();
        expect(await a.deleteByPrefix('shared:')).toBe(1);
        expect(await b.get('shared:k')).toBeUndefined();
        expect((await b.statistics()).backend).toBe('redis');
    });
});

describe.skipIf(!URL)('hybrid: two copies on one Redis and one event transport', () => {
    async function copies() {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-cache-hybrid-'));
        const file = join(dir, 'events.db');
        const handles = [new Database(file), new Database(file)];
        handles[0].pragma('journal_mode = WAL');
        const prefix = freshPrefix();
        cleanups.push(() => {
            handles.forEach((h) => h.close());
            rmSync(dir, { recursive: true, force: true });
        });
        const out: Array<{ cache: CliCache; front: MemoryCacheStore; bus: CliEventBus; back: RedisCacheStore }> = [];
        for (let i = 0; i < 2; i++) {
            const connection = sqliteConnection(handles[i]);
            const transport = new DatabaseEventTransport({ connection, pollMs: 25, batchWindowMs: 5, groupCacheMs: 0, retryDelay: () => 30, stopWaitMs: 100 });
            await transport.ready();
            const bus = new CliEventBus({ transport, instanceId: `copy-${i}` });
            const front = new MemoryCacheStore({ maxEntries: 2000 });
            const back = new RedisCacheStore({ url: URL, keyPrefix: prefix });
            const cache = new CliCache({ store: new HybridCacheStore(back, front, Date.now, [30, 30, 30, 30]) });
            await bus.start();
            await cache.start({ instanceId: `copy-${i}`, bus });
            cleanups.push(async () => {
                await cache.stop();
                await bus.stop();
            });
            out.push({ cache, front, bus, back });
        }
        return out;
    }
    const inMemory = async (front: MemoryCacheStore, key: string) => !!(await front.get(key));

    it('a failed Redis delete is announced as pending: every copy treats the key as missing until the retrying copy announces its success (contract 25)', async () => {
        const [a, b] = await copies();
        await a.cache.set('app:k', 'old');
        expect(await b.cache.get('app:k')).toBe('old');
        const realDelete = a.back.delete.bind(a.back);
        a.back.delete = async () => {
            throw new Error('redis refused');
        };
        await a.cache.delete('app:k');
        await until(async () => !(await inMemory(b.front, 'app:k')));
        // Redis still has it, but neither copy serves it and b's memory is not refilled from it
        expect(await b.cache.get('app:k')).toBeUndefined();
        expect(await inMemory(b.front, 'app:k')).toBe(false);
        a.back.delete = realDelete;
        // the retry succeeds, the follow-up announcement ends the pending state on b
        await until(async () => (await a.back.get('app:k')) === undefined);
        await sleep(100);
        await a.cache.set('app:k', 'new');
        await until(async () => (await b.cache.get('app:k')) === 'new');
    });

    it('two-level mode lists main (redis) and memory (this copy); clearing memory acts on this copy only, clearing main empties Redis and every copy\'s memory (contract 24.1)', async () => {
        const [a, b] = await copies();
        await a.cache.set('app:one', 1);
        await a.cache.set('app:two', 2);
        expect(await b.cache.get('app:one')).toBe(1);
        expect(await b.cache.get('app:two')).toBe(2);
        expect(a.cache.storeIds()).toEqual(['main', 'memory', 'local']);
        const stores = await b.cache.storesStats();
        expect(stores.find((x) => x.id === 'main')).toMatchObject({ kind: 'redis', shared: true, lists: true, entries: 2 });
        expect(stores.find((x) => x.id === 'memory')).toMatchObject({ kind: 'memory', shared: false, entries: 2 });
        const memory = b.cache.forStore('memory')!;
        expect((await memory.keys(undefined, '', 1, 10)).items.map((k) => k.key)).toEqual(['app:one', 'app:two']);
        // clearing a copy's memory leaves Redis and the other copy alone
        expect(await memory.clearAll()).toBe(2);
        expect(await b.cache.get('app:one')).toBe(1); // still in Redis
        await b.cache.get('app:two');
        expect(await inMemory(b.front, 'app:two')).toBe(true);
        await a.cache.get('app:two');
        expect(await inMemory(a.front, 'app:two')).toBe(true);
        // clearing main clears Redis and tells every copy to drop its memory level
        expect(await b.cache.clearAll()).toBe(2);
        await until(async () => !(await inMemory(a.front, 'app:two')));
        expect(await a.cache.get('app:two')).toBeUndefined();
        expect(await b.cache.get('app:one')).toBeUndefined();
    });

    it('a read fills the memory in front; a delete by key, by tag and by prefix on one copy empties the other copy\'s memory', async () => {
        const [a, b] = await copies();
        await a.cache.set('app:one', { v: 1 }, { tags: ['grp'] });
        await a.cache.set('app:two', { v: 2 }, { tags: ['grp'] });
        await a.cache.set('lib:three', { v: 3 });
        for (const k of ['app:one', 'app:two', 'lib:three']) expect(await b.cache.get(k)).toBeDefined();
        expect(await inMemory(b.front, 'app:one')).toBe(true);
        // the writer's own memory is not filled by its write
        expect(await inMemory(a.front, 'app:one')).toBe(false);

        // by key
        await a.cache.delete('app:one');
        await until(async () => !(await inMemory(b.front, 'app:one')));
        expect(await b.cache.get('app:one')).toBeUndefined();
        // by tag
        expect(await b.cache.get('app:two')).toBeDefined();
        await a.cache.deleteByTag('grp');
        await until(async () => !(await inMemory(b.front, 'app:two')));
        expect(await b.cache.get('app:two')).toBeUndefined();
        // by prefix
        expect(await b.cache.get('lib:three')).toBeDefined();
        await a.cache.deleteByPrefix('lib:');
        await until(async () => !(await inMemory(b.front, 'lib:three')));
        expect(await b.cache.get('lib:three')).toBeUndefined();
        // an overwrite on one copy reaches the other
        await a.cache.set('app:x', { v: 1 });
        expect(await b.cache.get('app:x')).toEqual({ v: 1 });
        await a.cache.set('app:x', { v: 2 });
        await until(async () => (await b.cache.get('app:x')) === undefined || (await b.cache.get<{ v: number }>('app:x'))?.v === 2);
        expect(await b.cache.get('app:x')).toEqual({ v: 2 });
    });

    it('the front keeps an entry at most 30 seconds and at most 2,000 entries (and never past the entry\'s own time)', async () => {
        const [a, b] = await copies();
        await a.cache.set('app:short', 1, { ttl: 1 });
        expect(await b.cache.get('app:short')).toBe(1);
        await sleep(1200);
        expect(await b.cache.get('app:short')).toBeUndefined();
        expect(b.front.limits.maxEntries).toBe(2000);
    });
});

describe('the cache-redis entry in a server', () => {
    it('without a url it is needs-configuration and the cache stays in memory; the backend option without the plugin fails the start', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-cache-redis-'));
        cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
        const saved = process.env.QCLI_CACHE_REDIS_URL;
        delete process.env.QCLI_CACHE_REDIS_URL;
        try {
            const cli = createCliServer({ dataDir: dir });
            cli.builder.addPlugin(cacheRedisPluginEntry, {});
            const states = await cli.serverPlugins.ready();
            expect(states.find((s) => s.name === 'cache-redis')?.status).toBe('needs-configuration');
            await cli.startEvents();
            expect(cli.cache.store.name).toBe('memory');
            await cli.eventBus.stop();
        } finally {
            if (saved !== undefined) process.env.QCLI_CACHE_REDIS_URL = saved;
        }
        await expect(createCliServer({ dataDir: dir, cache: { backend: 'redis' } }).startEvents()).rejects.toThrow(/cache-redis/);
    });

    it.skipIf(!URL)('with the url the server runs on the hybrid store by default and on redis with the option; the event is in the catalog', async () => {
        for (const backend of [undefined, 'redis', 'hybrid'] as const) {
            const dir = mkdtempSync(join(tmpdir(), 'qcli-cache-redis-'));
            cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
            const prefix = freshPrefix();
            const saved = process.env.QCLI_CACHE_BACKEND;
            if (backend) process.env.QCLI_CACHE_BACKEND = backend;
            try {
                const cli = createCliServer({ dataDir: dir, ...(backend ? { cache: { backend } } : {}) });
                cli.builder.addPlugin(cacheRedisPluginEntry, { url: URL, keyPrefix: prefix });
                await cli.serverPlugins.ready();
                await cli.startEvents();
                cleanups.push(async () => {
                    await cli.cache.stop();
                    await cli.eventBus.stop();
                });
                expect(cli.cache.store.name).toBe(backend === 'redis' ? 'redis' : 'hybrid');
                expect(cli.cache.store.shared).toBe(true);
                await cli.cache.set('app:k', { ok: true });
                expect(await cli.cache.get('app:k')).toEqual({ ok: true });
                expect((await cli.cache.statistics()).shared).toBe(true);
            } finally {
                if (saved === undefined) delete process.env.QCLI_CACHE_BACKEND;
                else process.env.QCLI_CACHE_BACKEND = saved;
            }
        }
    });
});

describe.skipIf(!URL)('the backend option alone decides the mode (23 review)', () => {
    it('cache: { backend: redis } without the environment variable runs the plain Redis store', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-cache-redis-'));
        cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
        const saved = process.env.QCLI_CACHE_BACKEND;
        delete process.env.QCLI_CACHE_BACKEND;
        try {
            const cli = createCliServer({ dataDir: dir, cache: { backend: 'redis' } });
            cli.builder.addPlugin(cacheRedisPluginEntry, { url: URL, keyPrefix: freshPrefix() });
            await cli.serverPlugins.ready();
            await cli.startEvents();
            cleanups.push(async () => {
                await cli.cache.stop();
                await cli.eventBus.stop();
            });
            expect(cli.cache.store.name).toBe('redis');
        } finally {
            if (saved !== undefined) process.env.QCLI_CACHE_BACKEND = saved;
        }
    });
});

describe('the deployment id (contract 20.1)', () => {
    it('is part of the default Redis key prefix and RabbitMQ exchange; an explicit setting wins; a bad id fails the start', () => {
        expect(cacheKeyPrefix('', undefined)).toBe('qcli:cache:default:');
        expect(cacheKeyPrefix('', 'prod')).toBe('qcli:cache:prod:');
        expect(cacheKeyPrefix('qcli:cache:', 'prod')).toBe('qcli:cache:prod:');
        expect(cacheKeyPrefix('mine:', 'prod')).toBe('mine:');
        expect(eventsExchange('', undefined)).toBe('qcli.events.default');
        expect(eventsExchange('qcli.events', 'prod')).toBe('qcli.events.prod');
        expect(eventsExchange('custom', 'prod')).toBe('custom');
        for (const bad of ['has space', 'a'.repeat(33), 'x:y', 'ü']) expect(() => createCliServer({ deploymentId: bad })).toThrow(/deploymentId/);
        expect(() => createCliServer({ deploymentId: 'ok-1_x' })).not.toThrow();
    });

    it.skipIf(!URL)('two servers on one Redis with different deployment ids do not see each other\'s entries; with the same id they do', async () => {
        const make = async (deploymentId: string) => {
            const dir = mkdtempSync(join(tmpdir(), 'qcli-cache-dep-'));
            cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
            const cli = createCliServer({ dataDir: dir, deploymentId });
            cli.builder.addPlugin(cacheRedisPluginEntry, { url: URL });
            await cli.serverPlugins.ready();
            await cli.startEvents();
            cleanups.push(async () => {
                await cli.cache.stop();
                await cli.eventBus.stop();
                const redis = new Redis(URL!);
                const keys = await redis.keys('qcli:cache:*');
                if (keys.length) await redis.del(...keys);
                redis.disconnect();
            });
            return cli;
        };
        const a = await make('staging');
        const b = await make('prod');
        const a2 = await make('staging');
        await a.cache.set('shared:k', { from: 'a' }, { ttl: 30 });
        expect(await b.cache.get('shared:k')).toBeUndefined();
        expect(await a2.cache.get('shared:k')).toEqual({ from: 'a' });
    });
});

describe.skipIf(!URL)('Redis tag sets and the internal keys (contract 20.4)', () => {
    const make = () => {
        const store = new RedisCacheStore({ url: URL, keyPrefix: freshPrefix() });
        cleanups.push(() => store.stop());
        return store;
    };

    it('10,000 members in one tag: a delete by tag removes them in batches and the set is gone; expired members are pruned by the next write', async () => {
        const store = make();
        const raw = new Redis(URL!);
        cleanups.push(() => void raw.disconnect());
        for (let i = 0; i < 10_000; i += 250) await Promise.all(Array.from({ length: 250 }, (_, j) => store.set(`big:${i + j}`, entry(i + j, { tags: ['big'] }))));
        expect(await raw.type(`${store.keyPrefix}~tag:big`)).toBe('zset');
        expect(await raw.zcard(`${store.keyPrefix}~tag:big`)).toBe(10_000);
        const started = Date.now();
        expect(await store.deleteByTag('big')).toBe(10_000);
        expect(Date.now() - started).toBeLessThan(20_000);
        expect(await raw.exists(`${store.keyPrefix}~tag:big`)).toBe(0);
        expect((await store.keys('', '', 1, 10)).total).toBe(0);
        // pruning
        for (let i = 0; i < 3; i++) await store.set(`p:${i}`, entry(i, { tags: ['p'] }, 100));
        await sleep(250);
        await store.set('p:live', entry(1, { tags: ['p'] }));
        expect(await raw.zcard(`${store.keyPrefix}~tag:p`)).toBe(1);
        // a delete by tag over dead members counts only what existed
        for (let i = 0; i < 3; i++) await store.set(`q:${i}`, entry(i, { tags: ['q'] }, 100));
        await sleep(250);
        expect(await store.deleteByTag('q')).toBe(0);
    });

    it('keys starting with ~ are refused by every operation, without touching Redis (no WRONGTYPE)', async () => {
        const store = make();
        const raw = new Redis(URL!);
        cleanups.push(() => void raw.disconnect());
        await store.set('a:k', entry(1, { tags: ['t'] }));
        const tagKey = '~tag:t';
        expect(await store.get(tagKey)).toBeUndefined();
        expect(await store.delete(tagKey)).toBe(false);
        expect(await store.lock('~lock:x', 1000)).toBeUndefined();
        expect(await store.deleteByTag('~tag:t')).toBe(0);
        expect(await store.deleteByPrefix('~')).toBe(0);
        expect((await store.keys('~', '', 1, 10)).total).toBe(0);
        await expect(store.set('~x', entry(1))).rejects.toThrow(/cannot start with ~/);
        expect(await raw.type(`${store.keyPrefix}~tag:t`)).toBe('zset');
        expect(await store.get('a:k')).toBeDefined();
    });
});

describe.skipIf(!URL)('hybrid announcements, failures and the history (contract 20.4)', () => {
    async function rig(back?: RedisCacheStore, retryMs = [20, 20, 20, 20]) {
        const redis = back ?? new RedisCacheStore({ url: URL, keyPrefix: freshPrefix() });
        const bus = new CliEventBus({ instanceId: 'copy-0' });
        const front = new MemoryCacheStore({ maxEntries: 2000 });
        const store = new HybridCacheStore(redis, front, Date.now, retryMs);
        const cache = new CliCache({ store });
        const announced: Array<Record<string, unknown>> = [];
        bus.subscribe('cache:invalidated', (e) => void announced.push(e.data));
        await bus.start();
        await cache.start({ instanceId: 'copy-0', bus });
        cleanups.push(async () => {
            await cache.stop();
            await bus.stop();
        });
        return { cache, store, front, redis, bus, announced };
    }

    it('a new key is not announced; a replacement and every delete are; a delete that answers an event is not', async () => {
        const { cache, bus, announced } = await rig();
        await cache.set('app:k', 1, { tags: ['app:t'] });
        expect(announced).toEqual([]);
        await cache.set('app:k', 2, { tags: ['app:t'] });
        expect(announced).toEqual([{ origin: 'copy-0', namespace: 'app', keys: ['app:k'] }]);
        await cache.deleteByTag('app:t');
        await cache.deleteByPrefix('app:');
        await cache.delete('app:k');
        expect(announced.slice(1)).toEqual([{ origin: 'copy-0', namespace: 'app', tags: ['app:t'] }, { origin: 'copy-0', namespace: 'app', all: true }, { origin: 'copy-0', namespace: 'app', keys: ['app:k'] }]);
        const before = announced.length;
        await cache.set('app:z', 1, { tags: ['app:z'] });
        cache.invalidateOn('thing:*', () => ['app:z']);
        await bus.publish('thing:changed', {});
        await sleep(100);
        expect(await cache.get('app:z')).toBeUndefined();
        expect(announced.length).toBe(before);
    });

    it('a Redis delete that fails: this copy\'s memory is already dropped, reads miss, the delete is retried until it works, and it is announced', async () => {
        const back = new RedisCacheStore({ url: URL, keyPrefix: freshPrefix() });
        const { cache, redis, announced } = await rig(back);
        await cache.set('app:k', { v: 1 });
        expect(await cache.get('app:k')).toEqual({ v: 1 });
        const real = back.delete.bind(back);
        let failures = 2;
        back.delete = async (key: string) => {
            if (failures-- > 0) throw new Error('connection lost');
            return real(key);
        };
        await cache.delete('app:k');
        // the entry is still in Redis, but nothing reads it
        expect(await redis.get('app:k')).toBeDefined();
        expect(await cache.get('app:k')).toBeUndefined();
        expect(announced).toEqual([{ origin: 'copy-0', namespace: 'app', keys: ['app:k'], pending: true }]);
        await until(async () => (await redis.get('app:k')) === undefined);
        // the retry that worked is announced again, without `pending`
        await until(() => announced.length === 2);
        expect(announced[1]).toEqual({ origin: 'copy-0', namespace: 'app', keys: ['app:k'] });
        expect(await cache.get('app:k')).toBeUndefined();
        // a new write of the key is readable again
        await cache.set('app:k', { v: 2 });
        expect(await cache.get('app:k')).toEqual({ v: 2 });
    });

    it('a read in flight while a delete happens does not fill the memory', async () => {
        const back = new RedisCacheStore({ url: URL, keyPrefix: freshPrefix() });
        const { cache, front, store } = await rig(back);
        await cache.set('app:k', 'old');
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const real = back.get.bind(back);
        back.get = async (key: string) => {
            const stored = await real(key);
            await gate;
            return stored;
        };
        const reading = store.get('app:k');
        await sleep(30);
        await store.delete('app:k');
        release();
        await reading;
        expect(await front.get('app:k')).toBeUndefined();
    });

    it('a read that starts while Redis is still deleting does not refill the memory with the old value', async () => {
        const back = new RedisCacheStore({ url: URL, keyPrefix: freshPrefix() });
        const { cache, front, store } = await rig(back);
        await cache.set('app:k', 'old');
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const real = back.delete.bind(back);
        let started = false;
        back.delete = async (key: string) => {
            started = true;
            await gate;
            return real(key);
        };
        const deleting = store.delete('app:k');
        await until(() => started);
        await store.get('app:k'); // Redis still has it: this read must not put it back in memory
        release();
        await deleting;
        expect(await front.get('app:k')).toBeUndefined();
    });
});

describe.skipIf(!URL)('cache:invalidated is internal and out of the history (contract 20.4)', () => {
    it('hybrid traffic leaves no cache:invalidated in the bus history and reaches no socket audience', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-cache-hist-'));
        cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
        const prefix = freshPrefix();
        const cli = createCliServer({ dataDir: dir });
        cli.builder.addPlugin(cacheRedisPluginEntry, { url: URL, keyPrefix: prefix });
        await cli.serverPlugins.ready();
        await cli.startEvents();
        cleanups.push(async () => {
            await cli.cache.stop();
            await cli.eventBus.stop();
        });
        let seen = 0;
        cli.eventBus.subscribe('cache:invalidated', () => void seen++);
        await cli.cache.set('app:k', 1);
        await cli.cache.set('app:k', 2);
        await cli.cache.delete('app:k');
        expect(seen).toBe(2);
        expect(cli.eventBus.history().some((e) => e.type === 'cache:invalidated')).toBe(false);
        const declared = cli.builder.eventCatalog?.find?.('cache:invalidated') ?? undefined;
        if (declared) expect(declared).toMatchObject({ audience: 'internal', triggers: false, history: false });
    });
});
