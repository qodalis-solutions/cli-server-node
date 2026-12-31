import { boundPluginServices } from './server-plugins/bound-services';
import { randomUUID } from 'crypto';
import { createRequire } from 'module';
import { installAsyncHandlerSupport } from './express-async';
import { createErrorPages, isApiPath, wantsHtmlPage, type ServerErrorPagesService } from './error-pages/error-pages';
import { CustomEventTypes } from './events/custom-event-types';
import { createChoicesRouter } from './config/choices-controller';
import express, { Express, NextFunction, Request, RequestHandler, Response, Router } from 'express';
import cors from 'cors';
import type { QdSocketLimits } from './services/qd-event-socket-manager';
import { CliCommandRegistry, CliCommandExecutorService, QdEventBus, QdEventSocketManager, QdLogSocketManager } from './services';
import { withFileStorageEvents } from './filesystem/file-storage-events';
import { QdBuilder } from './extensions';
import { DATA_EXPLORER_POLICY_SERVICE, DATA_EXPLORER_SAVED_QUERIES_SERVICE, type DataExplorerSourcePolicy } from './extensions/qd-builder';
import { createQdController } from './controllers/qd-controller';
import { CliPromptStreams } from './services/cli-prompt-streams';
import { createQdEventsController } from './controllers/qd-events-controller';
import { createQdCacheController } from './controllers/qd-cache-controller';
import { CliCacheCommandProcessor } from './processors/cli-cache-command-processor';
import { ConfigStoreSecretMountStore, JsonFileSecretMountStore, SecretMounts, QdSecrets, CliSecretsCommandProcessor, DEFAULT_SECRET_SETTINGS, SECRET_EXPIRY_HEALTH_ID, SECRET_EXPIRING_EVENT, SecretExpiryMonitor, SecretUsageStore, createSecretsConfigProvider, type SecretSettings, ConfigStoreSecretStore, JsonFileSecretStore, createConfigSecretResolver, createSecretsRouter, findPlainTextSettings, generateSecretKey, migratePlainTextSettings, settingsUsing, loadSecretKeys, parseKnownEnvironments, resolveSecretEnvironment, settingsRenameRewriter, type QdSecretKeys, type QdSecretsApiOptions } from './secrets';
import { DownloadTickets } from './filesystem/download-tickets';
import { QdCache, QdCachePluginService } from './cache/qd-cache';
import { CONFIG_RELOAD_HEALTH_ID, CONFIG_RELOAD_TITLE, ConfigReloader } from './config/config-reloader';
import { MemoryCacheStore } from './cache/memory-cache-store';
import { QdEventCatalog, EVENTS_CATALOG_SERVICE } from './events/qd-event-catalog';
import { QdEventSubscribersRegistry } from './events/qd-event-subscribers';
import { CliEventsCommandProcessor } from './processors/cli-events-command-processor';
import { CORE_EVENT_DECLARATIONS } from './events/core-event-declarations';
import { CliPluginCommandExecutorService } from './services/cli-plugin-command-executor';
import { createQdVersionController } from './controllers/qd-version-controller';
import { createFilesystemRouter } from './controllers/filesystem-controller';
import { FileService } from './filesystem/file-service';
import { OsFileStorageProvider, createFilesystemFlowSteps, filesystemConsolePage, getFileUsageRegistry } from '@qodalis/server-plugin-filesystem';
import { findDuplicateKey } from './utils/duplicate-keys';
import { DATA_EXPLORER_FACADE_SERVICE, ConfigStoreDataExplorerSourceStore, DataExplorerExecutor, DataExplorerFacade, DataExplorerService, DataExplorerSourceManager, JsonFileDataExplorerSourceStore, createDataExplorerController, createSourcesAdminRouter, dataExplorerConsolePage } from '@qodalis/server-plugin-data-explorer';
import type { DataExplorerManagerPolicy } from '@qodalis/server-plugin-data-explorer';
import { isValidSecretName, DATA_EXPLORER_SOURCES_SERVICE, type QdChoiceRegistration, type DataExplorerSourceStore } from '@qodalis/server-abstractions';
import type { DataExplorerSavedQueryStore } from '@qodalis/server-plugin-data-explorer';
import { createLogger } from './utils/logger';
import { CopiesService } from './events/copies';
import { RemoteLogs, LOGS_REMOTE_SERVICE, type RemoteLogEntry } from './events/remote-logs';
import { createQdCopiesController } from './controllers/qd-copies-controller';
import { version as SERVER_PACKAGE_VERSION } from '../package.json';
import { CpuMeter } from './utils/cpu-meter';
import {
    QdServerAuthContext,
    QdServerRuntimeOptions,
    IQdServerAuth,
    clientAddress,
    isOriginAllowed,
    isSameOrigin,
    trustedProxyHops,
    authHasPermission,
} from './auth/qd-server-auth';
import {
    CACHE_SERVICE,
    type IQdCache,
    type IQdCacheStore, DATA_EXPLORER_SERVICE, DataExplorerCaller, hasQdPermission, runWithRequestOrigin } from '@qodalis/server-abstractions';
import { requestOrigin } from './auth/qd-server-auth';
import { HostPolicy, parseAllowedHosts, type QdRequestGate } from './auth/allowed-hosts';
import { anonymousAdminRefusal } from './auth/anonymous-admin';
import { getQdCaller, withToolOrigin } from './auth/qd-caller';
import { createServerAuthGate, isUnderPrefix, normalizePath, type QdRoutePermission } from './auth/qd-server-auth-gate';
import { QdShellOptions, tokensEqual } from './services/qd-shell-options';
import { SHELL_TICKET_TTL_SECONDS } from './services/qd-shell-tickets';
import { ShellCapabilities } from './controllers/qd-version-controller';
import {
    QdMcpOptions,
    CommandsMcpToolProvider,
    DataExplorerMcpToolProvider,
    FilesystemMcpToolProvider,
    JobsMcpToolProvider,
    McpToolProvider,
    MCP_SERVER_NAME,
    MCP_SERVER_VERSION,
    ServerMcpToolProvider,
    collectMcpTools,
    createMcpController,
    createMcpPreGate,
    resolveMcpOptions,
} from './mcp';
import { createQdTools, QD_TOOLS_SERVICE } from './tools/qd-tools';
import type { QdJobScheduler } from '@qodalis/server-plugin-jobs';
import { JOB_FILTERS } from '@qodalis/server-plugin-jobs';
import {
    QdConsoleExtension,
    QdConsoleModulePage,
    QdInstalledPlugin,
    IQdConfigProvider,
    IQdConfigStore,
    QdEventDeclaration,
    qdEventBusWithSource,
    EVENTS_SUBSCRIBERS_SERVICE,
    COMMANDS_EXECUTOR_SERVICE,
    IQdEventBus,
    IQdEventTransport,
    ICliModule,
    createCustomConfigProvider,
    installedPluginOf,
} from '@qodalis/server-abstractions';
import {
    CliConfigCommandProcessor,
    QdConfigService,
    QdHostConfigProvider,
    QdHostEnvironmentOptions,
    QdServerConfigProvider,
    createCorsConfigProvider,
    createFilesystemConfigProvider,
    createMcpConfigProvider,
    type QdCorsMode,
} from './config';
import { ConfigMcpToolProvider } from './mcp/providers/config-provider';
import { ShellMcpToolProvider } from './mcp/providers/shell-provider';
import { QdShellRunner } from './services/qd-shell-runner';
import type { QdPermissionInput } from './permissions/qd-permission-catalog';
import { QdServerRestart, QdServerRestartOptions, createRestartController } from './restart';
import { upgradeEnvironmentFrom300 } from './upgrade/qd-upgrade';
import { QdServerPlugins, QdServerPluginsOptions, resolveDataDir } from './server-plugins';
import { join } from 'path';
import {
    ANONYMOUS_NOTIFICATION_VIEWER,
    QdNotificationService,
    CliNotificationsCommandProcessor,
    QdNotificationsOptions,
    QdNotificationViewer,
    NOTIFICATIONS_FILE,
    NotificationsMcpToolProvider,
    createNotificationsController,
    syncAnonymousAdminNotification,
    syncPluginNotifications,
    syncRestartNotification,
} from './notifications';
import { describeEventTransport, describeCacheStore } from './health/start-descriptions';
import { HEALTH_SERVICE, describeQdConfigStore, describeQdConfigStoreName } from '@qodalis/server-abstractions';
import { QD_CONNECTIONS_CHANGED_EVENT, QD_CONNECTIONS_SERVICE, type IQdConnectionStore } from '@qodalis/server-abstractions';
import { QdConnections, CliConnectionsCommandProcessor, ConfigStoreConnectionStore, JsonFileConnectionStore, createConnectionHook, createConnectionsRouter, settingsUsingConnection, type QdConnectionsApiOptions } from './connections';
import { QD_SECRETS_CHANGED_EVENT, QD_SECRETS_SERVICE, QD_SECRET_MOUNTS_SERVICE, registerSecretRedaction, type AuditEntry, type IQdSecretStore, type IQdSecretMountStore } from '@qodalis/server-abstractions';
import type { QdAppOptions, QdEventRelay, QdEventSubscribersRegistrar, FlowStepType, IQdAttentionProvider, IQdNotifications } from '@qodalis/server-abstractions';
import { resolveAppInfo } from './health/app-info';
import type { QdServiceHealth } from './health/service-health';
import type { QdAttentionService } from './health/attention-service';
import { QD_NOTIFICATION_CHANGED_EVENT, QD_SERVER_RESTART_REQUIRED_EVENT, type QdPluginSocket } from '@qodalis/server-abstractions';

/**
 * Generic interface for plugin results that can be auto-mounted.
 * Plugins expose a `prefix` and `router`; some also have a
 * `consolePrefix` / `consoleRouter` pair.
 */
export interface MountablePlugin {
    prefix: string;
    router: Router;
    /** Where the plugin serves a UI (the admin plugin: the Qodalis Console at `/qd/admin`). */
    consolePrefix?: string;
    consoleRouter?: Router;
    /** Mounted at `/`, before the host's own routes: the admin plugin's redirect of the server's root address to the Console (it passes on everything else). */
    rootHandler?: RequestHandler;
    /** Asked before every route and every WebSocket upgrade (see `QdRequestGate`). */
    requestGate?: QdRequestGate;
    /**
     * Auth provider exposed by the users plugin. Mounting such a plugin
     * installs it: when `protectServer` is on, every server route and socket
     * then requires a users session.
     */
    serverAuth?: IQdServerAuth;
    /**
     * Routes that stay public under server protection, as `"METHOD /path"` (e.g. a plugin's
     * login); `"GET /prefix/*"` makes every GET and HEAD under the prefix public. A plugin with
     * `qdRoutes: false` may declare only paths under its own `prefix` (never a bare `/*`, only
     * GET prefixes) and its entries never open a CLI route; any other entry fails startup with
     * `invalid public route: <entry>`. Only host-route plugins may declare prefixes.
     */
    publicRoutes?: string[];
    /**
     * Receives, when mounted, a function that opens one more public route later (a provider plugin that loads after
     * its host plugin): `"GET /prefix/path"`, exact, under the plugin's own `prefix`; any other entry throws
     * `invalid public route: <entry>`. The identity plugin opens each sign-in provider's `start` and `callback` this way.
     */
    setPublicRouteRegistrar?(add: (route: string) => void): void;
    /** MCP tool providers contributed by the plugin (used when the `mcp` option is on). */
    mcpProviders?: McpToolProvider[];
    /**
     * Flow step types the plugin adds to the flows plugin: shared as the plugin service `flows.steps:<plugin>` when
     * mounted (a list, or a function returning one). The names are `<plugin>.<name>`.
     */
    flowSteps?: { plugin: string; steps: FlowStepType[] | (() => FlowStepType[]) };
    /** Choice providers the plugin brings (lists a setting, a flow step input or a filter picks from), registered when mounted; they replace a provider of the same id. */
    choices?: QdChoiceRegistration[];
    /** Plugin services the plugin offers other plugins (`flows`), shared when mounted unless a service of that name exists. */
    shared?: Array<{ name: string; value: unknown }>;
    /** Receives the server's plugin services (`commands.executor`, `flows`, ...) when mounted: the plugin looks them up when it needs them. */
    setServices?(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** Receives the server's notifications when mounted. */
    setNotifications?(notifications: IQdNotifications): void;
    /** Called when another plugin is mounted after this one: re-read what other plugins share (the flows plugin's steps and definition sources). */
    pluginsChanged?(): void;
    /** Extra fields of `GET /capabilities` (a plugin's own block, e.g. `{ reports: { formats: [...] } }`), read per request. */
    capabilities?: () => Record<string, unknown>;
    /** "Needs attention" contributors of the plugin (`GET /api/v1/qd/attention`), registered when mounted. */
    attentionProviders?: IQdAttentionProvider[];
    /** Job scheduler (the jobs plugin): enables the `jobs_*` MCP tools. */
    scheduler?: unknown;
    /** The plugin's package, listed among the installed plugins (`builder.installedPlugins`). */
    installedPlugin?: QdInstalledPlugin;
    /** Further packages the plugin brings along and serves (the users plugin: the audit plugin), listed after it. */
    installedPlugins?: QdInstalledPlugin[];
    /**
     * Permissions the plugin's routes need on a protected server: a GET or HEAD under `path` needs `read`,
     * any other method `write` (default `read`). Paths must be under the plugin's `prefix`; any other entry
     * fails startup with `invalid route permission: <path>`.
     */
    routePermissions?: QdRoutePermission[];
    /**
     * Routes a signed-in account may call even without the users plugin's `serverAccessPermission`, as `"METHOD /path"`
     * (`"METHOD /prefix/*"`: the prefix and everything below it), under the plugin's own `prefix`; any other entry fails
     * startup with `invalid self-service route: <entry>`. They still need sign-in and their own permission.
     */
    selfServiceRoutes?: string[];
    /** Terminal commands the plugin brings, registered with `builder.addModule` when mounted. */
    module?: ICliModule;
    /** Permissions the plugin checks, added to the server's catalog (`GET /api/v1/qd/permissions`) when mounted. */
    permissions?: QdPermissionInput[];
    /** Config providers the plugin brings (its settings), registered with `builder.addConfigProvider` when mounted. */
    configProviders?: IQdConfigProvider[];
    /** Pages the plugin adds to the Qodalis Console (`builder.addConsoleExtension`), registered when mounted. */
    consoleExtensions?: QdConsoleExtension[];
    /**
     * Console modules the plugin serves itself (`consoleModulePage`): each one's extension is registered and its
     * files are served at its prefix (outside the API, so the Console loads them without a token).
     */
    consolePages?: QdConsoleModulePage[];
    /**
     * Further files the plugin serves outside the API (no sign-in), each handler at its `prefix`; a handler calls
     * `next()` for what it does not serve. The admin plugin serves its marketplace Console plugins this way
     * (`/qd/modules/<id>/extension.js`), so pages installed at runtime need no new route.
     */
    assetRoutes?: Array<{ prefix: string; handler: (req: Request, res: Response, next: NextFunction) => void }>;
    /**
     * WebSocket endpoints the plugin serves (`/ws/v1/qd/<plugin>/...`), attached with the server's own sockets
     * (same origin and ticket checks; each endpoint's `permission` is checked on a protected server).
     */
    sockets?: QdPluginSocket[];
    /**
     * Per-socket changes to the messages of an event type the plugin publishes (one personalizer per type): a socket
     * that lacks a permission gets a reduced message. `can(permission)` is the receiving socket's check (always true on a
     * server that is not protected). Return undefined to send nothing to that socket.
     */
    eventPersonalizers?: Array<{ type: string; personalize(message: Record<string, unknown>, can: (permission: string) => boolean, principal: boolean): Record<string, unknown> | undefined }>;
    /**
     * The event types the plugin publishes, added to the event catalog (`GET /api/v1/qd/events/catalog`) when
     * mounted. A type another plugin (or the core) already declares fails the mount, naming both.
     */
    events?: QdEventDeclaration[];
    /** The transport events travel over (the events-database and events-rabbitmq plugins); two plugins setting one fail the mount. */
    eventTransport?: IQdEventTransport;
    /** The store the cache keeps its entries in (the cache-redis plugin); two plugins setting one fail the mount. */
    cacheStore?: IQdCacheStore;
    /** Receives the server's cache, already the namespace of the plugin's id, when mounted. */
    setCache?(cache: IQdCache): void;
    /** Resolves when the plugin finished starting (`GET /status/ready` waits for it); a rejection keeps the server not ready. */
    ready?: Promise<unknown>;
    /**
     * What this copy runs of the plugin's background work, for its heartbeat (contract 29.1): `true` it runs, `false` it is mounted but does not,
     * `null` nothing to run here. Read on every heartbeat.
     */
    copyRuns?: { jobs?: () => boolean | null; flows?: () => boolean | null; outbox?: () => boolean | null };
    /** Receives the server's event bus when mounted (the jobs and audit plugins publish their events on it). */
    setEventBus?(eventBus: IQdEventBus): void;
    /** Hands the plugin its handle on the subscribers registry (`GET /events/subscribers`); the server stamps the plugin's source. */
    setEventSubscribers?(registrar: QdEventSubscribersRegistrar): void;
    /** Hands the plugin the relay for callers that must see a transport refusal (the databases plugin's outbox). */
    setEventRelay?(relay: QdEventRelay): void;
    /** Receives the server's permission catalog when mounted (the reports plugin offers it as a select). */
    setPermissionCatalog?(catalog: { all(): QdPermissionInput[] }): void;
    /** Releases the plugin's resources (timers, pools); called by a restart's graceful shutdown. */
    dispose?(): unknown;
    /**
     * False for a plugin that serves host routes (public-api, docs, portal): its prefixes
     * are not CLI routes, so host tokens are not refused there, and it is mounted on a
     * server without CLI routes too. Default true.
     */
    qdRoutes?: boolean;
}

/** MCP extension point of a server instance. */
export interface QdServerMcp {
    /** True when the MCP endpoint is enabled. */
    readonly enabled: boolean;
    /** The endpoint path (`{basePath}/mcp`). */
    readonly path: string;
    /**
     * Registers a tool provider. On a name collision built-in feature tools win,
     * then providers in registration order, then command tools.
     */
    addProvider(provider: McpToolProvider): void;
}

const logger = createLogger('Server');

/**
 * What answers a request no route took, and an error no handler took: the server's own page for a browser (`GET`/`HEAD` accepting `text/html`, outside `/api` and `/ws`), the framework's
 * answer otherwise. It is installed on the app's own `handle`, so it runs after every route, also those mounted later (plugins installed at runtime, the host's routes added after
 * `createQdServer`). Order for an unmatched request: the plugins that own an address (`server.errorPages.notFound`: a site), maintenance (503), the 404 page.
 */
function installFinalHandler(app: express.Express, pages: ServerErrorPagesService): void {
    const original = (app as any).handle.bind(app) as (req: express.Request, res: express.Response, callback?: (err?: unknown) => void) => void;
    let defaultFinal: ((req: express.Request, res: express.Response, err?: unknown) => void) | undefined;
    const framework = (req: express.Request, res: express.Response, err?: unknown) => {
        if (!defaultFinal) {
            try {
                const finalhandler = createRequire(require.resolve('express'))('finalhandler') as (r: unknown, s: unknown, o: unknown) => (e?: unknown) => void;
                defaultFinal = (rq, rs, e) => finalhandler(rq, rs, { env: app.get('env'), onerror: (er: unknown) => logger.error('request failed: %s', String((er as Error)?.stack ?? er)) })(e);
            } catch {
                defaultFinal = (_rq, rs, e) => {
                    if (rs.headersSent) return void rs.destroy();
                    rs.status(e ? 500 : 404).type('text/plain').send(e ? 'Internal Server Error' : 'Not Found');
                };
            }
        }
        defaultFinal(req, res, err);
    };
    const reserved = /^\/(api|ws|qd)(\/|$)/i;
    const done = async (req: express.Request, res: express.Response, err?: unknown): Promise<void> => {
        if (res.headersSent) return framework(req, res, err);
        if (err) {
            const status = Number((err as { status?: number; statusCode?: number }).status ?? (err as { statusCode?: number }).statusCode);
            if (Number.isFinite(status) && status >= 400 && status < 500) return framework(req, res, err);
            // Under /api an unexpected error is JSON, with no message and no stack (the detail goes to the log once)
            if (isApiPath(req.path)) {
                logger.error('request failed: %s', String((err as Error)?.stack ?? err));
                res.status(500).json({ error: 'Internal server error', code: 'internal' });
                return;
            }
            if (!wantsHtmlPage(req)) return framework(req, res, err);
            // Never the message or the stack: a page of the server shows no detail
            logger.error('request failed: %s', String((err as Error)?.stack ?? err));
            return pages.render(req, res, 500);
        }
        // Under /api and /ws an unknown path is JSON for every method, never Express's HTML page
        if (isApiPath(req.path)) {
            res.status(404).json({ error: 'Not found', code: 'not_found' });
            return;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') return framework(req, res);
        if (!reserved.test(req.path)) {
            if (pages.maintenance?.()) return pages.render(req, res, 503);
            for (const owner of pages.notFound) if (await owner(req, res)) return;
        }
        if (res.headersSent) return;
        if (wantsHtmlPage(req)) return pages.render(req, res, 404);
        framework(req, res);
    };
    (app as any).handle = function (req: express.Request, res: express.Response, callback?: (err?: unknown) => void) {
        if (callback) return original(req, res, callback);
        original(req, res, (err?: unknown) => {
            done(req, res, err).catch((e) => {
                logger.error('the error page failed: %s', String(e));
                framework(req, res, e);
            });
        });
    };
}

/** Options for creating a standalone CLI server instance. */
/** A deployment id (contract 20.1). */
/** The routes whose write bodies may not give a key twice: the vault (folders, rules, rotate, import, export, restore, mounts), the connections and the data explorer sources. */
const REFUSES_DUPLICATE_KEYS = /^\/api\/(?:v\d+\/)?qd\/(?:secrets|connections|data-explorer\/admin\/sources)(?:\/|$)/i;
const DEPLOYMENT_ID = /^[A-Za-z0-9_-]{1,32}$/;

export interface QdServerOptions {
    /**
     * The app's name, version and build time, served by `GET /api/v1/qd/status` (`app`) and printed by `admin status`.
     * Without them: `QD_APP_VERSION` and `QD_APP_BUILT_AT` (ISO 8601) from the environment, else null.
     */
    app?: QdAppOptions;
    /** Base path for CLI routes. Defaults to '/api/qd'. */
    basePath?: string;
    /**
     * CORS configuration. `true` = permissive (any origin, no credentials),
     * `false` = disabled, or a cors options object. When omitted, CORS is
     * enabled only for `allowedOrigins` (disabled if none are set).
     */
    cors?: boolean | cors.CorsOptions;
    /**
     * Origins allowed for CORS and WebSocket upgrades (exact match; `http://host:*`
     * matches any port). Every WS upgrade with an `Origin` header is checked.
     */
    allowedOrigins?: string[];
    /**
     * The host names a server without sign-in answers (env `QD_ALLOWED_HOSTS`, comma separated; `*.example.com` allowed). A request or socket upgrade
     * whose `Host` is a domain name that is not listed (nor the host of an `allowedOrigins` entry) is refused with 403 `host_not_allowed`, because
     * DNS rebinding makes any page "same origin" with a server it reaches by a name it controls. `localhost`, `*.localhost` and IP addresses are always
     * accepted; a server with sign-in is not affected.
     */
    allowedHosts?: string[];
    /** Limits of the events sockets: `{ perUser: 20, total: 1000, queueEvents: 1000, queueBytes: 4 MB }` by default. */
    sockets?: Partial<QdSocketLimits>;
    /** The cache (contract section 11): `backend` is `memory`, `redis` or `hybrid` (default: the mounted store plugin, else memory; env `QD_CACHE_BACKEND`); `maxEntries`, `maxBytes`, `defaultTtl` (seconds) and `maxEntryBytes` also come from `QD_CACHE_MAX_ENTRIES`, `QD_CACHE_MAX_BYTES`, `QD_CACHE_DEFAULT_TTL`. */
    cache?: { backend?: 'memory' | 'redis' | 'hybrid'; maxEntries?: number; maxBytes?: number; defaultTtl?: number; maxEntryBytes?: number };
    /** Events: `transport` is `memory`, `database` or `rabbitmq` (default: the mounted transport plugin, else memory; env `QD_EVENTS_TRANSPORT`). */
    events?: { transport?: 'memory' | 'database' | 'rabbitmq' };
    /** Keep the event numbers behind `GET /events/stats` (per type and per subscriber, a history; default true; env `QD_EVENT_STATS=0` turns them off). */
    eventStats?: boolean;
    /** The id of this server instance (default: a new UUID per start); sent in the v2 events `hello`. */
    instanceId?: string;
    /**
     * The id of this deployment (`QD_DEPLOYMENT_ID`; letters, digits, `-` and `_`, at most 32): part of `cache-redis`'s default key prefix
     * (`qd:cache:<id>:`) and of `events-rabbitmq`'s default exchange (`qd.events.<id>`). Every deployment that shares a Redis or a broker
     * with another needs its own.
     */
    deploymentId?: string;
    /**
     * Accept interactive shell WebSocket sessions (default false). When enabled,
     * access is decided by one mode: users plugin mounted (ticket +
     * `shell:execute`), `shell.token`, `shell.authorize` or `shell.allowAnonymous`.
     * With none of them the shell is locked (every connection closed with 4401).
     */
    enableShell?: boolean;
    /** Remote shell security: access mode, limits, timeouts, cwd, shell binary, environment. */
    shell?: QdShellOptions;
    /**
     * Behind reverse proxies: the number of trusted proxy hops (`true` = 1,
     * `false`/0 = none, the default). The client IP (Express `req.ip`, the
     * shell's per-address limits) is the `X-Forwarded-For` entry at index
     * `len - hops` (with one hop, the rightmost entry, appended by the trusted
     * proxy); the leftmost entry when the list is shorter, the socket address
     * when the header is absent. `X-Forwarded-Proto`/`-Host` are honoured too.
     */
    trustProxy?: boolean | number;
    /**
     * Auth provider protecting the whole server (e.g. `usersPlugin.serverAuth`).
     * Can also be installed later with `setAuth()` or by `mountPlugin(usersPlugin)`.
     */
    auth?: IQdServerAuth;
    /**
     * MCP endpoint (`POST {basePath}/mcp`, off by default): AI clients call the
     * registered commands as MCP tools. `true` enables it with defaults; the object
     * form sets an allow/deny list of tools, a static bearer `token` (only without
     * an auth provider) and `instructions` returned by `initialize`.
     */
    mcp?: boolean | QdMcpOptions;
    /**
     * The most rows a table may return without paging (default 200; 0 = no limit). A larger
     * table from a command that does not page (`writePagedTable`) is cut to this many rows and
     * marked `page.truncated`, in `/execute`, `/execute/stream` and MCP command results.
     */
    maxTableRows?: number;
    /**
     * How long a prompt of an interactive `/execute/stream` (output v2: `confirm`, `select`, ...) waits for its
     * answer before it is cancelled, in seconds (default 300). Prompts are in-process state: behind a load balancer
     * with several instances, the answer must reach the instance holding the stream (sticky sessions).
     */
    promptTimeoutSeconds?: number;
    /**
     * Serve the CLI's routes and sockets (default true). False, for a service that only
     * hosts its own routes (e.g. a public API guarded by the users plugin in guard-only
     * mode): none of the CLI's HTTP routes (`/api/qd/*`, `/api/v1/qd/*`, `/api/cli/*`,
     * a custom `basePath`, MCP) or sockets (`/ws/*`) are served, and `mountPlugin` mounts
     * only plugins with `qdRoutes: false`, logging the others. The builder, the permission
     * catalog, the event bus and installed plugins stay.
     */
    qdRoutes?: boolean;
    /** Config providers: the stores of writable settings (default and per provider), what the `host` provider shows, the `config` command. */
    config?: QdServerConfigOptions;
    /**
     * Restarting the server from the Console, `admin restart` or `POST /api/v1/qd/server/restart`:
     * `mode` `auto` (default: `exit` under a detected supervisor, else not supported), `exit` (exit with
     * `exitCode`, default 75, for Docker, systemd, PM2 or Kubernetes to start it again), `self` (start the same
     * command again, then exit: bare runs and development) or `handler` (the host's function).
     */
    restart?: QdServerRestartOptions;
    /**
     * Let callers without sign-in install code and change the configuration on a server no auth provider
     * protects (default false). Off, an anonymous caller (`/execute`, `/execute/stream`, the MCP endpoint)
     * is refused `plugins:install` (`admin plugins install|update|remove`), `console:install` (`admin
     * console install|update|remove`), `config:write` (`config set|reset`, the `config_set` MCP tool) and
     * `server:restart`, with "sign-in required: protect the server (users plugin) or set allowAnonymousAdmin: true".
     * Reads (`config get`, `admin plugins search`) stay open, secrets stay masked. Only for a server nobody
     * else can reach (local development); a startup WARNING says it is on.
     */
    allowAnonymousAdmin?: boolean;
    /**
     * The server's data directory (default: the `QD_DATA_DIR` environment variable, else `./qd-data`, from the
     * working directory): runtime-installed server plugins (`server-plugins/`), their own data (`plugin-data/<id>/`)
     * and the admin plugin's Console plugins (`console-plugins/`). It must be writable.
     */
    dataDir?: string;
    /**
     * The secrets vault (`/api/v1/qd/secrets`, the `secrets` command, `context.secrets`). The master key comes from `QD_SECRETS_KEY`,
     * `QD_SECRETS_KEY_FILE`, `key` here, else a key generated into `<dataDir>/secrets.key` on the first secret that is stored (a shared
     * settings store needs one of the first three: its copies must use the same key). `previousKeys` (and `QD_SECRETS_KEY_PREVIOUS`) are
     * older keys that still open records until `secrets rekey`. Records go to `file` (`QD_SECRETS_FILE`, default `<dataDir>/secrets.json`),
     * or into the default settings store when that one is shared (Redis, database), or into the host's `store`.
     */
    /**
     * The environment this server runs in (`dev`, `staging`, `prod`, lower case letters, digits and `-`; default `QD_ENVIRONMENT`, else none).
     * A secret can have a value of its own per environment; this server reads its own environment's value, else the base value.
     */
    environment?: string;
    secrets?: { key?: string | Buffer; previousKeys?: Array<string | Buffer>; store?: IQdSecretStore; file?: string; revealRateLimit?: { max: number; windowMs: number }; mountStore?: IQdSecretMountStore; mountTimeoutMs?: number; mountTestRateLimit?: { max: number; windowMs: number } };
    /**
     * Connections (named, typed ways to reach a database, Redis, a broker; one default per kind). Records go to `file` (`QD_CONNECTIONS_FILE`, default
     * `<dataDir>/connections.json`) or, when the default settings store is a shared one, into it; `store` is a host's own. Secret fields live in the vault.
     */
    connections?: { store?: IQdConnectionStore; file?: string; testTimeoutMs?: number; rateLimit?: { max: number; windowMs: number } };
    /**
     * Data explorer sources made at run time (the Console, `data sources add`). Records go to `file` (default `<dataDir>/data-explorer/sources.json`) or, when the
     * default settings store is a shared one, into it; `store` is a host's own. A record names a connection and holds no credential.
     */
    dataExplorerSources?: { store?: DataExplorerSourceStore; file?: string };
    /**
     * Server plugins installed at runtime from the marketplace (the admin plugin installs them): loaded at startup
     * from `<dataDir>/server-plugins` (`dir` to keep them elsewhere); `false` loads none.
     */
    serverPlugins?: QdServerPluginsOptions | false;
    /**
     * System notifications (`/api/v1/qd/notifications`, the `notifications` command, the Console's bell): kept in
     * `<dataDir>/notifications.json` (`file`; `false` keeps them in memory), at most `maxItemsPerUser` (200) for each recipient and
     * `maxItems` (500) addressed to everyone, `maxAgeDays` (30) after their last change; the file is written 250 ms after a change
     * and when the server shuts down.
     */
    notifications?: QdNotificationsOptions;
    /** Configure processors via the builder. */
    configure?: (builder: QdBuilder) => void;
}

/** The `config` option of `createQdServer`. */
export interface QdServerConfigOptions {
    /**
     * The default store: where the writable settings of every provider without its own store are
     * kept (default in memory); same as `builder.setConfigStore(store)`.
     */
    store?: IQdConfigStore;
    /**
     * A store per provider id, winning over the provider's own and the default store:
     * `{ jobs: redisStore, users: databaseStore }`; same as `builder.setConfigStore(store, id)`.
     * A store may be given to several providers.
     */
    stores?: Record<string, IQdConfigStore>;
    /** Which environment variables the `host` provider lists (default `QD_*`, NODE_ENV, PORT, HOST, TZ, LANG; `allow` adds names), secrets masked. */
    environment?: QdHostEnvironmentOptions;
    /** Register the `config` command (default true). */
    command?: boolean;
    /**
     * How a copy keeps up with the settings other copies save (contract 36): a failed reload is tried again after `retryBaseMs` (default 5 s),
     * doubling up to `retryMaxMs` (5 min); every `checkIntervalMs` (5 min) the versions it holds are compared with the store's. For tests.
     */
    catchUp?: { retryBaseMs?: number; retryMaxMs?: number; checkIntervalMs?: number };
}

/**
 * Creates a fully configured Express app with CLI routes mounted.
 *
 * Use this for standalone server mode. For integration into an existing
 * Express app, use `createQdController` directly instead.
 */
export interface QdServerResult {
    app: Express;
    registry: CliCommandRegistry;
    builder: QdBuilder;
    executor: CliCommandExecutorService;
    eventSocketManager: QdEventSocketManager;
    logSocketManager: QdLogSocketManager;
    /** The copies of this server and what each says (contract 29.1): heartbeats, `copies()`, `problems()`. */
    copies: CopiesService;
    /**
     * The server's event bus: publish events (`eventBus.publish(type, data, audience)`)
     * or react to them in code (`eventBus.subscribe('job:*', handler)`). The events
     * WebSocket subscribes to `*` and applies each event's audience.
     */
    eventBus: IQdEventBus;
    /** The server's cache (the plugin service `cache`): JSON values, namespaces, tags, single-flight `getOrCreate`. */
    cache: QdCache;
    /**
     * Server-wide runtime options set by plugins (same object as `builder.serverOptions`):
     * `externalAuthentication` (set by the users plugin with an external auth adapter)
     * and `jobsEnabled` (set when a job scheduler is mounted).
     */
    serverOptions: QdServerRuntimeOptions;
    /**
     * Mount a plugin using its built-in prefix.
     * Reads `prefix` and `router` from the plugin result, and optionally
     * `consolePrefix` / `consoleRouter` for plugins that serve a UI.
     *
     * @example
     * ```ts
     * const result = createQdServer();
     * result.mountPlugin(jobsPlugin);
     * result.mountPlugin(adminPlugin);
     * ```
     */
    mountPlugin(plugin: MountablePlugin): void;
    /** Installs (or removes) the auth provider protecting server routes and sockets. */
    setAuth(auth: IQdServerAuth | undefined): void;
    /** MCP endpoint: register tool providers (`mcp.addProvider(p)`). */
    mcp: QdServerMcp;
    /**
     * The server's configuration (same as `builder.config`): `config.ready()` resolves once every
     * provider applied its stored settings (await it before listening with a database store).
     */
    config: QdConfigService;
    /**
     * Restarting the server and the changes waiting for it (same as `builder.restart`): `markRequired`,
     * `clearRequired`, `status()`, `onShutdown(name, fn)` for the host's own clean-up (pools, stores).
     */
    restart: QdServerRestart;
    /**
     * Server plugins installed at runtime (same as `builder.serverPlugins`): loaded on the next turn of the event loop,
     * after the host's own mounts; `await serverPlugins.ready()` before listening to have them all. A host that awaits
     * anything between `createQdServer` and its last `mountPlugin` sets `serverPlugins: { autoLoad: false }` and calls
     * `await cli.serverPlugins.ready()` after its mounts and before listening: the installed plugins then load only
     * there, and see the services its mounts publish (the `databases` service).
     */
    serverPlugins: QdServerPlugins;
    /**
     * The server's system notifications (same as `builder.notifications`): `notify({ key, ... })` adds or updates the
     * notification of a key, `resolve(key)` removes it.
     */
    notifications: QdNotificationService;
    /** The outside services the host depends on (same as `builder.serviceHealth`): `register`, `reportOk`, `reportFailure`. */
    serviceHealth: QdServiceHealth;
    /** This copy's id. */
    instanceId: string;
    /** Attaches the event bus to its transport (the server calls it when it listens; a host without `attach` calls it once mounting finished). */
    startEvents(): Promise<void>;
    /** The "needs attention" contributors (same as `builder.attention`): `attention.register(provider)`. */
    attention: QdAttentionService;
}

export function createQdServer(options: QdServerOptions = {}): QdServerResult {
    // The upgrade from 3.0.0 comes first: an old-style environment variable stops the start, the old data folder is moved, before anything is opened or created
    upgradeEnvironmentFrom300({ dataDir: options.dataDir });
    // A malformed master key stops the server first, with the variable named, before anything runs; nothing is created on disk
    const secretKeys: QdSecretKeys = loadSecretKeys({
        env: process.env,
        dataDir: resolveDataDir(options.dataDir),
        code: { key: options.secrets?.key, previousKeys: options.secrets?.previousKeys },
        allowGenerated: false,
    });
    // A wrong environment name stops the server before anything runs
    const secretEnvironment = resolveSecretEnvironment(options.environment);
    const { basePath = '/api/qd', cors: corsOption, configure, enableShell = false, shell, trustProxy = false } = options;
    // The live list of allowed origins (CORS, sockets, MCP, CSRF): the `cors` config provider changes its items
    const allowedOrigins: string[] = [...(options.allowedOrigins ?? [])];
    // Which Host a server without sign-in answers (contract 21.2); `serverAuth` is set when a sign-in plugin mounts, so this reads it live
    const listedHosts = parseAllowedHosts(options.allowedHosts, process.env.QD_ALLOWED_HOSTS);
    const hostPolicy = new HostPolicy(
        () => [...listedHosts, ...allowedOrigins],
        () => !serverAuth?.protectServer,
    );
    const corsMode: QdCorsMode = corsOption === true ? 'permissive' : corsOption && typeof corsOption === 'object' ? 'custom' : corsOption === false ? 'disabled' : 'origins';
    const qdRoutes = options.qdRoutes ?? true;
    if (shell && !enableShell) {
        logger.warn('shell options are set but enableShell is false: the shell stays disabled');
    }

    installAsyncHandlerSupport();
    const app = express();
    // The server's own pages (404, 403, 500, 503); the admin plugin plugs its settings in, a plugin that owns an address answers an unmatched request first (`server.errorPages`)
    const errorPages = createErrorPages({ appName: () => builder.appInfo?.name });
    // In-flight requests, which a restart's graceful shutdown waits for (the builder is created below)
    app.use((req, res, next) => builder.restart.trackRequests(req, res, next));
    // Requests wait for the sign-in plugins (users, added in code or installed at runtime) before anything answers
    app.use((req, res, next) => {
        const waiting = builder.serverPlugins.authReady();
        if (!waiting) return next();
        waiting.then(() => next(), next);
    });
    const proxyHops = trustedProxyHops(trustProxy);
    if (proxyHops > 0) {
        app.set('trust proxy', proxyHops);
    }
    // A server without sign-in answers only the hosts it knows (loopback names, IP addresses, the listed names): see `allowedHosts`
    app.use((req, res, next) => {
        if (hostPolicy.allowsRequest(req, trustProxy)) return next();
        // The probes of a load balancer or ingress carry the public name of the service and answer no data and no session (contract 31)
        if ((req.method === 'GET' || req.method === 'HEAD') && /^\/api\/(v\d+\/)?qd\/status\/(live|ready)\/?$/i.test(req.path)) return next();
        if (wantsHtmlPage(req) && !isApiPath(req.path)) {
            void errorPages.render(req, res, 403).catch(next);
            return;
        }
        res.status(403).json({ error: 'forbidden: this host name is not allowed on a server without sign-in (set allowedHosts or QD_ALLOWED_HOSTS)', code: 'host_not_allowed' });
    });
    // The gates plugins registered (a site that keeps the Console off its hosts): before every route
    app.use((req, res, next) => hostPolicy.runGates(req, res, next));
    // The request's origin for code without the request (terminal commands, MCP tools): getRequestOrigin()
    app.use((req, _res, next) => {
        const origin = requestOrigin(req);
        if (!origin) return next();
        // Links read better without the default port (https://host, not https://host:443)
        runWithRequestOrigin(origin.replace(/^(https:\/\/.+):443$/, '$1').replace(/^(http:\/\/.+):80$/, '$1'), next);
    });

    if (corsOption === true) {
        app.use(cors());
    } else if (corsOption && typeof corsOption === 'object') {
        app.use(cors(corsOption));
    } else if (corsOption === undefined) {
        // Same-origin requests (e.g. the bundled Qodalis Console) are always allowed.
        const originsCors = cors((req, callback) => {
            const origin = req.headers.origin;
            callback(null, {
                origin: isOriginAllowed(origin, allowedOrigins) || isSameOrigin(origin, req as express.Request, undefined, hostPolicy),
            });
        });
        // Only while origins are allowed (the list changes at runtime)
        app.use((req, res, next) => (allowedOrigins.length > 0 ? originsCors(req, res, next) : next()));
    }

    // Without CLI routes there is no MCP endpoint either
    const mcpOptions = qdRoutes ? resolveMcpOptions(options.mcp) : undefined;
    const mcpPath = `${normalizePath(basePath)}/mcp`;
    if (mcpOptions?.token && options.auth?.protectServer) {
        logger.warn('mcp.token is ignored: the auth provider protects the MCP endpoint');
    }
    if (mcpOptions) {
        // DNS-rebinding protection and 405s come first, before authentication
        app.use(mcpPath, createMcpPreGate({ allowedOrigins, trustProxy, hostPolicy }));
    }

    // The MCP endpoint reads its own body (JSON-RPC parse errors are JSON-RPC responses)
    // The raw bytes of a webhook request (a path with `/webhooks/`) stay on `req.rawBody` for what verifies a signature of the body
    const bodyVerify: Pick<Parameters<typeof express.json>[0] & object, 'verify'> = {
        verify: (req, _res, buf) => {
            // Only where a signature needs it (provider webhooks), not for every request
            if (req.url?.includes('/webhooks/')) (req as { rawBody?: Buffer }).rawBody = buf;
            // A key given twice (JSON.parse keeps the last) is refused where a body writes the vault, a connection or a data explorer source
            if (REFUSES_DUPLICATE_KEYS.test((req.url ?? '').split('?')[0]) && req.method !== 'GET' && req.method !== 'DELETE') {
                const key = findDuplicateKey(buf.toString('utf8'));
                if (key !== undefined) throw Object.assign(new Error(`the key ${key} is given twice`), { type: 'duplicate.key', key });
            }
        },
    };
    const jsonParser = express.json({ limit: '1mb', ...bodyVerify });
    // The vault's import (and its preview) reads up to 2 MB and a restore (and its preview) up to 3 MB, so the routes' own limits (1,000,000 characters of content, 2,000,000 of file) can be reached
    const importParser = express.json({ limit: '2mb', ...bodyVerify });
    const restoreParser = express.json({ limit: '3mb', ...bodyVerify });
    const parserFor = (req: express.Request): typeof jsonParser => {
        if (req.method !== 'POST') return jsonParser;
        const m = /^\/api\/(?:v\d+\/)?qd\/secrets\/(import|restore)(?:\/preview)?\/?$/i.exec(req.path);
        return m ? (m[1].toLowerCase() === 'import' ? importParser : restoreParser) : jsonParser;
    };
    // Sending a message takes attachments (base64, 10 MB by default): the messaging router reads that body itself (16 MB), after authentication,
    // so an unauthenticated request is refused before anything is buffered
    const readsItsOwnBody = (req: express.Request) => req.method === 'POST' && (/^\/api\/v1\/qd\/messaging\/send\/?$/i.test(req.path) || /^\/api\/qd\/flows\/hooks\//i.test(req.path));
    // The tasks router reads its own body (2 MB, after authentication) and answers a body that is not JSON in its own error shape (`invalid_json`, `too_large`)
    const tasksOwnBody = (req: express.Request) => /^\/api\/v1\/qd\/tasks(\/|$)/i.test(req.path);
    // (the patterns are case-insensitive, as Express routing is: `/API/...` reaches the same route, so it must skip the same parser)
    // An uploaded site build (client rendering: every file of the site, up to 20 MB) is read by the site router itself (26 MB), after authentication
    // A public form post or button press (64 KB) is read by the site router itself, after it asked whether the site is in maintenance and refused a body that declares more: no 1 MB parse first
    const siteOwnBody = (req: express.Request) => req.method === 'POST' && (/^\/api\/v1\/qd\/site\/sites\/[^/]+\/versions\/?$/i.test(req.path) || /^\/api\/qd\/site\/public\/(forms\/[^/]+|sites\/[^/]+\/actions\/[^/]+)\/?$/i.test(req.path));
    // The assistant's router reads its own body too: a message takes four attachments of 5 MiB (30 MB as base64), the other routes 100 KB
    const aiOwnBody = (req: express.Request) => /^\/api\/v1\/qd\/ai(\/|$)/i.test(req.path);
    app.use((req, res, next) => {
        if ((mcpOptions && normalizePath(req.path) === mcpPath) || readsItsOwnBody(req) || tasksOwnBody(req) || siteOwnBody(req) || aiOwnBody(req)) {
            next();
            return;
        }
        parserFor(req)(req, res, next);
    });
    // Render body-parser failures (malformed JSON, too large) as JSON `{ error }`
    app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (err && err.type === 'duplicate.key') {
            res.status(400).json({ error: err.message, code: 'invalid', fields: { [err.key]: 'given twice' } });
            return;
        }
        if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
            const status = err.type === 'entity.too.large' ? 413 : 400;
            res.status(status).json({ error: status === 413 ? 'request body too large' : 'invalid JSON body' });
            return;
        }
        next(err);
    });

    const registry = new CliCommandRegistry();
    const builder = new QdBuilder(registry);
    // Once the sign-in plugins are mounted: a server still without sign-in says once how it can be reached
    void Promise.resolve(builder.serverPlugins.authReady()).then(() => {
        if (hostPolicy.enforcing) logger.info('no sign-in: this server answers localhost, IP addresses%s; add host names with allowedHosts or QD_ALLOWED_HOSTS', hostPolicy.names().length ? ` and ${hostPolicy.names().join(', ')}` : '');
    });
    builder.appInfo = resolveAppInfo(options.app);
    const dataDir = resolveDataDir(options.dataDir);
    builder.useServerPlugins(new QdServerPlugins(dataDir, options.serverPlugins ?? {}));
    // The secrets vault starts when the default settings store has settled (plugins of load order 20 are done); its routes and command exist from now on
    let secretsApi: QdSecretsApiOptions | undefined;
    let secretsRouter: ReturnType<typeof createSecretsRouter> | undefined;
    /** The live values of the settings `secrets.keepVersions` and `secrets.dueSoonDays`. */
    const secretSettings: SecretSettings = { ...DEFAULT_SECRET_SETTINGS };
    let connectionsApi: QdConnectionsApiOptions | undefined;
    let connectionsRouter: ReturnType<typeof createConnectionsRouter> | undefined;

    // Notifications: set up before the host's code (configure) and the plugins publish; events once the bus exists
    let notificationBus: IQdEventBus | undefined;
    builder.notifications.configure({
        file: options.notifications?.file ?? join(dataDir, NOTIFICATIONS_FILE),
        maxItems: options.notifications?.maxItems,
        maxItemsPerUser: options.notifications?.maxItemsPerUser,
        maxAgeDays: options.notifications?.maxAgeDays,
        eventBus: () => notificationBus,
    });
    if (options.config?.store) builder.setConfigStore(options.config.store);
    for (const [providerId, store] of Object.entries(options.config?.stores ?? {})) builder.setConfigStore(store, providerId);

    // Server-wide auth gate (no-op until an auth provider is installed)
    let serverAuth: IQdServerAuth | undefined;
    const publicRoutes = new Set<string>();
    // `GET <prefix>/*` entries of CLI-route plugins (their own public read routes)
    const publicPrefixes: string[] = [];
    // Route permissions the mounted plugins declare
    const routePermissions: QdRoutePermission[] = [];
    // Public routes of host-route plugins (exact entries and `GET /prefix/*` entries): the gate
    // hands such a request to that plugin's router alone, never to a host route
    const hostPublic: Array<{ exact: Set<string>; prefixes: string[]; handler: Router }> = [];
    const hostPublicHandler = (method: string, path: string) => {
        for (const entry of hostPublic) {
            if (entry.exact.has(`${method} ${path}`)) return entry.handler;
            if ((method === 'GET' || method === 'HEAD') && entry.prefixes.some((p) => isUnderPrefix(path, p))) return entry.handler;
        }
        return undefined;
    };
    // The CLI's own routes (host tokens are refused there); mountPlugin adds the plugins' prefixes
    const qdRoutePrefixes = new Set<string>([
        '/api/qd',
        '/api/v1/qd',
        '/api/cli',
        '/ws/qd',
        '/ws/v1/qd',
        normalizePath(basePath),
        ...(mcpOptions ? [mcpPath] : []),
    ]);
    app.use(
        createServerAuthGate(() => serverAuth, {
            registry,
            qdPrefixes: Array.from(new Set(['/api/v1/qd', normalizePath(basePath)])),
            publicRoutes,
            publicPrefixes,
            hostPublicHandler,
            mcpPaths: mcpOptions ? [mcpPath] : [],
            qdRoutePrefixes,
            routePermissions,
            selfServiceRoutes: builder.selfServiceRoutes,
            downloadTickets: { resolve: (t) => downloadTickets.resolve(t) },
        }),
    );

    // Routes of plugins mounted at runtime (installed from the marketplace, loaded after the host's own mounts) and
    // the filesystem and data explorer pages wired then: here, so a host's catch-all added later does not hide them
    const lateRouter = Router();
    app.use((req, res, next) => (lateRouter.stack.length > 0 ? lateRouter(req, res, next) : next()));

    if (configure) {
        configure(builder);
    }

    const allowAnonymousAdmin = options.allowAnonymousAdmin === true;
    if (allowAnonymousAdmin) {
        logger.warn(
            'WARNING: allowAnonymousAdmin is on: on a server without sign-in, anyone who can reach it can install plugins (code that runs in the server), change its configuration and restart it.',
        );
    }
    /** Why the current caller may not use these permissions: anonymous on an unprotected server, without the opt-in. */
    const anonymousRefusal = (permissions: string[]): string | undefined =>
        allowAnonymousAdmin || serverAuth?.protectServer || getQdCaller() ? undefined : anonymousAdminRefusal(permissions);
    const executor = new CliCommandExecutorService(registry, { maxTableRows: options.maxTableRows, refuse: anonymousRefusal });

    // This copy's id: the option, else QD_INSTANCE_ID, else a UUID made now. It never goes into an event.
    const instanceId = options.instanceId ?? (process.env.QD_INSTANCE_ID?.trim() || randomUUID());
    builder.instanceId = instanceId;
    builder.setAnonymousRefusal(anonymousRefusal);
    const deploymentId = (options.deploymentId ?? process.env.QD_DEPLOYMENT_ID ?? '').trim();
    if (deploymentId && !DEPLOYMENT_ID.test(deploymentId)) throw new Error('deploymentId is letters, digits, - and _, at most 32 characters');
    // The deployment id always exists (`default` without the option): the Redis key prefix and the RabbitMQ exchange always carry it (contract 25)
    builder.deploymentId = deploymentId || 'default';
    const eventSocketManager = new QdEventSocketManager({ enableShell, shell, allowedOrigins, hostPolicy, trustProxy, qdRoutes, sockets: options.sockets, instanceId });
    const eventCatalog = new QdEventCatalog((message) => console.warn(`[events] ${message}`));
    eventCatalog.add('core', CORE_EVENT_DECLARATIONS);
    // `events` is in the health list from the start (contract 37); a transport that fails turns it to failing, and ok again after it recovered
    builder.serviceHealth.register('events', 'Events');
    let eventsFailing = false;
    const eventsHealth = {
        ok: () => {
            if (!eventsFailing) return;
            eventsFailing = false;
            builder.serviceHealth.reportOk('events');
        },
        failing: (message: string) => {
            eventsFailing = true;
            builder.serviceHealth.reportFailure('events', message);
        },
    };
    const customEventTypes = new CustomEventTypes(
        eventCatalog,
        () => builder.config.registry.defaultStore,
        (event, details) => void builder.auditSink?.({ timestamp: Date.now(), event, username: details.split(':')[0], details }),
    );
    // The custom types an administrator declared are read once the config store is ready
    void builder.config.ready().then(() => customEventTypes.load()).catch((err) => console.warn(`[events] reading the custom event types failed: ${(err as Error)?.message ?? err}`));
    const eventBus = new QdEventBus({ catalog: () => eventCatalog, instanceId, health: eventsHealth, stats: options.eventStats ?? process.env.QD_EVENT_STATS?.trim() !== '0' });
    // A type changed on any copy is read again by every copy at once, and every copy reads them once a minute anyway
    const reloadCustomTypes = () => void builder.config.ready().then(() => customEventTypes.load()).catch((err) => console.warn(`[events] reading the custom event types failed: ${(err as Error)?.message ?? err}`));
    customEventTypes.onChanged = () => void eventBus.publish('events:types-changed', {}).catch(() => undefined);
    eventBus.subscribe('events:types-changed', () => reloadCustomTypes(), { title: 'Reloads the custom event types', system: true });
    setInterval(reloadCustomTypes, 60_000).unref?.();
    // Settings saved on another copy are read again here (contract 35.2); the admin plugin does the same for the Console plugins' settings
    let configReloadFailing = false;
    const configReloader = new ConfigReloader({
        registry: builder.config.registry,
        instanceId,
        health: {
            ok: () => {
                if (!configReloadFailing) return;
                configReloadFailing = false;
                builder.serviceHealth.reportOk(CONFIG_RELOAD_HEALTH_ID);
            },
            failing: (message) => {
                configReloadFailing = true;
                builder.serviceHealth.register(CONFIG_RELOAD_HEALTH_ID, 'Settings reload');
                builder.serviceHealth.reportFailure(CONFIG_RELOAD_HEALTH_ID, message);
            },
        },
        warn: (message) => console.warn(`[config] ${message}`),
        ...options.config?.catchUp,
    });
    configReloader.start();
    builder.configReloader = configReloader;
    eventBus.systemView('core').subscribe('config:changed', configReloader.handler('core'), { title: CONFIG_RELOAD_TITLE });
    // Every copy is visible (contract 29.1): heartbeats, the copies list, the problems and `/status/live` and `/ready`
    const mountedRuns: NonNullable<MountablePlugin['copyRuns']>[] = [];
    const mountedReady: Array<{ done: boolean; failed: boolean }> = [];
    let eventsStarted = false;
    const cpuMeter = new CpuMeter();
    const copies = new CopiesService(eventBus, {
        version: builder.appInfo.version ?? SERVER_PACKAGE_VERSION,
        plugins: () => builder.installedPlugins.map((p) => `${p.id}@${p.version ?? '?'}`),
        runs: () => {
            const of = (name: 'jobs' | 'flows' | 'outbox'): boolean | null => {
                const fns = mountedRuns.map((r) => r[name]).filter((f): f is () => boolean | null => typeof f === 'function');
                const values = fns.map((f) => f()).filter((v): v is boolean => v !== null);
                return values.length ? values.some(Boolean) : null;
            };
            return { jobs: of('jobs'), flows: of('flows'), outbox: of('outbox') };
        },
        failing: () => builder.serviceHealth.list().filter((s) => s.state === 'failing' && !s.id.startsWith('copies:')).map((s) => ({ id: s.id, name: s.name, ...(s.lastError ? { error: s.lastError } : {}) })),
        status: () => {
            // The unit of `GET /status`: percent of one core, resident memory in MB
            return { cpu: cpuMeter.sample(), cores: CpuMeter.cores(), memory: Math.round((process.memoryUsage().rss / 1024 / 1024) * 100) / 100 };
        },
        eventsFailing: () => eventsFailing,
        report: (key, title, failing, detail) => {
            const id = `copies:${key}`;
            if (failing) {
                builder.serviceHealth.register(id, title, detail);
                builder.serviceHealth.reportFailure(id, detail ?? title);
            } else builder.serviceHealth.unregister(id);
        },
    });
    const remoteLogs = new RemoteLogs(eventBus, () => builder.pluginServices.get<(entry: RemoteLogEntry) => void>(LOGS_REMOTE_SERVICE));
    builder.attention.register({
        name: 'copies',
        getAsync: () => copies.problems().map((p) => ({ id: `copies:${p.key}`, level: p.kind === 'no_consumer' ? ('error' as const) : ('warning' as const), title: p.title, detail: p.detail, time: new Date(p.since).toISOString(), path: '/events', source: 'copies' })),
    });
    // The cache: memory by default; a store plugin (cache-redis) replaces the store while mounting
    const envNumber = (name: string): number | undefined => {
        const n = Number(process.env[name]);
        return process.env[name]?.trim() && Number.isFinite(n) ? n : undefined;
    };
    const wantedCacheBackend = (options.cache?.backend ?? process.env.QD_CACHE_BACKEND?.trim() ?? '').toLowerCase();
    builder.cacheBackend = wantedCacheBackend || undefined;
    let cacheFailing = false;
    builder.serviceHealth.register('cache', 'Cache');
    const cacheHealth = {
        ok: () => {
            if (!cacheFailing) return;
            cacheFailing = false;
            builder.serviceHealth.reportOk('cache');
        },
        failing: (message: string) => {
            cacheFailing = true;
            builder.serviceHealth.reportFailure('cache', message);
        },
    };
    const cache = new QdCache({
        store: new MemoryCacheStore({ maxEntries: options.cache?.maxEntries ?? envNumber('QD_CACHE_MAX_ENTRIES'), maxBytes: options.cache?.maxBytes ?? envNumber('QD_CACHE_MAX_BYTES') }),
        defaultTtl: options.cache?.defaultTtl ?? envNumber('QD_CACHE_DEFAULT_TTL'),
        maxEntryBytes: options.cache?.maxEntryBytes,
        health: cacheHealth,
    });
    // Plugins get the cache without the server's own namespaces; the host keeps the whole of it (`result.cache`)
    builder.pluginServices.set(CACHE_SERVICE, new QdCachePluginService(cache));
    // Plugins list what they depend on outside the process in the health list (contract 37): `registerPluginHealth(services, id, name, description)`
    builder.pluginServices.set(HEALTH_SERVICE, builder.serviceHealth);
    // Which host names the server answers (`enforcing`, `knows(host)`): the site plugin tells an address whose host the server would refuse
    builder.pluginServices.set('server.hosts', { get enforcing() { return hostPolicy.enforcing; }, knows: (host: string) => hostPolicy.knows(host) });
    // Who answers `GET /`: the admin plugin redirects it to the Console while its setting is on, a plugin that serves a site there says so (`owners`) and wins
    builder.pluginServices.set('server.root', { consoleRedirect: undefined, owners: [] } as ServerRootService);
    builder.pluginServices.set('server.errorPages', errorPages);
    // The attention list is this machine's health: kept in the process-memory cache, one computation at a time (contract 35.5)
    builder.attention.useCache(() => cache.local.namespace('attention'));
    let cacheStoreOwner: string | undefined;
    const useCacheStore = (owner: string, store: IQdCacheStore): void => {
        if (cacheStoreOwner) throw new Error(`${owner} sets the cache store, which ${cacheStoreOwner} already set`);
        cacheStoreOwner = owner;
        if (wantedCacheBackend !== 'memory') cache.useStore(store);
    };
    builder.setCacheStore = (store) => useCacheStore('the host', store);
    // QD_EVENTS_TRANSPORT / events.transport: `memory` ignores transport plugins; `database` and `rabbitmq` need that plugin mounted
    const wantedTransport = (options.events?.transport ?? process.env.QD_EVENTS_TRANSPORT?.trim() ?? '').toLowerCase();
    let transportOwner: string | undefined;
    const startEvents = async (): Promise<void> => {
        // The plugins that load after the server started (entries) may set the transport: wait for them
        await serverPlugins.ready();
        if ((wantedTransport === 'database' || wantedTransport === 'rabbitmq') && eventBus.transportName !== wantedTransport) {
            throw new Error(`events.transport is ${wantedTransport} but no plugin provides that transport: mount the events-${wantedTransport} plugin`);
        }
        try {
            await eventBus.start();
        } catch (err) {
            builder.serviceHealth.register('events', 'Events', describeEventTransport(eventBus.transport));
            eventsHealth.failing((err as Error)?.message ?? String(err));
            throw err;
        }
        // The start is the first check: `events` is listed as soon as it started (contract 37)
        builder.serviceHealth.register('events', 'Events', describeEventTransport(eventBus.transport));
        if (!eventsFailing) builder.serviceHealth.reportOk('events');
        if ((wantedCacheBackend === 'redis' || wantedCacheBackend === 'hybrid') && cache.store.name !== wantedCacheBackend) {
            throw new Error(`cache.backend is ${wantedCacheBackend} but no plugin provides that store: mount the cache-redis plugin`);
        }
        await cache.start({ instanceId, bus: eventBus.systemView('cache'), transportShared: () => eventBus.transportName !== 'memory' });
        builder.serviceHealth.register('cache', 'Cache', describeCacheStore(cache.store));
        // A store that connects lazily (Redis) is `ok` only after it answered a ping (contract 38)
        let cachePing: string | undefined;
        try {
            await cache.store.ping?.();
        } catch (err) {
            cachePing = (err as Error)?.message || String(err);
        }
        if (cachePing !== undefined) cache.markFailing(`the cache store does not answer: ${cachePing}`);
        else if (!cacheFailing) builder.serviceHealth.reportOk('cache');
        // Settings kept in a store (not in memory): listed with the store in use, ok once the store was read
        if (builder.config.registry.hasDefaultStore) {
            builder.serviceHealth.register('config', 'Settings store', describeQdConfigStoreName(describeQdConfigStore(builder.config.registry.defaultStore)));
            void builder.config.ready().then(
                () => builder.serviceHealth.reportOk('config'),
                (err) => builder.configStoreFailing((err as Error)?.message ?? String(err)),
            );
        }
        copies.start();
        remoteLogs.start();
        eventsStarted = true;
    };
    eventSocketManager.setEventBus(eventBus);
    eventSocketManager.setStats(eventBus.stats);
    eventSocketManager.setSchemaLookup((type) => eventCatalog.find(type)?.schema);
    eventBus.subscribeUnlisted('*', (event) => eventSocketManager.deliverEvent(event));
    // A user, group or token changed: the sockets of that user resolve their permissions again now (and every 30 s anyway)
    for (const pattern of ['user:*', 'group:*', 'token:*', 'session:*']) {
        eventBus.subscribe(pattern, (event) => void eventSocketManager.principalChanged(typeof event.data.userId === 'string' ? event.data.userId : undefined), { title: 'Makes the events sockets check again who they belong to', system: true });
    }
    notificationBus = eventBus;
    builder.pluginServices.set(EVENTS_CATALOG_SERVICE, eventCatalog);
    // Who reacts to events (contract 26): plugins register what their catch-all groups do; the bus and the sockets give the rest
    const eventSubscribers = new QdEventSubscribersRegistry(
        () => eventBus,
        () => eventSocketManager.getSubscriptionPatterns(),
        { warn: (message) => console.warn(message) },
        undefined,
        (source, kind, id, outcome) => eventBus.countSubscriber(source, kind, id, outcome),
    );
    builder.pluginServices.set(EVENTS_SUBSCRIBERS_SERVICE, eventSubscribers);
    // For the outbox relay of the databases plugin: publishes with the source of the row and rejects when the transport refuses (database access is trusted)
    const eventRelay: QdEventRelay = { publish: (type, data, audience, options) => eventBus.publishDurable(type, data, audience, options) };
    // The databases plugin's own relay: a row is published as the source stamped when it was enqueued and is bound by ownership like any publish; a row the bus refuses for good throws, and the outbox removes it
    const outboxRelay: QdEventRelay = { publish: (type, data, audience, options) => eventBus.publishDurable(type, data, audience, options, true) };
    // Not a plugin service: the relay names a source, so each plugin gets its own, stamped with its id (context.eventRelay, setEventRelay)
    // Plugins run commands as a caller of their choosing through this (the flows plugin, runtime jobs)
    builder.pluginServices.set(COMMANDS_EXECUTOR_SERVICE, new CliPluginCommandExecutorService(registry, executor, () => eventBus));
    const notifications = builder.notifications;
    /** Who reads the notifications: the signed-in caller on a protected server, else one shared reader who sees all. */
    const notificationViewer = (ctx: QdServerAuthContext | undefined): QdNotificationViewer => {
        const auth = serverAuth;
        if (!auth?.protectServer || !ctx) return ANONYMOUS_NOTIFICATION_VIEWER;
        return { userId: ctx.userId, can: (permission) => authHasPermission(auth, ctx, permission) };
    };
    // Each socket gets its own unread count and read flag
    eventSocketManager.setPersonalizer(QD_NOTIFICATION_CHANGED_EVENT, (message, auth) => {
        const viewer = notificationViewer(auth);
        // Who may receive it is the bus's decision (declared authenticated, narrowed by the publish); this only rewrites the message
        const rest = message;
        const item = rest.item as Record<string, unknown> | undefined;
        return {
            ...rest,
            ...(item ? { item: { ...item, read: notifications.readFlag(message.id as string | undefined, viewer.userId) } } : {}),
            unreadCount: notifications.unreadCount(viewer),
        };
    });
    const logSocketManager = new QdLogSocketManager({
        allowedOrigins,
        hostPolicy,
        trustProxy,
        sessionCheckIntervalMs: shell?.sessionCheckIntervalMs,
        qdRoutes,
    });
    // Restart: the graceful shutdown closes the HTTP server the sockets attach to, then the sockets (1012)
    const restart: QdServerRestart = builder.restart.configure(options.restart, {
        eventBus: () => eventBus,
        audit: () => builder.auditSink,
        isProtected: () => !!serverAuth?.protectServer,
        allowAnonymousAdmin: () => allowAnonymousAdmin,
        closeSockets: async (code, reason) => {
            eventsStarted = false;
            configReloader.stop();
            builder.stopConfigRecovery();
            copies.stop();
            remoteLogs.stop();
            await eventBus.stop();
            await cache.stop();
            await eventSocketManager.broadcastDisconnect(code, reason);
            await logSocketManager.broadcastDisconnect(code, reason);
        },
    });
    // The notifications file is written 250 ms after a change: the shutdown writes what is still waiting
    restart.onShutdown('notifications', () => builder.notifications.flush());
    const attachSockets = eventSocketManager.attach.bind(eventSocketManager);
    eventSocketManager.attach = (server) => {
        // The server is listening: mounting finished, so the bus attaches to its transport
        void startEvents().catch((err) => console.error(`[events] ${(err as Error)?.message ?? err}`));
        restart.attachServer(server);
        attachSockets(server);
    };
    // Read per request: the jobs plugin is mounted after the routes are created
    const pluginCapabilities: Array<() => Record<string, unknown>> = [];
    const extraCapabilities = (): Record<string, unknown> => ({
        // The protocol versions of the events socket: a client reads this before it connects (without it, an older server: v1 only)
        sockets: { events: [1, 2] },
        ...(builder.serverOptions.jobsEnabled ? { jobs: { filters: JOB_FILTERS } } : {}),
        ...Object.assign({}, ...pluginCapabilities.map((fn) => fn())),
    });
    const shellCapabilities = (): ShellCapabilities => {
        const mode = eventSocketManager.shellAuthMode;
        return mode ? { shell: true, shellAuth: mode } : { shell: false };
    };

    // MCP tool providers, in priority order: built-in features, plugins/host (registration order), then commands
    const mcpFeatureProviders: McpToolProvider[] = [];
    // The `config` command is served by the config_* tools instead, and a command that says `exposeToMcp = false` (the tasks plugin's `todo`) by its own tools
    const commandsMcpProvider = new CommandsMcpToolProvider(registry, executor, eventBus, (root) => root instanceof CliConfigCommandProcessor || root.exposeToMcp === false);
    // The tool service: what the MCP endpoint and in-process callers (the assistant) list and call; it works with the endpoint off
    const qdTools = createQdTools({ providers: () => [...mcpFeatureProviders, ...builder.mcpToolProviders, commandsMcpProvider], getAuth: () => serverAuth });
    builder.pluginServices.set(QD_TOOLS_SERVICE, qdTools);
    const mcpFeatures = new Set<string>(['commands']);
    // The lists settings pick from (the core's; plugins add theirs with `addChoiceProvider`)
    builder.choices.add('permissions', ({ caller }) =>
        builder.permissions
            .all()
            .filter((p) => !caller || caller.hasPermission(p.name))
            .map((p) => ({ value: p.name, description: p.description, group: p.group })),
    );
    // The plugins a secret rule can name (the subject `plugin:<id>`): the server plugins by name, and the installed packages
    builder.choices.add(
        'plugins',
        () => {
            const seen = new Map<string, { value: string; label?: string; description?: string }>();
            for (const s of builder.serverPlugins.states()) seen.set(s.name, { value: s.name, description: s.package });
            for (const p of builder.installedPlugins) if (!seen.has(p.id)) seen.set(p.id, { value: p.id, label: p.name, ...(p.description ? { description: p.description } : {}) });
            return [...seen.values()].sort((a, b) => a.value.localeCompare(b.value));
        },
        { permission: ['secrets:read', 'secrets:admin', 'config:read'] },
    );
    builder.choices.add('mcp-tools', async () =>
        (await collectMcpTools([...mcpFeatureProviders, ...builder.mcpToolProviders, commandsMcpProvider])).map((t) => ({ value: t.name, ...(t.description ? { description: t.description } : {}) })),
    );
    builder.choices.add('cache-namespaces', async () => (await cache.statistics()).namespaces.map((n) => ({ value: n.name })));
    // `UTC` is not always in the runtime's list
    builder.choices.add('time-zones', () => {
        const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
        return (zones.includes('UTC') ? zones : ['UTC', ...zones]).map((value) => ({ value }));
    });
    // The event types a trigger, a publish step or a subscriber names: the catalog and the custom types, but not the internal ones; a type only holders of its permission see is left out for the rest
    builder.choices.add('event-types', ({ caller }) =>
        eventCatalog
            .all()
            .filter((e) => e.audience !== 'internal' && !(typeof e.audience === 'object' && e.audience && 'permission' in e.audience && e.audience.permission && caller && !caller.hasPermission(e.audience.permission)))
            .map((e) => ({ value: e.type, ...(e.description ? { description: e.description } : {}), group: e.source, ...(e.custom ? { badge: 'custom' } : {}) })),
    );
    // The connections a `connection` setting or a picker offers: `kind` and `types` (comma separated) narrow the list
    // Any one of connections:read, config:read or data:admin sees them all; a caller who may run SQL (databases:query) sees the SQL ones (`kind=sql`), for a step that queries
    builder.choices.add('connections', ({ params, caller }) => {
        const connections = builder.connections;
        if (!connections) return [];
        const sees = !caller || ['connections:read', 'config:read', 'data:admin'].some((p) => caller.hasPermission(p)) || (params.kind === 'sql' && caller.hasPermission('databases:query'));
        if (!sees) return [];
        const types = params.types ? params.types.split(',').map((t) => t.trim()).filter(Boolean) : undefined;
        // `none=<label>` (the `connection.noneLabel` of the setting, `true` for "None"): the value `none` of a `connection` setting, first in the list
        const none = params.none === undefined ? [] : [{ value: 'none', label: params.none && params.none !== 'true' ? params.none : 'None', description: 'No connection', group: 'none' }];
        return [...none, ...connections
            .list({ ...(params.kind ? { kind: params.kind } : {}) })
            .items.filter((c) => !types?.length || types.includes(c.type))
            .map((c) => ({
                value: c.name,
                label: c.name,
                description: [connections.types().find((t) => t.id === c.type)?.title ?? c.type, c.description].filter(Boolean).join(' · '),
                group: c.kind,
                ...(c.isDefault ? { badge: 'default' } : {}),
            }))];
    });
    // Shared secrets to point a secret setting at; the names are secrets:read business
    builder.choices.add('secrets', async ({ caller: context }) => {
        const secrets = builder.secrets as QdSecrets | undefined;
        const caller = context;
        if (!secrets || (caller && !caller.hasPermission('secrets:read'))) return [];
        // Only what the caller may read (the rules of the vault); a caller with no identity (no sign-in) sees all
        const person = caller ? { kind: 'person' as const, ...(caller.caller?.userId ? { userId: caller.caller.userId } : {}), ...(caller.caller?.userName ? { userName: caller.caller.userName } : {}), ...(caller.caller?.groups ? { groups: caller.caller.groups } : {}), ...(caller.caller?.tokenId ? { tokenId: caller.caller.tokenId } : {}), admin: caller.hasPermission('secrets:admin') } : { kind: 'person' as const, admin: true };
        return (await secrets.forCaller(person).list({ owner: null, managed: false })).items.map((s) => ({ value: s.name, ...(s.description ? { description: s.description } : {}), ...(s.readable ? {} : { disabled: true, badge: 'unreadable' }) }));
    });
    // The built-in tool providers are served by the tool service whether or not the MCP endpoint is on; only the endpoint itself is behind `mcp`
    if (qdRoutes) {
        mcpFeatureProviders.push(new NotificationsMcpToolProvider(notifications, notificationViewer));
        mcpFeatures.add('notifications');
    }
    mcpFeatureProviders.push(
        new ServerMcpToolProvider({
            registry,
            serverName: MCP_SERVER_NAME,
            version: MCP_SERVER_VERSION,
            capabilities: () => ({ ...shellCapabilities() }),
            plugins: () => [
                ...builder.serverPlugins.states().filter((s) => s.status === 'loaded').map((s) => s.name),
                ...builder.installedPlugins.filter((p) => !p.status).map((p) => p.id),
            ],
            features: () => {
                const features = [...mcpFeatures];
                if (eventSocketManager.shellAuthMode) features.push('shell');
                if (serverAuth?.protectServer) features.push('users');
                return features;
            },
        }),
    );
    // One command without a terminal, as tools: they exist while the shell is on and decides by the caller alone (users or anonymous mode)
    const shellRunner = new QdShellRunner({
        manager: eventSocketManager.shellManager,
        audit: (entry) => {
            void builder.auditSink?.({ timestamp: Date.now(), event: entry.event, username: entry.username, userId: entry.userId, actor: entry.username, actorId: entry.userId, details: entry.details, metadata: entry.metadata });
        },
    });
    mcpFeatureProviders.push(new ShellMcpToolProvider(shellRunner));
    // Plugins that start commands for a person (the assistant) stop them again by origin
    builder.pluginServices.set('shell.runner', shellRunner);
    if (mcpOptions) {
        mcpFeatures.add('mcp');
        app.use(
            mcpPath,
            createMcpController({
                providers: () => [...mcpFeatureProviders, ...builder.mcpToolProviders, commandsMcpProvider],
                tools: qdTools,
                mcp: mcpOptions,
                getAuth: () => serverAuth,
                allowedOrigins,
                trustProxy,
            }),
        );
    }

    // The filesystem API and the data explorer: wired at creation, and again once the plugins installed at runtime
    // are loaded (one of them may set the storage or add sources)
    let fsRouter: Router | undefined;
    let deRouter: Router | undefined;
    // The manager of the stored data explorer sources (made once the connections service exists)
    let sourceManager: DataExplorerSourceManager | undefined;
    let sourcesRouter: Router | undefined;
    // Tickets for plain download URLs (<img>, <video>, PDF): in the cache, so any copy of the server accepts them
    const downloadTickets = new DownloadTickets(cache, () => serverAuth);
    const wireFilesystem = (late = false) => {
        let fsProvider = builder.fileStorageProvider;
        if (!fsProvider && builder.fileSystemOptions) {
            // Backward compatibility: create OsFileStorageProvider from old-style options
            fsProvider = new OsFileStorageProvider(builder.fileSystemOptions);
        }
        if (!fsRouter && fsProvider) {
            // The API and the MCP tools share it, so both publish fs:changed
            fsProvider = withFileStorageEvents(fsProvider, eventBus);
            // One service for the HTTP routes and the MCP tools; plugins (the site's media, ...) find it, and the usage registry, as services
            const fsService = new FileService(fsProvider, builder.fileSystemApiOptions);
            fsRouter = createFilesystemRouter(fsProvider, builder.fileSystemApiOptions, fsService, downloadTickets, (req, event, details) => {
                const actor = req.qdServerAuth?.userName ?? 'anonymous';
                void builder.auditSink?.({ timestamp: Date.now(), event, username: actor, actor, details });
            });
            mcpFeatureProviders.push(new FilesystemMcpToolProvider(fsProvider, fsService));
            if (!builder.pluginServices.has('filesystem.files')) builder.pluginServices.set('filesystem.files', fsService);
            if (!builder.pluginServices.has('filesystem.usage')) builder.pluginServices.set('filesystem.usage', getFileUsageRegistry());
            // The flows plugin lists `filesystem.read` and `filesystem.write` when it is mounted (they go through the same storage)
            if (!builder.pluginServices.has('flows.steps:filesystem')) builder.pluginServices.set('flows.steps:filesystem', createFilesystemFlowSteps(fsProvider));
            mcpFeatures.add('filesystem');
            // The Console's Filesystem page (@qodalis/console-module-filesystem)
            const page = filesystemConsolePage(builder.consoleModuleDir('filesystem'));
            // Not when the page is registered already (its Console plugin installed from the marketplace)
            if (page && !builder.consoleExtensions.some((e) => e.id === page.extension.id)) {
                builder.addConsoleExtension(page.extension);
                lateRouter.use(page.prefix, page.handler);
            }
        }
        if (late && fsRouter && !builder.configRegistry.has('filesystem')) {
            const storage = builder.fileStorageProvider;
            builder.addConfigProvider(
                createFilesystemConfigProvider(storage?.name ?? 'custom', builder.fileSystemApiOptions, builder.fileSystemOptions?.allowedPaths),
            );
        }
    };
    // One executor for the API, the MCP tools and the plugins' `data-explorer` service (one rate limiter). It reads the
    // sign-in provider's audit per query (setAuth, mountPlugin: set later) and exists once the registry does.
    let sharedExecutor: DataExplorerExecutor | undefined;
    // The sign-in provider's audit log, for the executor's `data_query` entries and the `data_saved_query` ones
    const dataAudit = () => {
        const auth = serverAuth;
        return auth?.audit
            ? (entry: { event: string; userId: string; userName: string; metadata: Record<string, unknown> }) =>
                  auth.audit!({
                      event: entry.event,
                      userId: entry.userId,
                      userName: entry.userName,
                      details: String(entry.metadata.source ?? entry.metadata.name ?? ''),
                      metadata: withToolOrigin(entry.metadata),
                  })
            : undefined;
    };
    const dataExecutor = (): DataExplorerExecutor | undefined => {
        const registry = builder.dataExplorerBuilder?.registry;
        if (!registry) return undefined;
        sharedExecutor ??= new DataExplorerExecutor(registry, {
            audit: dataAudit,
            confirmationSecret: () => {
                const secret = (builder.pluginServices.get(DATA_EXPLORER_POLICY_SERVICE) as DataExplorerSourcePolicy | undefined)?.confirmationSecret;
                return secret || undefined;
            },
        });
        return sharedExecutor;
    };
    // The service exists from the start (a plugin of any load order gets it) and reads the sources when called
    if (!builder.pluginServices.has(DATA_EXPLORER_SERVICE)) {
        builder.pluginServices.set(
            DATA_EXPLORER_SERVICE,
            new DataExplorerService({ registry: () => builder.dataExplorerBuilder?.registry, executor: dataExecutor }),
        );
    }
    /** Who makes a data explorer request (the REST routes, the MCP tools and the `data` command ask the same of it). */
    const dataCallerOf = (ctx: QdServerAuthContext | undefined, remoteAddress?: string): DataExplorerCaller => {
        const auth = serverAuth;
        return {
            userId: ctx?.userId,
            tokenId: ctx?.tokenId,
            userName: ctx?.userName,
            remoteAddress,
            hasPermission: auth?.protectServer && ctx ? (p: string) => authHasPermission(auth, ctx, p) : undefined,
        };
    };
    // The operations the `data` command calls (the sources are read when it runs, like the service above). It runs as the
    // caller of its request; on a protected server a request without one holds no permission at all.
    if (!builder.pluginServices.has(DATA_EXPLORER_FACADE_SERVICE)) {
        builder.pluginServices.set(
            DATA_EXPLORER_FACADE_SERVICE,
            new DataExplorerFacade({
                registry: () => builder.dataExplorerBuilder?.registry,
                executor: dataExecutor,
                savedQueries: { store: () => builder.pluginServices.get<DataExplorerSavedQueryStore>(DATA_EXPLORER_SAVED_QUERIES_SERVICE), audit: dataAudit },
                currentCaller: () => {
                    const ctx = getQdCaller();
                    const caller = dataCallerOf(ctx);
                    return serverAuth?.protectServer && !ctx ? { ...caller, hasPermission: () => false } : caller;
                },
            }),
        );
    }
    const wireDataExplorer = () => {
        // The data-explorer plugin loaded (its rules shared): served with no source yet, its page then lists none
        const pluginLoaded = builder.pluginServices.has(DATA_EXPLORER_POLICY_SERVICE);
        // A source type or a stored source is enough to serve the routes: the Console then makes the first source
        if (pluginLoaded || builder.dataExplorerSourceTypes.length > 0 || sourceManager?.hasStored) builder.enableDataExplorer();
        const deBuilder = builder.dataExplorerBuilder;
        if (!deRouter && deBuilder && (deBuilder.registry.size > 0 || pluginLoaded || builder.dataExplorerSourceTypes.length > 0 || sourceManager?.hasStored)) {
            const deExecutor = dataExecutor()!;
            deBuilder.registry.schemaCache = cache.namespace('data-explorer', { private: true });
            const dataCaller = dataCallerOf;
            deRouter = createDataExplorerController(deBuilder.registry, deExecutor, {
                caller: (req) => dataCaller(req.qdServerAuth, clientAddress(req, trustProxy)),
                // The data-explorer plugin's saved query store (read per request: the plugin may load after the routes)
                savedQueries: { store: () => builder.pluginServices.get<DataExplorerSavedQueryStore>(DATA_EXPLORER_SAVED_QUERIES_SERVICE), audit: dataAudit },
                sourceTypes: () => [...builder.dataExplorerSourceTypes],
                sourcesAdmin: () => sourcesRouter,
            });
            mcpFeatureProviders.push(
                new DataExplorerMcpToolProvider(
                    deBuilder.registry,
                    deExecutor,
                    (context) => dataCaller(context.auth, context.request ? clientAddress(context.request, trustProxy) : undefined),
                    // The same saved queries as the routes (the tools `data_saved_*` appear while the store exists)
                    { store: () => builder.pluginServices.get<DataExplorerSavedQueryStore>(DATA_EXPLORER_SAVED_QUERIES_SERVICE), audit: dataAudit },
                ),
            );
            mcpFeatures.add('data-explorer');
            // The Console's Data explorer page (@qodalis/console-module-data-explorer)
            const page = dataExplorerConsolePage(builder.consoleModuleDir('data-explorer'));
            // Not when the page is registered already (its Console plugin installed from the marketplace)
            if (page && !builder.consoleExtensions.some((e) => e.id === page.extension.id)) {
                builder.addConsoleExtension(page.extension);
                lateRouter.use(page.prefix, page.handler);
            }
        }
    };

    // The CLI's own routes (none on a server without CLI routes)
    if (qdRoutes) {
        // Version discovery endpoint
        app.use('/api/qd', createQdVersionController({ shellCapabilities, extraCapabilities }));

        // Restart: GET the status (admin:access), POST restarts (server:restart)
        routePermissions.push({ path: '/api/v1/qd/server/restart', read: 'admin:access', write: 'server:restart' });
        app.use('/api/v1/qd/server/restart', createRestartController(restart));

        // System notifications: every signed-in user, each sees those whose permission they hold
        app.use('/api/v1/qd/notifications', createNotificationsController(notifications, (req) => notificationViewer(req.qdServerAuth)));

        // The copies and the probes (contract 29.1): before the admin plugin's own /status routes; live and ready are public, copies needs admin:access
        app.use(
            '/api/v1/qd/status',
            createQdCopiesController({
                copies,
                ready: () => eventsStarted && mountedReady.every((r) => r.done && !r.failed),
                transport: () => eventBus.transportName,
                can: (req, permission) => {
                    const ctx = req.qdServerAuth;
                    if (ctx && serverAuth) return authHasPermission(serverAuth, ctx, permission);
                    return !anonymousRefusal([permission]);
                },
            }),
        );

        // The event catalog
        routePermissions.push({ path: '/api/v1/qd/events', read: 'events:read' });
        app.use(
            '/api/v1/qd/events',
            createQdEventsController({
                catalog: eventCatalog,
                bus: eventBus,
                custom: customEventTypes,
                can: (req, permission) => {
                    const ctx = req.qdServerAuth;
                    // A signed-in caller needs the permission; an anonymous one may use what is not an administrator's (unless the server opted in)
                    if (ctx && serverAuth) return authHasPermission(serverAuth, ctx, permission);
                    return !anonymousRefusal([permission]);
                },
                principal: (req) => (req.qdServerAuth && serverAuth ? { userId: req.qdServerAuth.userId, can: (p) => authHasPermission(serverAuth!, req.qdServerAuth!, p) } : undefined),
                signInRequired: () => !!serverAuth,
                connections: () => eventSocketManager.getConnections(),
                subscribers: eventSubscribers,
                copies,
                audit: (req, event, details) => {
                    const actor = req.qdServerAuth?.userName ?? 'anonymous';
                    void builder.auditSink?.({ timestamp: Date.now(), event, username: actor, actor, details });
                },
            }),
        );

        // The cache: stats and keys need cache:read; values and clearing cache:manage (checked per route)
        routePermissions.push({ path: '/api/v1/qd/cache', read: 'cache:read' });
        app.use(
            '/api/v1/qd/cache',
            createQdCacheController({
                cache,
                copy: instanceId,
                can: (req, permission) => {
                    const ctx = req.qdServerAuth;
                    if (ctx && serverAuth) return authHasPermission(serverAuth, ctx, permission);
                    return !anonymousRefusal([permission]);
                },
                audit: (req, event, details) => {
                    const actor = req.qdServerAuth?.userName ?? 'anonymous';
                    void builder.auditSink?.({ timestamp: Date.now(), event, username: actor, actor, details });
                },
            }),
        );

        // The secrets vault: every route needs secrets:read, writing, revealing and the admin routes their own (checked per route)
        routePermissions.push({ path: '/api/v1/qd/secrets', read: 'secrets:read' });
        app.use('/api/v1/qd/secrets', (req, res, next) => (secretsRouter ? secretsRouter(req, res, next) : res.status(503).json({ error: 'the secrets vault is not started yet', code: 'not_ready' })));

        // Connections: reads need connections:read, everything else connections:write (the gate); /choices checks its own any-of permissions
        routePermissions.push({ path: '/api/v1/qd/connections', read: 'connections:read', write: 'connections:write' });
        app.use('/api/v1/qd/connections', (req, res, next) => (connectionsRouter ? connectionsRouter(req, res, next) : res.status(503).json({ error: 'the connections service is not started yet', code: 'not_ready' })));

        // Choices for forms and filters: any signed-in caller; a provider with a permission answers an empty list without it
        app.use(
            '/api/v1/qd/choices',
            createChoicesRouter({
                choices: () => builder.choices,
                caller: (req) => {
                    const ctx = req.qdServerAuth;
                    const hasPermission = (permission: string): boolean => (ctx && serverAuth ? authHasPermission(serverAuth, ctx, permission) : !anonymousRefusal([permission]));
                    return { ...(ctx ? { caller: { userId: ctx.userId, userName: ctx.userName, permissions: [], ...(ctx.groups ? { groups: ctx.groups } : {}), ...(ctx.tokenId ? { tokenId: ctx.tokenId } : {}) } } : {}), via: 'api', hasPermission };
                },
            }),
        );

        // Shell socket tickets for a token-mode shell (no users plugin): decided per request, since the
        // users plugin can be mounted later and then answers this path itself
        app.post('/api/v1/qd/sessions/ws-ticket', (req, res, next) => {
            const shellManager = eventSocketManager.shellManager;
            if (shellManager.authMode !== 'token') return next();
            const header = /^Bearer\s+(.+)$/i.exec((req.headers.authorization ?? '').trim());
            const presented = header?.[1].trim();
            if (!presented) return res.status(401).json({ error: 'login required', code: 'unauthorized' });
            if (!tokensEqual(presented, shellManager.options.token ?? '')) return res.status(403).json({ error: 'forbidden', code: 'forbidden' });
            const ticket = shellManager.tickets.issue();
            if (!ticket) return res.status(503).json({ error: 'too many outstanding tickets', code: 'unavailable' });
            res.set('Cache-Control', 'no-store');
            res.status(201).json({ ticket, expiresIn: SHELL_TICKET_TTL_SECONDS });
        });

        // API v1 routes (one set of interactive streams for both mounts)
        const prompts = new CliPromptStreams(options.promptTimeoutSeconds);
        app.use('/api/v1/qd', createQdController(registry, executor, { shellCapabilities, extraCapabilities, eventBus, prompts }));

        // Custom basePath fallback (when user overrides the default)
        if (basePath !== '/api/v1/qd') {
            app.use(basePath, createQdController(registry, executor, { shellCapabilities, extraCapabilities, eventBus, prompts }));
        }

        // Filesystem API — provider-based (also set by a plugin loaded at runtime: wired then)
        app.use('/api/qd/fs', (req, res, next) => (fsRouter ? fsRouter(req, res, next) : next()));
        wireFilesystem();

        // Data Explorer API (sources added by plugins loaded at runtime are served too)
        app.use('/api/qd/data-explorer', (req, res, next) => (deRouter ? deRouter(req, res, next) : next()));
        wireDataExplorer();
    }

    // Config providers: the built-in ones (a provider the host registered under the same id wins)
    const addBuiltInConfig = (provider: IQdConfigProvider) => {
        if (!builder.configRegistry.has(provider.id)) builder.addConfigProvider(provider);
    };
    addBuiltInConfig(new QdServerConfigProvider(MCP_SERVER_VERSION));
    addBuiltInConfig(
        new QdHostConfigProvider(
            () => [
                { key: 'basePath', label: 'Base path', description: 'Base path of the CLI routes', value: basePath },
                { key: 'qdRoutes', label: 'CLI routes', description: "The CLI's routes and sockets are served", value: qdRoutes },
                { key: 'enableShell', label: 'Shell', description: 'Interactive shell sessions are accepted', value: enableShell },
                { key: 'shellAuth', label: 'Shell access', description: 'How shell sessions are authorized', value: eventSocketManager.shellAuthMode ?? 'none' },
                { key: 'trustProxy', label: 'Trusted proxy hops', description: 'Reverse proxies trusted for the client address', value: proxyHops },
                { key: 'maxTableRows', label: 'Table rows', description: 'Rows a table returns without paging (0: no limit)', value: options.maxTableRows ?? 200 },
                { key: 'protected', label: 'Protected', description: 'An auth provider protects every route', value: !!serverAuth?.protectServer },
            ],
            options.config?.environment,
        ),
    );
    addBuiltInConfig(createCorsConfigProvider(allowedOrigins, corsMode));
    addBuiltInConfig(createMcpConfigProvider(mcpOptions, mcpPath));
    const fsStorage = builder.fileStorageProvider ?? (builder.fileSystemOptions ? 'os' : undefined);
    if (qdRoutes && fsStorage) {
        addBuiltInConfig(
            createFilesystemConfigProvider(
                typeof fsStorage === 'string' ? fsStorage : (fsStorage.name ?? 'custom'),
                builder.fileSystemApiOptions,
                builder.fileSystemOptions?.allowedPaths,
            ),
        );
    }
    addBuiltInConfig(createCustomConfigProvider());
    addBuiltInConfig(createSecretsConfigProvider(secretSettings));
    builder.attachConfigServices({
        // The auth provider's audit log (the users plugin's), unless `builder.setConfigAuditStore` set one
        audit: () => {
            const auth = serverAuth;
            if (!auth?.audit) return undefined;
            return (entry) =>
                auth.audit!({
                    event: entry.event,
                    userId: entry.userId ?? entry.username,
                    userName: entry.username,
                    ...(entry.actorId ? { actorId: entry.actorId } : {}),
                    ...(entry.actor ? { actorName: entry.actor } : {}),
                    ...(entry.details !== undefined ? { details: entry.details } : {}),
                    ...(entry.target !== undefined ? { target: entry.target } : {}),
                    ...(entry.properties !== undefined ? { properties: entry.properties } : {}),
                    // The origin of a tool call of the assistant (`via`, `viaId`) travels in the metadata
                    ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
                });
        },
        auditRead: () => {
            const auth = serverAuth;
            return auth?.readAudit ? (options) => auth.readAudit!(options) : undefined;
        },
        eventBus: () => eventBus,
    });
    builder.configRegistry.start();
    if (qdRoutes && options.config?.command !== false && !registry.findProcessor('config')) {
        builder.addProcessor(new CliConfigCommandProcessor(builder.config));
    }
    if (qdRoutes && !registry.findProcessor('notifications')) {
        builder.addProcessor(new CliNotificationsCommandProcessor(notifications, () => notificationViewer(getQdCaller())));
    }
    if (qdRoutes && !registry.findProcessor('cache')) {
        builder.addProcessor(
            new CliCacheCommandProcessor(cache, (details) => {
                const actor = getQdCaller()?.userName ?? 'anonymous';
                void builder.auditSink?.({ timestamp: Date.now(), event: 'cache.clear', username: actor, actor, details });
            }),
        );
    }
    if (qdRoutes && !registry.findProcessor('secrets')) {
        builder.addProcessor(new CliSecretsCommandProcessor(() => secretsApi));
    }
    if (qdRoutes && !registry.findProcessor('connections')) {
        builder.addProcessor(new CliConnectionsCommandProcessor(() => connectionsApi));
    }
    if (qdRoutes && !registry.findProcessor('events')) {
        builder.addProcessor(new CliEventsCommandProcessor(eventCatalog, () => eventBus, customEventTypes, () => eventSocketManager.getConnections(), () => eventSocketManager.revalidateCaller(), eventSubscribers, (event, details) => {
            const actor = getQdCaller()?.userName ?? 'anonymous';
            void builder.auditSink?.({ timestamp: Date.now(), event, username: actor, actor, details });
        }));
    }
    // The server's own sources: the security warning, restart required (now and on every change)
    syncAnonymousAdminNotification(notifications, allowAnonymousAdmin);
    syncRestartNotification(notifications, restart.pending());
    eventBus.subscribe(QD_SERVER_RESTART_REQUIRED_EVENT, () => syncRestartNotification(notifications, restart.pending()), { title: 'Shows or clears the restart notice', system: true });
    mcpFeatureProviders.push(new ConfigMcpToolProvider(builder.config, () => serverAuth, anonymousRefusal));
    mcpFeatures.add('config');

    logger.info('CLI server created with %d processors', registry.processors.length);

    const serverOptions = builder.serverOptions;
    const setAuth = (auth: IQdServerAuth | undefined, source = 'core') => {
        // Fail closed: a guard-only provider serves no sign-in, so the CLI routes would stay open
        if (auth?.guardOnly && qdRoutes) {
            throw new Error('guard-only needs qdRoutes: false');
        }
        serverAuth = auth;
        eventSocketManager.setAuth(auth);
        logSocketManager.setAuth(auth);
        // The new provider says again whether the host signs users in.
        serverOptions.externalAuthentication = false;
        auth?.attachToServer?.({
            allowedOrigins,
            // The raw broadcast publishes as the plugin that brought the provider (the host's own provider: core), never as another
            broadcast: (msg) => eventSocketManager.broadcastMessage(msg, source),
            eventBus,
            serverOptions,
            permissions: builder.permissions,
            qdRoutes,
        });
    };

    if (options.auth) {
        setAuth(options.auth);
    }

    // The mounts of the plugins (their API prefix and asset routes), so a public prefix cannot cover another plugin's routes
    const claimedMounts: Array<{ owner: MountablePlugin; path: string }> = [];
    // The Console prefixes of the mounted admin plugins, whether or not the CLI routes are served (the first segment is the server's all the same)
    const consolePrefixes = new Set<string>();
    // The public GET prefixes of CLI-route plugins, with their owners: checked against mounts that come later too, so the result does not depend on the mount order
    const claimedPublicPrefixes: Array<{ owner: MountablePlugin; prefix: string }> = [];
    // What the loader knows of the plugins it loaded: the capabilities one declared (`QD_PLUGIN_CAPABILITIES`); undefined for a plugin it did not load (the host's own code)
    builder.pluginServices.set('server.plugins', {
        capabilitiesOf: (plugin: string): string[] | undefined => builder.serverPlugins.declaredCapabilities.get(plugin),
    });
    // The first path segments the server answers itself, for plugins that give the root of the host to content (the site plugin): API and Console prefixes, mounts, public prefixes
    builder.pluginServices.set('server.mounts', {
        segments: (): string[] => {
            const all = [...qdRoutePrefixes, ...consolePrefixes, ...claimedMounts.map((c) => c.path), ...claimedPublicPrefixes.map((c) => c.prefix), ...publicPrefixes];
            // only a literal first segment is a name the server answers: a parameter (`:id`) or a wildcard says nothing about one
            return [...new Set(all.map((p) => p.split('/').filter(Boolean)[0]?.toLowerCase()).filter((x): x is string => !!x && !/^[:*]|[*()?]/.test(x)))];
        },
    });
    // The CLI's own routes, which no plugin may open: the versioned API, the file system, the data explorer, MCP and the core routes
    const CORE_AREAS = ['fs', 'data-explorer', 'mcp', 'versions', 'version', 'capabilities', 'commands', 'execute', 'cli'];
    const reservedPublicPrefix = (prefix: string): boolean => {
        if (prefix === '/api' || isUnderPrefix(prefix, '/api/v1/qd') || isUnderPrefix('/api/v1/qd', prefix)) return true;
        for (const base of new Set(['/api/qd', normalizePath(basePath)])) {
            if (prefix === base || isUnderPrefix(base, prefix)) return true;
            if (CORE_AREAS.some((area) => isUnderPrefix(prefix, `${base}/${area}`))) return true;
        }
        return isUnderPrefix(prefix, mcpPath) || isUnderPrefix(prefix, '/ws');
    };
    const mountedPlugins: MountablePlugin[] = [];
    /** The sets of databases added in code that were mounted before the connections service existed. */
    const codeDatabaseSets: Array<{ announceTo(c: unknown): void }> = [];
    const mountInto = (plugin: MountablePlugin, use: (path: string, handler: RequestHandler) => void, owner?: string) => {
        // Validated in full before anything is registered: a bad entry fails startup
        const hostRoutes = plugin.qdRoutes === false;
        const mount = normalizePath(plugin.prefix);
        const underMount = (path: string) => mount === '/' || path === mount || path.startsWith(`${mount}/`);
        const exact: string[] = [];
        const prefixes: string[] = [];
        for (const route of plugin.publicRoutes ?? []) {
            const [rawMethod, ...rest] = route.trim().split(/\s+/);
            const method = (rawMethod ?? '').toUpperCase();
            const path = rest.join(' ');
            if (path.endsWith('/*')) {
                // `GET <prefix>/*`: every GET and HEAD under a prefix of a host-route plugin's own mount
                const prefix = normalizePath(path.slice(0, -2) || '/');
                // A CLI-route plugin may open a GET prefix only under one of its asset routes (never its API mount, never a bare `/*`)
                const ownRoute = (plugin.assetRoutes ?? []).some((r) => {
                    const m = normalizePath(r.prefix);
                    return prefix === m || prefix.startsWith(`${m}/`);
                });
                if (method !== 'GET' || prefix === '/' || (hostRoutes ? !underMount(prefix) : !ownRoute)) {
                    throw new Error(`invalid public route: ${route}`);
                }
                if (!hostRoutes && reservedPublicPrefix(prefix)) throw new Error(`invalid public route: ${route}`);
                if (!hostRoutes) {
                    // Never over another plugin's mount (or one that lies over it)
                    for (const claim of claimedMounts) {
                        if (claim.owner !== plugin && (isUnderPrefix(prefix, claim.path) || isUnderPrefix(claim.path, prefix))) throw new Error(`invalid public route: ${route}`);
                    }
                }
                if (hostRoutes) prefixes.push(prefix);
                else {
                    publicPrefixes.push(prefix);
                    claimedPublicPrefixes.push({ owner: plugin, prefix });
                }
                continue;
            }
            const exactPath = normalizePath(path);
            // a host-route plugin declares only paths under its own mount
            if (!method || !path.startsWith('/') || (hostRoutes && !underMount(exactPath))) {
                throw new Error(`invalid public route: ${route}`);
            }
            exact.push(`${method} ${exactPath}`);
        }
        const declared = (plugin.routePermissions ?? []).map((r) => {
            const path = typeof r?.path === 'string' && r.path.startsWith('/') ? normalizePath(r.path) : '';
            const valid = (p: unknown) => typeof p === 'string' && p.trim().length > 0;
            if (!path || !underMount(path) || !valid(r.read) || (r.write !== undefined && !valid(r.write))) {
                throw new Error(`invalid route permission: ${r?.path}`);
            }
            return { path, read: r.read, ...(r.write !== undefined ? { write: r.write } : {}) };
        });
        // A mount that lies under (or over) a public prefix another plugin opened earlier would be made public by it
        for (const mountPath of [mount, ...(plugin.assetRoutes ?? []).map((r) => normalizePath(r.prefix))]) {
            for (const claim of claimedPublicPrefixes) {
                if (claim.owner !== plugin && (isUnderPrefix(mountPath, claim.prefix) || isUnderPrefix(claim.prefix, mountPath))) throw new Error(`invalid mount ${mountPath}: it overlaps the public route prefix ${claim.prefix} of another plugin`);
            }
        }
        for (const route of plugin.selfServiceRoutes ?? []) {
            const [rawMethod, ...rest] = String(route).trim().split(/\s+/);
            const path = rest.join(' ');
            if (!rawMethod || !path.startsWith('/') || !underMount(normalizePath(path.endsWith('/*') ? path.slice(0, -2) || '/' : path))) {
                throw new Error(`invalid self-service route: ${route}`);
            }
        }
        routePermissions.push(...declared);
        for (const route of plugin.selfServiceRoutes ?? []) {
            const [method, ...rest] = String(route).trim().split(/\s+/);
            builder.selfServiceRoutes.add(method, rest.join(' '));
        }
        claimedMounts.push({ owner: plugin, path: mount }, ...(plugin.assetRoutes ?? []).map((r) => ({ owner: plugin, path: normalizePath(r.prefix) })));
        if (plugin.permissions?.length) {
            // A name already in the catalog (the host's, or a plugin mounted twice) stays as registered, as on Python
            const known = new Set(builder.permissions.all().map((p) => p.name.toLowerCase()));
            const fresh = plugin.permissions.filter((p) => typeof p?.name !== 'string' || !known.has(p.name.toLowerCase()));
            if (fresh.length) builder.addPermissions(fresh, 'cli');
        }
        // The plugin's id: the catalog's source for its events and the source its bus reference stamps
        const pluginSource = (plugin.installedPlugin ?? installedPluginOf(plugin))?.id ?? plugin.prefix;
        if (plugin.events?.length) eventCatalog.add(pluginSource, plugin.events);
        // The server's own admin plugin reports the settings of Console plugins as `config:changed` (a core type)
        if (pluginSource === '@qodalis/server-plugin-admin') eventBus.trust(pluginSource, ['config:changed']);
        if (plugin.eventTransport) {
            // One transport per server: a second plugin setting one fails the mount, naming both
            if (transportOwner) throw new Error(`${pluginSource} sets the events transport, which ${transportOwner} already set`);
            transportOwner = pluginSource;
            if (wantedTransport !== 'memory') eventBus.useTransport(plugin.eventTransport);
        }
        if (plugin.cacheStore) useCacheStore(pluginSource, plugin.cacheStore);
        if (plugin.module) builder.addModule(plugin.module);
        if (typeof plugin.capabilities === 'function') pluginCapabilities.push(plugin.capabilities.bind(plugin));
        for (const provider of plugin.configProviders ?? []) {
            if (!builder.configRegistry.has(provider.id)) builder.addConfigProvider(provider);
        }
        if (hostRoutes) {
            if (exact.length > 0 || prefixes.length > 0) {
                const handler = Router();
                handler.use(plugin.prefix, plugin.router);
                hostPublic.push({ exact: new Set(exact), prefixes, handler });
            }
        } else {
            for (const entry of exact) publicRoutes.add(entry);
            plugin.setPublicRouteRegistrar?.((route: string) => {
                const [method, ...rest] = String(route).trim().split(/\s+/);
                const path = rest.join(' ');
                if (method?.toUpperCase() !== 'GET' || !path.startsWith('/') || path.endsWith('/*') || !underMount(normalizePath(path))) {
                    throw new Error(`invalid public route: ${route}`);
                }
                publicRoutes.add(`GET ${normalizePath(path)}`);
            });
        }
        if (plugin.serverAuth && plugin.serverAuth !== serverAuth) {
            setAuth(plugin.serverAuth, pluginSource);
        }
        // The sections of the portal (docs, public-api), however they were added
        const section = (plugin as { portalSection?: { kind?: unknown } }).portalSection;
        if (section && typeof section.kind === 'string' && !builder.pluginServices.has(`portal.section.${section.kind}`)) {
            builder.pluginServices.set(`portal.section.${section.kind}`, plugin);
        }
        // The users plugin, for the plugins that build on it (public-api), however it was added
        if (plugin.serverAuth && typeof (plugin as { requireHostToken?: unknown }).requireHostToken === 'function' && !builder.pluginServices.has('users')) {
            builder.pluginServices.set('users', plugin);
        }
        // The databases of the databases plugin (the set `QdDatabasesBuilder.build()` returns), for the plugins that keep
        // their tables in one (reports, messaging, content), however it was added
        const databases = (plugin as { databases?: unknown }).databases;
        if (databases && typeof (databases as { database?: unknown }).database === 'function' && !builder.pluginServices.has('databases')) {
            builder.pluginServices.set('databases', databases);
        }
        // The databases added in code are connections under their name, however the set was added (a stored connection of that name is refused)
        if (typeof (databases as { announceTo?: unknown } | undefined)?.announceTo === 'function') {
            // The connections service starts after the first plugins (it sits on the settled default store): the set announces itself then
            if (builder.connections) (databases as { announceTo(c: unknown): void }).announceTo(builder.connections);
            else codeDatabaseSets.push(databases as { announceTo(c: unknown): void });
        }
        // The services of messaging, content and reports, the ones their entries share (`messaging`, `content`, `reports`)
        const sharedService = (plugin as { service?: unknown }).service;
        const moduleName = plugin.module?.name;
        if (sharedService && typeof sharedService === 'object' && (moduleName === 'messaging' || moduleName === 'content' || moduleName === 'reports') && !builder.pluginServices.has(moduleName)) {
            builder.pluginServices.set(moduleName, sharedService);
        }
        const installed = plugin.installedPlugin ?? installedPluginOf(plugin);
        if (installed) {
            builder.addInstalledPlugin(installed);
        }
        for (const bundled of plugin.installedPlugins ?? []) {
            builder.addInstalledPlugin(bundled);
        }
        const consolePrefix = plugin.consolePrefix;
        const consoleRouter = plugin.consoleRouter;
        if (consolePrefix) consolePrefixes.add(normalizePath(consolePrefix));
        for (const extension of plugin.consoleExtensions ?? []) {
            builder.addConsoleExtension(extension);
        }
        // A module page once per id: a plugin mounted again, or one page two plugins serve (audit: the users plugin's
        // and the host's own audit plugin), keeps the first registration and its handler
        const pages = (plugin.consolePages ?? []).filter((page) => !builder.consoleExtensions.some((e) => e.id === page.extension.id));
        for (const page of pages) builder.addConsoleExtension(page.extension);
        // a plugin the loader initialised gets the services bound to its own identity (`site.blocks` registers as that plugin); a plugin mounted in code gets them as they are
        plugin.setServices?.(owner ? boundPluginServices(builder.pluginServices, owner, (n, v) => builder.serverPlugins.claimService(builder.pluginServices, owner, n, v, false)) : builder.pluginServices);
        plugin.setNotifications?.(notifications);
        for (const share of plugin.shared ?? []) {
            if (builder.pluginServices.has(share.name)) continue;
            builder.pluginServices.set(share.name, share.value);
            if (owner) builder.serverPlugins.noteProvider(share.name, owner);
        }
        for (const choice of plugin.choices ?? []) builder.choices.add(choice.id, choice.provider, { ...(choice.permission ? { permission: choice.permission } : {}), replace: true });
        if (plugin.copyRuns) mountedRuns.push(plugin.copyRuns);
        if (plugin.ready && typeof (plugin.ready as Promise<unknown>).then === 'function') {
            const state = { done: false, failed: false };
            mountedReady.push(state);
            (plugin.ready as Promise<unknown>).then(() => (state.done = true), () => ((state.done = true), (state.failed = true)));
        }
        plugin.setEventBus?.(qdEventBusWithSource(eventBus, pluginSource));
        plugin.setEventSubscribers?.(eventSubscribers.forSource(pluginSource));
        plugin.setCache?.(cache.namespaceFor(pluginSource.replace(/^@[^/]+\/(server-plugin-)?/, '').replace(/[^a-z0-9._-]/gi, '-') || 'plugin', pluginSource));
        plugin.setEventRelay?.(pluginSource === '@qodalis/server-plugin-databases' ? outboxRelay : { publish: (type, data, audience, options) => eventRelay.publish(type, data, audience, { ...options, source: pluginSource }) });
        plugin.setPermissionCatalog?.(builder.permissions);
        if (qdRoutes && !hostRoutes) {
            for (const socket of plugin.sockets ?? []) eventSocketManager.addSocket(socket);
            for (const p of plugin.eventPersonalizers ?? []) {
                eventSocketManager.setPersonalizer(p.type, (message, ctx) => p.personalize(message, (permission) => !ctx || hasQdPermission(ctx.permissions, permission), !!ctx), plugin.prefix);
            }
        }
        if (!qdRoutes && !hostRoutes) {
            // Installed (events, catalog, auth hooks above) but its CLI routes are not served
            console.warn(`[qd] CLI routes are turned off; ${plugin.prefix} is not mounted`);
            if (consolePrefix) {
                console.warn('[qd] the CLI routes are turned off (qdRoutes: false); the Qodalis Console is not served');
            }
        } else {
            // A host-route plugin's prefixes are not CLI routes: host tokens reach its routes
            if (!hostRoutes) {
                qdRoutePrefixes.add(normalizePath(plugin.prefix));
                if (consolePrefix) qdRoutePrefixes.add(normalizePath(consolePrefix));
            }
            use(plugin.prefix, plugin.router);
            if (consolePrefix && consoleRouter) {
                use(consolePrefix, consoleRouter);
            }
            for (const page of pages) {
                use(page.prefix, page.handler);
            }
            for (const route of plugin.assetRoutes ?? []) {
                use(route.prefix, route.handler);
            }
            if (plugin.requestGate) hostPolicy.gates.push(plugin.requestGate);
            if (plugin.rootHandler) use('/', plugin.rootHandler);
        }
        if (isJobScheduler(plugin.scheduler)) {
            serverOptions.jobsEnabled = true;
            // Other plugins schedule their own jobs on it (the admin plugin's update check)
            if (!builder.pluginServices.has('jobs.scheduler')) builder.pluginServices.set('jobs.scheduler', plugin.scheduler);
            const scheduler = plugin.scheduler as unknown as { stop?: () => unknown };
            if (typeof scheduler.stop === 'function') restart.onShutdown('job scheduler', () => scheduler.stop!());
        }
        if (plugin.flowSteps && !builder.pluginServices.has(`flows.steps:${plugin.flowSteps.plugin}`)) {
            builder.pluginServices.set(`flows.steps:${plugin.flowSteps.plugin}`, plugin.flowSteps.steps);
        }
        if (typeof plugin.dispose === 'function') {
            restart.onShutdown(`plugin ${plugin.prefix}`, () => plugin.dispose!());
        }
        // A plugin that stops takes its registered local caches (contract 35.4) off the Cache tab
        restart.onShutdown(`plugin ${plugin.prefix} caches`, () => cache.unregisterOwner(pluginSource));
        if (isJobScheduler(plugin.scheduler) && !mcpFeatures.has('jobs')) {
            mcpFeatureProviders.push(new JobsMcpToolProvider(plugin.scheduler, eventBus));
            mcpFeatures.add('jobs');
        }
        for (const provider of plugin.mcpProviders ?? []) {
            builder.addMcpToolProvider(provider);
        }
        for (const provider of plugin.attentionProviders ?? []) {
            builder.attention.register(provider);
        }
        // Plugins mounted earlier re-read what the others share (the flows plugin's steps and definition sources), whatever the order
        for (const other of mountedPlugins) other.pluginsChanged?.();
        mountedPlugins.push(plugin);
    };
    const mountPlugin = (plugin: MountablePlugin) => mountInto(plugin, (path, handler) => app.use(path, handler));

    const mcp: QdServerMcp = {
        enabled: !!mcpOptions,
        path: mcpPath,
        addProvider: (provider) => {
            builder.addMcpToolProvider(provider);
        },
    };

    // Server plugins installed at runtime: loaded after the host's own mounts (next turn of the event loop)
    const serverPlugins = builder.serverPlugins;
    serverPlugins.attach({
        builder,
        config: builder.config,
        eventBus,
        eventSubscribers,
        eventRelay,
        outboxRelay,
        cache,
        restart,
        audit: async (entry) => {
            await builder.auditSink?.({ ...entry, timestamp: entry.timestamp ?? Date.now() });
        },
        mount: (plugin, owner) => mountInto(plugin as MountablePlugin, (path, handler) => lateRouter.use(path, handler), owner),
        afterLoad: async () => {
            // Stored sources open once the provider plugins registered their source types (and again after a plugin installed later)
            try {
                await sourceManager?.start();
            } catch (err) {
                createLogger('DataExplorer').warn(`the stored data sources were not opened: ${(err as Error).message}`);
            }
            if (!qdRoutes) return;
            wireFilesystem(true);
            wireDataExplorer();
        },
        coreStoresSettled: async () => {
            // Records sit in the default settings store when that one is shared (database, Redis), else in a JSON file; a host passes its own store
            const sharedStore = builder.configRegistry.hasDefaultStore && builder.config.registry.defaultStore.source === 'database';
            const store: IQdSecretStore =
                options.secrets?.store ??
                (sharedStore
                    ? new ConfigStoreSecretStore(builder.config.registry.defaultStore)
                    : new JsonFileSecretStore(options.secrets?.file ?? process.env.QD_SECRETS_FILE?.trim() ?? join(dataDir, 'secrets.json'), createLogger('Secrets')));
            const secretsBus = eventBus.systemView('core');
            // Run-time use is counted in memory and flushed every minute and at stop
            const usage = new SecretUsageStore({ file: join(dataDir, 'secrets-usage.json') });
            usage.load();
            restart.onShutdown('secrets-usage', () => usage.stop());
            const secrets = new QdSecrets({
                store,
                keys: secretKeys,
                logger: createLogger('Secrets'),
                // The key file is created on the first write, never before, and only where this copy alone uses it
                ...(store.shared ? {} : { generateKey: () => generateSecretKey(dataDir) }),
                redact: registerSecretRedaction,
                keepVersions: () => secretSettings.keepVersions,
                dueSoonDays: () => secretSettings.dueSoonDays,
                ...(secretEnvironment ? { environment: secretEnvironment } : {}),
                environments: () => parseKnownEnvironments(secretSettings.environments),
                usage,
                publish: (name, change, kind) => void Promise.resolve(secretsBus.publish(QD_SECRETS_CHANGED_EVENT, { name, change, ...(kind ? { kind } : {}), origin: instanceId })).catch(() => undefined),
            });
            await secrets.start();
            // Another copy changed a secret: read the store again (a lost event is caught by the periodic refresh of a shared store)
            secretsBus.subscribe(
                QD_SECRETS_CHANGED_EVENT,
                (event) => {
                    if (event.data.origin === instanceId) return;
                    // A mount was created, changed or removed by another copy: read the mounts again; else the vault
                    if (event.data.kind === 'mount' && builder.secretMounts) void builder.secretMounts.reload().catch(() => undefined);
                    else void secrets.refresh().catch(() => undefined);
                },
                { title: 'Reads the secrets vault again after another copy changed it', system: true },
            );
            restart.onShutdown('secrets', () => secrets.stop());
            // The expiry check: at start and every hour (a notification and an event for each change of state, one health entry)
            const expiry = new SecretExpiryMonitor({
                secrets,
                notifications: builder.notifications,
                publish: (event) => void Promise.resolve(secretsBus.publish(SECRET_EXPIRING_EVENT, { ...event })).catch(() => undefined),
                health: {
                    // The entry exists only while a secret is expired or overdue
                    ok: () => builder.serviceHealth.unregister(SECRET_EXPIRY_HEALTH_ID),
                    failing: (message) => {
                        builder.serviceHealth.register(SECRET_EXPIRY_HEALTH_ID, 'Secrets');
                        builder.serviceHealth.reportFailure(SECRET_EXPIRY_HEALTH_ID, message);
                    },
                },
            });
            expiry.start();
            // A change of a secret (a new date, a rotation, a delete) is seen at once, not at the next hour
            let checkQueued = false;
            secrets.onChange(() => {
                if (checkQueued) return;
                checkQueued = true;
                queueMicrotask(() => {
                    checkQueued = false;
                    expiry.check();
                });
            });
            restart.onShutdown('secrets-expiry', () => expiry.stop());
            builder.setSecrets(secrets);
            builder.pluginServices.set(QD_SECRETS_SERVICE, secrets);
            // `{{ secrets.NAME }}` in flows resolves from the vault after the host's map and QD_FLOW_SECRET_<NAME> (unless a host set the service)
            if (!builder.pluginServices.has('flows.secrets')) builder.pluginServices.set('flows.secrets', { get: (name: string, flow?: { id: string }) => secrets.use(flow?.id ? `flow:${flow.id}` : 'flow').resolveSync(`secret://${name}`) ?? null });
            // A person who saves a flow that reads a secret must be able to use it themselves (their own view, people's rules included)
            if (!builder.pluginServices.has('flows.secretUse')) {
                builder.pluginServices.set('flows.secretUse', (caller: { userId?: string; userName?: string; groups?: string[]; tokenId?: string; can(permission: string): boolean }, name: string): boolean => {
                    const base = name.split('#')[0];
                    // Judged by the rules whether or not the secret exists (the folders above a missing name speak for it), so no answer tells a missing name from a hidden one.
                    // Only what is no vault path (an environment record never resolves; a host's own source) is decided by the reference alone
                    if (base.includes('@') || !isValidSecretName(base)) return true;
                    return secrets.permit(base, { kind: 'person', ...(caller.userId ? { userId: caller.userId } : {}), ...(caller.userName ? { userName: caller.userName } : {}), ...(caller.groups ? { groups: caller.groups } : {}), ...(caller.tokenId ? { tokenId: caller.tokenId } : {}), admin: caller.can('secrets:admin') }, 'use').allowed;
                });
            }
            // Secret settings: stored providers keep them in the vault as references (those registered before the vault get the resolver now)
            builder.configRegistry.setSecretResolver(createConfigSecretResolver(secrets));
            secrets.addUsageProvider((name) => settingsUsing(builder.configRegistry, name));
            secrets.addRenameRewriter(settingsRenameRewriter(builder.configRegistry));
            // External backends: mounts attach them to folders of the vault; what they hold is in memory only
            const mountStore = options.secrets?.mountStore ?? (sharedStore ? new ConfigStoreSecretMountStore(builder.config.registry.defaultStore) : new JsonFileSecretMountStore(join(dataDir, 'secret-mounts.json'), createLogger('Secrets')));
            const mounts = new SecretMounts({
                secrets,
                store: mountStore,
                backends: () => [...builder.secretBackends.values()],
                logger: createLogger('Secrets'),
                ...(options.secrets?.mountTimeoutMs ? { timeoutMs: options.secrets.mountTimeoutMs } : {}),
                publish: (id, change) => void Promise.resolve(secretsBus.publish(QD_SECRETS_CHANGED_EVENT, { name: id, change: change === 'deleted' ? 'deleted' : 'set', kind: 'mount', origin: instanceId })).catch(() => undefined),
                onState: (info, previous) => {
                    const healthId = `secrets-mount:${info.id}`;
                    const key = `secret.mount:${info.id}`;
                    if (info.state === 'ok' || info.state === 'pending') {
                        builder.serviceHealth.unregister(healthId);
                        builder.notifications.resolve(key);
                        return;
                    }
                    builder.serviceHealth.register(healthId, `Secrets mount ${info.id}`);
                    builder.serviceHealth.reportFailure(healthId, info.state === 'stale' ? `the backend cannot be reached: serving the last values read${info.lastError ? ` (${info.lastError})` : ''}` : (info.lastError ?? 'the backend cannot be reached'));
                    if (previous !== info.state) {
                        builder.notifications.notify({
                            key,
                            kind: 'secret',
                            severity: info.state === 'error' ? 'error' : 'warning',
                            title: info.state === 'error' ? 'A secrets mount cannot be read' : 'A secrets mount cannot be reached',
                            message: info.state === 'error' ? `The mount ${info.id} (${info.path}) holds nothing: ${info.lastError ?? 'its backend did not answer'}.` : `The mount ${info.id} (${info.path}) serves the values it read last, until they are too old.`,
                            link: '/system/secrets',
                            requiredPermission: 'secrets:admin',
                            data: { mount: info.id, state: info.state },
                        });
                    }
                },
            });
            await mounts.start();
            restart.onShutdown('secret-mounts', () => mounts.stop());
            builder.setSecretMounts(mounts);
            builder.pluginServices.set(QD_SECRET_MOUNTS_SERVICE, mounts);
            secretsApi = {
                secrets,
                mounts,
                ...(options.secrets?.mountTestRateLimit ? { mountTestRateLimit: options.secrets.mountTestRateLimit } : {}),
                backend: store instanceof JsonFileSecretStore ? 'file' : store instanceof ConfigStoreSecretStore ? 'settings-store' : 'custom',
                usedBy: (name) => secrets.usages(name),
                plainTextSettings: () => findPlainTextSettings(builder.configRegistry),
                migrate: () => migratePlainTextSettings(builder.configRegistry, secrets),
                audit: async (entry) => {
                    await builder.auditSink?.({ ...entry, timestamp: entry.timestamp ?? Date.now() });
                },
                can: (req, permission) => {
                    const ctx = req.qdServerAuth;
                    if (ctx && serverAuth) return authHasPermission(serverAuth, ctx, permission);
                    return !anonymousRefusal([permission]);
                },
                allowAnonymous: (permission) => !anonymousRefusal([permission]),
                callerPerson: () => {
                    const ctx = getQdCaller();
                    return {
                        kind: 'person' as const,
                        ...(ctx?.userId ? { userId: ctx.userId } : {}),
                        ...(ctx?.userName ? { userName: ctx.userName } : {}),
                        ...(ctx?.groups ? { groups: ctx.groups } : {}),
                        ...(ctx?.tokenId ? { tokenId: ctx.tokenId } : {}),
                        admin: ctx && serverAuth ? authHasPermission(serverAuth, ctx, 'secrets:admin') : !anonymousRefusal(['secrets:admin']),
                    };
                },
                ...(options.secrets?.revealRateLimit ? { revealRateLimit: options.secrets.revealRateLimit } : {}),
                inputDir: join(dataDir, 'secrets-input'),
                auditEntries: async (name) => {
                    // The filter goes to the store (`q`), a bounded page at a time: never the whole log
                    const read = builder.auditReader;
                    if (!read) return [];
                    const out: AuditEntry[] = [];
                    for (let offset = 0; offset < 2000; offset += 200) {
                        const chunk = await read({ q: name, limit: 200, offset });
                        out.push(...chunk);
                        if (chunk.length < 200) break;
                    }
                    return out;
                },
            };
            secretsApi.subjectLabels = async (kind, ids) => {
                const provider = ({ user: 'users', plugin: 'plugins', flow: 'flows', token: 'tokens', group: 'groups' } as Record<string, string>)[kind];
                const out = new Map<string, string>();
                if (!provider) return out;
                for (const c of await builder.choices.lookup(provider, kind === 'flow' && ids.length === 1 ? ids[0] : undefined)) if (c.label && ids.includes(c.value)) out.set(c.value, c.label);
                return out;
            };
            secretsRouter = createSecretsRouter(secretsApi);

            // Connections: on the same settled store, after the vault (secret fields are its managed secrets)
            const connectionStore: IQdConnectionStore =
                options.connections?.store ??
                (sharedStore
                    ? new ConfigStoreConnectionStore(builder.config.registry.defaultStore)
                    : new JsonFileConnectionStore(options.connections?.file ?? process.env.QD_CONNECTIONS_FILE?.trim() ?? join(dataDir, 'connections.json'), createLogger('Connections')));
            const connectionsBus = eventBus.systemView('core');
            const connections = new QdConnections({
                store: connectionStore,
                secrets,
                logger: createLogger('Connections'),
                dataDir,
                ...(options.connections?.testTimeoutMs ? { testTimeoutMs: options.connections.testTimeoutMs } : {}),
                publish: (name, change) => void Promise.resolve(connectionsBus.publish(QD_CONNECTIONS_CHANGED_EVENT, { name, change, origin: instanceId })).catch(() => undefined),
            });
            await connections.start();
            connectionsBus.subscribe(
                QD_CONNECTIONS_CHANGED_EVENT,
                (event) => {
                    if (event.data.origin !== instanceId) void connections.refresh().catch(() => undefined);
                },
                { title: 'Reads the connections again after another copy changed them', system: true },
            );
            restart.onShutdown('connections', () => connections.stop());
            builder.setConnections(connections);
            for (const set of codeDatabaseSets.splice(0)) set.announceTo(connections);
            builder.pluginServices.set(QD_CONNECTIONS_SERVICE, connections);
            builder.connectionHook = createConnectionHook(connections);
            connections.addUsageProvider((name) => settingsUsingConnection(builder.configRegistry, connections, name));
            secrets.addUsageProvider((name) => connections.secretUsage(name));
            secrets.addRenameRewriter(async (renames) => ({ kind: 'connections' as const, ...(await connections.rewriteSecretRefs(renames)) }));
            connectionsApi = {
                connections,
                ...(options.connections?.rateLimit ? { rateLimit: options.connections.rateLimit } : {}),
                audit: async (entry) => {
                    await builder.auditSink?.({ ...entry, timestamp: entry.timestamp ?? Date.now() });
                },
                can: secretsApi.can,
                allowAnonymous: secretsApi.allowAnonymous,
                ...(secretsApi.callerPerson ? { callerPerson: secretsApi.callerPerson } : {}),
            };
            connectionsRouter = createConnectionsRouter(connectionsApi);

            // Data explorer sources made at run time: records name a connection, the provider plugins' source types open them
            const sourceStore: DataExplorerSourceStore =
                options.dataExplorerSources?.store ??
                (sharedStore
                    ? new ConfigStoreDataExplorerSourceStore(builder.config.registry.defaultStore)
                    : new JsonFileDataExplorerSourceStore(options.dataExplorerSources?.file ?? join(dataDir, 'data-explorer', 'sources.json'), createLogger('DataExplorer')));
            sourceManager = new DataExplorerSourceManager({
                registry: () => builder.enableDataExplorer().dataExplorerBuilder!.registry,
                store: sourceStore,
                connections,
                types: () => [...builder.dataExplorerSourceTypes],
                policy: () => builder.pluginServices.get<DataExplorerManagerPolicy>(DATA_EXPLORER_POLICY_SERVICE),
                cancelRunning: (source) => void sharedExecutor?.running.cancelSource(source),
                allowAnonymous: (permission) => !anonymousRefusal([permission]),
                logger: createLogger('DataExplorer'),
            });
            restart.onShutdown('data-explorer sources', () => sourceManager?.stop());
            builder.pluginServices.set(DATA_EXPLORER_SOURCES_SERVICE, sourceManager);
            sourcesRouter = createSourcesAdminRouter({
                manager: () => sourceManager,
                can: (req, permission) => {
                    const ctx = req.qdServerAuth;
                    if (ctx && serverAuth) return authHasPermission(serverAuth, ctx, permission);
                    return !anonymousRefusal([permission]);
                },
                audit: (req, event, details) => {
                    const actor = req.qdServerAuth?.userName ?? 'anonymous';
                    void builder.auditSink?.({ timestamp: Date.now(), event, username: actor, actor, details });
                },
            });
            // The sources a person may pick (for a setting, a flow step or a report): those of the explorer the caller may query or manage
            builder.choices.add('data-sources', ({ caller }) => {
                if (caller && !(caller.hasPermission('data:admin') || caller.hasPermission('data:query'))) return [];
                return (sourceManager?.list({}).items ?? []).map((s) => ({ value: s.name, ...(s.description ? { description: s.description } : {}), ...(s.type ? { badge: s.type } : {}), ...(s.state === 'error' ? { disabled: true } : {}) }));
            });
        },
    });
    // Plugins that failed to load or need configuration, once this start loaded them (after the host's mounts)
    setImmediate(() => {
        void serverPlugins.whenLoaded().then((states) => syncPluginNotifications(notifications, states));
    });

    installFinalHandler(app, errorPages);

    return { app, registry, builder, instanceId, cache, startEvents, executor, eventSocketManager, logSocketManager, copies, eventBus, serverOptions, mountPlugin, setAuth, mcp, config: builder.config, restart, serverPlugins, notifications, serviceHealth: builder.serviceHealth, attention: builder.attention };
}

/** Duck-typed check (the jobs plugin may be a different package copy than the server's). */
function isJobScheduler(value: unknown): value is QdJobScheduler {
    const s = value as Partial<Record<keyof QdJobScheduler, unknown>> | undefined;
    return (
        !!s &&
        typeof s.getAll === 'function' &&
        typeof s.get === 'function' &&
        typeof s.getRegistration === 'function' &&
        typeof s.triggerAsync === 'function' &&
        typeof s.cancelCurrentAsync === 'function'
    );
}

/**
 * The plugin service `server.root`: who answers `GET /`. The admin plugin sets `consoleRedirect` (true while "Open the Console at the server's address" is on); a plugin that serves
 * pages at the root adds an owner (true when it answers that request). An owner wins over the redirect, whatever the order the plugins are mounted in.
 */
export interface ServerRootService {
    consoleRedirect?: () => boolean;
    owners: Array<(req: import('express').Request) => Promise<boolean>>;
}
