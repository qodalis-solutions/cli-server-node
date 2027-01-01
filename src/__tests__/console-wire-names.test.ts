/**
 * Wire names the plugin store and older Consoles still use for Console plugins: the updates result carries the list as
 * `consolePlugins` and `dashboardPlugins`, a marketplace record's API level is `consoleApi` or `dashboardApi`, and its
 * kind is `dashboard` or `console`. (These are the store's wire values, not aliases of this server's API.)
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { UpdateChecker } from '../../plugins/admin/index';
import { V1 } from './command-test-helpers';
import { BASE, FakeNet, TICKETS, auth, cleanupMarketplaceHosts, start } from './console-marketplace-test-helpers';

const dirs: string[] = [];
const temp = (prefix = 'qd-console-wire-') => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
};

afterEach(() => {
    cleanupMarketplaceHosts();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('updates: consolePlugins and dashboardPlugins', () => {
    it('both lists in the result, the same items; a file written with only dashboardPlugins is read', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        const h = await start({ net });
        await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: TICKETS }).expect(201);
        net.publish(TICKETS, { versions: [{ version: '1.0.0' }, { version: '1.1.0' }] });
        const checked = (await request(h.cli.app).post(`${V1}/updates/check`).set(auth(h.token)).expect(200)).body;
        expect(checked.consolePlugins).toHaveLength(1);
        expect(checked.dashboardPlugins).toEqual(checked.consolePlugins);

        const dir = temp();
        const file = join(dir, 'updates.json');
        const item = { kind: 'dashboard', name: TICKETS, package: TICKETS, title: 'T', current: '1.0.0', latest: '1.1.0', source: 'marketplace', updateAvailable: true, canUpdate: true };
        writeFileSync(file, JSON.stringify({ checkedAt: '2026-11-30T00:00:00.000Z', server: null, dashboardPlugins: [item], serverPlugins: [], codePlugins: [] }));
        const checker = new UpdateChecker({ serverVersion: () => null, npmRegistry: 'https://registry.test', fetch: net.fetch, file });
        const result = checker.result();
        expect(result.consolePlugins).toEqual([item]);
        expect(result.dashboardPlugins).toEqual([item]);
        expect(result.count).toBe(1);
    });
});

describe('the Console API: consoleApi ?? dashboardApi; kind console accepted', () => {
    it('consoleApi wins over dashboardApi; dashboardApi alone still counts', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { versions: [{ version: '1.0.0', consoleApi: 3, dashboardApi: 1 }] });
        net.publish('@acme/console-plugin-reports', { versions: [{ version: '1.0.0', consoleApi: 1, dashboardApi: 3 }] });
        net.publish('@acme/console-plugin-legacy', { versions: [{ version: '1.0.0', dashboardApi: 3 }] });
        const h = await start({ net });
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: TICKETS })).body).toEqual({ error: 'needs Console API 3' });
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: '@acme/console-plugin-reports' })).status).toBe(201);
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: '@acme/console-plugin-legacy' })).body).toEqual({ error: 'needs Console API 3' });
        // The server asks the marketplace with the old query, which every marketplace understands
        expect(net.calls.some((c) => c.includes('/plugins?') && c.includes('kind=dashboard') && c.includes('dashboardApi=2'))).toBe(false);
        await request(h.cli.app).get(`${BASE}/plugins`).set(auth(h.token)).expect(200);
        expect(net.calls.some((c) => c.includes('/plugins?') && c.includes('kind=dashboard') && c.includes('dashboardApi=2'))).toBe(true);
    });

    it('a record of kind console is a Console plugin', async () => {
        const net = new FakeNet();
        net.ignoresKind = true;
        net.publish('@acme/console-plugin-notes', { kind: 'console', versions: [{ version: '1.0.0' }] });
        net.publish('weather', { kind: 'server', versions: [{ version: '1.0.0' }] });
        const h = await start({ net });
        const items = (await request(h.cli.app).get(`${BASE}/plugins`).set(auth(h.token))).body.items.map((i: { name: string }) => i.name);
        expect(items).toEqual(['@acme/console-plugin-notes']);
        const installed = await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: '@acme/console-plugin-notes' });
        expect(installed.status).toBe(201);
        expect(installed.body.id).toBe('notes');
    });
});

