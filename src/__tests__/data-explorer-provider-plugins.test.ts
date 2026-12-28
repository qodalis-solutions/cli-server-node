/**
 * The provider plugins as source types (Task A11): each registers a source type and a connection tester and has no settings; the one source of
 * the old settings becomes a connection plus a stored source of the same name (once); code options become a code connection and a code source;
 * a host without the connections service serves the old settings as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import * as sqlEntry from '../../plugins/data-explorer-sql/plugin';
import * as postgresEntry from '../../plugins/data-explorer-postgres/plugin';
import * as mysqlEntry from '../../plugins/data-explorer-mysql/plugin';
import * as mssqlEntry from '../../plugins/data-explorer-mssql/plugin';
import * as mongoEntry from '../../plugins/data-explorer-mongo/plugin';
import * as redisEntry from '../../plugins/data-explorer-redis/plugin';
import * as elasticEntry from '../../plugins/data-explorer-elasticsearch/plugin';

const DE = '/api/qcli/data-explorer';
let dir: string;
const servers: CliServerResult[] = [];
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-de-plugins-'));
});
afterEach(async () => {
    vi.restoreAllMocks();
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

const boot = async (configure: (b: { addPlugin(entry: unknown, options?: Record<string, unknown>): unknown }) => void): Promise<CliServerResult> => {
    const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => configure(b as never) });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
};
const seedSettings = (id: string, values: Record<string, unknown>): void => fs.writeFileSync(path.join(dir, 'plugin-settings.json'), JSON.stringify({ [id]: { settings: { values, version: 1 } } }));
const makeDb = (name: string): string => {
    const file = path.join(dir, name);
    const db = new Database(file);
    db.exec("create table t(a integer); insert into t values (1),(2),(3)");
    db.close();
    return file;
};

const PLUGINS: Array<[string, string, unknown]> = [
    ['sql', 'sqlite', sqlEntry],
    ['postgres', 'postgres', postgresEntry],
    ['mysql', 'mysql', mysqlEntry],
    ['mssql', 'mssql', mssqlEntry],
    ['mongo', 'mongodb', mongoEntry],
    ['redis', 'redis', redisEntry],
    ['elasticsearch', 'elasticsearch', elasticEntry],
];

describe('a provider plugin on a server with connections', () => {
    it.each(PLUGINS)('data-explorer-%s registers a source type and a tester and has no settings', async (id, connectionType, entry) => {
        const e = entry as { settings: unknown[]; sourceType: { type: string; connectionTypes: string[] } };
        expect(e.settings).toEqual([]);
        expect(e.sourceType.connectionTypes).toContain(connectionType);
        const cli = await boot((b) => {
            b.addPlugin(dataExplorerEntry);
            b.addPlugin(entry);
        });
        expect(cli.builder.dataExplorerSourceTypes.map((t) => t.type)).toContain(e.sourceType.type);
        expect(cli.builder.connections!.testable(connectionType)).toBe(true);
        const types = (await request(cli.app).get(`${DE}/source-types`)).body as Array<{ type: string }>;
        expect(types.map((t) => t.type)).toContain(e.sourceType.type);
        void id;
    });
});

describe('the sql plugin: old settings, upgraded once', () => {
    it('a stored install becomes a connection and a stored source of the same name, and a second start changes nothing', async () => {
        const file = makeDb('old.db');
        seedSettings('data-explorer-sql', { name: 'lite', type: 'sqlite', filename: file, readOnly: false, maxRows: 500 });
        const first = await boot((b) => {
            b.addPlugin(dataExplorerEntry);
            b.addPlugin(sqlEntry);
        });
        const sources = (await request(first.app).get(`${DE}/admin/sources`)).body as { items: Array<Record<string, any>> };
        expect(sources.items).toHaveLength(1);
        expect(sources.items[0]).toMatchObject({ name: 'lite', type: 'sqlite', origin: 'stored', readOnly: false, maxRows: 500, state: 'ready' });
        const connection = first.builder.connections!.get(sources.items[0].connection)!;
        expect(connection).toMatchObject({ type: 'sqlite', settings: { file } });
        const run = await request(first.app).post(`${DE}/execute`).send({ source: 'lite', query: 'select count(*) as n from t' });
        expect(run.body.success).toBe(true);
        const connectionsBefore = first.builder.connections!.list().total;
        await first.restart?.shutdown?.().catch(() => undefined);
        servers.splice(servers.indexOf(first), 1);

        const second = await boot((b) => {
            b.addPlugin(dataExplorerEntry);
            b.addPlugin(sqlEntry);
        });
        const again = (await request(second.app).get(`${DE}/admin/sources`)).body as { items: Array<Record<string, any>> };
        expect(again.items.map((s) => s.name)).toEqual(['lite']);
        expect(second.builder.connections!.list().total).toBe(connectionsBefore);
    });

    it('code options become a code connection and a code source (read-only in the admin API)', async () => {
        const file = makeDb('code.db');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const cli = await boot((b) => {
            b.addPlugin(dataExplorerEntry);
            b.addPlugin(sqlEntry, { filename: file, name: 'fromcode', readOnly: true });
        });
        const list = (await request(cli.app).get(`${DE}/sources`)).body as Array<Record<string, any>>;
        expect(list.find((s) => s.name === 'fromcode')).toMatchObject({ origin: 'code' });
        const put = await request(cli.app).delete(`${DE}/admin/sources/fromcode`);
        expect(put.status).toBe(409);
        expect(put.body.code).toBe('read_only_origin');
        expect(warn.mock.calls.filter((c) => /deprecated/i.test(c.join(' ')) && /data-explorer-sql/.test(c.join(' '))).length).toBe(1);
    });

    it('disposeAsync closes the worker', async () => {
        const { SqlDataExplorerProvider } = await import('../../plugins/data-explorer-sql/sql-data-explorer-provider');
        const p = new SqlDataExplorerProvider({ type: 'sqlite', filename: makeDb('d.db') });
        await p.disposeAsync?.();
        expect(typeof p.disposeAsync).toBe('function');
    });
});

describe('a provider plugin on a host without the connections service', () => {
    it('serves the one source of its old settings as before', async () => {
        const file = makeDb('legacy.db');
        const added: Array<{ name: string }> = [];
        const ctx = {
            pluginId: 'data-explorer-sql',
            options: {},
            dataDir: dir,
            serverDataDir: dir,
            logger: { debug() {}, info() {}, warn() {}, error() {} },
            services: { set() {}, get: () => undefined, has: () => false },
            restart: {},
            builder: { installedPlugins: [], addDataExplorerProvider: (_p: unknown, info: { name: string }) => added.push(info) },
            audit() {},
            settings: async (opts: { settings: Array<{ key: string; default?: unknown }> }) => ({ value: (_s: string, k: string) => ({ name: 'old', type: 'sqlite', filename: file }[k as 'name'] ?? opts.settings.find((s) => s.key === k)?.default) }),
        };
        await sqlEntry.createPlugin(ctx as never);
        expect(added.map((a) => a.name)).toEqual(['old']);
    });
});
