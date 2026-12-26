/** `cache` is `ok` only after the Redis or hybrid store answered a ping at start, and `failing` when it did not (contract 38). */
import { describe, expect, it } from 'vitest';
import { MemoryCacheStore } from '@qodalis/cli-server-abstractions';
import { HybridCacheStore, RedisCacheStore } from '@qodalis/cli-server-plugin-cache-redis';
import { createCliServer } from '../create-cli-server';

/** A client that answers a ping (or refuses it) and nothing else: the store only pings at start. */
const client = (answers: boolean) =>
    ({
        ping: async () => {
            if (!answers) throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
            return 'PONG';
        },
    }) as never;

describe('the cache entry of the health list at start', () => {
    for (const mode of ['redis', 'hybrid'] as const) {
        const make = (answers: boolean) => {
            const back = new RedisCacheStore({ client: client(answers) });
            return mode === 'redis' ? back : new HybridCacheStore(back, new MemoryCacheStore());
        };

        it(`${mode}: ok once the store answered`, async () => {
            const cli = createCliServer({});
            cli.builder.setCacheStore(make(true));
            await cli.startEvents();
            expect(cli.serviceHealth.get('cache')).toMatchObject({ state: 'ok', failuresInRow: 0 });
            await cli.eventBus.stop();
        });

        it(`${mode}: failing when the store refuses`, async () => {
            const cli = createCliServer({});
            cli.builder.setCacheStore(make(false));
            await cli.startEvents();
            expect(cli.serviceHealth.get('cache')).toMatchObject({ state: 'failing' });
            expect(cli.serviceHealth.get('cache')?.lastError).toMatch(/ECONNREFUSED/);
            await cli.eventBus.stop();
        });
    }

    it('the memory store is ok at start without a ping', async () => {
        const cli = createCliServer({});
        await cli.startEvents();
        expect(cli.serviceHealth.get('cache')?.state).toBe('ok');
        await cli.eventBus.stop();
    });
});
