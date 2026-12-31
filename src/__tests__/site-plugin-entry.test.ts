/**
 * The site plugin installed from its entry point (`builder.addPlugin`) next to the databases and jobs plugins: the tables in the database
 * of the databases plugin (`qd-site` migration source), the purge job, the shared service, uploads under the data folder, sites surviving a
 * restart, the console page, the builder's own pieces (job fallback timer, event bus, client rendering) and the package.json block.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import * as databasesEntry from '../../plugins/databases/plugin';
import * as jobsEntry from '../../plugins/jobs/plugin';
import * as siteEntry from '../../plugins/site/plugin';
import { QdSiteBuilder, SITE_TABLES, PURGE_JOB_ID } from '../../plugins/site/index';
import { createQdServer, type QdServerOptions, type QdServerResult } from '../create-qd-server';
import { QdDatabasesBuilder, sqliteConnection } from '@qodalis/server-plugin-databases';
import { expectedQodalisBlock } from '../../scripts/sync-plugin-config';
import { OsFileStorageProvider, InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { PNG, engine } from './site/site-test-helpers';

const ROOT = resolve(__dirname, '..', '..');
const V1 = '/api/v1/qd';
const dirs: string[] = [];
const servers: QdServerResult[] = [];
afterEach(() => {
    vi.useRealTimers();
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dataDir(): string {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qd-site-entry-'));
    dirs.push(dir);
    return dir;
}

async function start(dir: string, options: QdServerOptions = {}, siteOptions: Record<string, unknown> = { database: 'local' }): Promise<QdServerResult> {
    const cli = createQdServer({
        dataDir: dir,
        allowAnonymousAdmin: true,
        configure: (b) => {
            // The media of a site are files of Files: the storage is the data folder's `files` (it survives a restart)
            mkdirSync(join(dir, 'files'), { recursive: true });
            b.setFileStorageProvider(new OsFileStorageProvider({ allowedPaths: [join(dir, 'files')] }), {});
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'site.db', name: 'local' });
            b.addPlugin(jobsEntry);
            b.addPlugin(siteEntry, siteOptions);
        },
        ...options,
    });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

describe('site plugin entry', () => {
    it('loads after databases and jobs: SQLite tables, the purge job, the shared service, the installed listing', async () => {
        const cli = await start(dataDir());
        const states = cli.serverPlugins.states();
        expect(states.map((s) => [s.name, s.status])).toEqual([['databases', 'loaded'], ['jobs', 'loaded'], ['site', 'loaded']]);
        expect(states.find((s) => s.name === 'site')).toMatchObject({ package: '@qodalis/server-plugin-site', source: 'code' });
        expect(cli.builder.pluginServices.has('site')).toBe(false); // the whole service is not shared
        expect(cli.builder.pluginServices.has('site.blocks')).toBe(true);
        const migrations = (await request(cli.app).get(`${V1}/databases/local/migrations`)).body;
        expect(migrations.sources).toContain('qd-site');
        expect(migrations.migrations.find((m: any) => m.source === 'qd-site')).toMatchObject({ id: '1', status: 'applied' });
        const job = (await request(cli.app).get(`${V1}/jobs/${PURGE_JOB_ID}`)).body;
        expect(job).toMatchObject({ interval: '1h', group: 'site', tags: ['site'] });
        expect((await request(cli.app).get(`${V1}/site/info`)).body).toMatchObject({ render: 'server' });
    });

    it('keeps sites, pages, links and published versions across a restart; the uploaded file is a file of Files in the media folder of the site', async () => {
        const dir = dataDir();
        const first = await start(dir);
        const site = (await request(first.app).post(`${V1}/site/sites`).send({ name: 'Persistent', pathPrefix: '/p' })).body;
        const image = await request(first.app).post(`${V1}/site/sites/${site.id}/media`).field('alt', 'Pic').attach('file', PNG, 'pic.png');
        expect(image.status).toBe(201);
        expect((await request(first.app).post(`${V1}/site/sites/${site.id}/publish`).send({ publish: [site.homePageId] })).status).toBe(201);
        expect(image.body.path).toBe(`${realpathSync(join(dir, 'files'))}/site-media/persistent/pic.png`);
        expect(readdirSync(join(dir, 'files', 'site-media', 'persistent'))).toEqual(['pic.png']);
        first.eventSocketManager.dispose();

        const second = await start(dir);
        expect((await request(second.app).get(`${V1}/site/sites`)).body).toMatchObject({ total: 1, items: [{ name: 'Persistent', activeVersionId: expect.any(String) }] });
        expect((await request(second.app).get('/p')).status).toBe(200);
        const bytes = await request(second.app).get(image.body.url).buffer(true).parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        expect(Buffer.compare(bytes.body, PNG)).toBe(0);
    });

    it('the settings drive it: maxUploadMb and cacheSeconds', async () => {
        const dir = dataDir();
        const cli = await start(dir, {}, { database: 'local', maxUploadMb: 1, cacheSeconds: 7 });
        const site = (await request(cli.app).post(`${V1}/site/sites`).send({ name: 'S', pathPrefix: '/s' })).body;
        const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
        expect((await request(cli.app).post(`${V1}/site/sites/${site.id}/media`).field('alt', 'x').attach('file', big, 'big.png')).status).toBe(413);
        const ok = await request(cli.app).post(`${V1}/site/sites/${site.id}/media`).field('alt', 'x').attach('file', PNG, 'ok.png');
        expect(ok.status).toBe(201);
        expect(readdirSync(join(dir, 'files', 'site-media', 's'))).toEqual(['ok.png']);
        await request(cli.app).post(`${V1}/site/sites/${site.id}/publish`).send({ publish: [site.homePageId] });
        expect((await request(cli.app).get('/s')).headers['cache-control']).toBe('public, max-age=7');
    });

    it('without a database setting it is in memory; a named database that is not loaded fails the plugin with why', async () => {
        const dir = dataDir();
        const memory = createQdServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => { b.setFileStorageProvider(new InMemoryFileStorageProvider()); b.addPlugin(siteEntry); } });
        servers.push(memory);
        await memory.serverPlugins.ready();
        expect(memory.serverPlugins.states()[0]).toMatchObject({ name: 'site', status: 'loaded' });
        const site = await request(memory.app).post(`${V1}/site/sites`).send({ name: 'Mem', pathPrefix: '/mem' });
        expect(site.status).toBe(201);
        expect((await request(memory.app).post(`${V1}/site/sites/${site.body.id}/media`).field('alt', 'x').attach('file', PNG, 'a.png')).status).toBe(201);
        expect((await request(memory.app).get(`${V1}/capabilities`)).body.jobs).toBeUndefined();

        const failing = createQdServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => { b.setFileStorageProvider(new InMemoryFileStorageProvider()); b.addPlugin(siteEntry, { database: 'main' }); } });
        servers.push(failing);
        await failing.serverPlugins.ready();
        const [state] = failing.serverPlugins.states();
        expect(state.status).toBe('failed');
        expect(state.error).toContain('the databases plugin is not loaded');
    });

    it('configure(builder) adds to the same plugin (client rendering): /publish answers 409 render_on_client and /info says client', async () => {
        const cli = createQdServer({ dataDir: dataDir(), allowAnonymousAdmin: true, configure: (b) => { b.setFileStorageProvider(new InMemoryFileStorageProvider()); b.addPlugin(siteEntry, { configure: (sb: QdSiteBuilder) => sb.render('client') }); } });
        servers.push(cli);
        await cli.serverPlugins.ready();
        expect((await request(cli.app).get(`${V1}/site/info`)).body.render).toBe('client');
        const site = (await request(cli.app).post(`${V1}/site/sites`).send({ name: 'C', pathPrefix: '/c' })).body;
        const res = await request(cli.app).post(`${V1}/site/sites/${site.id}/publish`).send({ publish: [site.homePageId] });
        expect([res.status, res.body.code]).toEqual([409, 'render_on_client']);
        // the client path works: bundle then versions
        const { bundle, stamp } = (await request(cli.app).post(`${V1}/site/sites/${site.id}/bundle`).send({ publish: [site.homePageId] })).body;
        const built = engine.buildSite(bundle);
        const version = await request(cli.app).post(`${V1}/site/sites/${site.id}/versions`).send({ stamp, publish: [site.homePageId], files: built.files, routes: built.routes });
        expect(version.status).toBe(201);
        expect((await request(cli.app).get('/c')).status).toBe(200);
    });

    it('requires the filesystem plugin: without a file storage it does not load and says why', async () => {
        const cli = createQdServer({ dataDir: dataDir(), allowAnonymousAdmin: true, configure: (b) => b.addPlugin(siteEntry) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const [state] = cli.serverPlugins.states();
        expect(state).toMatchObject({ name: 'site', requires: { filesystem: '*' } });
        expect(state.status).not.toBe('loaded');
        expect(state.dependencies).toEqual([expect.objectContaining({ id: 'filesystem', status: expect.not.stringMatching(/^ok$/) })]);
    });

    it('its package.json qodalis block follows its entry; the entry is load order 60', () => {
        const pkg = JSON.parse(readFileSync(join(ROOT, 'plugins', 'site', 'package.json'), 'utf8'));
        expect(expectedQodalisBlock(pkg.qodalis, siteEntry as any)).toEqual(pkg.qodalis);
        expect(pkg.qodalis).toMatchObject({ kind: 'server', plugin: 'site', entry: './dist/plugin.js', order: 60 });
        expect(pkg.name).toBe('@qodalis/server-plugin-site');
        expect(siteEntry.order).toBe(60);
        const keys = pkg.qodalis.config.entries.map((e: any) => e.key);
        expect(keys).toEqual(['database', 'maxUploadMb', 'cacheSeconds', 'submissionsPerHour', 'submissionsPerFormPerHour', 'dataMaxRows', 'dataCacheSeconds', 'themeScripts', 'disabledBlockPacks', 'keepVersions']);
    });
});

describe('site builder', () => {
    it('useDatabase creates the Qd tables with the prefix of the database; the migration source is qd-site', async () => {
        const db = new Database(':memory:');
        const databases = new QdDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
        const plugin = new QdSiteBuilder().useDatabase(databases, 'main', { tablePrefix: 'Web' }).setConsoleDir(false).background(false).build();
        await plugin.ready;
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r: any) => r.name);
        expect(tables).toEqual([...SITE_TABLES.map((t) => `Web${t}`), 'QdMigrationRuns', 'QdMigrations'].sort());
        expect(SITE_TABLES).toHaveLength(17);
        expect(SITE_TABLES.every((t) => /^Site[A-Z]/.test(t))).toBe(true);
        const status = await databases.databases.database('main')!.status();
        expect(status.find((m) => m.source === 'qd-site')).toMatchObject({ id: '1', status: 'applied' });
        plugin.dispose();
        db.close();
    });

    it('an unknown database name is an error', () => {
        const databases = new QdDatabasesBuilder().build();
        expect(() => new QdSiteBuilder().useDatabase(databases, 'nope')).toThrow('unknown database: nope');
    });

    it('without a job scheduler the purge runs on a timer every hour (and stops on dispose); with one it registers the job', async () => {
        vi.useFakeTimers();
        const plugin = new QdSiteBuilder().setConsoleDir(false).build();
        const purge = vi.spyOn(plugin.service, 'purgeSubmissions').mockResolvedValue(0);
        vi.advanceTimersByTime(3_600_000 * 2 + 1);
        expect(purge).toHaveBeenCalledTimes(2);
        plugin.dispose();
        vi.advanceTimersByTime(3_600_000 * 3);
        expect(purge).toHaveBeenCalledTimes(2);

        const registered: Array<{ job: any; options: any }> = [];
        const withScheduler = new QdSiteBuilder().setConsoleDir(false).useJobs({ register: (job, options) => (registered.push({ job, options }), options.id!) } as any).build();
        expect(registered).toHaveLength(1);
        expect(registered[0].options).toMatchObject({ id: PURGE_JOB_ID, interval: '1h', group: 'site' });
        const ran: any = { properties: {}, discard: vi.fn() };
        await registered[0].job.executeAsync(ran);
        expect(ran.properties.removed).toBe(0);
        expect(ran.discard).toHaveBeenCalled();
        withScheduler.dispose();

        const off = new QdSiteBuilder().setConsoleDir(false).background(false).build();
        const never = vi.spyOn(off.service, 'purgeSubmissions');
        vi.advanceTimersByTime(3_600_000 * 3);
        expect(never).not.toHaveBeenCalled();
    });

    it('declares its events and the shared service; the event bus carries site:changed and site:published', async () => {
        const plugin = new QdSiteBuilder().setConsoleDir(false).background(false).build();
        expect(plugin.events.map((e) => [e.type, e.audience])).toEqual([
            ['site:changed', 'internal'],
            ['site:data-changed', 'internal'],
            ['site:published', { permission: 'site:read' }],
            ['site:action-pressed', { permission: 'site:edit' }],
            ['site:form-submitted', { permission: 'site:forms' }],
            ['site:submission-status-changed', { permission: 'site:forms' }],
            ['site:page-unpublished', { permission: 'site:read' }],
            ['site:publish-failed', { permission: 'site:read' }],
            ['site:media-added', { permission: 'site:read' }],
            ['site:page-not-found', { permission: 'site:read' }],
            ['site:page-saved', { permission: 'site:read' }],
            ['site:page-published', { permission: 'site:read' }],
            ['site:theme-applied', { permission: 'site:read' }],
            ['site:theme-installed', { permission: 'site:themes' }],
            ['site:theme-removed', { permission: 'site:themes' }],
            ['site:address-changed', { permission: 'site:read' }],
        ]);
        expect(plugin.shared).toEqual([{ name: 'site.blocks', value: plugin.service.blocks }]);
        expect(plugin.routePermissions).toEqual([{ path: '/api/v1/qd/site', read: 'site:read', write: 'site:read' }]);
        expect(plugin.publicRoutes).toEqual(['GET /api/qd/site/public/*']);
        expect(plugin.assetRoutes.map((r) => r.prefix)).toEqual(['/api/qd/site/public']);
        expect(plugin.consolePages).toEqual([]);
        expect(plugin.installedPlugin.id).toBe('@qodalis/server-plugin-site');
    });

    it('the Console page is listed when its build is there: group content, permission site:read, 11 titles', async () => {
        const dir = mkdtempSync(join(ROOT, 'node_modules', '.cache', 'qd-site-console-'));
        dirs.push(dir);
        const { writeFileSync } = await import('fs');
        writeFileSync(join(dir, 'extension.js'), 'export default {};');
        const plugin = new QdSiteBuilder().setConsoleDir(dir).background(false).build();
        expect(plugin.consolePages).toHaveLength(1);
        const page: any = plugin.consolePages[0];
        expect(page.prefix).toBe('/qd/modules/site');
        expect(page.extension).toMatchObject({ id: 'site', title: 'Site', group: 'content', permission: 'site:read', entry: expect.stringMatching(/^\/qd\/modules\/site\/extension\.js/) });
        expect(Object.keys(page.extension.titles).sort()).toEqual(['de', 'es', 'fr', 'it', 'ja', 'ko', 'pt', 'ro', 'ru', 'zh']);
        plugin.dispose();
    });
});
