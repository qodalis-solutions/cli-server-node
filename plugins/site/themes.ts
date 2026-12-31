/**
 * Installed themes: install (upload), check, list, show, files, download and remove. Spec: `2026-12-30-site-themes-design.md`; the rules the ports copy are in
 * "Themes rules" of CHOICES.md. A theme is a data package (a `.zip` of `theme.json`, styles, fonts, templates, pages ...) that the engine reads and checks; the
 * plugin stores the files and the packed file, never runs anything of it.
 */
import { createHash } from 'crypto';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { baseTheme, readThemePackage, sha256Hex, type BundleTheme, type PackageFile, type PackageIssue, type ThemeManifest } from '@qodalis/site-engine';
import { readArchive, writeArchive } from './theme-archive';
import { isReservedAddress, reservedTargets } from './theme-apply';
import { isTrustedTheme, type ThemeScriptHash, type ThemeTrust, SiteError, SitePermissions, StoreConflictError, type ThemeFileRecord, type ThemeRecord, type ThemeSource } from './model';
import * as v from './validation';
import type { SiteStore } from './store';
import type { SiteCaller } from './service';

/** The built-in look: no files, never removed, never stored. */
export const BASE_THEME_ID = 'base';
/** Ids a theme cannot take: `GET /themes/store`, `/themes/check` and `/themes/upload` are routes before `/themes/{id}`. */
export const RESERVED_THEME_IDS: ReadonlySet<string> = new Set(['store', 'check', 'upload']);
export const THEME_ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
/** The most a packed theme may be (the engine's limit, 20 MB); the upload route reads at most this. */
export const MAX_THEME_UPLOAD_BYTES = 20 * 1024 * 1024;

/** What the server does with the scripts of a theme (setting `themeScripts`). */
export type ThemeScriptsMode = 'allow' | 'official' | 'deny';

/**
 * A package's JSON file as the package reader decodes it: UTF-8 that must be valid (a lone surrogate or a bad byte is an error), and one leading byte-order mark is dropped.
 * Returns undefined when it is not readable JSON: a caller refuses then, it never skips the file.
 */
export function packageJson(content: Uint8Array | string): unknown | undefined {
    try {
        const text = typeof content === 'string' ? content : new TextDecoder('utf-8', { fatal: true }).decode(content);
        return JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
        return undefined;
    }
}

/** Folders of a package whose files may be sent to a browser (the Console's preview, a published site); nothing else of a package is ever served. */
const SERVED_FOLDERS = ['screenshots/', 'assets/', 'fonts/', 'css/', 'js/'];
export const isServedThemePath = (path: string): boolean => SERVED_FOLDERS.some((f) => path.startsWith(f)) && !path.includes('..');

const CONTENT_TYPES: Record<string, string> = {
    json: 'application/json', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', html: 'text/html; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg',
    jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif', gif: 'image/gif', woff2: 'font/woff2', md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8',
};
/** The content type a package file is sent with, by its extension (never by what the file claims). */
export function themeContentType(path: string): string {
    const dot = path.lastIndexOf('.');
    return (dot > path.lastIndexOf('/') && CONTENT_TYPES[path.slice(dot + 1).toLowerCase()]) || 'application/octet-stream';
}

/** Semantic version precedence (`1.2.3`, `1.2.3-rc.1`; build metadata ignored): negative when `a` is lower than `b`. */
export function compareVersions(a: string, b: string): number {
    const parse = (s: string) => {
        const [core, pre = ''] = s.split('+')[0].split(/-(.*)/s);
        return { nums: core.split('.').map((n) => Number(n) || 0), pre: pre ? pre.split('.') : [] };
    };
    const x = parse(a);
    const y = parse(b);
    for (let i = 0; i < 3; i++) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) < (y.nums[i] ?? 0) ? -1 : 1;
    if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
    for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
        const p = x.pre[i];
        const q = y.pre[i];
        if (p === undefined) return -1;
        if (q === undefined) return 1;
        const pn = /^\d+$/.test(p);
        const qn = /^\d+$/.test(q);
        if (pn && qn) {
            if (Number(p) !== Number(q)) return Number(p) < Number(q) ? -1 : 1;
        } else if (pn !== qn) return pn ? -1 : 1;
        else if (p !== q) return p < q ? -1 : 1;
    }
    return 0;
}

export interface SiteThemesOptions {
    /** Whether a block pack is registered with this id (a theme cannot take it). */
    hasPack?: (id: string) => boolean;
    /** The newest version the Plugin store has of a theme that came from it (kept, never waits). */
    updateOf?: (theme: ThemeRecord) => { version: string } | null;
    store: SiteStore;
    require(caller: SiteCaller, permission: string): void;
    audit(event: string, caller: SiteCaller, target: string, details: string, properties?: Record<string, unknown>): Promise<void>;
    locked<T>(key: string, fn: () => Promise<T>): Promise<T>;
    now(): Date;
    scripts(): ThemeScriptsMode;
    /** The route prefix the cover and file addresses of an item start with. */
    prefix: string;
    /** The first path segments this server answers itself besides the fixed ones: the mounts, Console and public prefixes of the other plugins (`server.mounts`). */
    reservedSegments(): string[];
    /** Raises a server event (`site:theme-installed`, `site:theme-removed`); a failure is the host's to log. */
    emit(type: string, data: Record<string, unknown>): Promise<void>;
}

export interface InstallFlags {
    replace?: boolean;
    downgrade?: boolean;
    /** No audit entry (the install of the bundled themes at start is not a person's action). */
    silent?: boolean;
    source?: ThemeSource;
    /** The npm name of a package from the Plugin store. */
    package?: string | null;
    /** The caller already holds the lock of this theme id (the reinstall of a bundled theme inside `remove`). */
    held?: boolean;
    /** What the Plugin store said of the publisher and whether the scripts are trusted (a store install). */
    trust?: ThemeTrust;
    /**
     * Decides the trust of a store install from the record it replaces (read under the lock of the theme id) and the scripts it installs; the audit note is written when
     * a decision was dropped. Takes the place of `trust` for a store install.
     */
    trustFor?: (previous: ThemeRecord | undefined, scripts: ThemeScriptHash[]) => { trust: ThemeTrust; note?: string };
}

/** The script files of a package (the manifest's `js` and every file under `js/`) with their hashes, sorted by path: what a script trust is for. */
export function themeScripts(manifestJs: readonly string[] | undefined, files: ReadonlyArray<{ path: string; hash: string }>): ThemeScriptHash[] {
    const named = new Set(manifestJs ?? []);
    return files.filter((f) => named.has(f.path) || f.path.startsWith('js/')).map((f) => ({ path: f.path, sha256: f.hash })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export const sameScripts = (a: readonly ThemeScriptHash[] | undefined, b: readonly ThemeScriptHash[] | undefined): boolean => {
    if (!a || !b || a.length !== b.length) return false;
    const key = (x: ThemeScriptHash) => `${x.path}\0${x.sha256}`;
    const left = new Set(a.map(key));
    const right = new Set(b.map(key));
    // equal as sets in both directions, and no entry twice on either side (a list with a repeated entry is not the other list)
    return left.size === a.length && right.size === b.length && [...left].every((k) => right.has(k)) && [...right].every((k) => left.has(k));
};


export interface ThemeCheckResult {
    ok: boolean;
    manifest: ThemeManifest | null;
    errors: PackageIssue[];
    warnings: PackageIssue[];
    /** The installed theme this file would replace (same id). */
    replaces?: { id: string; version: string; source: ThemeSource; usedBy: number };
}

/** A theme shipped in the plugin's package: read and checked once, installed on start when the server has none or an older one. */
interface BundledTheme {
    manifest: ThemeManifest;
    files: PackageFile[];
    bytes: Buffer;
    warnings: PackageIssue[];
}
const START_CALLER: SiteCaller = { name: undefined, signedIn: false, can: () => true };

/** Where the packed bundled themes are by default: `bundled-themes` next to the plugin's sources (`dist/..`), made by `npm run pack-themes`. */
export function defaultBundledThemesDir(from: string): string | undefined {
    return [join(from, 'bundled-themes'), join(from, '..', 'bundled-themes')].find((d) => existsSync(d));
}

const issue = (i: PackageIssue) => ({ path: i.path, code: i.code, message: i.message, ...(i.field ? { field: i.field } : {}), ...(i.line ? { line: i.line } : {}) });
const bytesOf = (c: Uint8Array | string): Buffer => (typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));

/** The trust record as the routes show it: only the fields that are set (nothing is sent as null). */
const trustView = (t: ThemeTrust): Record<string, unknown> => Object.fromEntries(['givenBy', 'unconfirmedSince', 'withdrawnAt', 'publisher', 'verified', 'storeReviewed', 'by', 'at'].map((k) => [k, (t as unknown as Record<string, unknown>)[k]]).filter(([, x]) => x !== undefined && x !== null));

export class SiteThemes {
    constructor(private readonly o: SiteThemesOptions) {}

    /** The ids of the installed themes, kept in memory so the block packs can check theirs without waiting (filled when the bundled themes are done, and on every install and removal). */
    readonly knownIds = new Set<string>();
    /** The ids of the themes packaged with the server (from the file names), known before they are installed. */
    private readonly bundledIds = new Set<string>();

    /** Resolves when the bundled themes are installed (every read waits for it); never rejects. */
    private starting: Promise<void> = Promise.resolve();
    private readonly bundled = new Map<string, BundledTheme>();

    /** The bundled themes are installed (a start is pending, or none). */
    whenReady(): Promise<void> {
        return this.starting;
    }

    /**
     * Reads the packed themes of `dir` (`<id>-<version>.zip`) and installs each one that the server does not have, or has in an older version, with source `bundled`
     * (an upload of the same or a newer version stays). A file that is not a valid theme, or a theme that fails to install, is logged and skipped: the server always starts.
     */
    startBundled(dir: string | undefined, afterStore: Promise<void>, warn: (message: string) => void, problem?: (message: string) => void): Promise<void> {
        // The ids of the bundled themes are taken before anything else can register: they are in the names of the packaged files (`<id>-<version>.zip`), so a block pack cannot
        // take one while the themes are still being installed
        if (dir && existsSync(dir)) {
            for (const name of readdirSync(dir)) {
                const m = /^([a-z][a-z0-9-]{1,39})-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.zip$/.exec(name);
                if (m) {
                    this.bundledIds.add(m[1]);
                    this.knownIds.add(m[1]);
                }
            }
        }
        this.starting = (async () => {
            try {
                await afterStore;
                if (!dir || !existsSync(dir)) return;
                for (const name of readdirSync(dir).filter((f) => f.endsWith('.zip')).sort()) {
                    try {
                        const bytes = readFileSync(join(dir, name));
                        const { files, manifest, errors, warnings } = this.evaluate(bytes);
                        if (errors.length || !manifest) throw new Error(errors[0]?.message ?? 'no theme.json');
                        this.bundled.set(manifest.id, { manifest, files, bytes, warnings });
                    } catch (err) {
                        warn(`site: the bundled theme ${name} is not valid and was left out: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
                for (const [id, b] of this.bundled) {
                    try {
                        const installed = await this.store.getTheme(id);
                        if (installed && compareVersions(installed.version, b.manifest.version) >= 0) continue;
                        await this.install(b.manifest, b.files, b.bytes, START_CALLER, { source: 'bundled', replace: true, downgrade: true, silent: true });
                    } catch (err) {
                        // another copy of the server installed it at the same moment (409), or the store failed: the next start tries again. A bundled theme that cannot be installed
                        // for any other reason (its id taken by a block pack, say) is an error, in the log and in the health list, never silent.
                        const sameMoment = err instanceof SiteError && err.status === 409 && err.code !== 'pack_id';
                        if (!sameMoment) {
                            const message = `site: installing the bundled theme ${id} failed: ${err instanceof Error ? err.message : String(err)}`;
                            warn(message);
                            problem?.(message);
                        }
                    }
                }
            } catch (err) {
                warn(`site: the bundled themes were not installed: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
                try {
                    for (const t of await this.store.allThemes()) this.knownIds.add(t.id);
                } catch {
                    // the store failed: the ids are added as themes are installed
                }
            }
        })();
        return this.starting;
    }

    private get store() {
        return this.o.store;
    }

    // ------------------------------------------------------------------ reading a package

    /** Reads and checks a packed theme. A file that is not a zip is an error of the package (code from the engine), never an exception, so `check` can show it. */
    private evaluate(bytes: Uint8Array): { files: PackageFile[]; manifest: ThemeManifest | null; errors: PackageIssue[]; warnings: PackageIssue[] } {
        let archive: { files: PackageFile[]; packedSize: number };
        try {
            archive = readArchive(bytes);
        } catch (err) {
            if (err instanceof SiteError) return { files: [], manifest: null, errors: [{ path: '', code: err.code, message: err.message }], warnings: [] };
            throw err;
        }
        const result = readThemePackage(archive.files, { packedSize: archive.packedSize });
        const reservedId: PackageIssue[] = result.manifest && RESERVED_THEME_IDS.has(result.manifest.id) ? [{ path: 'theme.json', code: 'reserved_id', field: 'id', message: `The id "${result.manifest.id}" is reserved by the server (a route of /themes has it)` }] : [];
        const errors = result.errors.length ? [...result.errors, ...reservedId] : [...this.reservedProblems(archive.files), ...reservedId];
        return { files: archive.files, manifest: result.manifest, errors, warnings: result.warnings };
    }

    /** A page of a theme whose address, or a link in a page, part or section whose target, is under a prefix the server answers itself (`/api`, `/ws`, `/qd`, `/assets`) is an error of the package (`reserved_address`). */
    private reservedProblems(files: PackageFile[]): PackageIssue[] {
        const problems: PackageIssue[] = [];
        const extra = this.o.reservedSegments();
        for (const f of files) {
            if (!/^(pages|parts|sections)\/[^/]+\.json$/.test(f.path)) continue;
            const json: any = packageJson(f.content);
            // the package reader accepted this file, so a file that does not read here is a disagreement: it is refused, never skipped
            if (json === undefined) {
                problems.push({ path: f.path, code: 'reserved_address', message: 'The file cannot be read as JSON, so its addresses cannot be checked' });
                continue;
            }
            if (f.path.startsWith('pages/') && typeof json?.slug === 'string' && isReservedAddress(`/${json.slug.replace(/^\//, '')}`, extra)) {
                problems.push({ path: f.path, code: 'reserved_address', field: 'slug', message: `The page address "${json.slug}" is under a prefix this server answers itself (/api, /ws, /qd, /assets or a mount of another plugin).` } as PackageIssue);
            }
            for (const url of reservedTargets(json, [], extra)) problems.push({ path: f.path, code: 'reserved_address', message: `A link goes to "${url}", which is under a prefix this server answers itself (/api, /ws, /qd, /assets).` } as PackageIssue);
        }
        return problems;
    }

    /** The bytes of an upload: present, and not over the limit the multipart reader enforced (its error is mapped by the controller). */
    private bytesOfUpload(file: { buffer: Buffer } | undefined): Buffer {
        if (!file) throw new SiteError('file is required: send the theme package as the multipart field "file"', 400, 'file', 'required');
        return file.buffer;
    }

    /** What an upload of this package would replace, with the rule that decides whether it may (the 409s of the upload). */
    private async conflictOf(manifest: ThemeManifest, flags: InstallFlags, integrity: string): Promise<{ installed?: ThemeRecord; refusal?: SiteError; same?: boolean }> {
        const installed = await this.store.getTheme(manifest.id);
        if (!installed) return {};
        const info = { installed: { id: installed.id, version: installed.version, source: installed.source } };
        if (!flags.replace) return { installed, refusal: new SiteError(`the theme "${installed.id}" is installed (version ${installed.version}); send replace=1 to replace it`, 409, 'id', 'theme_exists', info) };
        const order = compareVersions(manifest.version, installed.version);
        const lower = order < 0;
        // The bundled copy of an id is a floor for everything but the bundled install itself: no chain of replacements (a newer upload, then an older one) brings the id below it
        const floor = flags.source === 'bundled' ? undefined : this.bundled.get(manifest.id);
        if (floor && compareVersions(manifest.version, floor.manifest.version) <= 0) {
            return { installed, refusal: new SiteError(`the theme "${installed.id}" is bundled with the server (version ${floor.manifest.version}); only a newer version can replace it`, 409, 'version', 'theme_builtin', info) };
        }
        if (flags.source !== 'bundled') {
            // A package of the same id and version is the same package: the same bytes are a no-op, other bytes need a new version number
            if (order === 0 && installed.integrity === integrity) return { installed, same: true };
            // Only a newer version replaces a bundled theme (and removing the upload brings the bundled copy back)
            if (installed.source === 'bundled' && order <= 0) return { installed, refusal: new SiteError(`the theme "${installed.id}" is bundled with the server (version ${installed.version}); only a newer version can replace it`, 409, 'version', 'theme_builtin', info) };
            if (order === 0) return { installed, refusal: new SiteError(`the theme "${installed.id}" ${installed.version} is installed with other contents: give the package a new version number`, 409, 'version', 'theme_version_exists', info) };
        }
        if (lower && installed.source === 'bundled') return { installed, refusal: new SiteError(`the theme "${installed.id}" is bundled with the server (version ${installed.version}); an older version cannot replace it`, 409, 'version', 'theme_builtin', info) };
        if (lower && !flags.downgrade) return { installed, refusal: new SiteError(`the installed version ${installed.version} is newer than ${manifest.version}; send downgrade=1 to install the older one`, 409, 'version', 'theme_newer', info) };
        return { installed };
    }

    // ------------------------------------------------------------------ routes

    /** `POST /themes/check`: reads and checks a file, installs nothing. A bad package is an answer (`ok: false`), not an error. */
    async check(file: { buffer: Buffer } | undefined, caller: SiteCaller, flags: InstallFlags = {}): Promise<ThemeCheckResult> {
        this.o.require(caller, SitePermissions.Themes);
        await this.starting;
        const bytes = this.bytesOfUpload(file);
        const { manifest, errors, warnings } = this.evaluate(bytes);
        const result: ThemeCheckResult = { ok: errors.length === 0, manifest, errors: errors.map(issue), warnings: warnings.map(issue) };
        if (manifest && typeof manifest.id === 'string' && THEME_ID_PATTERN.test(manifest.id)) {
            const installed = await this.store.getTheme(manifest.id);
            if (installed) result.replaces = { id: installed.id, version: installed.version, source: installed.source, usedBy: (await this.store.sitesUsingTheme(installed.id)).length };
        }
        void flags;
        return result;
    }

    /** `POST /themes/upload`: installs, or with `replace` updates, a theme. 201 for a new theme, 200 for a replaced one. */
    async upload(file: { buffer: Buffer } | undefined, caller: SiteCaller, flags: InstallFlags = {}): Promise<{ theme: Record<string, unknown>; created: boolean }> {
        this.o.require(caller, SitePermissions.Themes);
        await this.starting;
        const bytes = this.bytesOfUpload(file);
        const { files, manifest, errors, warnings } = this.evaluate(bytes);
        if (errors.length || !manifest) {
            throw new SiteError(`the theme package is not valid (${errors.length} problem${errors.length === 1 ? '' : 's'}): ${errors[0]?.message ?? 'no theme.json'}`, 400, 'file', 'invalid_package', { errors: errors.map(issue), warnings: warnings.map(issue) });
        }
        return this.install(manifest, files, bytes, caller, { ...flags, source: 'upload' }, warnings);
    }

    /** Packs files made by the server (an export of a site), reads them back through the same checks as an upload and installs them: a package that fails is 409 `export_invalid`. */
    async installPackage(files: PackageFile[], caller: SiteCaller, flags: InstallFlags): Promise<{ theme: Record<string, unknown>; created: boolean }> {
        await this.starting;
        const bytes = writeArchive(files);
        const read = this.evaluate(bytes);
        if (read.errors.length || !read.manifest) {
            throw new SiteError(`the theme ${flags.source === 'store' ? 'package from the Plugin store' : 'made from the site'} is not valid (${read.errors.length} problem${read.errors.length === 1 ? '' : 's'}): ${read.errors[0]?.message ?? 'no theme.json'}`, 409, undefined, 'export_invalid', { errors: read.errors.map(issue), warnings: read.warnings.map(issue) });
        }
        return this.install(read.manifest, read.files, bytes, caller, flags, read.warnings);
    }

    /** Stores a checked package. Also used by the export of a site and by the bundled themes. */
    async install(manifest: ThemeManifest, files: PackageFile[], packed: Uint8Array, caller: SiteCaller, flags: InstallFlags, warnings: PackageIssue[] = []): Promise<{ theme: Record<string, unknown>; created: boolean }> {
        if (RESERVED_THEME_IDS.has(manifest.id)) throw new SiteError(`the id "${manifest.id}" is reserved by the server`, 400, 'id', 'reserved_id');
        if (this.o.hasPack?.(manifest.id)) throw new SiteError(`the id "${manifest.id}" is taken by a block pack of a plugin: a theme cannot have it`, 409, undefined, 'pack_id');
        const source = flags.source ?? 'upload';
        const stored: ThemeFileRecord[] = files.map((f) => {
            const data = bytesOf(f.content);
            return { path: f.path, contentType: themeContentType(f.path), size: data.length, hash: sha256Hex(data), content: data.toString('base64') };
        });
        const packedBuffer = Buffer.from(packed);
        const record: ThemeRecord = {
            id: manifest.id, version: manifest.version, name: manifest.name, author: manifest.author, description: manifest.description, source, package: flags.package ?? null,
            integrity: `sha512-${createHash('sha512').update(packedBuffer).digest('base64')}`, manifest, hasScripts: (manifest.js ?? []).length > 0, size: packedBuffer.length,
            installedAt: this.o.now().toISOString(), installedBy: caller.name ?? null,
            ...(flags.trust ? { trust: flags.trust } : {}),
        };
        const scripts = themeScripts(manifest.js, stored);
        let trustNote: string | undefined;
        const { created, previous, same } = await (flags.held ? (fn: () => Promise<any>) => fn() : (fn: () => Promise<any>) => this.o.locked(`theme:${manifest.id}`, fn))(async () => {
            const { installed, refusal, same } = await this.conflictOf(manifest, flags, record.integrity);
            if (refusal) throw refusal;
            if (flags.trustFor) {
                const decided = flags.trustFor(installed, scripts);
                record.trust = decided.trust;
                trustNote = decided.note;
            }
            if (same) {
                // Store trust is only for a record that came from the store: the same bytes installed some other way (an upload of the downloaded zip) stay what they are
                if (flags.trustFor && installed && installed.source !== 'store') throw new SiteError(`the theme "${installed.id}" ${installed.version} is installed from ${installed.source === 'bundled' ? 'the server' : 'an upload'}, not from the Plugin store: remove it to install it from the store`, 409, 'id', 'theme_exists');
                // The same bytes again: the trust is still refreshed from what the store said now
                if (installed && flags.trustFor && JSON.stringify(installed.trust ?? null) !== JSON.stringify(record.trust)) {
                    await this.store.setThemeTrust(installed.id, record.trust!);
                    installed.trust = record.trust;
                    this.built.delete(installed.id);
                }
                return { created: false, previous: installed, same: true };
            }
            try {
                await this.store.saveTheme(record, stored, { replace: !!installed });
                this.knownIds.add(record.id);
            } catch (err) {
                if (err instanceof StoreConflictError) throw new SiteError('the theme was installed at the same moment; try again', 409, undefined, 'conflict');
                throw err;
            }
            return { created: !installed, previous: installed, same: false };
        });
        if (trustNote) await this.o.audit('site.theme.trust', caller, `theme:${record.id}`, trustNote, { themeId: record.id, trusted: record.trust?.trusted === true });
        // The same package again changes nothing
        if (same) return { theme: { ...(await this.item(previous!)), previousVersion: previous!.version, warnings: warnings.map(issue), unchanged: true }, created: false };
        if (!flags.silent) await this.o.audit(created ? 'site.theme.install' : 'site.theme.update', caller, `theme:${record.id}`, created ? `Theme "${record.name}" ${record.version} installed${record.package ? ` from the Plugin store (${record.package})` : ''}` : `Theme "${record.name}" updated from ${previous!.version} to ${record.version}`, {
            themeId: record.id, version: record.version, source, ...(record.package ? { package: record.package } : {}), ...(record.trust ? { trusted: record.trust.trusted, ...(record.trust.verified === undefined ? {} : { verified: record.trust.verified }) } : {}), ...(previous ? { previousVersion: previous.version } : {}),
        });
        if (!flags.silent) await this.o.emit('site:theme-installed', { themeId: record.id, name: record.name, version: record.version, source, updated: !created, ...(previous ? { previousVersion: previous.version } : {}) });
        const notes = this.scriptsNote(record);
        const extra = { ...(created ? {} : { previousVersion: previous!.version }), warnings: warnings.map(issue), ...(notes ? { notes: [notes] } : {}) };
        return { theme: { ...(await this.item(record)), ...extra }, created };
    }

    /** The sentence the install answer carries when the server's policy keeps a theme's scripts from running. */
    private scriptsNote(theme: ThemeRecord): string | undefined {
        return theme.hasScripts && !this.scriptsActive(theme) ? `this server does not run the scripts of this theme (themeScripts: ${this.o.scripts()}); its pages are built without them` : undefined;
    }

    /** Whether the scripts of an installed theme run on the sites that use it: `allow` always, `deny` never, `official` only for bundled and Plugin store themes. */
    scriptsActive(theme: Pick<ThemeRecord, 'hasScripts' | 'source' | 'trust'>): boolean {
        if (!theme.hasScripts) return false;
        const mode = this.o.scripts();
        return mode === 'allow' || (mode === 'official' && isTrustedTheme(theme));
    }

    async list(query: Record<string, unknown>): Promise<{ items: Array<Record<string, unknown>>; total: number }> {
        await this.starting;
        const { skip, size } = v.pageParams(query);
        const { items, total } = await this.store.listThemes(v.queryString(query, 'q'), skip, size);
        const usage = await this.store.themeUsage();
        const files = await Promise.all(items.map((t) => this.store.listThemeFiles(t.id)));
        return { items: items.map((t, i) => this.itemOf(t, usage[t.id] ?? 0, files[i])), total };
    }

    async get(id: string): Promise<Record<string, unknown>> {
        const theme = await this.require(id);
        const files = await this.store.listThemeFiles(id);
        const sites = await this.store.sitesUsingTheme(id);
        const m = theme.manifest;
        return {
            ...this.itemOf(theme, sites.length, files),
            license: m.license ?? null, homepage: m.homepage ?? null, demo: m.demo ?? null, engine: m.engine, integrity: theme.integrity, package: theme.package, installedBy: theme.installedBy,
            contents: { pages: (m.pages ?? []).length, sections: (m.sections ?? []).length, parts: (m.parts ?? []).length, blocks: (m.blocks ?? []).length, schemes: (m.schemes ?? []).map((s) => ({ id: s.id, name: s.name })) },
            screenshots: files.filter((f) => f.path.startsWith('screenshots/')).map((f) => this.fileUrl(id, f.path)),
            pagesList: await this.listed(id, 'pages', m.pages ?? []),
            sectionsList: await this.listed(id, 'sections', m.sections ?? []),
            manifest: m, files, sites: sites.slice(0, 10), usedBy: sites.length,
        };
    }

    /** The ready pages or sections of a theme as the Console lists them: `{ id, title, slug? | description? }`, read from the package. */
    private async listed(id: string, folder: 'pages' | 'sections', names: string[]): Promise<Array<Record<string, unknown>>> {
        const out: Array<Record<string, unknown>> = [];
        for (const name of names) {
            const json = await this.readJson<{ name?: string; slug?: string; description?: string; category?: string }>(id, folder, name).catch(() => undefined);
            out.push(folder === 'pages' ? { id: name, title: json?.name ?? name, slug: json?.slug ?? name } : { id: name, title: json?.name ?? name, ...(json?.description ? { description: json.description } : {}) });
        }
        return out;
    }

    /** `GET /themes/{id}/sites?page&size`: the sites that use the theme, paged. */
    async sitesOf(id: string, query: Record<string, unknown>): Promise<{ items: Array<{ id: string; name: string }>; total: number }> {
        await this.require(id);
        const { skip, size } = v.pageParams(query);
        const all = await this.store.sitesUsingTheme(id);
        return { items: all.slice(skip, skip + size), total: all.length };
    }

    /** The item of a list: what a card shows. */
    async item(theme: ThemeRecord): Promise<Record<string, unknown>> {
        return this.itemOf(theme, (await this.store.sitesUsingTheme(theme.id)).length, await this.store.listThemeFiles(theme.id));
    }

    private itemOf(theme: ThemeRecord, usedBy: number, files: Array<{ path: string }>): Record<string, unknown> {
        const cover = files.find((f) => /^screenshots\/cover\.(png|jpg|webp)$/.test(f.path));
        return {
            id: theme.id, name: theme.name, version: theme.version, author: theme.author, description: theme.description, source: theme.source, builtin: theme.source === 'bundled',
            schemes: (theme.manifest.schemes ?? []).map((s) => {
                const colors = { ...(theme.manifest.tokens.colors as unknown as Record<string, string>), ...((s.tokens as { colors?: Record<string, string> }).colors ?? {}) };
                return { id: s.id, name: s.name, primary: colors.primary ?? null, background: colors.background ?? null };
            }),
            hasScripts: theme.hasScripts, integrity: theme.integrity, scriptsActive: this.scriptsActive(theme), cover: cover ? this.fileUrl(theme.id, cover.path) : null, usedBy, update: this.o.updateOf?.(theme) ?? null, trusted: isTrustedTheme(theme), ...(theme.package ? { package: theme.package } : {}), ...(theme.trust ? { trust: trustView(theme.trust) } : {}), size: theme.size, installedAt: theme.installedAt,
        };
    }

    private fileUrl(id: string, path: string): string {
        return `${this.o.prefix}/themes/${id}/files/${path}`;
    }

    /** `site:themes` for the store routes. */
    requireRead(caller: SiteCaller): void {
        this.o.require(caller, SitePermissions.Read);
    }

    requireThemes(caller: SiteCaller): void {
        this.o.require(caller, SitePermissions.Themes);
    }

    /** Every installed theme (for the store lists). */
    async allRecords(): Promise<ThemeRecord[]> {
        await this.starting;
        return this.store.allThemes();
    }

    /** An installed theme, or 404. */
    record(id: string): Promise<ThemeRecord> {
        return this.require(id);
    }

    /**
     * `POST /themes/{id}/trust { trusted, version, integrity }` (`site:admin`, audited): the administrator vouches for the scripts of the installed package they saw (they run
     * without the sandbox) or takes it back. `version` and `integrity` (the sha512 the theme item shows) are the ones the administrator looked at: when another package is installed by
     * now (read again under the lock; also the same version uploaded again after a removal) the answer is 409 `theme_changed`. The decision is for the `js` files installed now (path and hash): an update with other scripts drops a "yes" (audited); a "no" stays until an
     * administrator changes it. A bundled theme is always trusted (409 `theme_builtin`).
     */
    async setTrust(id: string, body: unknown, caller: SiteCaller): Promise<Record<string, unknown>> {
        this.o.require(caller, SitePermissions.Admin);
        if (!v.isObject(body) || typeof body.trusted !== 'boolean') throw new SiteError('trusted must be true or false', 400, 'trusted');
        if (typeof body.version !== 'string' || !body.version) throw new SiteError('version is required: the version of the theme you looked at', 400, 'version');
        if (typeof body.integrity !== 'string' || !body.integrity) throw new SiteError('integrity is required: the integrity of the theme package you looked at (the `integrity` of the theme)', 400, 'integrity');
        const wanted = body.version;
        const wantedIntegrity = body.integrity;
        const name = await this.o.locked(`theme:${id}`, async () => {
            const theme = await this.require(id);
            if (theme.source === 'bundled') throw new SiteError(`the theme "${id}" is bundled with the server: its scripts are always trusted`, 409, undefined, 'theme_builtin');
            // the bytes, not the label: a theme removed and uploaded again under the same version is another package
            if (theme.version !== wanted || theme.integrity !== wantedIntegrity) throw new SiteError(`the theme "${id}" is not the package you looked at (version ${theme.version} now): look at it again`, 409, 'version', 'theme_changed');
            const scripts = themeScripts(theme.manifest.js, await this.store.listThemeFiles(id));
            // a fresh record: the store's facts (publisher, verified, what it said about the review) stay, nothing of the store's decision state (`unconfirmedSince`, `withdrawnAt`)
            const was = theme.trust;
            const trust: ThemeTrust = { trusted: body.trusted as boolean, givenBy: 'admin', scripts, ...(was?.publisher !== undefined ? { publisher: was.publisher } : {}), ...(was?.verified !== undefined ? { verified: was.verified } : {}), ...(was?.storeReviewed !== undefined ? { storeReviewed: was.storeReviewed } : {}), ...(caller.name ? { by: caller.name } : {}), at: this.o.now().toISOString() };
            if (!(await this.store.setThemeTrust(id, trust))) throw new SiteError('theme not found', 404, undefined, 'not_found');
            this.built.delete(id);
            return theme.name;
        });
        await this.o.audit('site.theme.trust', caller, `theme:${id}`, `Scripts of theme "${name}" ${body.trusted ? 'marked trusted' : 'no longer trusted'}`, { themeId: id, trusted: body.trusted, version: wanted });
        return this.item(await this.require(id));
    }

    /**
     * Changes the trust the Plugin store gave (never an administrator's decision), only when the record under the lock is still the one that was checked (same version and
     * integrity: an update that landed in between is not touched). `change` gets the current trust and answers the next one, or undefined for no change; the transition is
     * audited with `note`. Answers whether something was written.
     */
    async changeStoreTrust(id: string, checked: { version: string; integrity: string }, change: (trust: ThemeTrust) => { trust: ThemeTrust; note: string } | undefined, caller: SiteCaller): Promise<boolean> {
        return this.o.locked(`theme:${id}`, async () => {
            const theme = await this.store.getTheme(id);
            if (!theme || theme.source !== 'store' || !theme.trust || theme.trust.givenBy === 'admin' || theme.version !== checked.version || theme.integrity !== checked.integrity) return false;
            const next = change(theme.trust);
            if (!next) return false;
            await this.store.setThemeTrust(id, next.trust);
            this.built.delete(id);
            await this.o.audit('site.theme.trust', caller, `theme:${id}`, `Trust of theme "${theme.name}": ${next.note}`, { themeId: id, trusted: next.trust.trusted, version: theme.version });
            return true;
        });
    }

    private async require(id: string): Promise<ThemeRecord> {
        await this.starting;
        const theme = THEME_ID_PATTERN.test(id) ? await this.store.getTheme(id) : undefined;
        if (!theme) throw new SiteError('theme not found', 404, undefined, 'not_found');
        return theme;
    }

    /** `GET /themes/{id}/files/{path}`: a file the browser may be sent (screenshots, assets, fonts, styles, scripts); any other path of the package is 404. */
    async file(id: string, path: string): Promise<{ contentType: string; bytes: Buffer; hash: string }> {
        await this.require(id);
        if (!isServedThemePath(path)) throw new SiteError('file not found', 404, undefined, 'not_found');
        const file = await this.store.getThemeFile(id, path);
        if (!file) throw new SiteError('file not found', 404, undefined, 'not_found');
        return { contentType: file.contentType, bytes: Buffer.from(file.content, 'base64'), hash: file.hash };
    }

    /** `GET /themes/{id}/download`: the package packed again from the stored files (same contents; the bytes of the zip are the engine's, not those uploaded). */
    async download(id: string, caller: SiteCaller): Promise<{ fileName: string; bytes: Buffer }> {
        this.o.require(caller, SitePermissions.Themes);
        const theme = await this.require(id);
        return { fileName: `${theme.id}-${theme.version}.zip`, bytes: await this.repack(id) };
    }

    /** `DELETE /themes/{id}`: refused (409) for a bundled theme and while a site uses it. */
    async remove(id: string, caller: SiteCaller): Promise<void> {
        this.o.require(caller, SitePermissions.Themes);
        if (id === BASE_THEME_ID) throw new SiteError('the built-in look cannot be removed', 409, undefined, 'theme_builtin');
        await this.starting; // before the lock: the bundled install takes it too, and waiting for the install while holding it is a deadlock
        let removed: { name: string; version: string; source: string } | undefined;
        await this.o.locked(`theme:${id}`, async () => {
            const theme = await this.require(id);
            if (theme.source === 'bundled') throw new SiteError(`the theme "${id}" is bundled with the server and cannot be removed; install a newer version over it to replace it`, 409, undefined, 'theme_builtin');
            const sites = await this.store.sitesUsingTheme(id);
            const inUse = () => new SiteError(`the theme "${id}" is used by ${sites.length} site${sites.length === 1 ? '' : 's'}: ${sites.slice(0, 10).map((s) => s.name).join(', ')}${sites.length > 10 ? ', ...' : ''}`, 409, undefined, 'theme_in_use', { total: sites.length, sites: sites.slice(0, 10) });
            if (sites.length) throw inUse();
            // decided again in the same transaction as the delete: a site that took the theme meanwhile (another copy of the server) keeps it
            if (!(await this.store.deleteTheme(id, { unlessUsed: true }))) {
                const now = await this.store.sitesUsingTheme(id);
                sites.splice(0, sites.length, ...now);
                throw inUse();
            }
            await this.o.audit('site.theme.remove', caller, `theme:${id}`, `Theme "${theme.name}" ${theme.version} removed`, { themeId: id, version: theme.version, source: theme.source });
            if (!this.bundledIds.has(id)) this.knownIds.delete(id);
            removed = { name: theme.name, version: theme.version, source: theme.source };
            // A bundled theme that an upload replaced goes back to the bundled copy (in the same lock: an upload cannot slip in between)
            const bundled = this.bundled.get(id);
            if (bundled) {
                try {
                    await this.install(bundled.manifest, bundled.files, bundled.bytes, START_CALLER, { source: 'bundled', silent: true, held: true });
                } catch (err) {
                    if (!(err instanceof SiteError && err.status === 409)) throw err;
                }
            }
        });
        // the event goes out after the lock is released: a subscriber must not be able to hold it
        if (removed) await this.o.emit('site:theme-removed', { themeId: id, ...removed });
    }

    /** Packs the stored files of a theme again (when the packed file is not kept). */
    async repack(id: string): Promise<Buffer> {
        const files = await this.store.readThemeFiles(id);
        return writeArchive(files.map((f) => ({ path: f.path, content: new Uint8Array(Buffer.from(f.content, 'base64')) })));
    }

    // ---------------------------------------------------------------- what a site builds with

    private readonly built = new Map<string, { key: string; theme: BundleTheme }>();

    /** The manifest of an installed theme, or `base`'s (the built-in look); undefined when the id is not installed. */
    async manifestOf(id: string): Promise<ThemeManifest | undefined> {
        if (id === BASE_THEME_ID) return baseTheme;
        await this.starting;
        return (await this.store.getTheme(id))?.manifest;
    }

    /**
     * What `SiteBundle.theme` takes for an installed theme: its stylesheets, scripts (none when the server does not run them), templates, pictures and fonts, read again by the
     * engine from the stored files (so a build never trusts what was checked at install time alone). Kept per id until the theme is replaced. `undefined` for `base`.
     * Throws 409 `theme_missing` when the id is not installed.
     */
    async bundleTheme(id: string): Promise<{ theme: BundleTheme; record: ThemeRecord } | undefined> {
        if (id === BASE_THEME_ID) return undefined;
        await this.starting;
        const record = await this.store.getTheme(id);
        if (!record) throw new SiteError(`the theme "${id}" is not installed`, 409, 'themeId', 'theme_missing');
        const scripts = this.scriptsActive(record);
        const key = `${record.integrity}:${record.version}:${scripts}`;
        const hit = this.built.get(id);
        if (hit?.key === key) return { theme: hit.theme, record };
        const files = (await this.store.readThemeFiles(id)).map((f) => ({ path: f.path, content: new Uint8Array(Buffer.from(f.content, 'base64')) }));
        const result = readThemePackage(files);
        if (!result.theme) throw new SiteError(`the installed theme "${id}" is not valid any more: ${result.errors[0]?.message ?? 'unknown error'}`, 409, 'themeId', 'theme_invalid');
        const theme = scripts ? result.theme : { ...result.theme, js: [] };
        // a replace between the two reads would cache the new files under the old key: cache only when the record is still the one the files were read for
        if ((await this.store.getTheme(id))?.integrity === record.integrity) this.built.set(id, { key, theme });
        return { theme, record };
    }

    /** A JSON file of a theme's `parts/`, `pages/` or `sections/` folder (read as the engine checked it at install time). */
    async readJson<T>(id: string, folder: 'parts' | 'pages' | 'sections', name: string): Promise<T | undefined> {
        const file = /^[a-z0-9-]{1,64}$/.test(name) ? await this.store.getThemeFile(id, `${folder}/${name}.json`) : undefined;
        if (!file) return undefined;
        const json = packageJson(Buffer.from(file.content, 'base64')) as T | undefined;
        if (json === undefined) throw new SiteError(`the theme "${id}" cannot be used: ${folder}/${name}.json cannot be read`, 409, 'themeId', 'theme_invalid');
        // Checked at install too; the second check keeps a theme stored by an older server from putting a page or link under a reserved prefix at apply
        const problem = this.reservedProblems([{ path: `${folder}/${name}.json`, content: Buffer.from(file.content, 'base64') }])[0];
        if (problem) throw new SiteError(`the theme "${id}" cannot be used: ${problem.message}`, 409, 'themeId', 'reserved_address');
        return json;
    }

    /**
     * A script of an installed theme for the preview frame (an opaque origin that cannot send credentials), by the hash of its content: the bytes when the theme runs its scripts here
     * (`themeScripts`), `js/` is the only folder, and the hash is the one stored; undefined otherwise. The address is public and immutable, like a built `/assets/theme.<hash>.js`.
     */
    async previewScript(id: string, hash: string, path: string): Promise<Buffer | undefined> {
        if (!THEME_ID_PATTERN.test(id) || !/^js\/[A-Za-z0-9._-]{1,100}\.js$/.test(path)) return undefined;
        await this.starting;
        const record = await this.store.getTheme(id);
        if (!record || !this.scriptsActive(record)) return undefined;
        const file = await this.store.getThemeFile(id, path);
        return file && file.hash === hash ? Buffer.from(file.content, 'base64') : undefined;
    }

    /** The hash and existence of a `js/` file of an installed theme whose scripts run here. */
    async previewScriptHash(id: string, path: string): Promise<string | undefined> {
        if (!THEME_ID_PATTERN.test(id) || !/^js\/[A-Za-z0-9._-]{1,100}\.js$/.test(path)) return undefined;
        await this.starting;
        const record = await this.store.getTheme(id);
        if (!record || !this.scriptsActive(record)) return undefined;
        return (await this.store.getThemeFile(id, path))?.hash;
    }

    /** The bytes of a file of an installed theme. */
    async fileBytes(id: string, path: string): Promise<Buffer | undefined> {
        const file = await this.store.getThemeFile(id, path);
        return file ? Buffer.from(file.content, 'base64') : undefined;
    }
}
