import { Router, Request, Response } from 'express';
import { DataExplorerCaller, DataExplorerErrorCode, DataExplorerExecuteRequest, scrubSecrets } from '@qodalis/cli-server-abstractions';
import { BadRequest, MAX_BROWSE_PAGE_SIZE, MAX_CURSOR_LENGTH, MAX_OBJECTS_PAGE_SIZE, MAX_REQUEST_ID_LENGTH, MAX_RELATIONS_LIMIT, isRecord, optionalInteger, optionalParameterTypes, optionalParameters, optionalRequestId, optionalString, postFailureParts, refusalParts, requireString } from './data-explorer-input';
import { matchesText, pageOf, readPaging, sendPagingError } from './paging';
import { DataExplorerRegistry } from './data-explorer-registry';
import { DataExplorerExecutor } from './data-explorer-executor';
import { DEFAULT_EXPORT_MAX_ROWS, DataExplorerOperationResult } from './data-explorer-operations';
import { DATA_EXPLORER_EXPORT_FORMATS, DATA_EXPLORER_EXPORT_TYPES, DataExplorerExportFormat, DataExplorerExportWriter, writeExport } from './data-explorer-export';
import { missingPermissions } from './data-explorer-policy';
import { createSavedQueriesRouter } from './saved-queries/controller';
import { scrubJsonErrors, scrubbedErrorHandler } from './data-explorer-scrub';
import { canManageSavedQueries } from './saved-queries/service';
import type { SavedQueryAuditEntry } from './saved-queries/service';
import type { DataExplorerSavedQueryStore } from './saved-queries/store';
import type { DataExplorerSourceType } from '@qodalis/cli-server-abstractions';

/** Options of the data explorer routes. */
export interface DataExplorerControllerOptions {
    /** Who makes a request (permissions, rate limit, audit); the server supplies it. */
    caller?: (req: Request) => DataExplorerCaller | undefined;
    /**
     * Saved queries: the store, read on every request (none: the routes under `/saved-queries` answer 404 and the
     * sources say `savedQueries: false`), and where their audit entries go. Without this option the routes are not mounted.
     */
    savedQueries?: {
        store: () => DataExplorerSavedQueryStore | undefined;
        audit?: () => ((entry: SavedQueryAuditEntry) => Promise<void>) | undefined;
    };
    /** The installed source types, for `GET /source-types` (read on every request: provider plugins load later). */
    sourceTypes?: () => DataExplorerSourceType[];
    /** The routes under `/admin/sources` (the manager of stored sources, the permission check); without them the path is not served. */
    sourcesAdmin?: () => Router | undefined;
}

export {
    BadRequest,
    MAX_BROWSE_PAGE_SIZE,
    MAX_CURSOR_LENGTH,
    MAX_NAME_LENGTH,
    MAX_OBJECTS_PAGE_SIZE,
    MAX_RELATIONS_LIMIT,
    MAX_REQUEST_ID_LENGTH,
    optionalInteger,
    optionalParameterTypes,
    optionalParameters,
    optionalRequestId,
    optionalString,
    requireString,
} from './data-explorer-input';

/** The JSON body of a POST, or 400 when it is not an object. */
function bodyOf(req: Request): Record<string, unknown> {
    if (!isRecord(req.body)) throw new BadRequest('The request body must be a JSON object.');
    return req.body;
}

/** An AbortController that fires when the client goes away before the answer ended (as the CLI's stream route does). */
function abortOnClose(res: Response): AbortController {
    const controller = new AbortController();
    // The response's close, not the request's: the request's fires once its body is read
    res.on('close', () => {
        if (!res.writableEnded) controller.abort();
    });
    return controller;
}

/** `yyyyMMdd-HHmmss` in UTC. */
function stamp(date: Date): string {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`;
}

/** The download's name: the source's letters, digits, `-` and `_` and a timestamp. */
function exportFileName(source: string, format: DataExplorerExportFormat): string {
    const name = source.replace(/[^A-Za-z0-9_-]/g, '') || 'export';
    return `${name}-${stamp(new Date())}.${DATA_EXPLORER_EXPORT_TYPES[format].extension}`;
}

/**
 * Creates the data explorer REST controller router.
 *
 * Routes (relative to mount point):
 * - GET  /sources          - the data sources the caller may use, with kind, terms, capabilities and row limit
 * - GET  /schema           - a source's schema (allowed tables, without dropped columns)
 * - GET  /objects          - a page of a source's objects (tables, collections, keys, indices)
 * - GET  /objects/describe - one object: fields, indexes, references, properties and a sample
 * - POST /objects/browse   - a page of an object's rows, sorted by a described field
 * - POST /objects/count    - the number of rows of an object
 * - GET  /relations        - the objects of a source with their fields and the foreign keys among them (a diagram)
 * - GET  /access           - who the source connects as and what that account may do (`grants` and `roles` need `data:manage`)
 * - POST /execute          - run a query (one or several statements)
 * - POST /explain          - the plan of a query, without running it
 * - POST /cancel           - stop a running request by its `requestId` (204, or 404)
 * - POST /export           - stream the rows of a query or an object as CSV, JSON or NDJSON
 * - GET/POST /saved-queries, GET/PUT/DELETE /saved-queries/{id} - the caller's saved queries and the shared ones (see `saved-queries/controller.ts`)
 *
 * Refusals map to 403 `forbidden`, 404 `unknown_source` and `unknown_object`, 409 `duplicate_request`, 429
 * `rate_limited`. Other refusals are 400 `{ error, errorCode }` on the GET routes and 200 `success: false` on the POST
 * routes. `/execute`, `/explain`, browse, count and `/export` abort the run when the client disconnects.
 *
 * @param registry - Registry of available data sources.
 * @param executor - Service that runs queries with the source's rules and limits.
 * @param options - How to tell who makes a request.
 * @returns An Express router.
 */
export function createDataExplorerController(
    registry: DataExplorerRegistry,
    executor: DataExplorerExecutor,
    options: DataExplorerControllerOptions = {},
): Router {
    const router = Router();
    // Every JSON answer of the routes below, errors of routes and of the router, leave through the scrubber
    router.use(scrubJsonErrors);
    const callerOf = (req: Request) => options.caller?.(req);

    /** Runs a route; a bad input is 400 `{ error }`, an unexpected throw 500 with the error's message only. */
    const route =
        (handler: (req: Request, res: Response) => Promise<void> | void) =>
        async (req: Request, res: Response): Promise<void> => {
            try {
                await handler(req, res);
            } catch (err: any) {
                if (res.headersSent) {
                    res.destroy();
                    return;
                }
                if (err instanceof BadRequest) {
                    res.status(400).json({ error: err.message, errorCode: 'invalid_argument' });
                    return;
                }
                if (sendPagingError(err, res)) return;
                res.status(500).json({ error: scrubSecrets(err?.message ?? String(err)), errorCode: 'internal_error' });
            }
        };

    /** Answers a refusal of a GET route: the code's own status, else 400. */
    const sendRefusal = (res: Response, failure: { error: string; errorCode?: DataExplorerErrorCode }): void => {
        const { status, body } = refusalParts(failure);
        res.status(status).json(body);
    };

    /**
     * Answers the failure of a POST route: the code's own status when it has one (`{ error, errorCode }`), else 200 with
     * `success: false` like `/execute`.
     */
    const sendPostFailure = (res: Response, failure: { success: false; source: string; error: string; errorCode?: DataExplorerErrorCode }): void => {
        const { status, body } = postFailureParts(failure);
        res.status(status).json(body);
    };

    /** The success part of an operation's answer, without the `success` flag the executor adds. */
    const withoutFlag = <T extends { success: true }>(result: T): Omit<T, 'success'> => {
        const { success: _success, ...rest } = result;
        return rest;
    };

    router.get('/sources', (req: Request, res: Response) => {
        const caller = callerOf(req);
        const hasStore = !!options.savedQueries?.store();
        res.json(registry.getSources(caller, { savedQueries: hasStore, manageSavedQueries: hasStore && canManageSavedQueries(caller) }));
    });

    router.get('/source-types', (_req: Request, res: Response) => {
        res.json(
            (options.sourceTypes?.() ?? []).map((t) => ({
                type: t.type,
                title: t.title,
                connectionTypes: t.connectionTypes,
                language: t.language,
                ...(t.dialect ? { dialect: t.dialect } : {}),
                ...(t.kind ? { kind: t.kind } : {}),
                ...(t.settings?.length ? { settings: t.settings } : {}),
            })),
        );
    });

    router.use('/admin/sources', (req: Request, res: Response, next) => {
        const admin = options.sourcesAdmin?.();
        if (admin) admin(req, res, next);
        else next();
    });

    if (options.savedQueries) {
        router.use(
            '/saved-queries',
            createSavedQueriesRouter({ registry, store: options.savedQueries.store, caller: options.caller, audit: options.savedQueries.audit }),
        );
    }

    router.get('/schema', async (req: Request, res: Response) => {
        const source = req.query.source as string;
        if (!source) {
            res.status(400).json({ error: '"source" query parameter is required.', errorCode: 'invalid_argument' });
            return;
        }

        const entry = registry.get(source);
        if (!entry) {
            res.status(404).json({ error: `Unknown data source: '${source}'`, errorCode: 'unknown_source' });
            return;
        }

        const { provider, options: sourceOptions } = entry;
        try {
            const missing = missingPermissions(sourceOptions.requiredPermissions, callerOf(req));
            if (missing.length) {
                res.status(403).json({ error: `forbidden: missing permission ${missing.join(', ')}`, errorCode: 'forbidden' });
                return;
            }
            if (!provider.getSchemaAsync) {
                res.status(404).json({ error: 'Schema introspection is not supported by this data source.', errorCode: 'not_supported' });
                return;
            }
            const paging = readPaging(req.query);
            const schema = (await registry.schemaOf(entry, ['1', 'true'].includes(String(req.query.refresh ?? ''))))!;
            if (!paging) {
                res.json(schema);
                return;
            }
            // Paged: the tables (each with its columns), `q` over the table name, by name
            const tables = schema.tables.filter((t) => matchesText(req.query.q, t.name)).sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
            res.json({ source: schema.source, ...pageOf(tables, paging) });
        } catch (err: any) {
            if (sendPagingError(err, res)) return;
            res.status(500).json({ error: scrubSecrets(err?.message ?? String(err)), errorCode: 'internal_error' });
        }
    });

    router.get(
        '/objects',
        route(async (req, res) => {
            const source = requireString(req.query.source, 'source');
            const request = {
                namespace: optionalString(req.query.namespace, 'namespace'),
                q: optionalString(req.query.q, 'q'),
                page: optionalInteger(req.query.page, 'page', 1, 1_000_000),
                size: optionalInteger(req.query.size, 'size', 1, MAX_OBJECTS_PAGE_SIZE),
                cursor: optionalString(req.query.cursor, 'cursor', MAX_CURSOR_LENGTH),
            };
            const signal = abortOnClose(res).signal;
            const result = await executor.listObjects(source, request, callerOf(req), { signal });
            if (!result.success) return sendRefusal(res, result);
            res.json(withoutFlag(result));
        }),
    );

    router.get(
        '/objects/describe',
        route(async (req, res) => {
            const source = requireString(req.query.source, 'source');
            const object = requireString(req.query.object, 'object');
            const signal = abortOnClose(res).signal;
            const result = await executor.describeObject(source, object, callerOf(req), { signal });
            if (!result.success) return sendRefusal(res, result);
            res.json(withoutFlag(result));
        }),
    );

    router.get(
        '/relations',
        route(async (req, res) => {
            const source = requireString(req.query.source, 'source');
            const request = {
                namespace: optionalString(req.query.namespace, 'namespace'),
                q: optionalString(req.query.q, 'q'),
                limit: optionalInteger(req.query.limit, 'limit', 1, MAX_RELATIONS_LIMIT),
            };
            const signal = abortOnClose(res).signal;
            const result = await executor.listRelations(source, request, callerOf(req), { signal });
            if (!result.success) return sendRefusal(res, result);
            res.json(withoutFlag(result));
        }),
    );

    router.get(
        '/access',
        route(async (req, res) => {
            const source = requireString(req.query.source, 'source');
            const refresh = req.query.refresh;
            if (refresh !== undefined && refresh !== '' && refresh !== 'true' && refresh !== 'false') throw new BadRequest('"refresh" must be true or false.');
            const request = {
                q: optionalString(req.query.q, 'q'),
                page: optionalInteger(req.query.page, 'page', 1, 1_000_000),
                size: optionalInteger(req.query.size, 'size', 1, MAX_OBJECTS_PAGE_SIZE),
                refresh: refresh === 'true',
            };
            const signal = abortOnClose(res).signal;
            const result = await executor.describeAccess(source, request, callerOf(req), { signal });
            if (!result.success) return sendRefusal(res, result);
            res.json(withoutFlag(result));
        }),
    );

    router.post(
        '/objects/browse',
        route(async (req, res) => {
            const body = bodyOf(req);
            const source = requireString(body.source, 'source');
            const object = requireString(body.object, 'object');
            let sort: { field: string; descending?: boolean } | undefined;
            if (body.sort !== undefined && body.sort !== null) {
                if (!isRecord(body.sort)) throw new BadRequest('"sort" must be an object with a "field".');
                if (body.sort.descending !== undefined && typeof body.sort.descending !== 'boolean') throw new BadRequest('"sort.descending" must be a boolean.');
                sort = { field: requireString(body.sort.field, 'sort.field'), ...(body.sort.descending !== undefined ? { descending: body.sort.descending } : {}) };
            }
            const call = {
                object,
                page: optionalInteger(body.page, 'page', 1, 1_000_000),
                size: optionalInteger(body.size, 'size', 1, MAX_BROWSE_PAGE_SIZE),
                cursor: optionalString(body.cursor, 'cursor', MAX_CURSOR_LENGTH),
                sort,
                requestId: optionalRequestId(body.requestId),
            };
            const signal = abortOnClose(res).signal;
            const result = await executor.browseObject(source, call, callerOf(req), { signal });
            if (!result.success) return sendPostFailure(res, result);
            res.json({ ...result, error: null });
        }),
    );

    router.post(
        '/objects/count',
        route(async (req, res) => {
            const body = bodyOf(req);
            const source = requireString(body.source, 'source');
            const object = requireString(body.object, 'object');
            const signal = abortOnClose(res).signal;
            const result = await executor.countObject(source, object, callerOf(req), { signal });
            if (!result.success) return sendPostFailure(res, result);
            res.json(withoutFlag(result));
        }),
    );

    router.post(
        '/execute',
        route(async (req, res) => {
            const body = req.body as DataExplorerExecuteRequest;

            if (!body || !body.source || !body.query) {
                res.status(400).json({
                    error: 'Request body must include "source" and "query" fields.',
                    errorCode: 'invalid_argument',
                });
                return;
            }
            if (typeof body.source !== 'string' || typeof body.query !== 'string') throw new BadRequest('"source" and "query" must be strings.');
            optionalParameters(body.parameters);
            optionalRequestId(body.requestId);
            const { statement } = body;
            if (statement !== undefined && statement !== 'all' && !(typeof statement === 'number' && Number.isInteger(statement) && statement >= 0)) {
                throw new BadRequest('"statement" must be "all" or the number of a statement.');
            }
            for (const flag of ['confirmWrites', 'confirmed'] as const) {
                if (body[flag] !== undefined && typeof body[flag] !== 'boolean') throw new BadRequest(`"${flag}" must be a boolean.`);
            }
            if (body.confirmationToken !== undefined && typeof body.confirmationToken !== 'string') throw new BadRequest('"confirmationToken" must be a string.');
            optionalParameterTypes(body.parameterTypes);

            const signal = abortOnClose(res).signal;
            const result = await executor.executeAsync(body, callerOf(req), { signal });
            if (result.errorCode === 'forbidden') {
                res.status(403).json({ error: result.error, errorCode: 'forbidden' });
                return;
            }
            if (result.errorCode === 'rate_limited') {
                res.status(429).json({ error: result.error, errorCode: 'rate_limited' });
                return;
            }
            if (result.errorCode === 'duplicate_request') {
                res.status(409).json({ error: result.error, errorCode: result.errorCode });
                return;
            }
            res.json(result);
        }),
    );

    router.post(
        '/explain',
        route(async (req, res) => {
            const body = bodyOf(req);
            const call = {
                source: requireString(body.source, 'source'),
                query: requireString(body.query, 'query', Number.MAX_SAFE_INTEGER),
                parameters: optionalParameters(body.parameters),
                parameterTypes: optionalParameterTypes(body.parameterTypes),
                requestId: optionalRequestId(body.requestId),
            };
            const signal = abortOnClose(res).signal;
            const result = await executor.explain(call, callerOf(req), { signal });
            if (!result.success) return sendPostFailure(res, result);
            res.json(withoutFlag(result));
        }),
    );

    router.post(
        '/cancel',
        route((req, res) => {
            const requestId = requireString(bodyOf(req).requestId, 'requestId', MAX_REQUEST_ID_LENGTH);
            if (!executor.running.cancel(requestId, callerOf(req))) {
                res.status(404).json({ error: 'No running request has that id.', errorCode: 'not_found' });
                return;
            }
            res.status(204).end();
        }),
    );

    router.post(
        '/export',
        route(async (req, res) => {
            const body = bodyOf(req);
            const source = requireString(body.source, 'source');
            const format = body.format;
            if (typeof format !== 'string' || !(DATA_EXPLORER_EXPORT_FORMATS as readonly string[]).includes(format)) {
                throw new BadRequest(`"format" must be one of ${DATA_EXPLORER_EXPORT_FORMATS.join(', ')}.`);
            }
            const query = body.query === undefined || body.query === null ? undefined : requireString(body.query, 'query', Number.MAX_SAFE_INTEGER);
            const object = body.object === undefined || body.object === null ? undefined : requireString(body.object, 'object');
            if ((query === undefined) === (object === undefined)) throw new BadRequest('Give either "query" or "object" to export.');
            const call = { source, query, object, parameters: optionalParameters(body.parameters), parameterTypes: optionalParameterTypes(body.parameterTypes), requestId: optionalRequestId(body.requestId) };
            const type = DATA_EXPLORER_EXPORT_TYPES[format as DataExplorerExportFormat];

            const signal = abortOnClose(res).signal;
            const sent: { writer?: DataExplorerExportWriter } = {};
            // The status line and headers go out with the first rows, so a refusal or an early failure is still a JSON error
            const begin = (): DataExplorerExportWriter => {
                if (sent.writer) return sent.writer;
                const max = registry.get(source)?.options.exportMaxRows;
                res.status(200);
                res.setHeader('Content-Type', type.contentType);
                res.setHeader('Content-Disposition', `attachment; filename="${exportFileName(source, format as DataExplorerExportFormat)}"`);
                res.setHeader('X-Qcli-Export-Max-Rows', String(max && max > 0 ? Math.floor(max) : DEFAULT_EXPORT_MAX_ROWS));
                res.setHeader('Cache-Control', 'no-store');
                sent.writer = writeExport(format as DataExplorerExportFormat, res);
                return sent.writer;
            };
            const result: DataExplorerOperationResult<{ rows: number; truncated: boolean }> = await executor.exportRows(
                call,
                callerOf(req),
                { signal },
                (columns, rows) => begin().onRows(columns, rows),
            );
            if (sent.writer) {
                // Rows were sent: a failure now ends the stream and breaks the connection, so the download is not a short file
                if (result.success) await sent.writer.end();
                else res.destroy();
                return;
            }
            if (!result.success) return sendPostFailure(res, result);
            await begin().end();
        }),
    );

    router.use(scrubbedErrorHandler);
    return router;
}
