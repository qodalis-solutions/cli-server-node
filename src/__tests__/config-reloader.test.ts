/** Settings catch up (contract 36): a failed reload is tried again with a backoff, and a copy compares its sections' versions with the store on a timer. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryConfigStore, type CliConfigStoredSection, type CliConfigValue, type ICliConfigStore } from '@qodalis/cli-server-abstractions';
import { ConfigReloader } from '../config/config-reloader';

/** A provider of one section that holds a version, as the stored providers do. */
function fakeProvider(store: ICliConfigStore, held: { v: number }, options: { failures?: { n: number } } = {}) {
    const calls: string[] = [];
    return {
        calls,
        provider: {
            id: 'billing',
            title: 'Billing',
            async getSections() {
                return [];
            },
            heldVersions: () => ({ store, sections: [{ id: 'invoices', version: held.v }] }),
            async reloadSection(section: string) {
                calls.push(section);
                if (options.failures && options.failures.n > 0) {
                    options.failures.n--;
                    throw new Error('the store is down');
                }
                const fresh = await store.read('billing', section);
                if (fresh.version <= held.v) return false;
                held.v = fresh.version;
                return true;
            },
        },
    };
}

function rig(store: ICliConfigStore, held: { v: number }, failures?: { n: number }) {
    const { provider, calls } = fakeProvider(store, held, { failures });
    const health = { ok: vi.fn(), failing: vi.fn() };
    const warn = vi.fn();
    const reloader = new ConfigReloader({
        registry: { providers: [provider], find: () => provider } as any,
        instanceId: 'x',
        health,
        warn,
        retryBaseMs: 5_000,
        retryMaxMs: 300_000,
        checkIntervalMs: 300_000,
    });
    return { reloader, calls, health, warn };
}

describe('ConfigReloader catch-up', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const event = (section = 'invoices') => ({ data: { provider: 'billing', section, origin: 'other' } }) as any;

    it('retries a failed reload after 5 s, doubling, until it works, then clears the health entry', async () => {
        const store = new InMemoryConfigStore();
        await store.write('billing', 'invoices', { a: 1 });
        const held = { v: 0 };
        const { reloader, calls, health } = rig(store, held, { n: 3 });
        await reloader.handle(event(), 'core');
        expect(calls.length).toBe(1);
        expect(health.failing).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(calls.length).toBe(1);
        await vi.advanceTimersByTimeAsync(1); // 5 s
        expect(calls.length).toBe(2);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(calls.length).toBe(2);
        await vi.advanceTimersByTimeAsync(1); // + 10 s
        expect(calls.length).toBe(3);
        await vi.advanceTimersByTimeAsync(20_000); // + 20 s: the fourth works
        expect(calls.length).toBe(4);
        expect(held.v).toBe(1);
        expect(health.ok).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(calls.length).toBe(4);
        reloader.stop();
    });

    it('the backoff is at most 5 minutes', async () => {
        const store = new InMemoryConfigStore();
        await store.write('billing', 'invoices', { a: 1 });
        const { reloader, calls } = rig(store, { v: 0 }, { n: 1000 });
        await reloader.handle(event(), 'core');
        // 5, 10, 20, 40, 80, 160 s, then 300 s each
        await vi.advanceTimersByTimeAsync(5_000 + 10_000 + 20_000 + 40_000 + 80_000 + 160_000);
        expect(calls.length).toBe(7);
        await vi.advanceTimersByTimeAsync(300_000);
        expect(calls.length).toBe(8);
        await vi.advanceTimersByTimeAsync(300_000);
        expect(calls.length).toBe(9);
        reloader.stop();
    });

    it('every 5 minutes the versions are compared in one query and the sections that are behind are reloaded', async () => {
        const store = new InMemoryConfigStore();
        const versions = vi.spyOn(store, 'versions');
        await store.write('billing', 'invoices', { a: 1 });
        const held = { v: 1 };
        const { reloader, calls } = rig(store, held);
        reloader.start();
        await vi.advanceTimersByTimeAsync(300_000);
        expect(versions).toHaveBeenCalledTimes(1);
        expect(versions.mock.calls[0][0]).toEqual([{ provider: 'billing', section: 'invoices' }]);
        expect(calls).toEqual([]); // not behind: nothing reloaded
        await store.write('billing', 'invoices', { a: 2 }); // an event was lost
        await vi.advanceTimersByTimeAsync(300_000);
        expect(calls).toEqual(['invoices']);
        expect(held.v).toBe(2);
        reloader.stop();
    });

    it('a section that is behind raises config:reload until it is caught up', async () => {
        const store = new InMemoryConfigStore();
        await store.write('billing', 'invoices', { a: 1 });
        const held = { v: 0 };
        const { reloader, health } = rig(store, held, { n: 1 });
        reloader.start();
        await vi.advanceTimersByTimeAsync(300_000);
        expect(health.failing).toHaveBeenCalled();
        expect(health.failing.mock.calls[0][0]).toContain('behind');
        expect(health.ok).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5_000); // the retry works
        expect(held.v).toBe(1);
        expect(health.ok).toHaveBeenCalledTimes(1);
        reloader.stop();
    });

    it('stop() ends the timers: no check and no retry runs afterwards, and nothing keeps the process alive', async () => {
        const store = new InMemoryConfigStore();
        const versions = vi.spyOn(store, 'versions');
        await store.write('billing', 'invoices', { a: 1 });
        const { reloader, calls } = rig(store, { v: 0 }, { n: 1000 });
        reloader.start();
        await reloader.handle(event(), 'core');
        expect(vi.getTimerCount()).toBe(2); // the check and the retry
        reloader.stop();
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(versions).not.toHaveBeenCalled();
        expect(calls.length).toBe(1);
    });

    it('the timers do not keep the process alive (unref)', () => {
        const store = new InMemoryConfigStore();
        const { reloader } = rig(store, { v: 0 });
        const unref = vi.fn();
        const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => ({ unref, ref: vi.fn() })) as any);
        reloader.start();
        spy.mockRestore();
        expect(unref).toHaveBeenCalled();
        reloader.stop();
    });

    it('an in-memory store answers the versions of the sections asked for (0 for none)', async () => {
        const store = new InMemoryConfigStore();
        await store.write('p', 's', { a: 1 });
        await store.write('p', 's', { a: 2 });
        expect(await store.versions!([{ provider: 'p', section: 's' }, { provider: 'p', section: 'none' }])).toEqual([2, 0]);
    });
});

type Unused = CliConfigStoredSection | CliConfigValue;
