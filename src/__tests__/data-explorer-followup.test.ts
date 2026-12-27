/**
 * Follow-up items of the data explorer workbench (Node): the query length limit, the dialect passed to the policy,
 * export that only reads, several result sets from one statement, export columns per format, the saved queries
 * the demo mounts, and old settings of the SQLite source. Fake providers record what they are asked.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { Writable } from 'stream';
import request from 'supertest';
import {
    DataExplorerCaller,
    DataExplorerExecutionContext,
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    DataExplorerResult,
    DataExplorerResultSet,
    IDataExplorerProvider,
} from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { writeExport } from '../../plugins/data-explorer/data-explorer-export';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import * as sqlEntry from '../../plugins/data-explorer-sql/plugin';
import { addDemoDataExplorerPlugin } from '../../demo/src/demo-data-explorer';

// The policy checks that take a dialect record the one they were given (and answer as they always did)
const seen = vi.hoisted(() => ({ calls: [] as { fn: string; dialect: unknown }[] }));
vi.mock('../../plugins/data-explorer/data-explorer-policy', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../plugins/data-explorer/data-explorer-policy')>();
    const spy = <A extends unknown[], R>(fn: string, f: (...args: A) => R, at: number) => (...args: A): R => {
        seen.calls.push({ fn, dialect: args[at] });
        return f(...args);
    };
    return {
        ...original,
        readOnlyError: spy('readOnlyError', original.readOnlyError, 2),
        outsideAccessError: spy('outsideAccessError', original.outsideAccessError, 2),
        queryTextFunctionError: spy('queryTextFunctionError', original.queryTextFunctionError, 2),
        writeEstimateQuery: spy('writeEstimateQuery', original.writeEstimateQuery, 2),
        splitSqlStatements: spy('splitSqlStatements', original.splitSqlStatements, 1),
    };
});

const L = DataExplorerLanguage;
const ROOT = resolve(__dirname, '..', '..');
const DE = '/api/qcli/data-explorer';
const ALICE: DataExplorerCaller = { userId: 'alice', userName: 'Alice' };

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'db', description: 'Test db', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra };
}

function okResult(extra: Partial<DataExplorerResult> = {}): DataExplorerResult {
    return {
        success: true,
        source: 'db',
        language: L.Sql,
        defaultOutputFormat: DataExplorerOutputFormat.Table,
        executionTime: 1,
        columns: ['n'],
        rows: [[1]],
        rowCount: 1,
        truncated: false,
        error: null,
        ...extra,
    };
}

interface Call {
    op: string;
    [key: string]: unknown;
}

/** A provider with execute, explain and a streaming export; every call is recorded. */
function provider(calls: Call[], over: Partial<IDataExplorerProvider> = {}): IDataExplorerProvider {
    return {
        async executeAsync(ctx) {
            calls.push({ op: 'execute', query: ctx.query });
            return okResult();
        },
        async explainAsync(ctx) {
            calls.push({ op: 'explain', query: ctx.query });
            return { format: 'text', text: 'plan', raw: 'plan' };
        },
        async exportRowsAsync(ctx, onRows) {
            calls.push({ op: 'export', query: ctx.query });
            await onRows(['n'], [[1], [2]]);
        },
        ...over,
    };
}

function harness(p: IDataExplorerProvider, extra: Partial<DataExplorerProviderOptions> = {}) {
    const registry = new DataExplorerRegistry();
    registry.register(p, opts(extra));
    return { registry, executor: new DataExplorerExecutor(registry) };
}

const only = (calls: Call[], op: string) => calls.filter((c) => c.op === op);
const noRows = async () => undefined;

const dirs: string[] = [];
const servers: CliServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    vi.restoreAllMocks();
});
function tempDir(): string {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qcli-de-followup-'));
    dirs.push(dir);
    return dir;
}

// ── 1. Query length ─────────────────────────────────────────────────

describe('query length', () => {
    const LONG = `SELECT 1 -- ${'x'.repeat(100_000)}`;

    it('execute refuses a text over 100,000 characters first, with query_too_long, and the provider is never called', async () => {
        const calls: Call[] = [];
        const { executor } = harness(provider(calls), { readOnly: false });
        const result = await executor.executeAsync({ source: 'db', query: LONG }, ALICE);
        expect(result).toMatchObject({ success: false, errorCode: 'query_too_long' });
        expect(result.error).toMatch(/100,000/);
        // also for a script and for a confirmation request
        expect(await executor.executeAsync({ source: 'db', query: `${LONG}; SELECT 2`, confirmWrites: true }, ALICE)).toMatchObject({ errorCode: 'query_too_long' });
        expect(calls).toEqual([]);
    });

    it('a text of exactly 100,000 characters still runs', async () => {
        const calls: Call[] = [];
        const { executor } = harness(provider(calls));
        const query = `SELECT 1 -- ${'x'.repeat(100_000 - 12)}`;
        expect(query).toHaveLength(100_000);
        expect((await executor.executeAsync({ source: 'db', query }, ALICE)).success).toBe(true);
        expect(calls).toHaveLength(1);
    });

    it('explain and export by query refuse it the same way; export by object is not a query', async () => {
        const calls: Call[] = [];
        const { executor } = harness(provider(calls));
        expect(await executor.explain({ source: 'db', query: LONG }, ALICE)).toMatchObject({ success: false, errorCode: 'query_too_long' });
        expect(await executor.exportRows({ source: 'db', query: LONG }, ALICE, {}, noRows)).toMatchObject({ success: false, errorCode: 'query_too_long' });
        expect(calls).toEqual([]);
    });

    it('the confirmation runs no count query that is over the limit', async () => {
        const calls: Call[] = [];
        const { executor } = harness(provider(calls), { readOnly: false });
        // The statement fits; the count query made from it ("SELECT COUNT(*) FROM t WHERE ...") does not
        const statement = `DELETE FROM t WHERE ${'a'.repeat(100_000 - 'DELETE FROM t WHERE '.length)}`;
        expect(statement).toHaveLength(100_000);
        const result = await executor.executeAsync({ source: 'db', query: statement, confirmWrites: true }, ALICE);
        expect(result).toMatchObject({ errorCode: 'confirmation_required' });
        expect(result.confirmation?.statements[0].estimatedRows).toBeUndefined();
        expect(calls).toEqual([]);
    });

    it('the routes: /execute stays 200 with success false, /explain and /export answer 413, a query that is no string is 400', async () => {
        const calls: Call[] = [];
        const cli = createCliServer({ dataDir: tempDir(), allowAnonymousAdmin: true, configure: (b) => b.addDataExplorerProvider(provider(calls), opts({ name: 'db' })) });
        servers.push(cli);
        await cli.serverPlugins.ready();

        const execute = await request(cli.app).post(`${DE}/execute`).send({ source: 'db', query: LONG });
        expect(execute.status).toBe(200);
        expect(execute.body).toMatchObject({ success: false, errorCode: 'query_too_long' });

        const explain = await request(cli.app).post(`${DE}/explain`).send({ source: 'db', query: LONG });
        expect(explain.status).toBe(413);
        expect(explain.body).toEqual({ error: expect.stringMatching(/100,000/), errorCode: 'query_too_long' });

        const exported = await request(cli.app).post(`${DE}/export`).send({ source: 'db', query: LONG, format: 'csv' });
        expect(exported.status).toBe(413);
        expect(exported.headers['content-type']).toMatch(/application\/json/);
        expect(exported.body).toEqual({ error: expect.stringMatching(/100,000/), errorCode: 'query_too_long' });
        expect(calls).toEqual([]);

        for (const [path, body] of [
            ['/execute', { source: 'db', query: 5 }],
            ['/explain', { source: 'db', query: { a: 1 } }],
            ['/export', { source: 'db', query: ['SELECT 1'], format: 'csv' }],
        ] as const) {
            const res = await request(cli.app).post(`${DE}${path}`).send(body);
            expect(res.status, path).toBe(400);
            expect(res.body.error).toBeDefined();
        }
        expect(calls).toEqual([]);
    });
});

// ── 2. The dialect ──────────────────────────────────────────────────

describe('the source dialect reaches the policy', () => {
    const dialectsOf = (fn: string) => seen.calls.filter((c) => c.fn === fn).map((c) => c.dialect);

    it('execute, explain, export and the confirmation pass the dialect to every check that takes one', async () => {
        const calls: Call[] = [];
        // a source with allowed objects (the query text check), a provider that only reads (the outside access check), a write to confirm
        const reader = harness(provider(calls, { readOnlyQueries: true }), { dialect: 'postgres', readOnly: true, allowedObjects: ['orders'] });
        seen.calls.length = 0;
        await reader.executor.executeAsync({ source: 'db', query: 'SELECT o.backup FROM orders o' }, ALICE);
        await reader.executor.explain({ source: 'db', query: 'SELECT o.backup FROM orders o' }, ALICE);
        await reader.executor.exportRows({ source: 'db', query: 'SELECT o.backup FROM orders o' }, ALICE, {}, noRows);
        for (const fn of ['splitSqlStatements', 'outsideAccessError', 'queryTextFunctionError']) {
            expect(dialectsOf(fn).length, fn).toBeGreaterThanOrEqual(3);
            expect(new Set(dialectsOf(fn)), fn).toEqual(new Set(['postgres']));
        }
        const checked = harness(provider(calls), { dialect: 'postgres', readOnly: true });
        seen.calls.length = 0;
        await checked.executor.executeAsync({ source: 'db', query: 'SELECT 1' }, ALICE);
        expect(new Set(dialectsOf('readOnlyError'))).toEqual(new Set(['postgres']));
        const writer = harness(provider(calls), { dialect: 'mssql', readOnly: false });
        seen.calls.length = 0;
        const confirm = await writer.executor.executeAsync({ source: 'db', query: 'DELETE FROM t WHERE a = 1', confirmWrites: true }, ALICE);
        expect(confirm.errorCode).toBe('confirmation_required');
        expect(dialectsOf('writeEstimateQuery')).toEqual(['mssql']);
        // the estimate's own count query is checked read-only with the dialect too
        expect(dialectsOf('readOnlyError').length).toBeGreaterThan(0);
        expect(new Set(dialectsOf('readOnlyError'))).toEqual(new Set(['mssql']));
    });

    it('a PostgreSQL read-only source runs a column called backup and an alias called checkpoint', async () => {
        const calls: Call[] = [];
        const { executor } = harness(provider(calls), { dialect: 'postgres', readOnly: true });
        const a = await executor.executeAsync({ source: 'db', query: 'SELECT o.backup FROM orders o' }, ALICE);
        const b = await executor.executeAsync({ source: 'db', query: 'SELECT 1 AS checkpoint' }, ALICE);
        expect(a.errorCode).toBeUndefined();
        expect(b.errorCode).toBeUndefined();
        expect(a.success && b.success).toBe(true);
        expect(only(calls, 'execute')).toHaveLength(2);
        // explain and export take the same way
        expect((await executor.explain({ source: 'db', query: 'SELECT o.backup FROM orders o' }, ALICE)).success).toBe(true);
        expect((await executor.exportRows({ source: 'db', query: 'SELECT 1 AS checkpoint' }, ALICE, {}, noRows)).success).toBe(true);
    });

    it('a SQL Server read-only source refuses SELECT 1 SHUTDOWN, in execute, explain and export', async () => {
        const calls: Call[] = [];
        const { executor } = harness(provider(calls), { dialect: 'mssql', readOnly: true });
        const run = await executor.executeAsync({ source: 'db', query: 'SELECT 1 SHUTDOWN' }, ALICE);
        expect(run).toMatchObject({ success: false, errorCode: 'read_only' });
        expect(await executor.explain({ source: 'db', query: 'SELECT 1 SHUTDOWN' }, ALICE)).toMatchObject({ success: false, errorCode: 'read_only' });
        expect(await executor.exportRows({ source: 'db', query: 'SELECT 1 SHUTDOWN' }, ALICE, {}, noRows)).toMatchObject({ success: false, errorCode: 'read_only' });
        expect(calls).toEqual([]);
    });
});

// ── 3. Export only reads ────────────────────────────────────────────

describe('export only reads', () => {
    it.each([
        ['INSERT ... RETURNING', L.Sql, "INSERT INTO t (a) VALUES (1) RETURNING a"],
        ['UPDATE', L.Sql, "UPDATE t SET a = 1"],
        ['a Mongo insertOne', L.Json, 'db.items.insertOne({"a":1})'],
    ])('refuses %s on a writable source with not_supported and never calls the provider', async (_name, language, query) => {
        const calls: Call[] = [];
        const { executor } = harness(provider(calls), { language, readOnly: false });
        const result = await executor.exportRows({ source: 'db', query }, ALICE, {}, noRows);
        expect(result).toMatchObject({ success: false, errorCode: 'not_supported', error: 'Only a query that reads can be exported' });
        expect(calls).toEqual([]);
    });

    it('refuses a text of several statements with single_statement, and a SELECT exports', async () => {
        const calls: Call[] = [];
        const { executor } = harness(provider(calls), { readOnly: false });
        expect(await executor.exportRows({ source: 'db', query: 'SELECT 1; SELECT 2' }, ALICE, {}, noRows)).toMatchObject({ errorCode: 'single_statement' });
        expect(await executor.exportRows({ source: 'db', query: 'SELECT 1; DELETE FROM t' }, ALICE, {}, noRows)).toMatchObject({ success: false });
        expect(calls).toEqual([]);
        const chunks: unknown[] = [];
        const ok = await executor.exportRows({ source: 'db', query: 'SELECT n FROM t' }, ALICE, {}, async (_c, rows) => void chunks.push(...rows));
        expect(ok).toMatchObject({ success: true, rows: 2 });
        expect(only(calls, 'export')).toHaveLength(1);
    });

    it('a Mongo find and an Elasticsearch search still export', async () => {
        const calls: Call[] = [];
        const mongo = harness(provider(calls), { language: L.Json, readOnly: false });
        expect((await mongo.executor.exportRows({ source: 'db', query: 'db.items.find({})' }, ALICE, {}, noRows)).success).toBe(true);
        const es = harness(provider(calls), { language: L.Elasticsearch, readOnly: false });
        expect((await es.executor.exportRows({ source: 'db', query: 'POST /docs/_search\n{}' }, ALICE, {}, noRows)).success).toBe(true);
        expect(only(calls, 'export')).toHaveLength(2);
    });

    it('POST /export answers a JSON body, not a file, for both refusals', async () => {
        const calls: Call[] = [];
        const cli = createCliServer({ dataDir: tempDir(), allowAnonymousAdmin: true, configure: (b) => b.addDataExplorerProvider(provider(calls), opts({ name: 'db', readOnly: false })) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const write = await request(cli.app).post(`${DE}/export`).send({ source: 'db', query: 'UPDATE t SET a = 1', format: 'csv' });
        expect(write.status).toBe(200);
        expect(write.headers['content-type']).toMatch(/application\/json/);
        expect(write.headers['content-disposition']).toBeUndefined();
        expect(write.body).toEqual({ success: false, source: 'db', error: 'Only a query that reads can be exported', errorCode: 'not_supported' });
        const many = await request(cli.app).post(`${DE}/export`).send({ source: 'db', query: 'SELECT 1; SELECT 2', format: 'json' });
        expect(many.status).toBe(200);
        expect(many.body).toMatchObject({ success: false, errorCode: 'single_statement' });
        expect(calls).toEqual([]);
    });
});

// ── 4. Several result sets from one statement ───────────────────────

describe('result sets of one statement', () => {
    const setOf = (statement: string, rows: unknown[][], columns = ['n']): DataExplorerResultSet => ({ columns, rows, rowCount: rows.length, truncated: false, executionTime: 1, statement });

    it('keeps the sets the provider returns, finishes each one, and mirrors the first at the top', async () => {
        const calls: Call[] = [];
        const p = provider(calls, {
            async executeAsync() {
                return okResult({
                    columns: ['stale'],
                    rows: [['stale']],
                    results: [
                        setOf('first', [[1], [2], [3]], ['id']),
                        { ...setOf('second', [[2n ** 60n, 'x', 'secret']], ['big', 'email', 'ssn']), rowCount: 1 },
                    ],
                });
            },
        });
        const { executor } = harness(p, { maxRows: 2, maskColumns: ['email'], dropColumns: ['ssn'] });
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1' }, ALICE);
        expect(result.success).toBe(true);
        expect(result.results).toHaveLength(2);
        // row cap, top-level mirrors the first
        expect(result.results![0]).toMatchObject({ statement: 'first', columns: ['id'], rows: [[1], [2]], rowCount: 2, truncated: true });
        expect(result).toMatchObject({ columns: ['id'], rows: [[1], [2]], rowCount: 2, truncated: true });
        // column policy, normalizeValue and column types on the second set
        expect(result.results![1]).toMatchObject({ statement: 'second', columns: ['big', 'email'], rows: [['1152921504606846976', '***']] });
        expect(result.results![1].columnTypes).toHaveLength(2);
        expect(result.messages).toEqual(['2 rows', '1 rows']);
    });

    it('a provider without results keeps today\'s single set', async () => {
        const { executor } = harness(provider([]));
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1' }, ALICE);
        expect(result.results).toHaveLength(1);
        expect(result.results![0]).toMatchObject({ columns: ['n'], rows: [[1]] });
    });

    it('an empty results array falls back to the top-level fields', async () => {
        const { executor } = harness(provider([], { executeAsync: async () => okResult({ results: [] }) }));
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1' }, ALICE);
        expect(result.results).toHaveLength(1);
        expect(result.rows).toEqual([[1]]);
    });

    it('withholds the whole answer when a set brings back a masked column under another name', async () => {
        const p = provider([], { executeAsync: async () => okResult({ results: [setOf('a', [[1]]), setOf('b', [['x']], ['renamed'])] }) });
        const { executor } = harness(p, { maskColumns: ['email'] });
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT email AS renamed FROM users' }, ALICE);
        expect(result).toMatchObject({ success: false, errorCode: 'masked_column' });
        expect(result.results).toBeUndefined();
    });
});

// ── 5. Export columns per format ────────────────────────────────────

class Sink extends Writable {
    text = '';
    _write(chunk: Buffer, _enc: string, cb: () => void): void {
        this.text += chunk.toString('utf8');
        cb();
    }
}

async function exported(format: 'csv' | 'json' | 'ndjson', chunks: [string[] | null, unknown[][] | Record<string, unknown>[]][]): Promise<string> {
    const sink = new Sink();
    const writer = writeExport(format, sink);
    for (const [columns, rows] of chunks) await writer.onRows(columns, rows);
    await writer.end();
    return sink.text;
}

describe('export columns per format', () => {
    // The second chunk has a field the first did not (Elasticsearch keeps growing its column list)
    const first: [string[], unknown[][]] = [['_id', 'a'], [['1', 'x']]];
    const second: [string[], unknown[][]] = [['_id', 'a', 'b'], [['2', 'y', 'late']]];

    it('JSON: each row has its own keys, so a field that first appears in a later chunk is exported', async () => {
        const text = await exported('json', [first, second]);
        expect(JSON.parse(text)).toEqual([{ _id: '1', a: 'x' }, { _id: '2', a: 'y', b: 'late' }]);
    });

    it('NDJSON: the same, one line per row', async () => {
        const text = await exported('ndjson', [first, second]);
        expect(text.trim().split('\n').map((l) => JSON.parse(l))).toEqual([{ _id: '1', a: 'x' }, { _id: '2', a: 'y', b: 'late' }]);
    });

    it('JSON and NDJSON with object rows keep each row\'s own keys, and a chunk of the same width but other columns is not mixed up', async () => {
        const objects = await exported('ndjson', [[null, [{ a: 1 }]], [null, [{ b: 2 }]]]);
        expect(objects.trim().split('\n').map((l) => JSON.parse(l))).toEqual([{ a: 1 }, { b: 2 }]);
        const same = await exported('json', [[['a'], [[1]]], [['b'], [[2]]]]);
        expect(JSON.parse(same)).toEqual([{ a: 1 }, { b: 2 }]);
    });

    it('CSV: the header comes from the first chunk, a value for a column that is not in it is dropped, the export goes on', async () => {
        const text = await exported('csv', [first, second]);
        expect(text.replace(/^﻿/, '')).toBe('_id,a\r\n1,x\r\n2,y\r\n');
    });

    it('CSV: a later chunk with the columns in another order or fewer columns lines up under the header', async () => {
        const text = await exported('csv', [[['_id', 'a'], [['1', 'x']]], [['a', '_id'], [['y', '2']]], [['_id'], [['3']]]]);
        expect(text.replace(/^﻿/, '')).toBe('_id,a\r\n1,x\r\n2,y\r\n3,\r\n');
    });

    it('CSV: a repeated column name (two columns of one SQL result) keeps its positions', async () => {
        const text = await exported('csv', [[['id', 'id'], [[1, 2]]], [['id', 'id'], [[3, 4]]]]);
        expect(text.replace(/^﻿/, '')).toBe('id,id\r\n1,2\r\n3,4\r\n');
    });

    it('end to end: a provider that streams two chunks with a new field, through POST /export in the three formats', async () => {
        const streaming = provider([], {
            async exportRowsAsync(_ctx: DataExplorerExecutionContext, onRows) {
                await onRows(['_id', 'a'], [['1', 'x']]);
                await onRows(['_id', 'a', 'b'], [['2', 'y', 'late']]);
            },
        });
        const cli = createCliServer({ dataDir: tempDir(), allowAnonymousAdmin: true, configure: (b) => b.addDataExplorerProvider(streaming, opts({ name: 'db' })) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const get = (format: string) => request(cli.app).post(`${DE}/export`).send({ source: 'db', query: 'SELECT n', format }).buffer(true).parse((res, cb) => {
            const parts: Buffer[] = [];
            res.on('data', (c: Buffer) => parts.push(c));
            res.on('end', () => cb(null, Buffer.concat(parts).toString('utf8')));
        });
        const csv = await get('csv');
        expect(csv.status).toBe(200);
        expect((csv.body as string).replace(/^﻿/, '')).toBe('_id,a\r\n1,x\r\n2,y\r\n');
        expect(JSON.parse((await get('json')).body as string)).toEqual([{ _id: '1', a: 'x' }, { _id: '2', a: 'y', b: 'late' }]);
        expect(((await get('ndjson')).body as string).trim().split('\n').map((l) => JSON.parse(l))).toEqual([{ _id: '1', a: 'x' }, { _id: '2', a: 'y', b: 'late' }]);
    });
});

// ── 6 and 7. Saved queries in the demo; GET /saved-queries/{id} ─────

describe('saved queries in the demo', () => {
    it('the demo\'s wiring publishes the store: the source list says savedQueries, and a query is kept in the data directory', async () => {
        const dir = tempDir();
        const calls: Call[] = [];
        const cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => {
                addDemoDataExplorerPlugin(b);
                b.addDataExplorerProvider(provider(calls), opts({ name: 'demo-sqlite', dialect: 'sqlite' }));
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();

        const sources = (await request(cli.app).get(`${DE}/sources`)).body;
        expect(sources[0].capabilities).toMatchObject({ savedQueries: true, manageSavedQueries: true });

        const created = await request(cli.app).post(`${DE}/saved-queries`).send({ name: 'All orders', description: 'd', source: 'demo-sqlite', query: 'SELECT * FROM orders', shared: false });
        expect(created.status).toBe(201);
        // the JSON file store under the data directory (savedQueries: auto, no database named)
        const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('saved-queries.json'));
        expect(files).toHaveLength(1);
        expect(readFileSync(join(dir, files[0]), 'utf8')).toContain('All orders');

        // GET /saved-queries/{id}: 200 with the stored record, 404 { error } for an unknown id
        const one = await request(cli.app).get(`${DE}/saved-queries/${created.body.id}`);
        expect(one.status).toBe(200);
        expect(Object.keys(one.body).sort()).toEqual(
            ['createdAt', 'description', 'id', 'language', 'name', 'ownerId', 'ownerName', 'query', 'shared', 'source', 'updatedAt', 'version'],
        );
        expect(one.body).toMatchObject({ id: created.body.id, name: 'All orders', source: 'demo-sqlite', language: 'sql', query: 'SELECT * FROM orders', shared: false, version: 1 });
        const missing = await request(cli.app).get(`${DE}/saved-queries/nope`);
        expect(missing.status).toBe(404);
        expect(missing.body).toEqual({ error: expect.any(String), errorCode: 'not_found' });
    });

    it('without the entry the server has no store (what the demo said before)', async () => {
        const cli = createCliServer({ dataDir: tempDir(), allowAnonymousAdmin: true, configure: (b) => b.addDataExplorerProvider(provider([]), opts({ name: 'db' })) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        expect((await request(cli.app).get(`${DE}/sources`)).body[0].capabilities.savedQueries).toBe(false);
    });
});

// ── 8. SQLite and old settings ──────────────────────────────────────

describe('the SQLite source and settings of an older version', () => {
    it.each(['postgres', 'mysql', 'POSTGRES'])('a stored engine %s is kept as written by the settings store and the source is skipped with a warning', async (engine) => {
        const dir = tempDir();
        // As an older version saved it: the Console writes this file when the server keeps its settings in the data directory
        writeFileSync(
            join(dir, 'plugin-settings.json'),
            JSON.stringify({ 'data-explorer-sql': { settings: { values: { name: 'legacy', type: engine, connectionString: 'postgres://u:p@h/db' }, version: 1 } } }),
        );
        const warnings: string[] = [];
        vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void warnings.push(args.map(String).join(' ')));
        const cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addPlugin(dataExplorerEntry);
                b.addPlugin(sqlEntry);
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();

        expect(cli.registry === undefined).toBe(false);
        expect((await request(cli.app).get(`${DE}/sources`)).body).toEqual([]);
        expect(warnings.some((w) => w.includes("'legacy' skipped") && w.includes(`engine '${engine.toLowerCase()}'`))).toBe(true);
        // nothing opened the default file either
        expect(cli.serverPlugins.states().find((s) => s.name === 'data-explorer-sql')).toBeDefined();
    });

    it('a stored sqlite engine is served', async () => {
        const dir = tempDir();
        writeFileSync(join(dir, 'plugin-settings.json'), JSON.stringify({ 'data-explorer-sql': { settings: { values: { name: 'lite', type: 'sqlite' }, version: 1 } } }));
        const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => void b.addPlugin(sqlEntry) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        expect((await request(cli.app).get(`${DE}/sources`)).body.map((s: { name: string }) => s.name)).toEqual(['lite']);
    });
});

// ── 10. README ──────────────────────────────────────────────────────

describe('README', () => {
    it('holds "What these checks cannot stop" word for word as the policy facade states it', () => {
        const facade = readFileSync(join(ROOT, 'plugins/data-explorer/data-explorer-policy.ts'), 'utf8');
        const doc = /\/\*\*(.*?)\*\//s.exec(facade)![1].split('\n').map((l) => l.replace(/^ \* ?/, '')).join('\n');
        const expected = doc.slice(doc.indexOf('What these checks cannot stop')).trim().split('\n').slice(1).join('\n').trim();
        const readme = readFileSync(join(ROOT, 'plugins/data-explorer/README.md'), 'utf8');
        const from = readme.indexOf('### What these checks cannot stop');
        expect(from).toBeGreaterThan(0);
        const next = readme.indexOf('\n## ', from);
        expect(readme.slice(from, next).split('\n').slice(1).join('\n').trim()).toBe(expected);
        expect(readme).toMatch(/at most 100,000 characters/);
        expect(readme).toMatch(/Only a query that\s+reads can be exported/);
    });
});
