import { Router, RequestHandler, Request, static as expressStatic } from 'express';
import { getQdCaller, qdCompressedStatic, qdServeCompressedFile, redactUrl, type CliOutputBlock, type QdChoiceRegistration, type IQdCache, ICliModule, ICliCommandProcessor, ICliProcessorFilter, IQdEventBus, IQdConfigProvider, IQdConfigStore, QdConfigPermissions, QD_CONFIG_CHANGED_EVENT } from '@qodalis/server-abstractions';
import { createAuthMiddleware } from './auth/auth-middleware';
import { createAuthController } from './auth/auth-controller';
import { AdminAuthProvider } from './auth/auth-provider';
import { createAttentionController, createStatusController, StatusDeps } from './controllers/status-controller';
import { createPluginsController } from './controllers/plugins-controller';
import { installedPluginsWithIds, pluginDependencyGraph } from './services/plugin-dependency-graph';
import type { QdInstalledPlugin as AbstractionsInstalledPlugin } from '@qodalis/server-abstractions';
import { createConfigController } from './controllers/config-controller';
import { createLogsController } from './controllers/logs-controller';
import { createWsClientsController, WsClientsDeps } from './controllers/ws-clients-controller';
import { ModuleRegistry, IRegistryLike, IBuilderLike } from './services/module-registry';
import { LogRingBuffer, type LogEntry } from './services/log-ring-buffer';
import { StatusSampler } from './services/status-sampler';
import { AdminConfig } from './services/admin-config';
import { createAdminAuthConfigProvider, createConsoleConfigProvider, createLogsConfigProvider } from './services/admin-config-providers';
import { resolveConsoleDir } from './services/console-dir';
import { AdminTheme, AdminThemeDocument, validateAdminTheme } from './services/admin-theme';
type ErrorPagesService = {
    custom?: (status: 403 | 404 | 500 | 503) => string | undefined;
    maintenance?: () => boolean;
    serverName?: () => string | undefined;
    homeUrl?: (req: Request) => Promise<string> | string;
    refusal(html: unknown): string | undefined;
    defaultPage(status: 403 | 404 | 500 | 503, language?: string): string;
};
import { AdminBranding, AdminBrandingDocument, validateAdminBranding } from './services/admin-branding';
import { adminInstalledPlugin, QdInstalledPlugin } from './services/package-info';
import { ADMIN_MODULE_NAME, CliAdminCommandProcessor, AttentionProcessor } from './commands/admin-command';
import { createConsoleMarketplaceController } from './controllers/console-marketplace-controller';
import { createServerMarketplaceController } from './controllers/server-marketplace-controller';
import { PluginSetupService, type PluginSetupDirectory } from './services/plugin-setup-service';
import { DEFAULT_NPM_REGISTRY, PLUGINS_INSTALL_PERMISSION, SERVER_CORE_PACKAGE, ServerPluginMarketplace } from './services/server-plugin-marketplace';
import { UpdateChecker, UpdateCheckOptions, UpdateCheckScheduler, UPDATES_FILE } from './services/update-checker';
import { pluginsMcpProvider } from './mcp-plugins';
import { createUpdatesController, canReadUpdates } from './controllers/updates-controller';
import type { MarketplaceFetch } from './services/console-marketplace';
import {
    CONSOLE_INSTALL_PERMISSION,
    ConsoleMarketplace,
    ConsoleMarketplaceOptions,
    resolveConsolePluginsDir,
} from './services/console-marketplace';
import { CONSOLE_MODULES_PREFIX, LOGS_STORE_SERVICE, QdCacheControl, type QdLogStore } from '@qodalis/server-abstractions';
import { realpathSync } from 'fs';
import { join, resolve, sep } from 'path';
import { DATA_DIR_HINT, QD_DATA_DIR_ENV, unwritableFoldersWarning } from './services/plugins-folder';
import * as crypto from 'crypto';
import { ADMIN_EVENTS } from './events';
import type { QdEventDeclaration } from '@qodalis/server-abstractions';

/** The audit plugin's package id (the admin plugin does not depend on it). */
const AUDIT_PLUGIN_ID = '@qodalis/server-plugin-audit';

/** A configured URL as the health list shows it: scheme, host, port and path (no user info, query or fragment); nothing when none is set. */
const describedUrl = (url: string | undefined): string | undefined => (url ? redactUrl(url) : undefined);

/** Executor-like interface — the admin plugin only needs to register filters. */
export interface IExecutorLike {
    addFilter(filter: ICliProcessorFilter): void;
}

export interface QdAdminBuildDeps {
    /** The command registry instance. */
    registry: IRegistryLike;
    /** The WebSocket event socket manager. */
    eventSocketManager: WsClientsDeps & {
        broadcastMessage(message: Record<string, unknown>): void;
    };
    /** The CLI builder instance (for reading modules). */
    builder: IBuilderLike;
    /** The command executor service — used to register the module filter for plugin toggling. */
    executor?: IExecutorLike;
    /** Optional broadcast function override for log events. */
    broadcastFn?: (message: Record<string, unknown>) => void;
    /**
     * The server's event bus (`createQdServer().eventBus`): log entries are published on it
     * as `log:entry` (audience `logs:read`) unless `broadcastFn` is set.
     */
    eventBus?: IQdEventBus;
}

export interface QdAdminPluginResult {
    /** Choice providers the plugin brings (`console-pages`), registered when it is mounted. */
    choices?: QdChoiceRegistration[];
    /** Services the plugin shares with the others: `logs.remote` takes a warning or error forwarded from another copy (contract 29.1). */
    shared?: Array<{ name: string; value: unknown }>;
    /** Default mount prefix for the API router. */
    prefix: '/api/v1/qd';
    /** Default mount prefix for the Qodalis Console (the admin SPA). */
    consolePrefix: '/qd/admin';
    /** Express router for admin API endpoints. */
    router: Router;
    /** Express router serving the Console. */
    consoleRouter: Router;
    /** Mounted at `/` by `mountPlugin`: answers `GET`/`HEAD` of exactly `/` with a 302 to the Console while the setting `console` / `address` / `redirectRoot` is on; passes everything else on. */
    rootHandler: RequestHandler;
    /** The auth middleware, in case you need to protect additional routes. */
    authMiddleware: RequestHandler;
    /** The log ring buffer, in case you need to push entries programmatically. */
    logBuffer: LogRingBuffer;
    /** Routes that stay public when the users plugin protects the server. */
    publicRoutes: string[];
    /** Samples the status every 15 seconds for `GET /status/history` (stopped by `dispose`). */
    statusSampler: StatusSampler;
    /** Clean up timers and restore console. Call when shutting down. */
    dispose: () => void;
    /** Receives the server's cache when mounted: the Plugin store's lists and details are kept in it for 300 seconds (`?refresh=1` asks the store again). */
    setCache(cache: IQdCache): void;
    /** This package, listed among the server's installed plugins by `mountPlugin`. */
    installedPlugin: QdInstalledPlugin;
    /** The events the plugin publishes, added to the server's event catalog (`GET /api/v1/qd/events/catalog`) when mounted. */
    events: QdEventDeclaration[];
    /** `config:read` for `GET /config`, `config:write` for `PATCH` (enforced on a protected server). */
    routePermissions: Array<{ path: string; read: string; write: string }>;
    /** The `auth` (read-only), `logs`, `console` and `console-plugins` (with the marketplace) config providers, registered with the server's (also by `build`). */
    configProviders: IQdConfigProvider[];
    /**
     * The `admin` terminal command (`status`, `plugins`, `clients`, `logs`), registered by `mountPlugin`; needs
     * `admin:access` on a protected server (`admin logs` also `logs:read`).
     */
    module: ICliModule;
    /**
     * Console plugins from the marketplace (`setMarketplace`), served at `/api/v1/qd/console/marketplace`;
     * undefined when turned off (`setMarketplace(false)`) or the builder cannot add pages at runtime.
     */
    marketplace?: ConsoleMarketplace;
    /**
     * Server plugins from the marketplace (`setMarketplace`, the package of this server's platform), served at
     * `/api/v1/qd/server/marketplace`; undefined when the marketplace is off or the builder has no runtime plugins.
     */
    serverMarketplace?: ServerPluginMarketplace;
    /** Serves the marketplace plugins' files at `/qd/modules/<id>/` (mounted by `mountPlugin`). */
    assetRoutes: Array<{ prefix: string; handler: ConsoleMarketplace['handler'] }>;
    /** Receives the server's event bus from `mountPlugin` (`console:extensions-changed`), unless `deps.eventBus` was given. */
    setEventBus(eventBus: IQdEventBus): void;
    /**
     * The update checker (`GET /api/v1/qd/updates`, `POST /updates/check`): every 6 hours, a job of the jobs plugin
     * when one is mounted; undefined when the marketplace is off.
     */
    updates?: UpdateChecker;
    /** The `updates_list` MCP tool and the `plugins_*` tools (registered by `mountPlugin`). */
    mcpProviders: Array<{ name: string; getTools(): AdminMcpTool[] }>;
}

/**
 * Fluent builder for configuring the admin plugin (the Qodalis Console and its API).
 *
 * @example
 * ```ts
 * import { QdAdminBuilder } from '@qodalis/server-plugin-admin';
 *
 * const adminPlugin = new QdAdminBuilder()
 *     .setCredentials('admin', 'secret')
 *     .build({ registry, eventSocketManager, builder });
 *
 * app.use('/api/v1/qd', adminPlugin.router);
 * ```
 */
export class QdAdminBuilder {
    private readonly _config = new AdminConfig();
    private _jwtSecret?: string;
    private _registeredJobs = 0;
    private _consoleDir?: string;
    private _enabledFeatures: string[] = [];
    private _authProvider?: AdminAuthProvider;
    private _allowFraming: string[] = [];
    private _redirectRoot: boolean | undefined;
    private readonly _errorPages = new Map<number, string>();
    private _theme: AdminThemeDocument = validateAdminTheme(undefined);
    private _branding?: AdminBrandingDocument;
    private _configStore?: IQdConfigStore;
    private _marketplace: ConsoleMarketplaceOptions | false = {};
    private _updates: UpdateCheckOptions = {};

    /**
     * The periodic check for updates (marketplace plugins, plugins added in code, the server package): `enabled`
     * (default true), `intervalMs` (default 6 hours), `initialDelayMs` (default 60 s after a start). `false` turns the
     * periodic check off; "Check now" (`POST /api/v1/qd/updates/check`) still works.
     */
    setUpdateChecks(options: UpdateCheckOptions | false): QdAdminBuilder {
        this._updates = options === false ? { enabled: false } : { ...options };
        return this;
    }

    /**
     * Console and server plugins from the marketplace: `url` (default `https://plugins.qodalis.com`), `install`
     * (`verified`, the default: listed versions of verified publishers only; `listed`: any listed version; `off`:
     * browse only), `dir` (Console plugins, used as given; default `<dataDir>/console-plugins`: the server's `dataDir`,
     * else `QD_DATA_DIR`, else `./qd-data`), `fetch` / `cdns` /
     * `timeoutMs` for the HTTP client, and for server plugins `npmRegistry` and `npm` (the runner). `false` turns the
     * marketplace off (no routes, installed Console plugins not loaded). Throws for an invalid url or policy when built.
     */
    setMarketplace(options: ConsoleMarketplaceOptions | false): QdAdminBuilder {
        this._marketplace = options === false ? false : { ...options };
        return this;
    }

    /**
     * Set the Console's color scheme: the mode (`dark`, `light` or `system`)
     * and color overrides per scheme. Tokens left out keep the Console's
     * defaults. Values must be plain CSS colors (hex, rgb()/hsl()/oklch(...)
     * or a named color); anything else throws here.
     *
     * @example
     * ```ts
     * builder.setTheme({
     *     mode: 'system',
     *     light: { primary: '#2a6bba', background: '#f1f6fa' },
     *     dark: { primary: '#4f9be0', background: '#0d1823' },
     * });
     * ```
     */
    setTheme(theme: AdminTheme): QdAdminBuilder {
        this._theme = validateAdminTheme(theme);
        return this;
    }

    /**
     * Ship the Console under your own name and icon (browser tab, sidebar,
     * sign-in page) and name its terminal. Unset values keep the Qodalis
     * defaults (Qodalis Cli Admin, the Qodalis Solutions logo, Web CLI); a bad
     * value throws here.
     *
     * @example
     * ```ts
     * builder.setBranding({ name: 'RateBell', iconUrl: '/favicon.svg', qdName: 'RateBell CLI' });
     * ```
     */
    setBranding(branding: AdminBranding): QdAdminBuilder {
        this._branding = validateAdminBranding(branding);
        return this;
    }

    /**
     * Authenticate the Console through the users plugin
     * (`usersPlugin.serverAuth`): login uses the users auth service and
     * requires the `admin:access` permission (`admin` has it via `*`). The
     * static credentials are then ignored.
     */
    setAuthProvider(provider: AdminAuthProvider): QdAdminBuilder {
        this._authProvider = provider;
        return this;
    }

    /**
     * Where the host application signs users in, shown by the Console in external
     * sign-in mode (the users plugin with an external auth adapter) and returned by
     * `GET /api/v1/qd/auth/mode`. An absolute `http(s)` URL or a root-relative path
     * (`/sign-in`); anything else (e.g. `javascript:` or `//host`) makes `build()` throw.
     *
     * The Console sends users back: it fills `{returnTo}` in the URL, or appends
     * `returnTo=`, with the Console page they were on (e.g. a terminal link's approval
     * page); after signing in, the host opens that URL with `#token=<bearer token>`.
     */
    setSignInUrl(url: string | undefined): QdAdminBuilder {
        this._config.signInUrl = url;
        return this;
    }

    /**
     * Origins allowed to embed the Console in a frame (default none: only the server's own origin may).
     * The Console always sends `Content-Security-Policy: frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`;
     * with origins set the policy becomes `frame-ancestors 'self' <origins>` and `X-Frame-Options` is left out.
     */
    setAllowFraming(origins: string[] | undefined): QdAdminBuilder {
        const list = (origins ?? []).map((o) => String(o).trim().replace(/\/+$/, ''));
        for (const o of list) {
            if (!/^https?:\/\/[^\s;,'"]+$/i.test(o)) throw new Error(`invalid framing origin: ${o}`);
        }
        this._allowFraming = list;
        return this;
    }

    /**
     * The default of the setting "Open the Console at the server's address" (`console` / `address` / `redirectRoot`, off unless set): for an app that
     * only serves the Console, `GET /` redirects to it. A value stored from the Console wins over this one.
     */
    setRedirectRoot(value: boolean): QdAdminBuilder {
        this._redirectRoot = value;
        return this;
    }

    /**
     * The default HTML of a page the server answers itself (404, 403, 500 or 503; setting `console` / `errorPages`): a value stored from the Console wins over it.
     * The tokens `{{path}}`, `{{status}}`, `{{serverName}}` and `{{homeUrl}}` are filled in escaped; at most 256 KB; no script, iframe, object, embed, base, http-equiv or on... attributes
     * (`build()` throws on such a page). `html: undefined` takes the default back.
     */
    setErrorPage(status: 404 | 403 | 500 | 503, html: string | undefined): QdAdminBuilder {
        if (![404, 403, 500, 503].includes(status)) throw new Error(`no error page for status ${String(status)}`);
        if (html === undefined) this._errorPages.delete(status);
        else this._errorPages.set(status, html);
        return this;
    }

    /**
     * Set admin credentials.
     */
    setCredentials(username: string, password: string): QdAdminBuilder {
        this._config.setCredentials(username, password);
        return this;
    }

    /**
     * Set JWT signing secret. If not set, reads from QD_ADMIN_JWT_SECRET
     * env var or generates a random secret.
     */
    setJwtSecret(secret: string): QdAdminBuilder {
        this._jwtSecret = secret;
        this._config.setJwtSecret(secret);
        return this;
    }

    /**
     * Keeps the `logs` config (log buffer size and level) provider's changes in `store` (its own store) instead of the server's default
     * one; the host's store for the provider's id (`config.stores`, `builder.setConfigStore(store, id)`) still wins.
     */
    setConfigStore(store: IQdConfigStore | undefined): QdAdminBuilder {
        this._configStore = store;
        return this;
    }

    /**
     * Set the number of registered jobs (for status endpoint).
     */
    setRegisteredJobs(count: number): QdAdminBuilder {
        this._registeredJobs = count;
        return this;
    }

    /**
     * Set additional enabled features (for status endpoint).
     * Features like 'filesystem' and 'jobs' are auto-detected;
     * use this to add custom features.
     */
    setEnabledFeatures(features: string[]): QdAdminBuilder {
        this._enabledFeatures = features;
        return this;
    }

    /**
     * Build the admin plugin, returning the Express router and auth middleware.
     */
    build(deps: QdAdminBuildDeps): QdAdminPluginResult {
        const { registry, eventSocketManager, builder, executor, broadcastFn, eventBus } = deps;
        this._config.validate();
        // Read on every request: the users plugin sets it when it is mounted (possibly after this build).
        const isExternal = () => !!builder.serverOptions?.externalAuthentication;

        if (!this._authProvider && this._config.usesDefaultCredentials()) {
            console.warn('[qd-admin] WARNING: Using default admin credentials. Set QD_ADMIN_USERNAME and QD_ADMIN_PASSWORD environment variables.');
        }

        // Resolve JWT secret: explicit > env var > random
        const secret = this._jwtSecret
            ?? process.env.QD_ADMIN_JWT_SECRET
            ?? crypto.randomBytes(32).toString('hex');

        // Create services
        const moduleRegistry = new ModuleRegistry(registry, builder);

        // Register the module registry as a processor filter so that
        // disabled modules' commands are blocked at execution time.
        if (executor) {
            executor.addFilter(moduleRegistry);
        }
        const logBuffer = new LogRingBuffer();
        // The log store a plugin published (logs-seq): looked up at each request, so the order the plugins load in does not matter
        const logStore = () => builder.pluginServices?.get<QdLogStore>(LOGS_STORE_SERVICE);

        const broadcast: (msg: Record<string, unknown>) => void =
            broadcastFn
            ?? (eventBus
                ? ({ type, ...data }) => void eventBus.publish(String(type), data)
                : (msg) => eventSocketManager.broadcastMessage(msg));
        logBuffer.setBroadcastFn(broadcast);
        // A warning or error of another copy, forwarded over the events transport (contract 29.1), joins this buffer with the copy's name
        logBuffer.interceptConsole();

        // Create auth middleware
        const authMiddleware = createAuthMiddleware(secret, this._authProvider, isExternal);

        // Create main router
        const router = Router();

        // Auth routes (login is unauthenticated, /me requires auth)
        const authResult = createAuthController(this._config, secret, this._authProvider, isExternal);
        router.use('/auth', authResult.router);

        // Auth is applied per admin route group (not router-wide): this router
        // is mounted at the shared /api/v1/qd prefix, so an unscoped
        // `router.use(authMiddleware)` would reject requests meant for other
        // plugins mounted at the same prefix (e.g. the users plugin).

        // Status
        const registeredJobs = this._registeredJobs;
        const enabledFeatures = this._enabledFeatures;
        const statusDeps: StatusDeps = {
            getActiveWsConnections: () => eventSocketManager.getClients().length,
            getActiveShellSessions: () => 0,
            getRegisteredCommands: () => registry.processors.length,
            getRegisteredJobs: () => registeredJobs,
            getAppInfo: () => builder.appInfo,
            getInstanceId: () => builder.instanceId || undefined,
            getEnabledFeatures: () => {
                const features: string[] = [...enabledFeatures];
                const hasFilesystem = !!(builder.fileStorageProvider || builder.fileSystemOptions);
                if (hasFilesystem && !features.includes('filesystem')) {
                    features.push('filesystem');
                }
                const hasJobs = registeredJobs > 0 || !!builder.serverOptions?.jobsEnabled;
                if (hasJobs && !features.includes('jobs')) {
                    features.push('jobs');
                }
                // The audit plugin serves the audit log (GET /api/v1/qd/audit); the users plugin adds it
                const hasAudit = (builder.installedPlugins ?? []).some((p) => p.id === AUDIT_PLUGIN_ID);
                if (hasAudit && !features.includes('audit')) {
                    features.push('audit');
                }
                return features;
            },
        };
        // Status history: sampled every 15 seconds (unref'd timer, stopped by dispose)
        const statusSampler = new StatusSampler(statusDeps);
        statusSampler.start();
        router.use('/status', authMiddleware, createStatusController(statusDeps, statusSampler, () => builder.serviceHealth));
        router.use('/attention', authMiddleware, createAttentionController(() => builder.attention));

        // Pages plugins add to the Console (docs/extensions.md of the Console repo); the Console
        // filters them by the user's permissions, each plugin's own API enforces them
        // Console plugins from the marketplace: pages added and removed at runtime, served from this server
        let bus = eventBus;
        let marketplace: ConsoleMarketplace | undefined;
        // The Console plugins' settings saved on another copy are read again here (contract 35.2): once there is a bus and the provider
        let reloadOff: (() => void) | undefined;
        const subscribeReload = (): void => {
            if (reloadOff || !bus || !marketplace || !builder.configReloader) return;
            reloadOff = bus.subscribe(QD_CONFIG_CHANGED_EVENT, builder.configReloader.handler(marketplace.config.reloadSource), { title: 'Reloads changed settings', system: true });
        };
        // Kept in the server's data directory unless the marketplace names its own folder
        const dataDir = builder.serverPlugins?.dataDir ?? resolve(process.env[QD_DATA_DIR_ENV] || 'qd-data');
        const explicitConsoleDir = this._marketplace !== false ? this._marketplace.dir : undefined;
        const consolePluginsDir = explicitConsoleDir ?? (this._marketplace !== false ? resolveConsolePluginsDir(dataDir) : undefined);
        const consoleFolderHint = explicitConsoleDir ? "Set the plugin store's dir to a writable folder" : DATA_DIR_HINT;
        const addExtension = builder.addConsoleExtension;
        const removeExtension = builder.removeConsoleExtension;
        const extensionList = () => (builder.consoleExtensions ?? []) as ReadonlyArray<{ id: string }>;
        if (this._marketplace !== false && addExtension && removeExtension) {
            const add = addExtension.bind(builder);
            const remove = removeExtension.bind(builder);
            marketplace = new ConsoleMarketplace({ ...this._marketplace, dir: consolePluginsDir }, {
                folderHint: consoleFolderHint,
                extensions: {
                    list: extensionList,
                    add: (extension) => void add(extension),
                    remove,
                },
                serverPlugins: () => builder.installedPlugins ?? [],
                audit: () => builder.auditSink,
                publish: (type, data) => {
                    if (bus) void bus.publish(type, data);
                    else eventSocketManager.broadcastMessage({ type, ...data });
                    updates?.refreshInstalled();
                },
                publishConfigChanged: (data) => {
                    // `origin`: the copies that did not save it read the section again (contract 35.2)
                    const withOrigin = builder.instanceId ? { ...data, origin: builder.instanceId } : data;
                    if (bus) void bus.publish(QD_CONFIG_CHANGED_EVENT, withOrigin);
                    else eventSocketManager.broadcastMessage({ type: QD_CONFIG_CHANGED_EVENT, ...withOrigin });
                },
            });
            marketplace.load();
            subscribeReload();
            router.use('/console/marketplace', authMiddleware, createConsoleMarketplaceController(marketplace));
        }

        // Server plugins from the marketplace: installed with npm into <dataDir>/server-plugins, loaded at the next start
        let serverMarketplace: ServerPluginMarketplace | undefined;
        let serverFolderHint = DATA_DIR_HINT;
        if (this._marketplace !== false && builder.serverPlugins) {
            serverFolderHint = resolve(builder.serverPlugins.dir).startsWith(resolve(builder.serverPlugins.dataDir) + sep)
                ? DATA_DIR_HINT
                : 'Set serverPlugins.dir to a writable folder';
            serverMarketplace = new ServerPluginMarketplace(this._marketplace, {
                plugins: builder.serverPlugins,
                folderHint: serverFolderHint,
                installedPlugins: () => builder.installedPlugins ?? [],
                restart: builder.restart,
                audit: () => builder.auditSink,
                secrets: () => (builder as unknown as { secrets?: never }).secrets,
                publish: (type, data) => {
                    if (bus) void bus.publish(type, data);
                    else eventSocketManager.broadcastMessage({ type, ...data });
                    updates?.refreshInstalled();
                },
            });
            // The setup wizard of an installed plugin: its settings, vault, connections and the users plugin's groups, read when asked (they start after this plugin)
            const setupService = new PluginSetupService({
                marketplace: serverMarketplace,
                config: () => builder.config,
                secrets: () => (builder as unknown as { secrets?: never }).secrets,
                connections: () => (builder as unknown as { connections?: never }).connections,
                directory: () => builder.pluginServices?.get<{ directory?: PluginSetupDirectory }>('users')?.directory,
                groupsReadOnly: () => builder.pluginServices?.get<{ groupsReadOnly?: boolean }>('users')?.groupsReadOnly === true,
            });
            router.use('/server/marketplace', authMiddleware, createServerMarketplaceController(serverMarketplace, setupService));
        }

        // Updates: the marketplace's newer versions and the server package's, checked every 6 hours and on demand
        let updates: UpdateChecker | undefined;
        let unregisterUpdateHealth: (() => void) | undefined;
        // The cache the last result is kept in (the namespace `admin`, key `updates`): one copy checks, the others read (contract 35.5)
        let updatesCache: IQdCache | undefined;
        if (this._marketplace !== false && (marketplace || serverMarketplace)) {
            const fetchFn = this._marketplace.fetch ?? (globalThis as { fetch?: MarketplaceFetch }).fetch;
            if (fetchFn) {
                // The Plugin store and the npm registry are read by the update check: listed from the start, ok after the first check that read them
                if (marketplace || serverMarketplace) builder.serviceHealth?.register('plugin-store', 'Plugin store', describedUrl(serverMarketplace?.url ?? marketplace?.url));
                builder.serviceHealth?.register('npm-registry', 'npm registry', redactUrl(serverMarketplace?.npmRegistry ?? DEFAULT_NPM_REGISTRY));
                // Taken out of the list when the plugin stops (contract 38)
                unregisterUpdateHealth = () => {
                    builder.serviceHealth?.unregister?.('plugin-store');
                    builder.serviceHealth?.unregister?.('npm-registry');
                };
                updates = new UpdateChecker(
                    {
                        console: marketplace,
                        server: serverMarketplace,
                        serverVersion: () => (builder.installedPlugins ?? []).find((p) => p.id === SERVER_CORE_PACKAGE)?.version ?? null,
                        npmRegistry: serverMarketplace?.npmRegistry ?? DEFAULT_NPM_REGISTRY,
                        fetch: fetchFn,
                        timeoutMs: this._marketplace.timeoutMs,
                        notifications: () => builder.notifications,
                        scheduler: () => builder.pluginServices?.get<UpdateCheckScheduler>('jobs.scheduler'),
                        cache: () => updatesCache,
                        file: join(dataDir, UPDATES_FILE),
                        health: () => builder.serviceHealth,
                    },
                    this._updates,
                );
                router.use('/updates', authMiddleware, createUpdatesController(updates));
                // After the host's own mounts (the jobs plugin may come later) and the runtime plugins
                const checker = updates;
                setImmediate(() => {
                    void Promise.resolve((() => { const plugins = builder.serverPlugins as { whenLoaded?(): Promise<unknown>; ready?(): Promise<unknown> } | undefined; return plugins?.whenLoaded?.() ?? plugins?.ready?.(); })()).then(() => checker.start(), () => checker.start());
                });
            }
        }

        // One WARNING at startup when installing would fail: a folder that cannot be created or written
        const writableFolders: Array<{ dir: string; hint: string }> = [];
        if (marketplace && marketplace.install !== 'off') writableFolders.push({ dir: marketplace.dir, hint: consoleFolderHint });
        if (serverMarketplace && serverMarketplace.install !== 'off' && builder.serverPlugins?.enabled) {
            writableFolders.push({ dir: builder.serverPlugins.dir, hint: serverFolderHint });
        }
        const folderWarning = unwritableFoldersWarning(writableFolders);
        if (folderWarning) console.warn(folderWarning);

        // The `console` config provider (settings of the Console for every user): `navigation.hiddenPages` marks pages `menu: false`
        const errorPages = builder.pluginServices?.get<ErrorPagesService>('server.errorPages');
        const consoleConfig = createConsoleConfigProvider({ refusal: () => errorPages?.refusal }).setStore(this._configStore) as ReturnType<typeof createConsoleConfigProvider>;
        const PAGE_SETTINGS = { 404: 'notFound', 403: 'noAccess', 500: 'serverError', 503: 'maintenancePage' } as const;
        for (const [status, html] of this._errorPages) {
            const refusal = errorPages?.refusal(html);
            if (refusal) throw new Error(`the ${status} page ${refusal}`);
            consoleConfig.setRuntimeDefault('errorPages', PAGE_SETTINGS[status as 404], html);
        }
        if (errorPages) {
            errorPages.custom = (status) => consoleConfig.errorPage(PAGE_SETTINGS[status]);
            errorPages.maintenance = () => consoleConfig.maintenance();
            errorPages.serverName = () => this._branding?.name;
            // The start address: `/` while a site or the Console redirect answers it, else the Console
            errorPages.homeUrl = async (req) => {
                const root = rootService;
                const base = req.baseUrl ?? '';
                if (root?.consoleRedirect?.()) return `${base}/`;
                for (const owns of root?.owners ?? []) if (await owns(req).catch(() => false)) return `${base}/`;
                return `${base}/qd/admin/`;
            };
        }
        if (this._redirectRoot !== undefined) consoleConfig.setRuntimeDefault('address', 'redirectRoot', this._redirectRoot);
        // `/` goes to the Console while the setting is on (read on every request: a change applies without a restart); nothing else is handled
        const rootService = builder.pluginServices?.get<{ consoleRedirect?: () => boolean; owners: Array<(req: Request) => Promise<boolean>> }>('server.root');
        if (rootService) rootService.consoleRedirect = () => consoleConfig.redirectRoot();
        const rootHandler: RequestHandler = (req, res, next) => {
            if ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/' && consoleConfig.redirectRoot()) {
                // A live site at the root wins; the Console stays at /qd/admin
                void (async () => {
                    for (const owns of rootService?.owners ?? []) {
                        if (await owns(req).catch(() => false)) return next();
                    }
                    res.redirect(302, `${req.baseUrl}/qd/admin/`);
                })();
                return;
            }
            next();
        };

        // The Console's pages
        router.get('/console/extensions', authMiddleware, (_req, res) => {
            res.setHeader('Cache-Control', 'no-cache');
            const hidden = consoleConfig.hiddenPages();
            const extensions = extensionList().map((e) => {
                const pkg = marketplace?.packageOf(e.id);
                const entry = pkg ? { ...e, source: 'marketplace', package: pkg } : e;
                // No `menu` field unless the page is hidden, so the answer is unchanged when nothing is
                return hidden.has(e.id) ? { ...entry, menu: false } : entry;
            });
            res.json({ extensions });
        });

        // The built-in error pages, for the editor of the settings (`console` / `errorPages`) to start from and to preview "Reset to default"
        router.get('/console/error-pages/defaults', authMiddleware, (req, res) => {
            res.setHeader('Cache-Control', 'no-cache');
            const language = typeof req.query.language === 'string' ? req.query.language : String(req.headers['accept-language'] ?? '');
            const kinds = [[404, 'notFound'], [403, 'noAccess'], [500, 'serverError'], [503, 'maintenancePage']] as const;
            res.json({ items: kinds.map(([status, setting]) => ({ status, setting, html: errorPages?.defaultPage(status, language) ?? '' })), total: kinds.length });
        });

        // Plugins
        const dependencyGraph = () => pluginDependencyGraph(builder.serverPlugins?.states() ?? [], (builder.installedPlugins ?? []) as ReadonlyArray<AbstractionsInstalledPlugin>);
        const installedWithIds = () => installedPluginsWithIds((builder.installedPlugins ?? []) as ReadonlyArray<AbstractionsInstalledPlugin>, builder.serverPlugins?.states() ?? []);
        router.use('/plugins', authMiddleware, createPluginsController(moduleRegistry, installedWithIds, dependencyGraph));

        // Config: the server's config providers (builder.config), with the plugin's own
        const authMode = () => (this._authProvider ? (isExternal() ? 'external' : 'users') : 'password') as 'password' | 'users' | 'external';
        const configProviders: IQdConfigProvider[] = [
            createAdminAuthConfigProvider(this._config, authMode, () => !!this._jwtSecret || !!process.env.QD_ADMIN_JWT_SECRET),
            createLogsConfigProvider(logBuffer).setStore(this._configStore),
            consoleConfig,
            // The Console plugins' settings: the host's store for `console-plugins` else the default store
            ...(marketplace ? [marketplace.config] : []),
        ];
        for (const provider of configProviders) {
            if (builder.addConfigProvider && !builder.configProviders?.some((p) => p.id === provider.id)) {
                builder.addConfigProvider(provider);
            }
        }
        router.use('/config', authMiddleware, createConfigController(() => builder.config));

        // Logs
        router.use('/logs', authMiddleware, createLogsController(logBuffer, logStore));

        // WebSocket clients
        router.use('/ws/clients', authMiddleware, createWsClientsController(eventSocketManager));

        // Console SPA static file serving
        const consoleRouter = Router();
        // The Console (pages and assets) is not embeddable by other sites: clickjacking
        const framing = [...this._allowFraming];
        consoleRouter.use((_req, res, next) => {
            res.setHeader('Content-Security-Policy', `frame-ancestors 'self'${framing.length ? ` ${framing.join(' ')}` : ''}`);
            if (!framing.length) res.setHeader('X-Frame-Options', 'SAMEORIGIN');
            next();
        });
        const consoleDistDir = resolveConsoleDir(this._consoleDir);

        // Color scheme and branding, read by the Console before its first render
        // (public, like the Console itself: the login page uses it too)
        const themeJson = JSON.stringify(this._branding ? { ...this._theme, branding: this._branding } : this._theme);
        consoleRouter.get('/theme.json', (_req, res) => {
            res.set('Cache-Control', 'no-cache');
            res.type('application/json').send(themeJson);
        });

        if (consoleDistDir) {
            // Hashed assets never change under their name; the page that names them is looked at every time
            let assetsDir = join(consoleDistDir, 'assets') + sep;
            try {
                assetsDir = join(realpathSync(consoleDistDir), 'assets') + sep;
            } catch {
                // the folder is checked as given
            }
            const cacheHeaders = (res: { setHeader(name: string, value: string): unknown }, file: string) => {
                if (file.startsWith(assetsDir) || file.startsWith(join(consoleDistDir, 'assets') + sep)) res.setHeader('Cache-Control', QdCacheControl.immutable);
                else if (file.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
            };
            // The compressible files (scripts, styles, pages ...) are sent compressed (br or gzip) when the client accepts it; the rest, and
            // Range requests, by express.static as before
            consoleRouter.use(qdCompressedStatic(consoleDistDir, { setHeaders: cacheHeaders }));
            consoleRouter.use(expressStatic(consoleDistDir, { setHeaders: (res, file) => cacheHeaders(res, file) }));

            // SPA fallback: serve index.html for all non-file routes
            consoleRouter.get('*', (req, res) => {
                res.setHeader('Cache-Control', 'no-cache');
                const index = join(consoleDistDir, 'index.html');
                void qdServeCompressedFile(req, res, index).then((done) => {
                    if (!done) res.sendFile(index);
                });
            });
        } else {
            consoleRouter.get('*', (_req, res) => {
                res.status(404).json({
                    error: 'Qodalis Console not found. Ensure the package was built with "npm run copy-console" or install @qodalis/console.',
                });
            });
        }

        const dispose = () => {
            updates?.stop();
            unregisterUpdateHealth?.();
            clearInterval(authResult.cleanupInterval);
            statusSampler.stop();
            logBuffer.restoreConsole();
        };

        const adminCommand = new CliAdminCommandProcessor({
            statusDeps,
            sampler: statusSampler,
            moduleRegistry,
            logBuffer,
            logStore,
            clients: eventSocketManager,
            installedPlugins: () => builder.installedPlugins ?? [],
            dependencyGraph,
            marketplace,
            serverMarketplace,
            restart: builder.restart,
            pluginStates: () => builder.serverPlugins?.states() ?? [],
            updates,
            errorPages: {
                config: () => builder.config,
                errorPages: () => errorPages,
                files: () => builder.pluginServices?.get('filesystem.files'),
            },
        });

        return {
            prefix: '/api/v1/qd',
            consolePrefix: '/qd/admin',
            router,
            consoleRouter,
            rootHandler,
            authMiddleware,
            logBuffer,
            statusSampler,
            publicRoutes: ['POST /api/v1/qd/auth/login', 'GET /api/v1/qd/auth/mode'],
            dispose,
            // The Plugin store's lists and details are kept in the server's cache (the namespace `admin`, tag `marketplace`)
            setCache: (cache) => {
                updatesCache = cache;
                if (marketplace) marketplace.lists.cache = cache;
                if (serverMarketplace) serverMarketplace.lists.cache = cache;
            },
            installedPlugin: adminInstalledPlugin,
            events: ADMIN_EVENTS,
            routePermissions: [
                { path: '/api/v1/qd/config', read: QdConfigPermissions.Read, write: QdConfigPermissions.Write },
                { path: '/api/v1/qd/console/marketplace', read: 'admin:access', write: CONSOLE_INSTALL_PERMISSION },
                { path: '/api/v1/qd/server/marketplace', read: 'admin:access', write: PLUGINS_INSTALL_PERMISSION },
            ],
            configProviders,
            // The pages of the Console's menu, for the setting that hides some of them
            choices: [
                {
                    id: 'console-pages',
                    provider: () => ((builder.consoleExtensions ?? []) as ReadonlyArray<{ id: string; title?: string; group?: string }>).map((e) => ({ value: e.id, label: e.title ?? e.id, ...(e.group ? { group: e.group } : {}) })),
                },
            ],
            module: {
                name: ADMIN_MODULE_NAME,
                version: adminInstalledPlugin.version ?? '1.0.0',
                description: 'Server administration from the terminal: status, command modules, WebSocket clients, logs',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '🛠️',
                processors: [adminCommand, new AttentionProcessor(() => builder.attention)],
            },
            // `plugin-store`: the Plugin store client for other plugins (the site plugin installs themes from the store with it)
            shared: [{ name: 'logs.remote', value: (entry: LogEntry) => logBuffer.push(entry) }, ...(serverMarketplace ? [{ name: 'plugin-store', value: serverMarketplace.storeApi() }] : [])],
            marketplace,
            serverMarketplace,
            assetRoutes: marketplace ? [{ prefix: CONSOLE_MODULES_PREFIX, handler: marketplace.handler }] : [],
            setEventBus: (eventBus: IQdEventBus) => {
                bus ??= eventBus;
                subscribeReload();
            },
            updates,
            mcpProviders: [...(updates ? [updatesMcpProvider(updates)] : []), ...(serverMarketplace ? [pluginsMcpProvider(serverMarketplace, builder.config, anonymousRefusalOf(builder))] : [])],
        };
    }

    /**
     * Set the path to the Console's build (the directory with its `index.html`).
     * If not set, the builder will try to resolve it automatically.
     */
    setConsoleDir(dir: string): QdAdminBuilder {
        this._consoleDir = dir;
        return this;
    }
}

/**
 * The server's rule for anonymous callers (`QdBuilder.anonymousRefusal`). A host that does not provide it gets the strict one: a call with no caller
 * is refused, so the tools that change the server never run anonymously by default.
 */
export function anonymousRefusalOf(builder: { readonly anonymousRefusal?: (permissions: string[]) => string | undefined }): (permissions: string[]) => string | undefined {
    const rule = builder.anonymousRefusal;
    if (typeof rule === 'function') return (permissions) => rule(permissions);
    return () => (getQdCaller() ? undefined : 'sign-in required: this server does not provide the anonymous-admin rule, so a call needs a signed-in caller');
}

// The server's MCP tool shape, repeated here so the plugin does not depend on @qodalis/server-node
// (mountPlugin registers `mcpProviders` with the server's MCP endpoint).
type AdminMcpPropertySchema = { type: 'string' | 'integer' | 'boolean' | 'object'; description?: string; default?: unknown; enum?: string[] };

/** An MCP tool of the admin plugin (structurally the server's `McpTool`). */
export interface AdminMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, AdminMcpPropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
    call(args: Record<string, unknown>, context: AdminMcpContext): Promise<AdminMcpResult>;
    /** The class of a call, when it depends on the arguments (without it: from the annotations). */
    classify?(args: Record<string, unknown>, context: AdminMcpContext): 'read' | 'change' | 'destructive';
    /** A dry run that changes nothing, as output blocks. */
    preview?(args: Record<string, unknown>, context: AdminMcpContext): Promise<{ blocks: CliOutputBlock[] }>;
}

/** The caller of a tool call (structurally the server's `McpToolCallContext`). */
export interface AdminMcpContext {
    auth?: { userId?: string; userName?: string; permissions?: string[] };
}

/** The result of a tool call (structurally the server's `McpToolResult`). */
export interface AdminMcpResult {
    text: string;
    structured?: Record<string, unknown>;
    blocks?: CliOutputBlock[];
    isError: boolean;
}

/** `updates_list`: the update checker's last result (`check: true` checks first). */
function updatesMcpProvider(checker: UpdateChecker): { name: string; getTools(): AdminMcpTool[] } {
    return {
        name: 'updates',
        getTools: () => [
            {
                name: 'updates_list',
                description:
                    'List the available updates: Console and server plugins installed from the plugin store with a newer version, plugins added in code with a newer package, and the server package; check: true asks the plugin store first',
                inputSchema: {
                    type: 'object' as const,
                    properties: { check: { type: 'boolean' as const, description: 'Check now instead of answering the last result' } },
                    required: [] as string[],
                    additionalProperties: false as const,
                },
                requiredPermissions: [] as string[],
                annotations: { readOnlyHint: true },
                call: async (args: Record<string, unknown>, context: { auth?: { permissions?: string[] } }) => {
                    if (context.auth && !canReadUpdates(context.auth.permissions ?? [])) {
                        return { text: 'forbidden: missing permission updates:read', isError: true };
                    }
                    const result = args.check === true ? await checker.check() : await checker.current();
                    const lines = [...result.consolePlugins, ...result.serverPlugins, ...result.codePlugins, ...(result.server?.updateAvailable ? [result.server] : [])].map(
                        (i) => `${i.kind === 'dashboard' ? 'console' : i.kind} ${i.package}: ${i.current ?? '?'} -> ${i.latest ?? '?'} (${i.canUpdate ? 'update from the Console' : (i.reason ?? 'update in code')})`,
                    );
                    const text = `${result.count} update(s) available; last checked ${result.checkedAt ?? 'never'}${result.error ? ` (${result.error})` : ''}${lines.length ? `\n${lines.join('\n')}` : ''}`;
                    return { text, structured: { ...result } as Record<string, unknown>, isError: false };
                },
            },
        ],
    };
}
