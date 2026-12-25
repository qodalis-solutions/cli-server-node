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
import type { CliServerPluginRecord } from '@qodalis/cli-server-abstractions';
import { CliDatabasesBuilder, sqliteConnection } from '../../plugins/databases/index';
import { CliMessagingBuilder } from '../../plugins/messaging/index';
import { CliContentBuilder } from '../../plugins/content/index';
import { CliReportsBuilder } from '../../plugins/reports/index';
import { createCliServer, type CliServerResult } from '../create-cli-server';

const ROOT = resolve(__dirname, '..', '..');
const V1 = '/api/v1/qcli';
const dirs: string[] = [];
const servers: CliServerResult[] = [];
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
    const dir = mkdtempSync(join(base, 'qcli-mounted-services-'));
    dirs.push(dir);
    return dir;
}

function server(dir: string): CliServerResult {
    const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true });
    servers.push(cli);
    return cli;
}

describe('plugins mounted from code publish their shared services', () => {
    /** An installed copy of the reports plugin whose `database` setting names `marketplace`. */
    function installReports(dir: string): void {
        const pkgDir = join(ROOT, 'plugins', 'reports');
        const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
        const target = join(dir, 'server-plugins', 'node_modules', '@qodalis', 'cli-server-plugin-reports');
        mkdirSync(target, { recursive: true });
        for (const f of ['package.json', 'dist']) cpSync(join(pkgDir, f), join(target, f), { recursive: true });
        const record: CliServerPluginRecord = { name: 'reports', package: '@qodalis/cli-server-plugin-reports', version, integrity: 'sha512-test', installedAt: '2026-12-26T10:00:00.000Z', installedBy: 'admin' };
        writeFileSync(join(dir, 'server-plugins', 'installed.json'), JSON.stringify({ plugins: [record] }));
        // the plugin's `database` setting, as the Console saves it
        writeFileSync(join(dir, 'plugin-settings.json'), JSON.stringify({ reports: { settings: { values: { database: 'marketplace' }, version: 1 } } }));
    }
    const databasesPlugin = (db: Database.Database) => new CliDatabasesBuilder().addDatabase('marketplace', { connection: sqliteConnection(db) }).setConsoleDir(false).build();
    const later = () => new Promise((resolveTimer) => setTimeout(resolveTimer, 20));

    it('a reports plugin installed from the store uses a database the host mounted from code', async () => {
        const dir = dataDir();
        installReports(dir);
        const db = new Database(':memory:');
        const cli = server(dir);
        // the host mounts right after createCliServer returns, as the Plugin store does
        cli.mountPlugin(databasesPlugin(db));
        await cli.serverPlugins.ready();

        expect(cli.serverPlugins.states().find((s) => s.name === 'reports')).toMatchObject({ status: 'loaded', source: 'marketplace' });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'QcliReport%'").all();
        expect(tables.length).toBeGreaterThan(0);
        const migrations = (await request(cli.app).get(`${V1}/databases/marketplace/migrations`)).body;
        expect(migrations.sources).toContain('qcli-reports');
    });

    it('a host that awaits before it mounts holds the installed plugins back with autoLoad: false', async () => {
        const dir = dataDir();
        installReports(dir);
        const db = new Database(':memory:');
        const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, serverPlugins: { autoLoad: false } });
        servers.push(cli);
        await later();
        expect(cli.serverPlugins.states()).toEqual([]);
        cli.mountPlugin(databasesPlugin(db));
        await cli.serverPlugins.ready();

        expect(cli.serverPlugins.states().find((s) => s.name === 'reports')).toMatchObject({ status: 'loaded' });
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'QcliReport%'").all().length).toBeGreaterThan(0);
        expect((await request(cli.app).get(`${V1}/databases/marketplace/migrations`)).body.sources).toContain('qcli-reports');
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
        const first = new CliDatabasesBuilder().addDatabase('a', { connection: sqliteConnection(new Database(':memory:')) }).setConsoleDir(false).build();
        cli.mountPlugin(first);
        expect(cli.builder.pluginServices.get('databases')).toBe(first.databases);
    });

    it('the messaging, content and reports services are published when their plugins are mounted', () => {
        const cli = server(dataDir());
        const messaging = new CliMessagingBuilder().build();
        const content = new CliContentBuilder().build();
        const reports = new CliReportsBuilder().build();
        cli.mountPlugin(messaging);
        cli.mountPlugin(content);
        cli.mountPlugin(reports);
        expect(cli.builder.pluginServices.get('messaging')).toBe(messaging.service);
        expect(cli.builder.pluginServices.get('content')).toBe(content.service);
        expect(cli.builder.pluginServices.get('reports')).toBe(reports.service);
    });
});
