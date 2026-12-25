import { Router, Request, Response } from 'express';
import { hasCliPermission, matchesText, pageOf, readPaging, sendPagingError } from '@qodalis/cli-server-abstractions';

/** Dependency providing access to connected WebSocket client metadata. */
export interface WsClientsDeps {
    getClients: () => Array<{
        id: string;
        connectedAt: string;
        remoteAddress: string;
        type: string;
    }>;
}

/** The permission to see who is connected (identity and network details); the same as `GET /events/connections`. */
export const WS_CLIENTS_PERMISSION = 'events:admin';

/**
 * Creates the WebSocket clients controller router.
 *
 * Routes:
 * - GET / — list connected WebSocket clients (needs `events:admin`; the static admin of password mode may)
 */
export function createWsClientsController(deps: WsClientsDeps): Router {
    const router = Router();

    router.get('/', (req: Request, res: Response): void => {
        // The caller as the users plugin's gate or the Console session knows them (the static admin of password mode has no list: may do everything)
        const gate = (req as Request & { qcliServerAuth?: { permissions: string[] } }).qcliServerAuth;
        const user = (req as Request & { user?: { permissions?: unknown } }).user;
        const permissions = gate?.permissions ?? (Array.isArray(user?.permissions) ? (user!.permissions as string[]) : ['*']);
        if (!hasCliPermission(permissions, WS_CLIENTS_PERMISSION)) {
            res.status(403).json({ error: `forbidden: missing permission ${WS_CLIENTS_PERMISSION}` });
            return;
        }
        try {
            const paging = readPaging(req.query);
            let clients = deps.getClients();
            if (typeof req.query.q === 'string' && req.query.q) clients = clients.filter((c) => matchesText(req.query.q, c.id, c.remoteAddress, c.type));
            // Without `page`: the array as before
            if (!paging) {
                res.json(clients);
                return;
            }
            // Newest connection first
            res.json(pageOf([...clients].sort((a, b) => (a.connectedAt < b.connectedAt ? 1 : a.connectedAt > b.connectedAt ? -1 : 0)), paging));
        } catch (err) {
            if (!sendPagingError(err, res)) throw err;
        }
    });

    return router;
}
