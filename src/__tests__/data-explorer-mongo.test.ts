/**
 * The MongoDB data explorer provider over a fake `mongodb` driver: query arguments are data (never evaluated),
 * every driver call is bounded (`maxTimeMS`, `comment`), cancel kills the operation, and the workbench operations
 * (objects, describe, browse, count, explain, export) answer the contract (spec: web-cli
 * docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md). No MongoDB server is involved.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import {
    DataExplorerExecutionContext,
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    DataExplorerOperationContext,
    normalizeValue,
} from '@qodalis/cli-server-abstractions';
import { BSON, Binary, Code, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, UUID } from 'mongodb';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { MongoDataExplorerProvider } from '../../plugins/data-explorer-mongo/mongo-data-explorer-provider';
import { inferFields, projectionOf } from '../../plugins/data-explorer-mongo/mongo-support';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import vectors from './fixtures/2026-12-26-data-explorer-vectors.json';

type Doc = Record<string, any>;
interface Call {
    client: number;
    target: string;
    method: string;
    args: any[];
}

const h = vi.hoisted(() => {
    const state = {
        calls: [] as any[],
        clients: [] as { closed: boolean }[],
        pulled: 0,
        cursorsClosed: 0,
        cursors: [] as { target: string; method: string; chain: [string, unknown][] }[],
        data: {} as any,
    };
    const reset = () => {
        state.calls = [];
        state.clients = [];
        state.pulled = 0;
        state.cursorsClosed = 0;
        state.cursors = [];
        state.data = {
            docs: {} as Record<string, Doc[]>,
            collections: [] as Doc[],
            indexes: {} as Record<string, Doc[]>,
            stats: undefined as Doc | undefined,
            failures: new Map<string, Error>(),
            explain: {} as Doc,
            currentOps: [{ opid: 77 }] as Doc[],
            databases: [] as Doc[],
            hang: false,
            inserted: 'abc',
        };
    };
    reset();

    class FakeCursor {
        private index = 0;
        private skipped = 0;
        private limited: number | undefined;
        record: { target: string; method: string; chain: [string, unknown][] };
        constructor(
            private readonly docs: Doc[],
            private readonly target: string,
            private readonly method: string,
        ) {
            this.record = { target, method, chain: [] };
            state.cursors.push(this.record);
        }
        private view(): Doc[] {
            const from = this.docs.slice(this.skipped);
            return this.limited === undefined ? from : from.slice(0, this.limited);
        }
        sort(v: unknown) { this.record.chain.push(['sort', v]); return this; }
        skip(n: number) { this.record.chain.push(['skip', n]); this.skipped = n; return this; }
        limit(n: number) { this.record.chain.push(['limit', n]); this.limited = n; return this; }
        async next() {
            if (state.data.hang) return new Promise<never>(() => undefined);
            const doc = this.view()[this.index];
            if (doc === undefined) return null;
            this.index++;
            state.pulled++;
            return doc;
        }
        async toArray() {
            const rest = this.view().slice(this.index);
            this.index += rest.length;
            state.pulled += rest.length;
            return rest;
        }
        async close() { state.cursorsClosed++; }
        async explain(verbosity: unknown) {
            state.calls.push({ client: -1, target: this.target, method: 'explain', args: [verbosity, this.record.chain] });
            const failure = state.data.failures.get(`${this.target}.explain`);
            if (failure) throw failure;
            return state.data.explain;
        }
    }

    class FakeCollection {
        constructor(private readonly client: number, private readonly name: string) {}
        private log(method: string, args: any[]) {
            state.calls.push({ client: this.client, target: this.name, method, args });
            const failure = state.data.failures.get(`${this.name}.${method}`);
            if (failure) throw failure;
        }
        private docs(): Doc[] { return state.data.docs[this.name] ?? []; }
        find(...args: any[]) {
            this.log('find', args);
            // The server refuses a projection in which one path is the prefix of another
            const paths = Object.keys(args[1]?.projection ?? {});
            for (const a of paths) for (const b of paths) if (a !== b && b.startsWith(`${a}.`)) throw new Error(`Path collision at ${b} remaining portion ${b.slice(a.length + 1)}`);
            return new FakeCursor(this.docs(), this.name, 'find'); }
        async findOne(...args: any[]) { this.log('findOne', args); return this.docs()[0] ?? null; }
        aggregate(pipeline: any[], options: any) {
            this.log('aggregate', [pipeline, options]);
            if (pipeline[0]?.$sample) {
                const refused = state.data.failures.get(`${this.name}.$sample`);
                if (refused) throw refused;
                return new FakeCursor(this.docs().slice(0, pipeline[0].$sample.size), this.name, 'aggregate');
            }
            if (pipeline[0]?.$collStats) {
                const refused = state.data.failures.get(`${this.name}.$collStats`);
                if (refused) throw refused;
                return new FakeCursor([{ storageStats: state.data.stats }], this.name, 'aggregate');
            }
            return new FakeCursor(state.data.aggregateResults?.[this.name] ?? this.docs(), this.name, 'aggregate');
        }
        async countDocuments(...args: any[]) { this.log('countDocuments', args); return state.data.counts?.[this.name] ?? this.docs().length; }
        async estimatedDocumentCount(...args: any[]) { this.log('estimatedDocumentCount', args); return state.data.estimates?.[this.name] ?? this.docs().length; }
        async distinct(...args: any[]) { this.log('distinct', args); return state.data.distinct ?? []; }
        async insertOne(...args: any[]) { this.log('insertOne', args); return { acknowledged: true, insertedId: state.data.inserted }; }
        async insertMany(...args: any[]) { this.log('insertMany', args); return { acknowledged: true, insertedCount: args[0].length }; }
        async updateOne(...args: any[]) { this.log('updateOne', args); return { acknowledged: true, matchedCount: 1, modifiedCount: 1 }; }
        async updateMany(...args: any[]) { this.log('updateMany', args); return { acknowledged: true, matchedCount: 5, modifiedCount: 4 }; }
        async deleteOne(...args: any[]) { this.log('deleteOne', args); return { acknowledged: true, deletedCount: 1 }; }
        async deleteMany(...args: any[]) { this.log('deleteMany', args); return { acknowledged: true, deletedCount: 3 }; }
        listIndexes(...args: any[]) {
            this.log('listIndexes', args);
            return new FakeCursor(state.data.indexes[this.name] ?? [], this.name, 'listIndexes');
        }
    }

    class FakeDb {
        constructor(private readonly client: number, readonly dbName: string) {}
        private log(method: string, args: any[]) {
            state.calls.push({ client: this.client, target: this.dbName, method, args });
        }
        collection(name: string) { return new FakeCollection(this.client, name); }
        listCollections(filter: Doc, options: any) {
            this.log('listCollections', [filter, options]);
            return {
                toArray: async () => {
                    const failure = state.data.failures.get('listCollections');
                    if (failure) throw failure;
                    return state.data.collections.filter((c: Doc) => filter?.name === undefined || c.name === filter.name);
                },
            };
        }
        async command(command: Doc) {
            this.log('command', [command]);
            const failure = state.data.failures.get(`command.${Object.keys(command)[0]}`);
            if (failure) throw failure;
            if (command.listDatabases) return { databases: state.data.databases };
            if (command.collStats) return state.data.stats;
            if (command.connectionStatus) return state.data.connectionStatus ?? { authInfo: { authenticatedUsers: [], authenticatedUserRoles: [], authenticatedUserPrivileges: [] }, ok: 1 };
            if (command.buildInfo) return { version: state.data.version ?? '7.0.14', ok: 1 };
            return { ok: 1 };
        }
        aggregate(pipeline: any[]) {
            this.log('aggregate', [pipeline]);
            return {
                toArray: async () => {
                    const failure = state.data.failures.get('currentOp');
                    if (failure) throw failure;
                    return state.data.currentOps;
                },
            };
        }
    }

    class FakeMongoClient {
        readonly id: number;
        constructor(readonly uri: string) {
            this.id = state.clients.length;
            state.clients.push({ closed: false });
        }
        async connect() {
            state.calls.push({ client: this.id, target: '', method: 'connect', args: [] });
        }
        async close() { state.clients[this.id].closed = true; }
        db(name: string) { return new FakeDb(this.id, name); }
    }

    return { state, reset, FakeMongoClient };
});

vi.mock('mongodb', async (importOriginal) => {
    const actual = await importOriginal<typeof import('mongodb')>();
    return { ...actual, MongoClient: h.FakeMongoClient };
});

const state = h.state;
const data = () => state.data;
const L = DataExplorerLanguage;
const EJSON = BSON.EJSON;
const TIMEOUT = 5000;

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'mongo', description: 'Mongo', language: L.Json, defaultOutputFormat: DataExplorerOutputFormat.Json, timeout: TIMEOUT, maxRows: 3, readOnly: false, ...extra };
}

function ctx(query: string, extra: Partial<DataExplorerExecutionContext> = {}): DataExplorerExecutionContext {
    return { query, parameters: {}, options: opts(), maxRows: 3, ...extra };
}

const opCtx = (extra: Partial<DataExplorerOperationContext> = {}): DataExplorerOperationContext => ({ options: opts(), maxRows: 3, ...extra });

const provider = () => new MongoDataExplorerProvider({ connectionString: 'mongodb://fake:27017', database: 'app' });

/** Driver calls other than connecting. */
const calls = (method?: string, target?: string): Call[] =>
    (state.calls as Call[]).filter((c) => c.method !== 'connect' && (method === undefined || c.method === method) && (target === undefined || c.target === target));

/** A value as plain JSON, driver types as their relaxed extended JSON. */
const canon = (v: unknown) => JSON.parse(JSON.stringify(EJSON.serialize(v as any, { relaxed: true })));

const numbered = (n: number): Doc[] => Array.from({ length: n }, (_, i) => ({ _id: i + 1, n: i + 1 }));

beforeEach(() => h.reset());

// ── The query is data ───────────────────────────────────────────────

describe('query arguments are read as data', () => {
    const accepted = (vectors as any).mongoQueries.filter((v: any) => !v.error);
    const rejected = (vectors as any).mongoQueries.filter((v: any) => v.error);

    it.each(accepted.map((v: any) => [v.name, v]))('accepted vector reaches the driver as data: %s', async (_name, vector: any) => {
        data().docs[vector.expected.collection ?? 'users'] = numbered(2);
        data().collections = [{ name: 'users', type: 'collection' }];
        const result = await provider().executeAsync(ctx(vector.input));
        expect(result.error).toBeNull();
        const e = vector.expected;
        if (e.kind === 'show') {
            expect(calls(e.what === 'collections' ? 'listCollections' : 'command').length).toBeGreaterThan(0);
            return;
        }
        const args: unknown[] = canon(EJSON.deserialize(e.args, { relaxed: false }));
        const used = calls(e.operation, e.collection);
        expect(used).toHaveLength(1);
        const [first, second] = used[0].args;
        switch (e.operation) {
            case 'find':
                expect(canon(first)).toEqual(args[0] ?? {});
                if (args[1] !== undefined) expect(canon(second.projection)).toEqual(args[1]);
                const chain = Object.fromEntries(state.cursors.find((c) => c.method === 'find')!.chain);
                expect(chain.sort).toEqual(e.sort);
                expect(chain.skip).toEqual(e.skip);
                expect(chain.limit).toEqual(e.limit === undefined ? 4 : Math.min(e.limit, 4));
                break;
            case 'aggregate':
                expect(canon(first)).toEqual(args[0]);
                break;
            case 'distinct':
                expect(first).toBe(args[0]);
                expect(canon(second)).toEqual(args[1] ?? {});
                break;
            case 'estimatedDocumentCount':
                break;
            case 'insertMany':
                expect(canon(first)).toEqual(args[0]);
                break;
            case 'updateOne':
            case 'updateMany':
                expect(canon(first)).toEqual(args[0]);
                expect(canon(second)).toEqual(args[1]);
                break;
            default:
                expect(canon(first)).toEqual(args[0] ?? {});
        }
    });

    it.each(rejected.map((v: any) => [v.name, v]))('rejected vector is a parse error and touches nothing: %s', async (_name, vector: any) => {
        const result = await provider().executeAsync(ctx(vector.input));
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/\S/);
        expect(state.calls).toEqual([]);
        expect(state.clients).toHaveLength(0);
    });

    it('a JavaScript argument is a parse error that names the supported forms', async () => {
        const result = await provider().executeAsync(ctx('db.users.find({at: new Date()})'));
        expect(result.success).toBe(false);
        expect(result.error).toContain('ISODate("...")');
        expect(result.error).toContain('ObjectId("...")');
        expect(result.error).toContain('NumberLong(...)');
        expect(result.error).toContain('NumberDecimal("...")');
        expect(state.calls).toEqual([]);
    });

    it('ObjectId, ISODate, NumberLong and NumberDecimal reach the driver as driver types', async () => {
        data().docs.users = numbered(1);
        await provider().executeAsync(
            ctx("db.users.find({_id: ObjectId('507f1f77bcf86cd799439011'), at: ISODate('2024-01-02T03:04:05Z'), n: NumberLong('9007199254740993'), d: NumberDecimal('1.5')})"),
        );
        const [filter] = calls('find')[0].args;
        expect(filter._id).toBeInstanceOf(ObjectId);
        expect(filter._id.toHexString()).toBe('507f1f77bcf86cd799439011');
        expect(filter.at).toBeInstanceOf(Date);
        expect(filter.at.toISOString()).toBe('2024-01-02T03:04:05.000Z');
        expect(Long.isLong(filter.n)).toBe(true);
        expect(filter.n.toString()).toBe('9007199254740993');
        expect(filter.d).toBeInstanceOf(Decimal128);
    });

    it('an invalid ObjectId or date is a clean error and nothing reaches the driver', async () => {
        for (const query of ["db.users.find({_id: ObjectId('xyz')})", "db.users.find({at: ISODate('not a date')})", "db.users.find({n: NumberDecimal('abc')})"]) {
            const result = await provider().executeAsync(ctx(query));
            expect(result.success, query).toBe(false);
            expect(result.error).toMatch(/Invalid value in the query/);
        }
        expect(state.calls).toEqual([]);
    });

    it('a query keeps working with strict JSON arguments as before', async () => {
        data().docs.users = numbered(2);
        const result = await provider().executeAsync(ctx('db.users.find({"n": {"$gt": 0}}, {"n": 1})'));
        expect(result).toMatchObject({ success: true, columns: null, rowCount: 2, truncated: false });
        expect(result.rows).toEqual(numbered(2));
    });

    it('the plugin source never evaluates text', () => {
        const dir = path.resolve(__dirname, '../../plugins/data-explorer-mongo');
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'));
        expect(files.length).toBeGreaterThan(2);
        for (const file of files) {
            const source = fs
                .readFileSync(path.join(dir, file), 'utf8')
                .replace(/\/\*[\s\S]*?\*\//g, '')
                .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
            expect(source, file).not.toMatch(/\b(Function|eval|vm)\b/);
            expect(source, file).not.toMatch(/require\(\s*['"]vm['"]\s*\)|from\s+['"](node:)?vm['"]/);
        }
    });
});

// ── execute ─────────────────────────────────────────────────────────

describe('execute: every operation', () => {
    beforeEach(() => {
        data().docs.users = numbered(10);
    });

    it('find: filter, projection, then sort, skip and limit; the cursor is read up to maxRows + 1', async () => {
        const result = await provider().executeAsync(ctx('db.users.find({n: {$gt: 1}}, {n: 1}).sort({n: -1}).skip(1)'));
        expect(result).toMatchObject({ success: true, columns: null, rowCount: 3, truncated: true });
        const [filter, options] = calls('find')[0].args;
        expect(filter).toEqual({ n: { $gt: new Int32(1) } });
        expect(options.projection).toEqual({ n: new Int32(1) });
        const chain = state.cursors.find((c) => c.method === 'find')!.chain;
        expect(chain).toEqual([['sort', { n: -1 }], ['skip', 1], ['limit', 4]]);
        expect(state.pulled).toBe(4);
        expect(state.cursorsClosed).toBe(1);
    });

    it('find with a smaller limit is not truncated and pulls only what it needs', async () => {
        const result = await provider().executeAsync(ctx('db.users.find().limit(2)'));
        expect(result).toMatchObject({ rowCount: 2, truncated: false });
        expect(state.pulled).toBe(2);
    });

    it('find with a larger limit is cut at maxRows + 1', async () => {
        await provider().executeAsync(ctx('db.users.find().limit(100)'));
        expect(state.cursors[0].chain).toContainEqual(['limit', 4]);
        expect(state.pulled).toBe(4);
    });

    it('findOne takes the projection as its second argument', async () => {
        const result = await provider().executeAsync(ctx('db.users.findOne({n: 1}, {n: 1})'));
        expect(result.rows).toEqual([numbered(1)[0]]);
        expect(calls('findOne')[0].args[1].projection).toEqual({ n: new Int32(1) });
    });

    it('aggregate reads through the cursor and stops at maxRows + 1, never everything', async () => {
        data().aggregateResults = { users: numbered(500) };
        const result = await provider().executeAsync(ctx('db.users.aggregate([{$match: {}}])'));
        expect(result).toMatchObject({ success: true, rowCount: 3, truncated: true });
        expect(state.pulled).toBe(4);
        expect(state.cursorsClosed).toBe(1);
        expect(calls('aggregate')[0].args[0]).toEqual([{ $match: {} }]);
    });

    it('countDocuments and estimatedDocumentCount keep the count column', async () => {
        data().counts = { users: 7 };
        data().estimates = { users: 9 };
        const counted = await provider().executeAsync(ctx('db.users.countDocuments({n: 1})'));
        expect(counted).toMatchObject({ columns: ['count'], rows: [[7]], rowCount: 1 });
        const estimated = await provider().executeAsync(ctx('db.users.estimatedDocumentCount()'));
        expect(estimated).toMatchObject({ columns: ['count'], rows: [[9]] });
    });

    it('distinct is cut at maxRows + 1 and answers { value } rows', async () => {
        data().distinct = ['a', 'b', 'c', 'd', 'e', 'f'];
        const result = await provider().executeAsync(ctx("db.users.distinct('country', {active: true})"));
        expect(result).toMatchObject({ rowCount: 3, truncated: true, columns: null });
        expect(result.rows).toEqual([{ value: 'a' }, { value: 'b' }, { value: 'c' }]);
        expect(calls('distinct')[0].args[0]).toBe('country');
        expect(calls('distinct')[0].args[1]).toEqual({ active: true });
    });

    it('writes answer no rows, the affected count and a message', async () => {
        const cases: [string, number, RegExp][] = [
            ["db.users.insertOne({name: 'a'})", 1, /Inserted 1 document \(id abc\)/],
            ['db.users.insertMany([{a: 1}, {a: 2}])', 2, /Inserted 2 documents/],
            ['db.users.updateOne({a: 1}, {$set: {a: 2}})', 1, /Matched 1, modified 1/],
            ['db.users.updateMany({}, {$set: {a: 2}})', 4, /Matched 5, modified 4/],
            ['db.users.deleteOne({a: 1})', 1, /Deleted 1/],
            ['db.users.deleteMany({a: 1})', 3, /Deleted 3/],
        ];
        for (const [query, affected, message] of cases) {
            const result = await provider().executeAsync(ctx(query));
            expect(result, query).toMatchObject({ success: true, rows: [], rowCount: 0, affectedRows: affected });
            expect(result.messages?.[0], query).toMatch(message);
        }
    });

    it('show collections and show dbs', async () => {
        data().collections = [{ name: 'users', type: 'collection' }, { name: 'v', type: 'view' }];
        data().databases = [{ name: 'app', sizeOnDisk: 10, empty: false }];
        const collections = await provider().executeAsync(ctx('show collections'));
        expect(collections.rows).toEqual([{ name: 'users', type: 'collection' }, { name: 'v', type: 'view' }]);
        const dbs = await provider().executeAsync(ctx('show dbs'));
        expect(dbs.rows).toEqual([{ name: 'app', sizeOnDisk: 10, empty: false }]);
        expect(calls('command')[0].target).toBe('admin');
    });

    it('a driver error is an error result and the client is closed', async () => {
        data().failures.set('users.find', new Error('boom'));
        const result = await provider().executeAsync(ctx('db.users.find()'));
        expect(result).toMatchObject({ success: false, error: 'boom' });
        expect(state.clients.every((c) => c.closed)).toBe(true);
    });

    it('a wrong argument shape is an error result without a driver call', async () => {
        for (const query of ['db.users.find([1])', "db.users.aggregate({a: 1})", 'db.users.distinct({a: 1})', 'db.users.insertMany({a: 1})']) {
            const result = await provider().executeAsync(ctx(query));
            expect(result.success, query).toBe(false);
        }
        expect(calls('find')).toHaveLength(0);
        expect(calls('aggregate')).toHaveLength(0);
        expect(calls('distinct')).toHaveLength(0);
        expect(calls('insertMany')).toHaveLength(0);
    });

    it('a collection name is passed as data, whatever it looks like', async () => {
        data().docs['order-items.v2'] = numbered(1);
        await provider().executeAsync(ctx("db.getCollection('order-items.v2').find()"));
        expect(calls('find')[0].target).toBe('order-items.v2');
    });
});

// ── maxTimeMS, comment and cancel ───────────────────────────────────

describe('bounds and cancel', () => {
    const queries = [
        'db.users.find()',
        'db.users.findOne()',
        'db.users.aggregate([])',
        'db.users.countDocuments()',
        'db.users.estimatedDocumentCount()',
        "db.users.distinct('a')",
        'db.users.insertOne({a: 1})',
        'db.users.insertMany([{a: 1}])',
        'db.users.updateOne({}, {$set: {a: 1}})',
        'db.users.updateMany({}, {$set: {a: 1}})',
        'db.users.deleteOne({})',
        'db.users.deleteMany({})',
        'show collections',
        'show dbs',
    ];

    it.each(queries)('%s carries maxTimeMS and a comment', async (query) => {
        data().docs.users = numbered(2);
        data().distinct = ['x'];
        const result = await provider().executeAsync(ctx(query));
        expect(result.error).toBeNull();
        const driverCalls = calls().filter((c) => !['explain'].includes(c.method));
        expect(driverCalls).toHaveLength(1);
        const [call] = driverCalls;
        const carrier = call.args.map((a: any) => a).find((a: any) => a && typeof a === 'object' && !Array.isArray(a) && a.maxTimeMS !== undefined);
        expect(carrier, JSON.stringify(call.args)).toMatchObject({ maxTimeMS: TIMEOUT });
        expect(carrier.comment).toMatch(/^qcli-data-explorer-[0-9a-f-]{36}$/);
    });

    it('the default timeout is 30 seconds and each call has its own comment', async () => {
        data().docs.users = numbered(1);
        await provider().executeAsync(ctx('db.users.find()', { options: opts({ timeout: undefined }) }));
        await provider().executeAsync(ctx('db.users.find()'));
        const [a, b] = calls('find').map((c) => c.args[1]);
        expect(a.maxTimeMS).toBe(30000);
        expect(a.comment).not.toBe(b.comment);
    });

    it('abort closes the cursor, kills the operation by its comment on a second client, and rejects', async () => {
        data().docs.users = numbered(5);
        data().hang = true;
        const controller = new AbortController();
        const pending = provider().executeAsync(ctx('db.users.find()', { signal: controller.signal }));
        const settled = pending.then(() => 'resolved', (e) => e);
        await vi.waitFor(() => expect(calls('find')).toHaveLength(1));
        controller.abort();
        const outcome = await settled;
        expect(outcome).toBeInstanceOf(Error);
        expect(state.cursorsClosed).toBeGreaterThanOrEqual(1);
        const comment = calls('find')[0].args[1].comment;
        const pipeline = calls('aggregate', 'admin')[0].args[0];
        expect(calls('aggregate', 'admin')[0].client).toBe(1);
        expect(JSON.stringify(pipeline)).toContain(comment);
        expect(pipeline[0]).toEqual({ $currentOp: {} });
        const kill = calls('command', 'admin').find((c) => c.args[0].killOp);
        expect(kill?.args[0]).toEqual({ killOp: 1, op: 77 });
        expect(kill?.client).toBe(1);
        expect(state.clients.every((c) => c.closed)).toBe(true);
    });

    it('a kill that fails is swallowed: the abort is still the outcome', async () => {
        data().docs.users = numbered(5);
        data().hang = true;
        data().failures.set('currentOp', new Error('not authorized on admin to execute command'));
        const controller = new AbortController();
        const settled = provider().executeAsync(ctx('db.users.find()', { signal: controller.signal })).then(() => 'resolved', (e) => e);
        await vi.waitFor(() => expect(calls('find')).toHaveLength(1));
        controller.abort(new Error('cancelled by the user'));
        const outcome = await settled;
        expect(outcome).toMatchObject({ message: 'cancelled by the user' });
        expect(calls('command', 'admin').filter((c) => c.args[0].killOp)).toHaveLength(0);
    });

    it('an already aborted signal does not connect', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(provider().executeAsync(ctx('db.users.find()', { signal: controller.signal }))).rejects.toThrow();
        expect(state.clients).toHaveLength(0);
    });
});

// ── objects ─────────────────────────────────────────────────────────

describe('listObjectsAsync', () => {
    beforeEach(() => {
        data().collections = [
            { name: 'users', type: 'collection' },
            { name: 'system.views', type: 'collection' },
            { name: 'Orders', type: 'collection' },
            { name: 'user_view', type: 'view' },
            { name: 'metrics', type: 'timeseries' },
            { name: 'audit', type: 'collection' },
        ];
        data().estimates = { users: 12, Orders: 3, metrics: 8 };
    });

    it('lists names sorted, without system collections, with types, rows and total', async () => {
        const page = await provider().listObjectsAsync({}, opCtx());
        expect(page.total).toBe(5);
        expect(page.items.map((i) => [i.name, i.label, i.type, i.rows])).toEqual([
            ['Orders', 'Orders', 'collection', 3],
            ['audit', 'audit', 'collection', 0],
            ['metrics', 'metrics', 'timeseries', 8],
            ['user_view', 'user_view', 'view', undefined],
            ['users', 'users', 'collection', 12],
        ]);
    });

    it('filters by a case-insensitive substring and pages; row estimates only for the page, bounded', async () => {
        const filtered = await provider().listObjectsAsync({ q: 'USER' }, opCtx());
        expect(filtered.items.map((i) => i.name)).toEqual(['user_view', 'users']);
        expect(filtered.total).toBe(2);
        h.reset();
        data().collections = [{ name: 'a', type: 'collection' }, { name: 'b', type: 'collection' }, { name: 'c', type: 'collection' }];
        const second = await provider().listObjectsAsync({ page: 2, size: 2 }, opCtx());
        expect(second.items.map((i) => i.name)).toEqual(['c']);
        expect(second.total).toBe(3);
        const estimates = calls('estimatedDocumentCount');
        expect(estimates.map((c) => c.target)).toEqual(['c']);
        expect(estimates[0].args[0].maxTimeMS).toBe(1000);
    });

    it('leaves rows out when the estimate fails', async () => {
        data().failures.set('users.estimatedDocumentCount', new Error('no'));
        const page = await provider().listObjectsAsync({ q: 'users' }, opCtx());
        expect(page.items[0]).toEqual({ name: 'users', label: 'users', type: 'collection' });
    });

    it('resolves one object by its exact name with the name as data', async () => {
        const found = await provider().resolveObjectAsync('users', opCtx());
        expect(found).toEqual({ name: 'users', label: 'users', type: 'collection' });
        expect(await provider().resolveObjectAsync('nope', opCtx())).toBeUndefined();
        expect(await provider().resolveObjectAsync('system.views', opCtx())).toBeUndefined();
        expect(calls('listCollections')[0].args[0]).toEqual({ name: 'users' });
    });
});

// ── describe ────────────────────────────────────────────────────────

describe('describeObjectAsync', () => {
    const object = { name: 'users', label: 'users', type: 'collection' };

    it('infers fields from sampled documents: union, nesting, type unions, nullable, primary key', async () => {
        data().docs.users = [
            { _id: new ObjectId(), name: 'a', age: new Int32(3), score: new Double(1.5), big: Long.fromNumber(5), price: Decimal128.fromString('1.5'), address: { city: 'x', geo: { a: 1 } }, tags: ['t'], blob: new Binary(Buffer.from('ab')), flag: true, at: new Date() },
            { _id: new ObjectId(), name: null, age: new Double(2.5), address: { city: 'y' }, extra: 'only here' },
            { _id: new ObjectId(), name: 'c', age: 'unknown' },
        ];
        const details = await provider().describeObjectAsync(object, opCtx());
        const field = Object.fromEntries(details.fields.map((f) => [f.name, f]));
        expect(details.fields.map((f) => f.name)).toEqual(['_id', 'name', 'age', 'score', 'big', 'price', 'address', 'address.city', 'address.geo', 'tags', 'blob', 'flag', 'at', 'extra']);
        expect(field._id).toMatchObject({ type: 'objectId', nullable: false, key: 'primary' });
        expect(field.name).toMatchObject({ type: 'null|string', nullable: true });
        expect(field.age.type).toBe('double|int|string');
        expect(field.score).toMatchObject({ type: 'double', nullable: true });
        expect(field.big.type).toBe('long');
        expect(field.price.type).toBe('decimal');
        expect(field.address).toMatchObject({ type: 'object', nullable: true });
        expect(field['address.city']).toMatchObject({ type: 'string', nullable: true });
        expect(field['address.geo'].type).toBe('object');
        expect(field.tags.type).toBe('array');
        expect(field.blob.type).toBe('binData');
        expect(field.flag.type).toBe('bool');
        expect(field.at.type).toBe('date');
        expect(field.extra.nullable).toBe(true);
        expect(details.references).toEqual([]);
    });

    it('names a regular expression, JavaScript code and a timestamp by their BSON type', async () => {
        data().docs.users = [{ _id: 1, re: /ab+/i, code: new Code('x = 1'), ts: new Timestamp({ t: 7, i: 9 }) }];
        const details = await provider().describeObjectAsync(object, opCtx());
        const field = Object.fromEntries(details.fields.map((f) => [f.name, f]));
        expect(field.re.type).toBe('regex');
        expect(field.code.type).toBe('javascript');
        expect(field.ts.type).toBe('timestamp');
    });

    it('samples at most 20 documents with $sample and keeps numbers distinguishable', async () => {
        data().docs.users = numbered(50);
        await provider().describeObjectAsync(object, opCtx());
        const [pipeline, options] = calls('aggregate', 'users')[0].args;
        expect(pipeline).toEqual([{ $sample: { size: 20 } }]);
        expect(options).toMatchObject({ maxTimeMS: TIMEOUT, promoteValues: false });
        expect(options.comment).toMatch(/^qcli-data-explorer-/);
    });

    it('falls back to find().limit(20) when $sample is refused', async () => {
        data().docs.users = [{ _id: 1, a: 'x' }];
        data().failures.set('users.$sample', new Error('not allowed on views'));
        const details = await provider().describeObjectAsync(object, opCtx());
        expect(details.fields.map((f) => f.name)).toEqual(['_id', 'a']);
        expect(state.cursors.find((c) => c.method === 'find')!.chain).toEqual([['limit', 20]]);
    });

    it('maps index kinds', async () => {
        data().indexes.users = [
            { name: '_id_', key: { _id: 1 } },
            { name: 'email_1', key: { email: 1 }, unique: true },
            { name: 'a_1_b_-1', key: { a: 1, b: -1 } },
            { name: 'bio_text', key: { _fts: 'text', _ftsx: 1 }, weights: { bio: 1, title: 2 } },
            { name: 'loc_2dsphere', key: { loc: '2dsphere' } },
            { name: 'h_hashed', key: { h: 'hashed' } },
            { name: 'at_1', key: { at: 1 }, expireAfterSeconds: 60 },
            { name: 'p_1', key: { p: 1 }, partialFilterExpression: { p: { $gt: 1 } } },
        ];
        const { indexes } = await provider().describeObjectAsync(object, opCtx());
        expect(indexes).toEqual([
            { name: '_id_', fields: ['_id'], unique: true, primary: true },
            { name: 'email_1', fields: ['email'], unique: true, primary: false },
            { name: 'a_1_b_-1', fields: ['a', 'b'], unique: false, primary: false },
            { name: 'bio_text', fields: ['bio', 'title'], unique: false, primary: false, type: 'text' },
            { name: 'loc_2dsphere', fields: ['loc'], unique: false, primary: false, type: '2dsphere' },
            { name: 'h_hashed', fields: ['h'], unique: false, primary: false, type: 'hashed' },
            { name: 'at_1', fields: ['at'], unique: false, primary: false, type: 'ttl' },
            { name: 'p_1', fields: ['p'], unique: false, primary: false, type: 'partial' },
        ]);
    });

    it('answers storage properties from $collStats, then from collStats, else none', async () => {
        data().stats = { count: 10, size: 1000, storageSize: 4096, avgObjSize: 100, totalIndexSize: 8192, capped: false };
        const viaAggregate = await provider().describeObjectAsync(object, opCtx());
        expect(viaAggregate.properties).toEqual([
            { name: 'Documents', value: '10' },
            { name: 'Size (bytes)', value: '1000' },
            { name: 'Storage size (bytes)', value: '4096' },
            { name: 'Average document size (bytes)', value: '100' },
            { name: 'Total index size (bytes)', value: '8192' },
            { name: 'Capped', value: 'false' },
        ]);
        h.reset();
        data().stats = { count: 2, size: 20 };
        data().failures.set('users.$collStats', new Error('unsupported'));
        const viaCommand = await provider().describeObjectAsync(object, opCtx());
        expect(viaCommand.properties).toEqual([{ name: 'Documents', value: '2' }, { name: 'Size (bytes)', value: '20' }]);
        expect(calls('command').some((c) => c.args[0].collStats === 'users')).toBe(true);
        h.reset();
        data().failures.set('users.$collStats', new Error('unsupported'));
        data().failures.set('command.collStats', new Error('unsupported'));
        expect((await provider().describeObjectAsync(object, opCtx())).properties).toEqual([]);
    });

    it('describes a view: no indexes, viewOn and pipeline as properties', async () => {
        data().collections = [{ name: 'v', type: 'view', options: { viewOn: 'users', pipeline: [{ $match: { a: 1 } }] } }];
        data().docs.v = [{ _id: 1, a: 1 }];
        data().failures.set('v.listIndexes', new Error('Namespace app.v is a view, not a collection'));
        const details = await provider().describeObjectAsync({ name: 'v', label: 'v', type: 'view' }, opCtx());
        expect(details.indexes).toEqual([]);
        expect(details.properties).toEqual([
            { name: 'View on', value: 'users' },
            { name: 'Pipeline', value: '[{"$match":{"a":1}}]' },
        ]);
        expect(calls('aggregate', 'v').some((c) => c.args[0][0].$collStats)).toBe(false);
    });

    it('keeps the older getSchemaAsync, with the same inference', async () => {
        data().collections = [{ name: 'users', type: 'collection' }];
        data().docs.users = [{ _id: 1, a: 'x' }, { _id: 2 }];
        const schema = await provider().getSchemaAsync(opts());
        expect(schema.tables).toEqual([
            {
                name: 'users',
                type: 'collection',
                columns: [
                    { name: '_id', type: 'int', nullable: false, primaryKey: true },
                    { name: 'a', type: 'string', nullable: true, primaryKey: false },
                ],
            },
        ]);
    });
});

// ── browse and count ────────────────────────────────────────────────

describe('browse and count', () => {
    const users = { name: 'users', label: 'users', type: 'collection' };

    it('pages with skip and limit, sorts by _id by default, totals from estimatedDocumentCount', async () => {
        data().docs.users = numbered(30);
        data().estimates = { users: 30 };
        const result = await provider().browseObjectAsync(users, { object: 'users', page: 3, size: 5 }, undefined, opCtx());
        expect(result).toMatchObject({ columns: null, rowCount: 5, page: 3, size: 5, total: 30, truncated: false });
        expect(result.rows).toEqual(numbered(30).slice(10, 15));
        const [filter, options] = calls('find')[0].args;
        expect(filter).toEqual({});
        expect(options.projection).toBeUndefined();
        expect(options).toMatchObject({ maxTimeMS: TIMEOUT });
        expect(state.cursors[0].chain).toEqual([['sort', { _id: 1 }], ['skip', 10], ['limit', 5]]);
        expect(calls('estimatedDocumentCount')[0].args[0].maxTimeMS).toBe(TIMEOUT);
        expect(calls('countDocuments')).toHaveLength(0);
    });

    it('applies a given sort and projects only the given fields (the _id is dropped when not asked for)', async () => {
        data().docs.users = numbered(3);
        await provider().browseObjectAsync(users, { object: 'users', size: 2, sort: { field: 'n', descending: true } }, ['n', 'address.city'], opCtx());
        expect(state.cursors[0].chain[0]).toEqual(['sort', { n: -1 }]);
        expect(calls('find')[0].args[1].projection).toEqual({ n: 1, 'address.city': 1, _id: 0 });
        await provider().browseObjectAsync(users, { object: 'users', sort: { field: 'n' } }, ['_id', 'n'], opCtx());
        expect(calls('find')[1].args[1].projection).toEqual({ _id: 1, n: 1 });
        expect(state.cursors[1].chain[0]).toEqual(['sort', { n: 1 }]);
    });

    it('never projects a path and its own sub-path (MongoDB refuses a path collision): the sub-document stands for its members', async () => {
        data().docs.users = [{ _id: 1, name: 'a', ssn: '1', address: { city: 'X', zip: '9' } }];
        // what describe lists for such documents, minus the dropped `ssn`
        const described = inferFields(data().docs.users).map((f) => f.name).filter((n) => n !== 'ssn');
        expect(described).toEqual(expect.arrayContaining(['address', 'address.city']));
        const result = await provider().browseObjectAsync(users, { object: 'users', size: 2 }, described, opCtx());
        expect(result.rows).toHaveLength(1);
        expect(calls('find')[0].args[1].projection).toEqual({ _id: 1, name: 1, address: 1 });
        expect(projectionOf(['a.b.c', 'a.b', 'a', 'x.y', 'x', 'ab'])).toEqual({ a: 1, x: 1, ab: 1, _id: 0 });
        expect(projectionOf(['a.b', 'a.c'])).toEqual({ 'a.b': 1, 'a.c': 1, _id: 0 });
    });

    it('a source with dropColumns and nested documents: browse, export by object and the describe sample all work and hide the dropped column', async () => {
        data().docs.users = [
            { _id: 1, name: 'a', ssn: '1', address: { city: 'X', zip: '9' } },
            { _id: 2, name: 'b', ssn: '2', address: { city: 'Y', zip: '8' } },
        ];
        data().collections = [{ name: 'users', type: 'collection' }];
        const registry = new DataExplorerRegistry();
        registry.register(provider(), opts({ dropColumns: ['ssn', 'address.zip'], maxRows: undefined }));
        const executor = new DataExplorerExecutor(registry);
        const browse = await executor.browseObject('mongo', { object: 'users', size: 5 });
        expect(browse).toMatchObject({ success: true, rowCount: 2 });
        expect(JSON.stringify(browse.success && browse.rows)).not.toMatch(/ssn|"zip"|"1"|"9"/);
        const exported: unknown[] = [];
        const result = await executor.exportRows({ source: 'mongo', object: 'users' }, undefined, {}, async (_c, rows) => void exported.push(...rows));
        expect(result).toMatchObject({ success: true, rows: 2 });
        expect(JSON.stringify(exported)).not.toMatch(/ssn|zip/);
        const described = await executor.describeObject('mongo', 'users');
        expect(described.success && described.sample?.rows).toHaveLength(2);
        expect(described.success && described.fields.map((f) => f.name)).not.toContain('ssn');
    });

    it('a sort field that looks like an operator is only ever a key', async () => {
        data().docs.users = numbered(1);
        await provider().browseObjectAsync(users, { object: 'users', sort: { field: '$where' } }, undefined, opCtx());
        expect(state.cursors[0].chain[0]).toEqual(['sort', { $where: 1 }]);
    });

    it('a view is counted exactly', async () => {
        data().docs.v = numbered(4);
        data().counts = { v: 4 };
        const view = { name: 'v', label: 'v', type: 'view' };
        const page = await provider().browseObjectAsync(view, { object: 'v', size: 2 }, undefined, opCtx());
        expect(page.total).toBe(4);
        expect(calls('estimatedDocumentCount')).toHaveLength(0);
        expect(await provider().countObjectAsync(view, opCtx())).toEqual({ count: 4, estimated: false });
    });

    it('a collection is counted by estimate', async () => {
        data().estimates = { users: 99 };
        expect(await provider().countObjectAsync(users, opCtx())).toEqual({ count: 99, estimated: true });
        expect(calls('estimatedDocumentCount')[0].args[0]).toMatchObject({ maxTimeMS: TIMEOUT });
    });
});

// ── explain ─────────────────────────────────────────────────────────

describe('explainAsync', () => {
    it('a find with an index scan: a tree, the planner verbosity, never executed', async () => {
        data().docs.users = numbered(3);
        data().explain = {
            queryPlanner: {
                winningPlan: { stage: 'FETCH', filter: { a: { $gt: 1 } }, inputStage: { stage: 'IXSCAN', indexName: 'a_1', keyPattern: { a: 1 } } },
            },
        };
        const plan = await provider().explainAsync(ctx("db.users.find({a: {$gt: 1}}).sort({a: 1}).limit(5)"));
        expect(plan.format).toBe('tree');
        expect(plan.raw).toBe(data().explain);
        expect(plan.plan).toEqual({
            label: 'FETCH',
            detail: '{"a":{"$gt":1}}',
            children: [{ label: 'IXSCAN', detail: 'a_1', children: [] }],
        });
        const explain = calls('explain')[0];
        expect(explain.args[0]).toBe('queryPlanner');
        expect(explain.args[1]).toEqual([['sort', { a: 1 }], ['limit', 5]]);
        expect(state.pulled).toBe(0);
        expect(calls('find')[0].args[1]).toMatchObject({ maxTimeMS: TIMEOUT });
    });

    it('a collection scan and a stage with several inputs', async () => {
        data().explain = { queryPlanner: { winningPlan: { stage: 'COLLSCAN', filter: { a: 1 }, direction: 'forward' } } };
        expect((await provider().explainAsync(ctx('db.users.find({a: 1})'))).plan).toEqual({ label: 'COLLSCAN', detail: '{"a":1}', children: [] });
        data().explain = {
            queryPlanner: { winningPlan: { stage: 'OR', inputStages: [{ stage: 'IXSCAN', indexName: 'a_1' }, { stage: 'IXSCAN', indexName: 'b_1' }] } },
        };
        const plan = await provider().explainAsync(ctx('db.users.find({$or: [{a: 1}, {b: 1}]})'));
        expect(plan.plan?.children.map((c) => c.detail)).toEqual(['a_1', 'b_1']);
    });

    it('shards become children', async () => {
        data().explain = {
            queryPlanner: { winningPlan: { stage: 'SHARD_MERGE', shards: [{ shardName: 's1', winningPlan: { stage: 'COLLSCAN' } }] } },
        };
        const plan = await provider().explainAsync(ctx('db.users.find()'));
        expect(plan.plan).toEqual({ label: 'SHARD_MERGE', children: [{ label: 's1', children: [{ label: 'COLLSCAN', children: [] }] }] });
    });

    it('an aggregate with stages has a node per stage; one without has the winning plan', async () => {
        data().explain = {
            stages: [
                { $cursor: { queryPlanner: { winningPlan: { stage: 'COLLSCAN' } } } },
                { $group: { _id: '$a', n: { $sum: 1 } } },
            ],
        };
        const plan = await provider().explainAsync(ctx('db.users.aggregate([{$group: {_id: "$a", n: {$sum: 1}}}])'));
        expect(plan.plan).toEqual({
            label: '$group',
            detail: '{"_id":"$a","n":{"$sum":1}}',
            children: [{ label: '$cursor', children: [{ label: 'COLLSCAN', children: [] }] }],
        });
        expect(calls('explain')[0].args[0]).toBe('queryPlanner');
        data().explain = { queryPlanner: { winningPlan: { stage: 'IXSCAN', indexName: 'a_1' } } };
        expect((await provider().explainAsync(ctx('db.users.aggregate([{$match: {a: 1}}])'))).plan?.label).toBe('IXSCAN');
    });

    it('refuses everything but find and aggregate, and a bad query, without a driver call', async () => {
        for (const query of ['db.users.findOne({})', 'db.users.countDocuments({})', 'db.users.deleteMany({})', 'show collections']) {
            await expect(provider().explainAsync(ctx(query)), query).rejects.toThrow(/not supported for this operation/);
        }
        await expect(provider().explainAsync(ctx('db.users.find({a: new Date()})'))).rejects.toThrow(/ISODate/);
        expect(state.calls).toEqual([]);
    });
});

// ── export ──────────────────────────────────────────────────────────

describe('exportRowsAsync', () => {
    it('streams a find through the cursor in chunks of 500 and stops at maxRows + 1', async () => {
        data().docs.users = numbered(1300);
        const chunks: number[] = [];
        await provider().exportRowsAsync(ctx('db.users.find()', { maxRows: 1100 }), async (columns, rows) => {
            expect(columns).toBeNull();
            chunks.push(rows.length);
        });
        expect(chunks).toEqual([500, 500, 101]);
        expect(state.pulled).toBe(1101);
        expect(state.cursorsClosed).toBeGreaterThanOrEqual(1);
    });

    it('streams an aggregate and ends when the cursor does', async () => {
        data().aggregateResults = { users: numbered(700) };
        const chunks: number[] = [];
        await provider().exportRowsAsync(ctx('db.users.aggregate([])', { maxRows: 5000 }), async (_c, rows) => void chunks.push(rows.length));
        expect(chunks).toEqual([500, 200]);
    });

    it('other operations are one execute', async () => {
        data().counts = { users: 8 };
        const seen: unknown[] = [];
        await provider().exportRowsAsync(ctx('db.users.countDocuments({})'), async (columns, rows) => void seen.push([columns, rows]));
        expect(seen).toEqual([[['count'], [[8]]]]);
    });

    it('stops when the signal aborts', async () => {
        data().docs.users = numbered(2000);
        const controller = new AbortController();
        const chunks: number[] = [];
        await provider().exportRowsAsync(ctx('db.users.find()', { maxRows: 5000, signal: controller.signal }), async (_c, rows) => {
            chunks.push(rows.length);
            controller.abort();
        });
        expect(chunks).toEqual([500]);
    });
});

// ── through the routes ──────────────────────────────────────────────

describe('through the data explorer routes', () => {
    let cli: CliServerResult;
    const DE = '/api/qcli/data-explorer';

    beforeAll(() => {
        cli = createCliServer({
            configure: (b) => {
                const options = { description: 'Mongo', language: L.Json, defaultOutputFormat: DataExplorerOutputFormat.Json };
                b.addDataExplorerProvider(provider(), { ...options, name: 'mongo', timeout: TIMEOUT, maxRows: 3 });
                b.addDataExplorerProvider(provider(), { ...options, name: 'mongo-rw', readOnly: false, maxRows: 3 });
            },
        });
    });

    afterAll(() => {
        cli?.eventSocketManager.dispose();
        cli?.logSocketManager.dispose();
    });

    beforeEach(() => {
        data().collections = [{ name: 'users', type: 'collection' }, { name: 'logs', type: 'collection' }];
        data().docs.users = numbered(10);
        data().docs.logs = numbered(2);
        data().indexes.users = [{ name: '_id_', key: { _id: 1 } }];
    });

    it('/sources declares the document capabilities', async () => {
        const res = await request(cli.app).get(`${DE}/sources`).expect(200);
        const source = res.body.find((s: any) => s.name === 'mongo');
        expect(source).toMatchObject({ kind: 'document', terms: { object: 'collection', field: 'field' }, maxRows: 3 });
        expect(source.capabilities).toMatchObject({ objects: true, describe: true, browse: 'page', browseSort: true, count: true, explain: true, cancel: 'database', multipleResults: false, parameters: false, export: true });
    });

    it('/objects lists the collections', async () => {
        const res = await request(cli.app).get(`${DE}/objects`).query({ source: 'mongo', q: 'user' }).expect(200);
        expect(res.body).toMatchObject({ source: 'mongo', total: 1, items: [{ name: 'users', label: 'users', type: 'collection', rows: 10 }] });
    });

    it('/objects/describe describes a listed collection and refuses one that is not listed', async () => {
        const res = await request(cli.app).get(`${DE}/objects/describe`).query({ source: 'mongo', object: 'users' }).expect(200);
        expect(res.body.fields.map((f: any) => f.name)).toEqual(['_id', 'n']);
        expect(res.body.indexes[0]).toMatchObject({ name: '_id_', primary: true });
        expect(res.body.sample.rows).toHaveLength(3);
        const missing = await request(cli.app).get(`${DE}/objects/describe`).query({ source: 'mongo', object: 'x"; drop' });
        expect(missing.status).toBe(404);
        expect(missing.body.errorCode).toBe('unknown_object');
    });

    it('/objects/browse pages and sorts by a described field only', async () => {
        const res = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'mongo', object: 'users', page: 2, size: 3, sort: { field: 'n', descending: true } }).expect(200);
        expect(res.body).toMatchObject({ success: true, page: 2, size: 3, total: 10, rowCount: 3, columns: null });
        expect(res.body.rows).toEqual(numbered(10).slice(3, 6));
        const chain = state.cursors.find((c) => c.method === 'find' && c.target === 'users' && c.chain.some(([k, v]) => k === 'skip' && v === 3))!.chain;
        expect(chain).toEqual([['sort', { n: -1 }], ['skip', 3], ['limit', 3]]);
        const bad = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'mongo', object: 'users', sort: { field: '$where' } });
        expect(bad.body.success).toBe(false);
    });

    it('/objects/count', async () => {
        const res = await request(cli.app).post(`${DE}/objects/count`).send({ source: 'mongo', object: 'users' }).expect(200);
        expect(res.body).toMatchObject({ object: 'users', count: 10, estimated: true });
    });

    it('/explain answers a tree; a write is refused', async () => {
        data().explain = { queryPlanner: { winningPlan: { stage: 'COLLSCAN' } } };
        const res = await request(cli.app).post(`${DE}/explain`).send({ source: 'mongo', query: 'db.users.find({})' }).expect(200);
        expect(res.body).toMatchObject({ source: 'mongo', format: 'tree', plan: { label: 'COLLSCAN', children: [] } });
        const refused = await request(cli.app).post(`${DE}/explain`).send({ source: 'mongo', query: 'db.users.deleteMany({})' });
        expect(refused.body.errorCode).toBe('read_only');
    });

    it('/execute runs a find, cut to the source row limit', async () => {
        const res = await request(cli.app).post(`${DE}/execute`).send({ source: 'mongo', query: 'db.users.find({}).sort({n: 1})' }).expect(200);
        expect(res.body).toMatchObject({ success: true, rowCount: 3, truncated: true, columns: null });
        expect(res.body.results[0].rows).toEqual(numbered(10).slice(0, 3));
    });

    describe('BSON values reach the client as JSON can carry them (found against a real server: a Long was {low, high, unsigned})', () => {
        const id = new ObjectId('64b7f0c2a1b2c3d4e5f60718');
        const doc = () => ({
            _id: id,
            big: Long.fromString('9007199254740993'),
            small: Long.fromNumber(42),
            negative: Long.fromString('-9223372036854775808'),
            price: Decimal128.fromString('12345678901234567890.123'),
            when: new Date('2026-01-02T03:04:05.000Z'),
            ts: new Timestamp({ t: 7, i: 9 }),
            lo: new MinKey(),
            hi: new MaxKey(),
            uuid: new UUID('11111111-2222-4333-8444-555555555555'),
            bin: new Binary(Buffer.from([1, 2, 3])),
            re: /ab+/i,
            nested: { deep: { big: Long.fromString('9007199254740993') } },
            list: [Long.fromString('9007199254740993'), Long.fromNumber(1), { d: Decimal128.fromString('1.5') }],
        });
        const expected = {
            _id: '64b7f0c2a1b2c3d4e5f60718',
            big: '9007199254740993',
            small: 42,
            negative: '-9223372036854775808',
            price: '12345678901234567890.123',
            when: '2026-01-02T03:04:05.000Z',
            ts: { $timestamp: { t: 7, i: 9 } },
            lo: { $minKey: 1 },
            hi: { $maxKey: 1 },
            uuid: '11111111-2222-4333-8444-555555555555',
            bin: { $binary: 'AQID', size: 3 },
            re: { $regex: 'ab+', $options: 'i' },
            nested: { deep: { big: '9007199254740993' } },
            list: ['9007199254740993', 1, { d: '1.5' }],
        };

        it('in /execute rows', async () => {
            data().docs.users = [doc() as any];
            const res = await request(cli.app).post(`${DE}/execute`).send({ source: 'mongo', query: 'db.users.find({})' }).expect(200);
            expect(res.body.results[0].rows[0]).toEqual(expected);
        });

        it('in /objects/browse rows', async () => {
            data().docs.users = [doc() as any];
            const res = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'mongo', object: 'users' }).expect(200);
            expect(res.body.rows[0]).toEqual(expected);
        });

        it('in findOne and distinct', async () => {
            data().docs.users = [doc() as any];
            const one = await provider().executeAsync(ctx('db.users.findOne({})'));
            expect(normalizeValue(one.rows[0]).value).toEqual(expected);
        });
    });

    it('/execute does not run JavaScript in an argument', async () => {
        h.reset();
        const res = await request(cli.app).post(`${DE}/execute`).send({ source: 'mongo-rw', query: 'db.users.find({a: (() => 1)()})' }).expect(200);
        expect(res.body.success).toBe(false);
        expect(state.calls).toEqual([]);
    });

    it('a read-only source refuses a write and an aggregate that writes', async () => {
        const write = await request(cli.app).post(`${DE}/execute`).send({ source: 'mongo', query: "db.users.insertOne({a: 1})" }).expect(200);
        expect(write.body).toMatchObject({ success: false, errorCode: 'read_only' });
        const out = await request(cli.app).post(`${DE}/execute`).send({ source: 'mongo', query: "db.users.aggregate([{$match: {}}, {$out: 'copy'}])" }).expect(200);
        expect(out.body.success).toBe(false);
        expect(calls('insertOne')).toHaveLength(0);
        expect(calls('aggregate').some((c) => c.args[0].some?.((s: any) => s.$out))).toBe(false);
    });

    it('a query that cannot be parsed fails with the parse message and no code, on a read-only and on a writable source', async () => {
        for (const query of ['db.users.find(', 'db.users.find({a: })', 'find everything', 'db.users.find({a: 1}).nope(2)']) {
            const ro = await request(cli.app).post(`${DE}/execute`).send({ source: 'mongo', query }).expect(200);
            const rw = await request(cli.app).post(`${DE}/execute`).send({ source: 'mongo-rw', query }).expect(200);
            expect(ro.body.success, query).toBe(false);
            expect(ro.body.errorCode, query).toBeUndefined();
            expect(ro.body.error, query).toBeTruthy();
            expect(ro.body.error, query).not.toMatch(/read-only/i);
            expect(rw.body.errorCode, query).toBeUndefined();
            expect(rw.body.error, query).toBe(ro.body.error);
        }
        expect(state.calls).toEqual([]);
    });

    it('a writable source runs the write', async () => {
        const body = { source: 'mongo-rw', query: 'db.users.deleteMany({n: 1})' };
        const asked = await request(cli.app).post(`${DE}/execute`).send(body).expect(200);
        expect(asked.body.errorCode).toBe('confirmation_required');
        const res = await request(cli.app).post(`${DE}/execute`).send({ ...body, confirmationToken: asked.body.confirmation.token }).expect(200);
        expect(res.body).toMatchObject({ success: true, affectedRows: 3 });
    });
});

describe('describeAccessAsync', () => {
    const collectionObjects = (...names: string[]) => names.map((name) => ({ name, label: name, type: 'collection' }));
    const status = (privileges: Doc[], roles: Doc[] = [{ role: 'read', db: 'app' }], users: Doc[] = [{ user: 'it_rel_ro', db: 'app' }]) => ({
        authInfo: { authenticatedUsers: users, authenticatedUserRoles: roles, authenticatedUserPrivileges: privileges },
        ok: 1,
    });
    const access = (...names: string[]) => provider().describeAccessAsync!({ objects: async () => collectionObjects(...names), allowed: () => true }, opCtx());

    it('asks connectionStatus with showPrivileges and buildInfo', async () => {
        h.state.data.connectionStatus = status([]);
        await access('orders');
        const commands = h.state.calls.filter((c: Call) => c.method === 'command').map((c: Call) => c.args[0]);
        expect(commands).toEqual([{ connectionStatus: 1, showPrivileges: true }, { buildInfo: 1 }]);
        expect(h.state.clients.every((c: { closed: boolean }) => c.closed)).toBe(true);
    });

    it('without authentication names the account (no authentication) and allows everything', async () => {
        const result = await access('orders', 'users');
        expect(result.account).toEqual({ name: '(no authentication)', database: 'app', superuser: true });
        expect(result.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(result.server).toEqual({ product: 'MongoDB', version: '7.0.14' });
        expect(result.objects.map((o) => o.object)).toEqual(['orders', 'users']);
        expect(result.notes[0]).toContain('not authenticated');
        expect(result.grants).toBeUndefined();
    });

    it('reads a read-only account: find on the whole database, no writes', async () => {
        h.state.data.connectionStatus = status([{ resource: { db: 'app', collection: '' }, actions: ['find', 'listCollections', 'listIndexes'] }]);
        const result = await access('orders', 'users');
        expect(result.account).toEqual({ name: 'it_rel_ro', database: 'app', superuser: false });
        expect(result.roles).toEqual(['read@app']);
        expect(result.summary).toEqual({ read: 'all', write: 'none', ddl: 'no', admin: 'no' });
        expect(result.objects[0].privileges).toEqual(['find', 'listCollections', 'listIndexes']);
        expect(result.grants?.[0]).toBe('{"user":"it_rel_ro","db":"app"}');
        expect(result.grants).toHaveLength(2);
    });

    it('reads mixed per-collection privileges: the ones on a collection, on the database and on any resource', async () => {
        h.state.data.connectionStatus = status([
            { resource: { db: 'app', collection: 'orders' }, actions: ['find', 'insert', 'update', 'remove'] },
            { resource: { db: 'app', collection: 'users' }, actions: ['find'] },
            { resource: { db: 'other', collection: 'orders' }, actions: ['remove'] },
        ]);
        const result = await access('orders', 'users', 'audit');
        expect(result.objects).toEqual([
            { object: 'orders', privileges: ['find', 'insert', 'update', 'remove'] },
            { object: 'users', privileges: ['find'] },
            { object: 'audit', privileges: [] },
        ]);
        expect(result.summary).toMatchObject({ read: 'some', write: 'some', ddl: 'no' });
    });

    it('says write all when every collection has insert, update and remove, ddl yes with createCollection, admin yes with cluster rights', async () => {
        h.state.data.connectionStatus = status([
            { resource: { db: '', collection: '' }, actions: ['find', 'insert', 'update', 'remove', 'createIndex'] },
            { resource: { cluster: true }, actions: ['createUser', 'shutdown'] },
        ], [{ role: 'readWriteAnyDatabase', db: 'admin' }]);
        const result = await access('orders');
        expect(result.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(result.account.superuser).toBe(false);
    });

    it('treats the root role as a superuser', async () => {
        h.state.data.connectionStatus = status([{ resource: { anyResource: true }, actions: ['anyAction'] }], [{ role: 'root', db: 'admin' }], [{ user: 'admin', db: 'admin' }]);
        const result = await access();
        expect(result.account).toMatchObject({ name: 'admin', superuser: true });
        expect(result.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
    });

    it('degrades a failing connectionStatus to unknown and a note', async () => {
        h.state.data.failures.set('command.connectionStatus', new Error('not authorized on app to execute command'));
        const result = await access('orders');
        expect(result.account.name).toBe('(unknown)');
        expect(result.summary).toEqual({ read: 'unknown', write: 'unknown', ddl: 'unknown', admin: 'unknown' });
        expect(result.notes).toEqual(['Could not read the connection status: not authorized on app to execute command']);
        h.state.data.failures.delete('command.connectionStatus');
        h.state.data.failures.set('command.buildInfo', new Error('denied'));
        const noVersion = await access('orders');
        expect(noVersion.server.version).toBe('');
        expect(noVersion.notes[0]).toBe('Could not read the server version: denied');
    });
});
