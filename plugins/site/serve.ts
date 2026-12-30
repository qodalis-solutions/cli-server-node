import type { RequestHandler, Response } from 'express';
import type { RoutingEntry } from './model';
import type { SiteService } from './service';

/** Sent on every response of a site: no script, styles and images from the site, frames of two video hosts, forms to itself. */
export const SITE_CSP =
    "default-src 'none'; img-src 'self' data: https:; style-src 'self'; frame-src https://www.youtube-nocookie.com https://player.vimeo.com; form-action 'self'; base-uri 'none'; frame-ancestors 'self'";

/** The host name of a `Host` header value: lower case, no port, no brackets of an IPv6 literal (as the server's `hostnameOf`). */
export function hostnameOf(value: string): string {
    const v = value.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '');
    if (v.startsWith('[')) return v.slice(1, v.indexOf(']') === -1 ? undefined : v.indexOf(']'));
    return v.replace(/:\d*$/, '');
}

const RESERVED = /^\/(api|ws|qd)(\/|$)/;

/** The site of a request: among the sites whose prefix matches, one that lists the host wins over one with no hosts, then the longest prefix. */
export function pickSite(table: RoutingEntry[], host: string, path: string): RoutingEntry | undefined {
    const matching = table.filter((s) => (s.pathPrefix === '' || path === s.pathPrefix || path.startsWith(`${s.pathPrefix}/`)) && (s.hosts.length === 0 || s.hosts.includes(host)));
    matching.sort((a, b) => Number(b.hosts.length > 0) - Number(a.hosts.length > 0) || b.pathPrefix.length - a.pathPrefix.length);
    return matching[0];
}

function baseHeaders(res: Response, cacheControl: string): void {
    res.set({ 'Content-Security-Policy': SITE_CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Cache-Control': cacheControl });
}

/**
 * The handler at the server's root (mounted as the plugin's `rootHandler`): GET and HEAD only, never `/api/`, `/ws/` or `/qd/`. It finds the site of the request by host and
 * path, then: a trailing slash is a 301 to the path without it; a file of the active version is a 200 (`ETag`, 304 on `If-None-Match`); else a redirect is a 301; else
 * the version's `/404` file with 404, except for a site without prefix and hosts, where the request goes on to the host application (`next()`).
 */
export function createSiteHandler(service: SiteService): RequestHandler {
    return (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const path = req.path;
        if (RESERVED.test(path)) return next();
        void (async () => {
            const host = hostnameOf(req.hostname || String(req.headers.host ?? ''));
            const site = pickSite(await service.routingTable(), host, path);
            if (!site) return next();
            const maxAge = `public, max-age=${service.cacheSeconds}`;
            const search = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            if (path.length > 1 && path.endsWith('/')) {
                baseHeaders(res, maxAge);
                res.redirect(301, `${path.replace(/\/+$/, '') || '/'}${search}`);
                return;
            }
            const rel = path.slice(site.pathPrefix.length) || '/';
            const file = await service.store.getVersionFile(site.activeVersionId, rel);
            if (file) {
                baseHeaders(res, rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : maxAge);
                res.set('ETag', file.etag);
                if (req.headers['if-none-match'] === file.etag && file.status === 200) {
                    res.status(304).end();
                    return;
                }
                const type = /^(text\/|application\/xml)/.test(file.contentType) && !/charset/i.test(file.contentType) ? `${file.contentType}; charset=utf-8` : file.contentType;
                res.status(file.status || 200).type(type);
                res.send(req.method === 'HEAD' ? undefined : file.content);
                return;
            }
            const redirect = await service.store.findRedirect(site.siteId, rel);
            if (redirect) {
                baseHeaders(res, maxAge);
                res.redirect(301, redirect.toPath.startsWith('/') ? `${site.pathPrefix}${redirect.toPath}` : redirect.toPath);
                return;
            }
            if (site.pathPrefix === '' && site.hosts.length === 0) return next();
            const notFound = await service.store.getVersionFile(site.activeVersionId, '/404');
            baseHeaders(res, maxAge);
            res.status(404).type('text/html; charset=utf-8');
            res.send(req.method === 'HEAD' ? undefined : (notFound?.content ?? 'Not found'));
        })().catch(next);
    };
}
