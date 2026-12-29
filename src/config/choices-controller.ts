import { Router, type Request, type Response } from 'express';
import { type QdConfigContext } from '@qodalis/server-abstractions';
import type { QdConfigChoices } from './qd-config-choices';

export interface QdChoicesRouterOptions {
    choices: () => QdConfigChoices;
    /** Who asks: `hasPermission` answers for the caller (every permission on a server that does not protect itself). */
    caller: (req: Request) => QdConfigContext;
}

/**
 * `GET /api/v1/qd/choices/{provider}?q=&<params>` → `{ items, total }` (at most 50 items): the options of a choice provider for the caller. Any signed-in
 * caller (and an unprotected server) may ask; a provider that needs a permission answers an empty list without it. 404 `unknown_choice_provider`.
 * `/api/v1/qd/config/choices/{provider}` (the admin plugin, `config:read`) answers through the same registry.
 */
export function createChoicesRouter(options: QdChoicesRouterOptions): Router {
    const router = Router();
    router.get('/:provider', async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const choices = options.choices();
        const id = req.params.provider;
        if (!choices.has(id)) {
            res.status(404).json({ error: `unknown choice provider: ${id}`, code: 'unknown_choice_provider' });
            return;
        }
        const params: Record<string, string> = {};
        let q: string | undefined;
        for (const [key, value] of Object.entries(req.query)) {
            const text = Array.isArray(value) ? String(value[0] ?? '') : typeof value === 'string' ? value : undefined;
            if (text === undefined) continue;
            if (key === 'q') q = text;
            else params[key] = text;
        }
        try {
            res.json(await choices.list(id, { ...(q ? { q } : {}), params, caller: options.caller(req) }));
        } catch (err) {
            console.error('[qd] choices request failed:', (err as Error)?.message ?? err);
            res.status(500).json({ error: 'internal server error' });
        }
    });
    return router;
}
