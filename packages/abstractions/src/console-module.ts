import { CliCacheControl, cliNotModified, cliWeakEtag } from './http/cache';
import { createHash } from 'crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import { dirname, extname, join, resolve, sep } from 'path';
import type { CliConsoleExtension } from './console-extension';

/** Where the Console modules of plugins are served: `/qcli/modules/<id>` (outside the API, no sign-in). */
export const CONSOLE_MODULES_PREFIX = '/qcli/modules';

/** The npm scope and prefix of the official Console module packages: `@qodalis/console-module-<id>`. */
export const CONSOLE_MODULE_PACKAGE_PREFIX = '@qodalis/console-module-';
/** The old prefix of the official Console module packages (`@qodalis/cli-dashboard-module-<id>`), still recognised. */
export const LEGACY_CONSOLE_MODULE_PACKAGE_PREFIX = '@qodalis/cli-dashboard-module-';

const OFFICIAL_MODULE = /^@qodalis\/(?:console-module-|cli-dashboard-module-)([a-z0-9][a-z0-9-]{0,39})$/;

/**
 * The id of an official Console module package, from either name family: `@qodalis/console-module-jobs` and the old
 * `@qodalis/cli-dashboard-module-jobs` both give `jobs`. Undefined for any other package.
 */
export function officialConsoleModuleId(name: unknown): string | undefined {
    return typeof name === 'string' ? OFFICIAL_MODULE.exec(name)?.[1] : undefined;
}

/**
 * The package names an official module is published under, the new name first: `jobs` ->
 * `['@qodalis/console-module-jobs', '@qodalis/cli-dashboard-module-jobs']`.
 */
export function consoleModulePackageNames(id: string): [string, string] {
    return [`${CONSOLE_MODULE_PACKAGE_PREFIX}${id}`, `${LEGACY_CONSOLE_MODULE_PACKAGE_PREFIX}${id}`];
}

/**
 * A Console module a plugin serves (a page of the Qodalis Console, built in the Console repo as
 * `@qodalis/console-module-<name>`, formerly `@qodalis/cli-dashboard-module-<name>`): its files at `prefix`, and its
 * extension (entry and styles pointing there). `mountPlugin` registers the extension and serves the files.
 */
export interface CliConsoleModulePage {
    /** Root-relative path the files are served at, e.g. `/qcli/modules/jobs`. */
    prefix: string;
    /** Serves the files below `prefix` (GET and HEAD); anything else falls through to `next`. */
    handler: (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;
    extension: CliConsoleExtension;
}

/** The extension's fields the plugin gives; `entry` and `styles` come from the build. */
export type CliConsoleModuleInfo = Omit<CliConsoleExtension, 'entry' | 'styles'>;

const CONTENT_TYPES: Record<string, string> = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.wasm': 'application/wasm',
};

/**
 * The build of a module for a plugin: its copy next to the plugin (`<pluginDir>/console`, or one folder up when
 * the plugin runs from `dist/`), else the installed npm package's `dist`. Undefined when neither has
 * `extension.js` (the Console then shows no page for it).
 *
 * An official package name of either family (`@qodalis/console-module-<id>`, `@qodalis/cli-dashboard-module-<id>`)
 * looks up both, the new name first; a list is looked up in its order.
 *
 * @param folder the folder name of the copy next to the plugin (default `console`).
 * @param resolveFrom the plugin's `require`, so the npm package is looked up from the plugin's own `node_modules`.
 */
export function findConsoleModule(pluginDir: string, npmPackage: string | readonly string[], resolveFrom?: NodeRequire, folder = 'console'): string | undefined {
    const candidates = [join(pluginDir, folder), join(pluginDir, '..', folder)];
    const names = typeof npmPackage === 'string' ? (officialConsoleModuleId(npmPackage) ? consoleModulePackageNames(officialConsoleModuleId(npmPackage)!) : [npmPackage]) : npmPackage;
    for (const name of names) {
        try {
            const pkg = (resolveFrom ?? require).resolve(`${name}/package.json`);
            candidates.push(join(dirname(pkg), 'dist'));
        } catch {
            // Not installed
        }
    }
    return candidates.find((dir) => existsSync(join(dir, 'extension.js')));
}

/** The first 12 hex characters of the file's SHA-256, or undefined when it does not exist. */
function fileVersion(file: string): string | undefined {
    return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12) : undefined;
}

/** `/*! <package> <version> *\/`, the first line of a module's `extension.js` (the Console repo's module builds). */
const MODULE_BANNER = /^\/\*!\s+((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)\s+(\S{1,50})\s+\*\//;

/**
 * The npm package and version of a module's build: the banner of its `extension.js`, else the `package.json` of the
 * npm package whose `dist` it is. Undefined when neither says.
 */
export function consoleModuleIdentity(dir: string): { package: string; version: string } | undefined {
    try {
        const file = join(dir, 'extension.js');
        if (existsSync(file)) {
            const head = readFileSync(file, 'utf8').slice(0, 300);
            const banner = MODULE_BANNER.exec(head);
            if (banner) return { package: banner[1], version: banner[2] };
        }
    } catch {
        // Unreadable: no identity
    }
    for (const candidate of [join(dir, 'package.json'), join(dir, '..', 'package.json')]) {
        try {
            if (!existsSync(candidate)) continue;
            const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown };
            if (typeof pkg.name === 'string' && /console-module-|cli-dashboard-/.test(pkg.name) && typeof pkg.version === 'string') return { package: pkg.name, version: pkg.version };
        } catch {
            // Not a package.json
        }
    }
    return undefined;
}

/**
 * Serves the module built in `dir` at `prefix` (default `/qcli/modules/<id>`), with `Cache-Control: no-cache`, and
 * returns its extension: `entry` is `<prefix>/extension.js?v=<hash>` and `styles` `<prefix>/extension.css?v=<hash>`
 * when the build has a stylesheet, so a new build is fetched at once. `package` and `version` come from the build
 * ({@link consoleModuleIdentity}) unless `info` gives them.
 */
export function consoleModulePage(dir: string, info: CliConsoleModuleInfo, prefix = `${CONSOLE_MODULES_PREFIX}/${info.id}`): CliConsoleModulePage {
    const root = resolve(dir);
    const js = fileVersion(join(root, 'extension.js'));
    const css = fileVersion(join(root, 'extension.css'));
    const identity = consoleModuleIdentity(root);
    const handler: CliConsoleModulePage['handler'] = (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            next();
            return;
        }
        let relative: string;
        try {
            relative = decodeURIComponent((req.url ?? '/').split('?')[0]);
        } catch {
            next();
            return;
        }
        const file = resolve(root, `.${relative.startsWith('/') ? relative : `/${relative}`}`);
        if (!file.startsWith(root + sep) || relative.includes('\0')) {
            next();
            return;
        }
        let size: number;
        let mtime: number;
        try {
            const stat = statSync(file);
            if (!stat.isFile()) {
                next();
                return;
            }
            size = stat.size;
            mtime = stat.mtimeMs;
        } catch {
            next();
            return;
        }
        const etag = cliWeakEtag(`${size.toString(16)}-${Math.floor(mtime).toString(16)}`);
        // The file is asked for with its content hash (`?v=`): immutable only when `v` is the hash of the file this copy serves. During a rolling
        // update one copy can get the URL of the new build and hold the old file: that answer must not be kept for a year
        const asked = new URL(req.url ?? '/', 'http://localhost').searchParams.get('v');
        const current = relative === '/extension.js' ? js : relative === '/extension.css' ? css : undefined;
        res.setHeader('Cache-Control', asked && current && asked === current ? CliCacheControl.immutable : 'no-cache');
        res.setHeader('ETag', etag);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (cliNotModified(req.headers, { etag })) {
            res.statusCode = 304;
            res.end();
            return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream');
        res.setHeader('Content-Length', size);
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        createReadStream(file).on('error', next).pipe(res);
    };
    return {
        prefix,
        handler,
        extension: {
            ...(identity ? { package: identity.package, version: identity.version } : {}),
            ...info,
            entry: `${prefix}/extension.js${js ? `?v=${js}` : ''}`,
            ...(css ? { styles: [`${prefix}/extension.css?v=${css}`] } : {}),
        },
    };
}

/**
 * A plugin's page from its build: `dir` when given (`false` leaves the page out), else what
 * {@link findConsoleModule} finds. Undefined without a build.
 */
export function resolveConsoleModulePage(
    dir: string | false | undefined,
    found: () => string | undefined,
    info: CliConsoleModuleInfo,
    prefix?: string,
): CliConsoleModulePage | undefined {
    if (dir === false) return undefined;
    const build = dir ?? found();
    return build && existsSync(join(build, 'extension.js')) ? consoleModulePage(build, info, prefix) : undefined;
}

// Deprecated names (the admin UI was the "dashboard" before it became the Qodalis Console)

/** @deprecated Use {@link CONSOLE_MODULES_PREFIX}. */
export const DASHBOARD_MODULES_PREFIX = CONSOLE_MODULES_PREFIX;
/** @deprecated Use {@link CliConsoleModulePage}. */
export type CliDashboardModulePage = CliConsoleModulePage;
/** @deprecated Use {@link CliConsoleModuleInfo}. */
export type CliDashboardModuleInfo = CliConsoleModuleInfo;
/**
 * @deprecated Use {@link findConsoleModule}. Looks for the copy in the old `dashboard` folder next to the plugin
 * (where plugins built before the rename copy it), then the npm packages of both name families.
 */
export function findDashboardModule(pluginDir: string, npmPackage: string, resolveFrom?: NodeRequire): string | undefined {
    return findConsoleModule(pluginDir, npmPackage, resolveFrom, 'dashboard');
}
/** @deprecated Use {@link consoleModuleIdentity}. */
export const dashboardModuleIdentity = consoleModuleIdentity;
/** @deprecated Use {@link consoleModulePage}. */
export const dashboardModulePage = consoleModulePage;
/** @deprecated Use {@link resolveConsoleModulePage}. */
export const resolveDashboardModulePage = resolveConsoleModulePage;
