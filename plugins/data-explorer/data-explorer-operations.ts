/**
 * The structured operations of the data explorer executor (objects, describe, browse, count, explain, export)
 * and the pieces it shares with `executeAsync`: the timeout and cancel guard and the run options a trusted
 * caller tightens. Every operation passes the same steps a query does, in this order: unknown source, the
 * source's permissions, the rate limit, the request's id in the running registry, then its own checks
 * (an object is found in the executor's own listing and filtered by `allowedObjects`; a statement passes the
 * read-only, object and masked column checks), the provider call under the timeout and signal, the row cap,
 * the column policy and the audit entry. Spec: web-cli docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md.
 */
import {
    ACCESS_MAX_OBJECTS,
    DataExplorerAccess,
    DataExplorerAccessResult,
    DataExplorerAuditEntry,
    DataExplorerBrowseRequest,
    DataExplorerBrowseResult,
    DataExplorerCaller,
    DataExplorerErrorCode,
    DataExplorerField,
    DataExplorerIndex,
    DataExplorerLanguage,
    DataExplorerObject,
    DataExplorerObjectDetails,
    DataExplorerObjectsPage,
    DataExplorerObjectsRequest,
    DataExplorerOperationContext,
    DataExplorerPlan,
    DataExplorerProperty,
    DataExplorerProviderOptions,
    DataExplorerReference,
    DataExplorerRelation,
    DataExplorerRelationField,
    DataExplorerRelationObject,
    DataExplorerRelations,
    DataExplorerResultSet,
    DataExplorerSchemaTable,
    RELATIONS_DEFAULT_LIMIT,
    RELATIONS_MAX_FIELDS,
    RELATIONS_MAX_LIMIT,
    scrubSecrets,
    exactNumericParameters,
} from '@qodalis/cli-server-abstractions';
import type { DataExplorerAuditSink, DataExplorerRunOptions } from './data-explorer-executor';
import type { DataExplorerRegistry, DataExplorerRegistryEntry } from './data-explorer-registry';
import type { DataExplorerRunningRequests } from './data-explorer-running';
import {
    DataExplorerRateLimiter,
    isReadOnly,
    columnHit,
    maskTextChecksOn,
    ruleColumns,
    missingPermissions,
    objectAllowed,
    queryLengthError,
    splitSqlStatements,
    statementKind,
} from './data-explorer-policy';
import { parameterNamesOf, statementRefusal } from './data-explorer-policy-ops';
import { finishSet, rowLimitOf } from './data-explorer-sets';
import { DATA_MANAGE_PERMISSION } from './saved-queries/service';

/** Longest query or object text kept in an audit entry. */
const AUDIT_TEXT_MAX_LENGTH = 2000;

/** Most statements one request may hold. */
export const MAX_STATEMENTS = 20;

/** Largest page a browse, a listing or an export asks the provider for. */
export const MAX_PAGE_SIZE = 200;

/** Default size of a page. */
export const DEFAULT_PAGE_SIZE = 50;

/** Pages (or cursor steps) read at most while looking for one object by name. */
const MAX_RESOLVE_PAGES = 50;

/** Default of `exportMaxRows`. */
export const DEFAULT_EXPORT_MAX_ROWS = 100_000;

/** A refused or failed operation. */
export interface DataExplorerOperationFailure {
    success: false;
    source: string;
    error: string;
    errorCode?: DataExplorerErrorCode;
}

/** What an operation answers: its data with `success: true`, or the failure. Operations never throw. */
export type DataExplorerOperationResult<T> = (T & { success: true }) | DataExplorerOperationFailure;

/** A browse request as the route passes it: the browse fields and the id that names the run for `/cancel`. */
export type DataExplorerBrowseCall = DataExplorerBrowseRequest & { requestId?: string };

/** A browse answer. */
export type DataExplorerBrowseAnswer = DataExplorerBrowseResult & { source: string };

/** `POST /objects/count` answer. */
export interface DataExplorerCountResult {
    source: string;
    object: string;
    count: number;
    estimated: boolean;
}

/** `POST /explain` request. */
export interface DataExplorerExplainRequest {
    source: string;
    query: string;
    parameters?: Record<string, unknown>;
    parameterTypes?: Record<string, string>;
    requestId?: string;
}

/** `POST /export` request (the format is the route's business). One of `query` and `object`. */
export interface DataExplorerExportRequest {
    source: string;
    query?: string;
    parameters?: Record<string, unknown>;
    parameterTypes?: Record<string, string>;
    object?: string;
    requestId?: string;
}

/** What an export did: the rows sent, and whether the source's `exportMaxRows` cut it. */
export interface DataExplorerExportResult {
    source: string;
    rows: number;
    truncated: boolean;
}

/** `GET /relations` request: the filters and the most objects the answer holds (default 200, at most 500). */
export interface DataExplorerRelationsCall {
    namespace?: string;
    q?: string;
    limit?: number;
}

/** `GET /access` request: the page of the per-object list, a text its objects' names contain, and whether to skip the cache. */
export interface DataExplorerAccessCall {
    page?: number;
    size?: number;
    q?: string;
    refresh?: boolean;
}

/** How long an access answer is kept per source. */
export const ACCESS_CACHE_MS = 60_000;

/** Whether the caller may read what the engine says about grants and roles (`data:manage`; a trusted caller may). */
export function canSeeGrants(caller: DataExplorerCaller | undefined): boolean {
    return !caller?.hasPermission || caller.hasPermission(DATA_MANAGE_PERMISSION);
}

/** Where the operations find what the executor owns. */
export interface DataExplorerOperationsHost {
    registry: DataExplorerRegistry;
    running: DataExplorerRunningRequests;
    rateLimiter: DataExplorerRateLimiter;
    /** The audit sink, read on every operation (absent when the server keeps no audit log). */
    audit: () => DataExplorerAuditSink | undefined;
}

// ── Run options, timeout and cancel ─────────────────────────────────

/** The source's options as one run sees them: a trusted caller's limits only tighten the source's own. */
export function effectiveOptions(options: DataExplorerProviderOptions, run: DataExplorerRunOptions): DataExplorerProviderOptions {
    let effective = options;
    if (run.readOnly && !isReadOnly(effective)) effective = { ...effective, readOnly: true };
    if (run.maxRows !== undefined && run.maxRows > 0 && (!effective.maxRows || run.maxRows < effective.maxRows)) {
        effective = { ...effective, maxRows: Math.floor(run.maxRows) };
    }
    return effective;
}

/** The source's timeout in milliseconds, lowered by a trusted caller's. */
export function timeoutOf(options: DataExplorerProviderOptions, run: DataExplorerRunOptions): number {
    const timeoutMs = options.timeout ?? 30000;
    return run.timeoutMs !== undefined && run.timeoutMs > 0 && run.timeoutMs < timeoutMs ? run.timeoutMs : timeoutMs;
}

/**
 * The signal and timer of one provider call: it aborts when the timer fires or when the parent signal does (the
 * caller's own signal, `/cancel`). Most drivers ignore the signal, so a call is given up on when it fires
 * ({@link race}); the provider also gets the signal to stop its work.
 */
export class OperationGuard {
    readonly signal: AbortSignal;
    private readonly controller = new AbortController();
    private readonly aborted: Promise<never>;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private timedOut = false;
    private readonly onParentAbort = () => this.controller.abort();

    constructor(
        private readonly parent: AbortSignal,
        readonly timeoutMs: number,
    ) {
        this.signal = this.controller.signal;
        this.aborted = new Promise<never>((_, reject) =>
            this.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
        );
        this.aborted.catch(() => undefined);
        if (parent.aborted) this.controller.abort();
        else parent.addEventListener('abort', this.onParentAbort, { once: true });
        this.arm();
    }

    private arm(): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timedOut = true;
            this.controller.abort();
        }, this.timeoutMs);
    }

    /** Restarts the timer (a long export that keeps delivering rows is not stalled). */
    touch(): void {
        if (!this.signal.aborted) this.arm();
    }

    /** Settles with `promise`, or rejects when the guard aborts. */
    race<T>(promise: Promise<T>): Promise<T> {
        return Promise.race([promise, this.aborted]);
    }

    /** Why the guard aborted: `timeout` when the timer did, `cancelled` when the caller or `/cancel` did. */
    get reason(): 'cancelled' | 'timeout' | undefined {
        if (!this.signal.aborted) return undefined;
        return this.timedOut ? 'timeout' : 'cancelled';
    }

    /** The message for {@link reason}. */
    get reasonMessage(): string {
        return this.timedOut ? `Query timed out after ${this.timeoutMs}ms` : 'Query cancelled';
    }

    /** Stops the timer and the listener. Call it when the call is over. */
    dispose(): void {
        clearTimeout(this.timer);
        this.parent.removeEventListener('abort', this.onParentAbort);
    }
}

// ── Statements ──────────────────────────────────────────────────────

/**
 * The statements of a query: SQL text is split with the source's dialect (`splitSqlStatements`), any other
 * language is one statement. Text that holds no statement (empty, only comments) stays one, so the checks and
 * the provider answer it as they always did.
 */
export function statementsOf(options: Pick<DataExplorerProviderOptions, 'language' | 'dialect'>, query: string): string[] {
    if (options.language !== DataExplorerLanguage.Sql) return [query];
    const parts = splitSqlStatements(query, options.dialect);
    return parts.length ? parts : [query];
}

const clamp = (text: string): string => (text.length > AUDIT_TEXT_MAX_LENGTH ? `${text.slice(0, AUDIT_TEXT_MAX_LENGTH)}…` : text);

function failure(source: string, error: string, errorCode?: DataExplorerErrorCode): DataExplorerOperationFailure {
    return { success: false, source, error: scrubSecrets(error), ...(errorCode ? { errorCode } : {}) };
}

/** The page a client asks for: a whole number from 1. */
function pageOf(value: unknown): number {
    const n = typeof value === 'number' ? Math.floor(value) : NaN;
    return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** The page size a client asks for: 1 to {@link MAX_PAGE_SIZE}, default {@link DEFAULT_PAGE_SIZE}. */
function sizeOf(value: unknown): number {
    const n = typeof value === 'number' ? Math.floor(value) : NaN;
    if (!Number.isFinite(n) || n < 1) return DEFAULT_PAGE_SIZE;
    return Math.min(n, MAX_PAGE_SIZE);
}

/** The objects of a schema, as the default listing shows them. */
function objectsOfSchema(tables: readonly DataExplorerSchemaTable[]): DataExplorerObject[] {
    return tables.map((t) => ({
        name: t.name,
        ...(t.namespace ? { namespace: t.namespace } : {}),
        label: t.namespace ? (t.name.split('.').pop() ?? t.name) : t.name,
        type: t.type,
    }));
}

/** What an operation's body works with. */
interface OperationEnv {
    entry: DataExplorerRegistryEntry;
    options: DataExplorerProviderOptions;
    limit: number;
    guard: OperationGuard;
    context: DataExplorerOperationContext;
}

/** How an operation is run and audited. */
interface OperationSpec {
    source: string;
    /** The audit event; absent for an operation that is not audited (listing objects). */
    event?: string;
    /** The object name as the client sent it, for the audit entry. */
    object?: string;
    /** The query, for the audit entry. */
    query?: string;
    requestId?: string;
    /** Counts as one query against the source's rate limit. */
    counts: boolean;
    /** Needs the source's `exportPermissions`. */
    needsExportPermission?: boolean;
}

/** The fields, indexes, references and properties of an object, after the column policy. */
interface Described {
    fields: DataExplorerField[];
    indexes: DataExplorerIndex[];
    references: DataExplorerReference[];
    properties: DataExplorerProperty[];
}

/** An object named by a provider as the listing names it, with the label the listing gives it. */
function labelled(o: { name: string; namespace?: string }): DataExplorerObject {
    return { name: o.name, ...(o.namespace ? { namespace: o.namespace } : {}), label: o.namespace ? (o.name.split('.').pop() ?? o.name) : o.name, type: 'table' };
}

/**
 * The fields of an object cut to {@link RELATIONS_MAX_FIELDS}: when there are more, the key fields (primary, then
 * foreign, then unique) are kept first and the rest fills up in column order; the fields stay in column order.
 */
function capFields(fields: DataExplorerRelationField[]): { fields: DataExplorerRelationField[]; more: number } {
    if (fields.length <= RELATIONS_MAX_FIELDS) return { fields, more: 0 };
    const rank = (f: DataExplorerRelationField): number => (f.key === 'primary' ? 0 : f.key === 'foreign' ? 1 : f.key === 'unique' ? 2 : 3);
    const chosen = new Set(
        fields
            .map((f, i) => ({ i, rank: rank(f) }))
            .sort((a, b) => a.rank - b.rank || a.i - b.i)
            .slice(0, RELATIONS_MAX_FIELDS)
            .map((e) => e.i),
    );
    return { fields: fields.filter((_, i) => chosen.has(i)), more: fields.length - RELATIONS_MAX_FIELDS };
}

/** Thrown inside an export to stop the provider once the row limit is reached. */
class ExportLimitReached extends Error {}
/** Thrown inside an export when a masked column came back under another name. */
class ExportWithheld extends Error {}

/** The structured operations; `DataExplorerExecutor` delegates to it. */
export class DataExplorerOperations {
    /** The provider's access answers by source, each with the time it was read. */
    private readonly accessCache = new Map<string, { at: number; result: DataExplorerAccessResult }>();

    constructor(private readonly host: DataExplorerOperationsHost) {}

    // ── The common steps ────────────────────────────────────────────

    private async operate<T extends { success: true }>(
        spec: OperationSpec,
        caller: DataExplorerCaller | undefined,
        run: DataExplorerRunOptions,
        body: (env: OperationEnv) => Promise<T | DataExplorerOperationFailure>,
        rowCountOf?: (result: T) => number | undefined,
    ): Promise<T | DataExplorerOperationFailure> {
        const entry = this.host.registry.get(spec.source);
        if (!entry) return failure(spec.source, `Unknown data source: '${spec.source}'`, 'unknown_source');
        const options = effectiveOptions(entry.options, run);
        const startTime = Date.now();
        const finish = <R extends T | DataExplorerOperationFailure>(result: R): R => {
            this.audit(spec, options, caller, result, Date.now() - startTime, run.origin, rowCountOf as ((r: unknown) => number | undefined) | undefined);
            return result;
        };

        const missing = missingPermissions(options.requiredPermissions, caller);
        if (missing.length) return finish(failure(spec.source, `forbidden: missing permission ${missing.join(', ')}`, 'forbidden'));
        if (spec.needsExportPermission) {
            const missingExport = missingPermissions(options.exportPermissions, caller);
            if (missingExport.length) return finish(failure(spec.source, `forbidden: missing permission ${missingExport.join(', ')}`, 'forbidden'));
        }
        if (spec.counts && !run.trusted && !this.host.rateLimiter.tryAcquire(options, caller)) {
            const limit = options.rateLimit!;
            return finish(failure(spec.source, `Too many queries: at most ${limit.maxQueries} per ${limit.windowSeconds} s`, 'rate_limited'));
        }
        const ticket = this.host.running.start(spec.requestId, caller, run.signal, spec.source);
        if (ticket.error) return finish(failure(spec.source, ticket.error, 'duplicate_request'));

        const guard = new OperationGuard(ticket.signal, timeoutOf(options, run));
        const limit = rowLimitOf(options, run.trusted);
        const env: OperationEnv = { entry, options, limit, guard, context: { options, signal: guard.signal, maxRows: limit } };
        let result: T | DataExplorerOperationFailure;
        try {
            result = await body(env);
        } catch (err: any) {
            result = guard.reason
                ? failure(spec.source, guard.reasonMessage, guard.reason)
                : failure(spec.source, err?.message ?? String(err));
        } finally {
            guard.dispose();
            ticket.done();
        }
        return finish(result);
    }

    /** Writes the audit entry of an operation (never awaited: a failing audit log does not fail the operation). */
    private audit(
        spec: OperationSpec,
        options: DataExplorerProviderOptions,
        caller: DataExplorerCaller | undefined,
        result: { success: boolean; error?: string },
        durationMs: number,
        origin: string | undefined,
        rowCountOf: ((result: unknown) => number | undefined) | undefined,
    ): void {
        if (!spec.event || options.audit === false) return;
        const sink = this.host.audit();
        if (!sink) return;
        const rowCount = result.success ? rowCountOf?.(result) : undefined;
        const entry: DataExplorerAuditEntry = {
            event: spec.event,
            userId: caller?.userId ?? '',
            userName: caller?.userName ?? 'anonymous',
            metadata: {
                source: options.name,
                ...(spec.object !== undefined ? { object: clamp(String(spec.object)) } : {}),
                ...(spec.query !== undefined ? { query: clamp(spec.query) } : {}),
                success: result.success,
                ...(rowCount !== undefined ? { rowCount } : {}),
                durationMs,
                ...(origin ? { origin } : {}),
                ...(result.error ? { error: result.error } : {}),
                ...(caller?.remoteAddress ? { remoteAddress: caller.remoteAddress } : {}),
            },
        };
        sink(entry).catch(() => undefined);
    }

    // ── Finding an object ───────────────────────────────────────────

    /** Whether the executor can look an object up by name on this source. */
    private canResolve(entry: DataExplorerRegistryEntry): boolean {
        const { provider } = entry;
        return !!(provider.resolveObjectAsync || provider.listObjectsAsync || provider.getSchemaAsync);
    }

    /**
     * Finds the object a client named in the executor's own listing, by exact name, after `allowedObjects`. Only
     * the listed object is ever passed on (to the provider, to the policy), never one built from the client's text.
     * Undefined when there is no such object.
     */
    private async resolveObject(env: OperationEnv, name: unknown): Promise<DataExplorerObject | undefined> {
        if (typeof name !== 'string' || name === '') return undefined;
        const { provider } = env.entry;
        let found: DataExplorerObject | undefined;
        if (provider.resolveObjectAsync) {
            found = await env.guard.race(provider.resolveObjectAsync(name, env.context));
            if (found?.name !== name) found = undefined;
        } else if (provider.listObjectsAsync) {
            found = await this.scanFor(env, name);
        } else {
            const schema = await env.guard.race(this.host.registry.schemaOf(env.entry));
            found = objectsOfSchema(schema?.tables ?? []).find((o) => o.name === name);
        }
        return found && objectAllowed(found, env.options) ? found : undefined;
    }

    /** Pages through the provider's own list, asked for the name as `q`, until the exact name shows up. */
    private async scanFor(env: OperationEnv, name: string): Promise<DataExplorerObject | undefined> {
        const { provider } = env.entry;
        const cursorMode = provider.capabilities?.browse === 'cursor';
        let request: DataExplorerObjectsRequest = cursorMode ? { q: name, size: MAX_PAGE_SIZE } : { q: name, page: 1, size: MAX_PAGE_SIZE };
        for (let step = 0; step < MAX_RESOLVE_PAGES; step++) {
            const page = await env.guard.race(provider.listObjectsAsync!(request, env.context));
            const hit = page.items.find((o) => o.name === name);
            if (hit) return hit;
            if (page.nextCursor) request = { q: name, size: MAX_PAGE_SIZE, cursor: page.nextCursor };
            else if (request.page !== undefined && page.items.length >= MAX_PAGE_SIZE && (page.total === undefined || request.page * MAX_PAGE_SIZE < page.total)) {
                request = { ...request, page: request.page + 1 };
            } else return undefined;
        }
        return undefined;
    }

    private unknownObject(source: string, name: unknown): DataExplorerOperationFailure {
        return failure(source, `Unknown object: '${String(name)}'`, 'unknown_object');
    }

    private cannotList(source: string): DataExplorerOperationFailure {
        return failure(source, 'This source cannot list its objects', 'not_supported');
    }

    // ── Objects ─────────────────────────────────────────────────────

    /**
     * One page of the source's objects, filtered by `allowedObjects`. From the provider's `listObjectsAsync`, else
     * from the schema (by `q` in the name, sorted by name, paged). Not counted against the rate limit.
     */
    listObjects(
        source: string,
        request: DataExplorerObjectsRequest,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerObjectsPage>> {
        return this.operate<DataExplorerObjectsPage & { success: true }>({ source, counts: false }, caller, run, async (env) => {
            const { provider } = env.entry;
            const namespace = typeof request.namespace === 'string' && request.namespace ? request.namespace : undefined;
            const q = typeof request.q === 'string' && request.q.trim() ? request.q : undefined;
            const size = sizeOf(request.size);
            if (provider.listObjectsAsync) return this.listFromProvider(env, source, { namespace, q, size, page: request.page, cursor: request.cursor });
            if (!provider.getSchemaAsync) return this.cannotList(source);
            const schema = await env.guard.race(this.host.registry.schemaOf(env.entry));
            const needle = q?.trim().toLowerCase();
            const all = objectsOfSchema(schema?.tables ?? [])
                .filter((o) => (!namespace || o.namespace === namespace) && (!needle || o.name.toLowerCase().includes(needle) || o.label.toLowerCase().includes(needle)))
                .sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
            const page = pageOf(request.page);
            return { success: true, source, items: all.slice((page - 1) * size, page * size), total: all.length };
        });
    }

    private async listFromProvider(
        env: OperationEnv,
        source: string,
        wanted: { namespace?: string; q?: string; size: number; page?: unknown; cursor?: unknown },
    ): Promise<(DataExplorerObjectsPage & { success: true }) | DataExplorerOperationFailure> {
        const { provider } = env.entry;
        const cursorMode = provider.capabilities?.browse === 'cursor';
        const cursor = typeof wanted.cursor === 'string' && wanted.cursor ? wanted.cursor : undefined;
        const request: DataExplorerObjectsRequest = {
            ...(wanted.namespace ? { namespace: wanted.namespace } : {}),
            ...(wanted.q ? { q: wanted.q } : {}),
            size: wanted.size,
            ...(cursor ? { cursor } : cursorMode ? {} : { page: pageOf(wanted.page) }),
        };
        const first = await env.guard.race(provider.listObjectsAsync!(request, env.context));
        const patterns = env.options.allowedObjects;
        const items = patterns?.length ? first.items.filter((o) => objectAllowed(o, env.options)) : first.items;
        const answer = (list: DataExplorerObject[], total?: number, nextCursor?: string) => ({
            success: true as const,
            source,
            items: list,
            ...(total !== undefined ? { total } : {}),
            ...(nextCursor !== undefined ? { nextCursor } : {}),
        });
        // With allowedObjects the provider's total counts what is hidden on the later pages: a page source is counted through the filtered full read
        const countsHidden = !!patterns?.length && !cursor && !cursorMode && first.nextCursor === undefined;
        if (items.length === first.items.length && !countsHidden) return answer(items, first.total, first.nextCursor);
        // Something was hidden. A cursor source answers its short page (no total); a page source is read whole and paged here
        if (first.nextCursor !== undefined || cursor || cursorMode) return answer(items, undefined, first.nextCursor);
        const allowed: DataExplorerObject[] = [];
        for (let page = 1; page <= MAX_RESOLVE_PAGES; page++) {
            const chunk = await env.guard.race(provider.listObjectsAsync!({ ...request, page, size: MAX_PAGE_SIZE }, env.context));
            allowed.push(...chunk.items.filter((o) => objectAllowed(o, env.options)));
            if (chunk.items.length < MAX_PAGE_SIZE || (chunk.total !== undefined && page * MAX_PAGE_SIZE >= chunk.total)) break;
        }
        const page = pageOf(wanted.page);
        return answer(allowed.slice((page - 1) * wanted.size, page * wanted.size), allowed.length);
    }

    // ── Relations ───────────────────────────────────────────────────

    /**
     * The objects of a source with their fields and the foreign keys among them, for a diagram. The provider answers
     * from its catalog (one query per kind of thing); this step keeps what the caller may see: objects allowed by
     * `allowedObjects`, then `namespace` and `q`, the first `limit` of them (`truncated` when more exist, `total` is how many matched before the limit), the fields
     * without dropped and masked columns, at most 60 per object (key fields first, the rest in `moreFields`), and the
     * relations whose two ends are both listed and whose fields are all visible.
     */
    listRelations(
        source: string,
        request: DataExplorerRelationsCall,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerRelations>> {
        return this.operate<DataExplorerRelations & { success: true }>(
            { source, event: 'data_relations', counts: true },
            caller,
            run,
            async (env) => {
                const { provider } = env.entry;
                if (!provider.listRelationsAsync || env.options.relations === false) return failure(source, 'This source cannot list relations', 'not_supported');
                const namespace = typeof request.namespace === 'string' && request.namespace ? request.namespace : undefined;
                const q = typeof request.q === 'string' && request.q.trim() ? request.q.trim().toLowerCase() : undefined;
                const wanted = typeof request.limit === 'number' && Number.isFinite(request.limit) ? Math.floor(request.limit) : RELATIONS_DEFAULT_LIMIT;
                const limit = Math.min(Math.max(wanted, 1), RELATIONS_MAX_LIMIT);
                const raw = await env.guard.race(provider.listRelationsAsync({ ...(namespace ? { namespace } : {}), ...(q ? { q } : {}) }, env.context));

                const hidden = (name: string): boolean => columnHit(env.options, 'drop', name) || columnHit(env.options, 'mask', name);
                const candidates = (raw.objects ?? [])
                    .map((o) => ({ ...o, label: o.namespace ? (o.name.split('.').pop() ?? o.name) : o.name }))
                    .filter((o) => objectAllowed(o, env.options) && (!namespace || o.namespace === namespace) && (!q || o.name.toLowerCase().includes(q) || o.label.toLowerCase().includes(q)))
                    // the order `/objects` lists them in (by name, case-insensitive), whatever order the catalog gave
                    .sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
                const kept = candidates.slice(0, limit);
                const names = new Set(kept.map((o) => o.name));
                const objects: DataExplorerRelationObject[] = kept.map((o) => {
                    const visible = o.fields.filter((f) => !hidden(f.name));
                    const { fields, more } = capFields(visible);
                    return { name: o.name, ...(o.namespace ? { namespace: o.namespace } : {}), label: o.label, type: o.type, fields, ...(more > 0 ? { moreFields: more } : {}) };
                });
                const relations: DataExplorerRelation[] = (raw.relations ?? []).filter(
                    (r) => names.has(r.from.object) && names.has(r.to.object) && ![...r.from.fields, ...r.to.fields].some(hidden),
                );
                return { success: true, source, truncated: candidates.length > kept.length, total: candidates.length, objects, relations };
            },
            (result) => result.objects.length,
        );
    }

    // ── Access ──────────────────────────────────────────────────────

    /**
     * Who the source connects as and what that account may do. The provider reads its catalogs; the answer is kept
     * per source for 60 seconds (`refresh` skips the cache). Only objects `allowedObjects` allows are reported, and only
     * those the account has a privilege on; `q` narrows that per-object list (the summary stays about all objects),
     * which is paged. `grants` and `roles` are left
     * out unless the caller holds `data:manage` (a trusted caller does); `grantsHidden: true` then says some exist.
     */
    describeAccess(
        source: string,
        request: DataExplorerAccessCall,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerAccess>> {
        return this.operate<DataExplorerAccess & { success: true }>(
            { source, event: 'data_access', counts: true },
            caller,
            run,
            async (env) => {
                const { provider } = env.entry;
                if (!provider.describeAccessAsync || env.options.access === false) return failure(source, 'This source cannot describe its account', 'not_supported');
                let cached = request.refresh ? undefined : this.accessCache.get(source);
                if (cached && Date.now() - cached.at >= ACCESS_CACHE_MS) cached = undefined;
                let result = cached?.result;
                if (!result) {
                    const objects = async (): Promise<DataExplorerObject[]> => this.allowedObjects(env, source);
                    const allowed = (o: { name: string; namespace?: string }): boolean => objectAllowed(labelled(o), env.options);
                    const answered = await env.guard.race(provider.describeAccessAsync({ objects, allowed }, env.context));
                    // Only objects the caller may see, and only those the account has some privilege on
                    result = {
                        ...answered,
                        objects: (answered.objects ?? []).filter((o) => o.privileges.length > 0 && allowed({ name: o.object, namespace: o.namespace })),
                        notes: [...(answered.notes ?? [])],
                    };
                    this.accessCache.set(source, { at: Date.now(), result });
                }
                const readOnlySource = isReadOnly(env.options);
                const needle = typeof request.q === 'string' && request.q.trim() ? request.q.trim().toLowerCase() : undefined;
                const matching = needle ? result.objects.filter((o) => o.object.toLowerCase().includes(needle)) : result.objects;
                const size = sizeOf(request.size);
                const page = pageOf(request.page);
                const notes = [...result.notes];
                if (readOnlySource && (result.summary.write !== 'none' || result.summary.ddl === 'yes')) {
                    notes.push('The source is read-only here although the account may write.');
                }
                const manage = canSeeGrants(caller);
                const answer: DataExplorerAccess = {
                    source,
                    account: result.account,
                    ...(manage && result.roles ? { roles: result.roles } : {}),
                    server: result.server,
                    readOnlySource,
                    summary: result.summary,
                    objects: { items: matching.slice((page - 1) * size, page * size), total: matching.length },
                    ...(manage && result.grants ? { grants: result.grants } : {}),
                    // Tells "hidden" from "none": the account has roles or grants, but this caller may not read them
                    ...(!manage && (result.roles?.length || result.grants?.length) ? { grantsHidden: true as const } : {}),
                    notes,
                };
                return { success: true, ...answer };
            },
        );
    }

    /** The objects of the source the caller may see, at most {@link ACCESS_MAX_OBJECTS}, by the executor's own listing. */
    private async allowedObjects(env: OperationEnv, source: string): Promise<DataExplorerObject[]> {
        const { provider } = env.entry;
        const found: DataExplorerObject[] = [];
        if (!provider.listObjectsAsync) {
            if (!provider.getSchemaAsync) return found;
            const schema = await env.guard.race(this.host.registry.schemaOf(env.entry));
            return objectsOfSchema(schema?.tables ?? []).filter((o) => objectAllowed(o, env.options)).slice(0, ACCESS_MAX_OBJECTS);
        }
        const cursorMode = provider.capabilities?.browse === 'cursor';
        let cursor: string | undefined;
        for (let step = 1; step <= MAX_RESOLVE_PAGES && found.length < ACCESS_MAX_OBJECTS; step++) {
            const page = await this.listFromProvider(env, source, { size: MAX_PAGE_SIZE, ...(cursorMode || cursor ? { cursor } : { page: step }) });
            if (!page.success) break;
            found.push(...page.items);
            if (page.nextCursor !== undefined) cursor = page.nextCursor;
            else if (cursorMode || page.items.length === 0 || (page.total !== undefined && step * MAX_PAGE_SIZE >= page.total) || (page.total === undefined && page.items.length < MAX_PAGE_SIZE)) break;
        }
        return found.slice(0, ACCESS_MAX_OBJECTS);
    }

    // ── Describe ────────────────────────────────────────────────────

    /** Fields, indexes, references and properties of an object, without what `dropColumns` hides and with `masked` marked. */
    private async describeOf(env: OperationEnv, object: DataExplorerObject): Promise<Described | undefined> {
        const { provider } = env.entry;
        let raw: Partial<Described>;
        if (provider.describeObjectAsync) {
            raw = await env.guard.race(provider.describeObjectAsync(object, env.context));
        } else if (provider.getSchemaAsync) {
            const schema = await env.guard.race(this.host.registry.schemaOf(env.entry));
            const table = schema?.tables.find((t) => t.name === object.name);
            if (!table) return undefined;
            raw = {
                fields: table.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, ...(c.primaryKey ? { key: 'primary' as const } : {}) })),
            };
        } else {
            return undefined;
        }
        const { dropColumns: drop, maskColumns: mask } = ruleColumns(env.options);
        const hidden = (names: readonly string[]) => names.some((n) => columnHit(env.options, 'drop', n));
        return {
            fields: (raw.fields ?? [])
                .filter((f) => !columnHit(env.options, 'drop', f.name))
                .map((f) => (columnHit(env.options, 'mask', f.name) ? { ...f, masked: true } : f)),
            indexes: (raw.indexes ?? []).filter((i) => !hidden(i.fields)),
            references: (raw.references ?? []).filter((r) => !hidden(r.fields)),
            // The CREATE text of a table and the definition of a view name the columns that are dropped or masked
            properties: (raw.properties ?? []).filter((p) => !(drop.length + mask.length > 0 && (p.name === 'sql' || p.name === 'definition'))),
        };
    }

    /** The field names to pass to a browse: the described ones when the source drops columns, else undefined (all). */
    private browseFields(env: OperationEnv, described: Described | undefined): string[] | undefined {
        return ruleColumns(env.options).dropColumns.length && described ? described.fields.map((f) => f.name) : undefined;
    }

    /** Up to five rows of the object, through the provider's browse and the column policy; undefined when it cannot. */
    private async sampleOf(env: OperationEnv, object: DataExplorerObject, fields: string[] | undefined): Promise<DataExplorerResultSet | undefined> {
        const { provider } = env.entry;
        if (!provider.browseObjectAsync) return undefined;
        try {
            const cursorMode = provider.capabilities?.browse === 'cursor';
            const page = await env.guard.race(
                provider.browseObjectAsync(object, { object: object.name, ...(cursorMode ? {} : { page: 1 }), size: 5 }, fields, env.context),
            );
            const sample: DataExplorerResultSet = {
                columns: page.columns,
                ...(page.columnTypes ? { columnTypes: page.columnTypes } : {}),
                rows: page.rows.slice(0, 5) as DataExplorerResultSet['rows'],
                rowCount: Math.min(page.rows.length, 5),
                truncated: page.truncated,
                executionTime: page.executionTime,
            };
            return finishSet(sample, env.options, { limit: env.limit }) ? undefined : sample;
        } catch (err) {
            // A cancelled or timed out describe is not a describe without a sample
            if (env.guard.reason) throw err;
            return undefined;
        }
    }

    /** Describes one object of the source (fields, indexes, references, properties and a small masked sample). */
    describeObject(
        source: string,
        objectName: string,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerObjectDetails>> {
        return this.operate<DataExplorerObjectDetails & { success: true }>(
            { source, event: 'data_describe', object: objectName, counts: true },
            caller,
            run,
            async (env) => {
                const { provider } = env.entry;
                if (!provider.describeObjectAsync && !provider.getSchemaAsync) return failure(source, 'This source cannot describe its objects', 'not_supported');
                if (!this.canResolve(env.entry)) return this.cannotList(source);
                const object = await this.resolveObject(env, objectName);
                if (!object) return this.unknownObject(source, objectName);
                const described = await this.describeOf(env, object);
                if (!described) return this.unknownObject(source, objectName);
                const sample = await this.sampleOf(env, object, this.browseFields(env, described));
                return { success: true, source, object, ...described, ...(sample ? { sample } : {}) };
            },
        );
    }

    // ── Browse and count ────────────────────────────────────────────

    /**
     * A page of an object's rows. The object must be one the executor's own listing holds (after `allowedObjects`),
     * a sort field one that `describe` lists; the provider quotes the names and gets the listed object, never the
     * client's text.
     */
    browseObject(
        source: string,
        request: DataExplorerBrowseCall,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerBrowseAnswer>> {
        return this.operate<DataExplorerBrowseAnswer & { success: true }>(
            { source, event: 'data_browse', object: request.object, requestId: request.requestId, counts: true },
            caller,
            run,
            async (env) => {
                const { provider } = env.entry;
                if (!provider.browseObjectAsync) return failure(source, 'This source cannot browse its objects', 'not_supported');
                if (!this.canResolve(env.entry)) return this.cannotList(source);
                const object = await this.resolveObject(env, request.object);
                if (!object) return this.unknownObject(source, request.object);

                const sortField = typeof request.sort?.field === 'string' ? request.sort.field : undefined;
                let fields: string[] | undefined;
                if (sortField !== undefined || ruleColumns(env.options).dropColumns.length) {
                    const described = await this.describeOf(env, object);
                    if (sortField !== undefined && !described?.fields.some((f) => f.name === sortField)) {
                        return failure(source, `Cannot sort by '${sortField}': it is not a field of '${object.name}'`, 'not_supported');
                    }
                    // The order of the rows would give away what a mask hides (paging by size 1 brackets a value): a masked
                    // field, or a document field that holds one, is not sorted by
                    // (`results` and `off` masking sort by it: the values still come back masked, the order leaks)
                    if (maskTextChecksOn(env.options) && sortField !== undefined && described?.fields.some((f) => f.masked && (f.name === sortField || f.name.startsWith(`${sortField}.`)))) {
                        return failure(source, `Cannot sort by '${sortField}': the source masks it`, 'masked_column');
                    }
                    fields = this.browseFields(env, described);
                }
                const cursorMode = provider.capabilities?.browse === 'cursor';
                const size = sizeOf(request.size);
                const browse: DataExplorerBrowseRequest = {
                    object: object.name,
                    ...(cursorMode ? {} : { page: pageOf(request.page) }),
                    size,
                    ...(typeof request.cursor === 'string' && request.cursor ? { cursor: request.cursor } : {}),
                    ...(sortField !== undefined ? { sort: { field: sortField, descending: !!request.sort?.descending } } : {}),
                };
                const result = await env.guard.race(provider.browseObjectAsync(object, browse, fields, env.context));
                const refusal = finishSet(result, env.options, { limit: env.limit });
                if (refusal) return failure(source, refusal, 'masked_column');
                return { success: true, ...result, source, size: result.size ?? size };
            },
            (result) => result.rowCount,
        );
    }

    /** Counts the rows of an object (exactly or by estimate, as the provider says). */
    countObject(
        source: string,
        objectName: string,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerCountResult>> {
        return this.operate<DataExplorerCountResult & { success: true }>(
            { source, event: 'data_count', object: objectName, counts: true },
            caller,
            run,
            async (env) => {
                const { provider } = env.entry;
                if (!provider.countObjectAsync) return failure(source, 'This source cannot count its objects', 'not_supported');
                if (!this.canResolve(env.entry)) return this.cannotList(source);
                const object = await this.resolveObject(env, objectName);
                if (!object) return this.unknownObject(source, objectName);
                const { count, estimated } = await env.guard.race(provider.countObjectAsync(object, env.context));
                if (typeof count !== 'number' || !Number.isFinite(count)) return failure(source, 'The source did not answer a count');
                return { success: true, source, object: object.name, count, estimated: !!estimated };
            },
        );
    }

    // ── Explain ─────────────────────────────────────────────────────

    /** The plan of a query, without running it. One statement, through the same checks as an execute. */
    explain(
        request: DataExplorerExplainRequest,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerPlan>> {
        const { source } = request;
        return this.operate<DataExplorerPlan & { success: true }>(
            { source, event: 'data_explain', query: typeof request.query === 'string' ? request.query : undefined, requestId: request.requestId, counts: true },
            caller,
            run,
            async (env) => {
                const { provider } = env.entry;
                if (typeof request.query === 'string') {
                    // Before the text is split or read in any other way
                    const tooLong = queryLengthError(request.query);
                    if (tooLong) return failure(source, tooLong, 'query_too_long');
                }
                if (!provider.explainAsync) return failure(source, 'This source cannot explain a query', 'not_supported');
                if (typeof request.query !== 'string') return failure(source, 'A query is required');
                const refused = this.singleStatement(env, source, request.query, request.parameters);
                if ('error' in refused) return refused;
                const typed = this.typedParameters(env, source, request);
                if ('error' in typed) return typed;
                const plan = await env.guard.race(
                    provider.explainAsync({ query: refused.text, parameters: typed.parameters, options: env.options, signal: env.guard.signal, maxRows: env.limit }),
                );
                return { ...plan, success: true, source };
            },
        );
    }

    /** The request's parameters with the numeric ones made exact for the source's database, or the refusal that names the parameter. */
    private typedParameters(
        env: OperationEnv,
        source: string,
        request: { parameters?: Record<string, unknown>; parameterTypes?: Record<string, string> },
    ): { parameters: Record<string, unknown> } | DataExplorerOperationFailure {
        try {
            return { parameters: exactNumericParameters(request.parameters ?? {}, request.parameterTypes, env.options.dialect) };
        } catch (err: any) {
            return failure(source, err?.message ?? String(err), err?.code === 'invalid_parameter' ? 'invalid_parameter' : undefined);
        }
    }

    /** The one statement of a query after the statement checks, or the refusal. */
    private singleStatement(env: OperationEnv, source: string, query: string, parameters?: Record<string, unknown>): { text: string } | DataExplorerOperationFailure {
        const parts = statementsOf(env.options, query);
        if (parts.length !== 1) return failure(source, 'Run one statement at a time', 'single_statement');
        // The text that is checked is the text that goes on: the query as written when it holds one statement
        const refusal = statementRefusal(env.options, query, { readOnly: isReadOnly(env.options), providerOnlyReads: env.entry.provider.readOnlyQueries, parameterNames: parameterNamesOf(parameters) });
        return refusal ? failure(source, refusal.error, refusal.errorCode) : { text: query };
    }

    // ── Export ──────────────────────────────────────────────────────

    /**
     * Streams the rows of a query (one statement, all checks) or of an object (read as browse does, page after
     * page) to `onRows`, through the column policy, up to the source's `exportMaxRows`. Needs the source's
     * `exportPermissions`. The timeout restarts whenever rows arrive.
     */
    exportRows(
        request: DataExplorerExportRequest,
        caller: DataExplorerCaller | undefined,
        run: DataExplorerRunOptions,
        onRows: (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]) => Promise<void>,
    ): Promise<DataExplorerOperationResult<DataExplorerExportResult>> {
        const { source } = request;
        return this.operate<DataExplorerExportResult & { success: true }>(
            {
                source,
                event: 'data_export',
                object: request.object,
                query: typeof request.query === 'string' ? request.query : undefined,
                requestId: request.requestId,
                counts: true,
                needsExportPermission: true,
            },
            caller,
            run,
            (env) => this.exportBody(env, request, onRows),
            (result) => result.rows,
        );
    }

    private async exportBody(
        env: OperationEnv,
        request: DataExplorerExportRequest,
        onRows: (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]) => Promise<void>,
    ): Promise<(DataExplorerExportResult & { success: true }) | DataExplorerOperationFailure> {
        const { source } = request;
        const { provider } = env.entry;
        const hasQuery = typeof request.query === 'string';
        if (hasQuery) {
            // Before the text is split or read in any other way
            const tooLong = queryLengthError(request.query!);
            if (tooLong) return failure(source, tooLong, 'query_too_long');
        }
        if (hasQuery === (request.object !== undefined)) return failure(source, 'Give either "query" or "object" to export');
        const max = env.options.exportMaxRows && env.options.exportMaxRows > 0 ? Math.floor(env.options.exportMaxRows) : DEFAULT_EXPORT_MAX_ROWS;
        const exportOptions = { ...env.options, maxRows: max };
        let delivered = 0;
        let truncated = false;
        let open = true;
        let queryText: string | undefined;

        const emit = async (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[], listing = false): Promise<void> => {
            if (!open || env.guard.signal.aborted) throw new ExportLimitReached();
            if (rows.length === 0) return;
            const room = max - delivered;
            if (room <= 0) {
                truncated = true;
                throw new ExportLimitReached();
            }
            const cut = rows.length > room;
            const chunk: DataExplorerResultSet = {
                columns,
                rows: (cut ? rows.slice(0, room) : [...rows]) as DataExplorerResultSet['rows'],
                rowCount: Math.min(rows.length, room),
                truncated: false,
                executionTime: 0,
            };
            const withheld = finishSet(chunk, env.options, { limit: Number.MAX_SAFE_INTEGER, query: queryText, listing, parameterNames: parameterNamesOf(request.parameters) });
            if (withheld) throw new ExportWithheld(withheld);
            await onRows(chunk.columns, chunk.rows);
            delivered += cut ? room : rows.length;
            env.guard.touch();
            if (cut) {
                truncated = true;
                throw new ExportLimitReached();
            }
        };

        try {
            if (hasQuery) {
                const refused = this.singleStatement(env, source, request.query!, request.parameters);
                if ('error' in refused) return refused;
                // An export only reads: a statement that writes, or runs a procedure, is not exported even on a writable source
                if (statementKind(env.options.language, refused.text, env.options.dialect) !== 'read') return failure(source, 'Only a query that reads can be exported', 'not_supported');
                queryText = refused.text;
                const typed = this.typedParameters(env, source, request);
                if ('error' in typed) return typed;
                const context = { query: refused.text, parameters: typed.parameters, options: exportOptions, signal: env.guard.signal, maxRows: max };
                if (provider.exportRowsAsync) {
                    await env.guard.race(provider.exportRowsAsync(context, (columns, rows) => emit(columns, rows)));
                } else {
                    const result = await env.guard.race(provider.executeAsync(context));
                    if (!result.success) return failure(source, result.error ?? 'The query failed', result.errorCode);
                    await emit(result.columns, result.rows, true);
                    if (result.truncated) truncated = true;
                }
            } else {
                if (!provider.browseObjectAsync) return failure(source, 'This source cannot browse its objects', 'not_supported');
                if (!this.canResolve(env.entry)) return this.cannotList(source);
                const object = await this.resolveObject(env, request.object);
                if (!object) return this.unknownObject(source, request.object);
                const described = ruleColumns(env.options).dropColumns.length ? await this.describeOf(env, object) : undefined;
                const fields = this.browseFields(env, described);
                const cursorMode = provider.capabilities?.browse === 'cursor';
                let page = 1;
                let cursor: string | undefined;
                for (;;) {
                    const browse: DataExplorerBrowseRequest = { object: object.name, ...(cursorMode ? {} : { page }), size: MAX_PAGE_SIZE, ...(cursor ? { cursor } : {}) };
                    const result = await env.guard.race(provider.browseObjectAsync(object, browse, fields, env.context));
                    await emit(result.columns, result.rows);
                    const more =
                        result.nextCursor !== undefined || (!cursorMode && (result.total !== undefined ? page * MAX_PAGE_SIZE < result.total : result.rows.length >= MAX_PAGE_SIZE));
                    if (!more) break;
                    if (delivered >= max) {
                        truncated = true;
                        break;
                    }
                    if (cursorMode || result.nextCursor !== undefined) cursor = result.nextCursor;
                    if (cursorMode && cursor === undefined) break;
                    page++;
                }
            }
        } catch (err) {
            if (err instanceof ExportWithheld) return failure(source, err.message, 'masked_column');
            if (!(err instanceof ExportLimitReached)) throw err;
        } finally {
            open = false;
        }
        return { success: true, source, rows: delivered, truncated };
    }
}
