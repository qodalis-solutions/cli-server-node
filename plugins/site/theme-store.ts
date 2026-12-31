/**
 * Themes from the Plugin store (kind `site-theme`): browsing, installing and updating. It uses the one Plugin store client of the server (the admin plugin's, shared as the
 * service `plugin-store`): its address, fetch, timeouts, download host list and size cap; there is no second client. An install is an upload in every way that matters: the
 * tarball is downloaded from the address the store resolved (an allowed host only), its integrity is checked **before** it is unpacked, its folder becomes a theme package and goes
 * through the same checks and rules as an uploaded one; `source: 'store'` is set here, never by a client. Rules a port copies: "Themes from the Plugin store" in CHOICES.md.
 */
import { PACKAGE_LIMITS, type PackageFile } from '@qodalis/site-engine';
import { SiteError, SitePermissions, type ThemeRecord, type ThemeScriptHash, type ThemeTrust } from './model';
import { compareVersions, MAX_THEME_UPLOAD_BYTES, sameScripts, type SiteThemes } from './themes';
import * as v from './validation';
import type { SiteCaller } from './service';

/** What the site plugin uses of the Plugin store client (`services.get('plugin-store')`, shared by the admin plugin). */
export interface PluginStoreApi {
    readonly url: string;
    json(path: string): Promise<unknown>;
    download(url: string, maxBytes: number, options?: { extraHosts?: readonly string[] }): Promise<Uint8Array>;
    integrity(bytes: Uint8Array): string;
    unpack(bytes: Uint8Array, maxBytes: number): { root: string; files: Map<string, Buffer> };
}

/** The most the unpacked tarball may be (the engine's limit for an unpacked package is 40 MB). */
const MAX_UNPACKED_BYTES = 40 * 1024 * 1024;
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
/** Files npm or a build tool leaves in a folder that a theme package never has. */
const NOT_PART_OF_A_THEME = [/^\./, /(^|\/)node_modules\//, /\.(zip|tgz)$/i, /^package-lock\.json$/, /^npm-shrinkwrap\.json$/, /^yarn\.lock$/, /^pnpm-lock\.yaml$/];
/** How long the newest version the store knows of a theme is kept (an update is looked for at most this often per theme). */
const UPDATE_TTL_MS = 10 * 60_000;

/** `theme.scripts` of a store item: `[{ path, sha256 }]` of the scripts the store reviewed for that version; undefined when missing or malformed (then no trust). */
function scriptsOf(value: unknown): ThemeScriptHash[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const out: ThemeScriptHash[] = [];
    for (const e of value) {
        if (!isObject(e) || typeof e.path !== 'string' || typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256) || !e.path || e.path.length > 200) return undefined;
        out.push({ path: e.path, sha256: e.sha256 });
    }
    return out;
}

const STR = (v: unknown, max = 500): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
const strings = (v: unknown, max = 30): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max).map((x) => x.slice(0, 200)) : undefined);
const defined = <T extends Record<string, unknown>>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined)) as Partial<T>;

const HEX = /^#[0-9a-fA-F]{3,8}$/;

/** `theme.schemes` of a store item: `[{ id, name, primary, background }]`, at most 40; an entry that is not that (strings, hex colours) is left out. */
function schemesOfStore(value: unknown): Array<{ id: string; name: string; primary: string; background: string }> | undefined {
    if (!Array.isArray(value)) return undefined;
    const out: Array<{ id: string; name: string; primary: string; background: string }> = [];
    for (const e of value) {
        if (out.length >= 40) break;
        if (!isObject(e) || typeof e.id !== 'string' || !e.id || e.id.length > 60 || typeof e.primary !== 'string' || !HEX.test(e.primary) || typeof e.background !== 'string' || !HEX.test(e.background)) continue;
        out.push({ id: e.id, name: typeof e.name === 'string' ? e.name.slice(0, 100) : e.id, primary: e.primary, background: e.background });
    }
    return out;
}

/** What a store item passes through to the Console and the MCP tool: named fields only (what the store adds later does not reach a client unseen). */
export function pickStoreItem(i: Record<string, unknown>): Record<string, unknown> {
    return storeItem(i);
}

function storeItem(i: Record<string, unknown>): Record<string, unknown> {
    const p = isObject(i.publisher) ? i.publisher : {};
    const t = isObject(i.theme) ? i.theme : undefined;
    return defined({
        shortName: STR(i.shortName, 100),
        kind: 'site-theme',
        title: STR(i.title, 200),
        description: STR(i.description, 1000),
        category: STR(i.category, 100),
        tags: strings(i.tags),
        publisher: defined({ id: STR(p.id, 200), name: STR(p.name, 200), verified: p.verified === true }),
        official: i.official === true,
        featured: i.featured === true,
        downloads: isObject(i.downloads) && typeof i.downloads.weekly === 'number' ? { weekly: i.downloads.weekly } : undefined,
        latest: STR(i.latest, 64) ?? null,
        version: STR(i.version, 64) ?? null,
        compatible: i.compatible !== false,
        reason: STR(i.reason, 300),
        updatedAt: STR(i.updatedAt, 40),
        siteThemeApi: typeof i.siteThemeApi === 'number' ? i.siteThemeApi : undefined,
        size: typeof i.size === 'number' ? i.size : undefined,
        theme: t
            ? defined({
                  id: STR(t.id, 60),
                  name: STR(t.name, 200),
                  description: STR(t.description, 1000),
                  api: typeof t.api === 'number' ? t.api : undefined,
                  engine: STR(t.engine, 40),
                  hasScripts: t.hasScripts === true,
                  schemes: schemesOfStore(t.schemes),
                  colors: isObject(t.colors) ? defined({ primary: STR(t.colors.primary, 20), background: STR(t.colors.background, 20) }) : undefined,
                  cover: STR(t.cover, 500),
                  screenshots: strings(t.screenshots, 10),
                  demo: STR(t.demo, 500),
                  counts: isObject(t.counts) ? defined({ pages: typeof t.counts.pages === 'number' ? t.counts.pages : undefined, sections: typeof t.counts.sections === 'number' ? t.counts.sections : undefined, blocks: typeof t.counts.blocks === 'number' ? t.counts.blocks : undefined }) : undefined,
                  license: STR(t.license, 100),
                  validatedBy: t.validatedBy === 'engine' ? 'engine' : 'basic',
                  scriptsReviewed: t.scriptsReviewed === true,
                  scripts: scriptsOf(t.scripts),
              })
            : undefined,
    });
}

/**
 * Whether the store's word counts for the scripts of an item on this server: the store is https, it says `theme.scriptsReviewed === true` for the version, and it lists the
 * scripts (so there are some). The install adds the last check (the files installed are exactly the listed ones); the list shows this as `willTrustScripts`.
 */
export const storeWordCounts = (httpsStore: boolean, reviewed: boolean, listed: readonly ThemeScriptHash[] | undefined): boolean => httpsStore && reviewed && !!listed && listed.length > 0;

const PICTURE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(?:png|jpe?g|webp|avif)$/i;
const MAX_PICTURE_BYTES = 2 * 1024 * 1024;
const PICTURE_CACHE_ENTRIES = 24;
/** Hosts besides the store's, the registry's and `downloadHosts` a picture may come from: the CDN the store serves its files through. */
const PICTURE_HOSTS: readonly string[] = ['cdn.jsdelivr.net'];
const lastSegment = (address: string): string => {
    try {
        return decodeURIComponent(new URL(address).pathname.split('/').pop() ?? '');
    } catch {
        return '';
    }
};

/** PNG, JPEG, WebP or AVIF by the first bytes; anything else (SVG, HTML, text) is not a picture here. */
function sniffPicture(b: Buffer): string | undefined {
    if (b.length > 12 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    if (b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp' && /^(?:avif|avis)$/.test(b.toString('latin1', 8, 12))) return 'image/avif';
    return undefined;
}

const UNCONFIRMED_DAYS = 7;
const omitUnconfirmed = (t: ThemeTrust): ThemeTrust => {
    const { unconfirmedSince, ...rest } = t;
    void unconfirmedSince;
    return rest;
};

const omitWithdrawn = (t: ThemeTrust): ThemeTrust => {
    const { withdrawnAt, ...rest } = t;
    void withdrawnAt;
    return rest;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown, max = 300): string | undefined => (typeof value === 'string' ? value.slice(0, max) : undefined);

export class SiteThemeStore {
    private readonly latest = new Map<string, { at: number; version: string | null }>();
    private readonly refreshing = new Set<string>();
    private timer: NodeJS.Timeout | undefined;
    private first: NodeJS.Timeout | undefined;
    private checking: Promise<void> | undefined;
    private mono(): number {
        return (this.o.mono ?? (() => performance.now()))();
    }
    /** Installs from the store go one at a time: one holds up to about 150 MB while it is unpacked. */
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly o: {
            api: () => PluginStoreApi | undefined;
            themes: SiteThemes;
            now: () => number;
            warn: (message: string) => void;
            /** A clock that only goes forward (milliseconds), for how long an answer is kept; a wall clock set back must not stop the refreshes. */
            mono?: () => number;
            /** The caller of what the server does by itself (withdrawing a trust). */
            system: SiteCaller;
            /** The address of the site API (`/api/v1/qd/site`): the pictures of the store's themes are sent from it. */
            prefix: string;
        },
    ) {}

    // ------------------------------------------------------------------ talking to the store

    private storeUnavailable(reason: 'not_configured' | 'unreachable', detail?: string): SiteError {
        return new SiteError(reason === 'not_configured' ? 'no Plugin store is configured on this server' : `the Plugin store cannot be reached${detail ? ` (${detail})` : ''}`, 503, undefined, 'store_unavailable', { reason });
    }

    private api(): PluginStoreApi {
        const api = this.o.api();
        if (!api) throw this.storeUnavailable('not_configured');
        return api;
    }

    /** A call to the store: any failure of the client is `store_unavailable` (503), a 404 is undefined. */
    private async ask(path: string): Promise<unknown> {
        const api = this.api();
        try {
            return await api.json(path);
        } catch (err) {
            void err;
            throw this.storeUnavailable('unreachable');
        }
    }

    // ------------------------------------------------------------------ browsing

    /**
     * `GET /themes/store?page=&size=&q=`: the store's themes, passed through (paged) and marked with what this server has of each: `installed: { version } | null` and `update: boolean`.
     */
    async list(query: Record<string, unknown>, caller: SiteCaller): Promise<{ items: Array<Record<string, unknown>>; total: number; page: number; size: number }> {
        this.o.themes.requireThemes(caller);
        const { page, size } = v.pageParams(query);
        const q = typeof query.q === 'string' ? query.q.trim().slice(0, 200) : '';
        const qs = new URLSearchParams({ kind: 'site-theme', siteThemeApi: '1', page: String(page), size: String(size), pageSize: String(size) });
        if (q) { qs.set('query', q); qs.set('q', q); }
        const body = await this.ask(`/plugins?${qs}`);
        if (!isObject(body) || !Array.isArray(body.items)) throw this.storeUnavailable('unreachable', 'unexpected answer');
        const installed = await this.o.themes.allRecords();
        const httpsStore = this.api().url.startsWith('https://');
        const items = body.items.filter(isObject).filter((i) => typeof i.name === 'string' && NPM_NAME.test(i.name)).map((i) => {
            const name = i.name as string;
            // the item of the real store has `shortName` and `theme.id` (the theme's id); a theme installed from the store under another package name is still the same theme
            const themeIds = [text(isObject(i.theme) ? i.theme.id : undefined, 40), text(i.shortName, 100)].filter((x): x is string => !!x);
            const have = installed.find((t: ThemeRecord) => t.package === name) ?? installed.find((t: ThemeRecord) => t.source === 'store' && themeIds.includes(t.id));
            const version = text(i.latest, 64) ?? text(i.version, 64);
            const info = isObject(i.theme) ? i.theme : undefined;
            const picked = storeItem(i);
            const themeInfo = isObject(i.theme) ? i.theme : undefined;
            const pics = this.pictureAddresses(name, text(i.version, 64) ?? text(i.latest, 64), themeInfo);
            if (isObject(picked.theme)) picked.theme = { ...picked.theme, ...(pics.cover ? { cover: pics.cover } : {}), screenshots: pics.screenshots };
            return { ...picked, name, willTrustScripts: storeWordCounts(httpsStore, info?.scriptsReviewed === true, scriptsOf(info?.scripts)), installed: have ? { version: have.version, id: have.id } : null, update: !!(have && version && SEMVER.test(version) && SEMVER.test(have.version) && compareVersions(version, have.version) > 0) };
        });
        return {
            items,
            total: typeof body.total === 'number' ? body.total : items.length,
            page: typeof body.page === 'number' ? body.page : page,
            size: typeof body.pageSize === 'number' ? body.pageSize : typeof body.size === 'number' ? body.size : size,
        };
    }

    // ------------------------------------------------------------------ installing

    /** What the store answers for a name (and version): where the tarball is, its integrity and who published it. */
    private async askItem(name: string, version?: string): Promise<Record<string, unknown>> {
        const qs = new URLSearchParams({ name, kind: 'site-theme', siteThemeApi: '1' });
        if (version) qs.set('version', version);
        const answer = await this.ask(`/resolve?${qs}`);
        if (answer === undefined) throw new SiteError(`the Plugin store has no theme "${name}"${version ? ` in version ${version}` : ''}`, 404, 'name', 'theme_not_found');
        const matches = isObject(answer) && Array.isArray(answer.matches) ? answer.matches.filter(isObject) : undefined;
        if (!matches) throw this.storeUnavailable('unreachable', 'unexpected answer');
        const item = matches.find((m) => m.name === name);
        if (!item || item.listed === false) throw new SiteError(`the Plugin store has no theme "${name}"${version ? ` in version ${version}` : ''}`, 404, 'name', 'theme_not_found');
        return item;
    }

    private async resolve(name: string, version?: string): Promise<{ name: string; version: string; tarball: string; integrity: string; verified: boolean; reviewed: boolean; scripts?: ThemeScriptHash[]; publisher?: string }> {
        const qs = new URLSearchParams({ name, kind: 'site-theme', siteThemeApi: '1' });
        if (version) qs.set('version', version);
        const answer = await this.ask(`/resolve?${qs}`);
        // `{ matches }`: the items of that package name or short name; the one with this package name is meant (the item is the one of `list`)
        if (answer === undefined) throw new SiteError(`the Plugin store has no theme "${name}"${version ? ` in version ${version}` : ''}`, 404, 'name', 'theme_not_found');
        const matches = isObject(answer) && Array.isArray(answer.matches) ? answer.matches.filter(isObject) : undefined;
        if (!matches) throw this.storeUnavailable('unreachable', 'unexpected answer');
        const body = matches.find((m) => m.name === name);
        if (!body) throw new SiteError(`the Plugin store has no theme "${name}"${version ? ` in version ${version}` : ''}`, 404, 'name', 'theme_not_found');
        // a version that exists but is not listed (unlisted, flagged, rejected): `{ name, version, listed: false, status }`
        if (body.listed === false) throw new SiteError(`the Plugin store does not list ${name}${version ? ` ${version}` : ''}`, 404, 'version', 'theme_not_found');
        // the store answers the newest listed version for one it does not have
        if (version && body.version !== version && body.compatible !== false) throw new SiteError(`the Plugin store has no version ${version} of the theme "${name}"`, 404, 'version', 'theme_not_found');
        const publisher = isObject(body.publisher) ? body.publisher : undefined;
        const info = isObject(body.theme) ? body.theme : undefined;
        if (body.compatible === false) throw new SiteError(`the theme "${name}" cannot be installed on this server${text(body.reason, 300) ? `: ${text(body.reason, 300)}` : ''}`, 409, undefined, 'theme_incompatible');
        const resolved = {
            name: text(body.name, 214) ?? '',
            version: text(body.version, 64) ?? '',
            tarball: text(body.tarball, 2000) ?? '',
            integrity: text(body.integrity, 200) ?? '',
            verified: publisher?.verified === true,
            // the store's review of the scripts of exactly this version; a missing field is not reviewed
            reviewed: info?.scriptsReviewed === true,
            ...(scriptsOf(info?.scripts) ? { scripts: scriptsOf(info?.scripts)! } : {}),
            ...(text(publisher?.name, 100) ? { publisher: text(publisher?.name, 100) } : {}),
        };
        if (/^sha(?:1|256|384)-/.test(resolved.integrity)) throw new SiteError(`the Plugin store lists "${name}" with a ${resolved.integrity.split('-')[0]} integrity: only sha512 can be installed`, 502, undefined, 'integrity_unsupported');
        if (resolved.name !== name || !SEMVER.test(resolved.version) || !resolved.tarball || !SHA512.test(resolved.integrity)) {
            throw new SiteError('the Plugin store answered with a theme that cannot be installed (no tarball, version or sha512 integrity, or another name)', 502, undefined, 'store_invalid');
        }
        return resolved;
    }

    /**
     * `POST /themes/store/install { name, version?, replace?, downgrade? }`: resolve, download (the resolved address only, an allowed host, size capped), verify the integrity,
     * unpack, and install through the path of an upload (`source: 'store'`, set here). The store's word about the publisher is recorded; the scripts of the theme are trusted
     * only when the store says `theme.scriptsReviewed === true` for the installed version (a missing field is false); the publisher's `verified` flag is only recorded.
     */
    async install(body: unknown, caller: SiteCaller, options: { forceReplace?: boolean } = {}): Promise<{ theme: Record<string, unknown>; created: boolean }> {
        this.o.themes.requireThemes(caller);
        const turn = this.queue.then(() => this.installNow(body, caller, options));
        this.queue = turn.catch(() => undefined);
        return turn;
    }

    private async installNow(body: unknown, caller: SiteCaller, options: { forceReplace?: boolean }): Promise<{ theme: Record<string, unknown>; created: boolean }> {
        if (!v.isObject(body)) throw new SiteError('the body must be a JSON object');
        const name = v.text(body, 'name', 214, { required: true })!;
        if (!NPM_NAME.test(name)) throw new SiteError('name must be an npm package name', 400, 'name', 'invalid_name');
        const wanted = v.text(body, 'version', 64) ?? undefined;
        if (wanted !== undefined && !SEMVER.test(wanted)) throw new SiteError('version must be x.y.z', 400, 'version', 'invalid_version');
        const resolved = await this.resolve(name, wanted ?? undefined);
        const api = this.api();
        let bytes: Uint8Array;
        try {
            bytes = await api.download(resolved.tarball, MAX_THEME_UPLOAD_BYTES);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (/too large/.test(message)) throw new SiteError(`the theme's tarball is larger than ${MAX_THEME_UPLOAD_BYTES / 1024 / 1024} MB`, 413, undefined, 'too_large');
            if (/download refused/.test(message)) throw new SiteError(`the Plugin store sent the tarball to an address this server does not download from: ${message.replace(/^download refused: /, '')}`, 502, undefined, 'download_refused');
            throw this.storeUnavailable('unreachable', 'the tarball could not be downloaded');
        }
        // before anything is unpacked
        if (api.integrity(bytes) !== resolved.integrity) throw new SiteError(`the tarball of ${name}@${resolved.version} is not the one the Plugin store described (integrity mismatch)`, 502, undefined, 'integrity_mismatch');
        const files = this.packageOf(api, bytes, name, resolved.version);
        // Trust (decided under the lock of the theme id, from the record it replaces): the store's word counts only over https, only with `scriptsReviewed` for exactly this
        // version, and only when the `js` files installed are exactly the ones the store lists (path and hash); an administrator's "yes" holds only for the same scripts, an
        // administrator's "no" until an administrator changes it.
        const httpsStore = api.url.startsWith('https://');
        const at = new Date(this.o.now()).toISOString();
        const trustFor = (previous: ThemeRecord | undefined, scripts: ThemeScriptHash[]): { trust: ThemeTrust; note?: string } => {
            const base = { verified: resolved.verified, storeReviewed: resolved.reviewed, ...(resolved.publisher ? { publisher: resolved.publisher } : {}) };
            const prev = previous?.trust;
            let note: string | undefined;
            if (prev?.givenBy === 'admin') {
                // the administrator's decision fields are kept as they are (a "no" always, a "yes" while the script hashes are equal); the store's facts are always the fresh answer's
                const decision: ThemeTrust = { trusted: prev.trusted, givenBy: 'admin', ...(prev.scripts ? { scripts: prev.scripts } : {}), ...(prev.by ? { by: prev.by } : {}), ...(prev.at ? { at: prev.at } : {}) };
                if (!prev.trusted || sameScripts(prev.scripts, scripts)) return { trust: { ...base, ...decision } };
                note = `Trust of theme "${previous!.name}" dropped: scripts changed`;
            }
            const trusted = storeWordCounts(httpsStore, resolved.reviewed, resolved.scripts) && scripts.length > 0 && sameScripts(resolved.scripts, scripts);
            // `givenBy` names who made the current decision: the store when its review made the scripts trusted; an install that ends untrusted has no decision (and no by/at: `installedBy` and `installedAt` are the theme's)
            return { trust: trusted ? { ...base, trusted, givenBy: 'store', scripts, at } : { ...base, trusted, scripts }, ...(note ? { note } : {}) };
        };
        const flagsOf = { source: 'store' as const, package: name, replace: body.replace === true || options.forceReplace === true, downgrade: body.downgrade === true, trustFor };
        const done = await this.o.themes.installPackage(files, caller, flagsOf);
        return { theme: { ...done.theme, store: { name, version: resolved.version, verified: resolved.verified, reviewed: resolved.reviewed, trusted: done.theme.trusted === true } }, created: done.created };
    }

    /** The files of a verified tarball as a theme package: refuses an archive that is not a theme or has a path that could leave its folder. */
    private packageOf(api: PluginStoreApi, bytes: Uint8Array, name: string, version: string): PackageFile[] {
        let unpacked: { root: string; files: Map<string, Buffer> };
        try {
            unpacked = api.unpack(bytes, MAX_UNPACKED_BYTES);
        } catch (err) {
            const code = (err as { code?: unknown }).code;
            if (code === 'too_large') throw new SiteError(`the theme's tarball is larger than ${MAX_UNPACKED_BYTES / 1024 / 1024} MB unpacked`, 413, undefined, 'too_large');
            throw new SiteError(`the tarball of ${name} cannot be read${typeof code === 'string' ? ` (${code})` : ''}: ${err instanceof Error ? err.message.slice(0, 200) : 'invalid tarball'}`, 400, undefined, 'invalid_package');
        }
        // the engine's own limit (twice, as its folder reader) is checked later; this one keeps a tarball of countless tiny files from being copied first
        if (unpacked.files.size > PACKAGE_LIMITS.files * 2) throw new SiteError(`the tarball of ${name} holds too many files`, 400, undefined, 'invalid_package');
        const files: PackageFile[] = [];
        for (const [path, content] of unpacked.files) {
            if (path.startsWith('/') || path.includes('\\') || path.includes('\0') || path.split('/').some((s) => s === '..' || s === '.' || s === '')) {
                throw new SiteError(`the tarball of ${name} has a path that is not allowed: ${path.slice(0, 100)}`, 400, undefined, 'invalid_package');
            }
            if (NOT_PART_OF_A_THEME.some((re) => re.test(path))) continue;
            files.push({ path, content: new Uint8Array(content) });
        }
        const pkg = files.find((f) => f.path === 'package.json');
        let json: { version?: unknown; qodalis?: { kind?: unknown } } | undefined;
        try {
            json = pkg ? (JSON.parse(Buffer.from(pkg.content as Uint8Array).toString('utf8').replace(/^\uFEFF/, '')) as typeof json) : undefined;
        } catch {
            json = undefined;
        }
        if (!files.some((f) => f.path === 'theme.json') || json?.qodalis?.kind !== 'site-theme') throw new SiteError(`${name} is not a site theme package (it needs theme.json and "qodalis": { "kind": "site-theme" } in package.json)`, 400, undefined, 'not_a_theme');
        if (json.version !== version) throw new SiteError(`the tarball is version ${String(json.version)}, not ${version}`, 502, undefined, 'integrity_mismatch');
        return files;
    }

    // ------------------------------------------------------------------ pictures

    private readonly pictures = new Map<string, { bytes: Buffer; type: string }>();

    /**
     * `GET /themes/store/pictures?name=<package>&version=<v>&file=cover|<screenshot name>`: a picture of a store theme, fetched by the server (the Console's own policy lets
     * a page show only pictures from the server itself). The address is the one in the store's answer for that theme, never one the client names; the download has the guards of
     * every download here (the store's host, jsDelivr and `downloadHosts`, checked redirects, no private address) and at most 2 MB; only what the first bytes say is a PNG, JPEG,
     * WebP or AVIF is sent (never SVG). A small cache keeps the last ones.
     */
    async picture(query: Record<string, unknown>, caller: SiteCaller): Promise<{ bytes: Buffer; type: string }> {
        this.o.themes.requireRead(caller);
        const name = typeof query.name === 'string' ? query.name : '';
        const version = typeof query.version === 'string' && query.version ? query.version : undefined;
        const file = typeof query.file === 'string' ? query.file : '';
        if (!NPM_NAME.test(name)) throw new SiteError('name must be an npm package name', 400, 'name', 'invalid_name');
        if (version !== undefined && !SEMVER.test(version)) throw new SiteError('version must be x.y.z', 400, 'version', 'invalid_version');
        if (file !== 'cover' && !PICTURE_FILE.test(file)) throw new SiteError('file must be cover or the name of a screenshot', 400, 'file', 'invalid_file');
        const key = `${name}\n${version ?? ''}\n${file}`;
        const kept = this.pictures.get(key);
        if (kept) return kept;
        const item = await this.askItem(name, version);
        // only the item that was asked for: the store answers the newest version for one it does not have, and an unknown version has no pictures. An item that is not compatible
        // with this server has no `version` (its `latest` is what the list shows), so its pictures are those of `latest`.
        const itemVersion = typeof item.version === 'string' ? item.version : item.compatible === false && typeof item.latest === 'string' ? item.latest : undefined;
        if (version !== undefined && itemVersion !== version) throw new SiteError('the Plugin store has no such picture', 404, 'file', 'picture_not_found');
        const info = item.theme;
        const theme = isObject(info) ? info : undefined;
        const address = file === 'cover' ? text(theme?.cover, 2000) : (Array.isArray(theme?.screenshots) ? theme.screenshots : []).filter((x): x is string => typeof x === 'string').find((x) => lastSegment(x) === file);
        if (!address) throw new SiteError('the Plugin store has no such picture', 404, 'file', 'picture_not_found');
        let bytes: Uint8Array;
        try {
            bytes = await this.api().download(address, MAX_PICTURE_BYTES, { extraHosts: PICTURE_HOSTS });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (/too large/.test(message)) throw new SiteError('the picture is larger than 2 MB', 413, undefined, 'too_large');
            if (/download refused/.test(message)) throw new SiteError('the Plugin store sent this picture to an address this server does not download from', 502, undefined, 'download_refused');
            throw this.storeUnavailable('unreachable', 'the picture could not be downloaded');
        }
        const buffer = Buffer.from(bytes);
        const type = sniffPicture(buffer);
        if (!type) throw new SiteError('the file is not a PNG, JPEG, WebP or AVIF picture', 415, undefined, 'not_an_image');
        if (this.pictures.size >= PICTURE_CACHE_ENTRIES) this.pictures.delete(this.pictures.keys().next().value as string);
        this.pictures.set(key, { bytes: buffer, type });
        return { bytes: buffer, type };
    }

    /** The addresses of a store item's pictures on this server (the store's own addresses never reach the client). */
    private pictureAddresses(name: string, version: string | undefined, theme: Record<string, unknown> | undefined): { cover?: string; screenshots: string[] } {
        const address = (file: string) => `${this.o.prefix}/themes/store/pictures?${new URLSearchParams({ name, ...(version ? { version } : {}), file })}`;
        const shots = (Array.isArray(theme?.screenshots) ? theme.screenshots : []).filter((x): x is string => typeof x === 'string').map(lastSegment).filter((f) => PICTURE_FILE.test(f) && f !== 'cover');
        return { ...(typeof theme?.cover === 'string' && theme.cover ? { cover: address('cover') } : {}), screenshots: [...new Set(shots)].slice(0, 10).map(address) };
    }

    // ------------------------------------------------------------------ updates

    /** The newest version the store has of a store theme, from what was kept (never waits for the store); a refresh starts when it is old. */
    peekUpdate(theme: ThemeRecord): { version: string } | null {
        if (theme.source !== 'store' || !theme.package) return null;
        const kept = this.latest.get(theme.package);
        if (!kept || this.mono() - kept.at > UPDATE_TTL_MS) this.refresh(theme);
        return kept?.version && SEMVER.test(kept.version) && SEMVER.test(theme.version) && compareVersions(kept.version, theme.version) > 0 ? { version: kept.version } : null;
    }

    private refresh(theme: ThemeRecord): void {
        const name = theme.package!;
        if (this.refreshing.has(name) || !this.o.api()) return;
        this.refreshing.add(name);
        void (async () => {
            try {
                this.latest.set(name, { at: this.mono(), version: (await this.resolve(name)).version });
            } catch (err) {
                // remembered as "nothing known" for the interval, so a store that is down is not asked at every listing
                this.latest.set(name, { at: this.mono(), version: this.latest.get(name)?.version ?? null });
                if (!(err instanceof SiteError && err.code === 'store_unavailable')) this.o.warn(`site: looking for an update of the theme ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        })().finally(() => this.refreshing.delete(name));
    }

    // ------------------------------------------------------------------ trust the store gave

    /**
     * Starts the check of store trust: once when the themes are ready, then every 10 minutes (a timer that does not keep the process alive), whether or not anyone opens the
     * Console. `stop()` ends it.
     */
    start(ready: Promise<void>, intervalMs = UPDATE_TTL_MS): void {
        this.stop();
        this.first = setTimeout(() => void ready.then(() => this.checkTrust()).catch(() => undefined), 0);
        this.first.unref();
        this.timer = setInterval(() => void this.checkTrust().catch(() => undefined), intervalMs);
        this.timer.unref();
    }

    stop(): void {
        if (this.first) clearTimeout(this.first);
        if (this.timer) clearInterval(this.timer);
        this.first = this.timer = undefined;
    }

    /**
     * Asks the store about every installed theme whose trust is the store's word (given, or withdrawn by it) and moves it between the states below. One check runs at a time.
     */
    checkTrust(): Promise<void> {
        this.checking ??= (async () => {
            if (!this.o.api()) return;
            for (const theme of await this.o.themes.allRecords()) {
                if (theme.source !== 'store' || !theme.trust || theme.trust.givenBy === 'admin' || !theme.package) continue;
                await this.recheckTrust(theme).catch((err) => this.o.warn(`site: checking the trust of the theme ${theme.id} failed: ${err instanceof Error ? err.message : String(err)}`));
            }
        })().finally(() => {
            this.checking = undefined;
        });
        return this.checking;
    }

    /**
     * What the store's answer to `/resolve?version=<installed>` says of a store theme:
     * - `negative`: the item of this package and version says it is not listed, not offered, another version, `scriptsReviewed` is not true, or other scripts than the installed ones;
     * - `positive`: that item is listed, reviewed, and lists exactly the installed scripts;
     * - `unknown`: nothing definite (a 404, an empty list, another package, a shape this server does not know). A failure to reach the store is not an answer at all.
     */
    private judge(answer: unknown, theme: ThemeRecord): { is: 'positive' } | { is: 'negative' | 'unknown'; why: string } {
        if (answer === undefined) return { is: 'unknown', why: 'the Plugin store answered "not found"' };
        if (!isObject(answer) || !Array.isArray(answer.matches)) return { is: 'unknown', why: 'the Plugin store answered in a shape this server does not know' };
        const item = answer.matches.filter(isObject).find((m) => m.name === theme.package);
        if (!item) return { is: 'unknown', why: 'the Plugin store has no item of this package in its answer' };
        if (item.listed === false) return { is: 'negative', why: `the Plugin store no longer lists this version (${text(item.status, 40) ?? 'not listed'})` };
        if (item.compatible === false) return { is: 'negative', why: `the Plugin store does not offer this version (${text(item.reason, 200) ?? 'not compatible'})` };
        if (item.version !== theme.version) return { is: 'negative', why: 'the Plugin store answered another version' };
        const info = isObject(item.theme) ? item.theme : undefined;
        if (info?.scriptsReviewed !== true) return { is: 'negative', why: 'the Plugin store no longer says its scripts are reviewed' };
        if (!sameScripts(scriptsOf(info.scripts), theme.trust?.scripts)) return { is: 'negative', why: 'the scripts the Plugin store lists are not the ones installed' };
        return { is: 'positive' };
    }

    /**
     * The states of the store's word about a theme. Trusted: a definite negative withdraws at once; a positive keeps it (and clears `unconfirmedSince`); only "I do not know"
     * answers keep it too, noting since when (`unconfirmedSince`), and withdraw it after 7 days of nothing else. Withdrawn by the store: a positive answer (https store,
     * the installed scripts exactly) gives it back. A failure to reach the store (the network, a 5xx) changes nothing and resets nothing. An administrator's decision is
     * never touched (those records are not looked at). Every transition is audited.
     */
    private async recheckTrust(theme: ThemeRecord): Promise<void> {
        const qs = new URLSearchParams({ name: theme.package!, kind: 'site-theme', siteThemeApi: '1', version: theme.version });
        let answer: unknown;
        try {
            answer = await this.api().json(`/resolve?${qs}`);
        } catch {
            return;
        }
        const verdict = this.judge(answer, theme);
        const httpsStore = this.api().url.startsWith('https://');
        const now = new Date(this.o.now()).toISOString();
        const checked = { version: theme.version, integrity: theme.integrity };
        const system = this.o.system;
        const change = (f: Parameters<SiteThemes['changeStoreTrust']>[2]) => this.o.themes.changeStoreTrust(theme.id, checked, f, system);
        const trust = theme.trust!;
        if (trust.trusted) {
            if (verdict.is === 'positive') {
                if (trust.unconfirmedSince) await change((t) => (t.trusted && t.unconfirmedSince ? { trust: { ...omitUnconfirmed(t) }, note: 'the Plugin store confirmed it again' } : undefined));
            } else if (verdict.is === 'negative') {
                await change((t) => (t.trusted ? { trust: { ...omitUnconfirmed(t), trusted: false, givenBy: 'store', storeReviewed: false, withdrawnAt: now, at: now }, note: `withdrawn: ${verdict.why}` } : undefined));
            } else if (!trust.unconfirmedSince) {
                await change((t) => (t.trusted && !t.unconfirmedSince ? { trust: { ...t, unconfirmedSince: now }, note: `the Plugin store cannot confirm it (${verdict.why}); kept for ${UNCONFIRMED_DAYS} days` } : undefined));
            } else if (new Date(now).getTime() - new Date(trust.unconfirmedSince).getTime() >= UNCONFIRMED_DAYS * 86_400_000) {
                await change((t) => (t.trusted && t.unconfirmedSince ? { trust: { ...omitUnconfirmed(t), trusted: false, givenBy: 'store', storeReviewed: false, withdrawnAt: now, at: now }, note: `withdrawn: the Plugin store could not confirm it for ${UNCONFIRMED_DAYS} days (${verdict.why})` } : undefined));
            }
        } else if (verdict.is === 'positive' && httpsStore) {
            await change((t) => (!t.trusted && t.scripts && t.scripts.length > 0 ? { trust: { ...omitWithdrawn(omitUnconfirmed(t)), trusted: true, givenBy: 'store', storeReviewed: true, at: now }, note: t.withdrawnAt ? 'given back: the Plugin store lists and reviews exactly the installed scripts' : 'granted: the Plugin store lists and reviews exactly the installed scripts' } : undefined));
        }
    }

    /** `POST /themes/{id}/update`: installs the newest version the store has of a theme that came from it (a version it already has is `updated: false`). */
    async update(id: string, caller: SiteCaller): Promise<Record<string, unknown>> {
        this.o.themes.requireThemes(caller);
        const record = await this.o.themes.record(id);
        if (record.source !== 'store' || !record.package) throw new SiteError(`the theme "${id}" did not come from the Plugin store`, 409, undefined, 'not_a_store_theme');
        const newest = await this.resolve(record.package);
        this.latest.set(record.package, { at: this.mono(), version: newest.version });
        if (compareVersions(newest.version, record.version) <= 0) return { updated: false, version: record.version, latest: newest.version };
        const done = await this.install({ name: record.package, version: newest.version }, caller, { forceReplace: true });
        return { updated: true, previousVersion: record.version, ...done.theme };
    }
}

export const THEME_STORE_PERMISSION = SitePermissions.Themes;
