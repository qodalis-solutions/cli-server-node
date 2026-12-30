import { withToolOrigin } from '../auth/qd-caller';
import type { IQdCacheStore } from '@qodalis/server-abstractions';
import { ICliCommandProcessor, ICliModule, IDataExplorerProvider, DataExplorerProviderOptions } from '../abstractions';
import { QdSelfServiceRoutes } from '../auth/server-access';
import type { QdServerRuntimeOptions } from '../auth/qd-server-auth';
import { FileSystemApiOptions, FileSystemOptions } from '../filesystem';
import { IFileStorageProvider, OsFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { DataExplorerBuilder, DataExplorerProviderFactory } from '@qodalis/server-plugin-data-explorer';
import { CliCommandRegistry } from '../services';
import type { McpToolProvider } from '../mcp/mcp-types';
import {
    QdConsoleExtension,
    QdInstalledPlugin,
    installedPluginOf,
    readInstalledPlugin,
    validateConsoleExtension,
    type AuditEntry,
    type AuditQueryOptions,
    type QdChoiceProviderOptions,
    type QdConfigChoiceProvider,
    type QdConfigConnectionHook,
    type QdConfigValue,
    type QdConnectionTester,
    type QdConnectionTypeDescriptor,
    type IQdAuditStore,
    type IQdConfigProvider,
    type IQdEventBus,
    type IQdConfigStore,
    type IQdSecretBackend,
    type IQdPluginServices,
    type QdPluginEntry,
} from '@qodalis/server-abstractions';
import { QdConfigRegistry } from '../config/qd-config-registry';
import { QdConfigService } from '../config/qd-config-service';
import { QdConfigChoices } from '../config/qd-config-choices';
import { RecoveryPing } from '../health-recovery';
import { QdServerRestart } from '../restart/qd-server-restart';
import { QdNotificationService } from '../notifications/qd-notification-service';
import type { QdSecrets } from '../secrets/qd-secrets';
import type { QdSecretMountInput, SecretMounts } from '../secrets/secret-mounts';
import type { QdConnections } from '../connections/qd-connections';
import { createLogger } from '../utils/logger';
import { QdServiceHealth } from '../health/service-health';
import { QdAttentionService, serviceAttentionProvider } from '../health/attention-service';
import { resolveAppInfo } from '../health/app-info';
import type { QdAppInfo, DataExplorerSourceType } from '@qodalis/server-abstractions';
import { QdServerPlugins, resolveDataDir } from '../server-plugins/qd-server-plugins';
import {
    QdPermissionCatalog,
    QdPermissionInput,
    QdPermissionSurface,
    CORE_PERMISSIONS,
} from '../permissions/qd-permission-catalog';

const CORE_PACKAGE = '@qodalis/server-node';
const FILESYSTEM_PACKAGE = '@qodalis/server-plugin-filesystem';
const DATA_EXPLORER_PACKAGE = '@qodalis/server-plugin-data-explorer';

/** The server itself, listed first among the installed plugins. */
const corePlugin: QdInstalledPlugin = {
    ...(readInstalledPlugin(__dirname, CORE_PACKAGE, 'Core') ?? { id: CORE_PACKAGE, name: 'Core' }),
    icon: '🖥️',
};

/** The service the data explorer's entry sets (phase `core`): rules every source added after it follows. */
export const DATA_EXPLORER_POLICY_SERVICE = 'data-explorer.policy';
/** The service the data-explorer plugin shares its saved query store as (absent: saved queries are off). */
export const DATA_EXPLORER_SAVED_QUERIES_SERVICE = 'data-explorer.saved-queries';

/** The data explorer's rules for its sources (the `data-explorer` plugin's settings). */
export interface DataExplorerSourcePolicy {
    /** Every source read-only. */
    forceReadOnly?: boolean;
    /** The most rows any source returns (0 or none: each source's own). */
    maxRows?: number;
    /** The rate limit of sources without their own. */
    rateLimit?: { maxQueries: number; windowSeconds: number };
    /** The shared secret of the write confirmation tokens (empty: a key per process). Read by the executor, not applied to sources. */
    confirmationSecret?: string;
}

function applyDataExplorerPolicy(options: DataExplorerProviderOptions, policy: DataExplorerSourcePolicy | undefined): DataExplorerProviderOptions {
    if (!policy) return options;
    const result = { ...options };
    if (policy.forceReadOnly) result.readOnly = true;
    if (policy.maxRows && policy.maxRows > 0) result.maxRows = Math.min(result.maxRows ?? policy.maxRows, policy.maxRows);
    if (policy.rateLimit && !result.rateLimit && policy.rateLimit.maxQueries > 0) result.rateLimit = { ...policy.rateLimit };
    return result;
}

/** A plain map of what plugins share. */
class QdPluginServices implements IQdPluginServices {
    private readonly map = new Map<string, unknown>();
    get<T = unknown>(name: string): T | undefined {
        return this.map.get(name) as T | undefined;
    }
    set(name: string, value: unknown): void {
        this.map.set(name, value);
    }
    has(name: string): boolean {
        return this.map.has(name);
    }
    /** The names shared so far (those starting with `prefix`): how a plugin finds what others share under `<prefix><id>`. */
    names(prefix = ''): string[] {
        return [...this.map.keys()].filter((n) => n.startsWith(prefix));
    }
}

/**
 * Fluent builder for configuring CLI server processors, modules, filesystem, and data explorer providers.
 * Passed to the `configure` callback in {@link QdServerOptions}.
 */
export class QdBuilder {
    private readonly _registry: CliCommandRegistry;
    private readonly _modules: ICliModule[] = [];
    private _fileSystemOptions?: FileSystemOptions;
    private _fileStorageProvider?: IFileStorageProvider;
    private _fileSystemApiOptions: FileSystemApiOptions = {};
    private _dataExplorerBuilder?: DataExplorerBuilder;
    private readonly _dataExplorerSourceTypes: DataExplorerSourceType[] = [];
    private readonly _mcpToolProviders: McpToolProvider[] = [];
    private readonly _installedPlugins: QdInstalledPlugin[] = [];
    private readonly _consoleExtensions: QdConsoleExtension[] = [];
    private readonly _consoleModuleDirs = new Map<string, string | false>();
    private _serverPlugins = new QdServerPlugins(resolveDataDir(), false);

    /**
     * Server-wide runtime options set by plugins (e.g. `externalAuthentication`,
     * set by the users plugin with an external auth adapter) and read by others
     * (the Console's sign-in mode).
     */
    readonly serverOptions: QdServerRuntimeOptions = { externalAuthentication: false, jobsEnabled: false };

    /**
     * The permission catalog served by the users plugin (`GET /api/v1/qd/permissions`):
     * core's permissions, then the plugins', then the host's ({@link addPermissions}).
     */
    readonly permissions = new QdPermissionCatalog();
    /** Routes a signed-in account without the users plugin's `serverAccessPermission` may still call. */
    readonly selfServiceRoutes = new QdSelfServiceRoutes();

    /** Lets every signed-in account call `method path` (`/prefix/*`: everything below it) even without the server access permission. */
    addSelfServiceRoute(method: string, path: string): this {
        this.selfServiceRoutes.add(method, path);
        return this;
    }

    /** The config providers and the store of their writable settings (see {@link addConfigProvider}). */
    readonly configRegistry = new QdConfigRegistry();
    private _configAuditStore?: IQdAuditStore;
    private _configAudit?: () => ((entry: AuditEntry) => Promise<void>) | undefined;
    private _configAuditRead?: () => ((options: AuditQueryOptions) => Promise<AuditEntry[]>) | undefined;
    private _configEventBus?: () => IQdEventBus | undefined;

    /**
     * The server's configuration (`GET/PATCH /api/v1/qd/config`, the `config` command, the
     * `config_*` MCP tools): providers filtered by permission, secrets masked, changes validated,
     * audited (`config.update`) and published (`config:changed`).
     */
    /**
     * Restarting the server (`/api/v1/qd/server/restart`, `admin restart`) and the changes waiting for it:
     * plugins mark theirs with `restart.markRequired({ id, source, description })`; the config service marks
     * the settings with `requiresRestart`.
     */
    readonly restart = new QdServerRestart();

    /**
     * The server's system notifications (`GET /api/v1/qd/notifications`, the Console's bell, `notifications`):
     * `notify({ key, kind, severity, title, message, link?, requiredPermission? })` adds or updates the notification of
     * a key, `resolve(key)` removes it once the condition ended. Kept in `<dataDir>/notifications.json`.
     */
    readonly notifications = new QdNotificationService();

    /**
     * Why the current caller may not use these permissions (an anonymous caller on a server without sign-in, unless `allowAnonymousAdmin`), or
     * undefined: the rule the commands and `config_set` apply. Set by the server; tools of plugins that change the server call it.
     */
    get anonymousRefusal(): ((permissions: string[]) => string | undefined) | undefined {
        return this._anonymousRefusal;
    }

    private _anonymousRefusal?: (permissions: string[]) => string | undefined;

    /** Set by the server once; a second call throws, so a plugin cannot weaken the rule. */
    setAnonymousRefusal(refusal: (permissions: string[]) => string | undefined): void {
        if (this._anonymousRefusal) throw new Error('the anonymous-admin rule is already set');
        this._anonymousRefusal = refusal;
    }

    private _secrets?: QdSecrets;
    /**
     * The secrets vault, unscoped (the host and the core use it; a plugin gets `context.secrets`, scoped to it). Undefined before the
     * settings store has settled (the plugins of load order 20 are done) and on a server started without a vault.
     */
    get secrets(): QdSecrets | undefined {
        return this._secrets;
    }

    /** Set by the server when the vault started. */
    setSecrets(secrets: QdSecrets): void {
        this._secrets = secrets;
    }

    /** The external secret backends plugins (or the host) registered: HashiCorp Vault, AWS Secrets Manager, ... (`addSecretBackend`). */
    readonly secretBackends = new Map<string, IQdSecretBackend>();
    private _mounts?: SecretMounts;
    private pendingMounts: Array<(mounts: SecretMounts) => void> = [];
    /** The mounts of the vault (spec 1b.8), once the settings store has settled. */
    get secretMounts(): SecretMounts | undefined {
        return this._mounts;
    }

    /** Set by the server when the vault's mounts service started; applies the mounts declared before. */
    setSecretMounts(mounts: SecretMounts): void {
        this._mounts = mounts;
        for (const apply of this.pendingMounts.splice(0)) {
            try {
                apply(mounts);
            } catch (err) {
                createLogger('Secrets').warn(`a mount declaration was refused: ${(err as Error).message}`);
            }
        }
    }

    /**
     * Registers a kind of external vault a mount can attach (`id` is what a mount names as its `backend`); mounts that waited for it read now.
     * Throws when the id is taken.
     */
    addSecretBackend(backend: IQdSecretBackend): QdBuilder {
        if (!backend?.id || typeof backend.connect !== 'function') throw new Error('a secret backend needs an id and a connect function');
        if (this.secretBackends.has(backend.id)) throw new Error(`secret backend already registered: ${backend.id}`);
        this.secretBackends.set(backend.id, backend);
        if (this._mounts) void this._mounts.backendsChanged().catch(() => undefined);
        return this;
    }

    /** Declares a mount in code (or, with `origin: 'plugin'`, for a plugin): listed read-only, kept in memory, never stored. Its credentials are text or `{ secretRef }`. */
    addSecretMount(id: string, options: Omit<QdSecretMountInput, 'id' | 'deferFirstRefresh'> & { origin?: 'code' | 'plugin' }): QdBuilder {
        const { origin, ...rest } = options;
        const apply = (mounts: SecretMounts): void => mounts.registerExternal({ id, origin: origin ?? 'code', ...(rest as Record<string, unknown>) } as never);
        if (this._mounts) apply(this._mounts);
        else this.pendingMounts.push(apply);
        return this;
    }

    private _connections?: QdConnections;
    private pendingConnections: Array<(connections: QdConnections) => void> = [];
    /**
     * The connections service (types, stored and declared connections, defaults). Undefined before the settings store has settled; what
     * `addConnectionType`, `addConnectionTester` and `addConnection` were given until then is applied when it starts.
     */
    get connections(): QdConnections | undefined {
        return this._connections;
    }

    /** Set by the server when the connections service started; applies what was registered before. */
    setConnections(connections: QdConnections): void {
        this._connections = connections;
        for (const apply of this.pendingConnections.splice(0)) {
            try {
                apply(connections);
            } catch (err) {
                createLogger('Connections').warn(`a connection registration was refused: ${(err as Error).message}`);
            }
        }
    }

    private withConnections(apply: (connections: QdConnections) => void): void {
        if (this._connections) apply(this._connections);
        else this.pendingConnections.push(apply);
    }

    /** The app's name, version and build time (`GET /status` -> `app`); `createQdServer({ app })` sets it. */
    appInfo: QdAppInfo = resolveAppInfo();
    /** Reads a settings section again on `config:changed` from another copy (set by `createQdServer`; the admin plugin uses it for its own providers). */
    configReloader?: import('../config/config-reloader').ConfigReloader;

    /** This copy's id (`instanceId` option, `QD_INSTANCE_ID`, else a UUID made at start). */
    instanceId = '';
    /** This deployment's id (`deploymentId` option, `QD_DEPLOYMENT_ID`), when set. */
    deploymentId?: string;
    /** The cache backend asked for (`cache: { backend }`, `QD_CACHE_BACKEND`), handed to plugins as `context.cacheBackend`. */
    cacheBackend?: string;
    /** Replaces the cache's store (`cache-redis` does it through its mount result); two callers fail with the owner named. Installed by `createQdServer`. */
    setCacheStore: (store: IQdCacheStore) => void = () => {
        throw new Error('the server is not ready for a cache store yet');
    };

    /** The outside services the host depends on (`GET /status/services`): `register`, `reportOk`, `reportFailure`. */
    readonly serviceHealth = new QdServiceHealth();

    /** The "needs attention" contributors (`GET /attention`, the `attention` command): `register(provider)`; the outside services are built in. */
    readonly attention = new QdAttentionService();

    /**
     * The choice providers of the settings (`choices: { provider }`; `GET /api/v1/qd/config/choices/{provider}`): the core's and the ones
     * added with {@link addChoiceProvider}.
     */
    readonly choices = new QdConfigChoices();

    /**
     * The connections service's part of the `connection` setting type (existence and kind checks, `resolved`); the core sets it once the
     * connections service exists. Until then a `connection` setting is checked for syntax only.
     */
    connectionHook?: QdConfigConnectionHook;

    readonly config: QdConfigService = new QdConfigService(this.configRegistry, {
        choices: () => this.choices,
        connections: () => this.connectionHook,
        audit: () => this.auditSink,
        eventBus: () => this._configEventBus?.(),
        instanceId: () => this.instanceId || undefined,
        restart: () => this.restart,
        onStoreUnavailable: (message) => this.configStoreFailing(message),
    });

    /** Contract 40: while a settings store cannot be reached the `config` entry fails, and the stores that can be pinged are pinged every 5 seconds until all answer. */
    private readonly configRecovery = new RecoveryPing(
        async () => {
            for (const store of this.configRegistry.stores) await store.ping?.();
        },
        () => this.serviceHealth.reportOk('config'),
    );

    /** A settings store did not answer: the `config` entry fails (when it is listed) and recovers by itself once the stores answer a ping. */
    configStoreFailing(message: string): void {
        this.serviceHealth.reportFailure('config', message);
        if (this.configRegistry.stores.some((s) => typeof s.ping === 'function')) this.configRecovery.start();
    }

    /** Ends the recovery pings. */
    stopConfigRecovery(): void {
        this.configRecovery.stop();
    }

    /**
     * Where the server's own changes are audited (`config.update`, the admin plugin's `console.plugin.*`):
     * the store set with `setConfigAuditStore`, else the auth provider's log (the users plugin's). Undefined
     * when there is neither.
     */
    get auditSink(): ((entry: AuditEntry) => Promise<void>) | undefined {
        const sink = this.rawAuditSink();
        if (!sink) return undefined;
        // Every entry written while a tool call with an origin runs (the assistant's) says so: `metadata.via` and `metadata.viaId`
        return (entry) => {
            const metadata = withToolOrigin(entry.metadata);
            return sink(metadata === entry.metadata ? entry : { ...entry, metadata });
        };
    }

    private rawAuditSink(): ((entry: AuditEntry) => Promise<void>) | undefined {
        if (this._configAuditStore) {
            const store = this._configAuditStore;
            return (entry) => store.log(entry);
        }
        return this._configAudit?.();
    }

    /** Reads the audit entries of the store set with `setConfigAuditStore`, else of the auth provider's log (the users plugin's, the one the Audit page lists); undefined when there is neither or it cannot be read. */
    get auditReader(): ((options: AuditQueryOptions) => Promise<AuditEntry[]>) | undefined {
        const store = this._configAuditStore;
        if (store) return store.getEntries ? (options) => store.getEntries(options) : undefined;
        return this._configAuditRead?.();
    }

    constructor(registry: CliCommandRegistry) {
        this._registry = registry;
        this.addInstalledPlugin(corePlugin);
        this.permissions.add(CORE_PERMISSIONS, 'cli');
        this.attention.register(serviceAttentionProvider(this.serviceHealth));
    }

    /**
     * Registers permissions in the catalog, at startup. The host registers the
     * permissions its own routes check (`surface` `host`, the default), which host
     * tokens may carry; plugins register theirs as `cli`. Throws on an invalid entry
     * or a name already registered.
     *
     * @example
     * ```ts
     * builder.addPermissions([{ name: 'rates:read', description: 'Official exchange rates', group: 'Rates' }]);
     * ```
     */
    addPermissions(entries: readonly QdPermissionInput[], surface: QdPermissionSurface = 'host'): QdBuilder {
        this.permissions.add(entries, surface);
        return this;
    }

    /** What plugins share with each other (`context.services` of a plugin entry): `users`, `users.stores`, ... */
    readonly pluginServices: IQdPluginServices = new QdPluginServices();

    /**
     * Adds a plugin in code through its entry point, the same one the marketplace installs
     * (`import * as users from '@qodalis/server-plugin-users/plugin'`): `options` are the defaults of its
     * settings (shown with origin `code` on the Console's Config page and by `config get`; a saved setting
     * overrides them), and values that are not settings (a pool, a store) are read by the entry. Loaded with the
     * plugins installed at runtime, in the order of their phases (`await serverPlugins.ready()` before listening).
     *
     * ```ts
     * builder.addPlugin(users, { protectServer: true, defaultAdminPassword: process.env.ADMIN_PASSWORD });
     * builder.addPlugin(usersPostgres, { connectionString: process.env.DATABASE_URL });
     * ```
     */
    addPlugin(entry: QdPluginEntry, options: Record<string, unknown> = {}): QdBuilder {
        this._serverPlugins.addCodePlugin(entry, options);
        return this;
    }

    /** Updates a listed package's fields (the loader marks one `needs-configuration`); false when it is not listed. */
    updateInstalledPlugin(id: string, changes: Partial<QdInstalledPlugin>): boolean {
        const plugin = this._installedPlugins.find((p) => p.id === id);
        if (!plugin) return false;
        for (const [key, value] of Object.entries(changes)) {
            if (value === undefined) delete (plugin as unknown as Record<string, unknown>)[key];
            else (plugin as unknown as Record<string, unknown>)[key] = value;
        }
        return true;
    }

    /** Removes a package from the installed plugins (a runtime plugin that failed to load); false when it is not listed. */
    removeInstalledPlugin(id: string): boolean {
        const index = this._installedPlugins.findIndex((p) => p.id === id);
        if (index < 0) return false;
        this._installedPlugins.splice(index, 1);
        return true;
    }

    /**
     * The plugins installed at runtime from the marketplace (`<dataDir>/server-plugins`): their installed list, where
     * they are kept, and what this process loaded (`createQdServer({ dataDir, serverPlugins })`).
     */
    get serverPlugins(): QdServerPlugins {
        return this._serverPlugins;
    }

    /** Set by `createQdServer` from its `dataDir` and `serverPlugins` options. */
    useServerPlugins(serverPlugins: QdServerPlugins): QdBuilder {
        this._serverPlugins = serverPlugins;
        return this;
    }

    /**
     * Lists a server plugin package among the installed plugins (once, in the order
     * added), shown on the Console's plugins page
     * (`GET /api/v1/qd/plugins/installed`). The built-in plugins list themselves
     * when added (`mountPlugin`, `addModule`, `setFileStorageProvider`,
     * `addDataExplorerProvider`, ...); call it from a plugin of your own with its
     * description, or with a directory inside the package (e.g. `__dirname`) to read
     * its `package.json`.
     */
    addInstalledPlugin(plugin: QdInstalledPlugin | string): QdBuilder {
        const resolved = typeof plugin === 'string' ? readInstalledPlugin(plugin) : plugin;
        if (resolved && !this._installedPlugins.some((p) => p.id === resolved.id)) {
            this._installedPlugins.push({ ...resolved });
        }
        return this;
    }

    /**
     * Adds a page to the Qodalis Console: the Console lists it in its navigation and loads
     * `entry` (an ES module the plugin serves) when it is opened. Served by the admin plugin at
     * `GET /api/v1/qd/console/extensions`, in registration order. Throws
     * `invalid Console extension: <reason>` or `Console extension already registered: <id>`.
     *
     * @example
     * ```ts
     * builder.addConsoleExtension({
     *     id: 'billing', title: 'Billing', icon: '💳', group: 'data', permission: 'billing:read',
     *     entry: '/billing/admin/extension.js', styles: ['/billing/admin/extension.css'],
     * });
     * ```
     */
    addConsoleExtension(extension: QdConsoleExtension): QdBuilder {
        const valid = validateConsoleExtension(extension);
        if (this._consoleExtensions.some((e) => e.id === valid.id)) {
            throw new Error(`Console extension already registered: ${valid.id}`);
        }
        this._consoleExtensions.push(valid);
        return this;
    }

    /**
     * Removes a Console extension at runtime (the admin plugin's marketplace plugins); the list
     * (`GET /api/v1/qd/console/extensions`) reads the registry on every request. False when no
     * extension has that id.
     */
    removeConsoleExtension(id: string): boolean {
        const index = this._consoleExtensions.findIndex((e) => e.id === id);
        if (index < 0) return false;
        this._consoleExtensions.splice(index, 1);
        return true;
    }

    /**
     * Where the build of a Console page the server itself serves is (`filesystem`, `data-explorer`:
     * `@qodalis/console-module-<id>`); by default the copy in the plugin package, else the installed module
     * package. `false` leaves the page out.
     */
    setConsoleModuleDir(id: 'filesystem' | 'data-explorer', dir: string | false): QdBuilder {
        this._consoleModuleDirs.set(id, dir);
        return this;
    }

    /** The build set with `setConsoleModuleDir` (undefined: the default). */
    consoleModuleDir(id: 'filesystem' | 'data-explorer'): string | false | undefined {
        return this._consoleModuleDirs.get(id);
    }

    /** The Console extensions registered so far, in registration order. */
    get consoleExtensions(): ReadonlyArray<QdConsoleExtension> {
        return this._consoleExtensions;
    }

    /** The server plugin packages installed so far, the server itself (`Core`) first. */
    get installedPlugins(): ReadonlyArray<QdInstalledPlugin> {
        return this._installedPlugins;
    }

    /** Lists the package a module, provider or plugin result carries (see `QD_INSTALLED_PLUGIN`), if any. */
    private _addInstalledPluginOf(value: unknown): void {
        const plugin = installedPluginOf(value);
        if (plugin) this.addInstalledPlugin(plugin);
    }

    /** Registers a single command processor. */
    addProcessor(processor: ICliCommandProcessor): QdBuilder {
        this._registry.register(processor);
        return this;
    }

    /** Registers a module, its command processors and its config providers (`configProviders`). */
    addModule(module: ICliModule): QdBuilder {
        this._modules.push(module);
        this._addInstalledPluginOf(module);
        for (const processor of module.processors) {
            this._registry.register(processor, module.name);
        }
        for (const provider of module.configProviders ?? []) {
            this.addConfigProvider(provider);
        }
        if (module.permissions?.length) {
            // A name already in the catalog (the host's, or the module added twice) stays as registered
            const known = new Set(this.permissions.all().map((p) => p.name.toLowerCase()));
            const fresh = module.permissions.filter((p) => typeof p?.name !== 'string' || !known.has(p.name.toLowerCase()));
            if (fresh.length) this.addPermissions(fresh, 'cli');
        }
        return this;
    }

    /**
     * Registers a config provider: its sections are listed by `GET /api/v1/qd/config` and the
     * `config` command; a provider that also implements `IQdConfigWriter` can be changed. A
     * `QdStoredConfigProvider` keeps its changes in the server's config store. Throws
     * `config provider already registered: <id>`.
     *
     * @example
     * ```ts
     * builder.addConfigProvider(new QdStoredConfigProvider({
     *     id: 'billing', title: 'Billing',
     *     sections: [{ id: 'invoices', settings: [{ key: 'dueDays', type: 'number', default: 30, validation: { min: 1 } }] }],
     * }));
     * ```
     */
    addConfigProvider(provider: IQdConfigProvider): QdBuilder {
        this.configRegistry.add(provider);
        return this;
    }

    /**
     * Registers a choice provider: the options a setting with `choices: { provider: id }` picks its value from
     * (`GET /api/v1/qd/choices/{id}`, also `/config/choices/{id}`; the provider answers for the caller, `request.caller`). With `options.permission` a caller
     * without it gets an empty list. Throws when the id is taken (unless `options.replace`).
     */
    addChoiceProvider(id: string, provider: QdConfigChoiceProvider, options?: QdChoiceProviderOptions): QdBuilder {
        this.choices.add(id, provider, options);
        return this;
    }

    /** Adds a connection type (a form and a way to build the driver's connection string); the kind may be a new string. */
    addConnectionType(descriptor: QdConnectionTypeDescriptor): QdBuilder {
        this.withConnections((c) => c.addType(descriptor));
        return this;
    }

    /** Registers what tries a connection of the type; without one the core only checks that the host answers. */
    addConnectionTester(type: string, tester: QdConnectionTester): QdBuilder {
        this.withConnections((c) => c.addTester(type, tester));
        return this;
    }

    /**
     * Declares a connection in code (origin `code`: listed, read-only, kept in memory). `default: true` fixes the default of its kind. The kind comes from
     * the type; an `opaque` connection (a live object, no fields) may name one.
     */
    addConnection(
        name: string,
        options: { type: string; kind?: string; settings?: Record<string, QdConfigValue | { secretRef: string }>; description?: string; default?: boolean; opaque?: boolean },
    ): QdBuilder {
        this.withConnections((c) => {
            const kind = options.kind ?? c.types().find((t) => t.id === options.type)?.kind ?? (options.opaque ? 'sql' : undefined);
            if (!kind) throw new Error(`connection ${name}: unknown type ${options.type}`);
            c.registerExternal({ name, type: options.type, kind, origin: 'code', ...(options.opaque ? { opaque: true } : {}), ...(options.settings ? { settings: options.settings } : {}), ...(options.description ? { description: options.description } : {}), ...(options.default ? { default: true } : {}) });
        });
        return this;
    }

    /** The registered config providers, sorted by `order`, then id. */
    get configProviders(): ReadonlyArray<IQdConfigProvider> {
        return this.configRegistry.providers;
    }

    /**
     * Keeps writable settings in `store`: a `JsonFileConfigStore` (a file, or a section of the
     * app's settings file), the databases plugin's `QdDatabaseConfigStore`, the config-redis
     * plugin's `QdRedisConfigStore`, ...
     *
     * - Without `providerId`: the default store, for every provider without a store of its own
     *   (in memory, lost on restart, unless set). Set it in `configure`, before the server is created.
     * - With `providerId`: the store of that provider only, winning over its own store. Set it
     *   before the provider is registered (in `configure` for plugins mounted later).
     *
     * ```ts
     * builder.setConfigStore(new JsonFileConfigStore('config.json'));
     * builder.setConfigStore(new QdRedisConfigStore({ url: process.env.REDIS_URL }), 'jobs');
     * ```
     */
    setConfigStore(store: IQdConfigStore, providerId?: string): QdBuilder {
        this.configRegistry.setStore(store, providerId);
        return this;
    }

    /**
     * Replaces the default config store once the server runs (what a `CONFIG_STORE` plugin entry such as config-redis
     * does): the providers on the previous default store move to `store`. Hosts set theirs with {@link setConfigStore}.
     */
    replaceConfigStore(store: IQdConfigStore): QdBuilder {
        this.configRegistry.replaceDefaultStore(store);
        return this;
    }

    /**
     * Writes config changes (`config.update`) to this audit log. By default they go to the auth
     * provider's (the users plugin's audit log), when one is installed.
     */
    setConfigAuditStore(store: IQdAuditStore | undefined): QdBuilder {
        this._configAuditStore = store;
        return this;
    }

    /** Used by `createQdServer`: the default audit sink (the auth provider's) and the event bus. */
    attachConfigServices(services: {
        audit: () => ((entry: AuditEntry) => Promise<void>) | undefined;
        auditRead?: () => ((options: AuditQueryOptions) => Promise<AuditEntry[]>) | undefined;
        eventBus: () => IQdEventBus | undefined;
    }): void {
        this._configAudit = services.audit;
        this._configAuditRead = services.auditRead;
        this._configEventBus = services.eventBus;
    }

    /** Returns all registered modules. */
    get modules(): ReadonlyArray<ICliModule> {
        return this._modules;
    }

    /** Configures the filesystem API with path-based access control (and `maxUploadBytes`). */
    addFileSystem(options: FileSystemOptions): QdBuilder {
        this._fileSystemOptions = options;
        this.addInstalledPlugin(filesystemPlugin());
        // the API options (limits) are the ones of `FileSystemApiOptions`; `allowedPaths` belongs to the storage
        const { allowedPaths: _allowedPaths, ...api } = options;
        this._fileSystemApiOptions = api;
        return this;
    }

    /** Returns the underlying command registry. */
    get registry(): CliCommandRegistry {
        return this._registry;
    }

    /**
     * Sets a custom file storage provider for the filesystem API. `options`
     * configures the HTTP API (e.g. `maxUploadBytes`, default 100 MiB).
     */
    setFileStorageProvider(provider: IFileStorageProvider, options?: FileSystemApiOptions): QdBuilder {
        this._fileStorageProvider = provider;
        this.addInstalledPlugin(filesystemPlugin());
        this._addInstalledPluginOf(provider);
        if (options) {
            this._fileSystemApiOptions = { ...options };
        }
        return this;
    }

    /** Options of the filesystem HTTP API (`maxUploadBytes`). */
    get fileSystemApiOptions(): FileSystemApiOptions {
        return this._fileSystemApiOptions;
    }

    /** Returns the configured filesystem options, if any. */
    get fileSystemOptions(): FileSystemOptions | undefined {
        return this._fileSystemOptions;
    }

    /** Returns the configured file storage provider, if any. */
    get fileStorageProvider(): IFileStorageProvider | undefined {
        return this._fileStorageProvider;
    }

    /** Registers a data explorer provider with its configuration options. */
    addDataExplorerProvider(
        providerOrFactory: IDataExplorerProvider | DataExplorerProviderFactory,
        options: DataExplorerProviderOptions,
    ): QdBuilder {
        if (!this._dataExplorerBuilder) {
            this._dataExplorerBuilder = new DataExplorerBuilder();
        }
        this.addInstalledPlugin(
            installedPluginOf(this._dataExplorerBuilder) ?? { id: DATA_EXPLORER_PACKAGE, name: 'DataExplorer' },
        );
        // A factory is called right away anyway (DataExplorerBuilder); its provider names the package
        const provider = typeof providerOrFactory === 'function' ? providerOrFactory() : providerOrFactory;
        this._addInstalledPluginOf(provider);
        this._dataExplorerBuilder.addProvider(provider, applyDataExplorerPolicy(options, this.pluginServices.get<DataExplorerSourcePolicy>(DATA_EXPLORER_POLICY_SERVICE)));
        return this;
    }

    /**
     * Registers a data explorer source type: what a provider plugin brings so that sources made at run time (the Console, `data sources add`) can be
     * opened on connections of its types. The data explorer's routes are served as soon as one exists. Throws when the id is taken.
     */
    addDataExplorerSourceType(type: DataExplorerSourceType): QdBuilder {
        if (!type?.type || typeof type.create !== 'function' || !Array.isArray(type.connectionTypes) || type.connectionTypes.length === 0) throw new Error('a data explorer source type needs a type, connectionTypes and create');
        if (this._dataExplorerSourceTypes.some((t) => t.type === type.type)) throw new Error(`data explorer source type already registered: ${type.type}`);
        this._dataExplorerSourceTypes.push(type);
        return this;
    }

    /** The data explorer source types registered so far. */
    get dataExplorerSourceTypes(): ReadonlyArray<DataExplorerSourceType> {
        return this._dataExplorerSourceTypes;
    }

    /**
     * Serves the data explorer (its API, page and MCP tools) even before a source is added: the `data-explorer` plugin
     * is loaded, so its page lists no sources instead of saying the plugin is missing.
     */
    enableDataExplorer(): QdBuilder {
        if (!this._dataExplorerBuilder) this._dataExplorerBuilder = new DataExplorerBuilder();
        return this;
    }

    /** Returns the data explorer builder, if any providers have been registered (or {@link enableDataExplorer}). */
    get dataExplorerBuilder(): DataExplorerBuilder | undefined {
        return this._dataExplorerBuilder;
    }

    /**
     * Registers an MCP tool provider (used when the server's `mcp` option is on).
     * On a name collision built-in feature tools win, then providers in registration
     * order, then command tools.
     */
    addMcpToolProvider(provider: McpToolProvider): QdBuilder {
        this._mcpToolProviders.push(provider);
        return this;
    }

    /** MCP tool providers registered by plugins and the host, in registration order. */
    get mcpToolProviders(): ReadonlyArray<McpToolProvider> {
        return this._mcpToolProviders;
    }
}

/** The filesystem plugin package (its in-box OS and in-memory providers). */
function filesystemPlugin(): QdInstalledPlugin {
    return installedPluginOf(OsFileStorageProvider) ?? { id: FILESYSTEM_PACKAGE, name: 'FileSystem' };
}
