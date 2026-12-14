import { Router, Request, Response } from 'express';
import { matchesText, pageOf, readPaging, sendPagingError } from '@qodalis/cli-server-abstractions';

/** Dependency providing access to connected WebSocket client metadata. */
export interface WsClientsDeps {
    getClients: () => Array<{
        id: string;
        connectedAt: string;
        remoteAddress: string;
        type: string;
    }>;
}

/**
 * Creates the WebSocket clients controller router.
 *
 * Routes:
 * - GET / — list connected WebSocket clients
 */
export function createWsClientsController(deps: WsClientsDeps): Router {
    const router = Router();

    router.get('/', (req: Request, res: Response): void => {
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
