/** The health list is never empty (contract 37): what the server depends on is listed from the start, with the state it has. */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { InMemoryConfigStore } from '@qodalis/cli-server-abstractions';
import { MemoryEventTransport } from '../events/memory-event-transport';
import { describeEventTransport, describeCacheStore } from '../health/start-descriptions';
import { MemoryCacheStore } from '../cache/memory-cache-store';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-health-at-start-vectors.json'), 'utf8'));
const open: CliServerResult[] = [];
afterEach(() => {
    for (const cli of open.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});
const start = async (options: Parameters<typeof createCliServer>[0] = {}) => {
    const cli = createCliServer(options);
    open.push(cli);
    await cli.startEvents();
    return cli;
};
const entry = (cli: CliServerResult, id: string) => cli.serviceHealth.get(id);

describe('the vectors shared with the Python and .NET servers', () => {
    const core = vectors.core as Array<Record<string, any>>;
    const events = core.find((c) => c.id === 'events')!;
    const cache = core.find((c) => c.id === 'cache')!;
    for (const [kind, text] of Object.entries(events.descriptionByTransport as Record<string, string>)) {
        if (kind.includes(':') || kind === 'other') continue;
        it(`events: the ${kind} transport is described as "${text}"`, () => expect(describeEventTransport({ name: kind })).toBe(text));
    }
    it('events: a transport that words itself, and one that does not, show their own name', () => {
        expect(describeEventTransport({ name: 'database', describe: () => events.descriptionByTransport['database:postgres'] })).toBe('database (PostgreSQL)');
        expect(describeEventTransport({ name: 'nats' })).toBe('nats');
    });
    for (const [kind, text] of Object.entries(cache.descriptionByStore as Record<string, string>)) {
        if (kind === 'other') continue;
        it(`cache: the ${kind} store is described as "${text}"`, () => expect(describeCacheStore({ name: kind })).toBe(text));
    }
    it('cache: a store that does not word itself shows its own name', () => expect(describeCacheStore({ name: 'custom' })).toBe('custom'));
});

describe('a server with defaults', () => {
    it('lists events and cache as ok with their descriptions, and no settings store while settings stay in memory', async () => {
        const cli = await start();
        const core = vectors.core as Array<Record<string, any>>;
        expect(entry(cli, 'events')).toMatchObject({ name: core[0].name, description: core[0].descriptionByTransport.memory, state: core[0].state });
        expect(entry(cli, 'cache')).toMatchObject({ name: core[1].name, description: core[1].descriptionByStore.memory, state: core[1].state });
        expect(entry(cli, 'config')).toBeUndefined();
        expect(entry(cli, 'config:reload')).toBeUndefined();
        expect(cli.serviceHealth.list().map((s) => s.id)).toEqual(['cache', 'events']);
    });

    it('has nothing in the attention list', async () => {
        const cli = await start();
        const { items } = await cli.attention.collectAsync(true);
        expect(items).toEqual(vectors.attentionOnHealthyServer);
    });

    it('lists events and cache even before the server started, as unknown', () => {
        const cli = createCliServer({});
        open.push(cli);
        expect(entry(cli, 'events')).toMatchObject({ name: 'Events', state: 'unknown' });
        expect(entry(cli, 'cache')).toMatchObject({ name: 'Cache', state: 'unknown' });
    });
});

describe('a settings store', () => {
    it('is listed as config, ok once read, described by the store in use', async () => {
        const cli = await start({ config: { store: new InMemoryConfigStore() } });
        await cli.config.ready();
        await new Promise((r) => setTimeout(r, 10));
        expect(entry(cli, 'config')).toMatchObject({ name: 'Settings store', state: 'ok' });
        expect(entry(cli, 'config')!.description).toBeTruthy();
    });
});

describe('a transport that fails', () => {
    it('turns events to failing and back to ok, and shows in the attention list meanwhile', async () => {
        const transport = new MemoryEventTransport();
        const cli = createCliServer({});
        open.push(cli);
        cli.eventBus.useTransport(transport);
        let host: any;
        const original = transport.start.bind(transport);
        transport.start = async (h: any) => {
            host = h;
            return original(h);
        };
        await cli.startEvents();
        expect(entry(cli, 'events')?.state).toBe('ok');
        host.health.failing('the broker is down');
        expect(entry(cli, 'events')).toMatchObject({ state: 'failing', lastError: 'the broker is down', description: 'memory' });
        expect((await cli.attention.collectAsync(true)).items.map((i) => i.id)).toContain('service:events');
        host.health.ok();
        expect(entry(cli, 'events')?.state).toBe('ok');
        expect((await cli.attention.collectAsync(true)).items).toEqual([]);
    });

    it('a transport that cannot start fails events and the start', async () => {
        const cli = createCliServer({});
        open.push(cli);
        const transport = new MemoryEventTransport();
        transport.start = async () => Promise.reject(new Error('refused'));
        cli.eventBus.useTransport(transport);
        await expect(cli.startEvents()).rejects.toThrow('refused');
        expect(entry(cli, 'events')).toMatchObject({ state: 'failing', lastError: 'refused' });
    });
});

describe('a cache store', () => {
    it('is described by the store in use', async () => {
        const store = Object.assign(new MemoryCacheStore(), { name: 'redis' });
        const cli = createCliServer({});
        open.push(cli);
        cli.builder.setCacheStore(store as never);
        await cli.startEvents();
        expect(entry(cli, 'cache')).toMatchObject({ description: 'Redis', state: 'ok' });
    });
});
