/**
 * The upgrade keeps every install where it was (spec 2x). For each consumer of a connection and each starting state, the storage the
 * plugin resolves to is the same before the upgrade, right after it, after a restart and after an administrator creates the first
 * connection of a kind: nothing silently lands on the server default. A fresh server and a plugin installed later keep "empty means the
 * default". The upgrade run twice, and a stop after each single write followed by a rerun, end the same.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { QdStoredConfigProvider, InMemoryConfigStore, validateQdConfigValue, type QdConfigSectionDefinition, type QdPluginLogger } from '@qodalis/server-abstractions';

const redisCalls = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('ioredis', () => ({
    default: class FakeRedis {
        constructor(url: string) {
            redisCalls.urls.push(url);
        }
        on(): this {
            return this;
        }
        async connect(): Promise<void> {}
        async ping(): Promise<string> {
            return 'PONG';
        }
        async info(): Promise<string> {
            return '# Server\r\nredis_version:7.2.4\r\n';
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
import * as dataExplorerSqlEntry from '../../plugins/data-explorer-sql/plugin';
import * as eventsDatabaseEntry from '../../plugins/events-database/plugin';
import * as eventsRabbitmqEntry from '../../plugins/events-rabbitmq/plugin';
import * as cacheRedisEntry from '../../plugins/cache-redis/plugin';
import * as usersPostgresEntry from '../../plugins/users-postgres/plugin';
import type { QdDatabases } from '../../plugins/databases/index';
import { QdDatabasesBuilder, sqliteConnection } from '@qodalis/server-plugin-databases';
import Database from 'better-sqlite3';
import { QdSecrets } from '../secrets/qd-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { QdConnections } from '../connections/qd-connections';
import { JsonFileConnectionStore } from '../connections/connection-stores';
import { upgradePluginSettings } from '../connections/connection-upgrade';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { serverExistedBefore } from '../server-plugins/qd-server-plugins';

let dir: string;
const servers: QdServerResult[] = [];
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-keeps-'));
    redisCalls.urls.length = 0;
    pgCalls.connections.length = 0;
    delete process.env.QD_CACHE_REDIS_URL;
    delete process.env.QD_RABBITMQ_URL;
});
afterEach(async () => {
    delete process.env.QD_CACHE_REDIS_URL;
    delete process.env.QD_RABBITMQ_URL;
    for (const s of servers.splice(0)) await stop(s);
    fs.rmSync(dir, { recursive: true, force: true });
});

async function stop(s: QdServerResult): Promise<void> {
    await s.restart?.shutdown?.().catch(() => undefined);
    void s.builder.secrets?.stop();
    s.builder.connections?.stop();
    s.copies.stop();
    await s.eventBus.stop().catch(() => undefined);
    await s.cache.stop().catch(() => undefined);
    s.eventSocketManager.dispose();
    s.logSocketManager.dispose();
}

const file = (name: string): string => path.join(dir, name);
const now = new Date().toISOString();
const sqlite = (name: string) => ({ name, type: 'sqlite', kind: 'sql', settings: { file: `@DIR@/${name}.db` }, secrets: {}, version: 1, createdAt: now, updatedAt: now });

interface Seed {
    connections?: unknown[];
    settings?: Record<string, Record<string, unknown>>;
    /** The plugins that ran before this version (their data folders exist). */
    existing?: string[];
}
function seed(s: Seed): void {
    if (s.connections) fs.writeFileSync(file('connections.json'), JSON.stringify({ format: 1, items: s.connections, defaults: {}, upgraded: [] }).split('@DIR@').join(dir));
    if (s.settings) {
        const all: Record<string, unknown> = {};
        for (const [id, values] of Object.entries(s.settings)) all[id] = { settings: { values, version: 1 } };
        fs.writeFileSync(file('plugin-settings.json'), JSON.stringify(all));
    }
    for (const id of s.existing ?? []) fs.mkdirSync(file(`plugin-data/${id}`), { recursive: true });
}
const storedSettings = (id: string): Record<string, unknown> => (fs.existsSync(file('plugin-settings.json')) ? JSON.parse(fs.readFileSync(file('plugin-settings.json'), 'utf8'))[id]?.settings?.values ?? {} : {});

async function boot(configure: (b: { addPlugin(entry: unknown, options?: Record<string, unknown>): unknown }) => void, extra: Record<string, unknown> = {}): Promise<QdServerResult> {
    const cli = createQdServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => {
        // the site plugin keeps its media on Files and requires the filesystem plugin: every server here has a file storage (in memory)
        (b as unknown as { setFileStorageProvider(p: unknown): void }).setFileStorageProvider(new InMemoryFileStorageProvider());
        configure(b as never);
    }, ...extra });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}
const restart = async (run: () => Promise<QdServerResult>): Promise<QdServerResult> => {
    const old = servers.pop();
    if (old) await stop(old);
    return run();
};

const opened = (cli: QdServerResult): string[] =>
    cli.builder.pluginServices
        .get<QdDatabases>('databases')!
        .sqlConnections()
        .filter((c) => c.opened)
        .map((c) => c.name)
        .sort();

/** What an administrator creating connections later does: the first of each kind (it becomes that kind's default). */
async function adminCreates(cli: QdServerResult, step: number): Promise<void> {
    const c = cli.builder.connections!;
    if (step === 0) await c.create({ name: 'later-sql', type: 'sqlite', settings: { file: file('later-sql.db') } });
    if (step === 1) await c.create({ name: 'later-redis', type: 'redis', settings: { host: 'later-redis-host' } });
    if (step === 2) await c.create({ name: 'later-mq', type: 'rabbitmq', settings: { host: 'later-mq-host' } });
    if (step === 3) await c.create({ name: 'later-pg', type: 'postgres', settings: { host: 'later-pg-host', database: 'd', username: 'u' } });
}
const STEPS = [0, 1, 2, 3];
/** The PostgreSQL connection first: it is the default SQL connection a PostgreSQL consumer would be captured by. */
const PG_FIRST = [3, 1, 2, 0];

// ---------------------------------------------------------------------------------------------------------------------------------
// The SQL consumers: what they open
// ---------------------------------------------------------------------------------------------------------------------------------

interface SqlRow {
    id: string;
    provider: string;
    key: string;
    entry: { settings: Array<{ key: string; type: string; default?: unknown }> };
    before: unknown[];
    /** What nothing configured meant: no database (memory or the plugin's own file), or the database main. */
    old: 'none' | 'main';
    start?: (cli: QdServerResult) => Promise<void>;
    envMq?: boolean;
}
const SQL: SqlRow[] = [
    { id: 'content', provider: 'content', key: 'database', entry: contentEntry, before: [databasesEntry, jobsEntry], old: 'none' },
    { id: 'site', provider: 'site', key: 'database', entry: siteEntry, before: [databasesEntry, jobsEntry], old: 'none' },
    { id: 'messaging', provider: 'messaging', key: 'database', entry: messagingEntry, before: [databasesEntry, jobsEntry], old: 'none' },
    { id: 'jobs', provider: 'jobs-definitions', key: 'database', entry: jobsEntry, before: [databasesEntry], old: 'none' },
    { id: 'flows', provider: 'flows', key: 'database', entry: flowsEntry, before: [databasesEntry, jobsEntry], old: 'none' },
    { id: 'reports', provider: 'reports', key: 'database', entry: reportsEntry, before: [databasesEntry, jobsEntry], old: 'none' },
    { id: 'tasks', provider: 'tasks', key: 'database', entry: tasksEntry, before: [usersEntry, databasesEntry, jobsEntry], old: 'none' },
    { id: 'events-database', provider: 'events-database', key: 'database', entry: eventsDatabaseEntry, before: [databasesEntry], old: 'main' },
    {
        id: 'data-explorer',
        provider: 'data-explorer',
        key: 'database',
        entry: dataExplorerEntry,
        before: [databasesEntry],
        old: 'none',
        start: async (cli) => {
            const store = cli.builder.pluginServices.get<{ list?: () => Promise<unknown> }>('data-explorer.saved-queries');
            await store?.list?.().catch(() => undefined);
        },
    },
    {
        id: 'events-rabbitmq',
        provider: 'events-rabbitmq',
        key: 'scheduleDatabase',
        entry: eventsRabbitmqEntry,
        before: [databasesEntry],
        old: 'none',
        envMq: true,
    },
];

const optionsOf = (row: SqlRow, extra: Record<string, unknown>): Record<string, unknown> =>
    row.id === 'events-rabbitmq' ? { secret: 'a-secret-that-is-at-least-32-characters-long', driver: { connect: async () => { throw new Error('not a broker'); } }, reconnectMinMs: 3_600_000, ...extra } : extra;

async function startSql(row: SqlRow, options: Record<string, unknown> = {}): Promise<QdServerResult> {
    if (row.envMq) process.env.QD_RABBITMQ_URL = 'amqp://env-host:5672';
    const cli = await boot((b) => {
        for (const e of row.before) b.addPlugin(e, e === usersEntry ? { defaultAdminPassword: 'rootpass1', ipRateLimit: 10_000 } : {});
        b.addPlugin(row.entry, optionsOf(row, options));
    });
    await row.start?.(cli);
    return cli;
}

/** The storage target: the databases opened plus what the setting resolves to. */
function sqlTarget(row: SqlRow, cli: QdServerResult, options: Record<string, unknown>): string {
    const stored = storedSettings(row.provider)[row.key];
    const value = typeof stored === 'string' ? stored : typeof options[row.key] === 'string' ? (options[row.key] as string) : '';
    const decl = row.entry.settings.find((s) => s.key === row.key) as unknown as { connection: Record<string, unknown> };
    const resolved = value === 'none' ? undefined : cli.builder.connections!.resolveDeclared(decl.connection as never, value);
    return `${value === 'none' ? 'none' : (resolved?.name ?? (value || 'none'))}|${opened(cli).join(',')}`;
}

const sqlStates = (row: SqlRow): Array<{ name: string; seed: Seed; options: Record<string, unknown>; want: string }> => {
    const ids = [row.id, ...row.before.map((e) => (e as { plugin: { id: string } }).plugin.id)];
    const dbs = [sqlite('a'), sqlite('b'), ...(row.old === 'main' ? [sqlite('main')] : [])];
    const other = row.entry.settings.find((s) => s.type !== 'connection' && s.default !== undefined && s.default !== '' && typeof s.default !== 'object');
    const otherStored = other ? { [other.key]: other.default } : {};
    // The jobs plugin next to it would take part: it is kept out of the probe
    const quiet = row.before.includes(jobsEntry) && row.id !== 'jobs' ? { 'jobs-definitions': { database: 'none' } } : {};
    const base = { existing: ids, connections: dbs };
    const nothing = row.old === 'main' ? 'main|main' : 'none|';
    return [
        { name: 'nothing configured', seed: { ...base, settings: { ...quiet } }, options: {}, want: nothing },
        { name: 'in memory: no data folder, nothing stored (the server existed)', seed: { connections: dbs, settings: { ...quiet, unrelated: { x: 1 } } }, options: {}, want: nothing },
        { name: 'nothing but another setting stored', seed: { ...base, settings: { ...quiet, [row.provider]: { ...otherStored } } }, options: {}, want: nothing },
        { name: 'a stored name', seed: { ...base, settings: { ...quiet, [row.provider]: { [row.key]: 'b' } } }, options: {}, want: 'b|b' },
        { name: 'a stored none', seed: { ...base, settings: { ...quiet, [row.provider]: { [row.key]: 'none' } } }, options: {}, want: 'none|' },
        { name: 'a code option', seed: { ...base, settings: { ...quiet } }, options: { [row.key]: 'b' }, want: 'b|b' },
        { name: 'a code option and another setting stored', seed: { ...base, settings: { ...quiet, [row.provider]: { ...otherStored } } }, options: { [row.key]: 'b' }, want: 'b|b' },
    ];
};

describe.each(SQL)('$id keeps its storage across the upgrade', (row) => {
    it.each(sqlStates(row).map((s) => [s.name, s] as const))('%s', async (_name, state) => {
        seed(state.seed);
        let cli = await startSql(row, state.options);
        expect(sqlTarget(row, cli, state.options), 'right after the upgrade').toBe(state.want);
        cli = await restart(() => startSql(row, state.options));
        expect(sqlTarget(row, cli, state.options), 'after a restart').toBe(state.want);
        for (const step of STEPS) {
            await adminCreates(cli, step);
            await row.start?.(cli);
            expect(sqlTarget(row, cli, state.options), `after the administrator created connection ${step}`).toBe(state.want);
            const again = await restart(() => startSql(row, state.options));
            expect(sqlTarget(row, again, state.options), `after a restart following connection ${step}`).toBe(state.want);
            cli = again;
        }
    }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The connection string consumers
// ---------------------------------------------------------------------------------------------------------------------------------

describe('what is saved for the plugins that needed configuration', () => {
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
    const pg = (name: string) => ({ name, type: 'postgres', kind: 'sql', settings: { host: `${name}-host`, database: 'd', username: 'u' }, secrets: {}, version: 1, createdAt: now, updatedAt: now });

    interface Conn {
        id: string;
        provider: string;
        entry: unknown;
        /** Stored old settings that were the plugin's configuration. */
        old: Record<string, unknown>;
        /** The same configuration given in code. */
        code: Record<string, unknown>;
        /** What the plugin opened. */
        used: () => string[];
        name: string;
    }
    // The users plugin it needs is not part of this probe: the plugin's own line `forSetting('connection')?.connectionString ?? legacyValue` is what is observed
    const usersPostgresProbe = {
        plugin: { id: 'users-postgres', package: '@qodalis/server-plugin-users-postgres' },
        createPlugin: async (context: import('@qodalis/server-abstractions').QdPluginContext) => {
            const provider = await context.settings({ title: 'Users on PostgreSQL', settings: usersPostgresEntry.settings });
            const target = (context.connections!.forSetting('connection')?.connectionString ?? String(provider.legacyValue('connectionString') ?? '')).trim();
            if (!target) return context.needsConfiguration(['settings.connection']);
            pgCalls.connections.push(target);
            return undefined;
        },
    };
    const CONN: Conn[] = [
        { id: 'users-postgres', provider: 'users-postgres', entry: usersPostgresProbe, old: { connectionString: 'postgres://u:pw@old-host:5432/app' }, code: { connectionString: 'postgres://u:pw@code-host:5432/app' }, used: () => pgCalls.connections.map(String), name: 'users-postgres' },
        { id: 'cache-redis', provider: 'cache-redis', entry: cacheRedisEntry, old: { url: 'redis://:pw@old-host:6379/0' }, code: { url: 'redis://:pw@code-host:6379/0' }, used: () => redisCalls.urls, name: 'cache-redis' },
        { id: 'events-rabbitmq', provider: 'events-rabbitmq', entry: eventsRabbitmqEntry, old: { url: 'amqp://u:pw@old-host:5672' }, code: { url: 'amqp://u:pw@code-host:5672' }, used: () => urls, name: 'events-rabbitmq' },
    ];
    const start = async (c: Conn, options: Record<string, unknown> = {}) => {
        const cli = await boot(
            (b) => {
                b.addPlugin(databasesEntry);
                b.addPlugin(c.entry, c.id === 'events-rabbitmq' ? { secret: SECRET, driver, reconnectMinMs: 3_600_000, ...options } : options);
            },
            c.id === 'events-rabbitmq' ? { events: { transport: 'rabbitmq' } } : {},
        );
        if (c.id === 'events-rabbitmq') await cli.startEvents().catch(() => undefined);
        return cli;
    };
    const status = (cli: QdServerResult, id: string) => cli.serverPlugins.states().find((s) => s.name === id)?.status;

    describe.each(CONN)('$id', (c) => {
        it('with nothing configured it still needs configuration after the administrator creates connections, never opening one of them', async () => {
            seed({ existing: [c.id, 'databases'] });
            let cli = await start(c);
            expect(status(cli, c.id)).toBe('needs-configuration');
            for (const step of PG_FIRST) {
                await adminCreates(cli, step);
                cli = await restart(() => start(c));
                expect(status(cli, c.id), `after connection ${step}`).toBe('needs-configuration');
                expect(c.used(), `after connection ${step}`).toEqual([]);
            }
        }, 60_000);

        it('a stored old configuration keeps opening the same server', async () => {
            seed({ existing: [c.id, 'databases'], settings: { [c.provider]: c.old } });
            let cli = await start(c);
            const first = c.used();
            expect(first.length).toBeGreaterThan(0);
            expect(first[0]).toContain('old-host');
            for (const step of PG_FIRST) {
                await adminCreates(cli, step);
                c.used().length = 0;
                cli = await restart(() => start(c));
                expect(c.used()[0], `after connection ${step}`).toContain('old-host');
            }
        }, 60_000);

        it('the old option given in code keeps opening the same server', async () => {
            seed({ existing: [c.id, 'databases'] });
            let cli = await start(c, c.code);
            expect(c.used()[0]).toContain('code-host');
            for (const step of PG_FIRST) {
                await adminCreates(cli, step);
                c.used().length = 0;
                cli = await restart(() => start(c, c.code));
                expect(c.used()[0], `after connection ${step}`).toContain('code-host');
            }
        }, 60_000);
    });

    it('cache-redis and events-rabbitmq keep the environment variable when a default connection appears', async () => {
        process.env.QD_CACHE_REDIS_URL = 'redis://env-host:6379';
        seed({ existing: ['cache-redis', 'databases'] });
        let cli = await start(CONN[1]);
        expect(redisCalls.urls[0]).toContain('env-host');
        await adminCreates(cli, 1);
        redisCalls.urls.length = 0;
        cli = await restart(() => start(CONN[1]));
        expect(redisCalls.urls[0]).toContain('env-host');
        void cli;
        process.env.QD_RABBITMQ_URL = 'amqp://env-host:5672';
        seed({ existing: ['events-rabbitmq'] });
        urls.length = 0;
        const mq = await restart(() => start(CONN[2]));
        expect(urls[0]).toContain('env-host');
        await adminCreates(mq, 2);
        urls.length = 0;
        await restart(() => start(CONN[2]));
        expect(urls[0]).toContain('env-host');
    }, 60_000);

});

// ---------------------------------------------------------------------------------------------------------------------------------
// The databases plugin with nothing stored: no migrations target on the default
// ---------------------------------------------------------------------------------------------------------------------------------

describe('databases with nothing stored', () => {
    it('does not run its migrations on the connection an administrator creates later', async () => {
        seed({ existing: ['databases'] });
        fs.mkdirSync(file('mig'), { recursive: true });
        fs.writeFileSync(file('mig/001_t.sql'), 'CREATE TABLE should_not_exist (id INTEGER);');
        const options = { configure: undefined as unknown };
        const start = () => boot((b) => void b.addPlugin(databasesEntry, options));
        const cli = await start();
        await adminCreates(cli, 0);
        const again = await restart(start);
        expect(opened(again)).toEqual([]);
        expect(storedSettings('databases').connection).toBe('none');
    }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The data explorer's SQLite source
// ---------------------------------------------------------------------------------------------------------------------------------

describe('data-explorer-sql', () => {
    const sources = (cli: QdServerResult) => cli.builder.pluginServices.get<{ list(): Promise<{ items?: Array<{ name: string; connection: string }> } | Array<{ name: string; connection: string }>> }>('data-explorer.sources');
    const names = async (cli: QdServerResult): Promise<string[]> => {
        const l = await sources(cli)?.list();
        const items = Array.isArray(l) ? l : (l?.items ?? []);
        return items.filter((i) => i.name === 'sql').map((i) => `${i.name}->${i.connection}`);
    };
    const start = () =>
        boot((b) => {
            b.addPlugin(dataExplorerEntry);
            b.addPlugin(dataExplorerSqlEntry);
        });

    it('the source sql on data.db survives with nothing stored, and a later connection changes nothing', async () => {
        seed({ existing: ['data-explorer', 'data-explorer-sql'] });
        let cli = await start();
        expect(await names(cli)).toEqual(['sql->data-explorer-sql']);
        expect(cli.builder.connections!.get('data-explorer-sql')?.settings.file).toBe(path.join(dir, 'plugin-data', 'data-explorer-sql', 'data.db'));
        await adminCreates(cli, 0);
        cli = await restart(start);
        expect(await names(cli)).toEqual(['sql->data-explorer-sql']);
    }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// A fresh server and a plugin installed later: empty means the default
// ---------------------------------------------------------------------------------------------------------------------------------

describe('empty means the default where the plugin is new', () => {
    const start = (...ids: unknown[]) =>
        boot((b) => {
            b.addPlugin(databasesEntry);
            for (const e of ids) b.addPlugin(e);
        });

    it('on a fresh server', async () => {
        seed({ connections: [sqlite('a')] });
        fs.writeFileSync(file('connections.json'), JSON.stringify({ format: 1, items: [sqlite('a')], defaults: { sql: 'a' }, upgraded: [] }).split('@DIR@').join(dir));
        const cli = await start(messagingEntry);
        expect(opened(cli)).toEqual(['a']);
        expect(storedSettings('messaging').database ?? '').toBe('');
    }, 60_000);

    it('for a plugin installed after the upgrade', async () => {
        seed({ existing: ['databases'] });
        let cli = await start();
        await adminCreates(cli, 0);
        cli = await restart(() => start(messagingEntry));
        expect(opened(cli)).toEqual(['later-sql']);
        expect(storedSettings('messaging').database ?? '').toBe('');
        expect(cli.builder.connections!.upgraded()).toContain('messaging');
    }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// A database added in code keeps its name
// ---------------------------------------------------------------------------------------------------------------------------------

describe('a database added in code', () => {
    it('a plugin that resolved to it never moves when a stored connection of the same name is attempted', async () => {
        const db = new Database(':memory:');
        seed({ existing: ['databases', 'messaging'], settings: { messaging: { database: 'app' } } });
        const start = () =>
            boot((b) => {
                b.addPlugin(databasesEntry, { configure: (d: { addDatabase(name: string, o: object): unknown }) => d.addDatabase('app', { connection: sqliteConnection(db) }) });
                b.addPlugin(messagingEntry);
            });
        const cli = await start();
        const connections = cli.builder.connections!;
        expect(connections.get('app')).toMatchObject({ origin: 'code' });
        await expect(connections.create({ name: 'app', type: 'sqlite', settings: { file: file('other.db') } })).rejects.toMatchObject({ code: 'exists' });
        const again = await restart(start);
        expect(again.builder.connections!.get('app')).toMatchObject({ origin: 'code' });
        expect(again.builder.connections!.list({ type: 'sqlite' }).items.filter((c) => c.origin === 'stored')).toEqual([]);
        db.close();
    }, 60_000);

    it('also when it is mounted from code (mountPlugin) before any plugin of the server', async () => {
        const db = new Database(':memory:');
        const cli = createQdServer({ dataDir: dir, allowAnonymousAdmin: true });
        servers.push(cli);
        cli.mountPlugin(new QdDatabasesBuilder().addDatabase('app', { connection: sqliteConnection(db) }).setConsoleDir(false).build());
        await cli.serverPlugins.ready();
        const connections = cli.builder.connections!;
        expect(connections.get('app')).toMatchObject({ origin: 'code' });
        await expect(connections.create({ name: 'app', type: 'sqlite', settings: { file: file('other.db') } })).rejects.toMatchObject({ code: 'exists' });
        db.close();
    }, 60_000);
});


// ---------------------------------------------------------------------------------------------------------------------------------
// none is a value of every connection setting
// ---------------------------------------------------------------------------------------------------------------------------------

describe('none', () => {
    it('is accepted by every connection setting, optional or not', () => {
        for (const optional of [true, false, undefined]) {
            expect(validateQdConfigValue({ type: 'connection', connection: { kind: 'sql', ...(optional === undefined ? {} : { optional }) } }, 'none')).toBeUndefined();
        }
        expect(validateQdConfigValue({ type: 'connection', connection: { kind: 'sql' } }, 'default')).toBeDefined();
    });

    it('the connections choice provider offers it with the label of the setting, first', async () => {
        const cli = createQdServer({ dataDir: dir, allowAnonymousAdmin: true });
        servers.push(cli);
        await cli.serverPlugins.ready();
        await cli.builder.connections!.create({ name: 'a', type: 'sqlite', settings: { file: file('a.db') } });
        const caller = { hasPermission: () => true } as never;
        const plain = await cli.builder.choices.list('connections', { params: { kind: 'sql' }, caller });
        expect(plain.items.map((i) => i.value)).toEqual(['a']);
        const withNone = await cli.builder.choices.list('connections', { params: { kind: 'sql', none: 'None (in memory)' }, caller });
        expect(withNone.items.map((i) => [i.value, i.label])).toEqual([['none', 'None (in memory)'], ['a', 'a']]);
    });

    it('every plugin that takes a connection offers none with its own wording', () => {
        for (const entry of [contentEntry, siteEntry, messagingEntry, flowsEntry, jobsEntry, reportsEntry, tasksEntry, eventsDatabaseEntry, dataExplorerEntry, eventsRabbitmqEntry, cacheRedisEntry, usersPostgresEntry, databasesEntry]) {
            const connectionSettings = (entry.settings as unknown as Array<{ type: string; key: string; connection?: { optional?: boolean; noneLabel?: string } }>).filter((s) => s.type === 'connection');
            expect(connectionSettings.length).toBeGreaterThan(0);
            for (const setting of connectionSettings) expect(setting.connection, setting.key).toMatchObject({ optional: true, noneLabel: expect.stringMatching(/^None/) });
        }
    });
});

describe('the upgrade record', () => {
    it('a record of the first format (no format entry) is read as empty: a development install upgrades again', async () => {
        fs.writeFileSync(file('connections.json'), JSON.stringify({ format: 1, items: [], defaults: {}, upgraded: ['messaging', 'databases'] }));
        const r = await rig(dir, {});
        expect(r.connections.upgraded()).toEqual([]);
        await r.connections.markUpgraded('messaging');
        expect(r.connections.upgraded()).toEqual(['messaging']);
        const reread = JSON.parse(fs.readFileSync(file('connections.json'), 'utf8'));
        expect(reread.upgraded[0]).toBe('format:2');
        r.stop();
        const again = await rig(dir, {});
        expect(again.connections.upgraded()).toEqual(['messaging']);
        again.stop();
    });

    it('the defaults are chosen once, after the upgrade: a later connection is a default only when it is the first of its kind', async () => {
        const r = await rig(dir, {});
        await r.connections.create({ name: 'one', type: 'sqlite', settings: { file: file('one.db') } }, { promote: false });
        expect(r.connections.defaultOf('sql')).toBeUndefined();
        await r.connections.settleUpgrade();
        expect(r.connections.defaultOf('sql')?.name).toBe('one');
        expect(r.connections.upgradeSettled()).toBe(true);
        await r.connections.create({ name: 'two', type: 'sqlite', settings: { file: file('two.db') } }, { promote: false });
        // settled: the same call now promotes like any create (a plugin installed later converting its old settings)
        expect(r.connections.defaultOf('sql')?.name).toBe('one');
        r.stop();
    });
});


// ---------------------------------------------------------------------------------------------------------------------------------
// Whether a plugin predates connections is decided for the whole server
// ---------------------------------------------------------------------------------------------------------------------------------

describe('the server-level decision', () => {
    it('a data folder that did not exist, is empty, or holds only what the feature writes is fresh; any other file means the server existed', () => {
        const d = file('snap');
        expect(serverExistedBefore(d)).toBe(false);
        fs.mkdirSync(d);
        expect(serverExistedBefore(d)).toBe(false);
        for (const f of ['connections.json', 'secrets.json', 'secrets.key', 'secrets-usage.json']) fs.writeFileSync(path.join(d, f), '{}');
        expect(serverExistedBefore(d)).toBe(false);
        fs.writeFileSync(path.join(d, 'plugin-settings.json'), '{}');
        expect(serverExistedBefore(d)).toBe(true);
    });

    it('a fresh server: every plugin is new (empty means the default), and nothing the feature wrote can make the next start see an existing one', async () => {
        const start = () => boot((b) => void (b.addPlugin(databasesEntry), b.addPlugin(messagingEntry)));
        let cli = await start();
        await adminCreates(cli, 0);
        for (let n = 0; n < 2; n++) {
            cli = await restart(start);
            expect(opened(cli), `start ${n + 2}`).toEqual(['later-sql']);
            expect(storedSettings('messaging').database ?? '').toBe('');
        }
        expect(serverExistedBefore(dir)).toBe(true);
    }, 60_000);

    it('an existing server (an old file, no plugin folders): an in-memory plugin stays in memory for good; the marker is written after the settle step', async () => {
        seed({ settings: { unrelated: { x: 1 } }, connections: [sqlite('a')] });
        const start = () => boot((b) => void (b.addPlugin(databasesEntry), b.addPlugin(messagingEntry)));
        const cli = await start();
        expect(storedSettings('messaging').database).toBe('none');
        expect(JSON.parse(fs.readFileSync(file('connections.json'), 'utf8')).upgraded.some((e: string) => e.startsWith('era:'))).toBe(true);
        await adminCreates(cli, 0);
        const again = await restart(start);
        expect(opened(again)).toEqual([]);
        expect(storedSettings('messaging').database).toBe('none');
    }, 60_000);

    it('a plugin first seen after the marker is new: empty, recorded', async () => {
        seed({ settings: { unrelated: { x: 1 } } });
        let cli = await boot((b) => void b.addPlugin(databasesEntry));
        await adminCreates(cli, 0);
        cli = await restart(() => boot((b) => void (b.addPlugin(databasesEntry), b.addPlugin(messagingEntry))));
        expect(opened(cli)).toEqual(['later-sql']);
        expect(storedSettings('messaging').database ?? '').toBe('');
        expect(cli.builder.connections!.upgraded()).toContain('messaging');
    }, 60_000);

    it('a stop before the marker repeats the decision: the plugins upgraded in the stopped start do not make the server fresh, and a fresh one stays fresh', async () => {
        // existing server: the start wrote the upgrade record of one plugin and stopped before the settle step
        seed({ settings: { unrelated: { x: 1 } } });
        const first = new QdConnections({ store: new JsonFileConnectionStore(file('connections.json')), secrets: undefined as never, logger, dataDir: dir });
        await first.start();
        expect(first.decideEra(serverExistedBefore(dir))).toBe(true);
        await first.markUpgraded('messaging');
        first.stop();
        expect(serverExistedBefore(dir)).toBe(true);
        const second = new QdConnections({ store: new JsonFileConnectionStore(file('connections.json')), secrets: undefined as never, logger, dataDir: dir });
        await second.start();
        expect(second.decideEra(serverExistedBefore(dir))).toBe(true);
        second.stop();
        // fresh server: the first write carries the marker; what the stopped start wrote of the feature does not matter
        const fresh = file('fresh-dir');
        fs.mkdirSync(fresh);
        const f1 = new QdConnections({ store: new JsonFileConnectionStore(path.join(fresh, 'connections.json')), secrets: undefined as never, logger, dataDir: fresh });
        await f1.start();
        expect(f1.decideEra(serverExistedBefore(fresh))).toBe(false);
        await f1.markUpgraded('messaging');
        f1.stop();
        fs.writeFileSync(path.join(fresh, 'secrets.key'), 'k');
        expect(serverExistedBefore(fresh)).toBe(false);
        const f2 = new QdConnections({ store: new JsonFileConnectionStore(path.join(fresh, 'connections.json')), secrets: undefined as never, logger, dataDir: fresh });
        await f2.start();
        expect(f2.decideEra(serverExistedBefore(fresh))).toBe(false);
        f2.stop();
    });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The step itself: twice, and a stop after every single write
// ---------------------------------------------------------------------------------------------------------------------------------

const logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as QdPluginLogger;
const DECLS: Array<{ id: string; sections: QdConfigSectionDefinition[]; stored: Record<string, unknown> }> = [
    {
        id: 'databases',
        sections: [{ id: 'settings', title: 's', settings: databasesEntry.settings as never }],
        stored: { dialect: 'sqlite', connectionString: 'shared.db', name: 'main', migrationsFolder: 'm' },
    },
    { id: 'cache-redis', sections: [{ id: 'settings', title: 's', settings: cacheRedisEntry.settings as never }], stored: { url: 'redis://h:6379/1', keyPrefix: 'p:' } },
    { id: 'messaging', sections: [{ id: 'settings', title: 's', settings: messagingEntry.settings as never }], stored: {} },
    { id: 'tasks', sections: [{ id: 'settings', title: 's', settings: tasksEntry.settings as never }], stored: { timeZone: 'UTC' } },
    { id: 'events-database', sections: [{ id: 'settings', title: 's', settings: eventsDatabaseEntry.settings as never }], stored: {} },
];

async function rig(root: string, stored: Record<string, Record<string, unknown>>) {
    fs.mkdirSync(root, { recursive: true });
    const secrets = new QdSecrets({
        store: new JsonFileSecretStore(path.join(root, 'secrets.json')),
        keys: loadSecretKeys({ env: { QD_SECRETS_KEY: Buffer.alloc(32, 7).toString('hex') }, dataDir: root, allowGenerated: false }),
        logger,
    });
    await secrets.start();
    const connections = new QdConnections({ store: new JsonFileConnectionStore(path.join(root, 'connections.json')), secrets, logger, dataDir: root });
    await connections.start();
    const store = new InMemoryConfigStore();
    for (const [id, values] of Object.entries(stored)) if (Object.keys(values).length) await store.write(id, 'settings', values as never);
    return { secrets, connections, store, stop: () => (connections.stop(), secrets.stop()) };
}

async function runAll(r: Awaited<ReturnType<typeof rig>>, root: string, hook?: { wrap(name: string, fn: () => Promise<unknown>): Promise<unknown> }): Promise<void> {
    (r.connections as unknown as { beginUpgrade?: () => void }).beginUpgrade?.();
    for (const d of DECLS) {
        const provider = new QdStoredConfigProvider({ id: d.id, title: d.id, sections: JSON.parse(JSON.stringify(d.sections)) });
        await provider.attachStore(r.store);
        const real = provider.update.bind(provider);
        provider.update = (async (...a: Parameters<typeof real>) => (hook ? hook.wrap('update', () => real(...a)) : real(...a))) as never;
        const connections = r.connections;
        const originals = { create: connections.create.bind(connections), markUpgraded: connections.markUpgraded.bind(connections) };
        if (hook) {
            connections.create = (async (...a: Parameters<typeof originals.create>) => hook.wrap('create', () => originals.create(...a))) as never;
            connections.markUpgraded = (async (id: string) => hook.wrap('mark', () => originals.markUpgraded(id))) as never;
        }
        try {
            await upgradePluginSettings({ pluginId: d.id, provider, sections: d.sections, codeOptions: {}, connections, secrets: r.secrets, dataDir: path.join(root, 'plugin-data'), logger });
        } finally {
            connections.create = originals.create as never;
            connections.markUpgraded = originals.markUpgraded as never;
        }
    }
    await (r.connections as unknown as { settleUpgrade?: () => Promise<void> }).settleUpgrade?.();
}

async function state(r: Awaited<ReturnType<typeof rig>>): Promise<unknown> {
    const settings: Record<string, unknown> = {};
    for (const d of DECLS) settings[d.id] = (await r.store.read(d.id, 'settings')).values;
    return {
        settings,
        connections: r.connections.list().items.map((c) => [c.name, c.type, c.isDefault]),
        upgraded: [...r.connections.upgraded()].sort(),
    };
}

describe('the step', () => {
    it('leaves an explicit value in every connection setting of every plugin and the old keys gone', async () => {
        const root = file('once');
        const r = await rig(root, Object.fromEntries(DECLS.map((d) => [d.id, d.stored])));
        await runAll(r, root);
        const s = (await state(r)) as { settings: Record<string, Record<string, unknown>>; upgraded: string[] };
        expect(s.settings.databases).toEqual({ connection: 'main', migrationsFolder: 'm' });
        expect(s.settings['cache-redis']).toEqual({ connection: 'cache-redis', keyPrefix: 'p:' });
        expect(s.settings.messaging).toEqual({ database: 'none' });
        expect(s.settings.tasks).toEqual({ timeZone: 'UTC', database: 'none' });
        expect(s.settings['events-database']).toEqual({ database: 'main' });
        expect(s.upgraded).toEqual(DECLS.map((d) => d.id).sort());
        r.stop();
    });

    it('run twice changes nothing', async () => {
        const root = file('twice');
        const r = await rig(root, Object.fromEntries(DECLS.map((d) => [d.id, d.stored])));
        await runAll(r, root);
        const once = JSON.stringify(await state(r));
        await runAll(r, root);
        expect(JSON.stringify(await state(r))).toBe(once);
        r.stop();
    });

    it('two plugins that shared one old value share one connection and both keep it when another one appears', async () => {
        const shared = 'postgres://u:pw@h:5432/app';
        const two = [
            { id: 'databases', sections: [{ id: 'settings', title: 's', settings: databasesEntry.settings as never }] as QdConfigSectionDefinition[], stored: { dialect: 'postgres', connectionString: shared, name: 'main' } },
            { id: 'users-postgres', sections: [{ id: 'settings', title: 's', settings: usersPostgresEntry.settings as never }] as QdConfigSectionDefinition[], stored: { connectionString: shared } },
        ];
        const root = file('shared');
        const r = await rig(root, Object.fromEntries(two.map((d) => [d.id, d.stored])));
        (r.connections as unknown as { beginUpgrade?: () => void }).beginUpgrade?.();
        for (const d of two) {
            const provider = new QdStoredConfigProvider({ id: d.id, title: d.id, sections: JSON.parse(JSON.stringify(d.sections)) });
            await provider.attachStore(r.store);
            await upgradePluginSettings({ pluginId: d.id, provider, sections: d.sections, codeOptions: {}, connections: r.connections, secrets: r.secrets, dataDir: root, logger });
        }
        await (r.connections as unknown as { settleUpgrade?: () => Promise<void> }).settleUpgrade?.();
        const target = async (id: string) => String(((await r.store.read(id, 'settings')).values as Record<string, unknown>).connection);
        expect(await target('databases')).toBe('main');
        expect(await target('users-postgres')).toBe('main');
        expect(r.connections.resolve('main')?.connectionString).toBe(shared);
        await r.connections.create({ name: 'later-pg', type: 'postgres', settings: { host: 'later', database: 'd', username: 'u' } });
        expect(await target('databases')).toBe('main');
        expect(await target('users-postgres')).toBe('main');
        r.stop();
    });

    it('a stop after any single write, then a rerun, ends where an uninterrupted run ends', async () => {
        const stored = Object.fromEntries(DECLS.map((d) => [d.id, d.stored]));
        const ref = await rig(file('ref'), stored);
        let writes = 0;
        await runAll(ref, file('ref'), { wrap: async (_n, fn) => (writes++, fn()) });
        const want = JSON.stringify(await state(ref));
        ref.stop();
        expect(writes).toBeGreaterThan(4);
        for (let stopAt = 1; stopAt <= writes; stopAt++) {
            const root = file(`stop-${stopAt}`);
            const first = await rig(root, stored);
            const snapshot = file(`snap-${stopAt}`);
            let seen = 0;
            let kept: { settings: Record<string, Record<string, unknown>> } | undefined;
            await runAll(first, root, {
                wrap: async (_n, fn) => {
                    if (kept) throw new Error('process stopped');
                    const out = await fn();
                    if (++seen === stopAt) {
                        fs.cpSync(root, snapshot, { recursive: true });
                        kept = { settings: Object.fromEntries(await Promise.all(DECLS.map(async (d) => [d.id, (await first.store.read(d.id, 'settings')).values]))) };
                        throw new Error('process stopped');
                    }
                    return out;
                },
            }).catch(() => undefined);
            first.stop();
            expect(kept, `write ${stopAt} happened`).toBeDefined();
            // The process is gone: the folder is what the stop left (paths in the records still point at it)
            fs.rmSync(root, { recursive: true, force: true });
            fs.cpSync(snapshot, root, { recursive: true });
            const second = await rig(root, kept!.settings);
            await runAll(second, root);
            expect(JSON.stringify(await state(second)), `a stop after write ${stopAt}`).toBe(want);
            second.stop();
        }
    }, 120_000);
});
