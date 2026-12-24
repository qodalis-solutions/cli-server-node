import { NextFunction, Request, RequestHandler, Response, Router, json } from 'express';
import { HttpError, UsersPermissions, hasPermission, type UsersPluginResult } from '@qodalis/cli-server-plugin-users';
import { PROVIDER_ID_PATTERN } from './model';
import { toAscii } from './return-to';
import { IDENTITY_PREFIX, IdentityService } from './service';

const wrap =
    (fn: (req: Request, res: Response) => Promise<unknown> | unknown): RequestHandler =>
    (req, res, next) => {
        Promise.resolve()
            .then(() => fn(req, res))
            .catch(next);
    };

/** Errors in the users plugin's shape, with `code`. */
function errors(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
    if (res.headersSent) return;
    if (err instanceof HttpError) {
        res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
        return;
    }
    const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
    if (status === 413) {
        res.status(413).json({ error: 'request body too large', code: 'payload_too_large' });
        return;
    }
    if (status >= 400 && status < 500) {
        res.status(status).json({ error: (err as { type?: string }).type === 'entity.parse.failed' ? 'invalid JSON body' : 'bad request', code: 'bad_request' });
        return;
    }
    console.error('[identity] unhandled error:', err);
    res.status(500).json({ error: 'internal server error', code: 'internal_error' });
}

/**
 * The routes of section 4 under `/api/v1/qcli/identity`: `GET /providers`, `GET /:provider/start`, `GET /:provider/callback`
 * (public), and for signed-in callers `GET /links`, `POST /link-intents`, `POST /links/confirm`, `DELETE /links/:provider`
 * (the last three: a session only), and for administrators
 * `GET /users/:id/links` and `DELETE /users/:id/links/:provider`.
 */
export function createIdentityRouter(service: IdentityService, users: UsersPluginResult): Router {
    const router = Router();
    const guard = users.requireAuth();
    // The users guard answers { error } only (401, 403, 500): the identity routes always carry a code
    const signedIn: RequestHandler = (req, res, next) => {
        const send = res.json.bind(res);
        res.json = (body: unknown) => {
            const b = body as { error?: unknown; code?: unknown } | undefined;
            if (res.statusCode >= 400 && b && typeof b === 'object' && typeof b.error === 'string' && b.code === undefined) {
                const code = res.statusCode === 401 ? 'unauthorized' : res.statusCode === 403 ? 'forbidden' : res.statusCode >= 500 ? 'internal_error' : 'bad_request';
                return send({ ...b, code });
            }
            return send(body);
        };
        guard(req, res, next);
    };
    const caller = (req: Request) => req.qcliCaller!;
    /** A session only: an API token (any kind, any scope) never changes the sign-in methods of an account. */
    const sessionOnly: RequestHandler = (req, _res, next) => {
        if (caller(req).tokenId !== null) return next(new HttpError(403, 'API tokens cannot change sign-in methods', 'forbidden'));
        next();
    };

    /** The body limit holds even when an earlier parser of the app already read the body with a larger one. */
    const limited = (bytes: number): RequestHandler[] => [
        (req, _res, next) => {
            const declared = Number(req.headers['content-length']);
            const parsed = req.body && typeof req.body === 'object' ? Buffer.byteLength(JSON.stringify(req.body)) : 0;
            if (declared > bytes || parsed > bytes) return next(Object.assign(new Error('request entity too large'), { status: 413, type: 'entity.too.large' }));
            next();
        },
        json({ limit: bytes }),
    ];

    router.get('/providers', (_req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(service.publicInfo());
    });

    router.get('/links', signedIn, wrap(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(await service.linksView(caller(req).userId));
    }));

    router.post('/link-intents', signedIn, sessionOnly, ...limited(4096), wrap(async (req, res) => {
        const provider = (req.body as { provider?: unknown } | undefined)?.provider;
        if (typeof provider !== 'string' || !PROVIDER_ID_PATTERN.test(provider)) throw new HttpError(400, 'provider is required', 'invalid_provider');
        if (!service.usable(provider)) throw new HttpError(404, 'unknown provider', 'unknown_provider');
        res.setHeader('Cache-Control', 'no-store');
        res.json(service.createIntent(caller(req).userId, provider));
    }));

    router.post('/links/confirm', signedIn, sessionOnly, ...limited(8192), wrap(async (req, res) => {
        const c = caller(req);
        const link = await service.confirmLink(c.userId, c.userName, (req.body as { code?: unknown } | undefined)?.code, req.ip);
        res.setHeader('Cache-Control', 'no-store');
        res.json({ link });
    }));

    router.delete('/links/:provider', signedIn, sessionOnly, wrap(async (req, res) => {
        const c = caller(req);
        await service.unlink(c.userId, req.params.provider, { name: c.userName, id: c.userId }, true, req.ip);
        res.status(204).end();
    }));

    const target = async (req: Request, permission: string) => {
        const c = caller(req);
        if (!hasPermission(c.permissions, permission)) throw new HttpError(403, `forbidden: missing permission ${permission}`, 'forbidden');
        const user = await users.userStore.getUser(req.params.id);
        if (!user) throw new HttpError(404, 'user not found', 'user_not_found');
        return { c, user };
    };

    router.get('/users/:id/links', signedIn, wrap(async (req, res) => {
        const { user } = await target(req, UsersPermissions.UsersRead);
        res.setHeader('Cache-Control', 'no-store');
        res.json(await service.linksView(user.id));
    }));

    router.delete('/users/:id/links/:provider', signedIn, wrap(async (req, res) => {
        const { c, user } = await target(req, UsersPermissions.UsersUpdate);
        await service.unlink(user.id, req.params.provider, { name: c.userName, id: c.userId, permissions: c.permissions, tokenId: c.tokenId }, false, req.ip);
        res.status(204).end();
    }));

    router.get('/:provider/start', wrap(async (req, res) => {
        const { location, setCookie } = await service.start(req, req.params.provider);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Set-Cookie', setCookie);
        res.redirect(302, toAscii(location));
    }));

    router.get('/:provider/callback', wrap(async (req, res) => {
        const { location, clearCookie } = await service.callback(req, req.params.provider);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Set-Cookie', clearCookie);
        res.redirect(302, toAscii(location));
    }));

    router.use(errors);
    return router;
}

export { IDENTITY_PREFIX };
