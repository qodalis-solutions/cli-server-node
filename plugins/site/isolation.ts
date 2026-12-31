import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { IncomingMessage } from 'http';
import { RESERVED, createSiteHandler, sendSiteNotFound } from './serve';
import { withRequestHosts } from './request-hosts';
import { normalizeHost, type SiteService } from './service';

/** The anonymous public routes of the site plugin (`/api/qd/site/public/...`). */
const PUBLIC = '/api/qd/site/public/';

/** The host names a request carries: the `Host` header and the forwarded host, as the server derived it. A name that is a site's isolated host in any of them makes it isolated. */
function hostNames(headers: IncomingMessage['headers'], derived?: string): string[] {
    const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0] : v) ?? '';
    // every value of X-Forwarded-Host (a comma list, a repeated header: Node joins repeated values with a comma) counts, not only the first
    const forwarded = (Array.isArray(headers['x-forwarded-host']) ? headers['x-forwarded-host'] : [one(headers['x-forwarded-host'])]).flatMap((v) => v.split(','));
    return [one(headers.host), ...forwarded, derived ?? ''].map((h) => h.trim()).filter(Boolean);
}

/**
 * The gate of "a site and the Console on one address": a request whose host is one of an isolated site's hosts is answered only with that site, before every other route of the
 * server (`http`) and every WebSocket upgrade (`upgrade`, asked by the socket managers before anything else). The site answers with its pages, its built files, its redirects,
 * robots and sitemap (the site handler), the public routes of its own uploads, forms and buttons, and the public routes the enabled block packs declare; everything else (the
 * Console, the private API, the sockets, other plugins' routes, another site's public routes) is the site's 404 page.
 */
export function createSiteGate(service: SiteService): { http: RequestHandler; upgrade: (req: IncomingMessage) => Promise<boolean> } {
    // the site the gate found for this request, so the handler serves that one only
    const found = new WeakMap<object, string>();
    const siteHandler = createSiteHandler(service, (req) => found.get(req));
    const isolatedOf = (req: IncomingMessage, derived?: string) => service.isolatedSiteOf(hostNames(req.headers, derived));

    /** Whether a public request is for this site's own resources, or for a route a pack declares. */
    async function allowedPublic(siteId: string, req: Request): Promise<boolean> {
        const path = req.path;
        if (path.startsWith(PUBLIC)) {
            const parts = path.slice(PUBLIC.length).split('/');
            if ((req.method === 'GET' || req.method === 'HEAD') && parts[0] === 'media' && parts.length === 3) return (await service.store.getMedia(parts[1]))?.siteId === siteId;
            if (req.method === 'POST' && parts[0] === 'sites' && parts[2] === 'actions' && parts.length === 4) return parts[1] === siteId;
            if (req.method === 'POST' && parts[0] === 'forms' && parts.length === 2) return (await service.siteOfForm(parts[1])) === siteId;
            return false;
        }
        // a route a pack declares: exact, or a prefix when it ends in `/`
        return service.blocks.bundlePacks().some((p) => (p.publicRoutes ?? []).some((r) => (r.endsWith('/') ? path.startsWith(r) : path === r)));
    }

    const http: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
        void (async () => {
            const names = hostNames(req.headers, req.hostname);
            const isolated = await service.isolatedSiteOf(names);
            // the rest of the request keeps the host names the gate judged (the lock-out refusal reads them)
            if (!isolated) return withRequestHosts(names, () => next());
            found.set(req, isolated.siteId);
            // the answer depends on which host name the request carried: a cache must not hand it to a request for another name (the Console's own address with a forged X-Forwarded-Host)
            res.vary('Host');
            res.vary('X-Forwarded-Host');
            const path = req.path;
            if ((req.method === 'GET' || req.method === 'HEAD') && !RESERVED.test(path)) {
                // the site's own handler; whatever it does not serve is the site's 404 page
                return void siteHandler(req, res, () => void notFound(isolated.siteId, req, res).catch(next));
            }
            if (RESERVED.test(path) && (await allowedPublic(isolated.siteId, req))) return next();
            await notFound(isolated.siteId, req, res, true);
        })().catch(next);
    };

    /** The site's 404 page when it has a live version (any path, also one outside its prefix), else a plain 404. A `refusal` is an answer the gate itself makes (a route that is not the site's): `no-store`. */
    async function notFound(siteId: string, req: Request, res: Response, refusal = false): Promise<void> {
        const entry = (await service.routingTable()).find((e) => e.siteId === siteId);
        if ((req.method === 'GET' || req.method === 'HEAD') && entry) return sendSiteNotFound(service, entry, req, res, refusal ? 'no-store' : undefined);
        res.status(404);
        if (refusal) res.set('Cache-Control', 'no-store');
        if (req.method === 'GET' || req.method === 'HEAD') res.type('text/plain; charset=utf-8').send(req.method === 'HEAD' ? undefined : 'Not found');
        else res.json({ error: 'not found', code: 'not_found' });
    }

    return { http, upgrade: async (req) => !(await isolatedOf(req)) };
}

export { normalizeHost };
