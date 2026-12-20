/**
 * Built-in report definition sources and the parsing of their content (contract 2026-12-20-report-definition-sources-design.md,
 * sections 2, 3 and 5): configuration objects, files (globs), a directory, a package's `reports/` folder and an https URL.
 * Every source returns the whole set on each load; the plugin (definition-manager.ts) validates, diffs and applies it.
 */
import { createHash } from 'crypto';
import { promises as fs, watch as fsWatch, type FSWatcher } from 'fs';
import { createRequire } from 'module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { ID_PATTERN, type IReportDefinitionSource, type ReportDefinitionInput, type ReportDefinitionLoadContext, type ReportDefinitionMode } from './model';
import { ReportError } from './model';
import { displayUrl, fetchPublicText, type TextFetcher } from './url-fetch';
import { validateDefinition } from './validation';

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A fault in a source's content: `detail` names the file, key or URL, `path` is inside the definition. */
export class DefinitionSourceError extends Error {
    constructor(
        readonly detail: string,
        readonly path: string,
        readonly reason: string,
    ) {
        super([detail, path, reason].filter(Boolean).join(': '));
        this.name = 'DefinitionSourceError';
    }
}

/** A fault in text or a value, before it is tied to a file or key. */
export class DefinitionContentError extends Error {
    constructor(
        readonly path: string,
        readonly reason: string,
    ) {
        super(path ? `${path}: ${reason}` : reason);
        this.name = 'DefinitionContentError';
    }
}

const indexPath = (i: number, path: string) => (path === '' ? `[${i}]` : path.startsWith('[') ? `[${i}]${path}` : `[${i}].${path}`);

function validated(value: unknown, index?: number): ReportDefinitionInput {
    try {
        return validateDefinition(value) as unknown as ReportDefinitionInput;
    } catch (err) {
        if (err instanceof ReportError && err.code === 'invalid_definition') {
            const path = typeof err.extra.path === 'string' ? err.extra.path : '';
            throw new DefinitionContentError(index === undefined ? path : indexPath(index, path), err.message);
        }
        throw err;
    }
}

/**
 * The definitions in a JSON value: one definition (an object), a list (an array), or the export wrappers
 * `{ definition }` and `{ definitions }`. Each is validated like `addReport`; an id twice in one value is a fault.
 * Throws `DefinitionContentError` (`path` inside the definition, `[<index>]`-prefixed for a list).
 */
export function definitionsOfValue(value: unknown): ReportDefinitionInput[] {
    let items: unknown[];
    let list = false;
    if (Array.isArray(value)) {
        items = value;
        list = true;
    } else if (isObject(value) && !('id' in value) && Array.isArray(value.definitions)) {
        items = value.definitions;
        list = true;
    } else if (isObject(value) && !('id' in value) && 'definition' in value) {
        items = [value.definition];
    } else {
        items = [value];
    }
    const seen = new Set<string>();
    return items.map((item, i) => {
        const def = validated(item, list ? i : undefined);
        if (seen.has(def.id)) throw new DefinitionContentError(list ? indexPath(i, 'id') : 'id', `duplicate id "${def.id}" in this file`);
        seen.add(def.id);
        return def;
    });
}

/** The definitions in the text of a file or a URL answer (UTF-8 JSON, a BOM is ignored). */
export function parseDefinitionContent(text: string): ReportDefinitionInput[] {
    let value: unknown;
    try {
        value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch {
        throw new DefinitionContentError('', 'is not valid JSON');
    }
    return definitionsOfValue(value);
}

const withDetail = (detail: string, defs: ReportDefinitionInput[]) => defs.map((d) => ({ ...d, originDetail: detail }));

function parseAt(detail: string, text: string): Array<ReportDefinitionInput & { originDetail: string }> {
    try {
        return withDetail(detail, parseDefinitionContent(text));
    } catch (err) {
        if (err instanceof DefinitionContentError) throw new DefinitionSourceError(detail, err.path, err.reason);
        throw err;
    }
}

// ------------------------------------------------------------------------------------------------ options and ids

export interface DefinitionSourceOptions {
    /** Default per kind (`files`, `directory`, `configuration`, `embedded.<package>`, `url.<host>`). */
    id?: string;
    title?: string;
    mode?: ReportDefinitionMode;
    /** Whether a failing load at startup stops the server (default true; false for `url`). */
    failOnError?: boolean;
}

/** `^[a-z0-9][a-z0-9._-]{0,63}$` out of any text (`@scope/pkg` is `scope-pkg`). */
export function sanitizeSourceId(text: string): string {
    const id = text.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64);
    return ID_PATTERN.test(id) ? id : 'source';
}

function base(options: DefinitionSourceOptions, id: string, title: string, kind: string, failOnError: boolean) {
    return { id: options.id ?? id, title: options.title ?? title, mode: options.mode ?? ('code' as const), kind, failOnError: options.failOnError ?? failOnError };
}

// ------------------------------------------------------------------------------------------------ configuration

/** The entries of a configuration value: an array, the export wrappers, one definition, or an object of definitions by key. */
function configEntries(value: unknown): Array<{ detail: string; value: unknown }> {
    if (Array.isArray(value)) return value.map((v, i) => ({ detail: `[${i}]`, value: v }));
    if (isObject(value)) {
        if ('id' in value) return [{ detail: String(value.id), value }];
        if (Array.isArray(value.definitions)) return value.definitions.map((v, i) => ({ detail: `definitions[${i}]`, value: v }));
        if ('definition' in value) return [{ detail: 'definition', value: value.definition }];
        return Object.entries(value).map(([k, v]) => ({ detail: k, value: v }));
    }
    throw new DefinitionSourceError('', '', 'the configuration must be a list of definitions or an object of them');
}

/** Definitions from configuration (Node and Python receive real objects, no conversion). `value` may be a function, read again on every load. */
export function definitionsFromConfig(value: unknown | (() => unknown), options: DefinitionSourceOptions = {}): IReportDefinitionSource {
    return {
        ...base(options, 'configuration', 'configuration', 'configuration', true),
        async load() {
            const current = typeof value === 'function' ? await (value as () => unknown)() : value;
            if (current === undefined || current === null) return [];
            return configEntries(current).flatMap((e) => {
                const detail = `configuration:${e.detail}`;
                try {
                    return withDetail(detail, definitionsOfValue(e.value));
                } catch (err) {
                    if (err instanceof DefinitionContentError) throw new DefinitionSourceError(detail, err.path, err.reason);
                    throw err;
                }
            });
        },
    };
}

// ------------------------------------------------------------------------------------------------ globs

const posix = (p: string) => p.split(sep).join('/');
const GLOB = /[*?]/;

/** A path pattern (`*`, `**`, `?`) as a regular expression over `/`-separated paths. */
export function globRegExp(pattern: string): RegExp {
    let re = '';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '*') {
            if (pattern[i + 1] === '*') {
                if (pattern[i + 2] === '/') {
                    re += '(?:.*/)?';
                    i += 2;
                } else {
                    re += '.*';
                    i += 1;
                }
            } else re += '[^/]*';
        } else if (c === '?') re += '[^/]';
        else re += c.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
    }
    return new RegExp(`^${re}$`);
}

async function walk(dir: string, maxDepth: number, out: string[], depth = 0): Promise<void> {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
            if (depth < maxDepth) await walk(full, maxDepth, out, depth + 1);
        } else if (e.isFile()) out.push(full);
    }
}

/** The directory a pattern starts in (its segments before the first one with a wildcard), absolute. */
function staticRoot(absolute: string): string {
    const segments = posix(absolute).split('/');
    const at = segments.findIndex((s) => GLOB.test(s));
    return at < 0 ? dirname(absolute) : segments.slice(0, at).join('/') || '/';
}

/** The `.json` files a pattern names, absolute and sorted. A path without wildcards must exist; a pattern that matches nothing is not an error. */
async function expandPattern(pattern: string, baseDir: string): Promise<string[]> {
    const absolute = posix(isAbsolute(pattern) ? resolve(pattern) : resolve(baseDir, pattern));
    if (!GLOB.test(pattern)) {
        let stat;
        try {
            stat = await fs.stat(absolute);
        } catch {
            throw new DefinitionSourceError(pattern, '', 'file not found');
        }
        if (stat.isDirectory()) throw new DefinitionSourceError(pattern, '', 'is a directory (use a directory source, or a pattern like dir/*.json)');
        return absolute.toLowerCase().endsWith('.json') ? [absolute] : [];
    }
    const root = staticRoot(absolute);
    const rest = absolute.slice(root.length).split('/').filter(Boolean);
    const files: string[] = [];
    await walk(root, absolute.includes('**') ? Number.POSITIVE_INFINITY : rest.length - 1, files);
    const re = globRegExp(absolute);
    return files.map(posix).filter((f) => re.test(f) && f.toLowerCase().endsWith('.json')).sort();
}

async function readDefinitionFiles(files: string[], baseDir: string): Promise<Array<ReportDefinitionInput & { originDetail: string }>> {
    const out: Array<ReportDefinitionInput & { originDetail: string }> = [];
    for (const file of files) {
        const rel = posix(relative(baseDir, file));
        const detail = rel.startsWith('../') ? file : rel;
        let text: string;
        try {
            text = await fs.readFile(file, 'utf8');
        } catch (err) {
            throw new DefinitionSourceError(detail, '', `cannot be read: ${err instanceof Error ? err.message : String(err)}`);
        }
        out.push(...parseAt(detail, text));
    }
    return out;
}

/** Watches directories (recursively where the platform allows it); every event calls `onChange`. */
function watchDirectories(roots: Array<{ dir: string; recursive: boolean }>, onChange: () => void): () => void {
    const watchers: FSWatcher[] = [];
    for (const r of roots) {
        const attempt = (recursive: boolean) => {
            const w = fsWatch(r.dir, { recursive, persistent: false }, () => onChange());
            w.on('error', () => undefined);
            watchers.push(w);
        };
        try {
            attempt(r.recursive);
        } catch {
            try {
                attempt(false);
            } catch {
                // a directory that does not exist (yet) cannot be watched
            }
        }
    }
    return () => {
        for (const w of watchers) w.close();
    };
}

// ------------------------------------------------------------------------------------------------ files and directory

export interface FilesSourceOptions extends DefinitionSourceOptions {
    /** Relative patterns resolve from here (default: the current working directory). */
    baseDir?: string;
}

/** Files by path or glob (`*`, `**`, `?`), relative to `baseDir` (default cwd). Only `.json` files are read. Watched for changes. */
export function definitionFiles(patterns: string[], options: FilesSourceOptions = {}): IReportDefinitionSource {
    const baseDir = resolve(options.baseDir ?? process.cwd());
    const list = patterns.map((p) => p.trim()).filter(Boolean);
    return {
        ...base(options, 'files', 'files', 'files', true),
        async load() {
            const files = new Set<string>();
            for (const pattern of list) for (const f of await expandPattern(pattern, baseDir)) files.add(f);
            return readDefinitionFiles([...files].sort(), baseDir);
        },
        watch(onChange) {
            const roots = new Map<string, boolean>();
            for (const pattern of list) {
                const absolute = posix(isAbsolute(pattern) ? resolve(pattern) : resolve(baseDir, pattern));
                const root = GLOB.test(pattern) ? staticRoot(absolute) : dirname(absolute);
                const deeper = GLOB.test(pattern) && absolute.slice(root.length).split('/').filter(Boolean).length > 1;
                roots.set(root, (roots.get(root) ?? false) || deeper);
            }
            return watchDirectories([...roots].map(([dir, recursive]) => ({ dir, recursive })), onChange);
        },
    };
}

export interface DirectorySourceOptions extends FilesSourceOptions {
    /** Also read the sub-directories (default false). */
    recursive?: boolean;
}

/** Every `*.json` file of a directory (and its sub-directories with `recursive`). The directory must exist. Watched for changes. */
export function definitionDirectory(dir: string, options: DirectorySourceOptions = {}): IReportDefinitionSource {
    const baseDir = resolve(options.baseDir ?? process.cwd());
    const root = resolve(baseDir, dir);
    return {
        ...base(options, 'directory', 'directory', 'directory', true),
        async load() {
            try {
                if (!(await fs.stat(root)).isDirectory()) throw new Error('not a directory');
            } catch {
                throw new DefinitionSourceError(dir, '', 'directory not found');
            }
            const files: string[] = [];
            await walk(root, options.recursive ? Number.POSITIVE_INFINITY : 0, files);
            return readDefinitionFiles(files.map(posix).filter((f) => f.toLowerCase().endsWith('.json')).sort(), root);
        },
        watch: (onChange) => watchDirectories([{ dir: root, recursive: !!options.recursive }], onChange),
    };
}

// ------------------------------------------------------------------------------------------------ package

export interface PackageSourceOptions extends DefinitionSourceOptions {
    /** The folder of the package that holds the definitions (default `reports`). */
    folder?: string;
    /** Where a package name is resolved from (default the current working directory). */
    resolveFrom?: string;
}

/** The `reports/` folder of an installed package (a package name), or a directory (its `reports/` sub-folder when there is one, else itself). */
export function definitionPackage(packageOrDir: string, options: PackageSourceOptions = {}): IReportDefinitionSource {
    const folder = options.folder ?? 'reports';
    const isPath = isAbsolute(packageOrDir) || packageOrDir.startsWith('.');
    const label = isPath ? basename(resolve(packageOrDir)) : packageOrDir;
    return {
        ...base(options, `embedded.${sanitizeSourceId(label)}`, label, 'embedded', true),
        async load() {
            let dir: string;
            if (isPath) {
                dir = resolve(packageOrDir);
                try {
                    if ((await fs.stat(join(dir, folder))).isDirectory()) dir = join(dir, folder);
                } catch {
                    // the directory itself holds the definitions
                }
            } else {
                let manifest: string;
                try {
                    manifest = createRequire(join(resolve(options.resolveFrom ?? process.cwd()), 'noop.js')).resolve(`${packageOrDir}/package.json`);
                } catch {
                    throw new DefinitionSourceError(packageOrDir, '', 'the package is not installed');
                }
                dir = join(dirname(manifest), folder);
            }
            try {
                if (!(await fs.stat(dir)).isDirectory()) throw new Error('not a directory');
            } catch {
                throw new DefinitionSourceError(packageOrDir, '', `the folder "${folder}" does not exist`);
            }
            const files: string[] = [];
            await walk(dir, Number.POSITIVE_INFINITY, files);
            return readDefinitionFiles(files.map(posix).filter((f) => f.toLowerCase().endsWith('.json')).sort(), dir);
        },
    };
}

// ------------------------------------------------------------------------------------------------ url

export interface UrlSourceOptions extends DefinitionSourceOptions {
    /** Minutes between refreshes (default 15, at least 1). */
    refreshMinutes?: number;
    /** Request headers (a bearer token goes here as `Authorization`). */
    headers?: Record<string, string> | (() => Record<string, string>);
    /** Replaces the https client (tests). */
    fetcher?: TextFetcher;
}

/**
 * Definitions at an https URL (same limits as `reports import --url`: no local or private addresses, no redirects, 15 s, 1 MB).
 * Refreshed every `refreshMinutes`. The last good copy is kept in the state directory and used when the URL is unreachable
 * at startup. A failure does not stop the server by default.
 */
export function definitionUrl(url: string, options: UrlSourceOptions = {}): IReportDefinitionSource {
    const shown = displayUrl(url);
    let host = 'url';
    try {
        host = new URL(url).hostname;
    } catch {
        // checked at load
    }
    const minutes = Math.max(1, options.refreshMinutes ?? 15);
    let loadedOnce = false;
    return {
        ...base(options, `url.${sanitizeSourceId(host)}`, host, 'url', false),
        async load(ctx: ReportDefinitionLoadContext) {
            const cacheFile = ctx.stateDir ? join(ctx.stateDir, 'url-cache', `${createHash('sha1').update(url).digest('hex')}.json`) : undefined;
            let text: string;
            try {
                const headers = typeof options.headers === 'function' ? options.headers() : (options.headers ?? {});
                text = await fetchPublicText(url, { headers, fetcher: options.fetcher });
            } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                if (!loadedOnce && cacheFile) {
                    const cached = await fs.readFile(cacheFile, 'utf8').catch(() => undefined);
                    if (cached !== undefined) {
                        ctx.logger.warn(`reports: ${shown} is unreachable (${reason}); using the last good copy`);
                        loadedOnce = true;
                        return parseAt(shown, cached);
                    }
                }
                throw new DefinitionSourceError(shown, '', reason);
            }
            const defs = parseAt(shown, text);
            loadedOnce = true;
            if (cacheFile) {
                try {
                    await fs.mkdir(dirname(cacheFile), { recursive: true });
                    await fs.writeFile(cacheFile, text);
                } catch (err) {
                    ctx.logger.warn(`reports: the copy of ${shown} could not be kept: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            return defs;
        },
        watch(onChange) {
            const timer = setInterval(onChange, minutes * 60_000);
            timer.unref();
            return () => clearInterval(timer);
        },
    };
}
