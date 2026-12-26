/**
 * What moved onto the cache service (contract 35.5): the attention list and the docker compose-version check on `cache.local`, `GET /flows/stats` per range
 * on the shared cache (10 s, tag `flows:stats`); each shows on `GET /cache/stats` under its namespace. (The update check has its own file: updates-cache.)
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';
import { CliAttentionService } from '../health/attention-service';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { FlowsService, type FlowsCaller } from '../../plugins/flows/service';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { DOCKER, startDocker, type DockerHarness } from './docker/docker-test-helpers';

const V1 = '/api/v1/qcli';

describe('the attention list on cache.local', () => {
    const open: CliServerResult[] = [];
    afterEach(() => {
        for (const cli of open.splice(0)) {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
    });

    it('is computed once for the cache time, forced when asked, dropped by a registration, and shown on the stats of the local cache', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        open.push(cli);
        let calls = 0;
        cli.attention.register({ name: 'probe', getAsync: () => (calls++, [{ id: 'p', level: 'warning', title: 'x' }]) });
        const first = await cli.attention.collectAsync();
        await cli.attention.collectAsync();
        expect(calls).toBe(1);
        expect(first.items.some((i) => i.id === 'p')).toBe(true);
        await cli.attention.collectAsync(true);
        expect(calls).toBe(2);
        cli.attention.register({ name: 'other', getAsync: () => [] });
        await new Promise((r) => setTimeout(r, 20));
        await cli.attention.collectAsync();
        expect(calls).toBe(3);
        const stats = (await request(cli.app).get(`${V1}/cache/stats?store=local`).expect(200)).body;
        expect(stats.namespaces.map((n: { name: string }) => n.name)).toContain('attention');
        // this machine's: not in the shared store
        const main = (await request(cli.app).get(`${V1}/cache/stats`).expect(200)).body;
        expect(main.namespaces.map((n: { name: string }) => n.name)).not.toContain('attention');
    });

    it('without a cache the service keeps its own result for the same time', async () => {
        const service = new CliAttentionService();
        let calls = 0;
        service.register({ name: 'probe', getAsync: () => (calls++, []) });
        await service.collectAsync();
        await service.collectAsync();
        expect(calls).toBe(1);
    });
});

describe('GET /flows/stats on the cache', () => {
    const reader: FlowsCaller = { userId: 'u1', userName: 'alice', can: (p) => p === 'flows:read', permissions: ['flows:read'] };
    const nobody: FlowsCaller = { userId: 'u2', userName: 'bob', can: () => false, permissions: [] };

    function make() {
        const store = new MemoryFlowsStore();
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry);
        let clock = new Date('2026-12-26T10:00:00.000Z');
        const service = new FlowsService({ store, registry, eventBus: { publish: async () => undefined, subscribe: () => () => undefined }, clock: () => clock, permissions: { has: () => true } });
        const cache = new CliCache({ store: new MemoryCacheStore() });
        service.cache = cache.namespace('flows');
        return { service, cache, setClock: (d: string) => (clock = new Date(d)), store };
    }

    it('one computation per range for 10 seconds, tagged flows:stats, shown under the namespace flows; the answer is the cached computation\'s', async () => {
        const { service, cache, setClock } = make();
        const a = await service.stats(reader, { range: '1h' });
        // hours later by the service's clock: the kept answer is still the one computed at 10:00
        setClock('2026-12-26T12:30:00.000Z');
        const b = await service.stats(reader, { range: '1h' });
        expect(b).toEqual(a);
        const other = await service.stats(reader, { range: '24h' });
        expect(other.to).not.toBe(a.to);
        const entry = await cache.entry('flows:stats:1h');
        expect(entry).toMatchObject({ tags: ['flows:stats'] });
        expect(Date.parse(entry!.expiresAt) - Date.now()).toBeLessThanOrEqual(10_000);
        expect(Date.parse(entry!.expiresAt) - Date.now()).toBeGreaterThan(8_000);
        expect((await cache.statistics()).namespaces.find((n) => n.name === 'flows')).toMatchObject({ entries: 2 });
        // dropped by its tag
        await cache.deleteByTag('flows:stats');
        expect((await service.stats(reader, { range: '1h' })).to).not.toBe(a.to);
    });

    it('the permission and the range are checked before the cache', async () => {
        const { service, cache } = make();
        await expect(service.stats(nobody, { range: '1h' })).rejects.toMatchObject({ status: 403 });
        await expect(service.stats(reader, { range: 'bad' })).rejects.toMatchObject({ status: 400 });
        expect((await cache.statistics()).namespaces.find((n) => n.name === 'flows')?.entries ?? 0).toBe(0);
    });
});

describe('the docker compose-version check on cache.local', () => {
    let h: DockerHarness | undefined;
    afterEach(async () => {
        await h?.dispose();
        h = undefined;
    });

    it('asks the CLI once for a minute and shows under the namespace docker on the local cache', async () => {
        h = await startDocker();
        await request(h.cli.app).get(`${DOCKER}/compose`).expect(200);
        await request(h.cli.app).get(`${DOCKER}/compose`).expect(200);
        expect(h.composeCalls().filter((c) => c.args.includes('version'))).toHaveLength(1);
        const stats = (await request(h.cli.app).get(`${V1}/cache/stats?store=local`).expect(200)).body;
        expect(stats.namespaces.map((n: { name: string }) => n.name)).toContain('docker');
    });
});
