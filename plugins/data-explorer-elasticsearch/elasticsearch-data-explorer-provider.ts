import {
    IDataExplorerProvider,
    DataExplorerBrowseRequest,
    DataExplorerAccessRequest,
    DataExplorerAccessResult,
    DataExplorerBrowseResult,
    DataExplorerCapabilities,
    DataExplorerExecutionContext,
    DataExplorerField,
    DataExplorerObject,
    DataExplorerObjectDetails,
    DataExplorerObjectsPage,
    DataExplorerObjectsRequest,
    DataExplorerOperationContext,
    DataExplorerPlan,
    DataExplorerProperty,
    DataExplorerResult,
    DataExplorerSchemaResult,
    DataExplorerSchemaTable,
    DataExplorerSchemaColumn,
    DataExplorerProviderOptions,
    attemptAccess,
} from '@qodalis/cli-server-abstractions';
import { Client, Serializer } from '@elastic/elasticsearch';
import { CLI_INSTALLED_PLUGIN, dataExplorerElasticsearchInstalledPlugin } from './package-info';
import {
    ACCESS_CLUSTER_PRIVILEGES,
    ACCESS_INDEX_PRIVILEGES,
    accessOf,
    EsAuthenticatedUser,
    EsPrivilegeAnswer,
    securityDisabledStatus,
    MAX_RESULT_WINDOW,
    ElasticsearchRequest,
    MappingProperty,
    engineError,
    engineFailure,
    flattenMapping,
    hitsToTable,
    indexPartOf,
    isCatPath,
    isPlainSearchPath,
    isSearchPath,
    parseRequest,
    propertiesOf,
    parseJsonKeepingBigIntegers,
} from './elasticsearch-support';

/** Connection configuration for the Elasticsearch data explorer provider. */
export interface ElasticsearchConnectionOptions {
    /** Elasticsearch node URL (e.g. 'http://localhost:9200'). */
    node: string;
    /** Basic authentication (a connection's own fields; a node URL may carry them instead). */
    username?: string;
    password?: string;
    /** An API key (wins over a user name). */
    apiKey?: string;
}

interface CatIndexRecord {
    index?: string;
    [key: string]: unknown;
}

interface SearchHit {
    _id?: string;
    _index?: string;
    _score?: number | null;
    _source?: Record<string, unknown>;
    sort?: unknown[];
    [key: string]: unknown;
}

interface SearchResponse {
    hits?: { total?: number | { value?: number; relation?: string }; hits?: SearchHit[] };
    aggregations?: unknown;
    pit_id?: string;
}

/** The text of every answer the client read, by the value it parsed: the engine's own text is the `response` cell of an answer that is no table. */
const answerText = new WeakMap<object, string>();

/**
 * Reads every answer with big integers exact (a `long` above 2^53 arrives as a `bigint`, which the engine writes as its digits) and keeps
 * the text the engine sent. A `bigint` is written as a string in a request (a value the client sends back, such as a `search_after` sort
 * value; the engine coerces a numeric string).
 */
class BigIntegerSerializer extends Serializer {
    deserialize<T = unknown>(json: string): T {
        const value = parseJsonKeepingBigIntegers(json, true);
        if (value !== null && typeof value === 'object') answerText.set(value, json);
        return value as T;
    }

    serialize(object: unknown): string {
        return JSON.stringify(object, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
    }
}

/** What a request to the cluster is bound by: the caller's abort signal and the source's timeout. */
interface RequestScope {
    signal?: AbortSignal;
    options: DataExplorerProviderOptions;
}

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_EXPORT_ROWS = 100000;
/** Hits handed to `onRows` at a time by an export. */
const EXPORT_CHUNK = 500;
/** The columns `_cat/indices` is asked for. */
const CAT_COLUMNS = 'index,health,status,docs.count,store.size,pri,rep';
/** The most bytes of an answer the provider reads (a client that is sent more aborts the request): the `size` and the row cap bound the hits, this bounds what one hit or an aggregation can add. */
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const WINDOW_MESSAGE = 'Elasticsearch pages stop at 10,000 documents. Write a query with a filter or use search_after.';

const encode = encodeURIComponent;

function abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted');
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Text of a cat cell (numbers arrive as text), or undefined for null and empty. */
const cell = (value: unknown): string | undefined => (value === null || value === undefined || value === '' ? undefined : String(value));

/**
 * Data explorer provider for Elasticsearch. Queries use the REST API format
 * (`VERB /path` followed by optional JSON body). Supports `_search` and `_cat` endpoints; the workbench operations
 * list the indices, describe them from their mapping, browse and count them, and explain a search.
 *
 * Every request carries the caller's abort signal and the source's timeout; a `_search` the user wrote gets the
 * row cap as its `size` and the timeout as its `timeout`, so the engine stops too.
 */
export class ElasticsearchDataExplorerProvider implements IDataExplorerProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = dataExplorerElasticsearchInstalledPlugin;

    /** Browse by page and sort (`from`/`size`, up to 10,000 documents); an abort cancels the HTTP request. */
    readonly capabilities: Partial<DataExplorerCapabilities> = { browse: 'page', browseSort: true, cancel: 'request', parameters: false };

    private readonly client: Client;

    constructor(connectionOptions: ElasticsearchConnectionOptions) {
        const auth = connectionOptions.apiKey ? { apiKey: connectionOptions.apiKey } : connectionOptions.username ? { username: connectionOptions.username, password: connectionOptions.password ?? '' } : undefined;
        this.client = new Client({ node: connectionOptions.node, ...(auth ? { auth } : {}), Serializer: BigIntegerSerializer, maxResponseSize: MAX_RESPONSE_BYTES, maxCompressedResponseSize: MAX_RESPONSE_BYTES });
    }

    /** Closes the client (the server calls it when the source is changed or removed, and at shutdown). */
    async disposeAsync(): Promise<void> {
        await this.client.close().catch(() => undefined);
    }

    async executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult> {
        const startTime = Date.now();
        try {
            const result = await this.executeQuery(context);
            return {
                ...result,
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
            } as DataExplorerResult;
        } catch (error) {
            if (context.signal?.aborted) throw error;
            return {
                success: false,
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
                columns: null,
                rows: [],
                rowCount: 0,
                truncated: false,
                error: engineError(error).message,
            };
        }
    }

    async getSchemaAsync(options: DataExplorerProviderOptions): Promise<DataExplorerSchemaResult> {
        const indices = await this.request<CatIndexRecord[]>({ method: 'GET', path: '/_cat/indices', querystring: { format: 'json' } }, { options });
        const tables: DataExplorerSchemaTable[] = [];

        for (const indexRecord of indices) {
            const indexName = indexRecord['index'] ?? String(indexRecord);
            if (!indexName || indexName.startsWith('.')) {
                continue;
            }

            const idColumn: DataExplorerSchemaColumn = { name: '_id', type: 'keyword', nullable: false, primaryKey: true };
            try {
                const mappingResponse = await this.request({ method: 'GET', path: `/${encode(indexName)}/_mapping` }, { options });
                const fieldColumns: DataExplorerSchemaColumn[] = flattenMapping(propertiesOf(mappingResponse, indexName)).map((f) => ({
                    name: f.name,
                    type: f.type,
                    nullable: true,
                    primaryKey: false,
                }));
                tables.push({ name: indexName, type: 'index', columns: [idColumn, ...fieldColumns] });
            } catch {
                tables.push({ name: indexName, type: 'index', columns: [idColumn] });
            }
        }

        return { source: options.name, tables };
    }

    // ── Workbench operations ────────────────────────────────────────

    /**
     * Lists the indices from `_cat/indices` (open ones, without the dot-indices), filtered by `q` (case-insensitive
     * substring), sorted by name and paged, with the total and the document count as `rows`.
     */
    async listObjectsAsync(
        request: DataExplorerObjectsRequest,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectsPage, 'source'>> {
        const records = await this.request<CatIndexRecord[]>(
            { method: 'GET', path: '/_cat/indices', querystring: { format: 'json', h: CAT_COLUMNS, expand_wildcards: 'open' } },
            context,
        );
        const q = request.q?.trim().toLowerCase();
        const all = (Array.isArray(records) ? records : [])
            .filter((r) => typeof r.index === 'string' && !r.index.startsWith('.') && (!q || r.index.toLowerCase().includes(q)))
            .sort((a, b) => (a.index! < b.index! ? -1 : a.index! > b.index! ? 1 : 0));
        const size = Math.max(1, Math.floor(request.size ?? DEFAULT_PAGE_SIZE));
        const page = Math.max(1, Math.floor(request.page ?? 1));
        return { items: all.slice((page - 1) * size, page * size).map((r) => this.objectOf(r)), total: all.length };
    }

    /**
     * The account: `GET /_security/_authenticate` (user, roles) and `POST /_security/user/_has_privileges` for the listed
     * indices and a few cluster privileges, and the version from `GET /`. A cluster without security (the endpoint does
     * not exist) is `(security disabled)` with every right. A call that fails becomes `unknown` and a note.
     */
    async describeAccessAsync(request: DataExplorerAccessRequest, context: DataExplorerOperationContext): Promise<DataExplorerAccessResult> {
        const indices = await request.objects();
        const notes: string[] = [];
        let securityDisabled = false;
        const user = await attemptAccess(notes, 'the account', context.signal, async () => {
            try {
                return await this.request<EsAuthenticatedUser>({ method: 'GET', path: '/_security/_authenticate' }, context);
            } catch (error) {
                if (securityDisabledStatus(engineError(error).status)) {
                    securityDisabled = true;
                    return undefined;
                }
                throw error;
            }
        });
        const root = await attemptAccess(notes, 'the server version', context.signal, () => this.request<{ version?: { number?: string } }>({ method: 'GET', path: '/' }, context));
        const privileges = securityDisabled || !user
            ? undefined
            : await attemptAccess(notes, 'the privileges', context.signal, () =>
                  this.request<EsPrivilegeAnswer>(
                      {
                          method: 'POST',
                          path: '/_security/user/_has_privileges',
                          body: { cluster: ACCESS_CLUSTER_PRIVILEGES, ...(indices.length > 0 ? { index: [{ names: indices.map((i) => i.name), privileges: ACCESS_INDEX_PRIVILEGES }] } : {}) },
                      },
                      context,
                  ),
              );
        return accessOf({ user, securityDisabled, version: root?.version?.number, privileges, indices, notes });
    }

    /** Finds one index by exact name (`_cat/indices/<name>`); a dot-index, an alias or a pattern is not found. */
    async resolveObjectAsync(name: string, context: DataExplorerOperationContext): Promise<DataExplorerObject | undefined> {
        if (typeof name !== 'string' || name === '' || name.startsWith('.')) return undefined;
        let records: CatIndexRecord[];
        try {
            records = await this.request<CatIndexRecord[]>(
                { method: 'GET', path: `/_cat/indices/${encode(name)}`, querystring: { format: 'json', h: CAT_COLUMNS, expand_wildcards: 'open' } },
                context,
            );
        } catch (error) {
            if (engineError(error).status === 404) return undefined;
            throw error;
        }
        const found = (Array.isArray(records) ? records : []).find((r) => r.index === name);
        return found ? this.objectOf(found) : undefined;
    }

    /**
     * Describes an index: the flattened mapping (`_id` first as the primary key) and, from the cat, alias and
     * settings calls, its documents, store size, shards, replicas, health, status, aliases and creation date. A call
     * that fails leaves its properties out.
     */
    async describeObjectAsync(
        object: DataExplorerObject,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectDetails, 'source' | 'object' | 'sample'>> {
        const index = encode(object.name);
        const attempt = <T>(params: { method: string; path: string; querystring?: Record<string, string> }): Promise<T | undefined> =>
            this.request<T>(params, context).catch((error) => {
                if (context.signal?.aborted) throw error;
                return undefined;
            });
        const [mapping, cat, aliases, settings] = await Promise.all([
            attempt<unknown>({ method: 'GET', path: `/${index}/_mapping` }),
            attempt<CatIndexRecord[]>({ method: 'GET', path: `/_cat/indices/${index}`, querystring: { format: 'json', h: CAT_COLUMNS, expand_wildcards: 'open' } }),
            attempt<Record<string, { aliases?: Record<string, unknown> }>>({ method: 'GET', path: `/${index}/_alias` }),
            attempt<Record<string, { settings?: { index?: { creation_date?: string; number_of_shards?: string; number_of_replicas?: string } } }>>({ method: 'GET', path: `/${index}/_settings` }),
        ]);

        const fields: DataExplorerField[] = [
            { name: '_id', type: 'keyword', nullable: false, key: 'primary' },
            ...flattenMapping(propertiesOf(mapping, object.name)),
        ];

        const properties: DataExplorerProperty[] = [];
        const add = (name: string, value: string | undefined): void => {
            if (value !== undefined) properties.push({ name, value });
        };
        const record = Array.isArray(cat) ? cat.find((r) => r.index === object.name) ?? cat[0] : undefined;
        const indexSettings = settings ? (settings[object.name] ?? Object.values(settings)[0])?.settings?.index : undefined;
        add('documents', cell(record?.['docs.count']));
        add('store size', cell(record?.['store.size']));
        add('primary shards', cell(record?.pri) ?? cell(indexSettings?.number_of_shards));
        add('replicas', cell(record?.rep) ?? cell(indexSettings?.number_of_replicas));
        add('health', cell(record?.health));
        add('status', cell(record?.status));
        if (aliases) {
            const names = Object.keys((aliases[object.name] ?? Object.values(aliases)[0])?.aliases ?? {});
            if (names.length > 0) add('aliases', names.join(', '));
        }
        const created = Number(indexSettings?.creation_date);
        if (Number.isFinite(created) && created > 0) add('created', new Date(created).toISOString());

        return { fields, indexes: [], references: [], properties };
    }

    /**
     * Reads a page of an index with `POST /<index>/_search` (`from`, `size`, `track_total_hits`, `match_all`).
     * A sort field is checked against the mapping: a `text` field sorts by its `.keyword` sub-field, and has no
     * sort without one. Past 10,000 documents (`from + size`) the page is refused.
     */
    async browseObjectAsync(
        object: DataExplorerObject,
        request: DataExplorerBrowseRequest,
        fields: string[] | undefined,
        context: DataExplorerOperationContext,
    ): Promise<DataExplorerBrowseResult> {
        const started = Date.now();
        const size = Math.max(1, Math.floor(request.size ?? DEFAULT_PAGE_SIZE));
        const page = Math.max(1, Math.floor(request.page ?? 1));
        const from = (page - 1) * size;
        if (from + size > MAX_RESULT_WINDOW) throw new Error(WINDOW_MESSAGE);

        const index = encode(object.name);
        const sort: unknown[] = [];
        if (request.sort) {
            const mapping = await this.request({ method: 'GET', path: `/${index}/_mapping` }, context);
            sort.push(this.sortClause(flattenMapping(propertiesOf(mapping, object.name)), request.sort.field, request.sort.descending === true));
        } else {
            sort.push('_doc');
        }
        const sourceFields = fields?.filter((f) => f !== '_id');
        const body: Record<string, unknown> = {
            from,
            size,
            track_total_hits: true,
            sort,
            _source: sourceFields ? (sourceFields.length ? sourceFields : false) : true,
            query: { match_all: {} },
            ...(context.options.timeout ? { timeout: `${context.options.timeout}ms` } : {}),
        };
        const response = await this.request<SearchResponse>({ method: 'POST', path: `/${index}/_search`, body }, context);
        const hits = response?.hits?.hits ?? [];
        const keys: string[] = [];
        const seen = new Set<string>(['_id']);
        for (const hit of hits) {
            for (const key of Object.keys(hit._source ?? {})) {
                if (!seen.has(key)) {
                    seen.add(key);
                    keys.push(key);
                }
            }
        }
        const rows = hits.map((hit) => [hit._id, ...keys.map((key) => hit._source?.[key])]);
        const total = typeof response?.hits?.total === 'number' ? response.hits.total : response?.hits?.total?.value;
        return {
            columns: ['_id', ...keys],
            rows,
            rowCount: rows.length,
            truncated: false,
            executionTime: Date.now() - started,
            page,
            size,
            ...(total !== undefined ? { total } : {}),
        };
    }

    /** The document count from `GET /<index>/_count` (a count, not an estimate). */
    async countObjectAsync(object: DataExplorerObject, context: DataExplorerOperationContext): Promise<{ count: number; estimated: boolean }> {
        const answer = await this.request<{ count?: number }>({ method: 'GET', path: `/${encode(object.name)}/_count` }, context);
        if (typeof answer?.count !== 'number') throw new Error('Elasticsearch did not answer a count');
        return { count: answer.count, estimated: false };
    }

    /**
     * Explains a `_search` request: its `query` goes to `GET /<index>/_validate/query?explain=true&rewrite=true`,
     * and the answer is one text line per index. Another request has no explanation.
     */
    async explainAsync(context: DataExplorerExecutionContext): Promise<Omit<DataExplorerPlan, 'source'>> {
        const parsed = parseRequest(context.query);
        if (!isPlainSearchPath(parsed.path) || !['GET', 'POST'].includes(parsed.method)) {
            throw new Error('Explain is not supported for this request: it explains a _search request');
        }
        const query = isRecord(parsed.body) && parsed.body.query !== undefined ? parsed.body.query : { match_all: {} };
        const raw = await this.request<{
            valid?: boolean;
            error?: string;
            explanations?: { index?: string; valid?: boolean; explanation?: string; error?: string }[];
        }>(
            {
                method: 'GET',
                path: `${indexPartOf(parsed.path)}/_validate/query`,
                querystring: { explain: 'true', rewrite: 'true' },
                body: { query },
            },
            context,
        );
        const lines = (raw?.explanations ?? []).map((e) =>
            e.valid === false ? `${e.index ?? ''}: valid: false${e.error ? `, ${e.error}` : ''}` : `${e.index ?? ''}: ${e.explanation ?? 'valid: true'}`,
        );
        if (lines.length === 0) lines.push(raw?.valid === false ? `valid: false${raw.error ? `, ${raw.error}` : ''}` : 'valid: true');
        return { format: 'text', text: lines.join('\n'), raw };
    }

    /**
     * Streams a `_search` request in chunks of 500 hits: `search_after` on a point in time (`_shard_doc` as the
     * tiebreaker, closed at the end), or `from`/`size` up to 10,000 when the cluster gives no point in time (or the
     * request has URL parameters a point in time does not take). Later chunks keep the columns of the first.
     * Any other request is one execute.
     */
    async exportRowsAsync(
        context: DataExplorerExecutionContext,
        onRows: (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]) => Promise<void>,
    ): Promise<void> {
        const parsed = parseRequest(context.query);
        if (!isPlainSearchPath(parsed.path) || !['GET', 'POST'].includes(parsed.method) || (parsed.body !== undefined && !isRecord(parsed.body))) {
            const result = await this.executeAsync(context);
            if (!result.success) throw new Error(result.error ?? 'The request failed');
            await onRows(result.columns, result.rows);
            return;
        }
        const limit = (context.maxRows ?? DEFAULT_EXPORT_ROWS) + 1;
        const base: Record<string, unknown> = { ...(parsed.body ?? {}) };
        delete base.size;
        delete base.from;
        // An export reads the hits only: aggregations are not rows, and a scroll would open a context that nothing clears
        delete base.aggs;
        delete base.aggregations;
        const userSort = base.sort === undefined ? [] : Array.isArray(base.sort) ? base.sort : [base.sort];
        const params = { ...parsed.querystring };
        delete params.size;
        delete params.from;
        delete params.scroll;

        let columns: string[] | undefined;
        let sent = 0;
        const emit = async (hits: SearchHit[]): Promise<void> => {
            const table = hitsToTable(userSort.length ? hits : hits.map(({ sort: _sort, ...rest }) => rest), columns);
            columns = table.columns;
            sent += hits.length;
            await onRows(table.columns, table.rows);
        };

        const pit = Object.keys(params).length === 0 ? await this.openPit(indexPartOf(parsed.path), context) : undefined;
        if (pit) {
            let pitId = pit;
            try {
                let after: unknown[] | undefined;
                while (sent < limit && !context.signal?.aborted) {
                    const want = Math.min(EXPORT_CHUNK, limit - sent);
                    const response = await this.request<SearchResponse>(
                        {
                            method: 'POST',
                            path: '/_search',
                            body: {
                                ...base,
                                size: want,
                                track_total_hits: false,
                                pit: { id: pitId, keep_alive: '1m' },
                                sort: [...userSort, { _shard_doc: 'asc' }],
                                ...(after ? { search_after: after } : {}),
                            },
                        },
                        context,
                    );
                    pitId = response?.pit_id ?? pitId;
                    const hits = response?.hits?.hits ?? [];
                    if (hits.length === 0) break;
                    await emit(hits);
                    after = hits[hits.length - 1].sort;
                    if (hits.length < want || !after) break;
                }
            } finally {
                await this.request({ method: 'DELETE', path: '/_pit', body: { id: pitId } }, { options: context.options }).catch(() => undefined);
            }
            return;
        }

        for (let from = 0; from < MAX_RESULT_WINDOW && sent < limit && !context.signal?.aborted; ) {
            const want = Math.min(EXPORT_CHUNK, MAX_RESULT_WINDOW - from, limit - sent);
            const response = await this.request<SearchResponse>(
                { method: parsed.method, path: parsed.path, body: { ...base, from, size: want }, querystring: params },
                context,
            );
            const hits = response?.hits?.hits ?? [];
            if (hits.length === 0) break;
            await emit(hits);
            from += hits.length;
            if (hits.length < want) break;
        }
    }

    // ── Internals ───────────────────────────────────────────────────

    /** Opens a point in time on the indices of a search path; undefined when the cluster does not give one. */
    private async openPit(indexPart: string, context: RequestScope): Promise<string | undefined> {
        if (!indexPart) return undefined;
        try {
            const answer = await this.request<{ id?: string }>({ method: 'POST', path: `${indexPart}/_pit`, querystring: { keep_alive: '1m' } }, context);
            return typeof answer?.id === 'string' ? answer.id : undefined;
        } catch (error) {
            if (context.signal?.aborted) throw error;
            return undefined;
        }
    }

    private objectOf(record: CatIndexRecord): DataExplorerObject {
        const rows = Number(record['docs.count']);
        const health = cell(record.health);
        return {
            name: record.index as string,
            label: record.index as string,
            type: 'index',
            ...(health ? { subtype: health } : {}),
            ...(cell(record['docs.count']) !== undefined && Number.isFinite(rows) ? { rows } : {}),
        };
    }

    /** The sort clause of a field the mapping has, or an error saying why it cannot sort. */
    private sortClause(mapped: DataExplorerField[], field: string, descending: boolean): unknown {
        const order = descending ? 'desc' : 'asc';
        const known = mapped.find((f) => f.name === field);
        if (field === '_id') throw new Error('Cannot sort by _id: Elasticsearch does not sort on it by default');
        if (!known) throw new Error(`Cannot sort by "${field}": it is not a field of the index`);
        if (known.type === 'text') {
            const keyword = mapped.find((f) => f.name === `${field}.keyword` && f.type === 'keyword');
            if (!keyword) throw new Error(`Cannot sort by "${field}": it is a text field without a keyword sub-field`);
            return { [keyword.name]: { order } };
        }
        return { [field]: { order } };
    }

    /** One request to the cluster, with the abort signal and the source's timeout. Options are passed only when there are some. */
    private async request<T = unknown>(
        params: { method: string; path: string; body?: unknown; querystring?: Record<string, string> },
        scope: RequestScope,
    ): Promise<T> {
        if (scope.signal?.aborted) throw abortError(scope.signal);
        const options: { signal?: AbortSignal; requestTimeout?: number } = {};
        if (scope.signal) options.signal = scope.signal;
        if (scope.options.timeout) options.requestTimeout = scope.options.timeout;
        const transport = this.client.transport;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const send = transport.request.bind(transport) as (p: unknown, o?: unknown) => Promise<T>;
        try {
            return await (Object.keys(options).length > 0 ? send(params, options) : send(params));
        } catch (error) {
            throw engineFailure(error);
        }
    }

    private async executeQuery(context: DataExplorerExecutionContext): Promise<Partial<DataExplorerResult>> {
        const parsed = parseRequest(context.query);
        const { path } = parsed;
        const querystring = { ...parsed.querystring };
        let body: unknown = parsed.body;
        const maxRows = context.maxRows ?? context.options.maxRows;

        if (isCatPath(path)) {
            querystring.format = 'json';
        }

        let requested: number | undefined;
        if (isPlainSearchPath(path) && (body === undefined || isRecord(body))) {
            const hasSize = (isRecord(body) && body.size !== undefined) || querystring.size !== undefined;
            const hasTimeout = (isRecord(body) && body.timeout !== undefined) || querystring.timeout !== undefined;
            const patch: Record<string, unknown> = {};
            if (!hasSize && maxRows !== undefined) patch.size = Math.min(maxRows + 1, MAX_RESULT_WINDOW);
            // A `size` of the query's own that is above the row cap is lowered to it: the server reads one row past the cap, never more
            if (hasSize && maxRows !== undefined) {
                const given = Number(isRecord(body) && body.size !== undefined ? body.size : querystring.size);
                if (Number.isFinite(given) && given > maxRows + 1) patch.size = maxRows + 1;
            }
            if (!hasTimeout && context.options.timeout) patch.timeout = `${context.options.timeout}ms`;
            if (isRecord(body)) {
                body = { ...body, ...patch };
            } else {
                for (const [name, value] of Object.entries(patch)) querystring[name] = String(value);
            }
            const size = isRecord(body) && body.size !== undefined ? body.size : querystring.size;
            requested = size === undefined ? undefined : Number(size);
        }

        const response = await this.request(
            { method: parsed.method, path, body, querystring },
            context,
        );

        return this.mapResponse(path, response, maxRows, requested);
    }

    private mapResponse(path: string, response: unknown, maxRows: number | undefined, requested: number | undefined): Partial<DataExplorerResult> {
        // _search responses: flatten hits.hits[]: _id, _index, _score, then the _source keys
        if (isSearchPath(path)) {
            const data = (response ?? {}) as SearchResponse;
            const hits = data.hits?.hits ?? [];
            const aggregations = data.aggregations !== undefined && data.aggregations !== null;

            // Aggregations without hits (size 0) have no rows: the whole response is the answer
            if (hits.length === 0 && aggregations) return this.generic(response);

            const total = data.hits?.total;
            const totalValue = typeof total === 'number' ? total : total?.value;
            const relation = typeof total === 'object' ? total?.relation : undefined;
            let truncated = requested !== 0 && (relation === 'gte' || (totalValue !== undefined && hits.length < totalValue));
            let kept = hits;
            if (maxRows !== undefined && hits.length > maxRows) {
                kept = hits.slice(0, maxRows);
                truncated = true;
            }
            const table = hitsToTable(kept);
            const mirror = {
                success: true,
                columns: table.columns,
                rows: table.rows,
                rowCount: table.rows.length,
                truncated,
                error: null,
            };
            if (!aggregations) return mirror;
            // Hits and aggregations are two result sets: the hits, then one row per top-level aggregation
            const entries = Object.entries(data.aggregations as Record<string, unknown>);
            return {
                ...mirror,
                results: [
                    { columns: table.columns, rows: table.rows, rowCount: table.rows.length, truncated, executionTime: 0, statement: 'hits' },
                    { columns: ['aggregation', 'value'], rows: entries.map(([name, value]) => [name, value]), rowCount: entries.length, truncated: false, executionTime: 0, statement: 'aggregations' },
                ],
            };
        }

        // _cat responses: already forced to JSON, should be an array of objects
        if (isCatPath(path)) {
            const records = response as Record<string, unknown>[];
            if (!Array.isArray(records) || records.length === 0) {
                return {
                    success: true,
                    columns: [],
                    rows: [],
                    rowCount: 0,
                    truncated: false,
                    error: null,
                };
            }

            const columns = Object.keys(records[0]);
            const rows = records.map((record) => columns.map((col) => record[col]));

            return {
                success: true,
                columns,
                rows,
                rowCount: rows.length,
                truncated: false,
                error: null,
            };
        }

        return this.generic(response);
    }

    /** Any other response: the JSON as the one cell of a `response` column. */
    private generic(response: unknown): Partial<DataExplorerResult> {
        return {
            success: true,
            columns: ['response'],
            rows: [[(response !== null && typeof response === 'object' ? answerText.get(response) : undefined) ?? JSON.stringify(response, null, 2)]],
            rowCount: 1,
            truncated: false,
            error: null,
        };
    }
}
