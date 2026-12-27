import { Router, Request, Response } from 'express';
import { scrubSecrets } from '@qodalis/cli-server-abstractions';
import type { DataExplorerCaller } from '@qodalis/cli-server-abstractions';
import { scrubJsonErrors, scrubbedErrorHandler } from '../data-explorer-scrub';
import { PagingError, readPaging, sendPagingError } from '../paging';
import type { DataExplorerRegistry } from '../data-explorer-registry';
import { canUseSource } from '../data-explorer-policy';
import { SavedQueryError, SavedQueryService } from './service';
import type { SavedQueryAuditEntry, SavedQuerySourceView } from './service';
import type { DataExplorerSavedQueryStore, SavedQueryScope } from './store';

/** What the saved queries routes need from the server. */
export interface SavedQueriesRouterOptions {
    registry: DataExplorerRegistry;
    /** The store, read on every request (the plugin that owns it may load after the routes are mounted); none: every route is 404. */
    store: () => DataExplorerSavedQueryStore | undefined;
    /** Who makes a request. */
    caller?: (req: Request) => DataExplorerCaller | undefined;
    /** Where audit entries go, read on every write. */
    audit?: () => ((entry: SavedQueryAuditEntry) => Promise<void>) | undefined;
}

const SCOPES: readonly SavedQueryScope[] = ['mine', 'shared', 'all'];
const MAX_FILTER_LENGTH = 200;

/** The sources as the service sees them: all registered, each marked usable by the caller's permissions. */
export function sourceViews(registry: DataExplorerRegistry, caller: DataExplorerCaller | undefined): SavedQuerySourceView[] {
    return registry.names().map((name) => {
        const entry = registry.get(name)!;
        return { name, language: String(entry.options.language), usable: canUseSource(entry.options, caller) };
    });
}

/**
 * The saved queries router, mounted by the data explorer router at `/saved-queries`:
 * - GET    /       - the queries the caller may see (`source`, `q`, `scope`, `page`, `size`) as `{ items, total }`
 * - POST   /       - save a query (201)
 * - GET    /{id}   - one query (404 when it is not the caller's to see)
 * - PUT    /{id}   - change a query (`version` is required; 409 `{ error, current }` when it changed)
 * - DELETE /{id}   - delete a query (204)
 */
export function createSavedQueriesRouter(options: SavedQueriesRouterOptions): Router {
    const router = Router();
    router.use(scrubJsonErrors);
    let service: SavedQueryService | undefined;
    const serviceOf = (store: DataExplorerSavedQueryStore): SavedQueryService => {
        if (service?.store !== store) {
            service = new SavedQueryService({
                store,
                sources: (caller) => sourceViews(options.registry, caller),
                audit: () => options.audit?.(),
            });
        }
        return service;
    };

    const route =
        (handler: (service: SavedQueryService, caller: DataExplorerCaller | undefined, req: Request, res: Response) => Promise<void>) =>
        async (req: Request, res: Response): Promise<void> => {
            const store = options.store();
            if (!store) {
                res.status(404).json({ error: 'Saved queries are not available on this server.', errorCode: 'not_supported' });
                return;
            }
            try {
                await handler(serviceOf(store), options.caller?.(req), req, res);
            } catch (err: any) {
                if (res.headersSent) return;
                if (err instanceof SavedQueryError) {
                    res.status(err.status).json({ error: err.message, errorCode: err.errorCode, ...(err.current ? { current: err.current } : {}) });
                    return;
                }
                if (err instanceof PagingError) {
                    sendPagingError(err, res);
                    return;
                }
                res.status(500).json({ error: scrubSecrets(err?.message ?? String(err)), errorCode: 'internal_error' });
            }
        };

    /** A query-string value that must be a short string when present. */
    const text = (value: unknown, name: string): string | undefined => {
        if (value === undefined || value === '') return undefined;
        if (typeof value !== 'string' || value.length > MAX_FILTER_LENGTH) throw new SavedQueryError(400, `"${name}" must be a string of at most ${MAX_FILTER_LENGTH} characters.`);
        return value;
    };

    router.get(
        '/',
        route(async (svc, caller, req, res) => {
            // `page` defaults to 1 here (readPaging has no paging without it), `size` to 20
            const paging = readPaging({ ...req.query, page: req.query.page ?? 1 } as Record<string, unknown>)!;
            const scope = text(req.query.scope, 'scope') ?? 'all';
            if (!SCOPES.includes(scope as SavedQueryScope)) throw new SavedQueryError(400, '"scope" must be mine, shared or all.');
            const source = text(req.query.source, 'source');
            const q = text(req.query.q, 'q');
            res.json(await svc.list(caller, { ...(source !== undefined ? { source } : {}), ...(q !== undefined ? { q } : {}), scope: scope as SavedQueryScope, page: paging.page, size: paging.size }));
        }),
    );

    router.post(
        '/',
        route(async (svc, caller, req, res) => {
            res.status(201).json(await svc.create(caller, req.body));
        }),
    );

    router.get(
        '/:id',
        route(async (svc, caller, req, res) => {
            res.json(await svc.get(caller, req.params.id));
        }),
    );

    router.put(
        '/:id',
        route(async (svc, caller, req, res) => {
            res.json(await svc.update(caller, req.params.id, req.body));
        }),
    );

    router.delete(
        '/:id',
        route(async (svc, caller, req, res) => {
            await svc.remove(caller, req.params.id);
            res.status(204).end();
        }),
    );

    router.use(scrubbedErrorHandler);
    return router;
}
