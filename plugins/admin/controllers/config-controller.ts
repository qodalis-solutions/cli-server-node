import { Router, Request, Response } from 'express';
import {
    cliConfigContext,
    isCliConfigError,
    type CliConfigContext,
    type ICliConfigService,
} from '@qodalis/cli-server-abstractions';
import type { AuthenticatedRequest } from '../auth/auth-middleware';

/** The caller as the users plugin's gate authenticated it (`req.qcliServerAuth` on a protected server). */
interface GateCaller {
    userId: string;
    userName: string;
    permissions: string[];
}

/**
 * Who is asking: the server's caller on a protected server, else the Console session (a users
 * session carries its permissions; the static admin of password mode may do everything).
 */
export function configContextOf(req: Request): CliConfigContext {
    const gate = (req as Request & { qcliServerAuth?: GateCaller }).qcliServerAuth;
    if (gate) return cliConfigContext({ userId: gate.userId, userName: gate.userName, permissions: gate.permissions }, 'api');
    const user = (req as AuthenticatedRequest).user;
    const permissions = Array.isArray(user?.permissions) ? (user!.permissions as string[]) : ['*'];
    return cliConfigContext({ userName: user?.username ?? 'admin', permissions }, 'api');
}

function sendError(res: Response, err: unknown): void {
    if (isCliConfigError(err)) {
        res.status(err.status).json(err.toJSON());
        return;
    }
    console.error('[qcli-admin] config request failed:', (err as Error)?.message ?? err);
    res.status(500).json({ error: 'internal server error' });
}

/**
 * The config API over the server's config providers (`builder.config`):
 *
 * - `GET /` — `{ defaultStore, providers: [...] }`: the store providers use unless they have their own, and the providers the caller may see (`config:read`), each stored one with its `store`
 * - `GET /choices/:provider?q=&<params>` — `{ items, total }`: the options a choice provider offers the caller (at most 200 in `items`, `total` the matches); 404 `unknown_choice_provider`
 * - `GET /:provider` — one provider
 * - `PATCH /:provider/:section` — `{ changes, version? }` (`config:write`): 200 with the section,
 *   400 `{ error, errors }` per key, 403, 404, 409 `{ error, version }` when the version is stale
 */
export function createConfigController(getService: () => ICliConfigService | undefined): Router {
    const router = Router();

    const service = (res: Response): ICliConfigService | undefined => {
        const s = getService();
        if (!s) res.status(404).json({ error: 'config providers are not available on this server' });
        return s;
    };

    router.get('/', async (req: Request, res: Response) => {
        const s = service(res);
        if (!s) return;
        try {
            res.setHeader('Cache-Control', 'no-store');
            const providers = await s.list(configContextOf(req));
            res.json({ defaultStore: s.describeDefaultStore(), providers });
        } catch (err) {
            sendError(res, err);
        }
    });

    // The options of a choice provider for the caller: ?q= filters, every other query parameter is a parameter of the provider
    router.get('/choices/:provider', async (req: Request, res: Response) => {
        const s = service(res);
        if (!s) return;
        if (!s.choices) {
            res.status(404).json({ error: 'choice providers are not available on this server', code: 'unknown_choice_provider' });
            return;
        }
        try {
            res.setHeader('Cache-Control', 'no-store');
            const params: Record<string, string> = {};
            let q: string | undefined;
            for (const [key, value] of Object.entries(req.query)) {
                const text = Array.isArray(value) ? String(value[0] ?? '') : typeof value === 'string' ? value : undefined;
                if (text === undefined) continue;
                if (key === 'q') q = text;
                else params[key] = text;
            }
            res.json(await s.choices(req.params.provider, { ...(q ? { q } : {}), params }, configContextOf(req)));
        } catch (err) {
            sendError(res, err);
        }
    });

    router.get('/:provider', async (req: Request, res: Response) => {
        const s = service(res);
        if (!s) return;
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.json(await s.get(req.params.provider, configContextOf(req)));
        } catch (err) {
            sendError(res, err);
        }
    });

    router.patch('/:provider/:section', async (req: Request, res: Response) => {
        const s = service(res);
        if (!s) return;
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            res.status(400).json({ error: 'Request body must be a JSON object' });
            return;
        }
        try {
            res.json(await s.update(req.params.provider, req.params.section, { changes: body.changes, version: body.version }, configContextOf(req)));
        } catch (err) {
            sendError(res, err);
        }
    });

    return router;
}
