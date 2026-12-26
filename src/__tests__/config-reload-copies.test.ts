/** Settings reach every copy (contract 35.2): a section saved on one copy is read again by the others on `config:changed`. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { CliStoredConfigProvider, InMemoryConfigStore, type CliConfigStoredSection, type CliConfigValue, type ICliConfigStore } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { Hub, HubTransport } from './copies-test-helpers';

const V1 = '/api/v1/qcli';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => boolean, ms = 4000): Promise<void> {
    const end = Date.now() + ms;
    while (!condition()) {
        if (Date.now() > end) throw new Error('timed out waiting for the condition');
        await sleep(10);
    }
}

/** One store of the settings that every copy of a test shares; a copy's view of it can be broken. */
class SharedStore implements ICliConfigStore {
    readonly source = 'database' as const;
    broken = false;
    constructor(private readonly inner: InMemoryConfigStore) {}
    read(provider: string, section: string): Promise<CliConfigStoredSection> {
        if (this.broken) return Promise.reject(new Error('the store is down'));
        return this.inner.read(provider, section);
    }
    write(provider: string, section: string, changes: Record<string, CliConfigValue | null>, expectedVersion?: number): Promise<CliConfigStoredSection> {
        return this.inner.write(provider, section, changes, expectedVersion);
    }
}

describe('settings reach every copy (contract 35.2)', () => {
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

    async function rig(catchUp?: { retryBaseMs?: number; checkIntervalMs?: number }) {
        const hub = new Hub();
        const data = new InMemoryConfigStore();
        const make = async () => {
            const store = new SharedStore(data);
            const applied: number[] = [];
            const provider = new CliStoredConfigProvider({
                id: 'billing',
                title: 'Billing',
                sections: [{ id: 'invoices', settings: [{ key: 'dueDays', type: 'number', default: 30, apply: (v) => void applied.push(v as number) }] }],
            });
            const cli = createCliServer({ allowAnonymousAdmin: true, config: { store, ...(catchUp ? { catchUp } : {}) } });
            cli.builder.addConfigProvider(provider);
            cli.eventBus.useTransport(new HubTransport(hub));
            open.push(cli);
            await cli.startEvents();
            await cli.config.ready();
            return { cli, store, provider, applied };
        };
        return { a: await make(), b: await make(), data };
    }

    const context = { hasPermission: () => true };

    it('a section saved on A is seen on B, whose apply runs; A does not reload its own change', async () => {
        const { a, b } = await rig();
        await a.cli.config.update('billing', 'invoices', { changes: { dueDays: 45 } }, context);
        await until(() => b.provider.value('invoices', 'dueDays') === 45);
        expect(b.applied).toEqual([45]);
        // A applied its own save once; the event it published itself did not make it read the section again
        const markers = { a: [] as string[], b: [] as string[] };
        a.cli.eventBus.subscribe('config:changed', (e) => void markers.a.push(String(e.data.provider)));
        b.cli.eventBus.subscribe('config:changed', (e) => void markers.b.push(String(e.data.provider)));
        await a.cli.eventBus.publish('config:changed', { provider: 'marker', section: 'm', keys: [] });
        await until(() => markers.a.includes('marker') && markers.b.includes('marker'));
        expect(a.applied).toEqual([45]);
        expect(a.provider.value('invoices', 'dueDays')).toBe(45);
    });

    it('config:changed carries the section and the keys, never the values', async () => {
        const { a } = await rig();
        const seen: Array<Record<string, unknown>> = [];
        a.cli.eventBus.subscribe('config:changed', (e) => void seen.push(e.data));
        await a.cli.config.update('billing', 'invoices', { changes: { dueDays: 77 } }, context);
        await until(() => seen.length === 1);
        expect(seen[0]).toMatchObject({ provider: 'billing', section: 'invoices', keys: ['dueDays'], origin: a.cli.instanceId });
        // The value is nowhere in the event; `origin` (a random UUID) and `version` are left out of the scan, as a UUID can hold the digits 77 by chance
        const { origin: _origin, version: _version, ...rest } = seen[0];
        expect(JSON.stringify(rest)).not.toContain('77');
    });

    it('a section that cannot be read keeps its old value, is warned about and raises config:reload until a later reload works', async () => {
        const { a, b } = await rig();
        await a.cli.config.update('billing', 'invoices', { changes: { dueDays: 40 } }, context);
        await until(() => b.provider.value('invoices', 'dueDays') === 40);
        b.store.broken = true;
        await a.cli.config.update('billing', 'invoices', { changes: { dueDays: 50 } }, context);
        await until(() => b.cli.serviceHealth.list().some((s) => s.id === 'config:reload' && s.state === 'failing'));
        expect(b.provider.value('invoices', 'dueDays')).toBe(40);
        expect(b.applied).toEqual([40]);
        b.store.broken = false;
        await a.cli.config.update('billing', 'invoices', { changes: { dueDays: 60 } }, context);
        await until(() => b.provider.value('invoices', 'dueDays') === 60);
        expect(b.cli.serviceHealth.list().find((s) => s.id === 'config:reload')?.state).toBe('ok');
    });

    it('a failed reload is tried again with no new event, and a lost config:changed is repaired by the comparison of versions', async () => {
        const { a, b, data } = await rig({ retryBaseMs: 20, checkIntervalMs: 40 });
        b.store.broken = true;
        await a.cli.config.update('billing', 'invoices', { changes: { dueDays: 41 } }, context);
        await until(() => b.cli.serviceHealth.list().some((s) => s.id === 'config:reload' && s.state === 'failing'));
        b.store.broken = false; // no other event: the retry reads it
        await until(() => b.provider.value('invoices', 'dueDays') === 41);
        await until(() => b.cli.serviceHealth.list().find((s) => s.id === 'config:reload')?.state === 'ok');
        // A write that no event announced (a lost announcement): the comparison finds it
        await data.write('billing', 'invoices', { dueDays: 77 });
        await until(() => b.provider.value('invoices', 'dueDays') === 77);
        expect(b.applied).toEqual([41, 77]);
    });

    it('a store whose versions went back is followed on the event and on the periodic comparison, and a save on the copy works (contract 38)', async () => {
        const { a, b, data } = await rig({ retryBaseMs: 20, checkIntervalMs: 40 });
        for (const days of [31, 32, 33]) {
            await a.cli.config.update('billing', 'invoices', { changes: { dueDays: days } }, context);
            await until(() => b.provider.value('invoices', 'dueDays') === days);
        }
        expect(b.provider.heldVersions().sections[0].version).toBe(3);
        (data as unknown as { data: object }).data = {}; // the store lost its data: the next version is 1
        // The event path: a save on A announces version 1
        await a.cli.config.update('billing', 'invoices', { changes: { dueDays: 50 } }, context);
        await until(() => b.provider.value('invoices', 'dueDays') === 50);
        expect(b.provider.heldVersions().sections[0].version).toBe(1);
        // The periodic path: B is brought back to version 3, the store goes back again and a write nobody announced makes version 1
        for (const days of [51, 52]) {
            await a.cli.config.update('billing', 'invoices', { changes: { dueDays: days } }, context);
            await until(() => b.provider.value('invoices', 'dueDays') === days);
        }
        expect(b.provider.heldVersions().sections[0].version).toBe(3);
        (data as unknown as { data: object }).data = {};
        await data.write('billing', 'invoices', { dueDays: 60 });
        await until(() => b.provider.value('invoices', 'dueDays') === 60);
        // A save on B with the version its Console shows
        const shown = String(b.provider.heldVersions().sections[0].version);
        await b.cli.config.update('billing', 'invoices', { changes: { dueDays: 61 }, version: shown }, context);
        expect((await data.read('billing', 'invoices')).values.dueDays).toBe(61);
    });

    it('a section whose apply throws keeps its old value and fails the same entry', async () => {
        const hub = new Hub();
        const data = new InMemoryConfigStore();
        const make = async (boom: boolean) => {
            const provider = new CliStoredConfigProvider({
                id: 'billing',
                title: 'Billing',
                sections: [{ id: 'invoices', settings: [{ key: 'dueDays', type: 'number', default: 30, apply: (v) => { if (boom && v === 99) throw new Error('refused'); } }] }],
            });
            const cli = createCliServer({ allowAnonymousAdmin: true, config: { store: new SharedStore(data) } });
            cli.builder.addConfigProvider(provider);
            cli.eventBus.useTransport(new HubTransport(hub));
            open.push(cli);
            await cli.startEvents();
            await cli.config.ready();
            return { cli, provider };
        };
        const a = await make(false);
        const b = await make(true);
        await a.cli.config.update('billing', 'invoices', { changes: { dueDays: 99 } }, context);
        await until(() => b.cli.serviceHealth.list().some((s) => s.id === 'config:reload' && s.state === 'failing'));
        expect(b.provider.value('invoices', 'dueDays')).toBe(30);
    });

    it('the reload is a system subscription with its title, listed on every copy', async () => {
        const { b } = await rig();
        const subs = b.cli.eventBus.subscriptions().filter((s) => s.title === 'Reloads changed settings');
        expect(subs).toEqual([expect.objectContaining({ pattern: 'config:changed', source: 'core', system: true })]);
        const res = await request(b.cli.app).get(`${V1}/events/subscribers`).expect(200);
        const items = (res.body.items ?? res.body) as Array<{ title?: string; system?: boolean }>;
        expect(items.some((s) => s.title === 'Reloads changed settings' && s.system === true)).toBe(true);
    });
});
