import { boundPluginBuilder, boundPluginServices } from './bound-services';
import type { QdEventRelay, QdPluginOutbox, IQdCache } from '@qodalis/server-abstractions';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'fs';
import { rename, rm, writeFile, mkdir } from 'fs/promises';
import { randomBytes } from 'crypto';
import Module, { createRequire } from 'module';
import { dirname, isAbsolute, join, resolve, sep } from 'path';
import {
    type AuditEntry,
    QD_PLUGIN_LOAD_ORDER,
    QD_SERVER_PLUGIN_KIND,
    QD_SERVER_PLUGINS_DIR,
    QD_SERVER_PLUGINS_FILE,
    QdStoredConfigProvider,
    JsonFileConfigStore,
    installedPluginName,
    installedPluginOf,
    blockingPluginDependencies,
    normalizePluginDependencies,
    normalizePluginCapabilities,
    pluginCapabilityFields,
    pluginDependenciesAtLoad,
    pluginDependencyFields,
    pluginDependencyProblems,
    pluginIdOfPackage,
    readInstalledPlugin,
    resolvePluginDependencies,
    type QdPluginDependencies,
    type QdPluginDependencyState,
    type QdPluginGraphHost,
    type QdPluginGraphNode,
    type QdPluginInfo,
    type QdPluginResolved,
    type QdInstalledPlugin,
    type QdPluginContext,
    type QdPluginEntryResult,
    type QdPluginLogger,
    type QdPluginSettingsOptions,
    type QdServerPluginManifest,
    type QdServerPluginRecord,
    type QdServerPluginState,
    type IQdConfigService,
    type IQdEventBus,
    type QdEventSubscribersRegistrar,
    type ICliModule,
    type IQdServerPlugins,
    type IQdServerRestart,
    type QdPluginBuilder,
    type QdPluginEntry,
    type QdConfigSectionDefinition,
    type QdConfigValue,
    type IQdPluginServices,
    type IQdNotifications,
    type IQdSecrets,
    type IQdConnections,
    type QdConfigConnectionDeclaration,
    type QdResolvedConnection,
    type QdPluginConnections,
    qdEventBusWithSource,
} from '@qodalis/server-abstractions';
import { createLogger } from '../utils/logger';
import { QdSetupAnswers } from './qd-setup-answers';
import { applyKeptAnswers, finishKeptAnswers, type SetupApplyHost } from './setup-apply';
import { reinstallOfficialPlugins } from '../upgrade/qd-upgrade';
import { MCP_SERVER_VERSION } from '../mcp/mcp-controller';
import { legacyConnectionSettings, upgradePluginSettings, type QdLegacySources, type QdUpgradeSecrets } from '../connections/connection-upgrade';

/** The server's data directory unless `dataDir` is given: `./qd-data` (from the working directory). */
export const DEFAULT_DATA_DIR = 'qd-data';
/** The environment variable that moves the data directory when `dataDir` is not given. */
export const QD_DATA_DIR_ENV = 'QD_DATA_DIR';

/** The server's data directory: `dataDir` when given, else `QD_DATA_DIR`, else `./qd-data`. */
export function resolveDataDir(dataDir?: string): string {
    return dataDir || process.env[QD_DATA_DIR_ENV] || DEFAULT_DATA_DIR;
}

const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** True for a valid npm package name (at most 214 characters). */
export function isValidServerPluginPackage(name: unknown): name is string {
    return typeof name === 'string' && name.length <= 214 && NPM_NAME.test(name);
}

/** True for a marketplace plugin id (`jobs`, `data-explorer-postgres`) or an npm package name. */
export function isValidServerPluginName(name: unknown): name is string {
    return typeof name === 'string' && (PLUGIN_ID.test(name) || isValidServerPluginPackage(name));
}

/** True for a semver version. */
export function isValidServerPluginVersion(version: unknown): version is string {
    return typeof version === 'string' && version.length <= 64 && SEMVER.test(version);
}

/**
 * The packages a runtime-installed plugin shares with the server: `@qodalis/server-abstractions`, the server
 * itself and the official plugins. Required from a plugin's files they resolve to the server's own copy (when it has
 * one), so classes, symbols and singletons are the server's and nothing is loaded twice.
 */
export const SHARED_PACKAGES = /^@qodalis\/server-(?:abstractions|node|plugin-[a-z0-9-]+)(?:\/.*)?$/;

const hostRequire = createRequire(__filename);
const pluginRoots = new Set<string>();
let hookInstalled = false;

type ResolveFilename = (request: string, parent: { filename?: string | null } | undefined, ...rest: unknown[]) => string;

/**
 * Makes `require` of a shared package from a file below `root` resolve to the server's copy, and a package the plugin
 * did not bring (the server has it: the marketplace install shares it, never installs it) resolve to the server's.
 */
function shareHostPackages(root: string): void {
    // Node names modules by their real path (`/private/var/...` for `/var/...` on macOS): both are kept
    for (const path of [root, existsSync(root) ? realpathSync(root) : root]) pluginRoots.add(path.endsWith(sep) ? path : path + sep);
    if (hookInstalled) return;
    hookInstalled = true;
    const M = Module as unknown as { _resolveFilename: ResolveFilename };
    const original = M._resolveFilename;
    M._resolveFilename = function (this: unknown, request, parent, ...rest) {
        const from = parent?.filename;
        if (from && SHARED_PACKAGES.test(request) && [...pluginRoots].some((r) => from.startsWith(r))) {
            try {
                return hostRequire.resolve(request);
            } catch {
                // The server has no copy: the plugin's own
            }
        }
        try {
            return original.call(this, request, parent, ...rest);
        } catch (err) {
            // A dependency the server already has is never installed with the plugin: the server's copy
            if (from && !request.startsWith('.') && !isAbsolute(request) && [...pluginRoots].some((r) => from.startsWith(r))) {
                for (const req of [hostRequire, createRequire(join(process.cwd(), 'package.json'))]) {
                    try {
                        return req.resolve(request);
                    } catch {
                        // not there either
                    }
                }
            }
            throw err;
        }
    };
}

/** Where a server's runtime-installed plugins are kept and how they are loaded (`createQdServer({ serverPlugins })`). */
export interface QdServerPluginsOptions {
    /** `<dataDir>/server-plugins` by default. */
    dir?: string;
    /**
     * Whether loading starts by itself on the next turn of the event loop after `createQdServer` (default `true`).
     * A host that awaits anything between `createQdServer` and its last `mountPlugin` (its stores' start-up, for
     * example) sets `false`: the plugins then load only when the host calls `await cli.serverPlugins.ready()`, after
     * its own plugins are mounted and before it listens; an installed plugin that needs a service a mount publishes
     * (the `databases` service) would otherwise load before it. Until that call, requests wait for the sign-in
     * plugins like they do while loading, so call it before listening.
     */
    autoLoad?: boolean;
}

/** The settings file of the plugins while the server keeps its settings in memory (no default store set). */
export const QD_PLUGIN_SETTINGS_FILE = 'plugin-settings.json';

/** What the loader needs from the server. */
export interface QdServerPluginsHost {
    builder: QdPluginBuilder & {
        addInstalledPlugin(plugin: QdInstalledPlugin): unknown;
        updateInstalledPlugin(id: string, changes: Partial<QdInstalledPlugin>): boolean;
        removeInstalledPlugin(id: string): boolean;
        addConfigProvider(provider: QdStoredConfigProvider): unknown;
        readonly pluginServices: IQdPluginServices;
        readonly deploymentId?: string;
        readonly cacheBackend?: string;
        readonly notifications?: IQdNotifications;
        readonly secrets?: { scoped(pluginId: string): IQdSecrets };
        readonly connections?: IQdConnections & {
            resolveDeclared(declaration: QdConfigConnectionDeclaration, value: string): QdResolvedConnection | undefined;
            upgraded(): string[];
            markUpgraded(id: string): Promise<void>;
        };
        /** The data explorer's builder once it exists: what a plugin adds to its registry is marked as the plugin's own. */
        readonly dataExplorerBuilder?: { readonly registry: { names(): string[]; get(name: string): { options: { origin?: string } } | undefined; setOrigin(name: string, origin: 'plugin'): void } };
        readonly configRegistry: {
            readonly hasDefaultStore: boolean;
            readonly providerStores: ReadonlyMap<string, unknown>;
            has(id: string): boolean;
            moveProvider(providerId: string, store: JsonFileConfigStore): void;
        };
    };
    config: IQdConfigService;
    eventBus: IQdEventBus;
    /** The subscribers registry (`events.subscribers`): each plugin gets a handle stamped with its own id. */
    eventSubscribers?: { forSource(source: string): QdEventSubscribersRegistrar };
    /** The server's relay (a durable publish that names its source): each plugin gets one stamped with its own id. */
    eventRelay?: QdEventRelay;
    /** The relay of the databases plugin only: publishes an outbox row as its stamped source. */
    outboxRelay?: QdEventRelay;
    cache: IQdCache & { namespaceFor?(name: string, owner: string): IQdCache };
    restart: IQdServerRestart;
    /** The server's audit sink (a no-op without a log): what `context.audit` writes to. */
    audit?(entry: AuditEntry & { timestamp?: number }): Promise<void>;
    /** Mounts a plugin result (`mountPlugin`), its routes reachable even when added after the host's own. */
    mount(plugin: { prefix: string; router: unknown }, owner?: string): void;
    /** Wires what the plugins set on the builder at runtime (filesystem storage, data explorer sources). */
    afterLoad(): void | Promise<void>;
    /** Called once, when the default settings store has settled (after the plugins of load order 20, before every other plugin): starts the secrets vault. */
    coreStoresSettled?(): Promise<void> | void;
}

/** The `qodalis` block of a package, when it declares a server plugin; undefined otherwise. */
export function serverPluginManifestOf(pkg: unknown): QdServerPluginManifest | undefined {
    const q = (pkg as { qodalis?: unknown } | undefined)?.qodalis as Partial<QdServerPluginManifest> | undefined;
    if (!q || typeof q !== 'object' || q.kind !== QD_SERVER_PLUGIN_KIND) return undefined;
    return q as QdServerPluginManifest;
}

/**
 * The entry file of a package: `entry` relative to the package directory, inside it, a `.js` or `.cjs` file.
 * Throws when it is missing, absolute or leaves the package.
 */
export function serverPluginEntryPath(packageDir: string, entry: unknown): string {
    if (typeof entry !== 'string' || !entry.trim()) throw new Error('the package declares no qodalis.entry');
    if (isAbsolute(entry) || entry.split(/[\\/]/).includes('..')) throw new Error(`invalid qodalis.entry: ${entry}`);
    if (!/\.c?js$/.test(entry)) throw new Error(`qodalis.entry must be a .js or .cjs file: ${entry}`);
    const root = resolve(packageDir);
    const path = resolve(root, entry);
    if (!path.startsWith(root + sep)) throw new Error(`invalid qodalis.entry: ${entry}`);
    return path;
}

/** The version of a code plugin nothing says one for. */
const UNKNOWN_VERSION = '0.0.0';

/** True for a plugin result `mountPlugin` takes. */
function isMountable(value: unknown): value is { prefix: string; router: unknown } {
    const v = value as { prefix?: unknown; router?: unknown } | undefined;
    return !!v && typeof v.prefix === 'string' && (typeof v.router === 'function' || (typeof v.router === 'object' && v.router !== null));
}

/** True for a module `addModule` takes. */
function isModule(value: unknown): value is ICliModule {
    const v = value as Partial<ICliModule> | undefined;
    return !!v && typeof v.name === 'string' && Array.isArray(v.processors);
}

/** A version or description: a non-empty string, else undefined. */
function text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value : undefined;
}

/**
 * The version and description of a package the host added in code, from its package.json: `<package>/package.json`
 * when the package exports it, else the package.json above its main file; resolved from the server, then from the
 * working directory. Undefined when it cannot be found.
 */
export function codePluginPackageInfo(pkg: string): { version?: string; description?: string } | undefined {
    for (const req of [hostRequire, createRequire(join(process.cwd(), 'package.json'))]) {
        for (const request of [`${pkg}/package.json`, pkg]) {
            let file: string;
            try {
                file = req.resolve(request);
            } catch {
                continue;
            }
            const found = readInstalledPlugin(dirname(file), pkg);
            if (found) return { version: text(found.version), description: text(found.description) };
        }
    }
    return undefined;
}

/**
 * The `qodalis` block of a package the host added in code (its package.json, found as {@link codePluginPackageInfo}
 * finds it); undefined when it cannot be found or declares no server plugin.
 */
export function codePluginManifest(pkg: string): QdServerPluginManifest | undefined {
    for (const req of [hostRequire, createRequire(join(process.cwd(), 'package.json'))]) {
        for (const request of [`${pkg}/package.json`, pkg]) {
            let file: string;
            try {
                file = req.resolve(request);
            } catch {
                continue;
            }
            for (let dir = dirname(file); ; dir = dirname(dir)) {
                const json = join(dir, 'package.json');
                if (existsSync(json)) {
                    try {
                        const found = JSON.parse(readFileSync(json, 'utf8')) as { name?: string };
                        if (found.name === pkg) return serverPluginManifestOf(found);
                    } catch {
                        // unreadable: keep looking further up
                    }
                }
                if (dirname(dir) === dir) break;
            }
        }
    }
    return undefined;
}

/** A load order: a finite number, else `DEFAULT`. */
function orderOf(...values: unknown[]): number {
    for (const v of values) if (typeof v === 'number' && Number.isFinite(v)) return v;
    return QD_PLUGIN_LOAD_ORDER.DEFAULT;
}

/** A value a setting can take from a plugin's code options (JSON data; not a pool, a store or a function). */
function isConfigValue(value: unknown): value is QdConfigValue {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) return value.every(isConfigValue);
    if (typeof value === 'object') {
        const proto = Object.getPrototypeOf(value);
        return (proto === Object.prototype || proto === null) && Object.values(value as object).every(isConfigValue);
    }
    return false;
}

/** The sections with the code's options as the defaults of the settings they name (source `code`). */
export function withCodeDefaults(sections: QdConfigSectionDefinition[], options: Readonly<Record<string, unknown>>): QdConfigSectionDefinition[] {
    return sections.map((section) => ({
        ...section,
        settings: section.settings.map((setting) => {
            if (!Object.prototype.hasOwnProperty.call(options, setting.key)) return setting;
            const value = options[setting.key];
            if (value === undefined || !isConfigValue(value) || setting.mutable === false) return setting;
            return { ...setting, default: value, source: 'code' as const };
        }),
    }));
}

/** What the connections and secrets features write into the data folder: it does not tell that the server existed before them. */
const FEATURE_FILES = new Set(['connections.json', 'secrets.json', 'secrets.key', 'secrets-usage.json']);

/**
 * Whether the server existed before the connections feature: its data folder holds a file or folder other than what the feature itself writes. A folder
 * that does not exist or is empty is a fresh server. Taken before this start writes anything.
 */
export function serverExistedBefore(dataDir: string): boolean {
    try {
        return readdirSync(dataDir).some((name) => !FEATURE_FILES.has(name));
    } catch {
        return false;
    }
}

/** A plugin about to load: added in code or installed from the marketplace. */
interface Candidate {
    name: string;
    package: string;
    version: string;
    source: 'code' | 'marketplace';
    order: number;
    title?: string;
    icon?: string;
    description?: string;
    /** A code plugin whose version neither its entry nor its package.json says: the module it returns may. */
    versionUnknown?: boolean;
    options: Readonly<Record<string, unknown>>;
    createPlugin: (c: QdPluginContext) => QdPluginEntryResult | Promise<QdPluginEntryResult>;
    record?: QdServerPluginRecord;
    /** What it declared it does beyond its server (`QD_PLUGIN_CAPABILITIES`). */
    capabilities: string[];
    /** Its dependencies on other plugins (the package's `qodalis` block, the entry's `plugin` winning). */
    dependencies: QdPluginDependencies;
}

/**
 * The server's plugins loaded through their entry point (`createPlugin(context)`): those the host added in code
 * (`builder.addPlugin(entry, options)`) and those installed at runtime (`<dataDir>/server-plugins/installed.json`,
 * written by the admin plugin's server marketplace, their packages in `<dataDir>/server-plugins/node_modules`). They
 * load on the next turn of the event loop, sorted by their `order` ({@link QD_PLUGIN_LOAD_ORDER}); what an entry
 * returns is mounted (a plugin result) or added (a module). A plugin whose required settings have no value is
 * `needs-configuration`; one that fails is logged and its error kept in `installed.json`: startup goes on.
 */
export class QdServerPlugins implements IQdServerPlugins {
    readonly enabled: boolean;
    private readonly autoLoad: boolean;
    private readonly loadedWaiters: Array<(states: QdServerPluginState[]) => void> = [];
    readonly dir: string;
    readonly dataDir: string;
    private _states: QdServerPluginState[] = [];
    private loading?: Promise<QdServerPluginState[]>;
    private host?: QdServerPluginsHost;
    private readonly codePlugins: Array<{ entry: QdPluginEntry; options: Record<string, unknown> }> = [];
    private authLoaded = false;
    /** Plugins at `CONFIG_STORE` still to load: the settings of those before them wait in memory for the store. */
    private configStorePending = false;
    /** The server's data folder held more than the feature's files before this start (see `serverExistedBefore`). */
    private readonly serverExisted: boolean;
    /** An upgrade of a plugin's connection settings failed in this start: the next start tries again, and no default is chosen before every plugin holds its explicit value. */
    private upgradeFailed = false;
    private coreStoresPending = true;
    /** Settings providers registered while a config store was pending (moved to the file store if none came). */
    private parked: string[] = [];
    private authWaiters: Array<() => void> = [];
    /** The host's packages (installed without an entry) at this start: loaded plugins for the dependencies. */
    private hostPackages: QdPluginGraphHost[] = [];
    /**
     * The one rule for sharing a service (`context.provide`, `services.set`, also for a plugin the host mounts in code): a service the host or another plugin already shares is not
     * replaced (an error naming both; the plugin fails to load); a plugin may always replace its own; one its provider declared `replaceable` may be replaced by any plugin.
     */
    claimService(services: { has(name: string): boolean; set(name: string, value: unknown): void }, plugin: string, name: string, value: unknown, replaceable: boolean, logger?: QdPluginLogger): void {
        if (services.has(name)) {
            const previous = this.providers.get(name);
            if (previous !== plugin && !(previous !== undefined && this.replaceable.has(name))) {
                throw new Error(`the plugin "${plugin}" cannot provide the service "${name}": it is already provided by ${previous === undefined ? 'the host' : `the plugin "${previous}"`}`);
            }
            if (previous !== undefined && previous !== plugin) logger?.warn(`replaces the service ${name} provided by ${previous}`);
        }
        services.set(name, value);
        this.providers.set(name, plugin);
        if (replaceable) this.replaceable.add(name);
        else this.replaceable.delete(name);
    }

    /** A service the host mounted for a plugin (`shared` of its result) belongs to that plugin: another plugin cannot replace it. */
    noteProvider(name: string, plugin: string): void {
        if (!this.providers.has(name)) this.providers.set(name, plugin);
    }
    /** Which plugin shared a service (`context.provide`). */
    private readonly providers = new Map<string, string>();
    /** The services whose provider said another plugin may replace them (`context.provide(name, value, { replaceable: true })`). */
    private readonly replaceable = new Set<string>();
    private readonly logger = createLogger('ServerPlugins');
    /** The setup wizard's answers for plugins that have not loaded yet: applied inside `context.settings(...)`. */
    readonly setupAnswers: QdSetupAnswers;

    /** A plugin of this load order loads before the settings store and the vault settle: it gets no setup answers before its first load. */
    isEarlyOrder(order: number): boolean {
        return order <= QD_PLUGIN_LOAD_ORDER.CONFIG_STORE;
    }

    constructor(dataDir: string, options: QdServerPluginsOptions | false = {}) {
        this.dataDir = resolve(dataDir);
        this.serverExisted = serverExistedBefore(this.dataDir);
        this.enabled = options !== false;
        this.autoLoad = options === false || options.autoLoad !== false;
        this.dir = resolve(options !== false && options.dir ? options.dir : join(this.dataDir, QD_SERVER_PLUGINS_DIR));
        this.setupAnswers = new QdSetupAnswers(this.dir);
    }

    /**
     * Set by the server: loading starts on the next turn of the event loop (after the host's own synchronous mounts),
     * or on {@link ready}; with `autoLoad: false` only on {@link ready}.
     */
    attach(host: QdServerPluginsHost): void {
        this.host = host;
        if (this.autoLoad) setImmediate(() => void this.ready());
    }

    /** A plugin the host adds in code (`builder.addPlugin`): loaded with the installed ones, in order. */
    addCodePlugin(entry: QdPluginEntry, options: Record<string, unknown> = {}): void {
        if (!entry || typeof entry.createPlugin !== 'function') throw new Error('addPlugin: the entry exports no createPlugin(context)');
        const info = entry.plugin;
        if (!info || typeof info.id !== 'string' || typeof info.package !== 'string') throw new Error('addPlugin: the entry exports no plugin { id, package }');
        if (this.loading) throw new Error(`addPlugin(${info.id}): the plugins are already loading; add it in configure or right after createQdServer`);
        if (this.codePlugins.some((p) => p.entry.plugin?.package === info.package)) throw new Error(`addPlugin: ${info.package} is added twice`);
        this.codePlugins.push({ entry, options: { ...options } });
    }

    records(): QdServerPluginRecord[] {
        const file = join(this.dir, QD_SERVER_PLUGINS_FILE);
        if (!existsSync(file)) return [];
        let plugins: unknown;
        try {
            plugins = (JSON.parse(readFileSync(file, 'utf8')) as { plugins?: unknown }).plugins;
        } catch (err) {
            this.logger.warn(`${file} is not readable JSON: ${(err as Error).message}`);
            return [];
        }
        if (!Array.isArray(plugins)) return [];
        return plugins.filter(
            (r): r is QdServerPluginRecord =>
                !!r && isValidServerPluginName(r.name) && isValidServerPluginPackage(r.package) && isValidServerPluginVersion(r.version) && typeof r.integrity === 'string',
        );
    }

    async save(records: QdServerPluginRecord[]): Promise<void> {
        await mkdir(this.dir, { recursive: true });
        const file = join(this.dir, QD_SERVER_PLUGINS_FILE);
        const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        try {
            await writeFile(temp, JSON.stringify({ plugins: records }, null, 2) + '\n', { mode: 0o600 });
            await rename(temp, file);
        } catch (err) {
            await rm(temp, { force: true });
            throw err;
        }
    }

    /** The capabilities each plugin declared (`QD_PLUGIN_CAPABILITIES`), known from the moment its entry is read (before it mounts): what the host checks a plugin's registrations against. */
    readonly declaredCapabilities = new Map<string, string[]>();

    states(): QdServerPluginState[] {
        return this._states.map((s) => ({ ...s, ...(s.missing ? { missing: [...s.missing] } : {}) }));
    }

    /** Loads the plugins (once) and resolves when they are all loaded. With `autoLoad: false` this call starts the loading: the host makes it after its mounts. */
    ready(): Promise<QdServerPluginState[]> {
        if (!this.host) return Promise.resolve(this.states());
        this.loading ??= this.loadAll(this.host).then(
            () => this.states(),
            (err) => {
                this.logger.error(`loading the server plugins failed: ${(err as Error)?.message ?? err}`);
                return this.states();
            },
        );
        void this.loading.finally(() => this.releaseAuth());
        if (this.loadedWaiters.length) void this.loading.then((states) => this.loadedWaiters.splice(0).forEach((w) => w(states)));
        return this.loading;
    }

    /**
     * Resolves once the sign-in plugins (order up to `AUTH`) are loaded: the server holds requests until then, so a
     * users plugin added in code or installed from the marketplace protects the very first one.
     */
    authReady(): Promise<void> | undefined {
        if (this.authLoaded || !this.host) return undefined;
        // With `autoLoad: false` the host's own `ready()` call starts the loading, never a request
        if (this.autoLoad) void this.ready();
        if (this.authLoaded) return undefined;
        return new Promise((resolve) => this.authWaiters.push(resolve));
    }

    /**
     * Resolves when the plugins are loaded, without starting the loading when the host holds it back (`autoLoad: false`):
     * for the server's own follow-ups (notifications, the update check), which run after the host's `ready()` call.
     */
    whenLoaded(): Promise<QdServerPluginState[]> {
        if (this.autoLoad || this.loading || !this.host) return this.ready();
        return new Promise((resolve) => this.loadedWaiters.push(resolve));
    }

    private releaseAuth(): void {
        if (this.authLoaded) return;
        this.authLoaded = true;
        for (const waiter of this.authWaiters.splice(0)) waiter();
    }

    private async loadAll(host: QdServerPluginsHost): Promise<void> {
        const candidates: Candidate[] = [];
        for (const { entry, options } of this.codePlugins) {
            const info = entry.plugin!;
            // The entry's plugin info, else the package's package.json; else the module it returns says it (loadOne)
            const pkg = text(info.version) && text(info.description) ? undefined : codePluginPackageInfo(info.package);
            const version = text(info.version) ?? pkg?.version;
            const description = text(info.description) ?? pkg?.description;
            const dependencies = normalizePluginDependencies(codePluginManifest(info.package), info);
            const capabilities = normalizePluginCapabilities(codePluginManifest(info.package), info);
            candidates.push({
                name: info.id,
                package: info.package,
                version: version ?? UNKNOWN_VERSION,
                ...(version ? {} : { versionUnknown: true }),
                source: 'code',
                order: orderOf(entry.order),
                ...(info.title ? { title: info.title } : {}),
                ...(info.icon ? { icon: info.icon } : {}),
                ...(description ? { description } : {}),
                options,
                createPlugin: entry.createPlugin.bind(entry),
                dependencies,
                capabilities,
            });
        }
        if (this.enabled) {
            // Packages of 3.0.0 installed at run time: the official ones are installed again under the new names (a registry that cannot be reached leaves them for the next start)
            await reinstallOfficialPlugins('', {
                version: MCP_SERVER_VERSION,
                pluginsDir: this.dir,
                log: { log: (m: string) => this.logger.info(m), warn: (m: string) => this.logger.warn(m) },
                notify: (record, message) =>
                    void host.builder.notifications?.notify({ key: `upgrade:plugin:${record.package}`, kind: 'plugin', severity: 'warning', title: `Plugin ${record.name} not loaded`, message }),
            }).catch((err) => this.logger.warn(`the upgrade of the installed plugins failed: ${(err as Error).message}`));
        }
        const records = this.enabled ? this.records() : [];
        if (records.length > 0) shareHostPackages(join(this.dir, 'node_modules'));
        // Installed packages that cannot be prepared are still installed: a plugin requiring one is `not-loaded`
        const unprepared: QdPluginGraphNode[] = [];
        for (const record of records) {
            try {
                candidates.push(this.prepare(host, record, candidates));
            } catch (err) {
                this.fail(record.name, record.package, record.version, 'marketplace', QD_PLUGIN_LOAD_ORDER.DEFAULT, err);
                if (!(err instanceof SkippedError)) unprepared.push({ id: record.name, version: record.version, source: 'marketplace' });
            }
        }
        // What every plugin declares is known from here on, whether it loads, waits for a dependency or fails: a registration it makes later is checked against it
        for (const c of candidates) this.declaredCapabilities.set(c.name, c.capabilities);
        // The host's own packages (mountPlugin, addModule) count as loaded plugins
        const entryPackages = new Set([...candidates.map((c) => c.package), ...records.map((r) => r.package)]);
        this.hostPackages = host.builder.installedPlugins
            .filter((p) => p.source !== 'marketplace' && !entryPackages.has(p.id))
            .map((p) => ({ id: pluginIdOfPackage(p.id), ...(p.version ? { version: p.version } : {}) }));
        // The load order: by `order` (code first on a tie), dependencies first; without declarations, by `order` alone
        const resolution = resolvePluginDependencies(
            [
                ...candidates.map((c): QdPluginGraphNode => ({
                    id: c.name,
                    ...(c.versionUnknown ? {} : { version: c.version }),
                    order: c.order,
                    source: c.source,
                    ...c.dependencies,
                })),
                ...unprepared,
            ],
            this.hostPackages,
        );
        candidates.forEach((c, i) => {
            if (resolution.plugins[i].blocked) this.needsDependencies(host, c, resolution.plugins[i], resolution.plugins[i].dependencies);
        });
        const sorted = resolution.indexes.filter((i) => i < candidates.length);
        const effective = (i: number) => resolution.plugins[i].effectiveOrder;
        this.configStorePending = sorted.some((i) => effective(i) === QD_PLUGIN_LOAD_ORDER.CONFIG_STORE);
        const hostIds = new Set(this.hostPackages.map((h) => h.id));
        for (const i of sorted) {
            const candidate = candidates[i];
            const resolved = resolution.plugins[i];
            if (effective(i) > QD_PLUGIN_LOAD_ORDER.AUTH) this.releaseAuth();
            if (effective(i) > QD_PLUGIN_LOAD_ORDER.CONFIG_STORE) await this.settleConfigStore(host);
            // Every hard dependency must be loaded by now
            const atLoad = pluginDependenciesAtLoad(resolved.dependencies, (id) => this._states.some((s) => s.name === id && s.status === 'loaded'), (id) => hostIds.has(id));
            if (atLoad.some((d) => d.status === 'not-loaded')) {
                this.needsDependencies(host, candidate, resolved, atLoad);
                continue;
            }
            try {
                await this.loadOne(host, candidate, resolved);
            } catch (err) {
                this.fail(candidate.name, candidate.package, candidate.version, candidate.source, candidate.order, err);
            }
        }
        this.releaseAuth();
        await this.settleConfigStore(host);
        await this.settleConnections(host);
        try {
            await host.afterLoad();
        } catch (err) {
            this.logger.error(`wiring the server plugins failed: ${(err as Error).message}`);
        }
        await this.saveStates(records);
    }

    /**
     * After the upgrade of every plugin of this start: the connections the upgrade made give their kinds a default (none of them was promoted before, so
     * no plugin that still waited for its upgrade could resolve to one). Not when an upgrade failed: that plugin has no explicit value yet.
     */
    private async settleConnections(host: QdServerPluginsHost): Promise<void> {
        const connections = host.builder.connections as (typeof host.builder.connections & { settleUpgrade?: () => Promise<void> }) | undefined;
        if (!connections?.settleUpgrade) return;
        if (this.upgradeFailed) {
            this.logger.warn('connections: an upgrade of plugin settings failed: no default connection is chosen until the next start succeeds');
            return;
        }
        try {
            await connections.settleUpgrade();
        } catch (err) {
            this.logger.error(`connections: choosing the default connections failed: ${(err as Error).message}`);
        }
    }

    /**
     * After the `CONFIG_STORE` plugins: when none set the default store, the parked settings move to the plugins'
     * settings file (the default store, if one was set, already took them).
     */
    private async settleConfigStore(host: QdServerPluginsHost): Promise<void> {
        if (this.configStorePending) {
            this.configStorePending = false;
            const registry = host.builder.configRegistry;
            if (!registry.hasDefaultStore) {
                const file = this.settingsFile();
                for (const id of this.parked) if (!registry.providerStores.has(id)) registry.moveProvider(id, file);
            }
            this.parked = [];
        }
        // The core services that sit on the settled default store (the secrets vault): once, before the first plugin after load order 20
        if (this.coreStoresPending) {
            this.coreStoresPending = false;
            try {
                await host.coreStoresSettled?.();
            } catch (err) {
                this.logger.error(`starting the core services failed: ${(err as Error).message}`);
            }
        }
    }

    private settingsFileStore?: JsonFileConfigStore;
    private settingsFile(): JsonFileConfigStore {
        return (this.settingsFileStore ??= new JsonFileConfigStore(join(this.dataDir, QD_PLUGIN_SETTINGS_FILE)));
    }

    /**
     * A plugin whose hard dependencies are not all `ok` (statically, or not loaded at its turn): it registers nothing,
     * is listed `needs-dependencies` with them, and runs once they are there and the server restarts.
     */
    private needsDependencies(host: QdServerPluginsHost, candidate: Candidate, resolved: QdPluginResolved, dependencies: QdPluginDependencyState[]): void {
        const fields = this.dependencyFields(candidate, resolved, dependencies);
        this._states.push({
            name: candidate.name,
            package: candidate.package,
            version: candidate.version,
            status: 'needs-dependencies',
            source: candidate.source,
            order: candidate.order,
            ...fields,
        });
        host.builder.addInstalledPlugin({
            id: candidate.package,
            name: candidate.title ?? installedPluginName(candidate.package),
            version: candidate.version,
            ...(candidate.description ? { description: candidate.description } : {}),
            ...(candidate.icon ? { icon: candidate.icon } : {}),
            source: candidate.source,
            status: 'needs-dependencies',
            pluginId: candidate.name,
            ...fields,
        });
        this.logger.warn(`${candidate.name} needs dependencies: ${pluginDependencyProblems(dependencies)}`);
    }

    /** The dependency fields of a state and its listing (absent when the plugin declares none and nothing needs it). */
    private dependencyFields(candidate: Candidate, resolved: QdPluginResolved | undefined, dependencies: QdPluginDependencyState[]) {
        return {
            ...pluginDependencyFields(candidate.dependencies),
            ...pluginCapabilityFields(candidate.capabilities),
            ...(dependencies.length ? { dependencies: dependencies.map((d) => ({ ...d, ...(d.providedBy ? { providedBy: [...d.providedBy] } : {}) })) } : {}),
            ...(resolved?.dependents.length ? { dependents: [...resolved.dependents] } : {}),
        };
    }

    /** `context.plugin(id)`: a plugin of this start (attempted already) or a host package. */
    private pluginInfo(id: string): QdPluginInfo | undefined {
        const state = [...this._states].reverse().find((s) => s.name === id);
        if (state) return { id, version: state.version, status: state.status };
        const pkg = this.hostPackages.find((h) => h.id === id);
        return pkg ? { id, ...(pkg.version ? { version: pkg.version } : {}), status: 'loaded' } : undefined;
    }

    private fail(name: string, pkg: string, version: string, source: 'code' | 'marketplace', order: number, err: unknown): void {
        const message = String((err as Error)?.message ?? err).split('\n')[0].slice(0, 500);
        const skipped = err instanceof SkippedError;
        this._states.push({ name, package: pkg, version, status: skipped ? 'skipped' : 'failed', error: message, source, order });
        if (skipped) this.logger.warn(`${name} (${pkg}@${version}) not loaded: ${message}`);
        else this.logger.error(`${name} (${pkg}@${version}) not loaded: ${message}`);
    }

    /** The status of the installed plugins in installed.json (error, needs-configuration and its settings), for the Console. */
    private async saveStates(records: QdServerPluginRecord[]): Promise<void> {
        const apply = (r: QdServerPluginRecord): boolean => {
            const s = this._states.find((x) => x.source === 'marketplace' && x.name === r.name && x.version === r.version);
            if (!s) return false;
            const before = JSON.stringify([r.error, r.status, r.missing, r.unmetDependencies, r.settings]);
            if (s.error) r.error = s.error;
            else delete r.error;
            delete r.missing;
            delete r.unmetDependencies;
            if (s.status === 'needs-configuration') {
                r.status = 'needs-configuration';
                r.missing = [...(s.missing ?? [])];
            } else if (s.status === 'needs-dependencies') {
                r.status = 'needs-dependencies';
                r.unmetDependencies = blockingPluginDependencies(s.dependencies ?? []);
            } else {
                delete r.status;
            }
            if (s.settings) r.settings = s.settings;
            return before !== JSON.stringify([r.error, r.status, r.missing, r.unmetDependencies, r.settings]);
        };
        if (!records.map(apply).some(Boolean)) return;
        try {
            const current = this.records();
            current.forEach(apply);
            await this.save(current);
        } catch (err) {
            this.logger.warn(`could not write the plugins' status to ${QD_SERVER_PLUGINS_FILE}: ${(err as Error).message}`);
        }
    }

    /** An installed package checked and its entry required. */
    private prepare(host: QdServerPluginsHost, record: QdServerPluginRecord, code: Candidate[]): Candidate {
        if (code.some((c) => c.package === record.package) || host.builder.installedPlugins.some((p) => p.id === record.package && p.source !== 'marketplace')) {
            throw new SkippedError('already installed by the host');
        }
        const modules = resolve(this.dir, 'node_modules');
        const packageDir = resolve(modules, record.package);
        if (!packageDir.startsWith(modules + sep)) throw new Error('invalid package name');
        const packageJson = join(packageDir, 'package.json');
        if (!existsSync(packageJson)) throw new Error(`not installed in ${modules}`);
        // A symbolic link out of the directory is refused
        const real = realpathSync(packageDir);
        if (!real.startsWith(realpathSync(modules) + sep)) throw new Error('the package is outside the plugins directory');
        const pkg = JSON.parse(readFileSync(packageJson, 'utf8')) as { name?: string; version?: string; description?: string };
        if (pkg.name !== record.package) throw new Error(`the installed package is ${pkg.name}, not ${record.package}`);
        if (pkg.version !== record.version) throw new Error(`the installed version is ${pkg.version}, not ${record.version}`);
        const manifest = serverPluginManifestOf(pkg);
        if (!manifest) throw new Error('not a server plugin (no qodalis.kind "server")');
        if (manifest.autoInstall === false) throw new Error(`needs setup in code${manifest.autoInstallReason ? `: ${manifest.autoInstallReason}` : ''}`);
        const entryPath = serverPluginEntryPath(packageDir, manifest.entry);
        if (!existsSync(entryPath)) throw new Error(`entry not found: ${manifest.entry}`);
        const required = createRequire(packageJson)(entryPath) as Partial<QdPluginEntry> & { default?: Partial<QdPluginEntry> };
        const entry = typeof required?.createPlugin === 'function' ? required : required?.default;
        if (typeof entry?.createPlugin !== 'function') throw new Error('the entry exports no createPlugin(context)');
        const description = record.description ?? pkg.description;
        const info = (entry as Partial<QdPluginEntry>).plugin;
        return {
            name: record.name,
            package: record.package,
            version: record.version,
            source: 'marketplace',
            order: orderOf(entry.order, manifest.order),
            title: record.title ?? manifest.title ?? installedPluginName(record.package),
            ...(record.icon ? { icon: record.icon } : {}),
            ...(description ? { description } : {}),
            options: {},
            createPlugin: entry.createPlugin.bind(entry) as Candidate['createPlugin'],
            record,
            dependencies: normalizePluginDependencies(manifest, info && typeof info === 'object' ? info : undefined),
            capabilities: normalizePluginCapabilities(manifest, info && typeof info === 'object' ? info : undefined),
        };
    }

    private async loadOne(host: QdServerPluginsHost, candidate: Candidate, resolved?: QdPluginResolved): Promise<void> {
        this.declaredCapabilities.set(candidate.name, candidate.capabilities);
        const fields = this.dependencyFields(candidate, resolved, resolved?.dependencies ?? []);
        const state: QdServerPluginState = {
            name: candidate.name,
            package: candidate.package,
            version: candidate.version,
            status: 'loaded',
            source: candidate.source,
            order: candidate.order,
            ...fields,
        };
        // Listed first (the plugin's own listing of the package is then ignored)
        host.builder.addInstalledPlugin({
            id: candidate.package,
            name: candidate.title ?? installedPluginName(candidate.package),
            version: candidate.version,
            ...(candidate.description ? { description: candidate.description } : {}),
            ...(candidate.icon ? { icon: candidate.icon } : {}),
            source: candidate.source,
            pluginId: candidate.name,
            ...fields,
        });
        const dataDir = join(this.dataDir, 'plugin-data', candidate.name.replace(/[/@]/g, (c) => (c === '/' ? '+' : '')));
        mkdirSync(dataDir, { recursive: true });
        const logger = createLogger(`plugin:${candidate.name}`) as QdPluginLogger;
        let missing: string[] | undefined;
        // The setup wizard's kept answers of this plugin (installed ones only, never for a plugin that loads before the store and the vault settle)
        const early = this.isEarlyOrder(resolved?.effectiveOrder ?? candidate.order);
        const keptHost: SetupApplyHost | undefined =
            candidate.source === 'marketplace' && !early
                ? {
                      config: host.config,
                      ...(host.builder.secrets ? { secrets: host.builder.secrets as unknown as NonNullable<SetupApplyHost['secrets']> } : {}),
                      answers: this.setupAnswers,
                      logger: this.logger,
                  }
                : undefined;
        /** The settings providers this plugin registered: `connections.forSetting` reads their `connection` settings. */
        const ownProviders: QdStoredConfigProvider[] = [];
        const claim = (name: string, value: unknown, replaceable: boolean): void => this.claimService(host.builder.pluginServices, candidate.name, name, value, replaceable, logger);
        const boundServices = boundPluginServices(host.builder.pluginServices, candidate.name, (name, value) => claim(name, value, false));
        const context: QdPluginContext = {
            pluginId: candidate.name,
            packageName: candidate.package,
            version: candidate.version,
            // the same door as `services`: a plugin cannot reach the raw map or the loader's claim through the builder
            builder: boundPluginBuilder(host.builder, boundServices),
            config: host.config,
            logger,
            dataDir,
            serverDataDir: this.dataDir,
            eventBus: qdEventBusWithSource(host.eventBus, candidate.package),
            ...(host.eventSubscribers ? { eventSubscribers: host.eventSubscribers.forSource(candidate.package) } : {}),
            ...(host.eventRelay ? { eventRelay: candidate.package === '@qodalis/server-plugin-databases' && host.outboxRelay ? host.outboxRelay : ({ publish: (type, data, audience, options) => host.eventRelay!.publish(type, data, audience, { ...options, source: candidate.package }) } as QdEventRelay) } : {}),
            // The outbox of a database, stamping this plugin's source on every row it enqueues (needs the databases plugin)
            outbox: (database: string) => {
                const databases = host.builder.pluginServices.get<{ outbox?(name: string): { forSource(source: string): QdPluginOutbox } }>('databases');
                if (!databases?.outbox) throw new Error('the databases plugin is not installed');
                return databases.outbox(database).forSource(candidate.package);
            },
            cache: host.cache.namespaceFor ? host.cache.namespaceFor(candidate.name, candidate.package) : host.cache.namespace(candidate.name),
            ...(host.builder.deploymentId ? { deploymentId: host.builder.deploymentId } : {}),
            ...(host.builder.cacheBackend ? { cacheBackend: host.builder.cacheBackend } : {}),
            pluginSettingsStore: this.settingsFile(),
            restart: host.restart,
            ...(host.builder.notifications ? { notifications: host.builder.notifications } : {}),
            ...(host.builder.secrets ? { secrets: host.builder.secrets.scoped(candidate.name) } : {}),
            ...(host.builder.connections ? { connections: pluginConnections(host.builder.connections, ownProviders) } : {}),
            source: candidate.source,
            options: Object.freeze({ ...candidate.options }),
            services: boundServices,
            provide: (name: string, value: unknown, options?: { replaceable?: boolean }) => claim(name, value, options?.replaceable === true),
            plugin: (id: string) => this.pluginInfo(id),
            settings: async (options: QdPluginSettingsOptions) => {
                const id = options.id ?? candidate.name;
                const sections = options.sections ?? [{ id: 'settings', title: 'Settings', settings: options.settings ?? [] }];
                // While the server keeps its settings in memory, a plugin's are kept in a file of the data directory
                // (they must survive the restart they wait for); a store the host set wins. Before a CONFIG_STORE
                // plugin they wait on the default store, which it may replace (else they move to the file after it)
                const registry = host.builder.configRegistry;
                const fallback = !options.store && !registry.hasDefaultStore && !registry.providerStores.has(id);
                const parked = fallback && this.configStorePending;
                const store = options.store ?? (fallback && !parked ? this.settingsFile() : undefined);
                if (parked) this.parked.push(id);
                const provider = new QdStoredConfigProvider({
                    id,
                    title: options.title ?? candidate.title ?? installedPluginName(candidate.package),
                    ...(options.description ? { description: options.description } : {}),
                    ...(store ? { store } : {}),
                    sections: withCodeDefaults(sections, candidate.options),
                });
                host.builder.addConfigProvider(provider);
                ownProviders.push(provider);
                state.settings = id;
                await provider.ready();
                // The kept setup answers go in before anything reads a value (the plugin's own `context.settings` result)
                if (keptHost) {
                    try {
                        await applyKeptAnswers(keptHost, candidate.name, id, sections);
                    } catch (err) {
                        this.logger.warn(`${candidate.name}: applying the setup answers failed: ${(err as Error).message}`);
                    }
                }
                // The per-plugin upgrade of old connection settings: only for a version that declares it, once the connections service exists
                const connections = host.builder.connections;
                if (connections && (options.legacySource || legacyConnectionSettings(sections).length > 0)) {
                    // Decided once for the whole server: before the feature (every plugin of this start keeps what it used) or fresh / a plugin installed later
                    const existed = (connections as { decideEra?: (serverExisted: boolean) => boolean }).decideEra?.(this.serverExisted) ?? true;
                    const upgraded = await upgradePluginSettings({
                        existed,
                        pluginId: candidate.name,
                        provider,
                        sections,
                        ...(options.legacySource ? { legacySource: options.legacySource } : {}),
                        codeOptions: candidate.options,
                        connections,
                        // The data explorer's stored sources, once that plugin shares them (a later start converts a provider's source)
                        ...(() => {
                            const sources = host.builder.pluginServices.get<QdLegacySources>('data-explorer.sources');
                            return sources ? { sources } : {};
                        })(),
                        ...(host.builder.secrets ? { secrets: host.builder.secrets as unknown as QdUpgradeSecrets } : {}),
                        dataDir,
                        logger,
                    });
                    if (!upgraded) this.upgradeFailed = true;
                }
                return provider;
            },
            audit: async (entry) => {
                try {
                    await host.audit?.(entry as AuditEntry);
                } catch (err) {
                    logger.warn(`audit failed: ${(err as Error)?.message ?? err}`);
                }
            },
            needsConfiguration: (reason: string | string[]) => {
                missing = (Array.isArray(reason) ? reason : [reason]).map(String).filter(Boolean);
                if (missing.length === 0) missing = ['settings'];
                return undefined;
            },
        };
        // What the plugin adds to the data explorer from its own settings is listed with origin `plugin` (read-only in the Console)
        const sourcesBefore = new Set(host.builder.dataExplorerBuilder?.registry.names());
        try {
            const result = (await candidate.createPlugin(context)) as unknown;
            const sources = host.builder.dataExplorerBuilder?.registry;
            for (const name of sources?.names() ?? []) if (!sourcesBefore.has(name) && sources!.get(name)?.options.origin !== 'code') sources!.setOrigin(name, 'plugin');
            this.completeInfo(host, candidate, state, result);
            // Whatever no `settings` call claimed is dropped now; an early plugin takes none before its first load
            if (candidate.source === 'marketplace') {
                const dropper: SetupApplyHost = keptHost ?? { config: host.config, ...(host.builder.secrets ? { secrets: host.builder.secrets as unknown as NonNullable<SetupApplyHost['secrets']> } : {}), answers: this.setupAnswers, logger: this.logger };
                await finishKeptAnswers(dropper, candidate.name, early ? 'the plugin loads before the settings store and the vault settle' : undefined);
            }
            // A plugin waiting for its settings registers nothing, whatever it returned
            if (!missing) this.register(host, result, candidate.name);
        } catch (err) {
            host.builder.removeInstalledPlugin(candidate.package);
            throw err;
        }
        if (missing) {
            state.status = 'needs-configuration';
            state.missing = missing;
            host.builder.updateInstalledPlugin(candidate.package, { status: 'needs-configuration', missing: [...missing] });
            this.logger.warn(`${candidate.name} needs configuration: ${missing.join(', ')}${state.settings ? ` (config set ${state.settings}.<section>.<key> <value>, then restart)` : ''}`);
        } else {
            this.logger.info(`loaded ${candidate.name} (${candidate.package}@${candidate.version}, ${candidate.source})`);
        }
        if (state.settings) host.builder.updateInstalledPlugin(candidate.package, { settings: state.settings });
        this._states.push(state);
    }

    /** A code plugin's version and description its entry and package.json left out, from what it returned. */
    private completeInfo(host: QdServerPluginsHost, candidate: Candidate, state: QdServerPluginState, result: unknown): void {
        if (candidate.source !== 'code' || (!candidate.versionUnknown && candidate.description)) return;
        const listed = installedPluginOf(result);
        const own = listed && listed.id === candidate.package ? listed : undefined;
        const module = isModule(result) ? result : undefined;
        const changes: Partial<QdInstalledPlugin> = {};
        if (candidate.versionUnknown) {
            const version = text(own?.version) ?? text(module?.version);
            if (version) {
                candidate.version = version;
                state.version = version;
                changes.version = version;
            }
        }
        if (!candidate.description) {
            const description = text(own?.description) ?? text(module?.description);
            if (description) {
                candidate.description = description;
                changes.description = description;
            }
        }
        if (Object.keys(changes).length > 0) host.builder.updateInstalledPlugin(candidate.package, changes);
    }

    private register(host: QdServerPluginsHost, result: unknown, owner?: string): void {
        if (result === undefined || result === null) return;
        if (isMountable(result)) host.mount(result, owner);
        else if (isModule(result)) host.builder.addModule(result);
        else throw new Error('createPlugin returned neither a plugin result (prefix, router) nor a module (name, processors)');
    }
}

/** A plugin left out on purpose (the host installed the same package). */
class SkippedError extends Error {}

/** What a plugin gets of the connections: reads, and its own `connection` settings resolved. */
function pluginConnections(
    connections: IQdConnections & { resolveDeclared(declaration: QdConfigConnectionDeclaration, value: string): QdResolvedConnection | undefined },
    providers: QdStoredConfigProvider[],
): QdPluginConnections {
    return {
        resolve: (name, options) => connections.resolve(name, options),
        get: (name) => connections.get(name),
        defaultOf: (kind) => connections.defaultOf(kind),
        list: (filter) => connections.list(filter),
        registerExternal: (record) => connections.registerExternal(record),
        onChange: (listener) => connections.onChange(listener),
        forSetting(key, section) {
            for (const provider of providers) {
                const setting = provider.connectionSettings().find((s) => s.key === key && (section === undefined || s.section === section));
                if (setting) return connections.resolveDeclared(setting.connection, setting.value);
            }
            return undefined;
        },
    };
}
