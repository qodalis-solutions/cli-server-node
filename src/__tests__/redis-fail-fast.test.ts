/**
 * Contract 40, fail fast: after a command was not answered (a timeout) or the connection was refused, the Redis cache store and the Redis settings
 * store answer "unavailable" at once for a second instead of every call waiting for its own timeout; `getOrCreate` on such a store runs the factory
 * once and returns without storing. A ping always goes to Redis. No Redis needed: a client that answers after a delay with the error of ioredis.
 */
import { describe, expect, it } from 'vitest';
import { CliConfigStoreUnavailableError, type CliCacheStored } from '@qodalis/cli-server-abstractions';
import { RedisCacheStore, RedisUnavailableError } from '@qodalis/cli-server-plugin-cache-redis';
import { CliRedisConfigStore } from '@qodalis/cli-server-plugin-config-redis';
import { CliCache } from '../cache/cli-cache';

/** Every command is counted; while `down` it fails after `delayMs` with `error`, as ioredis does when Redis hangs or refuses. */
class DownClient {
    down = true;
    delayMs = 40;
    error: () => Error = () => new Error('Command timed out');
    readonly calls: string[] = [];
    private async answer<T>(name: string, ok: T): Promise<T> {
        this.calls.push(name);
        if (!this.down) return ok;
        await new Promise((r) => setTimeout(r, this.delayMs));
        throw this.error();
    }
    get = (_key: string) => this.answer<string | null>('get', null);
    set = (..._args: unknown[]) => this.answer<unknown>('set', 'OK');
    del = (..._keys: string[]) => this.answer<number>('del', 0);
    eval = (..._args: unknown[]) => this.answer<unknown>('eval', 0);
    scan = (..._args: unknown[]) => this.answer<[string, string[]]>('scan', ['0', []]);
    hgetall = (_key: string) => this.answer<Record<string, string>>('hgetall', {});
    ping = () => this.answer<unknown>('ping', 'PONG');
    pipeline = () => {
        throw new Error('not used');
    };
}

const entry = (value: unknown, ttlMs = 60_000): CliCacheStored => {
    const now = Date.now();
    return { value: JSON.stringify(value), writtenAt: now, expiresAt: now + ttlMs, staleUntil: now + ttlMs, tags: [] };
};

describe('the Redis cache store fails fast (contract 40)', () => {
    it('after a timeout every call is refused at once for 1 second without reaching Redis, and the next call after the window asks Redis again', async () => {
        const client = new DownClient();
        let clock = 1_000_000;
        const store = new RedisCacheStore({ client: client as never, now: () => clock });
        await expect(store.get('a')).rejects.toThrow('Command timed out');
        expect(client.calls).toEqual(['get']);

        const started = Date.now();
        for (const call of [() => store.get('a'), () => store.set('a', entry(1)), () => store.delete('a'), () => store.deleteByTag('t'), () => store.deleteByPrefix('x'), () => store.lock('a', 1000), () => store.keys('', '', 1, 10)]) {
            await expect(call()).rejects.toBeInstanceOf(RedisUnavailableError);
        }
        expect(Date.now() - started).toBeLessThan(30);
        expect(client.calls).toEqual(['get']);

        clock += 999;
        await expect(store.get('a')).rejects.toBeInstanceOf(RedisUnavailableError);
        clock += 2;
        await expect(store.get('a')).rejects.toThrow('Command timed out');
        expect(client.calls).toEqual(['get', 'get']);
    });

    it('a refused connection opens the window as a timeout does; a reply of Redis itself does not', async () => {
        const client = new DownClient();
        client.error = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' });
        const store = new RedisCacheStore({ client: client as never });
        await expect(store.get('a')).rejects.toThrow('ECONNREFUSED');
        await expect(store.get('a')).rejects.toBeInstanceOf(RedisUnavailableError);

        const replying = new DownClient();
        replying.error = () => Object.assign(new Error('WRONGTYPE Operation against a key holding the wrong kind of value'), { name: 'ReplyError' });
        const other = new RedisCacheStore({ client: replying as never });
        await expect(other.get('a')).rejects.toThrow('WRONGTYPE');
        await expect(other.get('a')).rejects.toThrow('WRONGTYPE');
        expect(replying.calls).toEqual(['get', 'get']);
    });

    it('a ping always goes to Redis: an answer closes the window, a failure opens it', async () => {
        const client = new DownClient();
        const store = new RedisCacheStore({ client: client as never });
        await expect(store.get('a')).rejects.toThrow();
        await expect(store.ping()).rejects.toThrow('Command timed out');
        expect(client.calls).toEqual(['get', 'ping']);
        client.down = false;
        await store.ping();
        expect(await store.get('a')).toBeUndefined();
        expect(client.calls).toEqual(['get', 'ping', 'ping', 'get']);
    });

    it('getOrCreate on an unavailable store runs the factory once per call and stores nothing: one timeout in all, never one per step', async () => {
        const client = new DownClient();
        const cache = new CliCache({ store: new RedisCacheStore({ client: client as never }), health: { ok() {}, failing() {} } });
        let runs = 0;
        const started = Date.now();
        const values: unknown[] = [];
        for (let i = 0; i < 10; i++) values.push(await cache.getOrCreate(`k${i}`, async () => (runs++, { i })));
        expect(values).toEqual(Array.from({ length: 10 }, (_, i) => ({ i })));
        expect(runs).toBe(10);
        // The first call waited for the one timeout (read), the lock and the write were refused at once; the next nine did not wait at all
        expect(Date.now() - started).toBeLessThan(client.delayMs * 3);
        expect(client.calls).toEqual(['get']);
    });
});

describe('the Redis settings store fails fast (contract 40)', () => {
    it('after a timeout read, write and versions are refused at once for a second; a ping always asks Redis', async () => {
        const client = new DownClient();
        const store = new CliRedisConfigStore({ client: client as never });
        await expect(store.read('p', 's')).rejects.toBeInstanceOf(CliConfigStoreUnavailableError);
        const started = Date.now();
        await expect(store.read('p', 's')).rejects.toBeInstanceOf(CliConfigStoreUnavailableError);
        await expect(store.write('p', 's', { a: 1 })).rejects.toBeInstanceOf(CliConfigStoreUnavailableError);
        await expect(store.versions([{ provider: 'p', section: 's' }])).rejects.toBeInstanceOf(CliConfigStoreUnavailableError);
        expect(Date.now() - started).toBeLessThan(30);
        expect(client.calls).toEqual(['hgetall']);
        await expect(store.ping()).rejects.toThrow('Command timed out');
        client.down = false;
        await store.ping();
        expect(await store.read('p', 's')).toEqual({ values: {}, version: 0 });
    });
});
