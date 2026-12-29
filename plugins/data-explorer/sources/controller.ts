import { Router, type Request, type Response } from 'express';
import { DataExplorerSourceError } from '@qodalis/cli-server-abstractions';
import { readPaging, sendPagingError, PagingError } from '../paging';
import { scrubJsonErrors } from '../data-explorer-scrub';
import type { DataExplorerSourceInput, DataExplorerSourceManager } from './manager';

/** The permission that manages sources. */
export const DATA_ADMIN_PERMISSION = 'data:admin';

export interface DataExplorerSourcesRouterOptions {
    manager: () => DataExplorerSourceManager | undefined;
    /** Whether the request's caller holds the permission (an open server answers by its own rule). */
    can: (req: Request, permission: string) => boolean;
    /** Tells the audit log what was done (never a credential: a source holds none). */
    audit?: (req: Request, event: string, details: string) => void;
}

/** What a source takes (`DataExplorerSourceInput`). */
const SOURCE_KEYS = ['name', 'description', 'type', 'connection', 'readOnly', 'timeoutMs', 'maxRows', 'masking', 'maskColumns', 'dropColumns', 'allowedObjects', 'requiredPermissions', 'exportPermissions', 'audit'] as const;

const STATUS: Record<DataExplorerSourceError['code'], number> = { invalid: 400, exists: 409, read_only_origin: 409, version_conflict: 409, not_found: 404 };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * The routes under `/api/qcli/data-explorer/admin/sources` (every one needs `data:admin`; the prefix keeps needing `data:query`):
 * `GET /` paged `{ items, total }` (`page`, `size`, `q`), `POST /` (201), `POST /test`, `GET|PUT|DELETE /{name}` (`PUT` takes `expectedVersion`).
 * Errors are `{ error, code }` (and `fields` for `invalid`): 400 invalid, 404 not_found, 409 exists, read_only_origin and version_conflict.
 */
export function createSourcesAdminRouter(options: DataExplorerSourcesRouterOptions): Router {
    const router = Router();
    router.use(scrubJsonErrors);
    router.use((req: Request, res: Response, next) => {
        if (!options.can(req, DATA_ADMIN_PERMISSION)) {
            res.status(403).json({ error: `forbidden: missing permission ${DATA_ADMIN_PERMISSION}`, code: 'forbidden' });
            return;
        }
        if (!options.manager()) {
            res.status(503).json({ error: 'the data sources are not started yet', code: 'not_ready' });
            return;
        }
        next();
    });

    const route =
        (handler: (req: Request, res: Response, manager: DataExplorerSourceManager) => Promise<void> | void) =>
        async (req: Request, res: Response): Promise<void> => {
            try {
                await handler(req, res, options.manager()!);
            } catch (err) {
                if (err instanceof DataExplorerSourceError) {
                    res.status(STATUS[err.code]).json({ error: err.message, code: err.code, ...(err.fields ? { fields: err.fields } : {}) });
                    return;
                }
                if (err instanceof PagingError && sendPagingError(err, res)) return;
                res.status(500).json({ error: 'the data sources could not be read or changed', code: 'internal_error' });
            }
        };

    /** The body, a JSON object that holds no key the request does not take (an ignored key would let it look like it worked). */
    const knownBodyOf = (req: Request, allowed: readonly string[]): Record<string, unknown> => {
        const body = bodyOf(req);
        const key = Object.keys(body).find((k) => !allowed.includes(k));
        if (key !== undefined) throw new DataExplorerSourceError('invalid', `${JSON.stringify(key)} is not a field of this request: it takes ${allowed.join(', ')}`, { [key]: 'is not a field of this request' });
        return body;
    };

    const bodyOf = (req: Request): Record<string, unknown> => {
        if (!isRecord(req.body)) throw new DataExplorerSourceError('invalid', 'the request body must be a JSON object');
        return req.body;
    };

    router.get(
        '/',
        route((req, res, manager) => {
            const paging = readPaging(req.query) ?? { page: 1, size: 20, skip: 0 };
            res.json(manager.list({ page: paging.page, size: paging.size, ...(typeof req.query.q === 'string' ? { q: req.query.q } : {}) }));
        }),
    );

    router.post(
        '/test',
        route(async (req, res, manager) => {
            const body = knownBodyOf(req, ['connection', 'type']);
            if (typeof body.connection !== 'string' || !body.connection.trim()) throw new DataExplorerSourceError('invalid', 'connection is required', { connection: 'name the connection to test' });
            res.json(await manager.test({ connection: body.connection, ...(typeof body.type === 'string' && body.type ? { type: body.type } : {}) }));
        }),
    );

    router.post(
        '/',
        route(async (req, res, manager) => {
            const created = await manager.create(knownBodyOf(req, SOURCE_KEYS) as DataExplorerSourceInput);
            options.audit?.(req, 'data_source_created', created.name);
            res.status(201).json(created);
        }),
    );

    router.get(
        '/:name',
        route((req, res, manager) => {
            const found = manager.get(req.params.name);
            if (!found) throw new DataExplorerSourceError('not_found', `no data source named ${req.params.name}`);
            res.json(found);
        }),
    );

    router.put(
        '/:name',
        route(async (req, res, manager) => {
            const { expectedVersion, ...input } = knownBodyOf(req, [...SOURCE_KEYS, 'expectedVersion']);
            if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion)) throw new DataExplorerSourceError('invalid', 'expectedVersion is required', { expectedVersion: 'send the version the edit is based on' });
            if (typeof input.name === 'string' && input.name !== req.params.name) throw new DataExplorerSourceError('invalid', 'the name of a source cannot change', { name: 'a source keeps its name' });
            const updated = await manager.update(req.params.name, input as DataExplorerSourceInput, expectedVersion);
            options.audit?.(req, 'data_source_updated', updated.name);
            res.json(updated);
        }),
    );

    router.delete(
        '/:name',
        route(async (req, res, manager) => {
            if (!(await manager.delete(req.params.name))) throw new DataExplorerSourceError('not_found', `no data source named ${req.params.name}`);
            options.audit?.(req, 'data_source_deleted', req.params.name);
            res.json({ deleted: true });
        }),
    );

    return router;
}
