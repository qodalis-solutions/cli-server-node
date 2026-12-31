import { randomBytes } from 'crypto';
import type { PageDocument, ThemeTokens, FormField, MenuItem, ThemeManifest, SiteScript, SiteConsentTexts, SiteAction } from '@qodalis/site-engine';

/** Permissions of the site plugin (the API, the terminal commands and the MCP tools check them). */
export const SitePermissions = {
    Read: 'site:read',
    Edit: 'site:edit',
    Publish: 'site:publish',
    Design: 'site:design',
    Forms: 'site:forms',
    Admin: 'site:admin',
    /** Installing, uploading, removing, downloading and exporting themes (a theme can carry scripts). */
    Themes: 'site:themes',
    /** Adding, changing and removing the owner's own scripts (analytics, widgets, code): whoever has it runs code in every visitor's browser. */
    Scripts: 'site:scripts',
} as const;

/** Limits of the spec ("Data model", "Publishing"), shared by the service and the tests. */
export const LIMITS = {
    /** The longest path of a file of Files a site links (the column holds 400). */
    maxMediaPathLength: 400,
    maxPagesPerSite: 2000,
    maxDepth: 4,
    maxHosts: 20,
    maxMenuItems: 50,
    maxFormFields: 30,
    maxSelectOptions: 50,
    maxBuildFiles: 2500,
    maxBuildBytes: 20 * 1024 * 1024,
    maxRevisions: 50,
    /** A page path (and a build file path) longer than this is refused: it is the width of the key columns. */
    maxPathLength: 400,
    maxFormBodyBytes: 64 * 1024,
    /** Dynamic data: collections a site may use, rows of a preview, data sets, fields of a data set, public fields of a form. */
    maxDataCollections: 100,
    maxPreviewRows: 50,
    maxDatasetFields: 64,
    maxPublicFields: 30,
    maxDataMaxRows: 5000,
    /** Parts (headers, footers, shared sections, snippets, templates) a site may have. */
    maxParts: 100,
    /** Warnings kept on a version (and accepted from a client that built it), each at most 500 characters. */
    maxWarnings: 100,
} as const;

export const PART_KINDS = ['header', 'footer', 'shared', 'snippet', 'template'] as const;
export type PartKind = (typeof PART_KINDS)[number];
/** The kinds the engine renders (in the bundle); `snippet` and `template` are library items for the editor. */
export const BUNDLE_PART_KINDS = ['header', 'footer', 'shared'] as const;
/** A part id never starts with this: the engine's own built-in header and footer use `builtin-header` and `builtin-footer`. */
export const BUILTIN_PART_PREFIX = 'builtin-';
export const PAGE_CHROME = ['default', 'none'] as const;

export const PAGE_LAYOUTS = ['default', 'narrow', 'landing'] as const;
export type PageLayout = (typeof PAGE_LAYOUTS)[number];
/** `read` is the older name of what a person does when they have looked at one; `done` is the status of a flow that has dealt with it. Public lists of a form with moderation show `approved` ones only; without moderation every one that is not `spam` or `rejected`. */
export const SUBMISSION_STATUSES = ['new', 'read', 'approved', 'rejected', 'spam', 'done'] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];
export type PageState = 'draft' | 'published' | 'changed';
export const RESERVED_ROOT_SLUGS = ['api', 'ws', 'qd', 'assets', '404'] as const;
export const RESERVED_PREFIX_SEGMENTS = ['api', 'ws', 'qd'] as const;
export const SITE_PUBLIC_PREFIX = '/api/qd/site/public';

/** The generic `code` of an error without a specific one: by status. */
export function defaultErrorCode(status: number): string {
    switch (status) {
        case 400: return 'invalid';
        case 401: return 'sign_in_required';
        case 403: return 'forbidden';
        case 404: return 'not_found';
        case 409: return 'conflict';
        case 413: return 'too_large';
        case 415: return 'unsupported_type';
        case 429: return 'too_many_requests';
        default: return 'invalid';
    }
}

/** An error the API answers with `status` and `{ error, code, field?, ...extra }` (`extra`: `errors` of a document, `usage` of a file in use). */
export class SiteError extends Error {
    readonly code: string;
    constructor(
        message: string,
        readonly status: number = 400,
        readonly field?: string,
        code?: string,
        readonly extra?: Record<string, unknown>,
    ) {
        super(message);
        this.code = code ?? defaultErrorCode(status);
        this.name = 'SiteError';
    }
}

/** An optimistic update found a newer revision (page or site). */
export class RevisionConflictError extends Error {
    constructor() {
        super('the record was changed by someone else');
        this.name = 'RevisionConflictError';
    }
}

/** Two sites cannot share an address, a version number cannot be taken twice: the store reports it, the service answers 409. */
export class StoreConflictError extends Error {
    constructor(readonly what: string) {
        super(`${what} already exists`);
        this.name = 'StoreConflictError';
    }
}

export interface SiteRecord {
    id: string;
    name: string;
    pathPrefix: string;
    hosts: string[];
    /** The site's hosts answer only the site (never the Console, the private API or the sockets); needs at least one host. Not a feed: it changes no page. */
    isolateHost: boolean;
    baseUrl: string;
    language: string;
    title: string;
    description: string;
    logoMediaId: string | null;
    faviconMediaId: string | null;
    headerMenuId: string | null;
    footerMenuId: string | null;
    footerText: string;
    /** The folder in Files where uploads from the site editor go; '' = `<first writable root>/site-media/<slug of the name>`. */
    mediaFolder: string;
    indexable: boolean;
    theme: ThemeTokens;
    homePageId: string;
    /** The id of the header / footer part pages use by default; null: the built-in one. */
    header: string | null;
    footer: string | null;
    /** The collections (`<source>/<collection>`) the site may show; its own form collections are always allowed. */
    dataCollections: string[];
    /** The installed theme the site uses; null: the built-in look (`base`). */
    themeId: string | null;
    /** The version of that theme the site was last applied or published with. */
    themeVersion: string | null;
    /** The colour scheme of the theme the site picked; null: the theme's own tokens. */
    themeScheme: string | null;
    /** Maintenance of this site: while it is set the site answers 503 with the message (every address of it, the admin and API stay); null: off. */
    maintenance?: { message: string; /** Seconds the 503 asks clients to wait (`Retry-After`); 300 when unset. */ retryAfter?: number } | null;
    /** Named texts any text field can show (`{ bind: { text: '<name>' } }`), at most 100 of at most 2000 characters; changed by a person or by the step `site.setting.set`. */
    texts?: Record<string, string>;
    /** The things buttons start (at most 50): each names a flow; the engine writes a button with an action as a small form. */
    actions?: SiteAction[];
    /** The owner's own scripts (at most 20), versioned and published with the site; changed only with `site:scripts`. */
    scripts?: SiteScript[];
    /** The banner texts of the consent script (absent: the engine's defaults in the site's language). */
    consent?: SiteConsentTexts;
    activeVersionId: string | null;
    revision: number;
    /**
     * Raised by the store, in the same transaction as every change that feeds the live pages (see `siteFeedsDiffer` and the saves of menus, shared parts, media and themes),
     * never written by a save of the site record. A version records the value it was built from: the live pages are out of date when this is higher (`rebuildNeeded`).
     */
    sourceRevision: number;
    createdAt: string;
    updatedAt: string;
}

/**
 * The fields of a site record that reach the live pages (the ones the bundle carries, and the theme choice): when a save changes one of them the store raises `sourceRevision`.
 * Not feeds: `hosts` (routing), `mediaFolder`, `maintenance`, `activeVersionId`, `revision` and the timestamps.
 */
export const SITE_FEED_FIELDS = [
    'name', 'language', 'baseUrl', 'pathPrefix', 'title', 'description', 'logoMediaId', 'faviconMediaId', 'headerMenuId', 'footerMenuId', 'footerText', 'indexable', 'theme', 'homePageId',
    'header', 'footer', 'dataCollections', 'themeId', 'themeVersion', 'themeScheme', 'texts', 'scripts', 'consent', 'actions',
] as const;

/** Whether a save from `prev` to `next` changes anything that feeds the live pages. An absent list or object is the same as an empty one. */
export function siteFeedsDiffer(prev: SiteRecord, next: SiteRecord): boolean {
    const norm = (value: unknown): string => JSON.stringify(value === undefined || value === null ? null : Array.isArray(value) && value.length === 0 ? null : value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0 ? null : value);
    return SITE_FEED_FIELDS.some((f) => norm((prev as unknown as Record<string, unknown>)[f]) !== norm((next as unknown as Record<string, unknown>)[f]));
}

/** Whether a media change alters what a page shows: other bytes (`etag`, `size`, `contentType`) or another address (`path`). */
export function mediaPatchFeeds(was: Pick<MediaRecord, 'path' | 'etag' | 'size' | 'contentType'>, patch: Partial<Pick<MediaRecord, 'path' | 'etag' | 'size' | 'contentType'>>): boolean {
    return (patch.path !== undefined && patch.path !== was.path) || (patch.etag !== undefined && patch.etag !== was.etag) || (patch.size !== undefined && patch.size !== was.size) || (patch.contentType !== undefined && patch.contentType !== was.contentType);
}

/** What a revision keeps of a page. */
export interface PageSnapshot {
    title: string;
    slug: string;
    layout: PageLayout;
    document: PageDocument;
    seo: { title: string; description: string; ogImageMediaId: string | null; canonicalUrl: string; noindex: boolean };
    inSitemap: boolean;
    /** `default`, `none` or a part id (absent in a snapshot of before Phase 4: `default`). */
    header?: string;
    footer?: string;
}

export type PageKind = 'page' | 'item';

export interface PageRecord {
    id: string;
    siteId: string;
    /** '' at the root. */
    parentId: string;
    /** '' only for the home page. */
    slug: string;
    title: string;
    position: number;
    layout: PageLayout;
    document: PageDocument;
    seoTitle: string;
    seoDescription: string;
    seoOgImageMediaId: string | null;
    seoCanonicalUrl: string;
    seoNoindex: boolean;
    inSitemap: boolean;
    /** `default` (the site's), `none` or the id of a part of kind header / footer. */
    header: string;
    footer: string;
    /** `item`: served once per row of `itemCollection`, at `<path>/<key>`. */
    kind: PageKind;
    /** `<source>/<collection>` of an item page; '' otherwise. */
    itemCollection: string;
    status: 'draft' | 'published';
    publishedRevision: number | null;
    publishedAt: string | null;
    revision: number;
    createdAt: string;
    updatedAt: string;
    createdBy: string | null;
    updatedBy: string | null;
}

export interface RevisionRecord {
    pageId: string;
    revision: number;
    snapshot: PageSnapshot;
    createdAt: string;
    createdBy: string | null;
}

export interface MenuRecord {
    id: string;
    siteId: string;
    name: string;
    items: MenuItem[];
    updatedAt: string;
}

export interface PartRecord {
    id: string;
    siteId: string;
    kind: PartKind;
    name: string;
    document: PageDocument;
    revision: number;
    createdAt: string;
    updatedAt: string;
    createdBy: string | null;
    updatedBy: string | null;
}

/** A field of a form; `setByFlow` fields are not on the public form: only a flow writes them (`site.submission.update`). */
export type FormFieldRecord = FormField & { setByFlow?: boolean };

export interface FormRecord {
    id: string;
    siteId: string;
    name: string;
    fields: FormFieldRecord[];
    submitLabel: string;
    successMessage: string;
    errorMessage: string;
    consentLabel: string | null;
    notify: boolean;
    retentionDays: number;
    /** Names of the fields of an approved submission that a site may show; empty: the form is not a collection. */
    publicFields: string[];
    /** On (the default): public lists show only approved submissions. Off: every submission that is not spam or rejected. */
    moderation: boolean;
    updatedAt: string;
}

export const DATASET_FIELD_TYPES = ['text', 'longtext', 'markdown', 'number', 'boolean', 'date', 'url', 'image', 'list'] as const;

/** A data set: rows of a read-only query on a data explorer source, offered to sites as the collection `datasets/<id>`. */
export interface DatasetRecord {
    id: string;
    name: string;
    source: string;
    query: string;
    keyField: string | null;
    fields: Array<{ name: string; label: string; type: (typeof DATASET_FIELD_TYPES)[number] }>;
    createdAt: string;
    updatedAt: string;
}

/** One accepted press of an action button (a refused one is only counted, never stored): kept for the counters of the last 7 days. Nothing personal beyond the hashed address. */
export interface ActionPressRecord {
    id: string;
    siteId: string;
    actionId: string;
    at: string;
    ipHash: string | null;
}

export interface ActionStats {
    /** Presses that started the flow, since the action was made. */
    total: number;
    last7Days: number;
    lastAt: string | null;
    /** Presses that were refused, since the action was made. */
    refused: number;
    lastRefused: { at: string; reason: string } | null;
}

export interface SubmissionRecord {
    id: string;
    formId: string;
    siteId: string;
    createdAt: string;
    data: Record<string, string | boolean>;
    pagePath: string;
    ipHash: string;
    status: SubmissionStatus;
}

/** A file of Files linked to a site (the bytes stay in the file storage). */
export interface MediaRecord {
    id: string;
    siteId: string;
    /** The path of the file in Files (`/data/site-media/blog/logo.png`); follows the file when it is moved or renamed. */
    path: string;
    /** The name of the file (the last segment of `path`): the last part of the public address. */
    fileName: string;
    contentType: string;
    /** The etag of the file when it was linked or last refreshed. */
    etag: string;
    size: number;
    width: number | null;
    height: number | null;
    alt: string;
    /** A picture that carries no meaning (the page needs no description): its alt text is empty on purpose; the "alt is required" rule does not apply to it. */
    decorative: boolean;
    createdAt: string;
    createdBy: string | null;
}

/** The state of a link against its file: `changed` is reported once, when the link was refreshed to a file that was overwritten. */
export type MediaStatus = 'ok' | 'changed' | 'missing';

/** What a refresh of a link changes (not the alt text, which a person edits): the file moved, was renamed or was overwritten. */
export type MediaPatch = Partial<Pick<MediaRecord, 'path' | 'fileName' | 'contentType' | 'etag' | 'size' | 'width' | 'height'>>;

export interface VersionRecord {
    id: string;
    siteId: string;
    number: number;
    createdAt: string;
    createdBy: string | null;
    engineVersion: string;
    routes: Array<{ pageId: string; path: string }>;
    fileCount: number;
    note: string;
    /** What the build skipped or replaced (see the engine's `warnings`); empty for a version of before Phase 4. */
    warnings: string[];
    /** The site's `revision` when the version was built; set once, never changed. Absent on a version made before the field. */
    siteRevision?: number;
    /** The site's `sourceRevision` read before the bundle of this version was made (so a change during the build still counts). Absent on a version of before the field: it counts as 0, the value every site had then. */
    sourceRevision?: number;
    /** The theme (id and version) the version was built with; absent for the built-in look and for a version of before themes. */
    themeId?: string;
    themeVersion?: string;
    /** The outside hosts the site's scripts of this version use: its Content-Security-Policy adds them. Absent: none. */
    scriptHosts?: string[];
    /** `text`: a build made again from a publish's source after a text change (it replaces the earlier one of the same publish and is folded into it in lists); absent: a publish. */
    kind?: 'text';
    /** For a `text` version: the publish version it descends from. */
    baseId?: string;
    /** What the build was made of, recorded at build time (trust and activation checks read these, never what is installed now). */
    themeSource?: string;
    /** Whether that theme's scripts were trusted when the version was built (bundled, or marked trusted): the page policy never trusts more than this. */
    themeTrusted?: boolean;
    /** The hashes (20 hex characters of SHA-256) of the theme's script files in the build. */
    themeScripts?: string[];
    /** The identity hash of each owner script (enabled) in the build: `site.<hash>.js` for code and presets, the whole entry for an external one. */
    scriptIds?: string[];
    /** The label of each identity in `scriptIds` as the owner knew it then (id, name, kind), so a person can be told which script it is. */
    scriptLabels?: Record<string, { id: string; name: string; kind: string }>;
    /** The block packs the pages were built with: the pack id and the hash of its files (css, js, templates, blocks). */
    packs?: Array<{ id: string; hash: string }>;
}

export const THEME_SOURCES = ['bundled', 'store', 'upload', 'export'] as const;
export type ThemeSource = (typeof THEME_SOURCES)[number];

/** An installed theme package (one version per id per server). The files and the archive are kept next to it. */
/** Where a theme's scripts stand: `trusted` themes run unsandboxed, the others in the sandbox. A store theme is trusted when the Plugin store says its publisher is verified and it was reviewed; an administrator may mark any theme. */
export interface ThemeScriptHash {
    /** Path in the package (`js/main.js`). */
    path: string;
    /** SHA-256 of the bytes, 64 lowercase hex characters. */
    sha256: string;
}

export interface ThemeTrust {
    trusted: boolean;
    /** Who gave this decision: the Plugin store (its review of exactly these scripts) or an administrator. An administrator's "no" stays until an administrator changes it. */
    givenBy?: 'store' | 'admin';
    /** The scripts (path and hash) the decision is for: it holds only while the installed `js` files are exactly these. */
    scripts?: ThemeScriptHash[];
    /** What the Plugin store said at install (a store theme only). */
    publisher?: string;
    verified?: boolean;
    /** What the Plugin store said about the review of these scripts (its word, never the server's decision: `trusted` is that). */
    storeReviewed?: boolean;
    /** Store-given trust only: set when the Plugin store took its word back (a definite no, or 7 days of "I do not know"); only a trust with this mark can be "given back". */
    withdrawnAt?: string;
    /** Who set `trusted` last and when (the installer for a store theme, the administrator who marked it). */
    by?: string | null;
    at?: string;
    /** Store-given trust only: since when the Plugin store has answered nothing but "I do not know" (404, an empty list, another package, an unknown shape); cleared by a definite answer. */
    unconfirmedSince?: string;
}

export interface ThemeRecord {
    /** `[a-z][a-z0-9-]{1,39}` and never `base`. */
    id: string;
    version: string;
    name: string;
    author: string;
    description: string;
    source: ThemeSource;
    /** The npm name of the package when it came from the Plugin store. */
    package: string | null;
    /** `sha512-<base64>` of the packed file as it was installed. */
    integrity: string;
    manifest: ThemeManifest;
    hasScripts: boolean;
    /** The size of the packed file in bytes. */
    size: number;
    installedAt: string;
    installedBy: string | null;
    /** Trust of the scripts; absent: not trusted (a bundled theme is always trusted, see `isTrustedTheme`). */
    trust?: ThemeTrust;
}

/** Whether the scripts of a theme run without the sandbox: bundled with the server, or marked trusted (by the store's word at install or by an administrator). */
export const isTrustedTheme = (t: Pick<ThemeRecord, 'source' | 'trust'> | undefined | null): boolean => !!t && (t.source === 'bundled' || t.trust?.trusted === true);

/** A file of an installed theme, as stored: the bytes are base64 text so every database holds them the same way. */
export interface ThemeFileRecord {
    path: string;
    contentType: string;
    size: number;
    /** SHA-256 of the bytes, 64 lowercase hex characters. */
    hash: string;
    /** Base64 of the bytes. */
    content: string;
}

export interface VersionFileRecord {
    path: string;
    contentType: string;
    /** 200, or 404 for the `/404` file. */
    status: number;
    /** The text of the file, or with `encoding` the bytes (an image or a font of a theme) as base64. */
    content: string;
    etag: string;
    encoding?: 'base64';
}

export interface RedirectRecord {
    id: string;
    siteId: string;
    fromPath: string;
    toPath: string;
    auto: boolean;
    createdAt: string;
}

/** The routing table's row: what the serving handler needs of a site that has an active version. */
export interface RoutingEntry {
    siteId: string;
    pathPrefix: string;
    hosts: string[];
    /** The site's own address (`baseUrl`), '' when none: the origin of a page whose request host is not one of the site's. */
    baseUrl?: string;
    activeVersionId: string;
    /** The message of the site's maintenance page while it is in maintenance; undefined: it is not. */
    maintenance?: string;
    /** The `Retry-After` seconds of its 503 (300 when unset). */
    retryAfter?: number;
}

const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastTime = 0;
let lastRandom: number[] = [];

/** An uppercase ULID: 10 characters of time, 16 of randomness; strictly increasing within a process. */
export function newId(now: number = Date.now()): string {
    let time = Math.max(now, lastTime);
    if (time === lastTime && lastRandom.length === 16) {
        const next = [...lastRandom];
        for (let i = 15; i >= 0; i--) {
            if (next[i] < 31) {
                next[i]++;
                break;
            }
            next[i] = 0;
        }
        lastRandom = next;
    } else {
        lastRandom = Array.from(randomBytes(16), (b, i) => (i === 0 ? b % 16 : b % 32));
        lastTime = time;
    }
    let out = '';
    for (let i = 0; i < 10; i++) {
        out = ENCODING[time % 32] + out;
        time = Math.floor(time / 32);
    }
    return out + lastRandom.map((n) => ENCODING[n]).join('');
}

export const isoNow = (): string => new Date().toISOString();

/** Normalizes a date value of a database (Date or text) to `2026-12-14T10:00:00.000Z`, or null. */
export function toIso(value: unknown): string | null {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) return value.toISOString();
    const text = String(value);
    const parsed = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`);
    return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

/** The path of a page: parent path + `/` + slug (home: `/`). */
export function joinPath(parentPath: string, slug: string): string {
    if (slug === '') return '/';
    return parentPath === '/' ? `/${slug}` : `${parentPath}/${slug}`;
}

export function snapshotOf(p: PageRecord): PageSnapshot {
    return {
        title: p.title,
        slug: p.slug,
        layout: p.layout,
        document: p.document,
        seo: { title: p.seoTitle, description: p.seoDescription, ogImageMediaId: p.seoOgImageMediaId, canonicalUrl: p.seoCanonicalUrl, noindex: p.seoNoindex },
        inSitemap: p.inSitemap,
        header: p.header,
        footer: p.footer,
    };
}

export function stateOf(p: Pick<PageRecord, 'publishedRevision' | 'revision'>): PageState {
    if (p.publishedRevision === null) return 'draft';
    return p.publishedRevision === p.revision ? 'published' : 'changed';
}
