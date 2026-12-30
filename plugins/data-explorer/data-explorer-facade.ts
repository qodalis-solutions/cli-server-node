/**
 * The data explorer's operations as one set of functions over raw arguments: what the `data_*` MCP tools and the
 * `data` server command call (the REST routes share its input rules and refusal statuses, `data-explorer-input.ts`).
 * Each function takes the arguments as a JSON object (the tool's input; the command builds the same object from its
 * flags), checks them with the one set of rules, runs the executor as the given caller (its permissions, rate limit,
 * allowed objects, masking, read-only rule, row cap and audit apply) and answers a {@link DataAnswer}.
 *
 * It never throws for a refusal or a failure: `ok` is false and `data` holds `{ error, errorCode?, ... }`. A big integer
 * in an answer is its digits as a string (`wire`). A statement that changes data runs only with the `confirmationToken`
 * of the answer that listed it (`confirmation_required`, `ok` false, `confirmation` set): there is no other way.
 */
import { Writable } from 'stream';
import { DataExplorerCaller, DataExplorerErrorCode, DataExplorerExecuteRequest, DataExplorerResult, scrubSecrets } from '@qodalis/server-abstractions';
import type { DataExplorerRegistry } from './data-explorer-registry';
import type { DataExplorerExecutor } from './data-explorer-executor';
import { DATA_EXPLORER_EXPORT_FORMATS, DataExplorerExportFormat, writeExport } from './data-explorer-export';
import { missingPermissions } from './data-explorer-policy';
import {
    BadRequest,
    MAX_BROWSE_PAGE_SIZE,
    MAX_CURSOR_LENGTH,
    MAX_OBJECTS_PAGE_SIZE,
    MAX_RELATIONS_LIMIT,
    isRecord,
    optionalInteger,
    optionalParameterTypes,
    optionalParameters,
    optionalRequestId,
    optionalString,
    postFailureParts,
    refusalParts,
    requireString,
} from './data-explorer-input';
import { SavedQueryError, SavedQueryService, canManageSavedQueries } from './saved-queries/service';
import type { SavedQueryAuditEntry } from './saved-queries/service';
import { sourceViews } from './saved-queries/controller';
import type { DataExplorerSavedQueryStore } from './saved-queries/store';

/** The name the facade is shared under (`context.services.get('data-explorer.facade')`). */
export const DATA_EXPLORER_FACADE_SERVICE = 'data-explorer.facade';

/** Rows an export returns as text unless the call asks for fewer or more (the source's own `exportMaxRows` still applies). */
export const EXPORT_DEFAULT_ROWS = 1000;
/** The most rows one export call may return as text. */
export const EXPORT_MAX_ROWS = 10_000;

const SAVED_SCOPES = ['mine', 'shared', 'all'] as const;

/** An argument refused by a rule of the facade itself (the shared readers throw {@link BadRequest}). */
class InvalidArgument extends Error {
    constructor(
        message: string,
        readonly code: string = 'invalid_argument',
    ) {
        super(message);
    }
}

/**
 * The `errorCode` a failure carries when its route names none: what its HTTP status stands for. The REST routes answer the same codes (a body
 * `{ error, errorCode }`), so a client tells a failure by its code whether it asked over REST, MCP or the `data` command.
 */
export function errorCodeOfStatus(status: number): string {
    if (status === 400) return 'invalid_argument';
    if (status === 401) return 'unauthorized';
    if (status === 403) return 'forbidden';
    if (status === 404) return 'not_found';
    if (status === 409) return 'conflict';
    if (status === 413) return 'query_too_long';
    if (status === 429) return 'rate_limited';
    return status >= 500 ? 'internal_error' : 'failed';
}

/** What an operation answers. */
export interface DataAnswer {
    /** The operation succeeded (a request that needs confirmation is not a success). */
    ok: boolean;
    /** The HTTP status the REST route answers with. */
    status: number;
    /** The structured answer (what the MCP tools return as structured content): the REST answer, or `{ error, errorCode?, ... }`. */
    data: Record<string, any>;
    /** The JSON the REST route sends for the same request (equal to `data` except for browse, bad arguments and `/execute` refusals). */
    body: unknown;
    /** The failure's message (scrubbed of credentials), when `ok` is false. */
    error?: string;
    /** The failure's code, when it has one. */
    errorCode?: string;
    /** The executor's result of a query (also when it failed or needs confirmation). */
    result?: DataExplorerResult;
    /** Set when the request changes data and was not run: the statements and the token that confirms exactly this request. */
    confirmation?: NonNullable<DataExplorerResult['confirmation']>;
}

/** Who calls and how the call stops. */
export interface DataCall {
    caller?: DataExplorerCaller;
    signal?: AbortSignal;
}

/** What the facade reads from the server, on every call (the sources may be added after it is made). */
export interface DataExplorerFacadeOptions {
    registry: () => DataExplorerRegistry | undefined;
    executor: () => DataExplorerExecutor | undefined;
    /** The saved queries the server keeps (without it, or while the store is absent, saved queries answer `not_supported`). */
    savedQueries?: {
        store: () => DataExplorerSavedQueryStore | undefined;
        audit?: () => ((entry: SavedQueryAuditEntry) => Promise<void>) | undefined;
    };
    /** Who runs the current command (the server's caller of the request in flight); the `data` command reads it. */
    currentCaller?: () => DataExplorerCaller | undefined;
}

/** A value as plain JSON: a big integer is its digits as a string, `undefined` fields are left out. */
export function wire<T = Record<string, any>>(value: unknown): T {
    return JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v))) as T;
}

/** The statement of a script to run: `all`, absent or the number of one (from 0). */
function statementOf(args: Record<string, unknown>): 'all' | number | undefined {
    const value = args.statement;
    if (value === undefined || value === null) return undefined;
    if (value === 'all') return 'all';
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new InvalidArgument('"statement" must be "all" or the number of a statement, from 0.');
    return value;
}

/** The `parameterTypes` of a call as a request member. */
function withTypes(args: Record<string, unknown>): { parameterTypes?: Record<string, string> } {
    const parameterTypes = optionalParameterTypes(args.parameterTypes);
    return parameterTypes ? { parameterTypes } : {};
}

/** The operations. Make one per server (the sources are read on every call). */
export class DataExplorerFacade {
    private service?: SavedQueryService;

    constructor(private readonly options: DataExplorerFacadeOptions) {}

    /** The caller of the command in flight, as the server knows it (undefined: an open server or no request). */
    currentCaller(): DataExplorerCaller | undefined {
        return this.options.currentCaller?.();
    }

    // ── Answers ─────────────────────────────────────────────────────

    private fail(status: number, raw: string, given?: string, extra: Record<string, unknown> = {}, body?: unknown): DataAnswer {
        // The one place every failure is made: never a credential of a connection string, and always a code (the route's own, else the one its status stands for)
        const error = scrubSecrets(raw);
        const code = given || errorCodeOfStatus(status);
        return {
            ok: false,
            status,
            error,
            errorCode: code,
            data: { error, errorCode: code, ...extra },
            body: body ?? { error, errorCode: code },
        };
    }

    private success(data: Record<string, unknown>, status = 200, body: unknown = data): DataAnswer {
        return { ok: true, status, data, body };
    }

    /** A refusal of the executor: a GET route answers it with `refusalParts`, a POST route with `postFailureParts`. */
    private refusal(failure: { error: string; errorCode?: DataExplorerErrorCode }, verb: 'get' | 'post'): DataAnswer {
        const { status, body } = verb === 'get' ? refusalParts(failure) : postFailureParts({ success: false, ...failure });
        // A failure without a code is the database's own error (`query_failed`); the REST body of it carries the message only
        return this.fail(status, failure.error || 'The operation failed', failure.errorCode ?? 'query_failed', {}, body);
    }

    /** Runs an operation: a refused argument and an unexpected error are answers (never thrown). */
    private async guard(fn: () => Promise<DataAnswer>): Promise<DataAnswer> {
        try {
            return await fn();
        } catch (err) {
            if (err instanceof InvalidArgument) return this.fail(400, err.message, err.code, {}, { error: scrubSecrets(err.message), errorCode: err.code });
            if (err instanceof BadRequest) return this.fail(400, err.message, 'invalid_argument', {}, { error: scrubSecrets(err.message), errorCode: 'invalid_argument' });
            if (err instanceof SavedQueryError) {
                const current = err.current ? wire(err.current) : undefined;
                return this.fail(err.status, err.message, err.errorCode, { status: err.status, ...(current ? { current } : {}) }, { error: scrubSecrets(err.message), errorCode: err.errorCode, ...(current ? { current } : {}) });
            }
            const code = (err as { code?: unknown } | undefined)?.code;
            return this.fail(500, (err as Error)?.message || String(err), typeof code === 'string' ? code : 'internal_error', {}, { error: scrubSecrets((err as Error)?.message || String(err)), errorCode: typeof code === 'string' ? code : 'internal_error' });
        }
    }

    private parts(): { registry: DataExplorerRegistry; executor: DataExplorerExecutor } | undefined {
        const registry = this.options.registry();
        const executor = this.options.executor();
        return registry && executor ? { registry, executor } : undefined;
    }

    private unknownSource(source: string): DataAnswer {
        return this.fail(404, `Unknown data source: '${source}'`, 'unknown_source');
    }

    /** The result of an operation of the executor as an answer (a GET route's refusal or a POST route's). */
    private operation(result: { success: true } | { success: false; error: string; errorCode?: DataExplorerErrorCode }, verb: 'get' | 'post'): DataAnswer {
        if (!result.success) return this.refusal(result, verb);
        const { success: _success, ...rest } = result as Record<string, unknown>;
        return this.success(wire(rest));
    }

    // ── Sources and schema ──────────────────────────────────────────

    /** `GET /sources`: the sources the caller may use. */
    async sources(call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const registry = this.options.registry();
            const store = this.options.savedQueries?.store();
            const hasStore = !!store;
            const sources = registry ? wire<unknown[]>(registry.getSources(call.caller, { savedQueries: hasStore, manageSavedQueries: hasStore && canManageSavedQueries(call.caller) })) : [];
            return this.success({ sources }, 200, sources);
        });
    }

    /** `GET /schema` without paging: the allowed tables and their columns. */
    async schema(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const source = requireString(args.source, 'source');
            const parts = this.parts();
            const entry = parts?.registry.get(source);
            if (!parts || !entry) return this.fail(404, `Unknown data source: '${source}'`, 'unknown_source', {}, { error: `Unknown data source: '${source}'`, errorCode: 'unknown_source' });
            const missing = missingPermissions(entry.options.requiredPermissions, call.caller);
            if (missing.length) return this.fail(403, `forbidden: missing permission ${missing.join(', ')}`, 'forbidden', {}, { error: `forbidden: missing permission ${missing.join(', ')}`, errorCode: 'forbidden' });
            if (!entry.provider.getSchemaAsync) return this.fail(404, 'Schema introspection is not supported by this data source.', 'not_supported', {}, { error: 'Schema introspection is not supported by this data source.', errorCode: 'not_supported' });
            // Through the registry: the server's cache keeps the schema (the same entry the routes and the Console use)
            const schema = await parts.registry.schemaOf(entry);
            return this.success(wire(schema));
        });
    }

    // ── Objects ─────────────────────────────────────────────────────

    /** `GET /objects`. */
    async objects(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const source = requireString(args.source, 'source');
            const request = {
                namespace: optionalString(args.namespace, 'namespace'),
                q: optionalString(args.q, 'q'),
                page: optionalInteger(args.page, 'page', 1, 1_000_000),
                size: optionalInteger(args.size, 'size', 1, MAX_OBJECTS_PAGE_SIZE),
                cursor: optionalString(args.cursor, 'cursor', MAX_CURSOR_LENGTH),
            };
            const parts = this.parts();
            if (!parts) return this.unknownSource(source);
            return this.operation(await parts.executor.listObjects(source, request, call.caller, { signal: call.signal }), 'get');
        });
    }

    /** `GET /objects/describe`. */
    async describe(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const source = requireString(args.source, 'source');
            const object = requireString(args.object, 'object');
            const parts = this.parts();
            if (!parts) return this.unknownSource(source);
            return this.operation(await parts.executor.describeObject(source, object, call.caller, { signal: call.signal }), 'get');
        });
    }

    /** `POST /objects/browse`. */
    async browse(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const source = requireString(args.source, 'source');
            const object = requireString(args.object, 'object');
            let sort: { field: string; descending?: boolean } | undefined;
            if (args.sort !== undefined && args.sort !== null) {
                if (!isRecord(args.sort)) throw new BadRequest('"sort" must be an object with a "field".');
                if (args.sort.descending !== undefined && args.sort.descending !== null && typeof args.sort.descending !== 'boolean') throw new BadRequest('"sort.descending" must be a boolean.');
                sort = { field: requireString(args.sort.field, 'sort.field'), ...(typeof args.sort.descending === 'boolean' ? { descending: args.sort.descending } : {}) };
            }
            const request = {
                object,
                page: optionalInteger(args.page, 'page', 1, 1_000_000),
                size: optionalInteger(args.size, 'size', 1, MAX_BROWSE_PAGE_SIZE),
                cursor: optionalString(args.cursor, 'cursor', MAX_CURSOR_LENGTH),
                sort,
                requestId: optionalRequestId(args.requestId),
            };
            const parts = this.parts();
            if (!parts) return this.unknownSource(source);
            const result = await parts.executor.browseObject(source, request, call.caller, { signal: call.signal });
            const answer = this.operation(result, 'post');
            // REST sends the whole result with a null `error`
            if (result.success) answer.body = wire({ ...result, error: null });
            return answer;
        });
    }

    /** `POST /objects/count`. */
    async count(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const source = requireString(args.source, 'source');
            const object = requireString(args.object, 'object');
            const parts = this.parts();
            if (!parts) return this.unknownSource(source);
            return this.operation(await parts.executor.countObject(source, object, call.caller, { signal: call.signal }), 'post');
        });
    }

    /** `GET /relations`. */
    async relations(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const source = requireString(args.source, 'source');
            const request = {
                namespace: optionalString(args.namespace, 'namespace'),
                q: optionalString(args.q, 'q'),
                limit: optionalInteger(args.limit, 'limit', 1, MAX_RELATIONS_LIMIT),
            };
            const parts = this.parts();
            if (!parts) return this.unknownSource(source);
            return this.operation(await parts.executor.listRelations(source, request, call.caller, { signal: call.signal }), 'get');
        });
    }

    /** `GET /access` (`grants` and `roles` only for a caller with `data:manage`: the executor decides). */
    async access(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const source = requireString(args.source, 'source');
            const refresh = args.refresh;
            if (refresh !== undefined && refresh !== null && refresh !== '' && refresh !== true && refresh !== false && refresh !== 'true' && refresh !== 'false') throw new BadRequest('"refresh" must be true or false.');
            const request = {
                q: optionalString(args.q, 'q'),
                page: optionalInteger(args.page, 'page', 1, 1_000_000),
                size: optionalInteger(args.size, 'size', 1, MAX_OBJECTS_PAGE_SIZE),
                refresh: refresh === true || refresh === 'true',
            };
            const parts = this.parts();
            if (!parts) return this.unknownSource(source);
            return this.operation(await parts.executor.describeAccess(source, request, call.caller, { signal: call.signal }), 'get');
        });
    }

    // ── Queries ─────────────────────────────────────────────────────

    /**
     * `POST /execute`: runs a query or a script. A statement that changes data is asked about first (`ok` false,
     * `errorCode: 'confirmation_required'`, `confirmation`) and runs only with the `confirmationToken` of that answer
     * (the deprecated `confirmed` flag is ignored).
     */
    async execute(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const source = requireString(args.source, 'source');
            const query = requireString(args.query, 'query', Number.MAX_SAFE_INTEGER);
            const confirmed = args.confirmed;
            if (confirmed !== undefined && confirmed !== null && typeof confirmed !== 'boolean') throw new InvalidArgument('"confirmed" must be true or false.');
            const token = args.confirmationToken;
            if (token !== undefined && token !== null && typeof token !== 'string') throw new InvalidArgument('"confirmationToken" must be a string.');
            const request: DataExplorerExecuteRequest = {
                source,
                query,
                parameters: optionalParameters(args.parameters) ?? {},
                ...withTypes(args),
                requestId: optionalRequestId(args.requestId),
                statement: statementOf(args),
                // Never a write without the token of its own preview
                ...(typeof token === 'string' && token ? { confirmationToken: token } : {}),
            };
            const parts = this.parts();
            if (!parts) return this.unknownSource(source);
            // `maxRows` (not a tool argument): at most this many rows, lower than the source's own cap
            const maxRows = optionalInteger(args.maxRows, 'maxRows', 1, 1_000_000);
            const result = await parts.executor.executeAsync(request, call.caller, { signal: call.signal, ...(maxRows !== undefined ? { maxRows } : {}) });
            const data = wire<Record<string, any>>(result);
            const refused = result.errorCode === 'forbidden' || result.errorCode === 'rate_limited';
            const status = result.errorCode === 'forbidden' ? 403 : result.errorCode === 'rate_limited' ? 429 : result.errorCode === 'duplicate_request' ? 409 : 200;
            const body = refused ? { error: result.error, errorCode: result.errorCode } : result.errorCode === 'duplicate_request' ? { error: result.error, errorCode: result.errorCode } : data;
            const answer: DataAnswer = {
                ok: result.success,
                status,
                data,
                body,
                result,
                // A failure without a code is the database's own error: `query_failed` (the REST answer, the result itself, carries `success: false` and the message)
                ...(result.success ? {} : { error: scrubSecrets(result.error ?? 'Query failed'), errorCode: result.errorCode ?? 'query_failed' }),
            };
            if (result.errorCode === 'confirmation_required' && result.confirmation) answer.confirmation = wire(result.confirmation);
            return answer;
        });
    }

    /** `POST /explain`: the plan of one query, without running it. */
    async explain(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const request = {
                source: requireString(args.source, 'source'),
                query: requireString(args.query, 'query', Number.MAX_SAFE_INTEGER),
                parameters: optionalParameters(args.parameters),
                parameterTypes: optionalParameterTypes(args.parameterTypes),
                requestId: optionalRequestId(args.requestId),
            };
            const parts = this.parts();
            if (!parts) return this.unknownSource(request.source);
            return this.operation(await parts.executor.explain(request, call.caller, { signal: call.signal }), 'post');
        });
    }

    /** `POST /cancel`: stops a running request of the caller by its `requestId`. */
    async cancel(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const requestId = requireString(args.requestId, 'requestId', 128);
            const parts = this.parts();
            if (!parts?.executor.running.cancel(requestId, call.caller)) return this.fail(404, 'No running request has that id.', 'not_found');
            return this.success({ cancelled: true, requestId }, 204);
        });
    }

    /**
     * An export as text: the rows of one query that only reads or of a whole object as CSV, JSON or NDJSON, at most
     * `maxRows` (1 to 10,000, default 1,000; the source's own `exportMaxRows` and export permission still apply), then
     * the run is stopped and the answer says it was cut. Large exports belong to `POST /export`, which streams.
     */
    async exportText(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const format = (args.format ?? 'csv') as string;
            if (!(DATA_EXPLORER_EXPORT_FORMATS as readonly string[]).includes(format)) throw new InvalidArgument(`"format" must be one of ${DATA_EXPLORER_EXPORT_FORMATS.join(', ')}.`);
            const query = args.query === undefined || args.query === null ? undefined : requireString(args.query, 'query', Number.MAX_SAFE_INTEGER);
            const object = args.object === undefined || args.object === null ? undefined : requireString(args.object, 'object');
            if ((query === undefined) === (object === undefined)) throw new InvalidArgument('Give either "query" or "object" to export.');
            const cap = optionalInteger(args.maxRows, 'maxRows', 1, EXPORT_MAX_ROWS) ?? EXPORT_DEFAULT_ROWS;
            const source = requireString(args.source, 'source');
            const request = { source, query, object, parameters: optionalParameters(args.parameters), ...withTypes(args), requestId: optionalRequestId(args.requestId) };
            const parts = this.parts();
            if (!parts) return this.unknownSource(source);

            const chunks: Buffer[] = [];
            const sink = new Writable({
                write(chunk, _encoding, done) {
                    chunks.push(Buffer.from(chunk));
                    done();
                },
            });
            const writer = writeExport(format as DataExplorerExportFormat, sink);
            const stop = new AbortController();
            const forward = (): void => stop.abort();
            if (call.signal?.aborted) stop.abort();
            else call.signal?.addEventListener('abort', forward, { once: true });
            let rows = 0;
            let cut = false;
            const onRows = async (columns: string[] | null, batch: unknown[][] | Record<string, unknown>[]): Promise<void> => {
                if (batch.length === 0) return;
                const room = cap - rows;
                if (room <= 0) {
                    cut = true;
                    stop.abort();
                    return;
                }
                if (batch.length > room) cut = true;
                await writer.onRows(columns, batch.slice(0, room) as typeof batch);
                rows += Math.min(batch.length, room);
                if (cut) stop.abort();
            };
            let result;
            try {
                result = await parts.executor.exportRows(request, call.caller, { signal: stop.signal }, onRows);
            } finally {
                call.signal?.removeEventListener('abort', forward);
            }
            // The run stopped by the cap is not a failure
            if (!result.success && !cut) {
                sink.destroy();
                return this.refusal(result, 'post');
            }
            await writer.end();
            const content = Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '');
            const truncated = cut || (result.success && result.truncated);
            return this.success({ source, format, rows, truncated, maxRows: cap, content });
        });
    }

    // ── Saved queries ───────────────────────────────────────────────

    private savedService(): SavedQueryService {
        const store = this.options.savedQueries?.store();
        const registry = this.options.registry();
        if (!store || !registry) throw new InvalidArgument('Saved queries are not available on this server.', 'not_supported');
        if (this.service?.store !== store) {
            this.service = new SavedQueryService({ store, sources: (caller) => sourceViews(registry, caller), audit: () => this.options.savedQueries?.audit?.() });
        }
        return this.service;
    }

    /** `GET /saved-queries`. */
    async savedList(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const service = this.savedService();
            const scope = (args.scope ?? 'all') as (typeof SAVED_SCOPES)[number];
            if (!SAVED_SCOPES.includes(scope)) throw new InvalidArgument(`"scope" must be one of ${SAVED_SCOPES.join(', ')}.`);
            const source = optionalString(args.source, 'source', 200);
            const q = optionalString(args.q, 'q', 200);
            const found = await service.list(call.caller, {
                ...(source !== undefined ? { source } : {}),
                ...(q !== undefined ? { q } : {}),
                scope,
                page: optionalInteger(args.page, 'page', 1, 1_000_000) ?? 1,
                size: optionalInteger(args.size, 'size', 1, 100) ?? 20,
            });
            return this.success(wire({ items: found.items, total: found.total }));
        });
    }

    /** `GET /saved-queries/{id}`. */
    async savedGet(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => this.success(wire(await this.savedService().get(call.caller, requireString(args.id, 'id', 200)))));
    }

    /** The fields of a create or an update: the id is the path, not the body (an explicit null source stays). */
    private bodyOf(args: Record<string, unknown>): Record<string, unknown> {
        return Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'id'));
    }

    /** `POST /saved-queries`. */
    async savedCreate(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => this.success(wire(await this.savedService().create(call.caller, this.bodyOf(args))), 201));
    }

    /** `PUT /saved-queries/{id}` (`version` is the one the caller read). */
    async savedUpdate(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => this.success(wire(await this.savedService().update(call.caller, requireString(args.id, 'id', 200), this.bodyOf(args)))));
    }

    /** `DELETE /saved-queries/{id}`. */
    async savedDelete(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            const id = requireString(args.id, 'id', 200);
            await this.savedService().remove(call.caller, id);
            return this.success({ deleted: true, id }, 204);
        });
    }

    /** The saved query to run, found by its id or its (exact, case-insensitive) name. */
    private async savedToRun(service: SavedQueryService, args: Record<string, unknown>, call: DataCall) {
        const who = call.caller;
        if (typeof args.id === 'string') return service.get(who, args.id);
        const name = String(args.name).slice(0, 200);
        const wanted = name.trim().toLowerCase();
        const { items } = await service.list(who, { scope: 'all', page: 1, size: 100, q: name });
        let matches = items.filter((q) => q.name.trim().toLowerCase() === wanted);
        const mine = matches.filter((q) => q.ownerId === (who?.userId ?? 'anonymous'));
        matches = mine.length ? mine : matches;
        if (matches.length === 0) throw new SavedQueryError(404, 'Unknown saved query.');
        if (matches.length > 1) throw new SavedQueryError(400, `More than one saved query is called "${name}": run it by "id".`, 'ambiguous_name');
        return matches[0];
    }

    /**
     * The source and the text `savedRun` would run for these arguments (found as it finds them, with the caller's rights to see the query), or undefined
     * when they cannot be told (no such query, not visible, not tied to a source). Runs nothing.
     */
    async savedStatement(args: Record<string, unknown>, call: DataCall): Promise<{ source: string; query: string } | undefined> {
        try {
            if ((args.id === undefined || args.id === null) === (args.name === undefined || args.name === null)) return undefined;
            const query = await this.savedToRun(this.savedService(), args, call);
            const source = query.source ?? (typeof args.source === 'string' && args.source ? args.source : undefined);
            return source ? { source, query: query.query } : undefined;
        } catch {
            return undefined;
        }
    }

    /** Runs a saved query by `id` or `name`, as {@link execute} does (the same confirmation rule). */
    async savedRun(args: Record<string, unknown>, call: DataCall): Promise<DataAnswer> {
        return this.guard(async () => {
            if ((args.id === undefined || args.id === null) === (args.name === undefined || args.name === null)) throw new InvalidArgument('Give either "id" or "name" of the saved query.');
            const service = this.savedService();
            const query = await this.savedToRun(service, args, call);
            const source = query.source ?? (typeof args.source === 'string' && args.source ? args.source : undefined);
            if (!source) throw new InvalidArgument('This saved query is not tied to a source: give "source".');
            const target = this.options.registry()?.get(source);
            if (target && query.language && target.options.language !== query.language) {
                throw new InvalidArgument(`This saved query is written in ${query.language}, and the source "${source}" speaks ${target.options.language}.`);
            }
            const given = optionalParameters(args.parameters);
            return this.execute({ ...args, source, query: query.query, parameters: { ...(query.parameters ?? {}), ...(given ?? {}) } }, call);
        });
    }
}
