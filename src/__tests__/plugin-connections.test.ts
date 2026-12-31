/**
 * The consumers of connections (Task A9): the SQL consumers (`database` is a `connection` setting of kind sql), cache-redis and
 * events-rabbitmq (a new `connection` setting, then the environment variable, then the default), users-postgres, their upgrade from the
 * old settings, and each plugin without the connections service.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { InMemoryConfigStore, QdStoredConfigProvider, type QdPluginContext, type QdPluginEntry, type QdPluginLogger } from '@qodalis/server-abstractions';

const redisCalls = vi.hoisted(() => ({ urls: [] as string[], fail: false, version: '7.2.4' }));
vi.mock('ioredis', () => ({
    default: class FakeRedis {
        constructor(url: string) {
            redisCalls.urls.push(url);
        }
        on(): this {
            return this;
        }
        async connect(): Promise<void> {
            if (redisCalls.fail) throw new Error('connect ECONNREFUSED redis://:s3cr3t-pass@127.0.0.1:1');
        }
        async ping(): Promise<string> {
            if (redisCalls.fail) throw new Error('connect ECONNREFUSED redis://:s3cr3t-pass@127.0.0.1:1');
            return 'PONG';
        }
        async info(): Promise<string> {
            return `# Server\r\nredis_version:${redisCalls.version}\r\n`;
        }
        async quit(): Promise<void> {}
        disconnect(): void {}
    },
}));

const pgCalls = vi.hoisted(() => ({ connections: [] as unknown[] }));
vi.mock('../../plugins/users-postgres/postgres-users-stores', () => ({
    createPostgresUsersStores: (connection: unknown) => {
        pgCalls.connections.push(connection);
        return { init: async () => undefined, close: async () => undefined, identityStore: {} };
    },
}));

import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import * as databasesEntry from '../../plugins/databases/plugin';
import * as usersEntry from '../../plugins/users/plugin';
import * as jobsEntry from '../../plugins/jobs/plugin';
import * as contentEntry from '../../plugins/content/plugin';
import * as siteEntry from '../../plugins/site/plugin';
import * as messagingEntry from '../../plugins/messaging/plugin';
import * as flowsEntry from '../../plugins/flows/plugin';
import * as reportsEntry from '../../plugins/reports/plugin';
import * as tasksEntry from '../../plugins/tasks/plugin';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import * as eventsDatabaseEntry from '../../plugins/events-database/plugin';
import * as eventsRabbitmqEntry from '../../plugins/events-rabbitmq/plugin';
import * as cacheRedisEntry from '../../plugins/cache-redis/plugin';
import * as usersPostgresEntry from '../../plugins/users-postgres/plugin';
import type { QdDatabases } from '../../plugins/databases/index';
import { createQdServer, type QdServerResult } from '../create-qd-server';

const logger = (): QdPluginLogger => ({ debug() {}, info() {}, warn() {}, error() {} }) as QdPluginLogger;
let dir: string;
const servers: QdServerResult[] = [];
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-plugin-conn-'));
    redisCalls.urls.length = 0;
    redisCalls.fail = false;
    delete process.env.QD_CACHE_REDIS_URL;
    delete process.env.QD_RABBITMQ_URL;
});
afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.QD_CACHE_REDIS_URL;
    delete process.env.QD_RABBITMQ_URL;
    for (const s of servers.splice(0)) {
        await s.restart?.shutdown?.().catch(() => undefined);
        void s.builder.secrets?.stop();
        s.builder.connections?.stop();
        s.copies.stop();
        await s.eventBus.stop().catch(() => undefined);
        await s.cache.stop().catch(() => undefined);
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    fs.rmSync(dir, { recursive: true, force: true });
});

const file = (name: string): string => path.join(dir, name);
const now = new Date().toISOString();
const sqlite = (name: string) => ({ name, type: 'sqlite', kind: 'sql', settings: { file: file(`${name}.db`) }, secrets: {}, version: 1, createdAt: now, updatedAt: now });
const plain = (name: string, type: string, settings: Record<string, unknown>) => ({ name, type, kind: type === 'postgres' ? 'sql' : type, settings, secrets: {}, version: 1, createdAt: now, updatedAt: now });

interface Seed {
    /** Stored connections and the default of each kind. */
    connections?: { items: unknown[]; defaults?: Record<string, string>; upgraded?: string[] };
    /** Stored settings by settings provider id. */
    settings?: Record<string, Record<string, unknown>>;
    /** The server existed before connections (no era marker yet): an empty setting of every plugin becomes an explicit value. Without it the era marker is recorded: the plugins are new. */
    existing?: string[];
}

function seed(s: Seed): void {
    if (s.connections) fs.writeFileSync(file('connections.json'), JSON.stringify({ format: 1, items: s.connections.items, defaults: s.connections.defaults ?? {}, upgraded: s.connections.upgraded ?? (s.existing?.length ? [] : ['format:2', 'era:2026-12-29T00:00:00.000Z']) }));
    if (s.settings) {
        const all: Record<string, unknown> = {};
        for (const [id, values] of Object.entries(s.settings)) all[id] = { settings: { values, version: 1 } };
        fs.writeFileSync(file('plugin-settings.json'), JSON.stringify(all));
    }
    for (const id of s.existing ?? []) fs.mkdirSync(file(`plugin-data/${id}`), { recursive: true });
}

const storedSettings = (id: string): Record<string, unknown> => JSON.parse(fs.readFileSync(file('plugin-settings.json'), 'utf8'))[id]?.settings?.values ?? {};

async function boot(configure: (b: { addPlugin(entry: unknown, options?: Record<string, unknown>): unknown }) => void, extra: Record<string, unknown> = {}): Promise<QdServerResult> {
    const cli = createQdServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => configure(b as never), ...extra });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

const opened = (cli: QdServerResult): string[] =>
    cli.builder.pluginServices
        .get<QdDatabases>('databases')!
        .sqlConnections()
        .filter((c) => c.opened)
        .map((c) => c.name);
const status = (cli: QdServerResult, name: string): string | undefined => cli.serverPlugins.states().find((s) => s.name === name)?.status;

interface SqlPlugin {
    /** Plugin id, its settings provider id. */
    id: string;
    provider: string;
    key: string;
    entry: unknown;
    optional: boolean;
    /** What an empty setting meant. */
    emptyMeans: 'none' | 'main';
    /** The plugins that come first. */
    before: unknown[];
    options?: Record<string, unknown>;
    /** A stored value of another key, so an install counts as "settings stored". */
    probe?: (cli: QdServerResult) => Promise<string[]>;
}

const SQL: SqlPlugin[] = [
    { id: 'content', provider: 'content', key: 'database', entry: contentEntry, optional: true, emptyMeans: 'none', before: [databasesEntry, jobsEntry] },
    { id: 'site', provider: 'site', key: 'database', entry: siteEntry, optional: true, emptyMeans: 'none', before: [databasesEntry, jobsEntry] },
    { id: 'messaging', provider: 'messaging', key: 'database', entry: messagingEntry, optional: true, emptyMeans: 'none', before: [databasesEntry, jobsEntry] },
    { id: 'jobs', provider: 'jobs-definitions', key: 'database', entry: jobsEntry, optional: true, emptyMeans: 'none', before: [databasesEntry] },
    { id: 'flows', provider: 'flows', key: 'database', entry: flowsEntry, optional: true, emptyMeans: 'none', before: [databasesEntry, jobsEntry] },
    { id: 'reports', provider: 'reports', key: 'database', entry: reportsEntry, optional: true, emptyMeans: 'none', before: [databasesEntry, jobsEntry] },
    { id: 'tasks', provider: 'tasks', key: 'database', entry: tasksEntry, optional: true, emptyMeans: 'none', before: [usersEntry, databasesEntry, jobsEntry], options: {} },
    { id: 'events-database', provider: 'events-database', key: 'database', entry: eventsDatabaseEntry, optional: false, emptyMeans: 'main', before: [databasesEntry] },
];

function sqlServer(p: SqlPlugin, seeded: Seed, options: Record<string, unknown> = {}): Promise<QdServerResult> {
    // The jobs plugin next to it would take the default connection too: it is kept out of the probe
    const others = p.before.includes(jobsEntry) && p.id !== 'jobs' ? { 'jobs-definitions': { database: 'none' } } : {};
    seed({ ...seeded, settings: { ...others, ...seeded.settings } });
    return boot((b) => {
        // the site plugin keeps its media on Files and requires the filesystem plugin: every server here has a file storage (in memory)
        (b as unknown as { setFileStorageProvider(p: unknown): void }).setFileStorageProvider(new InMemoryFileStorageProvider());
        for (const e of p.before) b.addPlugin(e, e === usersEntry ? { defaultAdminPassword: 'rootpass1', ipRateLimit: 10_000 } : {});
        b.addPlugin(p.entry, { ...(p.options ?? {}), ...options });
    });
}

describe.each(SQL)('$id picks a SQL connection', (p) => {
    const two = () => ({ items: [sqlite('a'), sqlite('b')], defaults: { sql: 'a' } });

    it('a fresh install with a default SQL connection uses it', async () => {
        const cli = await sqlServer(p, { connections: two() });
        expect(status(cli, p.id)).toBe('loaded');
        expect(opened(cli)).toEqual(['a']);
    });

    it('a name picks that connection', async () => {
        const cli = await sqlServer(p, { connections: two(), settings: { [p.provider]: { [p.key]: 'b' } } });
        expect(opened(cli)).toEqual(['b']);
    });

    if (p.optional) {
        it("'none' keeps the storage the plugin has without a database", async () => {
            const cli = await sqlServer(p, { connections: two(), settings: { [p.provider]: { [p.key]: 'none' } } });
            expect(status(cli, p.id)).toBe('loaded');
            expect(opened(cli)).toEqual([]);
        });

        it('an install upgraded from an empty setting stays without a database (the value becomes none)', async () => {
            const cli = await sqlServer(p, { connections: two(), existing: [p.id], settings: { [p.provider]: { [p.key]: '' } } });
            expect(opened(cli)).toEqual([]);
            expect(storedSettings(p.provider)[p.key]).toBe('none');
            expect(cli.builder.connections!.upgraded()).toContain(p.id);
        });
    } else {
        it('upgraded from an empty setting it uses the connection main (its old default name)', async () => {
            const withMain = { items: [sqlite('other'), sqlite('main')], defaults: { sql: 'other' } };
            const cli = await sqlServer(p, { connections: withMain, existing: [p.id], settings: { [p.provider]: { [p.key]: '' } } });
            expect(opened(cli)).toEqual(['main']);
            expect(storedSettings(p.provider)[p.key]).toBe('main');
        });
    }

    it('the setting is a connection of kind sql, no longer a string', () => {
        const entry = p.entry as { settings: Array<{ key: string; type: string; connection?: { kind?: string; optional?: boolean; legacy?: { emptyMeans?: string } } }> };
        const setting = entry.settings.find((s) => s.key === p.key)!;
        expect(setting.type).toBe('connection');
        expect(setting.connection).toMatchObject({ kind: 'sql', ...(p.optional ? { optional: true } : {}), legacy: { emptyMeans: p.emptyMeans } });
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'plugins', p.id, 'package.json'), 'utf8')).qodalis.config.entries.find((e: { key: string }) => e.key === p.key);
        expect(manifest).toMatchObject({ type: 'connection', connection: { kind: 'sql' } });
    });
});

describe('data-explorer saved queries pick a SQL connection', () => {
    const two = () => ({ items: [sqlite('a'), sqlite('b')], defaults: { sql: 'a' } });
    const run = async (settings?: Record<string, unknown>, options: Record<string, unknown> = {}, existing: string[] = []) => {
        seed({ connections: two(), existing, ...(settings ? { settings: { 'data-explorer': settings } } : {}) });
        const cli = await boot((b) => {
            b.addPlugin(databasesEntry);
            b.addPlugin(dataExplorerEntry, options);
        });
        const store = cli.builder.pluginServices.get<{ kind: string; list?: Function }>('data-explorer.saved-queries');
        return { cli, store };
    };

    it('a fresh install keeps them in the default database', async () => {
        const { cli, store } = await run();
        expect(store?.kind).toBe('database');
        await (store as unknown as { list(): Promise<unknown> }).list().catch(() => undefined);
        expect(opened(cli)).toEqual(['a']);
    });

    it('a name picks that connection', async () => {
        const { cli, store } = await run({ database: 'b' });
        await (store as unknown as { list(): Promise<unknown> }).list().catch(() => undefined);
        expect(opened(cli)).toEqual(['b']);
    });

    it("'none' keeps them in a file", async () => {
        const { cli, store } = await run({ database: 'none' });
        expect(store?.kind).not.toBe('database');
        expect(opened(cli)).toEqual([]);
    });

    it('upgraded from an empty setting stays in the file (the value becomes none)', async () => {
        const { store } = await run({ database: '' }, {}, ['data-explorer']);
        expect(store?.kind).not.toBe('database');
        expect(storedSettings('data-explorer').database).toBe('none');
    });

    it('is a connection of kind sql, optional, in the manifest too', () => {
        const setting = dataExplorerEntry.settings.find((s) => s.key === 'database')!;
        expect(setting).toMatchObject({ type: 'connection', connection: { kind: 'sql', optional: true, legacy: { emptyMeans: 'none' } } });
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'plugins', 'data-explorer', 'package.json'), 'utf8')).qodalis.config.entries.find((e: { key: string }) => e.key === 'database');
        expect(manifest).toMatchObject({ type: 'connection' });
    });
});

describe('events-rabbitmq', () => {
    const SECRET = 'a-secret-that-is-at-least-32-characters-long';
    const urls: string[] = [];
    const driver = {
        async connect(url: string) {
            urls.push(url);
            throw new Error('not a broker');
        },
    };
    beforeEach(() => {
        urls.length = 0;
    });
    const rabbit = (host: string) => plain('mq', 'rabbitmq', { host });
    const start = async (s: Seed, options: Record<string, unknown> = {}) => {
        seed(s);
        const cli = await boot(
            (b) => {
                b.addPlugin(databasesEntry);
                b.addPlugin(eventsRabbitmqEntry, { secret: SECRET, driver, reconnectMinMs: 3_600_000, ...options });
            },
            { events: { transport: 'rabbitmq' } },
        );
        await cli.startEvents().catch(() => undefined);
        return cli;
    };

    it('uses the connection the setting names, before the environment variable and the default', async () => {
        process.env.QD_RABBITMQ_URL = 'amqp://env-host:5672';
        await start({
            connections: { items: [rabbit('default-host'), { ...rabbit('chosen-host'), name: 'chosen' }], defaults: { rabbitmq: 'mq' } },
            settings: { 'events-rabbitmq': { connection: 'chosen' } },
        });
        expect(urls[0]).toContain('chosen-host');
    });

    it('with no name the environment variable wins over the default connection', async () => {
        process.env.QD_RABBITMQ_URL = 'amqp://env-host:5672';
        await start({ connections: { items: [rabbit('default-host')], defaults: { rabbitmq: 'mq' } } });
        expect(urls[0]).toContain('env-host');
    });

    it('with no name and no variable the default connection is used', async () => {
        await start({ connections: { items: [rabbit('default-host')], defaults: { rabbitmq: 'mq' } } });
        expect(urls[0]).toContain('default-host');
    });

    it('the old url is moved into the connection events-rabbitmq and the plugin connects to the same broker', async () => {
        const cli = await start({ connections: { items: [] }, settings: { 'events-rabbitmq': { url: 'amqp://old-user:old-pass@old-host:5672', exchange: 'x' } } });
        expect(cli.builder.connections!.get('events-rabbitmq')).toMatchObject({ type: 'rabbitmq', kind: 'rabbitmq' });
        expect(storedSettings('events-rabbitmq')).toMatchObject({ connection: 'events-rabbitmq' });
        expect(storedSettings('events-rabbitmq')).not.toHaveProperty('url');
        expect(urls[0]).toContain('old-host');
        expect(urls[0]).toContain('old-user');
    });

    it('without a connection, a variable or a default it is needs-configuration', async () => {
        const cli = await start({ connections: { items: [] } });
        expect(status(cli, 'events-rabbitmq')).toBe('needs-configuration');
        expect(urls).toEqual([]);
    });

    it('the delayed-events database is a sql connection setting (none: refused, a name: that database)', async () => {
        const setting = eventsRabbitmqEntry.settings.find((s) => s.key === 'scheduleDatabase')!;
        expect(setting).toMatchObject({ type: 'connection', connection: { kind: 'sql', optional: true, legacy: { emptyMeans: 'none' } } });
        const cli = await start({
            connections: { items: [rabbit('h'), sqlite('a'), sqlite('b')], defaults: { rabbitmq: 'mq', sql: 'a' } },
            settings: { 'events-rabbitmq': { scheduleDatabase: 'b' } },
        });
        expect(opened(cli)).toEqual(['b']);
    });

    it('a fresh install with a default SQL connection keeps delayed events there', async () => {
        const fresh = await start({ connections: { items: [rabbit('h'), sqlite('a')], defaults: { rabbitmq: 'mq', sql: 'a' } } });
        expect(opened(fresh)).toEqual(['a']);
    });

    it('the tester connects and closes, scrubs the password and names a missing driver', async () => {
        const testers = new Map<string, Function>();
        const ctx = { pluginId: 'events-rabbitmq', options: {}, dataDir: dir, logger: logger(), services: { get: () => undefined, set() {} }, restart: {}, connections: { forSetting: () => undefined }, builder: { addConnectionTester: (t: string, f: Function) => void testers.set(t, f) }, settings: async () => new QdStoredConfigProvider({ id: 'events-rabbitmq', title: 't', sections: [{ id: 'settings', title: 's', settings: eventsRabbitmqEntry.settings }] }), needsConfiguration: () => undefined } as unknown as QdPluginContext;
        await eventsRabbitmqEntry.createPlugin(ctx);
        const tester = testers.get('rabbitmq')!;
        expect(tester).toBeTypeOf('function');
        const ok = await eventsRabbitmqEntry.rabbitmqConnectionTester({ connect: async () => ({ close: async () => undefined }) as never })({ name: 'm', type: 'rabbitmq', kind: 'rabbitmq', settings: {}, connectionString: 'amqp://u:p@h' });
        expect(ok.ok).toBe(true);
        const failed = await eventsRabbitmqEntry.rabbitmqConnectionTester({
            connect: async () => {
                throw new Error('connect ECONNREFUSED amqp://u:hunter2pw@h:5672');
            },
        })({ name: 'm', type: 'rabbitmq', kind: 'rabbitmq', settings: { password: 'hunter2pw' }, connectionString: 'amqp://u:hunter2pw@h:5672' });
        expect(failed.ok).toBe(false);
        expect(failed.message).not.toContain('hunter2pw');
        const missing = await eventsRabbitmqEntry.rabbitmqConnectionTester(undefined, () => {
            throw Object.assign(new Error("Cannot find module 'amqplib'"), { code: 'MODULE_NOT_FOUND' });
        })({ name: 'm', type: 'rabbitmq', kind: 'rabbitmq', settings: {}, connectionString: 'amqp://h' });
        expect(missing).toEqual({ ok: false, message: 'the amqplib package is not installed' });
    });
});

describe('cache-redis', () => {
    const redis = (name: string, host: string) => plain(name, 'redis', { host });
    const start = async (s: Seed, options: Record<string, unknown> = {}) => {
        seed(s);
        return boot((b) => void b.addPlugin(cacheRedisEntry, options));
    };

    it('a connection the setting names wins over QD_CACHE_REDIS_URL, the variable wins over the default', async () => {
        process.env.QD_CACHE_REDIS_URL = 'redis://env-host:6379';
        await start({ connections: { items: [redis('r1', 'default-host'), redis('r2', 'chosen-host')], defaults: { redis: 'r1' } }, settings: { 'cache-redis': { connection: 'r2' } } });
        expect(redisCalls.urls[0]).toContain('chosen-host');
        redisCalls.urls.length = 0;
        await start({ connections: { items: [redis('r1', 'default-host')], defaults: { redis: 'r1' } } });
        expect(redisCalls.urls[0]).toContain('env-host');
    });

    it('without a name or a variable the default redis connection is used', async () => {
        await start({ connections: { items: [redis('r1', 'default-host')], defaults: { redis: 'r1' } } });
        expect(redisCalls.urls[0]).toContain('default-host');
    });

    it('the old url is moved into a connection named cache-redis and the plugin connects to the same server', async () => {
        const cli = await start({ connections: { items: [] }, settings: { 'cache-redis': { url: 'redis://:oldpass@old-host:6379/2', keyPrefix: 'p:' } } });
        expect(cli.builder.connections!.get('cache-redis')).toMatchObject({ type: 'redis', kind: 'redis', isDefault: true });
        expect(storedSettings('cache-redis')).toMatchObject({ connection: 'cache-redis', keyPrefix: 'p:' });
        expect(storedSettings('cache-redis')).not.toHaveProperty('url');
        expect(redisCalls.urls[0]).toContain('old-host:6379');
        expect(redisCalls.urls[0]).toContain('oldpass');
        expect(status(cli, 'cache-redis')).toBe('loaded');
    });

    it('with nothing it is needs-configuration', async () => {
        const cli = await start({ connections: { items: [] } });
        expect(status(cli, 'cache-redis')).toBe('needs-configuration');
        expect(redisCalls.urls).toEqual([]);
    });

    it('the tester sends PING, gives the server version, scrubs the password and names a missing driver', async () => {
        const tester = cacheRedisEntry.redisConnectionTester();
        const ok = await tester({ name: 'r', type: 'redis', kind: 'redis', settings: {}, connectionString: 'redis://h:6379' });
        expect(ok).toMatchObject({ ok: true, serverVersion: '7.2.4' });
        redisCalls.fail = true;
        const failed = await tester({ name: 'r', type: 'redis', kind: 'redis', settings: { password: 's3cr3t-pass' }, connectionString: 'redis://:s3cr3t-pass@127.0.0.1:1' });
        expect(failed.ok).toBe(false);
        expect(failed.message).toBeTruthy();
        expect(failed.message).not.toContain('s3cr3t-pass');
        const missing = await cacheRedisEntry.redisConnectionTester(() => {
            throw Object.assign(new Error("Cannot find module 'ioredis'"), { code: 'MODULE_NOT_FOUND' });
        })({ name: 'r', type: 'redis', kind: 'redis', settings: {}, connectionString: 'redis://h' });
        expect(missing).toEqual({ ok: false, message: 'the ioredis package is not installed' });
    });

    it('a live client in code wins and the tester is registered on a server', async () => {
        const cli = await start({ connections: { items: [] } }, { client: {} });
        expect(redisCalls.urls).toEqual([]);
        expect(status(cli, 'cache-redis')).toBe('loaded');
        const created = await cli.builder.connections!.create({ name: 't', type: 'redis', settings: { host: '127.0.0.1' } });
        expect((await cli.builder.connections!.test(created.name)).level).toBeUndefined();
    });
});

describe('the Plugin store manifest', () => {
    it.each([
        ['cache-redis', 'connection', { kind: 'redis' }],
        ['events-rabbitmq', 'connection', { kind: 'rabbitmq' }],
        ['events-rabbitmq', 'scheduleDatabase', { kind: 'sql' }],
    ])('%s: %s carries type connection', (plugin, key, connection) => {
        const entries = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'plugins', plugin, 'package.json'), 'utf8')).qodalis.config.entries as Array<{ key: string }>;
        expect(entries.find((e) => e.key === key)).toMatchObject({ type: 'connection', connection });
        expect(entries.find((e) => e.key === 'url')).toBeUndefined();
    });
});

describe('users-postgres', () => {
    it('is a connection setting of postgres connections with the old connectionString as its source', () => {
        const setting = usersPostgresEntry.settings.find((s) => s.key === 'connection')!;
        expect(setting).toMatchObject({ type: 'connection', connection: { types: ['postgres'], legacy: { from: 'connectionString', type: 'postgres' } } });
        expect(usersPostgresEntry.settings.find((s) => s.key === 'connectionString')).toBeUndefined();
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'plugins', 'users-postgres', 'package.json'), 'utf8')).qodalis.config.entries.find((e: { key: string }) => e.key === 'connection');
        expect(manifest).toMatchObject({ type: 'connection', connection: { types: ['postgres'] } });
    });

    const context = async (connections: unknown, stored: Record<string, unknown>) => {
        const store = new InMemoryConfigStore();
        if (Object.keys(stored).length) await store.write('users-postgres', 'settings', stored as never);
        const seen: { keys: string[]; missing?: string[] } = { keys: [] };
        const ctx = {
            pluginId: 'users-postgres',
            options: {},
            dataDir: dir,
            logger: logger(),
            services: { set() {}, get: () => undefined },
            restart: {},
            builder: { installedPlugins: [] },
            ...(connections ? { connections } : {}),
            settings: async (opts: { settings: never }) => {
                seen.keys = (opts.settings as Array<{ key: string }>).map((s) => s.key);
                const provider = new QdStoredConfigProvider({ id: 'users-postgres', title: 'u', sections: [{ id: 'settings', title: 'Settings', settings: opts.settings }] });
                await provider.attachStore(store);
                return provider;
            },
            needsConfiguration: (reason: string | string[]) => {
                seen.missing = Array.isArray(reason) ? reason : [reason];
                return undefined;
            },
        } as unknown as QdPluginContext;
        return { ctx, seen };
    };

    it('with the connections service the connection the setting resolves to is opened', async () => {
        const { ctx, seen } = await context({ forSetting: () => ({ name: 'users-pg', type: 'postgres', kind: 'sql', settings: {}, connectionString: 'postgres://u:pw@chosen-host:5432/app' }) }, { schema: 's' });
        await usersPostgresEntry.createPlugin(ctx);
        expect(seen.keys).toEqual(['connection', 'schema', 'tablePrefix']);
        expect(pgCalls.connections).toEqual(['postgres://u:pw@chosen-host:5432/app']);
    });

    it('with the connections service and no connection it is needs-configuration naming connection; the old key is the fallback of a failed upgrade', async () => {
        const none = await context({ forSetting: () => undefined }, {});
        await usersPostgresEntry.createPlugin(none.ctx);
        expect(none.seen.missing).toEqual(['settings.connection']);
        pgCalls.connections.length = 0;
        const provider = { legacyValue: (k: string) => (k === 'connectionString' ? 'postgres://u:pw@legacy-host/app' : undefined) };
        const { ctx } = await context({ forSetting: () => undefined }, {});
        const original = ctx.settings;
        (ctx as { settings: unknown }).settings = async (opts: never) => Object.assign(await original(opts), provider);
        await usersPostgresEntry.createPlugin(ctx);
        expect(pgCalls.connections).toEqual(['postgres://u:pw@legacy-host/app']);
    });

    it('a pool in code wins', async () => {
        pgCalls.connections.length = 0;
        const { ctx } = await context({ forSetting: () => ({ name: 'x', type: 'postgres', kind: 'sql', settings: {}, connectionString: 'postgres://ignored' }) }, {});
        (ctx as unknown as { options: Record<string, unknown> }).options = { pool: { fake: true } };
        await usersPostgresEntry.createPlugin(ctx);
        expect(pgCalls.connections).toEqual([{ fake: true }]);
    });
});

describe('without the connections service', () => {
    const context = async (id: string, settingsList: never, stored: Record<string, unknown>, options: Record<string, unknown>, services: Record<string, unknown> = {}) => {
        const store = new InMemoryConfigStore();
        if (Object.keys(stored).length) await store.write(id, 'settings', stored as never);
        const seen: { keys: string[]; missing?: string[] } = { keys: [] };
        const ctx = {
            pluginId: id,
            options,
            dataDir: dir,
            serverDataDir: dir,
            logger: logger(),
            services: { set() {}, get: (k: string) => services[k], has: (k: string) => k in services },
            restart: {},
            builder: { installedPlugins: [] },
            audit() {},
            settings: async (opts: { id?: string; settings: never }) => {
                seen.keys = (opts.settings as Array<{ key: string }>).map((s) => s.key);
                const provider = new QdStoredConfigProvider({ id, title: id, sections: [{ id: 'settings', title: 'Settings', settings: opts.settings }] });
                await provider.attachStore(store);
                return provider;
            },
            needsConfiguration: (reason: string | string[]) => {
                seen.missing = Array.isArray(reason) ? reason : [reason];
                return undefined;
            },
        } as unknown as QdPluginContext;
        void settingsList;
        return { ctx, seen };
    };
    const fakeDatabases = (names: string[]) => ({ database: (n?: string) => (n && names.includes(n) ? { name: n } : undefined) });

    it.each([
        ['content', contentEntry],
        ['site', siteEntry],
        ['messaging', messagingEntry],
        ['jobs', jobsEntry],
    ])('%s keeps its string setting and its old rule: a name that does not exist fails to start, empty is memory', async (id, entry) => {
        const e = entry as unknown as { createPlugin(c: QdPluginContext): Promise<unknown> };
        const named = await context(id === 'jobs' ? 'jobs-definitions' : id, [] as never, { database: 'nope' }, {}, { databases: fakeDatabases([]) });
        await expect(e.createPlugin(named.ctx)).rejects.toThrow();
        expect(named.seen.keys).toContain('database');
        const empty = await context(id === 'jobs' ? 'jobs-definitions' : id, [] as never, {}, {});
        await e.createPlugin(empty.ctx);
    });

    it('events-database keeps its string setting named database (default main) without the service', async () => {
        const { ctx, seen } = await context('events-database', [] as never, {}, {}, { databases: fakeDatabases([]) });
        await eventsDatabaseEntry.createPlugin(ctx);
        expect(seen.keys).toEqual(['database', 'pollMs', 'retentionHours']);
        expect(seen.missing).toBeDefined();
    });

    it('cache-redis keeps the url setting and QD_CACHE_REDIS_URL without the service', async () => {
        const { ctx, seen } = await context('cache-redis', [] as never, { url: 'redis://legacy-host:6379' }, {});
        await cacheRedisEntry.createPlugin(ctx);
        expect(seen.keys).toEqual(['url', 'keyPrefix', 'mode']);
        expect(redisCalls.urls[0]).toContain('legacy-host');
    });

    it('events-rabbitmq keeps the url setting without the service', async () => {
        const { ctx, seen } = await context('events-rabbitmq', [] as never, { url: 'amqp://legacy-host:5672', secret: 'a-secret-that-is-at-least-32-characters-long' }, {});
        const result = (await eventsRabbitmqEntry.createPlugin(ctx)) as { eventTransport?: { options: { url: string } } };
        expect(seen.keys).toEqual(['url', 'secret', 'exchange', 'scheduleDatabase', 'prefetch']);
        expect(result.eventTransport?.options.url).toContain('legacy-host');
    });

    it('users-postgres keeps the connectionString setting without the service', async () => {
        const { ctx, seen } = await context('users-postgres', [] as never, {}, {});
        await usersPostgresEntry.createPlugin(ctx);
        expect(seen.keys).toEqual(['connectionString', 'schema', 'tablePrefix']);
        expect(seen.missing).toBeDefined();
    });
});

void (undefined as unknown as QdPluginEntry);
