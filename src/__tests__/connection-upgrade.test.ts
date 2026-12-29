/**
 * The per-plugin upgrade step: the shared before/after vectors, running twice, a failure that leaves the old settings, the moved secret,
 * a plugin version without declarations, old code options, a provider's source and the hook in `context.settings`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliStoredConfigProvider, InMemoryConfigStore, type CliConfigSectionDefinition, type CliPluginContext, type CliPluginEntry, type CliPluginLogger } from '@qodalis/cli-server-abstractions';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { CliConnections } from '../connections/cli-connections';
import { JsonFileConnectionStore } from '../connections/connection-stores';
import { upgradePluginSettings, type CliLegacySourceRecord, type CliLegacySources } from '../connections/connection-upgrade';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { serverExistedBefore } from '../server-plugins/cli-server-plugins';
import vectors from './fixtures/2026-12-28-connections-and-secrets-vectors.json';

let dir: string;
const closers: Array<() => void> = [];
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-upgrade-'));
});
afterEach(() => {
    for (const c of closers.splice(0)) c();
    fs.rmSync(dir, { recursive: true, force: true });
});

interface Logs {
    warnings: string[];
    infos: string[];
    logger: CliPluginLogger;
}
const logs = (): Logs => {
    const l: Logs = { warnings: [], infos: [], logger: { debug() {}, info: (m: string) => void l.infos.push(m), warn: (m: string) => void l.warnings.push(m), error() {} } as CliPluginLogger };
    return l;
};

async function rig() {
    const secrets = new CliSecrets({
        store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
        keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 7).toString('hex') }, dataDir: dir, allowGenerated: false }),
        logger: logs().logger,
    });
    await secrets.start();
    const connections = new CliConnections({ store: new JsonFileConnectionStore(path.join(dir, 'connections.json')), secrets, logger: logs().logger, dataDir: dir });
    await connections.start();
    closers.push(() => {
        connections.stop();
        secrets.stop();
    });
    return { secrets, connections, store: new InMemoryConfigStore() };
}

type Rig = Awaited<ReturnType<typeof rig>>;

async function providerOf(r: Rig, id: string, sections: CliConfigSectionDefinition[], stored: Record<string, Record<string, unknown>>) {
    for (const [section, values] of Object.entries(stored)) if (Object.keys(values).length) await r.store.write(id, section, values as never);
    const provider = new CliStoredConfigProvider({ id, title: id, sections: JSON.parse(JSON.stringify(sections)) });
    await provider.attachStore(r.store);
    return provider;
}

const subst = (v: unknown): unknown => JSON.parse(JSON.stringify(v).split('<dataDir>').join(JSON.stringify(path.join(dir, 'plugin-data')).slice(1, -1)));

interface Run {
    pluginId: string;
    sections: CliConfigSectionDefinition[];
    stored: Record<string, Record<string, unknown>>;
    codeOptions: Record<string, unknown>;
    /** false: the plugin did not run before (its data folder did not exist): an empty connection setting stays empty (the default). */
    existed?: boolean;
}

describe('vectors: upgrade', () => {
    for (const c of vectors.upgrade.cases as unknown as Array<{
        name: string;
        connectionsBefore?: Array<{ name: string; type: string; settings: Record<string, unknown> }>;
        upgradedBefore?: string[];
        runs: Run[];
        expected: {
            stored: Record<string, Record<string, unknown>>;
            connections: Array<{ name: string; type: string; connectionString: string; settings?: Record<string, unknown>; secretKeys: string[] }>;
            defaults: Record<string, string>;
            upgraded: string[];
            warnings: number;
            externals: Array<{ name: string; type: string; connectionString: string }>;
        };
    }>) {
        it(c.name, async () => {
            const r = await rig();
            for (const b of c.connectionsBefore ?? []) await r.connections.create(b as never);
            for (const id of c.upgradedBefore ?? []) await r.connections.markUpgraded(id);
            const l = logs();
            const dataDir = path.join(dir, 'plugin-data');
            const providers = new Map<string, CliStoredConfigProvider>();
            for (const run of c.runs) {
                const provider = await providerOf(r, run.pluginId, run.sections, run.stored);
                providers.set(run.pluginId, provider);
                await upgradePluginSettings({
                    pluginId: run.pluginId,
                    provider,
                    sections: run.sections,
                    codeOptions: run.codeOptions,
                    connections: r.connections,
                    secrets: r.secrets,
                    dataDir,
                    logger: l.logger,
                    ...(run.existed === false ? { existed: false } : {}),
                });
            }
            // After the step of every plugin of the start: the defaults of the kinds the step made connections for
            await r.connections.settleUpgrade();
            const want = subst(c.expected) as typeof c.expected;
            for (const [id, values] of Object.entries(want.stored)) expect((await r.store.read(id, 'settings')).values, `stored ${id}`).toEqual(values);
            const stored = r.connections.list().items.filter((x) => x.origin === 'stored');
            expect(stored.map((x) => x.name).sort()).toEqual(want.connections.map((x) => x.name).sort());
            for (const w of want.connections) {
                const rec = r.connections.get(w.name)!;
                expect(rec.type).toBe(w.type);
                expect(r.connections.resolve(w.name)?.connectionString).toBe(w.connectionString);
                for (const [k, v] of Object.entries(w.settings ?? {})) expect(r.connections.resolve(w.name)?.settings[k]).toBe(v);
                expect(Object.keys(rec.secrets).filter((k) => rec.secrets[k].isSet).sort()).toEqual([...w.secretKeys].sort());
                for (const k of w.secretKeys) expect(r.secrets.describeSync(`connection:${w.name}:${k}`)?.managed).toBe(true);
            }
            for (const [kind, name] of Object.entries(want.defaults)) expect(r.connections.defaultOf(kind)?.name).toBe(name);
            expect(Object.keys(want.defaults).sort()).toEqual([...new Set(stored.map((x) => x.kind))].filter((k) => r.connections.defaultOf(k)).sort());
            expect(r.connections.upgraded()).toEqual(want.upgraded);
            expect(l.warnings.length).toBe(want.warnings);
            const externals = r.connections.list().items.filter((x) => x.origin === 'code');
            expect(externals.map((x) => x.name).sort()).toEqual(want.externals.map((x) => x.name).sort());
            for (const w of want.externals) expect(r.connections.resolve(w.name)?.connectionString).toBe(w.connectionString);
        });
    }
});

describe('vectors: the server-level era decision', () => {
    for (const [n, c] of (vectors.upgrade as unknown as { eraCases: { cases: Array<{ serverFiles: string[] | null; markerRecorded: boolean; expectedExisted: boolean }> } }).eraCases.cases.entries()) {
        it(`case ${n}: ${JSON.stringify(c.serverFiles)} marker ${c.markerRecorded} -> existed ${c.expectedExisted}`, async () => {
            const root = path.join(dir, 'era');
            if (c.serverFiles) {
                fs.mkdirSync(root, { recursive: true });
                for (const name of c.serverFiles) fs.writeFileSync(path.join(root, name), name.endsWith('.json') ? '{}' : '');
            }
            const store = path.join(dir, 'era-connections.json');
            fs.writeFileSync(store, JSON.stringify({ format: 1, items: [], defaults: {}, upgraded: c.markerRecorded ? ['format:2', 'era:2026-12-29T00:00:00.000Z'] : [] }));
            const connections = new CliConnections({ store: new JsonFileConnectionStore(store), secrets: undefined as never, logger: logs().logger, dataDir: root });
            await connections.start();
            expect(connections.decideEra(serverExistedBefore(root))).toBe(c.expectedExisted);
            connections.stop();
        });
    }
});

const DB: CliConfigSectionDefinition[] = [
    {
        id: 'settings',
        settings: [
            { key: 'connection', type: 'connection', connection: { kind: 'sql', legacy: { from: 'connectionString', typeFrom: 'dialect', nameFrom: 'name', nameDefault: 'main', typeDefault: 'postgres' } } },
            { key: 'migrationsFolder', type: 'string' },
        ],
    },
];

const args = (r: Rig, provider: CliStoredConfigProvider, l: Logs, extra: Record<string, unknown> = {}) => ({
    pluginId: 'databases',
    provider,
    sections: DB,
    codeOptions: {},
    connections: r.connections,
    secrets: r.secrets,
    dataDir: path.join(dir, 'plugin-data'),
    logger: l.logger,
    ...extra,
});

describe('upgrade step', () => {
    it('running twice changes nothing (the second run is the recorded plugin)', async () => {
        const r = await rig();
        const l = logs();
        const provider = await providerOf(r, 'databases', DB, { settings: { name: 'main', dialect: 'postgres', connectionString: 'postgres://h/d' } });
        await upgradePluginSettings(args(r, provider, l));
        const snapshot = JSON.stringify([r.connections.list().items, await r.store.read('databases', 'settings'), r.connections.upgraded()]);
        await upgradePluginSettings(args(r, provider, l));
        expect(JSON.stringify([r.connections.list().items, await r.store.read('databases', 'settings'), r.connections.upgraded()])).toBe(snapshot);
        expect(l.warnings).toEqual([]);
    });

    it('a failure while creating the connection leaves the old settings and does not record the plugin; the plugin can read the old values', async () => {
        const r = await rig();
        const l = logs();
        const provider = await providerOf(r, 'databases', DB, { settings: { name: 'main', dialect: 'postgres', connectionString: 'postgres://u:hunter2hunter2@h/d' } });
        const before = await r.store.read('databases', 'settings');
        const broken = Object.create(r.connections) as CliConnections;
        broken.create = async () => {
            throw new Error('boom');
        };
        await upgradePluginSettings(args(r, provider, l, { connections: broken }));
        expect(await r.store.read('databases', 'settings')).toEqual(before);
        expect(r.connections.upgraded()).toEqual([]);
        expect(r.connections.list().total).toBe(0);
        expect(l.warnings).toHaveLength(1);
        expect(l.warnings[0]).toContain('boom');
        expect(l.warnings[0]).not.toContain('hunter2');
        expect(provider.legacyValue('connectionString')).toBe('postgres://u:hunter2hunter2@h/d');
        expect(provider.legacyValue('dialect')).toBe('postgres');
        // the next start tries again and succeeds
        await upgradePluginSettings(args(r, provider, logs()));
        expect(r.connections.upgraded()).toEqual(['databases']);
        expect(provider.legacyValue('connectionString')).toBeUndefined();
    });

    it('a failure after the connection was created removes it again and keeps the old settings', async () => {
        const r = await rig();
        const l = logs();
        const provider = await providerOf(r, 'databases', DB, { settings: { name: 'main', dialect: 'sqlite', connectionString: 'app.db', migrationsFolder: 'm' } });
        const before = await r.store.read('databases', 'settings');
        let calls = 0;
        const failing = Object.create(provider) as CliStoredConfigProvider;
        failing.update = (async (section: string, changes: Record<string, never>, expected: string | undefined) => {
            // the first write sets the new setting, the second clears the old keys
            if (++calls === 2) throw new Error('disk full');
            return provider.update(section, changes, expected);
        }) as never;
        await upgradePluginSettings(args(r, failing, l));
        expect(await r.store.read('databases', 'settings')).toEqual({ ...before, version: (await r.store.read('databases', 'settings')).version });
        expect((await r.store.read('databases', 'settings')).values).toEqual(before.values);
        expect(r.connections.list().total).toBe(0);
        expect(r.connections.upgraded()).toEqual([]);
        expect(l.warnings.join('\n')).toContain('disk full');
    });

    it('the moved secret is in the vault and the old setting is cleared', async () => {
        const r = await rig();
        const provider = await providerOf(r, 'databases', DB, { settings: { name: 'main', dialect: 'postgres', connectionString: 'postgres://u:literal-secret-1@h/d' } });
        await upgradePluginSettings(args(r, provider, logs()));
        expect(r.secrets.getSync('connection:main:connectionString')).toBe('postgres://u:literal-secret-1@h/d');
        expect(JSON.stringify((await r.store.read('databases', 'settings')).values)).not.toContain('literal-secret-1');
        expect(JSON.stringify(r.connections.get('main'))).not.toContain('literal-secret-1');
    });

    it('a secret kept in the vault under the old key moves to the connection and the old managed secret goes', async () => {
        const r = await rig();
        await r.secrets.set('config:cache-redis:settings:url', 'redis://:pw-secret-2@h:6379/0', { owner: null, managed: true });
        const sections: CliConfigSectionDefinition[] = [{ id: 'settings', settings: [{ key: 'connection', type: 'connection', connection: { kind: 'redis', legacy: { from: 'url', type: 'redis' } } }] }];
        const provider = await providerOf(r, 'cache-redis', sections, { settings: { url: 'secret://config:cache-redis:settings:url' } });
        await upgradePluginSettings({ ...args(r, provider, logs()), pluginId: 'cache-redis', sections });
        expect(r.connections.resolve('cache-redis')?.connectionString).toBe('redis://:pw-secret-2@h:6379/0');
        expect((await r.store.read('cache-redis', 'settings')).values).toEqual({ connection: 'cache-redis' });
        expect(r.secrets.describeSync('config:cache-redis:settings:url')).toBeUndefined();
    });

    it('a plugin version without legacy declarations is not touched', async () => {
        const r = await rig();
        const sections: CliConfigSectionDefinition[] = [{ id: 'settings', settings: [{ key: 'connectionString', type: 'string' }] }];
        const provider = await providerOf(r, 'databases', sections, { settings: { connectionString: 'postgres://h/d' } });
        await upgradePluginSettings({ ...args(r, provider, logs()), sections });
        expect(r.connections.upgraded()).toEqual([]);
        expect(r.connections.list().total).toBe(0);
        expect((await r.store.read('databases', 'settings')).values).toEqual({ connectionString: 'postgres://h/d' });
    });

    it('code options under old keys become a code connection and warn once, naming the option; the plugin is pointed at it for this run', async () => {
        const r = await rig();
        const l = logs();
        const provider = await providerOf(r, 'databases', DB, {});
        await upgradePluginSettings(args(r, provider, l, { codeOptions: { connectionString: 'postgres://code/db', dialect: 'postgres' } }));
        expect(l.warnings).toHaveLength(1);
        expect(l.warnings[0]).toContain('connectionString');
        expect(l.warnings[0]).toMatch(/declare a connection/);
        expect(r.connections.get('main')).toMatchObject({ origin: 'code', type: 'postgres' });
        expect(provider.value('settings', 'connection')).toBe('main');
        expect(await r.store.read('databases', 'settings')).toEqual({ values: {}, version: 0 });
        expect(r.connections.upgraded()).toEqual([]);
    });

    it('a provider plugin converts its source through the injected service, and waits for it when there is none', async () => {
        const sections: CliConfigSectionDefinition[] = [
            { id: 'settings', settings: [{ key: 'connection', type: 'connection', connection: { types: ['mongodb'], legacy: { from: 'connectionString', type: 'mongodb', nameFrom: 'name', extra: { database: 'database' } } } }] },
        ];
        const legacySource = { nameFrom: 'name', descriptionFrom: 'description', options: { readOnly: 'readOnly', maxRows: 'maxRows' } };
        const stored = { settings: { name: 'docs', description: 'The docs', connectionString: 'mongodb://h:27017', database: 'app', readOnly: true, maxRows: 500 } };

        const waiting = await rig();
        const p1 = await providerOf(waiting, 'data-explorer-mongodb', sections, stored);
        await upgradePluginSettings({ ...args(waiting, p1, logs()), pluginId: 'data-explorer-mongodb', sections, legacySource });
        expect(waiting.connections.upgraded()).toEqual([]);
        expect(waiting.connections.list().total).toBe(0);
        expect((await waiting.store.read('data-explorer-mongodb', 'settings')).values).toEqual(stored.settings);

        const r = await rig();
        const created: CliLegacySourceRecord[] = [];
        const sources: CliLegacySources = {
            createStored: async (record) => {
                created.push(record);
            },
        };
        const p2 = await providerOf(r, 'data-explorer-mongodb', sections, stored);
        await upgradePluginSettings({ ...args(r, p2, logs()), pluginId: 'data-explorer-mongodb', sections, legacySource, sources });
        expect(created).toEqual([{ name: 'docs', connection: 'docs', description: 'The docs', settings: { readOnly: true, maxRows: 500 } }]);
        expect(r.connections.get('docs')).toMatchObject({ type: 'mongodb', settings: { database: 'app' } });
        expect((await r.store.read('data-explorer-mongodb', 'settings')).values).toEqual({ connection: 'docs' });
        expect(r.connections.upgraded()).toEqual(['data-explorer-mongodb']);
    });

    it('a source that cannot be created undoes the connection and keeps the old settings', async () => {
        const sections: CliConfigSectionDefinition[] = [{ id: 'settings', settings: [{ key: 'connection', type: 'connection', connection: { types: ['mongodb'], legacy: { from: 'connectionString', type: 'mongodb', nameFrom: 'name' } } }] }];
        const legacySource = { nameFrom: 'name', options: { readOnly: 'readOnly' } };
        const r = await rig();
        const l = logs();
        const stored = { settings: { name: 'docs', connectionString: 'mongodb://h:27017', readOnly: true } };
        const provider = await providerOf(r, 'data-explorer-mongodb', sections, stored);
        await upgradePluginSettings({
            ...args(r, provider, l),
            pluginId: 'data-explorer-mongodb',
            sections,
            legacySource,
            sources: {
                createStored: async () => {
                    throw new Error('sources are down');
                },
            },
        });
        expect(r.connections.list().total).toBe(0);
        expect((await r.store.read('data-explorer-mongodb', 'settings')).values).toEqual(stored.settings);
        expect(r.connections.upgraded()).toEqual([]);
    });
});

describe('the hook in context.settings', () => {
    const servers: CliServerResult[] = [];
    afterEach(() => {
        for (const s of servers.splice(0)) {
            s.builder.secrets?.stop();
            s.builder.connections?.stop();
        }
    });

    const entry = (seen: { provider?: CliStoredConfigProvider; runs: number }): CliPluginEntry =>
        ({
            plugin: { id: 'upgrade-probe', package: '@acme/upgrade-probe' },
            createPlugin: async (context: CliPluginContext) => {
                seen.runs++;
                seen.provider = await context.settings({ id: 'upgrade-probe', title: 'Probe', sections: DB });
                return undefined;
            },
        }) as CliPluginEntry;

    const seedAndStart = async (stored: Record<string, unknown>, options: Record<string, unknown> = {}) => {
        fs.writeFileSync(path.join(dir, 'plugin-settings.json'), JSON.stringify({ 'upgrade-probe': { settings: { values: stored, version: 1 } } }));
        const seen: { provider?: CliStoredConfigProvider; runs: number } = { runs: 0 };
        const cli = createCliServer({ dataDir: dir, configure: (b) => void b.addPlugin(entry(seen), options) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        return { cli, seen };
    };

    it('converts the plugin once when it loads and a second start changes nothing', async () => {
        const { cli, seen } = await seedAndStart({ name: 'main', dialect: 'sqlite', connectionString: 'app.db' });
        const connections = cli.builder.connections!;
        expect(connections.get('main')).toMatchObject({ type: 'sqlite' });
        expect(connections.upgraded()).toEqual(['upgrade-probe']);
        expect(seen.provider!.value('settings', 'connection')).toBe('main');
        expect(seen.provider!.legacyValue('connectionString')).toBeUndefined();
        const file = JSON.parse(fs.readFileSync(path.join(dir, 'plugin-settings.json'), 'utf8'));
        expect(file['upgrade-probe'].settings.values).toEqual({ connection: 'main' });
        servers.pop()!.builder.connections?.stop();

        const again = createCliServer({ dataDir: dir, configure: (b) => void b.addPlugin(entry({ runs: 0 }), {}) });
        servers.push(again);
        await again.serverPlugins.ready();
        expect(again.builder.connections!.list().total).toBe(1);
        expect(again.builder.connections!.upgraded()).toEqual(['upgrade-probe']);
    });

    it('old code options become a code connection the plugin is pointed at', async () => {
        const { cli, seen } = await seedAndStart({}, { connectionString: 'postgres://code/db', dialect: 'postgres' });
        expect(cli.builder.connections!.get('main')).toMatchObject({ origin: 'code' });
        expect(seen.provider!.value('settings', 'connection')).toBe('main');
        expect(cli.builder.connections!.upgraded()).toEqual([]);
    });
});
