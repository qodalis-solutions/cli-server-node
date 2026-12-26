/**
 * Deletes on a store that is not shared are announced (contract 35.3): with a memory store and an event transport shared between copies,
 * an explicit delete, tag invalidation or clear publishes `cache:invalidated` and the other copies apply it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { DatabaseEventTransport } from '../../plugins/events-database/database-event-transport';
import { StoreListCache } from '../../plugins/admin/services/store-list-cache';
import { DataExplorerRegistry } from '@qodalis/cli-server-plugin-data-explorer';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';
import { CliEventBus } from '../services/cli-event-bus';
import { MemoryEventTransport } from '../events/memory-event-transport';
import { CliEventCatalog, EVENTS_CATALOG_SERVICE } from '../events/cli-event-catalog';
import { CORE_EVENT_DECLARATIONS } from '../events/core-event-declarations';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { HybridCacheStore } from '../../plugins/cache-redis/hybrid-cache-store';
import { Hub, HubTransport } from './copies-test-helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => boolean | Promise<boolean>, ms = 6000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await condition())) {
        if (Date.now() > end) throw new Error('timed out waiting for the condition');
        await sleep(10);
    }
}
const FAST = { pollMs: 25, batchWindowMs: 5, groupCacheMs: 0, retryDelay: () => 30, stopWaitMs: 100, refreshMs: 60_000 };

/**
 * Waits until every copy received a marker event published now, after the action under test: events arrive in the order they were published, so what an
 * action published (or did not) is complete once the marker is there. For the assertions that nothing happened (no sleep as proof).
 */
async function settle(copies: Array<{ bus: { publish(type: string, data: Record<string, unknown>): Promise<unknown> }; markers: string[] }>): Promise<void> {
    const id = `marker-${Math.random().toString(36).slice(2)}`;
    await copies[0].bus.publish('config:changed', { provider: id, section: 'm', keys: [] });
    await until(() => copies.every((c) => c.markers.includes(id)));
}

describe('announced deletes (contract 35.3)', () => {
    const cleanups: Array<() => Promise<void> | void> = [];
    afterEach(async () => {
        for (const c of cleanups.splice(0).reverse()) await c();
    });

    /** Two copies of the cache over the database transport (two SQLite handles on one file), each with its own memory store. */
    async function rig(shared = true) {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-cache-announce-'));
        const file = join(dir, 'events.db');
        const first = new Database(file);
        first.pragma('journal_mode = WAL');
        const second = new Database(file);
        cleanups.push(() => {
            first.close();
            second.close();
            rmSync(dir, { recursive: true, force: true });
        });
        const make = async (db: Database.Database, id: string) => {
            const transport = new DatabaseEventTransport({ connection: sqliteConnection(db), tablePrefix: 'Qcli', ...FAST });
            await transport.ready();
            const catalog = new CliEventCatalog();
            catalog.add('core', CORE_EVENT_DECLARATIONS);
            const bus = new CliEventBus({ instanceId: id, transport, catalog: () => catalog });
            await bus.start();
            const cache = new CliCache({ store: new MemoryCacheStore() });
            await cache.start({ instanceId: id, bus: bus.systemView('cache'), transportShared: () => shared });
            const published: Array<Record<string, unknown>> = [];
            bus.subscribe('cache:invalidated', (e) => void published.push(e.data));
            const markers: string[] = [];
            bus.subscribe('config:changed', (e) => void markers.push(String(e.data.provider)));
            cleanups.push(async () => {
                await cache.stop();
                await bus.stop();
            });
            return { cache, bus, published, markers };
        };
        return { a: await make(first, 'copy-a'), b: await make(second, 'copy-b') };
    }

    it('a delete on A removes the key on B; A published one event and did not apply its own', async () => {
        const { a, b } = await rig();
        await a.cache.set('x:k', 1);
        await b.cache.set('x:k', 1);
        await b.cache.set('x:other', 2);
        expect(await a.cache.delete('x:k')).toBe(true);
        await until(async () => (await b.cache.get('x:k')) === undefined);
        expect(await b.cache.get('x:other')).toBe(2);
        await settle([a, b]);
        expect(a.published.filter((d) => d.origin === 'copy-a')).toEqual([{ origin: 'copy-a', namespace: 'x', keys: ['x:k'] }]);
        // B did not announce what it applied
        expect(b.published.filter((d) => d.origin === 'copy-b')).toEqual([]);
    });

    it('a tag invalidation and a namespace clear reach the other copy', async () => {
        const { a, b } = await rig();
        await b.cache.set('x:1', 1, { tags: ['x:t'] });
        await b.cache.set('x:2', 2);
        await b.cache.set('y:1', 3);
        await a.cache.deleteByTag('x:t');
        await until(async () => (await b.cache.get('x:1')) === undefined);
        expect(await b.cache.get('x:2')).toBe(2);
        await a.cache.deleteByPrefix('x:');
        await until(async () => (await b.cache.get('x:2')) === undefined);
        expect(await b.cache.get('y:1')).toBe(3);
        expect(a.published.filter((d) => d.origin === 'copy-a')).toEqual([
            { origin: 'copy-a', namespace: 'x', tags: ['x:t'] },
            { origin: 'copy-a', namespace: 'x', all: true },
        ]);
    });

    it('a follow-up delete of invalidateOn is not announced again (every copy received the event)', async () => {
        const { a, b } = await rig();
        a.cache.invalidateOn('config:changed', () => ['t']);
        b.cache.invalidateOn('config:changed', () => ['t']);
        await a.cache.set('t', 1, { tags: ['t'] });
        await b.cache.set('t', 1, { tags: ['t'] });
        await a.bus.publish('config:changed', { provider: 'p', section: 's', keys: [] });
        await until(async () => (await b.cache.get('t')) === undefined && (await a.cache.get('t')) === undefined);
        await settle([a, b]);
        expect(a.published.length + b.published.length).toBe(0);
    });

    it('a memory transport announces nothing, and neither does a shared store', async () => {
        const { a } = await rig(false);
        await a.cache.set('x:k', 1);
        await a.cache.delete('x:k');
        await settle([a]);
        expect(a.published).toEqual([]);
    });

    it('the Plugin store refresh=1 and the data-explorer refresh clear both copies', async () => {
        const { a, b } = await rig();
        const listA = new StoreListCache('console');
        const listB = new StoreListCache('console');
        listA.cache = a.cache.namespace('admin');
        listB.cache = b.cache.namespace('admin');
        let calls = 0;
        const load = async () => ++calls;
        await listA.read('search:q', load);
        await listB.read('search:q', load);
        expect(calls).toBe(2);
        expect(await listA.refresh('search')).toBe(true);
        // B read from its own memory: after the announcement it asks the store again
        await until(async () => {
            const before = calls;
            await listB.read('search:q', load);
            return calls > before;
        });
        // the data explorer's schema: each copy reads its own source; a refresh on A makes B read again
        const regA = new DataExplorerRegistry();
        const regB = new DataExplorerRegistry();
        regA.schemaCache = a.cache.namespace('data-explorer');
        regB.schemaCache = b.cache.namespace('data-explorer');
        let version = 0;
        const add = (r: DataExplorerRegistry) => r.register({ getSchemaAsync: async () => ({ source: 'main', tables: [{ name: `t${++version}`, columns: [] }] }), executeAsync: async () => ({}) } as never, { name: 'main', language: 'sql', defaultOutputFormat: 'table' } as never);
        add(regA);
        add(regB);
        const names = async (r: DataExplorerRegistry, refresh = false) => ((await r.schemaOf(r.get('main')!, refresh)) as { tables: Array<{ name: string }> }).tables.map((t) => t.name);
        await names(regA);
        expect(await names(regB)).toEqual(['t2']);
        expect(await names(regA, true)).toEqual(['t3']);
        await until(async () => (await names(regB)).join() !== 't2');
    });
});

describe('a lost announcement is visible (contract 36)', () => {
    const cleanups: Array<() => Promise<void> | void> = [];
    afterEach(async () => {
        for (const c of cleanups.splice(0).reverse()) await c();
    });

    /** The REAL bus over a transport whose publish fails, as when the broker is down: the bus's own `publish` swallows that, so the cache must use a path that reports it. */
    class DownTransport extends MemoryEventTransport {
        override async publish(): Promise<void> {
            throw new Error('the transport is down');
        }
    }
    const brokenBus = async () => {
        const bus = new CliEventBus({ instanceId: 'copy-a', transport: new DownTransport() });
        await bus.start();
        cleanups.push(() => bus.stop());
        return bus.systemView('cache');
    };

    async function rig() {
        let now = 1_000_000;
        const warnings: string[] = [];
        const cache = new CliCache({ store: new MemoryCacheStore(), now: () => now, warn: (m) => void warnings.push(m) });
        await cache.start({ instanceId: 'copy-a', bus: await brokenBus(), transportShared: () => true });
        return { cache, warnings, advance: (ms: number) => void (now += ms) };
    }

    it('counts every announcement that could not be published in announceFailures of the stats, and warns once a minute', async () => {
        const { cache, warnings, advance } = await rig();
        await cache.set('x:k', 1);
        expect((await cache.statistics()).announceFailures).toBe(0);
        await cache.delete('x:k');
        await cache.delete('x:k');
        await cache.deleteByTag('x:t');
        expect((await cache.statistics()).announceFailures).toBe(3);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('the transport is down');
        advance(61_000);
        await cache.delete('x:k');
        expect(warnings).toHaveLength(2);
        expect((await cache.statistics()).announceFailures).toBe(4);
        await cache.stop();
    });

    it('a copy that announces nothing (memory transport) counts nothing', async () => {
        const cache = new CliCache({ store: new MemoryCacheStore() });
        await cache.start({ instanceId: 'a', bus: await brokenBus(), transportShared: () => false });
        await cache.delete('x:k');
        expect((await cache.statistics()).announceFailures).toBe(0);
        await cache.stop();
    });
});

describe('the Redis hybrid store is not announced twice', () => {
    /** What the hybrid needs of Redis, in memory and shared by the two copies. */
    class FakeRedis extends MemoryCacheStore {
        override readonly shared = true;
        async write(key: string, entry: Parameters<MemoryCacheStore['set']>[1]): Promise<boolean> {
            const had = (await this.get(key)) !== undefined;
            await this.set(key, entry);
            return had;
        }
        async lock(): Promise<undefined> {
            return undefined;
        }
    }

    it('one delete on a hybrid store publishes one cache:invalidated (the store\'s), none from the cache service; the other copy\'s memory follows', async () => {
        const hub = new Hub();
        const redis = new FakeRedis();
        const make = async (id: string) => {
            const bus = new CliEventBus({ instanceId: id, transport: new HubTransport(hub) });
            await bus.start();
            const store = new HybridCacheStore(redis as never, new MemoryCacheStore({ maxEntries: 100 }));
            const cache = new CliCache({ store });
            await cache.start({ instanceId: id, bus: bus.systemView('cache'), transportShared: () => true });
            const seen: Array<Record<string, unknown>> = [];
            bus.subscribe('cache:invalidated', (e) => void seen.push(e.data));
            const markers: string[] = [];
            bus.subscribe('config:changed', (e) => void markers.push(String(e.data.provider)));
            return { cache, bus, seen, markers };
        };
        const a = await make('a');
        const b = await make('b');
        await a.cache.set('x:k', 1);
        await b.cache.get('x:k');
        await a.cache.delete('x:k');
        await until(() => a.seen.length >= 1 && b.seen.length >= 1);
        // a second announcement (the cache service's own) would come before a marker published now
        await settle([a, b]);
        expect(a.seen).toEqual([{ origin: 'a', namespace: 'x', keys: ['x:k'] }]);
        expect(b.seen).toEqual([{ origin: 'a', namespace: 'x', keys: ['x:k'] }]);
        await a.cache.stop();
        await b.cache.stop();
        await a.bus.stop();
        await b.bus.stop();
    });
});

describe('the server wires it: the event is declared by the core, internal, out of the history', () => {
    const open: CliServerResult[] = [];
    afterEach(async () => {
        for (const cli of open.splice(0)) {
            cli.copies.stop();
            await cli.eventBus.stop();
            await cli.cache.stop();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
    });

    it('two servers on a shared transport: a delete on one clears the other; with the memory transport nothing is published', async () => {
        const hub = new Hub();
        const make = async () => {
            const cli = createCliServer({ allowAnonymousAdmin: true });
            cli.eventBus.useTransport(new HubTransport(hub));
            open.push(cli);
            await cli.startEvents();
            return cli;
        };
        const a = await make();
        const b = await make();
        const declared = (a.builder.pluginServices.get(EVENTS_CATALOG_SERVICE) as CliEventCatalog).find('cache:invalidated');
        expect(declared).toMatchObject({ source: 'core', audience: 'internal', triggers: false, history: false });
        await a.cache.set('x:k', 1);
        await b.cache.set('x:k', 1);
        await a.cache.delete('x:k');
        await until(async () => (await b.cache.get('x:k')) === undefined);
        expect(a.eventBus.history().some((e) => e.type === 'cache:invalidated')).toBe(false);
        const subs = b.eventBus.subscriptions().filter((s) => s.pattern === 'cache:invalidated');
        expect(subs).toEqual([expect.objectContaining({ source: 'cache', system: true, title: expect.any(String) })]);
        const solo = createCliServer({ allowAnonymousAdmin: true });
        open.push(solo);
        await solo.startEvents();
        expect(solo.eventBus.subscriptions().filter((s) => s.pattern === 'cache:invalidated')).toEqual([]);
    });
});
