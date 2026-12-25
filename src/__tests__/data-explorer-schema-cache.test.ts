/** A source's schema is kept in the cache (`data-explorer:schema:<source>`, 600 s), once at a time, and `refresh=1` reads it again. */
import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { DataExplorerExecutor, DataExplorerRegistry, createDataExplorerController } from '@qodalis/cli-server-plugin-data-explorer';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';

function setup(withCache = true) {
    const registry = new DataExplorerRegistry();
    const cache = new CliCache({ store: new MemoryCacheStore() });
    if (withCache) registry.schemaCache = cache.namespace('data-explorer');
    let version = 0;
    const getSchemaAsync = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 20));
        version++;
        return { source: 'main', tables: [{ name: `t${version}`, columns: [] }] };
    });
    registry.register({ getSchemaAsync, executeAsync: async () => ({}) } as never, { name: 'main', language: 'sql', defaultOutputFormat: 'table' } as never);
    const app = express();
    app.use('/de', createDataExplorerController(registry, new DataExplorerExecutor(registry) as never));
    return { app, cache, getSchemaAsync, registry };
}
const tables = (res: request.Response) => res.body.tables.map((t: { name: string }) => t.name);

describe('data explorer schema cache', () => {
    it('the key holds a hash of what filters the schema: hiding a table is another entry', async () => {
        const { registry, cache, getSchemaAsync } = setup();
        const entry = registry.get('main')!;
        await registry.schemaOf(entry);
        entry.options.allowedObjects = ['t1'];
        await registry.schemaOf(entry);
        expect(getSchemaAsync).toHaveBeenCalledTimes(2);
        expect((await cache.keys('data-explorer', '', 1, 10)).total).toBe(2);
    });

    it('reads the source once, shares one introspection between concurrent requests, refresh=1 reads again', async () => {
        const { app, cache, getSchemaAsync } = setup();
        const both = await Promise.all([request(app).get('/de/schema?source=main'), request(app).get('/de/schema?source=main')]);
        expect(both.map(tables)).toEqual([['t1'], ['t1']]);
        expect(tables(await request(app).get('/de/schema?source=main'))).toEqual(['t1']);
        expect(getSchemaAsync).toHaveBeenCalledTimes(1);
        expect((await cache.keys('data-explorer', '', 1, 10)).items.map((k) => k.key)).toEqual([expect.stringMatching(/^data-explorer:schema:main:[A-Za-z0-9_-]{16}$/)]);
        expect(tables(await request(app).get('/de/schema?source=main&refresh=1'))).toEqual(['t2']);
        expect(tables(await request(app).get('/de/schema?source=main'))).toEqual(['t2']);
        expect(getSchemaAsync).toHaveBeenCalledTimes(2);
        // refresh is honoured at most once every 10 seconds per source
        expect(tables(await request(app).get('/de/schema?source=main&refresh=1'))).toEqual(['t2']);
        expect(getSchemaAsync).toHaveBeenCalledTimes(2);
    });

    it('a failing introspection is not kept; without a cache every request introspects', async () => {
        const { app, getSchemaAsync } = setup();
        getSchemaAsync.mockRejectedValueOnce(new Error('down'));
        expect((await request(app).get('/de/schema?source=main')).status).toBe(500);
        expect((await request(app).get('/de/schema?source=main')).status).toBe(200);
        const plain = setup(false);
        await request(plain.app).get('/de/schema?source=main');
        await request(plain.app).get('/de/schema?source=main');
        expect(plain.getSchemaAsync).toHaveBeenCalledTimes(2);
    });
});
