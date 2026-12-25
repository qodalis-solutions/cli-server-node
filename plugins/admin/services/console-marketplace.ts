import { createHash, randomBytes } from 'crypto';
import { StoreListCache } from './store-list-cache';
import { existsSync, readFileSync, renameSync } from 'fs';
import { mkdir, rename, rm, writeFile } from 'fs/promises';
import type { IncomingMessage, ServerResponse } from 'http';
import { join, resolve, sep } from 'path';
import {
    CONSOLE_INSTALL_PERMISSION,
    DASHBOARD_INSTALL_PERMISSION,
    consoleModulePage,
    officialConsoleModuleId,
    validateCliConfigValue,
    validateConsoleExtension,
    type CliConfigErrors,
    type CliConfigValue,
    type CliConsoleExtension,
} from '@qodalis/cli-server-abstractions';
import {
    CONSOLE_PLUGINS_CONFIG_PROVIDER_ID,
    ConsolePluginsConfigProvider,
    parseConsolePluginConfig,
    validateConsolePluginConfigValues,
    type ConsolePluginConfig,
    type ConsolePluginConfigEntry,
} from './console-plugin-config';
import { DATA_DIR_HINT, pluginsFolderError } from './plugins-folder';

/** Who may install Console plugins: listed versions of verified publishers, any listed version, or nobody (browse only). */
export type ConsoleInstallPolicy = 'verified' | 'listed' | 'off';

/** The Console extension API this server's Console implements; versions needing a newer one are refused. */
export const CONSOLE_API_VERSION = 1;
export const DEFAULT_MARKETPLACE_URL = 'https://plugins.qodalis.com';

/**
 * Sent on every request that looks up one plugin: the marketplace answers 404 for a plugin of another kind. The wire
 * value of the kind stays `dashboard` (every marketplace knows it; newer ones also accept `console`).
 */
const KIND_QUERY = 'kind=dashboard';
/** The kinds of a Console plugin in marketplace records: `dashboard` (the wire value), `console` (accepted). */
const CONSOLE_KINDS: readonly unknown[] = ['dashboard', 'console'];
/** True for a marketplace record's kind that is a Console plugin. */
export function isConsolePluginKind(kind: unknown): boolean {
    return CONSOLE_KINDS.includes(kind);
}
/** The folder installed Console plugins are kept in, below the data directory. */
export const CONSOLE_PLUGINS_FOLDER = 'console-plugins';
/** The folder's old name, moved to {@link CONSOLE_PLUGINS_FOLDER} on the first start. */
export const LEGACY_CONSOLE_PLUGINS_FOLDER = 'dashboard-plugins';
/** Where installed Console plugins are kept, relative to the working directory. */
export const DEFAULT_CONSOLE_PLUGINS_DIR = join('qcli-data', CONSOLE_PLUGINS_FOLDER);
/** CDNs the bundles are downloaded from, in order (jsDelivr, then unpkg). */
export const DEFAULT_CONSOLE_PLUGIN_CDNS: readonly string[] = ['https://cdn.jsdelivr.net/npm', 'https://unpkg.com'];
/** The most bytes one file of a Console plugin may have. */
export const CONSOLE_PLUGIN_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** The public API of the marketplace, below its URL. */
export const MARKETPLACE_API_PATH = '/api/v1/qcli/marketplace';
/**
 * The event published when a marketplace plugin is installed, updated or removed (audience `admin:access`), together
 * with {@link LEGACY_CONSOLE_EXTENSIONS_CHANGED_EVENT} (same payload) for Consoles that listen to the old name.
 */
export const CONSOLE_EXTENSIONS_CHANGED_EVENT = 'console:extensions-changed';
/** The event's old name, still published next to {@link CONSOLE_EXTENSIONS_CHANGED_EVENT}. */
export const LEGACY_CONSOLE_EXTENSIONS_CHANGED_EVENT = 'dashboard:extensions-changed';
/** `console:install`; `DASHBOARD_INSTALL_PERMISSION` (deprecated) is its old name, `dashboard:install`, equivalent to it. */
export { CONSOLE_INSTALL_PERMISSION, DASHBOARD_INSTALL_PERMISSION };

/**
 * The folder Console plugins are kept in below `dataDir`: `<dataDir>/console-plugins`. When it does not exist and the
 * old `<dataDir>/dashboard-plugins` does, the old folder is renamed to the new name (one log line); when both exist the
 * new one is used. When the rename fails the old folder is used (one warning), so installed plugins stay loaded.
 */
export function resolveConsolePluginsDir(dataDir: string, log: Pick<Console, 'log' | 'warn'> = console): string {
    const dir = join(dataDir, CONSOLE_PLUGINS_FOLDER);
    const legacy = join(dataDir, LEGACY_CONSOLE_PLUGINS_FOLDER);
    if (existsSync(dir) || !existsSync(legacy)) return dir;
    try {
        renameSync(legacy, dir);
        log.log(`[qcli-admin] moved the Console plugins folder ${legacy} to ${dir}`);
        return dir;
    } catch (err) {
        log.warn(`[qcli-admin] could not move the Console plugins folder ${legacy} to ${dir}, using it where it is: ${(err as Error)?.message ?? err}`);
        return legacy;
    }
}

/** The part of `fetch`'s response the marketplace client reads. */
export interface MarketplaceFetchResponse {
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    json(): Promise<unknown>;
    arrayBuffer(): Promise<ArrayBuffer>;
}

/** `fetch` as the marketplace client calls it (the global one by default; tests pass a fake). */
export type MarketplaceFetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<MarketplaceFetchResponse>;

/** The admin plugin's marketplace options (`CliAdminBuilder.setMarketplace`). */
export interface ConsoleMarketplaceOptions {
    /** The marketplace (default `https://plugins.qodalis.com`). */
    url?: string;
    /** `verified` (default): listed versions of verified publishers only; `listed`: any listed version; `off`: browse only. */
    install?: ConsoleInstallPolicy;
    /**
     * Where installed plugins are kept, used as given. The admin plugin defaults it to `<dataDir>/console-plugins` (the
     * server's `dataDir`, else `QCLI_DATA_DIR`, else `./qcli-data`; an old `dashboard-plugins` folder there is moved to
     * it, see {@link resolveConsolePluginsDir}); a `ConsoleMarketplace` built directly uses `./qcli-data/console-plugins`
     * (moved the same way).
     */
    dir?: string;
    /** The HTTP client for the marketplace and the CDNs (default: the global `fetch`). */
    fetch?: MarketplaceFetch;
    /** The CDNs bundles are downloaded from, in order (default jsDelivr, then unpkg). */
    cdns?: string[];
    /** Timeout of each request in milliseconds (default 15000). */
    timeoutMs?: number;
    /** Server plugins: the npm registry their tarballs and integrity come from (default `https://registry.npmjs.org`). */
    npmRegistry?: string;
    /**
     * Server plugins: the dependencies a plugin may bring when the marketplace pins none for its version: package names,
     * `@scope/*` or `prefix*` (default none: such a plugin installs only when the server already has every dependency).
     */
    trustedDependencies?: string[];
    /** Server plugins: the version of a package the server resolves (default: read from the host's node_modules; tests pass one). */
    hostPackageVersion?: (name: string) => string | undefined;
}

/** A refused or failed marketplace operation: the HTTP status and the `{ error }` text (`errors`: per-key messages of settings). */
export class ConsoleMarketplaceError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly errors?: CliConfigErrors,
        /** More fields of the error's body (`code`, `plan`, `dependents`, `installed`). */
        readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'ConsoleMarketplaceError';
    }
}

/** Who installs or removes a plugin (recorded as `installedBy` and in the audit log). */
export interface ConsoleMarketplaceActor {
    userId?: string;
    userName: string;
}

/** One file of an installed plugin as `installed.json` keeps it. */
export interface InstalledConsolePluginFile {
    /** The stored file: `extension.js` or `extension.css`. */
    file: 'extension.js' | 'extension.css';
    /** The file in the npm package (`dist/extension.js`). */
    path: string;
    /** `sha384-…`, as the marketplace published it and the stored bytes match. */
    integrity: string;
    size: number;
}

/** An installed plugin as `installed.json` keeps it. */
export interface InstalledConsolePluginRecord {
    name: string;
    version: string;
    /** The Console extension's id (its page: `/x/<id>`, its files: `/qcli/modules/<id>/`). */
    id: string;
    title: string;
    icon?: string;
    files: InstalledConsolePluginFile[];
    /** ISO 8601 UTC. */
    installedAt: string;
    installedBy: string;
    /** The installed version's settings (`config.entries` of its marketplace record), so they are restored offline; absent when it has none. */
    config?: ConsolePluginConfig;
}

/** An installed plugin as `GET /installed` lists it. */
export interface InstalledConsolePlugin {
    name: string;
    version: string;
    title: string;
    icon: string | null;
    id: string;
    installedAt: string;
    installedBy: string;
    /** The plugin has settings: the section `console-plugins.<id>` of the config providers. */
    hasConfig: boolean;
    /** Whether the marketplace has a newer installable version; absent when the marketplace was not asked or unreachable. */
    updateAvailable?: boolean;
}

/** Where the plugins' pages are registered (the server's builder). */
export interface ConsoleExtensionHost {
    list(): ReadonlyArray<{ id: string; version?: string; package?: string }>;
    add(extension: CliConsoleExtension): void;
    remove(id: string): boolean;
}

/** An audit entry (the shape of `AuditEntry` of `@qodalis/cli-server-abstractions`). */
export interface ConsoleMarketplaceAuditEntry {
    timestamp: number;
    event: string;
    username: string;
    userId?: string;
    actor?: string;
    actorId?: string;
    target?: string;
    details?: string;
    properties?: Record<string, unknown>;
}

export interface ConsoleMarketplaceDeps {
    extensions: ConsoleExtensionHost;
    /** The server plugin packages installed (`GET /plugins/installed`), for `requires.installed`. */
    serverPlugins: () => ReadonlyArray<{ id: string }>;
    /** The audit sink, read on every change. */
    audit?: () => ((entry: ConsoleMarketplaceAuditEntry) => Promise<void>) | undefined;
    /** Publishes an event to holders of `admin:access`. */
    publish?: (type: string, data: Record<string, unknown>) => void;
    /** Publishes `config:changed` (audience `config:read`) when an install, update or removal changes stored settings. */
    publishConfigChanged?: (data: Record<string, unknown>) => void;
    /** What to do when the plugins folder cannot be written (default: set `dataDir` or `QCLI_DATA_DIR`). */
    folderHint?: string;
}

/** What `POST /installed` answers: the installed plugin, and why its settings were ignored (a bad marketplace record). */
export type InstalledConsolePluginResult = InstalledConsolePlugin & { warnings?: string[] };

/** What `PUT /installed/{name}` does. */
export interface ConsolePluginUpdateResult {
    plugin: InstalledConsolePlugin;
    changed: boolean;
    previousVersion: string;
    /** Stored settings the new version no longer has, or whose value it no longer accepts: deleted. */
    configDropped: string[];
    warnings?: string[];
}

/** An installed plugin with its settings and their values (`admin console info`). */
export interface ConsolePluginInfo {
    plugin: InstalledConsolePlugin;
    files: InstalledConsolePluginFile[];
    /** The section's version; null without settings. */
    configVersion: string | null;
    settings: Array<ConsolePluginConfigEntry & { value: CliConfigValue; isDefault: boolean }>;
}

/** What the marketplace lists (its fields are passed through, the annotations added). */
export interface MarketplaceConsoleItem {
    name: string;
    shortName?: string;
    title?: string;
    icon?: string;
    kind?: string;
    publisher?: { name?: string; verified?: boolean };
    latest?: string | null;
    version?: string | null;
    /** The Console API the latest version needs (newer marketplaces); read before `dashboardApi`. */
    consoleApi?: number;
    /** Its old name, sent by every marketplace. */
    dashboardApi?: number;
    /** Old names of the package that find this entry (an official module published under its old name). */
    aliases?: unknown;
    serverPackages?: unknown;
    versions?: MarketplaceConsoleVersion[];
    extension?: { id?: unknown };
    /** The latest version's settings. */
    config?: unknown;
    [key: string]: unknown;
}

export interface MarketplaceConsoleFile {
    path: string;
    integrity: string;
    size?: number;
}

export interface MarketplaceConsoleVersion {
    version: string;
    status?: string;
    kind?: string;
    files?: MarketplaceConsoleFile[];
    /** The Console API the version needs (newer marketplaces); read before `dashboardApi`. */
    consoleApi?: number;
    dashboardApi?: number;
    serverPackages?: unknown;
    extension?: { id?: unknown };
    /** The version's settings, `{ entries: [...] }` (`null` or absent: none). */
    config?: unknown;
    [key: string]: unknown;
}

/** The annotations the server adds to a marketplace item. */
export interface ConsolePluginAnnotations {
    /**
     * `source: 'marketplace'`: installed from the marketplace (update and remove it here); `'code'`: the host adds the
     * page in its code (its version when the build says, else null): never installed, updated or removed here.
     */
    installed: { version: string | null; source: 'code' | 'marketplace' } | null;
    /** The marketplace has a newer version than the installed one (for `source: 'code'`, to update in code). */
    updateAvailable: boolean;
    allowed: boolean;
    blockedReason?: string;
    requires: { serverPackage: string; installed: boolean } | null;
}

const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const EXTENSION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FILE_PATH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const INTEGRITY = /^sha384-[A-Za-z0-9+/]+={0,2}$/;
const INSTALLED_FILE = 'installed.json';

/** True for a valid npm package name (lower case, optionally scoped, at most 214 characters). */
export function isValidConsolePluginName(name: unknown): name is string {
    return typeof name === 'string' && name.length <= 214 && NPM_NAME.test(name);
}

/** True for a semver version (`1.2.3`, `1.2.3-beta.1`). */
export function isValidConsolePluginVersion(version: unknown): version is string {
    return typeof version === 'string' && version.length <= 64 && SEMVER.test(version);
}

/**
 * The directory a package is kept in: the name with the scope's `/` as `+` (`@acme/tickets` -> `@acme+tickets`),
 * which no npm name contains, so names never clash or leave the storage directory. Throws for an invalid name.
 */
export function consolePluginDirName(name: string): string {
    if (!isValidConsolePluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid package name');
    return name.replace('/', '+');
}

/**
 * The Console extension id of a package: an official module (`@qodalis/console-module-<id>`, or its old name
 * `@qodalis/cli-dashboard-module-<id>`) -> `<id>`, else the extension's own id (the marketplace record's
 * `extension.id`), else the package's own name (scope dropped, `console-module-`/`console-plugin-` and
 * `cli-dashboard-` with `module-`/`plugin-` prefixes dropped, other characters as `-`, at most 40). Undefined when
 * nothing fits.
 */
export function consolePluginId(name: string, extensionId?: unknown): string | undefined {
    const official = officialConsoleModuleId(name);
    if (official) return official;
    if (typeof extensionId === 'string' && EXTENSION_ID.test(extensionId)) return extensionId;
    const base = (name.split('/').pop() ?? '')
        .replace(/^console-(?:module|plugin)-/, '')
        .replace(/^cli-dashboard-(?:module-|plugin-)?/, '')
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+/, '')
        .slice(0, 40)
        .replace(/-+$/, '');
    return EXTENSION_ID.test(base) ? base : undefined;
}

/** Compares two semver versions (prereleases before their release); a non-semver text compares as text. */
export function compareConsolePluginVersions(a: string, b: string): number {
    const pa = SEMVER.exec(a);
    const pb = SEMVER.exec(b);
    if (!pa || !pb) return a < b ? -1 : a > b ? 1 : 0;
    for (let i = 1; i <= 3; i++) {
        const d = Number(pa[i]) - Number(pb[i]);
        if (d !== 0) return Math.sign(d);
    }
    if (!pa[4] && !pb[4]) return 0;
    if (!pa[4]) return 1;
    if (!pb[4]) return -1;
    const xa = pa[4].split('.');
    const xb = pb[4].split('.');
    for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
        if (xa[i] === undefined) return -1;
        if (xb[i] === undefined) return 1;
        const na = /^\d+$/.test(xa[i]);
        const nb = /^\d+$/.test(xb[i]);
        if (na && nb) {
            const d = Number(xa[i]) - Number(xb[i]);
            if (d !== 0) return Math.sign(d);
        } else if (na !== nb) {
            return na ? -1 : 1;
        } else if (xa[i] !== xb[i]) {
            return xa[i] < xb[i] ? -1 : 1;
        }
    }
    return 0;
}

/** `sha384-<base64>` of the bytes (Subresource Integrity). */
export function sha384Integrity(bytes: Uint8Array): string {
    return `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
}

/**
 * The Node server package a plugin needs: `serverPackages.node` (`{ node, dotnet, python }`), or the `npm` entry of
 * the marketplace's list form (`[{ ecosystem: 'npm', name }]`).
 */
export function nodeServerPackage(serverPackages: unknown): string | undefined {
    if (Array.isArray(serverPackages)) {
        const npm = serverPackages.find((p) => p && typeof p === 'object' && (p as { ecosystem?: unknown }).ecosystem === 'npm');
        const name = (npm as { name?: unknown } | undefined)?.name;
        return typeof name === 'string' && name ? name : undefined;
    }
    if (serverPackages && typeof serverPackages === 'object') {
        const node = (serverPackages as { node?: unknown }).node;
        return typeof node === 'string' && node ? node : undefined;
    }
    return undefined;
}

/**
 * True when two package names are the same Console plugin: the same name, or an official module under its new and
 * its old name (`@qodalis/console-module-jobs`, `@qodalis/cli-dashboard-module-jobs`).
 */
export function sameConsolePlugin(a: string, b: string): boolean {
    if (a === b) return true;
    const id = officialConsoleModuleId(a);
    return id !== undefined && id === officialConsoleModuleId(b);
}

const positiveInt = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined);
/** The Console API a record needs: `consoleApi`, else its old name `dashboardApi`, else 1. */
const apiOf = (record: { consoleApi?: unknown; dashboardApi?: unknown } | undefined): number => positiveInt(record?.consoleApi) ?? positiveInt(record?.dashboardApi) ?? 1;

/** True when a version record is a Console bundle (its own `kind`, else the plugin's: `dashboard` or `console`). */
function isConsoleVersion(v: MarketplaceConsoleVersion, plugin: MarketplaceConsoleItem): boolean {
    return isConsolePluginKind(v.kind ?? plugin.kind);
}

/** The newest listed version this Console can run; undefined when there is none. */
function latestFitting(plugin: MarketplaceConsoleItem): MarketplaceConsoleVersion | undefined {
    return (plugin.versions ?? [])
        .filter((v) => v && isValidConsolePluginVersion(v.version) && v.status === 'listed' && isConsoleVersion(v, plugin) && apiOf(v) <= CONSOLE_API_VERSION)
        .sort((a, b) => compareConsolePluginVersions(b.version, a.version))[0];
}

/** The newest listed version, whatever API it needs. */
function latestListed(plugin: MarketplaceConsoleItem): MarketplaceConsoleVersion | undefined {
    return (plugin.versions ?? [])
        .filter((v) => v && isValidConsolePluginVersion(v.version) && v.status === 'listed' && isConsoleVersion(v, plugin))
        .sort((a, b) => compareConsolePluginVersions(b.version, a.version))[0];
}

/** The files to store: exactly one `.js` (as `extension.js`) and at most one `.css` (as `extension.css`). */
function plannedFiles(files: unknown): Array<Omit<InstalledConsolePluginFile, 'size'> & { size?: number }> {
    const invalid = () => new ConsoleMarketplaceError(502, 'invalid plugin store record: files');
    if (!Array.isArray(files) || files.length === 0 || files.length > 2) throw invalid();
    const out: Array<Omit<InstalledConsolePluginFile, 'size'> & { size?: number }> = [];
    for (const f of files as MarketplaceConsoleFile[]) {
        if (!f || typeof f.path !== 'string' || !FILE_PATH.test(f.path) || f.path.split('/').some((s) => s === '.' || s === '..')) throw invalid();
        if (typeof f.integrity !== 'string' || !INTEGRITY.test(f.integrity)) throw invalid();
        const file = f.path.endsWith('.js') ? 'extension.js' : f.path.endsWith('.css') ? 'extension.css' : undefined;
        if (!file || out.some((o) => o.file === file)) throw invalid();
        if (f.size !== undefined && (typeof f.size !== 'number' || f.size < 0)) throw invalid();
        if (typeof f.size === 'number' && f.size > CONSOLE_PLUGIN_MAX_FILE_BYTES) throw new ConsoleMarketplaceError(502, `file too large: ${f.path}`);
        out.push({ file, path: f.path, integrity: f.integrity, ...(typeof f.size === 'number' ? { size: f.size } : {}) });
    }
    if (!out.some((o) => o.file === 'extension.js')) throw invalid();
    return out;
}

/** A served plugin: its record and the handler of its files. */
interface ServedPlugin {
    record: InstalledConsolePluginRecord;
    handler: (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;
}

/**
 * Console plugins from the marketplace: browses its `kind=dashboard` catalog, installs, updates and removes plugins
 * (bundles from jsDelivr then unpkg, checked against the marketplace's sha384 before anything is stored), keeps them
 * in `<dir>/<name>/<version>/` with `<dir>/installed.json` (written atomically), registers each as a Console
 * extension and serves its files at `/qcli/modules/<id>/`.
 */
export class ConsoleMarketplace {
    readonly url: string;
    readonly install: ConsoleInstallPolicy;
    readonly dir: string;
    private readonly fetchFn: MarketplaceFetch;
    private readonly cdns: string[];
    private readonly timeoutMs: number;
    private readonly plugins = new Map<string, ServedPlugin>();
    private queue: Promise<unknown> = Promise.resolve();
    /** The `console-plugins` config provider (alias `dashboard-plugins`): a section per installed plugin with settings (registered by the admin plugin). */
    readonly config = new ConsolePluginsConfigProvider();

    constructor(
        options: ConsoleMarketplaceOptions,
        private readonly deps: ConsoleMarketplaceDeps,
    ) {
        const url = (options.url ?? DEFAULT_MARKETPLACE_URL).trim().replace(/\/+$/, '');
        if (!/^https?:\/\/[^/\s]+/i.test(url)) throw new Error(`invalid plugin store url: ${options.url}`);
        const install = options.install ?? 'verified';
        if (!['verified', 'listed', 'off'].includes(install)) throw new Error(`invalid plugin store install policy: ${install}`);
        this.url = url;
        this.install = install;
        this.dir = resolve(options.dir ?? resolveConsolePluginsDir(resolve('qcli-data')));
        const fetchFn = options.fetch ?? (globalThis as { fetch?: MarketplaceFetch }).fetch;
        if (!fetchFn) throw new Error('no fetch available: pass marketplace.fetch');
        this.fetchFn = fetchFn;
        this.cdns = (options.cdns ?? [...DEFAULT_CONSOLE_PLUGIN_CDNS]).map((c) => c.replace(/\/+$/, ''));
        this.timeoutMs = options.timeoutMs ?? 15_000;
    }

    /** `GET /`: the marketplace, the install policy and the Console API this server runs (`consoleApi`, and `dashboardApi` for older Consoles). */
    info(): { marketplaceUrl: string; install: ConsoleInstallPolicy; consoleApi: number; dashboardApi: number } {
        return { marketplaceUrl: this.url, install: this.install, consoleApi: CONSOLE_API_VERSION, dashboardApi: CONSOLE_API_VERSION };
    }

    /** True when `id` is the page of an installed marketplace plugin. */
    hasExtension(id: string): boolean {
        return this.plugins.has(id);
    }

    /** The npm package of the marketplace plugin whose page is `id`; undefined for any other page. */
    packageOf(id: string): string | undefined {
        return this.plugins.get(id)?.record.name;
    }

    // ---------------------------------------------------------------- browsing

    /**
     * `GET /plugins`: the marketplace's Console plugins, annotated. Throws 502 when it is unreachable. Asks with
     * `kind=dashboard&dashboardApi=<n>`, which every marketplace understands.
     */
    async search(params: { query?: string; page?: number; pageSize?: number } = {}): Promise<{ items: Array<MarketplaceConsoleItem & ConsolePluginAnnotations>; total: number; page: number; pageSize: number }> {
        const qs = new URLSearchParams({ kind: 'dashboard', dashboardApi: String(CONSOLE_API_VERSION) });
        if (params.query?.trim()) qs.set('query', params.query.trim().slice(0, 200));
        if (params.page !== undefined) qs.set('page', String(params.page));
        if (params.pageSize !== undefined) qs.set('pageSize', String(params.pageSize));
        const body = (await this.lists.read(`search:${qs}`, () => this.getJson(`/plugins?${qs}`))) as { items?: unknown; total?: unknown; page?: unknown; pageSize?: unknown } | undefined;
        if (!body || !Array.isArray(body.items)) throw new ConsoleMarketplaceError(502, 'plugin store unreachable');
        // Only Console plugins (kind `dashboard`, or `console`), whatever an older marketplace sends
        const all = body.items as MarketplaceConsoleItem[];
        const items = all.filter((i) => i && isValidConsolePluginName(i.name) && isConsolePluginKind(i.kind));
        // A marketplace that ignored the kind filter counted its other plugins too: its total only holds when it sent
        // nothing else
        const filtered = items.length === all.length;
        return {
            items: items.map((item) => ({ ...item, ...this.annotate(item) })),
            total: filtered && typeof body.total === 'number' ? body.total : items.length,
            page: typeof body.page === 'number' ? body.page : (params.page ?? 1),
            pageSize: typeof body.pageSize === 'number' ? body.pageSize : (params.pageSize ?? items.length),
        };
    }

    /** `GET /plugins/{name}`: one plugin with its versions, annotated. Throws 404 or 502. */
    async details(name: string): Promise<MarketplaceConsoleItem & ConsolePluginAnnotations> {
        const plugin = await this.lists.read(`details:${name}`, () => this.fetchPlugin(name));
        const versions = (plugin.versions ?? []).map((v) => {
            const reason = this.versionBlockedReason(plugin, v);
            return { ...v, allowed: !reason, ...(reason ? { blockedReason: reason } : {}) };
        });
        return { ...plugin, versions, ...this.annotate(plugin) };
    }

    /** The annotations of a list item or a plugin's details. */
    private annotate(item: MarketplaceConsoleItem): ConsolePluginAnnotations {
        const record = this.recordOf(item.name);
        const code = record ? undefined : this.addedInCode(item.name, item.extension?.id);
        const installed: ConsolePluginAnnotations['installed'] = record
            ? { version: record.version, source: 'marketplace' }
            : code
              ? { version: typeof code.version === 'string' ? code.version : null, source: 'code' }
              : null;
        let latest: string | null | undefined;
        let api: number;
        if (Array.isArray(item.versions)) {
            const fitting = latestFitting(item);
            latest = fitting?.version;
            api = fitting ? apiOf(fitting) : apiOf(latestListed(item));
        } else {
            latest = item.version ?? item.latest;
            api = apiOf(item);
        }
        // An official module installed under its old package name: the entry under the new name is its update
        const renamed = !!record && record.name !== item.name;
        const blockedReason = this.blockedReason(item, api);
        const serverPackage = nodeServerPackage(item.serverPackages);
        return {
            installed,
            updateAvailable:
                !!installed?.version &&
                typeof latest === 'string' &&
                isValidConsolePluginVersion(latest) &&
                isValidConsolePluginVersion(installed.version) &&
                (renamed ? compareConsolePluginVersions(latest, installed.version) >= 0 : compareConsolePluginVersions(latest, installed.version) > 0),
            allowed: !blockedReason,
            ...(blockedReason ? { blockedReason } : {}),
            requires: serverPackage ? { serverPackage, installed: this.deps.serverPlugins().some((p) => p.id === serverPackage) } : null,
        };
    }

    /** Why the trust policy or the API refuses a plugin: `install disabled`, `unverified publisher`, `needs Console API <n>`. */
    private blockedReason(item: MarketplaceConsoleItem, api: number): string | undefined {
        if (this.install === 'off') return 'install disabled';
        if (this.install === 'verified' && item.publisher?.verified !== true) return 'unverified publisher';
        if (api > CONSOLE_API_VERSION) return `needs Console API ${api}`;
        return undefined;
    }

    private versionBlockedReason(plugin: MarketplaceConsoleItem, v: MarketplaceConsoleVersion): string | undefined {
        const reason = this.blockedReason(plugin, apiOf(v));
        if (reason) return reason;
        if (!isConsoleVersion(v, plugin)) return 'not a Console plugin';
        if (v.status !== 'listed') return `version ${v.status ?? 'not listed'}`;
        return undefined;
    }

    /** The kept answers of the lists and details (see {@link StoreListCache}); `search` and `details` only, installs ask the store. */
    readonly lists = new StoreListCache('console');

    /** GETs a path of the marketplace's public API: its JSON, undefined for a 404, 502 `marketplace unreachable` otherwise. */
    private async getJson(path: string): Promise<unknown> {
        let res: MarketplaceFetchResponse;
        try {
            res = await this.fetchFn(`${this.url}${MARKETPLACE_API_PATH}${path}`, {
                headers: { Accept: 'application/json' },
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch {
            throw new ConsoleMarketplaceError(502, 'plugin store unreachable');
        }
        if (res.status === 404) return undefined;
        if (!res.ok) throw new ConsoleMarketplaceError(502, 'plugin store unreachable');
        try {
            return await res.json();
        } catch {
            throw new ConsoleMarketplaceError(502, 'plugin store unreachable');
        }
    }

    /**
     * A plugin's details with its versions. Throws 400 for an invalid name, 404 when the marketplace does not list it.
     * A lookup by an official module's old name may answer the entry under its new name (`aliases` lists the old one).
     */
    private async fetchPlugin(name: string): Promise<MarketplaceConsoleItem> {
        if (!isValidConsolePluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid package name');
        const plugin = (await this.getJson(`/plugins/${encodeURIComponent(name)}?${KIND_QUERY}`)) as MarketplaceConsoleItem | undefined;
        if (!plugin || typeof plugin !== 'object') throw new ConsoleMarketplaceError(404, `plugin not found: ${name}`);
        const aliased = Array.isArray(plugin.aliases) && plugin.aliases.includes(name) && typeof plugin.name === 'string' && sameConsolePlugin(plugin.name, name);
        if (plugin.name !== name && !aliased) throw new ConsoleMarketplaceError(502, 'plugin store unreachable');
        return { ...plugin, versions: Array.isArray(plugin.versions) ? plugin.versions : [] };
    }

    // ---------------------------------------------------------------- installed

    /** The installed plugins, in installation order. */
    records(): InstalledConsolePluginRecord[] {
        return [...this.plugins.values()].map((p) => ({ ...p.record, files: p.record.files.map((f) => ({ ...f })) }));
    }

    /**
     * The page the host adds in code for the package `name`: one whose `package` is `name`, else (a page without one)
     * the page of an official module's id (`@qodalis/console-module-<id>`, or the old `@qodalis/cli-dashboard-module-<id>`;
     * a page built from either name matches both). Marketplace installs are not code.
     */
    addedInCode(name: string, extensionId?: unknown): { id: string; version?: string; package?: string } | undefined {
        const pages = this.deps.extensions.list().filter((e) => !this.plugins.has(e.id));
        const byPackage = pages.find((e) => typeof e.package === 'string' && sameConsolePlugin(e.package, name));
        if (byPackage) return byPackage;
        if (!officialConsoleModuleId(name)) return undefined;
        const id = consolePluginId(name, extensionId);
        return pages.find((e) => !e.package && e.id === id);
    }

    /** The installed record of `name`: the same name, else an official module installed under its other name. */
    recordOf(name: string): InstalledConsolePluginRecord | undefined {
        for (const p of this.plugins.values()) if (p.record.name === name) return p.record;
        for (const p of this.plugins.values()) if (sameConsolePlugin(p.record.name, name)) return p.record;
        return undefined;
    }

    /**
     * `GET /installed`: the installed plugins; with `checkUpdates`, `updateAvailable` from the marketplace (left out of
     * a plugin the marketplace does not answer for).
     */
    async installed(options: { checkUpdates?: boolean } = {}): Promise<InstalledConsolePlugin[]> {
        const records = this.records();
        return Promise.all(
            records.map(async (r) => {
                const view = installedView(r);
                if (!options.checkUpdates) return view;
                try {
                    const plugin = await this.fetchPlugin(r.name);
                    const latest = latestFitting(plugin)?.version;
                    // Installed under an official module's old name: the entry under the new name is its update
                    const renamed = plugin.name !== r.name;
                    const order = latest ? compareConsolePluginVersions(latest, r.version) : -1;
                    return { ...view, updateAvailable: !!latest && (renamed ? order >= 0 : order > 0) };
                } catch {
                    return view;
                }
            }),
        );
    }

    // ---------------------------------------------------------------- changes

    /**
     * `POST /installed`: installs `name` (the newest fitting version when `version` is absent) with the values of its
     * settings in `config` (`{ key: value }`, checked against the version's settings before anything is downloaded:
     * 400 `validation failed` with per-key `errors`). 201 with the plugin; `warnings` when the marketplace's settings
     * of the version are invalid (it is installed without settings).
     */
    installPlugin(name: unknown, version: unknown, actor: ConsoleMarketplaceActor, config?: unknown): Promise<InstalledConsolePluginResult> {
        return this.exclusive(async () => {
            if (!isValidConsolePluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid package name');
            if (version !== undefined && version !== null && !isValidConsolePluginVersion(version)) throw new ConsoleMarketplaceError(400, 'invalid version');
            const values = configValuesOf(config);
            const existing = this.recordOf(name);
            if (existing) throw new ConsoleMarketplaceError(409, `already installed: ${existing.name}@${existing.version}`);
            const code = this.addedInCode(name);
            if (code) throw new ConsoleMarketplaceError(409, `already added in code: ${name}${code.version ? `@${code.version}` : ''}`);
            const { plugin, target } = await this.resolve(name, (version as string | null | undefined) ?? undefined);
            const settings = settingsOf(name, target);
            checkConfigValues(settings.config, values);
            const id = consolePluginId(name, target.extension?.id ?? plugin.extension?.id);
            if (!id) throw new ConsoleMarketplaceError(400, `no Console extension id for ${name}`);
            if (this.deps.extensions.list().some((e) => e.id === id)) throw new ConsoleMarketplaceError(409, `Console extension already registered: ${id}`);
            const record = await this.store(name, target, id, plugin, actor);
            if (settings.config) record.config = settings.config;
            try {
                this.register(record);
            } catch (err) {
                await rm(this.versionDir(name, target.version), { recursive: true, force: true });
                throw new ConsoleMarketplaceError(409, (err as Error).message);
            }
            await this.save();
            // A section left from an earlier install of the page (removed while its store was unreachable) starts clean
            const leftover = Object.keys(await this.config.storedValues(id));
            const set = Object.keys(values).filter((k) => values[k] !== null);
            await this.writeConfig(record, { ...nulls(leftover.filter((k) => !set.includes(k))), ...pick(values, set) }, actor);
            await this.changed('install', record, actor, undefined, set.length ? { config: set } : {});
            return { ...installedView(record), ...(settings.warning ? { warnings: [settings.warning] } : {}) };
        });
    }

    /**
     * `PUT /installed/{name}`: updates to `version` (default: the newest fitting one), with values of its settings in
     * `config` (checked against the new version's settings before anything is downloaded). Stored values whose key the
     * new version still has and whose value it still accepts are kept, the others deleted (`configDropped`).
     * `changed` is false when it already is that version (the given values are applied all the same).
     *
     * An official module installed under its old name (`@qodalis/cli-dashboard-module-<id>`) is updated to the
     * marketplace's entry under the new name (`@qodalis/console-module-<id>`, which lists the old one in `aliases`),
     * also at the same version: the new package replaces the old record and folder, the page keeps its id.
     */
    updatePlugin(name: unknown, version: unknown, actor: ConsoleMarketplaceActor, config?: unknown): Promise<ConsolePluginUpdateResult> {
        return this.exclusive(async () => {
            if (!isValidConsolePluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid package name');
            if (version !== undefined && version !== null && !isValidConsolePluginVersion(version)) throw new ConsoleMarketplaceError(400, 'invalid version');
            const values = configValuesOf(config);
            const current = this.recordOf(name);
            if (!current) throw new ConsoleMarketplaceError(404, `not installed: ${name}`);
            const { plugin, target } = await this.resolve(current.name, (version as string | null | undefined) ?? undefined);
            // The package to install: the marketplace's name (an official module's new name for a record under the old one)
            const pkg = plugin.name;
            const renamed = pkg !== current.name;
            if (target.version === current.version && !renamed) {
                checkConfigValues(current.config, values);
                await this.writeConfig(current, values, actor);
                return { plugin: installedView(current), changed: false, previousVersion: current.version, configDropped: [] };
            }
            const settings = settingsOf(pkg, target);
            checkConfigValues(settings.config, values);
            // The page keeps its id, so open Consoles and links keep working
            const record = await this.store(pkg, target, current.id, plugin, actor);
            record.installedAt = new Date().toISOString();
            if (settings.config) record.config = settings.config;
            this.unregister(current.id);
            try {
                this.register(record);
            } catch (err) {
                this.register(current);
                await rm(this.versionDir(pkg, target.version), { recursive: true, force: true });
                throw new ConsoleMarketplaceError(409, (err as Error).message);
            }
            await this.save();
            // The old version's files; the whole folder of a package installed under its old name
            if (renamed) await rm(join(this.dir, consolePluginDirName(current.name)), { recursive: true, force: true });
            else await rm(this.versionDir(pkg, current.version), { recursive: true, force: true });
            // Stored values the new version still accepts are kept, the others dropped
            const stored = await this.config.storedValues(record.id);
            const set = Object.keys(values).filter((k) => values[k] !== null);
            const dropped = Object.keys(stored).filter((key) => {
                const entry = record.config?.entries.find((e) => e.key === key);
                return !entry || validateCliConfigValue(entry, stored[key]) !== undefined;
            });
            await this.writeConfig(record, { ...nulls(dropped), ...values }, actor);
            const configDropped = dropped.filter((k) => !set.includes(k));
            await this.changed('update', record, actor, current.version, {
                ...(set.length ? { config: set } : {}),
                ...(configDropped.length ? { configDropped } : {}),
            });
            return {
                plugin: installedView(record),
                changed: true,
                previousVersion: current.version,
                configDropped,
                ...(settings.warning ? { warnings: [settings.warning] } : {}),
            };
        });
    }

    /** `DELETE /installed/{name}`: unregisters the page and deletes its files. */
    removePlugin(name: unknown, actor: ConsoleMarketplaceActor): Promise<InstalledConsolePlugin> {
        return this.exclusive(async () => {
            if (!isValidConsolePluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid package name');
            const current = this.recordOf(name);
            if (!current) throw new ConsoleMarketplaceError(404, `not installed: ${name}`);
            this.unregister(current.id);
            await this.save();
            await rm(join(this.dir, consolePluginDirName(current.name)), { recursive: true, force: true });
            // Its settings go with it
            const cleared = await this.config.clear(current.id);
            if (cleared.version !== undefined) this.configChanged(current.id, cleared.keys, cleared.version, actor);
            await this.changed('remove', current, actor);
            return installedView(current);
        });
    }

    /**
     * `GET /installed/{name}/config`: the values of a plugin's settings (stored over defaults) and the section's
     * version; `{ values: {}, version: null }` for a plugin without settings. Throws 404 when it is not installed.
     */
    async pluginConfig(name: unknown): Promise<{ values: Record<string, CliConfigValue>; version: string | null }> {
        if (!isValidConsolePluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid package name');
        const record = this.recordOf(name);
        if (!record) throw new ConsoleMarketplaceError(404, `not installed: ${name}`);
        return (await this.config.values(record.id)) ?? { values: {}, version: null };
    }

    /** An installed plugin with its files and its settings' values (`admin console info`). Throws 404 when it is not installed. */
    async pluginInfo(name: unknown): Promise<ConsolePluginInfo> {
        if (!isValidConsolePluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid package name');
        const record = this.recordOf(name);
        if (!record) throw new ConsoleMarketplaceError(404, `not installed: ${name}`);
        const current = await this.config.values(record.id);
        const stored = current ? await this.config.storedValues(record.id) : {};
        return {
            plugin: installedView(record),
            files: record.files.map((f) => ({ ...f })),
            configVersion: current?.version ?? null,
            settings: (record.config?.entries ?? []).map((e) => ({
                ...e,
                value: current!.values[e.key],
                isDefault: !Object.prototype.hasOwnProperty.call(stored, e.key),
            })),
        };
    }

    /** Writes a plugin's setting changes (none: nothing written) and publishes `config:changed`; the keys written. */
    private async writeConfig(record: InstalledConsolePluginRecord, changes: Record<string, CliConfigValue | null>, actor: ConsoleMarketplaceActor): Promise<string[]> {
        const keys = Object.keys(changes);
        if (keys.length === 0) return keys;
        const version = await this.config.write(record.id, changes);
        this.configChanged(record.id, keys, version, actor);
        return keys;
    }

    private configChanged(section: string, keys: string[], version: string, actor: ConsoleMarketplaceActor): void {
        this.deps.publishConfigChanged?.({
            provider: CONSOLE_PLUGINS_CONFIG_PROVIDER_ID,
            section,
            keys,
            version,
            requiresRestart: false,
            store: this.config.storeKind,
            user: actor.userName,
        });
    }

    /** Runs changes one at a time; a file system error on the plugins folder becomes a 500 naming the folder. */
    private exclusive<T>(fn: () => Promise<T>): Promise<T> {
        const guarded = () =>
            fn().catch((err: unknown) => {
                const message = pluginsFolderError(err, this.dir, this.deps.folderHint ?? DATA_DIR_HINT);
                if (message) throw new ConsoleMarketplaceError(500, message);
                throw err;
            });
        const run = this.queue.then(guarded, guarded);
        this.queue = run.catch(() => undefined);
        return run;
    }

    /** The plugin and the version to install, after the kind, trust policy and API checks. */
    private async resolve(name: string, version: string | undefined): Promise<{ plugin: MarketplaceConsoleItem; target: MarketplaceConsoleVersion }> {
        const plugin = await this.fetchPlugin(name);
        if (!isConsolePluginKind(plugin.kind)) throw new ConsoleMarketplaceError(400, `not a Console plugin: ${name}`);
        if (this.install === 'off') throw new ConsoleMarketplaceError(403, 'install disabled');
        if (this.install === 'verified' && plugin.publisher?.verified !== true) throw new ConsoleMarketplaceError(403, 'publisher not verified');
        let target: MarketplaceConsoleVersion | undefined;
        if (version) {
            target = (plugin.versions ?? []).find((v) => v?.version === version);
            if (!target || target.status !== 'listed') throw new ConsoleMarketplaceError(404, `version not found: ${name}@${version}`);
            if (!isConsoleVersion(target, plugin)) throw new ConsoleMarketplaceError(400, `not a Console plugin: ${name}@${version}`);
            const api = apiOf(target);
            if (api > CONSOLE_API_VERSION) throw new ConsoleMarketplaceError(400, `needs Console API ${api}`);
        } else {
            target = latestFitting(plugin);
            if (!target) {
                const newest = latestListed(plugin);
                if (newest) throw new ConsoleMarketplaceError(400, `needs Console API ${apiOf(newest)}`);
                throw new ConsoleMarketplaceError(404, `no installable version: ${name}`);
            }
        }
        if (!Array.isArray(target.files) || target.config === undefined) {
            // A details view without files (an older marketplace) or settings: the version record has them
            const record = (await this.getJson(`/plugins/${encodeURIComponent(plugin.name)}/versions/${encodeURIComponent(target.version)}?${KIND_QUERY}`)) as MarketplaceConsoleVersion | undefined;
            if (!record && !Array.isArray(target.files)) throw new ConsoleMarketplaceError(404, `version not found: ${name}@${target.version}`);
            target = { ...target, files: Array.isArray(target.files) ? target.files : record!.files, config: target.config ?? record?.config ?? null };
        }
        return { plugin, target };
    }

    /** Downloads and verifies every file, then stores them in `<dir>/<name>/<version>/` (staged, then renamed into place). */
    private async store(
        name: string,
        target: MarketplaceConsoleVersion,
        id: string,
        plugin: MarketplaceConsoleItem,
        actor: ConsoleMarketplaceActor,
    ): Promise<InstalledConsolePluginRecord> {
        const planned = plannedFiles(target.files);
        const downloaded: Array<{ file: InstalledConsolePluginFile; bytes: Uint8Array }> = [];
        for (const f of planned) {
            const bytes = await this.download(name, target.version, f.path, f.integrity);
            downloaded.push({ file: { file: f.file, path: f.path, integrity: f.integrity, size: bytes.byteLength }, bytes });
        }
        // Verified: now write
        await mkdir(this.dir, { recursive: true });
        const staging = join(this.dir, `.staging-${randomBytes(6).toString('hex')}`);
        const final = this.versionDir(name, target.version);
        try {
            await mkdir(staging);
            for (const d of downloaded) await writeFile(join(staging, d.file.file), d.bytes);
            await mkdir(join(this.dir, consolePluginDirName(name)), { recursive: true });
            await rm(final, { recursive: true, force: true });
            await rename(staging, final);
        } catch (err) {
            await rm(staging, { recursive: true, force: true });
            throw err;
        }
        const icon = typeof plugin.icon === 'string' ? plugin.icon : undefined;
        const titleSource = [plugin.title, plugin.shortName, name].find((t) => typeof t === 'string' && t.trim().length > 0) as string;
        return {
            name,
            version: target.version,
            id,
            title: titleSource.trim().slice(0, 40),
            ...(icon ? { icon } : {}),
            files: downloaded.map((d) => d.file),
            installedAt: new Date().toISOString(),
            installedBy: actor.userName,
        };
    }

    /** One file from the first CDN whose bytes match `integrity`. Throws 502 `integrity mismatch` or `download failed`. */
    private async download(name: string, version: string, path: string, integrity: string): Promise<Uint8Array> {
        const encodedPath = path.split('/').map(encodeURIComponent).join('/');
        let mismatch = false;
        for (const cdn of this.cdns) {
            const url = `${cdn}/${name}@${encodeURIComponent(version)}/${encodedPath}`;
            let bytes: Uint8Array;
            try {
                const res = await this.fetchFn(url, { signal: AbortSignal.timeout(this.timeoutMs) });
                if (!res.ok) continue;
                const length = Number(res.headers.get('content-length'));
                if (Number.isFinite(length) && length > CONSOLE_PLUGIN_MAX_FILE_BYTES) continue;
                bytes = new Uint8Array(await res.arrayBuffer());
            } catch {
                continue;
            }
            if (bytes.byteLength > CONSOLE_PLUGIN_MAX_FILE_BYTES) continue;
            if (sha384Integrity(bytes) === integrity) return bytes;
            mismatch = true;
        }
        throw new ConsoleMarketplaceError(502, mismatch ? `integrity mismatch: ${path}` : `download failed: ${path}`);
    }

    private versionDir(name: string, version: string): string {
        const dir = resolve(this.dir, consolePluginDirName(name), version);
        // Valid names and versions never leave the directory; checked all the same
        if (!dir.startsWith(this.dir + sep) || !isValidConsolePluginVersion(version)) throw new ConsoleMarketplaceError(400, 'invalid version');
        return dir;
    }

    /** Serves the plugin's files and adds its page. Throws when the id is taken. */
    private register(record: InstalledConsolePluginRecord): void {
        const page = consoleModulePage(this.versionDir(record.name, record.version), {
            id: record.id,
            title: record.title,
            ...(record.icon ? { icon: record.icon } : {}),
            version: record.version,
            package: record.name,
        });
        let extension: CliConsoleExtension;
        try {
            extension = validateConsoleExtension(page.extension);
        } catch {
            // An icon the Console cannot show is left out
            const { icon: _icon, ...rest } = page.extension;
            extension = validateConsoleExtension(rest);
        }
        this.deps.extensions.add(extension);
        this.plugins.set(record.id, { record, handler: page.handler });
        if (record.config) this.config.setSection(record.id, record.title, record.config, `${record.name}@${record.version}`);
        else this.config.removeSection(record.id);
    }

    private unregister(id: string): void {
        this.deps.extensions.remove(id);
        this.plugins.delete(id);
        this.config.removeSection(id);
    }

    /** Writes `installed.json` atomically (a temporary file renamed over it). */
    private async save(): Promise<void> {
        await mkdir(this.dir, { recursive: true });
        const file = join(this.dir, INSTALLED_FILE);
        const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        const body = JSON.stringify({ plugins: [...this.plugins.values()].map((p) => p.record) }, null, 2) + '\n';
        try {
            await writeFile(temp, body, { mode: 0o600 });
            await rename(temp, file);
        } catch (err) {
            await rm(temp, { force: true });
            throw err;
        }
    }

    private async changed(
        action: 'install' | 'update' | 'remove',
        record: InstalledConsolePluginRecord,
        actor: ConsoleMarketplaceActor,
        previousVersion?: string,
        extra: { config?: string[]; configDropped?: string[] } = {},
    ): Promise<void> {
        const sink = this.deps.audit?.();
        if (sink) {
            try {
                await sink({
                    timestamp: Date.now(),
                    event: `console.plugin.${action}`,
                    username: actor.userName,
                    ...(actor.userId ? { userId: actor.userId, actorId: actor.userId } : {}),
                    actor: actor.userName,
                    target: record.name,
                    details: previousVersion ? `${record.name} ${previousVersion} -> ${record.version}` : `${record.name}@${record.version}`,
                    properties: { name: record.name, version: record.version, id: record.id, ...(previousVersion ? { previousVersion } : {}), ...extra },
                });
            } catch (err) {
                console.error('[qcli-admin] audit of a Console plugin change failed:', (err as Error)?.message ?? err);
            }
        }
        const payload = {
            action,
            name: record.name,
            version: record.version,
            id: record.id,
            ...(previousVersion ? { previousVersion } : {}),
        };
        // Under the new name and the old one (same payload): Consoles before the rename listen to the old one
        this.deps.publish?.(CONSOLE_EXTENSIONS_CHANGED_EVENT, payload);
        this.deps.publish?.(LEGACY_CONSOLE_EXTENSIONS_CHANGED_EVENT, { ...payload });
    }

    // ---------------------------------------------------------------- startup and serving

    /**
     * Registers the plugins `installed.json` lists (at startup). A plugin whose files are missing or changed on disk,
     * or whose id is taken, is skipped with a warning; a broken `installed.json` loads nothing.
     */
    load(): void {
        const file = join(this.dir, INSTALLED_FILE);
        if (!existsSync(file)) return;
        let records: unknown;
        try {
            records = (JSON.parse(readFileSync(file, 'utf8')) as { plugins?: unknown }).plugins;
        } catch (err) {
            console.warn(`[qcli-admin] ${file} is not readable JSON, no Console plugins loaded:`, (err as Error).message);
            return;
        }
        if (!Array.isArray(records)) return;
        for (const raw of records as InstalledConsolePluginRecord[]) {
            const label = `${raw?.name}@${raw?.version}`;
            try {
                if (!isValidConsolePluginName(raw?.name) || !isValidConsolePluginVersion(raw?.version) || typeof raw.id !== 'string' || !EXTENSION_ID.test(raw.id)) {
                    throw new Error('invalid record');
                }
                if (this.recordOf(raw.name)) throw new Error('listed twice');
                const files = plannedFiles(raw.files?.map((f) => ({ path: f?.path, integrity: f?.integrity })));
                const dir = this.versionDir(raw.name, raw.version);
                for (const f of files) {
                    const path = join(dir, f.file);
                    if (!existsSync(path) || sha384Integrity(readFileSync(path)) !== f.integrity) throw new Error(`${f.file} is missing or changed on disk`);
                }
                if (this.deps.extensions.list().some((e) => e.id === raw.id)) throw new Error(`Console extension already registered: ${raw.id}`);
                const record: InstalledConsolePluginRecord = {
                    name: raw.name,
                    version: raw.version,
                    id: raw.id,
                    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.slice(0, 40) : raw.name.slice(0, 40),
                    ...(typeof raw.icon === 'string' ? { icon: raw.icon } : {}),
                    files: raw.files.map((f) => ({ file: f.file, path: f.path, integrity: f.integrity, size: f.size })),
                    installedAt: typeof raw.installedAt === 'string' ? raw.installedAt : '',
                    installedBy: typeof raw.installedBy === 'string' ? raw.installedBy : '',
                };
                try {
                    const config = parseConsolePluginConfig(raw.config);
                    if (config) record.config = config;
                } catch (err) {
                    console.warn(`[qcli-admin] the settings of Console plugin ${label} are invalid, loaded without them: ${(err as Error).message}`);
                }
                this.register(record);
            } catch (err) {
                console.warn(`[qcli-admin] Console plugin ${label} not loaded: ${(err as Error).message}`);
            }
        }
    }

    /**
     * Serves the installed plugins' files below `/qcli/modules` (`/<id>/extension.js`, `/<id>/extension.css`); anything
     * else goes to `next`.
     */
    readonly handler = (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void): void => {
        const url = req.url ?? '/';
        const match = /^\/([a-z0-9][a-z0-9-]{0,39})(\/[^?]*)?(\?.*)?$/.exec(url);
        const plugin = match ? this.plugins.get(match[1]) : undefined;
        if (!match || !plugin) {
            next();
            return;
        }
        req.url = `${match[2] ?? '/'}${match[3] ?? ''}`;
        plugin.handler(req, res, (err?: unknown) => {
            req.url = url;
            next(err);
        });
    };
}

function installedView(r: InstalledConsolePluginRecord): InstalledConsolePlugin {
    return { name: r.name, version: r.version, title: r.title, icon: r.icon ?? null, id: r.id, installedAt: r.installedAt, installedBy: r.installedBy, hasConfig: !!r.config };
}

/** The `config` of an install or update: `{ key: value }`; absent or null is none. Throws 400 for anything else. */
function configValuesOf(config: unknown): Record<string, CliConfigValue | null> {
    if (config === undefined || config === null) return {};
    if (typeof config !== 'object' || Array.isArray(config)) throw new ConsoleMarketplaceError(400, 'config must be an object');
    return { ...(config as Record<string, CliConfigValue | null>) };
}

/** Throws 400 `validation failed` with per-key errors when values do not fit the settings. */
function checkConfigValues(config: ConsolePluginConfig | undefined, values: Record<string, unknown>): void {
    const errors = validateConsolePluginConfigValues(config, values);
    if (Object.keys(errors).length > 0) throw new ConsoleMarketplaceError(400, 'validation failed', errors);
}

/** A version's settings; a bad record (a secret, invalid rules or defaults) installs without them, with a warning. */
function settingsOf(name: string, target: MarketplaceConsoleVersion): { config?: ConsolePluginConfig; warning?: string } {
    try {
        return { config: parseConsolePluginConfig(target.config) };
    } catch (err) {
        return { warning: `the settings of ${name}@${target.version} are invalid and were ignored: ${(err as Error).message}` };
    }
}

const nulls = (keys: string[]): Record<string, null> => Object.fromEntries(keys.map((k) => [k, null]));
const pick = <T>(values: Record<string, T>, keys: string[]): Record<string, T> => Object.fromEntries(keys.map((k) => [k, values[k]]));

// Deprecated names (the admin UI was the "dashboard" before it became the Qodalis Console)

/** @deprecated Use {@link ConsoleMarketplace}. */
export const DashboardMarketplace = ConsoleMarketplace;
/** @deprecated Use {@link ConsoleMarketplace}. */
export type DashboardMarketplace = ConsoleMarketplace;
/** @deprecated Use {@link ConsoleMarketplaceError}. */
export const DashboardMarketplaceError = ConsoleMarketplaceError;
/** @deprecated Use {@link ConsoleMarketplaceError}. */
export type DashboardMarketplaceError = ConsoleMarketplaceError;
/** @deprecated Use {@link ConsoleMarketplaceOptions}. */
export type DashboardMarketplaceOptions = ConsoleMarketplaceOptions;
/** @deprecated Use {@link ConsoleMarketplaceDeps}. */
export type DashboardMarketplaceDeps = ConsoleMarketplaceDeps;
/** @deprecated Use {@link ConsoleMarketplaceActor}. */
export type DashboardMarketplaceActor = ConsoleMarketplaceActor;
/** @deprecated Use {@link ConsoleMarketplaceAuditEntry}. */
export type DashboardMarketplaceAuditEntry = ConsoleMarketplaceAuditEntry;
/** @deprecated Use {@link ConsoleInstallPolicy}. */
export type DashboardInstallPolicy = ConsoleInstallPolicy;
/** @deprecated Use {@link ConsoleExtensionHost}. */
export type DashboardExtensionHost = ConsoleExtensionHost;
/** @deprecated Use {@link ConsolePluginAnnotations}. */
export type DashboardPluginAnnotations = ConsolePluginAnnotations;
/** @deprecated Use {@link InstalledConsolePlugin}. */
export type InstalledDashboardPlugin = InstalledConsolePlugin;
/** @deprecated Use {@link InstalledConsolePluginResult}. */
export type InstalledDashboardPluginResult = InstalledConsolePluginResult;
/** @deprecated Use {@link InstalledConsolePluginRecord}. */
export type InstalledDashboardPluginRecord = InstalledConsolePluginRecord;
/** @deprecated Use {@link InstalledConsolePluginFile}. */
export type InstalledDashboardPluginFile = InstalledConsolePluginFile;
/** @deprecated Use {@link ConsolePluginUpdateResult}. */
export type DashboardPluginUpdateResult = ConsolePluginUpdateResult;
/** @deprecated Use {@link ConsolePluginInfo}. */
export type DashboardPluginInfo = ConsolePluginInfo;
/** @deprecated Use {@link MarketplaceConsoleItem}. */
export type MarketplaceDashboardItem = MarketplaceConsoleItem;
/** @deprecated Use {@link MarketplaceConsoleVersion}. */
export type MarketplaceDashboardVersion = MarketplaceConsoleVersion;
/** @deprecated Use {@link MarketplaceConsoleFile}. */
export type MarketplaceDashboardFile = MarketplaceConsoleFile;
/** @deprecated Use {@link CONSOLE_API_VERSION}. */
export const DASHBOARD_API_VERSION = CONSOLE_API_VERSION;
/** @deprecated The event's old name, still published next to {@link CONSOLE_EXTENSIONS_CHANGED_EVENT}; use that one. */
export const DASHBOARD_EXTENSIONS_CHANGED_EVENT = LEGACY_CONSOLE_EXTENSIONS_CHANGED_EVENT;
/** @deprecated Use {@link CONSOLE_PLUGIN_MAX_FILE_BYTES}. */
export const DASHBOARD_PLUGIN_MAX_FILE_BYTES = CONSOLE_PLUGIN_MAX_FILE_BYTES;
/** @deprecated Use {@link DEFAULT_CONSOLE_PLUGIN_CDNS}. */
export const DEFAULT_DASHBOARD_PLUGIN_CDNS = DEFAULT_CONSOLE_PLUGIN_CDNS;
/** @deprecated The folder's old default, `qcli-data/dashboard-plugins`; use {@link DEFAULT_CONSOLE_PLUGINS_DIR}. */
export const DEFAULT_DASHBOARD_PLUGINS_DIR = join('qcli-data', LEGACY_CONSOLE_PLUGINS_FOLDER);
/** @deprecated Use {@link compareConsolePluginVersions}. */
export const compareDashboardPluginVersions = compareConsolePluginVersions;
/** @deprecated Use {@link consolePluginDirName}. */
export const dashboardPluginDirName = consolePluginDirName;
/** @deprecated Use {@link consolePluginId}. */
export const dashboardPluginId = consolePluginId;
/** @deprecated Use {@link isValidConsolePluginName}. */
export const isValidDashboardPluginName = isValidConsolePluginName;
/** @deprecated Use {@link isValidConsolePluginVersion}. */
export const isValidDashboardPluginVersion = isValidConsolePluginVersion;
