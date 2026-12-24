import { Router, Request, Response } from 'express';
import { pageOf, pagingOf, sendPagingError } from '@qodalis/cli-server-abstractions';
import type { CliEventCatalog } from '../events/cli-event-catalog';

/**
 * `/api/v1/qcli/events` (the gate requires `events:read`):
 * - `GET /catalog?q=&page=&size=` → `{ items: [{ type, description, group, source, permission?, schema?, sample? }], total }`,
 *   sorted by type; `q` matches the type and the description.
 */
export function createCliEventsController(catalog: CliEventCatalog): Router {
    const router = Router();

    router.get('/catalog', (req: Request, res: Response) => {
        let paging;
        try {
            paging = pagingOf(req.query);
        } catch (err) {
            if (sendPagingError(err, res)) return;
            throw err;
        }
        res.json(pageOf(catalog.search(req.query.q), paging));
    });

    return router;
}
