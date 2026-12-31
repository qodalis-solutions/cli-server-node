/**
 * Plugin dependencies in the server marketplace (admin plugin): the plan of install, update and remove, installing a
 * plugin with what it requires (dependencies first, each package's integrity checked), `dependencies: false`,
 * conflicts (409 `dependency-conflict`), uninstall and update protection (`has-dependents`, `breaks-dependents`,
 * `force`), the installed list's fields, the dependency graph and `admin plugins deps`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { runCommand } from './command-test-helpers';
import { FakeServerNet, SBASE, bearer, cleanupServerHosts, pluginPackage, startServer, type FakePlatformVersion } from './server-marketplace-test-helpers';

afterEach(cleanupServerHosts);

const installedJson = (dataDir: string) => JSON.parse(readFileSync(join(dataDir, 'server-plugins', 'installed.json'), 'utf8')).plugins as Array<Record<string, unknown>>;

type Declared = NonNullable<FakePlatformVersion['plugin']>;

/** Publishes a plugin whose versions declare dependencies (in the marketplace's record and the package's qodalis block). */
function publish(net: FakeServerNet, name: string, versions: Array<{ version: string } & Declared & { tampered?: boolean; autoInstall?: false }>): void {
    const pkg = `@qodalis/server-plugin-${name}`;
    net.publish(name, {
        versions: versions.map(({ version, tampered, autoInstall, ...declared }) => ({
            version,
            ...(tampered ? { tampered } : {}),
            plugin: declared,
            files: pluginPackage(pkg, version, { command: name.replace(/[^a-z]/g, ''), qodalis: { ...declared, ...(autoInstall === false ? { autoInstall: false } : {}) } }),
            ...(autoInstall === false ? { npmQodalis: { kind: 'server', autoInstall: false, autoInstallReason: 'set up in code' } } : {}),
        })),
    });
    if (versions.some((v) => v.autoInstall === false)) {
        // The marketplace's own flag on the versions that need the host's code
        const item = net.plugins.get(name)!;
        for (const v of item.versions as Array<Record<string, unknown>>) {
            if (versions.find((x) => x.version === v.version)?.autoInstall === false) v.autoInstall = false;
        }
    }
}

function shop(): FakeServerNet {
    const net = new FakeServerNet();
    publish(net, 'contacts', [{ version: '1.1.0' }, { version: '1.3.0' }]);
    publish(net, 'media', [{ version: '1.0.0' }]);
    publish(net, 'smtp', [{ version: '1.0.0', provides: ['messaging.email'] }]);
    publish(net, 'store', [{ version: '1.0.0', requires: { contacts: '>=1.2', media: '*' }, optional: { search: '*' } }, { version: '2.0.0', requires: { contacts: '>=1.2' } }]);
    publish(net, 'site', [{ version: '1.0.0', requires: { store: '^1.0' } }]);
    publish(net, 'mailer', [{ version: '1.0.0', requiresCapability: ['messaging.email'] }]);
    publish(net, 'orphan', [{ version: '1.0.0', requires: { nowhere: '*' } }]);
    publish(net, 'secure', [{ version: '1.0.0', requires: { vault: '*' } }]);
    publish(net, 'vault', [{ version: '1.0.0', autoInstall: false }]);
    publish(net, 'gallery', [{ version: '1.0.0', requires: { media: '*', broken: '*' } }]);
    publish(net, 'broken', [{ version: '1.0.0', tampered: true }]);
    return net;
}

describe('server marketplace: the plan', () => {
    it('install: what is installed with it (newest in range), optional and capability needs, conflicts', async () => {
        const h = await startServer({ net: shop() });
        const plan = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'store' }).set(bearer(h.token))).body;
        expect(plan).toEqual({
            action: 'install',
            ok: true,
            plugin: { name: 'store', version: '2.0.0' },
            install: [{ name: 'contacts', package: '@qodalis/server-plugin-contacts', version: '1.3.0', range: '>=1.2', requiredBy: ['store'] }],
            update: [],
            satisfied: [],
            optional: [],
            capabilities: [],
            conflicts: [],
            dependents: [],
        });
        const v1 = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'store', version: '1.0.0' }).set(bearer(h.token))).body;
        expect(v1.install.map((i: { name: string }) => i.name)).toEqual(['contacts', 'media']);
        expect(v1.optional).toEqual([{ name: 'search', range: '*', installed: false }]);

        const mailer = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'mailer' }).set(bearer(h.token))).body;
        expect(mailer).toMatchObject({
            ok: false,
            conflicts: [{ id: 'messaging.email', kind: 'capability', reason: 'capability', message: 'mailer needs a plugin that provides messaging.email: none is installed (the plugin store has: smtp)', requiredBy: ['mailer'] }],
        });
        const orphan = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'orphan' }).set(bearer(h.token))).body;
        expect(orphan.conflicts).toEqual([{ id: 'nowhere', kind: 'requires', reason: 'missing', range: '*', message: 'orphan needs nowhere *: the plugin store has no such plugin', requiredBy: ['orphan'] }]);
        const secure = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'secure' }).set(bearer(h.token))).body;
        expect(secure.conflicts).toMatchObject([{ id: 'vault', reason: 'needs-setup' }]);

        expect((await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'nope', name: 'store' }).set(bearer(h.token))).status).toBe(400);
        expect((await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'remove', name: 'store' }).set(bearer(h.token))).status).toBe(404);
    });

    it('a plugin the host has satisfies a requirement; out of range it is a conflict (updated in code)', async () => {
        const net = shop();
        publish(net, 'portal', [{ version: '1.0.0', requires: { users: '>=1.0' } }]);
        publish(net, 'newer', [{ version: '1.0.0', requires: { users: '>=2' } }]);
        const h = await startServer({ net, configure: (cli) => cli.builder.addInstalledPlugin({ id: '@qodalis/server-plugin-users', name: 'Users', version: '1.0.0-beta.35' }) });
        const portal = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'portal' }).set(bearer(h.token))).body;
        expect(portal).toMatchObject({ ok: true, satisfied: [{ name: 'users', version: '1.0.0-beta.35', range: '>=1.0', source: 'host' }] });
        const newer = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'newer' }).set(bearer(h.token))).body;
        expect(newer.conflicts).toEqual([
            { id: 'users', kind: 'requires', reason: 'incompatible', range: '>=2', found: '1.0.0-beta.35', message: 'newer needs users >=2: the host has 1.0.0-beta.35 (update it in code)', requiredBy: ['newer'] },
        ]);
    });
});

describe('server marketplace: installing with dependencies', () => {
    it('installs what it requires first (auto), each tarball checked; loaded in that order at the next start', async () => {
        const net = shop();
        const h = await startServer({ net });
        const res = await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'store', version: '1.0.0' });
        expect(res.status).toBe(202);
        expect(res.body).toMatchObject({ name: 'store', version: '1.0.0', requires: { contacts: '>=1.2', media: '*' }, optional: { search: '*' } });
        expect(res.body.installed).toEqual([
            { name: 'contacts', version: '1.3.0' },
            { name: 'media', version: '1.0.0' },
            { name: 'store', version: '1.0.0' },
        ]);
        expect(installedJson(h.dataDir).map((r) => [r.name, r.version, r.auto ?? false])).toEqual([
            ['contacts', '1.3.0', true],
            ['media', '1.0.0', true],
            ['store', '1.0.0', false],
        ]);
        expect(installedJson(h.dataDir)[2]).toMatchObject({ requires: { contacts: '>=1.2', media: '*' }, optional: { search: '*' } });
        expect(h.cli.restart.pending().map((p) => p.description)).toEqual(['Install contacts 1.3.0 (required by store)', 'Install media 1.0.0 (required by store)', 'Install store 1.0.0']);
        expect(h.audit.map((a) => a.details)).toEqual(['@qodalis/server-plugin-contacts@1.3.0', '@qodalis/server-plugin-media@1.0.0', '@qodalis/server-plugin-store@1.0.0']);

        const next = await startServer({ net, dataDir: h.dataDir });
        const states = next.cli.serverPlugins.states().map((s) => [s.name, s.status]);
        expect(states).toEqual([
            ['contacts', 'loaded'],
            ['media', 'loaded'],
            ['store', 'loaded'],
        ]);
        const installed = (await request(next.cli.app).get(`${SBASE}/installed`).set(bearer(next.token))).body;
        expect(installed.find((p: { name: string }) => p.name === 'contacts')).toMatchObject({ auto: true, dependents: ['store'] });
        expect(installed.find((p: { name: string }) => p.name === 'store')).toMatchObject({
            dependencies: [
                { kind: 'requires', id: 'contacts', status: 'ok', version: '1.3.0' },
                { kind: 'requires', id: 'media', status: 'ok' },
                { kind: 'optional', id: 'search', status: 'missing' },
            ],
        });
    });

    it('dependencies: false installs the plugin alone: it needs its dependencies at the next start', async () => {
        const net = shop();
        const h = await startServer({ net });
        const res = await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'store', dependencies: false });
        expect(res.status).toBe(202);
        expect(res.body.installed).toEqual([{ name: 'store', version: '2.0.0' }]);
        expect(installedJson(h.dataDir).map((r) => r.name)).toEqual(['store']);
        const next = await startServer({ net, dataDir: h.dataDir });
        const installed = (await request(next.cli.app).get(`${SBASE}/installed`).set(bearer(next.token))).body;
        expect(installed).toEqual([expect.objectContaining({ name: 'store', status: 'needs-dependencies', dependencies: [expect.objectContaining({ id: 'contacts', status: 'missing' })] })]);
        expect(installedJson(h.dataDir)[0]).toMatchObject({ status: 'needs-dependencies', unmetDependencies: [{ id: 'contacts', status: 'missing' }] });
        expect((await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'x', dependencies: 'no' })).status).toBe(400);
    });

    it('a conflict refuses the install (409 dependency-conflict with the plan): nothing is installed', async () => {
        const h = await startServer({ net: shop() });
        const res = await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'orphan' });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: 'dependency conflict: orphan needs nowhere *: the plugin store has no such plugin', code: 'dependency-conflict', plan: { ok: false, conflicts: [{ id: 'nowhere', reason: 'missing' }] } });
        expect(h.cli.restart.pending()).toEqual([]);
    });

    it('a dependency that fails its integrity check stops the install, saying what was installed before it', async () => {
        const h = await startServer({ net: shop() });
        const res = await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'gallery' });
        expect(res.status).toBe(502);
        expect(res.body).toEqual({
            error: 'broken (required by gallery): integrity mismatch: @qodalis/server-plugin-broken@1.0.0; installed before it: media@1.0.0',
            code: 'dependency-failed',
            failed: 'broken',
            installed: [{ name: 'media', version: '1.0.0' }],
        });
        expect(installedJson(h.dataDir).map((r) => r.name)).toEqual(['media']);
    });

    it('updates an installed dependency out of range to the newest version in range', async () => {
        const net = shop();
        const h = await startServer({ net });
        await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'contacts', version: '1.1.0' }).expect(202);
        const plan = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'store' }).set(bearer(h.token))).body;
        expect(plan.update).toEqual([{ name: 'contacts', package: '@qodalis/server-plugin-contacts', from: '1.1.0', version: '1.3.0', range: '>=1.2', requiredBy: ['store'] }]);
        const res = await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'store' });
        expect(res.body.installed).toEqual([
            { name: 'contacts', version: '1.3.0' },
            { name: 'store', version: '2.0.0' },
        ]);
        // Installed by hand first: not marked as a dependency
        expect(installedJson(h.dataDir).map((r) => [r.name, r.version, r.auto ?? false])).toEqual([
            ['contacts', '1.3.0', false],
            ['store', '2.0.0', false],
        ]);
    });
});

describe('server marketplace: protecting dependents', () => {
    it('remove: refused while a plugin requires it (409 has-dependents), unless force', async () => {
        const h = await startServer({ net: shop() });
        await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'store' }).expect(202);
        const plan = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'remove', name: 'contacts' }).set(bearer(h.token))).body;
        expect(plan).toMatchObject({ action: 'remove', ok: false, plugin: { name: 'contacts', version: '1.3.0' }, dependents: [{ name: 'store', version: '2.0.0', range: '>=1.2' }] });
        const refused = await request(h.cli.app).delete(`${SBASE}/installed/contacts`).set(bearer(h.token));
        expect(refused.status).toBe(409);
        expect(refused.body).toEqual({
            error: 'has dependents: store require contacts (force to remove it anyway)',
            code: 'has-dependents',
            dependents: [{ name: 'store', version: '2.0.0', range: '>=1.2' }],
        });
        expect((await request(h.cli.app).delete(`${SBASE}/installed/contacts?force=nope`).set(bearer(h.token))).status).toBe(400);
        expect((await request(h.cli.app).delete(`${SBASE}/installed/contacts?force=true`).set(bearer(h.token))).status).toBe(202);
        expect(installedJson(h.dataDir).map((r) => r.name)).toEqual(['store']);
        // Nothing requires store
        expect((await request(h.cli.app).delete(`${SBASE}/installed/store`).set(bearer(h.token))).status).toBe(202);
    });

    it('a capability only it provides protects it too', async () => {
        const h = await startServer({ net: shop() });
        await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'smtp' }).expect(202);
        await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'mailer' }).expect(202);
        const res = await request(h.cli.app).delete(`${SBASE}/installed/smtp`).set(bearer(h.token));
        expect(res.status).toBe(409);
        expect(res.body.dependents).toEqual([{ name: 'mailer', version: '1.0.0', range: '*' }]);
    });

    it('update: refused when it leaves a dependent\'s range (409 breaks-dependents with the plan), unless force', async () => {
        const h = await startServer({ net: shop() });
        await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'site' }).expect(202);
        expect(installedJson(h.dataDir).map((r) => [r.name, r.version])).toEqual([
            ['contacts', '1.3.0'],
            ['media', '1.0.0'],
            ['store', '1.0.0'],
            ['site', '1.0.0'],
        ]);
        const plan = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'update', name: 'store' }).set(bearer(h.token))).body;
        expect(plan).toMatchObject({
            action: 'update',
            ok: false,
            plugin: { name: 'store', version: '2.0.0' },
            satisfied: [{ name: 'contacts', version: '1.3.0', range: '>=1.2', source: 'marketplace' }],
            dependents: [{ name: 'site', version: '1.0.0', range: '^1.0' }],
            conflicts: [{ id: 'site', kind: 'dependent', reason: 'breaks-dependent', range: '^1.0', found: '2.0.0', message: 'site needs store ^1.0, not 2.0.0' }],
        });
        const refused = await request(h.cli.app).put(`${SBASE}/installed/store`).set(bearer(h.token)).send({});
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({ code: 'breaks-dependents', plan: { ok: false } });
        expect((await request(h.cli.app).put(`${SBASE}/installed/store`).set(bearer(h.token)).send({ force: 'yes' })).status).toBe(400);
        const forced = await request(h.cli.app).put(`${SBASE}/installed/store`).set(bearer(h.token)).send({ force: true });
        expect(forced.status).toBe(202);
        expect(forced.body).toMatchObject({ version: '2.0.0', previousVersion: '1.0.0', auto: true, installed: [{ name: 'store', version: '2.0.0' }] });
    });
});

describe('the dependency graph and the commands', () => {
    const codePlugin = (id: string, declared: Record<string, unknown> = {}, run?: () => void) => ({
        plugin: { id, package: `@acme/server-plugin-${id}`, version: '1.0.0', ...declared },
        createPlugin: () => {
            run?.();
            return undefined;
        },
    });

    it('GET /plugins/dependencies: nodes (code, plugin store, host, missing) and edges with their status', async () => {
        const h = await startServer({
            net: shop(),
            configure: (cli) =>
                cli.builder
                    .addInstalledPlugin({ id: '@acme/server-plugin-contacts', name: 'Contacts', version: '1.3.0' })
                    .addPlugin(codePlugin('store', { requires: { contacts: '>=1.2' }, optional: { search: '*' } }))
                    .addPlugin(codePlugin('mailer', { requiresCapability: ['messaging.email'] }))
                    .addPlugin(codePlugin('accounts', { provides: ['auth'] }))
                    .addPlugin(codePlugin('users-postgres', { requires: { accounts: 'before:*' } })),
        });
        const graph = (await request(h.cli.app).get('/api/v1/qd/plugins/dependencies').set(bearer(h.token))).body;
        const node = (id: string) => graph.nodes.find((n: { id: string }) => n.id === id);
        expect(node('store')).toEqual({ id: 'store', package: '@acme/server-plugin-store', version: '1.0.0', status: 'loaded', source: 'code', provides: ['store'] });
        expect(node('accounts')).toMatchObject({ provides: ['accounts', 'auth'] });
        expect(node('contacts')).toEqual({ id: 'contacts', package: '@acme/server-plugin-contacts', version: '1.3.0', status: 'loaded', source: 'host', provides: ['contacts'] });
        expect(node('mailer')).toMatchObject({ status: 'needs-dependencies' });
        expect(node('search')).toEqual({ id: 'search', status: 'missing', provides: [] });
        expect(node('messaging.email')).toEqual({ id: 'messaging.email', status: 'missing', provides: [] });
        expect(graph.edges).toEqual(
            expect.arrayContaining([
                { from: 'store', to: 'contacts', kind: 'requires', range: '>=1.2', status: 'ok', version: '1.3.0' },
                { from: 'store', to: 'search', kind: 'optional', range: '*', status: 'missing', message: 'needs search: not installed' },
                { from: 'mailer', to: 'messaging.email', kind: 'capability', capability: 'messaging.email', status: 'missing', message: 'needs a plugin that provides messaging.email: none is installed' },
                { from: 'users-postgres', to: 'accounts', kind: 'requires', range: '*', order: 'before', status: 'ok', version: '1.0.0' },
            ]),
        );
        // the installed list carries the new fields
        const installed = (await request(h.cli.app).get('/api/v1/qd/plugins/installed').set(bearer(h.token))).body;
        expect(installed.find((p: { id: string }) => p.id === '@acme/server-plugin-accounts')).toMatchObject({ pluginId: 'accounts', provides: ['auth'], dependents: ['users-postgres'] });
        expect(installed.find((p: { id: string }) => p.id === '@acme/server-plugin-mailer')).toMatchObject({ status: 'needs-dependencies', requiresCapability: ['messaging.email'] });
        // every item has its pluginId; a host package its dependents
        expect(installed.find((p: { id: string }) => p.id === '@acme/server-plugin-contacts')).toMatchObject({ pluginId: 'contacts', dependents: ['store'] });
        expect(installed.find((p: { id: string }) => p.id === '@qodalis/server-node')).toMatchObject({ pluginId: 'server-node' });
        expect(installed.every((p: { pluginId?: string }) => typeof p.pluginId === 'string')).toBe(true);

        // admin plugins deps
        const run = (line: string) => runCommand(h.cli, line).then((r) => r.text);
        const plain = (line: string) => runCommand(h.cli, line).then((r) => r.plain);
        expect(await plain('admin plugins deps store')).toBe(
            [
                'store 1.0.0',
                'Status: loaded',
                'Source: code',
                'Required by: none',
                'Dependency | Kind | Status | Detail',
                'contacts >=1.2 | requires | ok | 1.3.0',
                'search | optional | missing | needs search: not installed',
            ].join('\n'),
        );
        expect(await plain('admin plugins deps accounts')).toBe(['accounts 1.0.0', 'Status: loaded', 'Source: code', 'Required by: users-postgres', 'Requires nothing.'].join('\n'));
        const all = await plain('admin plugins deps');
        expect(all).toContain('store');
        expect(all).toContain('users-postgres');
        expect(all).toContain('1 plugin(s) need other plugins: mailer: messaging.email (missing)');
        const unknown = await runCommand(h.cli, 'admin plugins deps nope');
        expect(unknown.text).toBe('Error: unknown plugin: nope (admin plugins deps lists them)');
        expect(unknown.exitCode).toBe(1);
        expect((await runCommand(h.cli, 'admin plugins deps a b')).exitCode).toBe(1);
        expect((await runCommand(h.cli, 'admin plugins deps store')).exitCode).toBe(0);
        expect(JSON.parse(await run('admin plugins deps accounts --json'))).toMatchObject({ node: { id: 'accounts' }, dependents: ['users-postgres'] });
    });

    it('admin plugins install with the plugins it requires, --no-deps; remove and update refuse without --force', async () => {
        const net = shop();
        const h = await startServer({ net });
        const run = (line: string) => runCommand(h.cli, line).then((r) => r.text);
        const plain = (line: string) => runCommand(h.cli, line).then((r) => r.plain);
        const planned = [
            'Plugin | Action | Version | From | Detail',
            'store | install | 1.0.0 |  | ',
            'contacts | install | 1.3.0 |  | required by store (>=1.2)',
            'media | install | 1.0.0 |  | required by store (*)',
            'search | optional |  |  | not installed (*)',
        ];
        // --dry-run: the plan, nothing installed
        const dry = await runCommand(h.cli, 'admin plugins install store@1.0.0 --dry-run');
        expect(dry.exitCode).toBe(0);
        expect(dry.plain).toBe([...planned, 'The plan can be carried out: Nothing was changed (--dry-run).'].join('\n'));
        expect(JSON.parse((await runCommand(h.cli, 'admin plugins install store@1.0.0 --dry-run --json')).text)).toMatchObject({ action: 'install', ok: true, plugin: { name: 'store' } });
        expect(net.calls.some((c) => c.endsWith('.tgz'))).toBe(false);
        const v2 = (await runCommand(h.cli, 'admin plugins install store@1.0.0 --dry-run', undefined, { outputVersion: 2 })).body.outputs;
        expect(v2[0].columns).toEqual([
            { key: 'plugin', title: 'Plugin', type: 'text' },
            { key: 'action', title: 'Action', type: 'status', tones: { install: 'info', update: 'info', remove: 'warning', keep: 'success', capability: 'muted', optional: 'muted', 'requires it': 'warning', conflict: 'error' } },
            { key: 'version', title: 'Version', type: 'text' },
            { key: 'from', title: 'From', type: 'text' },
            { key: 'detail', title: 'Detail', type: 'text' },
        ]);
        expect(v2[1]).toEqual({ type: 'callout', tone: 'info', title: 'The plan can be carried out', value: 'Nothing was changed (--dry-run).' });
        // Not interactive: the plan, then the confirm's default (yes) installs
        expect(await plain('admin plugins install store@1.0.0')).toBe(
            [
                ...planned,
                'Installed store: @qodalis/server-plugin-store@1.0.0.',
                'With the plugins it requires: contacts 1.3.0, media 1.0.0.',
                'Restart required: Restart the server to apply it: admin restart (or the Console).',
                'Restart: admin restart',
            ].join('\n'),
        );
        expect(await plain('admin plugins install site --no-deps')).toBe(
            [
                'Installed site: @qodalis/server-plugin-site@1.0.0.',
                'Not installed with it (--no-deps): store.',
                'Restart required: Restart the server to apply it: admin restart (or the Console).',
                'Restart: admin restart',
            ].join('\n'),
        );
        expect(await run('admin plugins install orphan')).toBe(
            'Error: dependency conflict: orphan needs nowhere *: the plugin store has no such plugin\nInstall it alone with --no-deps (it then waits for its dependencies).',
        );
        const orphan = await runCommand(h.cli, 'admin plugins install orphan --dry-run');
        expect(orphan.exitCode).toBe(1);
        expect(orphan.plain.split('\n').slice(-2)).toEqual([
            'nowhere | conflict |  |  | orphan needs nowhere *: the plugin store has no such plugin',
            'The plan cannot be carried out as is: orphan needs nowhere *: the plugin store has no such plugin',
        ]);
        // Refused without --force: no confirm asked (nothing would be done), the service says why
        expect(await run('admin plugins remove contacts')).toBe('Error: has dependents: store require contacts (force to remove it anyway)');
        expect((await plain('admin plugins remove contacts --dry-run')).split('\n')).toEqual([
            'Plugin | Action | Version | From | Detail',
            'contacts | remove | 1.3.0 |  | ',
            'store | requires it | 1.0.0 |  | >=1.2',
            'The plan cannot be carried out as is: Installed plugins require it: store (>=1.2); --force removes it anyway.',
        ]);
        expect(await run('admin plugins update store')).toBe('Error: breaks dependents: site needs store ^1.0, not 2.0.0 (force to update anyway)');
        const forced = await plain('admin plugins update store --force');
        expect(forced.split('\n').slice(0, 2)).toEqual(['Plugin | Action | Version | From | Detail', 'store | update | 2.0.0 | 1.0.0 | ']);
        expect(forced).toContain('Updated store from 1.0.0 to 2.0.0.');
        // show: the plugin, its dependencies, the restart it waits for
        const shown = (await plain('admin plugins show store')).split('\n');
        expect(shown.slice(0, 9)).toEqual([
            'store 2.0.0',
            'Title: Store',
            'Status: pending',
            'Source: plugin store',
            'Package: @qodalis/server-plugin-store',
            'Description: The store plugin',
            'Settings: none',
            'Requires: contacts >=1.2',
            'Required by: site',
        ]);
        expect(shown.slice(-4)).toEqual([
            'Restart required: Installed or updated: 2.0.0 runs after a restart (admin restart, or the Console).',
            'Dependencies: admin plugins deps store',
            'Restart: admin restart',
            'Remove: admin plugins remove store',
        ]);
        // --force also answers the confirm
        expect(await run('admin plugins remove contacts --force')).toContain('Removed contacts');
    });
});


describe('server marketplace: capabilities a plugin declares', () => {
    it('the plan, the install answer, the installed list and installed.json carry the known capabilities (sorted; an unknown value is dropped)', async () => {
        const net = new FakeServerNet();
        publish(net, 'widgets', [{ version: '1.0.0', capabilities: ['visitor-scripts', 'site-blocks', 'launch-missiles'] }]);
        publish(net, 'plain', [{ version: '1.0.0' }]);
        const h = await startServer({ net });
        const plan = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'widgets' }).set(bearer(h.token))).body;
        expect(plan.plugin).toEqual({ name: 'widgets', version: '1.0.0', capabilities: ['site-blocks', 'visitor-scripts'] });
        const plain = (await request(h.cli.app).get(`${SBASE}/plan`).query({ action: 'install', name: 'plain' }).set(bearer(h.token))).body;
        expect(plain.plugin).toEqual({ name: 'plain', version: '1.0.0' });
        const res = await request(h.cli.app).post(`${SBASE}/installed`).set(bearer(h.token)).send({ name: 'widgets' });
        expect(res.status).toBe(202);
        expect(res.body.capabilities).toEqual(['site-blocks', 'visitor-scripts']);
        const list = (await request(h.cli.app).get(`${SBASE}/installed`).set(bearer(h.token))).body as Array<{ name: string; capabilities?: string[] }>;
        expect(list.find((p) => p.name === 'widgets')?.capabilities).toEqual(['site-blocks', 'visitor-scripts']);
        expect(installedJson(h.dataDir).find((p) => p.name === 'widgets')?.capabilities).toEqual(['site-blocks', 'visitor-scripts']);
    });
});
