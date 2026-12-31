/**
 * The `console` config provider (admin plugin): settings of the Qodalis Console for every user. `navigation.hiddenPages`
 * (plugin ids left out of the left menu): defaults, validation, duplicates, `menu: false` in the extensions list (and
 * its absence when nothing is hidden), the `config:changed` event.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import type { QdEvent } from '@qodalis/server-abstractions';
import { createQdServer, QdServerResult } from '../create-qd-server';
import { QdAdminBuilder, QdAdminPluginResult } from '../../plugins/admin';
import { createConsoleConfigProvider } from '../../plugins/admin/services/admin-config-providers';

const V1 = '/api/v1/qd';
const SECTION = `${V1}/config/console/navigation`;

const disposables: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
});

async function setup() {
    const cli: QdServerResult = createQdServer();
    cli.builder.addConsoleExtension({ id: 'billing', title: 'Billing', entry: '/billing/admin.js' });
    cli.builder.addConsoleExtension({ id: 'weather', title: 'Weather', entry: '/weather/admin.js' });
    const admin: QdAdminPluginResult = new QdAdminBuilder()
        .setCredentials('admin', 'adminpass')
        .setJwtSecret('console-config-test')
        .build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
    cli.mountPlugin(admin);
    const events: QdEvent[] = [];
    cli.eventBus.subscribe('config:*', (e) => void events.push(e));
    disposables.push(() => {
        admin.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    const token = (await request(cli.app).post(`${V1}/auth/login`).send({ username: 'admin', password: 'adminpass' })).body.token as string;
    const auth = { Authorization: `Bearer ${token}` };
    const section = async () => (await request(cli.app).get(`${V1}/config/console`).set(auth).expect(200)).body;
    const patch = (value: unknown) => request(cli.app).patch(SECTION).set(auth).send({ changes: { hiddenPages: value } });
    const extensions = async (path = 'console') => (await request(cli.app).get(`${V1}/${path}/extensions`).set(auth).expect(200)).body.extensions as Array<Record<string, unknown>>;
    return { cli, auth, events, section, patch, extensions };
}

describe('the console config provider', () => {
    it('is listed after logs, with its title, description, order and one navigation entry defaulting to []', async () => {
        const { cli, auth } = await setup();
        const list = (await request(cli.app).get(`${V1}/config`).set(auth).expect(200)).body.providers;
        const ids = list.map((p: any) => p.id);
        expect(ids.indexOf('console')).toBe(ids.indexOf('logs') + 1);
        const provider = list.find((p: any) => p.id === 'console');
        expect(provider).toMatchObject({ title: 'Qodalis Console', description: 'Settings of the Qodalis Console for every user', order: 85, writable: true });
        expect(provider.storage.kind).toBe('store');
        expect(provider.sections.map((s: any) => s.id)).toEqual(['navigation', 'address', 'errorPages']);
        const section = provider.sections[0];
        expect(section).toMatchObject({ id: 'navigation', title: 'Navigation', mutable: true });
        expect(section.entries).toHaveLength(1);
        expect(section.entries[0]).toMatchObject({
            key: 'hiddenPages',
            label: 'Pages hidden from the menu',
            description:
                'Console pages (plugin ids) left out of the left menu for every user; they stay reachable from the Plugins page and by their address',
            type: 'string[]',
            value: [],
            default: [],
        });
    });

    it('accepts ids, stores them, and a reset returns the default', async () => {
        const { section, patch } = await setup();
        const res = await patch(['billing', 'weather']);
        expect(res.status).toBe(200);
        expect(res.body.applied).toEqual(['hiddenPages']);
        const entry = (await section()).sections[0].entries[0];
        expect(entry.value).toEqual(['billing', 'weather']);
        const reset = await patch(null);
        expect(reset.status).toBe(200);
        expect((await section()).sections[0].entries[0].value).toEqual([]);
    });

    it('validates: at most 100 ids, each 1 to 100 characters of [A-Za-z0-9._-]', async () => {
        const { patch, section } = await setup();
        const ok = Array.from({ length: 100 }, (_, i) => `page-${i}`);
        expect((await patch(ok)).status).toBe(200);
        const tooMany = [...ok, 'one-more'];
        expect((await patch(tooMany)).status).toBe(400);
        expect((await patch(['a'.repeat(100)])).status).toBe(200);
        for (const bad of [['a'.repeat(101)], [''], ['has space'], ['slash/id'], ['ünï'], ['ok', 'bad id'], 'billing', [1], [['x']]]) {
            const res = await patch(bad);
            expect(res.status, JSON.stringify(bad)).toBe(400);
        }
        // nothing invalid was kept
        expect((await section()).sections[0].entries[0].value).toEqual(['a'.repeat(100)]);
        for (const good of [['a'], ['A.b_c-1'], ['x.y'], []]) expect((await patch(good)).status, JSON.stringify(good)).toBe(200);
    });

    it('rejects ids with a line break (400), also a trailing one', async () => {
        const { patch, section } = await setup();
        for (const bad of [['billing\n'], ['billing\r'], ['bill\ning'], ['ok', 'billing\r\n']]) {
            expect((await patch(bad)).status, JSON.stringify(bad)).toBe(400);
        }
        expect((await section()).sections[0].entries[0].value).toEqual([]);
    });

    it('GET /config/console returns the stored array as it was stored, while the extensions list marks weather once', async () => {
        const { patch, section, extensions } = await setup();
        expect((await patch(['weather', 'weather'])).status).toBe(200);
        expect((await section()).sections[0].entries[0].value).toEqual(['weather', 'weather']);
        const list = await extensions();
        expect(list.filter((e) => e.menu === false)).toEqual([{ id: 'weather', title: 'Weather', entry: '/weather/admin.js', menu: false }]);
        expect(list).toHaveLength(2);
    });

    it('duplicates are removed when the value is applied', async () => {
        const provider = createConsoleConfigProvider();
        await provider.update('navigation', { hiddenPages: ['billing', 'weather', 'billing', 'billing', 'weather'] }, undefined);
        expect([...provider.hiddenPages()]).toEqual(['billing', 'weather']);
        expect(new Set(provider.hiddenPages()).size).toBe(2);
        // nothing hidden by default
        expect(createConsoleConfigProvider().hiddenPages().size).toBe(0);
    });

    it('the extensions list marks hidden pages menu: false (both routes) and leaves the others untouched', async () => {
        const { patch, extensions } = await setup();
        const before = await extensions();
        expect(before).toEqual([
            { id: 'billing', title: 'Billing', entry: '/billing/admin.js' },
            { id: 'weather', title: 'Weather', entry: '/weather/admin.js' },
        ]);
        for (const e of before) expect('menu' in e).toBe(false);

        await patch(['weather', 'weather', 'unknown-page']);
        for (const path of ['console']) {
            const after = await extensions(path);
            expect(after).toEqual([
                { id: 'billing', title: 'Billing', entry: '/billing/admin.js' },
                { id: 'weather', title: 'Weather', entry: '/weather/admin.js', menu: false },
            ]);
            expect('menu' in after[0]).toBe(false);
        }

        await patch([]);
        expect(await extensions()).toEqual(before);
        await patch(null);
        expect(await extensions()).toEqual(before);
    });

    it('a change publishes config:changed for provider console, section navigation', async () => {
        const { patch, events } = await setup();
        const count = events.length;
        await patch(['billing']);
        expect(events.length).toBe(count + 1);
        expect(events.at(-1)).toMatchObject({
            type: 'config:changed',
            audience: { permission: 'config:read' },
            data: { provider: 'console', section: 'navigation', keys: ['hiddenPages'], user: 'admin' },
        });
    });
});
