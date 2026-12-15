/**
 * The content plugin installed from its entry point (`builder.addPlugin`) next to the databases and jobs plugins:
 * the tables in the database of the databases plugin (`qcli-content` migration source), the jobs, the server's
 * notifications, settings, and the content surviving a restart.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import * as databasesEntry from '../../plugins/databases/plugin';
import * as jobsEntry from '../../plugins/jobs/plugin';
import * as contentEntry from '../../plugins/content/plugin';
import { CliContentBuilder } from '../../plugins/content/index';
import { createCliServer, type CliServerOptions, type CliServerResult } from '../create-cli-server';
import { CliDatabasesBuilder, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import Database from 'better-sqlite3';
import { expectedQodalisBlock } from '../../scripts/sync-plugin-config';
import { readFileSync } from 'fs';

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
    const dir = mkdtempSync(join(base, 'qcli-content-entry-'));
    dirs.push(dir);
    return dir;
}

async function start(dir: string, options: CliServerOptions = {}): Promise<CliServerResult> {
    const cli = createCliServer({
        dataDir: dir,
        allowAnonymousAdmin: true,
        configure: (b) => {
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'content.db', name: 'local' });
            b.addPlugin(jobsEntry);
            b.addPlugin(contentEntry, {
                database: 'local',
                publicBaseUrl: 'https://example.com/blog',
                sources: [{ id: 'ecb', name: 'ECB', feedUrl: 'https://feeds.example/ecb.xml', intervalMinutes: 30 }],
            });
        },
        ...options,
    });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

describe('content plugin entry', () => {
    it('loads after databases and jobs: SQLite tables, jobs, shared service, installed listing', async () => {
        const dir = dataDir();
        const cli = await start(dir);
        const states = cli.serverPlugins.states();
        expect(states.map((s) => [s.name, s.status])).toEqual([['databases', 'loaded'], ['jobs', 'loaded'], ['content', 'loaded']]);
        expect(states.find((s) => s.name === 'content')).toMatchObject({ package: '@qodalis/cli-server-plugin-content', source: 'code' });
        expect(cli.builder.pluginServices.has('content')).toBe(true);
        // the tables belong to the migration source qcli-content, shown by the databases plugin
        const migrations = (await request(cli.app).get(`${V1}/databases/local/migrations`)).body;
        expect(migrations.sources).toContain('qcli-content');
        expect(migrations.migrations.find((m: any) => m.source === 'qcli-content')).toMatchObject({ id: '1', status: 'applied' });
        // jobs on the jobs plugin
        const jobs = (await request(cli.app).get(`${V1}/jobs`)).body.map((j: any) => j.id);
        expect(jobs).toEqual(expect.arrayContaining(['content-publish-scheduled', 'content-import:ecb']));
        const importJob = (await request(cli.app).get(`${V1}/jobs/content-import:ecb`)).body;
        expect(importJob).toMatchObject({ interval: '30m', group: 'content', tags: ['content', 'import'] });
        // the code source is in the database
        expect((await request(cli.app).get(`${V1}/content/sources/ecb`)).body).toMatchObject({ name: 'ECB', intervalMinutes: 30, requireApproval: true });
        // the Console's jobs filters are announced (jobs plugin loaded)
        expect((await request(cli.app).get(`${V1}/capabilities`)).body.jobs).toEqual({ filters: ['search', 'status', 'tag', 'group', 'runStatus', 'jobState'] });
        expect((await request(cli.app).get('/api/qcli/capabilities')).body.jobs.filters).toHaveLength(6);
    });

    it('keeps the content across a restart; the settings drive the feed; comments notify the moderators', async () => {
        const dir = dataDir();
        const first = await start(dir);
        const created = await request(first.app).post(`${V1}/content/articles`).send({ kind: 'article', title: 'Persistent', status: 'published' });
        expect(created.status).toBe(201);
        await request(first.app).put(`${V1}/content/settings`).send({ allowGuests: true });
        const posted = await request(first.app).post('/api/qcli/content/public/articles/persistent/comments').send({ body: 'hello', authorName: 'Guest' });
        expect(posted.status).toBe(201);
        const note = first.notifications.get(`content.comment.pending:${posted.body.id}`);
        expect(note).toMatchObject({ kind: 'content.comment.pending', requiredPermission: 'comments:moderate', link: '/content' });
        await request(first.app).post(`${V1}/content/comments/bulk`).send({ ids: [posted.body.id], action: 'approve' });
        expect(first.notifications.get(`content.comment.pending:${posted.body.id}`)).toBeUndefined();
        first.eventSocketManager.dispose();

        const second = await start(dir);
        const list = (await request(second.app).get('/api/qcli/content/public/articles')).body;
        expect(list.items.map((i: any) => [i.title, i.commentCount])).toEqual([['Persistent', 1]]);
        expect((await request(second.app).get(`${V1}/content/settings`)).body.allowGuests).toBe(true);
        const sitemap = (await request(second.app).get('/api/qcli/content/public/sitemap.xml')).text;
        expect(sitemap).toContain('https://example.com/blog/persistent');
    });

    it('without a database setting it is in memory; a named database that is not loaded fails the plugin with why', async () => {
        const dir = dataDir();
        const memory = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => b.addPlugin(contentEntry) });
        servers.push(memory);
        await memory.serverPlugins.ready();
        expect(memory.serverPlugins.states()[0]).toMatchObject({ name: 'content', status: 'loaded' });
        expect((await request(memory.app).post(`${V1}/content/articles`).send({ kind: 'article', title: 'In memory' })).status).toBe(201);
        expect((await request(memory.app).get(`${V1}/capabilities`)).body.jobs).toBeUndefined();

        const failing = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => b.addPlugin(contentEntry, { database: 'main' }) });
        servers.push(failing);
        await failing.serverPlugins.ready();
        const [state] = failing.serverPlugins.states();
        expect(state.status).toBe('failed');
        expect(state.error).toContain('the databases plugin is not loaded');
    });

    it('configure(builder) adds to the same plugin; a builder with the databases result works too', async () => {
        const db = new Database(':memory:');
        const databases = new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
        const plugin = new CliContentBuilder().useDatabase(databases, 'main', { tablePrefix: 'Blog' }).setConsoleDir(false).build();
        await plugin.ready;
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%' ORDER BY name").all().map((r: any) => r.name);
        expect(tables).toEqual(['BlogContentArticleCategories', 'BlogContentArticles', 'BlogContentCategories', 'BlogContentComments', 'BlogContentReports', 'BlogContentRevisions', 'BlogContentSettings', 'BlogContentSlugs', 'BlogContentSources', 'BlogContentTags', 'BlogContentTerms', 'QcliMigrationRuns', 'QcliMigrations']);
        // the history is the database's own: the host's migrations list shows the content source
        const status = await databases.databases.database('main')!.status();
        expect(status.find((m) => m.source === 'qcli-content')).toMatchObject({ id: '1', status: 'applied' });
        plugin.dispose();
        db.close();
    });

    it('its package.json qodalis block follows its entry', () => {
        const pkg = JSON.parse(readFileSync(join(ROOT, 'plugins', 'content', 'package.json'), 'utf8'));
        expect(expectedQodalisBlock(pkg.qodalis, contentEntry as any)).toEqual(pkg.qodalis);
    });
});
