import { Router, Request, Response } from 'express';
import { QD_PLUGINS_INSTALL_PERMISSION, QD_UPDATES_READ_PERMISSION, hasQdPermission } from '@qodalis/server-abstractions';
import type { UpdateCheckerApi } from '../services/update-checker';

/** True when the caller may see and check the updates: `updates:read` or `plugins:install` (anyone without sign-in). */
export function canReadUpdates(permissions: readonly string[] | undefined | null): boolean {
    if (!permissions) return true;
    return hasQdPermission(permissions, QD_UPDATES_READ_PERMISSION) || hasQdPermission(permissions, QD_PLUGINS_INSTALL_PERMISSION);
}

/**
 * `/api/v1/qd/updates` (`updates:read` or `plugins:install` on a protected server):
 * - `GET /` → the last check's result (`checkedAt`, `checking`, `server`, `consolePlugins` (also as `dashboardPlugins`), `serverPlugins`,
 *   `codePlugins`, `count`, `error?`);
 * - `POST /check` → checks now and answers the new result.
 */
export function createUpdatesController(checker: UpdateCheckerApi): Router {
    const router = Router();
    router.use((req: Request, res: Response, next) => {
        const auth = (req as Request & { qdServerAuth?: { permissions?: string[] } }).qdServerAuth;
        if (auth && !canReadUpdates(auth.permissions ?? [])) {
            res.status(403).json({ error: `forbidden: missing permission ${QD_UPDATES_READ_PERMISSION}` });
            return;
        }
        next();
    });

    router.get('/', async (_req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(await checker.current());
    });

    router.post('/check', async (_req: Request, res: Response) => {
        try {
            res.json(await checker.check());
        } catch (err) {
            res.status(502).json({ error: (err as Error)?.message ?? 'update check failed' });
        }
    });

    return router;
}
