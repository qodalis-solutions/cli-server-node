/**
 * The databases plugin on connections: `database(name?)` over any SQL connection (opened on first use, reopened after a change), databases
 * added in code as opaque connections, testers, the upgrade of the old three settings and the plugin without the connections service.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Module from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { CliStoredConfigProvider, InMemoryConfigStore, type CliPluginContext, type CliPluginEntry, type CliPluginLogger } from '@qodalis/cli-server-abstractions';
import { CliDatabases, CliDatabasesBuilder, databasesPluginEntry, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { CliConnections } from '../connections/cli-connections';
import { JsonFileConnectionStore } from '../connections/connection-stores';
import { createCliServer, type CliServerResult } from '../create-cli-server';

const entry = databasesPluginEntry as unknown as {
    openConnectionSync: Function;
    sqlConnectionTester: (dialect: string, dataDir: string) => (resolved: unknown) => Promise<{ ok: boolean; message?: string; serverVersion?: string }>;
    createPlugin: (context: CliPluginContext) => Promise<unknown>;
};

const logger = (): CliPluginLogger => ({ debug() {}, info() {}, warn() {}, error() {} }) as CliPluginLogger;
let dir: string;
const closers: Array<() => void | Promise<void>> = [];
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-databases-conn-'));
});
afterEach(async () => {
    vi.restoreAllMocks();
    for (const c of closers.splice(0)) await c();
    fs.rmSync(dir, { recursive: true, force: true });
});

async function rig() {
    const secrets = new CliSecrets({
        store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
        keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 3).toString('hex') }, dataDir: dir, allowGenerated: false }),
        logger: logger(),
    });
    await secrets.start();
    const connections = new CliConnections({ store: new JsonFileConnectionStore(path.join(dir, 'connections.json')), secrets, logger: logger(), dataDir: dir });
    await connections.start();
    const databases = new CliDatabases();
    databases.useConnections(connections, (resolved) => entry.openConnectionSync(resolved.type, resolved.connectionString, dir));
    closers.push(() => {
        databases.dispose();
        connections.stop();
        secrets.stop();
    });
    return { secrets, connections, databases };
}

const file = (name: string): string => path.join(dir, name);
const rows = async (runner: { connection: { session: Function } }, sql: string) => (await runner.connection.session((s: { query: Function }) => s.query(sql))) as Array<Record<string, unknown>>;

describe('database(name?) on stored connections', () => {
    it('database() with no name returns a runner on the default sql connection', async () => {
        const { connections, databases } = await rig();
        expect(databases.database()).toBeUndefined();
        await connections.create({ name: 'first', type: 'sqlite', settings: { file: file('first.db') } });
        await connections.create({ name: 'second', type: 'sqlite', settings: { file: file('second.db') } });
        const runner = databases.database();
        expect(runner?.name).toBe('first');
        expect(runner?.dialect).toBe('sqlite');
        expect(databases.database('first')).toBe(runner);
    });

    it('two stored sqlite connections give two runners, opened on the first call and then kept', async () => {
        const { connections, databases } = await rig();
        await connections.create({ name: 'a', type: 'sqlite', settings: { file: file('a.db') } });
        await connections.create({ name: 'b', type: 'sqlite', settings: { file: file('b.db') } });
        expect(databases.databases).toHaveLength(0);
        const a = databases.database('a')!;
        const b = databases.database('b')!;
        expect(a).not.toBe(b);
        expect(databases.database('a')).toBe(a);
        await a.connection.session((s) => s.exec('CREATE TABLE only_a (id INTEGER)'));
        expect(await rows(a, "SELECT name FROM sqlite_master WHERE name = 'only_a'")).toHaveLength(1);
        expect(await rows(b, "SELECT name FROM sqlite_master WHERE name = 'only_a'")).toHaveLength(0);
        expect(databases.database('nope')).toBeUndefined();
    });

    it("updating a connection's file reopens the runner on the next call", async () => {
        const { connections, databases } = await rig();
        await connections.create({ name: 'a', type: 'sqlite', settings: { file: file('one.db') } });
        const first = databases.database('a')!;
        await first.connection.session((s) => s.exec('CREATE TABLE in_one (id INTEGER)'));
        const record = connections.get('a')!;
        await connections.update('a', { settings: { file: file('two.db') } }, record.version);
        await new Promise((r) => setTimeout(r, 20));
        const second = databases.database('a')!;
        expect(second).not.toBe(first);
        expect(await rows(second, "SELECT name FROM sqlite_master WHERE name = 'in_one'")).toHaveLength(0);
        expect(fs.existsSync(file('two.db'))).toBe(true);
    });

    it('a deleted connection is no longer there', async () => {
        const { connections, databases } = await rig();
        await connections.create({ name: 'a', type: 'sqlite', settings: { file: file('a.db') } });
        expect(databases.database('a')).toBeDefined();
        await connections.delete('a');
        await new Promise((r) => setTimeout(r, 20));
        expect(databases.database('a')).toBeUndefined();
        expect(databases.databases).toHaveLength(0);
    });

    it('the connections are listed by name without opening any, and the overview does not open them either', async () => {
        const { connections, databases } = await rig();
        await connections.create({ name: 'a', type: 'sqlite', settings: { file: file('a.db') } });
        await connections.create({ name: 'b', type: 'sqlite', settings: { file: file('b.db') } });
        expect(databases.sqlConnections()).toEqual([
            { name: 'a', dialect: 'sqlite', opaque: false, opened: false, isDefault: true },
            { name: 'b', dialect: 'sqlite', opaque: false, opened: false, isDefault: false },
        ]);
        const overview = await databases.overview();
        expect(overview.map((o) => [o.name, o.opened])).toEqual([
            ['a', false],
            ['b', false],
        ]);
        expect(databases.databases).toHaveLength(0);
        databases.database('b');
        expect(databases.sqlConnections().find((c) => c.name === 'b')?.opened).toBe(true);
        expect((await databases.overview()).find((o) => o.name === 'b')?.opened).toBeUndefined();
    });
});

describe('databases added in code', () => {
    it('are listed as opaque connections and database(name) returns the same runner', async () => {
        const { connections, databases } = await rig();
        const db = new Database(':memory:');
        closers.push(() => db.close());
        const built = new CliDatabasesBuilder().addDatabase('app', { connection: sqliteConnection(db) }).build();
        const registered = built.databases.database('app')!;
        built.databases.useConnections(connections, () => {
            throw new Error('not opened');
        });
        expect(connections.get('app')).toMatchObject({ name: 'app', type: 'sqlite', kind: 'sql', origin: 'code', opaque: true, settings: {}, secrets: {} });
        expect(built.databases.database('app')).toBe(registered);
        // a runner added later is announced too
        const later = new Database(':memory:');
        closers.push(() => later.close());
        built.databases.add(new (registered.constructor as new (n: string, o: unknown) => typeof registered)('later', { connection: sqliteConnection(later) }));
        expect(connections.get('later')).toMatchObject({ opaque: true });
        expect(built.databases.sqlConnections().map((c) => c.name)).toEqual(['app', 'later']);
        expect(databases.sqlConnections().map((c) => c.name)).toEqual(['app', 'later']);
    });
});

describe('testers', () => {
    it('report ok and a version for sqlite', async () => {
        const result = await entry.sqlConnectionTester('sqlite', dir)({ name: 't', type: 'sqlite', kind: 'sql', settings: { file: file('t.db') }, connectionString: file('t.db') });
        expect(result.ok).toBe(true);
        expect(result.serverVersion).toMatch(/^\d+\.\d+/);
    });

    it('report a scrubbed failure for an unreachable postgres', async () => {
        const url = 'postgres://app:hunter2-secret@127.0.0.1:1/app';
        const result = await entry.sqlConnectionTester('postgres', dir)({ name: 't', type: 'postgres', kind: 'sql', settings: { password: 'hunter2-secret' }, connectionString: url });
        expect(result.ok).toBe(false);
        expect(result.message).toBeTruthy();
        expect(result.message).not.toContain('hunter2-secret');
    });

    it('say that the driver package is not installed', async () => {
        const original = (Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string })._resolveFilename;
        vi.spyOn(Module as unknown as { _resolveFilename: typeof original }, '_resolveFilename').mockImplementation(function (this: unknown, request: string, ...rest: unknown[]) {
            if (request === 'mysql2/promise') throw new Error(`Cannot find module '${request}'`);
            return original.call(this, request, ...rest);
        });
        const result = await entry.sqlConnectionTester('mysql', dir)({ name: 't', type: 'mysql', kind: 'sql', settings: {}, connectionString: 'mysql://u:p@127.0.0.1:1/d' });
        expect(result).toEqual({ ok: false, message: 'the mysql2 package is not installed' });
    });

    it('are registered for the four dialects when the plugin loads', async () => {
        const { cli } = await server({});
        for (const type of ['postgres', 'mysql', 'mssql', 'sqlite']) {
            const created = await cli.builder.connections!.create({ name: `t-${type}`, type, settings: type === 'sqlite' ? { file: file('x.db') } : { host: '127.0.0.1', port: 1, database: 'd' } });
            const test = await cli.builder.connections!.test(created.name);
            expect(test.level).toBeUndefined();
        }
    });
});

const servers: CliServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        void s.builder.secrets?.stop();
        s.builder.connections?.stop();
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
});

async function server(options: Record<string, unknown>, stored?: Record<string, unknown>) {
    if (stored) fs.writeFileSync(path.join(dir, 'plugin-settings.json'), JSON.stringify({ databases: { settings: { values: stored, version: 1 } } }));
    const cli = createCliServer({ dataDir: dir, configure: (b) => void b.addPlugin(databasesPluginEntry as unknown as CliPluginEntry, options) });
    servers.push(cli);
    await cli.serverPlugins.ready();
    const databases = cli.builder.pluginServices.get<CliDatabases>('databases')!;
    closers.push(() => databases?.dispose());
    return { cli, databases };
}

describe('the plugin on a server', () => {
    it("an install with the old settings ends with the connection main, the setting 'main' and the same file opened", async () => {
        const pluginData = path.join(dir, 'plugin-data', 'databases');
        fs.mkdirSync(pluginData, { recursive: true });
        const old = new Database(path.join(pluginData, 'app.db'));
        old.exec("CREATE TABLE notes (id INTEGER); INSERT INTO notes VALUES (42)");
        old.close();
        const { cli, databases } = await server({}, { name: 'main', dialect: 'sqlite', connectionString: 'app.db', migrationsFolder: '' });
        const connections = cli.builder.connections!;
        expect(connections.get('main')).toMatchObject({ type: 'sqlite', origin: 'stored', isDefault: true });
        expect(connections.resolve('main')?.connectionString).toBe(path.join(pluginData, 'app.db'));
        expect(connections.upgraded()).toContain('databases');
        const stored = JSON.parse(fs.readFileSync(path.join(dir, 'plugin-settings.json'), 'utf8')).databases.settings.values;
        expect(stored).toEqual({ migrationsFolder: '', connection: 'main' });
        expect(await rows(databases.database('main')!, 'SELECT id FROM notes')).toEqual([{ id: 42 }]);
        expect(await rows(databases.database()!, 'SELECT id FROM notes')).toEqual([{ id: 42 }]);
    });

    it('migrationsFolder and applyOnStartup apply to the chosen connection only', async () => {
        const folder = path.join(dir, 'migrations');
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, '0001_notes.up.sql'), 'CREATE TABLE "Notes" ("Id" INTEGER PRIMARY KEY);');
        fs.writeFileSync(path.join(folder, '0001_notes.down.sql'), 'DROP TABLE "Notes";');
        const now = new Date().toISOString();
        const item = (name: string) => ({ name, type: 'sqlite', kind: 'sql', settings: { file: file(`${name}.db`) }, secrets: {}, version: 1, createdAt: now, updatedAt: now });
        fs.writeFileSync(path.join(dir, 'connections.json'), JSON.stringify({ format: 1, items: [item('a'), item('b')], defaults: { sql: 'a' }, upgraded: [] }));
        const cli = createCliServer({ dataDir: dir, configure: (b) => void b.addPlugin(databasesPluginEntry as unknown as CliPluginEntry, { migrationsFolder: folder, applyOnStartup: true, connection: 'b' }) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const databases = cli.builder.pluginServices.get<CliDatabases>('databases')!;
        closers.push(() => databases.dispose());
        expect(databases.database('b')!.sourceNames).toEqual(['app']);
        expect(databases.database('a')!.sourceNames).toEqual([]);
        expect(await rows(databases.database('b')!, "SELECT name FROM sqlite_master WHERE name = 'Notes'")).toHaveLength(1);
        expect(await rows(databases.database('a')!, "SELECT name FROM sqlite_master WHERE name = 'Notes'")).toHaveLength(0);
    });
});

describe('without the connections service', () => {
    const context = async (stored: Record<string, unknown>, options: Record<string, unknown> = {}) => {
        const services = new Map<string, unknown>();
        const store = new InMemoryConfigStore();
        if (Object.keys(stored).length) await store.write('databases', 'settings', stored as never);
        const seen: { keys: string[]; missing?: string[] } = { keys: [] };
        const ctx = {
            pluginId: 'databases',
            options,
            dataDir: dir,
            logger: logger(),
            services: { set: (k: string, v: unknown) => void services.set(k, v), get: (k: string) => services.get(k) },
            restart: {},
            builder: {},
            settings: async (opts: { sections?: never; settings?: Array<{ key: string }> }) => {
                seen.keys = (opts.settings ?? []).map((s) => s.key);
                const provider = new CliStoredConfigProvider({ id: 'databases', title: 'Databases', sections: [{ id: 'settings', title: 'Settings', settings: opts.settings as never }] });
                await provider.attachStore(store);
                return provider;
            },
            needsConfiguration: (reason: string | string[]) => {
                seen.missing = Array.isArray(reason) ? reason : [reason];
                return undefined;
            },
        } as unknown as CliPluginContext;
        return { ctx, services, seen };
    };

    it('behaves as before: the old three settings and the single database', async () => {
        const { ctx, services, seen } = await context({ name: 'legacy', dialect: 'sqlite', connectionString: file('legacy.db') });
        await entry.createPlugin(ctx);
        expect(seen.keys).toEqual(['name', 'dialect', 'connectionString', 'migrationsFolder', 'applyOnStartup']);
        const databases = services.get('databases') as CliDatabases;
        closers.push(() => databases.dispose());
        expect(databases.database('legacy')?.dialect).toBe('sqlite');
        expect(databases.sqlConnections().map((c) => c.name)).toEqual(['legacy']);
        expect(databases.database()?.name).toBe('legacy');
    });

    it('is needs-configuration without a connection string or configure', async () => {
        const { ctx, seen, services } = await context({});
        await entry.createPlugin(ctx);
        expect(seen.missing).toEqual(['settings.connectionString']);
        expect(services.has('databases')).toBe(false);
    });
});
