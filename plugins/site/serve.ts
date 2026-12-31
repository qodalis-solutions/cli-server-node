import { createHash } from 'crypto';
import type { RequestHandler, Response } from 'express';
import { fillTemplate, type DataRow } from '@qodalis/site-engine';
import { scanRegions } from './regions';
import { isSiteKey, SourceUnavailableError } from './data';
import type { RoutingEntry, VersionFileRecord } from './model';
import { THEME_ASSET, type SiteService } from './service';

/** Sent on every response of a site: no script, styles and images from the site, frames of two video hosts, forms to itself. */
export const SITE_CSP =
    "default-src 'none'; img-src 'self' data: https:; font-src 'self'; style-src 'self'; frame-src https://www.youtube-nocookie.com https://player.vimeo.com; form-action 'self'; base-uri 'none'; frame-ancestors 'self'";

/** The host name of a `Host` header value: lower case, no port, no brackets of an IPv6 literal (as the server's `hostnameOf`). */
export function hostnameOf(value: string): string {
    const v = value.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '');
    if (v.startsWith('[')) return v.slice(1, v.indexOf(']') === -1 ? undefined : v.indexOf(']'));
    // one host rule for the page lookup and the gate: `shop.test.` is `shop.test` (a trailing dot names the same host in DNS)
    return v.replace(/:\d*$/, '').replace(/\.+$/, '');
}

/**
 * An internal redirect target must stay on this server: `/` or one `/` followed by a character that is not `/`, `\` or a control character. A browser reads
 * `//host` and `/\host` as another host, so such a Location is never sent.
 */
export function isSafeInternalLocation(location: string): boolean {
    return location === '/' || /^\/[^/\\\u0000-\u001f\u007f]/.test(location);
}

/** A request path that is never redirected: after one decode it starts with `//` or `/\`, or it holds a backslash or a control character (raw or decoded). */
export function isUnsafeRequestPath(path: string): boolean {
    let decoded = path;
    try {
        decoded = decodeURIComponent(path);
    } catch {
        return true;
    }
    return [path, decoded].some((p) => p.startsWith('//') || p.startsWith('/\\') || /[\\\u0000-\u001f\u007f]/.test(p));
}

const regionCache = new Map<string, string[] | null>();

/**
 * The collections the regions of a file name (null: the file has no regions), found once per file and kept by its etag. The scan is synchronous, so requests that arrive together
 * for a file not yet seen cannot parse it twice (single flight by construction); a region that is not well formed fills to nothing.
 */
function regionCollections(file: VersionFileRecord): string[] | null {
    const cached = regionCache.get(file.etag);
    if (cached !== undefined) return cached;
    const text = Buffer.isBuffer(file.content) ? file.content.toString('utf8') : String(file.content);
    let result: string[] | null = null;
    if (text.includes('<!--qs:')) {
        const names = new Set<string>();
        for (const region of scanRegions(text).regions) {
            const c = (JSON.parse(region.json) as { collection?: unknown }).collection;
            if (typeof c === 'string') names.add(c);
        }
        result = [...names];
    }
    if (regionCache.size > 2000) regionCache.clear();
    regionCache.set(file.etag, result);
    return result;
}

/** The one file besides pages that the engine writes region markers into (the addresses of the dynamic pages): it is filled, and still sent as a sandboxed XML file. */
export const ENGINE_FILLED_FILE = '/sitemap.xml';

/** A built asset whose name holds the hash of its bytes: `/assets/<name>.<hash>.<ext>` (8 to 64 hex). */
const HASHED_ASSET = /^\/assets\/[A-Za-z0-9._-]+\.[0-9a-f]{8,64}\.[a-z0-9]+$/;

export const RESERVED = /^\/(api|ws|qd)(\/|$)/;

/** The site of a request: among the sites whose prefix matches, one that lists the host wins over one with no hosts, then the longest prefix. */
export function pickSite(table: RoutingEntry[], host: string, path: string): RoutingEntry | undefined {
    const matching = table.filter((s) => (s.pathPrefix === '' || path === s.pathPrefix || path.startsWith(`${s.pathPrefix}/`)) && (s.hosts.length === 0 || s.hosts.includes(host)));
    matching.sort((a, b) => Number(b.hosts.length > 0) - Number(a.hosts.length > 0) || b.pathPrefix.length - a.pathPrefix.length);
    return matching[0];
}

/**
 * The policy of a page that runs theme or pack scripts (spec "Safety of theme scripts"): the scripts only from their exact addresses, the page in a sandbox without
 * `allow-same-origin` (so it has an origin of its own, and cannot read the Console's storage or cookies). Origins are written out because `'self'` is unreliable in a sandboxed page.
 */
export function scriptPageCsp(origin: string, prefix: string, scripts: string[], routes: string[] = []): string {
    const assets = `${origin}${prefix}/assets/`;
    return [
        "default-src 'none'",
        `script-src ${scripts.map((a) => `${origin}${a}`).join(' ')}`,
        `style-src ${assets}`,
        "img-src 'self' data: https:",
        `font-src ${origin}`,
        `connect-src ${[`${origin}/api/qd/site/public/`, ...routes.map((r) => `${origin}${r}`)].join(' ')}`,
        "media-src 'self' https:",
        "form-action 'self'",
        "frame-ancestors 'self'",
        "base-uri 'none'",
        'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation',
    ].join('; ');
}

/**
 * The policy of a page that runs only trusted scripts (the engine's forms and consent files, a pack's, a bundled theme's, the owner's own): no sandbox, the scripts only from
 * their exact addresses and the outside hosts the site's scripts name (`scriptHosts` of the version), which may also be connected to.
 */
export function trustedPageCsp(scripts: string[], hosts: string[], connect: { self: true } | { origin: string; routes: string[] } = { self: true }): string {
    const outside = hosts.map((h) => `https://${h}`);
    return [
        "default-src 'none'",
        `script-src ${[...scripts, ...outside].join(' ')}`,
        "style-src 'self'",
        `img-src 'self' data: https: ${outside.join(' ')}`.trim(),
        "font-src 'self'",
        `connect-src ${'self' in connect ? "'self'" : [`${connect.origin}/api/qd/site/public/`, ...connect.routes.map((r) => `${connect.origin}${r}`)].join(' ')} ${outside.join(' ')}`.trim(),
        'frame-src https://www.youtube-nocookie.com https://player.vimeo.com',
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'self'",
    ].join('; ');
}

/** The Content-Security-Policy of an HTML response, decided when it is served from the scripts the page links and the current settings (see `SiteService.pagePolicy`). */
const PLAIN_HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;

/**
 * The origin (`scheme://host[:port]`) a page or preview names in its policy, from the request: only a plain host (a name or IP literal with an optional port, checked
 * by pattern) is taken from the `Host` header, and when the site has hosts only one of them (any host when the site has none and no `baseUrl`). Anything else (`a.com; script-src *`,
 * or a host that is not the site's) is replaced by the site's own address: its `baseUrl`, else its first host, else `fallback` ('' for a page: the sandboxed page then loads no
 * script rather than one from a stranger's address).
 */
export function requestOrigin(req: { protocol: string; get(name: string): string | undefined }, site?: { hosts?: string[]; baseUrl?: string }, fallback = ''): string {
    const scheme = req.protocol === 'https' ? 'https' : 'http';
    const host = req.get('host') ?? '';
    const hosts = (site?.hosts ?? []).map((h) => h.toLowerCase());
    const own = !hosts.length ? !site?.baseUrl : hosts.includes(host.toLowerCase().replace(/:\d{1,5}$/, ''));
    if (PLAIN_HOST.test(host) && own) return `${scheme}://${host}`;
    try {
        const u = new URL(site?.baseUrl ?? '');
        if ((u.protocol === 'http:' || u.protocol === 'https:') && PLAIN_HOST.test(u.host)) return u.origin;
    } catch {
        /* no usable baseUrl */
    }
    return hosts[0] && PLAIN_HOST.test(hosts[0]) ? `${scheme}://${hosts[0]}` : fallback;
}

async function applyPagePolicy(service: SiteService, site: RoutingEntry, versionId: string, html: string, req: import('express').Request, res: Response): Promise<void> {
    const policy = await service.pagePolicy(site, versionId, html, requestOrigin(req, site));
    if (policy) res.set('Content-Security-Policy', policy.csp);
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** What every file of a theme or a block pack is sent with (spec "How the servers send theme and pack files"). */
export const THEME_FILE_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'";

function baseHeaders(res: Response, cacheControl: string): void {
    res.removeHeader('X-Powered-By');
    res.set({ 'Content-Security-Policy': SITE_CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Cache-Control': cacheControl });
}

/**
 * The handler at the server's root (mounted as the plugin's `rootHandler`): GET and HEAD only, never `/api/`, `/ws/` or `/qd/`. It finds the site of the request by host and
 * path, then: a trailing slash is a 301 to the path without it; a file of the active version is a 200 (`ETag`, 304 on `If-None-Match`); else a redirect is a 301; else
 * the version's `/404` file with 404, except for a site without prefix and hosts, where the request goes on to the host application (`next()`).
 */
export function createSiteHandler(service: SiteService, only?: (req: import('express').Request) => string | undefined): RequestHandler {
    return (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const path = req.path;
        if (RESERVED.test(path)) return next();
        void (async () => {
            const host = hostnameOf(req.hostname || String(req.headers.host ?? ''));
            // `only`: the gate of a site-only host asks for that site alone, so a site without hosts (which matches every host) never answers there
            const onlySite = only?.(req);
            const table = await service.routingTable();
            const site = pickSite(onlySite ? table.filter((e) => e.siteId === onlySite) : table, host, path);
            if (!site) return next();
            // Maintenance: every site answers the server's 503 page (the address of the Console, the API and the sockets are reserved above)
            const pages = service.options.errorPages?.();
            if (pages?.maintenance?.()) return void (await pages.render(req, res, 503));
            // This site is in maintenance (a flow or a person set it): every address of it answers 503 with its message
            if (site.maintenance !== undefined) {
                baseHeaders(res, 'no-store');
                res.set('Retry-After', String(site.retryAfter ?? 300)).status(503).type('text/html; charset=utf-8');
                res.send(req.method === 'HEAD' ? undefined : `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Back soon</title></head><body><main style="font-family:system-ui,sans-serif;max-width:36rem;margin:20vh auto;padding:0 1rem"><h1>Back soon</h1><p>${escapeHtml(site.maintenance || 'This site is being updated. Please come back in a few minutes.')}</p></main></body></html>`);
                return;
            }
            const maxAge = `public, max-age=${service.cacheSeconds}`;
            const search = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            const unsafe = isUnsafeRequestPath(path);
            if (!unsafe && path.length > 1 && path.endsWith('/')) {
                const location = `${path.replace(/\/+$/, '') || '/'}${search}`;
                if (isSafeInternalLocation(location)) {
                    baseHeaders(res, maxAge);
                    res.redirect(301, location);
                    return;
                }
            }
            const rel = path.slice(site.pathPrefix.length) || '/';
            // An item page's own file (`<path>/[key]`) is a template: it is never sent as it is
            const file = unsafe || rel.endsWith('/[key]') ? undefined : await service.store.getVersionFile(site.activeVersionId, rel);
            if (file) {
                // only an HTML file of a version is ever filled and gets the page policy: a file of another type is sent as it is, whatever text it holds
                const isHtml = /^text\/html/i.test(file.contentType);
                // (the one other file the engine fills is /sitemap.xml: its list marker lists the addresses of dynamic pages)
                const fills = isHtml || rel === ENGINE_FILLED_FILE;
                const collections = !fills || file.encoding === 'base64' || THEME_ASSET.test(rel) ? null : regionCollections(file);
                if (!collections) {
                    // `immutable` only for a name that holds the hash of its content (checked when a client's build came in): any other file keeps the ordinary cache time
                    baseHeaders(res, HASHED_ASSET.test(rel) ? 'public, max-age=31536000, immutable' : maxAge);
                    // A file a theme or a plugin brought (an SVG above all) never runs anything, whatever the checks missed: sandboxed, nothing loadable, never sniffed
                    // and so does every other file that is not a page (a .xml a browser opens as a document runs no script): sandboxed, nothing loadable, never sniffed
                    if (!isHtml) res.set('Content-Security-Policy', THEME_FILE_CSP);
                    if (isHtml) await applyPagePolicy(service, site, site.activeVersionId, file.content, req, res);
                    res.set('ETag', file.etag);
                    if (req.headers['if-none-match'] === file.etag && file.status === 200) {
                        res.status(304).end();
                        return;
                    }
                    // fonts, pictures and scripts of a theme are read by a sandboxed page, which has no origin: they carry no credentials
                    if (THEME_ASSET.test(rel)) res.set('Access-Control-Allow-Origin', '*');
                    sendFile(req.method, res, file, file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : file.content);
                    return;
                }
                await sendFilled(service, site, file, collections, undefined, req, res);
                return;
            }
            const redirect = unsafe ? undefined : await service.store.findRedirect(site.siteId, rel);
            if (redirect) {
                const internal = redirect.toPath.startsWith('/');
                let location = internal ? `${site.pathPrefix}${redirect.toPath}` : redirect.toPath;
                if (!internal && /^https?:\/\//i.test(location)) {
                    // An external target is sent as the WHATWG URL serialisation (punycode host, percent-encoded path), so clients that are not browsers follow it too
                    try {
                        location = new URL(location).href;
                    } catch {
                        location = '';
                    }
                }
                if (internal ? isSafeInternalLocation(location) : /^https?:\/\//i.test(location)) {
                    baseHeaders(res, maxAge);
                    res.redirect(301, location);
                    return;
                }
            }
            if (!unsafe) {
                const slash = rel.lastIndexOf('/');
                const key = rel.slice(slash + 1);
                const template = slash >= 0 && isSiteKey(key) ? await service.store.getVersionFile(site.activeVersionId, `${rel.slice(0, slash)}/[key]`) : undefined;
                if (template && /^text\/html/i.test(template.contentType)) {
                    const collections = regionCollections(template);
                    if (collections) {
                        await sendFilled(service, site, template, collections, key, req, res);
                        return;
                    }
                }
            }
            // A root site without hosts hands the request on: a route of another plugin, mounted after this handler, may serve it. What nobody serves comes back through
            // `siteNotFoundOwner` (the server's not-found handler, after every route), which answers with this site's 404 page
            if (site.pathPrefix === '' && site.hosts.length === 0 && service.options.errorPages?.()) return next();
            await sendSiteNotFound(service, site, req, res);
        })().catch(next);
    };
}

/** `cacheControl`: given by the site-only gate for an answer it makes itself (a refusal), which no cache may keep; a site's ordinary 404 keeps the site's caching. */
export async function sendSiteNotFound(service: SiteService, site: RoutingEntry, req: import('express').Request, res: Response, cacheControl?: string): Promise<void> {
    const notFound = await service.store.getVersionFile(site.activeVersionId, '/404');
    // sampled, never awaited by the visitor: the event is for "tell me about broken links"
    if (req.method === 'GET') void service.reportNotFound(site, req.path, String(req.headers.referer ?? '')).catch(() => undefined);
    baseHeaders(res, cacheControl ?? `public, max-age=${service.cacheSeconds}`);
    if (notFound) await applyPagePolicy(service, site, site.activeVersionId, notFound.content, req, res);
    res.status(404).type('text/html; charset=utf-8');
    res.send(req.method === 'HEAD' ? undefined : (notFound?.content ?? 'Not found'));
}

/**
 * Registered with `server.errorPages.notFound`: runs after every route of the server for a request nobody answered. A live site at the root without hosts answers its own 404
 * page for every address except `/api`, `/ws` and `/qd`; `true` when it did.
 */
export function siteNotFoundOwner(service: SiteService): (req: import('express').Request, res: Response) => Promise<boolean> {
    return async (req, res) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || RESERVED.test(req.path)) return false;
        const site = pickSite(await service.routingTable(), hostnameOf(req.hostname || String(req.headers.host ?? '')), req.path);
        if (!site || site.pathPrefix !== '' || site.hosts.length > 0) return false;
        await sendSiteNotFound(service, site, req, res);
        return true;
    };
}

function sendFile(method: string, res: Response, file: VersionFileRecord, content: string | Buffer): void {
    const type = /^(text\/|application\/xml)/.test(file.contentType) && !/charset/i.test(file.contentType) ? `${file.contentType}; charset=utf-8` : file.contentType;
    res.status(file.status || 200).type(type);
    res.send(method === 'HEAD' ? undefined : content);
}

/**
 * A file with regions, filled for this request: rows only of the collections the site may use (any other is "unavailable", whatever the file says). An item file needs
 * its row: none is a 404 of the site, a source that is down (or a collection the site no longer may use) a 503 with `Retry-After: 30` and the 404 design.
 */
async function sendFilled(service: SiteService, entry: RoutingEntry, file: VersionFileRecord, collections: string[], key: string | undefined, req: import('express').Request, res: Response): Promise<void> {
    const site = await service.store.getSite(entry.siteId);
    const text = Buffer.isBuffer(file.content) ? file.content.toString('utf8') : String(file.content);
    const fetched = new Map<string, { rows: DataRow[]; fields: string[] } | null>();
    const allowedMap = site ? await service.data.allowed(site) : undefined;
    if (site && allowedMap) {
        const allowed = allowedMap;
        for (const id of collections) {
            const c = allowed.get(id);
            if (!c) {
                fetched.set(id, null);
                continue;
            }
            try {
                const { rows } = await service.data.rows(site, id, undefined, allowed);
                fetched.set(id, { rows: rows as DataRow[], fields: c.fields.map((f) => f.name) });
            } catch (err) {
                if (!(err instanceof SourceUnavailableError)) throw err;
                fetched.set(id, null);
            }
        }
    }
    let row: DataRow | null | undefined;
    if (key !== undefined) {
        const first = text.startsWith('<!--qs:item {') ? scanRegions(text).regions[0] : undefined;
        let id = '';
        try {
            id = String((JSON.parse(first?.json ?? '{}') as { collection?: unknown }).collection ?? '');
        } catch {
            id = '';
        }
        let found: DataRow | null = null;
        let down = !site || !id || fetched.get(id) === null;
        if (!down) {
            try {
                found = (await service.data.row(site!, id, key, allowedMap)) as DataRow | null;
            } catch (err) {
                if (!(err instanceof SourceUnavailableError)) throw err;
                down = true;
            }
        }
        if (down || !found) {
            const notFound = await service.store.getVersionFile(entry.activeVersionId, '/404');
            baseHeaders(res, down ? 'no-store' : `public, max-age=${Math.min(service.cacheSeconds, service.dataCacheSeconds)}`);
            if (down) res.set('Retry-After', '30');
            res.status(down ? 503 : 404).type('text/html; charset=utf-8');
            if (notFound) await applyPagePolicy(service, entry, entry.activeVersionId, String(notFound.content), req, res);
            res.send(req.method === 'HEAD' ? undefined : (notFound?.content ?? (down ? 'Unavailable' : 'Not found')));
            return;
        }
        row = found;
    }
    const raw = String(req.query.p ?? '');
    const page = /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : 1;
    const body = fillTemplate(text, { rows: (c) => fetched.get(c) ?? null, row, page, url: req.url });
    const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
    baseHeaders(res, `public, max-age=${Math.min(service.cacheSeconds, service.dataCacheSeconds)}`);
    // a page gets the page policy; the filled sitemap never does: sandboxed, nothing loadable
    if (/^text\/html/i.test(file.contentType)) await applyPagePolicy(service, entry, entry.activeVersionId, body, req, res);
    else res.set('Content-Security-Policy', THEME_FILE_CSP);
    res.set('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
    }
    sendFile(req.method, res, { ...file, status: file.status || 200 }, body);
}
