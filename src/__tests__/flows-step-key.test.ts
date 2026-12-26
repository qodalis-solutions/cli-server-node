/** The key of the step cache (contract 39): one random key in the private namespace flows.steps-key, read once per process, dropped by a cache:invalidated that covers it. */
import { describe, expect, it } from 'vitest';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';
import { STEP_KEY_ENTRY, STEP_KEY_NAMESPACE, StepCacheKey, invalidationCoversStepKey } from '../../plugins/flows/steps/step-cache-key';

/** What a store shared by several copies needs for the tests: the flag and a cross-copy lock held in memory. */
class SharedStore extends MemoryCacheStore {
    override readonly shared = true;
    private readonly held = new Set<string>();
    async lock(key: string): Promise<(() => Promise<void>) | undefined> {
        if (this.held.has(key)) return undefined;
        this.held.add(key);
        return async () => void this.held.delete(key);
    }
}

const FULL = `${STEP_KEY_NAMESPACE}:${STEP_KEY_ENTRY}`;
const holderOn = (cache: CliCache) => new StepCacheKey(() => cache.namespace(STEP_KEY_NAMESPACE, { private: true }));

describe('the key of the step cache is made once and kept', () => {
    it('32 random bytes as base64 under flows.steps-key:key, with no expiry in practice, read once per process', async () => {
        const store = new MemoryCacheStore();
        const cache = new CliCache({ store });
        const holder = holderOn(cache);
        const key = (await holder.get())!;
        expect(key.length).toBe(32);
        const stored = await cache.get<string>(FULL);
        expect(stored).toBe(key.toString('base64'));
        expect(Buffer.from(stored!, 'base64').length).toBe(32);
        const entry = (await store.get(FULL))!;
        expect(entry.expiresAt - Date.now()).toBeGreaterThan(5 * 365 * 86_400_000);
        // read once: the entry may vanish, the process keeps what it read
        await cache.delete(FULL);
        expect((await holder.get())!.equals(key)).toBe(true);
        expect(await cache.get(FULL)).toBeUndefined();
    });

    it('two keys are never the same, and concurrent first uses make one key', async () => {
        const one = holderOn(new CliCache({ store: new MemoryCacheStore() }));
        const other = holderOn(new CliCache({ store: new MemoryCacheStore() }));
        expect((await one.get())!.equals((await other.get())!)).toBe(false);
        const cache = new CliCache({ store: new MemoryCacheStore() });
        const holder = holderOn(cache);
        const [a, b, c] = await Promise.all([holder.get(), holder.get(), holder.get()]);
        expect(a!.equals(b!) && b!.equals(c!)).toBe(true);
    });

    it('without a cache service there is no key (the step then just runs)', async () => {
        expect(await new StepCacheKey(() => undefined).get()).toBeUndefined();
    });

    it('two flows services on one shared store get the same key; on stores that are not shared each has its own', async () => {
        const shared = new SharedStore();
        const a = holderOn(new CliCache({ store: shared }));
        const b = holderOn(new CliCache({ store: shared }));
        const [ka, kb] = await Promise.all([a.get(), b.get()]);
        expect(ka!.equals(kb!)).toBe(true);
        const c = holderOn(new CliCache({ store: shared }));
        expect((await c.get())!.equals(ka!)).toBe(true);
        const x = holderOn(new CliCache({ store: new MemoryCacheStore() }));
        const y = holderOn(new CliCache({ store: new MemoryCacheStore() }));
        expect((await x.get())!.equals((await y.get())!)).toBe(false);
    });

    it('an entry that is not 32 bytes of base64 is replaced, not used', async () => {
        const cache = new CliCache({ store: new MemoryCacheStore() });
        await cache.set(FULL, 'short', { ttl: 60 });
        const key = (await holderOn(cache).get())!;
        expect(key.length).toBe(32);
        expect(await cache.get(FULL)).toBe(key.toString('base64'));
    });
});

describe('a cache:invalidated that covers the key drops the kept copy', () => {
    const covering: Array<[string, Record<string, unknown>]> = [
        ['the key', { origin: 'b', namespace: STEP_KEY_NAMESPACE, keys: [FULL] }],
        ['the namespace as all', { origin: 'b', namespace: STEP_KEY_NAMESPACE, all: true }],
        ['everything', { origin: 'b', all: true }],
        ['the empty prefix', { origin: 'b', prefixes: [''] }],
        ['the prefix of the namespace', { origin: 'b', namespace: STEP_KEY_NAMESPACE, prefixes: [`${STEP_KEY_NAMESPACE}:`] }],
        ['the key among others', { origin: 'b', namespace: STEP_KEY_NAMESPACE, keys: ['flows.steps-key:other', FULL] }],
    ];
    const other: Array<[string, Record<string, unknown>]> = [
        ['the namespace flows.steps', { origin: 'b', namespace: 'flows.steps', all: true }],
        ['a key of flows.steps', { origin: 'b', namespace: 'flows.steps', keys: ['flows.steps:f1:1:n:abc'] }],
        ['another key of the namespace', { origin: 'b', namespace: STEP_KEY_NAMESPACE, keys: ['flows.steps-key:other'] }],
        ['a tag', { origin: 'b', namespace: 'flows.steps', tags: ['flows.steps:flow:f1'] }],
        ['a prefix of flows.steps', { origin: 'b', prefixes: ['flows.steps:'] }],
        ['another namespace', { origin: 'b', namespace: 'users', all: true }],
        ['nothing', {}],
    ];

    for (const [name, data] of covering) {
        it(`covered by ${name}: the next use reads the store again and gets the new key`, async () => {
            expect(invalidationCoversStepKey(data)).toBe(true);
            const cache = new CliCache({ store: new MemoryCacheStore() });
            const holder = holderOn(cache);
            const first = (await holder.get())!;
            await cache.delete(FULL);
            holder.invalidated(data);
            const second = (await holder.get())!;
            expect(second.equals(first)).toBe(false);
            expect(await cache.get(FULL)).toBe(second.toString('base64'));
        });
    }

    for (const [name, data] of other) {
        it(`not covered by ${name}: the kept copy stays`, async () => {
            expect(invalidationCoversStepKey(data)).toBe(false);
            const cache = new CliCache({ store: new MemoryCacheStore() });
            const holder = holderOn(cache);
            const first = (await holder.get())!;
            await cache.delete(FULL);
            holder.invalidated(data);
            expect((await holder.get())!.equals(first)).toBe(true);
        });
    }

    it('a copy that picks up the key another copy made reads it from the shared store', async () => {
        const shared = new SharedStore();
        const a = holderOn(new CliCache({ store: shared }));
        const b = holderOn(new CliCache({ store: shared }));
        const first = (await a.get())!;
        expect((await b.get())!.equals(first)).toBe(true);
        // the key is lost and made again by b; a drops its copy on the event and reads b's
        await shared.delete(FULL);
        b.invalidated({ origin: 'a', all: true });
        const second = (await b.get())!;
        expect(second.equals(first)).toBe(false);
        a.invalidated({ origin: 'b', all: true });
        expect((await a.get())!.equals(second)).toBe(true);
    });

    it('a drop while the key is being read is not undone by the late answer', async () => {
        const cache = new CliCache({ store: new MemoryCacheStore() });
        const holder = holderOn(cache);
        const pending = holder.get();
        holder.invalidated({ origin: 'b', all: true });
        const late = (await pending)!;
        await cache.delete(FULL);
        expect((await holder.get())!.equals(late)).toBe(false);
    });
});
