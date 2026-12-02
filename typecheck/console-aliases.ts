/**
 * Compile-time check of the Qodalis Console rename: every deprecated "dashboard" name still compiles in code written
 * against the packages before the rename, and is the same type as its new name (each assignable to the other).
 * The runtime side is src/__tests__/console-rename-compat.test.ts. Run by CI: `npx tsc -p tsconfig.typecheck.json`.
 */
import {
    CONSOLE_INSTALL_PERMISSION,
    DASHBOARD_EXTENSION_GROUPS,
    DASHBOARD_INSTALL_PERMISSION,
    DASHBOARD_MODULES_PREFIX,
    dashboardModuleIdentity,
    dashboardModulePage,
    findDashboardModule,
    resolveDashboardModulePage,
    validateDashboardExtension,
    type CliConsoleExtension,
    type CliConsoleModuleInfo,
    type CliConsoleModulePage,
    type CliDashboardExtension,
    type CliDashboardModuleInfo,
    type CliDashboardModulePage,
    type CliPluginBuilder,
    type CliUpdatesResult,
} from '@qodalis/cli-server-abstractions';
import {
    DASHBOARD_API_VERSION,
    DASHBOARD_EXTENSIONS_CHANGED_EVENT,
    DASHBOARD_PLUGINS_CONFIG_PROVIDER_ID,
    DashboardMarketplace,
    DashboardMarketplaceError,
    DashboardPluginsConfigProvider,
    ConsoleMarketplace,
    ConsoleMarketplaceError,
    ConsolePluginsConfigProvider,
    compareDashboardPluginVersions,
    createDashboardMarketplaceController,
    dashboardPluginId,
    isValidDashboardPluginName,
    parseDashboardPluginConfig,
    resolveDashboardDir,
    CliAdminBuilder,
    type ConsoleMarketplaceOptions,
    type DashboardMarketplaceOptions,
    type InstalledConsolePlugin,
    type InstalledDashboardPlugin,
    type MarketplaceConsoleItem,
    type MarketplaceDashboardItem,
    type ConsolePluginConfig,
    type DashboardPluginConfig,
    type CliAdminPluginResult,
} from '../plugins/admin';
import { JOBS_DASHBOARD_MODULE, jobsDashboardPage, CliJobsBuilder } from '../plugins/jobs';
import { AUDIT_DASHBOARD_MODULE, auditDashboardPage, CliAuditBuilder } from '../plugins/audit';
import { USERS_DASHBOARD_MODULE, TOKENS_DASHBOARD_MODULE, ACCOUNT_DASHBOARD_MODULE, tokensDashboardPage, usersDashboardPages, CliUsersBuilder } from '../plugins/users';
import { DATABASES_DASHBOARD_MODULE, DATABASES_DASHBOARD_PREFIX, databasesDashboardPage, CliDatabasesBuilder } from '../plugins/databases';
import { FILESYSTEM_DASHBOARD_MODULE, filesystemDashboardPage } from '../plugins/filesystem';
import { DATA_EXPLORER_DASHBOARD_MODULE, dataExplorerDashboardPage } from '../plugins/data-explorer';
import { CliBuilder } from '../src/extensions/cli-builder';
import { CliCommandRegistry } from '../src/services/cli-command-registry';
import { CliServerPermissions } from '../src/auth/cli-server-auth';
import type { MountablePlugin } from '../src/create-cli-server';

/** `A` and `B` are the same type (each assignable to the other), else a compile error. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const same = <A, B>(_check: Same<A, B>): void => undefined;

same<CliDashboardExtension, CliConsoleExtension>(true);
same<CliDashboardModulePage, CliConsoleModulePage>(true);
same<CliDashboardModuleInfo, CliConsoleModuleInfo>(true);
same<DashboardMarketplace, ConsoleMarketplace>(true);
same<DashboardMarketplaceError, ConsoleMarketplaceError>(true);
same<DashboardPluginsConfigProvider, ConsolePluginsConfigProvider>(true);
same<DashboardMarketplaceOptions, ConsoleMarketplaceOptions>(true);
same<InstalledDashboardPlugin, InstalledConsolePlugin>(true);
same<MarketplaceDashboardItem, MarketplaceConsoleItem>(true);
same<DashboardPluginConfig, ConsolePluginConfig>(true);

// Code written before the rename, unchanged
const extension: CliDashboardExtension = validateDashboardExtension({ id: 'billing', title: 'Billing', entry: '/billing/extension.js', group: DASHBOARD_EXTENSION_GROUPS[0] });
const builder = new CliBuilder(new CliCommandRegistry()).addDashboardExtension(extension).setDashboardModuleDir('filesystem', false);
builder.removeDashboardExtension('billing');
const extensions: ReadonlyArray<CliDashboardExtension> = builder.dashboardExtensions;
const moduleDir: string | false | undefined = builder.dashboardModuleDir('filesystem');
const found: string | undefined = findDashboardModule(__dirname, '@qodalis/cli-dashboard-module-jobs', require);
const page: CliDashboardModulePage | undefined = resolveDashboardModulePage(found, () => undefined, JOBS_DASHBOARD_MODULE);
const served: CliDashboardModulePage = dashboardModulePage(__dirname, { id: 'x', title: 'X' }, `${DASHBOARD_MODULES_PREFIX}/x`);
const identity: { package: string; version: string } | undefined = dashboardModuleIdentity(__dirname);
const permissions: string[] = [DASHBOARD_INSTALL_PERMISSION, CONSOLE_INSTALL_PERMISSION, CliServerPermissions.DashboardInstall, CliServerPermissions.ConsoleInstall];

const adminBuilder: CliAdminBuilder = new CliAdminBuilder().setDashboardDir('/srv/console').setMarketplace({ dir: '/srv/plugins' } satisfies DashboardMarketplaceOptions);
declare const adminResult: CliAdminPluginResult;
const oldMembers: [string, unknown] = [adminResult.dashboardPrefix, adminResult.dashboardRouter];
const jobsBuilder: CliJobsBuilder = new CliJobsBuilder().setDashboardDir(false);
const auditBuilder: CliAuditBuilder = new CliAuditBuilder().setDashboardDir(false);
const usersBuilder: CliUsersBuilder = new CliUsersBuilder().setDashboardDir(false).setUsersDashboardDir(false);
const databasesBuilder: CliDatabasesBuilder = new CliDatabasesBuilder().setDashboardDir(false);
const pages: Array<CliDashboardModulePage | undefined> = [
    jobsDashboardPage(false),
    auditDashboardPage(false),
    tokensDashboardPage(false),
    ...usersDashboardPages(false),
    databasesDashboardPage(false),
    filesystemDashboardPage(false),
    dataExplorerDashboardPage(false),
];
const modules: CliDashboardModuleInfo[] = [
    JOBS_DASHBOARD_MODULE,
    AUDIT_DASHBOARD_MODULE,
    USERS_DASHBOARD_MODULE,
    TOKENS_DASHBOARD_MODULE,
    ACCOUNT_DASHBOARD_MODULE,
    DATABASES_DASHBOARD_MODULE,
    FILESYSTEM_DASHBOARD_MODULE,
    DATA_EXPLORER_DASHBOARD_MODULE,
];
const constants: Array<string | number> = [DATABASES_DASHBOARD_PREFIX, DASHBOARD_API_VERSION, DASHBOARD_EXTENSIONS_CHANGED_EVENT, DASHBOARD_PLUGINS_CONFIG_PROVIDER_ID];
const helpers = [compareDashboardPluginVersions('1.0.0', '1.1.0'), dashboardPluginId('@acme/cli-dashboard-tickets'), isValidDashboardPluginName('x'), parseDashboardPluginConfig(null), resolveDashboardDir()];
const controller = createDashboardMarketplaceController;

// A plugin entry written against the old CliPluginBuilder member
export function register(pluginBuilder: CliPluginBuilder): void {
    pluginBuilder.addDashboardExtension({ id: 'tickets', title: 'Tickets', entry: '/tickets/extension.js' });
    pluginBuilder.addConsoleExtension({ id: 'notes', title: 'Notes', entry: '/notes/extension.js' });
}

// A plugin built before the rename still mounts
const oldPlugin: MountablePlugin = { prefix: '/x', router: undefined as never, dashboardPrefix: '/x-ui', dashboardRouter: undefined as never, dashboardExtensions: [extension], dashboardPages: pages.filter((p): p is CliDashboardModulePage => !!p) };

// The updates result: both lists
declare const updates: CliUpdatesResult;
const both = [updates.consolePlugins, updates.dashboardPlugins];

export const used = [extensions, moduleDir, page, served, identity, permissions, adminBuilder, oldMembers, jobsBuilder, auditBuilder, usersBuilder, databasesBuilder, modules, constants, helpers, controller, oldPlugin, both];
