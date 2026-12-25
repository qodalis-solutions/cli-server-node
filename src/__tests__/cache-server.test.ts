/** The cache in a server: the service, the options and variables, plugin views, a store plugin, health. */
import { afterEach, describe, expect, it } from 'vitest';
import { Router } from 'express';
import { CACHE_SERVICE, type ICliCache, type ICliCacheStore } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { MemoryCacheStore } from '../cache/memory-cache-store';

const saved = { ...process.env };
afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
});

describe('the server cache', () => {
    it('is the service `cache`, `CliServerResult.cache`; options and environment variables set the limits', async () => {
        const cli = createCliServer({ cache: { maxEntries: 5, defaultTtl: 60 } });
        expect(cli.builder.pluginServices.get(CACHE_SERVICE)).toBe(cli.cache);
        expect(await cli.cache.statistics()).toMatchObject({ backend: 'memory', maxEntries: 5, defaultTtl: 60 });
        process.env.QCLI_CACHE_MAX_ENTRIES = '7';
        process.env.QCLI_CACHE_MAX_BYTES = '1000';
        process.env.QCLI_CACHE_DEFAULT_TTL = '12';
        expect(await createCliServer({}).cache.statistics()).toMatchObject({ maxEntries: 7, maxBytes: 1000, defaultTtl: 12 });
        // the option wins over the variable
        expect(await createCliServer({ cache: { maxEntries: 9 } }).cache.statistics()).toMatchObject({ maxEntries: 9, maxBytes: 1000 });
    });

    it('a mounted plugin gets the cache as the namespace of its id', async () => {
        const cli = createCliServer({});
        let view: ICliCache | undefined;
        cli.mountPlugin({ prefix: '/demo', router: Router(), installedPlugin: { id: 'demo-plugin', name: 'Demo', version: '1' } as never, setCache: (c: ICliCache) => (view = c) } as never);
        await view!.set('k', 1);
        expect(await cli.cache.get('demo-plugin:k')).toBe(1);
    });

    it('a store plugin replaces the store; two do not; `memory` ignores them; redis or hybrid without the plugin fail the start', async () => {
        const custom: ICliCacheStore = Object.assign(new MemoryCacheStore(), { name: 'custom' }) as never;
        const cli = createCliServer({});
        cli.mountPlugin({ prefix: '/a', router: Router(), cacheStore: custom } as never);
        expect(cli.cache.store).toBe(custom);
        expect(() => cli.mountPlugin({ prefix: '/b', router: Router(), cacheStore: new MemoryCacheStore() } as never)).toThrow(/already set/);
        const ignored = createCliServer({ cache: { backend: 'memory' } });
        ignored.mountPlugin({ prefix: '/a', router: Router(), cacheStore: custom } as never);
        expect(ignored.cache.store.name).toBe('memory');
        await expect(createCliServer({ cache: { backend: 'redis' } }).startEvents()).rejects.toThrow(/cache-redis/);
        process.env.QCLI_CACHE_BACKEND = 'hybrid';
        await expect(createCliServer({}).startEvents()).rejects.toThrow(/hybrid/);
        // builder.setCacheStore does the same
        const viaBuilder = createCliServer({});
        viaBuilder.builder.setCacheStore(custom);
        expect(viaBuilder.cache.store).toBe(custom);
    });

    it('a failing store reports the service `cache` failing', async () => {
        const failing: ICliCacheStore = { ...(new MemoryCacheStore() as unknown as ICliCacheStore), name: 'down', shared: false, lists: true, get: async () => Promise.reject(new Error('refused')) } as never;
        const cli = createCliServer({});
        cli.builder.setCacheStore(failing);
        expect(await cli.cache.get('x')).toBeUndefined();
        expect(cli.serviceHealth.list().find((s) => s.name === 'cache')).toMatchObject({ state: 'failing' });
    });
});
