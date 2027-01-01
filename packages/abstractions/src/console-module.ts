import { QdCacheControl, qdNotModified, qdWeakEtag } from './http/cache';
import { qdServeCompressed } from './http/static-compression';
import { createHash } from 'crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import { dirname, extname, join, resolve, sep } from 'path';
import type { QdConsoleExtension } from './console-extension';

/** Where the Console modules of plugins are served: `/qd/modules/<id>` (outside the API, no sign-in). */
export const CONSOLE_MODULES_PREFIX = '/qd/modules';

/** The npm scope and prefix of the official Console module packages: `@qodalis/console-module-<id>`. */
export const CONSOLE_MODULE_PACKAGE_PREFIX = '@qodalis/console-module-';

const OFFICIAL_MODULE = /^@qodalis\/console-module-([a-z0-9][a-z0-9-]{0,39})$/;

/** The id of an official Console module package: `@qodalis/console-module-jobs` gives `jobs`. Undefined for any other package. */
export function officialConsoleModuleId(name: unknown): string | undefined {
    return typeof name === 'string' ? OFFICIAL_MODULE.exec(name)?.[1] : undefined;
}

/** The package an official module is published under: `jobs` -> `@qodalis/console-module-jobs`. */
export function consoleModulePackageName(id: string): string {
    return `${CONSOLE_MODULE_PACKAGE_PREFIX}${id}`;
}

/**
 * A Console module a plugin serves (a page of the Qodalis Console, built in the Console repo as
 * `@qodalis/console-module-<name>`): its files at `prefix`, and its
 * extension (entry and styles pointing there). `mountPlugin` registers the extension and serves the files.
 */
export interface QdConsoleModulePage {
    /** Root-relative path the files are served at, e.g. `/qd/modules/jobs`. */
    prefix: string;
    /** Serves the files below `prefix` (GET and HEAD); anything else falls through to `next`. */
    handler: (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;
    extension: QdConsoleExtension;
}

/** The extension's fields the plugin gives; `entry` and `styles` come from the build. */
export type QdConsoleModuleInfo = Omit<QdConsoleExtension, 'entry' | 'styles'>;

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
 * A list of package names is looked up in its order.
 *
 * @param folder the folder name of the copy next to the plugin (default `console`).
 * @param resolveFrom the plugin's `require`, so the npm package is looked up from the plugin's own `node_modules`.
 */
export function findConsoleModule(pluginDir: string, npmPackage: string | readonly string[], resolveFrom?: NodeRequire, folder = 'console'): string | undefined {
    const candidates = [join(pluginDir, folder), join(pluginDir, '..', folder)];
    const names = typeof npmPackage === 'string' ? [npmPackage] : npmPackage;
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
            if (typeof pkg.name === 'string' && /console-module-/.test(pkg.name) && typeof pkg.version === 'string') return { package: pkg.name, version: pkg.version };
        } catch {
            // Not a package.json
        }
    }
    return undefined;
}

/**
 * Serves the module built in `dir` at `prefix` (default `/qd/modules/<id>`), with `Cache-Control: no-cache`, and
 * returns its extension: `entry` is `<prefix>/extension.js?v=<hash>` and `styles` `<prefix>/extension.css?v=<hash>`
 * when the build has a stylesheet, so a new build is fetched at once. `package` and `version` come from the build
 * ({@link consoleModuleIdentity}) unless `info` gives them.
 */
export function consoleModulePage(dir: string, info: QdConsoleModuleInfo, prefix = `${CONSOLE_MODULES_PREFIX}/${info.id}`): QdConsoleModulePage {
    const root = resolve(dir);
    const js = fileVersion(join(root, 'extension.js'));
    const css = fileVersion(join(root, 'extension.css'));
    const identity = consoleModuleIdentity(root);
    const handler: QdConsoleModulePage['handler'] = (req, res, next) => {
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
        const etag = qdWeakEtag(`${size.toString(16)}-${Math.floor(mtime).toString(16)}`);
        // The file is asked for with its content hash (`?v=`): immutable only when `v` is the hash of the file this copy serves. During a rolling
        // update one copy can get the URL of the new build and hold the old file: that answer must not be kept for a year
        const asked = new URL(req.url ?? '/', 'http://localhost').searchParams.get('v');
        const current = relative === '/extension.js' ? js : relative === '/extension.css' ? css : undefined;
        res.setHeader('Cache-Control', asked && current && asked === current ? QdCacheControl.immutable : 'no-cache');
        res.setHeader('ETag', etag);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const contentType = CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
        // Compressed (br or gzip, by Accept-Encoding) when the client accepts it; else the file as it is
        void qdServeCompressed(req, res, file, { size, mtimeMs: mtime }, { etag, contentType }).then((done) => {
            if (done) return;
            if (qdNotModified(req.headers, { etag })) {
                res.statusCode = 304;
                res.end();
                return;
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', contentType);
            res.setHeader('Content-Length', size);
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            createReadStream(file).on('error', next).pipe(res);
        });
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
    info: QdConsoleModuleInfo,
    prefix?: string,
): QdConsoleModulePage | undefined {
    if (dir === false) return undefined;
    const build = dir ?? found();
    return build && existsSync(join(build, 'extension.js')) ? consoleModulePage(build, info, prefix) : undefined;
}
