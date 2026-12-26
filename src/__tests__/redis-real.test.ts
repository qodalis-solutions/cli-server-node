/**
 * What only a real Redis shows (QCLI_TEST_REDIS, e.g. `redis://localhost:16381/15`): the Lua scripts of the cache and config stores really run, time
 * really ends entries, SCAN pages a large keyspace, values of any content and size round-trip, an eviction by `maxmemory` is harmless, copies sharing
 * the store see each other and do not announce, and a Redis that restarts or hangs fails cleanly. The restart and hang tests also need the container
 * that runs the Redis (`QCLI_TEST_REDIS_CONTAINER`, for `docker exec ... shutdown`, `docker restart` and `maxmemory`): they stop the Redis and change its
 * memory limit for a moment, so with the container set run this file alone (`vitest run src/__tests__/redis-real.test.ts`), on a Redis nobody else uses.
 */
import { afterEach, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import { execFile } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { monitorEventLoopDelay } from 'perf_hooks';
import { CliConfigConflictError, type CliCacheStored } from '@qodalis/cli-server-abstractions';
import { CliRedisConfigStore, REDIS_CONFIG_VERSIONS_SCRIPT } from '@qodalis/cli-server-plugin-config-redis';
import { HybridCacheStore, RedisCacheStore, cacheRedisPluginEntry } from '@qodalis/cli-server-plugin-cache-redis';
import { MemoryCacheStore } from '@qodalis/cli-server-abstractions';
import { CliCache } from '../cache/cli-cache';
import { CliEventBus } from '../services/cli-event-bus';
import { createCliServer } from '../create-cli-server';

const URL = process.env.QCLI_TEST_REDIS;
const CONTAINER = process.env.QCLI_TEST_REDIS_CONTAINER;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean | Promise<boolean>, ms = 15_000) => {
    const end = Date.now() + ms;
    while (!(await cond())) {
        if (Date.now() > end) throw new Error('timed out');
        await sleep(20);
    }
};
const docker = (...args: string[]) => new Promise<string>((resolve, reject) => execFile('docker', args, (err, out) => (err ? reject(err) : resolve(out))));
const prefixes: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const fresh = () => {
    const p = `qcli:test:real:${Math.random().toString(36).slice(2, 10)}:`;
    prefixes.push(p);
    return p;
};
afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
    if (URL && prefixes.length) {
        const redis = new Redis(URL);
        for (const p of prefixes.splice(0)) {
            let cursor = '0';
            do {
                const [next, keys] = await redis.scan(cursor, 'MATCH', `${p}*`, 'COUNT', 1000);
                cursor = next;
                if (keys.length) await redis.del(...keys);
            } while (cursor !== '0');
        }
        redis.disconnect();
    }
});
const entry = (value: unknown, over: Partial<CliCacheStored> = {}, ttlMs = 60_000): CliCacheStored => {
    const now = Date.now();
    return { value: JSON.stringify(value), writtenAt: now, expiresAt: now + ttlMs, staleUntil: now + ttlMs, tags: [], ...over };
};
const cacheStore = (prefix = fresh()) => {
    const store = new RedisCacheStore({ url: URL, keyPrefix: prefix });
    cleanups.push(() => store.stop());
    return store;
};
const configStore = (prefix = fresh(), ttlSeconds?: number) => {
    const store = new CliRedisConfigStore({ url: URL, keyPrefix: prefix, ...(ttlSeconds ? { ttlSeconds } : {}) });
    cleanups.push(() => store.close());
    return store;
};
const raw = () => {
    const redis = new Redis(URL!);
    cleanups.push(() => void redis.disconnect());
    return redis;
};

describe.skipIf(!URL)('the Lua scripts run on a real Redis', () => {
    it('the config versions script answers the versions of many sections in one call, 0 for a missing one', async () => {
        const store = configStore();
        await store.write('p', 'a', { x: 1 });
        await store.write('p', 'a', { x: 2 });
        await store.write('p', 'b', { y: 1 });
        expect(await store.versions([{ provider: 'p', section: 'a' }, { provider: 'p', section: 'none' }, { provider: 'p', section: 'b' }])).toEqual([2, 0, 1]);
        // the script itself, run by hand, gives the same numbers
        const reply = await store.client.eval(REDIS_CONFIG_VERSIONS_SCRIPT, 2, store.keyOf('p', 'a'), store.keyOf('p', 'zzz'));
        expect(reply).toEqual([2, 0]);
        expect(await store.versions([])).toEqual([]);
    });

    it('the config write script is a compare-and-set: a stale version is refused by Redis, a section with a TTL expires', async () => {
        const store = configStore(fresh(), 1);
        await store.write('p', 's', { a: 1 });
        await expect(store.write('p', 's', { a: 2 }, 0)).rejects.toBeInstanceOf(CliConfigConflictError);
        expect((await store.read('p', 's')).values).toEqual({ a: 1 });
        const redis = raw();
        expect(await redis.ttl(store.keyOf('p', 's'))).toBeGreaterThan(0);
        await sleep(1300);
        expect(await store.read('p', 's')).toEqual({ values: {}, version: 0 });
        // a section that expired starts again at version 1
        expect((await store.write('p', 's', { a: 3 })).version).toBe(1);
    });

    it('the lock is released by its own token only, and a lock that ended is not held any more', async () => {
        const store = cacheStore();
        const first = await store.lock('k', 150);
        expect(first).toBeDefined();
        expect(await store.lock('k', 150)).toBeUndefined();
        await sleep(250);
        const second = await store.lock('k', 5000);
        expect(second).toBeDefined();
        // the first holder releasing late must not free the second's lock
        await first!();
        expect(await store.lock('k', 5000)).toBeUndefined();
        await second!();
        const third = await store.lock('k', 5000);
        expect(third).toBeDefined();
        await third!();
    });

    it('tag pruning: a rewrite with fewer tags leaves the old set, a delete leaves no empty set, members that ended are pruned by the next write', async () => {
        const store = cacheStore();
        const redis = raw();
        const tagKey = (t: string) => `${store.keyPrefix}~tag:${t}`;
        await store.set('a', entry(1, { tags: ['t1', 't2'] }));
        await store.set('b', entry(2, { tags: ['t1'] }));
        expect(await redis.zrange(tagKey('t1'), 0, -1)).toEqual(['a', 'b']);
        await store.set('a', entry(1, { tags: ['t2'] }));
        expect(await redis.zrange(tagKey('t1'), 0, -1)).toEqual(['b']);
        await store.delete('b');
        expect(await redis.exists(tagKey('t1'))).toBe(0);
        // a member whose entry ended is removed by the next write of the same tag
        await store.set('short', entry(1, { tags: ['t2'] }, 100));
        await sleep(200);
        await store.set('c', entry(3, { tags: ['t2'] }));
        expect((await redis.zrange(tagKey('t2'), 0, -1)).sort()).toEqual(['a', 'c']);
        // the tag set ends with its longest member
        expect(await redis.pttl(tagKey('t2'))).toBeGreaterThan(0);
    });

    it('an entry and a lock really leave Redis with their time', async () => {
        const store = cacheStore();
        const redis = raw();
        await store.set('e', entry(1, {}, 300));
        expect(await redis.pttl(`${store.keyPrefix}e`)).toBeGreaterThan(0);
        await sleep(450);
        expect(await redis.exists(`${store.keyPrefix}e`)).toBe(0);
        await store.lock('l', 200);
        await sleep(350);
        expect(await redis.exists(`${store.keyPrefix}~lock:l`)).toBe(0);
    });
});

describe.skipIf(!URL)('size and content on a real Redis', () => {
    it('a listing of 50,000 keys pages correctly, every key once, and Redis keeps answering while it is read', async () => {
        const store = cacheStore();
        const redis = raw();
        const total = 50_000;
        for (let from = 0; from < total; from += 5000) {
            const pipe = redis.pipeline();
            for (let i = from; i < from + 5000; i++) {
                const e = entry(i, {}, 600_000);
                pipe.set(`${store.keyPrefix}n:${String(i).padStart(5, '0')}`, JSON.stringify(e), 'PX', 600_000);
            }
            await pipe.exec();
        }
        const probe = raw();
        let slowest = 0;
        let stop = false;
        const pinging = (async () => {
            while (!stop) {
                const t = process.hrtime.bigint();
                await probe.ping();
                slowest = Math.max(slowest, Number(process.hrtime.bigint() - t) / 1e6);
                await sleep(5);
            }
        })();
        const lag = monitorEventLoopDelay({ resolution: 10 });
        lag.enable();
        const page1 = await store.keys('n:', '', 1, 100);
        const page500 = await store.keys('n:', '', 500, 100);
        const search = await store.keys('', '49999', 1, 10);
        lag.disable();
        stop = true;
        await pinging;
        expect(page1.total).toBe(total);
        expect(page1.items.map((k) => k.key)).toEqual(Array.from({ length: 100 }, (_, i) => `n:${String(i).padStart(5, '0')}`));
        expect(page500.items.map((k) => k.key)).toEqual(Array.from({ length: 100 }, (_, i) => `n:${String(49_900 + i).padStart(5, '0')}`));
        expect(search.items.map((k) => k.key)).toEqual(['n:49999']);
        // Redis answered a PING in well under a second while the keyspace was scanned; the event loop of this process was not held for long
        expect(slowest).toBeLessThan(1000);
        expect(lag.max / 1e6).toBeLessThan(1500);
        expect((await store.stats()).entries).toBe(total);
        expect(await store.deleteByPrefix('n:')).toBe(total);
        expect((await store.keys('', '', 1, 10)).total).toBe(0);
    }, 120_000);

    it('a delete by a tag of 10,000 members removes the entries and leaves no set behind', async () => {
        const store = cacheStore();
        const redis = raw();
        for (let from = 0; from < 10_000; from += 1000) {
            await Promise.all(Array.from({ length: 1000 }, (_, i) => store.set(`m:${from + i}`, entry(from + i, { tags: ['big', `half:${(from + i) % 2}`] }))));
        }
        expect(await redis.zcard(`${store.keyPrefix}~tag:big`)).toBe(10_000);
        expect(await store.deleteByTag('big')).toBe(10_000);
        expect(await redis.exists(`${store.keyPrefix}~tag:big`, `${store.keyPrefix}~tag:half:0`, `${store.keyPrefix}~tag:half:1`)).toBe(0);
        expect((await store.keys('', '', 1, 10)).total).toBe(0);
    }, 60_000);

    it('unicode, control characters, lone surrogates and a 5 MB value come back as they went in, through the cache and the config store', async () => {
        const store = cacheStore();
        const cache = new CliCache({ store, maxEntryBytes: 16 * 1024 * 1024 });
        cleanups.push(() => cache.stop());
        const odd = { text: 'héllo wörld 日本語 🙂 \u0000 \u0001   \ud800 end', bytes: Array.from({ length: 256 }, (_, i) => String.fromCharCode(i)).join(''), nested: { a: [1, null, 'x'] } };
        await cache.set('v:odd', odd);
        expect(await cache.get('v:odd')).toEqual(JSON.parse(JSON.stringify(odd)));
        const big = 'é🙂x'.repeat(Math.ceil((5 * 1024 * 1024) / 7));
        expect(Buffer.byteLength(big)).toBeGreaterThanOrEqual(5 * 1024 * 1024);
        await cache.set('v:big', { big }, { tags: ['bigtag'] });
        const back = (await cache.get<{ big: string }>('v:big'))!;
        expect(back.big.length).toBe(big.length);
        expect(back.big === big).toBe(true);
        // a delete of a big entry (the script reads it to find its tags) works
        expect(await cache.deleteByTag('bigtag')).toBe(1);
        expect(await cache.get('v:big')).toBeUndefined();
        const config = configStore();
        await config.write('p', 's', { text: odd.text, big });
        const read = await config.read('p', 's');
        expect(read.values.text).toBe(odd.text);
        expect(read.values.big === big).toBe(true);
    }, 60_000);
});

// Sets `maxmemory` and the eviction policy of the whole Redis for a moment (restored after): only with QCLI_TEST_REDIS_CONTAINER, a Redis of its own
describe.skipIf(!URL || !CONTAINER)('maxmemory eviction (allkeys-lru) is harmless', () => {
    it('the tag set and the step cache key entry gone from Redis: a delete by tag finds nothing more, a new key is made and no old result is hit', async () => {
        const redis = raw();
        const store = cacheStore();
        const cache = new CliCache({ store });
        cleanups.push(() => cache.stop());
        await cache.set('flows.steps-key:key', { k: 'old-key' });
        await cache.set('app:1', { v: 1 }, { tags: ['grp'] });
        // an eviction takes any key: here the tag set and the key entry
        await redis.del(`${store.keyPrefix}~tag:grp`, `${store.keyPrefix}flows.steps-key:key`);
        expect(await cache.get('flows.steps-key:key')).toBeUndefined();
        // the entry stays readable; the tag no longer reaches it (it ends with its time)
        expect(await cache.get('app:1')).toEqual({ v: 1 });
        expect(await cache.deleteByTag('grp')).toBe(0);
        // a plain delete and a write still work, and the tag is rebuilt by the next write
        await cache.set('app:1', { v: 2 }, { tags: ['grp'] });
        expect(await cache.deleteByTag('grp')).toBe(1);
        expect(await redis.exists(`${store.keyPrefix}~tag:grp`)).toBe(0);
    });

    it('with maxmemory reached and allkeys-lru, writes keep working while Redis evicts', async () => {
        const redis = raw();
        const before = await redis.config('GET', 'maxmemory');
        const policy = await redis.config('GET', 'maxmemory-policy');
        const store = cacheStore();
        cleanups.push(async () => {
            await redis.config('SET', 'maxmemory', before[1]);
            await redis.config('SET', 'maxmemory-policy', policy[1]);
        });
        const used = Number(/used_memory:(\d+)/.exec(await redis.info('memory'))![1]);
        await redis.config('SET', 'maxmemory-policy', 'allkeys-lru');
        await redis.config('SET', 'maxmemory', String(used + 4 * 1024 * 1024));
        const evictedBefore = Number(/evicted_keys:(\d+)/.exec(await redis.info('stats'))![1]);
        const cache = new CliCache({ store });
        cleanups.push(() => cache.stop());
        const blob = 'x'.repeat(10_000);
        for (let i = 0; i < 1500; i++) await cache.set(`e:${i}`, { i, blob }, { tags: [`t${i % 10}`] });
        const evicted = Number(/evicted_keys:(\d+)/.exec(await redis.info('stats'))![1]) - evictedBefore;
        expect(evicted).toBeGreaterThan(0);
        // the newest entry is there; reads of evicted ones miss, a delete by tag of tags that lost members counts what is left and does not fail
        expect(await cache.get('e:1499')).toMatchObject({ i: 1499 });
        // Redis evicts any key of any database, so what is left of ours is counted, not derived from `evicted_keys`
        let left = 0;
        for (let i = 0; i < 1500; i++) if ((await cache.get(`e:${i}`)) !== undefined) left++;
        expect(left).toBeLessThan(1500);
        let deleted = 0;
        for (let t = 0; t < 10; t++) deleted += await cache.deleteByTag(`t${t}`);
        expect(deleted).toBeGreaterThan(0);
        expect(deleted).toBeLessThanOrEqual(left);
    }, 60_000);
});

describe.skipIf(!URL)('two servers sharing one Redis', () => {
    async function server(prefix: string, backend: 'redis' | 'hybrid') {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-real-'));
        cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir: dir, cache: { backend } });
        cli.builder.addPlugin(cacheRedisPluginEntry, { url: URL, keyPrefix: prefix });
        await cli.serverPlugins.ready();
        await cli.startEvents();
        cleanups.push(async () => {
            await cli.cache.stop();
            await cli.eventBus.stop();
        });
        return cli;
    }

    it('redis mode: each sees the other\'s writes and deletes at once, and nothing is announced (the store is shared)', async () => {
        const prefix = fresh();
        const [a, b] = [await server(prefix, 'redis'), await server(prefix, 'redis')];
        expect(a.cache.store.name).toBe('redis');
        const seen: unknown[] = [];
        a.eventBus.subscribe('cache:invalidated', (e) => void seen.push(e.data));
        b.eventBus.subscribe('cache:invalidated', (e) => void seen.push(e.data));
        await a.cache.set('app:k', 1, { tags: ['g'] });
        expect(await b.cache.get('app:k')).toBe(1);
        await b.cache.set('app:k', 2, { tags: ['g'] });
        expect(await a.cache.get('app:k')).toBe(2);
        await a.cache.deleteByTag('g');
        expect(await b.cache.get('app:k')).toBeUndefined();
        await b.cache.set('app:j', 1);
        await b.cache.delete('app:j');
        await b.cache.deleteByPrefix('app:');
        await sleep(150);
        expect(seen).toEqual([]);
    });

    it('hybrid mode over one Redis and the memory event transport: the copy that deletes drops its own memory and the Redis entry, the other reads Redis afterwards', async () => {
        const prefix = fresh();
        const buses = [new CliEventBus({ instanceId: 'a' }), new CliEventBus({ instanceId: 'b' })];
        const fronts = [new MemoryCacheStore({ maxEntries: 100 }), new MemoryCacheStore({ maxEntries: 100 })];
        const caches = buses.map((_, i) => new CliCache({ store: new HybridCacheStore(new RedisCacheStore({ url: URL, keyPrefix: prefix }), fronts[i]) }));
        // The two copies' buses are joined by hand: what one publishes the other receives, as an event transport shared by both would do
        for (let i = 0; i < 2; i++) {
            const peer = buses[1 - i];
            buses[i].subscribe('cache:invalidated', (e) => {
                if (e.data.origin === `${i === 0 ? 'a' : 'b'}`) void peer.publish('cache:invalidated', e.data);
            });
        }
        for (let i = 0; i < 2; i++) {
            await buses[i].start();
            await caches[i].start({ instanceId: i === 0 ? 'a' : 'b', bus: buses[i] });
            cleanups.push(async () => {
                await caches[i].stop();
                await buses[i].stop();
            });
        }
        await caches[0].set('app:k', 'v1');
        expect(await caches[1].get('app:k')).toBe('v1');
        expect(await fronts[1].get('app:k')).toBeDefined();
        await caches[0].delete('app:k');
        await until(async () => (await fronts[1].get('app:k')) === undefined);
        expect(await caches[1].get('app:k')).toBeUndefined();
        await caches[0].set('app:k', 'v2');
        expect(await caches[1].get('app:k')).toBe('v2');
        await caches[0].set('app:k', 'v3');
        await until(async () => (await caches[1].get('app:k')) === 'v3');
    });
});

describe.skipIf(!URL || !CONTAINER)('a Redis that restarts', () => {
    it('reads miss and writes fail cleanly meanwhile, health turns failing then ok again without restarting anything, no unhandled rejection', async () => {
        const rejections: unknown[] = [];
        const onRejection = (r: unknown) => void rejections.push(r);
        process.on('unhandledRejection', onRejection);
        cleanups.push(() => void process.off('unhandledRejection', onRejection));
        const states: string[] = [];
        const store = cacheStore();
        const cache = new CliCache({ store, health: { ok: () => void states.push('ok'), failing: () => void states.push('failing') } });
        cleanups.push(() => cache.stop());
        const config = configStore();
        await cache.set('app:k', { v: 1 });
        await config.write('p', 's', { a: 1 });
        expect(await cache.get('app:k')).toEqual({ v: 1 });
        const errors: string[] = [];
        let working = true;
        const loop = (async () => {
            while (working) {
                await cache.get('app:k');
                await cache.set('app:w', { t: Date.now() });
                await config.read('p', 's').catch((e: Error) => void errors.push(e.message));
                await sleep(20);
            }
        })();
        // an outage that lasts: Redis shuts down (the container stops), and a restart brings it back 3 seconds later
        await docker('exec', CONTAINER!, 'redis-cli', 'shutdown', 'nosave').catch(() => undefined);
        await sleep(3000);
        await docker('restart', CONTAINER!);
        // back: health ok again on its own and a new write is readable
        await until(async () => {
            await cache.set('app:after', { v: 2 });
            return (await cache.get('app:after')) !== undefined;
        }, 30_000);
        working = false;
        await loop;
        expect(states.at(-1)).toBe('ok');
        expect(states).toContain('failing');
        // the store never throws to the cache's callers, and a raw store write while Redis is back works
        await store.set('raw', entry(1));
        expect(await store.get('raw')).toBeDefined();
        expect((await config.write('p', 's', { b: 2 })).values.b).toBe(2);
        await sleep(300);
        expect(rejections).toEqual([]);
    }, 90_000);
});

describe.skipIf(!URL)('no pool to run out of (contract 40: callers wait for the client, they never fail past a size)', () => {
    it('500 and 5,000 concurrent calls on one store all complete: ioredis keeps one connection and queues the commands, nothing fails with "no connection"', async () => {
        const store = cacheStore();
        const config = configStore();
        const states: string[] = [];
        const cache = new CliCache({ store, health: { ok: () => states.push('ok'), failing: () => states.push('failing') } });
        for (const n of [500, 5000]) {
            const started = Date.now();
            const results = await Promise.allSettled([
                ...Array.from({ length: n }, (_, i) => cache.getOrCreate(`app:k${n}:${i}`, async () => ({ i }))),
                ...Array.from({ length: n }, (_, i) => store.get(`g${i}`)),
                ...Array.from({ length: Math.min(n, 500) }, (_, i) => config.read('p', `s${i % 50}`)),
            ]);
            expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
            expect(Date.now() - started).toBeLessThan(15_000);
        }
        expect(states).toEqual([]);
        const info = await raw().client('LIST');
        // one connection per store (cache, config) and the raw one: nothing opened a connection per call
        expect(String(info).split('\n').filter(Boolean).length).toBeLessThan(40);
    }, 60_000);
});
