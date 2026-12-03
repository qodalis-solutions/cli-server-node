/**
 * The Qodalis Console rename (spec 2026-12-02-qodalis-console-rename-design, section 3): everything that worked under
 * the old "dashboard" names keeps working next to the new ones. Old and new routes with the same protection, the
 * permission `dashboard:install` equivalent to `console:install` in every grant source, both events, the config
 * provider alias and the copy of values saved under the old id, the data folder move, both official package name
 * families, `consolePlugins` / `dashboardPlugins`, `consoleApi ?? dashboardApi`, `admin console` and its alias
 * `admin dashboard`, the plugin members under their old names, and every deprecated TypeScript alias (also compiled
 * by `typecheck/console-aliases.ts`).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createRequire } from 'module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as abstractions from '@qodalis/cli-server-abstractions';
import {
    CliCommandProcessor,
    InMemoryConfigStore,
    canonicalCliPermission,
    cliPermissionMatches,
    consoleModuleIdentity,
    consoleModulePackageNames,
    equivalentCliPermissions,
    findConsoleModule,
    findDashboardModule,
    hasCliPermission,
    officialConsoleModuleId,
    withCliPermissionAliases,
    type CliEvent,
    type CliProcessCommand,
} from '@qodalis/cli-server-abstractions';
import * as admin from '../../plugins/admin/index';
import {
    CliAdminBuilder,
    ConsoleMarketplace,
    UpdateChecker,
    consolePluginId,
    resolveConsolePluginsDir,
    sameConsolePlugin,
} from '../../plugins/admin/index';
import * as jobs from '../../plugins/jobs/index';
import * as audit from '../../plugins/audit/index';
import * as users from '../../plugins/users/index';
import * as databases from '../../plugins/databases/index';
import * as filesystem from '@qodalis/cli-server-plugin-filesystem';
import * as dataExplorer from '@qodalis/cli-server-plugin-data-explorer';
import { CliUsersBuilder, hasPermission as usersHasPermission, permissionMatches as usersPermissionMatches } from '../../plugins/users/index';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliBuilder } from '../extensions/cli-builder';
import { CliCommandRegistry } from '../services/cli-command-registry';
import { CliServerPermissions, authHasPermission, type CliServerAuthContext, type ICliServerAuth } from '../auth/cli-server-auth';
import { ANONYMOUS_ADMIN_PERMISSIONS, anonymousAdminRefusal } from '../auth/anonymous-admin';
import { runCommand, V1 } from './command-test-helpers';
import {
    BASE,
    FakeNet,
    JOBS,
    LEGACY_BASE,
    LEGACY_JOBS,
    MARKET,
    TICKETS,
    auth,
    cleanupMarketplaceHosts,
    start,
    startProtected,
    tempDir,
    trackHost,
    type Host,
} from './console-marketplace-test-helpers';

const CONFIG = `${V1}/config`;
const SETTINGS = { entries: [{ key: 'refreshSeconds', type: 'number', default: 30, validation: { min: 5, max: 3600 } }] };

const servers: CliServerResult[] = [];
const dirs: string[] = [];
const temp = (prefix = 'qcli-console-compat-') => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
};

afterEach(() => {
    cleanupMarketplaceHosts();
    for (const cli of servers.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    vi.restoreAllMocks();
});

const run = async (h: { cli: CliServerResult }, line: string, token?: string) => (await runCommand(h.cli, line, token)).text;

/** Both events a marketplace change publishes. */
function extensionEvents(h: Host): { current: CliEvent[]; legacy: CliEvent[] } {
    const current: CliEvent[] = [];
    const legacy: CliEvent[] = [];
    h.cli.eventBus.subscribe('console:extensions-changed', (e) => void current.push(e));
    h.cli.eventBus.subscribe('dashboard:extensions-changed', (e) => void legacy.push(e));
    return { current, legacy };
}

// ---------------------------------------------------------------------------------------------------- TS aliases

describe('deprecated TypeScript names: still exported, the same values', () => {
    it('abstractions', () => {
        expect(abstractions.validateDashboardExtension).toBe(abstractions.validateConsoleExtension);
        expect(abstractions.DASHBOARD_EXTENSION_GROUPS).toBe(abstractions.CONSOLE_EXTENSION_GROUPS);
        expect(abstractions.DASHBOARD_MODULES_PREFIX).toBe(abstractions.CONSOLE_MODULES_PREFIX);
        expect(abstractions.dashboardModuleIdentity).toBe(abstractions.consoleModuleIdentity);
        expect(abstractions.dashboardModulePage).toBe(abstractions.consoleModulePage);
        expect(abstractions.resolveDashboardModulePage).toBe(abstractions.resolveConsoleModulePage);
        expect(typeof abstractions.findDashboardModule).toBe('function');
        expect(abstractions.CONSOLE_INSTALL_PERMISSION).toBe('console:install');
        expect(abstractions.DASHBOARD_INSTALL_PERMISSION).toBe('dashboard:install');
        expect(() => abstractions.validateDashboardExtension({ id: 'Bad', title: 'x', entry: '/x.js' })).toThrow('invalid Console extension');
    });

    it('the admin plugin', () => {
        expect(admin.DashboardMarketplace).toBe(admin.ConsoleMarketplace);
        expect(admin.DashboardMarketplaceError).toBe(admin.ConsoleMarketplaceError);
        expect(admin.DashboardPluginsConfigProvider).toBe(admin.ConsolePluginsConfigProvider);
        expect(admin.createDashboardMarketplaceController).toBe(admin.createConsoleMarketplaceController);
        expect(admin.resolveDashboardDir).toBe(admin.resolveConsoleDir);
        expect(admin.DASHBOARD_API_VERSION).toBe(admin.CONSOLE_API_VERSION);
        expect(admin.DASHBOARD_PLUGIN_MAX_FILE_BYTES).toBe(admin.CONSOLE_PLUGIN_MAX_FILE_BYTES);
        expect(admin.DEFAULT_DASHBOARD_PLUGIN_CDNS).toBe(admin.DEFAULT_CONSOLE_PLUGIN_CDNS);
        expect(admin.compareDashboardPluginVersions).toBe(admin.compareConsolePluginVersions);
        expect(admin.dashboardPluginDirName).toBe(admin.consolePluginDirName);
        expect(admin.dashboardPluginId).toBe(admin.consolePluginId);
        expect(admin.isValidDashboardPluginName).toBe(admin.isValidConsolePluginName);
        expect(admin.isValidDashboardPluginVersion).toBe(admin.isValidConsolePluginVersion);
        expect(admin.parseDashboardPluginConfig).toBe(admin.parseConsolePluginConfig);
        expect(admin.validateDashboardPluginConfigValues).toBe(admin.validateConsolePluginConfigValues);
        expect(admin.DASHBOARD_PLUGIN_CONFIG_KEY).toBe(admin.CONSOLE_PLUGIN_CONFIG_KEY);
        expect(admin.DASHBOARD_PLUGIN_CONFIG_MAX_BYTES).toBe(admin.CONSOLE_PLUGIN_CONFIG_MAX_BYTES);
        expect(admin.DASHBOARD_PLUGIN_CONFIG_MAX_ENTRIES).toBe(admin.CONSOLE_PLUGIN_CONFIG_MAX_ENTRIES);
        expect(admin.DASHBOARD_PLUGIN_CONFIG_TYPES).toBe(admin.CONSOLE_PLUGIN_CONFIG_TYPES);
        // The old values of the renamed wire names: still in use next to the new ones
        expect(admin.CONSOLE_EXTENSIONS_CHANGED_EVENT).toBe('console:extensions-changed');
        expect(admin.DASHBOARD_EXTENSIONS_CHANGED_EVENT).toBe('dashboard:extensions-changed');
        expect(admin.CONSOLE_PLUGINS_CONFIG_PROVIDER_ID).toBe('console-plugins');
        expect(admin.DASHBOARD_PLUGINS_CONFIG_PROVIDER_ID).toBe('dashboard-plugins');
        expect(admin.CONSOLE_INSTALL_PERMISSION).toBe('console:install');
        expect(admin.DASHBOARD_INSTALL_PERMISSION).toBe('dashboard:install');
        expect(admin.DEFAULT_CONSOLE_PLUGINS_DIR).toBe(join('qcli-data', 'console-plugins'));
        expect(admin.DEFAULT_DASHBOARD_PLUGINS_DIR).toBe(join('qcli-data', 'dashboard-plugins'));
        expect(new admin.DashboardMarketplaceError(400, 'x')).toBeInstanceOf(admin.ConsoleMarketplaceError);
    });

    it('the plugins with Console pages', () => {
        expect(jobs.JOBS_DASHBOARD_MODULE).toBe(jobs.JOBS_CONSOLE_MODULE);
        expect(jobs.jobsDashboardPage).toBe(jobs.jobsConsolePage);
        expect(audit.AUDIT_DASHBOARD_MODULE).toBe(audit.AUDIT_CONSOLE_MODULE);
        expect(audit.auditDashboardPage).toBe(audit.auditConsolePage);
        expect(users.USERS_DASHBOARD_MODULE).toBe(users.USERS_CONSOLE_MODULE);
        expect(users.TOKENS_DASHBOARD_MODULE).toBe(users.TOKENS_CONSOLE_MODULE);
        expect(users.ACCOUNT_DASHBOARD_MODULE).toBe(users.ACCOUNT_CONSOLE_MODULE);
        expect(users.tokensDashboardPage).toBe(users.tokensConsolePage);
        expect(users.usersDashboardPages).toBe(users.usersConsolePages);
        expect(databases.DATABASES_DASHBOARD_MODULE).toBe(databases.DATABASES_CONSOLE_MODULE);
        expect(databases.DATABASES_DASHBOARD_PREFIX).toBe(databases.DATABASES_CONSOLE_PREFIX);
        expect(databases.databasesDashboardPage).toBe(databases.databasesConsolePage);
        expect(filesystem.FILESYSTEM_DASHBOARD_MODULE).toBe(filesystem.FILESYSTEM_CONSOLE_MODULE);
        expect(filesystem.filesystemDashboardPage).toBe(filesystem.filesystemConsolePage);
        expect(dataExplorer.DATA_EXPLORER_DASHBOARD_MODULE).toBe(dataExplorer.DATA_EXPLORER_CONSOLE_MODULE);
        expect(dataExplorer.dataExplorerDashboardPage).toBe(dataExplorer.dataExplorerConsolePage);
    });

    it('the builders: the old methods do what the new ones do', () => {
        const builder = new CliBuilder(new CliCommandRegistry());
        builder.addDashboardExtension({ id: 'billing', title: 'Billing', entry: '/billing/extension.js' });
        expect(builder.consoleExtensions.map((e) => e.id)).toEqual(['billing']);
        expect(builder.dashboardExtensions).toBe(builder.consoleExtensions);
        expect(builder.removeDashboardExtension('billing')).toBe(true);
        expect(builder.consoleExtensions).toEqual([]);
        builder.setDashboardModuleDir('filesystem', false);
        expect(builder.consoleModuleDir('filesystem')).toBe(false);
        expect(builder.dashboardModuleDir('filesystem')).toBe(false);

        const none = temp();
        expect(new jobs.CliJobsBuilder().setDashboardDir(none).build().consolePages).toEqual([]);
        expect(new audit.CliAuditBuilder().setDashboardDir(false).build().dashboardPages).toEqual([]);
        expect(new databases.CliDatabasesBuilder().setDashboardDir(false).build().consolePages).toEqual([]);
        const u = new CliUsersBuilder().setDashboardDir(false).setUsersDashboardDir(false).build();
        expect(u.consolePages.filter((p) => ['users', 'account', 'tokens'].includes(p.extension.id))).toEqual([]);
        expect(u.dashboardPages).toBe(u.consolePages);
        expect(new CliAdminBuilder().setDashboardDir(none)).toBeInstanceOf(CliAdminBuilder);
    });

    it('findDashboardModule looks in the old dashboard/ folder next to the plugin, findConsoleModule in console/', () => {
        const dir = temp();
        mkdirSync(join(dir, 'dashboard'));
        writeFileSync(join(dir, 'dashboard', 'extension.js'), '');
        expect(findDashboardModule(dir, '@acme/none')).toBe(join(dir, 'dashboard'));
        expect(findConsoleModule(dir, '@acme/none')).toBeUndefined();
        mkdirSync(join(dir, 'console'));
        writeFileSync(join(dir, 'console', 'extension.js'), '');
        expect(findConsoleModule(dir, '@acme/none')).toBe(join(dir, 'console'));
    });
});

// ---------------------------------------------------------------------------------------------------- routes

describe('routes: /console/... and the old /dashboard/... with the same protection', () => {
    it('extensions and the marketplace answer on both paths: 401 without sign-in, 403 without the permission', async () => {
        const h = await startProtected({
            viewer: ['admin:access'],
            oldInstaller: ['admin:access', 'dashboard:install'],
            newInstaller: ['admin:access', 'console:install'],
        });
        h.net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        const app = h.cli.app;

        for (const path of [`${V1}/console/extensions`, `${V1}/dashboard/extensions`, BASE, LEGACY_BASE, `${BASE}/plugins`, `${LEGACY_BASE}/plugins`, `${BASE}/installed`, `${LEGACY_BASE}/installed`]) {
            expect((await request(app).get(path)).status, path).toBe(401);
            expect((await request(app).get(path).set(auth(h.tokens.viewer))).status, path).toBe(200);
        }
        const newList = (await request(app).get(`${V1}/console/extensions`).set(auth(h.tokens.viewer))).body;
        expect((await request(app).get(`${V1}/dashboard/extensions`).set(auth(h.tokens.viewer))).body).toEqual(newList);
        expect((await request(app).get(LEGACY_BASE).set(auth(h.tokens.viewer))).body).toEqual({ marketplaceUrl: MARKET, install: 'verified', consoleApi: 1, dashboardApi: 1 });

        // Changes: 401 without sign-in, 403 naming console:install without either permission, on both paths
        for (const base of [BASE, LEGACY_BASE]) {
            expect((await request(app).post(`${base}/installed`).send({ name: TICKETS })).status).toBe(401);
            const refused = await request(app).post(`${base}/installed`).set(auth(h.tokens.viewer)).send({ name: TICKETS });
            expect(refused.status).toBe(403);
            expect(refused.body.error).toBe('forbidden: missing permission console:install');
            expect((await request(app).delete(`${base}/installed/${TICKETS}`).set(auth(h.tokens.viewer))).status).toBe(403);
        }

        // Either permission passes on either path
        expect((await request(app).post(`${LEGACY_BASE}/installed`).set(auth(h.tokens.newInstaller)).send({ name: TICKETS })).status).toBe(201);
        expect((await request(app).delete(`${BASE}/installed/${TICKETS}`).set(auth(h.tokens.oldInstaller))).status).toBe(200);
        expect((await request(app).post(`${BASE}/installed`).set(auth(h.tokens.oldInstaller)).send({ name: TICKETS })).status).toBe(201);
        expect((await request(app).put(`${LEGACY_BASE}/installed/${TICKETS}`).set(auth(h.tokens.oldInstaller)).send({})).status).toBe(200);
        expect((await request(app).delete(`${LEGACY_BASE}/installed/${TICKETS}`).set(auth(h.tokens.newInstaller))).status).toBe(200);
    });

    it('the route permissions list both paths with the same entries', () => {
        const a = new CliAdminBuilder().setCredentials('admin', 'pass').setJwtSecret('compat').build({
            registry: createCliServer().registry,
            eventSocketManager: createCliServer().eventSocketManager,
            builder: createCliServer().builder,
            broadcastFn: () => {},
        });
        a.dispose();
        const byPath = Object.fromEntries(a.routePermissions.map((p) => [p.path, { read: p.read, write: p.write }]));
        expect(byPath[`${V1}/console/marketplace`]).toEqual({ read: 'admin:access', write: 'console:install' });
        expect(byPath[`${V1}/dashboard/marketplace`]).toEqual(byPath[`${V1}/console/marketplace`]);
    });
});

// ---------------------------------------------------------------------------------------------------- permissions

describe('permissions: dashboard:install and console:install are the same', () => {
    it('matching: either name, any case, and the wildcard forms', () => {
        for (const granted of ['dashboard:install', 'console:install', 'Dashboard:Install', 'dashboard:*', 'console:*', '*:install', '*']) {
            for (const required of ['console:install', 'dashboard:install']) {
                expect(cliPermissionMatches(granted, required), `${granted} -> ${required}`).toBe(true);
                expect(usersPermissionMatches(granted, required), `users: ${granted} -> ${required}`).toBe(true);
            }
        }
        expect(cliPermissionMatches('dashboard:install', 'console:read')).toBe(false);
        expect(cliPermissionMatches('dashboard:*', 'config:write')).toBe(false);
        expect(hasCliPermission(['jobs:read', 'dashboard:install'], 'console:install')).toBe(true);
        expect(usersHasPermission(['console:*'], 'dashboard:install')).toBe(true);
        expect(canonicalCliPermission(' Dashboard:Install ')).toBe('console:install');
        expect(canonicalCliPermission('jobs:read')).toBe('jobs:read');
        expect(equivalentCliPermissions('console:install')).toEqual(['console:install', 'dashboard:install']);
        expect(equivalentCliPermissions('dashboard:*')).toEqual(['dashboard:*', 'console:*']);
        expect(equivalentCliPermissions('jobs:read')).toEqual(['jobs:read']);
        expect(withCliPermissionAliases(['jobs:read', 'dashboard:install', 'dashboard:*'])).toEqual(['jobs:read', 'dashboard:install', 'dashboard:*', 'console:install', 'console:*']);
        expect(withCliPermissionAliases(['console:install', 'dashboard:install'])).toEqual(['console:install', 'dashboard:install']);
    });

    it('the catalog lists console:install only; the deprecated constant keeps its value', async () => {
        const h = await startProtected({});
        const names = (await request(h.cli.app).get(`${V1}/permissions`).set(auth(h.tokens.root))).body.map((p: { name: string }) => p.name);
        expect(names).toContain('console:install');
        expect(names).not.toContain('dashboard:install');
        expect(CliServerPermissions.ConsoleInstall).toBe('console:install');
        expect(CliServerPermissions.DashboardInstall).toBe('dashboard:install');
    });

    it("users' groups: a group holding the old name (or dashboard:*) installs; the session lists console:install", async () => {
        const h = await startProtected({ old: ['admin:access', 'commands:execute', 'dashboard:install'], wild: ['admin:access', 'dashboard:*'] });
        h.net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.tokens.wild)).send({ name: TICKETS })).status).toBe(201);
        expect((await request(h.cli.app).delete(`${BASE}/installed/${TICKETS}`).set(auth(h.tokens.old))).status).toBe(200);
        // The terminal command checks console:install too
        expect(await run(h, `admin console install ${TICKETS}`, h.tokens.old)).toContain(`Installed ${TICKETS}@1.0.0`);

        const session = (await request(h.cli.app).get(`${V1}/sessions/current`).set(auth(h.tokens.old))).body;
        expect(session.permissions).toEqual(['admin:access', 'commands:execute', 'dashboard:install', 'console:install']);
        const wild = (await request(h.cli.app).get(`${V1}/sessions/current`).set(auth(h.tokens.wild))).body;
        expect(wild.permissions).toEqual(['admin:access', 'dashboard:*', 'console:*']);
    });

    it('API tokens: a token scoped to either name works for a user granted the other', async () => {
        const h = await startProtected({ old: ['admin:access', 'dashboard:install', 'tokens:read'] });
        h.net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        const create = async (permissions: string[]) => {
            const res = await request(h.cli.app).post(`${V1}/tokens`).set(auth(h.tokens.old)).send({ name: `t${permissions.length}${Math.random().toString(36).slice(2, 6)}`, permissions });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            return res.body.token as string;
        };
        const newScope = await create(['admin:access', 'console:install']);
        const oldScope = await create(['admin:access', 'dashboard:install']);
        const readOnly = await create(['admin:access']);
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(newScope)).send({ name: TICKETS })).status).toBe(201);
        expect((await request(h.cli.app).delete(`${LEGACY_BASE}/installed/${TICKETS}`).set(auth(oldScope))).status).toBe(200);
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(readOnly)).send({ name: TICKETS })).status).toBe(403);
    });

    it('the anonymous-admin set: both names refused without sign-in, under both command names', async () => {
        expect(ANONYMOUS_ADMIN_PERMISSIONS).toEqual(expect.arrayContaining(['console:install', 'dashboard:install']));
        expect(anonymousAdminRefusal(['dashboard:install'])).toContain('(dashboard:install)');
        expect(anonymousAdminRefusal(['console:install'])).toContain('(console:install)');
        const net = new FakeNet();
        net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        const h = await start({ net, allowAnonymousAdmin: false });
        for (const line of [`admin console install ${TICKETS}`, `admin dashboard install ${TICKETS}`]) {
            expect(await run(h, line)).toMatch(/^sign-in required: .*\(console:install\)/);
        }
        expect(await run(h, 'admin dashboard')).toMatch(/^No Console plugins installed/);
    });

    it("a host's auth adapter matching names exactly: a grant of either name passes a check for the other", async () => {
        class Needs extends CliCommandProcessor {
            constructor(
                readonly command: string,
                readonly requiredPermissions: string[],
            ) {
                super();
            }
            description = 'needs a permission';
            async handleAsync(_c: CliProcessCommand): Promise<string> {
                return 'ran';
            }
        }
        const hostAuth = (granted: string[]): ICliServerAuth => ({
            protectServer: true,
            handlesPath: () => false,
            authenticateRequest: async () => ({ userId: 'u', userName: 'host-user', permissions: granted }) as CliServerAuthContext,
            consumeTicket: async () => undefined,
            // Exact names, as a host's adapter might do
            hasPermission: (ctx, permission) => ctx.permissions.includes(permission),
        });
        for (const [granted, required] of [
            [['commands:execute', 'dashboard:install'], 'console:install'],
            [['commands:execute', 'console:install'], 'dashboard:install'],
        ] as const) {
            const cli = createCliServer({ auth: hostAuth([...granted]), configure: (b) => b.addProcessor(new Needs('needs', [required])).addProcessor(new Needs('other', ['jobs:manage'])) });
            servers.push(cli);
            expect((await request(cli.app).post(`${V1}/execute`).send({ command: 'needs' })).body.outputs?.[0]?.value, `${granted} -> ${required}`).toBe('ran');
            expect((await request(cli.app).post(`${V1}/execute`).send({ command: 'other' })).status).toBe(403);
        }
        const ctx = { userId: 'u', userName: 'u', permissions: ['dashboard:install'] } as CliServerAuthContext;
        const exact = { hasPermission: (c: CliServerAuthContext, p: string) => c.permissions.includes(p) };
        expect(authHasPermission(exact, ctx, 'console:install')).toBe(true);
        expect(authHasPermission(exact, ctx, 'jobs:read')).toBe(false);
    });
});

// ---------------------------------------------------------------------------------------------------- events

describe('events: console:extensions-changed and dashboard:extensions-changed', () => {
    it('install, update and remove publish both, with the same payload', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { versions: [{ version: '1.0.0' }, { version: '1.1.0' }] });
        const h = await start({ net });
        const { current, legacy } = extensionEvents(h);
        await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: TICKETS, version: '1.0.0' }).expect(201);
        await request(h.cli.app).put(`${BASE}/installed/${TICKETS}`).set(auth(h.token)).send({}).expect(200);
        await request(h.cli.app).delete(`${BASE}/installed/${TICKETS}`).set(auth(h.token)).expect(200);
        expect(current.map((e) => e.data.action)).toEqual(['install', 'update', 'remove']);
        expect(legacy.map((e) => e.data)).toEqual(current.map((e) => e.data));
        expect(current[1].data).toEqual({ action: 'update', name: TICKETS, version: '1.1.0', id: 'tickets', previousVersion: '1.0.0' });
        expect(current[0].audience).toEqual({ permission: 'admin:access' });
        expect(legacy[0].audience).toEqual({ permission: 'admin:access' });
        // The audit log uses the new event names
        expect(h.audit.map((a) => a.event)).toEqual(['console.plugin.install', 'console.plugin.update', 'console.plugin.remove']);
    });
});

// ---------------------------------------------------------------------------------------------------- config provider

describe('config provider: console-plugins, found under its old id dashboard-plugins', () => {
    it('REST, the config command and config:changed', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { title: 'Tickets', versions: [{ version: '1.0.0', config: SETTINGS }] });
        const h = await start({ net });
        await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: TICKETS }).expect(201);
        const changed: CliEvent[] = [];
        h.cli.eventBus.subscribe('config:changed', (e) => void changed.push(e));

        const viaOld = (await request(h.cli.app).get(`${CONFIG}/dashboard-plugins`).set(auth(h.token))).body;
        expect(viaOld.id).toBe('console-plugins');
        expect(viaOld.title).toBe('Console plugins');
        expect(viaOld).toEqual((await request(h.cli.app).get(`${CONFIG}/console-plugins`).set(auth(h.token))).body);
        const list = (await request(h.cli.app).get(CONFIG).set(auth(h.token))).body.providers.map((p: { id: string }) => p.id);
        expect(list).toContain('console-plugins');
        expect(list).not.toContain('dashboard-plugins');

        const patched = await request(h.cli.app).patch(`${CONFIG}/dashboard-plugins/tickets`).set(auth(h.token)).send({ changes: { refreshSeconds: 45 } });
        expect(patched.status).toBe(200);
        expect(await run(h, 'config set dashboard-plugins.tickets.refreshSeconds 90')).toContain('refreshSeconds = 90');
        expect(await run(h, 'config get dashboard-plugins.tickets')).toContain('console-plugins.tickets  Tickets');
        expect((await request(h.cli.app).get(`${BASE}/installed/${TICKETS}/config`).set(auth(h.token))).body.values).toEqual({ refreshSeconds: 90 });
        expect(await run(h, 'config reset dashboard-plugins.tickets.refreshSeconds')).toContain('refreshSeconds');
        expect(changed.length).toBe(3);
        expect(changed.every((e) => e.data.provider === 'console-plugins')).toBe(true);
    });

    it("the host's store set for the old id is the provider's store", async () => {
        const store = new InMemoryConfigStore();
        const net = new FakeNet();
        net.publish(TICKETS, { title: 'Tickets', versions: [{ version: '1.0.0', config: SETTINGS }] });
        const h = await start({ net, config: { stores: { 'dashboard-plugins': store } } });
        await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: TICKETS, config: { refreshSeconds: 60 } }).expect(201);
        expect((await store.read('console-plugins', 'tickets')).values).toEqual({ refreshSeconds: 60 });
    });

    it('values saved under dashboard-plugins are copied to console-plugins once (old values left in place)', async () => {
        const store = new InMemoryConfigStore();
        const net = new FakeNet();
        net.publish(TICKETS, { title: 'Tickets', versions: [{ version: '1.0.0', config: SETTINGS }] });
        const dir = tempDir();
        const first = await start({ net, dir, config: { store } });
        await request(first.cli.app).post(`${BASE}/installed`).set(auth(first.token)).send({ name: TICKETS }).expect(201);
        // As a server before the rename saved them
        await store.write('dashboard-plugins', 'tickets', { refreshSeconds: 120 });
        expect((await store.read('console-plugins', 'tickets')).version).toBe(0);

        const log = vi.spyOn(console, 'log');
        const second = await start({ net, dir, config: { store } });
        await second.cli.config.ready();
        expect((await request(second.cli.app).get(`${BASE}/installed/${TICKETS}/config`).set(auth(second.token))).body.values).toEqual({ refreshSeconds: 120 });
        expect((await store.read('console-plugins', 'tickets')).values).toEqual({ refreshSeconds: 120 });
        expect((await store.read('dashboard-plugins', 'tickets')).values).toEqual({ refreshSeconds: 120 });
        expect(log.mock.calls.some((c) => String(c[0]) === '[qcli-admin] copied the settings of Console plugin tickets from dashboard-plugins to console-plugins')).toBe(true);

        // Reset under the new id: not copied again at the next start
        expect(await run(second, 'config reset console-plugins.tickets.refreshSeconds')).toContain('refreshSeconds');
        const third = await start({ net, dir, config: { store } });
        await third.cli.config.ready();
        expect((await request(third.cli.app).get(`${BASE}/installed/${TICKETS}/config`).set(auth(third.token))).body.values).toEqual({ refreshSeconds: 30 });
    });
});

// ---------------------------------------------------------------------------------------------------- data folder

describe('data folder: <dataDir>/dashboard-plugins moves to <dataDir>/console-plugins', () => {
    const quiet = { log: vi.fn(), warn: vi.fn() };

    it('fresh: the new folder, nothing created', () => {
        const dataDir = temp();
        expect(resolveConsolePluginsDir(dataDir, quiet)).toBe(join(dataDir, 'console-plugins'));
        expect(existsSync(join(dataDir, 'console-plugins'))).toBe(false);
    });

    it('only the old folder: renamed, with one log line', () => {
        const dataDir = temp();
        mkdirSync(join(dataDir, 'dashboard-plugins'));
        writeFileSync(join(dataDir, 'dashboard-plugins', 'installed.json'), '{"plugins":[]}');
        const log = { log: vi.fn(), warn: vi.fn() };
        expect(resolveConsolePluginsDir(dataDir, log)).toBe(join(dataDir, 'console-plugins'));
        expect(readFileSync(join(dataDir, 'console-plugins', 'installed.json'), 'utf8')).toBe('{"plugins":[]}');
        expect(existsSync(join(dataDir, 'dashboard-plugins'))).toBe(false);
        expect(log.log.mock.calls).toEqual([[`[qcli-admin] moved the Console plugins folder ${join(dataDir, 'dashboard-plugins')} to ${join(dataDir, 'console-plugins')}`]]);
    });

    it('both folders: the new one is used, the old one left alone', () => {
        const dataDir = temp();
        mkdirSync(join(dataDir, 'dashboard-plugins'));
        mkdirSync(join(dataDir, 'console-plugins'));
        expect(resolveConsolePluginsDir(dataDir, quiet)).toBe(join(dataDir, 'console-plugins'));
        expect(existsSync(join(dataDir, 'dashboard-plugins'))).toBe(true);
    });

    it('a server started on a data directory of the old version loads its installed plugins from the moved folder', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { title: 'Tickets', versions: [{ version: '1.0.0' }] });
        const dataDir = temp();
        const boot = async () => {
            const cli = createCliServer({ dataDir, allowAnonymousAdmin: true, notifications: { file: false } });
            const a = new CliAdminBuilder()
                .setCredentials('admin', 'pass')
                .setJwtSecret('compat')
                .setMarketplace({ url: MARKET, fetch: net.fetch })
                .build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, executor: cli.executor, broadcastFn: () => {} });
            a.logBuffer.restoreConsole();
            a.statusSampler.stop();
            cli.mountPlugin(a);
            const token = (await request(cli.app).post(`${V1}/auth/login`).send({ username: 'admin', password: 'pass' })).body.token as string;
            trackHost({ cli, admin: a, dir: '', net, audit: [], events: [], token });
            return { cli, token };
        };
        const first = await boot();
        await request(first.cli.app).post(`${BASE}/installed`).set(auth(first.token)).send({ name: TICKETS }).expect(201);
        // What the old version left: the same files under the old folder name
        renameSync(join(dataDir, 'console-plugins'), join(dataDir, 'dashboard-plugins'));

        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const second = await boot();
        expect(existsSync(join(dataDir, 'console-plugins', 'installed.json'))).toBe(true);
        expect(existsSync(join(dataDir, 'dashboard-plugins'))).toBe(false);
        const ids = (await request(second.cli.app).get(`${V1}/console/extensions`).set(auth(second.token))).body.extensions.map((e: { id: string }) => e.id);
        expect(ids).toContain('tickets');
        expect((await request(second.cli.app).get('/qcli/modules/tickets/extension.js')).status).toBe(200);
    });

    it('an explicit dir is used as given, even one named dashboard-plugins', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        const explicit = join(temp(), 'dashboard-plugins');
        const h = await start({ net, dir: explicit });
        await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: TICKETS }).expect(201);
        expect(existsSync(join(explicit, 'installed.json'))).toBe(true);
        expect(h.admin.marketplace!.dir).toBe(explicit);
    });
});

// ---------------------------------------------------------------------------------------------------- package names

describe('official module packages: @qodalis/console-module-<id> and @qodalis/cli-dashboard-module-<id>', () => {
    it('id derivation and official detection', () => {
        for (const name of [JOBS, LEGACY_JOBS]) {
            expect(officialConsoleModuleId(name)).toBe('jobs');
            expect(consolePluginId(name, 'other-id')).toBe('jobs');
        }
        expect(officialConsoleModuleId('@acme/console-module-jobs')).toBeUndefined();
        expect(consolePluginId('@acme/console-module-tickets')).toBe('tickets');
        expect(consolePluginId('@acme/console-plugin-tickets')).toBe('tickets');
        expect(consolePluginId('@acme/cli-dashboard-tickets')).toBe('tickets');
        expect(consoleModulePackageNames('jobs')).toEqual([JOBS, LEGACY_JOBS]);
        expect(sameConsolePlugin(JOBS, LEGACY_JOBS)).toBe(true);
        expect(sameConsolePlugin(LEGACY_JOBS, JOBS)).toBe(true);
        expect(sameConsolePlugin(JOBS, '@qodalis/console-module-audit')).toBe(false);
        expect(sameConsolePlugin('@acme/a', '@acme/b')).toBe(false);
    });

    it('module lookup: the installed package under the new name first, else the old one; identity from either', () => {
        const root = realpathSync(temp());
        const install = (name: string, version: string) => {
            const dir = join(root, 'node_modules', ...name.split('/'));
            mkdirSync(join(dir, 'dist'), { recursive: true });
            writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
            writeFileSync(join(dir, 'dist', 'extension.js'), 'export default {};');
            return join(dir, 'dist');
        };
        const req = createRequire(join(root, 'index.js'));
        const legacy = install(LEGACY_JOBS, '1.0.0');
        expect(findConsoleModule(join(root, 'plugin'), JOBS, req)).toBe(legacy);
        expect(findConsoleModule(join(root, 'plugin'), LEGACY_JOBS, req)).toBe(legacy);
        expect(consoleModuleIdentity(legacy)).toEqual({ package: LEGACY_JOBS, version: '1.0.0' });
        const current = install(JOBS, '2.0.0');
        expect(findConsoleModule(join(root, 'plugin'), JOBS, req)).toBe(current);
        expect(findConsoleModule(join(root, 'plugin'), LEGACY_JOBS, req)).toBe(current);
        expect(consoleModuleIdentity(current)).toEqual({ package: JOBS, version: '2.0.0' });
    });

    it('a page added in code from either package name is "added in code" for both names', async () => {
        const net = new FakeNet();
        net.publish(JOBS, { title: 'Jobs', aliases: [LEGACY_JOBS], versions: [{ version: '1.0.0' }] });
        const h = await start({
            net,
            configure: (cli) => cli.builder.addConsoleExtension({ id: 'jobs', title: 'Jobs', entry: '/qcli/modules/jobs/extension.js', package: LEGACY_JOBS, version: '1.0.0' }),
        });
        const item = (await request(h.cli.app).get(`${BASE}/plugins`).set(auth(h.token))).body.items.find((i: { name: string }) => i.name === JOBS);
        expect(item.installed).toEqual({ version: '1.0.0', source: 'code' });
        const refused = await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: JOBS });
        expect(refused.status).toBe(409);
        expect(refused.body.error).toMatch(/^already added in code/);
    });

    it('a record under the old name is offered the update to the new package; updating replaces the record and folder (same id)', async () => {
        const net = new FakeNet();
        // What an older marketplace listed: the old name
        net.publish(LEGACY_JOBS, { title: 'Jobs', versions: [{ version: '1.0.0' }] });
        const h = await start({ net });
        await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: LEGACY_JOBS }).expect(201);
        expect(existsSync(join(h.dir, '@qodalis+cli-dashboard-module-jobs', '1.0.0', 'extension.js'))).toBe(true);

        // The marketplace now: the new name, the old one an alias, the same version
        net.plugins.delete(LEGACY_JOBS);
        net.publish(JOBS, { title: 'Jobs', aliases: [LEGACY_JOBS], versions: [{ version: '1.0.0' }] });
        const installed = (await request(h.cli.app).get(`${BASE}/installed`).set(auth(h.token))).body;
        expect(installed).toEqual([expect.objectContaining({ name: LEGACY_JOBS, version: '1.0.0', id: 'jobs', updateAvailable: true })]);
        const item = (await request(h.cli.app).get(`${BASE}/plugins`).set(auth(h.token))).body.items.find((i: { name: string }) => i.name === JOBS);
        expect(item).toMatchObject({ installed: { version: '1.0.0', source: 'marketplace' }, updateAvailable: true });
        // Installing the new name while the old one is installed: it is the same plugin
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: JOBS })).body).toEqual({ error: `already installed: ${LEGACY_JOBS}@1.0.0` });
        // The update checker offers it
        const checked = (await request(h.cli.app).post(`${V1}/updates/check`).set(auth(h.token)).expect(200)).body;
        expect(checked.consolePlugins).toEqual([expect.objectContaining({ kind: 'dashboard', name: JOBS, current: '1.0.0', latest: '1.0.0', source: 'marketplace' })]);

        const { current } = extensionEvents(h);
        const updated = await request(h.cli.app).put(`${BASE}/installed/${encodeURIComponent(LEGACY_JOBS)}`).set(auth(h.token)).send({});
        expect(updated.status).toBe(200);
        expect(updated.body).toMatchObject({ name: JOBS, version: '1.0.0', id: 'jobs' });
        expect(existsSync(join(h.dir, '@qodalis+cli-dashboard-module-jobs'))).toBe(false);
        expect(existsSync(join(h.dir, '@qodalis+console-module-jobs', '1.0.0', 'extension.js'))).toBe(true);
        expect(JSON.parse(readFileSync(join(h.dir, 'installed.json'), 'utf8')).plugins.map((p: { name: string; id: string }) => [p.name, p.id])).toEqual([[JOBS, 'jobs']]);
        expect(current.map((e) => e.data)).toEqual([{ action: 'update', name: JOBS, version: '1.0.0', id: 'jobs', previousVersion: '1.0.0' }]);
        expect((await request(h.cli.app).get(`${BASE}/installed`).set(auth(h.token))).body).toEqual([expect.objectContaining({ name: JOBS, updateAvailable: false })]);
        expect((await request(h.cli.app).get(`${V1}/updates`).set(auth(h.token))).body.consolePlugins).toEqual([]);
        expect((await request(h.cli.app).get('/qcli/modules/jobs/extension.js')).status).toBe(200);
        // Either name finds it now
        expect((await request(h.cli.app).get(`${BASE}/installed/${encodeURIComponent(LEGACY_JOBS)}/config`).set(auth(h.token))).status).toBe(200);
    });
});

// ---------------------------------------------------------------------------------------------------- updates, API, kind

describe('updates: consolePlugins and its old name dashboardPlugins', () => {
    it('both lists in the result, the same items; a file written before the rename is read', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        const h = await start({ net });
        await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: TICKETS }).expect(201);
        net.publish(TICKETS, { versions: [{ version: '1.0.0' }, { version: '1.1.0' }] });
        const checked = (await request(h.cli.app).post(`${V1}/updates/check`).set(auth(h.token)).expect(200)).body;
        expect(checked.consolePlugins).toHaveLength(1);
        expect(checked.dashboardPlugins).toEqual(checked.consolePlugins);

        const dir = temp();
        const file = join(dir, 'updates.json');
        const item = { kind: 'dashboard', name: TICKETS, package: TICKETS, title: 'T', current: '1.0.0', latest: '1.1.0', source: 'marketplace', updateAvailable: true, canUpdate: true };
        writeFileSync(file, JSON.stringify({ checkedAt: '2026-11-30T00:00:00.000Z', server: null, dashboardPlugins: [item], serverPlugins: [], codePlugins: [] }));
        const checker = new UpdateChecker({ serverVersion: () => null, npmRegistry: 'https://registry.test', fetch: net.fetch, file });
        const result = checker.result();
        expect(result.consolePlugins).toEqual([item]);
        expect(result.dashboardPlugins).toEqual([item]);
        expect(result.count).toBe(1);
    });

    it('the deps under the old name: dashboard', () => {
        const market = new ConsoleMarketplace({ url: MARKET, dir: temp(), fetch: new FakeNet().fetch }, { extensions: { list: () => [], add: () => {}, remove: () => false }, serverPlugins: () => [] });
        const checker = new UpdateChecker({ dashboard: market, serverVersion: () => null, npmRegistry: 'https://registry.test', fetch: new FakeNet().fetch });
        expect((checker as unknown as { consoleMarketplace: ConsoleMarketplace }).consoleMarketplace).toBe(market);
    });
});

describe('the Console API: consoleApi ?? dashboardApi; kind console accepted', () => {
    it('consoleApi wins over dashboardApi; dashboardApi alone still counts', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { versions: [{ version: '1.0.0', consoleApi: 2, dashboardApi: 1 }] });
        net.publish('@acme/cli-dashboard-reports', { versions: [{ version: '1.0.0', consoleApi: 1, dashboardApi: 2 }] });
        net.publish('@acme/cli-dashboard-legacy', { versions: [{ version: '1.0.0', dashboardApi: 2 }] });
        const h = await start({ net });
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: TICKETS })).body).toEqual({ error: 'needs Console API 2' });
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: '@acme/cli-dashboard-reports' })).status).toBe(201);
        expect((await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: '@acme/cli-dashboard-legacy' })).body).toEqual({ error: 'needs Console API 2' });
        // The server asks the marketplace with the old query, which every marketplace understands
        expect(net.calls.some((c) => c.includes('/plugins?') && c.includes('kind=dashboard') && c.includes('dashboardApi=1'))).toBe(false);
        await request(h.cli.app).get(`${BASE}/plugins`).set(auth(h.token)).expect(200);
        expect(net.calls.some((c) => c.includes('/plugins?') && c.includes('kind=dashboard') && c.includes('dashboardApi=1'))).toBe(true);
    });

    it('a record of kind console is a Console plugin', async () => {
        const net = new FakeNet();
        net.ignoresKind = true;
        net.publish('@acme/console-plugin-notes', { kind: 'console', versions: [{ version: '1.0.0' }] });
        net.publish('weather', { kind: 'server', versions: [{ version: '1.0.0' }] });
        const h = await start({ net });
        const items = (await request(h.cli.app).get(`${BASE}/plugins`).set(auth(h.token))).body.items.map((i: { name: string }) => i.name);
        expect(items).toEqual(['@acme/console-plugin-notes']);
        const installed = await request(h.cli.app).post(`${BASE}/installed`).set(auth(h.token)).send({ name: '@acme/console-plugin-notes' });
        expect(installed.status).toBe(201);
        expect(installed.body.id).toBe('notes');
    });
});

// ---------------------------------------------------------------------------------------------------- terminal

describe('terminal: admin console, and admin dashboard as its alias', () => {
    it('every sub-command under both names', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { title: 'Tickets', versions: [{ version: '1.0.0' }, { version: '1.1.0' }] });
        const h = await start({ net });
        const command = h.cli.registry.findProcessor('admin')!.processors!.find((p) => p.command === 'console')!;
        expect(command.aliases).toEqual(['dashboard']);
        expect(await run(h, `admin dashboard install ${TICKETS}@1.0.0`)).toContain(`Installed ${TICKETS}@1.0.0: the Console page "Tickets" (/x/tickets).`);
        expect(await run(h, 'admin console')).toContain(`1 Console plugin(s) from ${MARKET}`);
        expect(await run(h, 'admin dashboard list')).toEqual(await run(h, 'admin console list'));
        expect(await run(h, 'admin dashboard search tickets')).toEqual(await run(h, 'admin console search tickets'));
        expect(await run(h, `admin dashboard info ${TICKETS}`)).toEqual(await run(h, `admin console info ${TICKETS}`));
        expect(await run(h, `admin dashboard update ${TICKETS}`)).toContain('1.1.0');
        expect(await run(h, `admin dashboard config ${TICKETS}`)).toEqual(await run(h, `admin console config ${TICKETS}`));
        expect(await run(h, `admin dashboard remove ${TICKETS} --yes`)).toContain(TICKETS);
        expect(await run(h, 'admin console')).toMatch(/^No Console plugins installed/);
    });

    it('a protected server checks console:install for admin dashboard install too (the gate resolves the alias)', async () => {
        const h = await startProtected({ viewer: ['admin:access', 'commands:execute'], old: ['admin:access', 'commands:execute', 'dashboard:install'] });
        h.net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        const refused = await runCommand(h.cli, `admin dashboard install ${TICKETS}`, h.tokens.viewer);
        expect(refused.status).toBe(403);
        expect(refused.body.error).toBe('forbidden: missing permission console:install');
        expect(await run(h, `admin dashboard install ${TICKETS}`, h.tokens.old)).toContain(`Installed ${TICKETS}@1.0.0`);
    });
});

// ---------------------------------------------------------------------------------------------------- plugin members

describe('plugin members under their old names (plugins built before the rename)', () => {
    it('mountPlugin reads dashboardPrefix, dashboardRouter, dashboardExtensions and dashboardPages', async () => {
        const cli = createCliServer();
        servers.push(cli);
        const ui = express.Router();
        ui.get('/', (_req, res) => void res.send('old ui'));
        const dir = temp();
        writeFileSync(join(dir, 'extension.js'), 'export default {};');
        const page = abstractions.consoleModulePage(dir, { id: 'legacy-page', title: 'Legacy page' });
        cli.mountPlugin({
            prefix: '/api/legacy',
            router: express.Router(),
            dashboardPrefix: '/legacy-ui',
            dashboardRouter: ui,
            dashboardExtensions: [{ id: 'legacy-ext', title: 'Legacy', entry: '/legacy/extension.js' }],
            dashboardPages: [page],
        });
        expect((await request(cli.app).get('/legacy-ui/')).text).toBe('old ui');
        expect(cli.builder.consoleExtensions.map((e) => e.id)).toEqual(['legacy-ext', 'legacy-page']);
        expect((await request(cli.app).get('/qcli/modules/legacy-page/extension.js')).status).toBe(200);
    });

    it('the admin plugin on a server builder with only the old methods', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        servers.push(cli);
        const real = cli.builder;
        // A builder of a server before the rename: addDashboardExtension, removeDashboardExtension, dashboardExtensions
        const old = Object.create(real, {
            addConsoleExtension: { value: undefined },
            removeConsoleExtension: { value: undefined },
            consoleExtensions: { value: undefined },
            addDashboardExtension: { value: (e: abstractions.CliConsoleExtension) => real.addConsoleExtension(e) },
            removeDashboardExtension: { value: (id: string) => real.removeConsoleExtension(id) },
            dashboardExtensions: { get: () => real.consoleExtensions },
        });
        const net = new FakeNet();
        net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        const a = new CliAdminBuilder()
            .setCredentials('admin', 'pass')
            .setJwtSecret('compat')
            .setMarketplace({ url: MARKET, dir: tempDir(), fetch: net.fetch })
            .build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: old, executor: cli.executor, broadcastFn: () => {} });
        a.logBuffer.restoreConsole();
        a.statusSampler.stop();
        expect(a.marketplace).toBeDefined();
        expect(a.dashboardPrefix).toBe(a.consolePrefix);
        expect(a.dashboardRouter).toBe(a.consoleRouter);
        cli.mountPlugin(a);
        trackHost({ cli, admin: a, dir: '', net, audit: [], events: [], token: '' });
        const token = (await request(cli.app).post(`${V1}/auth/login`).send({ username: 'admin', password: 'pass' })).body.token as string;
        const res = await request(cli.app).post(`${BASE}/installed`).set(auth(token)).send({ name: TICKETS });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(real.consoleExtensions.map((e) => e.id)).toContain('tickets');
    });
});

