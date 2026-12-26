/** The Console plugins' settings reach every copy (contract 35.2): the admin plugin reads a section again on `config:changed` from another copy. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { InMemoryConfigStore } from '@qodalis/cli-server-abstractions';
import { Hub, HubTransport } from './copies-test-helpers';
import { BASE, FakeNet, TICKETS, auth, cleanupMarketplaceHosts, start, type Host } from './console-marketplace-test-helpers';

afterEach(cleanupMarketplaceHosts);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => Promise<boolean> | boolean, ms = 4000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await condition())) {
        if (Date.now() > end) throw new Error('timed out waiting for the condition');
        await sleep(15);
    }
}

const SETTINGS = { entries: [{ key: 'refreshSeconds', type: 'number', default: 30, validation: { min: 5, max: 3600 } }] };

describe('Console plugin settings on two copies sharing one store', () => {
    async function rig() {
        const net = new FakeNet();
        net.publish(TICKETS, { title: 'Tickets', icon: '🎫', versions: [{ version: '1.0.0', config: SETTINGS }] });
        const hub = new Hub();
        const store = new InMemoryConfigStore();
        const make = async () => {
            const h = await start({ net, config: { store }, configure: (cli) => cli.eventBus.useTransport(new HubTransport(hub)) });
            await h.cli.startEvents();
            await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: TICKETS }).expect(201);
            return h;
        };
        return { a: await make(), b: await make(), store };
    }
    const refresh = async (h: Host) => (await request(h.cli.app).get(`${BASE}/installed/${TICKETS}/config`).set(auth(h.token))).body.values.refreshSeconds;

    it('a setting saved on A is read by B; the subscription is a system one with its title', async () => {
        const { a, b } = await rig();
        expect(await refresh(b)).toBe(30);
        await request(a.cli.app).put(`${BASE}/installed/${TICKETS}`).set(auth(a.token)).send({ config: { refreshSeconds: 45 } }).expect(200);
        expect(await refresh(a)).toBe(45);
        await until(async () => (await refresh(b)) === 45);
        const subs = b.cli.eventBus.subscriptions().filter((s) => s.title === 'Reloads changed settings');
        expect(subs.map((s) => [s.pattern, s.system === true]).sort()).toEqual([['config:changed', true], ['config:changed', true]]);
        expect(subs.map((s) => s.source).sort()).toEqual(['core', expect.stringContaining('admin')].sort());
        await a.cli.eventBus.stop();
        await b.cli.eventBus.stop();
    });

    it('a store whose versions went back is followed by B, and a save on B works (contract 38)', async () => {
        const { a, b, store } = await rig();
        const save = (h: Host, n: number, version?: string) =>
            request(h.cli.app).put(`${BASE}/installed/${TICKETS}`).set(auth(h.token)).send({ config: { refreshSeconds: n }, ...(version ? { configVersion: version } : {}) });
        for (const n of [41, 42, 43]) {
            await save(a, n).expect(200);
            await until(async () => (await refresh(b)) === n);
        }
        (store as unknown as { data: object }).data = {};
        await save(a, 50).expect(200);
        await until(async () => (await refresh(b)) === 50);
        await save(b, 55).expect(200);
        expect(await refresh(b)).toBe(55);
        await a.cli.eventBus.stop();
        await b.cli.eventBus.stop();
    });
});
