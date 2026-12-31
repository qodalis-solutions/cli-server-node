import { blockTypesOf, forEachBlock, hasTextBinding, treeHas } from './tree';
import { getRequestOrigin, hasQdPermission } from '@qodalis/server-abstractions';
import { createHash } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import type { AuditEntry, DataExplorerCaller, IQdDataExplorerService, IQdNotifications, SiteDataSource } from '@qodalis/server-abstractions';
import { SITE_DATA_CHANGED_EVENT } from '@qodalis/server-abstractions';
import { SITE_FIELD_NAME_PATTERN } from '@qodalis/server-abstractions';
import { scanRegions } from './regions';
import { DATASETS_SOURCE, FORMS_SOURCE,
    PUBLIC_UNMODERATED, RESERVED_FORM_COLUMNS, SiteData, SourceUnavailableError } from './data';
import {
    ENGINE,
    ENGINE_VERSION,
    buildSite,
    catalog,
    catalogFor,
    placeholderActionLinks,
    type BlockPack,
    checkBuiltScripts,
    siteBuiltPlan,
    defaultTheme,
    normalizeDocument,
    renderPreviewDocument,
    svgProblem,
    templates,
    validateChrome,
    validateDocument,
    validateTheme,
    validateSiteTexts,
    engineScripts,
    siteScriptPresets,
    validateSiteScripts,
    type SiteScript,
    type SiteConsentTexts,
    type BundlePart,
    type Catalog,
    type BlockNode,
    type BundleTheme,
    type BundleForm,
    type FormField,
    type MenuItem,
    type PageDocument,
    type SiteBundle,
    type SiteFile,
    type ThemeManifest,
    type ThemeTokens,
    type ValidationError,
} from '@qodalis/site-engine';
import { canonicalJson, collectRefs, sha256, stampOf, wireBundle } from './bundle';
import { BASE_THEME_ID, THEME_ID_PATTERN } from './themes';
import { buildExport, uniqueIds, type ExportMedia } from './theme-export';
import { enabledScriptIds, scriptIdentity, scriptHostsOf, scriptSummary, siteScriptBodies } from './site-scripts';
import { warning, walk as walkBlocks, type SiteWarning, hasOpenForm, keepSiteOwn, mapMenus, packagePathsOf, remapDocument, tokensOf } from './theme-apply';
type ThemePageJson = { name?: string; description?: string; slug?: string; seo?: { title?: string; description?: string }; document: PageDocument };
import { MAX_FONT_BYTES, MEDIA_TYPES, UNLINKED_MEDIA_FOLDER, safeFileName, sniffMediaType, typeOfContentType, type MediaType } from './media-type';
import { Readable } from 'stream';
import { SITE_CONSOLE_PREFIX } from './console-page';
import { baseName, isNotFound, normalizeFilePath, type SiteFiles } from './media-files';
import {
    BUNDLE_PART_KINDS,
    BUILTIN_PART_PREFIX,
    LIMITS,
    PAGE_LAYOUTS,
    PART_KINDS,
    RESERVED_PREFIX_SEGMENTS,
    RESERVED_ROOT_SLUGS,
    RevisionConflictError,
    SITE_PUBLIC_PREFIX,
    SUBMISSION_STATUSES,
    SiteError,
    SitePermissions,
    StoreConflictError,
    isoNow,
    joinPath,
    newId,
    snapshotOf,
    stateOf,
    type PageState,
    type FormRecord,
    type MediaPatch,
    type MediaRecord,
    type MediaStatus,
    type MenuRecord,
    type DatasetRecord,
    DATASET_FIELD_TYPES,
    type PageKind,
    type PageLayout,
    type PageRecord,
    type PageSnapshot,
    type PartKind,
    type PartRecord,
    type RedirectRecord,
    type RoutingEntry,
    type SiteRecord,
    type SubmissionRecord,
    type SubmissionStatus,
    type FormFieldRecord,
    type VersionFileRecord,
    type VersionRecord,
} from './model';
import { SLUG_PATTERN, slugify, uniqueSlug } from './slug';
import type { SiteStore } from './store';
import { zip } from './zip';
import * as v from './validation';
import { requestHosts } from './request-hosts';
import { hostnameOf, pickSite, scriptPageCsp, trustedPageCsp } from './serve';
import { SiteBlockPacks, packHash } from './block-packs';
import { SiteThemeStore, type PluginStoreApi } from './theme-store';
import { isTrustedTheme } from './model';
import { SiteThemes, type ThemeScriptsMode } from './themes';
import { PRESS_KEEP_DAYS, PressLimiter, SiteActions, ipKey, ipWideKey, type FlowsPort } from './actions';

/** Who makes a request: the signed-in user (protected servers), or an open server's anonymous caller who may do everything. */
export interface SiteCaller {
    name?: string;
    userId?: string;
    signedIn: boolean;
    can(permission: string): boolean;
    /** The client's address, for the form rate limit (hashed before it is stored). */
    ip?: string;
    /** The caller as the data explorer service knows them (`canQuery`): data sets are written and tested only on sources this caller may query. Absent: the system. */
    explorer?: DataExplorerCaller;
}

/** The caller of code (jobs, startup): may do everything. */
/** The caller as the data explorer service knows them, from the signed-in account (what `canQuery` judges). */
export function explorerCaller(auth: { userId?: string; userName?: string; permissions?: string[] }, remoteAddress?: string): DataExplorerCaller {
    return { userId: auth.userId, userName: auth.userName, remoteAddress, hasPermission: (p: string) => hasQdPermission(auth.permissions, p) };
}

export const SYSTEM_CALLER: SiteCaller = { signedIn: false, can: () => true };

export interface SiteServiceOptions {
    store: SiteStore;
    /** The file service of the filesystem plugin (`filesystem.files`), looked up when needed: the media of a site are files of Files. */
    files: () => SiteFiles | undefined;
    version: string;
    /** The first path segments the server answers itself (`server.mounts` of the core), looked up on use. */
    serverSegments?: () => string[] | undefined;
    /** `server`: this server renders (`POST /publish`); `client`: the Console builds and uploads. */
    render?: 'server' | 'client';
    /** Setting `maxUploadMb` (default 10). */
    maxUploadMb?: number;
    /** Setting `cacheSeconds` (default 60). */
    cacheSeconds?: number;
    /** Told when the table of site-only hosts cannot be read (a message) and when it can be read again (undefined): the health list. */
    isolationHealth?: (problem: string | undefined) => void;
    /** Setting `submissionsPerHour` (default 10). */
    submissionsPerHour?: number;
    /** The most form posts per hour to one form from everyone (default 200); a post over it stores nothing and starts nothing. */
    submissionsPerFormPerHour?: number;
    /** Presses of one action per visitor address per hour when the action sets none (default 10) and per site (default 1,000). */
    actionsPerVisitorPerHour?: number;
    actionsPerSitePerHour?: number;
    /** Setting `keepVersions` (default 20). */
    keepVersions?: number;
    /** Setting `dataMaxRows` (default 1000, at most 5000): rows fetched of a collection. */
    dataMaxRows?: number;
    /** Setting `dataCacheSeconds` (default 30; 0: no cache). */
    dataCacheSeconds?: number;
    /** Setting `themeScripts`: whether the scripts of installed themes run on the sites (`allow`, the default), only for bundled and Plugin store themes (`official`), or never (`deny`). */
    themeScripts?: ThemeScriptsMode;
    /** The shortest time between two builds of a site for text changes, in seconds (default 10; 0: every change builds). */
    textRebuildSeconds?: number;
    /** The Plugin store client the admin plugin shares (`plugin-store`); absent when the server has no store configured. */
    pluginStore?: () => PluginStoreApi | undefined;
    /** What the loader knows of loaded plugins (`server.plugins`), for the capabilities a block pack needs. */
    plugins?: () => { capabilitiesOf(plugin: string): string[] | undefined } | undefined;
    /** The block packs the administrator switched off (setting `disabledBlockPacks`): read on every use, and how to save a change. Absent: kept in memory. */
    blockPacks?: { disabled(): string[]; save(ids: string[]): Promise<void> | void };
    /** The sources other plugins share (`site.sources:<id>`), looked up when needed. */
    sources?: () => SiteDataSource[];
    /** The data explorer service, when the server has one. */
    explorer?: () => IQdDataExplorerService | undefined;
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>;
    /** Called after every change (an audited action): the plugin drops its routing table's copies and publishes `site:changed` from it. */
    changed?: (event: string, properties?: Record<string, unknown>) => void | Promise<void>;
    /** Publishes `site:published` and `site:form-submitted`. */
    /** Publishes an event; `chain` is set for what a flow's step caused (one hop deeper than its run, the run's correlation id), so the flows plugin's loop guard works. */
    publishEvent?: (type: string, data: Record<string, unknown>, chain?: { hops: number; correlationId?: string }) => void | Promise<void>;
    notifications?: () => IQdNotifications | undefined;
    now?: () => Date;
    /** What the server says about a host name: `enforcing` (an unprotected server answers only the listed hosts) and `knows(host)`. */
    hostCheck?: () => { enforcing: boolean; knows(host: string): boolean } | undefined;
    /** The server's `server.root` service: whether `GET /` goes to the Console (see `ServerRootService`). */
    rootCheck?: () => { consoleRedirect?: () => boolean } | undefined;
    /** The server's `server.errorPages` service: maintenance (503) and the server's pages. */
    /** The flows plugin's service, when it is mounted: flows scoped to a site are disabled when the site is deleted. */
    flows?: () => (Partial<FlowsPort> & { disableScope(scope: { plugin: string; id: string }, by: string): Promise<number> }) | undefined;
    /** The tasks plugin's service, when it is mounted: a recipe that makes tasks adds its flow to the project's members. */
    tasks?: () => import('./actions').TasksPort | undefined;
    errorPages?: () => { maintenance?: () => boolean; render(req: import('express').Request, res: import('express').Response, status: 403 | 404 | 500 | 503): Promise<void> } | undefined;
    logger?: { warn(message: string, ...args: unknown[]): void };
}

type Json = Record<string, unknown>;
const ROUTING_TTL_MS = 5000;

/** A host name as the gate compares it: lower case, no port, no trailing dot (`example.com.` is the same name in DNS). */
export const normalizeHost = (host: string): string => hostnameOf(host);

/** The host name of a request origin (`https://shop.example.com:8443` -> `shop.example.com`); undefined without one. */
const hostOfOrigin = (origin: string | undefined): string | undefined => (origin ? normalizeHost(origin) || undefined : undefined);
/** The note of the version made when a live site's address changes. */
const ADDRESS_CHANGED_NOTE = 'Address changed';

const ADMIN_FIELDS = ['pathPrefix', 'hosts', 'isolateHost', 'baseUrl', 'indexable', 'dataCollections', 'mediaFolder'] as const;
/** At most 32 characters: the column of the id is 32 wide on every database. (A collection id may be longer, which is why a data set's id is the shorter.) */
const DATASET_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
/**
 * A data set's query is one statement: one trailing `;` is cut, any other `;` is refused (400, field `query`), also inside a string literal (the rule is textual,
 * so the three servers agree).
 */
export function singleStatement(query: string): string {
    const text = query.trim().replace(/;\s*$/, '');
    if (text.includes(';')) throw new SiteError('a data set query is one statement: no semicolons (not even inside a text)', 400, 'query');
    if (!text) throw new SiteError('query is required', 400, 'query');
    return text;
}
const COLLECTION_ID = /^[a-z][a-z0-9-]{0,31}\/[a-z0-9][a-z0-9-]{0,63}$/;
const DESIGN_FIELDS = ['name', 'language', 'title', 'description', 'logoMediaId', 'faviconMediaId', 'headerMenuId', 'footerMenuId', 'footerText', 'theme', 'header', 'footer'] as const;
/** FROZEN (never rename): the prefix of the hash that identifies a visitor's address in stored submissions; a changed byte makes every stored hash unmatched. */
const SITE_IP_HASH_PREFIX = 'qd-site:';
const PREFIX_PATTERN = /^(\/[a-z0-9][a-z0-9-]{0,62}){1,3}$/;
const HOST_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
/** The address pattern of an item page named `path` in the tree: its parent's path and `[key]` (`/blog/post` is `/blog/[key]`, `/post` is `/[key]`). */
export function itemAddress(path: string): string {
    return `${path.slice(0, path.lastIndexOf('/'))}/[key]`;
}
/** The most builds a site makes an hour for text changes that flows cause. */
const FLOW_TEXT_REBUILDS_PER_HOUR = 60;
const scriptHash = (body: string): string => createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 20);
const BUILD_PATH = /^\/[A-Za-z0-9._~/-]*$/;
/** A file a theme or a block pack brought, as built: `/assets/theme.<hash>.<ext>` or `/assets/pack.<id>.<hash>.<ext>` (the hash is the first 20 hex characters of its SHA-256). */
export const THEME_ASSET = /^\/assets\/(?:(?:theme|pack\.[a-z][a-z0-9-]{1,39})\.[0-9a-f]{20}\.(js|css|png|jpg|jpeg|webp|gif|avif|svg|woff2)|site\.[0-9a-f]{20}\.(js))$/;
const ASSET_TYPES: Record<string, string> = { js: 'text/javascript', css: 'text/css', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml', woff2: 'font/woff2' };
/** Built files that hold bytes, not text: sent and stored as base64. */
const isBinaryType = (type: string) => /^(image\/(png|jpeg|webp|gif|avif)|font\/woff2)$/.test(type);
/**
 * The content type a build file's path implies (what the engine emits): `.css` is text/css, `.xml` application/xml, `.txt` text/plain, a path whose last
 * segment has no dot (a page path, `/`, `/404`) text/html; anything else is not a file of a site (undefined).
 */
export function expectedContentType(path: string): string | undefined {
    const asset = THEME_ASSET.exec(path);
    if (asset) return ASSET_TYPES[asset[1] ?? asset[2]];
    const last = path.slice(path.lastIndexOf('/') + 1);
    if (!last.includes('.')) return 'text/html';
    if (last.endsWith('.css')) return 'text/css';
    if (last.endsWith('.xml')) return 'application/xml';
    if (last.endsWith('.txt')) return 'text/plain';
    return undefined;
}

/** What is stored and served as a build file's Content-Type: the one its path implies with `; charset=utf-8` (every file of a site is text read as UTF-8); the parameters of the claimed type are ignored. */
export function storedContentType(path: string, claimed: string): string {
    const type = expectedContentType(path) ?? claimed.split(';')[0].trim().toLowerCase();
    return isBinaryType(type) || type === 'image/svg+xml' ? type : `${type}; charset=utf-8`;
}

const VIDEO_FRAME_SOURCES = ['https://www.youtube-nocookie.com/', 'https://player.vimeo.com/'];

/**
 * What the HTML of a build never contains (case-insensitive), whoever made it: a `<script` tag, a `<meta http-equiv`, a `<base` tag, a `javascript:` address as
 * the value of an attribute, an `<iframe` whose `src` is not on one of the two video hosts of the site's CSP. Returns what was found, or undefined.
 */
export function unsafeHtml(html: string, scriptsChecked = false): string | undefined {
    // With theme or pack scripts in the build, the pages are checked by `checkBuiltScripts` instead (the one script form there is), which is stricter than this pattern
    if (!scriptsChecked && (/<script[\s>/]/i.test(html) || /<script$/i.test(html))) return '<script>';
    // Every check below is linear in the size of the page: a fixed pattern is searched once, and what is looked for between a position and the next `>` is looked up
    // against positions found by one pass (the `>` that ends a tag is found once for all the tags before it), never by a scan that starts again at each candidate.
    const gt = new GreaterThan(html);
    const equiv = [...html.matchAll(/\bhttp-equiv/gi)].map((m) => m.index!);
    let at = 0;
    for (const m of html.matchAll(/<meta\b/gi)) {
        const from = m.index! + m[0].length;
        while (at < equiv.length && equiv[at] < from) at++;
        if (at < equiv.length && equiv[at] < gt.after(from)) return 'http-equiv';
    }
    if (/<base[\s>/]/i.test(html)) return '<base>';
    // an attribute value that starts with `javascript:`: `name = "javascript:`, the name holding a word character, quotes and spaces optional
    for (const m of html.matchAll(/javascript:/gi)) {
        let i = m.index! - 1;
        while (i >= 0 && /\s/.test(html[i])) i--;
        if (i >= 0 && (html[i] === '"' || html[i] === "'")) i--;
        while (i >= 0 && /\s/.test(html[i])) i--;
        if (i < 0 || html[i] !== '=') continue;
        i--;
        while (i >= 0 && /\s/.test(html[i])) i--;
        // the run of name characters before it must hold a word character
        let word = false;
        while (i >= 0 && /[\w:-]/.test(html[i])) {
            if (/\w/.test(html[i])) {
                word = true;
                break;
            }
            i--;
        }
        if (word) return 'a javascript: address';
    }
    // an <iframe> tag runs to the next `>`; the next search starts after it, as a global match does
    const frameEnd = new GreaterThan(html);
    const frames = /<iframe\b/gi;
    for (let m = frames.exec(html); m; m = frames.exec(html)) {
        const end = frameEnd.after(m.index + m[0].length);
        if (end === Infinity) break;
        const value = attributeValue(html, m.index + m[0].length, end, 'src').trim();
        if (!VIDEO_FRAME_SOURCES.some((p) => value.toLowerCase().startsWith(p))) return 'an <iframe> outside the video hosts';
        frames.lastIndex = end + 1;
    }
    return undefined;
}

/**
 * The value of the first attribute called `name` (case-insensitive, the whole attribute name: `data-src` is not `src`) in the tag text `html[from, end)`, or '' when it has none or no
 * value. One pass over the tag: names run to whitespace, `=`, `/` or `>`; a value is `"..."`, `'...'` or runs to whitespace.
 */
function attributeValue(html: string, from: number, end: number, name: string): string {
    let i = from;
    while (i < end) {
        while (i < end && /[\s/]/.test(html[i])) i++;
        const start = i;
        while (i < end && !/[\s=/>]/.test(html[i])) i++;
        const attribute = html.slice(start, i).toLowerCase();
        while (i < end && /\s/.test(html[i])) i++;
        let value = '';
        if (html[i] === '=') {
            i++;
            while (i < end && /\s/.test(html[i])) i++;
            const quote = html[i];
            if (quote === '"' || quote === "'") {
                let stop = i + 1;
                while (stop < end && html[stop] !== quote) stop++;
                value = html.slice(i + 1, stop);
                i = stop + 1;
            } else {
                const valueStart = i;
                while (i < end && !/\s/.test(html[i])) i++;
                value = html.slice(valueStart, i);
            }
        }
        if (attribute === name) return value;
        if (i === start) i++;
    }
    return '';
}

/** The position of the first `>` at or after a position, for positions asked in increasing order: one `indexOf` per `>` (Infinity: none). */
class GreaterThan {
    private found = -2;
    constructor(private readonly text: string) {}
    after(from: number): number {
        if (this.found === -1) return Infinity;
        if (this.found < from) {
            this.found = this.text.indexOf('>', from);
            if (this.found === -1) return Infinity;
        }
        return this.found;
    }
}

/** `YYYY-MM-DD` that is a real calendar date (2026-02-31 is not). */
export function isCalendarDate(value: string): boolean {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!m) return false;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const date = new Date(Date.UTC(y, mo - 1, d));
    return y >= 1 && date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** Rows an export reads at a time. */
export const EXPORT_PAGE = 500;
const BUILD_TYPES = ['text/html', 'text/css', 'application/xml', 'text/plain', ...Object.values(ASSET_TYPES)];
const BLOCK_ID = /^[A-Za-z0-9_-]{1,32}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** The permission of the filesystem plugin a caller needs to link a file of Files (an upload needs only `site:edit`: the folder is the site's own, set by a site admin). */
const FILES_READ_PERMISSION = 'files:read';
/** The largest document a preview answers (pictures and fonts of a theme travel inside it). */
const PREVIEW_FORM_ID = 'contact';
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
/** The `v` of a media address: the first 8 letters and digits of the file's etag. */
/** The last part of the public address: the file name made safe (`[A-Za-z0-9._-]`), with the extension of the type. */
const urlName = (m: { fileName: string; contentType: string }): string => {
    const type = typeOfContentType(m.contentType);
    return type ? safeFileName(m.fileName, type) : m.fileName.replace(/[^A-Za-z0-9._-]+/g, '-') || 'file';
};
export const etagPrefix = (etag: string): string => etag.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
const FIELD_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const RESERVED_FIELD_NAMES = ['website', '_page', '_block', '_consent'];
const FIELD_TYPES = ['text', 'email', 'tel', 'url', 'number', 'date', 'textarea', 'select', 'checkbox'] as const;
const MAX_ACTOR_LENGTH = 200;
const actorName = (caller: SiteCaller): string | null => (caller.name ? caller.name.slice(0, MAX_ACTOR_LENGTH) : null);

/** `<base><suffix>` within `max` code points: the base is cut by code points (never inside a surrogate pair), the suffix is kept whole. */
export function withSuffix(base: string, suffix: string, max: number): string {
    const room = max - [...suffix].length;
    const points = [...base];
    return (points.length > room ? points.slice(0, Math.max(0, room)).join('') : base) + suffix;
}

/** What two names are compared by: trimmed, NFC, the Unicode default lower-casing of JavaScript (no case folding: `Straße` and `STRASSE` differ). */
export const nameKey = (name: string): string => name.trim().normalize('NFC').toLowerCase();

const parseSource = (source: string): unknown => {
    try {
        return JSON.parse(source);
    } catch {
        return undefined;
    }
};

export { blockTypesOf, forEachBlock, hasTextBinding, treeHas };

/** Control characters (C0, C1 and DEL, NUL included) are removed from a text of a build log. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

/** The warnings of a build as they are stored: no control characters, each at most 500 code points, at most 100 lines (more: the first 99 and `… and N more`). */
export function cleanWarnings(list: string[]): string[] {
    const cut = list.map((w) => {
        const clean = w.replace(CONTROL_CHARACTERS, '');
        const points = [...clean];
        return points.length > 500 ? points.slice(0, 500).join('') : clean;
    });
    if (cut.length <= LIMITS.maxWarnings) return cut;
    return [...cut.slice(0, LIMITS.maxWarnings - 1), `… and ${cut.length - (LIMITS.maxWarnings - 1)} more`];
}

const isChromeKind = (kind: string): boolean => kind === 'header' || kind === 'footer';

/**
 * The message of an unknown site (or form): `<what> not found: <given>; <label>: name (id), …` for a caller who may read them (sorted by name, ordinal, ties by id; at
 * most 10, then `, …`; an entry without a name is its id alone), `…; there are no <label>` when there is none, and only `<what> not found: <given>` when `items` is
 * undefined (the caller may not read them: nothing is said about what exists).
 */
export function notFoundWithList(what: string, given: string, label: string, items: ReadonlyArray<{ id: string; name: string }> | undefined): string {
    if (items === undefined) return `${what} not found: ${given}`;
    if (items.length === 0) return `${what} not found: ${given}; there are no ${label}`;
    const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    const sorted = [...items].sort((a, b) => ordinal(a.name, b.name) || ordinal(a.id, b.id));
    const shown = sorted.slice(0, 10).map((i) => (i.name ? `${i.name} (${i.id})` : i.id)).join(', ');
    return `${what} not found: ${given}; ${label}: ${shown}${items.length > 10 ? ', …' : ''}`;
}

export class SiteService {
    readonly store: SiteStore;
    private readonly now: () => Date;
    private routing?: { at: number; table: RoutingEntry[] };
    private readonly locks = new Map<string, Promise<unknown>>();

    /** Installed themes: upload, check, list, files, download, remove. */
    readonly themes: SiteThemes;

    /** Themes from the Plugin store (browse, install, update). */
    readonly themeStore: SiteThemeStore;

    /** Blocks that other plugins add (`site.blocks`): `register(pack)` and `unregister(id)`. */
    readonly blocks: SiteBlockPacks;

    constructor(readonly options: SiteServiceOptions) {
        this.store = options.store;
        this.now = options.now ?? (() => new Date());
        this.blocks = new SiteBlockPacks({ now: () => this.now(), warn: (m) => this.options.logger?.warn(m), onChange: () => undefined, hasTheme: (id) => this.themes.knownIds.has(id), capabilitiesOf: (plugin) => this.options.plugins?.()?.capabilitiesOf(plugin), ...(options.blockPacks ? { disabled: () => options.blockPacks!.disabled(), saveDisabled: (ids) => options.blockPacks!.save(ids) } : {}) });
        this.blocks.originAllowed = async (origin) => {
            try {
                const host = new URL(origin).hostname;
                return (await this.routingTable()).some((e) => e.hosts.includes(host.toLowerCase()));
            } catch {
                return false;
            }
        };
        this.themes = new SiteThemes({
            updateOf: (theme) => this.themeStore.peekUpdate(theme),
            hasPack: (id) => this.blocks.registered(id),
            store: options.store,
            require: (caller, permission) => this.require(caller, permission),
            audit: (event, caller, target, details, properties) => this.audit(event, caller, target, details, properties),
            locked: (key, fn) => this.locked(key, fn),
            now: () => this.now(),
            scripts: () => this.options.themeScripts ?? 'allow',
            prefix: '/api/v1/qd/site',
            reservedSegments: () => this.options.serverSegments?.() ?? [],
            emit: async (type, data) => {
                try {
                    await this.options.publishEvent?.(type, data);
                } catch (err) {
                    this.options.logger?.warn(`site: publishing the event ${type} failed: ${String(err)}`);
                }
            },
        });
        this.themeStore = new SiteThemeStore({ api: () => this.options.pluginStore?.(), themes: this.themes, now: () => this.now().getTime(), system: SYSTEM_CALLER, prefix: '/api/v1/qd/site', warn: (m) => this.options.logger?.warn(m) });
        this.data = new SiteData({
            store: options.store,
            sources: options.sources ?? (() => []),
            explorer: options.explorer ?? (() => undefined),
            maxRows: () => this.dataMaxRows,
            cacheSeconds: () => this.dataCacheSeconds,
            now: () => this.now().getTime(),
            warn: (m) => options.logger?.warn(m),
        });
        this.actions = new SiteActions({
        store: options.store,
        flows: () => {
            const f = this.options.flows?.();
            return f && typeof f.get === 'function' && typeof f.create === 'function' ? (f as FlowsPort) : undefined;
        },
        tasks: () => {
            const t = this.options.tasks?.();
            return t && typeof t.getMembers === 'function' && typeof t.setMembers === 'function' ? t : undefined;
        },
        now: () => this.now(),
        require: (caller, permission) => this.require(caller, permission),
        lockSite: (siteId, fn) => this.lockSite(siteId, fn),
        locked: (key, fn) => this.locked(key, fn),
        audit: (event, caller, target, details, properties) => this.audit(event, caller, target, details, properties),
        emit: (type, site, data) => this.emit(type, site, data),
        hashIp: (ip) => this.hashIp(ip),
        requireSite: (id) => this.requireSite(id),
        limits: () => ({ perVisitor: this.options.actionsPerVisitorPerHour, perSite: this.options.actionsPerSitePerHour }),
        warn: (m) => this.options.logger?.warn(m),
    });
    }

    /** Rows of the collections sites use: what is offered, allowed, fetched and cached. */
    readonly data: SiteData;

    /** The things buttons start: actions, their recipes, the press and its counters. */
    readonly actions: SiteActions;

    get dataMaxRows(): number {
        return Math.min(LIMITS.maxDataMaxRows, Math.max(1, Math.round(this.options.dataMaxRows ?? 1000)));
    }
    get dataCacheSeconds(): number {
        return Math.max(0, this.options.dataCacheSeconds ?? 30);
    }

    /** Own writes that change rows: drops this process's cache and tells the other copies (`site:data-changed`). */
    private async dataChanged(source: string, collection?: string): Promise<void> {
        this.data.invalidate(source, collection);
        try {
            await this.options.publishEvent?.(SITE_DATA_CHANGED_EVENT, { source, ...(collection ? { collection } : {}) });
        } catch (err) {
            this.options.logger?.warn(`site: publishing the event failed: ${String(err)}`);
        }
    }

    /** The lock of every write that can break a reference of the site's documents (pages, parts, the theme, header and footer, menus, media, forms). */
    private lockSite<T>(siteId: string, fn: () => Promise<T>): Promise<T> {
        return this.locked(`pages:${siteId}`, fn);
    }

    private iso(): string {
        return this.now().toISOString();
    }

    get render(): 'server' | 'client' {
        return this.options.render ?? 'server';
    }
    get maxUploadBytes(): number {
        return Math.round((this.options.maxUploadMb ?? 10) * 1024 * 1024);
    }
    get cacheSeconds(): number {
        return this.options.cacheSeconds ?? 60;
    }

    // ---------------------------------------------------------------- plumbing

    /** One at a time per key (publishing and address changes of a site), in this process. */
    private async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.locks.get(key) ?? Promise.resolve();
        const run = previous.then(fn, fn);
        const tail = run.catch(() => undefined);
        this.locks.set(key, tail);
        try {
            return await run;
        } finally {
            if (this.locks.get(key) === tail) this.locks.delete(key);
        }
    }

    /** Forgets the routing table (every write, and the event of another copy). */
    invalidateRouting(): void {
        this.routing = undefined;
        this.isolated = undefined;
    }

    private isolated?: { at: number; table: Array<{ siteId: string; hosts: string[] }> };
    /** The last table that was read: used when a reload fails, so a site database that is down never takes the Console down (hosts known to be isolated stay isolated; with no table ever read nothing is known). */
    private lastIsolated: Array<{ siteId: string; hosts: string[] }> = [];
    private isolationDown = false;

    /** The site whose hosts answer only the site, for the host names a request carries (the `Host` header and the host Express derived), at most 5 seconds old; undefined when none is isolated. */
    async isolatedSiteOf(hostNames: string[]): Promise<{ siteId: string; hosts: string[] } | undefined> {
        const cached = this.isolated;
        if (!cached || Date.now() - cached.at >= ROUTING_TTL_MS) {
            try {
                const table = await this.store.isolatedHosts();
                this.isolated = { at: Date.now(), table };
                this.lastIsolated = table;
                if (this.isolationDown) {
                    this.isolationDown = false;
                    this.options.isolationHealth?.(undefined);
                }
            } catch (err) {
                // keep the last good table and ask again in a few seconds, not on every request; the first failure of an episode is logged and reported
                this.isolated = { at: Date.now(), table: this.lastIsolated };
                if (!this.isolationDown) {
                    this.isolationDown = true;
                    this.options.logger?.warn(`site: the hosts that answer only a site could not be read, the last known ones are used: ${err instanceof Error ? err.message : String(err)}`);
                    this.options.isolationHealth?.('the site database cannot be read: the last known site-only hosts are used');
                }
            }
        }
        const wanted = hostNames.map(normalizeHost).filter(Boolean);
        return this.isolated!.table.find((e) => e.hosts.some((h) => wanted.includes(normalizeHost(h))));
    }

    /** Whether the site can be reached on a host that also serves the Console: it has no host, or its hosts are not isolated. */
    sharesConsoleAddress(s: Pick<SiteRecord, 'hosts' | 'isolateHost'>): boolean {
        return !(s.isolateHost && s.hosts.length > 0);
    }

    /**
     * Whether the live pages run a script without the sandbox: an owner script, a script of a trusted or bundled theme, or a script of a block pack the pages use (a page that is
     * sandboxed - an untrusted theme's script and no owner script - runs its packs' scripts in the sandbox too). The two files of the engine alone (consent banner, forms) do not
     * count: they are this server's own code.
     */
    private async liveRunsUnsandboxedScript(s: SiteRecord): Promise<boolean> {
        const live = s.activeVersionId ? await this.store.getVersion(s.activeVersionId) : undefined;
        if (!live) return false;
        if ((live.scriptIds ?? []).length > 0) return true;
        const themeRecord = live.themeId ? await this.store.getTheme(live.themeId) : undefined;
        const themeHasScripts = (live.themeScripts ?? []).length > 0 && !!themeRecord && this.themes.scriptsActive(themeRecord);
        if (themeHasScripts && live.themeTrusted === true) return true;
        const sandboxed = themeHasScripts && live.themeTrusted !== true;
        if (sandboxed) return false;
        return (live.packs ?? []).some((p) => !!this.blocks.pack(p.id)?.js?.length);
    }

    /** The sites that have an active version, at most 5 seconds old. */
    async routingTable(): Promise<RoutingEntry[]> {
        const cached = this.routing;
        if (cached && Date.now() - cached.at < ROUTING_TTL_MS) return cached.table;
        const table = await this.store.routingTable();
        this.routing = { at: Date.now(), table };
        return table;
    }

    /**
     * Raises one of the site's events with `siteId` and `siteName` (every event carries both, so a flow filters on its site). Never throws: a failing bus is logged.
     * Callers inside a lock do not await it (`void this.emit(...)`): a subscriber must not be able to hold the site's lock.
     */
    private async emit(type: string, site: { id: string; name: string }, data: Record<string, unknown> = {}): Promise<void> {
        try {
            const ctx = this.cause.getStore();
            const chain = ctx?.hops === undefined ? undefined : { hops: ctx.hops + 1, ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}) };
            await this.options.publishEvent?.(type, { siteId: site.id, siteName: site.name, ...data }, chain);
        } catch (err) {
            this.options.logger?.warn(`site: publishing the event ${type} failed: ${String(err)}`);
        }
    }

    /** What is behind the work being done: a step of a flow (its run's depth and correlation id travel into the events the work raises) or a build the server started by itself. */
    private readonly cause = new AsyncLocalStorage<{ hops?: number; correlationId?: string; cause: 'flow' | 'auto' }>();

    /** Runs `work` as a step of a flow run: the events it raises are one hop deeper than the run. Without a flow, just runs it. */
    withFlow<T>(flow: { hops?: number; correlationId?: string } | undefined, work: () => Promise<T>): Promise<T> {
        return flow ? this.cause.run({ hops: flow.hops ?? 0, ...(flow.correlationId ? { correlationId: flow.correlationId } : {}), cause: 'flow' }, work) : work();
    }

    /** `flow` for what a step of a flow caused, `auto` for a build the server started by itself, `person` otherwise. */
    private causeNow(): 'flow' | 'person' | 'auto' {
        return this.cause.getStore()?.cause ?? 'person';
    }

    /** Runs `work` as a build the server started by itself (it keeps the depth of the flow that caused it, when one did). */
    private asAuto<T>(work: () => Promise<T>): Promise<T> {
        const outer = this.cause.getStore();
        return this.cause.run({ ...(outer?.hops === undefined ? {} : { hops: outer.hops }), ...(outer?.correlationId ? { correlationId: outer.correlationId } : {}), cause: 'auto' }, work);
    }

    private readonly staging = new AsyncLocalStorage<{ audits: Array<() => Promise<void>>; undo: Array<() => Promise<void>> }>();

    /**
     * Runs a change that writes several things as one: what it audits waits until it succeeds (then goes out in order), and when it throws, what it made (parts, forms, media
     * rows and their files, pages) is taken back in reverse order. Nested calls join the outer one. Nothing audited for a change that did not happen.
     */
    private async staged<T>(fn: () => Promise<T>): Promise<T> {
        if (this.staging.getStore()) return fn();
        const stage = { audits: [] as Array<() => Promise<void>>, undo: [] as Array<() => Promise<void>> };
        let result: T;
        try {
            result = await this.staging.run(stage, fn);
        } catch (err) {
            for (const undo of stage.undo.reverse()) await undo().catch((e) => this.options.logger?.warn(`site: taking back a change failed: ${String(e)}`));
            throw err;
        }
        for (const audit of stage.audits) await audit();
        return result;
    }

    /**
     * Runs `work` (an event) once the staged change has succeeded: inside one it waits with the audits and is dropped when the change is taken back; outside one it runs now.
     * Never awaited by the change, and never throws.
     */
    private afterCommit(work: () => Promise<void>): void {
        const stage = this.staging.getStore();
        if (stage) stage.audits.push(async () => void (await work().catch(() => undefined)));
        else void work().catch(() => undefined);
    }

    /** What to do to take back a write when the staged change fails (nothing outside one). */
    private onUndo(undo: () => Promise<void>): void {
        this.staging.getStore()?.undo.push(undo);
    }

    private async audit(event: string, caller: SiteCaller, target: string, details: string, properties: Record<string, unknown> & { siteId?: string } = {}): Promise<void> {
        const stage = this.staging.getStore();
        if (stage) {
            stage.audits.push(() => this.auditNow(event, caller, target, details, properties));
            return;
        }
        await this.auditNow(event, caller, target, details, properties);
    }

    private async auditNow(event: string, caller: SiteCaller, target: string, details: string, properties: Record<string, unknown> & { siteId?: string }): Promise<void> {
        this.invalidateRouting();
        try {
            await this.options.changed?.(event, properties);
        } catch (err) {
            this.options.logger?.warn(`site: change hook failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!this.options.audit) return;
        try {
            const username = caller.name ?? 'system';
            await this.options.audit({ event, username, actor: username, target, details, properties });
        } catch (err) {
            this.options.logger?.warn(`site: audit failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /** Throws 403 when the caller lacks the permission (the controller checks `site:publish` before it reads a build upload). */
    requirePermission(caller: SiteCaller, permission: string): void {
        this.require(caller, permission);
    }

    private require(caller: SiteCaller, permission: string): void {
        if (!caller.can(permission)) throw new SiteError(`forbidden: missing permission ${permission}`, 403);
    }

    private async requireSite(id: string): Promise<SiteRecord> {
        const site = ID_PATTERN.test(id) ? await this.store.getSite(id) : undefined;
        if (!site) throw new SiteError('site not found', 404);
        return site;
    }

    private async requirePage(id: string): Promise<{ page: PageRecord; site: SiteRecord }> {
        const page = ID_PATTERN.test(id) ? await this.store.getPage(id) : undefined;
        if (!page) throw new SiteError('page not found', 404);
        return { page, site: await this.requireSite(page.siteId) };
    }

    private paged<T>(items: T[], query: Json): { items: T[]; total: number } {
        const { skip, size } = v.pageParams(query);
        return { items: items.slice(skip, skip + size), total: items.length };
    }

    // ---------------------------------------------------------------- info

    info() {
        return { engine: ENGINE, engineVersion: ENGINE_VERSION, render: this.render, maxUploadBytes: this.maxUploadBytes, mediaTypes: MEDIA_TYPES };
    }

    /** The block catalogue of the engine. */
    /** `POST /block-packs/{id}/disable|enable`: switches a pack off or on (`site:admin`); the setting `disabledBlockPacks`. A switched-off pack's blocks are placeholders and its scripts do not run. */
    async setBlockPackDisabled(id: string, disabled: boolean, caller: SiteCaller) {
        this.require(caller, SitePermissions.Admin);
        if (!/^[a-z][a-z0-9-]{1,39}$/.test(id) || !this.blocks.registered(id)) throw new SiteError('block pack not found', 404, undefined, 'not_found');
        const was = this.blocks.isDisabled(id);
        await this.blocks.setDisabled(id, disabled);
        // the live pages of a site that shows blocks of the pack are out of date: they have the placeholders (or the blocks) the other way round
        if (was !== disabled) await this.store.bumpSource(await this.sitesShowingPack(id));
        await this.audit(disabled ? 'site.blockpack.disable' : 'site.blockpack.enable', caller, `blockpack:${id}`, `Block pack "${id}" ${disabled ? 'switched off' : 'switched on'}`, { packId: id });
        return this.blocks.get(id);
    }

    /** The ids of the sites whose live version has a block of the pack in its pages (read from the source it was published from). */
    private async sitesShowingPack(packId: string): Promise<string[]> {
        const out: string[] = [];
        for (const site of await this.store.listSites()) {
            const source = site.activeVersionId ? await this.store.getVersionSource(site.activeVersionId) : undefined;
            if (!source) continue;
            const types = blockTypesOf(parseSource(source));
            if ([...types].some((t) => t.startsWith(`${packId}:`))) out.push(site.id);
        }
        return out;
    }

    /** `GET /block-packs`: the packs the plugins registered (`site.blocks`), by id, paged. */
    listBlockPacks(query: Record<string, unknown>) {
        const { page, size } = v.pageParams(query);
        return this.blocks.list(page, size);
    }

    catalog() {
        return catalog;
    }

    /** The catalogue of a site: the engine's blocks with its theme's block styles, then the theme's own blocks. */
    async catalogOfSite(siteId: string) {
        await this.requireSite(siteId);
        return this.catalogOf(siteId);
    }

    private async catalogOf(siteId: string) {
        const site = await this.store.getSite(siteId);
        const bt = site?.themeId ? await this.themes.bundleTheme(site.themeId) : undefined;
        const packs = this.blocks.bundlePacks();
        if (!bt && !packs.length) return catalog;
        const made = catalogFor(bt?.theme ?? null, packs);
        // the blocks of a pack say whose they are, so the palette can group them by plugin
        const names = new Map(packs.map((p) => [p.id, p.name]));
        return { ...made, blocks: made.blocks.map((b) => { const id = b.type.slice(0, b.type.indexOf(':')); return b.type.includes(':') && names.has(id) ? { ...b, pack: { id, name: names.get(id)! } } : b; }) };
    }

    async stats() {
        const [sites, pages, newSubmissions] = await Promise.all([this.store.countSites(), this.store.countPages(), this.store.newSubmissionCount()]);
        return { sites, pages, newSubmissions };
    }

    // ---------------------------------------------------------------- sites

    /** Whether the live pages are out of date: something that feeds them changed after the source of the live version was read, and they were not built again for it. */
    private async rebuildNeededOf(s: SiteRecord): Promise<boolean> {
        if (!s.activeVersionId) return false;
        const live = await this.store.getVersion(s.activeVersionId);
        const fresh = (await this.store.getSite(s.id))?.sourceRevision ?? s.sourceRevision;
        return !!live && fresh > (live.sourceRevision ?? 0);
    }

    private async siteJson(s: SiteRecord) {
        const shares = this.sharesConsoleAddress(s);
        return {
            rebuildNeeded: await this.rebuildNeededOf(s),
            isolateHost: s.isolateHost,
            sharesConsoleAddress: shares,
            scriptsShareConsole: shares && (await this.liveRunsUnsandboxedScript(s)),
            id: s.id, name: s.name, pathPrefix: s.pathPrefix, hosts: s.hosts, baseUrl: s.baseUrl, language: s.language, title: s.title, description: s.description,
            logoMediaId: s.logoMediaId, faviconMediaId: s.faviconMediaId, headerMenuId: s.headerMenuId, footerMenuId: s.footerMenuId, footerText: s.footerText, mediaFolder: s.mediaFolder, indexable: s.indexable,
            theme: s.theme, homePageId: s.homePageId, header: s.header, footer: s.footer, dataCollections: s.dataCollections, scripts: s.scripts ?? [], consent: s.consent ?? {}, maintenance: s.maintenance ?? null, activeVersionId: s.activeVersionId, revision: s.revision, createdAt: s.createdAt, updatedAt: s.updatedAt,
            themeId: s.themeId ?? 'base', themeVersion: s.themeVersion, themeScheme: s.themeScheme, pageCount: await this.store.countPages(s.id), url: s.baseUrl || s.pathPrefix || '/',
        };
    }

    /** The error text of an unknown site for an MCP tool or a command (never for a visitor): names the sites the caller may read, nothing about them without `site:read`. */
    async siteNotFoundMessage(given: string, caller: SiteCaller): Promise<string> {
        return notFoundWithList('site', given, 'sites', caller.can('site:read') ? await this.store.listSites() : undefined);
    }

    async listSites(query: Json) {
        const { skip, size } = v.pageParams(query);
        const q = v.queryString(query, 'q')?.trim().toLowerCase();
        const every = await this.store.listSites();
        const all = q ? every.filter((s) => [s.name, s.pathPrefix, ...s.hosts].some((text) => text.toLowerCase().includes(q))) : every;
        return { items: await Promise.all(all.slice(skip, skip + size).map((s) => this.siteJson(s))), total: all.length };
    }

    /** A site by its id, else by its exact name (a flow names the site it works on); undefined when none. */
    async findSite(ref: string): Promise<SiteRecord | undefined> {
        if (ID_PATTERN.test(ref)) {
            const byId = await this.store.getSite(ref);
            if (byId) return byId;
        }
        return (await this.store.listSites()).find((s) => s.name === ref);
    }

    /** A page of a site by its id, else by its path (`/about`); with its path and state. */
    async findPage(siteId: string, ref: string): Promise<{ id: string; title: string; path: string; state: PageState } | undefined> {
        const pages = await this.store.listPages(siteId);
        const paths = this.pathsOf(pages);
        const page = pages.find((p) => p.id === ref) ?? pages.find((p) => paths.get(p.id) === ref);
        return page ? { id: page.id, title: page.title, path: paths.get(page.id) ?? joinPath('/', page.slug), state: stateOf(page) } : undefined;
    }

    /** The pages "Publish the site" takes: those that are not live as they are now (drafts and changed pages), in tree order. */
    async pagesToPublish(siteId: string): Promise<string[]> {
        return this.treeOrder(await this.store.listPages(siteId)).filter((p) => stateOf(p) !== 'published').map((p) => p.id);
    }

    async getSite(id: string) {
        const site = await this.requireSite(id);
        return { ...(await this.siteJson(site)), mediaFolderResolved: await this.mediaFolderResolved(site), themeScripts: await this.themeScriptState(site), packWarnings: await this.packOriginWarnings(site) };
    }

    /** The folder uploads go to right now (read-only, for `GET /sites/{id}`): `null` without the Files service or a writable root. */
    private async mediaFolderResolved(site: SiteRecord): Promise<string | null> {
        if (site.mediaFolder) return site.mediaFolder;
        try {
            return await this.mediaFolderOf(site);
        } catch {
            return null;
        }
    }

    private readPrefix(body: Json): string | undefined {
        const value = v.text(body, 'pathPrefix', 200);
        if (value === undefined || value === null) return undefined;
        if (value === '') return '';
        if (!PREFIX_PATTERN.test(value)) throw new SiteError('pathPrefix must be empty or 1 to 3 segments like /blog (lowercase letters, digits and hyphens)', 400, 'pathPrefix');
        if ((RESERVED_PREFIX_SEGMENTS as readonly string[]).includes(value.split('/')[1])) throw new SiteError(`pathPrefix cannot start with /${value.split('/')[1]}`, 400, 'pathPrefix', 'reserved_prefix');
        return value;
    }

    private readHosts(body: Json): string[] | undefined {
        const value = body.hosts;
        if (value === undefined) return undefined;
        if (value === null) return [];
        if (!Array.isArray(value)) throw new SiteError('hosts must be a list of host names', 400, 'hosts');
        const out: string[] = [];
        for (const item of value) {
            if (typeof item !== 'string') throw new SiteError('hosts must be a list of host names', 400, 'hosts');
            const host = item.trim().toLowerCase();
            if (!host || host.length > 253 || !HOST_PATTERN.test(host)) throw new SiteError(`"${item}" is not a host name (lowercase, without port)`, 400, 'hosts');
            if (!out.includes(host)) out.push(host);
        }
        if (out.length > LIMITS.maxHosts) throw new SiteError(`at most ${LIMITS.maxHosts} hosts`, 400, 'hosts');
        return out;
    }

    private readBaseUrl(body: Json): string | undefined {
        const value = v.text(body, 'baseUrl', 500);
        if (value === undefined || value === null || value === '') return value === undefined ? undefined : '';
        if (!v.isAbsoluteHttpUrl(value) || value.endsWith('/')) throw new SiteError('baseUrl must be an absolute http or https URL without a trailing slash', 400, 'baseUrl');
        return value;
    }

    /** The site that has the same address, if any: equal prefixes and either no hosts or a shared host. */
    private async findClash(candidate: { id?: string; pathPrefix: string; hosts: string[] }): Promise<SiteRecord | undefined> {
        for (const other of await this.store.listSites()) {
            if (other.id === candidate.id || other.pathPrefix !== candidate.pathPrefix) continue;
            if (other.hosts.length === 0 || candidate.hosts.length === 0 || other.hosts.some((h) => candidate.hosts.includes(h))) return other;
        }
        return undefined;
    }

    /** Two sites conflict when their prefixes are equal and either has no hosts or they share a host. */
    private async checkAddress(candidate: { id?: string; pathPrefix: string; hosts: string[] }): Promise<void> {
        if (await this.findClash(candidate)) throw new SiteError('another site already has this address (path prefix and hosts)', 409, 'pathPrefix', 'address_taken');
    }

    /**
     * Checks an address without saving it, with the rules of the save path (same readers, same clash test). Answers `{ ok, addresses, errors }`: every resulting address
     * with its state (`served`, `host_not_allowed`: the server answers only the hosts it lists, `taken`: another site has it) and the problems as `{ field, code, message }`.
     */
    async checkSiteAddress(body: unknown, origin: string) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        const siteId = typeof body.siteId === 'string' && body.siteId ? body.siteId : undefined;
        if (siteId) await this.requireSite(siteId);
        const errors: { field: string; code: string; message: string }[] = [];
        let pathPrefix = '';
        let hosts: string[] = [];
        const attempt = (read: () => void) => {
            try {
                read();
            } catch (err) {
                if (!(err instanceof SiteError)) throw err;
                errors.push({ field: err.field ?? 'pathPrefix', code: err.code, message: err.message });
            }
        };
        attempt(() => (pathPrefix = this.readPrefix(body) ?? ''));
        attempt(() => (hosts = this.readHosts(body) ?? []));
        const addresses: { url: string; host: string; state: 'served' | 'host_not_allowed' | 'taken'; takenBy?: { id: string; name: string } }[] = [];
        if (errors.length === 0) {
            const clash = await this.findClash({ id: siteId, pathPrefix, hosts });
            if (clash) errors.push({ field: 'pathPrefix', code: 'address_taken', message: `the site "${clash.name}" already has this address (path prefix and hosts)` });
            const policy = this.options.hostCheck?.();
            const originHost = origin.replace(/^[a-z]+:\/\//, '');
            const list = hosts.length ? hosts : [originHost];
            for (const host of list) {
                const taken = clash && (clash.hosts.length === 0 || hosts.length === 0 || clash.hosts.includes(host)) ? clash : undefined;
                const state = taken ? 'taken' : hosts.length && policy?.enforcing && !policy.knows(host) ? 'host_not_allowed' : 'served';
                addresses.push({ url: `${hosts.length ? `https://${host}` : origin}${pathPrefix || '/'}`, host, state, ...(taken ? { takenBy: { id: taken.id, name: taken.name } } : {}) });
            }
        }
        // Notes: not problems, things the person should know about the address
        const notes: string[] = [];
        if (errors.length === 0 && pathPrefix === '' && this.options.rootCheck?.()?.consoleRedirect?.()) notes.push('console_root_redirect');
        return { ok: errors.length === 0, addresses, errors, notes };
    }

    /** Whether a live site answers `GET /` for this `Host`. */
    async servesRoot(host: string): Promise<boolean> {
        return !!pickSite(await this.routingTable(), hostnameOf(host), '/');
    }

    /** The theme of a request, validated with the engine; a custom font must be a `font/woff2` upload of the site (`unknown_media` otherwise). */
    private async readTheme(body: Json, siteId?: string): Promise<ThemeTokens | undefined> {
        if (body.theme === undefined || body.theme === null) return undefined;
        const fonts = siteId ? [...(await this.usableMedia(siteId)).values()].filter((m) => m.contentType === 'font/woff2').map((m) => m.id) : [];
        const errors = validateTheme(body.theme, { mediaIds: fonts });
        if (errors.length) throw new SiteError('the theme is not valid', 400, 'theme', 'invalid_theme', { errors });
        return body.theme as ThemeTokens;
    }

    async createSite(body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Admin);
        const name = v.text(body, 'name', 200, { required: true })!;
        const pathPrefix = this.readPrefix(body) ?? '';
        const hosts = this.readHosts(body) ?? [];
        const baseUrl = this.readBaseUrl(body) ?? '';
        const language = v.language(v.text(body, 'language', 35)) ?? 'en';
        const title = v.text(body, 'title', 200) || name;
        const description = v.text(body, 'description', 500) ?? '';
        const indexable = v.boolean(body, 'indexable') ?? true;
        const fromTheme = await this.readNewSiteTheme(body);
        const theme = (await this.readTheme(body)) ?? (fromTheme ? keepSiteOwn(tokensOf(fromTheme.manifest, fromTheme.scheme), defaultTheme, new Set()).tokens : structuredClone(defaultTheme));
        const now = this.iso();
        const site = await this.withThemeLock(fromTheme?.themeId, () => this.locked('addresses', async () => {
            if (fromTheme && fromTheme.themeId !== BASE_THEME_ID && !(await this.themes.manifestOf(fromTheme.themeId))) throw new SiteError(`the theme "${fromTheme.themeId}" is not installed`, 400, 'themeId', 'unknown_theme');
            await this.checkAddress({ pathPrefix, hosts });
            const home: PageRecord = {
                id: newId(), siteId: newId(), parentId: '', slug: '', title: name, position: 0, layout: 'default', document: structuredClone(templates.find((t) => t.id === 'blank')!.document),
                seoTitle: '', seoDescription: '', seoOgImageMediaId: null, seoCanonicalUrl: '', seoNoindex: false, inSitemap: true, header: 'default', footer: 'default', kind: 'page', itemCollection: '', status: 'draft', publishedRevision: null, publishedAt: null,
                revision: 1, createdAt: now, updatedAt: now, createdBy: actorName(caller), updatedBy: actorName(caller),
            };
            const record: SiteRecord = {
                id: home.siteId, name, pathPrefix, hosts, isolateHost: false, baseUrl, language, title, description, logoMediaId: null, faviconMediaId: null, headerMenuId: null, footerMenuId: null, footerText: '', mediaFolder: '',
                indexable, theme, homePageId: home.id, header: null, footer: null, dataCollections: [], themeId: fromTheme && fromTheme.themeId !== BASE_THEME_ID ? fromTheme.themeId : null, themeVersion: fromTheme && fromTheme.themeId !== BASE_THEME_ID ? fromTheme.manifest.version : null, themeScheme: fromTheme?.scheme ?? null, activeVersionId: null, revision: 1, sourceRevision: 0, createdAt: now, updatedAt: now,
            };
            await this.store.saveSite(record, { create: true });
            await this.store.savePage(home, { create: true, revision: { pageId: home.id, revision: 1, snapshot: snapshotOf(home), createdAt: now, createdBy: actorName(caller) }, keepRevisions: LIMITS.maxRevisions });
            return record;
        }));
        let warnings: SiteWarning[] = [];
        let withTheme = site;
        if (fromTheme) {
            try {
                ({ site: withTheme, warnings } = await this.staged(() => this.startFromTheme(site, fromTheme, caller)));
            } catch (err) {
                // A site that could not be made from its theme is not left half made
                await this.store.deleteSite(site.id).catch(() => undefined);
                throw err;
            }
        }
        await this.audit('site.site.create', caller, `site:${site.id}`, `Site "${name}" created${fromTheme ? ` from theme ${fromTheme.themeId}` : ''}`, { siteId: site.id, ...(fromTheme ? { themeId: fromTheme.themeId, pages: fromTheme.pages.length } : {}) });
        if (fromTheme) await this.emit('site:theme-applied', withTheme, { themeId: fromTheme.themeId, themeVersion: withTheme.themeVersion, scheme: withTheme.themeScheme, change: 'create' });
        return fromTheme ? { ...(await this.siteJson(withTheme)), warnings } : this.siteJson(site);
    }

    async updateSite(id: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        const first = await this.requireSite(id);
        // The permission of every field the request changes comes first, before anything is parsed or looked up (403 before 400)
        const nullable = new Set<string>(['header', 'footer', 'logoMediaId', 'faviconMediaId', 'headerMenuId', 'footerMenuId']);
        for (const key of [...ADMIN_FIELDS, ...DESIGN_FIELDS] as Array<keyof SiteRecord & string>) {
            let raw = body[key];
            if (raw === undefined || (raw === null && !nullable.has(key))) continue;
            if (raw === '' && nullable.has(key)) raw = null;
            if (canonicalJson(raw) === canonicalJson(first[key])) continue;
            this.requireField(caller, (ADMIN_FIELDS as readonly string[]).includes(key) ? SitePermissions.Admin : SitePermissions.Design, key);
        }
        // The owner's own scripts run in every visitor's browser: changing them (or the consent banner texts) needs `site:scripts`, whatever else the request holds
        if (body.scripts !== undefined && canonicalJson(body.scripts) !== canonicalJson(first.scripts ?? [])) this.requireField(caller, SitePermissions.Scripts, 'scripts');
        if (body.consent !== undefined && canonicalJson(body.consent) !== canonicalJson(first.consent ?? {})) this.requireField(caller, SitePermissions.Scripts, 'consent');
        const { site, next, touched, version, rebuildNeeded } = await this.lockSite(id, async () => {
            const site = await this.requireSite(id);
            const next: SiteRecord = { ...site, hosts: [...site.hosts] };
            const touched = new Set<string>();
            const set = <K extends keyof SiteRecord>(key: K, value: SiteRecord[K] | undefined) => {
                if (value === undefined) return;
                if (canonicalJson(value) !== canonicalJson(site[key])) touched.add(key);
                next[key] = value;
            };
            set('name', v.text(body, 'name', 200, { required: body.name !== undefined }) ?? undefined);
            set('pathPrefix', this.readPrefix(body));
            set('hosts', this.readHosts(body));
            set('isolateHost', v.boolean(body, 'isolateHost'));
            set('baseUrl', this.readBaseUrl(body));
            set('language', v.language(v.text(body, 'language', 35)));
            set('title', v.text(body, 'title', 200, { required: body.title !== undefined }) ?? undefined);
            set('description', v.text(body, 'description', 500) ?? undefined);
            set('footerText', v.text(body, 'footerText', 2000, { keepWhitespace: true }) ?? undefined);
            set('indexable', v.boolean(body, 'indexable'));
            set('theme', await this.readTheme(body, site.id));
            set('header', this.readSiteChrome(body, 'header'));
            set('footer', this.readSiteChrome(body, 'footer'));
            set('dataCollections', this.readDataCollections(body));
            set('mediaFolder', this.readMediaFolder(body));
            set('scripts', await this.readScripts(body, site.id));
            set('consent', this.readConsent(body));
            for (const key of ['logoMediaId', 'faviconMediaId', 'headerMenuId', 'footerMenuId'] as const) {
                if (body[key] === undefined) continue;
                if (body[key] !== null && typeof body[key] !== 'string') throw new SiteError(`${key} must be an id or null`, 400, key);
                set(key, (body[key] as string | null) || null);
            }
            // The permission again for what the parsed values changed (a value that parses to something else than it looked like)
            for (const key of touched) {
                if ((ADMIN_FIELDS as readonly string[]).includes(key)) this.requireField(caller, SitePermissions.Admin, key);
                else if ((DESIGN_FIELDS as readonly string[]).includes(key)) this.requireField(caller, SitePermissions.Design, key);
                else if (key === 'scripts' || key === 'consent') this.requireField(caller, SitePermissions.Scripts, key);
            }
            if (touched.has('logoMediaId') || touched.has('faviconMediaId')) {
                const media = await this.usableMedia(site.id);
                for (const key of ['logoMediaId', 'faviconMediaId'] as const) {
                    const mediaId = next[key];
                    if (mediaId && !media.get(mediaId)?.contentType.startsWith('image/')) throw new SiteError(`${key} must be an image of this site`, 400, key, 'unknown_media');
                }
            }
            for (const key of ['header', 'footer'] as const) {
                if (!touched.has(key) || !next[key]) continue;
                const errors = validateChrome({ [key]: next[key] }, await this.partsMap(site.id), { site: true });
                if (errors.length) throw new SiteError(errors[0].message, 400, key, errors[0].code);
            }
            for (const key of ['headerMenuId', 'footerMenuId'] as const) {
                if (touched.has(key) && next[key] && (await this.store.getMenu(next[key]!))?.siteId !== site.id) throw new SiteError(`${key} must be a menu of this site`, 400, key, 'unknown_menu');
            }
            // A site-only host needs a host to be the site's (also when the last host is removed while it is on: refused, not turned off silently)
            if (next.isolateHost && next.hosts.length === 0) throw new SiteError('isolateHost needs at least one host on the site: add a host first (or turn isolateHost off)', 400, 'isolateHost', 'hosts_required');
            // Nobody removes the Console from under themselves: turning it on, or adding a host to a site that has it on, is refused when this very request arrives on one of the site's hosts
            if (next.isolateHost && (touched.has('isolateHost') || touched.has('hosts'))) {
                // the same host names the gate isolates on: the Host header, every X-Forwarded-Host value, the derived host
                const names = [...requestHosts(), hostOfOrigin(getRequestOrigin()) ?? ''].map(normalizeHost).filter(Boolean);
                const own = names.find((n) => next.hosts.some((h) => normalizeHost(h) === n));
                if (own) throw new SiteError(`this request comes through ${own}, a host of the site: the Console would no longer answer there; make the change from another address or from a terminal with \`site sites set <site> isolate-host=off\``, 409, 'isolateHost', 'would_lock_out');
            }
            // The revision is checked before the palette: a stale request is a conflict first
            const expected = body.revision === undefined ? undefined : v.integer(body, 'revision', 1, 2_000_000_000);
            if (expected !== undefined && expected !== site.revision) throw new SiteError('the site was changed by someone else', 409, 'revision', 'conflict');
            if (touched.has('theme')) await this.checkPaletteRemoval(site, next.theme);
            if (touched.size === 0) return { site, next: site, touched, version: undefined as ReturnType<SiteService['versionJson']> | undefined, rebuildNeeded: false };
            next.revision = site.revision + 1;
            next.updatedAt = this.iso();
            const save = async (built = false) => {
                try {
                    // `built`: the change is part of the version published with it, so it does not make the live pages out of date
                    await this.store.saveSite(next, { create: false, expectedRevision: site.revision, built });
                } catch (err) {
                    if (err instanceof RevisionConflictError) throw new SiteError('the site was changed by someone else', 409, 'revision', 'conflict');
                    throw err;
                }
            };
            // What the build bakes into its files (the prefix of every link, the canonical and sitemap addresses): a live site is built again for the new value
            const baked = touched.has('pathPrefix') || touched.has('baseUrl');
            let version: ReturnType<SiteService['versionJson']> | undefined;
            let rebuildNeeded = false;
            await this.locked('addresses', async () => {
                if (touched.has('pathPrefix') || touched.has('hosts')) await this.checkAddress({ id: site.id, pathPrefix: next.pathPrefix, hosts: next.hosts });
                if (!baked || !site.activeVersionId) return save();
                if (this.render !== 'server') {
                    rebuildNeeded = true;
                    return save();
                }
                // The same pages at the revisions published now: what "publish the site again" does, saved with the address in one step
                const revert = async () => {
                    await this.store.saveSite({ ...site, revision: next.revision + 1, updatedAt: next.updatedAt }, { create: false, expectedRevision: next.revision, built: true }).catch(() => undefined);
                };
                version = await this.publishWith(site.id, { publish: [], unpublish: [], note: ADDRESS_CHANGED_NOTE }, caller, (bundle) => this.buildOrThrow(bundle), { site: next, save, revert });
            });
            return { site, next, touched, version, rebuildNeeded };
        });
        if (touched.size === 0) return this.siteJson(site);
        await this.audit('site.site.update', caller, `site:${site.id}`, `Site "${next.name}" changed: ${[...touched].join(', ')}`, { siteId: site.id, fields: [...touched] });
        if (touched.has('isolateHost')) await this.audit('site.isolate-host', caller, `site:${site.id}`, `The hosts of "${next.name}" ${next.isolateHost ? 'now answer only the site (the Console is kept off them)' : 'serve the Console again'}`, { siteId: site.id, isolateHost: next.isolateHost, hosts: next.hosts });
        if (touched.has('scripts')) {
            // the entries' names and kinds and a hash of what they run, never the code
            await this.audit('site.scripts.change', caller, `site:${site.id}`, `Scripts of "${next.name}" changed (${(next.scripts ?? []).length})`, { siteId: site.id, scripts: (next.scripts ?? []).map(scriptSummary) });
        }
        if (touched.has('theme')) await this.emit('site:theme-applied', next, { themeId: next.themeId ?? 'base', themeVersion: next.themeVersion, scheme: next.themeScheme, change: 'tokens' });
        if (touched.has('pathPrefix') || touched.has('hosts')) {
            await this.emit('site:address-changed', next, { pathPrefix: next.pathPrefix, hosts: next.hosts, previousPathPrefix: site.pathPrefix, previousHosts: site.hosts, rebuilt: !!version });
        }
        const json = await this.siteJson(next);
        if (version) return { ...json, rebuilt: true, version };
        return rebuildNeeded ? { ...json, rebuilt: false, rebuildNeeded: true } : { ...json, rebuilt: false };
    }

    // ---------------------------------------------------------------- the theme of a site

    /** `themeId`, `scheme` and `pages` of a new site's request: the theme is installed and the pages are pages of it (400 otherwise); undefined without a `themeId`. */
    private async readNewSiteTheme(body: Json): Promise<{ themeId: string; manifest: ThemeManifest; scheme: string | null; pages: Array<{ id: string; json: ThemePageJson }> } | undefined> {
        if (body.themeId === undefined || body.themeId === null) {
            if (body.pages !== undefined || body.scheme !== undefined) throw new SiteError('pages and scheme need a themeId', 400, 'themeId', 'required');
            return undefined;
        }
        const themeId = v.text(body, 'themeId', 40, { required: true })!;
        const manifest = await this.themes.manifestOf(themeId);
        if (!manifest) throw new SiteError(`the theme "${themeId}" is not installed`, 400, 'themeId', 'unknown_theme');
        const scheme = typeof body.scheme === 'string' && body.scheme ? body.scheme : null;
        if (body.scheme !== undefined && body.scheme !== null && body.scheme !== '' && (typeof body.scheme !== 'string' || !manifest.schemes?.some((x) => x.id === scheme))) throw new SiteError(`the theme "${themeId}" has no colour scheme "${String(body.scheme)}"`, 400, 'scheme', 'unknown_scheme');
        const ids = body.pages === undefined || body.pages === null ? [] : body.pages;
        if (!Array.isArray(ids) || ids.length > LIMITS.maxPagesPerSite || ids.some((x) => typeof x !== 'string') || new Set(ids).size !== ids.length) throw new SiteError('pages must be a list of page ids of the theme', 400, 'pages');
        const pages: Array<{ id: string; json: ThemePageJson }> = [];
        for (const id of ids as string[]) {
            const json = manifest.pages?.includes(id) ? await this.themes.readJson<ThemePageJson>(themeId, 'pages', id) : undefined;
            if (!json?.document) throw new SiteError(`the theme "${themeId}" has no page "${id}"`, 400, 'pages', 'unknown_theme_page');
            pages.push({ id, json });
        }
        return { themeId, manifest, scheme, pages };
    }

    /**
     * The pages and the header and footer of a theme on a site that was just made. The page `/` of the theme becomes the home page, the others top-level pages (drafts); links
     * between them follow, and the pictures of the package are brought into the site's media folder `theme/<id>/` (a picture whose type media does not take is left empty, with
     * the warning `media_skipped`). Header and footer are the theme's defaults, added as parts.
     */
    private async startFromTheme(site: SiteRecord, from: NonNullable<Awaited<ReturnType<SiteService['readNewSiteTheme']>>>, caller: SiteCaller): Promise<{ site: SiteRecord; warnings: SiteWarning[] }> {
        const warnings: SiteWarning[] = [];
        const now = this.iso();
        const next: SiteRecord = { ...site };
        const home = (await this.store.listPages(site.id))[0];
        const catalogOfTheme = catalogFor((await this.themes.bundleTheme(from.themeId))?.theme ?? null, this.blocks.bundlePacks());
        const everyone: SiteCaller = { ...caller, can: () => true };
        const { media, warnings: pictureWarnings } = await this.importThemePictures(site.id, from.themeId, from.pages.map((p) => p.json.document), everyone);
        warnings.push(...pictureWarnings);
        const form = await this.themeForm(site.id, from.pages.map((p) => p.json.document), everyone, false);
        warnings.push(...form.warnings);
        const formId = form.formId;
        // The pages: `/` is the home page; the ids are made first so that links between them resolve
        const ids = new Map<string, string>(from.pages.map((p) => [p.id, p.json.slug === '/' ? home.id : newId()]));
        let position = 1;
        const roots = await this.reservedRoots(site);
        for (const p of from.pages) {
            const id = ids.get(p.id)!;
            const isHome = id === home.id;
            const slug = isHome ? '' : String(p.json.slug ?? p.id).replace(/^\//, '');
            if (!isHome) {
                this.checkSlug(slug, '', '');
                if (roots.has(slug)) throw new SiteError(`"${slug}" is the first part of an address this server answers itself or another site uses`, 400, 'slug', 'reserved_slug');
            }
            const document = await this.checkDocument(site.id, remapDocument(p.json.document, media, ids, formId), { kind: 'page', itemCollection: '' }, undefined, catalogOfTheme, [...ids.values()]);
            const seo = { title: p.json.seo?.title ?? '', description: p.json.seo?.description ?? '', ogImageMediaId: null, canonicalUrl: '', noindex: false };
            const record: PageRecord = isHome
                ? { ...home, title: p.json.name ?? home.title, document, seoTitle: seo.title, seoDescription: seo.description, revision: home.revision + 1, updatedAt: now }
                : {
                    id, siteId: site.id, parentId: '', slug, title: p.json.name ?? slug, position: position++, layout: 'default', document, seoTitle: seo.title, seoDescription: seo.description, seoOgImageMediaId: null,
                    seoCanonicalUrl: '', seoNoindex: false, inSitemap: true, header: 'default', footer: 'default', kind: 'page', itemCollection: '', status: 'draft', publishedRevision: null, publishedAt: null, revision: 1, createdAt: now, updatedAt: now,
                    createdBy: actorName(caller), updatedBy: actorName(caller),
                };
            await this.store.savePage(record, { create: !isHome, ...(isHome ? { expectedRevision: home.revision } : {}), revision: { pageId: id, revision: record.revision, snapshot: snapshotOf(record), createdAt: now, createdBy: actorName(caller) }, keepRevisions: LIMITS.maxRevisions });
        }
        const chrome = await this.addThemeChrome(next, from.themeId, from.manifest, caller);
        next.header = chrome.header;
        next.footer = chrome.footer;
        warnings.push(...chrome.warnings);
        next.revision = site.revision + 1;
        next.updatedAt = now;
        await this.store.saveSite(next, { create: false, expectedRevision: site.revision });
        return { site: next, warnings };
    }

    /** The pictures of the package that the documents name, copied into the site's media folder `theme/<id>/` with the alt text of the package; a picture the media refuse is skipped (`media_skipped`). */
    private async importThemePictures(siteId: string, themeId: string, docs: PageDocument[], everyone: SiteCaller): Promise<{ media: Map<string, string>; warnings: SiteWarning[] }> {
        const wanted = new Map<string, string | null>();
        for (const doc of docs) for (const [path, alt] of packagePathsOf(doc)) if (!wanted.has(path)) wanted.set(path, alt);
        // `<field>Alt: ""` in the package marks the picture decorative: it stays so (a file name as alt text is worse than none for a screen reader); no alt at all falls back to the file name
        const media = new Map<string, string>();
        const skipped: string[] = [];
        for (const [path, alt] of wanted) {
            const bytes = await this.themes.fileBytes(themeId, path);
            if (!bytes || !sniffMediaType(bytes)) {
                skipped.push(path);
                continue;
            }
            const name = path.slice(path.lastIndexOf('/') + 1);
            try {
                const stored = await this.uploadMedia(siteId, { buffer: bytes, originalname: name }, alt === null ? { alt: name } : { alt, decorative: alt === '' }, everyone, `theme/${themeId}`);
                media.set(path, stored.item.id);
            } catch (err) {
                // a picture the site media refuses (an SVG that does not pass the check, say) leaves its field empty; the rest is still made
                if (!(err instanceof SiteError) || err.status >= 500) throw err;
                skipped.push(path);
            }
        }
        const warnings = skipped.length ? [warning('media_skipped', `${skipped.length} picture(s) of the theme are not a kind of file the site media takes and were left empty: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', ...' : ''}`, { count: skipped.length, files: skipped.slice(0, 5) })] : [];
        return { media, warnings };
    }

    /** A form block of a theme page names no form: the blocks use one form, the site's first when `reuse` (adding to a site that has forms), else a new "Contact" (name, email, message). */
    private async themeForm(siteId: string, docs: PageDocument[], everyone: SiteCaller, reuse: boolean): Promise<{ formId?: string; warnings: SiteWarning[] }> {
        if (!docs.some((d) => hasOpenForm(d))) return { warnings: [] };
        if (reuse) {
            const existing = (await this.store.listForms(siteId))[0];
            if (existing) return { formId: existing.id, warnings: [warning('form_reused', `the form blocks of the theme use the form "${existing.name}" of the site`, { form: existing.name })] };
        }
        const fields = [
            { name: 'name', label: 'Name', type: 'text', required: true },
            { name: 'email', label: 'Email', type: 'email', required: true },
            { name: 'message', label: 'Message', type: 'textarea', required: true },
        ];
        const form = await this.createForm(siteId, { name: 'Contact', fields }, everyone);
        return { formId: form.id, warnings: [warning('form_created', 'the form blocks of the theme use a new form "Contact" (name, email, message)', { form: 'Contact' })] };
    }

    /**
     * `POST /sites/{id}/theme/add` `{ themeId?, pages?: [theme page id], sections?: [theme section id] }`: adds ready pages (top-level drafts, a free address from the page's own) and
     * sections (shared parts named `<Theme>: <Section>`) of an installed theme to a site, as "From the theme" does in the Console. Pictures come into the media folder `theme/<id>/`
     * with their alt text; links between the pages added, and to pages of the site with the same address, are kept, any other becomes `#`. Needs `site:edit`; nothing is published.
     */
    async addFromTheme(siteId: string, body: unknown, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        const site = await this.requireSite(siteId);
        const themeId = body.themeId === undefined || body.themeId === null ? site.themeId : v.text(body, 'themeId', 40, { required: true })!;
        if (!themeId || themeId === BASE_THEME_ID) throw new SiteError('the site is on the built-in look: name a themeId', 400, 'themeId', 'required');
        const manifest = await this.themes.manifestOf(themeId);
        if (!manifest) throw new SiteError(`the theme "${themeId}" is not installed`, 400, 'themeId', 'unknown_theme');
        const list = (field: string): string[] => {
            const value = body[field];
            if (value === undefined || value === null) return [];
            if (!Array.isArray(value) || value.some((x) => typeof x !== 'string') || new Set(value).size !== value.length || value.length > LIMITS.maxPagesPerSite) throw new SiteError(`${field} must be a list of ids of the theme`, 400, field);
            return value as string[];
        };
        const pageIds = list('pages');
        const sectionIds = list('sections');
        if (!pageIds.length && !sectionIds.length) throw new SiteError('name at least one page or section of the theme', 400, 'pages', 'required');
        const pages: Array<{ id: string; json: ThemePageJson }> = [];
        for (const id of pageIds) {
            const json = manifest.pages?.includes(id) ? await this.themes.readJson<ThemePageJson>(themeId, 'pages', id) : undefined;
            if (!json?.document) throw new SiteError(`the theme "${themeId}" has no page "${id}"`, 400, 'pages', 'unknown_theme_page');
            pages.push({ id, json });
        }
        const sections: Array<{ id: string; json: { name?: string; blocks?: BlockNode[] } }> = [];
        for (const id of sectionIds) {
            const json = manifest.sections?.includes(id) ? await this.themes.readJson<{ name?: string; blocks?: BlockNode[] }>(themeId, 'sections', id) : undefined;
            if (!json?.blocks) throw new SiteError(`the theme "${themeId}" has no section "${id}"`, 400, 'sections', 'unknown_theme_section');
            sections.push({ id, json });
        }
        const sectionDocs: PageDocument[] = sections.map((s) => ({ version: 1, blocks: s.json.blocks! }) as PageDocument);
        // No lock around the whole: the pictures and the form are made through routes that take the site's lock themselves (a page that appears meanwhile with the same address is a 409 from the store)
        return this.staged(async () => {
            const everyone: SiteCaller = { ...caller, can: () => true };
            const existing = await this.store.listPages(siteId);
            if (existing.length + pages.length > LIMITS.maxPagesPerSite) throw new SiteError(`a site has at most ${LIMITS.maxPagesPerSite} pages`, 409, undefined, 'too_many_pages');
            const catalogOfTheme = catalogFor((await this.themes.bundleTheme(themeId))?.theme ?? null, this.blocks.bundlePacks());
            const docs = [...pages.map((p) => p.json.document), ...sectionDocs];
            const { media, warnings } = await this.importThemePictures(siteId, themeId, docs, everyone);
            const form = await this.themeForm(siteId, docs, everyone, true);
            warnings.push(...form.warnings);
            // links: the pages added, then the pages of the site that have the address of a page of the theme
            const ids = new Map<string, string>();
            for (const id of manifest.pages ?? []) {
                const slug = String((await this.themes.readJson<{ slug?: string }>(themeId, 'pages', id))?.slug ?? '');
                const found = slug === '/' ? site.homePageId : existing.find((p) => p.parentId === '' && p.slug === slug.replace(/^\//, ''))?.id;
                if (found) ids.set(id, found);
            }
            const taken = new Set(existing.filter((p) => p.parentId === '').map((p) => p.slug));
            const roots = await this.reservedRoots(site);
            const made: PageRecord[] = [];
            const newSlugs: string[] = [];
            const now = this.iso();
            for (const p of pages) {
                const wanted = String(p.json.slug ?? p.id).replace(/^\//, '') || 'home';
                const slug = await uniqueSlug(slugify(wanted) || 'page', (s) => taken.has(s) || roots.has(s));
                taken.add(slug);
                newSlugs.push(slug);
                ids.set(p.id, newId());
            }
            let position = Math.max(0, ...existing.filter((p) => p.parentId === '').map((p) => p.position)) + 1;
            for (const [i, p] of pages.entries()) {
                const id = ids.get(p.id)!;
                const slug = newSlugs[i];
                const document = await this.checkDocument(siteId, remapDocument(p.json.document, media, ids, form.formId), { kind: 'page', itemCollection: '' }, undefined, catalogOfTheme, [...ids.values()]);
                const record: PageRecord = {
                    id, siteId, parentId: '', slug, title: p.json.name ?? slug, position: position++, layout: 'default', document, seoTitle: p.json.seo?.title ?? '', seoDescription: p.json.seo?.description ?? '', seoOgImageMediaId: null,
                    seoCanonicalUrl: '', seoNoindex: false, inSitemap: true, header: 'default', footer: 'default', kind: 'page', itemCollection: '', status: 'draft', publishedRevision: null, publishedAt: null, revision: 1, createdAt: now, updatedAt: now,
                    createdBy: actorName(caller), updatedBy: actorName(caller),
                };
                await this.store.savePage(record, { create: true, revision: { pageId: id, revision: 1, snapshot: snapshotOf(record), createdAt: now, createdBy: actorName(caller) }, keepRevisions: LIMITS.maxRevisions });
                this.onUndo(() => this.store.deletePage(id));
                await this.audit('site.page.create', caller, `page:${id}`, `Page "${record.title}" added from the theme "${themeId}"`, { siteId, pageId: id, themeId });
                made.push(record);
            }
            const addedParts: Array<{ id: string; name: string }> = [];
            for (const [i, s] of sections.entries()) {
                const all = await this.store.listParts(siteId);
                if (all.length >= LIMITS.maxParts) throw new SiteError(`a site has at most ${LIMITS.maxParts} parts`, 409, undefined, 'too_many_parts');
                const name = this.freePartName(all, 'shared', `${manifest.name}: ${s.json.name ?? s.id}`);
                const document = await this.checkPartDocument(siteId, 'shared', remapDocument(sectionDocs[i], media, ids, form.formId), catalogOfTheme);
                const now2 = this.iso();
                const part: PartRecord = { id: newId(), siteId, kind: 'shared', name, document, revision: 1, createdAt: now2, updatedAt: now2, createdBy: actorName(caller), updatedBy: actorName(caller) };
                await this.writePart(part, { create: true });
                await this.audit('site.part.create', caller, `part:${part.id}`, `Part "${name}" (shared) added from the theme "${themeId}"`, { siteId, partId: part.id, kind: 'shared', themeId });
                addedParts.push({ id: part.id, name });
            }
            return { pages: made.map((p) => ({ id: p.id, title: p.title, slug: p.slug })), parts: addedParts, warnings };
        });
    }

    /** The first path segments a page at the root of this site cannot take: the fixed ones, the server's own (Console, other plugins' mounts and public prefixes) and, for a site at `/`, the prefixes of the other sites. */
    async reservedRoots(site: SiteRecord): Promise<Set<string>> {
        const out = new Set<string>([...(RESERVED_ROOT_SLUGS as readonly string[]), ...(this.options.serverSegments?.() ?? [])]);
        if (site.pathPrefix === '') for (const other of await this.store.listSites()) if (other.id !== site.id && other.pathPrefix) out.add(other.pathPrefix.split('/')[1].toLowerCase());
        return out;
    }

    /** Palette colour ids that a page, a published revision or a part of the site still uses. */
    private async usedPalette(site: SiteRecord): Promise<Set<string>> {
        const used = new Set<string>();
        const cat = await this.catalogOf(site.id);
        for (const d of await this.documentsOf(site.id)) for (const doc of d.documents) for (const id of collectRefs(doc, cat).palettes) used.add(id);
        return used;
    }

    /** A free name for a part a theme adds: `<Theme>: <Part>`, numbered when taken. */
    private freePartName(all: PartRecord[], kind: PartKind, base: string): string {
        const clip = (text: string, n: number) => Array.from(text.normalize('NFC')).slice(0, 100 - n).join('');
        for (let i = 1; i < 50; i++) {
            const name = i === 1 ? clip(base, 0) : `${clip(base, String(i).length + 3)} (${i})`;
            if (!all.some((p) => p.kind === kind && nameKey(p.name) === nameKey(name))) return name;
        }
        throw new SiteError('too many parts with this name', 409, 'name', 'name_taken');
    }

    /**
     * The default header and footer of a theme as new parts of a site (the old parts stay in the library). They take the site's own header and footer menus, never the demo
     * ones: a menu block whose menu the site has not got is left out, with a warning. A theme without a default header or footer (and `base`) leaves the built-in one.
     */
    /** The menu ids of a body that names `headerMenuId` / `footerMenuId`: each must be a menu of this site (400 `unknown_menu`). */
    private async readMenuChoice(site: SiteRecord, body: Json): Promise<{ header?: string; footer?: string }> {
        const out: { header?: string; footer?: string } = {};
        for (const [key, field] of [['header', 'headerMenuId'], ['footer', 'footerMenuId']] as const) {
            const value = body[field];
            if (value === undefined || value === null || value === '') continue;
            if (typeof value !== 'string' || (await this.store.getMenu(value))?.siteId !== site.id) throw new SiteError(`${field} must be a menu of this site`, 400, field, 'unknown_menu');
            out[key] = value;
        }
        return out;
    }

    /**
     * The menus a theme's header and footer menu blocks are bound to: for the header the menu asked for, else the menu the site's current header uses, else the site's setting, else
     * its first menu; for the footer the one asked for, else the menu of the current footer, else the setting, else the header's. `null` only for a site with no menu at all.
     */
    async suggestMenus(site: SiteRecord, asked: { header?: string; footer?: string } = {}): Promise<{ headerMenuId: string | null; footerMenuId: string | null }> {
        const menus = await this.store.listMenus(site.id);
        const ids = new Set(menus.map((m) => m.id));
        const usedBy = async (partId: string | null): Promise<string | null> => {
            const part = partId ? await this.store.getPart(partId) : undefined;
            let found: string | null = null;
            if (part) walkBlocks(structuredClone(part.document.blocks), (b: BlockNode) => {
                const m = b.type === 'menu' ? (b.settings as Record<string, unknown> | undefined)?.menu : undefined;
                if (!found && typeof m === 'string' && ids.has(m)) found = m;
                return b;
            });
            return found;
        };
        const headerMenuId = asked.header ?? (await usedBy(site.header)) ?? (site.headerMenuId && ids.has(site.headerMenuId) ? site.headerMenuId : null) ?? menus[0]?.id ?? null;
        const footerMenuId = asked.footer ?? (await usedBy(site.footer)) ?? (site.footerMenuId && ids.has(site.footerMenuId) ? site.footerMenuId : null) ?? headerMenuId;
        return { headerMenuId, footerMenuId };
    }

    private async addThemeChrome(site: SiteRecord, themeId: string, manifest: ThemeManifest, caller: SiteCaller, asked: { header?: string; footer?: string } = {}): Promise<{ header: string | null; footer: string | null; added: Array<{ id: string; kind: PartKind; name: string }>; warnings: SiteWarning[] }> {
        const warnings: SiteWarning[] = [];
        const added: Array<{ id: string; kind: PartKind; name: string }> = [];
        // A link to a page of the theme goes to the page of the site that has the same address (the home page for `/`); any other link becomes `#`
        const pageLinks = new Map<string, string>();
        if (themeId !== BASE_THEME_ID && (manifest.defaults?.header || manifest.defaults?.footer)) {
            const sitePages = await this.store.listPages(site.id);
            for (const id of manifest.pages ?? []) {
                const slug = (await this.themes.readJson<{ slug?: string }>(themeId, 'pages', id))?.slug;
                const found = slug === '/' ? site.homePageId : sitePages.find((p) => p.parentId === '' && p.slug === String(slug).replace(/^\//, ''))?.id;
                if (found) pageLinks.set(id, found);
            }
        }
        // Both parts are read and checked before either is written, so a footer that fails leaves no header behind
        const make = async (kind: 'header' | 'footer', name: string | undefined): Promise<PartRecord | null> => {
            if (!name || themeId === BASE_THEME_ID) return null;
            const json = await this.themes.readJson<{ name?: string; kind?: string; document?: PageDocument }>(themeId, 'parts', name);
            if (!json?.document || json.kind !== kind) {
                warnings.push(warning('part_missing', `the theme has no ${kind} "${name}"`, { kind, name }));
                return null;
            }
            const bound = await this.suggestMenus(site, asked);
            const mapped = mapMenus(remapDocument(json.document, new Map(), pageLinks), { header: bound.headerMenuId, footer: bound.footerMenuId });
            if (mapped.dropped) warnings.push(warning('menu_missing', `the ${kind} of the theme has ${mapped.dropped} menu block(s) that were left out because the site has no menu`, { kind, count: mapped.dropped }));
            const all = [...(await this.store.listParts(site.id)), ...prepared.map((p) => ({ ...p }))];
            if (all.length >= LIMITS.maxParts) throw new SiteError(`a site has at most ${LIMITS.maxParts} parts`, 409, undefined, 'too_many_parts');
            const now = this.iso();
            const part: PartRecord = {
                id: newId(), siteId: site.id, kind, name: this.freePartName(all, kind, `${manifest.name}: ${json.name ?? name}`), document: await this.checkPartDocument(site.id, kind, mapped.document, catalogFor((await this.themes.bundleTheme(themeId))?.theme ?? null, this.blocks.bundlePacks())),
                revision: 1, createdAt: now, updatedAt: now, createdBy: actorName(caller), updatedBy: actorName(caller),
            };
            prepared.push(part);
            return part;
        };
        const prepared: PartRecord[] = [];
        const header = await make('header', manifest.defaults?.header);
        const footer = await make('footer', manifest.defaults?.footer);
        for (const part of prepared) {
            await this.writePart(part, { create: true });
            await this.audit('site.part.create', caller, `part:${part.id}`, `Part "${part.name}" (${part.kind}) created from theme ${themeId}`, { siteId: site.id, partId: part.id, kind: part.kind, themeId });
            added.push({ id: part.id, kind: part.kind, name: part.name });
        }
        return { header: header?.id ?? null, footer: footer?.id ?? null, added, warnings };
    }

    /**
     * `POST /sites/{id}/theme`: puts a theme on a site. `{ themeId, scheme?, tokens: 'theme'|'keep', chrome: 'theme'|'keep', revision? }` (`tokens` and `chrome` default to `theme`), or
     * `{ restore: <the undo of an earlier answer>, revision? }`. Needs `site:design` (403 first). Nothing is published; the site shows unpublished changes. The answer has the site,
     * what changed, the warnings, and `undo`, which the same route takes back as `restore`.
     */
    async applyTheme(siteId: string, body: unknown, caller: SiteCaller) {
        this.require(caller, SitePermissions.Design);
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        await this.requireSite(siteId);
        // All or nothing: the parts it adds, the site and their audit entries go together (a failure takes the parts back and audits nothing)
        // The theme is held while the site takes it, so that removing it cannot slip in between (lock order: the site, then the theme)
        const target = typeof body.themeId === 'string' ? body.themeId : v.isObject(body.restore) && typeof body.restore.themeId === 'string' ? body.restore.themeId : undefined;
        const result = await this.staged(() => this.lockSite(siteId, () => this.withThemeLock(target, async () => {
            const site = await this.requireSite(siteId);
            const expected = body.revision === undefined ? undefined : v.integer(body, 'revision', 1, 2_000_000_000);
            if (expected !== undefined && expected !== site.revision) throw new SiteError('the site was changed by someone else', 409, 'revision', 'conflict');
            const undo = {
                themeId: site.themeId ?? BASE_THEME_ID, themeVersion: site.themeVersion, scheme: site.themeScheme, tokens: structuredClone(site.theme), header: site.header, footer: site.footer,
            };
            const next: SiteRecord = { ...site, hosts: [...site.hosts] };
            const warnings: SiteWarning[] = [];
            let added: Array<{ id: string; kind: PartKind; name: string }> = [];
            let tokensChanged = false;
            let chromeChanged = false;
            let mode: { tokens: 'theme' | 'keep'; chrome: 'theme' | 'keep' } | 'restore';
            if (body.restore !== undefined) {
                mode = 'restore';
                const r = v.isObject(body.restore) ? body.restore : undefined;
                if (!r || typeof r.themeId !== 'string') throw new SiteError('restore must be the undo of an earlier answer', 400, 'restore', 'invalid_restore');
                const record = r.themeId === BASE_THEME_ID ? undefined : await this.store.getTheme(r.themeId);
                if (r.themeId !== BASE_THEME_ID && !record) throw new SiteError(`the theme "${r.themeId}" is not installed any more`, 409, 'restore', 'theme_missing');
                // every way a restore can be wrong is `invalid_restore`, the tokens' too
                const tokens = await this.readTheme({ theme: r.tokens }, site.id).catch((err) => {
                    if (err instanceof SiteError && err.code === 'invalid_theme') throw new SiteError(`restore.tokens: ${(err.extra as { errors?: Array<{ message?: string }> } | undefined)?.errors?.[0]?.message ?? 'the tokens are not valid'}`, 400, 'restore', 'invalid_restore');
                    throw err;
                });
                if (!tokens) throw new SiteError('restore needs the tokens of the earlier look', 400, 'restore', 'invalid_restore');
                next.themeId = r.themeId === BASE_THEME_ID ? null : r.themeId;
                next.themeVersion = record?.version ?? null;
                // The undo is held by the client: every value is checked as a request would be
                const wanted = r.scheme === undefined || r.scheme === null || r.scheme === '' ? null : r.scheme;
                if (wanted !== null && (typeof wanted !== 'string' || wanted.length > 40 || !(await this.themes.manifestOf(r.themeId))?.schemes?.some((x) => x.id === wanted))) throw new SiteError(`the theme "${r.themeId}" has no colour scheme "${String(wanted).slice(0, 40)}"`, 400, 'restore', 'invalid_restore');
                next.themeScheme = wanted;
                next.theme = tokens;
                for (const key of ['header', 'footer'] as const) {
                    const given = r[key];
                    if (given !== undefined && given !== null && given !== '' && (typeof given !== 'string' || given.length > 40)) throw new SiteError(`restore.${key} must be a part id or null`, 400, 'restore', 'invalid_restore');
                    const id = typeof given === 'string' && given ? given : null;
                    const part = id ? await this.store.getPart(id) : undefined;
                    if (id && !part) warnings.push(warning('part_missing', `the earlier ${key} no longer exists; the built-in one is used`, { kind: key }));
                    // a part of another site, or of the wrong kind, would stop the site from publishing
                    if (part) {
                        const errors = part.siteId === site.id ? validateChrome({ [key]: part.id }, await this.partsMap(site.id), { site: true }) : [{ message: 'the part belongs to another site' }];
                        if (errors.length) throw new SiteError(`restore.${key}: ${errors[0].message}`, 400, 'restore', 'invalid_restore');
                    }
                    next[key] = part ? part.id : null;
                }
                tokensChanged = canonicalJson(next.theme) !== canonicalJson(site.theme);
                chromeChanged = next.header !== site.header || next.footer !== site.footer;
            } else {
                const themeId = v.text(body, 'themeId', 40, { required: true })!;
                const manifest = await this.themes.manifestOf(themeId);
                if (!manifest) throw new SiteError(`the theme "${themeId}" is not installed`, 400, 'themeId', 'unknown_theme');
                const scheme = body.scheme === undefined || body.scheme === null || body.scheme === '' ? null : typeof body.scheme === 'string' ? body.scheme : undefined;
                if (scheme === undefined || (scheme !== null && !manifest.schemes?.some((x) => x.id === scheme))) throw new SiteError(`the theme "${themeId}" has no colour scheme "${String(body.scheme)}"`, 400, 'scheme', 'unknown_scheme');
                const tokensMode = v.oneOf(body, 'tokens', ['theme', 'keep'] as const) ?? 'theme';
                const chromeMode = v.oneOf(body, 'chrome', ['theme', 'keep'] as const) ?? 'theme';
                mode = { tokens: tokensMode, chrome: chromeMode };
                next.themeId = themeId === BASE_THEME_ID ? null : themeId;
                next.themeVersion = themeId === BASE_THEME_ID ? null : manifest.version;
                next.themeScheme = scheme;
                if (tokensMode === 'theme') {
                    const used = await this.usedPalette(site);
                    const kept = keepSiteOwn(tokensOf(manifest, scheme), site.theme, used);
                    const errors = validateTheme(kept.tokens, { mediaIds: [...(await this.usableMedia(site.id)).values()].filter((m) => m.contentType === 'font/woff2').map((m) => m.id) });
                    if (errors.length) throw new SiteError(`the tokens of the theme are not valid for this site: ${errors[0].message}`, 409, 'themeId', 'invalid_theme', { errors });
                    if (kept.keptColours.length) warnings.push(warning('palette_kept', `the palette colour(s) ${kept.keptColours.join(', ')} are still used by pages and were kept next to the theme's`, { colours: kept.keptColours }));
                    next.theme = kept.tokens;
                    tokensChanged = canonicalJson(next.theme) !== canonicalJson(site.theme);
                }
                if (chromeMode === 'theme') {
                    const chrome = await this.addThemeChrome(site, themeId, manifest, caller, await this.readMenuChoice(site, body));
                    next.header = chrome.header;
                    next.footer = chrome.footer;
                    added = chrome.added;
                    warnings.push(...chrome.warnings);
                    chromeChanged = next.header !== site.header || next.footer !== site.footer;
                }
                // Own blocks of the old theme that this one does not have become placeholders; a block style it does not have falls back to the default look
                if (site.themeId && site.themeId !== next.themeId) {
                    const own = (await this.themes.manifestOf(site.themeId))?.blocks?.map((b) => b.type) ?? [];
                    if (own.length) {
                        let count = 0;
                        for (const d of await this.documentsOf(site.id)) for (const doc of d.documents) forEachBlock(doc, (b) => { if (own.includes(b.type)) count++; });
                        if (count) warnings.push(warning('blocks_unavailable', `${count} block(s) of the earlier theme "${site.themeId}" are not in "${themeId}"; they show a placeholder and are left out of the built pages`, { count, from: site.themeId!, to: themeId }));
                    }
                }
            }
            next.revision = site.revision + 1;
            next.updatedAt = this.iso();
            try {
                await this.store.saveSite(next, { create: false, expectedRevision: site.revision });
            } catch (err) {
                if (err instanceof RevisionConflictError) throw new SiteError('the site was changed by someone else', 409, 'revision', 'conflict');
                throw err;
            }
            return { site, next, undo, warnings, added, tokensChanged, chromeChanged, mode };
        })));
        const { next, undo, warnings, added, tokensChanged, chromeChanged, mode } = result;
        await this.audit('site.theme.apply', caller, `site:${siteId}`, `Theme "${next.themeId ?? BASE_THEME_ID}" ${mode === 'restore' ? 'restored on' : 'applied to'} "${next.name}"`, { siteId, themeId: next.themeId ?? BASE_THEME_ID, themeVersion: next.themeVersion, scheme: next.themeScheme });
        await this.emit('site:theme-applied', next, { themeId: next.themeId ?? BASE_THEME_ID, themeVersion: next.themeVersion, scheme: next.themeScheme, change: mode === 'restore' ? 'restore' : 'apply' });
        return {
            site: await this.siteJson(next),
            changes: { theme: result.site.themeId !== next.themeId || result.site.themeVersion !== next.themeVersion || result.site.themeScheme !== next.themeScheme, tokens: tokensChanged, chrome: chromeChanged },
            addedParts: added,
            warnings,
            unpublished: true,
            undo,
        };
    }

    // ---------------------------------------------------------------- site texts

    /** `GET /sites/{id}/texts`: the named texts of a site, by name, paged. Needs `site:read`. */
    /** The owner's scripts of a site (code included: it is the owner's own), the consent banner texts and whether the theme's own script runs (and why not). Needs `site:read`. */
    async listScripts(siteId: string, caller: SiteCaller) {
        this.requirePermission(caller, SitePermissions.Read);
        const site = await this.requireSite(siteId);
        return { scripts: site.scripts ?? [], consent: site.consent ?? {}, themeScripts: await this.themeScriptState(site), packWarnings: await this.packOriginWarnings(site) };
    }

    /** The catalogue of script presets (analytics and the like) the engine knows, for the Console and the commands. */
    scriptPresets() {
        return { items: siteScriptPresets };
    }

    async listTexts(siteId: string, query: Json, caller: SiteCaller) {
        this.require(caller, SitePermissions.Read);
        const site = await this.requireSite(siteId);
        const usage = await this.textUsage(site);
        const all = Object.entries(site.texts ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, value]) => ({ name, value, usedBy: usage.get(name) ?? [] }));
        return this.paged(all, query);
    }

    /**
     * `PUT /sites/{id}/texts/{name}` `{ value }`: sets one named text (a-z, 0-9 and `_`, starting with a letter, at most 40 characters; at most 100 texts, 2000 characters each, no
     * control characters). A live site is built again when a published page or part shows the text, so the change is on the site at once. Needs `site:edit`.
     */
    async setText(siteId: string, name: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Edit);
        if (typeof body.value !== 'string') throw new SiteError('value must be text', 400, 'value');
        return this.changeTexts(siteId, caller, (texts) => ({ ...texts, [name]: body.value as string }), name, 'set');
    }

    /** `DELETE /sites/{id}/texts/{name}`: removes a text (a block that shows it then shows nothing and the build warns). Needs `site:edit`. */
    async deleteText(siteId: string, name: string, caller: SiteCaller, options: { force?: boolean } = {}): Promise<void> {
        this.require(caller, SitePermissions.Edit);
        const site = await this.requireSite(siteId);
        if (name in (site.texts ?? {})) {
            const used = (await this.textUsage(site)).get(name) ?? [];
            if (used.length && !options.force) throw new SiteError(`the text "${name}" is shown by ${used.length} page(s) or part(s); delete it with force=1 to keep its last value as plain text there`, 409, 'name', 'text_in_use', { usedBy: used });
            if (used.length) await this.freezeText(site, name, caller);
        }
        await this.changeTexts(siteId, caller, (texts) => {
            if (!(name in texts)) throw new SiteError(`the site has no text "${name}"`, 404, 'name', 'not_found');
            const { [name]: _gone, ...rest } = texts;
            return rest;
        }, name, 'delete');
    }

    private async changeTexts(siteId: string, caller: SiteCaller, change: (texts: Record<string, string>) => Record<string, string>, name: string, action: 'set' | 'delete') {
        const done = await this.lockSite(siteId, async () => {
            const site = await this.requireSite(siteId);
            const texts = change({ ...(site.texts ?? {}) });
            const errors = validateSiteTexts(texts);
            if (errors.length) throw new SiteError(errors[0].message, 400, 'name', errors[0].code);
            if (JSON.stringify(texts) === JSON.stringify(site.texts ?? {})) return { site, changed: false };
            const next: SiteRecord = { ...site, texts, revision: site.revision + 1, updatedAt: this.iso() };
            // a text the live pages do not show changes nothing there: it does not make them out of date (the source the live version was published from says what it shows)
            const liveSource = site.activeVersionId ? await this.store.getVersionSource(site.activeVersionId) : undefined;
            const shown = !!site.activeVersionId && (!liveSource || hasTextBinding(parseSource(liveSource), name));
            try {
                await this.store.saveSite(next, { create: false, expectedRevision: site.revision, built: !shown });
                if (shown) this.textPending.set(siteId, (this.textPending.get(siteId) ?? 0) + 1);
            } catch (err) {
                if (err instanceof RevisionConflictError) throw new SiteError('the site was changed by someone else', 409, 'revision', 'conflict');
                throw err;
            }
            await this.audit('site.text.' + action, caller, `site:${siteId}`, `Text "${name}" ${action === 'set' ? 'set' : 'deleted'}`, { siteId, name });
            return { site: next, changed: true };
        });
        // On a server-rendered site the text goes live in the pages that show it by building the active version again from its own stored source with only the texts replaced:
        // nothing else that is pending (drafts, parts, menus, settings) goes live with it, so a text change needs no `site:publish`. A client-rendered site is not rebuilt here
        // (`rebuilt: false`, no `live`).
        let live: { rebuilt: boolean; live?: boolean; reason?: string } = { rebuilt: false };
        if (done.changed && done.site.activeVersionId && this.render === 'server') {
            const source = await this.store.getVersionSource(done.site.activeVersionId);
            if (!source) live = { rebuilt: false, live: false, reason: 'publish_needed' };
            else if (hasTextBinding(parseSource(source), name)) {
                const r = await this.rebuildTexts(siteId, `Text "${name}" changed`);
                live = r.rebuilt ? { rebuilt: true, live: true } : { rebuilt: false, live: false, reason: r.reason };
            }
        }
        return { name, ...(action === 'set' ? { value: done.site.texts?.[name] ?? '' } : {}), changed: done.changed, ...live };
    }

    /** One at a time per key, and at most one more queued behind it: callers that arrive while one is queued share it (it reads the latest state when it runs). */
    private readonly joined = new Map<string, { running?: Promise<unknown>; queued?: Promise<unknown>; hops?: number }>();
    private coalesced<T>(key: string, work: () => Promise<T>): Promise<T> {
        const state = this.joined.get(key) ?? {};
        this.joined.set(key, state);
        // a caller that joins a queued build is part of it: the build carries the deepest chain of those who asked
        const outer = this.cause.getStore();
        if (outer?.hops !== undefined) state.hops = Math.max(state.hops ?? 0, outer.hops);
        if (state.queued) return state.queued as Promise<T>;
        const start = (): Promise<T> => {
            const p = work().finally(() => {
                if (state.running === p) state.running = undefined;
                if (!state.running && !state.queued) this.joined.delete(key);
            });
            state.running = p;
            return p;
        };
        if (!state.running) return start();
        const queued = state.running.then(() => undefined, () => undefined).then(() => {
            state.queued = undefined;
            const store = this.cause.getStore();
            const hops = state.hops;
            state.hops = undefined;
            return store && hops !== undefined && hops > (store.hops ?? 0) ? this.cause.run({ ...store, hops }, start) : start();
        });
        state.queued = queued;
        return queued;
    }

    /** The text changes since the live version that raised the source revision and wait for the automatic rebuild: it covers exactly these (in memory, like the rebuild itself). */
    private readonly textPending = new Map<string, number>();
    private readonly textRebuilds = new Map<string, { last: number; timer?: NodeJS.Timeout; flowWindow: number; flowCount: number }>();

    /** Stops the timers of the service (scheduled text rebuilds). */
    stop(): void {
        this.themeStore.stop();
        for (const state of this.textRebuilds.values()) if (state.timer) clearTimeout(state.timer);
        this.textRebuilds.clear();
        // the refusals counted in the last second are written (best effort; the store may be closed already)
        void this.actions.flushRefusals().catch(() => undefined);
    }

    /**
     * Makes a text change live. At most one build per site every `textRebuildSeconds` (10): a change that arrives sooner is saved and one build is scheduled for when the
     * interval is over, which takes the latest texts (`reason: 'scheduled'`); a flow (a text set by a flow that a visitor's press started) may cause at most 60 builds an hour,
     * after which the text is saved and `reason` is `rate_limited` until the next hour or a publish.
     */
    private rebuildTexts(siteId: string, note: string): Promise<{ rebuilt: boolean; reason?: string }> {
        const state = this.textRebuilds.get(siteId) ?? { last: 0, flowWindow: 0, flowCount: 0 };
        this.textRebuilds.set(siteId, state);
        const now = this.now().getTime();
        if (this.causeNow() === 'flow') {
            const window = Math.floor(now / 3_600_000);
            if (state.flowWindow !== window) Object.assign(state, { flowWindow: window, flowCount: 0 });
            if (state.flowCount >= FLOW_TEXT_REBUILDS_PER_HOUR) return Promise.resolve({ rebuilt: false, reason: 'rate_limited' });
            state.flowCount++;
        }
        const gap = (this.options.textRebuildSeconds ?? 10) * 1000;
        if (gap > 0 && state.last && now - state.last < gap) {
            if (!state.timer) {
                state.timer = setTimeout(() => {
                    state.timer = undefined;
                    state.last = this.now().getTime();
                    this.rebuildTextsNow(siteId, 'Texts changed').catch((err) => this.options.logger?.warn(`site: the scheduled build after a text change failed: ${err instanceof Error ? err.message : String(err)}`));
                }, Math.max(0, gap - (now - state.last)));
                state.timer.unref?.();
            }
            return Promise.resolve({ rebuilt: false, reason: 'scheduled' });
        }
        state.last = now;
        return this.rebuildTextsNow(siteId, note);
    }

    /**
     * Builds the live version of a site again from the source it was published from (its bundle, stored with it) with the site's current texts and nothing else new. The result is
     * a `text` version: it replaces the earlier text version of the same publish (so text changes never push publishes out of the history) and lists folded into its publish.
     * `publish_needed`: the version has no stored source, its theme was replaced since, a block pack it uses is gone or changed, or the build failed.
     */
    private rebuildTextsNow(siteId: string, note: string): Promise<{ rebuilt: boolean; reason?: string }> {
        return this.coalesced(`rebuild:${siteId}`, () =>
            this.asAuto(() =>
                this.locked(`publish:${siteId}`, async () => {
                    const site = await this.requireSite(siteId);
                    const active = site.activeVersionId ? await this.store.getVersion(site.activeVersionId) : undefined;
                    const source = active ? await this.store.getVersionSource(active.id) : undefined;
                    if (!active || !source) return { rebuilt: false, reason: 'publish_needed' };
                    // what this build covers: the text changes that raised the counter since the live version, nothing else (a title changed meanwhile stays pending)
                    const covered = this.textPending.get(siteId) ?? 0;
                    const sourceRevision = Math.min(site.sourceRevision, (active.sourceRevision ?? 0) + covered);
                    try {
                        const bundle = JSON.parse(source) as SiteBundle;
                        if (site.texts && Object.keys(site.texts).length) bundle.site.texts = site.texts;
                        else delete bundle.site.texts;
                        if (active.themeId) {
                            const t = await this.themes.bundleTheme(active.themeId);
                            if (!t || t.theme.version !== active.themeVersion) return { rebuilt: false, reason: 'publish_needed' };
                            bundle.theme = t.theme;
                        }
                        // The block packs the pages were built with, and only if they are what they were: a pack that changed or is gone is a change of the pages that needs a publish
                        const packs: BlockPack[] = [];
                        for (const used of active.packs ?? []) {
                            const pack = this.blocks.pack(used.id);
                            if (!pack || packHash(pack) !== used.hash) return { rebuilt: false, reason: 'publish_needed' };
                            packs.push(pack);
                        }
                        if (packs.length) bundle.packs = packs;
                        else delete bundle.packs;
                        const { files, routes, warnings, scriptHosts } = this.buildOrThrow(bundle);
                        this.checkBuild(files, routes, bundle, false);
                        const now = this.iso();
                        const baseId = active.kind === 'text' ? active.baseId! : active.id;
                        const earlier = await this.store.findTextVariant(baseId);
                        const version: VersionRecord = {
                            id: newId(), siteId, number: (await this.store.lastVersionNumber(siteId)) + 1, createdAt: now, createdBy: null, engineVersion: ENGINE_VERSION,
                            routes: [...routes].sort((a, b) => (a.path < b.path ? -1 : 1)), fileCount: files.length, note, warnings: cleanWarnings([...warnings, ...(await this.packOriginTexts(bundle))]), ...(active.siteRevision === undefined ? {} : { siteRevision: active.siteRevision }), sourceRevision,
                            ...(bundle.theme ? { themeId: bundle.theme.id, themeVersion: bundle.theme.version } : {}), ...(scriptHosts?.length ? { scriptHosts } : {}),
                            kind: 'text', baseId, ...(active.themeSource ? { themeSource: active.themeSource, themeTrusted: active.themeTrusted === true } : {}), ...(active.themeScripts ? { themeScripts: active.themeScripts } : {}), ...(active.scriptIds ? { scriptIds: active.scriptIds } : {}), ...(active.scriptLabels ? { scriptLabels: active.scriptLabels } : {}), ...(active.packs ? { packs: active.packs } : {}),
                        };
                        await this.store.commitPublish({
                            siteId, version, source: JSON.stringify({ ...bundle, theme: undefined, packs: undefined }), publish: [], unpublish: [], redirectsToSave: [], redirectIdsToDelete: [], keepVersions: Math.max(1, this.options.keepVersions ?? 20),
                            ...(earlier ? { replaceVersionId: earlier.id } : {}),
                            files: files.map((f): VersionFileRecord => ({ path: f.path, contentType: storedContentType(f.path, f.contentType), status: f.status ?? 200, content: f.content, etag: `"${sha256(f.content).slice(0, 32)}"`, ...(f.encoding === 'base64' ? { encoding: 'base64' as const } : {}) })),
                        });
                        this.textPending.delete(siteId);
                        await this.audit('site.publish', SYSTEM_CALLER, `site:${siteId}`, `Site "${site.name}" built again as version ${version.number}: ${note}`, { siteId, versionId: version.id, number: version.number, cause: 'auto' });
                        await this.emit('site:published', site, { versionId: version.id, number: version.number, note, cause: 'auto' });
                        return { rebuilt: true };
                    } catch (err) {
                        this.options.logger?.warn(`site: building the site again after a text change failed: ${err instanceof Error ? err.message : String(err)}`);
                        return { rebuilt: false, reason: 'publish_needed' };
                    }
                }),
            ),
        );
    }

    /** Where each text is bound (`{ bind: { text } }`) in the draft documents of the pages and parts: name -> `{ pageId, pageTitle }` or `{ partId, partName }`. One scan. */
    private async textUsage(site: SiteRecord): Promise<Map<string, Array<{ pageId: string; pageTitle: string } | { partId: string; partName: string }>>> {
        const out = new Map<string, Array<{ pageId: string; pageTitle: string } | { partId: string; partName: string }>>();
        const names = Object.keys(site.texts ?? {});
        if (!names.length) return out;
        const scan = (document: unknown, ref: { pageId: string; pageTitle: string } | { partId: string; partName: string }) => {
            const json = JSON.stringify(document);
            if (!json.includes('"bind":{"text":')) return;
            for (const m of json.matchAll(/"bind":\{"text":("(?:[^"\\]|\\.)*")\}/g)) {
                const name = JSON.parse(m[1]) as string;
                const list = out.get(name) ?? [];
                if (!list.some((r) => JSON.stringify(r) === JSON.stringify(ref))) list.push(ref);
                out.set(name, list);
            }
        };
        for (const p of await this.store.listPages(site.id)) scan(p.document, { pageId: p.id, pageTitle: p.title });
        for (const part of await this.store.listParts(site.id)) scan(part.document, { partId: part.id, partName: part.name });
        return out;
    }

    /** Replaces every binding to the text in the pages and parts with the text's last value, as plain text (a deleted text must not leave empty fields). */
    private async freezeText(site: SiteRecord, name: string, caller: SiteCaller): Promise<void> {
        const value = site.texts?.[name] ?? '';
        const swap = (node: unknown): unknown => {
            if (Array.isArray(node)) return node.map(swap);
            if (node && typeof node === 'object') {
                const o = node as Record<string, unknown>;
                const keys = Object.keys(o);
                if (keys.length === 1 && keys[0] === 'bind' && (o.bind as { text?: unknown } | null)?.text === name) return value;
                return Object.fromEntries(keys.map((k) => [k, swap(o[k])]));
            }
            return node;
        };
        await this.lockSite(site.id, async () => {
            const now = this.iso();
            for (const page of await this.store.listPages(site.id)) {
                if (!hasTextBinding(page.document, name)) continue;
                const next = { ...page, document: swap(page.document) as PageDocument, revision: page.revision + 1, updatedAt: now, updatedBy: actorName(caller) };
                await this.writePage(next, { create: false, expectedRevision: page.revision, revision: { pageId: page.id, revision: next.revision, snapshot: snapshotOf(next), createdAt: now, createdBy: actorName(caller) } });
            }
            for (const part of await this.store.listParts(site.id)) {
                if (!hasTextBinding(part.document, name)) continue;
                await this.writePart({ ...part, document: swap(part.document) as PageDocument, revision: part.revision + 1, updatedAt: now, updatedBy: actorName(caller) }, { create: false, expectedRevision: part.revision });
            }
        });
    }

    /** Whether a published page, or a part, has a block field bound to the text (`{ bind: { text: <name> } }`). */
    private readonly notFoundSeen = new Map<string, number>();
    private readonly warned = new Set<string>();

    /** A warning in the log the first time only (a page is served again and again). */
    private warnOnce(key: string, message: string): void {
        if (this.warned.has(key) || this.warned.size > 500) return;
        this.warned.add(key);
        this.options.logger?.warn(message);
    }

    /**
     * A visitor asked a live site for an address it does not have: raises `site:page-not-found` `{ path, referrer }`, sampled (the same address at most once a minute, the
     * site at most ten a minute, nothing for files with an extension: pictures and scripts are not "pages") so that a crawler cannot flood the bus.
     */
    async reportNotFound(site: { siteId: string }, path: string, referrer: string): Promise<void> {
        if (/\.[A-Za-z0-9]{1,6}$/.test(path) || path.length > 300) return;
        const now = this.now().getTime();
        const key = `${site.siteId}\n${path}`;
        // a real window of the last minute: what was raised longer ago counts for nothing (and is forgotten)
        for (const [k, at] of this.notFoundSeen) if (at <= now - 60_000) this.notFoundSeen.delete(k);
        if (this.notFoundSeen.has(key)) return;
        let recent = 0;
        for (const k of this.notFoundSeen.keys()) if (k.startsWith(`${site.siteId}\n`)) recent++;
        if (recent >= 10) return;
        if (this.notFoundSeen.size > 2000) this.notFoundSeen.clear();
        this.notFoundSeen.set(key, now);
        const record = await this.store.getSite(site.siteId);
        if (record) await this.emit('site:page-not-found', record, { path: path.slice(0, 300), referrer: referrer.slice(0, 300) });
    }

    /**
     * `POST /sites/{id}/maintenance` `{ on, message?, retryAfter? }`: puts one site in maintenance (every address of it answers 503 with the message, up to 300 characters, and
     * `Retry-After: <retryAfter>`, 1 to 86400 seconds, 300 when not given) or takes it out. Needs
     * `site:admin`. The server-wide maintenance of the admin plugin stays what it is.
     */
    async setMaintenance(siteId: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Admin);
        const on = v.boolean(body, 'on');
        if (on === undefined) throw new SiteError('on must be true or false', 400, 'on');
        const message = v.text(body, 'message', 300) ?? '';
        const retry = body.retryAfter;
        if (retry !== undefined && retry !== null && (typeof retry !== 'number' || !Number.isInteger(retry) || retry < 1 || retry > 86400)) throw new SiteError('retryAfter must be a whole number of seconds from 1 to 86400', 400, 'retryAfter');
        const retryAfter = typeof retry === 'number' && retry !== 300 ? retry : undefined;
        return this.lockSite(siteId, async () => {
            const site = await this.requireSite(siteId);
            const next: SiteRecord = { ...site, maintenance: on ? { message, ...(retryAfter ? { retryAfter } : {}) } : null, revision: site.revision + 1, updatedAt: this.iso() };
            await this.store.saveSite(next, { create: false, expectedRevision: site.revision });
            await this.audit('site.site.maintenance', caller, `site:${siteId}`, `Maintenance ${on ? 'on' : 'off'}`, { siteId, on });
            return { siteId, maintenance: on, message: on ? message : '', retryAfter: on ? retryAfter ?? 300 : null };
        });
    }

    /**
     * Sets fields of blocks of a page (draft) or of a part by block id: `edits` is `{ <blockId>: { <field>: <value> } }`; the values replace the block's settings of the same name.
     * An unknown block is 400 `unknown_block`. The page is saved as a new revision (a draft until published); a header or footer part needs `site:design`.
     */
    async editBlocks(target: { pageId: string } | { partId: string }, edits: Record<string, Record<string, unknown>>, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        const apply = (document: PageDocument): PageDocument => {
            const missing = new Set(Object.keys(edits));
            const doc = structuredClone(document);
            const visit = (blocks: BlockNode[] | undefined): void => {
                for (const b of blocks ?? []) {
                    if (edits[b.id]) {
                        b.settings = { ...(b.settings as object), ...edits[b.id] } as BlockNode['settings'];
                        missing.delete(b.id);
                    }
                    visit(b.children);
                }
            };
            visit(doc.blocks);
            if (missing.size) throw new SiteError(`no block with the id ${[...missing].join(', ')} in the document`, 400, 'block', 'unknown_block');
            return doc;
        };
        if ('pageId' in target) {
            const { page } = await this.requirePage(target.pageId);
            return this.updatePage(page.id, { revision: page.revision, document: apply(page.document) }, caller);
        }
        const { part } = await this.requirePart(target.partId);
        if (isChromeKind(part.kind)) this.require(caller, SitePermissions.Design);
        return this.updatePart(part.id, { revision: part.revision, document: apply(part.document) }, caller);
    }

    /**
     * Adds, changes or removes an item of a menu (by its label, at the top level): `{ op: 'add', label, link, position? }`, `{ op: 'set', label, newLabel?, link? }`, `{ op: 'remove', label }`;
     * a link is `{ type: 'url', url }` or `{ type: 'page', pageId }` (a path such as `/about` is read as the page of the site). Needs `site:edit` (`site:design` for a header or footer menu).
     */
    async setMenuItem(menuId: string, change: { op: 'add' | 'set' | 'remove'; label: string; newLabel?: string; link?: unknown; position?: number }, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        const menu = await this.store.getMenu(menuId);
        if (!menu) throw new SiteError('menu not found', 404);
        const link = async (value: unknown) => {
            if (!v.isObject(value)) throw new SiteError('link must be an object: { type: "url", url } or { type: "page", pageId }', 400, 'link');
            if (value.type === 'page' && typeof value.pageId === 'string' && value.pageId.startsWith('/')) {
                const found = await this.findPage(menu.siteId, value.pageId);
                if (!found) throw new SiteError(`the site has no page ${value.pageId}`, 400, 'link', 'unknown_page');
                return { type: 'page', pageId: found.id };
            }
            return value;
        };
        const items = menu.items.map((i) => ({ ...i }));
        const at = items.findIndex((i) => i.label === change.label);
        if (change.op === 'add') {
            if (at >= 0) throw new SiteError(`the menu already has an item "${change.label}"`, 409, 'label', 'item_exists');
            const item = { label: change.label, link: await link(change.link) } as MenuItem;
            items.splice(Math.min(Math.max(change.position ?? items.length, 0), items.length), 0, item);
        } else {
            if (at < 0) throw new SiteError(`the menu has no item "${change.label}"`, 404, 'label', 'unknown_item');
            if (change.op === 'remove') items.splice(at, 1);
            else items[at] = { ...items[at], label: change.newLabel ?? items[at].label, ...(change.link !== undefined ? { link: (await link(change.link)) as MenuItem['link'] } : {}) };
        }
        return this.updateMenu(menuId, { items }, caller);
    }

    /** A menu of a site by id or exact name. */
    async findMenu(siteId: string, ref: string): Promise<{ id: string; name: string } | undefined> {
        const menus = await this.store.listMenus(siteId);
        return menus.find((m) => m.id === ref) ?? menus.find((m) => m.name === ref);
    }

    /** The site a page, a part or a menu belongs to (for a step that keeps a flow inside its site). */
    async ownerSiteId(kind: 'page' | 'part' | 'menu', id: string): Promise<string> {
        const found = !ID_PATTERN.test(id) ? undefined : kind === 'page' ? await this.store.getPage(id) : kind === 'part' ? await this.store.getPart(id) : await this.store.getMenu(id);
        if (!found) throw new SiteError(`${kind} not found`, 404, undefined, 'not_found');
        return found.siteId;
    }

    /** `GET /sites/{id}/theme/suggest`: the menus a theme's header and footer menu blocks would be bound to on this site (see `suggestMenus`). Needs `site:read`. */
    async themeSuggest(siteId: string, caller: SiteCaller): Promise<{ suggested: { headerMenuId: string | null; footerMenuId: string | null } }> {
        this.require(caller, SitePermissions.Read);
        return { suggested: await this.suggestMenus(await this.requireSite(siteId)) };
    }

    /**
     * `POST /sites/{id}/preview` `{ pageId, themeId?, scheme? }`: the page as the draft looks, for the Console's frame: the engine's `html`, `csp` and `sandbox`, untouched. With
     * `themeId` the page is shown in that theme (its tokens, with `scheme`) without applying it. Needs `site:read`. The answer is self-sufficient for a frame of an opaque origin:
     * pictures, fonts and stylesheets travel inside the page (data addresses, the engine's default), and a script of the theme (only where `themeScripts` lets it run) is the
     * absolute address of a public, immutable route of this server (`<origin>/api/qd/site/public/theme-scripts/<theme>/<hash>/<file>`, which the returned `csp` names, answered with
     * `nosniff` and a sandbox policy; no cookie or CORS is needed for a script). `scripts` says what happened: `run` (the page has theme scripts, the frame must allow them), `off` (the
     * theme has scripts the server does not run: `notes` says so) or `none`. A page over 8 MB (large pictures inline) is 413 `preview_too_large`.
     */
    async previewPage(siteId: string, body: unknown, caller: SiteCaller, origin?: string): Promise<{ html: string; csp: string; sandbox: string; scripts: 'run' | 'off' | 'none'; notes: string[]; suggested: { headerMenuId: string | null; footerMenuId: string | null } }> {
        this.require(caller, SitePermissions.Read);
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        const site = await this.requireSite(siteId);
        const mode = v.oneOf(body, 'mode', ['light', 'dark', 'auto'] as const);
        const pageId = v.text(body, 'pageId', 40, { required: true })!;
        let preview: { theme?: BundleTheme; tokens: ThemeTokens } | undefined;
        if (body.themeId !== undefined && body.themeId !== null && body.themeId !== site.themeId) {
            const themeId = v.text(body, 'themeId', 40, { required: true })!;
            const manifest = await this.themes.manifestOf(themeId);
            if (!manifest) throw new SiteError(`the theme "${themeId}" is not installed`, 400, 'themeId', 'unknown_theme');
            const scheme = typeof body.scheme === 'string' && body.scheme ? body.scheme : null;
            if (scheme && !manifest.schemes?.some((x) => x.id === scheme)) throw new SiteError(`the theme "${themeId}" has no colour scheme "${scheme}"`, 400, 'scheme', 'unknown_scheme');
            preview = { theme: (await this.themes.bundleTheme(themeId))?.theme, tokens: keepSiteOwn(tokensOf(manifest, scheme), site.theme, await this.usedPalette(site)).tokens };
        }
        // `mode` forces the colour scheme of the returned document (light, dark or the visitor's own)
        if (mode) preview = { theme: preview ? preview.theme : (site.themeId ? (await this.themes.bundleTheme(site.themeId))?.theme : undefined), tokens: { ...(preview?.tokens ?? site.theme), scheme: mode } };
        const { bundle } = await this.makeBundle(site, { publish: [], unpublish: [], draft: true, preview });
        if (!bundle.pages.some((p) => p.id === pageId)) throw new SiteError('page not found', 404, 'pageId', 'not_found');
        const themeId = body.themeId !== undefined && body.themeId !== null && body.themeId !== site.themeId ? (body.themeId as string) : site.themeId;
        const hashes = new Map<string, string>();
        if (origin && themeId && themeId !== BASE_THEME_ID) {
            for (const path of bundle.theme?.js?.map((j) => j.path) ?? []) {
                const hash = await this.themes.previewScriptHash(themeId, path);
                if (hash) hashes.set(path, hash);
            }
        }
        const notes: string[] = [];
        const record = themeId && themeId !== BASE_THEME_ID ? await this.store.getTheme(themeId) : undefined;
        if (record?.hasScripts && !this.themes.scriptsActive(record)) notes.push(`this server does not run the scripts of the theme "${record.id}" (themeScripts: ${this.options.themeScripts ?? 'allow'}): the preview shows it without them`);
        let rendered: { html: string; csp: string; sandbox: string };
        try {
            rendered = renderPreviewDocument(bundle, pageId, {
                assets: (ref) => {
                    // pictures, fonts and styles stay inside the page; only a script of the installed theme gets an address
                    if (ref.kind !== 'script' || ref.owner !== 'theme' || !origin || ref.id !== themeId) return null;
                    const hash = hashes.get(ref.path);
                    return hash ? `${origin}${SITE_PUBLIC_PREFIX}/theme-scripts/${themeId}/${hash}/${ref.path.slice('js/'.length)}` : null;
                },
            });
        } catch (err) {
            throw new SiteError(`the page cannot be previewed: ${err instanceof Error ? err.message : String(err)}`, 400, undefined, 'invalid_build');
        }
        if (Buffer.byteLength(rendered.html) > MAX_PREVIEW_BYTES) throw new SiteError(`the preview is larger than ${MAX_PREVIEW_BYTES / 1024 / 1024} MB (the pictures of the theme are inside the page)`, 413, undefined, 'preview_too_large');
        return { ...rendered, scripts: hashes.size && rendered.sandbox.includes('allow-scripts') ? 'run' : record?.hasScripts && !this.themes.scriptsActive(record) ? 'off' : 'none', notes, suggested: await this.suggestMenus(site) };
    }

    /**
     * `POST /themes/{id}/preview` `{ page, scheme?, mode? }`: a ready page of an installed theme as it looks, with no site (the Console's theme gallery). The answer has the shape of
     * the site preview. The pictures of the package travel inside the page; links go nowhere (`#`); forms are not sent. Needs `site:read`.
     */
    async previewThemePage(themeId: string, body: unknown, caller: SiteCaller): Promise<{ html: string; csp: string; sandbox: string; scripts: 'none'; notes: string[] }> {
        this.require(caller, SitePermissions.Read);
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        const manifest = await this.themes.manifestOf(themeId);
        if (!manifest || themeId === BASE_THEME_ID) throw new SiteError(`the theme "${themeId}" is not installed`, 404, undefined, 'not_found');
        const pageName = v.text(body, 'page', 64, { required: true })!;
        const names = manifest.pages ?? [];
        const jsons = new Map<string, ThemePageJson>();
        for (const name of names) {
            const j = await this.themes.readJson<ThemePageJson>(themeId, 'pages', name);
            if (j?.document) jsons.set(name, j);
        }
        const json = names.includes(pageName) ? jsons.get(pageName) : undefined;
        if (!json?.document) throw new SiteError(`the theme "${themeId}" has no page "${pageName}"`, 404, 'page', 'unknown_theme_page');
        const scheme = typeof body.scheme === 'string' && body.scheme ? body.scheme : null;
        if (scheme && !manifest.schemes?.some((x) => x.id === scheme)) throw new SiteError(`the theme "${themeId}" has no colour scheme "${scheme}"`, 400, 'scheme', 'unknown_scheme');
        const mode = v.oneOf(body, 'mode', ['light', 'dark', 'auto'] as const);
        const theme = (await this.themes.bundleTheme(themeId))?.theme;
        const catalog = catalogFor(theme ?? null, this.blocks.bundlePacks());
        // the pictures of the package become media of the bundle, inline
        const media = new Map<string, string>();
        const bundleMedia: SiteBundle['media'] = {};
        const placeholders = new Map<string, string>();
        const chromeParts = new Map<string, { name?: string; kind?: string; document?: PageDocument }>();
        for (const kind of ['header', 'footer'] as const) {
            const name = manifest.defaults?.[kind];
            const part = name ? await this.themes.readJson<{ name?: string; kind?: string; document?: PageDocument }>(themeId, 'parts', name) : undefined;
            if (part?.document && part.kind === kind) chromeParts.set(kind, part);
        }
        const documents = [...jsons.values()].map((j) => j.document!).concat([...chromeParts.values()].map((p) => p.document!));
        for (const document of documents) {
            for (const [path, alt] of packagePathsOf(document)) {
                if (media.has(path)) continue;
                const bytes = await this.themes.fileBytes(themeId, path);
                const type = bytes ? sniffMediaType(bytes) : undefined;
                if (!bytes || !type || bytes.length > 2 * 1024 * 1024) continue;
                const id = newId();
                media.set(path, id);
                // the engine takes only addresses as picture urls: a placeholder address per picture, swapped for the picture itself in the page afterwards
                placeholders.set(`/theme-preview-media/${id}`, `data:${type.contentType};base64,${bytes.toString('base64')}`);
                bundleMedia[id] = { url: `/theme-preview-media/${id}`, alt: alt ?? '', width: null, height: null, contentType: type.contentType };
            }
        }
        // a form block without a form shows the preview's sample contact form (as the engine's own theme preview does)
        const withForm = (list: BlockNode[]): BlockNode[] => list.map((b) => ({ ...b, ...(b.type === 'form' && !(b.settings as Record<string, unknown>)?.form ? { settings: { ...(b.settings as object), form: PREVIEW_FORM_ID } } : {}), ...(b.children ? { children: withForm(b.children) } : {}) }));
        const prepare = (doc: PageDocument): PageDocument => {
            const done = normalizeDocument(remapDocument(doc, media, new Map()), catalog);
            return { ...done, blocks: withForm(done.blocks) };
        };
        const parts: BundlePart[] = [];
        const chrome: { header: string | null; footer: string | null } = { header: null, footer: null };
        for (const [kind, part] of chromeParts) {
            parts.push({ id: kind, kind: kind as 'header' | 'footer', name: part.name ?? kind, document: prepare(part.document!) });
            chrome[kind as 'header' | 'footer'] = kind;
        }
        const tokens: ThemeTokens = { ...tokensOf(manifest, scheme), ...(mode ? { scheme: mode } : {}) };
        const pageIdOf = (name: string) => (name === pageName ? 'preview-page' : `theme-page-${name}`);
        const pages = [...jsons.entries()].map(([name, j]) => ({
            id: pageIdOf(name), path: name === pageName ? '/' : `/${name}`, title: j.name ?? name, layout: 'default' as const, document: prepare(j.document!),
            seo: { title: j.seo?.title ?? '', description: j.seo?.description ?? '', ogImageMediaId: null, canonicalUrl: '', noindex: true }, inSitemap: false, updatedAt: this.iso(), kind: 'page' as const, itemCollection: null, header: 'default', footer: 'default',
        }));
        const menuItems: MenuItem[] = [...jsons.entries()].filter(([name]) => name !== pageName).map(([name, j]) => ({ label: j.name ?? name, link: { type: 'page', pageId: pageIdOf(name) } as MenuItem['link'] }));
        const bundle: SiteBundle = {
            engine: ENGINE,
            site: { id: 'preview', name: manifest.name, language: 'en', baseUrl: '', basePath: '', title: json.name ?? manifest.name, description: '', logoMediaId: null, faviconMediaId: null, headerMenuId: 'header', footerMenuId: 'footer', footerText: '', indexable: false, theme: tokens, homePageId: 'preview-page', header: chrome.header, footer: chrome.footer },
            pages,
            menus: [{ id: 'header', name: 'Header', items: menuItems }, { id: 'footer', name: 'Footer', items: menuItems }],
            parts,
            forms: [{
                id: PREVIEW_FORM_ID, action: '/preview-form-is-not-connected', submitLabel: 'Send message', successMessage: 'Thank you. This is a preview: nothing was sent.', errorMessage: 'This is a preview: the form is not connected.', consentLabel: '',
                fields: [
                    { name: 'name', label: 'Your name', type: 'text', required: true },
                    { name: 'email', label: 'Email', type: 'email', required: true },
                    { name: 'message', label: 'Message', type: 'textarea', required: true },
                ],
            } as BundleForm],
            media: bundleMedia,
            collections: {},
            ...(theme ? { theme } : {}),
        };
        let rendered: { html: string; csp: string; sandbox: string };
        try {
            rendered = renderPreviewDocument(bundle, 'preview-page', { assets: () => null });
        } catch (err) {
            throw new SiteError(`the page cannot be previewed: ${err instanceof Error ? err.message : String(err)}`, 400, undefined, 'invalid_build');
        }
        for (const [placeholder, data] of placeholders) rendered.html = rendered.html.split(placeholder).join(data);
        if (Buffer.byteLength(rendered.html) > MAX_PREVIEW_BYTES) throw new SiteError(`the preview is larger than ${MAX_PREVIEW_BYTES / 1024 / 1024} MB`, 413, undefined, 'preview_too_large');
        return { ...rendered, scripts: 'none', notes: [] };
    }

    /**
     * `POST /sites/{id}/theme/export` `{ id, name, version, author, description?, pages?: [pageId], sections?: [partId], replace? }`: the site as a theme package, installed with source
     * `export` (download it like any theme). Needs `site:design` and `site:themes` (403 first). The answer is the installed theme with the `warnings` of the export.
     */
    async exportTheme(siteId: string, body: unknown, caller: SiteCaller): Promise<{ theme: Record<string, unknown>; created: boolean }> {
        this.require(caller, SitePermissions.Design);
        this.require(caller, SitePermissions.Themes);
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        const site = await this.requireSite(siteId);
        const id = v.text(body, 'id', 40, { required: true })!;
        if (!THEME_ID_PATTERN.test(id) || id === BASE_THEME_ID) throw new SiteError('id must be 2 to 40 characters from a-z, 0-9 and hyphens, starting with a letter, and not "base"', 400, 'id', 'invalid_id');
        const name = v.text(body, 'name', 100, { required: true })!;
        const version = v.text(body, 'version', 40, { required: true })!;
        if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) throw new SiteError('version must be a semantic version like 1.0.0', 400, 'version', 'invalid_version');
        const author = v.text(body, 'author', 100, { required: true })!;
        const description = v.text(body, 'description', 500) || `${name}, made from the site "${site.name}".`;
        const pageIds = this.readIdList(body, 'pages');
        const sectionIds = this.readIdList(body, 'sections');
        const replace = v.boolean(body, 'replace') ?? false;
        const [pages, parts] = await Promise.all([this.store.listPages(siteId), this.store.listParts(siteId)]);
        for (const pageId of pageIds) if (!pages.some((p) => p.id === pageId)) throw new SiteError(`the page ${pageId} does not exist in this site`, 400, 'pages', 'unknown_page');
        for (const partId of sectionIds) if (!parts.some((p) => p.id === partId && p.kind === 'shared')) throw new SiteError(`the shared part ${partId} does not exist in this site`, 400, 'sections', 'unknown_part');
        const catalog = await this.catalogOf(siteId);
        const paths = this.pathsOf(pages);
        const chosenPages = pageIds.map((pageId) => pages.find((p) => p.id === pageId)!);
        // an exported document carries no action of the site: its action links become placeholders named after the actions
        const clean = (d: PageDocument) => placeholderActionLinks(normalizeDocument(d, catalog), site.actions ?? []);
        const ids = uniqueIds(chosenPages.map((p) => (p.id === site.homePageId ? 'home' : p.slug || p.title)), 'page', 40);
        const sections = sectionIds.map((partId) => parts.find((p) => p.id === partId)!);
        const sectionNames = uniqueIds(sections.map((p) => p.name), 'section', 40);
        const header = site.header ? parts.find((p) => p.id === site.header) : undefined;
        const footer = site.footer ? parts.find((p) => p.id === site.footer) : undefined;
        const documents = [...chosenPages.map((p) => p.document), ...sections.map((p) => p.document), ...parts.filter((p) => p.kind === 'shared').map((p) => p.document), ...(header ? [header.document] : []), ...(footer ? [footer.document] : [])];
        const media = new Map<string, ExportMedia>();
        for (const doc of documents) {
            for (const mediaId of collectRefs(normalizeDocument(doc, catalog), catalog).media) {
                const record = media.has(mediaId) ? undefined : await this.store.getMedia(mediaId);
                const bytes = record && record.siteId === siteId && record.contentType.startsWith('image/') ? await this.mediaBytes(record) : undefined;
                // an SVG that no longer passes the check (the file was replaced in Files) is not put into a package
                if (bytes && record!.contentType === 'image/svg+xml' && svgProblem(bytes.toString('utf8'))) continue;
                if (record && bytes) media.set(mediaId, { bytes, alt: record.alt, fileName: record.fileName, contentType: record.contentType });
            }
        }
        // The documents of every shared part (a `shared` block becomes a copy of its part) and the site's own fonts the tokens use
        const sharedParts = new Map(parts.filter((p) => p.kind === 'shared').map((p) => [p.id, normalizeDocument(p.document, catalog)] as const));
        const customFonts = new Map<string, Uint8Array>();
        for (const font of ((site.theme as { fonts?: { custom?: Array<{ id: string; media: string }> } }).fonts?.custom) ?? []) {
            const record = await this.store.getMedia(font.media);
            const bytes = record && record.siteId === siteId && record.contentType === 'font/woff2' ? await this.mediaBytes(record) : undefined;
            if (bytes) customFonts.set(font.id, bytes);
        }
        const licence = v.text(body, 'licence', 8000) || undefined;
        const current = site.themeId ? await this.themes.bundleTheme(site.themeId).then(async (b) => (b ? { manifest: b.record.manifest, files: (await this.store.readThemeFiles(b.record.id)).map((f) => ({ path: f.path, content: new Uint8Array(Buffer.from(f.content, 'base64')) })) } : undefined)) : undefined;
        const built = buildExport({
            meta: { id, name, version, author, description },
            engineRange: `^${ENGINE_VERSION.split('.')[0]}.${ENGINE_VERSION.split('.')[1]}.0`,
            tokens: site.theme,
            menus: { header: site.headerMenuId, footer: site.footerMenuId },
            current,
            ...(header ? { header: { name: header.name, document: clean(header.document) } } : {}),
            ...(footer ? { footer: { name: footer.name, document: clean(footer.document) } } : {}),
            pages: chosenPages.map((p, i) => ({
                id: ids[i], siteId: p.id, name: p.title, description: '', slug: p.id === site.homePageId ? '/' : (paths.get(p.id) ?? `/${p.slug}`).slice(1).replace(/\//g, '-'),
                seo: { title: p.seoTitle, description: p.seoDescription }, document: clean(p.document),
            })),
            sections: sections.map((p, i) => ({ id: sectionNames[i], name: p.name, document: clean(p.document) })),
            pageTitles: new Map(pages.map((p) => [p.id, p.title])),
            media,
            sharedParts,
            customFonts,
            ...(licence ? { licence } : {}),
            catalog,
        });
        // The page ids of links are the ids of the exported pages
        const { theme, created } = await this.themes.installPackage(built.files, caller, { source: 'export', replace });
        await this.audit('site.theme.export', caller, `site:${siteId}`, `Site "${site.name}" exported as theme "${id}" ${version}`, { siteId, themeId: id, version, pages: chosenPages.length, sections: sections.length });
        return { theme: { ...theme, warnings: [...built.warnings, ...(theme.warnings as unknown[])] }, created };
    }

    /** The engine's build of a bundle; it throws for a bundle it cannot build (400 `invalid_build`). */
    private buildOrThrow(bundle: SiteBundle): { files: SiteFile[]; routes: Array<{ pageId: string; path: string }>; warnings: string[]; scriptHosts: string[] } {
        try {
            const built = buildSite(bundle);
            return { files: built.files, routes: built.routes, warnings: built.warnings, scriptHosts: built.scriptHosts ?? [] };
        } catch (err) {
            throw new SiteError(`the site cannot be built: ${err instanceof Error ? err.message : String(err)}`, 400, undefined, 'invalid_build');
        }
    }

    /** `scripts`: the owner's own scripts (at most 20), checked by the engine; absent: unchanged. 400 `invalid_scripts` with the engine's list of problems. */
    private async readScripts(body: Json, siteId: string): Promise<SiteScript[] | undefined> {
        if (body.scripts === undefined) return undefined;
        const errors = validateSiteScripts(body.scripts, { pageIds: (await this.store.listPages(siteId)).map((p) => p.id) });
        if (errors.length) throw new SiteError(`the scripts are not valid: ${errors[0].message}`, 400, 'scripts', 'invalid_scripts', { errors });
        return structuredClone(body.scripts) as SiteScript[];
    }

    /** `consent`: the banner texts `{ text?, accept?, reject? }` (each at most 300 characters); absent: unchanged. */
    private readConsent(body: Json): SiteConsentTexts | undefined {
        if (body.consent === undefined) return undefined;
        if (!v.isObject(body.consent)) throw new SiteError('consent must be an object: text, accept, reject', 400, 'consent');
        const out: SiteConsentTexts = {};
        for (const key of ['text', 'accept', 'reject'] as const) {
            const value = body.consent[key];
            if (value === undefined || value === null || value === '') continue;
            if (typeof value !== 'string' || [...value].length > 300 || /[\u0000-\u001f\u007f]/.test(value) || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) throw new SiteError(`consent.${key} must be text of at most 300 characters`, 400, `consent.${key}`);
            out[key] = value;
        }
        const extra = Object.keys(body.consent).find((k) => !['text', 'accept', 'reject'].includes(k));
        if (extra) throw new SiteError(`consent has an unknown key: ${extra}`, 400, 'consent');
        return out;
    }

    /** `dataCollections`: a list of `<source>/<collection>` (at most 100, no repeats); what the sources offer is not checked here, a source may load later. */
    private readDataCollections(body: Json): string[] | undefined {
        const value = body.dataCollections;
        if (value === undefined) return undefined;
        if (!Array.isArray(value) || value.length > LIMITS.maxDataCollections || value.some((x) => typeof x !== 'string' || !COLLECTION_ID.test(x))) {
            throw new SiteError(`dataCollections must be a list of at most ${LIMITS.maxDataCollections} collections like content/articles`, 400, 'dataCollections');
        }
        return [...new Set(value as string[])];
    }

    private requireField(caller: SiteCaller, permission: string, field: string): void {
        if (!caller.can(permission)) throw new SiteError(`forbidden: changing ${field} needs permission ${permission}`, 403, field);
    }

    /** Deletes a site; answers how many flows scoped to it were disabled (0 without the flows plugin). */
    async deleteSite(id: string, caller: SiteCaller): Promise<number> {
        this.require(caller, SitePermissions.Admin);
        const site = await this.requireSite(id);
        // The links go with the site; the files stay in Files
        await this.store.deleteSite(id);
        let disabledFlows = 0;
        try {
            disabledFlows = (await this.options.flows?.()?.disableScope({ plugin: 'site', id }, caller.name ?? 'system')) ?? 0;
        } catch (err) {
            this.options.logger?.warn(`site: disabling the flows of the deleted site failed: ${String(err)}`);
        }
        await this.audit('site.site.delete', caller, `site:${id}`, `Site "${site.name}" deleted${disabledFlows ? `; ${disabledFlows} flow(s) disabled` : ''}`, { siteId: id, disabledFlows });
        return disabledFlows;
    }

    // ---------------------------------------------------------------- pages

    /** Paths of every page of a site, from the slugs given by `slugOf` (the current ones by default). */
    /** After a move or a rename, no page of the site (the moved one and its descendants) may have a path over the limit (400 path_too_long). */
    private checkPathLengths(pages: PageRecord[], field: string): void {
        for (const path of this.pathsOf(pages).values()) {
            if (path.length > LIMITS.maxPathLength) throw new SiteError(`the page path ${path.slice(0, 40)}... would be longer than ${LIMITS.maxPathLength} characters`, 400, field, 'path_too_long');
        }
    }

    private pathsOf(pages: PageRecord[], slugOf: (p: PageRecord) => string = (p) => p.slug): Map<string, string> {
        const byId = new Map(pages.map((p) => [p.id, p]));
        const paths = new Map<string, string>();
        const resolve = (p: PageRecord, depth = 0): string => {
            const known = paths.get(p.id);
            if (known !== undefined) return known;
            const parent = p.parentId ? byId.get(p.parentId) : undefined;
            const path = p.parentId === '' || !parent || depth > LIMITS.maxDepth + 2 ? joinPath('/', slugOf(p)) : joinPath(resolve(parent, depth + 1), slugOf(p));
            paths.set(p.id, path);
            return path;
        };
        for (const p of pages) resolve(p);
        return paths;
    }

    /** The pages in tree order (a parent, then its children by position). */
    private treeOrder(pages: PageRecord[]): PageRecord[] {
        const children = new Map<string, PageRecord[]>();
        for (const p of pages) (children.get(p.parentId) ?? children.set(p.parentId, []).get(p.parentId)!).push(p);
        for (const list of children.values()) list.sort((a, b) => a.position - b.position || (a.slug < b.slug ? -1 : 1));
        const out: PageRecord[] = [];
        const walk = (parent: string) => {
            for (const p of children.get(parent) ?? []) {
                out.push(p);
                walk(p.id);
            }
        };
        walk('');
        return out;
    }

    private depthOf(pages: Map<string, PageRecord>, page: PageRecord): number {
        let depth = 1;
        for (let p = page; p.parentId && depth < 20; depth++) {
            const parent = pages.get(p.parentId);
            if (!parent) break;
            p = parent;
        }
        return depth;
    }

    private summary(p: PageRecord, path: string, childCount: number) {
        return {
            id: p.id, siteId: p.siteId, parentId: p.parentId || null, slug: p.slug, path: p.kind === 'item' ? itemAddress(path) : path, title: p.title, position: p.position, layout: p.layout, kind: p.kind, itemCollection: p.itemCollection || null, state: stateOf(p), publishedAt: p.publishedAt,
            updatedAt: p.updatedAt, updatedBy: p.updatedBy, childCount,
        };
    }

    private pageJson(p: PageRecord, path: string, childCount: number) {
        return {
            ...this.summary(p, path, childCount),
            document: normalizeDocument(p.document, catalog),
            header: p.header, footer: p.footer,
            seo: { title: p.seoTitle, description: p.seoDescription, ogImageMediaId: p.seoOgImageMediaId, canonicalUrl: p.seoCanonicalUrl, noindex: p.seoNoindex },
            inSitemap: p.inSitemap, revision: p.revision, publishedRevision: p.publishedRevision, createdAt: p.createdAt, createdBy: p.createdBy,
        };
    }

    private async pageView(page: PageRecord) {
        const pages = await this.store.listPages(page.siteId);
        const paths = this.pathsOf(pages);
        const fresh = pages.find((p) => p.id === page.id) ?? page;
        return this.pageJson(fresh, paths.get(page.id) ?? joinPath('/', page.slug), pages.filter((p) => p.parentId === page.id).length);
    }

    async listPages(siteId: string, query: Json) {
        await this.requireSite(siteId);
        const parent = v.queryString(query, 'parent');
        const state = v.queryString(query, 'state');
        if (state !== undefined && !['draft', 'published', 'changed'].includes(state)) throw new SiteError('state must be one of: draft, published, changed', 400, 'state');
        const q = v.queryString(query, 'q')?.toLowerCase();
        const { skip, size } = v.pageParams(query);
        const pages = await this.store.listPages(siteId);
        const paths = this.pathsOf(pages);
        const counts = new Map<string, number>();
        for (const p of pages) counts.set(p.parentId, (counts.get(p.parentId) ?? 0) + 1);
        const filtered = this.treeOrder(pages).filter(
            (p) =>
                (parent === undefined || (parent === 'root' ? p.parentId === '' : p.parentId === parent)) &&
                (state === undefined || stateOf(p) === state) &&
                (!q || p.title.toLowerCase().includes(q) || (paths.get(p.id) ?? '').toLowerCase().includes(q)),
        );
        return { items: filtered.slice(skip, skip + size).map((p) => this.summary(p, paths.get(p.id) ?? '/', counts.get(p.id) ?? 0)), total: filtered.length };
    }

    async getPage(id: string) {
        return this.pageView((await this.requirePage(id)).page);
    }

    /** `kind` (`page` or `item`) and `itemCollection` (`<source>/<collection>`, only for an item page) of a request; absent: the current values. */
    private readPageKind(body: Json, current?: { kind: PageKind; itemCollection: string }): { kind: PageKind; itemCollection: string } {
        const kind = v.oneOf(body, 'kind', ['page', 'item'] as const) ?? current?.kind ?? 'page';
        let itemCollection = current?.itemCollection ?? '';
        if (body.itemCollection !== undefined) {
            if (body.itemCollection !== null && typeof body.itemCollection !== 'string') throw new SiteError('itemCollection must be a collection like content/articles or null', 400, 'itemCollection');
            itemCollection = (body.itemCollection as string | null) ?? '';
            if (itemCollection.length > 100) throw new SiteError('itemCollection is at most 100 characters', 400, 'itemCollection');
        }
        return { kind, itemCollection: kind === 'item' ? itemCollection : '' };
    }

    /** A parent has at most one item page (its children's keys are what its address `<parent path>/<key>` shows): 409 `item_page_exists`. */
    private checkOneItemPage(pages: PageRecord[], parentId: string, exceptId: string, field: string): void {
        if (pages.some((p) => p.kind === 'item' && p.parentId === parentId && p.id !== exceptId)) {
            throw new SiteError('this place already has an item page', 409, field, 'item_page_exists');
        }
    }

    private readLayout(body: Json): PageLayout | undefined {
        return v.oneOf(body, 'layout', PAGE_LAYOUTS);
    }

    /** The slug is checked against the reserved names at the root, the pattern, and the path length. */
    private checkSlug(slug: string, parentId: string, parentPath: string): void {
        if (!SLUG_PATTERN.test(slug)) throw new SiteError('slug must be 1 to 100 characters from a-z, 0-9 and hyphens', 400, 'slug');
        if (parentId === '' && (RESERVED_ROOT_SLUGS as readonly string[]).includes(slug)) throw new SiteError(`"${slug}" is reserved at the root of a site`, 400, 'slug', 'reserved_slug');
        if (joinPath(parentPath, slug).length > LIMITS.maxPathLength) throw new SiteError(`the page path is longer than ${LIMITS.maxPathLength} characters`, 400, 'slug', 'path_too_long');
    }

    private async refsOf(siteId: string) {
        const [media, forms, pages, site, menus, parts] = await Promise.all([this.usableMedia(siteId).then((m) => [...m.values()]), this.store.listForms(siteId), this.store.listPages(siteId), this.store.getSite(siteId), this.store.listMenus(siteId), this.partsMap(siteId)]);
        const collections = site ? await this.data.bundleCollections(site) : {};
        const itemPages: Record<string, string> = {};
        for (const p of pages) if (p.kind === 'item' && p.itemCollection) itemPages[p.id] = p.itemCollection;
        const paletteIds = (((site?.theme as { palette?: Array<{ id: string }> } | undefined)?.palette) ?? []).map((c) => c.id);
        return { mediaIds: media.map((m) => m.id), formIds: forms.map((f) => f.id), pageIds: pages.map((p) => p.id), menuIds: menus.map((m) => m.id), actionIds: (site?.actions ?? []).map((a) => a.id), parts, paletteIds, media, collections, itemPages };
    }

    /** Normalizes a document and checks it against the catalogue and the site's own references (400 `invalid_document` with `errors`). */
    private async checkDocument(siteId: string, value: unknown, page?: { kind: PageKind; itemCollection: string }, part?: 'header' | 'footer' | 'shared', withCatalog?: Catalog, extraPageIds: string[] = []): Promise<PageDocument> {
        if (!v.isObject(value)) throw new SiteError('document must be an object', 400, 'document', 'invalid_document', { errors: [{ path: '', code: 'invalid_document', message: 'document must be an object' }] });
        const catalog = withCatalog ?? (await this.catalogOf(siteId));
        const doc = normalizeDocument(value as unknown as PageDocument, catalog);
        const refs = await this.refsOf(siteId);
        refs.pageIds.push(...extraPageIds);
        const context = { ...(page ? { kind: page.kind, itemCollection: page.itemCollection || null } : {}), ...(part ? { part } : {}) };
        const errors = validateDocument(doc, catalog, refs, Object.keys(context).length ? context : undefined);
        if (errors.length) throw new SiteError('the document is not valid', 400, 'document', 'invalid_document', { errors });
        return doc;
    }

    private async readSeo(siteId: string, body: Json, current: { title: string; description: string; ogImageMediaId: string | null; canonicalUrl: string; noindex: boolean }) {
        if (body.seo === undefined) return current;
        if (!v.isObject(body.seo)) throw new SiteError('seo must be an object', 400, 'seo');
        const s = body.seo;
        const seo = { ...current };
        const title = v.text(s, 'title', 200);
        if (title !== undefined) seo.title = title ?? '';
        const description = v.text(s, 'description', 500);
        if (description !== undefined) seo.description = description ?? '';
        const canonical = v.text(s, 'canonicalUrl', 700);
        if (canonical !== undefined) {
            if (canonical && !v.isAbsoluteHttpUrl(canonical)) throw new SiteError('canonicalUrl must be an absolute http or https URL', 400, 'seo.canonicalUrl');
            seo.canonicalUrl = canonical ?? '';
        }
        const noindex = v.boolean(s, 'noindex');
        if (noindex !== undefined) seo.noindex = noindex;
        if (s.ogImageMediaId !== undefined) {
            if (s.ogImageMediaId !== null && typeof s.ogImageMediaId !== 'string') throw new SiteError('seo.ogImageMediaId must be an id or null', 400, 'seo.ogImageMediaId');
            const id = (s.ogImageMediaId as string | null) || null;
            if (id && !(await this.usableMedia(siteId)).get(id)?.contentType.startsWith('image/')) throw new SiteError('seo.ogImageMediaId must be an image of this site', 400, 'seo.ogImageMediaId', 'unknown_media');
            seo.ogImageMediaId = id;
        }
        return seo;
    }

    // The page writes that look at the siblings (one item page per parent, slugs) run one at a time for a site in this process; across processes the check stays best effort
    // (the unique index of the slug still holds, the one-item-page rule can then be broken by two writes at the same moment).
    async createPage(siteId: string, body: unknown, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        return this.locked(`pages:${siteId}`, () => this.createPageUnlocked(siteId, body, caller));
    }

    private async createPageUnlocked(siteId: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Edit);
        const site = await this.requireSite(siteId);
        const title = v.text(body, 'title', 200, { required: true })!;
        const pages = await this.store.listPages(siteId);
        if (pages.length >= LIMITS.maxPagesPerSite) throw new SiteError(`a site has at most ${LIMITS.maxPagesPerSite} pages`, 409, undefined, 'too_many_pages');
        const byId = new Map(pages.map((p) => [p.id, p]));
        const parentRaw = body.parentId;
        if (parentRaw !== undefined && parentRaw !== null && typeof parentRaw !== 'string') throw new SiteError('parentId must be a page id or null', 400, 'parentId');
        const parentId = (parentRaw as string | null | undefined) || '';
        const parent = parentId ? byId.get(parentId) : undefined;
        if (parentId && !parent) throw new SiteError('the parent page does not exist in this site', 400, 'parentId', 'unknown_page');
        if (parent && parent.id === site.homePageId) throw new SiteError('the home page cannot have child pages', 400, 'parentId', 'home_page');
        if (parent && this.depthOf(byId, parent) + 1 > LIMITS.maxDepth) throw new SiteError(`pages are at most ${LIMITS.maxDepth} levels deep`, 400, 'parentId', 'too_deep');
        const paths = this.pathsOf(pages);
        const parentPath = parent ? paths.get(parent.id)! : '/';
        const siblings = pages.filter((p) => p.parentId === parentId);
        let slug: string;
        if (body.slug !== undefined && body.slug !== null && body.slug !== '') {
            slug = v.text(body, 'slug', 100, { required: true })!;
            this.checkSlug(slug, parentId, parentPath);
            if (siblings.some((p) => p.slug === slug)) throw new SiteError('another page in this place has this slug', 409, 'slug', 'slug_taken');
        } else {
            slug = await uniqueSlug(slugify(title), (s) => siblings.some((p) => p.slug === s) || (parentId === '' && (RESERVED_ROOT_SLUGS as readonly string[]).includes(s)));
            this.checkSlug(slug, parentId, parentPath);
        }
        const layout = this.readLayout(body) ?? 'default';
        const { kind, itemCollection } = this.readPageKind(body);
        if (kind === 'item') this.checkOneItemPage(pages, parentId, '', 'kind');
        if (parent?.kind === 'item') throw new SiteError('an item page has no child pages', 400, 'parentId', 'invalid_parent');
        let document: PageDocument;
        if (body.document !== undefined) document = await this.checkDocument(siteId, body.document, { kind, itemCollection });
        else {
            const templateId = v.text(body, 'template', 50) ?? 'blank';
            const template = templates.find((t) => t.id === (templateId || 'blank'));
            if (!template) throw new SiteError(`template must be one of: ${templates.map((t) => t.id).join(', ')}`, 400, 'template');
            document = await this.checkDocument(siteId, structuredClone(template.document), { kind, itemCollection });
        }
        const seo = await this.readSeo(siteId, body, { title: '', description: '', ogImageMediaId: null, canonicalUrl: '', noindex: false });
        const inSitemap = v.boolean(body, 'inSitemap') ?? true;
        const chrome = await this.readPageChrome(siteId, body, { header: 'default', footer: 'default' });
        const now = this.iso();
        const page: PageRecord = {
            id: newId(), siteId, parentId, slug, title, position: siblings.reduce((m, p) => Math.max(m, p.position + 1), 0), layout, document, seoTitle: seo.title, seoDescription: seo.description,
            seoOgImageMediaId: seo.ogImageMediaId, seoCanonicalUrl: seo.canonicalUrl, seoNoindex: seo.noindex, inSitemap, header: chrome.header, footer: chrome.footer, kind, itemCollection, status: 'draft', publishedRevision: null, publishedAt: null, revision: 1,
            createdAt: now, updatedAt: now, createdBy: actorName(caller), updatedBy: actorName(caller),
        };
        await this.writePage(page, { create: true, revision: { pageId: page.id, revision: 1, snapshot: snapshotOf(page), createdAt: now, createdBy: actorName(caller) } });
        await this.audit('site.page.create', caller, `page:${page.id}`, `Page "${title}" created`, { siteId, pageId: page.id });
        void this.emit('site:page-saved', site, { pageId: page.id, title: page.title, slug: page.slug, revision: page.revision, action: 'create' });
        return this.pageView(page);
    }

    private async writePage(page: PageRecord, options: { create: boolean; revision?: import('./model').RevisionRecord; expectedRevision?: number }): Promise<void> {
        try {
            await this.store.savePage(page, { ...options, keepRevisions: LIMITS.maxRevisions });
        } catch (err) {
            if (err instanceof RevisionConflictError) throw new SiteError('the page was changed by someone else; reload it', 409, 'revision', 'conflict');
            if (err instanceof StoreConflictError) throw err.what === 'page slug' ? new SiteError('another page in this place has this slug', 409, 'slug', 'slug_taken') : new SiteError(`the page could not be saved: a ${err.what} exists already`, 409, undefined, 'conflict');
            throw err;
        }
    }

    async updatePage(id: string, body: unknown, caller: SiteCaller, action: 'update' | 'restore' = 'update') {
        // The permission first, before anything about the page is looked up: 403 for an existing and a missing id alike
        this.require(caller, SitePermissions.Edit);
        const first = await this.requirePage(id);
        return this.locked(`pages:${first.site.id}`, () => this.updatePageUnlocked(id, body, caller, action));
    }

    private async updatePageUnlocked(id: string, body: unknown, caller: SiteCaller, action: 'update' | 'restore') {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Edit);
        const { page, site } = await this.requirePage(id);
        const expected = v.integer(body, 'revision', 1, 2_000_000_000);
        if (expected === undefined) throw new SiteError('revision is required', 400, 'revision');
        if (expected !== page.revision) throw new SiteError('the page was changed by someone else; reload it', 409, 'revision', 'conflict');
        const next: PageRecord = { ...page };
        const title = v.text(body, 'title', 200, { required: body.title !== undefined });
        if (title) next.title = title;
        if (body.slug !== undefined && body.slug !== null) {
            const slug = v.text(body, 'slug', 100)!;
            if (page.id === site.homePageId) {
                if (slug !== '') throw new SiteError('the slug of the home page cannot be changed', 400, 'slug', 'home_page');
            } else if (slug !== page.slug) {
                const pages = await this.store.listPages(site.id);
                const paths = this.pathsOf(pages);
                const parentPath = page.parentId ? (paths.get(page.parentId) ?? '/') : '/';
                this.checkSlug(slug, page.parentId, parentPath);
                if (pages.some((p) => p.id !== page.id && p.parentId === page.parentId && p.slug === slug)) throw new SiteError('another page in this place has this slug', 409, 'slug', 'slug_taken');
                this.checkPathLengths(pages.map((p) => (p.id === page.id ? { ...p, slug } : p)), 'slug');
                next.slug = slug;
            }
        }
        const layout = this.readLayout(body);
        if (layout) next.layout = layout;
        const pageKind = this.readPageKind(body, { kind: page.kind, itemCollection: page.itemCollection });
        const kindChanged = pageKind.kind !== page.kind || pageKind.itemCollection !== page.itemCollection;
        if (kindChanged && pageKind.kind === 'item') {
            if (page.id === site.homePageId) throw new SiteError('the home page cannot be an item page', 400, 'kind', 'home_page');
            const all = await this.store.listPages(site.id);
            if (all.some((p) => p.parentId === page.id)) throw new SiteError('a page with child pages cannot be an item page', 409, 'kind', 'has_children');
            if (page.kind !== 'item') this.checkOneItemPage(all, page.parentId, page.id, 'kind');
        }
        next.kind = pageKind.kind;
        next.itemCollection = pageKind.itemCollection;
        // A changed kind or collection checks the (possibly unchanged) document again: data-text and data-image belong to item pages, tokens to their collection
        if (body.document !== undefined || kindChanged) next.document = await this.checkDocument(site.id, body.document !== undefined ? body.document : next.document, pageKind);
        const seo = await this.readSeo(site.id, body, { title: page.seoTitle, description: page.seoDescription, ogImageMediaId: page.seoOgImageMediaId, canonicalUrl: page.seoCanonicalUrl, noindex: page.seoNoindex });
        next.seoTitle = seo.title;
        next.seoDescription = seo.description;
        next.seoOgImageMediaId = seo.ogImageMediaId;
        next.seoCanonicalUrl = seo.canonicalUrl;
        next.seoNoindex = seo.noindex;
        const inSitemap = v.boolean(body, 'inSitemap');
        if (inSitemap !== undefined) next.inSitemap = inSitemap;
        const chrome = await this.readPageChrome(site.id, body, { header: page.header, footer: page.footer });
        next.header = chrome.header;
        next.footer = chrome.footer;
        const now = this.iso();
        next.revision = page.revision + 1;
        next.updatedAt = now;
        next.updatedBy = actorName(caller);
        await this.writePage(next, { create: false, expectedRevision: page.revision, revision: { pageId: id, revision: next.revision, snapshot: snapshotOf(next), createdAt: now, createdBy: actorName(caller) } });
        await this.audit(`site.page.${action}`, caller, `page:${id}`, `Page "${next.title}" ${action === 'restore' ? 'restored' : 'saved'} (revision ${next.revision})`, { siteId: site.id, pageId: id, revision: next.revision });
        void this.emit('site:page-saved', site, { pageId: id, title: next.title, slug: next.slug, revision: next.revision, action });
        return this.pageView(next);
    }

    async deletePage(id: string, caller: SiteCaller): Promise<void> {
        this.require(caller, SitePermissions.Edit);
        const first = await this.requirePage(id);
        await this.lockSite(first.site.id, async () => {
            const { page, site } = await this.requirePage(id);
            if (page.id === site.homePageId) throw new SiteError('the home page cannot be deleted', 409, undefined, 'home_page');
            const pages = await this.store.listPages(site.id);
            if (pages.some((p) => p.parentId === id)) throw new SiteError('the page has child pages; move or delete them first', 409, undefined, 'has_children');
            if (page.status === 'published') throw new SiteError('the page is published; unpublish it first', 409, undefined, 'published');
            await this.store.deletePage(id);
            await this.audit('site.page.delete', caller, `page:${id}`, `Page "${page.title}" deleted`, { siteId: site.id, pageId: id });
        });
    }

    async movePage(id: string, body: unknown, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        const first = await this.requirePage(id);
        return this.locked(`pages:${first.site.id}`, () => this.movePageUnlocked(id, body, caller));
    }

    private async movePageUnlocked(id: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Edit);
        const { page, site } = await this.requirePage(id);
        if (page.id === site.homePageId) throw new SiteError('the home page cannot be moved', 400, undefined, 'home_page');
        if (body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== 'string') throw new SiteError('parentId must be a page id or null', 400, 'parentId');
        const parentId = (body.parentId as string | null | undefined) || '';
        const position = v.integer(body, 'position', 0, 100_000) ?? Number.MAX_SAFE_INTEGER;
        const pages = await this.store.listPages(site.id);
        const byId = new Map(pages.map((p) => [p.id, p]));
        const parent = parentId ? byId.get(parentId) : undefined;
        if (parentId && !parent) throw new SiteError('the parent page does not exist in this site', 400, 'parentId', 'unknown_page');
        if (parent && parent.id === site.homePageId) throw new SiteError('the home page cannot have child pages', 400, 'parentId', 'home_page');
        if (parent?.kind === 'item') throw new SiteError('an item page has no child pages', 400, 'parentId', 'invalid_parent');
        for (let p = parent; p; p = p.parentId ? byId.get(p.parentId) : undefined) {
            if (p.id === page.id) throw new SiteError('a page cannot be moved into itself or its own descendants', 400, 'parentId', 'invalid_parent');
        }
        const height = (p: PageRecord, depth = 1): number => pages.filter((c) => c.parentId === p.id).reduce((m, c) => Math.max(m, height(c, depth + 1)), depth);
        if ((parent ? this.depthOf(byId, parent) : 0) + height(page) > LIMITS.maxDepth) throw new SiteError(`pages are at most ${LIMITS.maxDepth} levels deep`, 400, 'parentId', 'too_deep');
        if (page.kind === 'item') this.checkOneItemPage(pages, parentId, page.id, 'parentId');
        const paths = this.pathsOf(pages);
        const parentPath = parent ? paths.get(parent.id)! : '/';
        this.checkSlug(page.slug, parentId, parentPath);
        if (pages.some((p) => p.id !== page.id && p.parentId === parentId && p.slug === page.slug)) throw new SiteError('another page in the new place has this slug', 409, 'slug', 'slug_taken');
        this.checkPathLengths(pages.map((p) => (p.id === page.id ? { ...p, parentId } : p)), 'parentId');
        const order = (list: PageRecord[]) => [...list].sort((a, b) => a.position - b.position || (a.slug < b.slug ? -1 : 1));
        const target = order(pages.filter((p) => p.parentId === parentId && p.id !== page.id));
        target.splice(Math.min(position, target.length), 0, page);
        const moves = target.map((p, i) => ({ id: p.id, parentId, position: i, touch: p.id === page.id && page.parentId !== parentId }));
        if (page.parentId !== parentId) {
            order(pages.filter((p) => p.parentId === page.parentId && p.id !== page.id)).forEach((p, i) => moves.push({ id: p.id, parentId: page.parentId, position: i, touch: false }));
        }
        try {
            await this.store.movePages(moves, this.iso(), actorName(caller));
        } catch (err) {
            if (err instanceof StoreConflictError) throw new SiteError('another page in the new place has this slug', 409, 'slug', 'slug_taken');
            throw err;
        }
        await this.audit('site.page.move', caller, `page:${id}`, `Page "${page.title}" moved`, { siteId: site.id, pageId: id, parentId: parentId || null, position: moves.find((m) => m.id === id)!.position });
        return this.pageView(page);
    }

    async duplicatePage(id: string, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        const first = await this.requirePage(id);
        return this.locked(`pages:${first.site.id}`, () => this.duplicatePageUnlocked(id, caller));
    }

    private async duplicatePageUnlocked(id: string, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        const { page, site } = await this.requirePage(id);
        if (page.id === site.homePageId) throw new SiteError('the home page cannot be duplicated', 400, undefined, 'home_page');
        const pages = await this.store.listPages(site.id);
        if (pages.length >= LIMITS.maxPagesPerSite) throw new SiteError(`a site has at most ${LIMITS.maxPagesPerSite} pages`, 409, undefined, 'too_many_pages');
        // The copy lands under the same parent, so copying an item page is always refused (409 item_page_exists); a page has no subtree copied, only the page itself
        if (page.kind === 'item') this.checkOneItemPage(pages, page.parentId, '', 'kind');
        const siblings = pages.filter((p) => p.parentId === page.parentId);
        const slug = await uniqueSlug(page.slug, (s) => siblings.some((p) => p.slug === s));
        const now = this.iso();
        const copy: PageRecord = {
            ...structuredClone(page), id: newId(), slug, title: withSuffix(page.title, ' (copy)', 200), position: siblings.reduce((m, p) => Math.max(m, p.position + 1), 0), status: 'draft',
            publishedRevision: null, publishedAt: null, revision: 1, createdAt: now, updatedAt: now, createdBy: actorName(caller), updatedBy: actorName(caller),
        };
        const paths = this.pathsOf(pages);
        this.checkSlug(slug, page.parentId, page.parentId ? (paths.get(page.parentId) ?? '/') : '/');
        await this.writePage(copy, { create: true, revision: { pageId: copy.id, revision: 1, snapshot: snapshotOf(copy), createdAt: now, createdBy: actorName(caller) } });
        await this.audit('site.page.create', caller, `page:${copy.id}`, `Page "${copy.title}" created by duplicating "${page.title}"`, { siteId: site.id, pageId: copy.id, from: id });
        void this.emit('site:page-saved', site, { pageId: copy.id, title: copy.title, slug: copy.slug, revision: copy.revision, action: 'duplicate' });
        return this.pageView(copy);
    }

    async listRevisions(id: string, query: Json) {
        await this.requirePage(id);
        const { skip, size } = v.pageParams(query);
        return this.store.listRevisions(id, skip, size);
    }

    async getRevision(id: string, revision: number) {
        await this.requirePage(id);
        const r = await this.store.getRevision(id, revision);
        if (!r) throw new SiteError('revision not found', 404);
        // An old snapshot has no header and footer (`default`) and may hold a document of before normalization: both are answered in today's shape
        return { revision: r.revision, createdAt: r.createdAt, createdBy: r.createdBy, snapshot: { ...r.snapshot, document: normalizeDocument(r.snapshot.document, catalog), header: r.snapshot.header ?? 'default', footer: r.snapshot.footer ?? 'default' } };
    }

    /** A restore is an update from the snapshot (a new revision). */
    async restoreRevision(id: string, revision: number, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        const { page } = await this.requirePage(id);
        const r = await this.store.getRevision(id, revision);
        if (!r) throw new SiteError('revision not found', 404);
        const s = r.snapshot;
        return this.updatePage(id, { revision: page.revision, title: s.title, slug: s.slug, layout: s.layout, document: s.document, seo: s.seo, inSitemap: s.inSitemap, header: s.header ?? 'default', footer: s.footer ?? 'default' }, caller, 'restore');
    }

    // ---------------------------------------------------------------- bundle and publishing

    private readIdList(body: Json, field: 'publish' | 'unpublish' | 'pages' | 'sections'): string[] {
        const value = body[field];
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) throw new SiteError(`${field} must be a list of page ids`, 400, field);
        if (value.length > LIMITS.maxPagesPerSite) throw new SiteError(`${field} has too many pages`, 400, field);
        return [...new Set(value as string[])];
    }

    private mediaUrl(m: { id: string; fileName: string; contentType: string; etag?: string }, versioned = false): string {
        return `${SITE_PUBLIC_PREFIX}/media/${m.id}/${urlName(m)}${versioned && m.etag ? `?v=${etagPrefix(m.etag)}` : ''}`;
    }

    /**
     * The bundle of a site (the engine's input) for a publish: the pages published after the change (the ones in `publish` at their current
     * revision, the other published ones at their published revision), or with `draft` every page at its current revision. Menus, forms, the
     * theme and uploads are taken as they are. The one place both publishing paths (server and client render) make the bundle.
     */
    private async makeBundle(site: SiteRecord, input: { publish: string[]; unpublish: string[]; draft: boolean; preview?: { theme?: BundleTheme; tokens: ThemeTokens } }): Promise<{ bundle: SiteBundle; pageIds: Set<string>; revisions: Map<string, number>; pages: Map<string, PageRecord> }> {
        // The look the site builds with: its theme's styles, scripts, own blocks and pictures; the catalogue then has the theme's block styles and own blocks
        const chosen_theme = input.preview ? input.preview.theme : (site.themeId ? (await this.themes.bundleTheme(site.themeId))?.theme : undefined);
        const packs = this.blocks.bundlePacks();
        const catalog = catalogFor(chosen_theme ?? null, packs);
        if (input.preview) site = { ...site, theme: input.preview.tokens };
        const pages = await this.store.listPages(site.id);
        const known = new Set(pages.map((p) => p.id));
        for (const field of ['publish', 'unpublish'] as const) {
            const unknown = input[field].find((id) => !known.has(id));
            if (unknown) throw new SiteError(`${field}: the page ${unknown} does not exist in this site`, 400, field, 'unknown_page');
        }
        if (input.publish.some((id) => input.unpublish.includes(id))) throw new SiteError('a page cannot be in both publish and unpublish', 400, 'unpublish');
        const publishSet = new Set(input.publish);
        const unpublishSet = new Set(input.unpublish);
        const chosen = new Map<string, { page: PageRecord; snapshot: PageSnapshot; updatedAt: string; revision: number }>();
        const isCurrent = (p: PageRecord) => input.draft || publishSet.has(p.id) || p.publishedRevision === null || p.publishedRevision === p.revision;
        const included = (p: PageRecord) => input.draft || publishSet.has(p.id) || (p.status === 'published' && !unpublishSet.has(p.id));
        const olds = await this.publishedRevisions(pages.filter((p) => included(p) && !isCurrent(p)));
        for (const p of pages) {
            if (!included(p)) continue;
            const revision = isCurrent(p) ? undefined : olds.get(p.id);
            chosen.set(p.id, revision ? { page: p, snapshot: revision.snapshot, updatedAt: revision.createdAt, revision: p.publishedRevision! } : { page: p, snapshot: snapshotOf(p), updatedAt: p.updatedAt, revision: p.revision });
        }
        if (!input.draft && !chosen.has(site.homePageId)) throw new SiteError('the home page must be published', 409, undefined, 'home_not_published');
        const paths = this.pathsOf(pages, (p) => chosen.get(p.id)?.snapshot.slug ?? p.slug);
        const seen = new Map<string, string>();
        for (const id of chosen.keys()) {
            const path = paths.get(id)!;
            if (seen.has(path)) throw new SiteError(`two pages would have the path ${path}`, 409, undefined, 'path_conflict');
            seen.set(path, id);
        }
        const [menus, forms, media, allParts] = await Promise.all([this.store.listMenus(site.id), this.store.listForms(site.id), this.usableMedia(site.id).then((m) => [...m.values()]), this.store.listParts(site.id)]);
        const collections = await this.data.bundleCollections(site);
        const partIndex = new Map(allParts.map((p) => [p.id, p]));
        const partKinds: Record<string, { kind: 'header' | 'footer' | 'shared' }> = {};
        for (const p of allParts) if ((BUNDLE_PART_KINDS as readonly string[]).includes(p.kind)) partKinds[p.id] = { kind: p.kind as 'header' | 'footer' | 'shared' };
        const itemPages: Record<string, string> = {};
        for (const p of pages) if (p.kind === 'item' && p.itemCollection) itemPages[p.id] = p.itemCollection;
        const refs = {
            mediaIds: media.map((m) => m.id),
            formIds: forms.map((f) => f.id),
            pageIds: pages.map((p) => p.id),
            menuIds: menus.map((m) => m.id),
            actionIds: (site.actions ?? []).map((a) => a.id),
            parts: partKinds,
            paletteIds: (((site.theme as { palette?: Array<{ id: string }> }).palette) ?? []).map((c) => c.id),
            collections,
            itemPages,
        };
        const errors: Array<ValidationError & { pageId?: string; partId?: string }> = [];
        const usedMedia = new Set<string>([site.logoMediaId, site.faviconMediaId].filter((x): x is string => !!x));
        // The parts the build reaches: the site's header and footer, the header and footer pages choose and the `shared` blocks of those pages and parts
        const reached = new Set<string>();
        const reach = (id: string | null | undefined) => {
            if (id && id !== 'default' && id !== 'none' && partIndex.has(id) && !reached.has(id)) {
                reached.add(id);
                for (const shared of collectRefs(normalizeDocument(partIndex.get(id)!.document, catalog), catalog).parts) reach(shared);
            }
        };
        reach(site.header);
        reach(site.footer);
        for (const e of validateChrome({ header: site.header, footer: site.footer }, partKinds, { site: true })) errors.push({ ...e, path: `site.${e.path}` });
        for (const { page, snapshot } of chosen.values()) {
            // Stored documents are normalized when they are built (rows of before Phase 4 are not migrated)
            const document = normalizeDocument(snapshot.document, catalog);
            for (const e of validateDocument(document, catalog, refs, { kind: page.kind, itemCollection: page.itemCollection || null })) errors.push({ ...e, pageId: page.id });
            for (const e of validateChrome({ header: snapshot.header ?? 'default', footer: snapshot.footer ?? 'default' }, partKinds)) errors.push({ ...e, pageId: page.id });
            for (const m of collectRefs(document, catalog).media) usedMedia.add(m);
            for (const id of collectRefs(document, catalog).parts) reach(id);
            reach(snapshot.header);
            reach(snapshot.footer);
            if (snapshot.seo.ogImageMediaId) usedMedia.add(snapshot.seo.ogImageMediaId);
        }
        const bundleParts: BundlePart[] = [];
        for (const id of [...reached].sort()) {
            const part = partIndex.get(id)!;
            const document = normalizeDocument(part.document, catalog);
            for (const e of validateDocument(document, catalog, refs, { part: part.kind as 'header' | 'footer' | 'shared' })) errors.push({ ...e, partId: part.id });
            for (const m of collectRefs(document, catalog).media) usedMedia.add(m);
            bundleParts.push({ id: part.id, kind: part.kind as BundlePart['kind'], name: part.name, document });
        }
        for (const font of ((site.theme as { fonts?: { custom?: Array<{ media?: string }> } }).fonts?.custom) ?? []) if (font.media) usedMedia.add(font.media);
        if (errors.length) throw new SiteError('a page document is not valid', 400, undefined, 'invalid_document', { errors });
        // A page link to a page that is not published is left out of a menu
        const keep = (items: MenuItem[]): MenuItem[] =>
            items
                .filter((i) => i.link.type !== 'page' || chosen.has(i.link.pageId))
                .map((i) => (i.children ? { ...i, children: keep(i.children) } : i));
        const bundleMedia: SiteBundle['media'] = {};
        for (const m of media) if (usedMedia.has(m.id)) bundleMedia[m.id] = { url: this.mediaUrl(m, true), alt: m.alt, width: m.width, height: m.height, contentType: m.contentType };
        const bundlePages = [...chosen.values()]
            .map(({ page, snapshot, updatedAt }) => ({
                id: page.id, path: paths.get(page.id)!, title: snapshot.title, layout: snapshot.layout, document: normalizeDocument(snapshot.document, catalog),
                seo: { title: snapshot.seo.title, description: snapshot.seo.description, ogImageMediaId: snapshot.seo.ogImageMediaId, canonicalUrl: snapshot.seo.canonicalUrl, noindex: snapshot.seo.noindex },
                inSitemap: snapshot.inSitemap, updatedAt, kind: page.kind, itemCollection: page.kind === 'item' ? page.itemCollection : null,
                header: snapshot.header ?? 'default', footer: snapshot.footer ?? 'default',
            }))
            .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const bundle: SiteBundle = {
            engine: ENGINE,
            site: {
                id: site.id, name: site.name, language: site.language, baseUrl: site.baseUrl, basePath: site.pathPrefix, title: site.title, description: site.description, logoMediaId: site.logoMediaId,
                faviconMediaId: site.faviconMediaId, headerMenuId: site.headerMenuId, footerMenuId: site.footerMenuId, footerText: site.footerText, indexable: site.indexable, theme: site.theme, homePageId: site.homePageId, header: site.header, footer: site.footer,
                ...(site.texts && Object.keys(site.texts).length ? { texts: site.texts } : {}),
                ...(site.scripts && site.scripts.length ? { scripts: site.scripts } : {}),
                ...(site.consent && Object.keys(site.consent).length ? { consent: site.consent } : {}),
                ...(site.actions && site.actions.length ? { actions: site.actions } : {}),
                flows: this.actions.available,
            },
            pages: bundlePages,
            menus: menus.map((m) => ({ id: m.id, name: m.name, items: keep(m.items) })),
            parts: bundleParts,
            forms: forms.map((f): BundleForm => ({ id: f.id, action: `${SITE_PUBLIC_PREFIX}/forms/${f.id}`, fields: f.fields.filter((x) => !x.setByFlow).map(({ setByFlow: _s, ...x }) => x), submitLabel: f.submitLabel, successMessage: f.successMessage, errorMessage: f.errorMessage, consentLabel: f.consentLabel })),
            media: bundleMedia,
            collections,
            ...(chosen_theme ? { theme: chosen_theme } : {}),
            ...(packs.length ? { packs } : {}),
        };
        // The revision each page was bundled at (the snapshot's own): what a publish records as published, never a re-read
        const revisions = new Map<string, number>();
        for (const [id, c] of chosen) revisions.set(id, c.revision);
        return { bundle, pageIds: new Set(chosen.keys()), revisions, pages: new Map(pages.map((p) => [p.id, p])) };
    }

    /**
     * The stamp the server gives a bundle: the engine's stamp of its content and the `sourceRevision` read before it was made. A client sends it back with its build and never
     * supplies the value a version records: the server reads the counter again before it makes the bundle again at the upload, and the stamp only matches while nothing that
     * feeds the pages changed in between (the content of the bundle, or a feed it does not carry: the counter says).
     */
    private stampOf(bundle: SiteBundle, sourceRevision: number): string {
        return sha256(`${stampOf(bundle)}:${sourceRevision}`);
    }

    /** `POST /sites/{id}/bundle`: the bundle a client renders (with its stamp), or with `draft` the whole site at the current revisions (no stamp). */
    async bundle(siteId: string, body: unknown, caller: SiteCaller) {
        const b: Json = v.isObject(body) ? body : {};
        const site = await this.requireSite(siteId);
        if (v.boolean(b, 'draft')) {
            this.require(caller, SitePermissions.Read);
            return { bundle: wireBundle((await this.makeBundle(site, { publish: [], unpublish: [], draft: true })).bundle) };
        }
        this.require(caller, SitePermissions.Publish);
        // the counter is read before the bundle is made, and goes into the stamp: a change that feeds the pages after this, whatever it is, makes the stamp stale
        const sourceRevision = (await this.store.getSite(siteId))?.sourceRevision ?? site.sourceRevision;
        const { bundle } = await this.makeBundle(site, { publish: this.readIdList(b, 'publish'), unpublish: this.readIdList(b, 'unpublish'), draft: false });
        return { bundle: wireBundle(bundle), stamp: this.stampOf(bundle, sourceRevision) };
    }

    /** `POST /sites/{id}/publish` (server render): makes the bundle, builds it with the engine and publishes the result. */
    async publish(siteId: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Publish);
        if (this.render !== 'server') throw new SiteError('this server does not render sites; build in the Console or with site-engine publish and upload with /versions', 409, undefined, 'render_on_client');
        // The engine throws for a bundle it cannot build (spec: a publish that makes the engine throw answers 400 invalid_build)
        return this.publishWith(siteId, body, caller, (bundle) => this.buildOrThrow(bundle));
    }

    /** `POST /sites/{id}/versions` (client render): the stamp must match the bundle the server makes again now. */
    async createVersion(siteId: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Publish);
        const stamp = v.text(body, 'stamp', 100, { required: true })!;
        return this.publishWith(siteId, body, caller, (bundle, sourceRevision) => {
            if (this.stampOf(bundle, sourceRevision) !== stamp) throw new SiteError('the site changed since the bundle was made; make the bundle again', 409, 'stamp', 'stale');
            return { files: this.readUploadedFiles(body.files), routes: this.readUploadedRoutes(body.routes), warnings: this.readUploadedWarnings(body.warnings), uploaded: true, scriptHosts: this.readUploadedHosts(body.scriptHosts, bundle) };
        });
    }

    private readUploadedFiles(value: unknown): SiteFile[] {
        if (!Array.isArray(value)) throw new SiteError('files must be a list', 400, 'files', 'invalid_build');
        return value.map((f) => {
            if (!v.isObject(f) || typeof f.path !== 'string' || typeof f.contentType !== 'string' || typeof f.content !== 'string') throw new SiteError('every file needs a path, contentType and content (text)', 400, 'files', 'invalid_build');
            if (f.encoding !== undefined && f.encoding !== null && f.encoding !== 'base64') throw new SiteError('the encoding of a file is absent or base64', 400, 'files', 'invalid_build');
            return { path: f.path, contentType: f.contentType, content: f.content, ...(f.encoding === 'base64' ? { encoding: 'base64' as const } : {}), ...(f.status !== undefined && f.status !== null ? { status: f.status as 404 } : {}) };
        });
    }

    /** The warnings of the client's build (`buildSite(...).warnings`): kept on the version; absent or null: none. */
    private readUploadedWarnings(value: unknown): string[] {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value) || value.some((w) => typeof w !== 'string')) throw new SiteError('warnings must be a list of texts', 400, 'warnings', 'invalid_warnings');
        return cleanWarnings(value as string[]);
    }

    /**
     * The `scriptHosts` of a client's build: absent means none. A host is accepted only when the site's own scripts name it (the host of an `external` address, or one a preset
     * talks to), so that a person with `site:publish` cannot widen the Content-Security-Policy of the site.
     */
    private readUploadedHosts(value: unknown, bundle: SiteBundle): string[] {
        // a client that does not say which outside hosts its build needs gets the hosts the site's own scripts name (the server knows them); the page policy takes hosts from nowhere else
        if (value === undefined || value === null) return [...scriptHostsOf(bundle.site.scripts ?? [])].sort();
        if (!Array.isArray(value) || value.some((h) => typeof h !== 'string')) throw new SiteError('scriptHosts must be a list of host names', 400, 'scriptHosts', 'invalid_build');
        const known = scriptHostsOf(bundle.site.scripts ?? []);
        const unknown = (value as string[]).find((h) => !known.has(h));
        if (unknown !== undefined) throw new SiteError(`the host ${unknown.slice(0, 100)} is not used by the site's scripts`, 400, 'scriptHosts', 'invalid_build');
        return [...new Set(value as string[])].sort();
    }

    private readUploadedRoutes(value: unknown): Array<{ pageId: string; path: string }> {
        if (!Array.isArray(value)) throw new SiteError('routes must be a list', 400, 'routes', 'invalid_build');
        return value.map((r) => {
            if (!v.isObject(r) || typeof r.pageId !== 'string' || typeof r.path !== 'string') throw new SiteError('every route needs a pageId and a path', 400, 'routes', 'invalid_build');
            return { pageId: r.pageId, path: r.path };
        });
    }

    private readonly versionBuilds = new Map<string, { themeId: string | null; trusted: boolean; scripts: string[]; hosts: string[] }>();

    /** Runs `fn` holding the lock of a theme id (nothing for the built-in look): the lock `remove` takes. */
    private async withThemeLock<T>(themeId: string | undefined, fn: () => Promise<T>): Promise<T> {
        if (!themeId || themeId.length > 40 || themeId === BASE_THEME_ID) return fn();
        // Lock order: the bundled install first (it takes this lock itself and every theme read waits for it), then the theme. Holding the lock while waiting for the install is a deadlock.
        await this.themes.whenReady();
        return this.locked(`theme:${themeId}`, fn);
    }

    /**
     * The Content-Security-Policy of an HTML page of a version, decided when it is served (so a change of `themeScripts` is effective at once), or undefined for the plain site policy.
     * The scripts the page links are sorted: the engine's own files (forms, consent banner) always run; a pack's too (server plugin code); a theme's only while its setting lets
     * it run; the owner's own scripts (an `https` address, or a file `/assets/site.<hash>.js` that is not the engine's) always, and a page that has one never runs an untrusted
     * theme's script (a theme that is not bundled or from the Plugin store): the owner's scripts need the real origin (cookies, `localStorage`), which the sandbox of an untrusted
     * theme's page takes away. A page that runs an untrusted theme's script (and none of the owner's) is sandboxed: see `scriptPageCsp`.
     */
    async pagePolicy(site: { pathPrefix: string }, versionId: string, html: string, origin: string): Promise<{ csp: string } | undefined> {
        if (!html.includes('<script')) return undefined;
        const unescape = (text: string) => text.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
        const linked: string[] = [];
        for (const tag of html.matchAll(/<script\b([^>]*)>/g)) {
            const m = /\b(?:data-)?src="([^"]+)"/.exec(tag[1]);
            if (m) linked.push(unescape(m[1]));
        }
        if (!linked.length) return undefined;
        const engineAddresses = new Set(Object.values(engineScripts).map((e) => e.address));
        const base = `${site.pathPrefix}/assets/`;
        const own: string[] = [];
        const engine: string[] = [];
        const packs: string[] = [];
        const themed: string[] = [];
        for (const address of linked) {
            if (/^https:\/\//.test(address)) own.push(address);
            else if (address.startsWith(base)) {
                const name = address.slice(base.length);
                if (/^site\.[0-9a-f]{20}\.js$/.test(name)) (engineAddresses.has(`/assets/${name}`) ? engine : own).push(address);
                else if (name.startsWith('pack.')) packs.push(address);
                else if (name.startsWith('theme.')) themed.push(address);
            }
        }
        const mode = this.options.themeScripts ?? 'allow';
        // What the version was built with, recorded at publish: the theme, where it came from and the hashes of its scripts (what is installed now decides nothing about trust)
        let built = this.versionBuilds.get(versionId);
        if (!built) {
            const version = await this.store.getVersion(versionId);
            built = { themeId: version?.themeId ?? null, trusted: version?.themeTrusted === true, scripts: version?.themeScripts ?? [], hosts: version?.scriptHosts ?? [] };
            if (this.versionBuilds.size > 500) this.versionBuilds.clear();
            this.versionBuilds.set(versionId, built);
        }
        const hosts = built.hosts;
        const record = built.themeId ? await this.store.getTheme(built.themeId) : undefined;
        const themeRuns = mode !== 'deny' && !!record && this.themes.scriptsActive(record);
        // A theme script is trusted (no sandbox) only if the version was built with a bundled or Plugin store theme AND the installed theme with that id is still one AND still has
        // exactly that script; any other theme script of the version runs sandboxed (it is one the version knows), and one the version does not know is left out
        const installed = themeRuns && record && isTrustedTheme(record) ? new Set((await this.themes.bundleTheme(record.id))?.theme.js.map((j) => scriptHash(j.content)) ?? []) : new Set<string>();
        const builtTrusted = built.trusted;
        const hashOf = (address: string) => /\/assets\/theme\.([0-9a-f]{20})\.js$/.exec(address)?.[1] ?? '';
        const trustedThemed = themed.filter((a) => themeRuns && builtTrusted && installed.has(hashOf(a)));
        const sandboxedThemed = themed.filter((a) => themeRuns && !trustedThemed.includes(a) && built!.scripts.includes(hashOf(a)));
        const runThemed = [...trustedThemed, ...(own.length === 0 ? sandboxedThemed : [])];
        const trusted = sandboxedThemed.length === 0 || own.length > 0;
        // A pack's script is code of a server plugin: it runs while the plugin is there (registered), whatever `themeScripts` says (that setting is about themes)
        const packIds = new Set<string>();
        const runPacks = packs.filter((a) => {
            const m = /^pack\.([a-z][a-z0-9-]*)\.([0-9a-f]{20})\.js$/.exec(a.slice(base.length));
            // only a script the registered pack has now (a replaced or switched-off pack's older file is not allowed)
            if (!m || !this.blocks.scriptHashes(m[1]).has(m[2])) return false;
            packIds.add(m[1]);
            return true;
        });
        const routes = [...new Set([...packIds].flatMap((id) => this.blocks.routesOf(id)))];
        const scripts = [...engine, ...runPacks, ...runThemed, ...own.filter((a) => !/^https:/.test(a))];
        const exact = scripts.map((a) => `${origin}${a}`);
        if (!exact.length && !own.length) return undefined;
        // Rows of the truth table in CHOICES.md ("Page policy of scripts")
        if (!trusted) return { csp: scriptPageCsp(origin, site.pathPrefix, scripts, routes) };
        // an address that `new URL` refuses is skipped (the page then cannot load that script), and said once: serving a page never throws
        // hosts only from what the version recorded (`scriptHosts` of the owner's scripts), never from whatever a page links
        const ownHosts: string[] = [];
        for (const a of own.filter((x) => /^https:/.test(x))) {
            try {
                const host = new URL(a).host;
                if (hosts.includes(host)) ownHosts.push(host);
            } catch {
                this.warnOnce(`script-address:${a}`, `site: a script address cannot be read and its host is left out of the page policy: ${a.slice(0, 100)}`);
            }
        }
        const outside = [...new Set([...hosts, ...ownHosts])];
        // `connect-src 'self'` only where a script that needs it runs (the owner's, a trusted theme's); the engine's and the packs' reach the public routes of the site and the pack's own
        const wide = own.length > 0 || trustedThemed.length > 0;
        return { csp: trustedPageCsp(exact, outside, wide ? { self: true } : { origin, routes }) };
    }


    /**
     * The blocks of packs that name `publicRoutes` on a page whose theme script runs sandboxed (an uploaded theme's script, none of the owner's): the page has no origin, so the
     * block cannot reach its data. `documents` is the text of the pages and parts (a bundle's, or the live version's stored source).
     */
    private async originWarnings(themeId: string | null | undefined, scripts: SiteScript[] | undefined, documents: unknown): Promise<Array<{ code: 'pack_needs_origin'; params: { block: string; pack: string; theme: string } }>> {
        const record = themeId ? await this.store.getTheme(themeId) : undefined;
        if (!record || !record.hasScripts || !this.themes.scriptsActive(record) || isTrustedTheme(record)) return [];
        if ((scripts ?? []).some((x) => x.enabled)) return [];
        const out: Array<{ code: 'pack_needs_origin'; params: { block: string; pack: string; theme: string } }> = [];
        // the block types the documents really use (the blocks of the tree), not a text that happens to contain `"type":"..."`
        const used = blockTypesOf(documents);
        for (const pack of this.blocks.bundlePacks()) {
            if (!pack.publicRoutes?.length) continue;
            for (const block of pack.blocks) if (used.has(block.type)) out.push({ code: 'pack_needs_origin', params: { block: block.type, pack: pack.id, theme: record.id } });
        }
        return out;
    }

    /** The same as a publish warning (text), for a bundle about to be built. */
    private async packOriginTexts(bundle: SiteBundle): Promise<string[]> {
        const found = await this.originWarnings(bundle.theme?.id, bundle.site.scripts, [bundle.pages, bundle.parts ?? []]);
        return found.map((w) => `pack_needs_origin: The block ${w.params.block} (${w.params.pack}) cannot load its data on this page while the script of the theme "${w.params.theme}" is sandboxed; trust the theme or switch its script off`);
    }

    /** `packWarnings` of a site: what its live version has that the sandbox of its theme's script stops (`GET /sites/{id}`, next to `themeScripts`). */
    async packOriginWarnings(site: SiteRecord) {
        const source = site.activeVersionId ? await this.store.getVersionSource(site.activeVersionId) : undefined;
        const version = site.activeVersionId ? await this.store.getVersion(site.activeVersionId) : undefined;
        if (!source || !version) return [];
        let parsed: unknown;
        try {
            parsed = JSON.parse(source);
        } catch {
            return [];
        }
        return this.originWarnings(version.themeId, site.scripts, parsed);
    }

    /** Whether the scripts of the site's theme run on its pages now, and why not: `site_scripts` (the owner's own scripts are on and the theme is not trusted), `policy` (the server's `themeScripts`), or `none` (the theme has none). For the Console. */
    async themeScriptState(site: SiteRecord): Promise<{ runs: boolean; reason: 'none' | 'policy' | 'site_scripts' | null }> {
        const record = site.themeId ? await this.store.getTheme(site.themeId) : undefined;
        if (!record?.hasScripts) return { runs: false, reason: 'none' };
        if (!this.themes.scriptsActive(record)) return { runs: false, reason: 'policy' };
        const ownOn = (site.scripts ?? []).some((s) => s.enabled);
        if (ownOn && !isTrustedTheme(record)) return { runs: false, reason: 'site_scripts' };
        return { runs: true, reason: null };
    }

    /**
     * The scripts this server knows for a site, by built address (`/assets/theme.<hash20>.js`, `/assets/pack.<id>.<hash20>.js`) with their exact body: those of the site's
     * theme and of the block packs it may use, as the bundle carries them (empty under `themeScripts: deny`, and for an uploaded theme under `official`: the bundle has
     * no scripts then). A build a client uploads may hold no other script. The seam for more: the site's own scripts (one file per script) are added here.
     */
    knownSiteScripts(bundle: SiteBundle): Map<string, string> {
        const out = new Map<string, string>();
        const hash = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 20);
        for (const js of bundle.theme?.js ?? []) out.set(`/assets/theme.${hash(js.content)}.js`, js.content);
        // the owner's own scripts (one file per script with code, exactly its body) and the two files of the engine (consent banner, forms)
        for (const [address, body] of siteScriptBodies(bundle.site.scripts)) out.set(address, body);
        for (const pack of bundle.packs ?? []) {
            for (const path of pack.js ?? []) {
                const file = pack.files.find((f) => f.path === path);
                if (file) {
                    const body = typeof file.content === 'string' ? file.content : Buffer.from(file.content).toString('utf8');
                    out.set(`/assets/pack.${pack.id}.${hash(body)}.js`, body);
                }
            }
        }
        return out;
    }

    /** The checks of a build ("Publishing" in the spec): files, paths, types, statuses, routes. `uploaded`: the files came from a client, so every script and built asset is checked against what the server knows. */
    private checkBuild(files: SiteFile[], routes: Array<{ pageId: string; path: string }>, bundle: SiteBundle, uploaded = false): void {
        const bad = (message: string, field = 'files') => new SiteError(message, 400, field, 'invalid_build');
        if (files.length > LIMITS.maxBuildFiles) throw bad(`a build has at most ${LIMITS.maxBuildFiles} files`);
        let bytes = 0;
        const paths = new Set<string>();
        const known = uploaded ? this.knownSiteScripts(bundle) : undefined;
        // a site whose only scripts are external (an `https` address, no file) has script tags too: `checkBuiltScripts` checks every page of such a build against the engine's plan
        const builtScripts = files.some((f) => /^\/assets\/(theme|pack\.[a-z0-9-]+|site)\.[0-9a-f]+\.js$/.test(f.path)) || (bundle.site.scripts ?? []).some((x) => x.enabled);
        for (const f of files) {
            const type = f.contentType.split(';')[0].trim().toLowerCase();
            if (!BUILD_TYPES.includes(type)) throw bad(`the content type of ${f.path} must be one of: ${BUILD_TYPES.join(', ')}`);
            const expected = expectedContentType(f.path);
            if (expected === undefined) throw bad(`the file ${f.path} is not a kind of file a site has (a page, /404, .css, .xml or .txt)`);
            if (type !== expected) throw bad(`the content type of ${f.path} must be ${expected}`);
            if (known && /\.(m?js|cjs)$/i.test(f.path)) {
                // a client may upload only a script this server knows, byte for byte, under the hash of its body
                if (known.get(f.path) !== f.content) throw new SiteError(`the script ${f.path} is not one this server knows for the site (a script of its theme or of a block pack it uses, under the hash of its body)`, 400, 'files', 'script_unknown', { path: f.path });
            } else if (known && f.path.startsWith('/assets/')) {
                // every built asset: the name holds the hash of the bytes by the engine's rule for its kind (a theme or pack file and the engine's own `site.<hash>.css`: the first 20 or 12 hex of the SHA-256),
                // so a name already live (and cached for a year) can never be taken by other bytes; an asset whose name carries no hash has no place in a build
                const hashed = /\.([0-9a-f]{8,64})\.[a-z0-9]+$/.exec(f.path);
                if (!hashed) throw bad(`the name of ${f.path} holds no hash of its content`);
                const bytes = f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8');
                if (createHash('sha256').update(bytes).digest('hex').slice(0, hashed[1].length) !== hashed[1]) throw bad(`the name of ${f.path} is not the hash of its content`);
            }
            // An item page's file ends in the segment `[key]` (and only that segment may hold brackets)
            const shown = f.path.endsWith('/[key]') ? f.path.slice(0, -'/[key]'.length) || '/' : f.path;
            if (!BUILD_PATH.test(shown) || f.path.includes('//') || f.path.length > LIMITS.maxPathLength || f.path.split('/').some((s) => s === '..')) throw bad(`the file path "${f.path}" is not allowed`);
            if (paths.has(f.path)) throw bad(`the file path "${f.path}" appears twice`);
            paths.add(f.path);
            if (f.encoding === 'base64') {
                if (!isBinaryType(expected) || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.content) || f.content.length % 4 !== 0) throw bad(`the file ${f.path} cannot be sent as base64: only the pictures and fonts of a theme are binary`);
            } else if (isBinaryType(expected)) {
                throw bad(`the file ${f.path} holds bytes: send it with encoding base64`);
            }
            // a region marker belongs to a page: in any other file it would make the server fill a file it must send as it is
            // the only XML document a site has is the sitemap the engine writes: any other .xml is a document a browser would open
            if (expected === 'application/xml' && f.path !== '/sitemap.xml') throw bad(`the file ${f.path} is an XML document, which a site does not have (only /sitemap.xml)`);
            if (expected !== 'text/html' && f.encoding !== 'base64') {
                const hasMarker = f.content.includes('<!--qs:') || f.content.includes('<!--/qs:');
                if (f.path === '/sitemap.xml') {
                    // the one non-page file the engine fills: only its own list markers, and nothing a browser runs as a document
                    const rest = f.content.replace(/<!--qs:list \{[^\n]*?\}-->|<!--qs:each-->|<!--\/qs:each-->|<!--\/qs:list-->/g, '');
                    if (hasMarker && /<!--\/?qs:/.test(rest)) throw bad(`the file ${f.path} holds a region marker the engine does not write there`);
                    if (/<script|<html|xhtml|\/svg|<svg/i.test(f.content)) throw bad(`the file ${f.path} holds markup a sitemap never has`);
                } else if (hasMarker) {
                    throw bad(`the file ${f.path} holds a region marker (<!--qs:), which only a page has`);
                }
            }
            if (expected === 'text/html') {
                const problem = unsafeHtml(f.content, builtScripts);
                if (problem) throw bad(`the page ${f.path} contains ${problem}, which a site never has`);
                const regions = scanRegions(f.content);
                if (regions.error) throw bad(`the page ${f.path}: ${regions.error}`);
            }
            if (f.status !== undefined && (f.status !== 404 || f.path !== '/404')) throw bad(`status is only allowed as 404 on /404 (${f.path})`);
            // a binary file counts by its bytes, not by the length of its base64 text (a theme may hold up to 40 MB, a build at most 20)
            bytes += f.encoding === 'base64' ? Math.floor((f.content.length * 3) / 4) : Buffer.byteLength(f.content, 'utf8');
        }
        if (bytes > LIMITS.maxBuildBytes) throw bad('a build is at most 20 MB');
        // The one script form a page may have: `<script src="<built theme or pack script>" defer></script>`; anything else (an inline script, an event attribute, javascript:, ...) fails the build
        // (the site's own files, `site.<hash>.js`, are not listed: the engine checks their tags against the plan of the page)
        const allowed = files.filter((f) => /^\/assets\/(theme|pack\.[a-z0-9-]+)\.[0-9a-f]+\.js$/.test(f.path) && (!known || known.has(f.path))).map((f) => `${bundle.site.basePath}${f.path}`);
        for (const f of files) {
            if (expectedContentType(f.path) !== 'text/html') continue;
            // what the engine itself plans for this page: the tags of the site's own scripts and the paths its forms post to
            const pageId = routes.find((r) => r.path === f.path)?.pageId ?? bundle.site.homePageId;
            const checked = checkBuiltScripts(f.content, allowed, siteBuiltPlan(bundle, pageId));
            if (!checked.ok) throw new SiteError(`the page ${f.path} is not allowed: ${checked.message ?? checked.code}`, 400, 'files', 'invalid_build', { finding: checked.code ?? 'script_not_allowed', path: f.path });
        }
        const pageById = new Map(bundle.pages.map((p) => [p.id, p]));
        const routePages = new Set<string>();
        const routePaths = new Set<string>();
        for (const r of routes) {
            if (routePages.has(r.pageId) || routePaths.has(r.path)) throw bad(`the routes name the page ${r.pageId} or the path ${r.path} twice`, 'routes');
            routePages.add(r.pageId);
            routePaths.add(r.path);
            const page = pageById.get(r.pageId);
            if (!page) throw bad(`the route of ${r.pageId} names a page that is not in the bundle`, 'routes');
            // An item page's own path (its name in the tree, which the engine takes in the bundle) is in no address: its route is `<parent path>/[key]`
            const expected = page.kind === 'item' ? itemAddress(page.path) : page.path;
            if (expected !== r.path || !paths.has(r.path)) throw bad(`the route ${r.path} has no file or is not the page's path`, 'routes');
        }
    }

    private async publishWith(
        siteId: string,
        body: Json,
        caller: SiteCaller,
        produce: (bundle: SiteBundle, sourceRevision: number) => { files: SiteFile[]; routes: Array<{ pageId: string; path: string }>; warnings: string[]; uploaded?: boolean; scriptHosts?: string[] },
        /** An address change that is rebuilt: the site as it will be, saved right before the version is committed, and put back when the commit fails. */
        change?: { site: SiteRecord; save: (built?: boolean) => Promise<void>; revert: () => Promise<void> },
    ) {
        const publish = this.readIdList(body, 'publish');
        const unpublish = this.readIdList(body, 'unpublish');
        const note = v.text(body, 'note', 500) ?? '';
        const failed = async (err: unknown): Promise<never> => {
            // a refused request (403, a bad body) is not a failed publish; a build or a commit that did not work is
            if (!(err instanceof SiteError && (err.status === 403 || err.code === 'invalid_body'))) {
                const site = await this.store.getSite(siteId).catch(() => undefined);
                if (site) await this.emit('site:publish-failed', site, { error: err instanceof Error ? err.message : String(err), code: err instanceof SiteError ? (err.code ?? 'error') : 'error' });
            }
            throw err;
        };
        const result = await this.locked(`publish:${siteId}`, async () => {
            const site = change?.site ?? (await this.requireSite(siteId));
            // read before anything the bundle is made of: a change made while the build runs raises the counter above this value, so it still counts
            const sourceRevision = (await this.store.getSite(siteId))?.sourceRevision ?? site.sourceRevision;
            const { bundle, pageIds, revisions, pages: bundledPages } = await this.makeBundle(site, { publish, unpublish, draft: false });
            const { files, routes, warnings, uploaded, scriptHosts } = produce(bundle, sourceRevision);
            this.checkBuild(files, routes, bundle, uploaded === true);
            const now = this.iso();
            const previous = site.activeVersionId ? await this.store.getVersion(site.activeVersionId) : undefined;
            const redirects = await this.store.allRedirects(siteId);
            const livePaths = new Set(files.map((f) => f.path));
            const oldPath = new Map((previous?.routes ?? []).map((r) => [r.pageId, r.path]));
            const toSave = new Map<string, RedirectRecord>();
            const toDelete = new Set(redirects.filter((r) => livePaths.has(r.fromPath)).map((r) => r.id));
            const moved = new Map<string, string>();
            for (const r of routes) {
                const was = oldPath.get(r.pageId);
                if (was && was !== r.path && !was.endsWith('/[key]') && !r.path.endsWith('/[key]')) moved.set(was, r.path);
            }
            for (const [from, to] of moved) {
                if (livePaths.has(from)) continue;
                const existing = redirects.find((r) => r.fromPath === from);
                if (existing && !existing.auto) continue;
                toSave.set(from, { id: existing?.id ?? newId(), siteId, fromPath: from, toPath: to, auto: true, createdAt: existing?.createdAt ?? now });
            }
            // An automatic redirect that pointed at a path that moved follows it, so a visitor makes one hop
            for (const r of redirects) {
                if (!r.auto || toDelete.has(r.id) || toSave.has(r.fromPath)) continue;
                const to = moved.get(r.toPath);
                if (to === undefined) continue;
                if (to === r.fromPath) toDelete.add(r.id);
                else toSave.set(r.fromPath, { ...r, toPath: to });
            }
            const number = (await this.store.lastVersionNumber(siteId)) + 1;
            const version: VersionRecord = { id: newId(), siteId, number, createdAt: now, createdBy: actorName(caller), engineVersion: ENGINE_VERSION, routes: [...routes].sort((a, b) => (a.path < b.path ? -1 : 1)), fileCount: files.length, note, warnings: cleanWarnings([...warnings, ...(await this.packOriginTexts(bundle))]), siteRevision: site.revision, sourceRevision, ...(bundle.theme ? { themeId: bundle.theme.id, themeVersion: bundle.theme.version } : {}), ...(scriptHosts?.length ? { scriptHosts } : {}), ...(await this.versionMeta(bundle)) };
            const byPage = bundledPages;
            const toPublish = publish.filter((id) => pageIds.has(id) && byPage.get(id)!.publishedRevision !== revisions.get(id));
            await change?.save(true);
            try {
                const pruned = await this.store.commitPublish({
                    siteId,
                    version,
                    files: files.map((f): VersionFileRecord => ({ path: f.path, contentType: storedContentType(f.path, f.contentType), status: f.status ?? 200, content: f.content, etag: `"${sha256(f.content).slice(0, 32)}"`, ...(f.encoding === 'base64' ? { encoding: 'base64' as const } : {}) })),
                    source: JSON.stringify({ ...bundle, theme: undefined, packs: undefined }),
                    publish: toPublish.map((id) => ({ pageId: id, revision: revisions.get(id)!, at: now })),
                    unpublish: unpublish.filter((id) => byPage.get(id)?.status === 'published'),
                    redirectsToSave: [...toSave.values()],
                    redirectIdsToDelete: [...toDelete].filter((id) => ![...toSave.values()].some((r) => r.id === id)),
                    keepVersions: Math.max(1, this.options.keepVersions ?? 20),
                });
                void pruned;
            } catch (err) {
                await change?.revert().catch((e) => this.options.logger?.warn(`site: putting the address back failed: ${String(e)}`));
                if (err instanceof StoreConflictError) {
                    if (err.what === 'version number') throw new SiteError('another publish was made at the same moment; try again', 409, undefined, 'conflict');
                    throw new SiteError(`the version could not be saved: a ${err.what} exists already`, 409, undefined, 'conflict');
                }
                throw err;
            }
            this.textPending.delete(siteId);
            const pathOf = new Map(routes.map((r) => [r.pageId, r.path]));
            const published = toPublish.map((id) => ({ pageId: id, title: byPage.get(id)!.title, path: pathOf.get(id) ?? null, revision: revisions.get(id)! }));
            const unpublished = unpublish.filter((id) => byPage.get(id)?.status === 'published').map((id) => ({ pageId: id, title: byPage.get(id)!.title, path: oldPath.get(id) ?? null }));
            return { site, version, published, unpublished };
        }).catch(failed);
        await this.audit('site.publish', caller, `site:${siteId}`, `Site "${result.site.name}" published as version ${result.version.number}`, { siteId, versionId: result.version.id, number: result.version.number });
        await this.emit('site:published', result.site, { versionId: result.version.id, number: result.version.number, note: result.version.note, cause: this.causeNow() });
        for (const page of result.published) await this.emit('site:page-published', result.site, { pageId: page.pageId, title: page.title, path: page.path, revision: page.revision, versionId: result.version.id });
        for (const page of result.unpublished) await this.emit('site:page-unpublished', result.site, { pageId: page.pageId, title: page.title, path: page.path, versionId: result.version.id });
        return this.versionJson(result.version, result.version.id);
    }

    /** What the build is made of, recorded on the version: the theme's source and script hashes, the identity of each owner script, the block packs the pages use (id and hash). */
    private async versionMeta(bundle: SiteBundle): Promise<Pick<VersionRecord, 'themeSource' | 'themeTrusted' | 'themeScripts' | 'scriptIds' | 'scriptLabels' | 'packs'>> {
        const themeRecord = bundle.theme ? await this.store.getTheme(bundle.theme.id) : undefined;
        const themeSource = themeRecord?.source;
        const themeTrusted = isTrustedTheme(themeRecord);
        const themeScripts = (bundle.theme?.js ?? []).map((j) => createHash('sha256').update(j.content, 'utf8').digest('hex').slice(0, 20));
        const scriptIds = enabledScriptIds(bundle.site.scripts);
        const scriptLabels = Object.fromEntries((bundle.site.scripts ?? []).filter((x) => x.enabled).map((x) => [scriptIdentity(x), { id: x.id, name: x.name, kind: x.kind }]));
        const used = blockTypesOf([bundle.pages, bundle.parts ?? []]);
        const packs = (bundle.packs ?? []).filter((p) => [...used].some((t) => t.startsWith(`${p.id}:`))).map((p) => ({ id: p.id, hash: packHash(p) }));
        return { ...(themeSource ? { themeSource, themeTrusted } : {}), ...(themeScripts.length ? { themeScripts } : {}), ...(scriptIds.length ? { scriptIds, scriptLabels } : {}), ...(packs.length ? { packs } : {}) };
    }

    private versionJson(v: VersionRecord, activeId: string | null) {
        return { id: v.id, siteId: v.siteId, number: v.number, createdAt: v.createdAt, createdBy: v.createdBy, engineVersion: v.engineVersion, fileCount: v.fileCount, note: v.note, warnings: v.warnings, ...(v.siteRevision === undefined ? {} : { siteRevision: v.siteRevision }), ...(v.themeId ? { themeId: v.themeId, themeVersion: v.themeVersion ?? '' } : {}), active: v.id === activeId, routes: v.routes };
    }

    async listVersions(siteId: string, query: Json) {
        const site = await this.requireSite(siteId);
        const { skip, size } = v.pageParams(query);
        const { items, total } = await this.store.listVersions(siteId, skip, size);
        // a text variant is folded into its publish: the publish is the active one while its variant is
        const live = site.activeVersionId ? await this.store.getVersion(site.activeVersionId) : undefined;
        return { items: items.map((x) => this.versionJson(x, live?.baseId ?? site.activeVersionId)), total };
    }

    private async requireVersion(id: string): Promise<{ version: VersionRecord; site: SiteRecord }> {
        const version = ID_PATTERN.test(id) ? await this.store.getVersion(id) : undefined;
        if (!version) throw new SiteError('version not found', 404);
        return { version, site: await this.requireSite(version.siteId) };
    }

    async getVersion(id: string) {
        const { version, site } = await this.requireVersion(id);
        return this.versionJson(version, site.activeVersionId);
    }

    async activateVersion(id: string, caller: SiteCaller) {
        this.require(caller, SitePermissions.Publish);
        const first = await this.requireVersion(id);
        // Serialised with publish (and other activations) of the same site, so the active version is always one that was chosen last
        const { version, site } = await this.locked(`publish:${first.site.id}`, async () => {
            const asked = await this.requireVersion(id);
            // a publish that has a text variant comes back as that variant (the same pages with the latest texts)
            const variant = asked.version.kind === 'text' ? undefined : await this.store.findTextVariant(asked.version.id);
            const current = variant ? { version: variant, site: asked.site } : asked;
            // A version that carries scripts the site does not have now (removed on purpose, maybe because they were compromised) comes back only with `site:scripts`
            const extra = await this.scriptsOnlyIn(current.version, current.site);
            if (extra.length && !caller.can(SitePermissions.Scripts)) {
                throw new SiteError(`this version runs scripts the site no longer has (${extra.map((x) => `${x.name} (${x.change})`).join(', ')}); activating it needs ${SitePermissions.Scripts}`, 403, undefined, 'scripts_differ', { scripts: extra });
            }
            await this.store.setActiveVersion(current.site.id, current.version.id, this.iso());
            return current;
        });
        await this.audit('site.version.activate', caller, `version:${id}`, `Version ${version.number} of "${site.name}" activated`, { siteId: site.id, versionId: id, number: version.number });
        return this.versionJson(first.version, first.version.id);
    }

    /**
     * The owner's scripts a version has that the site's own scripts do not have now, by identity (kind, address, integrity, crossorigin and attributes, code or preset, placement,
     * pages, consent: `scriptIdentity`): a script that was removed or changed on purpose (maybe because it was compromised) comes back only with `site:scripts`. A version made
     * before identities were recorded is compared by its script files and outside hosts instead.
     */
    private async scriptsOnlyIn(version: VersionRecord, site: SiteRecord): Promise<Array<{ id?: string; name: string; kind: string; change: 'added' | 'changed' }>> {
        if (version.scriptIds) {
            const live = (site.scripts ?? []).filter((x) => x.enabled);
            const now = new Set(live.map(scriptIdentity));
            return version.scriptIds
                .filter((hash) => !now.has(hash))
                .map((hash) => {
                    const label = version.scriptLabels?.[hash];
                    // the site has a script of that id with other contents now: the version has the older one ("changed"); else the script was removed and comes back ("added")
                    const change = label && live.some((x) => x.id === label.id) ? 'changed' : 'added';
                    return { ...(label ? { id: label.id } : {}), name: label?.name ?? 'a script', kind: label?.kind ?? 'unknown', change } as const;
                });
        }
        const engine = new Set(Object.values(engineScripts).map((e) => e.address));
        const now = new Set([...siteScriptBodies(site.scripts).keys()].filter((a) => !engine.has(a)));
        const hosts = scriptHostsOf(site.scripts ?? []);
        const files = (await this.store.listVersionFiles(version.id)).map((f) => f.path).filter((p) => /^\/assets\/site\.[0-9a-f]{20}\.js$/.test(p) && !engine.has(p));
        return [...files.filter((p) => !now.has(p)), ...(version.scriptHosts ?? []).filter((h) => !hosts.has(h))].map(() => ({ name: 'a script', kind: 'unknown', change: 'added' as const }));
    }

    async deleteVersion(id: string, caller: SiteCaller): Promise<void> {
        this.require(caller, SitePermissions.Admin);
        const first = await this.requireVersion(id);
        // Serialised with publish and activation of the same site: a delete that races an activation never leaves the site pointing at a deleted version
        const { version, site } = await this.locked(`publish:${first.site.id}`, async () => {
            const { version, site } = await this.requireVersion(id);
            const variant = version.kind === 'text' ? undefined : await this.store.findTextVariant(id);
            const active = new SiteError('the active version cannot be deleted; activate another one first', 409, undefined, 'active_version');
            if (site.activeVersionId === id || (variant && site.activeVersionId === variant.id)) throw active;
            try {
                if (variant) await this.store.deleteVersion(variant.id);
                await this.store.deleteVersion(id);
            } catch (err) {
                if (err instanceof StoreConflictError && err.what === 'active version') throw active;
                throw err;
            }
            return { version, site };
        });
        await this.audit('site.version.delete', caller, `version:${id}`, `Version ${version.number} of "${site.name}" deleted`, { siteId: site.id, versionId: id });
    }

    /** The version as a zip (pages as `<path>/index.html`) with the uploads its files use at `api/qd/site/public/media/<id>/<fileName>`. */
    async exportVersion(id: string, caller: SiteCaller): Promise<{ fileName: string; bytes: Buffer }> {
        this.require(caller, SitePermissions.Admin);
        const { version, site } = await this.requireVersion(id);
        const files = await this.store.listVersionFiles(id);
        const entries: Array<{ name: string; data: Buffer }> = [];
        const used = new Set<string>();
        const mediaPattern = new RegExp(`${SITE_PUBLIC_PREFIX.replace(/\//g, '\\/')}\\/media\\/([0-9A-Z]{26})\\/([A-Za-z0-9._-]+)`, 'g');
        for (const f of files) {
            const type = f.contentType.split(';')[0].trim();
            const name = f.path === '/' ? 'index.html' : f.path === '/404' ? '404.html' : type === 'text/html' ? `${f.path.slice(1)}/index.html` : f.path.slice(1);
            entries.push({ name, data: Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8') });
            if (f.encoding !== 'base64') for (const m of f.content.matchAll(mediaPattern)) used.add(m[1]);
        }
        for (const mediaId of used) {
            const media = await this.store.getMedia(mediaId);
            const bytes = media && media.siteId === site.id ? await this.mediaBytes(media) : undefined;
            if (media && bytes) entries.push({ name: `${SITE_PUBLIC_PREFIX.slice(1)}/media/${media.id}/${urlName(media)}`, data: bytes });
        }
        return { fileName: `${slugify(site.name) || 'site'}-v${version.number}.zip`, bytes: zip(entries, new Date(version.createdAt)) };
    }

    // ---------------------------------------------------------------- menus

    private readLink(value: unknown, field: string, pageIds: Set<string>): MenuItem['link'] {
        if (!v.isObject(value)) throw new SiteError(`${field} must be a link`, 400, field);
        if (value.type === 'page') {
            if (typeof value.pageId !== 'string' || !pageIds.has(value.pageId)) throw new SiteError(`${field}: the page does not exist in this site`, 400, field, 'unknown_page');
            return { type: 'page', pageId: value.pageId };
        }
        if (value.type === 'url') {
            const url = typeof value.url === 'string' ? value.url.replace(/\u0000/g, '').trim() : '';
            const ok = /^(https?:\/\/|mailto:|tel:)/i.test(url) || (url.startsWith('/') && !url.startsWith('//')) || url.startsWith('#');
            if (!url || url.length > 2000 || !ok) throw new SiteError(`${field}: the URL must be http(s), mailto, tel, start with / or #`, 400, field, 'invalid_link');
            return { type: 'url', url };
        }
        throw new SiteError(`${field} must be a page or a url link`, 400, field, 'invalid_link');
    }

    private async readMenuItems(value: unknown, siteId: string): Promise<MenuItem[]> {
        if (!Array.isArray(value)) throw new SiteError('items must be a list', 400, 'items');
        const pageIds = new Set((await this.store.listPages(siteId)).map((p) => p.id));
        let count = 0;
        const read = (list: unknown[], path: string, depth: number): MenuItem[] =>
            list.map((raw, i) => {
                const at = `${path}[${i}]`;
                if (!v.isObject(raw)) throw new SiteError(`${at} must be an object`, 400, at);
                if (++count > LIMITS.maxMenuItems) throw new SiteError(`a menu has at most ${LIMITS.maxMenuItems} items`, 400, 'items', 'too_many_items');
                const item: MenuItem = { label: v.text(raw, 'label', 100, { required: true })!, link: this.readLink(raw.link, `${at}.link`, pageIds) };
                if (v.boolean(raw, 'newTab')) item.newTab = true;
                if (raw.children !== undefined && raw.children !== null) {
                    if (depth >= 1) throw new SiteError(`${at}: a menu has one level of children`, 400, `${at}.children`);
                    if (!Array.isArray(raw.children)) throw new SiteError(`${at}.children must be a list`, 400, `${at}.children`);
                    if (raw.children.length) item.children = read(raw.children, `${at}.children`, depth + 1);
                }
                return item;
            });
        return read(value, 'items', 0);
    }

    private menuJson(m: MenuRecord) {
        return { id: m.id, siteId: m.siteId, name: m.name, items: m.items, updatedAt: m.updatedAt };
    }

    async listMenus(siteId: string, query: Json) {
        await this.requireSite(siteId);
        const all = await this.store.listMenus(siteId);
        const { items, total } = this.paged(all, query);
        return { items: items.map((m) => this.menuJson(m)), total };
    }

    async getMenu(id: string) {
        const m = ID_PATTERN.test(id) ? await this.store.getMenu(id) : undefined;
        if (!m) throw new SiteError('menu not found', 404);
        return this.menuJson(m);
    }

    async createMenu(siteId: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Edit);
        await this.requireSite(siteId);
        return this.lockSite(siteId, async () => {
            const menu: MenuRecord = { id: newId(), siteId, name: v.text(body, 'name', 100, { required: true })!, items: await this.readMenuItems(body.items ?? [], siteId), updatedAt: this.iso() };
            await this.store.saveMenu(menu, { create: true });
            await this.audit('site.menu.create', caller, `menu:${menu.id}`, `Menu "${menu.name}" created`, { siteId });
            return this.menuJson(menu);
        });
    }

    /** A menu is part of the site's design when the site uses it as its header or footer menu or a `menu` block of a header or footer part shows it (any such part, active or not). */
    private async menuIsDesign(site: SiteRecord, menuId: string): Promise<boolean> {
        if (site.headerMenuId === menuId || site.footerMenuId === menuId) return true;
        return (await this.store.listParts(site.id)).some((p) => isChromeKind(p.kind) && collectRefs(p.document).menus.has(menuId));
    }

    async updateMenu(id: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Edit);
        const first = ID_PATTERN.test(id) ? await this.store.getMenu(id) : undefined;
        if (!first) throw new SiteError('menu not found', 404);
        const site0 = await this.requireSite(first.siteId);
        if (await this.menuIsDesign(site0, id)) this.require(caller, SitePermissions.Design);
        return this.lockSite(site0.id, async () => {
            const current = await this.store.getMenu(id);
            if (!current) throw new SiteError('menu not found', 404);
            const menu: MenuRecord = {
                ...current,
                name: v.text(body, 'name', 100, { required: body.name !== undefined }) || current.name,
                items: body.items === undefined ? current.items : await this.readMenuItems(body.items, current.siteId),
                updatedAt: this.iso(),
            };
            await this.store.saveMenu(menu, { create: false });
            await this.audit('site.menu.update', caller, `menu:${id}`, `Menu "${menu.name}" changed`, { siteId: site0.id });
            return this.menuJson(menu);
        });
    }

    async deleteMenu(id: string, caller: SiteCaller): Promise<void> {
        this.require(caller, SitePermissions.Edit);
        const first = ID_PATTERN.test(id) ? await this.store.getMenu(id) : undefined;
        if (!first) throw new SiteError('menu not found', 404);
        const site0 = await this.requireSite(first.siteId);
        if (await this.menuIsDesign(site0, id)) this.require(caller, SitePermissions.Design);
        await this.lockSite(site0.id, async () => {
            const menu = await this.store.getMenu(id);
            if (!menu) throw new SiteError('menu not found', 404);
            const site = await this.requireSite(menu.siteId);
            const fields = (['headerMenuId', 'footerMenuId'] as const).filter((f) => site[f] === id);
            // A `menu` block of a page or a part names its menu too
            const usage = await this.usageOf(site.id, (refs) => refs.menus.has(id), { fields: fields.map((f): [string, string | null] => [f, id]) });
            if (usage.pages.length || usage.parts.length || usage.siteFields.length) throw new SiteError('the menu is in use', 409, undefined, 'in_use', { usage });
            await this.store.deleteMenu(id);
            await this.audit('site.menu.delete', caller, `menu:${id}`, `Menu "${menu.name}" deleted`, { siteId: site.id });
        });
    }

    // ---------------------------------------------------------------- parts (Phase 4)

    /** `header` / `footer` of a site request: absent undefined, null or '' null (the built-in one), else the part id. */
    private readSiteChrome(body: Json, key: 'header' | 'footer'): string | null | undefined {
        const value = body[key];
        if (value === undefined) return undefined;
        if (value === null || value === '') return null;
        if (typeof value !== 'string') throw new SiteError(`${key} must be a part id or null`, 400, key, 'invalid_type');
        return value;
    }

    /** The parts the engine knows (header, footer, shared) of a site as `{ id: { kind } }`: what `validateDocument` and `validateChrome` take as `parts`. */
    private async partsMap(siteId: string): Promise<Record<string, { kind: PartKind & ('header' | 'footer' | 'shared') }>> {
        const out: Record<string, { kind: 'header' | 'footer' | 'shared' }> = {};
        for (const p of await this.store.listParts(siteId)) if ((BUNDLE_PART_KINDS as readonly string[]).includes(p.kind)) out[p.id] = { kind: p.kind as 'header' | 'footer' | 'shared' };
        return out;
    }

    /** `header` / `footer` of a page request (`default`, `none`, a part id; null and '' are `default`); absent: the current value. */
    private async readPageChrome(siteId: string, body: Json, current: { header: string; footer: string }): Promise<{ header: string; footer: string }> {
        const out = { header: current.header, footer: current.footer };
        const given: Json = {};
        for (const key of ['header', 'footer'] as const) {
            if (body[key] === undefined) continue;
            const value = body[key] === null || body[key] === '' ? 'default' : body[key];
            given[key] = value;
            if (typeof value === 'string') out[key] = value;
        }
        if (Object.keys(given).length) {
            const errors = validateChrome(given, await this.partsMap(siteId));
            if (errors.length) throw new SiteError(errors[0].message, 400, errors[0].path || 'header', errors[0].code);
        }
        return out;
    }

    private partSummary(p: PartRecord) {
        return { id: p.id, siteId: p.siteId, kind: p.kind, name: p.name, revision: p.revision, createdAt: p.createdAt, updatedAt: p.updatedAt, createdBy: p.createdBy, updatedBy: p.updatedBy };
    }

    private partJson(p: PartRecord) {
        return { ...this.partSummary(p), document: normalizeDocument(p.document, catalog) };
    }

    private async requirePart(id: string): Promise<{ part: PartRecord; site: SiteRecord }> {
        const part = ID_PATTERN.test(id) && !id.startsWith(BUILTIN_PART_PREFIX) ? await this.store.getPart(id) : undefined;
        if (!part) throw new SiteError('part not found', 404);
        return { part, site: await this.requireSite(part.siteId) };
    }

    /** The published revisions of pages whose published revision is not the current one: one batched read (chunks of the store), a map by page id. */
    private async publishedRevisions(pages: PageRecord[]): Promise<Map<string, import('./model').RevisionRecord>> {
        const wanted = pages.filter((p) => p.publishedRevision !== null && p.publishedRevision !== p.revision);
        const found = await this.store.getRevisions(wanted.map((p) => ({ pageId: p.id, revision: p.publishedRevision! })));
        const byKey = new Map(found.map((r) => [`${r.pageId}:${r.revision}`, r]));
        const out = new Map<string, import('./model').RevisionRecord>();
        for (const p of wanted) {
            const r = byKey.get(`${p.id}:${p.publishedRevision}`);
            if (r) out.set(p.id, r);
        }
        return out;
    }

    /** The documents of a site and where each is used: pages (the draft and, when it differs, the published revision) and parts. */
    private async documentsOf(siteId: string) {
        const pages = await this.store.listPages(siteId);
        const paths = this.pathsOf(pages);
        const olds = await this.publishedRevisions(pages);
        const out: Array<{ page?: { id: string; title: string; path: string }; part?: PartRecord; documents: PageDocument[]; chrome: Array<['header' | 'footer', string]>; og: Array<string | null> }> = [];
        for (const p of pages) {
            const documents = [p.document];
            const og: Array<string | null> = [p.seoOgImageMediaId];
            const chrome: Array<['header' | 'footer', string]> = [['header', p.header], ['footer', p.footer]];
            const r = olds.get(p.id);
            if (r) {
                documents.push(r.snapshot.document);
                og.push(r.snapshot.seo.ogImageMediaId);
                chrome.push(['header', r.snapshot.header ?? 'default'], ['footer', r.snapshot.footer ?? 'default']);
            }
            out.push({ page: { id: p.id, title: p.title, path: paths.get(p.id) ?? '/' }, documents, chrome, og });
        }
        for (const part of await this.store.listParts(siteId)) out.push({ part, documents: [part.document], chrome: [], og: [] });
        return out;
    }

    /** Where a part is used: the site's header and footer, the header and footer of pages (draft and published), `shared` blocks of pages and parts. */
    async partUsage(id: string) {
        const { part, site } = await this.requirePart(id);
        return this.partUsageOf(site, part.id);
    }

    private async partUsageOf(site: SiteRecord, partId: string) {
        const pages: Array<{ id: string; title: string; path: string; uses: string[] }> = [];
        const parts: Array<{ id: string; name: string; kind: PartKind }> = [];
        for (const d of await this.documentsOf(site.id)) {
            const uses = new Set<string>();
            for (const [where, value] of d.chrome) if (value === partId) uses.add(where);
            if (d.documents.some((doc) => collectRefs(doc).parts.has(partId))) uses.add('block');
            if (!uses.size) continue;
            if (d.page) pages.push({ ...d.page, uses: [...uses].sort() });
            else if (d.part && d.part.id !== partId) parts.push({ id: d.part.id, name: d.part.name, kind: d.part.kind });
        }
        const siteFields = (['header', 'footer'] as const).filter((f) => site[f] === partId);
        return { pages, parts, siteFields };
    }

    /** A theme that no longer has a palette colour some page or part still uses is refused (409 `in_use`, the usage lists them): nothing is broken silently. */
    private async checkPaletteRemoval(site: SiteRecord, theme: ThemeTokens): Promise<void> {
        const ids = (value: ThemeTokens | undefined) => new Set(((value as { palette?: Array<{ id?: unknown }> } | undefined)?.palette ?? []).map((c) => String(c?.id)));
        const kept = ids(theme);
        const removed = new Set([...ids(site.theme)].filter((id) => !kept.has(id)));
        if (!removed.size) return;
        const pages: Array<{ id: string; title: string; path: string }> = [];
        const parts: Array<{ id: string; name: string; kind: PartKind }> = [];
        const palette = new Set<string>();
        for (const d of await this.documentsOf(site.id)) {
            const used = new Set<string>();
            for (const doc of d.documents) for (const id of collectRefs(doc).palettes) if (removed.has(id)) used.add(id);
            if (!used.size) continue;
            used.forEach((id) => palette.add(id));
            if (d.page) pages.push(d.page);
            else if (d.part) parts.push({ id: d.part.id, name: d.part.name, kind: d.part.kind });
        }
        if (palette.size) throw new SiteError('a palette colour in use cannot be removed from the theme', 409, 'theme', 'in_use', { usage: { pages, parts, siteFields: [], palette: [...palette].sort() } });
    }

    async listParts(siteId: string, query: Json) {
        await this.requireSite(siteId);
        const kind = v.queryString(query, 'kind');
        if (kind !== undefined && !(PART_KINDS as readonly string[]).includes(kind)) throw new SiteError(`kind must be one of: ${PART_KINDS.join(', ')}`, 400, 'kind', 'invalid_kind');
        const qText = v.queryString(query, 'q');
        const q = qText === undefined ? undefined : nameKey(qText);
        // The order is the same on every store: the stored name in code unit order, then the id
        const all = (await this.store.listParts(siteId))
            .filter((p) => (kind === undefined || p.kind === kind) && (!q || nameKey(p.name).includes(q)))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const { items, total } = this.paged(all, query);
        return { items: items.map((p) => this.partSummary(p)), total };
    }

    async getPart(id: string) {
        return this.partJson((await this.requirePart(id)).part);
    }

    /** A part's document, validated as the document of a part of its kind (a snippet and a template as page documents). */
    private async checkPartDocument(siteId: string, kind: PartKind, value: unknown, withCatalog?: Catalog): Promise<PageDocument> {
        return this.checkDocument(siteId, value, undefined, (BUNDLE_PART_KINDS as readonly string[]).includes(kind) ? (kind as 'header' | 'footer' | 'shared') : undefined, withCatalog);
    }

    /** A part's name: trimmed, NFC, at most 100 code points (`name` is required on create; on update absent means unchanged, null and '' are 400). */
    private readPartName(body: Json, create: boolean): string | undefined {
        const name = v.text(body, 'name', 100, { required: create || body.name !== undefined });
        if (!name) return undefined;
        const nfc = name.normalize('NFC');
        if (v.codePoints(nfc) > 100) throw new SiteError('name is longer than 100 characters', 400, 'name');
        return nfc;
    }

    /** Names are unique per site and kind, compared with `nameKey` (trimmed, NFC, lower-cased; the same on the three servers). */
    private checkPartName(all: PartRecord[], kind: PartKind, name: string, exceptId: string): void {
        const key = nameKey(name);
        if (all.some((p) => p.id !== exceptId && p.kind === kind && nameKey(p.name) === key)) throw new SiteError(`a ${kind} part named "${name}" exists already`, 409, 'name', 'name_taken');
    }

    private async writePart(part: PartRecord, options: { create: boolean; expectedRevision?: number }): Promise<void> {
        try {
            await this.store.savePart(part, options);
            if (options.create) this.onUndo(() => this.store.deletePart(part.id));
        } catch (err) {
            if (err instanceof RevisionConflictError) throw new SiteError('the part was changed by someone else; reload it', 409, 'revision', 'conflict');
            if (err instanceof StoreConflictError) throw new SiteError(`the part could not be saved: a ${err.what} exists already`, 409, undefined, 'conflict');
            throw err;
        }
    }

    async createPart(siteId: string, body: unknown, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        await this.requireSite(siteId);
        return this.lockSite(siteId, async () => {
            if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
            if (typeof body.kind !== 'string' || !(PART_KINDS as readonly string[]).includes(body.kind)) throw new SiteError(`kind is required: one of ${PART_KINDS.join(', ')}`, 400, 'kind', 'invalid_kind');
            const kind = body.kind as PartKind;
            // A header or footer is the site's design; the other kinds are content
            if (isChromeKind(kind)) this.require(caller, SitePermissions.Design);
            const name = this.readPartName(body, true)!;
            const all = await this.store.listParts(siteId);
            if (all.length >= LIMITS.maxParts) throw new SiteError(`a site has at most ${LIMITS.maxParts} parts`, 409, undefined, 'too_many_parts');
            this.checkPartName(all, kind, name, '');
            const document = await this.checkPartDocument(siteId, kind, body.document === undefined ? { version: 1, blocks: [] } : body.document);
            const now = this.iso();
            const part: PartRecord = { id: newId(), siteId, kind, name, document, revision: 1, createdAt: now, updatedAt: now, createdBy: actorName(caller), updatedBy: actorName(caller) };
            await this.writePart(part, { create: true });
            await this.audit('site.part.create', caller, `part:${part.id}`, `Part "${name}" (${kind}) created`, { siteId, partId: part.id, kind });
            return this.partJson(part);
        });
    }

    async updatePart(id: string, body: unknown, caller: SiteCaller) {
        // The permission first, before anything about the part is looked up
        this.require(caller, SitePermissions.Edit);
        const first = await this.requirePart(id);
        // A header or footer is the site's design (the kind of a part never changes, so this needs no second look inside the lock)
        if (isChromeKind(first.part.kind)) this.require(caller, SitePermissions.Design);
        return this.lockSite(first.site.id, async () => {
            if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
            const { part, site } = await this.requirePart(id);
            const expected = v.integer(body, 'revision', 1, 2_000_000_000);
            if (expected === undefined) throw new SiteError('revision is required', 400, 'revision', 'revision_required');
            if (body.kind !== undefined && body.kind !== part.kind) throw new SiteError('the kind of a part cannot be changed', 400, 'kind', 'immutable');
            const next: PartRecord = { ...part };
            const name = this.readPartName(body, false);
            if (name) {
                this.checkPartName(await this.store.listParts(site.id), part.kind, name, part.id);
                next.name = name;
            }
            if (body.document !== undefined) next.document = await this.checkPartDocument(site.id, part.kind, body.document);
            next.revision = part.revision + 1;
            next.updatedAt = this.iso();
            next.updatedBy = actorName(caller);
            await this.writePart(next, { create: false, expectedRevision: expected });
            await this.audit('site.part.update', caller, `part:${id}`, `Part "${next.name}" saved (revision ${next.revision})`, { siteId: site.id, partId: id, kind: part.kind, revision: next.revision });
            return this.partJson(next);
        });
    }

    async duplicatePart(id: string, caller: SiteCaller) {
        this.require(caller, SitePermissions.Edit);
        const first = await this.requirePart(id);
        if (isChromeKind(first.part.kind)) this.require(caller, SitePermissions.Design);
        return this.lockSite(first.site.id, async () => {
            const { part, site } = await this.requirePart(id);
            const all = await this.store.listParts(site.id);
            if (all.length >= LIMITS.maxParts) throw new SiteError(`a site has at most ${LIMITS.maxParts} parts`, 409, undefined, 'too_many_parts');
            // `<name> (copy)`, then `<name> (copy 2)`, ...: the name is cut by code points, the suffix never
            const taken = new Set(all.filter((p) => p.kind === part.kind).map((p) => nameKey(p.name)));
            let name = withSuffix(part.name, ' (copy)', 100);
            for (let n = 2; taken.has(nameKey(name)); n++) name = withSuffix(part.name, ` (copy ${n})`, 100);
            const now = this.iso();
            const copy: PartRecord = { ...structuredClone(part), id: newId(), name, revision: 1, createdAt: now, updatedAt: now, createdBy: actorName(caller), updatedBy: actorName(caller) };
            await this.writePart(copy, { create: true });
            await this.audit('site.part.create', caller, `part:${copy.id}`, `Part "${name}" created by duplicating "${part.name}"`, { siteId: site.id, partId: copy.id, from: id, kind: part.kind });
            return this.partJson(copy);
        });
    }

    async deletePart(id: string, caller: SiteCaller): Promise<void> {
        this.require(caller, SitePermissions.Edit);
        const first = await this.requirePart(id);
        if (isChromeKind(first.part.kind)) this.require(caller, SitePermissions.Design);
        await this.lockSite(first.site.id, async () => {
            const { part, site } = await this.requirePart(id);
            const usage = await this.partUsageOf(site, id);
            if (usage.pages.length || usage.parts.length || usage.siteFields.length) throw new SiteError('the part is in use', 409, undefined, 'in_use', { usage });
            await this.store.deletePart(id);
            await this.audit('site.part.delete', caller, `part:${id}`, `Part "${part.name}" deleted`, { siteId: site.id, partId: id, kind: part.kind });
        });
    }

    // ---------------------------------------------------------------- forms

    private readFormFields(value: unknown): FormFieldRecord[] {
        if (!Array.isArray(value) || value.length < 1 || value.length > LIMITS.maxFormFields) throw new SiteError(`a form has 1 to ${LIMITS.maxFormFields} fields`, 400, 'fields');
        const names = new Set<string>();
        return value.map((raw, i) => {
            const at = `fields[${i}]`;
            if (!v.isObject(raw)) throw new SiteError(`${at} must be an object`, 400, at);
            const name = typeof raw.name === 'string' ? raw.name : '';
            if (!FIELD_NAME.test(name) || RESERVED_FIELD_NAMES.includes(name)) throw new SiteError(`${at}.name must be lowercase letters, digits and _ starting with a letter (at most 40), and not website, _page, _block or _consent`, 400, `${at}.name`);
            if (names.has(name)) throw new SiteError(`${at}.name "${name}" appears twice`, 400, `${at}.name`);
            names.add(name);
            const type = (FIELD_TYPES as readonly unknown[]).includes(raw.type) ? (raw.type as (typeof FIELD_TYPES)[number]) : undefined;
            if (!type) throw new SiteError(`${at}.type must be one of: ${FIELD_TYPES.join(', ')}`, 400, `${at}.type`);
            const setByFlow = v.boolean(raw, 'setByFlow') ?? false;
            // a field only a flow writes is never required of a visitor
            const field: FormFieldRecord = { name, label: v.text(raw, 'label', 100, { required: true })!, type, required: setByFlow ? false : (v.boolean(raw, 'required') ?? false), ...(setByFlow ? { setByFlow: true } : {}) };
            const maxLength = v.integer(raw, 'maxLength', 1, 5000);
            if (maxLength !== undefined) field.maxLength = maxLength;
            const placeholder = v.text(raw, 'placeholder', 200);
            if (placeholder) field.placeholder = placeholder;
            if (type === 'select') {
                const options = raw.options;
                if (!Array.isArray(options) || options.length < 1 || options.length > LIMITS.maxSelectOptions || options.some((o) => typeof o !== 'string' || !o.trim() || o.length > 200)) {
                    throw new SiteError(`${at}.options must be 1 to ${LIMITS.maxSelectOptions} texts`, 400, `${at}.options`);
                }
                field.options = [...new Set((options as string[]).map((o) => o.trim()))];
            }
            return field;
        });
    }

    private async formJson(f: FormRecord, counts?: Record<string, { total: number; new: number }>) {
        const c = (counts ?? (await this.store.submissionCounts([f.id])))[f.id] ?? { total: 0, new: 0 };
        return {
            id: f.id, siteId: f.siteId, name: f.name, fields: f.fields, submitLabel: f.submitLabel, successMessage: f.successMessage, errorMessage: f.errorMessage, consentLabel: f.consentLabel,
            notify: f.notify, moderation: f.moderation, retentionDays: f.retentionDays, publicFields: f.publicFields, updatedAt: f.updatedAt, submissionCount: c.total, newCount: c.new,
        };
    }

    async listForms(siteId: string, query: Json) {
        await this.requireSite(siteId);
        const { items, total } = this.paged(await this.store.listForms(siteId), query);
        const counts = await this.store.submissionCounts(items.map((f) => f.id));
        return { items: await Promise.all(items.map((f) => this.formJson(f, counts))), total };
    }

    private async requireForm(id: string): Promise<FormRecord> {
        const f = ID_PATTERN.test(id) ? await this.store.getForm(id) : undefined;
        if (!f) throw new SiteError('form not found', 404);
        return f;
    }

    async getForm(id: string) {
        return this.formJson(await this.requireForm(id));
    }

    private readFormFlat(body: Json, current?: FormRecord) {
        const text = (field: string, max: number, fallback: string) => v.text(body, field, max, { required: current ? body[field] !== undefined : false }) || fallback;
        const consent = body.consentLabel === undefined ? (current?.consentLabel ?? null) : v.text(body, 'consentLabel', 300) || null;
        return {
            name: v.text(body, 'name', 100, { required: !current || body.name !== undefined }) || current!.name,
            submitLabel: text('submitLabel', 60, current?.submitLabel ?? 'Send'),
            successMessage: text('successMessage', 500, current?.successMessage ?? 'Thank you, your message was sent.'),
            errorMessage: text('errorMessage', 500, current?.errorMessage ?? 'Something went wrong. Please try again.'),
            consentLabel: consent,
            notify: v.boolean(body, 'notify') ?? current?.notify ?? false,
            moderation: v.boolean(body, 'moderation') ?? current?.moderation ?? true,
            retentionDays: v.integer(body, 'retentionDays', 0, 3650) ?? current?.retentionDays ?? 0,
        };
    }

    /** `publicFields`: names of fields of the form (at most 30, no repeats); absent: kept, and names of fields that no longer exist are dropped. */
    private readPublicFields(body: Json, fields: FormField[], current?: string[]): string[] {
        const names = new Set(fields.map((f) => f.name));
        if (body.publicFields === undefined) return (current ?? []).filter((n) => names.has(n) && !RESERVED_FORM_COLUMNS.includes(n));
        const value = body.publicFields;
        if (!Array.isArray(value) || value.length > LIMITS.maxPublicFields || value.some((n) => typeof n !== 'string' || !names.has(n) || RESERVED_FORM_COLUMNS.includes(n))) {
            throw new SiteError(`publicFields must be a list of at most ${LIMITS.maxPublicFields} field names of the form, other than id and createdAt`, 400, 'publicFields');
        }
        return [...new Set(value as string[])];
    }

    async createForm(siteId: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Edit);
        await this.requireSite(siteId);
        const formFields = this.readFormFields(body.fields);
        const form: FormRecord = { id: newId(), siteId, ...this.readFormFlat(body), fields: formFields, publicFields: this.readPublicFields(body, formFields), updatedAt: this.iso() };
        await this.store.saveForm(form, { create: true });
        this.onUndo(() => this.store.deleteForm(form.id));
        if (form.publicFields.length) await this.dataChanged(FORMS_SOURCE);
        await this.audit('site.form.create', caller, `form:${form.id}`, `Form "${form.name}" created`, { siteId });
        return this.formJson(form);
    }

    async updateForm(id: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Edit);
        const current = await this.requireForm(id);
        const formFields = body.fields === undefined ? current.fields : this.readFormFields(body.fields);
        const form: FormRecord = { ...current, ...this.readFormFlat(body, current), fields: formFields, publicFields: this.readPublicFields(body, formFields, current.publicFields), updatedAt: this.iso() };
        await this.store.saveForm(form, { create: false });
        if (form.publicFields.length || current.publicFields.length) await this.dataChanged(FORMS_SOURCE);
        await this.audit('site.form.update', caller, `form:${id}`, `Form "${form.name}" changed`, { siteId: form.siteId });
        return this.formJson(form);
    }

    async deleteForm(id: string, caller: SiteCaller): Promise<void> {
        this.require(caller, SitePermissions.Edit);
        const first = await this.requireForm(id);
        await this.lockSite(first.siteId, async () => {
            const form = await this.requireForm(id);
            const usage = await this.usageOf(form.siteId, (refs) => refs.forms.has(id));
            if (usage.pages.length || usage.parts.length) throw new SiteError('the form is used by a page or a part', 409, undefined, 'in_use', { usage });
            await this.store.deleteForm(id);
            if (form.publicFields.length) await this.dataChanged(FORMS_SOURCE);
            await this.audit('site.form.delete', caller, `form:${id}`, `Form "${form.name}" deleted`, { siteId: form.siteId });
        });
    }

    // ---------------------------------------------------------------- dynamic data

    /** `GET /sites/{id}/data/collections`: what the server offers this site, with whether the site may use it (`allowed`). */
    async listCollections(siteId: string, query: Json, caller: SiteCaller) {
        this.require(caller, SitePermissions.Read);
        const site = await this.requireSite(siteId);
        const { skip, size } = v.pageParams(query);
        const offered = await this.data.offered(site.id);
        const allowed = await this.data.allowed(site);
        const items = offered
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((c) => ({ id: c.id, source: c.source, collection: c.collection, label: c.label, keyField: c.keyField, fields: c.fields, allowed: allowed.has(c.id) }));
        return { items: items.slice(skip, skip + size), total: items.length };
    }

    /** `POST /sites/{id}/data/rows` `{ collection, limit }`: sample rows of a collection the site may use (the Console's preview). */
    async sampleRows(siteId: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Read);
        const site = await this.requireSite(siteId);
        const id = v.text(body, 'collection', 100, { required: true })!;
        const limit = v.integer(body, 'limit', 1, LIMITS.maxPreviewRows) ?? 20;
        let result;
        try {
            result = await this.data.rows(site, id, limit, undefined, caller.explorer);
        } catch (err) {
            if (!(err instanceof SourceUnavailableError)) throw err;
            const allowed = await this.data.allowed(site);
            if (!allowed.has(id)) throw new SiteError(`the site may not use the collection ${id}`, 400, 'collection', 'collection_not_allowed');
            throw new SiteError(`the collection ${id} is not available now`, 503, 'collection', 'source_unavailable');
        }
        return { collection: id, keyField: result.collection.keyField, fields: result.collection.fields, rows: result.rows };
    }

    private requireExplorer(): IQdDataExplorerService {
        const explorer = this.options.explorer?.();
        if (!explorer) throw new SiteError('the data explorer is not loaded: data sets need it', 409, undefined, 'no_data_explorer');
        return explorer;
    }

    private datasetJson(d: DatasetRecord) {
        return { id: d.id, name: d.name, source: d.source, query: d.query, keyField: d.keyField, fields: d.fields, collection: `${DATASETS_SOURCE}/${d.id}`, createdAt: d.createdAt, updatedAt: d.updatedAt };
    }

    private async requireDataset(id: string): Promise<DatasetRecord> {
        const d = DATASET_ID.test(id) ? await this.store.getDataset(id) : undefined;
        if (!d) throw new SiteError('data set not found', 404);
        return d;
    }

    async listDatasets(query: Json, caller: SiteCaller) {
        this.require(caller, SitePermissions.Admin);
        this.requireExplorer();
        const { skip, size } = v.pageParams(query);
        const { items, total } = await this.store.listDatasets(skip, size);
        return { items: items.map((d) => this.datasetJson(d)), total };
    }

    async getDataset(id: string, caller: SiteCaller) {
        this.require(caller, SitePermissions.Admin);
        this.requireExplorer();
        return this.datasetJson(await this.requireDataset(id));
    }

    /** The source exists (400 `unknown_source`) and this caller may query it, as the data explorer says (403 `source_forbidden`, the code of the reports plugin). */
    private requireSourceRight(explorer: IQdDataExplorerService, source: string, caller: SiteCaller): void {
        if (!explorer.sources().some((s) => s.name === source)) throw new SiteError(`the data explorer has no source ${source}`, 400, 'source', 'unknown_source');
        if (!explorer.canQuery(caller.explorer ?? {}, source)) throw new SiteError(`you may not use the source "${source}"`, 403, 'source', 'source_forbidden');
    }

    private readDataset(body: Json, id: string, caller: SiteCaller, current?: DatasetRecord): DatasetRecord {
        const explorer = this.requireExplorer();
        const source = v.text(body, 'source', 100, { required: !current || body.source !== undefined }) || current!.source;
        this.requireSourceRight(explorer, source, caller);
        const fieldsRaw = body.fields === undefined ? current?.fields : body.fields;
        if (!Array.isArray(fieldsRaw) || fieldsRaw.length < 1 || fieldsRaw.length > LIMITS.maxDatasetFields) throw new SiteError(`fields must be a list of 1 to ${LIMITS.maxDatasetFields} fields`, 400, 'fields');
        const names = new Set<string>();
        const fields = fieldsRaw.map((f, i) => {
            const at = `fields[${i}]`;
            if (!v.isObject(f)) throw new SiteError(`${at} must be an object`, 400, at);
            const name = typeof f.name === 'string' ? f.name : '';
            if (!SITE_FIELD_NAME_PATTERN.test(name) || names.has(name)) throw new SiteError(`${at}.name must be a column name of letters, digits and _ starting with a letter (at most 64), not repeated`, 400, `${at}.name`);
            names.add(name);
            const type = (DATASET_FIELD_TYPES as readonly unknown[]).includes(f.type) ? (f.type as DatasetRecord['fields'][number]['type']) : undefined;
            if (!type) throw new SiteError(`${at}.type must be one of: ${DATASET_FIELD_TYPES.join(', ')}`, 400, `${at}.type`);
            const label = f.label === undefined || f.label === null || f.label === '' ? name : String(f.label).slice(0, 100);
            return { name, label, type };
        });
        let keyField = current?.keyField ?? null;
        if (body.keyField !== undefined) {
            if (body.keyField !== null && typeof body.keyField !== 'string') throw new SiteError('keyField must be a field name or null', 400, 'keyField');
            keyField = (body.keyField as string | null) || null;
        }
        if (keyField !== null && !names.has(keyField)) throw new SiteError('keyField must be one of the fields', 400, 'keyField');
        const now = this.iso();
        return {
            id,
            name: v.text(body, 'name', 100, { required: !current || body.name !== undefined }) || current!.name,
            source,
            query: singleStatement(v.text(body, 'query', 20000, { required: !current || body.query !== undefined, keepWhitespace: true })?.trim() || current!.query),
            keyField,
            fields,
            createdAt: current?.createdAt ?? now,
            updatedAt: now,
        };
    }

    async createDataset(body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Admin);
        this.requireExplorer();
        const id = v.text(body, 'id', 64, { required: true })!;
        if (!DATASET_ID.test(id)) throw new SiteError('id must be 1 to 32 characters from a-z, 0-9 and hyphens, starting with a letter or digit', 400, 'id');
        const dataset = this.readDataset(body, id, caller);
        try {
            await this.store.saveDataset(dataset, { create: true });
        } catch (err) {
            if (err instanceof StoreConflictError) throw new SiteError('a data set with this id exists already', 409, 'id', 'conflict');
            throw err;
        }
        await this.dataChanged(DATASETS_SOURCE, id);
        await this.audit('site.dataset.create', caller, `dataset:${id}`, `Data set "${dataset.name}" created`, {});
        return this.datasetJson(dataset);
    }

    async updateDataset(id: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Admin);
        this.requireExplorer();
        const current = await this.requireDataset(id);
        const dataset = this.readDataset(body, id, caller, current);
        await this.store.saveDataset(dataset, { create: false });
        await this.dataChanged(DATASETS_SOURCE, id);
        await this.audit('site.dataset.update', caller, `dataset:${id}`, `Data set "${dataset.name}" changed`, {});
        return this.datasetJson(dataset);
    }

    async deleteDataset(id: string, caller: SiteCaller): Promise<void> {
        this.require(caller, SitePermissions.Admin);
        this.requireExplorer();
        const current = await this.requireDataset(id);
        await this.store.deleteDataset(id);
        await this.dataChanged(DATASETS_SOURCE, id);
        await this.audit('site.dataset.delete', caller, `dataset:${id}`, `Data set "${current.name}" deleted`, {});
    }

    /** `POST /datasets/test` `{ source, query }`: the columns and the first 20 rows, to pick the fields of a data set. */
    async testDataset(body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Admin);
        const explorer = this.requireExplorer();
        const source = v.text(body, 'source', 100, { required: true })!;
        const query = v.text(body, 'query', 20000, { required: true, keepWhitespace: true })!.trim();
        if (!query) throw new SiteError('query is required', 400, 'query');
        this.requireSourceRight(explorer, source, caller);
        try {
            return await this.data.testQuery(source, singleStatement(query), 20, caller.explorer);
        } catch (err) {
            if (err instanceof SourceUnavailableError) throw new SiteError(err.message, 400, 'query', 'query_failed');
            throw err;
        }
    }

    // ---------------------------------------------------------------- usage

    /** The pages whose current or published revision matches, and (`siteFields`) where the site itself points. */
    private async usageOf(siteId: string, matches: (refs: ReturnType<typeof collectRefs>, ogImageMediaId: string | null) => boolean, site?: { fields: Array<[string, string | null]> }) {
        const used: Array<{ id: string; title: string; path: string }> = [];
        const usedParts: Array<{ id: string; name: string; kind: PartKind }> = [];
        for (const d of await this.documentsOf(siteId)) {
            const hit = d.documents.some((doc, i) => matches(collectRefs(doc), d.og[i] ?? null));
            if (!hit) continue;
            if (d.page) used.push(d.page);
            else if (d.part) usedParts.push({ id: d.part.id, name: d.part.name, kind: d.part.kind });
        }
        return { pages: used, parts: usedParts, siteFields: (site?.fields ?? []).filter(([, id]) => id !== null).map(([name]) => name) };
    }

    async mediaUsage(id: string) {
        const media = await this.requireMedia(id);
        const site = await this.requireSite(media.siteId);
        return this.usageOf(media.siteId, (refs, og) => refs.media.has(id) || og === id, { fields: [['logoMediaId', site.logoMediaId === id ? id : null], ['faviconMediaId', site.faviconMediaId === id ? id : null], ['theme', ((site.theme as { fonts?: { custom?: Array<{ media?: string }> } }).fonts?.custom ?? []).some((f) => f.media === id) ? id : null]] });
    }

    // ---------------------------------------------------------------- submissions

    private submissionJson(s: SubmissionRecord) {
        return { id: s.id, formId: s.formId, createdAt: s.createdAt, data: s.data, pagePath: s.pagePath, status: s.status };
    }

    async listSubmissions(formId: string, query: Json, caller: SiteCaller) {
        this.require(caller, SitePermissions.Forms);
        await this.requireForm(formId);
        const status = v.queryString(query, 'status');
        if (status !== undefined && !(SUBMISSION_STATUSES as readonly string[]).includes(status)) throw new SiteError(`status must be one of: ${SUBMISSION_STATUSES.join(', ')}`, 400, 'status');
        const { skip, size } = v.pageParams(query);
        const { items, total } = await this.store.listSubmissions(formId, status as SubmissionStatus | undefined, skip, size);
        return { items: items.map((s) => this.submissionJson(s)), total };
    }

    private async requireSubmission(id: string): Promise<SubmissionRecord> {
        const s = ID_PATTERN.test(id) ? await this.store.getSubmission(id) : undefined;
        if (!s) throw new SiteError('submission not found', 404);
        return s;
    }

    async updateSubmission(id: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Forms);
        const s = await this.requireSubmission(id);
        const status = v.oneOf(body, 'status', SUBMISSION_STATUSES);
        if (!status) throw new SiteError('status is required', 400, 'status');
        if (status === s.status) return this.submissionJson(s);
        const form = await this.store.getForm(s.formId);
        await this.store.setSubmissionStatus(id, status);
        // what a public list shows may have changed: approved (moderation on) or anything but spam and rejected (off)
        const shown = (st: SubmissionStatus) => (form && form.moderation === false ? PUBLIC_UNMODERATED.includes(st) : st === 'approved');
        if (shown(status) !== shown(s.status)) await this.dataChanged(FORMS_SOURCE);
        if ((status === 'approved') !== (s.status === 'approved')) await this.audit(`site.submission.${status === 'approved' ? 'approve' : 'unapprove'}`, caller, `submission:${id}`, status === 'approved' ? 'Submission approved' : 'Submission no longer approved', { siteId: s.siteId, formId: s.formId });
        await this.audit('site.submission.status', caller, `submission:${id}`, `Submission ${s.status} -> ${status}`, { siteId: s.siteId, formId: s.formId, from: s.status, to: status });
        const site = await this.store.getSite(s.siteId);
        if (site) await this.emit('site:submission-status-changed', site, { formId: s.formId, formName: form?.name ?? '', submissionId: id, status, previousStatus: s.status });
        return this.submissionJson({ ...s, status });
    }

    /** `POST /sites/{id}/forms/{formId}/submissions/status { ids (at most 200), status }`: sets the status of many submissions of one form; the ones that could not be changed are listed with a code. */
    async setSubmissionsStatus(siteId: string, formId: string, body: unknown, caller: SiteCaller): Promise<{ changed: number; failed: Array<{ id: string; code: string }> }> {
        this.require(caller, SitePermissions.Forms);
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        const form = await this.requireForm(formId);
        if (form.siteId !== siteId) throw new SiteError('form not found', 404);
        const status = v.oneOf(body, 'status', SUBMISSION_STATUSES);
        if (!status) throw new SiteError('status is required', 400, 'status');
        if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 200 || body.ids.some((i) => typeof i !== 'string')) throw new SiteError('ids must be a list of 1 to 200 submission ids', 400, 'ids');
        let changed = 0;
        const failed: Array<{ id: string; code: string }> = [];
        for (const id of [...new Set(body.ids as string[])]) {
            try {
                const s = await this.store.getSubmission(id);
                if (!s || s.formId !== formId) {
                    failed.push({ id, code: 'not_found' });
                    continue;
                }
                if (s.status !== status) {
                    await this.updateSubmission(id, { status }, caller);
                    changed++;
                }
            } catch (err) {
                failed.push({ id, code: err instanceof SiteError ? err.code : 'failed' });
            }
        }
        return { changed, failed };
    }

    /** One submission (`site:forms`), with the site it belongs to; 404 for an id that is not one. The flow steps read it. */
    async getSubmission(id: string, caller: SiteCaller) {
        this.require(caller, SitePermissions.Forms);
        return this.submissionJson(await this.requireSubmission(id));
    }

    /** The site a submission belongs to (for a step that keeps a flow scoped to its site). */
    async submissionSiteId(id: string): Promise<string> {
        return (await this.requireSubmission(id)).siteId;
    }

    /**
     * `PUT /submissions/{id}/values` `{ values: { <field>: text|number|boolean } }`: sets fields the form declares "set by a flow" (`setByFlow`); any other field is 400 `not_flow_field`.
     * Values are checked like a visitor's (type, length), numbers and booleans written as text. Needs `site:forms`.
     */
    async updateSubmissionValues(id: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Forms);
        const s = await this.requireSubmission(id);
        const form = await this.requireForm(s.formId);
        if (!v.isObject(body.values)) throw new SiteError('values must be an object of field names and values', 400, 'values');
        const data = { ...s.data };
        for (const [name, raw] of Object.entries(body.values)) {
            const field = form.fields.find((f) => f.name === name);
            if (!field?.setByFlow) throw new SiteError(`"${name}" is not a field the form lets a flow set`, 400, 'values', 'not_flow_field');
            const text = typeof raw === 'string' ? raw : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : undefined;
            if (text === undefined) throw new SiteError(`the value of "${name}" must be text, a number or a boolean`, 400, 'values');
            const value = this.readSubmitted({ ...field, required: false }, text);
            if (value === undefined) delete data[name];
            else data[name] = value;
        }
        await this.store.setSubmissionData(id, data);
        if (form.publicFields.some((n) => n in (body.values as object)) && (form.moderation === false ? PUBLIC_UNMODERATED.includes(s.status) : s.status === 'approved')) await this.dataChanged(FORMS_SOURCE);
        await this.audit('site.submission.update', caller, `submission:${id}`, 'Submission values set by a flow', { siteId: s.siteId, formId: s.formId, fields: Object.keys(body.values) });
        return this.submissionJson({ ...s, data });
    }

    async deleteSubmission(id: string, caller: SiteCaller): Promise<void> {
        this.require(caller, SitePermissions.Forms);
        const s = await this.requireSubmission(id);
        const form = await this.store.getForm(s.formId);
        await this.store.deleteSubmission(id);
        // the public data cache changes only when the submission was shown publicly (an unmoderated form shows new, read, approved and done ones; a moderated one approved ones only)
        if (form && form.moderation === false ? PUBLIC_UNMODERATED.includes(s.status) : s.status === 'approved') await this.dataChanged(FORMS_SOURCE);
        await this.audit('site.submission.delete', caller, `submission:${id}`, 'Submission deleted', { siteId: s.siteId, formId: s.formId });
    }

    /**
     * The submissions of a form as CSV, in pieces: the header line, then one piece per page of {@link EXPORT_PAGE} rows read after the last one seen (id, createdAt, status, pagePath, one column per
     * field, `_consent`). Cells that start like a formula are prefixed with a quote. Nothing holds more than one page.
     */
    async *exportSubmissionsChunks(formId: string, caller: SiteCaller): AsyncGenerator<string> {
        this.require(caller, SitePermissions.Forms);
        const form = await this.requireForm(formId);
        const names = [...form.fields.map((f) => f.name), ...(form.consentLabel ? ['_consent'] : [])];
        const cell = (value: unknown): string => {
            let text = value === undefined || value === null ? '' : String(value);
            if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
            return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
        };
        yield `${['id', 'createdAt', 'status', 'pagePath', ...names].map(cell).join(',')}\r\n`;
        let after: { createdAt: string; id: string } | undefined;
        for (;;) {
            const rows = await this.store.submissionsAfter(formId, after, EXPORT_PAGE);
            if (!rows.length) return;
            yield rows.map((s) => `${[s.id, s.createdAt, s.status, s.pagePath, ...names.map((n) => s.data[n])].map(cell).join(',')}\r\n`).join('');
            if (rows.length < EXPORT_PAGE) return;
            after = { createdAt: rows[rows.length - 1].createdAt, id: rows[rows.length - 1].id };
        }
    }

    /** The whole CSV as one text (the terminal command prints it). */
    async exportSubmissions(formId: string, caller: SiteCaller): Promise<string> {
        let text = '';
        for await (const piece of this.exportSubmissionsChunks(formId, caller)) text += piece;
        return text;
    }

    // ---------------------------------------------------------------- media

    private fileApi(): SiteFiles {
        const files = this.options.files();
        if (!files) throw new SiteError('the filesystem plugin is not loaded: the media of a site are files of Files', 503, undefined, 'files_unavailable');
        return files;
    }

    /** A failure of the file service as a site error (a missing file is 404 `not_found`, a path outside the roots 403 `forbidden`); anything else is rethrown. */
    private fileError(err: unknown, field = 'path'): Error {
        const name = err instanceof Error ? err.name : '';
        if (name === 'FileNotFoundError') return new SiteError('the file does not exist', 404, field, 'not_found');
        if (name === 'PermissionDeniedError') return new SiteError('the path is outside the folders Files serves', 403, field, 'forbidden');
        if (name === 'NotADirectoryError' || name === 'IsADirectoryError') return new SiteError('the path is not a file', 400, field, 'not_a_file');
        return err instanceof Error ? err : new Error(String(err));
    }

    /** The JSON of a link: `status` is `ok`, `changed` (the file was overwritten; the link has just been refreshed) or `missing`. */
    private mediaJson(m: MediaRecord, status: MediaStatus) {
        return {
            id: m.id, siteId: m.siteId, path: m.path, name: m.fileName, mime: m.contentType, size: m.size, width: m.width, height: m.height, alt: m.alt, decorative: m.decorative, etag: m.etag, status,
            url: this.mediaUrl(m), createdAt: m.createdAt, createdBy: m.createdBy,
        };
    }

    /** An SVG with a script, an event handler, an external address or a `foreignObject` (the engine's `svgProblem`) is 400 `unsafe_svg` with the engine's message. */
    private checkSvg(bytes: Buffer, field: string): void {
        const problem = svgProblem(bytes.toString('utf8'));
        if (problem) throw new SiteError(problem, 400, field, 'unsafe_svg');
    }

    /** The file at `path` as a site accepts it (type by its first bytes, size limits); throws a site error otherwise. */
    private async checkFile(path: string, strictSvg = true): Promise<{ type: MediaType; size: number; etag: string; name: string }> {
        const files = this.fileApi();
        try {
            const stat = await files.stat(path);
            if (stat.type !== 'file') throw new SiteError('the path is a folder', 400, 'path', 'not_a_file');
            if (stat.size > this.maxUploadBytes) throw new SiteError(`the file is larger than ${this.options.maxUploadMb ?? 10} MB`, 413, 'path', 'too_large');
            const head = await files.readBytes(path, 512);
            // An SVG is decided by its root element, which a long comment or doctype can push past the first bytes: a file that starts like text is read whole (it is at most the upload limit)
            const textual = /^(\xef\xbb\xbf)?\s*</.test(head.toString('latin1'));
            const bytes = textual && stat.size > head.length ? await files.readBytes(path, stat.size) : head;
            const type = sniffMediaType(bytes);
            if (!type) throw new SiteError(`the file is not one of: ${MEDIA_TYPES.join(', ')}`, 415, 'path', 'unsupported_type');
            if (strictSvg && type.contentType === 'image/svg+xml') this.checkSvg(bytes, 'path');
            if (type.contentType === 'font/woff2' && stat.size > MAX_FONT_BYTES) throw new SiteError('a font is at most 2 MB', 413, 'path', 'too_large');
            return { type, size: stat.size, etag: stat.etag ?? '', name: stat.name || baseName(path) };
        } catch (err) {
            throw this.fileError(err);
        }
    }

    /**
     * The state of a link against the file now: `missing` (gone, a folder, outside the roots, no longer accepted, or the storage failing: nothing is changed), `ok`
     * (same etag) or `changed` (the etag differs: the link is refreshed with the new etag, size and type; the dimensions stay only when size and type are the same).
     */
    private async refreshLink(m: MediaRecord): Promise<{ media: MediaRecord; status: MediaStatus }> {
        const files = this.options.files();
        if (!files) return { media: m, status: 'missing' };
        // A link of before the media lived in Files (migration step 6) has no file: Files is not asked about its placeholder path
        if (m.path.startsWith(UNLINKED_MEDIA_FOLDER)) return { media: m, status: 'missing' };
        try {
            const stat = await files.stat(m.path);
            if (stat.type !== 'file') return { media: m, status: 'missing' };
            if ((stat.etag ?? '') === m.etag) return { media: m, status: 'ok' };
            // A file whose content changed is not refused when it is an SVG that no longer passes the check: it reads `changed`, and is served only sandboxed
            const checked = await this.checkFile(m.path, false);
            const same = checked.size === m.size && checked.type.contentType === m.contentType;
            const patch: MediaPatch = { etag: checked.etag, size: checked.size, contentType: checked.type.contentType, width: same ? m.width : null, height: same ? m.height : null };
            await this.store.patchMedia(m.id, patch);
            return { media: { ...m, ...patch }, status: 'changed' };
        } catch (err) {
            if (!(err instanceof SiteError) && !['FileNotFoundError', 'PermissionDeniedError', 'NotADirectoryError', 'IsADirectoryError'].includes(err instanceof Error ? err.name : '')) {
                this.options.logger?.warn(`site: reading the media file ${m.path} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
            return { media: m, status: 'missing' };
        }
    }

    private async refreshLinks(media: MediaRecord[]): Promise<Array<{ media: MediaRecord; status: MediaStatus }>> {
        const out: Array<{ media: MediaRecord; status: MediaStatus }> = [];
        for (let i = 0; i < media.length; i += 8) out.push(...(await Promise.all(media.slice(i, i + 8).map((m) => this.refreshLink(m)))));
        return out;
    }

    /** The links of a site whose file is there (`ok` or `changed`, refreshed), by id: what a document, the theme or the site fields may point at. A missing file is an unknown id. */
    private async usableMedia(siteId: string): Promise<Map<string, MediaRecord>> {
        const checked = await this.refreshLinks(await this.store.allMedia(siteId));
        return new Map(checked.filter((c) => c.status !== 'missing').map((c) => [c.media.id, c.media]));
    }

    async listMedia(siteId: string, query: Json) {
        await this.requireSite(siteId);
        const { skip, size } = v.pageParams(query);
        const { items, total } = await this.store.listMedia(siteId, v.queryString(query, 'q'), skip, size);
        const checked = await this.refreshLinks(items);
        return { items: checked.map((c) => this.mediaJson(c.media, c.status)), total };
    }

    private async requireMedia(id: string): Promise<MediaRecord> {
        const m = ID_PATTERN.test(id) ? await this.store.getMedia(id) : undefined;
        if (!m) throw new SiteError('media not found', 404);
        return m;
    }

    async getMedia(id: string) {
        const checked = await this.refreshLink(await this.requireMedia(id));
        return this.mediaJson(checked.media, checked.status);
    }

    private readAlt(fields: Json): string {
        const alt = (typeof fields.alt === 'string' ? fields.alt.replace(/\u0000/g, '').trim() : '') || '';
        if (v.codePoints(alt) > 500) throw new SiteError('alt is longer than 500 characters', 400, 'alt');
        return alt;
    }

    /** `decorative: true` marks a picture the page needs no description for: its alt text must be empty (`decorative_with_alt` otherwise). Absent: `undefined` (an update leaves it as it is). */
    private readDecorative(fields: Json, alt: string): boolean | undefined {
        if (fields.decorative === undefined) return undefined;
        // a multipart upload sends the text "true" or "false"
        const value = fields.decorative === 'true' ? true : fields.decorative === 'false' ? false : fields.decorative;
        if (typeof value !== 'boolean') throw new SiteError('decorative must be true or false', 400, 'decorative');
        if (value && alt) throw new SiteError('a decorative picture has no alt text: send an empty alt or leave it out', 400, 'alt', 'decorative_with_alt');
        return value;
    }

    private readDimension(fields: Json, name: string, type: MediaType): number | null {
        const raw = fields[name];
        if (raw === undefined || raw === null || raw === '' || !type.image) return null;
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(n) || n < 1 || n > 20000) throw new SiteError(`${name} must be a whole number from 1 to 20000`, 400, name);
        return n;
    }

    /** `mediaFolder` of a site request: '' (the default folder) or an absolute path of Files without `..`. */
    private readMediaFolder(body: Json): string | undefined {
        const value = v.text(body, 'mediaFolder', LIMITS.maxMediaPathLength);
        if (value === undefined) return undefined;
        if (!value) return '';
        if (!value.startsWith('/') && !value.startsWith('\\')) throw new SiteError('mediaFolder must be an absolute path in Files, like /data/site-media', 400, 'mediaFolder');
        if (value.split(/[\\/]/).includes('..')) throw new SiteError('mediaFolder must not contain ..', 400, 'mediaFolder');
        return normalizeFilePath(value);
    }

    /** The folder uploads of the site go to: its `mediaFolder`, else `<first writable root>/site-media/<slug of the name>`. */
    private async mediaFolderOf(site: SiteRecord): Promise<string> {
        if (site.mediaFolder) return site.mediaFolder;
        const root = (await this.fileApi().roots()).find((r) => r.writable);
        if (!root) throw new SiteError('Files has no writable folder: set the mediaFolder of the site or make a folder of Files writable', 409, 'mediaFolder', 'no_writable_root');
        return normalizeFilePath(`${root.path}/site-media/${slugify(site.name) || site.id}`);
    }

    /**
     * Links a file of Files to a site: `{ path, alt?, width?, height? }`. The caller needs `site:edit` and `files:read` (403 before anything else); the path must be a file the site
     * accepts (type by its first bytes, size limits). Idempotent per `(site, path)`: the same file gives the same link (`created: false`, and `alt` is updated when given).
     */
    async linkMedia(siteId: string, body: unknown, caller: SiteCaller): Promise<{ item: ReturnType<SiteService['mediaJson']>; created: boolean }> {
        this.require(caller, SitePermissions.Edit);
        this.require(caller, FILES_READ_PERMISSION);
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        await this.requireSite(siteId);
        const raw = v.text(body, 'path', LIMITS.maxMediaPathLength, { required: true })!;
        if (!raw.startsWith('/') && !raw.startsWith('\\')) throw new SiteError('path must be an absolute path in Files, like /data/site-media/logo.png', 400, 'path');
        if (raw.split(/[\\/]/).includes('..')) throw new SiteError('path must not contain ..', 400, 'path');
        const path = normalizeFilePath(raw);
        if (path === '/') throw new SiteError('path must name a file', 400, 'path');
        if (path.length > LIMITS.maxMediaPathLength) throw new SiteError(`path is longer than ${LIMITS.maxMediaPathLength} characters`, 400, 'path');
        const altGiven = body.alt !== undefined;
        const alt = this.readAlt(body);
        const decorative = this.readDecorative(body, alt);
        return this.lockSite(siteId, async () => {
            const checked = await this.checkFile(path);
            const existing = await this.store.getMediaByPath(siteId, path);
            if (existing) {
                const refreshed = await this.refreshLink(existing);
                let media = refreshed.media;
                if ((altGiven && alt !== media.alt) || (decorative !== undefined && decorative !== media.decorative)) {
                    const nowDecorative = decorative ?? (alt ? false : media.decorative);
                    if (checked.type.image && !alt && !nowDecorative) throw new SiteError('alt is required for images (or mark the picture decorative)', 400, 'alt');
                    media = { ...media, alt, decorative: nowDecorative };
                    await this.store.saveMedia(media, { create: false });
                    await this.audit('site.media.update', caller, `media:${media.id}`, `File "${media.fileName}" changed`, { siteId });
                }
                return { item: this.mediaJson(media, 'ok'), created: false };
            }
            if (checked.type.image && !alt && !decorative) throw new SiteError('alt is required for images (or mark the picture decorative)', 400, 'alt');
            const media: MediaRecord = {
                id: newId(), siteId, path, fileName: baseName(path), contentType: checked.type.contentType, etag: checked.etag, size: checked.size,
                width: this.readDimension(body, 'width', checked.type), height: this.readDimension(body, 'height', checked.type), alt, decorative: decorative === true, createdAt: this.iso(), createdBy: actorName(caller),
            };
            await this.store.saveMedia(media, { create: true });
            this.onUndo(() => this.store.deleteMedia(media.id));
            await this.audit('site.media.link', caller, `media:${media.id}`, `File "${path}" linked`, { siteId });
            const siteName = (await this.store.getSite(siteId))?.name ?? '';
            this.afterCommit(() => this.emit('site:media-added', { id: siteId, name: siteName }, { mediaId: media.id, path: media.path, name: media.fileName, contentType: media.contentType, how: 'link' }));
            return { item: this.mediaJson(media, 'ok'), created: true };
        });
    }

    /**
     * The upload form of the site editor, a convenience over `linkMedia`: the file is stored in the site's media folder through the file service (a name clash is renamed, ` (2)`)
     * and linked. The type is the one the first bytes say (the declared type and the extension are ignored). Needs `site:edit` (not `files:write`: the folder is the site's own, set by a site admin).
     */
    async uploadMedia(siteId: string, file: { buffer: Buffer; originalname: string } | undefined, fields: Json, caller: SiteCaller, subfolder?: string) {
        this.require(caller, SitePermissions.Edit);
        const site = await this.requireSite(siteId);
        if (!file) throw new SiteError('send the file as multipart/form-data in the field "file"', 400, 'file');
        if (file.buffer.length > this.maxUploadBytes) throw new SiteError(`the file is larger than ${this.options.maxUploadMb ?? 10} MB`, 413, 'file', 'too_large');
        const type = sniffMediaType(file.buffer);
        if (!type) throw new SiteError(`the file is not one of: ${MEDIA_TYPES.join(', ')}`, 415, 'file', 'unsupported_type');
        if (type.contentType === 'image/svg+xml') this.checkSvg(file.buffer, 'file');
        if (type.contentType === 'font/woff2' && file.buffer.length > MAX_FONT_BYTES) throw new SiteError('a font is at most 2 MB', 413, 'file', 'too_large');
        const alt = this.readAlt(fields);
        const decorative = this.readDecorative(fields, alt);
        if (type.image && !alt && !decorative) throw new SiteError('alt is required for images (or mark the picture decorative)', 400, 'alt');
        const width = this.readDimension(fields, 'width', type);
        const height = this.readDimension(fields, 'height', type);
        const name = safeFileName(file.originalname || 'file', type);
        return this.lockSite(siteId, async () => {
            const files = this.fileApi();
            const base = await this.mediaFolderOf(await this.requireSite(siteId));
            const folder = subfolder ? `${base}/${subfolder}` : base;
            if (folder.length + name.length + 8 > LIMITS.maxMediaPathLength) throw new SiteError('the media folder path is too long', 400, 'mediaFolder', 'path_too_long');
            let stored: { path?: string; size?: number; etag?: string; error?: string; code?: string };
            let status = 400;
            try {
                await files.mkdir(folder);
                const outcome = await files.upload(folder, [{ name, size: file.buffer.length, stream: () => Readable.from(file.buffer) }], 'rename');
                stored = outcome.results[0] ?? { error: 'nothing was stored' };
                status = outcome.status;
            } catch (err) {
                throw this.fileError(err, 'mediaFolder');
            }
            if (!stored.path) throw new SiteError(stored.error ?? 'the file could not be stored', status >= 400 ? status : 400, 'file', stored.code);
            const path = normalizeFilePath(stored.path);
            const etag = stored.etag ?? (await files.stat(path)).etag ?? '';
            // The path may already have a link of this site (its file was gone, so Files did not rename): that link is refreshed, as when an existing path is linked
            const existing = await this.store.getMediaByPath(siteId, path);
            if (existing) {
                const media: MediaRecord = { ...existing, contentType: type.contentType, etag, size: file.buffer.length, width, height, alt: typeof fields.alt === 'string' || decorative !== undefined ? alt : existing.alt, decorative: decorative ?? (typeof fields.alt === 'string' && alt ? false : existing.decorative) };
                await this.store.saveMedia(media, { create: false });
                await this.audit('site.media.upload', caller, `media:${media.id}`, `File "${media.fileName}" uploaded over its link`, { siteId });
                return { item: this.mediaJson(media, 'ok'), created: false };
            }
            const media: MediaRecord = {
                id: newId(), siteId, path, fileName: baseName(path), contentType: type.contentType, etag, size: file.buffer.length, width, height, alt, decorative: decorative === true,
                createdAt: this.iso(), createdBy: actorName(caller),
            };
            await this.store.saveMedia(media, { create: true });
            this.onUndo(async () => {
                await this.store.deleteMedia(media.id);
                await this.fileApi().remove?.(media.path);
            });
            await this.audit('site.media.upload', caller, `media:${media.id}`, `File "${media.fileName}" uploaded`, { siteId });
            this.afterCommit(() => this.emit('site:media-added', site, { mediaId: media.id, path: media.path, name: media.fileName, contentType: media.contentType, how: 'upload' }));
            return { item: this.mediaJson(media, 'ok'), created: true };
        });
    }

    async updateMedia(id: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Edit);
        const media = await this.requireMedia(id);
        if (body.alt === null) throw new SiteError('alt must be a text (send "" to clear it, or mark the picture decorative)', 400, 'alt');
        const alt = v.text(body, 'alt', 500);
        const decorative = this.readDecorative(body, alt ?? '');
        if (alt === undefined && decorative === undefined) {
            const checked = await this.refreshLink(media);
            return this.mediaJson(checked.media, checked.status);
        }
        const nowDecorative = decorative ?? (alt ? false : media.decorative);
        const nextAlt = nowDecorative ? '' : (alt ?? media.alt);
        if (media.contentType.startsWith('image/') && !nextAlt && !nowDecorative) throw new SiteError('alt is required for images (or mark the picture decorative)', 400, 'alt');
        const next = { ...media, alt: nextAlt, decorative: nowDecorative };
        await this.store.saveMedia(next, { create: false });
        await this.audit('site.media.update', caller, `media:${id}`, `File "${media.fileName}" changed`, { siteId: media.siteId });
        const checked = await this.refreshLink(next);
        return this.mediaJson(checked.media, checked.status);
    }

    /** Removes the link of a file to the site (never the file). 409 `in_use` while a page, a part or a site field uses it. */
    async deleteMedia(id: string, caller: SiteCaller): Promise<void> {
        this.require(caller, SitePermissions.Edit);
        const first = await this.requireMedia(id);
        await this.lockSite(first.siteId, async () => {
            const media = await this.requireMedia(id);
            const usage = await this.mediaUsage(id);
            if (usage.pages.length || usage.parts.length || usage.siteFields.length) throw new SiteError('the file is in use', 409, undefined, 'in_use', { usage });
            await this.store.deleteMedia(id);
            await this.audit('site.media.delete', caller, `media:${id}`, `File "${media.fileName}" unlinked`, { siteId: media.siteId });
        });
    }

    /** A script of an installed theme for the preview frame, by content hash (see `previewPage`); undefined when none matches or the server does not run the theme's scripts. */
    previewScript(themeId: string, hash: string, file: string): Promise<Buffer | undefined> {
        return this.themes.previewScript(themeId, hash, `js/${file}`);
    }

    /** The link of the public route: refreshed against the file now; undefined when the id is unknown or the file is missing. `read` streams a byte range of the file. */
    async openMedia(id: string): Promise<{ media: MediaRecord; read(start: number, end: number): Promise<Readable> } | undefined> {
        const found = ID_PATTERN.test(id) ? await this.store.getMedia(id) : undefined;
        if (!found) return undefined;
        const { media, status } = await this.refreshLink(found);
        if (status === 'missing') return undefined;
        const files = this.fileApi();
        return { media, read: (start, end) => files.ops.readRange(media.path, start, end) };
    }

    /** The bytes of a link for the zip export (undefined when the file is gone). */
    private async mediaBytes(m: MediaRecord): Promise<Buffer | undefined> {
        try {
            return await this.fileApi().readBytes(m.path, m.size + 1);
        } catch {
            return undefined;
        }
    }

    // ---------------------------------------------------------------- file usage (the filesystem plugin's registry)

    private fileUsageLink(siteId: string): string {
        return `${SITE_CONSOLE_PREFIX}?site=${encodeURIComponent(siteId)}&tab=media`;
    }

    private async describeLinks(links: MediaRecord[], caller?: { can(permission: string): boolean }): Promise<Map<string, Array<{ plugin: string; label: string; link: string }>>> {
        const out = new Map<string, Array<{ plugin: string; label: string; link: string }>>();
        const sites = new Map<string, SiteRecord | undefined>();
        for (const m of links) {
            if (!sites.has(m.siteId)) sites.set(m.siteId, await this.store.getSite(m.siteId));
            const site = sites.get(m.siteId);
            if (!site) continue;
            const list = out.get(m.path) ?? [];
            // a name, a page count and a link to a site are for those who may read the site; the others learn only that a site uses the file
            if (caller && !caller.can(SitePermissions.Read)) {
                if (!list.length) list.push({ plugin: 'site', label: 'Used by a site', link: '' });
                out.set(m.path, list);
                continue;
            }
            const count = (await this.mediaUsage(m.id)).pages.length;
            list.push({ plugin: 'site', label: `Site ${site.name}: ${count} ${count === 1 ? 'page' : 'pages'}`, link: this.fileUsageLink(site.id) });
            out.set(m.path, list);
        }
        return out;
    }

    /** Where the files at `paths` are linked (every link counts, also one no page uses yet). */
    fileUsages(paths: string[], caller?: { can(permission: string): boolean }): Promise<Map<string, Array<{ plugin: string; label: string; link: string }>>> {
        return this.store.mediaAtPaths(paths).then((links) => this.describeLinks(links, caller));
    }

    /** Where the files below `folder` are linked (a prefix query). */
    fileUsagesUnder(folder: string, caller?: { can(permission: string): boolean }): Promise<Map<string, Array<{ plugin: string; label: string; link: string }>>> {
        return this.store.mediaUnder(folder).then((links) => this.describeLinks(links, caller));
    }

    /** A linked file was moved or renamed: every link to `from` follows it (`path`, `name`; the public address of the id stays valid). */
    async fileMoved(from: string, to: string): Promise<void> {
        const target = normalizeFilePath(to);
        for (const m of await this.store.mediaAtPaths([normalizeFilePath(from)])) {
            // Linking the same file twice to one site cannot happen, but a link already at the new path of the same site is left alone
            if (await this.store.getMediaByPath(m.siteId, target).then((x) => x && x.id !== m.id)) continue;
            await this.store.patchMedia(m.id, { path: target, fileName: baseName(target) });
            this.invalidateRouting();
        }
    }

    /** A linked file was overwritten: every link to it is refreshed. */
    async fileChanged(path: string): Promise<void> {
        for (const m of await this.store.mediaAtPaths([normalizeFilePath(path)])) await this.refreshLink(m);
    }

    // ---------------------------------------------------------------- redirects

    private redirectJson(r: RedirectRecord) {
        return { id: r.id, siteId: r.siteId, fromPath: r.fromPath, toPath: r.toPath, auto: r.auto, createdAt: r.createdAt };
    }

    async listRedirects(siteId: string, query: Json) {
        await this.requireSite(siteId);
        const { skip, size } = v.pageParams(query);
        const { items, total } = await this.store.listRedirects(siteId, skip, size);
        return { items: items.map((r) => this.redirectJson(r)), total };
    }

    async createRedirect(siteId: string, body: unknown, caller: SiteCaller) {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        this.require(caller, SitePermissions.Publish);
        await this.requireSite(siteId);
        const fromPath = v.text(body, 'fromPath', LIMITS.maxPathLength, { required: true })!;
        const toPath = v.text(body, 'toPath', 700, { required: true })!;
        if (!BUILD_PATH.test(fromPath) || fromPath === '/' || fromPath.includes('//') || fromPath.endsWith('/') || fromPath.split('/').includes('..')) throw new SiteError('fromPath must be a path like /old-page', 400, 'fromPath');
        const internal = toPath.startsWith('/') && !toPath.includes('//') && !/[\\\s\u0000-\u001f\u007f]/.test(toPath);
        if (!internal && !(/^https?:\/\//i.test(toPath) && v.isAbsoluteHttpUrl(toPath))) throw new SiteError('toPath must be a path starting with / or an absolute http(s) URL', 400, 'toPath');
        if (toPath === fromPath) throw new SiteError('a redirect cannot point at itself', 400, 'toPath');
        const redirect: RedirectRecord = { id: newId(), siteId, fromPath, toPath, auto: false, createdAt: this.iso() };
        try {
            await this.store.saveRedirect(redirect);
        } catch (err) {
            if (err instanceof StoreConflictError) throw new SiteError('there is a redirect from this path already', 409, 'fromPath', 'conflict');
            throw err;
        }
        await this.audit('site.redirect.create', caller, `redirect:${redirect.id}`, `Redirect ${fromPath} to ${toPath} created`, { siteId });
        return this.redirectJson(redirect);
    }

    async deleteRedirect(id: string, caller: SiteCaller): Promise<void> {
        this.require(caller, SitePermissions.Publish);
        const r = ID_PATTERN.test(id) ? await this.store.getRedirect(id) : undefined;
        if (!r) throw new SiteError('redirect not found', 404);
        await this.store.deleteRedirect(id);
        await this.audit('site.redirect.delete', caller, `redirect:${id}`, `Redirect ${r.fromPath} deleted`, { siteId: r.siteId });
    }

    // ---------------------------------------------------------------- public form posts

    private readonly formLimiter = new PressLimiter();

    /** Whether a post to the form would be refused for the address now (asked before the body is read; counts nothing). */
    async formBusy(formId: string, ip: string | undefined): Promise<boolean> {
        const form = ID_PATTERN.test(formId) ? await this.store.getForm(formId) : undefined;
        if (!form) return false;
        const visitor = this.hashIp(ip ? ipKey(ip) : undefined);
        const wide = ip && ipWideKey(ip) ? this.hashIp(ipWideKey(ip)) : '';
        return this.formLimiter.hit(form.siteId, form.id, visitor || undefined, wide || undefined, { perVisitor: this.options.submissionsPerHour ?? 10, perSite: this.options.submissionsPerFormPerHour ?? 200 }, this.now().getTime(), false) !== 'ok';
    }

    private hashIp(ip: string | undefined): string {
        return ip ? createHash('sha256').update(`${SITE_IP_HASH_PREFIX}${ip}`).digest('hex').slice(0, 32) : '';
    }

    /** One field's value from a form post: the text, a boolean for a checkbox, or undefined for an optional empty field (400 naming the field otherwise). */
    private readSubmitted(field: FormField, raw: unknown): string | boolean | undefined {
        if (field.type === 'checkbox') {
            const checked = raw === true || (typeof raw === 'string' && ['on', 'true', '1', 'yes'].includes(raw.toLowerCase()));
            if (field.required && !checked) throw new SiteError(`${field.label} is required`, 400, field.name, 'required');
            return checked;
        }
        if (raw !== undefined && raw !== null && typeof raw !== 'string') throw new SiteError(`${field.name} must be one value`, 400, field.name);
        const value = (raw ?? '').replace(/\u0000/g, '').trim();
        if (value === '') {
            if (field.required) throw new SiteError(`${field.label} is required`, 400, field.name, 'required');
            return undefined;
        }
        const max = field.maxLength ?? (field.type === 'textarea' ? 5000 : 2000);
        if (v.codePoints(value) > max) throw new SiteError(`${field.label} is longer than ${max} characters`, 400, field.name);
        const bad = (what: string) => new SiteError(`${field.label} must be ${what}`, 400, field.name);
        switch (field.type) {
            case 'email':
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) || value.length > 320) throw bad('an email address');
                break;
            case 'tel':
                if (!/^[0-9+()\-.\s]{3,40}$/.test(value)) throw bad('a phone number');
                break;
            case 'url':
                if (!v.isAbsoluteHttpUrl(value)) throw bad('an http or https address');
                break;
            case 'number':
                if (!Number.isFinite(Number(value))) throw bad('a number');
                break;
            case 'date':
                if (!isCalendarDate(value)) throw bad('a date (YYYY-MM-DD)');
                break;
            case 'select':
                if (!(field.options ?? []).includes(value)) throw bad('one of the options');
                break;
        }
        return value;
    }

    /**
     * A visitor's form post. Returns where to send the visitor (`target`, the site-relative page and the block's fragment base) and
     * whether it was stored; throws SiteError 400 (a field), 404 (no such form) or 429 (too many from this address).
     */
    /** Whether a site is in maintenance (`POST /sites/{id}/maintenance`): its public form and action posts answer 503 `maintenance` with `Retry-After`, nothing stored and no flow started. */
    async inMaintenance(siteId: string): Promise<{ retryAfter: number } | undefined> {
        const site = ID_PATTERN.test(siteId) ? await this.store.getSite(siteId) : undefined;
        return site?.maintenance ? { retryAfter: site.maintenance.retryAfter ?? 300 } : undefined;
    }

    /** The site of a form for the same check. */
    async siteOfForm(formId: string): Promise<string | undefined> {
        return (ID_PATTERN.test(formId) ? await this.store.getForm(formId) : undefined)?.siteId;
    }

    async submitForm(formId: string, body: Json, ip: string | undefined): Promise<{ form: FormRecord; site: SiteRecord; pagePath: string; blockId: string | null; spam: boolean }> {
        const form = ID_PATTERN.test(formId) ? await this.store.getForm(formId) : undefined;
        if (!form) throw new SiteError('form not found', 404);
        const site = await this.requireSite(form.siteId);
        if (site.maintenance) throw new SiteError('the site is in maintenance; try again later', 503, undefined, 'maintenance');
        const one = (name: string) => (typeof body[name] === 'string' ? (body[name] as string) : undefined);
        const blockId = one('_block') && BLOCK_ID.test(one('_block')!) ? one('_block')! : null;
        const page = one('_page') ?? '';
        // `_page` is only used as a target when it is a path of the active version; stored as given when it looks like a path
        let pagePath = '';
        if (page.startsWith('/') && !page.startsWith('//') && page.length <= LIMITS.maxPathLength && BUILD_PATH.test(page)) pagePath = page;
        // an IPv6 address counts by its /56 and, in a wider bucket, by its /48, as a button press does; the form has a total of its own per hour
        const ipHash = this.hashIp(ip ? ipKey(ip) : undefined);
        const wideHash = ip && ipWideKey(ip) ? this.hashIp(ipWideKey(ip)) : '';
        const spam = typeof body.website === 'string' && body.website.trim() !== '';
        const now = this.now();
        let submission!: SubmissionRecord;
        // The count and the save are one step per form and address, so a burst cannot all pass the count
        await this.locked(`form:${form.id}:${ipHash}`, async () => {
            if (ipHash) {
                const since = new Date(now.getTime() - 3_600_000).toISOString();
                if ((await this.store.countSubmissionsByIp(form.id, ipHash, since)) >= (this.options.submissionsPerHour ?? 10)) throw new SiteError('too many submissions from this address; try again later', 429, undefined, 'too_many_requests');
            }
            // in memory, per process; looked at before anything is read (a refusal counts nothing) and counted only when the post is valid and about to be stored (an invalid post burns no quota)
            const perAddress = this.options.submissionsPerHour ?? 10;
            const limits = { perVisitor: perAddress, perSite: this.options.submissionsPerFormPerHour ?? 200 };
            const refuse = (counted: string) => {
                if (counted !== 'ok') throw new SiteError(counted === 'limit_site' ? 'this form gets too many submissions; try again later' : 'too many submissions from this address; try again later', 429, undefined, 'too_many_requests');
            };
            refuse(this.formLimiter.hit(site.id, form.id, ipHash || undefined, wideHash || undefined, limits, now.getTime(), false));
            const data: Record<string, string | boolean> = {};
            if (spam) {
                for (const f of form.fields) if (!f.setByFlow && typeof body[f.name] === 'string') data[f.name] = (body[f.name] as string).replace(/\u0000/g, '').slice(0, 2000);
            } else {
                for (const f of form.fields) {
                    // a field a flow sets is not the visitor's to send
                    if (f.setByFlow) continue;
                    const value = this.readSubmitted(f, body[f.name]);
                    if (value !== undefined) data[f.name] = value;
                }
                if (form.consentLabel !== null) {
                    const c = body._consent;
                    if (!(c === true || (typeof c === 'string' && ['on', 'true', '1', 'yes'].includes(c.toLowerCase())))) throw new SiteError('consent is required', 400, '_consent', 'required');
                    data._consent = true;
                }
            }
            refuse(this.formLimiter.hit(site.id, form.id, ipHash || undefined, wideHash || undefined, limits, now.getTime()));
            submission = { id: newId(), formId: form.id, siteId: site.id, createdAt: now.toISOString(), data, pagePath, ipHash, status: spam ? 'spam' : 'new' };
            await this.store.saveSubmission(submission);
        });
        if (!spam) {
            try {
                await this.emit('site:form-submitted', site, { formId: form.id, formName: form.name, submissionId: submission.id, data: submission.data, pagePath });
            } catch (err) {
                this.options.logger?.warn(`site: publishing the event failed: ${String(err)}`);
            }
            if (form.notify) this.notifySubmission(site, form, submission);
        }
        return { form, site, pagePath, blockId, spam };
    }

    private notifySubmission(site: SiteRecord, form: FormRecord, submission: SubmissionRecord): void {
        const notifications = this.options.notifications?.();
        if (!notifications) return;
        try {
            notifications.notify({
                key: `site.form.submission:${submission.id}`,
                kind: 'site.form.submission',
                severity: 'info',
                title: 'New form submission',
                message: `"${form.name}" on ${site.name}${submission.pagePath ? ` (${submission.pagePath})` : ''}`.slice(0, 2000),
                link: '/modules/site',
                requiredPermission: SitePermissions.Forms,
                data: { siteId: site.id, formId: form.id, submissionId: submission.id },
            });
        } catch (err) {
            this.options.logger?.warn(`site: notification failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /** Where a form post sends the visitor: the site's prefix + the page (when it is a path of the active version, else `/`) + the fragment of the block. */
    async redirectAfterForm(site: SiteRecord, pagePath: string, blockId: string | null, ok: boolean): Promise<string> {
        let page = '/';
        if (pagePath && site.activeVersionId) {
            const version = await this.store.getVersion(site.activeVersionId);
            if (version?.routes.some((r) => r.path === pagePath)) page = pagePath;
        }
        const base = site.pathPrefix + (page === '/' && site.pathPrefix ? '' : page);
        return `${base || '/'}${blockId ? `#${blockId}-${ok ? 'sent' : 'error'}` : ''}`;
    }

    /** The job `site-purge-submissions`: removes the submissions older than their form's retention. Returns how many. */
    async purgeSubmissions(): Promise<number> {
        let removed = 0;
        const now = this.now().getTime();
        await this.store.purgePresses(new Date(now - PRESS_KEEP_DAYS * 86_400_000).toISOString());
        for (const site of await this.store.listSites()) {
            for (const form of await this.store.listForms(site.id)) {
                if (form.retentionDays > 0) removed += await this.store.purgeSubmissions(form.id, new Date(now - form.retentionDays * 86_400_000).toISOString());
            }
        }
        return removed;
    }
}
