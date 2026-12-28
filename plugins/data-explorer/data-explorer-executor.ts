import {
    DataExplorerAccess,
    DataExplorerAuditEntry,
    DataExplorerCaller,
    DataExplorerErrorCode,
    DataExplorerExecuteRequest,
    DataExplorerLanguage,
    DataExplorerObjectDetails,
    DataExplorerObjectsPage,
    DataExplorerObjectsRequest,
    DataExplorerOutputFormat,
    DataExplorerPlan,
    DataExplorerProviderOptions,
    DataExplorerRelations,
    DataExplorerResult,
    DataExplorerResultSet,
    DataExplorerSchemaResult,
    parseMongoQuery,
    normalizeValue,
    scrubSecrets,
    exactNumericParameters,
} from '@qodalis/cli-server-abstractions';
import { DataExplorerRegistry, DataExplorerRegistryEntry } from './data-explorer-registry';
import {
    ansiQuoteName,
    DataExplorerRateLimiter,
    fixNameCase,
    isReadOnly,
    missingPermissions,
    nameCaseHint,
    queryLengthError,
    queryObjects,
    statementKind,
    writeEstimateQuery,
} from './data-explorer-policy';
import { parameterNamesOf, statementRefusal } from './data-explorer-policy-ops';
import { REDIS_WRITE, redisWords } from './policy/redis-policy';
import { DataExplorerRunningRequests } from './data-explorer-running';
import { ConfirmationBinding, ConfirmationTokens, confirmationCallerOf } from './data-explorer-confirmation';
import {
    DataExplorerAccessCall,
    DataExplorerBrowseAnswer,
    DataExplorerBrowseCall,
    DataExplorerCountResult,
    DataExplorerExplainRequest,
    DataExplorerExportRequest,
    DataExplorerExportResult,
    DataExplorerOperationResult,
    DataExplorerOperations,
    DataExplorerRelationsCall,
    effectiveOptions,
    MAX_STATEMENTS,
    OperationGuard,
    statementsOf,
    timeoutOf,
} from './data-explorer-operations';
import { finishSet, messagesOf, rowLimitOf, setOfResult, unusedParameterMessages } from './data-explorer-sets';

/** Writes an audit entry (the server's audit log); absent when the server keeps none. */
export type DataExplorerAuditSink = (entry: DataExplorerAuditEntry) => Promise<void>;

/** Options of the executor: where audit entries go (read on every query, so a later sign-in provider counts). */
export interface DataExplorerExecutorOptions {
    audit?: () => DataExplorerAuditSink | undefined;
    rateLimiter?: DataExplorerRateLimiter;
    /**
     * The shared secret of the write confirmation tokens (the data explorer plugin's `confirmationSecret`), read on
     * every use. Without one the executor uses a key it made when it started: a restart, or another server instance
     * behind a load balancer, does not accept the tokens of this one.
     */
    confirmationSecret?: () => string | undefined;
    /** The clock of the confirmation tokens (tests). */
    now?: () => number;
}

/**
 * What a trusted caller (a plugin, through the `data-explorer` service) adds to a request: it can only make the
 * run stricter than the source's own rules, never looser. Kept apart from the request, which the API takes from a client.
 */
export interface DataExplorerRunOptions {
    /** Refuse writes whatever the source's own `readOnly` (the source's read-only transaction applies too). */
    readOnly?: boolean;
    /** At most this many rows (lowers the source's `maxRows`). */
    maxRows?: number;
    /** Gives up after this long (lowers the source's `timeout`). */
    timeoutMs?: number;
    /** Aborts the query. */
    signal?: AbortSignal;
    /**
     * Trusted code with no caller (a plugin's own access): not rate-limited, so it neither shares the anonymous bucket
     * with API callers nor starves on it. Set by the `data-explorer` service only, never from an API request.
     */
    trusted?: boolean;
    /** Who runs it: `origin` in the audit entry's metadata. */
    origin?: string;
}

/**
 * Whether a statement that is not a plain read can change data, as far as its language says: a Mongo text that does not
 * parse, a Redis command no writable source runs and an Elasticsearch request without a write verb and a path run
 * nothing, because the provider answers their parse or refusal error before it sends anything. Any other language, and
 * every SQL text, is asked about (SQL goes to the database as written).
 */
function changesData(language: DataExplorerLanguage | string, text: string): boolean {
    switch (language) {
        case DataExplorerLanguage.Shell:
        case DataExplorerLanguage.Json:
            return !('error' in parseMongoQuery(text));
        case DataExplorerLanguage.Redis:
            return REDIS_WRITE.has((redisWords(text)[0] ?? '').toUpperCase());
        case DataExplorerLanguage.Elasticsearch: {
            const words = text.trim().split(/\s+/);
            return words.length >= 2 && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(words[0].toUpperCase());
        }
        default:
            return true;
    }
}

/** Longest query text kept in an audit entry. */
export const AUDIT_QUERY_MAX_LENGTH = 2000;

/** Most names whose case a query has fixed before it runs again (`DataExplorerProviderOptions.fixNameCase`). */
export const MAX_NAME_FIXES = 5;

/**
 * Executes data explorer queries: the source's permissions, rate limit, read-only rules,
 * allowed objects and masked columns first, then the provider with a timeout, then the row limit, column masking
 * and the audit entry. It is also the one entry for the structured operations (objects, describe, browse, count,
 * explain, export), which follow the same steps (see `data-explorer-operations.ts`), and it keeps the running
 * requests that `POST /cancel` stops.
 */
export class DataExplorerExecutor {
    private readonly rateLimiter: DataExplorerRateLimiter;
    private readonly operations: DataExplorerOperations;
    private readonly tokens: ConfirmationTokens;

    /** The requests that are running, by the id the client gave them. */
    readonly running = new DataExplorerRunningRequests();

    constructor(
        private readonly registry: DataExplorerRegistry,
        private readonly options: DataExplorerExecutorOptions = {},
    ) {
        this.rateLimiter = options.rateLimiter ?? new DataExplorerRateLimiter();
        this.tokens = new ConfirmationTokens(options.confirmationSecret, options.now);
        this.operations = new DataExplorerOperations({
            registry,
            running: this.running,
            rateLimiter: this.rateLimiter,
            audit: () => this.options.audit?.(),
        });
    }

    // ── Structured operations (see data-explorer-operations.ts) ─────

    /** One page of the source's objects (not counted against the rate limit). Never throws. */
    listObjects(
        source: string,
        request: DataExplorerObjectsRequest,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerObjectsPage>> {
        return this.operations.listObjects(source, request, caller, run);
    }

    /** Describes one object the source lists. Never throws. */
    describeObject(
        source: string,
        objectName: string,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerObjectDetails>> {
        return this.operations.describeObject(source, objectName, caller, run);
    }

    /** A page of an object's rows. Never throws. */
    browseObject(
        source: string,
        request: DataExplorerBrowseCall,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerBrowseAnswer>> {
        return this.operations.browseObject(source, request, caller, run);
    }

    /** Counts the rows of an object. Never throws. */
    countObject(
        source: string,
        objectName: string,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerCountResult>> {
        return this.operations.countObject(source, objectName, caller, run);
    }

    /** The plan of a query, without running it. Never throws. */
    explain(
        request: DataExplorerExplainRequest,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerPlan>> {
        return this.operations.explain(request, caller, run);
    }

    /** Streams the rows of a query or an object to `onRows`, up to the source's `exportMaxRows`. Never throws. */
    exportRows(
        request: DataExplorerExportRequest,
        caller: DataExplorerCaller | undefined,
        run: DataExplorerRunOptions,
        onRows: (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]) => Promise<void>,
    ): Promise<DataExplorerOperationResult<DataExplorerExportResult>> {
        return this.operations.exportRows(request, caller, run, onRows);
    }

    /** The objects of a source with their fields and the relations among them, for a diagram. Never throws. */
    listRelations(
        source: string,
        request: DataExplorerRelationsCall,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerRelations>> {
        return this.operations.listRelations(source, request, caller, run);
    }

    /** Who the source connects as and what that account may do (cached for 60 seconds per source). Never throws. */
    describeAccess(
        source: string,
        request: DataExplorerAccessCall,
        caller?: DataExplorerCaller,
        run: DataExplorerRunOptions = {},
    ): Promise<DataExplorerOperationResult<DataExplorerAccess>> {
        return this.operations.describeAccess(source, request, caller, run);
    }

    // ── Execute ─────────────────────────────────────────────────────

    /**
     * Execute a query against the named data source as `caller`.
     *
     * The text is split into statements (SQL) and every statement passes the checks on its own before anything runs.
     * One statement goes to the provider's `executeAsync`; several go to `executeBatchAsync` (at most 20).
     *
     * @param request - Contains the source name, query string, and optional parameters.
     * @param caller - Who runs it (permissions, rate limit, audit); absent for trusted code.
     * @returns The query result. Never throws; errors (and refusals, with `errorCode`) are in the result.
     */
    async executeAsync(request: DataExplorerExecuteRequest, caller?: DataExplorerCaller, run: DataExplorerRunOptions = {}): Promise<DataExplorerResult> {
        const entry = this.registry.get(request.source);
        if (!entry) {
            return this.failure(request.source, undefined, `Unknown data source: '${request.source}'`, 0, 'unknown_source');
        }
        // A trusted caller's limits only tighten the source's own
        const options = effectiveOptions(entry.options, run);
        const startTime = Date.now();

        const missing = missingPermissions(options.requiredPermissions, caller);
        if (missing.length) {
            return this.refuse(request, options, caller, `forbidden: missing permission ${missing.join(', ')}`, 'forbidden', run.origin);
        }
        if (!run.trusted && !this.rateLimiter.tryAcquire(options, caller)) {
            const limit = options.rateLimit!;
            return this.refuse(request, options, caller, `Too many queries: at most ${limit.maxQueries} per ${limit.windowSeconds} s`, 'rate_limited', run.origin);
        }
        const ticket = this.running.start(request.requestId, caller, run.signal, request.source);
        if (ticket.error) return this.refuse(request, options, caller, ticket.error, 'duplicate_request', run.origin);
        try {
            return await this.executeStatements(request, entry, options, caller, run, ticket.signal, startTime);
        } finally {
            ticket.done();
        }
    }

    /** Everything after the permission, rate limit and running registry steps. */
    private async executeStatements(
        request: DataExplorerExecuteRequest,
        entry: DataExplorerRegistryEntry,
        options: DataExplorerProviderOptions,
        caller: DataExplorerCaller | undefined,
        run: DataExplorerRunOptions,
        signal: AbortSignal,
        startTime: number,
    ): Promise<DataExplorerResult> {
        const { provider } = entry;
        const readOnly = isReadOnly(options);
        // Before the text is split or read in any other way
        const tooLong = queryLengthError(request.query);
        if (tooLong) return this.refuse(request, options, caller, tooLong, 'query_too_long', run.origin);
        // The numeric parameters a client sent as strings (a number a double cannot hold) become exact numerics of the database
        let typed: Record<string, unknown>;
        try {
            typed = exactNumericParameters(request.parameters ?? {}, request.parameterTypes, options.dialect);
        } catch (err: any) {
            return this.refuse(request, options, caller, err?.message ?? String(err), err?.code === 'invalid_parameter' ? 'invalid_parameter' : undefined, run.origin);
        }
        const parts = statementsOf(options, request.query);
        if (parts.length > MAX_STATEMENTS) {
            return this.refuse(request, options, caller, `A script holds at most ${MAX_STATEMENTS} statements (this one has ${parts.length})`, 'not_supported', run.origin);
        }
        // A request that holds one statement runs the text as it was written; otherwise each piece runs as split
        let texts: string[];
        if (request.statement !== undefined && request.statement !== 'all') {
            const n = request.statement;
            if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= parts.length) {
                return this.refuse(request, options, caller, `Statement ${String(n)} does not exist: the script has ${parts.length}`, 'not_supported', run.origin);
            }
            texts = [parts.length === 1 ? request.query : parts[n]];
        } else {
            texts = parts.length === 1 ? [request.query] : parts;
        }
        if (texts.length > 1 && !provider.executeBatchAsync) {
            return this.refuse(request, options, caller, 'This source runs one statement at a time', 'single_statement', run.origin);
        }
        // Every statement passes on its own before any of them runs
        for (const text of texts) {
            const refusal = statementRefusal(options, text, { readOnly, providerOnlyReads: provider.readOnlyQueries, parameterNames: parameterNamesOf(request.parameters) });
            if (refusal) return this.refuse(request, options, caller, refusal.error, refusal.errorCode, run.origin);
        }
        const timeoutMs = timeoutOf(options, run);
        // A statement that changes data runs only with the token of its own preview (`confirmWrites` and `confirmed`
        // no longer count). A trusted in-process call is never asked: the service it goes through only reads.
        if (!run.trusted && !readOnly) {
            const binding: ConfirmationBinding = {
                caller: confirmationCallerOf(caller),
                source: options.name,
                statements: texts,
                parameters: request.parameters ?? {},
                ...(request.parameterTypes && Object.keys(request.parameterTypes).length ? { parameterTypes: request.parameterTypes } : {}),
            };
            const asked = await this.askConfirmation(request, entry, options, caller, texts, binding, typed, signal, timeoutMs, startTime, run.origin);
            if (asked) return asked;
        }
        return texts.length === 1
            ? this.runOne(request, entry, options, caller, run, signal, timeoutMs, texts[0], startTime, typed)
            : this.runBatch(request, entry, options, caller, run, signal, timeoutMs, texts, startTime, typed);
    }

    /** One statement through the provider's `executeAsync`, with the case fix of a missing name on a read-only source. */
    private async runOne(
        request: DataExplorerExecuteRequest,
        entry: DataExplorerRegistryEntry,
        options: DataExplorerProviderOptions,
        caller: DataExplorerCaller | undefined,
        run: DataExplorerRunOptions,
        signal: AbortSignal,
        timeoutMs: number,
        text: string,
        startTime: number,
        parameters: Record<string, unknown>,
    ): Promise<DataExplorerResult> {
        const { provider } = entry;
        const readOnly = isReadOnly(options);
        const limit = rowLimitOf(options, run.trusted);
        let query = text;
        let result: DataExplorerResult;
        for (let fixes = 0; ; fixes++) {
            if (fixes > 0) {
                // The query with a name's case fixed is checked like any other
                const refusal = statementRefusal(options, query, { readOnly, providerOnlyReads: provider.readOnlyQueries, parameterNames: parameterNamesOf(request.parameters) });
                if (refusal) return this.refuse(request, options, caller, refusal.error, refusal.errorCode, run.origin);
            }
            const guard = new OperationGuard(signal, timeoutMs);
            try {
                // Most drivers ignore the signal: the run is given up on when it fires
                result = await guard.race(
                    provider.executeAsync({ query, parameters, options, signal: guard.signal, maxRows: limit }),
                );
                // A provider may answer a failure with the driver's own text
                if (!result.success && result.error) result.error = scrubSecrets(result.error);
                if (query !== text) result.executedQuery = query;
                if (result.success) {
                    const withheld = this.finishResult(result, options, limit, query, parameterNamesOf(parameters));
                    if (withheld) {
                        // A masked column came back under another name: withhold the rows
                        result = this.failure(request.source, options, withheld, Date.now() - startTime, 'masked_column');
                    } else {
                        result.messages = [...(result.messages ?? []), ...messagesOf(result.results!, result.executedQuery), ...unusedParameterMessages(options, query, request.parameters)];
                    }
                }
            } catch (err: any) {
                result = guard.reason
                    ? this.failure(request.source, options, guard.reasonMessage, Date.now() - startTime, guard.reason)
                    : this.failure(request.source, options, err?.message ?? String(err), Date.now() - startTime, err?.code === 'missing_parameter' ? 'missing_parameter' : undefined);
            } finally {
                guard.dispose();
            }
            if (guard.reason) break;
            // A missing table or column that the shown schema has with capitals (SQL sources answer
            // failures in the result or throw them)
            if (result.success || result.errorCode || !result.error || options.language !== DataExplorerLanguage.Sql) break;
            const schema = await this.visibleSchema(entry);
            // A read-only query changed nothing, so it runs again with the name's case fixed (one name per run)
            const fixed = readOnly && options.fixNameCase !== false && fixes < MAX_NAME_FIXES
                ? fixNameCase(query, result.error, schema, (name) => provider.quoteName?.(name) ?? ansiQuoteName(name))
                : undefined;
            if (fixed !== undefined) {
                query = fixed;
                continue;
            }
            const hint = nameCaseHint(result.error, schema);
            if (hint) result.error = `${result.error.trimEnd()}\n${hint}`;
            break;
        }
        this.audit(request, options, caller, result, Date.now() - startTime, run.origin);
        return result;
    }

    /**
     * Finishes the sets of one statement's answer in place and fills `results`. A provider may answer several sets
     * from one statement (`results` with at least one set: several recordsets of a SQL Server batch, hits and
     * aggregations of Elasticsearch): those are the sets, each finished like a single one, and the top-level fields
     * mirror the first. Otherwise the top-level fields are the one set.
     * @returns The reason the answer is withheld (a masked column came back under another name), or undefined.
     */
    private finishResult(result: DataExplorerResult, options: DataExplorerProviderOptions, limit: number, query: string, parameterNames?: ReadonlySet<string>): string | undefined {
        const given = Array.isArray(result.results) && result.results.length > 0 ? result.results : undefined;
        if (!given) {
            const withheld = finishSet(result, options, { limit, query, listing: true, parameterNames });
            if (!withheld) result.results = [setOfResult(result)];
            return withheld;
        }
        for (let i = 0; i < given.length; i++) {
            const withheld = finishSet(given[i], options, { limit, query, listing: i === 0, parameterNames });
            if (withheld) return withheld;
        }
        const first = given[0];
        result.columns = first.columns;
        result.rows = first.rows;
        result.rowCount = first.rowCount;
        result.truncated = first.truncated;
        if (first.columnTypes) result.columnTypes = first.columnTypes;
        else delete result.columnTypes;
        if (first.affectedRows !== undefined) result.affectedRows = first.affectedRows;
        else delete result.affectedRows;
        result.results = given;
        return undefined;
    }

    /**
     * Several statements through the provider's `executeBatchAsync`, on one connection, stopping at the first failure.
     * A provider reports a failure by throwing an error whose `results` holds the sets that completed; the answer then
     * has `success: false`, the error and those sets. The top-level fields mirror the first set.
     */
    private async runBatch(
        request: DataExplorerExecuteRequest,
        entry: DataExplorerRegistryEntry,
        options: DataExplorerProviderOptions,
        caller: DataExplorerCaller | undefined,
        run: DataExplorerRunOptions,
        signal: AbortSignal,
        timeoutMs: number,
        texts: string[],
        startTime: number,
        parameters: Record<string, unknown>,
    ): Promise<DataExplorerResult> {
        const limit = rowLimitOf(options, run.trusted);
        const guard = new OperationGuard(signal, timeoutMs);
        let result: DataExplorerResult;
        try {
            let sets: DataExplorerResultSet[];
            let error: string | undefined;
            let errorCode: DataExplorerErrorCode | undefined;
            try {
                sets = await guard.race(
                    entry.provider.executeBatchAsync!(
                        { query: request.query, parameters, options, signal: guard.signal, maxRows: limit },
                        texts,
                    ),
                );
            } catch (err: any) {
                if (guard.reason) throw err;
                sets = Array.isArray(err?.results) ? err.results : [];
                error = scrubSecrets(err?.message ?? String(err));
                if (err?.code === 'missing_parameter') errorCode = 'missing_parameter';
            }
            result = this.failure(request.source, options, error ?? '', Date.now() - startTime, errorCode);
            for (let i = 0; i < sets.length; i++) {
                const set = sets[i];
                if (set.statement === undefined && texts[i] !== undefined) set.statement = texts[i];
                const withheld = finishSet(set, options, { limit, query: texts[i], parameterNames: parameterNamesOf(parameters) });
                if (withheld) {
                    result = this.failure(request.source, options, withheld, Date.now() - startTime, 'masked_column');
                    sets = [];
                    break;
                }
            }
            if (result.errorCode !== 'masked_column') {
                // A statement the provider did not report ran no result: it is listed as not run, and the request has not succeeded
                if (!guard.reason) {
                    const notRun = this.notRunSets(texts, sets, error);
                    if (notRun.sets.length > 0) {
                        if (error === undefined) error = `Statement ${notRun.first + 1} did not run: the source stopped before it`;
                        sets = [...sets, ...notRun.sets];
                    }
                }
                const first = sets[0];
                result.success = error === undefined;
                result.error = error ?? null;
                if (first) {
                    result.columns = first.columns;
                    result.rows = first.rows;
                    result.rowCount = first.rowCount;
                    result.truncated = first.truncated;
                    if (first.columnTypes) result.columnTypes = first.columnTypes;
                    if (first.affectedRows !== undefined) result.affectedRows = first.affectedRows;
                }
                result.results = sets;
                result.messages = [...messagesOf(sets), ...unusedParameterMessages(options, request.query, request.parameters)];
            }
        } catch (err: any) {
            result = guard.reason
                ? this.failure(request.source, options, guard.reasonMessage, Date.now() - startTime, guard.reason)
                : this.failure(request.source, options, err?.message ?? String(err), Date.now() - startTime);
        } finally {
            guard.dispose();
        }
        this.audit(request, options, caller, result, Date.now() - startTime, run.origin);
        return result;
    }

    /**
     * The statements of a script that no result set reports (matched by the statement text, as many times as the
     * script holds it): a result set each, empty, with `error`: the first of them carries the provider's failure when
     * there was one (it is the statement that failed), the others say an earlier statement stopped the script.
     */
    private notRunSets(texts: string[], sets: DataExplorerResultSet[], failure: string | undefined): { sets: DataExplorerResultSet[]; first: number } {
        const reported = new Map<string, number>();
        for (const set of sets) if (set.statement !== undefined) reported.set(set.statement, (reported.get(set.statement) ?? 0) + 1);
        const out: DataExplorerResultSet[] = [];
        let first = -1;
        for (let i = 0; i < texts.length; i++) {
            const text = texts[i];
            const left = reported.get(text) ?? 0;
            if (left > 0) {
                reported.set(text, left - 1);
                continue;
            }
            const why = failure !== undefined ? (out.length === 0 ? failure : 'Not run: an earlier statement failed') : 'Not run: the source stopped before this statement';
            if (first < 0) first = i;
            out.push({ columns: [], rows: [], rowCount: 0, truncated: false, executionTime: 0, statement: text, error: why });
        }
        return { sets: out, first };
    }

    // ── Write confirmation ──────────────────────────────────────────

    /**
     * When one of the statements changes data and the request carries no valid token for it: answers
     * `confirmation_required` with an entry per such statement and a fresh single-use token, and runs nothing but the
     * estimates; undefined when every statement is a read or the token is valid. An estimate is a count query that
     * passes the same checks, runs read-only with one row at most, and is left out on any failure. Estimates are not
     * counted against the rate limit.
     */
    private async askConfirmation(
        request: DataExplorerExecuteRequest,
        entry: DataExplorerRegistryEntry,
        options: DataExplorerProviderOptions,
        caller: DataExplorerCaller | undefined,
        texts: string[],
        binding: ConfirmationBinding,
        parameters: Record<string, unknown>,
        signal: AbortSignal,
        timeoutMs: number,
        startTime: number,
        origin: string | undefined,
    ): Promise<DataExplorerResult | undefined> {
        // A text that parses to no write runs nothing (the provider answers its parse error), so nothing is asked about it
        const kinds = texts.map((text) => {
            const kind = statementKind(options.language, text, options.dialect);
            return kind !== 'read' && !changesData(options.language, text) ? 'read' : kind;
        });
        if (kinds.every((kind) => kind === 'read')) return undefined;
        // The token of an earlier answer for exactly these statements, parameters, source and caller (spent here)
        if (this.tokens.consume(request.confirmationToken, binding)) return undefined;
        const guard = new OperationGuard(signal, timeoutMs);
        const statements: NonNullable<DataExplorerResult['confirmation']>['statements'] = [];
        try {
            for (let i = 0; i < texts.length && !guard.reason; i++) {
                if (kinds[i] === 'read') continue;
                const estimate = await this.estimate(request, entry, options, texts[i], guard, parameters);
                statements.push({ statement: texts[i], kind: kinds[i], ...estimate });
            }
        } finally {
            guard.dispose();
        }
        const result = guard.reason
            ? this.failure(request.source, options, guard.reasonMessage, Date.now() - startTime, guard.reason)
            : this.failure(request.source, options, 'This request changes data and needs confirmation', Date.now() - startTime, 'confirmation_required');
        if (!guard.reason) result.confirmation = { statements, token: this.tokens.issue(binding) };
        this.audit(request, options, caller, result, Date.now() - startTime, origin);
        return result;
    }

    /** The object a write names and how many rows it would touch, as far as they can be told (never throws). */
    private async estimate(
        request: DataExplorerExecuteRequest,
        entry: DataExplorerRegistryEntry,
        options: DataExplorerProviderOptions,
        text: string,
        guard: OperationGuard,
        parameters: Record<string, unknown>,
    ): Promise<{ object?: string; estimatedRows?: number }> {
        const estimate = writeEstimateQuery(options.language, text, options.dialect);
        const named = queryObjects(options.language, text);
        const object = estimate?.object ?? (named?.length === 1 ? named[0] : undefined);
        const answer: { object?: string; estimatedRows?: number } = object !== undefined ? { object } : {};
        if (!estimate) return answer;
        // The count is a query like any other: it must fit the length limit and pass the read-only, object and masked column checks itself
        if (queryLengthError(estimate.countQuery)) return answer;
        if (statementRefusal(options, estimate.countQuery, { readOnly: true, parameterNames: parameterNamesOf(parameters) })) return answer;
        try {
            const countOptions = { ...options, readOnly: true, maxRows: 1 };
            const counted = await guard.race(
                entry.provider.executeAsync({ query: estimate.countQuery, parameters, options: countOptions, signal: guard.signal, maxRows: 1 }),
            );
            if (!counted.success) return answer;
            const row = (counted.rows as unknown[])[0];
            const cell = Array.isArray(row) ? row[0] : row && typeof row === 'object' ? Object.values(row as Record<string, unknown>)[0] : row;
            const value = normalizeValue(cell).value;
            const count = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
            if (!Number.isFinite(count) || count < 0) return answer;
            // One document at most, whatever the filter matches
            const one = options.language !== DataExplorerLanguage.Sql && this.touchesOneDocument(text);
            answer.estimatedRows = one ? Math.min(count, 1) : Math.floor(count);
        } catch {
            // No estimate: the confirmation is asked without a count
        }
        return answer;
    }

    private touchesOneDocument(text: string): boolean {
        const parsed = parseMongoQuery(text);
        return !('error' in parsed) && parsed.kind === 'call' && ['updateOne', 'deleteOne', 'replaceOne'].includes(parsed.operation);
    }

    // ── Helpers ─────────────────────────────────────────────────────

    /** The source's schema as its callers see it, or undefined when the provider cannot give one. */
    private async visibleSchema(entry: DataExplorerRegistryEntry): Promise<DataExplorerSchemaResult | undefined> {
        try {
            return await this.registry.schemaOf(entry);
        } catch {
            return undefined;
        }
    }

    private refuse(
        request: DataExplorerExecuteRequest,
        options: DataExplorerProviderOptions,
        caller: DataExplorerCaller | undefined,
        error: string,
        code: DataExplorerErrorCode | undefined,
        origin?: string,
    ): DataExplorerResult {
        const result = this.failure(request.source, options, error, 0, code);
        this.audit(request, options, caller, result, 0, origin);
        return result;
    }

    private failure(
        source: string,
        options: DataExplorerProviderOptions | undefined,
        error: string,
        executionTime: number,
        errorCode?: DataExplorerErrorCode,
    ): DataExplorerResult {
        return {
            success: false,
            source,
            language: options?.language ?? DataExplorerLanguage.Sql,
            defaultOutputFormat: options?.defaultOutputFormat ?? DataExplorerOutputFormat.Table,
            executionTime,
            columns: null,
            rows: [],
            rowCount: 0,
            truncated: false,
            error: scrubSecrets(error),
            ...(errorCode ? { errorCode } : {}),
        };
    }

    /** Writes the `data_query` audit entry (never awaited: a failing audit log does not fail the query). */
    private audit(
        request: DataExplorerExecuteRequest,
        options: DataExplorerProviderOptions,
        caller: DataExplorerCaller | undefined,
        result: DataExplorerResult,
        durationMs: number,
        origin?: string,
    ): void {
        if (options.audit === false) return;
        const sink = this.options.audit?.();
        if (!sink) return;
        const truncate = (text: string) =>
            text.length > AUDIT_QUERY_MAX_LENGTH ? `${text.slice(0, AUDIT_QUERY_MAX_LENGTH)}…` : text;
        const query = truncate(request.query);
        sink({
            event: 'data_query',
            userId: caller?.userId ?? '',
            userName: caller?.userName ?? 'anonymous',
            metadata: {
                source: options.name,
                query,
                success: result.success,
                rowCount: result.rowCount,
                durationMs,
                ...(origin ? { origin } : {}),
                ...(result.error ? { error: result.error } : {}),
                ...(result.executedQuery ? { executedQuery: truncate(result.executedQuery) } : {}),
                ...(caller?.remoteAddress ? { remoteAddress: caller.remoteAddress } : {}),
            },
        }).catch(() => undefined);
    }
}
