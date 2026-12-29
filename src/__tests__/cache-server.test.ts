/** The cache in a server: the service, the options and variables, plugin views, a store plugin, health. */
import { afterEach, describe, expect, it } from 'vitest';
import { Router } from 'express';
import { CACHE_SERVICE, type IQdCache, type IQdCacheStore } from '@qodalis/server-abstractions';
import { QdCachePluginService } from '../cache/qd-cache';
import { createQdServer } from '../create-qd-server';
import { MemoryCacheStore } from '../cache/memory-cache-store';

const saved = { ...process.env };
afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
});

describe('cache namespaces of plugins (contract 20.1)', () => {
    it('two plugins that end up with one namespace are a mount error naming both; the same package may mount again', () => {
        const cli = createQdServer({});
        const plugin = (id: string, prefix: string) => ({ prefix, router: Router(), installedPlugin: { id, name: id, version: '1' }, setCache: () => undefined }) as never;
        cli.mountPlugin(plugin('@qodalis/server-plugin-users', '/a'));
        expect(() => cli.mountPlugin(plugin('@anyone/server-plugin-users', '/b'))).toThrow(/namespace users is reserved for the server: @anyone\/server-plugin-users cannot use it/);
        expect(() => cli.mountPlugin(plugin('@qodalis/server-plugin-users', '/c'))).not.toThrow();
        // a plugin loaded by the server plugin loader takes its id as the namespace and collides the same way
        const loaded = cli.cache.namespaceFor('hello', '@acme/hello');
        expect(loaded).toBeDefined();
        expect(() => cli.cache.namespaceFor('hello', '@other/hello')).toThrow(/@acme\/hello and @other\/hello/);
    });
});

describe('the server cache', () => {
    it('is the service `cache`, `QdServerResult.cache`; options and environment variables set the limits', async () => {
        const cli = createQdServer({ cache: { maxEntries: 5, defaultTtl: 60 } });
        expect(cli.builder.pluginServices.get(CACHE_SERVICE)).toBeInstanceOf(QdCachePluginService);
        expect(await cli.cache.statistics()).toMatchObject({ backend: 'memory', maxEntries: 5, defaultTtl: 60 });
        process.env.QD_CACHE_MAX_ENTRIES = '7';
        process.env.QD_CACHE_MAX_BYTES = '1000';
        process.env.QD_CACHE_DEFAULT_TTL = '12';
        expect(await createQdServer({}).cache.statistics()).toMatchObject({ maxEntries: 7, maxBytes: 1000, defaultTtl: 12 });
        // the option wins over the variable
        expect(await createQdServer({ cache: { maxEntries: 9 } }).cache.statistics()).toMatchObject({ maxEntries: 9, maxBytes: 1000 });
    });

    it('a mounted plugin gets the cache as the namespace of its id', async () => {
        const cli = createQdServer({});
        let view: IQdCache | undefined;
        cli.mountPlugin({ prefix: '/demo', router: Router(), installedPlugin: { id: 'demo-plugin', name: 'Demo', version: '1' } as never, setCache: (c: IQdCache) => (view = c) } as never);
        await view!.set('k', 1);
        expect(await cli.cache.get('demo-plugin:k')).toBe(1);
    });

    it('a store plugin replaces the store; two do not; `memory` ignores them; redis or hybrid without the plugin fail the start', async () => {
        const custom: IQdCacheStore = Object.assign(new MemoryCacheStore(), { name: 'custom' }) as never;
        const cli = createQdServer({});
        cli.mountPlugin({ prefix: '/a', router: Router(), cacheStore: custom } as never);
        expect(cli.cache.store).toBe(custom);
        expect(() => cli.mountPlugin({ prefix: '/b', router: Router(), cacheStore: new MemoryCacheStore() } as never)).toThrow(/already set/);
        const ignored = createQdServer({ cache: { backend: 'memory' } });
        ignored.mountPlugin({ prefix: '/a', router: Router(), cacheStore: custom } as never);
        expect(ignored.cache.store.name).toBe('memory');
        await expect(createQdServer({ cache: { backend: 'redis' } }).startEvents()).rejects.toThrow(/cache-redis/);
        process.env.QD_CACHE_BACKEND = 'hybrid';
        await expect(createQdServer({}).startEvents()).rejects.toThrow(/hybrid/);
        // builder.setCacheStore does the same
        const viaBuilder = createQdServer({});
        viaBuilder.builder.setCacheStore(custom);
        expect(viaBuilder.cache.store).toBe(custom);
    });

    it('a failing store reports the service `cache` failing', async () => {
        const failing: IQdCacheStore = { ...(new MemoryCacheStore() as unknown as IQdCacheStore), name: 'down', shared: false, lists: true, get: async () => Promise.reject(new Error('refused')) } as never;
        const cli = createQdServer({});
        cli.builder.setCacheStore(failing);
        expect(await cli.cache.get('x')).toBeUndefined();
        expect(cli.serviceHealth.list().find((s) => s.id === 'cache')).toMatchObject({ state: 'failing' });
    });
});
