import { Router, json, urlencoded, type Request, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { siteErrorHandler, wrap } from './controller';
import { LIMITS, SiteError } from './model';
import { etagPrefix, type SiteService } from './service';
import { parseRange } from './ranges';

/** True when `If-None-Match` names the etag (or is `*`). */
const etagMatches = (header: string | undefined, etag: string): boolean =>
    (header ?? '').split(',').map((t) => t.trim().replace(/^W\//, '').replace(/^"|"$/g, '')).some((t) => t === '*' || t === etag);

/** A public post to a site in maintenance: 503 with Retry-After, whatever the client accepts (a browser form is not sent back to the page): nothing was stored and no flow started. */
const refuseMaintenance = (res: Response, retryAfter: number): void => {
    res.set('Retry-After', String(retryAfter)).status(503).json({ error: 'the site is in maintenance; try again later', code: 'maintenance' });
};

/** A site in maintenance takes no body: asked before any parser reads it (the handlers ask again, for a site that goes into maintenance in between). */
const maintenanceFirst = (siteOf: (req: Request) => Promise<string | undefined | null>, inMaintenance: (siteId: string) => Promise<{ retryAfter: number } | undefined>) =>
    (req: Request, res: Response, next: (err?: unknown) => void): void => {
        void (async () => {
            const siteId = await siteOf(req);
            const maintenance = siteId ? await inMaintenance(siteId) : undefined;
            if (maintenance) {
                res.setHeader('Cache-Control', 'no-store');
                res.setHeader('Connection', 'close');
                return refuseMaintenance(res, maintenance.retryAfter);
            }
            next();
        })().catch(next);
    };

/**
 * The page's own script sends a form post and a press as `multipart/form-data` (`fetch` with `FormData`); the other parsers read JSON and urlencoded only, so without this the fields
 * of a multipart body (the robot trap `website`, `_t`, `_page`, `_block` and the form's values) never reached the checks. Fields only: a file is refused.
 */
const multipartFields = multer({ storage: multer.memoryStorage(), limits: { fieldSize: LIMITS.maxFormBodyBytes, fields: 200, files: 0, parts: 210 } }).none();

/**
 * One total limit for the body of a public post, whatever its encoding, enforced while it is read: the bytes are counted as they stream and the request is answered 413 and cut off
 * when they pass `max` (the declared `Content-Length` is checked first, but a chunked body declares nothing, and the multipart parser has no total limit of its own). Put right before the
 * parsers and after anything that waits: it attaches its listener at once, so no chunk is lost to the parsers.
 */
const countBody = (max: number): RequestHandler => (req, res, next) => {
    let total = 0;
    const onData = (chunk: Buffer): void => {
        total += chunk.length;
        if (total <= max) return;
        req.removeListener('data', onData);
        req.unpipe();
        req.pause();
        res.setHeader('Connection', 'close');
        res.status(413).json({ error: 'the body is too large', code: 'too_large' });
        res.once('finish', () => req.destroy());
    };
    req.on('data', onData);
    next();
};

/** A form that would refuse this address anyway is refused before its body is read (the post is then not counted twice: the real check counts it). */
const busyFirst = (service: SiteService): RequestHandler => (req, res, next) => {
    // a browser's form post is answered by the handler (it goes back to the page with the message); the early refusal is for scripts
    if (!/application\/json/i.test(String(req.headers.accept ?? ''))) return next();
    void service.formBusy(req.params.formId, req.ip || req.socket?.remoteAddress || undefined).then((busy) => {
        if (!busy) return next();
        res.setHeader('Connection', 'close');
        res.status(429).json({ error: 'too many submissions; try again later', code: 'too_many_requests' });
    }, next);
};

const acceptsJson = (req: Request): boolean => /application\/json/i.test(String(req.headers.accept ?? ''));

/**
 * The public routes (`/api/qd/site/public`, anonymous): the uploads of a site and the form posts of its pages.
 *
 * `GET /media/{id}/{fileName}`: the linked file, read from the file storage by id (the file name is only for the address): `ETag`, `Accept-Ranges`, one range (206), `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: public, max-age=31536000, immutable` only when `?v=` is the first 8 letters and digits of the file's current etag, else `max-age=300`; 404 when the id is unknown or the file is missing.
 * `POST /forms/{formId}`: `application/x-www-form-urlencoded`, at most 64 KB. A browser form gets `303` back to the page (`#<block>-sent` or `#<block>-error`);
 * a request with `Accept: application/json` gets `201 { ok: true }` or `{ error, code, field? }` with 400 / 429.
 */
export function createPublicSiteController(service: SiteService): Router {
    const router = Router();

    // The public routes do not announce the framework
    router.use((_req, res, next) => {
        res.removeHeader('X-Powered-By');
        // anonymous routes carry no credentials: a sandboxed page of a site (no origin of its own) may read them
        res.set('Access-Control-Allow-Origin', '*');
        next();
    });

    router.get('/media/:id/:fileName', wrap(async (req, res) => {
        const found = await service.openMedia(req.params.id);
        if (!found) {
            res.status(404).json({ error: 'not found', code: 'not_found' });
            return;
        }
        const { media } = found;
        const quoted = `"${media.etag}"`;
        // `?v=` names the version of the file the address was built for: only then may it be cached for good
        const current = typeof req.query.v === 'string' && req.query.v === etagPrefix(media.etag);
        const headers: Record<string, string> = {
            'Content-Type': media.contentType,
            'Accept-Ranges': 'bytes',
            'Cache-Control': current ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
            'X-Content-Type-Options': 'nosniff',
            // An SVG is a document that can hold scripts and styles: it is shown only in an image, and as a page of its own it is sandboxed and empty (what the file holds now may differ from what was checked)
            'Content-Security-Policy': media.contentType === 'image/svg+xml' ? "sandbox; default-src 'none'; style-src 'unsafe-inline'" : "default-src 'none'; sandbox",
            ETag: quoted,
        };
        if (etagMatches(req.headers['if-none-match'], media.etag)) {
            res.status(304).set(headers).end();
            return;
        }
        // If-Range: the range applies only while the file is the one the caller has
        const ifRange = req.headers['if-range'];
        const rangeHeader = typeof ifRange === 'string' && ifRange !== quoted ? undefined : req.headers.range;
        const range = parseRange(rangeHeader, media.size);
        if (range.kind === 'unsatisfiable') {
            res.status(416).set({ ...headers, 'Content-Range': `bytes */${media.size}` }).end();
            return;
        }
        const [start, end] = range.kind === 'range' ? [range.start, range.end] : [0, media.size - 1];
        if (range.kind === 'range') headers['Content-Range'] = `bytes ${start}-${end}/${media.size}`;
        headers['Content-Length'] = String(media.size === 0 ? 0 : end - start + 1);
        res.status(range.kind === 'range' ? 206 : 200).set(headers);
        if (req.method === 'HEAD' || media.size === 0) {
            res.end();
            return;
        }
        const stream = await found.read(start, end);
        stream.on('error', () => res.destroy());
        stream.pipe(res);
    }));

    // A script of an installed theme for the preview frame of the Console (an opaque origin): by content hash, public and immutable; only `js/` of a theme whose scripts run on this server
    router.get('/theme-scripts/:id/:hash/:file', wrap(async (req, res) => {
        const bytes = await service.previewScript(req.params.id, req.params.hash, req.params.file);
        if (!bytes) {
            res.status(404).json({ error: 'not found', code: 'not_found' });
            return;
        }
        res.status(200).set({
            'Content-Type': 'text/javascript; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Content-Length': String(bytes.length),
        }).end(req.method === 'HEAD' ? undefined : bytes);
    }));

    // A press of a button that starts a flow (see "Buttons that start a flow"): a browser form gets 303 back (the message in a short-lived cookie), a script gets JSON
    router.post('/sites/:siteId/actions/:actionId', (req, _res, next) => {
        const declared = Number(req.headers['content-length']);
        next(Number.isFinite(declared) && declared > LIMITS.maxFormBodyBytes ? Object.assign(new Error('the body is too large'), { type: 'entity.too.large' }) : undefined);
    }, maintenanceFirst(async (req) => req.params.siteId, (id) => service.inMaintenance(id)), countBody(LIMITS.maxFormBodyBytes), json({ limit: LIMITS.maxFormBodyBytes }), urlencoded({ extended: false, limit: LIMITS.maxFormBodyBytes, parameterLimit: 200 }), multipartFields, wrap(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const pressing = await service.inMaintenance(req.params.siteId);
        if (pressing) return void refuseMaintenance(res, pressing.retryAfter);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const outcome = await service.actions.press(req.params.siteId, req.params.actionId, body, {
            ip: req.ip || req.socket?.remoteAddress || undefined,
            origin: req.get('origin') ?? undefined,
            referer: req.get('referer') ?? undefined,
            host: req.get('host') ?? undefined,
            scheme: req.protocol,
            userAgent: req.get('user-agent') ?? undefined,
            language: req.get('accept-language') ?? undefined,
            forwardedUntrusted: !!req.get('x-forwarded-for') && !req.app.get('trust proxy'),
        });
        if (acceptsJson(req)) {
            res.status(outcome.status).json({ ok: outcome.ok, message: outcome.message, redirect: outcome.redirect, ...(outcome.ok ? {} : { code: outcome.code }) });
            return;
        }
        // without a script the message travels in a cookie the page may show (30 seconds, the site's own path)
        res.append('Set-Cookie', `qs_action=${outcome.ok ? 'ok' : 'fail'}:${encodeURIComponent(outcome.message)}; Path=${outcome.site.pathPrefix || '/'}; Max-Age=30; SameSite=Lax${req.secure ? '; Secure' : ''}`);
        res.redirect(303, outcome.ok && outcome.redirect ? outcome.redirect : service.actions.backTo(outcome));
    }));

    router.post('/forms/:formId', (req, _res, next) => {
        // The size the client declares is checked first, before any parser (also one the host mounted before this router) reads the body
        const declared = Number(req.headers['content-length']);
        next(Number.isFinite(declared) && declared > LIMITS.maxFormBodyBytes ? Object.assign(new Error('the body is too large'), { type: 'entity.too.large' }) : undefined);
    }, maintenanceFirst((req) => service.siteOfForm(req.params.formId), (id) => service.inMaintenance(id)), busyFirst(service), countBody(LIMITS.maxFormBodyBytes), json({ limit: LIMITS.maxFormBodyBytes }), urlencoded({ extended: false, limit: LIMITS.maxFormBodyBytes, parameterLimit: 200 }), multipartFields, wrap(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const wantsJson = acceptsJson(req);
        const formSite = await service.siteOfForm(req.params.formId);
        const posting = formSite ? await service.inMaintenance(formSite) : undefined;
        if (posting) return void refuseMaintenance(res, posting.retryAfter);
        const ip = req.ip || req.socket?.remoteAddress || undefined;
        const body = (req.body ?? {}) as Record<string, unknown>;
        let outcome: Awaited<ReturnType<SiteService['submitForm']>>;
        try {
            outcome = await service.submitForm(req.params.formId, body, ip);
        } catch (err) {
            if (!(err instanceof SiteError) || err.status === 404 || wantsJson) throw err;
            // A browser form goes back to the page with the error message shown
            const form = await service.store.getForm(req.params.formId);
            const site = form ? await service.store.getSite(form.siteId) : undefined;
            if (!site) throw err;
            const block = typeof body._block === 'string' ? body._block : '';
            const page = typeof body._page === 'string' ? body._page : '';
            res.redirect(303, await service.redirectAfterForm(site, page, /^[A-Za-z0-9_-]{1,32}$/.test(block) ? block : null, false));
            return;
        }
        if (wantsJson) {
            res.status(201).json({ ok: true });
            return;
        }
        res.redirect(303, await service.redirectAfterForm(outcome.site, outcome.pagePath, outcome.blockId, true));
    }));

    router.use((_req: Request, res: Response) => {
        res.status(404).json({ error: 'not found', code: 'not_found' });
    });
    router.use(siteErrorHandler);
    return router;
}
