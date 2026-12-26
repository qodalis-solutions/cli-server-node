/** Contract 40: a failing store is pinged every 5 seconds until it answers, so an idle server's `cache` health recovers; no timer is left after stop. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryCacheStore, type ICliCacheStore } from '@qodalis/cli-server-abstractions';
import { CliCache } from '../cache/cli-cache';
import { RecoveryPing } from '../health-recovery';
import { createCliServer } from '../create-cli-server';

afterEach(() => vi.useRealTimers());

/** A memory store that fails every call while `down` and counts its pings. */
function flaky(): ICliCacheStore & { down: boolean; pings: number } {
    const inner = new MemoryCacheStore();
    const store = Object.assign(Object.create(inner), {
        name: 'flaky',
        down: true,
        pings: 0,
        async get(key: string) {
            if (store.down) throw new Error('Command timed out');
            return inner.get(key);
        },
        async ping() {
            store.pings++;
            if (store.down) throw new Error('Command timed out');
        },
    });
    return store;
}

describe('a failing cache store is pinged every 5 seconds until it answers (contract 40)', () => {
    it('the health turns ok by itself while no call reaches the store, then no timer is left', async () => {
        vi.useFakeTimers();
        const events: string[] = [];
        const store = flaky();
        const cache = new CliCache({ store, health: { ok: () => events.push('ok'), failing: () => events.push('failing') } });
        expect(await cache.get('a')).toBeUndefined();
        expect(events).toEqual(['failing']);
        expect(store.pings).toBe(0);

        await vi.advanceTimersByTimeAsync(4999);
        expect(store.pings).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(store.pings).toBe(1);
        await vi.advanceTimersByTimeAsync(5000);
        expect(store.pings).toBe(2);
        expect(events).toEqual(['failing']);

        store.down = false;
        await vi.advanceTimersByTimeAsync(5000);
        expect(store.pings).toBe(3);
        expect(events).toEqual(['failing', 'ok']);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(store.pings).toBe(3);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('stop() leaves no timer, and a store without a ping is not polled', async () => {
        vi.useFakeTimers();
        const store = flaky();
        const cache = new CliCache({ store, health: { ok() {}, failing() {} } });
        await cache.get('a');
        expect(vi.getTimerCount()).toBe(1);
        await cache.stop();
        expect(vi.getTimerCount()).toBe(0);

        const plain: ICliCacheStore = Object.assign(Object.create(new MemoryCacheStore()), { get: async () => { throw new Error('boom'); } });
        (plain as { ping?: unknown }).ping = undefined;
        const noPing = new CliCache({ store: plain, health: { ok() {}, failing() {} } });
        await noPing.get('a');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('a server whose store did not answer at start is ok again after the first ping that does', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const store = flaky();
        const cli = createCliServer({});
        cli.builder.setCacheStore(store);
        await cli.startEvents();
        expect(cli.serviceHealth.get('cache')?.state).toBe('failing');
        store.down = false;
        await vi.advanceTimersByTimeAsync(5000);
        expect(cli.serviceHealth.get('cache')?.state).toBe('ok');
        await cli.eventBus.stop();
        await cli.cache.stop();
    });
});

describe('RecoveryPing', () => {
    it('start is idempotent, one ping at a time, and an answer ends it', async () => {
        vi.useFakeTimers();
        let pings = 0;
        let up = false;
        let recovered = 0;
        const ping = new RecoveryPing(async () => { pings++; if (!up) throw new Error('down'); }, () => recovered++, 100);
        ping.start();
        ping.start();
        await vi.advanceTimersByTimeAsync(350);
        expect(pings).toBe(3);
        up = true;
        await vi.advanceTimersByTimeAsync(100);
        expect(recovered).toBe(1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(pings).toBe(4);
        expect(vi.getTimerCount()).toBe(0);
    });
});
