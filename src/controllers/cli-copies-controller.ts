import { Router, Request, Response } from 'express';
import type { CopiesService } from '../events/copies';
import { HEARTBEAT_MS, COPY_TTL_MS } from '../events/copies';

export interface CliCopiesControllerDeps {
    copies: CopiesService;
    /** Whether the stores, the transport and the plugins are started. */
    ready(): boolean;
    /** Whether the caller holds the permission (every one on a server without sign-in, except admin ones for an anonymous caller). */
    can(req: Request, permission: string): boolean;
    /** The events transport's name. */
    transport(): string;
}

/**
 * `/api/v1/qcli/status/live`, `/ready` (no sign-in, nothing revealed) and `/copies` (`admin:access`): the copies and their heartbeats (contract 29.1).
 * Mounted ahead of the admin plugin's own `/status` routes, so they answer on every server.
 */
export function createCliCopiesController(deps: CliCopiesControllerDeps): Router {
    const router = Router();
    router.get('/live', (_req: Request, res: Response) => {
        res.set('Cache-Control', 'no-store').json({ status: 'ok' });
    });
    router.get('/ready', (_req: Request, res: Response) => {
        res.set('Cache-Control', 'no-store');
        if (deps.ready()) res.json({ status: 'ok' });
        else res.status(503).end();
    });
    router.get('/copies', (req: Request, res: Response) => {
        if (!deps.can(req, 'admin:access')) {
            res.status(403).json({ error: 'forbidden: missing permission admin:access' });
            return;
        }
        const now = Date.now();
        res.json({
            instanceId: deps.copies.build().instanceId,
            transport: deps.transport(),
            heartbeatSeconds: HEARTBEAT_MS / 1000,
            keptSeconds: COPY_TTL_MS / 1000,
            droppedHeartbeats: deps.copies.droppedHeartbeats,
            items: deps.copies.copies(now),
            problems: deps.copies.problems().map((p) => ({ kind: p.kind, key: p.key, title: p.title, detail: p.detail, since: new Date(p.since).toISOString() })),
        });
    });
    return router;
}
