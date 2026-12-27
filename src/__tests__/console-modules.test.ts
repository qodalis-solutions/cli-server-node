/**
 * Console modules: the pages plugins serve themselves (`consoleModulePage`, a mounted plugin's
 * `consolePages`), served at `/qcli/modules/<id>` without a token, and registered as Console extensions
 * with the contract's fields (widgets, search) by the plugins that own their APIs.
 */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CliConsoleExtension,
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    consoleModuleIdentity,
    consoleModulePage,
    validateConsoleExtension,
} from '@qodalis/cli-server-abstractions';
import { InMemoryFileStorageProvider } from '@qodalis/cli-server-plugin-filesystem';
import { CliJobsBuilder } from '@qodalis/cli-server-plugin-jobs';
import { CliTasksBuilder } from '../../plugins/tasks/builder';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliAuditBuilder } from '../../plugins/audit/index';
import { CliUsersBuilder } from '../../plugins/users/index';
import { CliAdminBuilder } from '../../plugins/admin';

const V1 = '/api/v1/qcli';

const disposables: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
});

/** A fake module build: `extension.js` (and `extension.css`). */
function build(js = 'export default {};', css: string | null = '.x{}'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-module-'));
    fs.writeFileSync(path.join(dir, 'extension.js'), js);
    if (css !== null) fs.writeFileSync(path.join(dir, 'extension.css'), css);
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'logo.svg'), '<svg/>');
    disposables.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function dispose(cli: CliServerResult) {
    disposables.push(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
}

const TITLES = (extension: CliConsoleExtension) => Object.keys(extension.titles ?? {}).sort();
const LANGUAGES = ['de', 'es', 'fr', 'it', 'ja', 'ko', 'pt', 'ro', 'ru', 'zh'];

describe('consoleModulePage', () => {
    it('hashes the entry and styles and serves the files with no-cache, falling through for anything else', async () => {
        const dir = build();
        const page = consoleModulePage(dir, { id: 'jobs', title: 'Jobs' });
        expect(page.prefix).toBe('/qcli/modules/jobs');
        expect(page.extension.entry).toMatch(/^\/qcli\/modules\/jobs\/extension\.js\?v=[0-9a-f]{12}$/);
        expect(page.extension.styles).toEqual([expect.stringMatching(/^\/qcli\/modules\/jobs\/extension\.css\?v=[0-9a-f]{12}$/)]);
        // Another build, another hash
        expect(consoleModulePage(build('export default { mount() {} };'), { id: 'jobs', title: 'Jobs' }).extension.entry).not.toBe(page.extension.entry);
        expect(consoleModulePage(build(undefined, null), { id: 'x', title: 'X' }).extension.styles).toBeUndefined();

        const app = express();
        app.use(page.prefix, page.handler);
        app.use((_req, res) => void res.status(404).send('fallthrough'));

        const hash = new URL(page.extension.entry, 'http://x').searchParams.get('v');
        const js = await request(app).get(`/qcli/modules/jobs/extension.js?v=${hash}`);
        expect(js.status).toBe(200);
        expect(js.text).toBe('export default {};');
        expect(js.headers['content-type']).toMatch(/^text\/javascript/);
        // asked for with its content hash the entry never changes under that URL; without it the browser asks every time
        expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect((await request(app).get('/qcli/modules/jobs/extension.js')).headers['cache-control']).toBe('no-cache');
        // a hash that is not the file's (another build's URL reaching this copy) is never immutable
        expect((await request(app).get('/qcli/modules/jobs/extension.js?v=abc')).headers['cache-control']).toBe('no-cache');
        expect((await request(app).get('/qcli/modules/jobs/extension.css')).headers['content-type']).toMatch(/^text\/css/);
        expect((await request(app).get('/qcli/modules/jobs/assets/logo.svg')).headers['content-type']).toBe('image/svg+xml');
        const again = await request(app).get('/qcli/modules/jobs/extension.js').set('If-None-Match', js.headers.etag);
        expect(again.status).toBe(304);
        expect((await request(app).head('/qcli/modules/jobs/extension.js')).status).toBe(200);

        expect((await request(app).get('/qcli/modules/jobs/missing.js')).text).toBe('fallthrough');
        expect((await request(app).get('/qcli/modules/jobs/')).text).toBe('fallthrough');
        expect((await request(app).get('/qcli/modules/jobs/assets')).text).toBe('fallthrough');
        expect((await request(app).get('/qcli/modules/jobs/..%2f..%2fetc%2fpasswd')).text).toBe('fallthrough');
        expect((await request(app).post('/qcli/modules/jobs/extension.js')).text).toBe('fallthrough');
    });

    it('the package and version of a build: the banner of extension.js, else the npm package around dist; the info wins', () => {
        const banner = build('/*! @qodalis/cli-dashboard-module-jobs 1.0.0-beta.29 */\nexport default {};');
        const page = consoleModulePage(banner, { id: 'jobs', title: 'Jobs' });
        expect(page.extension).toMatchObject({ package: '@qodalis/cli-dashboard-module-jobs', version: '1.0.0-beta.29' });
        expect(validateConsoleExtension(page.extension)).toMatchObject({ package: '@qodalis/cli-dashboard-module-jobs', version: '1.0.0-beta.29' });
        expect(consoleModulePage(banner, { id: 'jobs', title: 'Jobs', version: '9.9.9' }).extension.version).toBe('9.9.9');
        // an npm package's dist
        const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-module-pkg-'));
        disposables.push(() => fs.rmSync(pkg, { recursive: true, force: true }));
        fs.mkdirSync(path.join(pkg, 'dist'));
        fs.writeFileSync(path.join(pkg, 'dist', 'extension.js'), 'export default {};');
        fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@qodalis/cli-dashboard-module-audit', version: '1.0.0-beta.28' }));
        expect(consoleModuleIdentity(path.join(pkg, 'dist'))).toEqual({ package: '@qodalis/cli-dashboard-module-audit', version: '1.0.0-beta.28' });
        // neither: nothing
        const plain = consoleModulePage(build(), { id: 'plain', title: 'Plain' }).extension;
        expect(plain.package).toBeUndefined();
        expect(plain.version).toBeUndefined();
        expect(() => validateConsoleExtension({ id: 'x', title: 'X', entry: '/x.js', package: 'Not A Package' })).toThrow('package must be an npm package name');
    });

    it('validates and keeps widgets and search', () => {
        const base = { id: 'jobs', title: 'Jobs', entry: '/x.js' };
        expect(validateConsoleExtension({ ...base, group: 'account' }).group).toBe('account');
        expect(validateConsoleExtension({ ...base, group: 'elsewhere' }).group).toBe('system');
        expect(validateConsoleExtension({ ...base, widgets: ['overview', 'palette', 'overview'], search: '/?q=' })).toEqual({
            ...base,
            widgets: ['overview', 'palette'],
            search: '/?q=',
        });
        expect(validateConsoleExtension({ ...base, widgets: [] })).toEqual(base);
        expect(() => validateConsoleExtension({ ...base, widgets: ['Over view'] })).toThrow('widgets must be');
        expect(() => validateConsoleExtension({ ...base, widgets: 'overview' as never })).toThrow('widgets must be');
        expect(() => validateConsoleExtension({ ...base, search: '?q=' })).toThrow('search must be');
        expect(() => validateConsoleExtension({ ...base, search: '//evil' })).toThrow('search must be');
        expect(() => validateConsoleExtension({ ...base, search: '/? q=' })).toThrow('search must be');
    });
});

describe('Console pages of the plugins', () => {
    it('tasks: the Tasks page in the operations group with the menu badge widget', () => {
        const [page] = new CliTasksBuilder().setConsoleDir(build()).build().consolePages;
        expect(page.prefix).toBe('/qcli/modules/tasks');
        expect(page.extension).toMatchObject({ id: 'tasks', title: 'Tasks', group: 'operations', order: 25, permission: 'tasks:use', search: '/list?q=', entry: expect.stringMatching(/^\/qcli\/modules\/tasks\/extension\.js\?v=/) });
        expect(page.extension.widgets).toEqual(['menu']);
        expect(TITLES(page.extension)).toEqual(LANGUAGES.slice().sort());
        expect(new CliTasksBuilder().setConsoleDir(false).build().consolePages).toEqual([]);
    });

    it('jobs: Jobs page with overview and palette widgets and search, or none', () => {
        const [page] = new CliJobsBuilder().setConsoleDir(build()).build().consolePages;
        expect(page.prefix).toBe('/qcli/modules/jobs');
        expect(page.extension).toMatchObject({
            id: 'jobs',
            title: 'Jobs',
            icon: '⏱',
            group: 'operations',
            order: 10,
            permission: 'jobs:read',
            widgets: ['overview', 'palette'],
            search: '/?q=',
        });
        expect(page.extension.titles?.ro).toBe('Joburi');
        expect(TITLES(page.extension)).toEqual(LANGUAGES);
        expect(new CliJobsBuilder().setConsoleDir(false).build().consolePages).toEqual([]);
    });

    it('audit: Audit page with search, or none', () => {
        const [page] = new CliAuditBuilder().setConsoleDir(build()).build().consolePages;
        expect(page.prefix).toBe('/qcli/modules/audit');
        expect(page.extension).toMatchObject({ id: 'audit', title: 'Audit', icon: '🛡', group: 'operations', order: 30, permission: 'audit:read', search: '/?q=' });
        expect(page.extension.widgets).toBeUndefined();
        expect(TITLES(page.extension)).toEqual(LANGUAGES);
        expect(new CliAuditBuilder().setConsoleDir(false).build().consolePages).toEqual([]);
    });

    it("users: Users, Account and API tokens pages and the Audit page of the audit plugin it serves; none in guard-only mode", async () => {
        const audit = new CliAuditBuilder().setConsoleDir(build()).build();
        const users = new CliUsersBuilder().setUsersConsoleDir(build('export const users = 1;')).setConsoleDir(build()).setAuditPlugin(audit).build(() => {});
        disposables.push(() => users.dispose());
        expect(users.consolePages.map((p) => p.extension.id)).toEqual(['users', 'account', 'tokens', 'audit']);
        const [usersPage, accountPage, tokensPage] = users.consolePages;
        expect(usersPage.prefix).toBe('/qcli/modules/users');
        expect(usersPage.extension).toMatchObject({ id: 'users', title: 'Users', icon: '👥', group: 'access', order: 5, permission: 'users:read', search: '/?q=' });
        expect(usersPage.extension.titles?.ro).toBe('Utilizatori');
        expect(usersPage.extension.entry).toMatch(/^\/qcli\/modules\/users\/extension\.js\?v=[0-9a-f]{12}$/);
        expect(TITLES(usersPage.extension)).toEqual(LANGUAGES);
        expect(accountPage.prefix).toBe('/qcli/modules/account');
        expect(accountPage.extension).toMatchObject({ id: 'account', title: 'Account', icon: '👤', group: 'account', order: 0 });
        expect(accountPage.extension.permission).toBeUndefined();
        expect(accountPage.extension.titles?.ru).toBe('Учётная запись');
        expect(accountPage.extension.entry).toMatch(/^\/qcli\/modules\/account\/extension\.js\?v=[0-9a-f]{12}$/);
        expect(accountPage.extension.styles).toEqual([expect.stringMatching(/^\/qcli\/modules\/account\/extension\.css\?v=/)]);
        expect(TITLES(accountPage.extension)).toEqual(LANGUAGES);
        // The extensions pass validation as they are (`account` is a known group)
        expect(validateConsoleExtension(accountPage.extension).group).toBe('account');
        expect(validateConsoleExtension(usersPage.extension)).toEqual(usersPage.extension);
        const tokens = tokensPage.extension;
        expect(tokens).toMatchObject({ id: 'tokens', title: 'API tokens', icon: '🔑', group: 'access', order: 10 });
        expect(tokens.permission).toBeUndefined();
        expect(tokens.titles?.ro).toBe('Tokenuri API');
        expect(TITLES(tokens)).toEqual(LANGUAGES);

        // One build served at both prefixes
        const app = express();
        for (const page of users.consolePages) app.use(page.prefix, page.handler);
        expect((await request(app).get('/qcli/modules/users/extension.js')).text).toBe('export const users = 1;');
        expect((await request(app).get('/qcli/modules/account/extension.js')).text).toBe('export const users = 1;');
        expect((await request(app).get('/qcli/modules/account/assets/logo.svg')).headers['content-type']).toBe('image/svg+xml');

        const none = new CliUsersBuilder()
            .setUsersConsoleDir(false)
            .setConsoleDir(false)
            .setAuditPlugin(new CliAuditBuilder().setConsoleDir(false).build())
            .build(() => {});
        disposables.push(() => none.dispose());
        expect(none.consolePages).toEqual([]);
        // A folder without a build: no Users or Account page
        const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-module-'));
        disposables.push(() => fs.rmSync(empty, { recursive: true, force: true }));
        const unbuilt = new CliUsersBuilder().setUsersConsoleDir(empty).setConsoleDir(build()).setAuditPlugin(new CliAuditBuilder().setConsoleDir(false).build()).build(() => {});
        disposables.push(() => unbuilt.dispose());
        expect(unbuilt.consolePages.map((p) => p.extension.id)).toEqual(['tokens']);
        const guard = new CliUsersBuilder().setGuardOnly(true).setUsersConsoleDir(build()).setConsoleDir(build()).setAuditPlugin(audit).build(() => {});
        disposables.push(() => guard.dispose());
        expect(guard.consolePages).toEqual([]);
    });

    it('users: Users and Account pages also when the host application signs users in', () => {
        const users = new CliUsersBuilder()
            .setAuthAdapter(() => null)
            .setUsersConsoleDir(build())
            .setConsoleDir(false)
            .setAuditPlugin(new CliAuditBuilder().setConsoleDir(false).build())
            .build(() => {});
        disposables.push(() => users.dispose());
        expect(users.consolePages.map((p) => p.extension.id)).toEqual(['users', 'account']);
    });

    it('core: Filesystem and Data explorer pages with their APIs, or none', async () => {
        const provider = {
            executeAsync: async () => ({ success: true, source: 'db', language: DataExplorerLanguage.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, columns: [], rows: [], rowCount: 0, truncated: false, executionTime: 0 }),
        };
        const cli = createCliServer({
            configure: (b) => {
                b.setFileStorageProvider(new InMemoryFileStorageProvider());
                b.addDataExplorerProvider(provider as never, { name: 'db', description: 'Db', language: DataExplorerLanguage.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table });
                b.setConsoleModuleDir('filesystem', build('export const fs = 1;'));
                b.setConsoleModuleDir('data-explorer', build('export const de = 1;'));
            },
        });
        dispose(cli);
        const byId = Object.fromEntries(cli.builder.consoleExtensions.map((e) => [e.id, e]));
        expect(byId.filesystem).toMatchObject({ title: 'Filesystem', icon: '📁', group: 'data', order: 10, permission: 'files:read' });
        expect(byId['data-explorer']).toMatchObject({ title: 'Data explorer', icon: '⛁', group: 'data', order: 15, permission: 'data:query' });
        expect(TITLES(byId.filesystem)).toEqual(LANGUAGES);
        expect(TITLES(byId['data-explorer'])).toEqual(LANGUAGES);
        expect((await request(cli.app).get('/qcli/modules/filesystem/extension.js')).text).toBe('export const fs = 1;');
        expect((await request(cli.app).get('/qcli/modules/data-explorer/extension.js')).text).toBe('export const de = 1;');

        const without = createCliServer({
            configure: (b) => {
                b.setFileStorageProvider(new InMemoryFileStorageProvider());
                b.setConsoleModuleDir('filesystem', false);
            },
        });
        dispose(without);
        expect(without.builder.consoleExtensions.map((e) => e.id)).not.toContain('filesystem');
        // No filesystem API, no page
        const bare = createCliServer({ configure: (b) => void b.setConsoleModuleDir('filesystem', build()) });
        dispose(bare);
        expect(bare.builder.consoleExtensions).toEqual([]);
    });

    it('a mounted plugin serves its pages to anyone on a protected server; the extensions list carries widgets and search', async () => {
        const cli = createCliServer();
        const users = new CliUsersBuilder()
            .setOptions({ defaultAdminPassword: 'root-pass-123', protectServer: true })
            .setUsersConsoleDir(false)
            .setConsoleDir(false)
            .setAuditPlugin(new CliAuditBuilder().setConsoleDir(false).build())
            .build(cli.eventBus);
        await users.ready;
        cli.mountPlugin(users);
        const jobs = new CliJobsBuilder().setConsoleDir(build('export default { jobs: true };')).build();
        cli.mountPlugin(jobs);
        const admin = new CliAdminBuilder().setAuthProvider(users.serverAuth).build({
            registry: cli.registry,
            eventSocketManager: cli.eventSocketManager,
            builder: cli.builder,
            broadcastFn: () => {},
        });
        cli.mountPlugin(admin);
        disposables.push(() => {
            admin.dispose();
            users.dispose();
            jobs.scheduler.stop();
        });
        dispose(cli);

        const js = await request(cli.app).get('/qcli/modules/jobs/extension.js');
        expect(js.status).toBe(200);
        expect(js.text).toBe('export default { jobs: true };');
        expect(js.headers['cache-control']).toBe('no-cache');
        expect((await request(cli.app).get(`${V1}/jobs`)).status).toBe(401);
        expect((await request(cli.app).get(`${V1}/console/extensions`)).status).toBe(401);

        const login = await request(cli.app).post(`${V1}/sessions`).send({ username: 'root', password: 'root-pass-123' });
        const res = await request(cli.app).get(`${V1}/console/extensions`).set('Authorization', `Bearer ${login.body.token}`);
        expect(res.status).toBe(200);
        expect(res.body.extensions).toEqual([
            expect.objectContaining({ id: 'jobs', widgets: ['overview', 'palette'], search: '/?q=', entry: expect.stringMatching(/^\/qcli\/modules\/jobs\/extension\.js\?v=/) }),
        ]);
    });
});
