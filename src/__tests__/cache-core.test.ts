/** The core cache over the memory store (contract sections 11 and 17): ttl, sliding expiry, eviction, single flight, stale-while-revalidate, tags, namespaces, counters, a failing store. */
import { describe, expect, it } from 'vitest';
import type { CliCacheStored, ICliCacheStore } from '@qodalis/cli-server-abstractions';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';
import { CliEventBus } from '../services/cli-event-bus';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rig(options: { maxEntries?: number; maxBytes?: number; maxEntryBytes?: number; defaultTtl?: number } = {}) {
    let now = 1_000_000;
    const store = new MemoryCacheStore({ maxEntries: options.maxEntries, maxBytes: options.maxBytes, now: () => now });
    const health: string[] = [];
    const cache = new CliCache({ store, now: () => now, defaultTtl: options.defaultTtl, maxEntryBytes: options.maxEntryBytes, health: { ok: () => health.push('ok'), failing: (m) => health.push(`failing: ${m}`) } });
    return { cache, store, health, tick: (seconds: number) => void (now += seconds * 1000) };
}

describe('cache values and expiry', () => {
    it('values are JSON: readers never share an object, null is a value, undefined and cycles cannot be cached', async () => {
        const { cache } = rig();
        const original = { a: [1, 2], b: { c: 'x' } };
        await cache.set('k', original);
        original.a.push(3);
        const first = (await cache.get<typeof original>('k'))!;
        expect(first).toEqual({ a: [1, 2], b: { c: 'x' } });
        first.a.push(9);
        expect(await cache.get('k')).toEqual({ a: [1, 2], b: { c: 'x' } });
        await cache.set('nothing', null);
        expect(await cache.get('nothing')).toBeNull();
        expect(await cache.get('absent')).toBeUndefined();
        await expect(cache.set('u', undefined)).rejects.toThrow(/not JSON/);
        const cyc: Record<string, unknown> = {};
        cyc.self = cyc;
        await expect(cache.set('c', cyc)).rejects.toThrow(/cannot be cached/);
    });

    it('keys are 1 to 512 characters without control characters; at most 16 tags', async () => {
        const { cache } = rig();
        await expect(cache.set('', 1)).rejects.toThrow(/1 to 512/);
        await expect(cache.set('x'.repeat(513), 1)).rejects.toThrow(/1 to 512/);
        await expect(cache.get('a\nb')).rejects.toThrow(/control/);
        await cache.set('x'.repeat(512), 1);
        await expect(cache.set('k', 1, { tags: Array.from({ length: 17 }, (_, i) => `t${i}`) })).rejects.toThrow(/16 tags/);
    });

    it('ttl: default 300 s, an entry expires, ttl 0 or less is not stored', async () => {
        const { cache, tick } = rig();
        await cache.set('a', 1);
        await cache.set('b', 2, { ttl: 10 });
        await cache.set('z', 3, { ttl: 0 });
        expect(await cache.get('z')).toBeUndefined();
        tick(11);
        expect(await cache.get('b')).toBeUndefined();
        expect(await cache.get('a')).toBe(1);
        tick(300);
        expect(await cache.get('a')).toBeUndefined();
    });

    it('sliding expiry: every read moves the expiry, never beyond ttl from the write', async () => {
        const { cache, tick } = rig();
        await cache.set('s', 'v', { ttl: 100, slidingTtl: 30 });
        tick(20);
        expect(await cache.get('s')).toBe('v');
        tick(20);
        expect(await cache.get('s')).toBe('v');
        tick(20);
        expect(await cache.get('s')).toBe('v');
        tick(20);
        expect(await cache.get('s')).toBe('v');
        // 80 s since the write; the expiry was moved to the 100 s cap
        tick(21);
        expect(await cache.get('s')).toBeUndefined();
        await cache.set('t', 'v', { ttl: 100, slidingTtl: 30 });
        tick(31);
        expect(await cache.get('t')).toBeUndefined();
    });
});

describe('cache eviction and limits', () => {
    it('the least recently used entry goes first when over maxEntries, and the eviction is counted', async () => {
        const { cache } = rig({ maxEntries: 3 });
        await cache.set('n1:a', 1);
        await cache.set('n2:b', 2);
        await cache.set('n3:c', 3);
        await cache.get('n1:a');
        await cache.set('n4:d', 4);
        expect(await cache.get('n2:b')).toBeUndefined();
        expect(await cache.get('n1:a')).toBe(1);
        const stats = await cache.statistics();
        expect(stats.entries).toBe(3);
        expect(stats.namespaces.find((n) => n.name === 'n2')).toMatchObject({ evictions: 1, entries: 0 });
        expect(stats).toMatchObject({ backend: 'memory', shared: false, lists: true, maxEntries: 3 });
    });

    it('bounded by bytes of values too', async () => {
        const { cache } = rig({ maxBytes: 100 });
        for (const k of ['a:k', 'b:k', 'c:k']) await cache.set(k, 'x'.repeat(40));
        // each value is 42 bytes of JSON: two fit
        expect((await cache.statistics()).entries).toBe(2);
        expect(await cache.get('a:k')).toBeUndefined();
        expect(await cache.get('c:k')).toBe('x'.repeat(40));
    });

    it('an entry over maxEntryBytes is not stored: set resolves and `rejected` grows', async () => {
        const { cache } = rig({ maxEntryBytes: 50 });
        await cache.set('big', 'x'.repeat(100));
        expect(await cache.get('big')).toBeUndefined();
        expect((await cache.statistics()).namespaces.find((n) => n.name === 'default')).toMatchObject({ rejected: 1, sets: 0 });
    });

    it('the sweep removes expired entries', async () => {
        const { cache, store, tick } = rig();
        await cache.set('a', 1, { ttl: 5 });
        await cache.set('b', 1, { ttl: 500 });
        tick(10);
        expect(store.sweep()).toBe(1);
        expect((await cache.statistics()).entries).toBe(1);
    });
});

describe('getOrCreate', () => {
    it('single flight: 50 concurrent callers run the factory once; a miss is counted for the first and the factory time kept', async () => {
        const { cache } = rig();
        let runs = 0;
        const factory = async () => {
            runs++;
            await new Promise((r) => setTimeout(r, 20));
            return { n: runs };
        };
        const results = await Promise.all(Array.from({ length: 50 }, () => cache.getOrCreate('f:one', factory)));
        expect(runs).toBe(1);
        expect(new Set(results.map((r) => r.n))).toEqual(new Set([1]));
        expect(await cache.getOrCreate('f:one', factory)).toEqual({ n: 1 });
        expect(runs).toBe(1);
        const row = (await cache.statistics()).namespaces.find((n) => n.name === 'f')!;
        expect(row.factoryCount).toBe(1);
        expect(row.hits).toBe(1);
    });

    it('a factory that throws caches nothing and every waiting caller gets the error; the next call tries again', async () => {
        const { cache } = rig();
        let runs = 0;
        const failing = async () => {
            runs++;
            await new Promise((r) => setTimeout(r, 10));
            throw new Error('boom');
        };
        const settled = await Promise.allSettled(Array.from({ length: 5 }, () => cache.getOrCreate('e', failing)));
        expect(settled.every((s) => s.status === 'rejected' && (s.reason as Error).message === 'boom')).toBe(true);
        expect(runs).toBe(1);
        expect(await cache.getOrCreate('e', async () => 'fine')).toBe('fine');
    });

    it('stale-while-revalidate: in the window the old value comes at once and one refresh runs; a failed refresh keeps the old value until the window ends', async () => {
        const { cache, tick } = rig();
        let version = 1;
        let fail = false;
        let runs = 0;
        const factory = async () => {
            runs++;
            await new Promise((r) => setTimeout(r, 10));
            if (fail) throw new Error('down');
            return `v${version}`;
        };
        const options = { ttl: 10, staleWhileRevalidate: 30 };
        expect(await cache.getOrCreate('s', factory, options)).toBe('v1');
        version = 2;
        tick(15);
        // stale: the old value now, one refresh in the background however many ask
        const answers = await Promise.all([cache.getOrCreate('s', factory, options), cache.getOrCreate('s', factory, options), cache.getOrCreate('s', factory, options)]);
        expect(answers).toEqual(['v1', 'v1', 'v1']);
        await new Promise((r) => setTimeout(r, 40));
        expect(runs).toBe(2);
        expect(await cache.getOrCreate('s', factory, options)).toBe('v2');
        // a failing refresh keeps the old value
        fail = true;
        version = 3;
        tick(15);
        expect(await cache.getOrCreate('s', factory, options)).toBe('v2');
        await new Promise((r) => setTimeout(r, 40));
        expect(await cache.getOrCreate('s', factory, options)).toBe('v2');
        // after the window the factory runs for the caller (and its error is the caller's)
        tick(60);
        await expect(cache.getOrCreate('s', factory, options)).rejects.toThrow('down');
        // plain get never answers a stale entry
        fail = false;
        await cache.set('g', 1, { ttl: 5, staleWhileRevalidate: 60 });
        tick(10);
        expect(await cache.get('g')).toBeUndefined();
    });
});

describe('tags, prefixes, namespaces', () => {
    it('deleteByTag and deleteByPrefix', async () => {
        const { cache } = rig();
        await cache.set('a:1', 1, { tags: ['x', 'y'] });
        await cache.set('a:2', 2, { tags: ['x'] });
        await cache.set('b:1', 3, { tags: ['y'] });
        expect(await cache.deleteByTag('x')).toBe(2);
        expect(await cache.get('a:1')).toBeUndefined();
        expect(await cache.get('b:1')).toBe(3);
        await cache.set('b:2', 4);
        expect(await cache.deleteByPrefix('b:')).toBe(2);
        await cache.set('c', 1);
        expect(await cache.deleteByPrefix('')).toBe(1);
        expect((await cache.statistics()).entries).toBe(0);
    });

    it('a namespace view prefixes keys, prefixes and tags; counters are per namespace; a key without `:` is in `default`', async () => {
        const { cache } = rig();
        const weather = cache.namespace('weather');
        await weather.set('london', { t: 12 }, { tags: ['cities'] });
        expect(await cache.get('weather:london')).toEqual({ t: 12 });
        expect(await weather.get('london')).toEqual({ t: 12 });
        await cache.set('weather:paris', 1, { tags: ['weather:cities'] });
        expect(await weather.deleteByTag('cities')).toBe(2);
        await weather.set('a:b', 1);
        const nested = weather.namespace('a');
        expect(await nested.get('b')).toBe(1);
        expect(await weather.deleteByPrefix('a:')).toBe(1);
        await cache.set('plain', 1);
        const stats = await cache.statistics();
        expect(stats.namespaces.map((n) => n.name)).toEqual(['default', 'weather']);
        expect(stats.namespaces.find((n) => n.name === 'weather')).toMatchObject({ sets: 3 });
        expect(() => cache.namespace('a:b')).toThrow();
    });

    it('keys are listed per namespace, sorted, filtered and paged; entry shows the value', async () => {
        const { cache } = rig();
        for (const k of ['n:b', 'n:a', 'n:c', 'other:x']) await cache.set(k, k, { tags: ['t'] });
        const page = await cache.keys('n', '', 1, 2);
        expect(page.total).toBe(3);
        expect(page.items.map((k) => k.key)).toEqual(['n:a', 'n:b']);
        expect((await cache.keys(undefined, 'x', 1, 10)).items.map((k) => k.key)).toEqual(['other:x']);
        expect(await cache.entry('n:a')).toMatchObject({ key: 'n:a', value: '"n:a"', tags: ['t'] });
        expect(await cache.entry('nope')).toBeUndefined();
        expect(await cache.clearNamespace('n')).toBe(3);
    });

    it('invalidateOn deletes tags when an event arrives; the view prefixes them; unsubscribe stops it', async () => {
        const { cache } = rig();
        const bus = new CliEventBus();
        cache.attachBus(bus);
        const view = cache.namespace('content');
        await view.set('article:1', 'a', { tags: ['articles'] });
        const off = view.invalidateOn('content:*', (e) => (e.type === 'content:changed' ? ['articles'] : []));
        await bus.publish('content:changed', {});
        await bus.idle();
        expect(await view.get('article:1')).toBeUndefined();
        await view.set('article:1', 'a', { tags: ['articles'] });
        off();
        await bus.publish('content:changed', {});
        await bus.idle();
        expect(await view.get('article:1')).toBe('a');
    });
});

describe('a failing store', () => {
    it('behaves as empty: get misses, set does nothing, getOrCreate runs the factory, nothing throws; health fails then recovers', async () => {
        let broken = true;
        const inner = new MemoryCacheStore();
        const store: ICliCacheStore = {
            name: 'flaky',
            shared: false,
            lists: true,
            get: async (k) => (broken ? Promise.reject(new Error('down')) : inner.get(k)),
            set: async (k: string, e: CliCacheStored) => (broken ? Promise.reject(new Error('down')) : inner.set(k, e)),
            delete: async (k) => (broken ? Promise.reject(new Error('down')) : inner.delete(k)),
            deleteByTag: async (t) => (broken ? Promise.reject(new Error('down')) : inner.deleteByTag(t)),
            deleteByPrefix: async (p) => (broken ? Promise.reject(new Error('down')) : inner.deleteByPrefix(p)),
            keys: async (...a) => (broken ? Promise.reject(new Error('down')) : inner.keys(...a)),
            stats: async () => (broken ? Promise.reject(new Error('down')) : inner.stats()),
        };
        const health: string[] = [];
        const cache = new CliCache({ store, health: { ok: () => health.push('ok'), failing: (m) => health.push(m) } });
        expect(await cache.get('a')).toBeUndefined();
        await cache.set('a', 1);
        expect(await cache.delete('a')).toBe(false);
        expect(await cache.deleteByTag('t')).toBe(0);
        let runs = 0;
        expect(await cache.getOrCreate('a', async () => ++runs)).toBe(1);
        expect(await cache.getOrCreate('a', async () => ++runs)).toBe(2);
        expect((await cache.statistics()).entries).toBe(0);
        expect(health).toHaveLength(1);
        expect(health[0]).toMatch(/^the cache store flaky failed: down/);
        broken = false;
        await cache.set('a', 1);
        expect(await cache.get('a')).toBe(1);
        expect(health).toEqual([expect.stringMatching(/failed/), 'ok']);
    });
});

describe('a store that answers from memory while its backend is down (the Redis hybrid)', () => {
    it('a hit served from memory does not turn the health ok: only a ping that works does', async () => {
        let up = true;
        let pings = 0;
        const inner = new MemoryCacheStore();
        const down = () => Promise.reject(new Error('redis down'));
        const store: ICliCacheStore = {
            name: 'hybrid',
            shared: false,
            lists: true,
            get: (k) => inner.get(k),
            set: async (k: string, e: CliCacheStored) => (up ? inner.set(k, e) : down()),
            delete: async (k) => (up ? inner.delete(k) : down()),
            deleteByTag: async (t) => (up ? inner.deleteByTag(t) : down()),
            deleteByPrefix: async (p) => (up ? inner.deleteByPrefix(p) : down()),
            keys: async (...a) => inner.keys(...a),
            stats: async () => inner.stats(),
            ping: async () => {
                pings++;
                if (!up) throw new Error('redis down');
            },
        };
        const health: string[] = [];
        const cache = new CliCache({ store, health: { ok: () => health.push('ok'), failing: (m) => health.push(m) } });
        await cache.set('a', 1);
        up = false;
        await cache.set('b', 2);
        expect(health).toEqual([expect.stringMatching(/failed: redis down/)]);
        // reads of what memory has succeed, but say nothing about Redis
        for (let i = 0; i < 5; i++) expect(await cache.get('a')).toBe(1);
        await sleep(30);
        expect(health).toHaveLength(1);
        up = true;
        expect(await cache.get('a')).toBe(1);
        await sleep(30);
        expect(health).toEqual([expect.stringMatching(/failed/), 'ok']);
        expect(pings).toBeGreaterThan(0);
        // one probe at a time, not one per read
        up = false;
        await cache.set('c', 3);
        const before = pings;
        await Promise.all(Array.from({ length: 50 }, () => cache.get('a')));
        await sleep(30);
        expect(pings - before).toBeLessThanOrEqual(2);
    });
});

describe('cache.local and the invalidation counter (contract 20.1)', () => {
    const make = () => {
        const store = new MemoryCacheStore();
        const sets: string[] = [];
        const set = store.set.bind(store);
        store.set = async (k, e) => (sets.push(k), set(k, e));
        return { cache: new CliCache({ store }), sets };
    };

    it('local is process memory whatever the store: its entries are not in the store, not listed by main, a store of its own (listed, cleared) in the API', async () => {
        const { cache, sets } = make();
        await cache.local.set('users:p', { a: 1 }, { ttl: 30 });
        await cache.namespace('users').local.set('q', 2, { ttl: 30 });
        expect(await cache.local.get('users:p')).toEqual({ a: 1 });
        expect(await cache.get('users:p')).toBeUndefined();
        expect(await cache.entry('users:p')).toBeUndefined();
        expect((await cache.keys(undefined, '', 1, 10)).total).toBe(0);
        expect(sets).toEqual([]);
        const stats = (await cache.statistics()).namespaces;
        expect(stats.find((n) => n.name === 'users')?.entries ?? 0).toBe(0);
        const local = cache.forStore('local')!;
        expect((await local.statistics()).namespaces.find((n) => n.name === 'users')).toMatchObject({ entries: 2 });
        expect(await local.clearNamespace('users')).toBe(2);
        expect(await cache.local.get('users:p')).toBeUndefined();
        await cache.local.set('users:p', { a: 1 }, { ttl: 30 });
        await cache.namespace('users').local.set('q', 2, { ttl: 30 });
        expect(await cache.forStore('local')!.clearNamespace('users')).toBe(2);
        await cache.local.set('users:p', 1);
        expect(await cache.forStore('local')!.clearAll()).toBe(1);
        expect(await cache.local.get('users:p')).toBeUndefined();
    });

    it('a getOrCreate whose read was in flight during a delete, tag delete or prefix delete returns its value but does not keep it', async () => {
        const { cache } = make();
        for (const invalidate of [() => cache.delete('a:k'), () => cache.deleteByTag('a:t'), () => cache.deleteByPrefix('a:')]) {
            let release!: () => void;
            const gate = new Promise<void>((r) => (release = r));
            const pending = cache.getOrCreate('a:k', async () => (await gate, 'old'), { ttl: 30, tags: ['a:t'] });
            await new Promise((r) => setTimeout(r, 10));
            await invalidate();
            release();
            expect(await pending).toBe('old');
            expect(await cache.get('a:k')).toBeUndefined();
        }
        // another namespace's delete does not stop it being kept
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const pending = cache.getOrCreate('a:k', async () => (await gate, 'kept'), { ttl: 30 });
        await new Promise((r) => setTimeout(r, 10));
        await cache.delete('b:other');
        release();
        await pending;
        expect(await cache.get('a:k')).toBe('kept');
    });

    it('tagsFrom adds tags from the value; invalidatePrefixOn deletes by prefix when an event arrives', async () => {
        const { cache } = make();
        await cache.getOrCreate('a:k', async () => ({ id: 7 }), { ttl: 30, tagsFrom: (v) => [`a:id:${v.id}`] });
        expect(await cache.deleteByTag('a:id:7')).toBe(1);
        await cache.set('a:x:1', 1);
        await cache.set('a:y:1', 1);
        const bus = new CliEventBus();
        cache.attachBus(bus);
        cache.namespace('a').invalidatePrefixOn('thing:*', () => ['x:']);
        await bus.publish('thing:changed', {}, 'internal' as never);
        await new Promise((r) => setTimeout(r, 20));
        expect(await cache.get('a:x:1')).toBeUndefined();
        expect(await cache.get('a:y:1')).toBe(1);
    });
});

describe('no namespace holds more than half of the memory store (contract 20.2)', () => {
    it('a flood of keys in one namespace evicts its own entries, not another namespace\'s', async () => {
        const cache = new CliCache({ store: new MemoryCacheStore({ maxEntries: 100 }) });
        for (let i = 0; i < 10; i++) await cache.set(`keep:${i}`, i);
        for (let i = 0; i < 1000; i++) await cache.set(`http:flood:${i}`, i);
        const stats = await cache.statistics();
        expect(stats.namespaces.find((n) => n.name === 'http')!.entries).toBe(50);
        expect(stats.namespaces.find((n) => n.name === 'keep')!.entries).toBe(10);
        // the flood's own least recently used went; the newest are there
        expect(await cache.get('http:flood:999')).toBe(999);
        expect(await cache.get('http:flood:0')).toBeUndefined();
    });

    it('the same by bytes', async () => {
        const cache = new CliCache({ store: new MemoryCacheStore({ maxBytes: 1000 }) });
        await cache.set('keep:a', 'k'.repeat(100));
        for (let i = 0; i < 20; i++) await cache.set(`big:${i}`, 'x'.repeat(100));
        expect(await cache.get('keep:a')).toBe('k'.repeat(100));
        const big = (await cache.statistics()).namespaces.find((n) => n.name === 'big')!;
        expect(big.bytes).toBeLessThanOrEqual(500);
    });
});

describe('the core cache rules of the review (contract 20.3)', () => {
    const make = (now?: () => number) => new CliCache({ store: new MemoryCacheStore({ now }), ...(now ? { now } : {}) });

    it('more than 16 tags, or an invalid tag, makes set (and getOrCreate) throw; nothing is cut', async () => {
        const cache = make();
        const tags = Array.from({ length: 17 }, (_, i) => `t${i}`);
        await expect(cache.set('a:k', 1, { tags })).rejects.toThrow(/at most 16 tags/);
        await expect(cache.set('a:k', 1, { tags: ['bad\ntag'] })).rejects.toThrow(/tag:/);
        await expect(cache.getOrCreate('a:k', async () => 1, { tags })).rejects.toThrow(/at most 16 tags/);
        await expect(cache.getOrCreate('a:k2', async () => 1, { tagsFrom: () => tags })).rejects.toThrow(/at most 16 tags/);
        expect(await cache.get('a:k')).toBeUndefined();
        await cache.set('a:k', 1, { tags: tags.slice(0, 16) });
        expect(await cache.get('a:k')).toBe(1);
    });

    it('a factory that never settles fails its callers with a timeout and frees the key', async () => {
        const cache = make();
        const never = () => new Promise<number>(() => undefined);
        const started = Date.now();
        const both = await Promise.allSettled([cache.getOrCreate('a:k', never, { factoryTimeout: 0.05 }), cache.getOrCreate('a:k', never, { factoryTimeout: 0.05 })]);
        expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
        expect(String((both[0] as PromiseRejectedResult).reason)).toMatch(/did not finish in 0.05 seconds/);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(await cache.getOrCreate('a:k', async () => 7)).toBe(7);
    });

    it('every caller of one flight gets its own copy of the value (JSON round trip, a Date is a string for all)', async () => {
        const cache = make();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const calls = [1, 2, 3].map(() => cache.getOrCreate('a:k', async () => (await gate, { list: [1], when: new Date(0) })));
        await sleep(20);
        release();
        const [a, b, c] = await Promise.all(calls);
        expect(a).toEqual({ list: [1], when: '1970-01-01T00:00:00.000Z' });
        a.list.push(2);
        expect(b.list).toEqual([1]);
        expect(c).not.toBe(b);
        expect(await cache.get('a:k')).toEqual({ list: [1], when: '1970-01-01T00:00:00.000Z' });
    });

    it('a failed stale-while-revalidate refresh is not tried again for 30 seconds (or the rest of the window)', async () => {
        let t = 1_000_000;
        const cache = make(() => t);
        await cache.set('a:k', 'old', { ttl: 10, staleWhileRevalidate: 100 });
        t += 11_000;
        let runs = 0;
        const failing = async () => {
            runs++;
            throw new Error('upstream down');
        };
        for (let i = 0; i < 5; i++) expect(await cache.getOrCreate('a:k', failing, { ttl: 10, staleWhileRevalidate: 100 })).toBe('old');
        await sleep(20);
        expect(runs).toBe(1);
        t += 31_000;
        expect(await cache.getOrCreate('a:k', failing, { ttl: 10, staleWhileRevalidate: 100 })).toBe('old');
        await sleep(20);
        expect(runs).toBe(2);
        // a refresh that works replaces the entry
        t += 31_000;
        expect(await cache.getOrCreate('a:k', async () => 'new', { ttl: 10, staleWhileRevalidate: 100 })).toBe('old');
        await sleep(20);
        expect(await cache.get('a:k')).toBe('new');
    });
});
