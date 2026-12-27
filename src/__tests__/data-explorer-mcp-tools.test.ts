/**
 * The `data_*` MCP tools: one test per tool for the happy path, the input schema, an error code, the permission check
 * and (for the tools that can change data) the confirmation flow, plus a test that compares the listed tools with the
 * shared definition `mcp-data-tools.json` (the Python and .NET servers are held to the same file). The server is the
 * real `createCliServer` with the users plugin, so the permissions are the ones of an API token's scopes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import {
    DataExplorerLanguage,
    DataExplorerObject,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    DataExplorerResult,
    IDataExplorerProvider,
} from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliUsersBuilder, InMemoryAuditStore, UsersPluginResult } from '../../plugins/users/index';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { MemorySavedQueryStore } from '../../plugins/data-explorer/saved-queries/memory-store';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { DataExplorerMcpToolProvider } from '../mcp/providers/data-explorer-provider';

const L = DataExplorerLanguage;
const V1 = '/api/v1/qcli';
const MCP = '/api/qcli/mcp';
const ROOT_PASS = 'rootpass1';
const FILE = 'mcp-data-tools.json';
const COPY = path.join(__dirname, 'fixtures', FILE);
const SPEC = path.join(__dirname, '..', '..', '..', 'wt-dx-web-cli', 'docs', 'superpowers', 'specs', FILE);

const ALL_TOOLS = [
    'data_sources', 'data_schema', 'data_query', 'data_objects', 'data_describe', 'data_browse', 'data_count', 'data_explain',
    'data_relations', 'data_access', 'data_cancel', 'data_export',
    'data_saved_list', 'data_saved_get', 'data_saved_create', 'data_saved_update', 'data_saved_delete', 'data_saved_run',
];

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'full', description: 'Test db', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra };
}

function ok(columns: string[], rows: unknown[][]): DataExplorerResult {
    return {
        success: true, source: 'full', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, executionTime: 1,
        columns, rows, rowCount: rows.length, truncated: false, error: null,
    };
}

// ── The fake provider (every optional member, a query with "slow" that waits for its signal) ──────────────────────

/** Armed by a test before it starts a slow request: resolves with the signal the provider was given. */
let slowWaiter: ((signal: AbortSignal | undefined) => void) | undefined;
const armSlow = () => new Promise<AbortSignal | undefined>((resolve) => (slowWaiter = resolve));
function slow(signal: AbortSignal | undefined): Promise<never> {
    slowWaiter?.(signal);
    slowWaiter = undefined;
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('driver aborted')), { once: true }));
}

const OBJECTS: DataExplorerObject[] = [
    { name: 'users', label: 'users', type: 'table' },
    { name: 'order items', label: 'order items', type: 'table' },
    { name: 'audit', label: 'audit', type: 'table' },
];

function fakeProvider(): IDataExplorerProvider {
    return {
        capabilities: { browse: 'page', browseSort: true, cancel: 'database' },
        async executeAsync(ctx) {
            if (ctx.query.includes('slow')) await slow(ctx.signal);
            return ok(['n'], [[1]]);
        },
        async getSchemaAsync() {
            return { source: 'full', tables: OBJECTS.map((o) => ({ name: o.name, type: o.type, columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }] })) };
        },
        async listObjectsAsync(request) {
            const q = (request.q ?? '').toLowerCase();
            const all = OBJECTS.filter((o) => o.name.toLowerCase().includes(q));
            const size = request.size ?? 50;
            const page = request.page ?? 1;
            return { items: all.slice((page - 1) * size, page * size), total: all.length };
        },
        async describeObjectAsync() {
            return {
                fields: [{ name: 'id', type: 'int', key: 'primary', nullable: false }, { name: 'email', type: 'text' }],
                indexes: [{ name: 'pk', fields: ['id'], unique: true, primary: true }],
                references: [],
                properties: [{ name: 'engine', value: 'fake' }],
            };
        },
        async browseObjectAsync(_object, request) {
            return { columns: ['id', 'email'], rows: [[1, 'a@x.test'], [2, 'b@x.test']], rowCount: 2, truncated: false, executionTime: 1, page: request.page ?? 1, size: request.size ?? 50, total: 2 };
        },
        async countObjectAsync() {
            return { count: 2, estimated: false };
        },
        async explainAsync(ctx) {
            if (ctx.query.includes('slow')) await slow(ctx.signal);
            return { format: 'tree', plan: { label: 'Seq Scan', detail: 'on users', children: [] }, raw: { node: 'Seq Scan' } };
        },
        async exportRowsAsync(ctx, onRows) {
            if (ctx.query.includes('slow')) await slow(ctx.signal);
            if (ctx.query.includes('many')) {
                for (let start = 1; start <= 10; start += 4) {
                    await onRows(['n'], Array.from({ length: Math.min(4, 11 - start) }, (_, i) => [start + i]));
                }
                return;
            }
            await onRows(['n'], [[1], [2]]);
        },
    };
}

/** A provider that records the parameters of every statement, explain and export it is given. */
const seenParameters: { via: string; parameters: Record<string, unknown> | undefined }[] = [];
function recordingProvider(): IDataExplorerProvider {
    return {
        capabilities: { browse: 'page', cancel: 'database', parameters: true },
        async executeAsync(ctx) {
            seenParameters.push({ via: 'execute', parameters: ctx.parameters });
            return ok(['n'], [[1]]);
        },
        async explainAsync(ctx) {
            seenParameters.push({ via: 'explain', parameters: ctx.parameters });
            return { format: 'text', text: 'plan', raw: 'plan' };
        },
        async exportRowsAsync(ctx, onRows) {
            seenParameters.push({ via: 'export', parameters: ctx.parameters });
            await onRows(['n'], [[1]]);
        },
    };
}

// ── The server ──────────────────────────────────────────────────────

let dir: string;
let sqlite: IDataExplorerProvider;
let cli: CliServerResult;
let users: UsersPluginResult;
let app: express.Express;
let root: string;
const audit = new InMemoryAuditStore();
const tokens: Record<string, string> = {};
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const as = (name: string) => bearer(tokens[name]);

async function login(name: string, password: string): Promise<string> {
    const res = await request(app).post(`${V1}/sessions`).send({ username: name, password });
    expect(res.status).toBe(201);
    return res.body.token as string;
}

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-dx-mcp-'));
    const file = path.join(dir, 'data.db');
    const db = new Database(file);
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('a'), ('b'), ('c');");
    db.close();
    sqlite = new SqlDataExplorerProvider({ type: 'sqlite', filename: file });

    cli = createCliServer({
        mcp: true,
        configure: (b) => {
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'full', exportPermissions: ['data:export'] }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'capped', exportMaxRows: 5 }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'restricted', allowedObjects: ['users'] }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'billing', requiredPermissions: ['data:billing'] }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'limited', rateLimit: { maxQueries: 2, windowSeconds: 60 } }));
            b.addDataExplorerProvider(recordingProvider(), opts({ name: 'typed', dialect: 'postgres' }));
            b.addDataExplorerProvider(sqlite, opts({ name: 'lite', description: 'SQLite', readOnly: false }));
            b.pluginServices.set('data-explorer.saved-queries', new MemorySavedQueryStore());
        },
    });
    users = new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setProtectServer(true).setAuditStore(audit).build(() => {});
    await users.ready;
    cli.mountPlugin(users);
    app = cli.app;

    root = await login('root', ROOT_PASS);
    const group = (name: string, permissions: string[]) => request(app).post(`${V1}/groups`).set(bearer(root)).send({ name, permissions }).expect(201);
    // commands:execute lets a caller reach the MCP endpoint at all
    await group('queriers', ['data:query', 'commands:execute']);
    await group('managers', ['data:query', 'data:manage', 'commands:execute']);
    await group('exporters', ['data:query', 'data:export', 'commands:execute']);
    await group('nodata', ['data:billing', 'commands:execute']);
    for (const [name, groupName] of [['querier', 'queriers'], ['other', 'queriers'], ['manager', 'managers'], ['exporter', 'exporters'], ['nodata', 'nodata']]) {
        await request(app).post(`${V1}/users`).set(bearer(root)).send({ name, email: `${name}@x.io`, password: `${name}-pass1`, groups: [groupName] }).expect(201);
        tokens[name] = await login(name, `${name}-pass1`);
    }
});

afterAll(async () => {
    cli?.eventSocketManager.dispose();
    cli?.logSocketManager.dispose();
    users?.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
});

// ── Helpers ─────────────────────────────────────────────────────────

let rpcId = 1;
const rpc = (method: string, params: unknown, who = 'querier') =>
    request(app)
        .post(MCP)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .set(as(who))
        .send(JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }));
/** The whole JSON-RPC answer of a tool call (a protocol error is in `error`). */
const tool = async (name: string, args: object, who = 'querier'): Promise<any> => (await rpc('tools/call', { name, arguments: args }, who).expect(200)).body;
/** The `result` of a tool call (a protocol error fails the test). */
async function call(name: string, args: object, who = 'querier'): Promise<any> {
    const answer = await tool(name, args, who);
    expect(answer.result, JSON.stringify(answer)).toBeDefined();
    return answer.result;
}
const listed = async (who = 'manager'): Promise<any[]> => (await rpc('tools/list', {}, who).expect(200)).body.result.tools;
function errorOf(result: any): any {
    expect(result.isError, JSON.stringify(result)).toBe(true);
    return result.structuredContent;
}

// ── The list ────────────────────────────────────────────────────────

describe('the tool list', () => {
    it('lists every tool for a caller with data:query', async () => {
        expect((await listed()).map((t) => t.name).filter((n) => n.startsWith('data_'))).toEqual(ALL_TOOLS);
    });

    it('hides every tool from a caller without data:query and refuses the call', async () => {
        expect((await listed('nodata')).filter((t) => t.name.startsWith('data_'))).toEqual([]);
        for (const name of ALL_TOOLS) {
            const refused = await tool(name, { source: 'full', query: 'SELECT 1', object: 'users', id: 'x', requestId: 'r', name: 'n', version: 1 }, 'nodata');
            expect(refused.error?.code, name).toBe(-32602);
        }
    });

    it('marks the reads and the tools that can change data in the annotations', async () => {
        const byName = Object.fromEntries((await listed()).map((t) => [t.name, t]));
        for (const name of ['data_sources', 'data_schema', 'data_objects', 'data_describe', 'data_browse', 'data_count', 'data_explain', 'data_relations', 'data_access', 'data_export', 'data_saved_list', 'data_saved_get']) {
            expect(byName[name].annotations, name).toEqual({ readOnlyHint: true });
        }
        for (const name of ['data_query', 'data_saved_run', 'data_saved_update', 'data_saved_delete']) expect(byName[name].annotations, name).toEqual({ destructiveHint: true });
        expect(byName.data_cancel.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
        expect(byName.data_saved_create.annotations).toBeUndefined();
    });

    it('describes every tool and every property', async () => {
        for (const t of (await listed()).filter((x) => x.name.startsWith('data_'))) {
            expect(t.description.length, t.name).toBeGreaterThan(40);
            expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
            for (const [prop, spec] of Object.entries<any>(t.inputSchema.properties)) {
                expect((spec.description ?? '').length > 20 || prop === 'field' || prop === 'descending', `${t.name}.${prop}`).toBe(true);
            }
        }
    });

    it('matches the shared definition mcp-data-tools.json (names, descriptions, annotations, input schemas)', async () => {
        const tools = (await listed()).filter((t) => t.name.startsWith('data_'));
        const current = tools.map((t) => ({ name: t.name, description: t.description, annotations: t.annotations ?? null, inputSchema: t.inputSchema }));
        const shared = JSON.parse(fs.readFileSync(COPY, 'utf8'));
        expect(shared.tools.length).toBe(18);
        expect(current).toEqual(shared.tools);
    });

    it.skipIf(!fs.existsSync(SPEC))('the fixture is byte-identical to the spec file', () => {
        expect(fs.readFileSync(COPY, 'utf8')).toBe(fs.readFileSync(SPEC, 'utf8'));
    });

    it('offers the saved query tools only while the server keeps saved queries', () => {
        const registry = new DataExplorerRegistry();
        registry.register(fakeProvider(), opts({ name: 'full' }));
        const executor = new DataExplorerExecutor(registry);
        const without = new DataExplorerMcpToolProvider(registry, executor).getTools().map((t) => t.name);
        expect(without).toEqual(ALL_TOOLS.filter((n) => !n.startsWith('data_saved_')));
        let store: MemorySavedQueryStore | undefined;
        const kept = new DataExplorerMcpToolProvider(registry, executor, undefined, { store: () => store });
        expect(kept.getTools().map((t) => t.name)).toEqual(without);
        // the store is read on every call: the tools appear when it does
        store = new MemorySavedQueryStore();
        expect(kept.getTools().map((t) => t.name)).toEqual(ALL_TOOLS);
    });
});

// ── Sources and schema ──────────────────────────────────────────────

describe('data_sources and data_schema', () => {
    it('lists kind, terms and capabilities of the sources the caller may use', async () => {
        const result = await call('data_sources', {});
        const sources = Object.fromEntries(result.structuredContent.sources.map((s: any) => [s.name, s]));
        expect(Object.keys(sources).sort()).toEqual(['capped', 'full', 'limited', 'lite', 'restricted', 'typed']);
        expect(sources.full.kind).toBe('relational');
        expect(sources.full.terms.object).toBeTruthy();
        expect(sources.full.capabilities.browse).toBe('page');
        expect(sources.full.capabilities.savedQueries).toBe(true);
        expect(sources.lite.readOnly).toBe(false);
        expect(sources.full.readOnly).toBe(true);
    });

    it('marks manageSavedQueries only for a manager', async () => {
        for (const [who, expected] of [['querier', false], ['manager', true]] as const) {
            const sources = Object.fromEntries((await call('data_sources', {}, who)).structuredContent.sources.map((s: any) => [s.name, s]));
            expect(sources.full.capabilities.manageSavedQueries, who).toBe(expected);
        }
    });

    it('lists the tables and refuses an unknown or forbidden source with a code', async () => {
        const schema = await call('data_schema', { source: 'restricted' });
        expect(schema.structuredContent.tables.map((t: any) => t.name)).toEqual(['users']);
        const failed = errorOf(await call('data_schema', { source: 'zzz' }));
        expect(failed.errorCode).toBe('unknown_source');
        expect(failed.error).toContain('zzz');
        expect(errorOf(await call('data_schema', { source: 'billing' })).errorCode).toBe('forbidden');
    });
});

// ── data_query and the confirmation flow ────────────────────────────

describe('data_query', () => {
    it('runs a read and answers the REST answer as structured content', async () => {
        const result = await call('data_query', { source: 'lite', query: 'SELECT id, body FROM notes ORDER BY id', parameters: {} });
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toMatchObject({ success: true, source: 'lite', columns: ['id', 'body'], rowCount: 3, truncated: false });
        expect(result.structuredContent.rows[0]).toEqual([1, 'a']);
        expect(result.content[0].text).toContain('id | body');
        expect(result.content[0].text).toContain('(3 rows)');
    });

    it('binds named parameters', async () => {
        const data = (await call('data_query', { source: 'lite', query: 'SELECT body FROM notes WHERE id = @id', parameters: { id: 2 } })).structuredContent;
        expect(data.rows).toEqual([['b']]);
    });

    it('answers a failure as a tool error with the code', async () => {
        const failed = errorOf(await call('data_query', { source: 'zzz', query: 'SELECT 1' }));
        expect(failed).toMatchObject({ errorCode: 'unknown_source', success: false });
        expect(errorOf(await call('data_query', { source: 'billing', query: 'SELECT 1' })).errorCode).toBe('forbidden');
        expect(errorOf(await call('data_query', { source: 'full', query: 'DELETE FROM users' })).errorCode).toBe('read_only');
        expect(errorOf(await call('data_query', { source: 'lite', query: 'SELECT @nope', parameters: { other: 1 } })).errorCode).toBe('missing_parameter');
    });

    it('does not run a write without confirmed: true; the first call says what it would change', async () => {
        const first = await call('data_query', { source: 'lite', query: 'DELETE FROM notes WHERE id = 3' });
        expect(first.isError).toBe(false);
        const data = first.structuredContent;
        expect(data).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        expect(data.confirmation.statements[0]).toMatchObject({ object: 'notes', estimatedRows: 1 });
        expect(first.content[0].text.startsWith('NOT EXECUTED')).toBe(true);
        // nothing ran
        expect((await call('data_query', { source: 'lite', query: 'SELECT count(*) FROM notes' })).structuredContent.rows).toEqual([[3]]);
    });

    it('runs the write only with the token of its first answer, and refuses a confirmed that is not a boolean', async () => {
        const insert = "INSERT INTO notes (body) VALUES ('d')";
        const refused = await tool('data_query', { source: 'lite', query: insert, confirmed: 'yes' });
        expect(refused.error.code).toBe(-32602);
        const badToken = await tool('data_query', { source: 'lite', query: insert, confirmationToken: 5 });
        expect(badToken.error.code).toBe(-32602);
        const asked = await call('data_query', { source: 'lite', query: insert });
        expect(asked.isError).toBe(false);
        expect(asked.structuredContent).toMatchObject({ success: false, errorCode: 'confirmation_required', confirmation: { token: expect.any(String) } });
        expect(asked.content[0].text).toContain(asked.structuredContent.confirmation.token);
        const done = await call('data_query', { source: 'lite', query: insert, confirmationToken: asked.structuredContent.confirmation.token });
        expect(done.isError).toBe(false);
        expect(done.structuredContent).toMatchObject({ success: true, affectedRows: 1 });
        const second = await call('data_query', { source: 'lite', query: "DELETE FROM notes WHERE body = 'd'" });
        const removed = await call('data_query', { source: 'lite', query: "DELETE FROM notes WHERE body = 'd'", confirmationToken: second.structuredContent.confirmation.token });
        expect(removed.structuredContent.affectedRows).toBe(1);
    });

    it('ignores confirmed: true on a first call and asks with a fresh token (the old clients loop visibly)', async () => {
        const first = await call('data_query', { source: 'lite', query: "DELETE FROM notes WHERE id = 1", confirmed: true });
        expect(first.structuredContent).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        expect(first.structuredContent.confirmation.token).toEqual(expect.any(String));
        const count = await call('data_query', { source: 'lite', query: 'SELECT count(*) FROM notes' });
        expect(count.structuredContent.rows).toEqual([[3]]);
    });

    it('asks for a script that holds a write, and runs one statement or all of a script', async () => {
        const asked = await call('data_query', { source: 'lite', query: "SELECT 1; DELETE FROM notes WHERE id = 3" });
        expect(asked.structuredContent.errorCode).toBe('confirmation_required');
        const script = 'SELECT 1 AS a; SELECT 2 AS b';
        const both = (await call('data_query', { source: 'lite', query: script })).structuredContent;
        expect(both.results.map((r: any) => r.columns)).toEqual([['a'], ['b']]);
        const second = (await call('data_query', { source: 'lite', query: script, statement: 1 })).structuredContent;
        expect(second.columns).toEqual(['b']);
        expect(errorOf(await call('data_query', { source: 'lite', query: script, statement: 5 })).errorCode).toBe('not_supported');
        expect(errorOf(await call('data_query', { source: 'lite', query: script, statement: -1 })).errorCode).toBe('invalid_argument');
    });

    it('marks the answer truncated at the row cap', async () => {
        const capped = await call('data_query', { source: 'lite', query: 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 5000) SELECT x FROM n' });
        const data = capped.structuredContent;
        expect(data.truncated).toBe(true);
        expect(data.rowCount).toBe(data.rows.length);
        expect(data.rowCount).toBeLessThanOrEqual(1000);
    });

    it('refuses a bad input before it runs', async () => {
        for (const args of [{ source: 'lite' }, { query: 'SELECT 1' }, { source: 'lite', query: 'SELECT 1', extra: 1 }, { source: 3, query: 'SELECT 1' }]) {
            expect((await tool('data_query', args)).error?.code, JSON.stringify(args)).toBe(-32602);
        }
        expect((await tool('data_query', { source: 'lite', query: 'SELECT 1', confirmed: 'yes' })).error.code).toBe(-32602);
        expect((await tool('data_query', { source: 'lite', query: 'SELECT 1', statement: 1.5 })).error.code).toBe(-32602);
        expect(errorOf(await call('data_query', { source: 'lite', query: 'SELECT 1', requestId: 'x'.repeat(129) })).errorCode).toBe('invalid_argument');
    });

    it('keeps a big integer as a string', async () => {
        const data = (await call('data_query', { source: 'lite', query: 'SELECT 9007199254740993 AS big' })).structuredContent;
        expect(JSON.stringify(data.rows)).toContain('9007199254740993');
        expect(data.rows[0][0]).toBe('9007199254740993');
    });

    it('counts against the source rate limit, as the route does', async () => {
        for (let i = 0; i < 2; i++) expect((await call('data_query', { source: 'limited', query: 'SELECT 1' })).isError).toBe(false);
        expect(errorOf(await call('data_query', { source: 'limited', query: 'SELECT 1' })).errorCode).toBe('rate_limited');
    });

    it('writes the audit entry of the run', async () => {
        await call('data_query', { source: 'lite', query: 'SELECT 7331' });
        const entry = (await audit.getEntries()).find((e) => e.event === 'data_query' && (e.metadata as any)?.query === 'SELECT 7331');
        expect(entry).toMatchObject({ username: 'querier', details: 'lite', metadata: { source: 'lite', success: true } });
    });
});

// ── Objects, describe, browse, count, explain ───────────────────────

describe('the structured reads', () => {
    it('answer the REST answers', async () => {
        const objects = (await call('data_objects', { source: 'full', size: 2 })).structuredContent;
        expect(objects).toMatchObject({ source: 'full', total: 3 });
        expect(objects.items).toHaveLength(2);
        expect((await call('data_objects', { source: 'full', q: 'aud' })).structuredContent.items.map((o: any) => o.name)).toEqual(['audit']);
        expect((await call('data_describe', { source: 'full', object: 'users' })).structuredContent.fields).toHaveLength(2);
        expect((await call('data_browse', { source: 'full', object: 'users', sort: { field: 'id', descending: true }, page: 1, size: 10 })).structuredContent).toMatchObject({ rowCount: 2 });
        expect((await call('data_count', { source: 'full', object: 'users' })).structuredContent).toEqual({ source: 'full', object: 'users', count: 2, estimated: false });
        expect((await call('data_explain', { source: 'full', query: 'SELECT 1' })).structuredContent).toMatchObject({ format: 'tree', plan: { label: 'Seq Scan' } });
    });

    it('carry the code of each failure', async () => {
        expect(errorOf(await call('data_objects', { source: 'zzz' })).errorCode).toBe('unknown_source');
        expect(errorOf(await call('data_objects', { source: 'billing' })).errorCode).toBe('forbidden');
        expect(['unknown_object', 'not_found', 'forbidden']).toContain(errorOf(await call('data_describe', { source: 'restricted', object: 'audit' })).errorCode);
        expect(['unknown_object', 'not_found']).toContain(errorOf(await call('data_browse', { source: 'full', object: 'nope' })).errorCode);
        expect(errorOf(await call('data_count', { source: 'full', object: 'a b' })).error).toBeTruthy();
        expect(errorOf(await call('data_explain', { source: 'full', query: 'DELETE FROM users' })).errorCode).toBe('read_only');
    });

    it('refuse a page and size outside the range', async () => {
        expect(errorOf(await call('data_objects', { source: 'full', size: 1000 })).errorCode).toBe('invalid_argument');
        expect(errorOf(await call('data_browse', { source: 'full', object: 'users', page: 0 })).errorCode).toBe('invalid_argument');
        expect(errorOf(await call('data_browse', { source: 'full', object: 'users', sort: { field: '' } })).errorCode).toBe('invalid_argument');
        expect(errorOf(await call('data_browse', { source: 'full', object: 'users', requestId: 'x'.repeat(129) })).errorCode).toBe('invalid_argument');
    });
});

// ── Relations and access ────────────────────────────────────────────

describe('data_relations and data_access', () => {
    it('answers the tables of a SQLite source, their foreign keys and the total', async () => {
        const data = (await call('data_relations', { source: 'lite', q: 'notes', limit: 10 })).structuredContent;
        expect(data).toMatchObject({ source: 'lite', truncated: false, total: 1, relations: [] });
        expect(data.objects.map((o: any) => o.name)).toEqual(['notes']);
    });

    it('fails with a code where the source cannot', async () => {
        expect(errorOf(await call('data_relations', { source: 'full' })).errorCode).toBe('not_supported');
        expect(errorOf(await call('data_access', { source: 'full' })).errorCode).toBe('not_supported');
        expect(errorOf(await call('data_relations', { source: 'lite', limit: 501 })).errorCode).toBe('invalid_argument');
        expect(errorOf(await call('data_relations', { source: 'billing' })).errorCode).toBe('forbidden');
    });

    it('shows grants and roles only to a caller with data:manage', async () => {
        const plain = (await call('data_access', { source: 'lite', refresh: true })).structuredContent;
        expect(plain).toMatchObject({ source: 'lite', summary: { read: 'all' } });
        expect(plain).not.toHaveProperty('grants');
        expect(plain).not.toHaveProperty('roles');
        // SQLite has no grants to hide
        expect(plain).not.toHaveProperty('grantsHidden');
        const manager = (await call('data_access', { source: 'lite', refresh: true }, 'manager')).structuredContent;
        expect(manager.objects.total).toBeGreaterThanOrEqual(1);
    });
});

// ── Cancel ──────────────────────────────────────────────────────────

describe('data_cancel', () => {
    it('stops a running request by its id', async () => {
        const started = armSlow();
        const running = tool('data_query', { source: 'full', query: "SELECT 'slow'", requestId: 'mcp-run-1' });
        await started;
        const stopped = await call('data_cancel', { requestId: 'mcp-run-1' });
        expect(stopped.isError).toBe(false);
        expect(stopped.structuredContent).toEqual({ cancelled: true, requestId: 'mcp-run-1' });
        const finished = (await running).result;
        expect(finished.isError).toBe(true);
        expect(finished.structuredContent.errorCode).toBe('cancelled');
    });

    it('does not find an unknown id or another caller\'s id', async () => {
        expect(errorOf(await call('data_cancel', { requestId: 'nothing' })).errorCode).toBe('not_found');
        const started = armSlow();
        const running = tool('data_query', { source: 'full', query: "SELECT 'slow'", requestId: 'mcp-run-2' }, 'other');
        const signal = await started;
        expect(errorOf(await call('data_cancel', { requestId: 'mcp-run-2' })).errorCode).toBe('not_found');
        expect((await call('data_cancel', { requestId: 'mcp-run-2' }, 'other')).isError).toBe(false);
        await running;
        expect(signal?.aborted).toBe(true);
    });

    it('refuses a second run with the same id while the first goes on', async () => {
        const started = armSlow();
        const running = tool('data_query', { source: 'full', query: "SELECT 'slow'", requestId: 'mcp-run-3' });
        await started;
        expect(errorOf(await call('data_query', { source: 'full', query: 'SELECT 1', requestId: 'mcp-run-3' })).errorCode).toBe('duplicate_request');
        await call('data_cancel', { requestId: 'mcp-run-3' });
        await running;
    });
});

// ── Export ──────────────────────────────────────────────────────────

describe('data_export', () => {
    it('returns the rows as text in each format', async () => {
        const csv = await call('data_export', { source: 'lite', query: 'SELECT id, body FROM notes ORDER BY id' }, 'exporter');
        // the export permission of "lite" is none, so any caller with data:query may export
        expect(csv.content[0].text).toBe('id,body\r\n1,a\r\n2,b\r\n3,c\r\n');
        expect(csv.structuredContent).toMatchObject({ source: 'lite', format: 'csv', rows: 3, truncated: false, maxRows: 1000 });
        const asJson = await call('data_export', { source: 'lite', query: 'SELECT id FROM notes ORDER BY id', format: 'json' });
        expect(JSON.parse(asJson.content[0].text)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
        const nd = await call('data_export', { source: 'lite', object: 'notes', format: 'ndjson' });
        expect(nd.content[0].text.trim().split('\n').map((line: string) => JSON.parse(line).body)).toEqual(['a', 'b', 'c']);
    });

    it('stops at maxRows and says so', async () => {
        const cut = await call('data_export', { source: 'lite', query: 'SELECT id FROM notes ORDER BY id', maxRows: 2, format: 'ndjson' });
        expect(cut.content[0].text).toBe('{"id":1}\n{"id":2}\n');
        expect(cut.structuredContent).toMatchObject({ rows: 2, truncated: true, maxRows: 2 });
        const exact = await call('data_export', { source: 'lite', query: 'SELECT id FROM notes', maxRows: 3 });
        expect(exact.structuredContent.truncated).toBe(false);
    });

    it('applies the source export limit', async () => {
        const capped = await call('data_export', { source: 'capped', query: "SELECT 'many'", format: 'ndjson' });
        expect(capped.structuredContent).toMatchObject({ rows: 5, truncated: true });
    });

    it('needs the source export permission and a query that reads', async () => {
        expect(errorOf(await call('data_export', { source: 'full', query: 'SELECT 1' })).errorCode).toBe('forbidden');
        expect((await call('data_export', { source: 'full', query: 'SELECT 1' }, 'exporter')).isError).toBe(false);
        expect(errorOf(await call('data_export', { source: 'lite', query: 'DELETE FROM notes' })).errorCode).toBe('not_supported');
    });

    it('refuses a bad input with a code', async () => {
        expect(errorOf(await call('data_export', { source: 'lite' })).errorCode).toBe('invalid_argument');
        expect(errorOf(await call('data_export', { source: 'lite', query: 'SELECT 1', object: 'notes' })).errorCode).toBe('invalid_argument');
        expect(errorOf(await call('data_export', { source: 'lite', query: 'SELECT 1', maxRows: 0 })).errorCode).toBe('invalid_argument');
        expect((await tool('data_export', { source: 'lite', query: 'SELECT 1', format: 'xml' })).error?.code).toBe(-32602);
        expect(errorOf(await call('data_export', { source: 'zzz', query: 'SELECT 1' })).errorCode).toBe('unknown_source');
    });

    it('can be stopped by data_cancel while it runs', async () => {
        const started = armSlow();
        const running = tool('data_export', { source: 'full', query: "SELECT 'slow'", requestId: 'mcp-export-1' }, 'exporter');
        await started;
        expect((await call('data_cancel', { requestId: 'mcp-export-1' }, 'exporter')).isError).toBe(false);
        expect((await running).result.isError).toBe(true);
    });
});

// ── Saved queries ───────────────────────────────────────────────────

describe('saved queries', () => {
    const create = async (who = 'querier', over: Record<string, unknown> = {}): Promise<any> => {
        const body = { name: 'all notes', source: 'lite', query: 'SELECT body FROM notes WHERE id > @min ORDER BY id', parameters: { min: 1 }, ...over };
        const result = await call('data_saved_create', body, who);
        expect(result.isError, JSON.stringify(result)).toBe(false);
        return result.structuredContent;
    };

    it('creates, gets, lists and deletes a query', async () => {
        const made = await create();
        expect(made).toMatchObject({ name: 'all notes', source: 'lite', language: 'sql', shared: false, version: 1 });
        expect((await call('data_saved_get', { id: made.id })).structuredContent).toEqual(made);
        const found = (await call('data_saved_list', { scope: 'mine', q: 'notes' })).structuredContent;
        expect(found.total).toBeGreaterThanOrEqual(1);
        expect(found.items.map((q: any) => q.id)).toContain(made.id);
        expect((await call('data_saved_delete', { id: made.id })).structuredContent).toEqual({ deleted: true, id: made.id });
        expect(errorOf(await call('data_saved_get', { id: made.id })).status).toBe(404);
    });

    it('keeps a private query from another caller, and a shared one needs data:manage', async () => {
        const mine = await create('querier', { name: 'mine only' });
        expect(errorOf(await call('data_saved_get', { id: mine.id }, 'other')).error).toBe('Unknown saved query.');
        expect((await call('data_saved_list', {}, 'other')).structuredContent.items.map((q: any) => q.id)).not.toContain(mine.id);
        expect(errorOf(await call('data_saved_create', { name: 'team', source: 'lite', query: 'SELECT 1', shared: true })).errorCode).toBe('forbidden');
        const shared = await create('manager', { name: 'team', shared: true });
        expect(shared.shared).toBe(true);
        expect((await call('data_saved_get', { id: shared.id }, 'other')).isError).toBe(false);
        expect(errorOf(await call('data_saved_delete', { id: shared.id }, 'other')).errorCode).toBe('forbidden');
        expect(errorOf(await call('data_saved_update', { id: shared.id, version: 1, name: 'x', query: 'SELECT 1', source: 'lite' }, 'other')).errorCode).toBe('forbidden');
        await call('data_saved_delete', { id: shared.id }, 'manager');
        await call('data_saved_delete', { id: mine.id });
    });

    it('checks the version on an update and answers the current query on a conflict', async () => {
        const made = await create('querier', { name: 'versioned' });
        const updated = await call('data_saved_update', { id: made.id, name: made.name, query: made.query, source: made.source, version: 1, description: 'now with a description' });
        expect(updated.structuredContent).toMatchObject({ version: 2, description: 'now with a description' });
        const conflict = errorOf(await call('data_saved_update', { id: made.id, version: 1, name: 'stale', query: 'SELECT 1', source: 'lite' }));
        expect(conflict.errorCode).toBe('version_conflict');
        expect(conflict.current.version).toBe(2);
        await call('data_saved_delete', { id: made.id });
    });

    it('refuses a bad input and a source the caller may not use', async () => {
        expect(errorOf(await call('data_saved_create', { name: 'x', query: 'SELECT 1', source: 'billing' })).status).toBe(400);
        expect(errorOf(await call('data_saved_create', { name: 'x', query: 'SELECT 1', source: null })).status).toBe(400);
        expect((await tool('data_saved_list', { scope: 'everything' })).error?.code).toBe(-32602);
        expect(errorOf(await call('data_saved_list', { size: 500 })).errorCode).toBe('invalid_argument');
    });

    it('runs a query by id or by name with parameter values', async () => {
        const made = await create('querier', { name: 'run me' });
        expect((await call('data_saved_run', { id: made.id })).structuredContent.rows).toEqual([['b'], ['c']]);
        expect((await call('data_saved_run', { name: 'RUN ME', parameters: { min: 2 } })).structuredContent.rows).toEqual([['c']]);
        expect(errorOf(await call('data_saved_run', { name: 'no such query' })).status).toBe(404);
        expect(errorOf(await call('data_saved_run', {})).errorCode).toBe('invalid_argument');
        expect(errorOf(await call('data_saved_run', { id: made.id, name: 'run me' })).errorCode).toBe('invalid_argument');
        await call('data_saved_delete', { id: made.id });
    });

    it('treats a name two queries share as ambiguous unless one is the caller\'s own', async () => {
        const mine = await create('other', { name: 'twin' });
        const theirs = await create('manager', { name: 'twin', shared: true, query: "SELECT 'shared'", parameters: undefined });
        // the caller's own query wins over a shared one with the same name; a caller with no own one runs the shared one
        expect((await call('data_saved_run', { name: 'twin' }, 'other')).structuredContent.rows).toEqual([['b'], ['c']]);
        expect((await call('data_saved_run', { name: 'twin' }, 'querier')).structuredContent.rows).toEqual([['shared']]);
        const again = await create('other', { name: 'twin' });
        expect(errorOf(await call('data_saved_run', { name: 'twin' }, 'other')).errorCode).toBe('ambiguous_name');
        for (const [made, who] of [[mine, 'other'], [again, 'other'], [theirs, 'manager']] as const) await call('data_saved_delete', { id: made.id }, who);
    });

    it('does not run a saved write without confirmed: true', async () => {
        const made = await create('querier', { name: 'remove one', query: 'DELETE FROM notes WHERE id = @id', parameters: { id: 3 } });
        const first = await call('data_saved_run', { id: made.id });
        expect(first.isError).toBe(false);
        expect(first.structuredContent.errorCode).toBe('confirmation_required');
        expect((await call('data_query', { source: 'lite', query: 'SELECT count(*) FROM notes' })).structuredContent.rows).toEqual([[3]]);
        await call('data_saved_delete', { id: made.id });
    });

    it('needs a source for a query that has none and runs under the caller\'s permissions', async () => {
        const anywhere = await create('querier', { name: 'anywhere', source: null, language: 'sql', query: 'SELECT 1 AS one', parameters: undefined });
        expect(errorOf(await call('data_saved_run', { id: anywhere.id })).errorCode).toBe('invalid_argument');
        expect((await call('data_saved_run', { id: anywhere.id, source: 'lite' })).structuredContent.rows).toEqual([[1]]);
        expect(errorOf(await call('data_saved_run', { id: anywhere.id, source: 'billing' })).errorCode).toBe('forbidden');
        await call('data_saved_delete', { id: anywhere.id });
    });
});


// ── parameterTypes: exact 64-bit integers and decimals ─────────────

describe('parameterTypes on the data tools', () => {
    const BIG = '9007199254740993';
    const DEC = '12345678901234567890.12';
    const params = { big: BIG, dec: DEC };
    const types = { big: 'integer', dec: 'decimal' };
    const exact = (p: Record<string, any> | undefined) => ({ big: [p?.big?.constructor?.name, p?.big?.text], dec: [p?.dec?.constructor?.name, p?.dec?.text] });
    const EXPECTED = { big: ['ExactNumeric', BIG], dec: ['ExactNumeric', DEC] };

    it('every tool that takes parameters also takes parameterTypes', async () => {
        for (const t of (await listed()).filter((x) => x.name.startsWith('data_') && x.inputSchema.properties.parameters && x.name !== 'data_saved_create' && x.name !== 'data_saved_update')) {
            expect(t.inputSchema.properties.parameterTypes, t.name).toMatchObject({ type: 'object' });
        }
    });

    it('data_query binds the numbers exactly', async () => {
        seenParameters.length = 0;
        const result = await call('data_query', { source: 'typed', query: 'SELECT * FROM t WHERE a = @big AND b = @dec', parameters: params, parameterTypes: types });
        expect(result.isError).toBeFalsy();
        expect(seenParameters.map((x) => [x.via, exact(x.parameters)])).toEqual([['execute', EXPECTED]]);
    });

    it('without parameterTypes the string stays text', async () => {
        seenParameters.length = 0;
        await call('data_query', { source: 'typed', query: 'SELECT @big', parameters: { big: BIG } });
        expect(seenParameters[0].parameters).toEqual({ big: BIG });
    });

    it('data_explain and data_export bind them exactly', async () => {
        seenParameters.length = 0;
        expect((await call('data_explain', { source: 'typed', query: 'SELECT * FROM t WHERE a = @big AND b = @dec', parameters: params, parameterTypes: types })).isError).toBeFalsy();
        expect((await call('data_export', { source: 'typed', query: 'SELECT * FROM t WHERE a = @big AND b = @dec', parameters: params, parameterTypes: types })).isError).toBeFalsy();
        expect(seenParameters.map((x) => [x.via, exact(x.parameters)])).toEqual([['explain', EXPECTED], ['export', EXPECTED]]);
    });

    it('data_saved_run binds them exactly', async () => {
        const created = await call('data_saved_create', { name: 'typed run', source: 'typed', language: 'sql', query: 'SELECT * FROM t WHERE a = @big AND b = @dec' }, 'manager');
        const id = created.structuredContent.id ?? created.structuredContent.query?.id;
        seenParameters.length = 0;
        const result = await call('data_saved_run', { id, parameters: params, parameterTypes: types }, 'manager');
        expect(result.isError, JSON.stringify(result)).toBeFalsy();
        expect(seenParameters.map((x) => [x.via, exact(x.parameters)])).toEqual([['execute', EXPECTED]]);
    });

    it('refuses a bad literal as invalid_parameter and an unknown type as an invalid argument, running nothing', async () => {
        seenParameters.length = 0;
        const bad = errorOf(await call('data_query', { source: 'typed', query: 'SELECT @big', parameters: { big: '12x' }, parameterTypes: { big: 'integer' } }));
        expect(bad.errorCode).toBe('invalid_parameter');
        const unknown = errorOf(await call('data_query', { source: 'typed', query: 'SELECT @big', parameters: { big: '1' }, parameterTypes: { big: 'bigint' } }));
        expect(unknown.errorCode).toBe('invalid_argument');
        expect((await tool('data_export', { source: 'typed', query: 'SELECT @big', parameters: { big: '1' }, parameterTypes: [] })).error?.code).toBe(-32602);
        expect(seenParameters).toEqual([]);
    });
});
