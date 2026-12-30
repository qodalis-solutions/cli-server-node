import { Router, json, urlencoded, type Request, type Response } from 'express';
import { siteErrorHandler, wrap } from './controller';
import { LIMITS, SiteError } from './model';
import type { SiteService } from './service';

const acceptsJson = (req: Request): boolean => /application\/json/i.test(String(req.headers.accept ?? ''));

/**
 * The public routes (`/api/qd/site/public`, anonymous): the uploads of a site and the form posts of its pages.
 *
 * `GET /media/{id}/{fileName}`: the file, `Cache-Control: public, max-age=31536000, immutable`, `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`.
 * `POST /forms/{formId}`: `application/x-www-form-urlencoded`, at most 64 KB. A browser form gets `303` back to the page (`#<block>-sent` or `#<block>-error`);
 * a request with `Accept: application/json` gets `201 { ok: true }` or `{ error, code, field? }` with 400 / 429.
 */
export function createPublicSiteController(service: SiteService): Router {
    const router = Router();

    // The public routes do not announce the framework
    router.use((_req, res, next) => {
        res.removeHeader('X-Powered-By');
        next();
    });

    router.get('/media/:id/:fileName', wrap(async (req, res) => {
        const found = await service.mediaFile(req.params.id);
        if (!found) {
            res.status(404).json({ error: 'not found', code: 'not_found' });
            return;
        }
        res.status(200).set({
            'Content-Type': found.media.contentType,
            'Content-Length': String(found.bytes.length),
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            ETag: `"${found.media.id}"`,
        });
        if (req.headers['if-none-match'] === `"${found.media.id}"`) {
            res.status(304).end();
            return;
        }
        res.end(req.method === 'HEAD' ? undefined : found.bytes);
    }));

    router.post('/forms/:formId', (req, _res, next) => {
        // The size the client declares is checked first, before any parser (also one the host mounted before this router) reads the body
        const declared = Number(req.headers['content-length']);
        next(Number.isFinite(declared) && declared > LIMITS.maxFormBodyBytes ? Object.assign(new Error('the body is too large'), { type: 'entity.too.large' }) : undefined);
    }, json({ limit: LIMITS.maxFormBodyBytes }), urlencoded({ extended: false, limit: LIMITS.maxFormBodyBytes, parameterLimit: 200 }), wrap(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const wantsJson = acceptsJson(req);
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
