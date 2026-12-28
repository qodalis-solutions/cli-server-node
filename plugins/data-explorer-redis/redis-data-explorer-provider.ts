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
    DataExplorerProperty,
    DataExplorerResult,
    DataExplorerSchemaResult,
    DataExplorerSchemaTable,
    DataExplorerProviderOptions,
    attemptAccess,
} from '@qodalis/cli-server-abstractions';
import { CLI_INSTALLED_PLUGIN, dataExplorerRedisInstalledPlugin } from './package-info';
import { boundedCall } from './redis-bounded';
import { aclAccessOf, aclUserOf, commandRefusal, listPattern, nextStreamId, normalizeResult, parseCommandArgs, scoreOf, streamRows } from './redis-support';

/** Connection configuration for the Redis data explorer provider. */
export interface RedisConnectionOptions {
    /** Redis connection URI (e.g. 'redis://localhost:6379'). */
    connectionString: string;
}

/** `COUNT` hint of each `SCAN` of an object listing. */
const SCAN_COUNT = '200';
/** Round trips of one listing call at most: a sparse match returns a cursor to continue from. */
const MAX_LIST_TRIPS = 20;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const DEFAULT_MAX_ROWS = 1000;
/** Commands whose integer reply is the new value of a key, so the key holds it exactly when the number cannot. */
const EXACT_INTEGER_COMMANDS = new Set(['INCR', 'DECR', 'INCRBY', 'DECRBY']);
/** The part of a string value a browse reads. */
const STRING_BROWSE_BYTES = 1048576;

type PipelineAnswer = [Error | null, unknown];

/** One connection's operations: every round trip checks the abort signal first. */
interface RedisSession {
    /** Sends one command as an argument array (never as one text). */
    call(...args: string[]): Promise<unknown>;
    /** Sends several commands in one round trip; each answer is `[error, value]`. */
    pipeline(commands: string[][]): Promise<PipelineAnswer[]>;
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : String(value ?? ''));
const asNumber = (value: unknown): number | undefined => {
    const n = typeof value === 'number' ? value : Number(value);
    return value !== null && value !== undefined && value !== '' && Number.isFinite(n) ? n : undefined;
};

/**
 * A reply read as bytes (`callBuffer`) turned into text where it is text: a value that is not valid UTF-8 (a serialised
 * object, an image) stays a `Buffer`, which the engine sends as `{ $binary, size }`. Read as text, such a value would
 * reach the client as replacement characters and could not be told from the real thing. Arrays are decoded inside.
 */
export function decodeReply(reply: unknown): unknown {
    if (Array.isArray(reply)) return reply.map(decodeReply);
    if (!Buffer.isBuffer(reply)) return reply;
    const text = reply.toString('utf8');
    return Buffer.from(text, 'utf8').equals(reply) ? text : reply;
}

function abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted');
}

/** The fields a key's value has, by Redis type, as describe lists them. */
function valueFields(type: string): DataExplorerField[] {
    const text = (name: string, key?: 'primary'): DataExplorerField => ({ name, type: 'string', nullable: false, ...(key ? { key } : {}) });
    switch (type) {
        case 'string':
            return [text('value')];
        case 'hash':
            return [text('field', 'primary'), text('value')];
        case 'list':
            return [{ name: 'index', type: 'integer', nullable: false, key: 'primary' }, text('value')];
        case 'set':
            return [text('member', 'primary')];
        case 'zset':
            return [text('member', 'primary'), { name: 'score', type: 'double', nullable: false }];
        case 'stream':
            return [text('id', 'primary'), text('field'), text('value')];
        default:
            return [text('value')];
    }
}

/** The command that answers how long a key's value is, by type. */
const LENGTH_COMMAND: Record<string, string> = { string: 'STRLEN', hash: 'HLEN', list: 'LLEN', set: 'SCARD', zset: 'ZCARD', stream: 'XLEN' };

/**
 * Data explorer provider for Redis. Parses raw Redis commands and returns tabular results; the workbench
 * operations list keys (`SCAN`, never `KEYS`), describe a key, browse its value by cursor and count it.
 * One connection per call, always closed. Commands travel as argument arrays.
 */
export class RedisDataExplorerProvider implements IDataExplorerProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = dataExplorerRedisInstalledPlugin;

    /**
     * Browse by cursor and no sort. A running command cannot be stopped on the server: an abort stops the next round
     * trip of a multi-step operation, closes the connection and rejects.
     */
    readonly capabilities: Partial<DataExplorerCapabilities> = { browse: 'cursor', browseSort: false, cancel: 'request', parameters: false };

    private readonly connectionOptions: RedisConnectionOptions;

    constructor(connectionOptions: RedisConnectionOptions) {
        this.connectionOptions = connectionOptions;
    }

    /** Nothing is kept open between requests (each one opens its own connection and closes it), so there is nothing to close. */
    async disposeAsync(): Promise<void> {}

    async executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult> {
        const startTime = Date.now();
        const failure = (error: string): DataExplorerResult => ({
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
        });

        const parts = parseCommandArgs(context.query.trim());
        if (parts.length === 0) return failure('Empty command');
        const command = parts[0].toUpperCase();
        const args = parts.slice(1);
        const refusal = commandRefusal(command, args);
        if (refusal) return failure(refusal);

        try {
            // One element more than the row cap: a reply of more than the cap is seen to be cut, and no reply is read whole
            const want = (context.maxRows ?? context.options.maxRows ?? DEFAULT_MAX_ROWS) + 1;
            let cut = false;
            let notices: string[] = [];
            const result = await this.scoped(context, async (session) => {
                const bounded = await boundedCall(session, command, args, want);
                const reply = bounded.reply;
                cut = bounded.truncated;
                notices = bounded.messages;
                // an integer reply is a JavaScript number: past 2^53 it is no longer the value Redis holds, which is also the key's text
                if (EXACT_INTEGER_COMMANDS.has(command) && typeof reply === 'number' && !Number.isSafeInteger(reply)) {
                    // As a bigint, so the engine sends the exact digits and names the type `bigint`, as Python and .NET integers are
                    const exact = asText(await session.call('GET', args[0]));
                    return /^-?\d+$/.test(exact) ? BigInt(exact) : exact;
                }
                return reply;
            });
            const { columns, rows } = normalizeResult(command, args, result);
            const limit = context.maxRows ?? context.options.maxRows;
            const bound = limit ?? DEFAULT_MAX_ROWS;
            const truncated = cut || rows.length > bound;
            const kept = rows.length > bound ? rows.slice(0, bound) : rows;
            return {
                success: true,
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
                columns,
                rows: kept,
                rowCount: kept.length,
                truncated,
                error: null,
                ...(notices.length ? { messages: notices } : {}),
            };
        } catch (error) {
            if (context.signal?.aborted) throw error;
            return failure(error instanceof Error ? error.message : String(error));
        }
    }

    /**
     * Lists keys with `SCAN <cursor> MATCH <pattern> COUNT 200`, repeated until `size` keys are collected, the cursor
     * returns to 0 or 20 round trips were made, then one `TYPE` pipeline. A key `SCAN` returned twice appears once.
     * One `SCAN` may return more keys than are needed (a small keyspace comes back whole): the page keeps `size` and its
     * `nextCursor` is then `<scan cursor of that call>:<keys of it already shown>`, so the next page repeats that call
     * (`SCAN` answers the same for the same cursor) and skips what was shown. Otherwise `nextCursor` is the scan
     * cursor while it is not 0. There is no total (a keyspace cannot be counted by a scan).
     */
    async listObjectsAsync(
        request: DataExplorerObjectsRequest,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectsPage, 'source'>> {
        const given = /^(\d{1,20})(?::(\d{1,9}))?$/.exec(request.cursor ?? '0') ?? (request.cursor === '' ? ['', '0'] : undefined);
        if (!given) throw new Error('The cursor is not valid: it is the cursor of a previous answer');
        const size = Math.min(Math.max(1, Math.floor(request.size ?? DEFAULT_PAGE_SIZE)), MAX_PAGE_SIZE);
        const pattern = listPattern(request.q);
        return this.scoped(context, async (session) => {
            let cursor = given[1] || '0';
            let skip = Number(given[2] ?? 0);
            const found = new Set<string>();
            let nextCursor: string | undefined;
            let trips = 0;
            do {
                const answer = (await session.call('SCAN', cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT)) as [unknown, unknown];
                const start = cursor;
                cursor = asText(answer?.[0]);
                trips++;
                const keys = Array.isArray(answer?.[1]) ? (answer[1] as unknown[]).map(asText) : [];
                let used = skip;
                skip = 0;
                for (; used < keys.length && found.size < size; used++) found.add(keys[used]);
                if (used < keys.length) {
                    nextCursor = `${start}:${used}`;
                    break;
                }
            } while (cursor !== '0' && found.size < size && trips < MAX_LIST_TRIPS);
            if (nextCursor === undefined && cursor !== '0') nextCursor = cursor;

            const keys = [...found];
            const types = keys.length ? await session.pipeline(keys.map((key) => ['TYPE', key])) : [];
            const items: DataExplorerObject[] = keys.map((key, i) => {
                const [error, type] = types[i] ?? [null, undefined];
                return { name: key, label: key, type: 'key', ...(!error && typeof type === 'string' ? { subtype: type } : {}) };
            });
            return { items, ...(nextCursor !== undefined ? { nextCursor } : {}) };
        });
    }

    /** Finds one key by `TYPE <name>` (no scan): `none` means it does not exist. */
    /**
     * The account: `ACL WHOAMI` and `ACL GETUSER` (flags, key patterns, channels and command rules) and the version from
     * `INFO server`. Redis lists no per-object privileges: the key patterns are the grants. A server without ACL
     * (Redis before 6) answers `unknown` with a note; a call that fails becomes `unknown` and a note.
     */
    async describeAccessAsync(_request: DataExplorerAccessRequest, context: DataExplorerOperationContext): Promise<DataExplorerAccessResult> {
        const notes: string[] = [];
        return this.scoped(context, async (session) => {
            let unsupported = false;
            const whoami = await attemptAccess(notes, 'the account', context.signal, async () => {
                try {
                    return asText(await session.call('ACL', 'WHOAMI'));
                } catch (error) {
                    if (/unknown command|unknown subcommand|ERR unknown/i.test((error as Error)?.message ?? '')) {
                        unsupported = true;
                        return undefined;
                    }
                    throw error;
                }
            });
            const user = whoami
                ? await attemptAccess(notes, 'the account\'s rules', context.signal, async () => aclUserOf(await session.call('ACL', 'GETUSER', whoami)))
                : undefined;
            const info = await attemptAccess(notes, 'the server version', context.signal, async () => asText(await session.call('INFO', 'server')));
            return aclAccessOf({ whoami, user, info, notes, unsupported });
        });
    }

    async resolveObjectAsync(name: string, context: DataExplorerOperationContext): Promise<DataExplorerObject | undefined> {
        if (typeof name !== 'string' || name === '') return undefined;
        return this.scoped(context, async (session) => {
            const type = asText(await session.call('TYPE', name));
            return type === 'none' ? undefined : { name, label: name, type: 'key', subtype: type };
        });
    }

    /**
     * Describes a key in one pipeline: `TYPE`, `TTL`, `PTTL`, `OBJECT ENCODING`, `MEMORY USAGE` and the length by
     * type. A command that fails (`MEMORY` can be disabled on a managed service) leaves its property out.
     */
    async describeObjectAsync(
        object: DataExplorerObject,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectDetails, 'source' | 'object' | 'sample'>> {
        return this.scoped(context, async (session) => {
            const key = object.name;
            const known = object.subtype ?? asText(await session.call('TYPE', key));
            const lengthCommand = LENGTH_COMMAND[known];
            const commands = [
                ['TYPE', key],
                ['TTL', key],
                ['PTTL', key],
                ['OBJECT', 'ENCODING', key],
                ['MEMORY', 'USAGE', key],
                ...(lengthCommand ? [[lengthCommand, key]] : []),
            ];
            const answers = await session.pipeline(commands);
            const value = (i: number): unknown => (answers[i] && !answers[i][0] ? answers[i][1] : undefined);
            const type = value(0) === undefined ? known : asText(value(0));
            if (type === 'none') throw new Error('The key does not exist');

            const properties: DataExplorerProperty[] = [{ name: 'type', value: type }];
            const ttl = asNumber(value(1));
            const pttl = asNumber(value(2));
            if (ttl !== undefined && ttl !== -2) {
                properties.push({ name: 'ttl', value: ttl === -1 ? 'no expiry' : ttl === 0 && pttl !== undefined && pttl > 0 ? `${pttl} ms` : `${ttl} s` });
            }
            const encoding = value(3);
            if (typeof encoding === 'string') properties.push({ name: 'encoding', value: encoding });
            const memory = asNumber(value(4));
            if (memory !== undefined) properties.push({ name: 'memory', value: `${memory} bytes` });
            const length = lengthCommand && type === known ? asNumber(value(5)) : undefined;
            if (length !== undefined) properties.push({ name: 'length', value: String(length) });

            return { fields: valueFields(type), indexes: [], references: [], properties };
        });
    }

    /**
     * Reads `size` items of a key's value, by its type, from `cursor`: `HSCAN`, `SSCAN` and `ZSCAN` with their
     * own cursor; `LRANGE` with the next offset as the cursor; `XRANGE` with the last id (exclusive, `(<id>`, Redis
     * 6.2 and later; on an older server the same page is read from the incremented id); a string is one row, cut
     * at 1 MB (`GETRANGE 0 1048575`, `truncated: true`). `nextCursor` is absent at the end.
     */
    async browseObjectAsync(
        object: DataExplorerObject,
        request: DataExplorerBrowseRequest,
        fields: string[] | undefined,
        context: DataExplorerOperationContext,
    ): Promise<DataExplorerBrowseResult> {
        const started = Date.now();
        const size = Math.min(Math.max(1, Math.floor(request.size ?? DEFAULT_PAGE_SIZE)), MAX_PAGE_SIZE);
        const cursor = request.cursor === undefined || request.cursor === '' ? undefined : request.cursor;
        return this.scoped(context, async (session) => {
            const key = object.name;
            const type = object.subtype ?? asText(await session.call('TYPE', key));
            const page = await this.readPage(session, key, type, size, cursor);
            const wanted = fields ? page.columns.map((c, i) => (fields.includes(c) ? i : -1)).filter((i) => i >= 0) : undefined;
            const columns = wanted ? wanted.map((i) => page.columns[i]) : page.columns;
            const rows = wanted ? page.rows.map((row) => wanted.map((i) => row[i])) : page.rows;
            return {
                columns,
                rows,
                rowCount: rows.length,
                truncated: page.truncated ?? false,
                executionTime: Date.now() - started,
                size,
                ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
            };
        });
    }

    /** The number of rows browse returns for a key: a string is one row, the others their length. Never an estimate. */
    async countObjectAsync(object: DataExplorerObject, context: DataExplorerOperationContext): Promise<{ count: number; estimated: boolean }> {
        return this.scoped(context, async (session) => {
            const type = object.subtype ?? asText(await session.call('TYPE', object.name));
            const command = LENGTH_COMMAND[type];
            if (!command) throw new Error(type === 'none' ? 'The key does not exist' : `Counting a ${type} key is not supported`);
            // A string is one row, as browse returns it; its length stays in describe's properties
            if (type === 'string') return { count: 1, estimated: false };
            const count = asNumber(await session.call(command, object.name));
            if (count === undefined) throw new Error('Redis did not answer a length');
            return { count, estimated: false };
        });
    }

    private async readPage(
        session: RedisSession,
        key: string,
        type: string,
        size: number,
        cursor: string | undefined,
    ): Promise<{ columns: string[]; rows: unknown[][]; nextCursor?: string; truncated?: boolean }> {
        const scanCursor = (): string => {
            if (cursor !== undefined && !/^\d{1,20}$/.test(cursor)) throw new Error('The cursor is not valid: it is the cursor of a previous answer');
            return cursor ?? '0';
        };
        const after = (next: unknown): string | undefined => (asText(next) !== '0' ? asText(next) : undefined);
        switch (type) {
            case 'none':
                throw new Error('The key does not exist');
            case 'string': {
                const [value, length] = await session.pipeline([
                    ['GETRANGE', key, '0', String(STRING_BROWSE_BYTES - 1)],
                    ['STRLEN', key],
                ]);
                if (value[0]) throw value[0];
                const total = length[0] ? undefined : asNumber(length[1]);
                return { columns: ['value'], rows: [[value[1]]], truncated: total !== undefined && total > STRING_BROWSE_BYTES };
            }
            case 'hash': {
                const [next, flat] = (await session.call('HSCAN', key, scanCursor(), 'COUNT', String(size))) as [unknown, unknown[]];
                const rows: unknown[][] = [];
                for (let i = 0; i + 1 < (flat?.length ?? 0); i += 2) rows.push([flat[i], flat[i + 1]]);
                return { columns: ['field', 'value'], rows, nextCursor: after(next) };
            }
            case 'set': {
                const [next, flat] = (await session.call('SSCAN', key, scanCursor(), 'COUNT', String(size))) as [unknown, unknown[]];
                return { columns: ['member'], rows: (flat ?? []).map((m) => [m]), nextCursor: after(next) };
            }
            case 'zset': {
                const [next, flat] = (await session.call('ZSCAN', key, scanCursor(), 'COUNT', String(size))) as [unknown, unknown[]];
                const rows: unknown[][] = [];
                for (let i = 0; i + 1 < (flat?.length ?? 0); i += 2) rows.push([flat[i], scoreOf(flat[i + 1])]);
                return { columns: ['member', 'score'], rows, nextCursor: after(next) };
            }
            case 'list': {
                const offset = scanCursor() === '0' ? 0 : Number(scanCursor());
                // one item more than the page says whether there is a next page
                const items = (await session.call('LRANGE', key, String(offset), String(offset + size))) as unknown[];
                const page = (items ?? []).slice(0, size);
                return {
                    columns: ['index', 'value'],
                    rows: page.map((v, i) => [offset + i, v]),
                    nextCursor: (items ?? []).length > size ? String(offset + size) : undefined,
                };
            }
            case 'stream': {
                if (cursor !== undefined && !/^\(?\d+(-\d+)?$/.test(cursor)) throw new Error('The cursor is not valid: it is the cursor of a previous answer');
                const entries = await this.readStream(session, key, cursor, size + 1);
                const page = entries.slice(0, size);
                const last = page[page.length - 1] as [unknown, unknown] | undefined;
                return {
                    columns: ['id', 'field', 'value'],
                    rows: streamRows(page),
                    nextCursor: entries.length > size && last ? `(${asText(last[0])}` : undefined,
                };
            }
            default:
                return { columns: ['value'], rows: [[`(unsupported type ${type})`]] };
        }
    }

    /** `XRANGE key <start> + COUNT n`; `(id` is exclusive on Redis 6.2+, older servers get the incremented id. */
    private async readStream(session: RedisSession, key: string, cursor: string | undefined, count: number): Promise<unknown[]> {
        const start = cursor ?? '-';
        try {
            return ((await session.call('XRANGE', key, start, '+', 'COUNT', String(count))) as unknown[]) ?? [];
        } catch (error) {
            if (!start.startsWith('(') || !/invalid stream id/i.test(error instanceof Error ? error.message : '')) throw error;
            return ((await session.call('XRANGE', key, nextStreamId(start.slice(1)), '+', 'COUNT', String(count))) as unknown[]) ?? [];
        }
    }

    /**
     * Runs `work` on a fresh connection (always closed). Each round trip checks the signal first; when the signal
     * aborts, the connection is closed (the command in flight is abandoned, Redis cannot be told to stop it) and
     * the call rejects.
     */
    private async scoped<T>(context: { signal?: AbortSignal }, work: (session: RedisSession) => Promise<T>): Promise<T> {
        const signal = context.signal;
        if (signal?.aborted) throw abortError(signal);
        const { default: Redis } = await import('ioredis');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const redis = this.connect(Redis) as any;
        let onAbort: (() => void) | undefined;
        try {
            const session: RedisSession = {
                call: async (...args) => {
                    if (signal?.aborted) throw abortError(signal);
                    // `callBuffer`: a reply is bytes until it is known to be text (see decodeReply)
                    return decodeReply(await redis.callBuffer(...args));
                },
                pipeline: async (commands) => {
                    if (signal?.aborted) throw abortError(signal);
                    // `pipeline(commands)` looks each command up by its name as written ('TYPE' finds nothing): queue with `call`
                    const pipeline = redis.pipeline();
                    for (const command of commands) pipeline.callBuffer(...command);
                    return (((await pipeline.exec()) ?? []) as PipelineAnswer[]).map(([error, value]): PipelineAnswer => [error, decodeReply(value)]);
                },
            };
            const aborted = new Promise<never>((_, reject) => {
                if (!signal) return;
                onAbort = () => reject(abortError(signal));
                signal.addEventListener('abort', onAbort, { once: true });
            });
            aborted.catch(() => undefined);
            const work$ = work(session);
            // the work may fail after the abort won the race: that rejection is not an unhandled one
            work$.catch(() => undefined);
            return await (signal ? Promise.race([work$, aborted]) : work$);
        } finally {
            if (onAbort) signal?.removeEventListener('abort', onAbort);
            redis.disconnect();
        }
    }

    /**
     * The Redis types as tables, from a bounded `SCAN` sample (never `KEYS`).
     * @deprecated Use the objects listing (`listObjectsAsync`): it lists the keys themselves, by cursor.
     */
    /**
     * A connection for one call: it never retries, so a Redis that is down fails the call once instead of logging an error event
     * for every retry, and its error events are answered by the call itself (the failing command).
     */
    private connect(Redis: new (url: string, options?: object) => import('ioredis').Redis): import('ioredis').Redis {
        const redis = new Redis(this.connectionOptions.connectionString, { maxRetriesPerRequest: 1, retryStrategy: () => null });
        if (typeof redis.on === 'function') redis.on('error', () => undefined);
        return redis;
    }

    async getSchemaAsync(options: DataExplorerProviderOptions): Promise<DataExplorerSchemaResult> {
        const { default: Redis } = await import('ioredis');
        const redis = this.connect(Redis);

        try {
            const allKeys: string[] = [];
            let cursor = '0';
            let iterations = 0;
            const maxIterations = 10;

            do {
                const [nextCursor, keys] = await redis.scan(cursor, 'COUNT', 100);
                cursor = nextCursor;
                allKeys.push(...keys);
                iterations++;
            } while (cursor !== '0' && iterations < maxIterations);

            const typeMap: Map<string, string[]> = new Map();

            if (allKeys.length > 0) {
                const pipeline = redis.pipeline();
                for (const key of allKeys) {
                    pipeline.type(key);
                }
                const typeResults = await pipeline.exec();

                for (let i = 0; i < allKeys.length; i++) {
                    const typeResult = typeResults?.[i];
                    const keyType = (typeResult?.[1] as string) ?? 'string';
                    if (!typeMap.has(keyType)) {
                        typeMap.set(keyType, []);
                    }
                    typeMap.get(keyType)!.push(allKeys[i]);
                }
            }

            const columnSchemaByType: Record<string, { name: string }[]> = {
                string: [{ name: 'key' }, { name: 'value' }],
                hash: [{ name: 'key' }, { name: 'field' }, { name: 'value' }],
                list: [{ name: 'key' }, { name: 'index' }, { name: 'value' }],
                set: [{ name: 'key' }, { name: 'member' }],
                zset: [{ name: 'key' }, { name: 'member' }, { name: 'score' }],
            };

            const tables: DataExplorerSchemaTable[] = [];

            for (const [redisType, keys] of typeMap.entries()) {
                const schemaColumns = columnSchemaByType[redisType] ?? [{ name: 'key' }, { name: 'value' }];
                tables.push({
                    name: redisType,
                    type: redisType,
                    columns: schemaColumns.map((c) => ({
                        name: c.name,
                        type: 'string',
                        nullable: true,
                        primaryKey: c.name === 'key',
                    })),
                    rowCount: keys.length,
                } as DataExplorerSchemaTable);
            }

            return { source: options.name, tables };
        } finally {
            redis.disconnect();
        }
    }
}
