/**
 * Plugins mounted from code (`mountPlugin(builder.build())`) publish the shared services their entries publish
 * (`databases`, `messaging`, `content`, `reports`), so a plugin installed from the Plugin store finds them: the reports
 * plugin installed at runtime, with its `database` setting pointing at a database the host registered from code.
 */
import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import type { QdServerPluginRecord } from '@qodalis/server-abstractions';
import { QdDatabasesBuilder, sqliteConnection } from '../../plugins/databases/index';
import { QdMessagingBuilder } from '../../plugins/messaging/index';
import { QdContentBuilder } from '../../plugins/content/index';
import { QdReportsBuilder } from '../../plugins/reports/index';
import { createQdServer, type QdServerResult } from '../create-qd-server';

const ROOT = resolve(__dirname, '..', '..');
const V1 = '/api/v1/qd';
const dirs: string[] = [];
const servers: QdServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dataDir(): string {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qd-mounted-services-'));
    dirs.push(dir);
    return dir;
}

function server(dir: string): QdServerResult {
    const cli = createQdServer({ dataDir: dir, allowAnonymousAdmin: true });
    servers.push(cli);
    return cli;
}

describe('plugins mounted from code publish their shared services', () => {
    /** An installed copy of the reports plugin whose `database` setting names `marketplace`. */
    function installReports(dir: string): void {
        const pkgDir = join(ROOT, 'plugins', 'reports');
        const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
        const target = join(dir, 'server-plugins', 'node_modules', '@qodalis', 'server-plugin-reports');
        mkdirSync(target, { recursive: true });
        for (const f of ['package.json', 'dist']) cpSync(join(pkgDir, f), join(target, f), { recursive: true });
        const record: QdServerPluginRecord = { name: 'reports', package: '@qodalis/server-plugin-reports', version, integrity: 'sha512-test', installedAt: '2026-12-26T10:00:00.000Z', installedBy: 'admin' };
        writeFileSync(join(dir, 'server-plugins', 'installed.json'), JSON.stringify({ plugins: [record] }));
        // the plugin's `database` setting, as the Console saves it
        writeFileSync(join(dir, 'plugin-settings.json'), JSON.stringify({ reports: { settings: { values: { database: 'marketplace' }, version: 1 } } }));
    }
    const databasesPlugin = (db: Database.Database) => new QdDatabasesBuilder().addDatabase('marketplace', { connection: sqliteConnection(db) }).setConsoleDir(false).build();
    const later = () => new Promise((resolveTimer) => setTimeout(resolveTimer, 20));

    it('a reports plugin installed from the store uses a database the host mounted from code', async () => {
        const dir = dataDir();
        installReports(dir);
        const db = new Database(':memory:');
        const cli = server(dir);
        // the host mounts right after createQdServer returns, as the Plugin store does
        cli.mountPlugin(databasesPlugin(db));
        await cli.serverPlugins.ready();

        expect(cli.serverPlugins.states().find((s) => s.name === 'reports')).toMatchObject({ status: 'loaded', source: 'marketplace' });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'QdReport%'").all();
        expect(tables.length).toBeGreaterThan(0);
        const migrations = (await request(cli.app).get(`${V1}/databases/marketplace/migrations`)).body;
        expect(migrations.sources).toContain('qd-reports');
    });

    it('a host that awaits before it mounts holds the installed plugins back with autoLoad: false', async () => {
        const dir = dataDir();
        installReports(dir);
        const db = new Database(':memory:');
        const cli = createQdServer({ dataDir: dir, allowAnonymousAdmin: true, serverPlugins: { autoLoad: false } });
        servers.push(cli);
        await later();
        expect(cli.serverPlugins.states()).toEqual([]);
        cli.mountPlugin(databasesPlugin(db));
        await cli.serverPlugins.ready();

        expect(cli.serverPlugins.states().find((s) => s.name === 'reports')).toMatchObject({ status: 'loaded' });
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'QdReport%'").all().length).toBeGreaterThan(0);
        expect((await request(cli.app).get(`${V1}/databases/marketplace/migrations`)).body.sources).toContain('qd-reports');
    });

    it('without autoLoad: false the installed plugins load on the next turn, before a late mount (why the option exists)', async () => {
        const dir = dataDir();
        installReports(dir);
        const cli = server(dir);
        await later();
        cli.mountPlugin(databasesPlugin(new Database(':memory:')));
        await cli.serverPlugins.ready();
        expect(cli.serverPlugins.states().find((s) => s.name === 'reports')).toMatchObject({ status: 'failed' });
    });

    it('the databases service is published once, the first mount wins', () => {
        const cli = server(dataDir());
        const first = new QdDatabasesBuilder().addDatabase('a', { connection: sqliteConnection(new Database(':memory:')) }).setConsoleDir(false).build();
        cli.mountPlugin(first);
        expect(cli.builder.pluginServices.get('databases')).toBe(first.databases);
    });

    it('the messaging, content and reports services are published when their plugins are mounted', () => {
        const cli = server(dataDir());
        const messaging = new QdMessagingBuilder().build();
        const content = new QdContentBuilder().build();
        const reports = new QdReportsBuilder().build();
        cli.mountPlugin(messaging);
        cli.mountPlugin(content);
        cli.mountPlugin(reports);
        expect(cli.builder.pluginServices.get('messaging')).toBe(messaging.service);
        expect(cli.builder.pluginServices.get('content')).toBe(content.service);
        expect(cli.builder.pluginServices.get('reports')).toBe(reports.service);
    });
});
