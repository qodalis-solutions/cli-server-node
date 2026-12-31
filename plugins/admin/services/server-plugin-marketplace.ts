import { createHash } from 'crypto';
import { lookup as dnsLookup } from 'dns';
import { request as httpsRequest } from 'https';
import { isIP } from 'net';
import { Readable } from 'stream';
import { StoreListCache } from './store-list-cache';
import { readNpmTarball } from './npm-tarball';
import { existsSync, readFileSync } from 'fs';
import { mkdir, rename, rm, writeFile } from 'fs/promises';
import { createRequire } from 'module';
import { dirname, join, resolve, sep } from 'path';
import { gunzipSync } from 'zlib';
import {
    normalizePluginDependencies,
    normalizePluginCapabilities,
    pluginCapabilityFields,
    pluginSetupPlan,
    parsePluginSetupManifest,
    qdPluginSetupSecretPrefix,
    pluginDependencyEntries,
    pluginDependencyFields,
    pluginIdOfPackage,
    satisfiesPluginVersionRange,
    type QdInstalledPlugin,
    type QdPluginDependencies,
    type QdPluginDependencyState,
    type QdServerPluginRecord,
    type QdServerPluginState,
    type IQdServerPlugins,
    type IQdServerRestart,
} from '@qodalis/server-abstractions';
import {
    DEFAULT_MARKETPLACE_URL,
    ConsoleMarketplaceActor,
    ConsoleMarketplaceAuditEntry,
    ConsoleMarketplaceError,
    ConsoleInstallPolicy,
    MARKETPLACE_API_PATH,
    MarketplaceFetch,
    MarketplaceFetchResponse,
    compareConsolePluginVersions,
} from './console-marketplace';
import { DATA_DIR_HINT, pluginsFolderError } from './plugins-folder';

/** This server's platform in the marketplace (`platforms.node`). */
export const SERVER_PLUGIN_PLATFORM = 'node';
/** The platforms a server plugin may have a package for. */
export const SERVER_PLUGIN_PLATFORMS: readonly string[] = ['node', 'python', 'dotnet'];
/**
 * What `search` lists: `this` (default) this server's platform, `all` every server plugin, or one platform's (the
 * marketplace's `platform` filter).
 */
export const SERVER_PLUGIN_PLATFORM_FILTERS: readonly string[] = ['this', 'all', ...SERVER_PLUGIN_PLATFORMS];
/** The permission to install, update and remove server plugins. */
export const PLUGINS_INSTALL_PERMISSION = 'plugins:install';
/** The npm registry tarballs and their integrity come from. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';
/** The largest tarball accepted. */
export const SERVER_PLUGIN_MAX_TARBALL_BYTES = 50 * 1024 * 1024;
/** The server package whose version this server reports (every server package shares one version). */
export const SERVER_CORE_PACKAGE = '@qodalis/server-node';
/** The packages a plugin's `serverRange` may be on (as the marketplace reads it: the core, then the abstractions). */
export const SERVER_CORE_PACKAGES: readonly string[] = ['@qodalis/server-node', '@qodalis/server-abstractions'];
/** Published when a server plugin is installed, updated or removed (audience `admin:access`). */
export const SERVER_PLUGINS_CHANGED_EVENT = 'server:plugins-changed';

/** What the Plugin store client offers other plugins (`services.get('plugin-store')`). */
export interface PluginStoreApi {
    readonly url: string;
    readonly install: ConsoleInstallPolicy;
    /** `GET <store>/api/v1/qd/marketplace<path>`: the JSON, undefined for a 404; throws `ConsoleMarketplaceError` (502 `plugin store unreachable`) otherwise. */
    json(path: string): Promise<unknown>;
    /** The bytes of a tarball: only from an allowed host, at most `maxBytes`. */
    download(url: string, maxBytes: number, options?: { extraHosts?: readonly string[] }): Promise<Uint8Array>;
    /** `sha512-<base64>` of bytes, as npm and the store write an integrity. */
    integrity(bytes: Uint8Array): string;
    /** The files of an npm tarball below its top folder (`package/`), at most `maxBytes` unpacked; a file outside the folder or an unreadable archive throws. */
    unpack(bytes: Uint8Array, maxBytes: number): { root: string; files: Map<string, Buffer> };
}

/** The server marketplace's options (the admin plugin's `setMarketplace`, shared with Console plugins). */
export interface ServerPluginMarketplaceOptions {
    url?: string;
    install?: ConsoleInstallPolicy;
    fetch?: MarketplaceFetch;
    timeoutMs?: number;
    /** The deadline of one whole download (default: the longer of `timeoutMs` and 60 s). */
    downloadTimeoutMs?: number;
    /** The npm registry (default `https://registry.npmjs.org`). */
    npmRegistry?: string;
    /** The dependencies a plugin may bring when the marketplace pins none: names, `@scope/*` or `prefix*` (default none). */
    trustedDependencies?: string[];
    /** The version of a package the server resolves (default {@link defaultHostPackageVersion}). */
    hostPackageVersion?: (name: string) => string | undefined;
    /** Hosts a download for another plugin (a site theme's tarball) may come from, besides the plugin store's and the npm registry's. */
    downloadHosts?: string[];
}

/** A dependency the marketplace pins for a version: exactly this version, this tarball (npm's sha512). */
export interface MarketplaceDependencyPin {
    id: string;
    version: string;
    integrity: string;
    /** The range the plugin (or another dependency) asks for; informative. */
    range?: string;
}

/** True when `name` is allowed by a pattern: the name itself, `@scope/*`, or `prefix*`. */
export function isTrustedDependency(name: string, patterns: readonly string[]): boolean {
    return patterns.some((raw) => {
        const pattern = raw.trim();
        if (!pattern) return false;
        if (pattern === '*') return true;
        if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1));
        return name === pattern;
    });
}

const hostRequires = (): NodeRequire[] => {
    const list: NodeRequire[] = [require];
    try {
        list.push(createRequire(join(process.cwd(), 'package.json')));
    } catch {
        // no working directory
    }
    if (require.main) list.push(require.main.require.bind(require.main) as NodeRequire);
    return list;
};

/**
 * The version of `name` the server resolves (from the admin plugin's own folder, the working directory, the main
 * module), read from its package.json; undefined when the server has none.
 */
export function defaultHostPackageVersion(name: string): string | undefined {
    for (const req of hostRequires()) {
        try {
            const pkg = req(`${name}/package.json`) as { name?: string; version?: string };
            if (pkg?.name === name && typeof pkg.version === 'string') return pkg.version;
        } catch {
            // not exported or not there: from its main file up to its package.json
        }
        try {
            let dir = dirname(req.resolve(name));
            for (;;) {
                const file = join(dir, 'package.json');
                if (existsSync(file)) {
                    const pkg = JSON.parse(readFileSync(file, 'utf8')) as { name?: string; version?: string };
                    if (pkg.name === name && typeof pkg.version === 'string') return pkg.version;
                }
                const up = dirname(dir);
                if (up === dir) break;
                dir = up;
            }
        } catch {
            // not resolvable from there
        }
    }
    return undefined;
}

/** A dependency resolved for an install: its tarball checked against its integrity. */
interface ResolvedDependency {
    id: string;
    version: string;
    /**
     * Where it is unpacked below the plugin's `node_modules`: its id when hoisted (`@aws-sdk/client-sts`), else below the
     * dependency needing another version than the hoisted one (`@aws-sdk/client-s3/node_modules/@aws-sdk/client-sts`).
     */
    path: string;
    integrity: string;
    source: 'pinned' | 'trusted';
    bytes: Uint8Array;
}

export interface ServerPluginMarketplaceDeps {
    /** The server's runtime plugins (`builder.serverPlugins`): the installed list and what this process loaded. */
    plugins: IQdServerPlugins;
    /** Every installed package (the host's and the marketplace's), for clashes and the server's version. */
    installedPlugins: () => ReadonlyArray<QdInstalledPlugin>;
    /** The server's restart service: every change is marked as needing a restart. */
    restart?: IQdServerRestart;
    audit?: () => ((entry: ConsoleMarketplaceAuditEntry) => Promise<void>) | undefined;
    publish?: (type: string, data: Record<string, unknown>) => void;
    /** The unscoped vault: the typed secret answers of a removed plugin are deleted with it. */
    secrets?: () => { list(filter: { owner?: string | null; size?: number }): Promise<{ items: Array<{ name: string }> }>; delete(name: string): Promise<boolean> } | undefined;
    /** What to do when the plugins folder cannot be written (default: set `dataDir` or `QD_DATA_DIR`). */
    folderHint?: string;
}

/**
 * A version of a platform's package, as the marketplace lists it: the plugin's `versions` hold every platform's,
 * each with its `platform` (its id in the marketplace's version routes is `<platform>:<version>`).
 */
export interface MarketplaceServerVersion {
    version: string;
    platform?: string;
    package?: string;
    registry?: string;
    status?: string;
    publishedAt?: string;
    /** The range of `@qodalis/server-node` the version needs. */
    serverRange?: string | null;
    /** `sha512-…` (npm's `dist.integrity`). */
    integrity?: string | null;
    autoInstall?: boolean;
    autoInstallReason?: string;
    /**
     * The version's dependencies pinned by the marketplace (the whole tree the server may lack): installed exactly,
     * each checked against its sha512; a dependency without a pin is refused. Absent: the server's `trustedDependencies`.
     */
    dependencies?: MarketplaceDependencyPin[];
    /** The plugins it needs (`{ users: 'before:*', contacts: '>=1.2' }`), from its Node package's `qodalis` block. */
    requires?: Record<string, string>;
    /** The plugins it uses when present. */
    optional?: Record<string, string>;
    /** The capabilities it needs (any plugin that provides one). */
    requiresCapability?: string[];
    /** The capabilities it provides. */
    provides?: string[];
    /** What it does beyond its server (`QD_PLUGIN_CAPABILITIES`), from its package's `qodalis.capabilities`. */
    capabilities?: string[];
    [key: string]: unknown;
}

/** One platform's package of a server plugin (`platforms.node` of an item: `{ package, registry, latest, install }`). */
export interface MarketplaceServerPlatform {
    platform?: string;
    package: string;
    registry?: string;
    latest?: string | null;
    /** The install command (`npm install …`). */
    install?: string;
    serverRange?: string | null;
    autoInstall?: boolean;
    autoInstallReason?: string;
    versions?: MarketplaceServerVersion[];
    [key: string]: unknown;
}

/** A server plugin as the marketplace lists it (its fields passed through, the annotations added). */
export interface MarketplaceServerItem {
    name: string;
    kind?: string;
    title?: string;
    description?: string;
    icon?: string;
    publisher?: { name?: string; verified?: boolean };
    platforms?: Record<string, MarketplaceServerPlatform> | MarketplaceServerPlatform[];
    /** Every platform's versions (details), each with its `platform`. */
    versions?: MarketplaceServerVersion[];
    /** With `platform=`: that platform's newest listed version (for `serverVersion` when given), else null. */
    latest?: string | null;
    version?: string | null;
    /** With `platform=`: whether a version runs on the given `serverVersion`, and why not. */
    compatible?: boolean;
    reason?: string;
    autoInstall?: boolean;
    autoInstallReason?: string;
    [key: string]: unknown;
}

/** The annotations this server adds to a server plugin. */
export interface ServerPluginAnnotations {
    /** This server's platform: its package, the newest version it can install, the installed one, whether it runs here. */
    platform: { package: string; latest: string | null; installed: string | null; compatible: boolean; reason?: string } | null;
    /** The other platforms with a package (`['python', 'dotnet']`). */
    otherPlatforms: string[];
    /** False when the plugin needs the host's code (`autoInstall: false`): listed, never installed here. */
    autoInstall: boolean;
    autoInstallReason?: string;
    /**
     * `source: 'marketplace'`: installed from the marketplace (update and remove it here); `'code'`: the host adds
     * this platform's package in its code (its version, null when unknown): never installed, updated or removed here.
     */
    installed: { version: string | null; source: 'code' | 'marketplace' } | null;
    /** The marketplace has a newer compatible version than the installed one (for `source: 'code'`, to update in code). */
    updateAvailable: boolean;
    allowed: boolean;
    blockedReason?: string;
}

/** An installed server plugin as `GET /installed` lists it. */
export interface InstalledServerPlugin {
    name: string;
    package: string;
    version: string;
    title: string;
    icon: string | null;
    description: string | null;
    installedAt: string;
    installedBy: string;
    /**
     * `loaded`: running this version; `pending`: installed or updated, running after a restart; `failed`: the last
     * start could not load it (`error`); `needs-configuration`: loaded without registering anything, its required
     * settings (`missing`) have no value (save them, then restart); `skipped`: the host installed the same package;
     * `needs-dependencies`: a plugin it requires is missing, incompatible or did not load (`dependencies`);
     * `removed`: removed, still running until a restart.
     */
    status: 'loaded' | 'pending' | 'needs-configuration' | 'needs-dependencies' | 'failed' | 'skipped' | 'removed';
    /** The version this process runs, null when none. */
    loadedVersion: string | null;
    error?: string;
    /** `needs-configuration`: the settings it needs (`<section>.<key>`) or the reason. */
    missing?: string[];
    /** Its settings provider (`GET /api/v1/qd/config/<id>`, `config get <id>`), once it registered one. */
    settings?: string;
    updateAvailable?: boolean;
    /** Its dependencies on other plugins, as the package declares them (normalized: `before:<range>`). */
    requires?: Record<string, string>;
    optional?: Record<string, string>;
    requiresCapability?: string[];
    provides?: string[];
    /** What it declared it does beyond its server (`QD_PLUGIN_CAPABILITIES`). */
    capabilities?: string[];
    /** How its dependencies are doing (this start's, else the unmet ones the last start kept). */
    dependencies?: QdPluginDependencyState[];
    /** The installed and loaded plugins that hard-require it. */
    dependents?: string[];
    /** Installed as a dependency of another plugin. */
    auto?: true;
    /** Where its setup wizard stands; absent for a plugin without setup (and installs from before the wizard). */
    setup?: 'pending' | 'skipped' | 'done';
}

/** What an install, update or removal answers (202); `installed`: every package the call installed or updated, in order. */
export type ServerPluginChangeResult = InstalledServerPlugin & {
    restartRequired: boolean;
    changed?: boolean;
    previousVersion?: string;
    installed?: Array<{ name: string; version: string }>;
};

/** A plugin the plan installs or updates with the one asked for. */
export interface ServerPluginPlanItem {
    name: string;
    package: string;
    /** The version installed. */
    version: string;
    /** `update`: the installed version. */
    from?: string;
    /** The range asked for (several dependents: the first one's). */
    range: string;
    /** The plugins that require it. */
    requiredBy: string[];
}

/** Why a plan cannot be carried out. */
export interface ServerPluginPlanConflict {
    /** The plugin, capability or dependent concerned. */
    id: string;
    kind: 'requires' | 'capability' | 'dependent';
    /**
     * `missing` (the marketplace has no such plugin), `incompatible` (no version in the range, or the host's own is
     * out of it), `invalid` (a declaration that cannot be read), `needs-setup` (only `autoInstall: false` versions),
     * `blocked` (the install policy refuses it: unverified publisher, install off, no Node package), `capability`
     * (nobody present provides it: never installed automatically), `breaks-dependent` (an update leaves the range of
     * an installed plugin that requires it).
     */
    reason: 'missing' | 'incompatible' | 'invalid' | 'needs-setup' | 'blocked' | 'capability' | 'breaks-dependent';
    range?: string;
    /** The version found. */
    found?: string;
    message: string;
    requiredBy?: string[];
}

/** `GET /plan`: what installing, updating or removing a plugin does to the others. */
export interface ServerPluginPlan {
    action: 'install' | 'update' | 'remove';
    /** False when there are conflicts (install, update) or dependents (remove). */
    ok: boolean;
    /** `capabilities`: what the plugin declares it does beyond its server (`QD_PLUGIN_CAPABILITIES`), so the Console can show it before the install (absent: none). */
    plugin: { name: string; version: string | null; capabilities?: string[] };
    install: ServerPluginPlanItem[];
    update: ServerPluginPlanItem[];
    /** Required plugins already there in range (`source`: `marketplace`, `code` or `host`). */
    satisfied: Array<{ name: string; version: string | null; range: string; source: 'marketplace' | 'code' | 'host' }>;
    /** Optional plugins: listed, never installed. */
    optional: Array<{ name: string; range: string; installed: boolean; version?: string }>;
    /** Required capabilities and who provides them. */
    capabilities: Array<{ capability: string; providedBy: string[] }>;
    conflicts: ServerPluginPlanConflict[];
    /** Installed or loaded plugins that hard-require it (remove, update). */
    dependents: Array<{ name: string; version?: string; range: string }>;
}

/** A plugin present on this server for the plan: installed from the marketplace, added in code, or a host package. */
interface PresentPlugin {
    name: string;
    package: string;
    version: string | null;
    source: 'marketplace' | 'code' | 'host';
    dependencies: QdPluginDependencies;
}

/** One install or update the plan carries out, dependencies first. */
interface PlanStep {
    action: 'install' | 'update';
    item: ServerPluginPlanItem;
}

const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]+={0,2}$/;

/** True for a marketplace plugin id (`jobs`) or an npm package name. */
export function isValidServerPluginName(name: unknown): name is string {
    return typeof name === 'string' && name.length <= 214 && (PLUGIN_ID.test(name) || NPM_NAME.test(name));
}

const isPackage = (name: unknown): name is string => typeof name === 'string' && name.length <= 214 && NPM_NAME.test(name);
const isVersion = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && SEMVER.test(v);

/** `sha512-<base64>` of the bytes (npm's `dist.integrity`). */
export function sha512Integrity(bytes: Uint8Array): string {
    return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

// ------------------------------------------------------------------------ semver ranges

/** `1`, `1.2`, `1.x`, `1.2.3-beta.1` -> its parts; undefined for anything else. */
function partial(text: string): { major: number; minor?: number; patch?: number; pre?: string } | undefined {
    const m = /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z-.]+))?$/.exec(text);
    if (!m) return undefined;
    const num = (s: string | undefined) => (s === undefined || /^[xX*]$/.test(s) ? undefined : Number(s));
    const minor = num(m[2]);
    const patch = minor === undefined ? undefined : num(m[3]);
    return { major: Number(m[1]), minor, patch, pre: m[4] };
}

const versionOf = (p: { major: number; minor?: number; patch?: number; pre?: string }) => `${p.major}.${p.minor ?? 0}.${p.patch ?? 0}${p.pre ? `-${p.pre}` : ''}`;

/** One comparator set (`>=1.2.0 <2.0.0-0`) as tests on a version. */
function comparators(set: string): Array<(v: string) => boolean> | undefined {
    const tests: Array<(v: string) => boolean> = [];
    const cmp = compareConsolePluginVersions;
    for (const token of set.split(/\s+/).filter(Boolean)) {
        if (token === '*' || token === 'x' || token === 'X') continue;
        const m = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(token)!;
        const op = m[1] ?? '';
        const p = partial(m[2]);
        if (!p) return undefined;
        const low = versionOf(p);
        let high: string | undefined;
        if (op === '^') {
            if (p.major > 0 || p.minor === undefined) high = `${p.major + 1}.0.0-0`;
            else if (p.minor > 0 || p.patch === undefined) high = `0.${p.minor + 1}.0-0`;
            else high = `0.0.${p.patch + 1}-0`;
        } else if (op === '~') {
            high = p.minor === undefined ? `${p.major + 1}.0.0-0` : `${p.major}.${p.minor + 1}.0-0`;
        } else if (op === '' || op === '=') {
            if (p.minor === undefined) high = `${p.major + 1}.0.0-0`;
            else if (p.patch === undefined) high = `${p.major}.${p.minor + 1}.0-0`;
            else {
                tests.push((v) => cmp(v, low) === 0);
                continue;
            }
        }
        if (op === '>') tests.push((v) => cmp(v, low) > 0);
        else if (op === '<') tests.push((v) => cmp(v, low) < 0);
        else if (op === '<=') tests.push((v) => cmp(v, low) <= 0);
        else tests.push((v) => cmp(v, low) >= 0);
        if (high) {
            const h = high;
            tests.push((v) => cmp(v, h) < 0);
        }
    }
    return tests;
}

/**
 * True when `version` is in the npm range (`^1.0.0-beta.29`, `>=1.0.0 <2`, `1.x || 2.x`, `*`). Prereleases are
 * compared like releases (an npm range would leave out prereleases of other versions: the server's own versions are
 * prereleases). An empty or absent range accepts every version; a range it cannot read accepts none.
 */
export function satisfiesServerRange(version: string, range: string | null | undefined): boolean {
    const text = (range ?? '').trim();
    if (!text || text === '*' || text === 'latest') return true;
    if (!isVersion(version)) return false;
    return text.split('||').some((set) => {
        const normalized = set.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
        const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(normalized);
        const tests = comparators(hyphen ? `>=${hyphen[1]} <=${hyphen[2]}` : normalized);
        return !!tests && tests.every((t) => t(version));
    });
}

// ------------------------------------------------------------------------ guarded downloads

const privateV4 = (ip: string): boolean => {
    const [a, b, c] = ip.split('.').map(Number);
    return (
        a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 192 && b === 0 && c <= 2) || (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224
    );
};

/** The 16 bytes of an IPv6 address (with `::` and a dotted tail expanded); undefined when it is not one. */
function bytesOfV6(address: string): number[] | undefined {
    if (isIP(address) !== 6) return undefined;
    let text = address;
    const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
    if (tail) {
        const [a, b, c, d] = tail[1].split('.').map(Number);
        text = `${text.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const [head, rest] = text.split('::');
    const groups = (part: string | undefined) => (part ? part.split(':').filter((g) => g !== '') : []);
    const left = groups(head);
    const right = rest === undefined ? [] : groups(rest);
    const all = rest === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
    if (all.length !== 8) return undefined;
    return all.flatMap((g) => [(parseInt(g, 16) >> 8) & 0xff, parseInt(g, 16) & 0xff]);
}

/**
 * Whether an address is one a download must not go to: private, loopback, link-local, unspecified, multicast, carrier-grade NAT, benchmarking, documentation, unique-local, and the
 * IPv6 forms (IPv4-translated, discard-only 100::/64 too) that carry an IPv4 address or hide one (IPv4-mapped in both spellings, IPv4-compatible, NAT64, 6to4, Teredo). An address that cannot be read is refused.
 */
export function isPrivateAddress(address: string): boolean {
    const bare = address.replace(/^\[|\]$/g, '').split('%')[0];
    if (isIP(bare) === 4) return privateV4(bare);
    const b = bytesOfV6(bare);
    if (!b) return true;
    const v4 = (at: number) => privateV4(`${b[at]}.${b[at + 1]}.${b[at + 2]}.${b[at + 3]}`);
    if (b.slice(0, 12).every((x) => x === 0)) return true; // ::, ::1 and the IPv4-compatible ::a.b.c.d
    if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return v4(12); // IPv4-mapped, dotted or hex
    if (b.slice(0, 8).every((x) => x === 0) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) return v4(12); // IPv4-translated ::ffff:0:a.b.c.d (RFC 2765)
    if (b[0] === 0x01 && b.slice(1, 8).every((x) => x === 0)) return true; // discard-only 100::/64
    if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return b.slice(4, 12).every((x) => x === 0) ? v4(12) : true; // NAT64 (the local-use 64:ff9b:1::/48 is refused)
    if (b[0] === 0x20 && b[1] === 0x02) return v4(2); // 6to4
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true; // Teredo
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // documentation
    return (b[0] & 0xfe) === 0xfc || b[0] === 0xff || (b[0] === 0xfe && ((b[1] & 0xc0) === 0x80 || (b[1] & 0xc0) === 0xc0));
}

/**
 * Whether Node would send an `https` request through a proxy named in the environment: `NODE_USE_ENV_PROXY`, or `--use-env-proxy` on the command line or in `NODE_OPTIONS`
 * (Node 24+), with `HTTPS_PROXY` set. The proxy resolves names itself, so the pinned-address check cannot be done.
 */
export function envProxyConfigured(env: NodeJS.ProcessEnv = process.env, execArgv: readonly string[] = process.execArgv): boolean {
    const on = /^(1|true|yes)$/i.test(env.NODE_USE_ENV_PROXY ?? '') || execArgv.some((a) => a === '--use-env-proxy') || /(^|\s)--use-env-proxy(\s|=|$)/.test(env.NODE_OPTIONS ?? '');
    return on && !!(env.HTTPS_PROXY || env.https_proxy);
}

/** A GET over `https` that resolves the host itself, refuses private addresses (unless `allowPrivate`) and connects to the address it checked, and never follows a redirect. */
function guardedGet(url: URL, signal: AbortSignal, allowPrivate: boolean): Promise<MarketplaceFetchResponse> {
    if (!allowPrivate && envProxyConfigured()) return Promise.reject(new ConsoleMarketplaceError(502, 'download refused: an environment proxy is configured, so the address cannot be checked'));
    return new Promise((resolveResponse, reject) => {
        const req = httpsRequest(
            url,
            {
                signal,
                headers: { 'User-Agent': 'qodalis-server' },
                lookup: (host, options, callback) => {
                    dnsLookup(host, { all: true }, (err, addresses) => {
                        if (err) return callback(err, '', 4);
                        const safe = allowPrivate ? addresses : addresses.filter((a) => !isPrivateAddress(a.address));
                        if (!safe.length || safe.length !== addresses.length) return callback(new ConsoleMarketplaceError(502, 'download refused: the host resolves to a private address'), '', 4);
                        if ((options as { all?: boolean }).all) (callback as unknown as (e: null, a: typeof safe) => void)(null, safe);
                        else callback(null, safe[0].address, safe[0].family);
                    });
                },
            },
            (res) => {
                const body = Readable.toWeb(res) as unknown as { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } };
                resolveResponse({
                    ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
                    status: res.statusCode ?? 0,
                    headers: { get: (name: string) => (res.headers[name.toLowerCase()] as string | undefined) ?? null },
                    body,
                    json: async () => undefined,
                    arrayBuffer: async () => new ArrayBuffer(0),
                } as unknown as MarketplaceFetchResponse);
            },
        );
        req.on('error', reject);
        req.end();
    });
}

// ------------------------------------------------------------------------ tarballs

/**
 * The files of an npm tarball (gzip'd ustar, with GNU long names and pax paths), at most `limit` bytes unpacked.
 * Only regular files; names as stored (`package/package.json`).
 */
export function readTarballFiles(tgz: Uint8Array, limit = 200 * 1024 * 1024): Map<string, Buffer> {
    const tar = gunzipSync(tgz, { maxOutputLength: limit });
    const files = new Map<string, Buffer>();
    const text = (start: number, length: number) => {
        const slice = tar.subarray(start, start + length);
        const end = slice.indexOf(0);
        return slice.subarray(0, end < 0 ? slice.length : end).toString('utf8');
    };
    let offset = 0;
    let nextName: string | undefined;
    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        if (header.every((b) => b === 0)) break;
        let name = text(offset, 100);
        const magic = text(offset + 257, 6);
        const prefix = magic.startsWith('ustar') ? text(offset + 345, 155) : '';
        if (prefix) name = `${prefix}/${name}`;
        const size = parseInt(text(offset + 124, 12).trim() || '0', 8);
        if (!Number.isFinite(size) || size < 0) throw new Error('invalid tarball');
        const type = String.fromCharCode(header[156] || 48);
        const start = offset + 512;
        const body = tar.subarray(start, start + size);
        if (type === 'L') {
            nextName = body.toString('utf8').replace(/\0+$/, '');
        } else if (type === 'x') {
            const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
            if (path) nextName = path[1];
        } else if (type === 'g') {
            // Global pax header: nothing needed
        } else {
            if (type === '0' || type === '\0' || type === '7') files.set(nextName ?? name, Buffer.from(body));
            nextName = undefined;
        }
        offset = start + Math.ceil(size / 512) * 512;
    }
    return files;
}

/**
 * The files of an npm tarball, every one under its single top folder (`package/`; some packages have another name,
 * `@types/uuid` has `uuid/`: npm strips the first folder whatever it is), with that folder. Throws 502
 * `invalid tarball` when it cannot be read, `invalid tarball: <name>` for a file outside the top folder:
 * `tarballPackageJson` reads `<top>/package.json` and `unpackTarball` writes the folder's content, so another top
 * folder could replace it.
 */
function tarballPackageFiles(tgz: Uint8Array, limit?: number): { files: Map<string, Buffer>; root: string } {
    let files: Map<string, Buffer>;
    try {
        files = readTarballFiles(tgz, limit);
    } catch {
        throw new ConsoleMarketplaceError(502, 'invalid tarball');
    }
    const first = files.keys().next().value as string | undefined;
    const slash = first?.indexOf('/') ?? -1;
    const root = first && slash > 0 ? first.slice(0, slash + 1) : 'package/';
    for (const name of files.keys()) {
        if (!name.startsWith(root)) throw new ConsoleMarketplaceError(502, `invalid tarball: ${name.slice(0, 200)} is outside ${root.slice(0, 200)}`);
    }
    return { files, root };
}

/** The `package.json` of an npm tarball (`package/package.json`). Throws when there is none or a file is outside its top folder. */
export function tarballPackageJson(tgz: Uint8Array): Record<string, unknown> {
    const { files, root } = tarballPackageFiles(tgz);
    const raw = files.get(`${root}package.json`);
    if (!raw) throw new ConsoleMarketplaceError(502, `invalid tarball: no ${root.slice(0, 200)}package.json`);
    try {
        return JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    } catch {
        throw new ConsoleMarketplaceError(502, 'invalid tarball: package.json is not JSON');
    }
}

/**
 * Writes an npm tarball's files into `dir` (the content of its top folder, `package/`; a file outside it refuses the
 * whole tarball before anything is written), each kept inside it. No scripts run.
 */
export async function unpackTarball(tgz: Uint8Array, dir: string): Promise<void> {
    const { files, root: top } = tarballPackageFiles(tgz);
    const root = resolve(dir);
    const targets: Array<[string, Buffer]> = [];
    for (const [name, content] of files) {
        const relative = name.slice(top.length);
        if (!relative) continue;
        const path = resolve(root, relative);
        if (!path.startsWith(root + sep)) throw new ConsoleMarketplaceError(502, `invalid tarball: ${name}`);
        targets.push([path, content]);
    }
    for (const [path, content] of targets) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content);
    }
}

// ------------------------------------------------------------------------ the service

/** A plan with nothing in it. */
function emptyPlan(action: ServerPluginPlan['action'], name: string, version: string | null): ServerPluginPlan {
    return { action, ok: true, plugin: { name, version }, install: [], update: [], satisfied: [], optional: [], capabilities: [], conflicts: [], dependents: [] };
}

/** The platforms of an item: `{ node: {...}, python: {...} }` from either form. */
function platformsOf(item: MarketplaceServerItem): Record<string, MarketplaceServerPlatform> {
    const out: Record<string, MarketplaceServerPlatform> = {};
    const raw = item.platforms;
    if (Array.isArray(raw)) {
        for (const p of raw) if (p && typeof p.platform === 'string' && typeof p.package === 'string') out[p.platform] = p;
    } else if (raw && typeof raw === 'object') {
        for (const [key, p] of Object.entries(raw)) if (p && typeof p === 'object' && typeof (p as MarketplaceServerPlatform).package === 'string') out[key] = p as MarketplaceServerPlatform;
    }
    return out;
}

/** This platform's versions: the plugin's flat list (each with its `platform`), else the platform's own `versions`. */
function platformVersions(item: MarketplaceServerItem, p: MarketplaceServerPlatform): MarketplaceServerVersion[] | undefined {
    if (Array.isArray(item.versions)) return item.versions.filter((v) => v && (v.platform ?? SERVER_PLUGIN_PLATFORM) === SERVER_PLUGIN_PLATFORM);
    return Array.isArray(p.versions) ? p.versions : undefined;
}

/** The listed versions of this platform, newest first (its `latest` alone when no versions are given: a list item). */
function listedVersions(item: MarketplaceServerItem, p: MarketplaceServerPlatform): MarketplaceServerVersion[] {
    const versions = platformVersions(item, p) ?? (p.latest ? [{ version: p.latest, status: 'listed', serverRange: p.serverRange }] : []);
    return versions.filter((v) => v && isVersion(v.version) && (v.status ?? 'listed') === 'listed').sort((a, b) => compareConsolePluginVersions(b.version, a.version));
}

/**
 * A list item without the marketplace's view of the platform it was asked for (another one's, or none): its `latest`,
 * `version`, `compatible`, `reason` and runtime flags, so this server's annotation comes from its own package only.
 */
function withoutPlatformView(item: MarketplaceServerItem): MarketplaceServerItem {
    const { latest: _l, version: _v, compatible: _c, reason: _r, autoInstall: _a, autoInstallReason: _ar, autoInstallDerived: _ad, needsConfiguration: _n, ...rest } = item;
    return rest as MarketplaceServerItem;
}

/** Loaded in this process (registered, or waiting for its settings or its dependencies). */
function isRunning(s: QdServerPluginState): boolean {
    return s.status === 'loaded' || s.status === 'needs-configuration' || s.status === 'needs-dependencies';
}

/** `before:*` -> `*`. */
const rangeOf = (value: string) => (value.startsWith('before:') ? value.slice('before:'.length) : value).trim() || '*';

/** Whether the plugin runs without the host's code: the version's, else the platform's, else the item's `autoInstall`. */
function autoInstallOf(item: MarketplaceServerItem, p: MarketplaceServerPlatform | undefined, v?: MarketplaceServerVersion): { autoInstall: boolean; reason?: string } {
    for (const source of [v, p, item]) {
        if (source && typeof source.autoInstall === 'boolean') {
            return source.autoInstall ? { autoInstall: true } : { autoInstall: false, ...(typeof source.autoInstallReason === 'string' ? { reason: source.autoInstallReason } : {}) };
        }
    }
    return { autoInstall: true };
}

/**
 * Server plugins from the marketplace (`kind=server`), the package of this server's platform only (`node`): browses
 * them, installs, updates and removes packages in `<dataDir>/server-plugins/node_modules` (the tarball downloaded and
 * checked against the npm record's sha512 and the marketplace's, its dependencies the marketplace's pins or what the host
 * trusts, each checked too, the server's own packages shared; unpacked by the server, no install scripts), records them
 * in `installed.json` and marks a restart as required: they are loaded at the next start.
 */
export class ServerPluginMarketplace {
    readonly url: string;
    readonly install: ConsoleInstallPolicy;
    readonly npmRegistry: string;
    private readonly fetchFn: MarketplaceFetch;
    /** No fetch was passed: downloads for other plugins go out through a guarded `https` request (the address is checked when it is resolved, and that address is the one connected to). A passed fetch is used as it is. */
    private readonly realNetwork: boolean;
    private readonly timeoutMs: number;
    /** The whole of one download (every hop and the body); `downloadTimeoutMs` of the options, else the longer of the request timeout and 60 s. */
    private readonly downloadDeadlineMs: number;
    readonly trustedDependencies: readonly string[];
    private readonly downloadHosts: Set<string>;
    private readonly hostPackageVersion: (name: string) => string | undefined;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        options: ServerPluginMarketplaceOptions,
        private readonly deps: ServerPluginMarketplaceDeps,
    ) {
        const url = (options.url ?? DEFAULT_MARKETPLACE_URL).trim().replace(/\/+$/, '');
        if (!/^https?:\/\/[^/\s]+/i.test(url)) throw new Error(`invalid plugin store url: ${options.url}`);
        const install = options.install ?? 'verified';
        if (!['verified', 'listed', 'off'].includes(install)) throw new Error(`invalid plugin store install policy: ${install}`);
        const registry = (options.npmRegistry ?? DEFAULT_NPM_REGISTRY).trim().replace(/\/+$/, '');
        if (!/^https?:\/\/[^/\s]+/i.test(registry)) throw new Error(`invalid npm registry: ${options.npmRegistry}`);
        const fetchFn = options.fetch ?? (globalThis as { fetch?: MarketplaceFetch }).fetch;
        if (!fetchFn) throw new Error('no fetch available: pass marketplace.fetch');
        this.url = url;
        this.install = install;
        this.npmRegistry = registry;
        this.fetchFn = fetchFn;
        this.realNetwork = !options.fetch;
        this.timeoutMs = options.timeoutMs ?? 15_000;
        this.downloadDeadlineMs = options.downloadTimeoutMs ?? Math.max(this.timeoutMs, 60_000);
        this.trustedDependencies = (options.trustedDependencies ?? []).filter((t) => typeof t === 'string' && t.trim());
        this.hostPackageVersion = options.hostPackageVersion ?? defaultHostPackageVersion;
        this.downloadHosts = new Set([new URL(url).host, new URL(registry).host, ...(options.downloadHosts ?? [])].map((h) => h.toLowerCase()));
    }

    /**
     * What other plugins use of the Plugin store's client (the site plugin's themes): its public API, the downloads under the same rules as a server plugin's (an address on the
     * store's, the npm registry's or a configured host, `https` unless the store itself is `http`; the size capped while it is read) and the tarball reader. The one client: the
     * address, the fetch, the timeouts and the install policy are the admin plugin's `setMarketplace`.
     */
    storeApi(): PluginStoreApi {
        return {
            url: this.url,
            install: this.install,
            json: (path) => this.getJson(`${this.url}${MARKETPLACE_API_PATH}${path}`),
            download: (url, maxBytes, options) => this.downloadFrom(url, maxBytes, options?.extraHosts),
            integrity: sha512Integrity,
            unpack: (bytes, maxBytes) => {
                // The one strict reader (npm-tarball.ts, a byte-for-byte copy of the store's), used for theme installs: whatever it is open to interpretation about, it refuses
                return { root: 'package/', files: readNpmTarball(Buffer.from(bytes), { maxInflatedBytes: maxBytes }) };
            },
        };
    }

    /** The running server's version (`@qodalis/server-node`). */
    get serverVersion(): string | null {
        return this.deps.installedPlugins().find((p) => p.id === SERVER_CORE_PACKAGE)?.version ?? null;
    }

    /** `GET /`: the marketplace, the policy, this platform and the server's version. */
    info(): { marketplaceUrl: string; install: ConsoleInstallPolicy; platform: string; serverVersion: string | null; enabled: boolean } {
        return { marketplaceUrl: this.url, install: this.install, platform: SERVER_PLUGIN_PLATFORM, serverVersion: this.serverVersion, enabled: this.deps.plugins.enabled };
    }

    // ---------------------------------------------------------------- browsing

    /**
     * `GET /plugins`: the marketplace's server plugins, annotated for this server. `platform`: `this` (default) the ones
     * with a package for this server's platform, checked against this server's version; `all` every server plugin; or
     * `node`, `python`, `dotnet`, passed on to the marketplace. Plugins without a package for this platform are listed
     * but not installable (`not available for node`), also when the marketplace ignores the filter.
     */
    async search(params: { query?: string; page?: number; pageSize?: number; platform?: string } = {}): Promise<{ items: Array<MarketplaceServerItem & ServerPluginAnnotations>; total: number; page: number; pageSize: number }> {
        const filter = params.platform === undefined || params.platform === '' ? 'this' : params.platform;
        if (!SERVER_PLUGIN_PLATFORM_FILTERS.includes(filter)) throw new ConsoleMarketplaceError(400, `invalid platform: ${filter} (${SERVER_PLUGIN_PLATFORM_FILTERS.join(', ')})`);
        const platform = filter === 'this' ? SERVER_PLUGIN_PLATFORM : filter === 'all' ? null : filter;
        // The marketplace's view of an item (latest, compatible, reason, autoInstall) is this server's only when it was asked for this platform
        const ownView = platform === SERVER_PLUGIN_PLATFORM;
        const qs = ownView ? this.platformQuery() : new URLSearchParams({ kind: 'server', ...(platform ? { platform } : {}) });
        if (params.query?.trim()) qs.set('query', params.query.trim().slice(0, 200));
        if (params.page !== undefined) qs.set('page', String(params.page));
        if (params.pageSize !== undefined) qs.set('pageSize', String(params.pageSize));
        const body = (await this.lists.read(`search:${qs}`, () => this.getJson(`${this.url}${MARKETPLACE_API_PATH}/plugins?${qs}`))) as { items?: unknown; total?: unknown; page?: unknown; pageSize?: unknown } | undefined;
        if (!body || !Array.isArray(body.items)) throw new ConsoleMarketplaceError(502, 'plugin store unreachable');
        const all = body.items as MarketplaceServerItem[];
        const items = all.filter((i) => i && isValidServerPluginName(i.name) && i.kind === 'server');
        const filtered = items.length === all.length;
        return {
            items: items.map((item) => ({ ...item, ...this.annotate(ownView ? item : withoutPlatformView(item)) })),
            total: filtered && typeof body.total === 'number' ? body.total : items.length,
            page: typeof body.page === 'number' ? body.page : (params.page ?? 1),
            pageSize: typeof body.pageSize === 'number' ? body.pageSize : (params.pageSize ?? items.length),
        };
    }

    /** `kind=server&platform=node&serverVersion=<this server's>`. */
    private platformQuery(): URLSearchParams {
        const qs = new URLSearchParams({ kind: 'server', platform: SERVER_PLUGIN_PLATFORM });
        const server = this.serverVersion;
        if (server) qs.set('serverVersion', server);
        return qs;
    }

    /**
     * `GET /plugins/{name}`: one plugin with its platforms and versions (this platform's annotated with `allowed` and
     * `blockedReason`). Whether it installs without the host's code comes from its newest Node package's `qodalis`
     * block on the npm registry (the marketplace does not index `autoInstall`).
     */
    async details(name: string): Promise<MarketplaceServerItem & ServerPluginAnnotations> {
        let plugin = await this.lists.read(`details:${name}`, () => this.fetchPlugin(name));
        const own = platformsOf(plugin)[SERVER_PLUGIN_PLATFORM];
        const newest = own ? listedVersions(plugin, own)[0] : undefined;
        if (own && newest && typeof plugin.autoInstall !== 'boolean') {
            const manifest = await this.npmManifest(own.package, newest.version).catch(() => undefined);
            const q = manifest?.qodalis as { autoInstall?: unknown; autoInstallReason?: unknown } | undefined;
            if (q?.autoInstall === false) {
                plugin = { ...plugin, autoInstall: false, ...(typeof q.autoInstallReason === 'string' ? { autoInstallReason: q.autoInstallReason } : {}) };
            }
        }
        const versions = Array.isArray(plugin.versions)
            ? plugin.versions.map((v) => {
                  if (!own || (v.platform ?? SERVER_PLUGIN_PLATFORM) !== SERVER_PLUGIN_PLATFORM) return v;
                  const reason = this.versionBlockedReason(plugin, own, v);
                  return { ...v, allowed: !reason, ...(reason ? { blockedReason: reason } : {}) };
              })
            : plugin.versions;
        return { ...plugin, ...(versions ? { versions } : {}), ...this.annotate(plugin) };
    }

    /** The npm registry's record of one version (its package.json with `dist`); undefined for a 404. */
    private async npmManifest(pkgName: string, version: string): Promise<(Record<string, unknown> & { dist?: { tarball?: unknown; integrity?: unknown } }) | undefined> {
        return (await this.getJson(`${this.npmRegistry}/${pkgName.replace('/', '%2f')}/${encodeURIComponent(version)}`)) as
            | (Record<string, unknown> & { dist?: { tarball?: unknown; integrity?: unknown } })
            | undefined;
    }

    /** The package as the host adds it in its code (listed among the installed plugins, not from the marketplace). */
    private addedInCode(pkg: string): QdInstalledPlugin | undefined {
        return this.deps.installedPlugins().find((p) => p.id === pkg && p.source !== 'marketplace');
    }

    private annotate(item: MarketplaceServerItem): ServerPluginAnnotations {
        const platforms = platformsOf(item);
        const own = platforms[SERVER_PLUGIN_PLATFORM];
        const record = this.recordOf(item.name);
        const otherPlatforms = Object.keys(platforms).filter((p) => p !== SERVER_PLUGIN_PLATFORM);
        const auto = autoInstallOf(item, own);
        let platform: ServerPluginAnnotations['platform'] = null;
        if (own && !platformVersions(item, own)) {
            // A list item: the marketplace says whether it runs here (it was given this server's version)
            const compatible = item.compatible !== false;
            const latest = typeof item.latest === 'string' ? item.latest : compatible && typeof own.latest === 'string' ? own.latest : null;
            platform = {
                package: own.package,
                latest,
                installed: record?.version ?? null,
                compatible,
                ...(compatible ? {} : { reason: typeof item.reason === 'string' ? item.reason : 'not compatible with this server' }),
            };
        } else if (own) {
            const listed = listedVersions(item, own);
            const server = this.serverVersion;
            const fitting = listed.find((v) => !server || satisfiesServerRange(server, v.serverRange ?? own.serverRange));
            const compatible = !!fitting;
            const range = listed[0]?.serverRange ?? own.serverRange;
            platform = {
                package: own.package,
                latest: fitting?.version ?? null,
                installed: record?.version ?? null,
                compatible,
                ...(compatible ? {} : { reason: listed.length ? `needs server ${range} (this server has ${server})` : `no listed version for ${SERVER_PLUGIN_PLATFORM}` }),
            };
        }
        const blockedReason = this.blockedReason(item, own, platform, auto);
        const code = !record && own ? this.addedInCode(own.package) : undefined;
        const installed: ServerPluginAnnotations['installed'] = record
            ? { version: record.version, source: 'marketplace' }
            : code
              ? { version: code.version && isVersion(code.version) ? code.version : null, source: 'code' }
              : null;
        return {
            platform,
            otherPlatforms,
            autoInstall: auto.autoInstall,
            ...(auto.reason ? { autoInstallReason: auto.reason } : {}),
            installed,
            updateAvailable: !!installed?.version && !!platform?.latest && isVersion(platform.latest) && compareConsolePluginVersions(platform.latest, installed.version) > 0,
            allowed: !blockedReason,
            ...(blockedReason ? { blockedReason } : {}),
        };
    }

    /** `install disabled`, `unverified publisher`, `not available for node`, `needs setup in code`, `needs @qodalis/server-node <range>`. */
    private blockedReason(
        item: MarketplaceServerItem,
        own: MarketplaceServerPlatform | undefined,
        platform: ServerPluginAnnotations['platform'],
        auto: { autoInstall: boolean; reason?: string },
    ): string | undefined {
        if (!this.deps.plugins.enabled) return 'server plugins disabled';
        if (this.install === 'off') return 'install disabled';
        if (this.install === 'verified' && item.publisher?.verified !== true) return 'unverified publisher';
        if (!own) return `not available for ${SERVER_PLUGIN_PLATFORM}`;
        if (!auto.autoInstall) return 'needs setup in code';
        if (platform && !platform.compatible) return platform.reason;
        return undefined;
    }

    private versionBlockedReason(plugin: MarketplaceServerItem, own: MarketplaceServerPlatform, v: MarketplaceServerVersion): string | undefined {
        const auto = autoInstallOf(plugin, own, v);
        const server = this.serverVersion;
        const compatible = !server || satisfiesServerRange(server, v.serverRange ?? own.serverRange);
        const reason = this.blockedReason(plugin, own, compatible ? null : { package: own.package, latest: null, installed: null, compatible, reason: `needs server ${v.serverRange ?? own.serverRange} (this server has ${server})` }, auto);
        if (reason) return reason;
        if ((v.status ?? 'listed') !== 'listed') return `version ${v.status}`;
        return undefined;
    }

    /** The kept answers of the lists and details (see {@link StoreListCache}); `search` and `details` only, installs ask the store. */
    readonly lists = new StoreListCache('server');

    private async getJson(url: string): Promise<unknown> {
        let res: MarketplaceFetchResponse;
        try {
            // the store's answers decide what is trusted: they are never followed to another address (a redirect, to plain http above all, is an error)
            res = await this.fetchFn(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs), ...(url.startsWith(this.url) ? { redirect: 'error' as const } : {}) });
        } catch {
            throw new ConsoleMarketplaceError(502, url.startsWith(this.url) ? 'plugin store unreachable' : 'npm registry unreachable');
        }
        if (res.status === 404) return undefined;
        if (!res.ok) throw new ConsoleMarketplaceError(502, url.startsWith(this.url) ? 'plugin store unreachable' : 'npm registry unreachable');
        try {
            return await res.json();
        } catch {
            throw new ConsoleMarketplaceError(502, url.startsWith(this.url) ? 'plugin store unreachable' : 'npm registry unreachable');
        }
    }

    private async fetchPlugin(name: string): Promise<MarketplaceServerItem> {
        if (!isValidServerPluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid plugin name');
        const plugin = (await this.getJson(`${this.url}${MARKETPLACE_API_PATH}/plugins/${encodeURIComponent(name)}?${this.platformQuery()}`)) as MarketplaceServerItem | undefined;
        if (!plugin || typeof plugin !== 'object') throw new ConsoleMarketplaceError(404, `plugin not found: ${name}`);
        if (plugin.name !== name) throw new ConsoleMarketplaceError(502, 'plugin store unreachable');
        return plugin;
    }

    // ---------------------------------------------------------------- installed

    /** The installed list (`installed.json`): the update checker compares its versions after a change. */
    installedRecords(): QdServerPluginRecord[] {
        return this.deps.plugins.records();
    }

    private recordOf(name: string): QdServerPluginRecord | undefined {
        return this.deps.plugins.records().find((r) => r.name === name);
    }

    private loadedOf(name: string): QdServerPluginState | undefined {
        return this.deps.plugins.states().find((s) => s.source !== 'code' && s.name === name && isRunning(s));
    }

    /** One installed plugin with how it runs in this process. */
    view(record: QdServerPluginRecord): InstalledServerPlugin {
        const state = this.deps.plugins.states().find((s) => s.source !== 'code' && s.name === record.name);
        const running = !!state && isRunning(state);
        const loaded = running ? state!.version : null;
        let status: InstalledServerPlugin['status'];
        let error = record.error;
        let missing: string[] | undefined;
        let dependencies: QdPluginDependencyState[] | undefined;
        if (loaded === record.version) {
            status = state!.status as 'loaded' | 'needs-configuration' | 'needs-dependencies';
            if (status === 'needs-configuration') missing = state!.missing ?? record.missing ?? [];
            dependencies = state!.dependencies;
        } else if (state && state.version === record.version) {
            status = state.status as InstalledServerPlugin['status'];
            error = state.error ?? error;
        } else status = 'pending';
        const settings = (state?.version === record.version ? state.settings : undefined) ?? record.settings;
        if (!dependencies && record.unmetDependencies?.length) dependencies = record.unmetDependencies;
        const declared = { ...pluginDependencyFields(normalizePluginDependencies(record)), ...pluginCapabilityFields(normalizePluginCapabilities(record)) };
        const dependents = this.dependentsOf(record.name).map((d) => d.name);
        return {
            name: record.name,
            package: record.package,
            version: record.version,
            title: record.title ?? record.name,
            icon: record.icon ?? null,
            description: record.description ?? null,
            installedAt: record.installedAt,
            installedBy: record.installedBy,
            status,
            loadedVersion: loaded,
            ...(error && status !== 'loaded' && status !== 'pending' && status !== 'needs-configuration' ? { error } : {}),
            ...(missing ? { missing: [...missing] } : {}),
            ...(settings ? { settings } : {}),
            ...declared,
            ...(dependencies?.length ? { dependencies: dependencies.map((d) => ({ ...d })) } : {}),
            ...(dependents.length ? { dependents } : {}),
            ...(record.auto ? { auto: true as const } : {}),
            ...(record.setup ? { setup: record.setup.state } : {}),
        };
    }

    /** Runs a change of the installed list after the changes in progress, one at a time (the setup wizard's state shares it with installs). */
    runExclusive<T>(fn: () => Promise<T>): Promise<T> {
        return this.exclusive(fn);
    }

    /** The installed record of a plugin. */
    installedRecord(name: string): QdServerPluginRecord | undefined {
        return this.recordOf(name);
    }

    /** The `qodalis` block of an installed package's package.json (read from disk, so it is there before the plugin ever loads); undefined when unreadable. */
    packageManifest(record: QdServerPluginRecord): Record<string, unknown> | undefined {
        try {
            const pkg = JSON.parse(readFileSync(join(this.packageDir(record.package), 'package.json'), 'utf8')) as { qodalis?: unknown };
            return pkg.qodalis && typeof pkg.qodalis === 'object' ? (pkg.qodalis as Record<string, unknown>) : undefined;
        } catch {
            return undefined;
        }
    }

    /** The server's runtime plugins (the installed list, what this process loaded, the kept setup answers). */
    get serverPlugins(): IQdServerPlugins {
        return this.deps.plugins;
    }

    /** What this process loaded for an installed plugin (whatever its status), undefined when it did not load it. */
    loadedState(name: string): QdServerPluginState | undefined {
        return this.deps.plugins.states().find((s) => s.source !== 'code' && s.name === name && isRunning(s));
    }

    /** True when the installed list differs from what this process runs for the plugin (a restart brings it in). */
    restartPendingFor(name: string): boolean {
        return this.restartPending(name);
    }

    /** What the audit log and the event stream record for a plugin's setup (never a value). */
    async auditSetup(actor: ConsoleMarketplaceActor, record: QdServerPluginRecord, properties: Record<string, unknown>, details: string): Promise<void> {
        const sink = this.deps.audit?.();
        if (!sink) return;
        try {
            await sink({
                timestamp: Date.now(),
                event: 'server.plugin.setup',
                username: actor.userName,
                ...(actor.userId ? { userId: actor.userId, actorId: actor.userId } : {}),
                actor: actor.userName,
                target: record.name,
                details,
                properties: { name: record.name, package: record.package, version: record.version, ...properties },
            });
        } catch (err) {
            console.error('[qd-admin] audit of a server plugin setup failed:', (err as Error)?.message ?? err);
        }
    }

    /** Removes the kept setup answers of a plugin and every `setup:<id>:*` secret in the vault. */
    private async forgetSetup(name: string): Promise<void> {
        try {
            await this.deps.plugins.setupAnswers?.delete(name);
            const secrets = this.deps.secrets?.();
            if (secrets) {
                const prefix = qdPluginSetupSecretPrefix(name);
                const { items } = await secrets.list({ owner: name, size: 200 });
                for (const item of items) if (item.name.startsWith(prefix)) await secrets.delete(item.name);
            }
        } catch (err) {
            console.error('[qd-admin] removing the setup answers of a plugin failed:', (err as Error)?.message ?? err);
        }
    }

    /** `GET /installed`: the installed plugins, then the removed ones still running; `updateAvailable` when the marketplace answers. */
    async installed(options: { checkUpdates?: boolean } = {}): Promise<InstalledServerPlugin[]> {
        const records = this.deps.plugins.records();
        const views = records.map((r) => this.view(r));
        for (const s of this.deps.plugins.states()) {
            if (s.source === 'code' || !isRunning(s) || records.some((r) => r.name === s.name)) continue;
            views.push({ name: s.name, package: s.package, version: s.version, title: s.name, icon: null, description: null, installedAt: '', installedBy: '', status: 'removed', loadedVersion: s.version });
        }
        if (!options.checkUpdates) return views;
        return Promise.all(
            views.map(async (v) => {
                if (v.status === 'removed') return v;
                try {
                    const latest = this.annotate(await this.fetchPlugin(v.name)).platform?.latest;
                    return { ...v, updateAvailable: !!latest && isVersion(latest) && compareConsolePluginVersions(latest, v.version) > 0 };
                } catch {
                    return v;
                }
            }),
        );
    }

    // ---------------------------------------------------------------- changes

    /**
     * `POST /installed`: installs this platform's package of `name` (the newest compatible version, or `version`), with
     * the plugins it requires first (the plan's `install` and `update`, dependencies before dependents; `dependencies:
     * false` installs it alone, it then shows `needs-dependencies`). A conflict refuses everything (409
     * `dependency-conflict` with the plan); a failure stops there and says what was installed (`installed`).
     */
    installPlugin(name: unknown, version: unknown, actor: ConsoleMarketplaceActor, options: { dependencies?: boolean } = {}): Promise<ServerPluginChangeResult> {
        return this.exclusive(async () => {
            const { plugin, own, target } = await this.prepare(name, version);
            const existing = this.recordOf(plugin.name);
            if (existing) throw new ConsoleMarketplaceError(409, `already installed: ${plugin.name}@${existing.version}`);
            const installed: Array<{ name: string; version: string }> = [];
            if (options.dependencies !== false) {
                const { plan, steps } = await this.planChange('install', plugin, own, target);
                if (!plan.ok) throw new ConsoleMarketplaceError(409, `dependency conflict: ${plan.conflicts.map((c) => c.message).join('; ')}`, undefined, { code: 'dependency-conflict', plan });
                await this.runSteps(steps, actor, installed);
            }
            const record = await this.installPackage(plugin, own, target, actor);
            const records = this.deps.plugins.records().filter((r) => r.name !== record.name);
            await this.deps.plugins.save([...records, record]);
            const restartRequired = this.syncRestart(record.name, `Install ${record.name} ${record.version}`);
            await this.changed('install', record, actor);
            installed.push({ name: record.name, version: record.version });
            return { ...this.view(record), restartRequired, installed };
        });
    }

    /**
     * `PUT /installed/{name}`: updates to `version` (default: the newest compatible one), with what the new version
     * requires first; `changed: false` when it already is. Refused (409 `breaks-dependents` with the plan) when an
     * installed plugin requires a range the new version leaves, unless `force`.
     */
    updatePlugin(name: unknown, version: unknown, actor: ConsoleMarketplaceActor, options: { force?: boolean } = {}): Promise<ServerPluginChangeResult> {
        return this.exclusive(async () => {
            if (!isValidServerPluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid plugin name');
            const current = this.recordOf(name);
            if (!current) throw new ConsoleMarketplaceError(404, `not installed: ${name}`);
            const { plugin, own, target } = await this.prepare(name, version);
            if (own.package !== current.package) throw new ConsoleMarketplaceError(409, `the plugin store's package is ${own.package}, ${current.package} is installed: remove it first`);
            if (target.version === current.version) {
                return { ...this.view(current), restartRequired: this.restartPending(current.name), changed: false, previousVersion: current.version };
            }
            const { plan, steps } = await this.planChange('update', plugin, own, target);
            const breaks = plan.conflicts.filter((c) => c.reason === 'breaks-dependent');
            const others = plan.conflicts.filter((c) => c.reason !== 'breaks-dependent');
            if (others.length) throw new ConsoleMarketplaceError(409, `dependency conflict: ${others.map((c) => c.message).join('; ')}`, undefined, { code: 'dependency-conflict', plan });
            if (breaks.length && !options.force) {
                throw new ConsoleMarketplaceError(409, `breaks dependents: ${breaks.map((c) => c.message).join('; ')} (force to update anyway)`, undefined, { code: 'breaks-dependents', plan });
            }
            const installed: Array<{ name: string; version: string }> = [];
            await this.runSteps(steps, actor, installed);
            const record = await this.installPackage(plugin, own, target, actor);
            if (current.auto) record.auto = true;
            // Updating keeps where the wizard stands (a new version that asks for more shows `needs-configuration`, the wizard reopens by hand)
            if (current.setup) record.setup = current.setup;
            else delete record.setup;
            await rm(this.tarballPath(current.package, current.version), { force: true });
            await this.deps.plugins.save(this.deps.plugins.records().map((r) => (r.name === record.name ? record : r)));
            const restartRequired = this.syncRestart(record.name, `Update ${record.name} ${current.version} -> ${record.version}`);
            await this.changed('update', record, actor, current.version);
            installed.push({ name: record.name, version: record.version });
            return { ...this.view(record), restartRequired, changed: true, previousVersion: current.version, installed };
        });
    }

    /**
     * `DELETE /installed/{name}`: uninstalls the package; it keeps running until a restart. Refused (409
     * `has-dependents` with them) while installed or loaded plugins require it, unless `force`.
     */
    removePlugin(name: unknown, actor: ConsoleMarketplaceActor, options: { force?: boolean } = {}): Promise<ServerPluginChangeResult> {
        return this.exclusive(async () => {
            if (!isValidServerPluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid plugin name');
            if (!this.deps.plugins.enabled) throw new ConsoleMarketplaceError(403, 'server plugins disabled');
            const current = this.recordOf(name);
            if (!current) throw new ConsoleMarketplaceError(404, `not installed: ${name}`);
            const dependents = this.dependentsOf(current.name);
            if (dependents.length && !options.force) {
                throw new ConsoleMarketplaceError(409, `has dependents: ${dependents.map((d) => d.name).join(', ')} require ${current.name} (force to remove it anyway)`, undefined, {
                    code: 'has-dependents',
                    dependents,
                });
            }
            await rm(this.packageDir(current.package), { recursive: true, force: true });
            await rm(this.tarballPath(current.package, current.version), { force: true });
            await this.deps.plugins.save(this.deps.plugins.records().filter((r) => r.name !== current.name));
            await this.forgetSetup(current.name);
            const restartRequired = this.syncRestart(current.name, `Remove ${current.name} ${current.version}`);
            await this.changed('remove', current, actor);
            const view = this.view(current);
            const loaded = this.loadedOf(current.name);
            return { ...view, status: loaded ? 'removed' : view.status, restartRequired };
        });
    }

    // ---------------------------------------------------------------- dependencies

    /**
     * `GET /plan`: what installing (`install`), updating (`update`) or removing (`remove`) a plugin does to the others:
     * the plugins installed or updated with it, those already there, the conflicts, its dependents.
     */
    async plan(action: unknown, name: unknown, version?: unknown): Promise<ServerPluginPlan> {
        if (action !== 'install' && action !== 'update' && action !== 'remove') throw new ConsoleMarketplaceError(400, 'invalid action (install, update, remove)');
        if (!isValidServerPluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid plugin name');
        if (action === 'remove') {
            const current = this.recordOf(name);
            if (!current) throw new ConsoleMarketplaceError(404, `not installed: ${name}`);
            const dependents = this.dependentsOf(current.name);
            return { ...emptyPlan('remove', current.name, current.version), ok: dependents.length === 0, dependents };
        }
        if (action === 'update' && !this.recordOf(name)) throw new ConsoleMarketplaceError(404, `not installed: ${name}`);
        const { plugin, own, target } = await this.prepare(name, version === '' ? undefined : version);
        return (await this.planChange(action, plugin, own, target)).plan;
    }

    /** What is on this server for the dependencies: the installed records, the plugins added in code, the host's packages. */
    private present(): Map<string, PresentPlugin> {
        const present = new Map<string, PresentPlugin>();
        const add = (p: PresentPlugin) => {
            if (!present.has(p.name)) present.set(p.name, p);
        };
        for (const r of this.deps.plugins.records()) add({ name: r.name, package: r.package, version: r.version, source: 'marketplace', dependencies: normalizePluginDependencies(r) });
        const states = this.deps.plugins.states();
        for (const s of states) if (s.source === 'code') add({ name: s.name, package: s.package, version: s.version, source: 'code', dependencies: normalizePluginDependencies(s) });
        const entryPackages = new Set(states.map((s) => s.package));
        for (const p of this.deps.installedPlugins()) {
            if (p.source === 'marketplace' || entryPackages.has(p.id)) continue;
            add({ name: pluginIdOfPackage(p.id), package: p.id, version: p.version ?? null, source: 'host', dependencies: normalizePluginDependencies({}) });
        }
        return present;
    }

    /**
     * The installed or loaded plugins that hard-require `name`: by id, or through a capability no other plugin
     * present provides.
     */
    dependentsOf(name: string, present = this.present()): Array<{ name: string; version?: string; range: string }> {
        const out: Array<{ name: string; version?: string; range: string }> = [];
        const version = (p: PresentPlugin) => (p.version ? { version: p.version } : {});
        const providers = (cap: string) => [...present.values()].filter((p) => p.name === cap || p.dependencies.provides.includes(cap)).map((p) => p.name);
        for (const p of present.values()) {
            if (p.name === name) continue;
            const required = p.dependencies.requires[name];
            if (required !== undefined) {
                out.push({ name: p.name, ...version(p), range: rangeOf(required) });
                continue;
            }
            const only = p.dependencies.requiresCapability.find((cap) => {
                const by = providers(cap).filter((id) => id !== p.name);
                return by.length === 1 && by[0] === name;
            });
            if (only) out.push({ name: p.name, ...version(p), range: '*' });
        }
        return out;
    }

    /**
     * The plan of installing or updating `plugin` at `target`: depth first through what it requires (a plugin present
     * and in range is satisfied; one installed from the marketplace and out of range is updated to the newest version
     * in the range and its dependents' ranges; an absent one is installed at the newest version in range the server can
     * install; the host's own out of range, an unknown plugin, a capability nobody present provides are conflicts).
     * `steps`: the installs and updates in order, dependencies first.
     */
    private async planChange(
        action: 'install' | 'update',
        plugin: MarketplaceServerItem,
        own: MarketplaceServerPlatform,
        target: MarketplaceServerVersion,
    ): Promise<{ plan: ServerPluginPlan; steps: PlanStep[] }> {
        const plan = emptyPlan(action, plugin.name, target.version);
        const declaredCapabilities = normalizePluginCapabilities(target);
        if (declaredCapabilities.length) plan.plugin.capabilities = declaredCapabilities;
        const steps: PlanStep[] = [];
        const present = this.present();
        // What will be there once the plan is carried out: id -> version and dependencies
        const planned = new Map<string, { version: string; dependencies: QdPluginDependencies; step?: PlanStep }>();
        planned.set(plugin.name, { version: target.version, dependencies: normalizePluginDependencies(target) });
        const conflict = (c: ServerPluginPlanConflict) => {
            if (!plan.conflicts.some((x) => x.id === c.id && x.reason === c.reason && x.kind === c.kind)) plan.conflicts.push(c);
            else if (c.requiredBy) {
                const x = plan.conflicts.find((y) => y.id === c.id && y.reason === c.reason && y.kind === c.kind)!;
                x.requiredBy = [...new Set([...(x.requiredBy ?? []), ...c.requiredBy])];
            }
        };
        const versionOf = (id: string) => planned.get(id)?.version ?? present.get(id)?.version ?? undefined;
        const provides = (id: string, cap: string) => id === cap || (planned.get(id)?.dependencies ?? present.get(id)?.dependencies)?.provides.includes(cap) === true;

        const visit = async (from: string, dependencies: QdPluginDependencies): Promise<void> => {
            for (const entry of pluginDependencyEntries(from, dependencies)) {
                if (entry.kind === 'optional') {
                    if (!plan.optional.some((o) => o.name === entry.id)) {
                        const version = versionOf(entry.id);
                        plan.optional.push({ name: entry.id, range: entry.range, installed: version !== undefined, ...(version ? { version } : {}) });
                    }
                    continue;
                }
                if (entry.invalid) {
                    conflict({ id: entry.id, kind: entry.kind === 'capability' ? 'capability' : 'requires', reason: 'invalid', message: `${from}: ${entry.invalid}`, requiredBy: [from] });
                    continue;
                }
                if (entry.kind === 'capability') {
                    const by = [...new Set([...present.keys(), ...planned.keys()])].filter((id) => id !== from && provides(id, entry.id));
                    if (by.length) {
                        const known = plan.capabilities.find((c) => c.capability === entry.id);
                        if (known) known.providedBy = [...new Set([...known.providedBy, ...by])];
                        else plan.capabilities.push({ capability: entry.id, providedBy: by });
                        continue;
                    }
                    const offered = await this.capabilityProviders(entry.id);
                    conflict({
                        id: entry.id,
                        kind: 'capability',
                        reason: 'capability',
                        message: `${from} needs a plugin that provides ${entry.id}: none is installed${offered.length ? ` (the plugin store has: ${offered.join(', ')})` : ''}`,
                        requiredBy: [from],
                    });
                    continue;
                }
                const id = entry.id;
                const range = entry.range;
                const already = planned.get(id);
                if (already) {
                    if (!satisfiesPluginVersionRange(already.version, range)) {
                        conflict({ id, kind: 'requires', reason: 'incompatible', range, found: already.version, message: `${from} needs ${id} ${range}: ${already.version} is planned`, requiredBy: [from] });
                    } else if (already.step && !already.step.item.requiredBy.includes(from)) already.step.item.requiredBy.push(from);
                    continue;
                }
                const current = present.get(id);
                if (current && current.version !== null && satisfiesPluginVersionRange(current.version, range)) {
                    if (!plan.satisfied.some((x) => x.name === id)) plan.satisfied.push({ name: id, version: current.version, range, source: current.source });
                    continue;
                }
                if (current && current.source !== 'marketplace') {
                    conflict({
                        id,
                        kind: 'requires',
                        reason: 'incompatible',
                        range,
                        ...(current.version ? { found: current.version } : {}),
                        message: `${from} needs ${id} ${range}: the host has ${current.version ?? 'an unknown version'} (update it in code)`,
                        requiredBy: [from],
                    });
                    continue;
                }
                // From the marketplace: the newest version in the range (and in the ranges of what already requires it)
                const ranges = [range, ...(current ? this.dependentsOf(id, present).filter((d) => d.name !== plugin.name && !planned.has(d.name)).map((d) => d.range) : [])];
                const picked = await this.pickVersion(id, ranges);
                if ('reason' in picked) {
                    conflict({ id, kind: 'requires', reason: picked.reason, range, ...(current?.version ? { found: current.version } : {}), message: `${from} needs ${id} ${range}: ${picked.message}`, requiredBy: [from] });
                    continue;
                }
                const item: ServerPluginPlanItem = { name: id, package: picked.package, version: picked.version.version, ...(current?.version ? { from: current.version } : {}), range, requiredBy: [from] };
                const step: PlanStep = { action: current ? 'update' : 'install', item };
                const deps = normalizePluginDependencies(picked.version);
                planned.set(id, { version: item.version, dependencies: deps, step });
                await visit(id, deps);
                // Its own dependencies first
                steps.push(step);
                (current ? plan.update : plan.install).push(item);
            }
        };
        await visit(plugin.name, planned.get(plugin.name)!.dependencies);

        if (action === 'update') {
            plan.dependents = this.dependentsOf(plugin.name, present);
            for (const d of plan.dependents) {
                if (!satisfiesPluginVersionRange(target.version, d.range)) {
                    conflict({ id: d.name, kind: 'dependent', reason: 'breaks-dependent', range: d.range, found: target.version, message: `${d.name} needs ${plugin.name} ${d.range}, not ${target.version}` });
                }
            }
        }
        plan.ok = plan.conflicts.length === 0;
        return { plan, steps };
    }

    /**
     * The newest listed version of a marketplace plugin in every range, that this server can install (its server range,
     * `autoInstall`, the install policy); else why not.
     */
    private async pickVersion(
        name: string,
        ranges: string[],
    ): Promise<{ package: string; version: MarketplaceServerVersion } | { reason: 'missing' | 'incompatible' | 'needs-setup' | 'blocked'; message: string }> {
        let plugin: MarketplaceServerItem;
        try {
            plugin = await this.fetchPlugin(name);
        } catch (err) {
            if (err instanceof ConsoleMarketplaceError && err.status === 404) return { reason: 'missing', message: 'the plugin store has no such plugin' };
            throw err;
        }
        const own = platformsOf(plugin)[SERVER_PLUGIN_PLATFORM];
        if (plugin.kind !== 'server' || !own || !isPackage(own.package)) return { reason: 'blocked', message: `not available for ${SERVER_PLUGIN_PLATFORM}` };
        if (this.install === 'off') return { reason: 'blocked', message: 'install disabled' };
        if (this.install === 'verified' && plugin.publisher?.verified !== true) return { reason: 'blocked', message: 'publisher not verified' };
        if (this.addedInCode(own.package)) return { reason: 'incompatible', message: `added in code: ${own.package}` };
        const server = this.serverVersion;
        const fitting = listedVersions(plugin, own).filter(
            (v) => ranges.every((r) => satisfiesPluginVersionRange(v.version, r)) && (!server || satisfiesServerRange(server, v.serverRange ?? own.serverRange)),
        );
        const installable = fitting.find((v) => autoInstallOf(plugin, own, v).autoInstall);
        if (installable) return { package: own.package, version: installable };
        if (fitting.length) {
            const auto = autoInstallOf(plugin, own, fitting[0]);
            return { reason: 'needs-setup', message: `needs setup in code${auto.reason ? `: ${auto.reason}` : ''}` };
        }
        return { reason: 'incompatible', message: `no version of it in ${ranges.join(' and ')} runs on this server` };
    }

    /** The marketplace's plugins that provide a capability (`GET /plugins?kind=server&provides=`); none when it cannot say. */
    private async capabilityProviders(capability: string): Promise<string[]> {
        try {
            const qs = this.platformQuery();
            qs.set('provides', capability);
            const body = (await this.getJson(`${this.url}${MARKETPLACE_API_PATH}/plugins?${qs}`)) as { items?: Array<{ name?: unknown; versions?: unknown; provides?: unknown }> } | undefined;
            return (body?.items ?? []).map((i) => i?.name).filter((n): n is string => typeof n === 'string' && isValidServerPluginName(n));
        } catch {
            return [];
        }
    }

    /** Carries out the plan's installs and updates in order; a failure stops there, naming what was installed. */
    private async runSteps(steps: PlanStep[], actor: ConsoleMarketplaceActor, installed: Array<{ name: string; version: string }>): Promise<void> {
        for (const step of steps) {
            try {
                const { plugin, own, target } = await this.prepare(step.item.name, step.item.version);
                const current = this.recordOf(plugin.name);
                const record = await this.installPackage(plugin, own, target, actor);
                if (step.action === 'install' || current?.auto) record.auto = true;
                if (current) {
                    await rm(this.tarballPath(current.package, current.version), { force: true });
                    await this.deps.plugins.save(this.deps.plugins.records().map((r) => (r.name === record.name ? record : r)));
                    this.syncRestart(record.name, `Update ${record.name} ${current.version} -> ${record.version}`);
                    await this.changed('update', record, actor, current.version);
                } else {
                    await this.deps.plugins.save([...this.deps.plugins.records().filter((r) => r.name !== record.name), record]);
                    this.syncRestart(record.name, `Install ${record.name} ${record.version} (required by ${step.item.requiredBy.join(', ')})`);
                    await this.changed('install', record, actor);
                }
                installed.push({ name: record.name, version: record.version });
            } catch (err) {
                const status = err instanceof ConsoleMarketplaceError ? err.status : 500;
                const message =
                    err instanceof ConsoleMarketplaceError
                        ? err.message
                        : (pluginsFolderError(err, this.deps.plugins.dir, this.deps.folderHint ?? DATA_DIR_HINT) ?? `install failed: ${(err as Error)?.message ?? err}`);
                const done = installed.length ? `; installed before it: ${installed.map((i) => `${i.name}@${i.version}`).join(', ')}` : '';
                throw new ConsoleMarketplaceError(status, `${step.item.name} (required by ${step.item.requiredBy.join(', ')}): ${message}${done}`, undefined, {
                    code: 'dependency-failed',
                    failed: step.item.name,
                    installed: [...installed],
                });
            }
        }
    }

    /** Runs changes one at a time; a file system error on the plugins folder becomes a 500 naming the folder. */
    private exclusive<T>(fn: () => Promise<T>): Promise<T> {
        const guarded = () =>
            fn().catch((err: unknown) => {
                const message = pluginsFolderError(err, this.deps.plugins.dir, this.deps.folderHint ?? DATA_DIR_HINT);
                if (message) throw new ConsoleMarketplaceError(500, message);
                throw err;
            });
        const run = this.queue.then(guarded, guarded);
        this.queue = run.catch(() => undefined);
        return run;
    }

    /** The plugin, this platform's package and the version to install, after the policy, platform, setup and range checks. */
    private async prepare(name: unknown, version: unknown): Promise<{ plugin: MarketplaceServerItem; own: MarketplaceServerPlatform; target: MarketplaceServerVersion }> {
        if (!isValidServerPluginName(name)) throw new ConsoleMarketplaceError(400, 'invalid plugin name');
        if (version !== undefined && version !== null && !isVersion(version)) throw new ConsoleMarketplaceError(400, 'invalid version');
        if (!this.deps.plugins.enabled) throw new ConsoleMarketplaceError(403, 'server plugins disabled');
        const plugin = await this.fetchPlugin(name);
        if (plugin.kind !== 'server') throw new ConsoleMarketplaceError(400, `not a server plugin: ${name}`);
        if (this.install === 'off') throw new ConsoleMarketplaceError(403, 'install disabled');
        if (this.install === 'verified' && plugin.publisher?.verified !== true) throw new ConsoleMarketplaceError(403, 'publisher not verified');
        const own = platformsOf(plugin)[SERVER_PLUGIN_PLATFORM];
        if (!own) throw new ConsoleMarketplaceError(400, `not available for ${SERVER_PLUGIN_PLATFORM}: ${name}`);
        if (!isPackage(own.package)) throw new ConsoleMarketplaceError(502, 'invalid plugin store record: package');
        const listed = listedVersions(plugin, own);
        const server = this.serverVersion;
        let target: MarketplaceServerVersion | undefined;
        if (version) {
            target = listed.find((v) => v.version === version);
            if (!target) throw new ConsoleMarketplaceError(404, `version not found: ${name}@${version}`);
        } else {
            target = listed.find((v) => !server || satisfiesServerRange(server, v.serverRange ?? own.serverRange)) ?? listed[0];
            if (!target) throw new ConsoleMarketplaceError(404, `no installable version: ${name}`);
        }
        const auto = autoInstallOf(plugin, own, target);
        if (!auto.autoInstall) throw new ConsoleMarketplaceError(400, `needs setup in code${auto.reason ? `: ${auto.reason}` : ''}`);
        const range = target.serverRange ?? own.serverRange;
        if (server && !satisfiesServerRange(server, range)) {
            throw new ConsoleMarketplaceError(400, `incompatible: ${own.package}@${target.version} needs server ${range} (this server has ${server})`);
        }
        const host = this.addedInCode(own.package);
        if (host) throw new ConsoleMarketplaceError(409, `already added in code: ${own.package}${host.version ? `@${host.version}` : ''}`);
        return { plugin, own, target };
    }

    /** Downloads the tarball, checks it, and installs it with npm. Throws without changing anything when a check fails. */
    private async installPackage(
        plugin: MarketplaceServerItem,
        own: MarketplaceServerPlatform,
        target: MarketplaceServerVersion,
        actor: ConsoleMarketplaceActor,
    ): Promise<QdServerPluginRecord> {
        const pkgName = own.package;
        const npmRecord = await this.npmManifest(pkgName, target.version);
        if (!npmRecord) throw new ConsoleMarketplaceError(404, `not on the npm registry: ${pkgName}@${target.version}`);
        // The package's own word on runtime install, before anything is downloaded (the tarball's is checked again)
        const declared = npmRecord.qodalis as { autoInstall?: unknown; autoInstallReason?: unknown } | undefined;
        if (declared?.autoInstall === false) {
            throw new ConsoleMarketplaceError(400, `needs setup in code${typeof declared.autoInstallReason === 'string' ? `: ${declared.autoInstallReason}` : ''}`);
        }
        const integrity = npmRecord.dist?.integrity;
        const tarballUrl = npmRecord.dist?.tarball;
        if (typeof integrity !== 'string' || !SHA512.test(integrity)) throw new ConsoleMarketplaceError(502, 'the npm record has no sha512 integrity');
        if (typeof tarballUrl !== 'string' || !/^https?:\/\//i.test(tarballUrl)) throw new ConsoleMarketplaceError(502, 'the npm record has no tarball');
        if (typeof target.integrity === 'string' && target.integrity && target.integrity !== integrity) {
            throw new ConsoleMarketplaceError(502, 'integrity mismatch: the plugin store and the npm registry disagree');
        }
        const bytes = await this.download(tarballUrl);
        if (sha512Integrity(bytes) !== integrity) throw new ConsoleMarketplaceError(502, `integrity mismatch: ${pkgName}@${target.version}`);

        // The package itself must say it is a server plugin for this server
        const pkg = tarballPackageJson(bytes);
        if (pkg.name !== pkgName || pkg.version !== target.version) throw new ConsoleMarketplaceError(502, `the tarball is ${String(pkg.name)}@${String(pkg.version)}, not ${pkgName}@${target.version}`);
        const q = pkg.qodalis as { kind?: unknown; entry?: unknown; autoInstall?: unknown; autoInstallReason?: unknown; [key: string]: unknown } | undefined;
        if (!q || q.kind !== 'server') throw new ConsoleMarketplaceError(400, `not a server plugin package: ${pkgName} (no qodalis.kind "server")`);
        if (q.autoInstall === false) throw new ConsoleMarketplaceError(400, `needs setup in code${typeof q.autoInstallReason === 'string' ? `: ${q.autoInstallReason}` : ''}`);
        if (typeof q.entry !== 'string' || !q.entry.trim()) throw new ConsoleMarketplaceError(400, `${pkgName} declares no qodalis.entry`);
        const server = this.serverVersion;
        for (const field of ['peerDependencies', 'dependencies'] as const) {
            for (const core of SERVER_CORE_PACKAGES) {
                const range = (pkg[field] as Record<string, unknown> | undefined)?.[core];
                if (server && typeof range === 'string' && !satisfiesServerRange(server, range)) {
                    throw new ConsoleMarketplaceError(400, `incompatible: ${pkgName}@${target.version} needs server ${range} (this server has ${server})`);
                }
            }
        }

        // Its dependencies: the server's own copies, the marketplace's pins or what the host trusts, each checked
        const dependencies = await this.resolveDependencies(pkg, target);

        // Verified: unpacked into <dir>/node_modules/<package>, its dependencies in its own node_modules (no install
        // scripts ever run, nothing else is fetched); the tarball is kept
        const dir = this.deps.plugins.dir;
        await mkdir(join(dir, 'tarballs'), { recursive: true });
        const tarball = this.tarballPath(pkgName, target.version);
        await writeFile(tarball, bytes);
        try {
            await this.unpackAll(pkgName, bytes, dependencies);
        } catch (err) {
            await rm(tarball, { force: true });
            throw err instanceof ConsoleMarketplaceError ? err : new ConsoleMarketplaceError(502, `install failed: ${(err as Error).message}`);
        }
        const title = [plugin.title, plugin.name].find((t) => typeof t === 'string' && t.trim()) as string;
        const hasSetup = pluginSetupPlan(q).hasSetup;
        if (q.setup !== undefined) parsePluginSetupManifest(q.setup, (reason) => console.warn(`[qd-admin] ${pkgName}: the qodalis.setup block is ignored: ${reason}`));
        return {
            name: plugin.name,
            package: pkgName,
            version: target.version,
            integrity,
            title: title.trim().slice(0, 60),
            ...(typeof plugin.icon === 'string' ? { icon: plugin.icon } : {}),
            ...(typeof plugin.description === 'string' ? { description: plugin.description.slice(0, 500) } : {}),
            installedAt: new Date().toISOString(),
            installedBy: actor.userName,
            // Its dependencies on other plugins, from the package: its dependents are known without loading it
            ...pluginDependencyFields(normalizePluginDependencies(q)),
            ...pluginCapabilityFields(normalizePluginCapabilities(q)),
            ...(hasSetup ? { setup: { state: 'pending' as const, at: new Date().toISOString(), by: actor.userName } } : {}),
            ...(dependencies.length
                ? { dependencies: dependencies.map(({ id, version, integrity, source, path }) => ({ id, version, integrity, source, ...(path !== id ? { path } : {}) })) }
                : {}),
        };
    }

    /**
     * The dependencies to install with a package, in the order found: for each runtime dependency (`dependencies`,
     * `optionalDependencies`; peers are the host's) of the package and of every dependency installed: a `@qodalis/*`
     * package or one the server resolves at a compatible version is shared (never installed); at an incompatible
     * version it is refused (`incompatible dependency`). Otherwise, with the marketplace's pins for this version, exactly
     * the pinned version (in the range, its tarball matching the pin's sha512); a dependency without a pin is refused.
     * The marketplace pins the tree: one package can be pinned at several versions (`@aws-sdk/client-sts` ^3.700.0 for
     * the plugin, 3.699.0 for `credential-provider-ini@3.699.0`). Laid out as npm does: hoisted to the plugin's
     * `node_modules` unless the copy Node would find from the dependent is another version, then below the dependent.
     * Without pins, only a dependency the host trusts (`trustedDependencies`): the newest version in the range from the
     * npm registry, its tarball matching the registry's sha512. An optional dependency that cannot be installed is left out.
     */
    private async resolveDependencies(root: Record<string, unknown>, target: MarketplaceServerVersion): Promise<ResolvedDependency[]> {
        const rawPins = target.dependencies;
        const pinned = Array.isArray(rawPins);
        const pins = new Map<string, MarketplaceDependencyPin[]>();
        for (const pin of pinned ? rawPins : []) {
            if (!pin || !isPackage(pin.id) || !isVersion(pin.version) || typeof pin.integrity !== 'string' || !SHA512.test(pin.integrity)) {
                throw new ConsoleMarketplaceError(502, `invalid plugin store record: dependency ${String((pin as { id?: unknown })?.id)}`);
            }
            pins.set(pin.id, [...(pins.get(pin.id) ?? []), pin]);
        }
        // By path below the plugin's node_modules (`a`, `a/node_modules/b`)
        const resolved = new Map<string, ResolvedDependency>();
        const queue: Array<{ id: string; range: string; optional: boolean; parent: string[] }> = [];
        const enqueue = (pkg: Record<string, unknown>, parent: string[]) => {
            for (const [field, optional] of [['dependencies', false], ['optionalDependencies', true]] as const) {
                const deps = pkg[field];
                if (!deps || typeof deps !== 'object') continue;
                for (const [id, range] of Object.entries(deps as Record<string, unknown>)) {
                    if (typeof range === 'string') queue.push({ id, range, optional, parent });
                }
            }
        };
        const pathOf = (chain: string[]) => chain.join('/node_modules/');
        enqueue(root, []);
        while (queue.length) {
            const { id, range, optional, parent } = queue.shift()!;
            try {
                if (!isPackage(id)) throw new ConsoleMarketplaceError(400, `invalid dependency: ${id}`);
                if (/^(?:file|link|git|git\+\w+|https?|github):/.test(range) || range.includes('/')) {
                    throw new ConsoleMarketplaceError(400, `untrusted dependency: ${id} (${range} is not a registry version)`);
                }
                // The server's packages (@qodalis/*) are always the server's copies
                const host = this.hostPackageVersion(id);
                if (id.startsWith('@qodalis/')) {
                    if (host === undefined) throw new ConsoleMarketplaceError(400, `incompatible dependency: ${id}@${range} (a server package the host does not have)`);
                    if (!satisfiesServerRange(host, range)) throw new ConsoleMarketplaceError(400, `incompatible dependency: ${id}@${range} (the server has ${host})`);
                    continue;
                }
                // The copy Node finds from the dependent: its own node_modules, then each one above it, then the server's
                let found: ResolvedDependency | undefined;
                for (let depth = parent.length; depth >= 0 && !found; depth--) found = resolved.get(pathOf([...parent.slice(0, depth), id]));
                if (found ? satisfiesServerRange(found.version, range) : host !== undefined && satisfiesServerRange(host, range)) continue;
                // Another version is found: this one goes below the dependent (hoisted when nothing is found). The
                // plugin's own dependencies share the server's copy or are refused (the plugin works with the
                // server's objects); a dependency of theirs gets its own copy (the AWS SDK pins exact versions).
                let chain = [id];
                if (found || host !== undefined) {
                    if (parent.length === 0) {
                        throw new ConsoleMarketplaceError(
                            400,
                            found
                                ? `incompatible dependency: ${id}@${range} (${found.version} is installed for another dependency)`
                                : `incompatible dependency: ${id}@${range} (the server has ${host})`,
                        );
                    }
                    chain = [...parent, id];
                }
                if (found && found.path === pathOf(chain)) {
                    throw new ConsoleMarketplaceError(400, `incompatible dependency: ${id}@${range} (${found.version} is installed for another dependency)`);
                }
                const path = pathOf(chain);
                const dep = pinned ? await this.pinnedDependency(id, range, pins.get(id), path) : await this.trustedDependency(id, range, path);
                resolved.set(path, dep);
                const manifest = tarballPackageJson(dep.bytes);
                if (manifest.name !== id || manifest.version !== dep.version) {
                    throw new ConsoleMarketplaceError(502, `the tarball is ${String(manifest.name)}@${String(manifest.version)}, not ${id}@${dep.version}`);
                }
                enqueue(manifest, chain);
            } catch (err) {
                if (optional && err instanceof ConsoleMarketplaceError && err.status === 400) continue;
                throw err;
            }
        }
        return [...resolved.values()];
    }

    /** A pinned dependency: the newest of its pins in the range, its npm tarball matching the pin's sha512. */
    private async pinnedDependency(id: string, range: string, pinsOf: MarketplaceDependencyPin[] | undefined, path: string): Promise<ResolvedDependency> {
        if (!pinsOf?.length) throw new ConsoleMarketplaceError(400, `untrusted dependency: ${id} (not pinned by the plugin store)`);
        const pin = pinsOf
            .filter((p) => satisfiesServerRange(p.version, range))
            .sort((a, b) => compareConsolePluginVersions(a.version, b.version))
            .pop();
        if (!pin) throw new ConsoleMarketplaceError(400, `incompatible dependency: ${id}@${range} (the plugin store pins ${pinsOf.map((p) => p.version).join(', ')})`);
        const record = await this.npmManifest(id, pin.version);
        const tarballUrl = record?.dist?.tarball;
        if (typeof tarballUrl !== 'string' || !/^https?:\/\//i.test(tarballUrl)) throw new ConsoleMarketplaceError(502, `not on the npm registry: ${id}@${pin.version}`);
        if (record?.dist?.integrity !== undefined && record.dist.integrity !== pin.integrity) {
            throw new ConsoleMarketplaceError(502, `integrity mismatch: the plugin store and the npm registry disagree on ${id}@${pin.version}`);
        }
        const bytes = await this.download(tarballUrl);
        if (sha512Integrity(bytes) !== pin.integrity) throw new ConsoleMarketplaceError(502, `integrity mismatch: ${id}@${pin.version}`);
        return { id, version: pin.version, path, integrity: pin.integrity, source: 'pinned', bytes };
    }

    /** A dependency the host trusts: the newest registry version in the range, its tarball matching the registry's sha512. */
    private async trustedDependency(id: string, range: string, path: string): Promise<ResolvedDependency> {
        if (!isTrustedDependency(id, this.trustedDependencies)) {
            throw new ConsoleMarketplaceError(400, `untrusted dependency: ${id} (the plugin store pins none and the server does not trust it)`);
        }
        const doc = (await this.getJson(`${this.npmRegistry}/${id.replace('/', '%2f')}`)) as
            | { versions?: Record<string, { dist?: { tarball?: unknown; integrity?: unknown }; deprecated?: unknown }>; 'dist-tags'?: Record<string, string> }
            | undefined;
        const versions = doc?.versions ?? {};
        const latest = doc?.['dist-tags']?.latest;
        const candidates = Object.keys(versions).filter((v) => isVersion(v) && satisfiesServerRange(v, range));
        const version =
            latest && candidates.includes(latest)
                ? latest
                : candidates.filter((v) => !/-/.test(v) || /-/.test(range)).sort(compareConsolePluginVersions).pop() ?? candidates.sort(compareConsolePluginVersions).pop();
        if (!version) throw new ConsoleMarketplaceError(400, `incompatible dependency: ${id}@${range} (no version on the npm registry)`);
        const dist = versions[version].dist;
        if (typeof dist?.integrity !== 'string' || !SHA512.test(dist.integrity)) throw new ConsoleMarketplaceError(502, `the npm record of ${id}@${version} has no sha512 integrity`);
        if (typeof dist.tarball !== 'string' || !/^https?:\/\//i.test(dist.tarball)) throw new ConsoleMarketplaceError(502, `the npm record of ${id}@${version} has no tarball`);
        const bytes = await this.download(dist.tarball);
        if (sha512Integrity(bytes) !== dist.integrity) throw new ConsoleMarketplaceError(502, `integrity mismatch: ${id}@${version}`);
        return { id, version, path, integrity: dist.integrity, source: 'trusted', bytes };
    }

    /** `<dir>/node_modules/<package>`, inside the directory. */
    private packageDir(pkgName: string): string {
        if (!isPackage(pkgName)) throw new ConsoleMarketplaceError(400, 'invalid package');
        const base = resolve(this.deps.plugins.dir, 'node_modules');
        const path = resolve(base, pkgName);
        if (!path.startsWith(base + sep)) throw new ConsoleMarketplaceError(400, 'invalid package');
        return path;
    }

    /** Unpacks the package and its dependencies (in its own node_modules) into a staging folder, then swaps it in. */
    private async unpackAll(pkgName: string, bytes: Uint8Array, dependencies: ResolvedDependency[]): Promise<void> {
        const target = this.packageDir(pkgName);
        const staging = `${target}.staging-${process.pid}-${Date.now()}`;
        await rm(staging, { recursive: true, force: true });
        try {
            await unpackTarball(bytes, staging);
            for (const dep of dependencies) {
                const depDir = resolve(staging, 'node_modules', dep.path);
                if (!depDir.startsWith(resolve(staging, 'node_modules') + sep)) throw new ConsoleMarketplaceError(400, `invalid dependency: ${dep.id}`);
                await unpackTarball(dep.bytes, depDir);
            }
            await rm(target, { recursive: true, force: true });
            await mkdir(dirname(target), { recursive: true });
            await rename(staging, target);
        } catch (err) {
            await rm(staging, { recursive: true, force: true });
            throw err;
        }
    }

    /** `<dir>/tarballs/<name, scope's / as +>-<version>.tgz`, inside the directory. */
    private tarballPath(pkgName: string, version: string): string {
        if (!isPackage(pkgName) || !isVersion(version)) throw new ConsoleMarketplaceError(400, 'invalid package');
        const base = resolve(this.deps.plugins.dir, 'tarballs');
        const path = resolve(base, `${pkgName.replace('/', '+')}-${version}.tgz`);
        if (!path.startsWith(base + sep)) throw new ConsoleMarketplaceError(400, 'invalid package');
        return path;
    }

    private async download(url: string): Promise<Uint8Array> {
        return this.fetchBytes(url, SERVER_PLUGIN_MAX_TARBALL_BYTES);
    }

    /**
     * A download for another plugin (a site theme): only from an allowed host over `https` (`http` for the first address when the store itself is `http`), at most `maxBytes`.
     * Redirects are not followed by the client: at most 3 hops are followed here, each one checked like the first (https, an allowed host, no credentials), and an IP-literal host or
     * a name that resolves to a private, loopback or link-local address is refused (the store's own host excepted: an operator may run it locally). An error never carries what the
     * other side answered.
     */
    private async downloadFrom(url: string, maxBytes: number, extraHosts: readonly string[] = []): Promise<Uint8Array> {
        let current = url;
        // one deadline for the whole download (every hop and the body): a server that sends a byte at a time cannot hold it open
        const signal = AbortSignal.timeout(this.downloadDeadlineMs);
        for (let hop = 0; hop <= 3; hop++) {
            let parsed: URL;
            try {
                parsed = new URL(current);
            } catch {
                throw new ConsoleMarketplaceError(502, 'download refused: not an address');
            }
            const secure = parsed.protocol === 'https:' || (hop === 0 && parsed.protocol === 'http:' && this.url.startsWith('http:'));
            const bare = parsed.hostname.replace(/^\[|\]$/g, '');
            if (!secure || !(this.downloadHosts.has(parsed.host.toLowerCase()) || extraHosts.includes(parsed.host.toLowerCase())) || parsed.username || parsed.password || isIP(bare)) {
                throw new ConsoleMarketplaceError(502, `download refused: ${parsed.host.slice(0, 100)} is not a host the plugin store's downloads may come from`);
            }
            let res: MarketplaceFetchResponse;
            try {
                res = this.realNetwork && parsed.protocol === 'https:' ? await guardedGet(parsed, signal, parsed.host.toLowerCase() === new URL(this.url).host.toLowerCase()) : await this.fetchFn(current, { signal, redirect: 'manual' });
            } catch (err) {
                if (err instanceof ConsoleMarketplaceError) throw err;
                throw new ConsoleMarketplaceError(502, 'download failed: tarball');
            }
            if (res.status >= 300 && res.status < 400) {
                const location = res.headers.get('location');
                await res.body?.getReader?.().cancel().catch(() => undefined);
                if (!location || hop === 3) throw new ConsoleMarketplaceError(502, 'download refused: too many redirects');
                try {
                    current = new URL(location, current).toString();
                } catch {
                    throw new ConsoleMarketplaceError(502, 'download refused: not an address');
                }
                continue;
            }
            return this.readBytes(res, maxBytes, signal);
        }
        throw new ConsoleMarketplaceError(502, 'download refused: too many redirects');
    }

    /** The bytes of a URL, at most `maxBytes`: refused by `content-length` before anything is read, and again while the body streams. */
    private async fetchBytes(url: string, maxBytes: number): Promise<Uint8Array> {
        const signal = AbortSignal.timeout(this.downloadDeadlineMs);
        let res: MarketplaceFetchResponse;
        try {
            res = await this.fetchFn(url, { signal });
        } catch {
            throw new ConsoleMarketplaceError(502, 'download failed: tarball');
        }
        return this.readBytes(res, maxBytes, signal);
    }

    /** The body of a download answer, at most `maxBytes`: refused by `content-length` before anything is read, and again while the body streams. */
    private async readBytes(res: MarketplaceFetchResponse, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
        if (!res.ok) throw new ConsoleMarketplaceError(502, 'download failed: tarball');
        const length = Number(res.headers.get('content-length'));
        if (Number.isFinite(length) && length > maxBytes) throw new ConsoleMarketplaceError(502, 'tarball too large');
        const reader = res.body?.getReader?.();
        if (reader) {
            const chunks: Uint8Array[] = [];
            let total = 0;
            // the deadline also ends a body that is still arriving (a real fetch aborts its body with the signal; an injected one may not)
            const expired = signal ? new Promise<never>((_, reject) => {
                const stop = (): void => reject(new ConsoleMarketplaceError(502, 'download failed: tarball (too slow)'));
                if (signal.aborted) stop();
                else signal.addEventListener('abort', stop, { once: true });
            }) : undefined;
            expired?.catch(() => undefined);
            try {
                for (;;) {
                    const { done, value } = expired ? await Promise.race([reader.read(), expired]) : await reader.read();
                    if (done) break;
                    if (!value) continue;
                    total += value.byteLength;
                    if (total > maxBytes) throw new ConsoleMarketplaceError(502, 'tarball too large');
                    chunks.push(value);
                }
            } catch (err) {
                await reader.cancel().catch(() => undefined);
                throw err;
            }
            return Buffer.concat(chunks);
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > maxBytes) throw new ConsoleMarketplaceError(502, 'tarball too large');
        return bytes;
    }

    /** True when the installed list differs from what this process runs for `name`. */
    private restartPending(name: string): boolean {
        const record = this.recordOf(name);
        const loaded = this.loadedOf(name);
        return record ? loaded?.version !== record.version : !!loaded;
    }

    /** Marks (or clears, when the installed list is back to what runs) the restart for a plugin; true when one is needed. */
    private syncRestart(name: string, description: string): boolean {
        const pending = this.restartPending(name);
        const restart = this.deps.restart;
        if (restart) {
            const id = `plugin:${name}`;
            restart.clearRequired(id);
            if (pending) restart.markRequired({ id, source: 'plugins', description });
        }
        return pending;
    }

    private async changed(action: 'install' | 'update' | 'remove', record: QdServerPluginRecord, actor: ConsoleMarketplaceActor, previousVersion?: string): Promise<void> {
        const sink = this.deps.audit?.();
        if (sink) {
            try {
                await sink({
                    timestamp: Date.now(),
                    event: `server.plugin.${action}`,
                    username: actor.userName,
                    ...(actor.userId ? { userId: actor.userId, actorId: actor.userId } : {}),
                    actor: actor.userName,
                    target: record.name,
                    details: previousVersion ? `${record.package} ${previousVersion} -> ${record.version}` : `${record.package}@${record.version}`,
                    properties: { name: record.name, package: record.package, version: record.version, ...(previousVersion ? { previousVersion } : {}) },
                });
            } catch (err) {
                console.error('[qd-admin] audit of a server plugin change failed:', (err as Error)?.message ?? err);
            }
        }
        this.deps.publish?.(SERVER_PLUGINS_CHANGED_EVENT, {
            action,
            name: record.name,
            package: record.package,
            version: record.version,
            ...(previousVersion ? { previousVersion } : {}),
        });
    }
}
