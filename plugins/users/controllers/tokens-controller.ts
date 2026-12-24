import { matchesText, pageOf, readPaging } from '@qodalis/cli-server-abstractions';
import { Router, Request, Response } from 'express';
import { ICliUserStore } from '../stores/interfaces';
import { AuthService } from '../services/auth-service';
import { bodyOf } from '../services/directory-service';
import { can, getAuth, serverAccessRefused } from '../middleware/auth-middleware';
import { asyncHandler, badRequest, forbidden } from '../errors';
import { UsersPermissions as P } from '../permissions';

/**
 * API tokens resource. Expects the auth middleware to have run.
 *
 * - `GET    /`          — own tokens (`?all=true` with `tokens:read`: every user's)
 * - `POST   /`          — create a token (a session, or the host's sign-in with `apiTokensWithExternalAuth`) → `201 { token, apiToken }`
 * - `DELETE /:id`       — revoke (owner or `tokens:revoke`; otherwise 404)
 */
export function createTokensController(authService: AuthService, userStore: ICliUserStore): Router {
    const router = Router();

    router.get('/', asyncHandler(async (req: Request, res: Response) => {
        const auth = getAuth(req);
        const allParam = req.query.all;
        if (allParam !== undefined && allParam !== 'true' && allParam !== 'false') {
            throw badRequest('all must be true or false');
        }
        const all = allParam === 'true';
        // An account without the server access permission sees its own tokens only
        if (all && req.qcliNoServerAccess) throw serverAccessRefused();
        if (all && !can(req, P.TokensRead)) {
            throw forbidden(`forbidden: missing permission ${P.TokensRead}`);
        }
        const tokens = await authService.listApiTokens(all ? undefined : auth.user.id);
        const names = new Map<string, string>([[auth.user.id, auth.user.name]]);
        for (const t of tokens) {
            if (!names.has(t.userId)) {
                names.set(t.userId, (await userStore.getUser(t.userId))?.name ?? t.userId);
            }
        }
        const views = tokens.map((t) => authService.toApiTokenView(t, names.get(t.userId)!));
        const paging = readPaging(req.query);
        if (!paging) {
            // `usage` only when a usage provider is registered (the public-api plugin)
            res.json(await authService.withTokenUsage(views));
            return;
        }
        // Paged: `q` over name and user, `user` (id or name); newest first; `usage` only for the page
        const user = typeof req.query.user === 'string' && req.query.user ? req.query.user : undefined;
        const found = views
            .filter((v) => (!user || v.userId === user || v.userName.toLowerCase() === user.toLowerCase()) && matchesText(req.query.q, v.name, v.userName))
            .sort((a, b) => b.createdAt - a.createdAt);
        const page = pageOf(found, paging);
        res.json({ items: await authService.withTokenUsage(page.items), total: page.total });
    }));

    router.post('/', asyncHandler(async (req: Request, res: Response) => {
        const auth = getAuth(req);
        if (auth.apiToken) {
            throw forbidden('forbidden: API tokens cannot create tokens');
        }
        const { token, apiToken } = await authService.createApiToken(auth, bodyOf(req));
        res.status(201).json({ token, apiToken: authService.toApiTokenView(apiToken, auth.user.name) });
    }));

    router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
        const auth = getAuth(req);
        if (req.qcliNoServerAccess && !(await authService.listApiTokens(auth.user.id)).some((t) => t.id === req.params.id)) {
            throw serverAccessRefused();
        }
        await authService.revokeApiToken(auth, req.params.id, can(req, P.TokensRevoke));
        res.status(204).end();
    }));

    return router;
}
