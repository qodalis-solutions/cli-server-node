/**
 * Contract 40: a timeout of the client library is a failed store, never the caller's cancellation: the caller is answered (a miss, the factory's value, a 503
 * for settings), not failed with the timeout's error. Whatever name the library gives it (`Error`, `TimeoutError`, `AbortError`, a code `ETIMEDOUT`).
 */
import { describe, expect, it } from 'vitest';
import { CliConfigStoreUnavailableError, isCliConfigError } from '@qodalis/cli-server-abstractions';
import { HybridCacheStore, RedisCacheStore } from '@qodalis/cli-server-plugin-cache-redis';
import { CliRedisConfigStore } from '@qodalis/cli-server-plugin-config-redis';
import { MemoryCacheStore } from '@qodalis/cli-server-abstractions';
import { CliCache } from '../cache/cli-cache';

const timeouts: Array<[string, () => Error]> = [
    ['ioredis: Command timed out', () => new Error('Command timed out')],
    ['a TimeoutError', () => Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })],
    ['an AbortError (a library that aborts its own request)', () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })],
    ['ETIMEDOUT', () => Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:6379'), { code: 'ETIMEDOUT' })],
];

const failing = (error: () => Error) => {
    const reject = async () => {
        throw error();
    };
    return { get: reject, set: reject, del: reject, eval: reject, scan: reject, ping: reject, hgetall: reject, pipeline: reject } as never;
};

describe('a client timeout is a failed store, not a cancellation (contract 40)', () => {
    for (const [name, error] of timeouts) {
        it(`${name}: the cache answers a miss, getOrCreate answers the factory's value, and the health fails`, async () => {
            for (const hybrid of [false, true]) {
                const back = new RedisCacheStore({ client: failing(error) });
                const states: string[] = [];
                const cache = new CliCache({ store: hybrid ? new HybridCacheStore(back, new MemoryCacheStore()) : back, health: { ok: () => states.push('ok'), failing: () => states.push('failing') } });
                expect(await cache.get('a')).toBeUndefined();
                await cache.set('a', 1);
                expect(await cache.delete('a')).toBe(false);
                expect(await cache.getOrCreate('b', async () => ({ n: 2 }))).toEqual({ n: 2 });
                expect(states).toEqual(['failing']);
                await cache.stop();
            }
        });

        it(`${name}: a setting that cannot be saved is a store_unavailable error (503), not the timeout's own`, async () => {
            const store = new CliRedisConfigStore({ client: failing(error) });
            const err = await store.write('p', 's', { a: 1 }).catch((e) => e);
            expect(err).toBeInstanceOf(CliConfigStoreUnavailableError);
            expect(isCliConfigError(err) && err.status).toBe(503);
        });
    }
});
