import type { IQdCache } from './cache/qd-cache';
import type { IQdSecrets } from './secrets';
import type { IQdSecretBackend } from './secret-backends';
import type { QdConnectionTester, QdConnectionTypeDescriptor, QdPluginConnections } from './connections';
import type { QdEventRelay } from './events/qd-event-transport';

/** What a plugin gets of an outbox: `enqueue(session, type, data?, audience?, options?)` answers the event id. */
export interface QdPluginOutbox {
    readonly database: string;
    enqueue(session: never, type: string, data?: Record<string, unknown>, audience?: Record<string, unknown>, options?: Record<string, unknown>): Promise<string>;
    ready(): Promise<void>;
}
/**
 * Server plugins installed at runtime (from the marketplace): the entry point a plugin package declares and the
 * context the server hands it. The same contract on every platform: Node (`qodalis.entry` exporting
 * `createPlugin(context)`), Python (entry point group `qodalis_server.plugins`) and .NET (`[assembly: QdPlugin]`).
 *
 * A Node package declares it in its `package.json`:
 *
 * ```json
 * "qodalis": { "kind": "server", "plugin": "weather", "entry": "./dist/plugin.js" }
 * ```
 *
 * and the entry module (CommonJS) exports `createPlugin`:
 *
 * ```ts
 * import type { QdPluginContext, QdPluginEntryResult } from '@qodalis/server-abstractions';
 *
 * export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
 *     const settings = await context.settings({
 *         title: 'Weather',
 *         settings: [{ key: 'defaultLocation', type: 'string', default: 'London' }],
 *     });
 *     return new WeatherModule(() => String(settings.value('settings', 'defaultLocation')));
 * }
 * ```
 *
 * The same entry serves a plugin added in code: `builder.addPlugin(entry, options)` calls `createPlugin` with
 * `context.options` (the code's values: the defaults of its settings, a saved setting overrides them) and
 * `context.source` `code`. Both install paths show the same settings on the Console's Config page.
 *
 * A plugin whose required settings (`required: true`) have no value returns `context.needsConfiguration(missing)`:
 * it registers nothing, its state is `needs-configuration`, and it runs once they are saved and the server restarts.
 * The entry may export `order` ({@link QD_PLUGIN_LOAD_ORDER}) to load before or after the others.
 *
 * A package that needs the host's code (the admin plugin, which hosts the Console) declares `"autoInstall": false`
 * with an `autoInstallReason`: the marketplace and the Console show "needs setup in code".
 */
import type { ICliCommandProcessor } from './cli-command-processor';
import type { ICliModule } from './cli-module';
import type { QdConsoleExtension } from './console-extension';
import type { IDataExplorerProvider } from './data-explorer-provider';
import type { DataExplorerProviderOptions } from './data-explorer-types';
import type { DataExplorerSourceType } from './data-explorer-sources';
import type { QdInstalledPlugin } from './installed-plugin';
import type { IQdConfigProvider, IQdConfigService } from './config/config-types';
import { qdConfigSettingData, type QdConfigSectionDefinition, type QdConfigSettingDefinition, type QdStoredConfigProvider } from './config/stored-config-provider';
import type { QdChoiceProviderOptions, QdConfigChoiceProvider, QdConfigChoicesDeclaration, QdConfigConnectionDeclaration, QdLegacySourceDeclaration, QdConfigItems, QdConfigVisibleWhen } from './config/config-choices';
import type { IQdConfigStore } from './config/config-store';
import type { QdEventSubscribersRegistrar, IQdEventBus } from './events';
import type { QdConfigEntryType, QdConfigValidation, QdConfigValue } from './config/config-types';
import type { IQdServerRestart } from './restart';
import type { IQdNotifications } from './notifications';
import type { QdPluginDependencyDeclaration, QdPluginDependencyState } from './plugin-dependencies';
import type { AuditEntry } from './audit';
import type { IQdPluginSetupAnswers, QdPluginSetupManifest, QdPluginSetupRecord } from './plugin-setup';

/** The kind of a server plugin package (`qodalis.kind`). */
export const QD_SERVER_PLUGIN_KIND = 'server';
/** Where a server keeps its runtime-installed plugins, below its data directory. */
export const QD_SERVER_PLUGINS_DIR = 'server-plugins';
/** The list of installed plugins in that directory. */
export const QD_SERVER_PLUGINS_FILE = 'installed.json';
/** The permission to install, update and remove server plugins. */
export const QD_PLUGINS_INSTALL_PERMISSION = 'plugins:install';

/**
 * The `qodalis` block of a server plugin's `package.json`. Its dependencies on other plugins (`requires`, `optional`,
 * `requiresCapability`, `provides`; see `plugin-dependencies`) are read by the server and the marketplace; the
 * entry's `plugin` may declare them too (a field there wins).
 */
export interface QdServerPluginManifest extends QdPluginDependencyDeclaration {
    kind: 'server';
    /** The marketplace entry's id (`jobs`); default: the package name without `server-plugin-`. */
    plugin?: string;
    /** The entry module, relative to the package (`./dist/plugin.js`); required unless `autoInstall` is false. */
    entry?: string;
    /** The packages of the other platforms (`{ python: 'qodalis-server-plugin-jobs', dotnet: 'Qodalis.Server.Plugin.Jobs' }`). */
    platforms?: Record<string, string>;
    /** False when the plugin needs the host's code to run: it is listed, never installed at runtime. Default true. */
    autoInstall?: boolean;
    /** Why `autoInstall` is false, shown by the marketplace and the Console. */
    autoInstallReason?: string;
    title?: string;
    icon?: string;
    /** When the entry loads among the others ({@link QD_PLUGIN_LOAD_ORDER}; the entry's own `order` export wins). Default 50. */
    order?: number;
    /**
     * The settings the entry asks for (`context.settings`), for the marketplace and the Console before the package
     * is installed: same schema as a Console plugin's `config`, plus `secret` and `requiresRestart`. A required
     * setting without a default makes the marketplace show "Needs configuration after install". Written from the
     * entry's own settings with {@link qdPluginConfigManifest}.
     */
    config?: QdPluginConfigManifest;
    /**
     * Optional setup wizard block (an intro and permissions to grant, on top of what the settings in `config` already
     * ask for; see `pluginSetupPlan`). Only in the package manifest: the server reads it before the plugin ever loads.
     */
    setup?: QdPluginSetupManifest;
}

/** A setting of a server plugin's `qodalis.config` (package.json). */
export interface QdPluginConfigManifestEntry {
    key: string;
    label?: string;
    description?: string;
    type: QdConfigEntryType;
    /** `null` when none (always for a `secret`). */
    default: QdConfigValue;
    validation?: QdConfigValidation;
    /** The plugin needs a value to run (without one it loads as `needs-configuration`). */
    required?: boolean;
    requiresRestart?: boolean;
    /** True for a `secret` (and a `sensitive` setting): its value is never returned. */
    sensitive?: boolean;
    /** Form hints as the entry declares them (an older server or Console ignores them): the install dialog shows the same inputs. */
    editor?: string;
    choices?: QdConfigChoicesDeclaration;
    connection?: QdConfigConnectionDeclaration;
    placeholder?: string;
    unit?: string;
    group?: string;
    advanced?: boolean;
    visibleWhen?: QdConfigVisibleWhen;
    items?: QdConfigItems;
}

/** The `qodalis.config` block of a server plugin's package.json. */
export interface QdPluginConfigManifest {
    entries: QdPluginConfigManifestEntry[];
    /** True when a required setting has no default: the plugin needs configuration after install. */
    needsConfiguration?: boolean;
}

/** A setting as an entry declares it (the data of a `QdConfigSettingDefinition`). */
type QdPluginSettingLike = Pick<QdConfigSettingDefinition, 'key' | 'label' | 'description' | 'type' | 'default' | 'validation' | 'required' | 'requiresRestart' | 'sensitive'> &
    Partial<Pick<QdConfigSettingDefinition, 'editor' | 'choices' | 'connection' | 'placeholder' | 'unit' | 'group' | 'advanced' | 'visibleWhen' | 'items'>>;

/** The `qodalis.config` block of a package from the settings its entry asks for (one section). */
export function qdPluginConfigManifest(settings: readonly QdPluginSettingLike[]): QdPluginConfigManifest {
    const entries = settings.map((s): QdPluginConfigManifestEntry => {
        const sensitive = s.type === 'secret' || s.sensitive === true;
        return {
            key: s.key,
            ...(s.label !== undefined ? { label: s.label } : {}),
            ...(s.description !== undefined ? { description: s.description } : {}),
            type: s.type,
            default: sensitive ? null : (s.default ?? null),
            ...(s.validation ? { validation: { ...s.validation } } : {}),
            ...(s.required || s.validation?.required ? { required: true } : {}),
            ...(s.requiresRestart ? { requiresRestart: true } : {}),
            ...(sensitive ? { sensitive: true } : {}),
            ...(s.editor ? { editor: s.editor } : {}),
            ...(s.choices ? { choices: JSON.parse(JSON.stringify(s.choices)) } : {}),
            ...(s.connection ? { connection: JSON.parse(JSON.stringify(s.connection)) } : {}),
            ...(s.placeholder !== undefined ? { placeholder: s.placeholder } : {}),
            ...(s.unit !== undefined ? { unit: s.unit } : {}),
            ...(s.group !== undefined ? { group: s.group } : {}),
            ...(s.advanced ? { advanced: true } : {}),
            ...(s.visibleWhen ? { visibleWhen: JSON.parse(JSON.stringify(s.visibleWhen)) } : {}),
            ...(s.items ? { items: { fields: s.items.fields.map((f) => qdConfigSettingData(f) as QdConfigSettingDefinition), ...(s.items.keyField ? { keyField: s.items.keyField } : {}) } } : {}),
        };
    });
    const empty = (v: QdConfigValue) => v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && v.length === 0);
    const needsConfiguration = entries.some((e) => e.required === true && empty(e.default));
    return { entries, ...(needsConfiguration ? { needsConfiguration: true } : {}) };
}

/**
 * When an entry loads (`order`, lower first; code-added and installed plugins sorted together, code first on a tie):
 * `AUTH` (the sign-in: users; requests wait until it is loaded; its stores, users-postgres, at `AUTH - 5`),
 * `CONFIG_STORE` (config stores: the server's default store is replaced and the providers already registered move to
 * it), `CORE` (the databases, the data explorer before its sources), `DEFAULT`, `SOURCE` (data explorer sources).
 * The same values on the Python and .NET servers.
 */
export const QD_PLUGIN_LOAD_ORDER = { AUTH: 10, CONFIG_STORE: 20, CORE: 30, DEFAULT: 50, SOURCE: 70 } as const;

/** What plugins share with each other: the users plugin's result (`users`), its stores (`users.stores`), ... */
export interface IQdPluginServices {
    get<T = unknown>(name: string): T | undefined;
    set(name: string, value: unknown): void;
    has(name: string): boolean;
    /** The names shared so far that start with `prefix` (how a plugin finds what others share as `<prefix><id>`). */
    names?(prefix?: string): string[];
}

/** What a plugin logs through (prefixed with its id by the server). */
export interface QdPluginLogger {
    debug(message: string, ...args: unknown[]): void;
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
    error(message: string, ...args: unknown[]): void;
}

/**
 * The part of the server's builder (`QdBuilder` of `@qodalis/server-node`) a plugin entry uses. Everything is
 * registered as if the host had done it in code.
 */
export interface QdPluginBuilder {
    addProcessor(processor: ICliCommandProcessor): unknown;
    addModule(module: ICliModule): unknown;
    addConfigProvider(provider: IQdConfigProvider): unknown;
    /**
     * Registers a choice provider (`choices: { provider: id }` of a setting; `GET /api/v1/qd/config/choices/{id}`). Servers before it lack
     * the method. Throws when the id is taken (unless `options.replace`). A provider with `options.permission` answers an empty list to a caller without it.
     */
    addChoiceProvider?(id: string, provider: QdConfigChoiceProvider, options?: QdChoiceProviderOptions): unknown;
    /** Adds a connection type (a form and a connection string composer; the kind may be a new string). Servers before connections lack the method. Throws when the id is taken. */
    addConnectionType?(descriptor: QdConnectionTypeDescriptor): unknown;
    /** Registers what tries a connection of the type (`{ ok, message?, serverVersion?, latencyMs? }`); without one the core only checks that the host answers. */
    addConnectionTester?(type: string, tester: QdConnectionTester): unknown;
    /**
     * Declares a connection in code (origin `code`: shown, not editable; kept in memory only). Secret fields as text or `{ secretRef }`;
     * `default: true` fixes the default of its kind; `opaque` ones have no fields (a live object the `databases` plugin holds).
     */
    addConnection?(name: string, options: { type: string; kind?: string; settings?: Record<string, QdConfigValue | { secretRef: string }>; description?: string; default?: boolean; opaque?: boolean }): unknown;
    /** Registers a kind of external vault a mount can attach (HashiCorp Vault, AWS Secrets Manager, ...). Servers before backends lack the method. Throws when the id is taken. */
    addSecretBackend?(backend: IQdSecretBackend): unknown;
    /** Adds a page to the Qodalis Console (`QdBuilder.addConsoleExtension`). */
    addConsoleExtension(extension: QdConsoleExtension): unknown;
    addInstalledPlugin(plugin: QdInstalledPlugin | string): unknown;
    /** Sets the filesystem API's storage (an `IFileStorageProvider` of `@qodalis/server-plugin-filesystem`). */
    setFileStorageProvider(provider: unknown, options?: { maxUploadBytes?: number }): unknown;
    /** Adds a data explorer source. */
    addDataExplorerProvider(provider: IDataExplorerProvider | (() => IDataExplorerProvider), options: DataExplorerProviderOptions): unknown;
    /** Registers a data explorer source type: what opens sources on connections of its types (`DataExplorerSourceType`). Servers before connections lack the method. */
    addDataExplorerSourceType?(type: DataExplorerSourceType): unknown;
    /** The packages installed so far (the host's and the plugins'). */
    readonly installedPlugins: ReadonlyArray<QdInstalledPlugin>;
    /** The filesystem API's storage, when one is set. */
    readonly fileStorageProvider?: unknown;
    /**
     * Replaces the server's default config store (a `CONFIG_STORE` entry: config-redis): the providers already on the
     * default store move to the new one, those registered later start there.
     */
    replaceConfigStore?(store: IQdConfigStore): unknown;
    /** The server's notifications (undefined on servers before it). */
    readonly notifications?: IQdNotifications;
    /** The secrets vault, unscoped: undefined until the settings store has settled (plugins of load order 20 and earlier see none) and on servers before it. */
    readonly secrets?: IQdSecrets;
}

/** The settings of a plugin: one {@link QdStoredConfigProvider}, registered with the server's config providers. */
export interface QdPluginSettingsOptions {
    /** The provider id (default: the plugin's id). */
    id?: string;
    /** The provider's title (default: the plugin's title). */
    title?: string;
    description?: string;
    /** One section `settings` with these settings. */
    settings?: QdConfigSettingDefinition[];
    /** Several sections instead. */
    sections?: QdConfigSectionDefinition[];
    /** Its own store (the host's store for the provider id still wins, else the server's default store). */
    store?: IQdConfigStore;
    /** The old settings that become a stored data explorer source (the upgrade step, with the `connection` settings' `legacy`). */
    legacySource?: QdLegacySourceDeclaration;
}

/** What the server hands a plugin's `createPlugin`. */
export interface QdPluginContext {
    /** The marketplace entry's id (`weather`). */
    readonly pluginId: string;
    /** The npm package (`@qodalis/server-plugin-weather`). */
    readonly packageName: string;
    /** The installed version. */
    readonly version: string;
    /** The server's builder. */
    readonly builder: QdPluginBuilder;
    /** The server's configuration service (all providers). */
    readonly config: IQdConfigService;
    /** Logs prefixed with the plugin's id. */
    readonly logger: QdPluginLogger;
    /** A directory of the plugin's own (`<dataDir>/plugin-data/<id>`), created; kept across updates. */
    readonly dataDir: string;
    /** The server's data directory (`./qd-data` by default). */
    readonly serverDataDir: string;
    /** The server's event bus. */
    readonly eventBus: IQdEventBus;
    /** Tells the server what this plugin's catch-all event groups do (`GET /events/subscribers`); the source is this plugin's, set by the server. Undefined on servers before it. */
    readonly eventSubscribers?: QdEventSubscribersRegistrar;
    /**
     * The event outbox of a database of the databases plugin, as this plugin's handle: every event it enqueues (in the caller's transaction) is
     * stamped with this plugin's source and published as that source, so a plugin cannot enqueue as another. Throws without the databases plugin.
     */
    readonly outbox?: (database: string) => QdPluginOutbox;
    /** The durable publish of the events relay (the databases plugin's outbox): it stamps this plugin's source on every event, as `eventBus` does. */
    readonly eventRelay?: QdEventRelay;
    /** The server's cache, already the namespace of the plugin's id (the whole cache is the service `cache`). */
    readonly cache: IQdCache;
    /** The id of this deployment (`deploymentId`, `QD_DEPLOYMENT_ID`), when set: part of the default Redis key prefix and RabbitMQ exchange of the plugins that share a service with other deployments. */
    readonly deploymentId?: string;
    /** The cache backend the server was asked for (`cache: { backend }` or `QD_CACHE_BACKEND`): `memory`, `redis`, `hybrid`, or undefined. */
    readonly cacheBackend?: string;
    /**
     * The store of the plugins' settings file (`<serverDataDir>/plugin-settings.json`), the one instance the server
     * keeps the plugins' settings in while it keeps its own in memory. A plugin that keeps settings there on purpose
     * (`settings({ store })`, e.g. config-redis, whose URL cannot live in Redis) passes this store: a second store
     * of the same file caches it too and loses the other's writes. Undefined on servers before it.
     */
    readonly pluginSettingsStore?: IQdConfigStore;
    /** The server's restart service (a setting that needs a restart marks it). */
    readonly restart: IQdServerRestart;
    /**
     * The server's notifications: `notify({ key, kind, severity, title, message })` tells the Console's users,
     * `resolve(key)` removes it once the condition ended. Undefined on servers before it.
     */
    readonly notifications?: IQdNotifications;
    /**
     * The secrets vault scoped to this plugin: it reads shared secrets and its own and writes its own only. Undefined for a plugin that loads
     * before the settings store settled (load order 20 and earlier) and on servers before it.
     */
    readonly secrets?: IQdSecrets;
    /**
     * The connections: resolve a named one, read the default of a kind and `forSetting(key)` for the plugin's own `connection` settings. Undefined for a
     * plugin that loads before the settings store settled (load order 20 and earlier) and on servers before it.
     */
    readonly connections?: QdPluginConnections;
    /**
     * Registers the plugin's settings as a config provider (a {@link QdStoredConfigProvider}: defaults, validation,
     * values kept in the config store) and resolves once its stored values are loaded: read them with
     * `provider.value(section, key)`. Edited from the Console's Config page and `config set <id>.<section>.<key>`.
     */
    settings(options: QdPluginSettingsOptions): Promise<QdStoredConfigProvider>;
    /**
     * `marketplace` for a package installed at runtime, `code` for one the host added (`builder.addPlugin`).
     */
    readonly source: 'marketplace' | 'code';
    /**
     * The options the host added the plugin with (`builder.addPlugin(entry, options)`; empty from the marketplace).
     * A setting whose key is here takes the value as its default (origin `code`); a saved setting overrides it.
     * Values that are not settings (a pool, a store, a function) are read from here directly.
     */
    readonly options: Readonly<Record<string, unknown>>;
    /** What plugins share (the users plugin, its stores, the public API, ...). */
    readonly services: IQdPluginServices;
    /**
     * Shares a service (`services.set`) remembering this plugin as its provider. A service the host or another plugin already shares is not replaced:
     * the plugin fails to load with an error naming both, unless the first provider shared it with `{ replaceable: true }` (an override point it designed;
     * default false). A plugin may always replace its own. By convention a capability's name is the name of the service its provider shares.
     * Undefined on servers before it.
     */
    provide?(name: string, value: unknown, options?: { replaceable?: boolean }): void;
    /**
     * A plugin or host package of this start (`{ id, version, status }`), undefined when there is none or it has not
     * been attempted yet (it loads later): how a plugin checks an optional dependency
     * (`context.plugin?.('search')?.status === 'loaded'`). Undefined on servers before it.
     */
    plugin?(id: string): QdPluginInfo | undefined;
    /**
     * Marks the plugin `needs-configuration` (shown in installed.json, the API and the installed list) with the
     * settings it still needs (`settings.key`, or a reason) and returns nothing to register: `return
     * context.needsConfiguration(settings.missingRequired())`.
     */
    needsConfiguration(missing: string | string[]): undefined;
    /**
     * Records an action in the server's audit log (the users plugin's, or the store the host set): `timestamp`
     * defaults to now. A no-op when the server has no audit log; never throws.
     */
    audit(entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }): Promise<void>;
}

/**
 * A WebSocket endpoint a plugin serves (`sockets` of its mountable result). The server attaches it next to its own
 * sockets with the same checks as the shell socket (a foreign origin is HTTP 403; a missing ticket closes 4401 `login
 * required`, a missing permission 4403 `forbidden`), at `path` (`/ws/v1/qd/<plugin>/<name>`) and without the version
 * (`/ws/qd/<plugin>/<name>`). `ws`, `request` and `auth` are the `ws` package's `WebSocket`, Node's
 * `IncomingMessage` and the server's `QdServerAuthContext` (undefined on a server without sign-in).
 */
export interface QdPluginSocket {
    /** The versioned path, `/ws/v1/qd/...`. */
    path: string;
    /** Permission the caller needs on a protected server (the socket is closed with 4403 `forbidden` without it). */
    permission?: string;
    /**
     * Called once the socket is accepted and its caller authenticated and allowed. Refusals the plugin decides itself
     * (an unknown object, a rule) are the plugin's to send: a browser cannot read the status of a refused upgrade, so
     * send them as a message and close normally.
     */
    handle(ws: unknown, request: unknown, auth: unknown): void | Promise<void>;
}

/** A plugin as `context.plugin(id)` describes it. */
export interface QdPluginInfo {
    id: string;
    version?: string;
    status: QdServerPluginStatus;
}

/**
 * What `createPlugin` returns: a plugin result the server mounts (`mountPlugin`: anything with `prefix` and
 * `router`), a module (`addModule`), or nothing when the entry registered everything on the builder itself.
 */
export type QdPluginEntryResult = { prefix: string; router: unknown } | ICliModule | void | undefined;

/** The module a plugin's entry exports. */
export interface QdPluginEntry {
    createPlugin(context: QdPluginContext): QdPluginEntryResult | Promise<QdPluginEntryResult>;
    /** When it loads among the others ({@link QD_PLUGIN_LOAD_ORDER}, default `DEFAULT` 50). */
    order?: number;
    /** Who the plugin is, for `builder.addPlugin` (the marketplace's record says it for an installed one). */
    plugin?: QdPluginEntryInfo;
}

/**
 * The plugin an entry belongs to (`export const plugin = { id: 'users', package: '@qodalis/server-plugin-users' }`),
 * with its dependencies on other plugins (`requires: { users: 'before:*' }`; a field here wins over the package's
 * `qodalis` block).
 */
export interface QdPluginEntryInfo extends QdPluginDependencyDeclaration {
    /** The marketplace entry's id (`users`): the default id of its settings provider. */
    id: string;
    /** The npm package. */
    package: string;
    version?: string;
    title?: string;
    icon?: string;
    description?: string;
}

/** A plugin installed at runtime, as `<dataDir>/server-plugins/installed.json` keeps it. */
export interface QdServerPluginRecord {
    /** The marketplace entry's id (`weather`). */
    name: string;
    /** The npm package. */
    package: string;
    version: string;
    /** `sha512-…` of the tarball, checked before it was installed. */
    integrity: string;
    title?: string;
    icon?: string;
    description?: string;
    /** ISO 8601 UTC. */
    installedAt: string;
    installedBy: string;
    /** Why the last start could not load it (cleared once it loads). */
    error?: string;
    /**
     * The dependencies installed with it (in its own `node_modules`), each checked against its sha512: the
     * marketplace's pins, or packages the host trusts. Those the server already had are shared, never installed.
     * `path`: below the plugin's `node_modules` when not hoisted (another version of it is needed there).
     */
    dependencies?: Array<{ id: string; version: string; integrity: string; source: 'pinned' | 'trusted'; path?: string }>;
    /**
     * `needs-configuration` when the last start found required settings without a value, `needs-dependencies` when a
     * plugin it requires was missing, incompatible or did not load (cleared once it loads).
     */
    status?: 'needs-configuration' | 'needs-dependencies';
    /** Those settings (`<section>.<key>`) or the reason. */
    missing?: string[];
    /**
     * `needs-dependencies`: its dependencies on other plugins that are not ok (named so: `dependencies` are the npm
     * packages installed with it).
     */
    unmetDependencies?: QdPluginDependencyState[];
    /** The id of its settings provider (`config get <id>`), once it registered one. */
    settings?: string;
    /** Its dependencies on other plugins, copied from the package at install (normalized: `before:<range>`). */
    requires?: Record<string, string>;
    optional?: Record<string, string>;
    requiresCapability?: string[];
    provides?: string[];
    /** What it declared it does beyond its server (`QD_PLUGIN_CAPABILITIES`). */
    capabilities?: string[];
    /** Installed as a dependency of another plugin. */
    auto?: true;
    /** Where its setup wizard stands; written at install when the plugin has setup, absent otherwise (and on installs from before the wizard). */
    setup?: QdPluginSetupRecord;
}

/**
 * How a plugin is doing in this process: `loaded`, `needs-configuration` (required settings without a value: it
 * registered nothing and runs once they are saved and the server restarts), `needs-dependencies` (a plugin it
 * requires is missing, incompatible or did not load: it registered nothing), `failed` or `skipped`.
 */
export type QdServerPluginStatus = 'loaded' | 'needs-configuration' | 'needs-dependencies' | 'failed' | 'skipped';

/** A plugin the server tried to load at startup (installed at runtime or added in code). */
export interface QdServerPluginState {
    name: string;
    package: string;
    version: string;
    status: QdServerPluginStatus;
    error?: string;
    /** `needs-configuration`: the settings it needs (`<section>.<key>`) or the reason. */
    missing?: string[];
    /** `marketplace` (installed.json) or `code` (`builder.addPlugin`). */
    source: 'marketplace' | 'code';
    /** The id of its settings provider, when it registered one. */
    settings?: string;
    /** Its load order. */
    order: number;
    /** Its dependencies on other plugins as declared (normalized: `before:<range>`); absent when none. */
    requires?: Record<string, string>;
    optional?: Record<string, string>;
    requiresCapability?: string[];
    provides?: string[];
    /** What it declared it does beyond its server (`QD_PLUGIN_CAPABILITIES`). */
    capabilities?: string[];
    /** Its declared dependencies and how each is doing (all of them; `needs-dependencies`: some are not `ok`). */
    dependencies?: QdPluginDependencyState[];
    /** Ids of the plugins of this start that hard-require it. */
    dependents?: string[];
}

/** The server's runtime-installed plugins (`builder.serverPlugins` of `@qodalis/server-node`). */
export interface IQdServerPlugins {
    /** False when the host turned loading off (`serverPlugins: false`). */
    readonly enabled: boolean;
    /** `<dataDir>/server-plugins`. */
    readonly dir: string;
    /** The server's data directory. */
    readonly dataDir: string;
    /** The installed list (`installed.json`); empty when there is none. */
    records(): QdServerPluginRecord[];
    /** Writes the installed list atomically. */
    save(records: QdServerPluginRecord[]): Promise<void>;
    /** What this process loaded at startup (empty before {@link ready} resolves). */
    states(): QdServerPluginState[];
    /** Resolves once the installed plugins are loaded (or failed). */
    ready(): Promise<QdServerPluginState[]>;
    /** The setup answers kept for plugins that have not loaded yet (`setup-answers.json`); applied when they load. */
    readonly setupAnswers?: IQdPluginSetupAnswers;
    /** Whether a plugin of this load order gets no answers before its first load (it loads before the settings store and the vault settle). */
    isEarlyOrder?(order: number): boolean;
}
