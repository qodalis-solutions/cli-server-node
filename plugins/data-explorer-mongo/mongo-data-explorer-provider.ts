import { randomUUID } from 'crypto';
import {
    IDataExplorerProvider,
    DataExplorerBrowseRequest,
    DataExplorerBrowseResult,
    DataExplorerAccessRequest,
    DataExplorerAccessResult,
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
    MongoQuery,
    attemptAccess,
    parseMongoQuery,
} from '@qodalis/cli-server-abstractions';
import { Db, Document, MongoClient } from 'mongodb';
import { CLI_INSTALLED_PLUGIN, dataExplorerMongoInstalledPlugin } from './package-info';
import { accessOf, describeIndex, inferFields, MongoConnectionStatus, planOf, projectionOf, toDriverValue, toPlainValue } from './mongo-support';

/** Connection configuration for the MongoDB data explorer provider. */
export interface MongoConnectionOptions {
    /** MongoDB connection URI. */
    connectionString: string;
    /** Database name to operate on. */
    database: string;
}

/** Documents sampled to infer the fields of a collection. */
const SAMPLE_SIZE = 20;
/** Documents handed to `onRows` at a time by an export. */
const EXPORT_CHUNK = 500;
/** Time the kill of a cancelled operation may take before the abort is reported anyway. */
const KILL_WAIT_MS = 2000;
/** Time the row estimate of one listed collection may take. */
const ROW_ESTIMATE_MS = 1000;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_ROWS = 1000;

/** What every driver call of one provider operation carries: the time bound and the comment `killOp` finds it by. */
interface OperationScope {
    client: MongoClient;
    db: Db;
    /** `maxTimeMS` and `comment` for a driver call. */
    limits: { maxTimeMS: number; comment: string };
    /** Registers a cursor so an abort can close it. */
    track<C extends { close(): Promise<void> }>(cursor: C): C;
}

type Cursorlike = { next(): Promise<unknown>; close(): Promise<void> };

/**
 * Data explorer provider for MongoDB. Queries use the shell-like grammar `db.<collection>.<operation>(...)` (read
 * as data by the shared parser, never evaluated) plus `show collections` and `show dbs`; the workbench operations
 * list collections, describe them from sampled documents, browse by page, count and explain.
 *
 * Every driver call carries `maxTimeMS` (the source's timeout) and a `comment` unique to the call; on abort the
 * cursor is closed and the operation is killed on the server by that comment (best effort).
 */
export class MongoDataExplorerProvider implements IDataExplorerProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = dataExplorerMongoInstalledPlugin;

    /** Browse by page and sort; a running operation is stopped on the database (`killOp`); one operation per request. */
    readonly capabilities: Partial<DataExplorerCapabilities> = { browse: 'page', browseSort: true, cancel: 'database', parameters: false };

    private readonly connectionOptions: MongoConnectionOptions;

    constructor(connectionOptions: MongoConnectionOptions) {
        this.connectionOptions = connectionOptions;
    }

    /** Nothing is kept open between requests (each one opens its own connection and closes it), so there is nothing to close. */
    async disposeAsync(): Promise<void> {}

    async getSchemaAsync(options: DataExplorerProviderOptions): Promise<DataExplorerSchemaResult> {
        return this.scoped({ options }, async (scope) => {
            const collections = await scope.db.listCollections({}, scope.limits).toArray();
            const tables: DataExplorerSchemaTable[] = [];
            for (const coll of collections) {
                const docs = await this.sample(scope, coll.name);
                const columns: DataExplorerSchemaColumn[] = inferFields(docs).map((f) => ({
                    name: f.name,
                    type: f.type,
                    nullable: f.nullable ?? true,
                    primaryKey: f.key === 'primary',
                }));
                tables.push({ name: coll.name, type: coll.type ?? 'collection', columns });
            }
            return { source: options.name, tables };
        });
    }

    async executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult> {
        const startTime = Date.now();
        try {
            const parsed = parseMongoQuery(context.query.trim());
            if ('error' in parsed) return this.errorResult(context, startTime, parseMessage(parsed.error));
            const args = parsed.kind === 'call' ? toDriverValue(parsed.args) : [];
            return await this.scoped(context, (scope) => this.run(scope, context, startTime, parsed, args));
        } catch (error) {
            if (context.signal?.aborted) throw error;
            return this.errorResult(context, startTime, error instanceof Error ? error.message : String(error));
        }
    }

    async listObjectsAsync(
        request: DataExplorerObjectsRequest,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectsPage, 'source'>> {
        return this.scoped(context, async (scope) => {
            const q = request.q?.trim().toLowerCase();
            const all = (await scope.db.listCollections({}, scope.limits).toArray())
                .filter((c) => !c.name.startsWith('system.') && (!q || c.name.toLowerCase().includes(q)))
                .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            const size = Math.max(1, request.size ?? 50);
            const page = Math.max(1, request.page ?? 1);
            const items = await Promise.all(
                all.slice((page - 1) * size, page * size).map(async (c): Promise<DataExplorerObject> => {
                    const object: DataExplorerObject = { name: c.name, label: c.name, type: c.type ?? 'collection' };
                    if (object.type !== 'view') {
                        try {
                            object.rows = await scope.db.collection(c.name).estimatedDocumentCount({ ...scope.limits, maxTimeMS: ROW_ESTIMATE_MS });
                        } catch {
                            // the estimate is a courtesy: left out when it fails
                        }
                    }
                    return object;
                }),
            );
            return { items, total: all.length };
        });
    }

    /**
     * The account: `connectionStatus` with `showPrivileges: true` (the authenticated users, their roles and the privileges
     * per resource), and the server version from `buildInfo`. A connection with no authenticated user is reported as
     * `(no authentication)` with every right. A call that fails becomes `unknown` and a note.
     */
    async describeAccessAsync(request: DataExplorerAccessRequest, context: DataExplorerOperationContext): Promise<DataExplorerAccessResult> {
        const objects = await request.objects();
        const notes: string[] = [];
        return this.scoped(context, async (scope) => {
            const status = await attemptAccess(notes, 'the connection status', context.signal, () =>
                scope.db.command({ connectionStatus: 1, showPrivileges: true }) as Promise<MongoConnectionStatus>,
            );
            const build = await attemptAccess(notes, 'the server version', context.signal, () => scope.db.command({ buildInfo: 1 }));
            return accessOf({ status, version: typeof build?.version === 'string' ? build.version : undefined, database: this.connectionOptions.database, objects, notes });
        });
    }

    async resolveObjectAsync(name: string, context: DataExplorerOperationContext): Promise<DataExplorerObject | undefined> {
        if (name.startsWith('system.')) return undefined;
        return this.scoped(context, async (scope) => {
            const found = (await scope.db.listCollections({ name }, scope.limits).toArray()).find((c) => c.name === name);
            return found ? { name: found.name, label: found.name, type: found.type ?? 'collection' } : undefined;
        });
    }

    async describeObjectAsync(
        object: DataExplorerObject,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectDetails, 'source' | 'object' | 'sample'>> {
        return this.scoped(context, async (scope) => {
            const isView = object.type === 'view';
            const fields = inferFields(await this.sample(scope, object.name));
            let indexes: ReturnType<typeof describeIndex>[] = [];
            try {
                indexes = (await scope.db.collection(object.name).listIndexes(scope.limits).toArray()).map(describeIndex);
            } catch (error) {
                // a view has no indexes (the server refuses to list them)
                if (!isView) throw error;
            }
            const properties = isView ? await this.viewProperties(scope, object.name) : await this.storageProperties(scope, object.name);
            return { fields, indexes, references: [], properties };
        });
    }

    async browseObjectAsync(
        object: DataExplorerObject,
        request: DataExplorerBrowseRequest,
        fields: string[] | undefined,
        context: DataExplorerOperationContext,
    ): Promise<DataExplorerBrowseResult> {
        const startTime = Date.now();
        return this.scoped(context, async (scope) => {
            const collection = scope.db.collection(object.name);
            const size = Math.max(1, request.size ?? 50);
            const page = Math.max(1, request.page ?? 1);
            const sort: Document = request.sort ? { [request.sort.field]: request.sort.descending ? -1 : 1 } : { _id: 1 };
            const projection = fields ? projectionOf(fields) : undefined;
            const cursor = scope.track(collection.find({}, { ...scope.limits, ...(projection ? { projection } : {}) }).sort(sort).skip((page - 1) * size).limit(size));
            const rows = await readUpTo(cursor, size);
            const total = object.type === 'view' ? await collection.countDocuments({}, scope.limits) : await collection.estimatedDocumentCount(scope.limits);
            return { columns: null, rows, rowCount: rows.length, truncated: false, executionTime: Date.now() - startTime, page, size, total } as DataExplorerBrowseResult;
        });
    }

    async countObjectAsync(object: DataExplorerObject, context: DataExplorerOperationContext): Promise<{ count: number; estimated: boolean }> {
        return this.scoped(context, async (scope) => {
            const collection = scope.db.collection(object.name);
            if (object.type === 'view') return { count: await collection.countDocuments({}, scope.limits), estimated: false };
            return { count: await collection.estimatedDocumentCount(scope.limits), estimated: true };
        });
    }

    async explainAsync(context: DataExplorerExecutionContext): Promise<Omit<DataExplorerPlan, 'source'>> {
        const parsed = parseMongoQuery(context.query.trim());
        if ('error' in parsed) throw new Error(parseMessage(parsed.error));
        if (parsed.kind !== 'call' || (parsed.operation !== 'find' && parsed.operation !== 'aggregate')) {
            throw new Error('Explain is not supported for this operation: use find or aggregate');
        }
        const args = toDriverValue(parsed.args);
        return this.scoped(context, async (scope) => {
            const collection = scope.db.collection(parsed.collection);
            const raw =
                parsed.operation === 'find'
                    ? await this.findCursor(scope, collection, parsed, args, undefined).explain('queryPlanner')
                    : await collection.aggregate(pipelineOf(args), scope.limits).explain('queryPlanner');
            return { format: 'tree' as const, plan: planOf(raw), raw };
        });
    }

    async exportRowsAsync(
        context: DataExplorerExecutionContext,
        onRows: (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]) => Promise<void>,
    ): Promise<void> {
        const parsed = parseMongoQuery(context.query.trim());
        if ('error' in parsed) throw new Error(parseMessage(parsed.error));
        if (parsed.kind !== 'call' || (parsed.operation !== 'find' && parsed.operation !== 'aggregate')) {
            const result = await this.executeAsync(context);
            if (!result.success) throw new Error(result.error ?? 'The query failed');
            await onRows(result.columns, result.rows);
            return;
        }
        const args = toDriverValue(parsed.args);
        const max = context.maxRows === undefined ? Number.POSITIVE_INFINITY : context.maxRows + 1;
        await this.scoped(context, async (scope) => {
            const collection = scope.db.collection(parsed.collection);
            const cursor = scope.track(
                parsed.operation === 'find'
                    ? this.findCursor(scope, collection, parsed, args, max)
                    : collection.aggregate(pipelineOf(args), { ...scope.limits, batchSize: EXPORT_CHUNK }),
            );
            let sent = 0;
            try {
                while (sent < max && !context.signal?.aborted) {
                    const want = Math.min(EXPORT_CHUNK, max - sent);
                    const chunk = await readUpTo(cursor, want, false);
                    if (chunk.length === 0) break;
                    sent += chunk.length;
                    await onRows(null, chunk);
                    // a short chunk means the cursor is exhausted
                    if (chunk.length < want) break;
                }
            } finally {
                await cursor.close().catch(() => undefined);
            }
        });
    }

    // ── Operations of a parsed query ────────────────────────────────

    private async run(scope: OperationScope, context: DataExplorerExecutionContext, startTime: number, parsed: MongoQuery, args: unknown[]): Promise<DataExplorerResult> {
        const maxRows = context.maxRows ?? context.options.maxRows ?? DEFAULT_MAX_ROWS;
        const { db, limits } = scope;
        if (parsed.kind === 'show') {
            if (parsed.what === 'collections') {
                const rows = (await db.listCollections({}, limits).toArray()).map((c) => ({ name: c.name, type: c.type }));
                return this.successResult(context, startTime, null, rows);
            }
            const result = await scope.client.db('admin').command({ listDatabases: 1, ...limits });
            const rows = (result.databases as Document[]).map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk, empty: d.empty }));
            return this.successResult(context, startTime, null, rows);
        }

        const collection = db.collection(parsed.collection);
        switch (parsed.operation) {
            case 'find': {
                const cursor = scope.track(this.findCursor(scope, collection, parsed, args, maxRows + 1));
                return this.documents(context, startTime, await readUpTo(cursor, Math.min(parsed.limit || Infinity, maxRows + 1)), maxRows);
            }
            case 'findOne': {
                const doc = await collection.findOne(documentArg(args, 0), { ...limits, ...(args[1] ? { projection: documentArg(args, 1) } : {}) });
                return this.successResult(context, startTime, null, doc ? [toPlainValue(doc)] : []);
            }
            case 'aggregate': {
                const cursor = scope.track(collection.aggregate(pipelineOf(args), { ...limits, batchSize: Math.min(maxRows + 1, 1000) }));
                return this.documents(context, startTime, await readUpTo(cursor, maxRows + 1), maxRows);
            }
            case 'countDocuments':
                return this.successResult(context, startTime, ['count'], [[await collection.countDocuments(documentArg(args, 0), limits)]]);
            case 'estimatedDocumentCount':
                return this.successResult(context, startTime, ['count'], [[await collection.estimatedDocumentCount(limits)]]);
            case 'distinct': {
                if (typeof args[0] !== 'string') throw new Error('distinct takes the field name as its first argument');
                const values = await collection.distinct(args[0], documentArg(args, 1), limits);
                const cut = values.slice(0, maxRows + 1);
                return this.documents(context, startTime, cut.map((value) => ({ value: toPlainValue(value) })), maxRows);
            }
            case 'insertOne': {
                const result = await collection.insertOne(documentArg(args, 0), limits);
                return this.writeResult(context, startTime, 1, `Inserted 1 document (id ${String(result.insertedId)})`);
            }
            case 'insertMany': {
                const result = await collection.insertMany(arrayArg(args, 0, 'insertMany takes an array of documents'), limits);
                return this.writeResult(context, startTime, result.insertedCount, `Inserted ${result.insertedCount} documents`);
            }
            case 'updateOne':
            case 'updateMany': {
                const update = (args[1] ?? {}) as Document;
                const result = await collection[parsed.operation](documentArg(args, 0), update as never, limits);
                return this.writeResult(context, startTime, result.modifiedCount, `Matched ${result.matchedCount}, modified ${result.modifiedCount}`);
            }
            case 'deleteOne':
            case 'deleteMany': {
                const result = await collection[parsed.operation](documentArg(args, 0), limits);
                return this.writeResult(context, startTime, result.deletedCount, `Deleted ${result.deletedCount}`);
            }
            default:
                throw new Error(`Unsupported operation: ${parsed.operation}`);
        }
    }

    /** `find(filter, projection)` with the parsed `sort`, `skip` and `limit`, the read bound to `cap` documents. */
    private findCursor(
        scope: OperationScope,
        collection: ReturnType<Db['collection']>,
        parsed: Extract<MongoQuery, { kind: 'call' }>,
        args: unknown[],
        cap: number | undefined,
    ) {
        const projection = args[1] ? documentArg(args, 1) : undefined;
        let cursor = collection.find(documentArg(args, 0), { ...scope.limits, ...(projection ? { projection } : {}) });
        if (parsed.sort) cursor = cursor.sort(parsed.sort);
        if (parsed.skip) cursor = cursor.skip(parsed.skip);
        const limit = parsed.limit ? (cap === undefined ? parsed.limit : Math.min(parsed.limit, cap)) : cap;
        if (limit !== undefined && Number.isFinite(limit)) cursor = cursor.limit(limit);
        return cursor;
    }

    // ── Describe helpers ────────────────────────────────────────────

    /** Up to {@link SAMPLE_SIZE} documents, read so that integers, longs and doubles stay distinguishable. */
    private async sample(scope: OperationScope, name: string): Promise<Document[]> {
        const collection = scope.db.collection(name);
        const options = { ...scope.limits, promoteValues: false };
        try {
            return await scope.track(collection.aggregate([{ $sample: { size: SAMPLE_SIZE } }], options)).toArray();
        } catch {
            // a view or a restricted account may refuse $sample
            return scope.track(collection.find({}, options).limit(SAMPLE_SIZE)).toArray();
        }
    }

    private async storageProperties(scope: OperationScope, name: string): Promise<DataExplorerProperty[]> {
        let stats: Document | undefined;
        try {
            const [first] = await scope.db.collection(name).aggregate([{ $collStats: { storageStats: {} } }], scope.limits).toArray();
            stats = first?.storageStats;
        } catch {
            try {
                stats = await scope.db.command({ collStats: name, ...scope.limits });
            } catch {
                return [];
            }
        }
        if (!stats) return [];
        const properties: DataExplorerProperty[] = [];
        const add = (label: string, value: unknown) => {
            if (value !== undefined && value !== null) properties.push({ name: label, value: String(value) });
        };
        add('Documents', stats.count);
        add('Size (bytes)', stats.size);
        add('Storage size (bytes)', stats.storageSize);
        add('Average document size (bytes)', stats.avgObjSize);
        add('Total index size (bytes)', stats.totalIndexSize);
        add('Capped', stats.capped);
        return properties;
    }

    private async viewProperties(scope: OperationScope, name: string): Promise<DataExplorerProperty[]> {
        try {
            const [info] = await scope.db.listCollections({ name }, scope.limits).toArray();
            const options = (info as Document | undefined)?.options as Document | undefined;
            const properties: DataExplorerProperty[] = [];
            if (options?.viewOn !== undefined) properties.push({ name: 'View on', value: String(options.viewOn) });
            if (options?.pipeline !== undefined) properties.push({ name: 'Pipeline', value: JSON.stringify(options.pipeline) });
            return properties;
        } catch {
            return [];
        }
    }

    // ── Connection, bounds and cancel ───────────────────────────────

    /**
     * Runs `work` on a fresh client (always closed) with the time bound and comment of this call. When the context's
     * signal aborts: the cursors are closed, the operation is killed by its comment on a second client (failures are
     * swallowed: the account may lack `killop`, and `maxTimeMS` still bounds the work) and the call rejects.
     */
    private async scoped<T>(context: { options: DataExplorerProviderOptions; signal?: AbortSignal }, work: (scope: OperationScope) => Promise<T>): Promise<T> {
        const signal = context.signal;
        if (signal?.aborted) throw abortError(signal);
        const comment = `qcli-data-explorer-${randomUUID()}`;
        const cursors = new Set<{ close(): Promise<void> }>();
        const client = new MongoClient(this.connectionOptions.connectionString);
        let onAbort: (() => void) | undefined;
        try {
            await client.connect();
            const scope: OperationScope = {
                client,
                db: client.db(this.connectionOptions.database),
                limits: { maxTimeMS: context.options.timeout ?? DEFAULT_TIMEOUT_MS, comment },
                track: (cursor) => {
                    cursors.add(cursor);
                    return cursor;
                },
            };
            const aborted = new Promise<never>((_, reject) => {
                if (!signal) return;
                onAbort = () => {
                    void (async () => {
                        await Promise.all([...cursors].map((c) => c.close().catch(() => undefined)));
                        await this.kill(comment);
                        reject(abortError(signal));
                    })();
                };
                signal.addEventListener('abort', onAbort, { once: true });
                if (signal.aborted) onAbort();
            });
            const work$ = work(scope);
            // the work may fail after the abort won the race: that rejection is not an unhandled one
            work$.catch(() => undefined);
            return await (signal ? Promise.race([work$, aborted]) : work$);
        } finally {
            if (onAbort) signal?.removeEventListener('abort', onAbort);
            await client.close().catch(() => undefined);
        }
    }

    /** Kills the operation that carries `comment`, on a second client. Best effort: never throws. */
    private async kill(comment: string): Promise<void> {
        const killer = new MongoClient(this.connectionOptions.connectionString);
        const attempt = (async () => {
            await killer.connect();
            const admin = killer.db('admin');
            const operations = await admin
                .aggregate([{ $currentOp: {} }, { $match: { $or: [{ 'command.comment': comment }, { 'originatingCommand.comment': comment }] } }])
                .toArray();
            for (const operation of operations) await admin.command({ killOp: 1, op: operation.opid });
        })().catch(() => undefined);
        let timer: NodeJS.Timeout | undefined;
        const limit = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, KILL_WAIT_MS);
            timer.unref();
        });
        try {
            await Promise.race([attempt, limit]);
        } finally {
            clearTimeout(timer);
            await killer.close().catch(() => undefined);
        }
    }

    // ── Result builders ─────────────────────────────────────────────

    private documents(context: DataExplorerExecutionContext, startTime: number, docs: unknown[], maxRows: number): DataExplorerResult {
        const truncated = docs.length > maxRows;
        return this.successResult(context, startTime, null, truncated ? docs.slice(0, maxRows) : docs, truncated);
    }

    private writeResult(context: DataExplorerExecutionContext, startTime: number, affectedRows: number, message: string): DataExplorerResult {
        return { ...this.successResult(context, startTime, null, []), affectedRows, messages: [message] };
    }

    private successResult(
        context: DataExplorerExecutionContext,
        startTime: number,
        columns: string[] | null,
        rows: unknown[],
        truncated = false,
    ): DataExplorerResult {
        return {
            success: true,
            source: context.options.name,
            language: context.options.language,
            defaultOutputFormat: context.options.defaultOutputFormat,
            executionTime: Date.now() - startTime,
            columns,
            rows: rows as DataExplorerResult['rows'],
            rowCount: rows.length,
            truncated,
            error: null,
        };
    }

    private errorResult(context: DataExplorerExecutionContext, startTime: number, error: string): DataExplorerResult {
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
            error,
        };
    }
}

/** Reads at most `max` documents from a cursor, one by one, so nothing past the bound is pulled; closes it unless told not to. */
async function readUpTo(cursor: Cursorlike, max: number, close = true): Promise<Document[]> {
    const docs: Document[] = [];
    try {
        while (docs.length < max) {
            const doc = await cursor.next();
            if (doc === null || doc === undefined) break;
            docs.push(toPlainValue(doc) as Document);
        }
    } finally {
        if (close) await cursor.close().catch(() => undefined);
    }
    return docs;
}

/** The argument at `index` as a document (a missing one is the empty document). */
function documentArg(args: unknown[], index: number): Document {
    const value = args[index];
    if (value === undefined) return {};
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Argument ${index + 1} must be a document`);
    return value as Document;
}

function arrayArg(args: unknown[], index: number, message: string): Document[] {
    const value = args[index];
    if (!Array.isArray(value)) throw new Error(message);
    return value as Document[];
}

/** The pipeline of an `aggregate` call (a missing one is empty). */
function pipelineOf(args: unknown[]): Document[] {
    return args[0] === undefined ? [] : arrayArg(args, 0, 'aggregate takes an array of stages');
}

/** A parse error with the forms an argument may take (queries once relied on JavaScript there, such as `new Date()`). Same text as the policy's `mongoParseMessage`. */
function parseMessage(error: string): string {
    return `${error}. Arguments are data, not code: use JSON, ObjectId("..."), ISODate("..."), NumberLong(...) or NumberDecimal("...")`;
}

function abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted');
}
