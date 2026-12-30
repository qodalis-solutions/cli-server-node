/**
 * The setup wizard of a server plugin installed from the Plugin store (admin plugin): `setup` written at install and listed,
 * the plan and entries before and after the plugin loads, answers kept until it loads (a typed secret in the vault, never in
 * the file) and written through its settings after, validation errors, finish and skip, grants through the users plugin's
 * group service, cleanup on removal, and the audit event. No network, no npm.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { cleanupServerHosts, FakeServerNet, bearer, pluginPackage, SBASE, startServer } from './server-marketplace-test-helpers';

afterEach(cleanupServerHosts);

const PKG = '@acme/server-plugin-probe';
const ENTRIES = [
    { key: 'cache', type: 'connection', default: null, connection: { kind: 'redis', optional: true } },
    { key: 'apiKey', type: 'secret', default: null, sensitive: true, required: true },
    { key: 'region', type: 'string', default: null, required: true, validation: { pattern: '^[a-z]{2}$' } },
    { key: 'days', type: 'number', default: 3, validation: { min: 1, max: 9 } },
    { key: 'debug', type: 'boolean', default: false, advanced: true },
];
const ENTRY = `exports.createPlugin = async (context) => {
    const s = await context.settings({ settings: [
        { key: 'cache', type: 'connection', connection: { kind: 'redis', optional: true } },
        { key: 'apiKey', type: 'secret', required: true },
        { key: 'region', type: 'string', required: true, validation: { pattern: '^[a-z]{2}$' } },
        { key: 'days', type: 'number', default: 3, validation: { min: 1, max: 9 } },
        { key: 'debug', type: 'boolean', default: false, advanced: true },
    ] });
    if (!s.value('settings', 'region')) return context.needsConfiguration(['settings.region']);
    return { name: 'probe', version: '1.0.0', description: 'p', author: { name: 'a' }, processors: [ { command: 'probe', description: 'v', handleAsync: async () => JSON.stringify({ region: s.value('settings', 'region'), days: s.value('settings', 'days') }) } ] };
};`;
const SETUP = { intro: 'Probe needs a region.', intros: { ro: 'Probe are nevoie de o regiune.' }, docs: 'https://example.com/probe', permissions: [{ name: 'probe:read', description: 'See probe', groups: ['viewers', 'ghosts'] }] };

function seeded(): FakeServerNet {
    const net = new FakeServerNet();
    net.publish('probe', { node: PKG, versions: [{ version: '1.0.0', files: pluginPackage(PKG, '1.0.0', { entry: ENTRY, qodalis: { plugin: 'probe', config: { entries: ENTRIES }, setup: SETUP } }) }] });
    net.publish('plain', { node: '@acme/server-plugin-plain', versions: [{ version: '1.0.0', files: pluginPackage('@acme/server-plugin-plain', '1.0.0', { qodalis: { plugin: 'plain', config: { entries: [{ key: 'days', type: 'number', default: 3 }] } } }) }] });
    return net;
}

const installedJson = (dataDir: string) => JSON.parse(readFileSync(join(dataDir, 'server-plugins', 'installed.json'), 'utf8')).plugins;
const answersFile = (dataDir: string) => join(dataDir, 'server-plugins', 'setup-answers.json');
const setupUrl = `${SBASE}/installed/probe/setup`;

async function installed(net = seeded()) {
    const h = await startServer({ net });
    const res = await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'probe' });
    expect(res.status).toBe(202);
    return { h, net, res };
}

describe('plugin setup: state', () => {
    it('is written at install for a plugin with setup, on the result and the list; a plugin without has none', async () => {
        const { h, res } = await installed();
        expect(res.body.setup).toBe('pending');
        expect(installedJson(h.dataDir)[0].setup).toMatchObject({ state: 'pending', by: 'admin' });
        const plain = await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'plain' });
        expect(plain.status).toBe(202);
        expect('setup' in plain.body).toBe(false);
        const list = (await request(h.cli.app).get(`${SBASE}/installed`).set(bearer(h.token))).body;
        expect(list.find((p: { name: string }) => p.name === 'probe').setup).toBe('pending');
        expect('setup' in list.find((p: { name: string }) => p.name === 'plain')).toBe(false);
        expect((await request(h.cli.app).get(`${SBASE}/installed/plain/setup`).set(bearer(h.token))).body).toMatchObject({ code: 'no-setup' });
        expect((await request(h.cli.app).get(`${SBASE}/installed/plain/setup`).set(bearer(h.token))).status).toBe(404);
        expect((await request(h.cli.app).get(`${SBASE}/installed/nothing/setup`).set(bearer(h.token))).status).toBe(404);
    });

    it('a record from before the wizard (no setup) has none', async () => {
        const { h } = await installed();
        const file = join(h.dataDir, 'server-plugins', 'installed.json');
        const records = installedJson(h.dataDir).map(({ setup: _s, ...r }: Record<string, unknown>) => r);
        const { writeFileSync } = await import('fs');
        writeFileSync(file, JSON.stringify({ plugins: records }));
        expect((await request(h.cli.app).get(setupUrl).set(bearer(h.token))).status).toBe(404);
    });
});

describe('plugin setup: the plan before the plugin loads', () => {
    it('lists the steps, the entries with their defaults, what is missing and the intro in the request language', async () => {
        const { h } = await installed();
        const res = await request(h.cli.app).get(setupUrl).set(bearer(h.token));
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            name: 'probe',
            state: 'pending',
            intro: 'Probe needs a region.',
            docs: 'https://example.com/probe',
            steps: [
                { id: 'connections', keys: ['cache'] },
                { id: 'secrets', keys: ['apiKey'] },
                { id: 'settings', keys: ['region', 'days', 'debug'] },
            ],
            missing: ['apiKey', 'region'],
            applied: false,
            preload: true,
            restartRequired: true,
        });
        expect(res.body.entries.map((e: { key: string }) => e.key)).toEqual(['cache', 'apiKey', 'region', 'days', 'debug']);
        expect(res.body.entries.find((e: { key: string }) => e.key === 'days')).toMatchObject({ value: 3, type: 'number' });
        expect(res.body.entries.find((e: { key: string }) => e.key === 'apiKey')).toMatchObject({ value: null, isSet: false, sensitive: true });
        // the Authenticated test server has no users plugin: no permissions step
        expect(res.body.permissions).toBeUndefined();
        const ro = await request(h.cli.app).get(setupUrl).set(bearer(h.token)).set('Accept-Language', 'ro-RO,ro;q=0.9');
        expect(ro.body.intro).toBe('Probe are nevoie de o regiune.');
    });
});

describe('plugin setup: answers before the plugin loads', () => {
    it('validates against the manifest: unknown keys, types, rules, connections', async () => {
        const { h } = await installed();
        const res = await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { region: 'EUROPE', days: 50, nope: 1, cache: 'ghost-redis', debug: 'yes' } });
        expect(res.status).toBe(400);
        expect(Object.keys(res.body.errors).sort()).toEqual(['cache', 'days', 'debug', 'nope', 'region']);
        expect(res.body.errors.nope).toBe('unknown setting');
        expect(res.body.errors.cache).toBe('there is no connection ghost-redis');
        expect(existsSync(answersFile(h.dataDir))).toBe(false);
        // 'none' is fine for an optional connection, empty is the default connection
        expect((await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { cache: 'none' } })).status).toBe(200);
        expect((await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { cache: '' } })).status).toBe(200);
    });

    it('keeps plain answers in the file and a typed secret in the vault (owned by the plugin), never in the file', async () => {
        const { h } = await installed();
        const res = await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { region: 'eu', days: 5, apiKey: 'sk-very-secret' } });
        expect(res.status).toBe(200);
        expect(res.body.missing).toEqual([]);
        expect(res.body.entries.find((e: { key: string }) => e.key === 'region')).toMatchObject({ value: 'eu' });
        expect(res.body.entries.find((e: { key: string }) => e.key === 'apiKey')).toMatchObject({ value: null, isSet: true });
        const text = readFileSync(answersFile(h.dataDir), 'utf8');
        expect(text).not.toContain('sk-very-secret');
        expect(JSON.parse(text).plugins.probe).toEqual({ region: { value: 'eu' }, days: { value: 5 }, apiKey: { secret: 'setup:probe:apiKey' } });
        expect(await h.cli.builder.secrets!.get('setup:probe:apiKey')).toBe('sk-very-secret');
        expect((await h.cli.builder.secrets!.describe('setup:probe:apiKey'))?.owner).toBe('probe');
        // null clears an answer
        await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { days: null } }).expect(200);
        expect(JSON.parse(readFileSync(answersFile(h.dataDir), 'utf8')).plugins.probe.days).toBeUndefined();
    });

    it('keeps a reference to a saved secret, and refuses one that does not exist', async () => {
        const { h } = await installed();
        await h.cli.builder.secrets!.set('shared-key', 'abc');
        expect((await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { apiKey: { secretRef: 'ghost' } } })).status).toBe(400);
        const ok = await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { apiKey: { secretRef: 'shared-key' } } });
        expect(ok.status).toBe(200);
        expect(ok.body.entries.find((e: { key: string }) => e.key === 'apiKey')).toMatchObject({ isSet: true, secretRef: 'shared-key' });
    });

    it('answers 409 vault-read-only and keeps nothing of the step when the vault cannot be written', async () => {
        const { h } = await installed();
        const secrets = h.cli.builder.secrets as unknown as { set: (...a: unknown[]) => Promise<unknown> };
        secrets.set = async () => {
            throw Object.assign(new Error('the secrets vault is read-only'), { code: 'no_key' });
        };
        const res = await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { region: 'eu', apiKey: 'x' } });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('vault-read-only');
        expect(existsSync(answersFile(h.dataDir))).toBe(false);
    });

    it('finish: 400 listing the missing keys, then done once nothing is missing; it never reverts', async () => {
        const { h } = await installed();
        const missing = await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { region: 'eu' }, finish: true });
        expect(missing.status).toBe(400);
        expect(missing.body).toEqual({ error: 'setup-incomplete', code: 'setup-incomplete', missing: ['apiKey'] });
        expect(installedJson(h.dataDir)[0].setup.state).toBe('pending');
        const done = await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { apiKey: 'k' }, finish: true });
        expect(done.status).toBe(200);
        expect(done.body.state).toBe('done');
        expect(installedJson(h.dataDir)[0].setup.state).toBe('done');
        expect((await request(h.cli.app).post(`${setupUrl}/skip`).set(bearer(h.token))).body.state).toBe('done');
        expect((await request(h.cli.app).get(`${SBASE}/installed`).set(bearer(h.token))).body.find((p: { name: string }) => p.name === 'probe').setup).toBe('done');
    });

    it('skip marks it skipped, once', async () => {
        const { h } = await installed();
        const res = await request(h.cli.app).post(`${setupUrl}/skip`).set(bearer(h.token));
        expect(res.status).toBe(200);
        expect(res.body.state).toBe('skipped');
        expect(installedJson(h.dataDir)[0].setup).toMatchObject({ state: 'skipped', by: 'admin' });
        // answers can still be saved; a finished one then turns it done
        expect((await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { region: 'eu', apiKey: 'k' }, finish: true })).body.state).toBe('done');
    });

    it('audits every save with the keys changed and never a value', async () => {
        const { h } = await installed();
        await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { region: 'eu', apiKey: 'sk-very-secret' } }).expect(200);
        await request(h.cli.app).post(`${setupUrl}/skip`).set(bearer(h.token)).expect(200);
        const entries = h.audit.filter((a) => a.event === 'server.plugin.setup');
        expect(entries).toHaveLength(2);
        expect(entries[0]).toMatchObject({ target: 'probe', actor: 'admin', properties: { name: 'probe', keys: ['region', 'apiKey'] } });
        expect(JSON.stringify(h.audit)).not.toContain('sk-very-secret');
    });
});

describe('plugin setup: a required connection', () => {
    it('is missing while empty, whether or not a default exists; a name or none is a value', async () => {
        const net = new FakeServerNet();
        const entries = [
            { key: 'db', type: 'connection', default: null, required: true, connection: { kind: 'sql' } },
            { key: 'cache', type: 'connection', default: null, required: true, connection: { kind: 'redis', optional: true } },
        ];
        net.publish('conn', { node: '@acme/server-plugin-conn', versions: [{ version: '1.0.0', files: pluginPackage('@acme/server-plugin-conn', '1.0.0', { qodalis: { plugin: 'conn', config: { entries } } }) }] });
        const h = await startServer({ net });
        await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'conn' }).expect(202);
        const view = (await request(h.cli.app).get(`${SBASE}/installed/conn/setup`).set(bearer(h.token))).body;
        expect(view.missing).toEqual(['db', 'cache']);
        const fin = await request(h.cli.app).put(`${SBASE}/installed/conn/setup`).set(bearer(h.token)).send({ finish: true });
        expect(fin.status).toBe(400);
        expect(fin.body).toEqual({ error: 'setup-incomplete', code: 'setup-incomplete', missing: ['db', 'cache'] });
        // as the plugin's own check: an empty required connection is missing even when a default exists; a name or none is a value
        await h.cli.builder.connections!.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd' } });
        expect((await request(h.cli.app).get(`${SBASE}/installed/conn/setup`).set(bearer(h.token))).body.missing).toEqual(['db', 'cache']);
        await request(h.cli.app).put(`${SBASE}/installed/conn/setup`).set(bearer(h.token)).send({ values: { db: 'main', cache: 'none' } }).expect(200);
        const done = await request(h.cli.app).put(`${SBASE}/installed/conn/setup`).set(bearer(h.token)).send({ finish: true });
        expect(done.status).toBe(200);
        expect(done.body.state).toBe('done');
    });
});

describe('plugin setup: across the restart', () => {
    it('the kept answers are applied when the plugin loads (one restart), and the wizard then writes through its settings', async () => {
        const { h, net } = await installed();
        await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { region: 'eu', apiKey: 'sk-live', days: 4 } }).expect(200);
        const next = await startServer({ net, dataDir: h.dataDir });
        expect(next.cli.serverPlugins.states()[0]).toMatchObject({ name: 'probe', status: 'loaded' });
        expect(existsSync(answersFile(h.dataDir))).toBe(false);
        expect(await next.cli.builder.secrets!.describe('setup:probe:apiKey')).toBeUndefined();
        const view = (await request(next.cli.app).get(setupUrl).set(bearer(next.token))).body;
        expect(view).toMatchObject({ applied: true, missing: [], restartRequired: false });
        expect(view.entries.find((e: { key: string }) => e.key === 'region')).toMatchObject({ value: 'eu' });
        expect(view.entries.find((e: { key: string }) => e.key === 'apiKey')).toMatchObject({ isSet: true });
        // after load: written through the provider, nothing kept
        const res = await request(next.cli.app).put(setupUrl).set(bearer(next.token)).send({ values: { days: 7 } });
        expect(res.status).toBe(200);
        expect(res.body.entries.find((e: { key: string }) => e.key === 'days')).toMatchObject({ value: 7 });
        expect(existsSync(answersFile(h.dataDir))).toBe(false);
        const bad = await request(next.cli.app).put(setupUrl).set(bearer(next.token)).send({ values: { days: 70 } });
        expect(bad.status).toBe(400);
        expect(bad.body.errors.days).toBeDefined();
    });
});

describe('plugin setup: removal', () => {
    it('removing the plugin deletes its kept answers and its setup secrets', async () => {
        const { h } = await installed();
        await request(h.cli.app).put(setupUrl).set(bearer(h.token)).send({ values: { region: 'eu', apiKey: 'sk-live' } }).expect(200);
        expect(existsSync(answersFile(h.dataDir))).toBe(true);
        await request(h.cli.app).delete(`${SBASE}/installed/probe`).set(bearer(h.token)).expect(202);
        expect(existsSync(answersFile(h.dataDir))).toBe(false);
        expect(await h.cli.builder.secrets!.describe('setup:probe:apiKey')).toBeUndefined();
    });
});

describe('plugin setup: grants', () => {
    const host = async () => {
        const net = seeded();
        const h = await startServer({
            net,
            users: {
                installer: ['admin:access', 'plugins:install', 'groups:update', 'groups:read', 'probe:read'],
                bare: ['admin:access', 'plugins:install', 'probe:read'],
                poor: ['admin:access', 'plugins:install', 'groups:update', 'groups:read'],
            },
        });
        await request(h.cli.app).post('/api/v1/qd/groups').set(bearer(h.tokens.root)).send({ name: 'viewers', permissions: ['admin:access'] }).expect(201);
        await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.tokens.root)).send({ name: 'probe' }).expect(202);
        return h;
    };
    const groupPermissions = async (h: Awaited<ReturnType<typeof host>>, name: string) => (await request(h.cli.app).get(`/api/v1/qd/groups/${name}`).set(bearer(h.tokens.root))).body.permissions as string[];

    it('offers the permissions step only to a caller who may grant: groups:update and the permission itself', async () => {
        const h = await host();
        const full = (await request(h.cli.app).get(setupUrl).set(bearer(h.tokens.installer))).body;
        expect(full.steps.map((s: { id: string }) => s.id)).toEqual(['connections', 'secrets', 'settings', 'permissions']);
        // the groups that hold it now (the test users' own) and the preselected ones (ghosts does not exist)
        expect(full.permissions).toEqual([{ name: 'probe:read', description: 'See probe', groups: ['installers', 'bares'], suggested: ['viewers'] }]);
        expect(full.groups.map((g: { name: string }) => g.name)).toContain('viewers');
        expect(full.groups.map((g: { name: string }) => g.name)).not.toContain('admin');
        for (const user of ['bare', 'poor']) {
            const view = (await request(h.cli.app).get(setupUrl).set(bearer(h.tokens[user]))).body;
            expect(view.steps.map((s: { id: string }) => s.id)).not.toContain('permissions');
            expect(view.permissions).toBeUndefined();
        }
    });

    it('adds the permission to the groups, keeping the ones they hold', async () => {
        const h = await host();
        const res = await request(h.cli.app).put(setupUrl).set(bearer(h.tokens.installer)).send({ grants: { 'probe:read': ['viewers'] } });
        expect(res.status).toBe(200);
        expect((await groupPermissions(h, 'viewers')).sort()).toEqual(['admin:access', 'probe:read']);
        expect(res.body.permissions[0].groups).toContain('viewers');
        expect(h.audit.find((a) => a.event === 'server.plugin.setup')?.properties).toMatchObject({ grants: ['probe:read->viewers'] });
    });

    it('with groups managed by the host (readOnlyGroups): no permissions step, and a PUT with grants answers 501 before saving anything', async () => {
        const h = await host();
        (h.cli.builder.pluginServices.get('users') as { groupsReadOnly: boolean }).groupsReadOnly = true;
        const view = (await request(h.cli.app).get(setupUrl).set(bearer(h.tokens.installer))).body;
        expect(view.steps.map((s: { id: string }) => s.id)).toEqual(['connections', 'secrets', 'settings']);
        expect(view.permissions).toBeUndefined();
        expect(view.groups).toBeUndefined();
        const res = await request(h.cli.app).put(setupUrl).set(bearer(h.tokens.installer)).send({ values: { region: 'eu' }, grants: { 'probe:read': ['viewers'] } });
        expect(res.status).toBe(501);
        expect(res.body).toEqual({ error: 'Groups are managed by the host application' });
        expect(await groupPermissions(h, 'viewers')).toEqual(['admin:access']);
        // nothing of the request was saved, and a PUT without grants still works
        expect((await request(h.cli.app).get(setupUrl).set(bearer(h.tokens.installer))).body.entries.find((e: { key: string }) => e.key === 'region').value ?? null).toBeNull();
        await request(h.cli.app).put(setupUrl).set(bearer(h.tokens.installer)).send({ values: { region: 'eu' }, grants: { 'probe:read': [] } }).expect(200);
    });

    it('refuses a permission the plugin does not ask for, one the caller lacks, a missing groups:update and the admin group', async () => {
        const h = await host();
        const put = (token: string, grants: Record<string, string[]>) => request(h.cli.app).put(setupUrl).set(bearer(token)).send({ grants });
        expect((await put(h.tokens.installer, { 'other:write': ['viewers'] })).status).toBe(400);
        expect((await put(h.tokens.installer, { 'probe:read': ['admin'] })).status).toBe(400);
        expect((await put(h.tokens.bare, { 'probe:read': ['viewers'] })).status).toBe(403);
        expect((await put(h.tokens.poor, { 'probe:read': ['viewers'] })).status).toBe(400);
        expect((await put(h.tokens.installer, { 'probe:read': ['ghosts'] })).status).toBe(404);
        expect(await groupPermissions(h, 'viewers')).toEqual(['admin:access']);
    });
});
