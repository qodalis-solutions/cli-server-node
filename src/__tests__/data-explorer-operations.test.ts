/**
 * The data explorer executor's structured operations (objects, describe, browse, count, explain, export),
 * batches, write confirmation, running requests and capabilities (spec: web-cli
 * docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md). Fake providers record their calls.
 */
import { describe, it, expect, vi } from 'vitest';
import {
    DataExplorerAuditEntry,
    DataExplorerBrowseResult,
    DataExplorerCaller,
    DataExplorerExecutionContext,
    DataExplorerLanguage,
    DataExplorerObject,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    DataExplorerResult,
    DataExplorerResultSet,
    IDataExplorerProvider,
} from '@qodalis/cli-server-abstractions';

// The estimate of a write comes from the policy; one test replaces it to prove the executor checks the count query itself
const hooks = vi.hoisted(() => ({ estimate: undefined as undefined | ((...args: unknown[]) => unknown) }));
vi.mock('../../plugins/data-explorer/data-explorer-policy', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../plugins/data-explorer/data-explorer-policy')>();
    return {
        ...original,
        writeEstimateQuery: (...args: Parameters<typeof original.writeEstimateQuery>) =>
            hooks.estimate ? (hooks.estimate(...args) as ReturnType<typeof original.writeEstimateQuery>) : original.writeEstimateQuery(...args),
    };
});

import { confirmedRun } from './helpers/dx-confirm';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { DataExplorerRunningRequests } from '../../plugins/data-explorer/data-explorer-running';
import { capabilitiesOf, kindOf, termsOf } from '../../plugins/data-explorer/data-explorer-capabilities';
import { DataExplorerRateLimiter } from '../../plugins/data-explorer/data-explorer-policy';

const L = DataExplorerLanguage;

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'db', description: 'Test db', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra };
}

interface Call {
    op: string;
    [key: string]: unknown;
}

const USERS: DataExplorerObject = { name: 'users', label: 'users', type: 'table' };
const ORDER_ITEMS: DataExplorerObject = { name: 'order items', label: 'order items', type: 'table' };
const AUDIT: DataExplorerObject = { name: 'audit', label: 'audit', type: 'table' };
const SALES_ORDERS: DataExplorerObject = { name: 'sales.orders', namespace: 'sales', label: 'orders', type: 'table' };
const OBJECTS = [USERS, ORDER_ITEMS, AUDIT, SALES_ORDERS];

function set(statement: string, rows: unknown[][] = [[1]], extra: Partial<DataExplorerResultSet> = {}): DataExplorerResultSet {
    return { columns: ['n'], rows, rowCount: rows.length, truncated: false, executionTime: 1, statement, ...extra };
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

/** A provider that implements every optional member and records what it is asked. */
function fullProvider(calls: Call[], over: Partial<IDataExplorerProvider> & { onExecute?: (c: DataExplorerExecutionContext) => DataExplorerResult | Promise<DataExplorerResult> | undefined } = {}): IDataExplorerProvider {
    const { onExecute, ...rest } = over;
    const provider: IDataExplorerProvider = {
        capabilities: { browse: 'page', browseSort: true, cancel: 'database' },
        async executeAsync(ctx) {
            calls.push({ op: 'execute', query: ctx.query, readOnly: ctx.options.readOnly, maxRows: ctx.maxRows, optionMaxRows: ctx.options.maxRows });
            const custom = await onExecute?.(ctx);
            if (custom) return custom;
            if (/count/i.test(ctx.query)) return okResult({ rows: [[7]] });
            return okResult();
        },
        async listObjectsAsync(request) {
            calls.push({ op: 'list', ...request });
            const q = (request.q ?? '').toLowerCase();
            const items = OBJECTS.filter((o) => o.name.toLowerCase().includes(q));
            return { items, total: items.length };
        },
        async describeObjectAsync(object) {
            calls.push({ op: 'describe', object });
            return {
                fields: [
                    { name: 'id', type: 'int', key: 'primary' },
                    { name: 'email', type: 'text' },
                    { name: 'ssn', type: 'text' },
                ],
                indexes: [
                    { name: 'pk', fields: ['id'], unique: true, primary: true },
                    { name: 'ix_ssn', fields: ['ssn'], unique: false, primary: false },
                ],
                references: [],
                properties: [{ name: 'rows', value: '3' }],
            };
        },
        async browseObjectAsync(object, request, fields, ctx): Promise<DataExplorerBrowseResult> {
            calls.push({ op: 'browse', object, request, fields, maxRows: ctx.maxRows, signal: ctx.signal });
            const all = ['id', 'email', 'ssn'];
            const columns = fields ?? all;
            const row = columns.map((c) => ({ id: 1, email: 'a@x.test', ssn: '111-22' })[c as 'id']);
            return { columns, rows: [row], rowCount: 1, truncated: false, executionTime: 1, page: request.page, size: request.size ?? 50, total: 1 };
        },
        async countObjectAsync(object) {
            calls.push({ op: 'count', object });
            return { count: 3, estimated: false };
        },
        async explainAsync(ctx) {
            calls.push({ op: 'explain', query: ctx.query });
            return { format: 'text', text: 'Seq Scan', raw: 'Seq Scan' };
        },
        async executeBatchAsync(ctx, statements) {
            calls.push({ op: 'batch', statements, maxRows: ctx.maxRows, readOnly: ctx.options.readOnly !== false });
            const done: DataExplorerResultSet[] = [];
            for (const s of statements) {
                if (s.includes('FAIL')) throw Object.assign(new Error('boom'), { results: done });
                done.push(set(s, [[s]], { columns: ['s'] }));
            }
            return done;
        },
        async exportRowsAsync(ctx, onRows) {
            calls.push({ op: 'export', query: ctx.query, maxRows: ctx.maxRows });
            await onRows(['n'], [[1], [2]]);
            await onRows(['n'], [[3], [4]]);
        },
        ...rest,
    };
    return provider;
}

/** A provider that has only a schema. */
function schemaProvider(calls: Call[]): IDataExplorerProvider {
    return {
        async executeAsync(ctx) {
            calls.push({ op: 'execute', query: ctx.query });
            return okResult();
        },
        async getSchemaAsync() {
            calls.push({ op: 'schema' });
            return {
                source: 'db',
                tables: [
                    { name: 'users', type: 'table', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }, { name: 'email', type: 'text', nullable: true, primaryKey: false }, { name: 'ssn', type: 'text', nullable: true, primaryKey: false }] },
                    { name: 'audit', type: 'table', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }] },
                    { name: 'sales.orders', namespace: 'sales', type: 'table', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }] },
                    { name: 'v_users', type: 'view', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: false }] },
                ],
            };
        },
    };
}

/** A provider that can only execute a query. */
function executeOnlyProvider(calls: Call[]): IDataExplorerProvider {
    return {
        async executeAsync(ctx) {
            calls.push({ op: 'execute', query: ctx.query });
            return okResult();
        },
    };
}

function harness(provider: IDataExplorerProvider, extra: Partial<DataExplorerProviderOptions> = {}, rateLimiter?: DataExplorerRateLimiter) {
    const registry = new DataExplorerRegistry();
    registry.register(provider, opts(extra));
    const audits: DataExplorerAuditEntry[] = [];
    const executor = new DataExplorerExecutor(registry, { audit: () => async (entry) => void audits.push(entry), rateLimiter });
    return { registry, executor, audits };
}

const ALICE: DataExplorerCaller = { userId: 'alice', userName: 'Alice' };
const BOB: DataExplorerCaller = { userId: 'bob', userName: 'Bob' };
const only = (calls: Call[], op: string) => calls.filter((c) => c.op === op);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('kind, terms and capabilities', () => {
    it('derive kind and terms from the language unless the source sets them', () => {
        const table: [DataExplorerLanguage, string, string, string][] = [
            [L.Sql, 'relational', 'table', 'column'],
            [L.Json, 'document', 'collection', 'field'],
            [L.Shell, 'document', 'collection', 'field'],
            [L.Redis, 'keyvalue', 'key', 'field'],
            [L.Elasticsearch, 'search', 'index', 'field'],
            [L.Graphql, 'other', 'object', 'field'],
        ];
        for (const [language, kind, object, field] of table) {
            expect(kindOf(opts({ language }))).toBe(kind);
            expect(termsOf(opts({ language }))).toEqual({ object, field });
        }
        expect(kindOf(opts({ kind: 'search' }))).toBe('search');
    });

    it('names the namespace term "schema" for PostgreSQL and SQL Server only, and an explicit terms wins', () => {
        const sql = { language: L.Sql } as const;
        expect(termsOf(opts({ ...sql, dialect: 'postgres' }))).toEqual({ object: 'table', field: 'column', namespace: 'schema' });
        expect(termsOf(opts({ ...sql, dialect: 'mssql' }))).toEqual({ object: 'table', field: 'column', namespace: 'schema' });
        expect(termsOf(opts({ ...sql, dialect: 'mysql' }))).toEqual({ object: 'table', field: 'column' });
        expect(termsOf(opts({ ...sql, dialect: 'sqlite' }))).toEqual({ object: 'table', field: 'column' });
        expect(termsOf(opts({ ...sql, dialect: 'postgres', terms: { object: 'table', field: 'column' } }))).toEqual({ object: 'table', field: 'column' });
        expect(termsOf(opts({ language: L.Json, dialect: 'postgres' }))).toEqual({ object: 'collection', field: 'field' });
        expect(termsOf(opts({ terms: { object: 'index', field: 'field', namespace: 'database' } }))).toEqual({ object: 'index', field: 'field', namespace: 'database' });
    });

    it('says what each kind of provider can do', () => {
        const calls: Call[] = [];
        const extras = { savedQueries: true, manageSavedQueries: false };
        const full = capabilitiesOf({ provider: fullProvider(calls), options: opts() }, ALICE, extras);
        expect(full).toEqual({
            objects: true, describe: true, browse: 'page', browseSort: true, count: true, explain: true, cancel: 'database',
            multipleResults: true, parameters: true, export: true, savedQueries: true, manageSavedQueries: false,
            relations: false, access: false,
        });
        const schemaOnly = capabilitiesOf({ provider: schemaProvider(calls), options: opts() }, ALICE, extras);
        expect(schemaOnly).toMatchObject({ objects: true, describe: true, browse: false, browseSort: false, count: false, explain: false, cancel: 'request', multipleResults: false });
        const bare = capabilitiesOf({ provider: executeOnlyProvider(calls), options: opts({ language: L.Redis, exportPermissions: ['data:export'] }) }, { hasPermission: () => false }, extras);
        expect(bare).toMatchObject({ objects: false, describe: false, browse: false, parameters: false, export: false });
        expect(capabilitiesOf({ provider: fullProvider(calls, { capabilities: { browse: 'cursor', parameters: false } }), options: opts() }, ALICE, extras)).toMatchObject({ browse: 'cursor', browseSort: false, parameters: false });
    });

    it('getSources returns kind, terms, capabilities and maxRows', () => {
        const { registry } = harness(fullProvider([]), { maxRows: 250 });
        const [source] = registry.getSources(ALICE, { savedQueries: true, manageSavedQueries: true });
        expect(source).toMatchObject({ name: 'db', kind: 'relational', terms: { object: 'table', field: 'column' }, maxRows: 250 });
        expect(source.capabilities).toMatchObject({ objects: true, savedQueries: true, manageSavedQueries: true });
        expect(harness(executeOnlyProvider([])).registry.getSources()[0].maxRows).toBe(1000);
        expect(harness(executeOnlyProvider([])).registry.getSources()[0].capabilities).toMatchObject({ savedQueries: false, manageSavedQueries: false });
    });
});

describe('running requests', () => {
    it('cancels a request of its owner and removes it when done', () => {
        const running = new DataExplorerRunningRequests();
        const ticket = running.start('r1', ALICE);
        expect(ticket.signal.aborted).toBe(false);
        expect(running.cancel('r1', BOB)).toBe(false);
        expect(ticket.signal.aborted).toBe(false);
        expect(running.cancel('nope', ALICE)).toBe(false);
        expect(running.cancel('r1', ALICE)).toBe(true);
        expect(ticket.signal.aborted).toBe(true);
        ticket.done();
        expect(running.cancel('r1', ALICE)).toBe(false);
    });

    it('refuses a duplicate id of the same owner, allows another owner and a finished id', () => {
        const running = new DataExplorerRunningRequests();
        const first = running.start('r1', ALICE);
        const again = running.start('r1', ALICE);
        expect(again.error).toBeTruthy();
        again.done();
        expect(running.cancel('r1', ALICE)).toBe(true);
        expect(first.signal.aborted).toBe(true);
        expect(running.start('r1', BOB).error).toBeUndefined();
        first.done();
        expect(running.start('r1', ALICE).error).toBeUndefined();
    });

    it('does not register a request without an id, but still gives it a signal that follows the caller', () => {
        const running = new DataExplorerRunningRequests();
        const caller = new AbortController();
        const ticket = running.start(undefined, undefined, caller.signal);
        expect(ticket.error).toBeUndefined();
        expect(ticket.signal.aborted).toBe(false);
        caller.abort();
        expect(ticket.signal.aborted).toBe(true);
    });

    it('owns a request by user id, then remote address, then anonymous', () => {
        const running = new DataExplorerRunningRequests();
        running.start('a', { remoteAddress: '10.0.0.1' });
        expect(running.cancel('a', { remoteAddress: '10.0.0.2' })).toBe(false);
        expect(running.cancel('a', { remoteAddress: '10.0.0.1' })).toBe(true);
        running.start('b', undefined);
        expect(running.cancel('b', {})).toBe(true);
    });
});

describe('every operation: unknown source, permission, rate limit', () => {
    const operations: [string, (e: DataExplorerExecutor, c?: DataExplorerCaller) => Promise<{ success: boolean; errorCode?: string }>][] = [
        ['listObjects', (e, c) => e.listObjects('db', {}, c)],
        ['describeObject', (e, c) => e.describeObject('db', 'users', c)],
        ['browseObject', (e, c) => e.browseObject('db', { object: 'users' }, c)],
        ['countObject', (e, c) => e.countObject('db', 'users', c)],
        ['explain', (e, c) => e.explain({ source: 'db', query: 'SELECT 1' }, c)],
        ['exportRows', (e, c) => e.exportRows({ source: 'db', query: 'SELECT 1' }, c, {}, async () => undefined)],
    ];

    for (const [name, call] of operations) {
        it(`${name}: an unknown source answers unknown_source`, async () => {
            const { executor } = harness(fullProvider([]), { name: 'other' });
            expect(await call(executor)).toMatchObject({ success: false, errorCode: 'unknown_source' });
        });

        it(`${name}: a caller without the source's permission gets forbidden and the provider is not called`, async () => {
            const calls: Call[] = [];
            const { executor } = harness(fullProvider(calls), { requiredPermissions: ['data:prod'] });
            const result = await call(executor, { userId: 'x', hasPermission: () => false });
            expect(result).toMatchObject({ success: false, errorCode: 'forbidden' });
            expect(calls).toEqual([]);
        });
    }

    it('browse, count, describe, explain and export count one query each; listing objects counts none', async () => {
        const calls: Call[] = [];
        const limiter = new DataExplorerRateLimiter();
        const { executor } = harness(fullProvider(calls), { rateLimit: { maxQueries: 5, windowSeconds: 60 } }, limiter);
        for (let i = 0; i < 20; i++) expect((await executor.listObjects('db', {}, ALICE)).success).toBe(true);
        const steps = [
            () => executor.browseObject('db', { object: 'users' }, ALICE),
            () => executor.countObject('db', 'users', ALICE),
            () => executor.describeObject('db', 'users', ALICE),
            () => executor.explain({ source: 'db', query: 'SELECT 1' }, ALICE),
            () => executor.exportRows({ source: 'db', query: 'SELECT 1' }, ALICE, {}, async () => undefined),
        ];
        for (const step of steps) expect((await step()).success).toBe(true);
        for (const step of steps) expect(await step()).toMatchObject({ success: false, errorCode: 'rate_limited' });
        expect(await executor.executeAsync({ source: 'db', query: 'SELECT 1' }, ALICE)).toMatchObject({ errorCode: 'rate_limited' });
        // Another caller has its own window
        expect((await executor.countObject('db', 'users', BOB)).success).toBe(true);
    });

    it('an execute of three statements is one query; the estimates of a confirmation are not counted', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { readOnly: false, rateLimit: { maxQueries: 3, windowSeconds: 60 } });
        const script = 'SELECT 1; SELECT 2; SELECT 3';
        expect((await executor.executeAsync({ source: 'db', query: script }, ALICE)).success).toBe(true);
        expect((await executor.executeAsync({ source: 'db', query: script }, ALICE)).success).toBe(true);
        const write = { source: 'db', query: 'UPDATE users SET email = 1 WHERE id > 1', confirmWrites: true };
        expect(await executor.executeAsync(write, ALICE)).toMatchObject({ errorCode: 'confirmation_required' });
        expect(only(calls, 'execute').length).toBe(1); // the estimate, run although the window had one query left
        // The window is now full: the confirmation answer counted as the third query
        expect(await executor.executeAsync({ ...write, confirmed: true }, ALICE)).toMatchObject({ errorCode: 'rate_limited' });
    });
});

describe('listObjects', () => {
    it('lists from the schema for a provider that has only a schema: filtered by q, sorted, paged', async () => {
        const calls: Call[] = [];
        const { executor } = harness(schemaProvider(calls));
        const all = await executor.listObjects('db', {}, ALICE);
        expect(all).toMatchObject({ success: true, source: 'db', total: 4 });
        if (!all.success) throw new Error('unreachable');
        expect(all.items.map((o) => o.name)).toEqual(['audit', 'sales.orders', 'users', 'v_users']);
        expect(all.items.find((o) => o.name === 'sales.orders')).toEqual({ name: 'sales.orders', namespace: 'sales', label: 'orders', type: 'table' });
        expect(all.items.find((o) => o.name === 'v_users')).toMatchObject({ type: 'view', label: 'v_users' });
        const found = await executor.listObjects('db', { q: 'USER' }, ALICE);
        expect(found.success && found.items.map((o) => o.name)).toEqual(['users', 'v_users']);
        const page2 = await executor.listObjects('db', { page: 2, size: 2 }, ALICE);
        expect(page2.success && page2.items.map((o) => o.name)).toEqual(['users', 'v_users']);
        expect(page2.success && page2.total).toBe(4);
        const ns = await executor.listObjects('db', { namespace: 'sales' }, ALICE);
        expect(ns.success && ns.items.map((o) => o.name)).toEqual(['sales.orders']);
    });

    it('hides what allowedObjects hides, in the schema-backed list and in the provider list', async () => {
        const { executor } = harness(schemaProvider([]), { allowedObjects: ['users', 'v_*'] });
        const listed = await executor.listObjects('db', {}, ALICE);
        expect(listed.success && listed.items.map((o) => o.name)).toEqual(['users', 'v_users']);
        const withProvider = harness(fullProvider([]), { allowedObjects: ['users'] }).executor;
        const items = await withProvider.listObjects('db', {}, ALICE);
        expect(items.success && items.items.map((o) => o.name)).toEqual(['users']);
        expect(items.success && items.total).toBe(1);
    });

    it('passes a provider page through and answers not_supported without a provider list or a schema', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        const page = await executor.listObjects('db', { q: 'order', page: 1, size: 10 }, ALICE);
        expect(page).toMatchObject({ success: true, total: 2 });
        expect(only(calls, 'list')[0]).toMatchObject({ q: 'order', page: 1, size: 10 });
        expect(await harness(executeOnlyProvider([])).executor.listObjects('db', {}, ALICE)).toMatchObject({ success: false, errorCode: 'not_supported' });
    });

    it('lets a cursor provider page by cursor and filters its items', async () => {
        const provider = fullProvider([], {
            capabilities: { browse: 'cursor' },
            async listObjectsAsync(request) {
                return request.cursor === '2'
                    ? { items: [{ name: 'k:3', label: 'k:3', type: 'key' }], nextCursor: undefined }
                    : { items: [{ name: 'k:1', label: 'k:1', type: 'key' }, { name: 'hidden:1', label: 'hidden:1', type: 'key' }], nextCursor: '2' };
            },
        });
        const { executor } = harness(provider, { allowedObjects: ['k:*'], language: L.Redis });
        const first = await executor.listObjects('db', { size: 10 }, ALICE);
        expect(first).toMatchObject({ success: true, nextCursor: '2' });
        expect(first.success && first.items.map((o) => o.name)).toEqual(['k:1']);
        const second = await executor.listObjects('db', { cursor: '2' }, ALICE);
        expect(second.success && second.items.map((o) => o.name)).toEqual(['k:3']);
    });
});

describe('describeObject', () => {
    it('answers the schema-backed default for a provider with only a schema', async () => {
        const calls: Call[] = [];
        const { executor } = harness(schemaProvider(calls));
        const result = await executor.describeObject('db', 'users', ALICE);
        expect(result).toMatchObject({ success: true, source: 'db', object: { name: 'users', type: 'table' }, indexes: [], references: [], properties: [] });
        if (!result.success) throw new Error('unreachable');
        expect(result.fields).toEqual([
            { name: 'id', type: 'int', nullable: false, key: 'primary' },
            { name: 'email', type: 'text', nullable: true },
            { name: 'ssn', type: 'text', nullable: true },
        ]);
        expect(result.sample).toBeUndefined();
        expect(only(calls, 'execute')).toEqual([]);
    });

    it('removes dropped fields (and the indexes that use them), marks masked fields and masks the sample', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { dropColumns: ['ssn'], maskColumns: ['email'] });
        const result = await executor.describeObject('db', 'users', ALICE);
        if (!result.success) throw new Error(result.error);
        expect(result.fields.map((f) => f.name)).toEqual(['id', 'email']);
        expect(result.fields.find((f) => f.name === 'email')).toMatchObject({ masked: true });
        expect(result.fields.find((f) => f.name === 'id')?.masked).toBeUndefined();
        expect(result.indexes.map((i) => i.name)).toEqual(['pk']);
        expect(result.sample).toBeDefined();
        expect(result.sample!.columns).toEqual(['id', 'email']);
        expect(result.sample!.rows).toEqual([[1, '***']]);
        // The sample is read through browse with the same fields
        expect(only(calls, 'browse')[0]).toMatchObject({ fields: ['id', 'email'], request: { page: 1, size: 5 } });
    });

    it('answers unknown_object for a name the listing does not hold and does not call describe', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        expect(await executor.describeObject('db', 'nope', ALICE)).toMatchObject({ success: false, errorCode: 'unknown_object' });
        expect(only(calls, 'describe')).toEqual([]);
    });
});

describe('browseObject', () => {
    it('only ever passes the listed object to the provider (hostile names are unknown_object)', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        for (const name of ['x"; DROP TABLE y; --', 'a b', 'users; DROP TABLE users', "users' OR '1'='1", 'USERS', ' users', 'users\n', '', 'u*', '../etc/passwd']) {
            expect(await executor.browseObject('db', { object: name }, ALICE)).toMatchObject({ success: false, errorCode: 'unknown_object' });
        }
        expect(only(calls, 'browse')).toEqual([]);
        expect(only(calls, 'describe')).toEqual([]);
        expect(only(calls, 'execute')).toEqual([]);
    });

    it('passes a listed object whose own name is not a plain identifier, as the listing has it', async () => {
        const calls: Call[] = [];
        const odd: DataExplorerObject = { name: 'x"; DROP TABLE y; --', label: 'odd', type: 'table', subtype: 'weird' };
        const provider = fullProvider(calls, {
            async listObjectsAsync(request) {
                calls.push({ op: 'list', ...request });
                return { items: [USERS, odd, ORDER_ITEMS].filter((o) => o.name.includes(request.q ?? '')), total: 3 };
            },
        });
        const { executor } = harness(provider);
        expect((await executor.browseObject('db', { object: 'x"; DROP TABLE y; --' }, ALICE)).success).toBe(true);
        expect((await executor.browseObject('db', { object: 'order items' }, ALICE)).success).toBe(true);
        const browses = only(calls, 'browse');
        expect(browses[0].object).toEqual(odd);
        expect(browses[1].object).toEqual(ORDER_ITEMS);
        // The request the provider gets carries the listed name, not a client field
        expect((browses[0].request as { object: string }).object).toBe('x"; DROP TABLE y; --');
    });

    it('refuses an object the listing does not hold even when an allowed pattern matches it', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { allowedObjects: ['public_*', 'users'] });
        expect(await executor.browseObject('db', { object: 'public_secrets' }, ALICE)).toMatchObject({ success: false, errorCode: 'unknown_object' });
        expect(only(calls, 'browse')).toEqual([]);
    });

    it('refuses a listed object that allowedObjects hides, as unknown_object', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { allowedObjects: ['users'] });
        expect(await executor.browseObject('db', { object: 'audit' }, ALICE)).toMatchObject({ success: false, errorCode: 'unknown_object' });
        expect(await executor.countObject('db', 'audit', ALICE)).toMatchObject({ success: false, errorCode: 'unknown_object' });
        expect(await executor.describeObject('db', 'audit', ALICE)).toMatchObject({ success: false, errorCode: 'unknown_object' });
        expect((await executor.browseObject('db', { object: 'users' }, ALICE)).success).toBe(true);
        expect(only(calls, 'browse').length).toBe(1);
        expect(only(calls, 'count')).toEqual([]);
        expect(only(calls, 'describe')).toEqual([]);
    });

    it('resolves an object of a schema-backed source from the schema', async () => {
        const calls: Call[] = [];
        const provider = { ...schemaProvider(calls), async browseObjectAsync(object: DataExplorerObject, request: { page?: number; size?: number }, fields: string[] | undefined): Promise<DataExplorerBrowseResult> {
            calls.push({ op: 'browse', object, fields });
            return { columns: ['id'], rows: [[1]], rowCount: 1, truncated: false, executionTime: 1, size: request.size ?? 50 };
        } };
        const { executor } = harness(provider);
        expect((await executor.browseObject('db', { object: 'sales.orders' }, ALICE)).success).toBe(true);
        expect(only(calls, 'browse')[0].object).toEqual({ name: 'sales.orders', namespace: 'sales', label: 'orders', type: 'table' });
        expect(await executor.browseObject('db', { object: 'missing' }, ALICE)).toMatchObject({ errorCode: 'unknown_object' });
    });

    it('refuses a sort field that describe does not list, and one that describe drops', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { dropColumns: ['ssn'] });
        for (const field of ['nope', 'ssn', 'id; DROP TABLE users', 'ID']) {
            const result = await executor.browseObject('db', { object: 'users', sort: { field } }, ALICE);
            expect(result).toMatchObject({ success: false, errorCode: 'not_supported' });
            expect(!result.success && result.error).toContain(field);
        }
        expect(only(calls, 'browse')).toEqual([]);
        expect((await executor.browseObject('db', { object: 'users', sort: { field: 'email', descending: true } }, ALICE)).success).toBe(true);
        expect(only(calls, 'browse')[0].request).toMatchObject({ sort: { field: 'email', descending: true } });
    });

    it('gives the provider the described fields minus dropped ones, or undefined without dropColumns', async () => {
        const calls: Call[] = [];
        const drop = harness(fullProvider(calls), { dropColumns: ['ssn'] }).executor;
        const result = await drop.browseObject('db', { object: 'users', page: 2, size: 25 }, ALICE);
        expect(result).toMatchObject({ success: true, columns: ['id', 'email'], page: 2, size: 25 });
        expect(only(calls, 'browse')[0]).toMatchObject({ fields: ['id', 'email'], request: { page: 2, size: 25 } });
        calls.length = 0;
        const plain = harness(fullProvider(calls)).executor;
        await plain.browseObject('db', { object: 'users' }, ALICE);
        expect(only(calls, 'browse')[0].fields).toBeUndefined();
        expect(only(calls, 'describe')).toEqual([]);
    });

    it('applies the column policy to the rows and clamps the size', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { maskColumns: ['email'] });
        const result = await executor.browseObject('db', { object: 'users', size: 5000 }, ALICE);
        expect(result).toMatchObject({ success: true, columns: ['id', 'email', 'ssn'], rows: [[1, '***', '111-22']] });
        expect((only(calls, 'browse')[0].request as { size: number }).size).toBe(200);
        calls.length = 0;
        await executor.browseObject('db', { object: 'users', size: 0, page: -3 }, ALICE);
        expect(only(calls, 'browse')[0].request).toMatchObject({ size: 50, page: 1 });
    });

    it('is not_supported without browseObjectAsync, without calling the provider', async () => {
        const calls: Call[] = [];
        const { executor } = harness(schemaProvider(calls));
        expect(await executor.browseObject('db', { object: 'users' }, ALICE)).toMatchObject({ success: false, errorCode: 'not_supported' });
        expect(only(calls, 'execute')).toEqual([]);
    });

    it('prefers resolveObjectAsync, still checks allowedObjects on its answer, and requires the exact name', async () => {
        const calls: Call[] = [];
        const key: DataExplorerObject = { name: 'user:1', label: 'user:1', type: 'key', subtype: 'hash' };
        const provider = fullProvider(calls, {
            async resolveObjectAsync(name) {
                calls.push({ op: 'resolve', name });
                if (name === 'user:1') return key;
                if (name === 'liar') return { ...key, name: 'other:1' };
                if (name === 'secret:1') return { name, label: name, type: 'key' };
                return undefined;
            },
        });
        const { executor } = harness(provider, { allowedObjects: ['user:*'], language: L.Redis });
        expect((await executor.browseObject('db', { object: 'user:1' }, ALICE)).success).toBe(true);
        expect(only(calls, 'browse')[0].object).toEqual(key);
        expect(await executor.browseObject('db', { object: 'secret:1' }, ALICE)).toMatchObject({ errorCode: 'unknown_object' });
        expect(await executor.browseObject('db', { object: 'liar' }, ALICE)).toMatchObject({ errorCode: 'unknown_object' });
        expect(await executor.countObject('db', 'nothing', ALICE)).toMatchObject({ errorCode: 'unknown_object' });
        expect(only(calls, 'list')).toEqual([]);
        expect(only(calls, 'browse').length).toBe(1);
    });

    it('resolves a cursor source by asking its list for the exact name, and needs exactly that name in the answer', async () => {
        const calls: Call[] = [];
        const provider = fullProvider(calls, {
            capabilities: { browse: 'cursor' },
            async listObjectsAsync(request) {
                calls.push({ op: 'list', ...request });
                const keys = ['user:1', 'user:10', 'user:1:meta'];
                return { items: keys.filter((k) => k.includes(request.q ?? '')).map((k) => ({ name: k, label: k, type: 'key' })) };
            },
        });
        const { executor } = harness(provider, { language: L.Redis });
        expect((await executor.browseObject('db', { object: 'user:1' }, ALICE)).success).toBe(true);
        expect(only(calls, 'list')[0]).toMatchObject({ q: 'user:1' });
        expect(only(calls, 'browse')[0].object).toEqual({ name: 'user:1', label: 'user:1', type: 'key' });
        expect(await executor.browseObject('db', { object: 'user:' }, ALICE)).toMatchObject({ errorCode: 'unknown_object' });
        expect(only(calls, 'browse').length).toBe(1);
    });

    it('follows the pages of the list while looking for the name', async () => {
        const calls: Call[] = [];
        const many = Array.from({ length: 450 }, (_, i) => ({ name: `t${String(i).padStart(3, '0')}`, label: `t${i}`, type: 'table' }));
        const provider = fullProvider(calls, {
            async listObjectsAsync(request) {
                calls.push({ op: 'list', ...request });
                const page = request.page ?? 1;
                const size = request.size ?? 50;
                return { items: many.slice((page - 1) * size, page * size), total: many.length };
            },
        });
        const { executor } = harness(provider);
        expect((await executor.browseObject('db', { object: 't450' }, ALICE)).success).toBe(false);
        expect((await executor.browseObject('db', { object: 't449' }, ALICE)).success).toBe(true);
        expect(only(calls, 'browse')[0].object).toMatchObject({ name: 't449' });
        expect(only(calls, 'list').map((c) => c.page)).toEqual([1, 2, 3, 1, 2, 3]);
    });

    it('answers cancelled when the provider is aborted and timeout when it hangs', async () => {
        const calls: Call[] = [];
        const hang = (name: string) => fullProvider(calls, {
            async browseObjectAsync(_o, _r, _f, ctx) {
                calls.push({ op: 'browse', signal: ctx.signal });
                return new Promise<DataExplorerBrowseResult>((_, reject) => ctx.signal?.addEventListener('abort', () => reject(new Error(`${name} stopped`))));
            },
        });
        const { executor } = harness(hang('x'), { timeout: 30 });
        expect(await executor.browseObject('db', { object: 'users' }, ALICE)).toMatchObject({ success: false, errorCode: 'timeout', error: 'Query timed out after 30ms' });
        const controller = new AbortController();
        const { executor: second } = harness(hang('y'), { timeout: 5000 });
        const pending = second.browseObject('db', { object: 'users', requestId: 'b1' }, ALICE, { signal: controller.signal });
        await sleep(20);
        controller.abort();
        expect(await pending).toMatchObject({ success: false, errorCode: 'cancelled', error: 'Query cancelled' });
        // A request the running registry knows
        const { executor: third } = harness(hang('z'), { timeout: 5000 });
        const third2 = third.browseObject('db', { object: 'users', requestId: 'b2' }, ALICE);
        await sleep(20);
        expect(third.running.cancel('b2', BOB)).toBe(false);
        expect(third.running.cancel('b2', ALICE)).toBe(true);
        expect(await third2).toMatchObject({ errorCode: 'cancelled' });
        expect(third.running.cancel('b2', ALICE)).toBe(false);
    });
});

describe('countObject', () => {
    it('counts through the provider and is not_supported without it', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        expect(await executor.countObject('db', 'order items', ALICE)).toEqual({ success: true, source: 'db', object: 'order items', count: 3, estimated: false });
        expect(only(calls, 'count')[0].object).toEqual(ORDER_ITEMS);
        expect(await harness(schemaProvider([])).executor.countObject('db', 'users', ALICE)).toMatchObject({ success: false, errorCode: 'not_supported' });
        expect(await executor.countObject('db', 'x"; DROP TABLE y; --', ALICE)).toMatchObject({ errorCode: 'unknown_object' });
    });
});

describe('explain', () => {
    it('explains a single statement and never runs it', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        expect(await executor.explain({ source: 'db', query: 'SELECT * FROM users' }, ALICE)).toMatchObject({ success: true, source: 'db', format: 'text', text: 'Seq Scan' });
        expect(only(calls, 'explain')[0].query).toBe('SELECT * FROM users');
        expect(only(calls, 'execute')).toEqual([]);
    });

    it('applies the statement checks: read-only, objects, masked columns, one statement', async () => {
        const calls: Call[] = [];
        const ro = harness(fullProvider(calls)).executor;
        expect(await ro.explain({ source: 'db', query: 'DELETE FROM users' }, ALICE)).toMatchObject({ success: false, errorCode: 'read_only' });
        expect(await ro.explain({ source: 'db', query: 'SELECT 1; SELECT 2' }, ALICE)).toMatchObject({ success: false, errorCode: 'single_statement' });
        const writable = harness(fullProvider(calls), { readOnly: false }).executor;
        expect((await writable.explain({ source: 'db', query: 'DELETE FROM users WHERE id = 1' }, ALICE)).success).toBe(true);
        const restricted = harness(fullProvider(calls), { allowedObjects: ['users'], maskColumns: ['ssn'] }).executor;
        expect(await restricted.explain({ source: 'db', query: 'SELECT * FROM audit' }, ALICE)).toMatchObject({ errorCode: 'object_not_allowed' });
        expect(await restricted.explain({ source: 'db', query: 'SELECT upper(ssn) FROM users' }, ALICE)).toMatchObject({ errorCode: 'masked_column' });
        expect(only(calls, 'explain').length).toBe(1);
    });

    it('is not_supported without explainAsync', async () => {
        expect(await harness(executeOnlyProvider([])).executor.explain({ source: 'db', query: 'SELECT 1' }, ALICE)).toMatchObject({ success: false, errorCode: 'not_supported' });
    });
});

describe('executeAsync: results, messages, caps and types', () => {
    it('keeps today\'s fields for a plain request and adds results and messages', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1' }, ALICE);
        expect(result).toMatchObject({ success: true, source: 'db', columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, error: null });
        expect(result.results).toHaveLength(1);
        expect(result.results![0]).toMatchObject({ columns: ['n'], rows: [[1]], rowCount: 1, truncated: false });
        expect(result.messages).toEqual(['1 rows']);
        expect(only(calls, 'execute')[0].query).toBe('SELECT 1');
        expect(only(calls, 'batch')).toEqual([]);
    });

    it('passes the single statement to the provider as it was written, with the row limit in the context', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { maxRows: 25 });
        await executor.executeAsync({ source: 'db', query: '  SELECT 1 ;  ' }, ALICE);
        expect(only(calls, 'execute')[0]).toMatchObject({ query: '  SELECT 1 ;  ', maxRows: 25 });
        const { executor: noLimit } = harness(fullProvider(calls));
        calls.length = 0;
        await noLimit.executeAsync({ source: 'db', query: 'SELECT 1' });
        expect(only(calls, 'execute')[0].maxRows).toBe(1000);
    });

    it('caps a source without maxRows at 1000 rows for an untrusted caller only; a trusted run is capped only by the source or the run', async () => {
        const rows = Array.from({ length: 1500 }, (_, i) => [i]);
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls, { onExecute: () => okResult({ rows, rowCount: 1500 }) }));
        const untrusted = await executor.executeAsync({ source: 'db', query: 'SELECT n FROM t' }, ALICE);
        expect(untrusted).toMatchObject({ rowCount: 1000, truncated: true });
        const trusted = await executor.executeAsync({ source: 'db', query: 'SELECT n FROM t' }, undefined, { trusted: true });
        expect(trusted).toMatchObject({ rowCount: 1500, truncated: false });
        expect(trusted.rows).toHaveLength(1500);
        expect(only(calls, 'execute')[1].maxRows).toBeGreaterThan(100000);
        const byRun = await executor.executeAsync({ source: 'db', query: 'SELECT n FROM t' }, undefined, { trusted: true, maxRows: 10 });
        expect(byRun).toMatchObject({ rowCount: 10, truncated: true });
        const { executor: bySource } = harness(fullProvider([], { onExecute: () => okResult({ rows, rowCount: 1500 }) }), { maxRows: 20 });
        expect(await bySource.executeAsync({ source: 'db', query: 'SELECT n FROM t' }, undefined, { trusted: true })).toMatchObject({ rowCount: 20, truncated: true });
    });

    it('cuts rows beyond maxRows and says so', async () => {
        const rows = Array.from({ length: 11 }, (_, i) => [i]);
        const { executor } = harness(fullProvider([], { onExecute: () => okResult({ rows, rowCount: 11 }) }), { maxRows: 10 });
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT n FROM t' });
        expect(result).toMatchObject({ rowCount: 10, truncated: true });
        expect(result.rows).toHaveLength(10);
        expect(result.results![0]).toMatchObject({ rowCount: 10, truncated: true });
    });

    it('sends integers beyond 2^53 and decimals as strings, dates as ISO text, and names the column types', async () => {
        const big = 9007199254740993n;
        const when = new Date('2026-12-26T10:00:00Z');
        const provider = fullProvider([], {
            onExecute: () => okResult({ columns: ['a', 'b', 'c', 'd', 'e'], rows: [[big, 'x', when, null, 1], [null, 'y', when, null, 2]] as unknown[][], rowCount: 2 }),
        });
        const { executor } = harness(provider);
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT * FROM t' });
        expect(result.rows[0]).toEqual(['9007199254740993', 'x', '2026-12-26T10:00:00.000Z', null, 1]);
        expect(result.columnTypes).toEqual(['bigint', 'string', 'date', null, 'number']);
        expect(JSON.stringify(result)).toContain('9007199254740993');
        expect(result.results![0].columnTypes).toEqual(result.columnTypes);
    });

    it('lets a provider-supplied column type win, and drops the type of a dropped column', async () => {
        const provider = fullProvider([], {
            onExecute: () => okResult({ columns: ['id', 'ssn', 'name'], columnTypes: ['int4', 'text', 'varchar'], rows: [[1, 's', 'n']], rowCount: 1 }),
        });
        const { executor } = harness(provider, { dropColumns: ['ssn'] });
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT id, ssn, name FROM t' });
        expect(result.columns).toEqual(['id', 'name']);
        expect(result.columnTypes).toEqual(['int4', 'varchar']);
        expect(result.rows).toEqual([[1, 'n']]);
    });

    it('normalises document rows and leaves columnTypes out', async () => {
        const provider = fullProvider([], {
            onExecute: () => okResult({ columns: null, rows: [{ _id: 'a', n: 9007199254740993n, d: new Date('2026-01-01T00:00:00Z') }] as unknown as Record<string, unknown>[], rowCount: 1, language: L.Json }),
        });
        const { executor } = harness(provider, { language: L.Json });
        const result = await executor.executeAsync({ source: 'db', query: 'db.users.find({})' });
        expect(result.rows).toEqual([{ _id: 'a', n: '9007199254740993', d: '2026-01-01T00:00:00.000Z' }]);
        expect(result.columnTypes).toBeUndefined();
    });

    it('reports affected rows and the query that ran', async () => {
        const provider = fullProvider([], { onExecute: () => okResult({ columns: [], rows: [], rowCount: 0, affectedRows: 4 }) });
        const { executor } = harness(provider, { readOnly: false });
        const result = await confirmedRun(executor, { source: 'db', query: 'UPDATE users SET email = 1' });
        expect(result.messages).toEqual(['4 rows affected']);
        expect(result.results![0].affectedRows).toBe(4);
    });

    it('still fixes the case of a name once and shows the executed query', async () => {
        const calls: Call[] = [];
        const provider = {
            ...schemaProvider(calls),
            async executeAsync(ctx: DataExplorerExecutionContext) {
                calls.push({ op: 'execute', query: ctx.query });
                return /"Users"/.test(ctx.query) ? okResult() : okResult({ success: false, error: 'relation "users" does not exist', rows: [], rowCount: 0, columns: null });
            },
            async getSchemaAsync() {
                return { source: 'db', tables: [{ name: 'Users', type: 'table', columns: [] }] };
            },
        };
        const { executor } = harness(provider);
        const result = await executor.executeAsync({ source: 'db', query: 'select * from users' });
        expect(result).toMatchObject({ success: true, executedQuery: 'select * from "Users"' });
        expect(result.messages).toContain('Ran as: select * from "Users"');
    });

    it('answers cancelled through /cancel (running) and the provider sees its signal abort', async () => {
        let seen: AbortSignal | undefined;
        let started!: () => void;
        const startedPromise = new Promise<void>((r) => (started = r));
        const provider = fullProvider([], {
            executeAsync(ctx) {
                seen = ctx.signal;
                started();
                return new Promise<DataExplorerResult>((_, reject) => ctx.signal?.addEventListener('abort', () => reject(new Error('driver aborted'))));
            },
        });
        const { executor } = harness(provider, { timeout: 5000 });
        const pending = executor.executeAsync({ source: 'db', query: 'SELECT 1', requestId: 'run-1' }, ALICE);
        await startedPromise;
        expect(executor.running.cancel('run-1', BOB)).toBe(false);
        expect(seen!.aborted).toBe(false);
        expect(executor.running.cancel('run-1', ALICE)).toBe(true);
        const result = await pending;
        expect(result).toMatchObject({ success: false, errorCode: 'cancelled', error: 'Query cancelled' });
        expect(seen!.aborted).toBe(true);
        expect(executor.running.cancel('run-1', ALICE)).toBe(false);
    });

    it('answers timeout when the timer fires, and cancelled when the caller aborts', async () => {
        const never = fullProvider([], { executeAsync: () => new Promise<DataExplorerResult>(() => undefined) });
        const { executor } = harness(never, { timeout: 25 });
        expect(await executor.executeAsync({ source: 'db', query: 'SELECT 1' })).toMatchObject({ errorCode: 'timeout', error: 'Query timed out after 25ms' });
        const controller = new AbortController();
        const pending = executor.executeAsync({ source: 'db', query: 'SELECT 1' }, undefined, { signal: controller.signal, timeoutMs: 5000 });
        await sleep(10);
        controller.abort();
        expect(await pending).toMatchObject({ errorCode: 'cancelled', error: 'Query cancelled' });
    });

    it('refuses a second request with the id of a running one as duplicate_request, and forgets the id when the request ends', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let started!: () => void;
        const startedPromise = new Promise<void>((r) => (started = r));
        const provider = fullProvider([], { onExecute: async () => (started(), await gate, undefined) });
        const { executor } = harness(provider);
        const first = executor.executeAsync({ source: 'db', query: 'SELECT 1', requestId: 'same' }, ALICE);
        await startedPromise;
        const second = await executor.executeAsync({ source: 'db', query: 'SELECT 2', requestId: 'same' }, ALICE);
        expect(second).toMatchObject({ success: false, errorCode: 'duplicate_request' });
        expect(second.error).toMatch(/same/);
        release();
        expect((await first).success).toBe(true);
        expect((await executor.executeAsync({ source: 'db', query: 'SELECT 3', requestId: 'same' }, ALICE)).success).toBe(true);
    });

    it('answers duplicate_request for the structured operations too', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let started!: () => void;
        const startedPromise = new Promise<void>((r) => (started = r));
        const provider = fullProvider([], { explainAsync: async () => (started(), await gate, { format: 'text' as const, text: 'x', raw: 'x' }) });
        const { executor } = harness(provider);
        const first = executor.explain({ source: 'db', query: 'SELECT 1', requestId: 'dup' }, ALICE);
        await startedPromise;
        expect(await executor.explain({ source: 'db', query: 'SELECT 1', requestId: 'dup' }, ALICE)).toMatchObject({ success: false, errorCode: 'duplicate_request' });
        release();
        expect((await first).success).toBe(true);
    });

    it('forgets the id when the provider throws', async () => {
        const provider = fullProvider([], { executeAsync: async () => { throw new Error('driver exploded'); } });
        const { executor } = harness(provider);
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1', requestId: 'r' }, ALICE);
        expect(result).toMatchObject({ success: false, error: 'driver exploded' });
        expect(executor.running.cancel('r', ALICE)).toBe(false);
    });
});

describe('executeAsync: statements and batches', () => {
    it('runs several statements through executeBatchAsync and returns every result set', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2;\nSELECT 3' }, ALICE);
        expect(only(calls, 'execute')).toEqual([]);
        expect(only(calls, 'batch')[0]).toMatchObject({ statements: ['SELECT 1', 'SELECT 2', 'SELECT 3'], readOnly: true });
        expect(result.success).toBe(true);
        expect(result.results!.map((s) => s.statement)).toEqual(['SELECT 1', 'SELECT 2', 'SELECT 3']);
        expect(result.columns).toEqual(['s']);
        expect(result.rows).toEqual([['SELECT 1']]);
        expect(result.messages).toEqual(['1 rows', '1 rows', '1 rows']);
    });

    it('applies the column policy to every result set of a batch', async () => {
        const provider = fullProvider([], {
            async executeBatchAsync(_ctx, statements) {
                return statements.map((s) => set(s, [[1, 'a@x']], { columns: ['id', 'email'] }));
            },
        });
        const { executor } = harness(provider, { maskColumns: ['email'] });
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT id, email FROM users; SELECT id, email FROM users' });
        expect(result.results!.map((s) => s.rows)).toEqual([[[1, '***']], [[1, '***']]]);
    });

    it('stops at the first failing statement and returns the sets so far', async () => {
        const { executor } = harness(fullProvider([]));
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2; SELECT FAIL; SELECT 4' });
        expect(result).toMatchObject({ success: false, error: 'boom' });
        // the statements that failed or did not run are listed, each with its reason, and the request has not succeeded
        expect(result.results!.map((s) => [s.statement, s.error])).toEqual([
            ['SELECT 1', undefined],
            ['SELECT 2', undefined],
            ['SELECT FAIL', 'boom'],
            ['SELECT 4', 'Not run: an earlier statement failed'],
        ]);
        expect(result.columns).toEqual(['s']);
        expect(result.rows).toEqual([['SELECT 1']]);
    });

    it('never reports success for a statement that did not run: a provider that answers fewer sets than statements fails the request', async () => {
        const provider = fullProvider([], {
            async executeBatchAsync(_ctx, statements) {
                return [set(statements[0], [[1]], { columns: ['s'] })];
            },
        });
        const { executor } = harness(provider);
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2; SELECT 3' });
        expect(result.success).toBe(false);
        expect(result.error).toBe('Statement 2 did not run: the source stopped before it');
        expect(result.results!.map((s) => [s.statement, s.error ? 'error' : 'ok'])).toEqual([['SELECT 1', 'ok'], ['SELECT 2', 'error'], ['SELECT 3', 'error']]);
        // two identical statements: the one that ran is not mistaken for both
        const twice = await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 1' });
        expect(twice).toMatchObject({ success: false, error: 'Statement 2 did not run: the source stopped before it' });
    });

    it('answers single_statement for a script when the provider has no executeBatchAsync, and runs nothing', async () => {
        const calls: Call[] = [];
        const { executor } = harness(executeOnlyProvider(calls));
        expect(await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2' })).toMatchObject({ success: false, errorCode: 'single_statement' });
        expect(calls).toEqual([]);
        // One statement still runs; so does a chosen one
        expect((await executor.executeAsync({ source: 'db', query: 'SELECT 1;' })).success).toBe(true);
        expect((await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2', statement: 1 })).success).toBe(true);
        expect(only(calls, 'execute').map((c) => c.query)).toEqual(['SELECT 1;', 'SELECT 2']);
    });

    it('refuses more than 20 statements before anything runs, and accepts 20', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        const script = (n: number) => Array.from({ length: n }, (_, i) => `SELECT ${i}`).join('; ');
        expect(await executor.executeAsync({ source: 'db', query: script(21) })).toMatchObject({ success: false, errorCode: 'not_supported' });
        expect(calls).toEqual([]);
        const ok = await executor.executeAsync({ source: 'db', query: script(20) });
        expect(ok.success).toBe(true);
        expect(ok.results).toHaveLength(20);
    });

    it('runs only the statement a request chooses, through executeAsync of the provider', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2; SELECT 3', statement: 1 });
        expect(result.success).toBe(true);
        expect(only(calls, 'execute').map((c) => c.query)).toEqual(['SELECT 2']);
        expect(only(calls, 'batch')).toEqual([]);
        expect(await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2', statement: 2 })).toMatchObject({ success: false });
        expect(await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2', statement: -1 })).toMatchObject({ success: false });
        expect((await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2', statement: 'all' })).results).toHaveLength(2);
    });

    it('splits with the source dialect (a semicolon in a string stays inside it)', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { dialect: 'postgres' });
        await executor.executeAsync({ source: 'db', query: "SELECT ';' AS semi" });
        expect(only(calls, 'batch')).toEqual([]);
        expect(only(calls, 'execute')[0].query).toBe("SELECT ';' AS semi");
    });

    it('does not fix a name case in a batch', async () => {
        const calls: Call[] = [];
        const provider = fullProvider(calls, {
            ...schemaProvider(calls),
            async executeBatchAsync() {
                throw Object.assign(new Error('relation "users" does not exist'), { results: [] });
            },
            async getSchemaAsync() {
                return { source: 'db', tables: [{ name: 'Users', type: 'table', columns: [] }] };
            },
        });
        const { executor } = harness(provider);
        const result = await executor.executeAsync({ source: 'db', query: 'select 1; select * from users' });
        expect(result.success).toBe(false);
        expect(result.executedQuery).toBeUndefined();
    });

    it('checks every statement before anything runs: a failing third statement stops the first two', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2; DELETE FROM users' }, ALICE);
        expect(result).toMatchObject({ success: false, errorCode: 'read_only' });
        expect(calls).toEqual([]);
        const restricted = harness(fullProvider(calls), { allowedObjects: ['users'] }).executor;
        expect(await restricted.executeAsync({ source: 'db', query: 'SELECT * FROM users; SELECT * FROM users; SELECT * FROM audit' })).toMatchObject({ errorCode: 'object_not_allowed' });
        const masked = harness(fullProvider(calls), { maskColumns: ['ssn'] }).executor;
        expect(await masked.executeAsync({ source: 'db', query: 'SELECT id FROM users; SELECT id FROM users; SELECT upper(ssn) FROM users' })).toMatchObject({ errorCode: 'masked_column' });
        expect(calls).toEqual([]);
    });

    it('checks each statement on its own: a read-only source refuses a write hidden behind a comment-like second statement', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        for (const query of ['SELECT 1; DROP TABLE users', "SELECT 'a'; UPDATE users SET email = 1", 'WITH x AS (SELECT 1) SELECT 1; INSERT INTO users VALUES (1)']) {
            expect(await executor.executeAsync({ source: 'db', query })).toMatchObject({ errorCode: 'read_only' });
        }
        expect(calls).toEqual([]);
    });

    it('runs the outside-the-database function check even when the provider only reads', async () => {
        const calls: Call[] = [];
        const onlyReads = { ...fullProvider(calls), readOnlyQueries: true };
        const { executor } = harness(onlyReads);
        for (const query of ["SELECT pg_read_file('/etc/passwd')", 'SELECT 1; SELECT load_extension(\'x\')', 'SELECT "pg_ls_dir"(\'.\')']) {
            expect(await executor.executeAsync({ source: 'db', query })).toMatchObject({ success: false, errorCode: 'read_only' });
        }
        expect(calls).toEqual([]);
        expect((await executor.executeAsync({ source: 'db', query: 'SELECT 1' })).success).toBe(true);
        // A provider that does not declare it is refused by the read-only check itself
        const plain = harness(fullProvider(calls)).executor;
        expect(await plain.executeAsync({ source: 'db', query: "SELECT pg_read_file('/etc/passwd')" })).toMatchObject({ errorCode: 'read_only' });
        // On a source that writes the function is the database account's business
        const writable = harness(onlyReads, { readOnly: false }).executor;
        expect((await confirmedRun(writable, { source: 'db', query: "SELECT pg_read_file('x')" })).success).toBe(true);
    });

    it('refuses what the policy lists as reaching outside, on every read-only source, for execute, explain and export by query', async () => {
        const calls: Call[] = [];
        const onlyReads = { ...fullProvider(calls), readOnlyQueries: true };
        const { executor } = harness(onlyReads);
        const outside = ["SELECT * FROM users INTO OUTFILE '/tmp/x'", 'SHUTDOWN', 'DBCC CHECKDB', 'EXEC xp_cmdshell 1'];
        for (const query of outside) {
            expect(await executor.executeAsync({ source: 'db', query })).toMatchObject({ success: false, errorCode: 'read_only' });
            expect(await executor.explain({ source: 'db', query })).toMatchObject({ success: false, errorCode: 'read_only' });
            const rows = vi.fn(async () => undefined);
            expect(await executor.exportRows({ source: 'db', query }, ALICE, {}, rows)).toMatchObject({ success: false, errorCode: 'read_only' });
            expect(rows).not.toHaveBeenCalled();
        }
        expect(await executor.executeAsync({ source: 'db', query: 'SELECT 1; SHUTDOWN' })).toMatchObject({ success: false, errorCode: 'read_only' });
        expect(calls).toEqual([]);
        // The same words on a source that writes are the database account's business
        const writable = harness(onlyReads, { readOnly: false }).executor;
        expect((await confirmedRun(writable, { source: 'db', query: 'SELECT 1; CHECKPOINT' })).success).toBe(true);
    });

    it('refuses query-text functions on a source with allowedObjects, maskColumns or dropColumns, writable or not, before the provider', async () => {
        const calls: Call[] = [];
        const hostile = ["SELECT query_to_xml('select * from audit', true, true, '')", "EXEC sp_who", "SELECT * FROM dblink('x', 'select 1') AS t(a int)"];
        for (const extra of [{ allowedObjects: ['users'] }, { maskColumns: ['ssn'] }, { dropColumns: ['ssn'] }]) {
            for (const readOnly of [true, false]) {
                const { executor } = harness(fullProvider(calls), { ...extra, readOnly });
                for (const query of hostile) {
                    const result = await executor.executeAsync({ source: 'db', query });
                    expect(result.success).toBe(false);
                    expect(['read_only', 'object_not_allowed', 'masked_column']).toContain(result.errorCode);
                    expect((await executor.explain({ source: 'db', query })).success).toBe(false);
                }
            }
        }
        expect(calls).toEqual([]);
        // A source with none of the three keeps today's behaviour
        const plain = harness(fullProvider(calls), { readOnly: false }).executor;
        expect((await plain.executeAsync({ source: 'db', query: "SELECT query_to_xml('select 1', true, true, '')" })).success).toBe(true);
    });

    it('still skips the read-only text check for a provider that only reads (apart from the outside functions)', async () => {
        const calls: Call[] = [];
        const { executor } = harness({ ...fullProvider(calls), readOnlyQueries: true });
        expect((await executor.executeAsync({ source: 'db', query: 'CALL something()' })).success).toBe(true);
    });
});

describe('executeAsync: write confirmation', () => {
    const write = (extra: object = {}) => ({ source: 'db', confirmWrites: true, ...extra });

    it('answers confirmation_required with an estimate per write and runs nothing but the count', async () => {
        const calls: Call[] = [];
        const { executor, audits } = harness(fullProvider(calls), { readOnly: false });
        const result = await executor.executeAsync(write({ query: 'UPDATE users SET email = 1 WHERE id > 1' }), ALICE);
        expect(result).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        expect(result.confirmation).toEqual({ statements: [{ statement: 'UPDATE users SET email = 1 WHERE id > 1', kind: 'update', object: 'users', estimatedRows: 7 }], token: expect.any(String) });
        const ran = only(calls, 'execute');
        expect(ran).toHaveLength(1);
        expect(ran[0].query).toMatch(/^SELECT COUNT\(\*\) FROM users WHERE/i);
        expect(ran[0]).toMatchObject({ readOnly: true, maxRows: 1, optionMaxRows: 1 });
        expect(audits.map((a) => a.event)).toEqual(['data_query']);
    });

    it('runs the write with the token of its own preview, with or without confirmWrites', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { readOnly: false });
        await confirmedRun(executor, write({ query: 'DELETE FROM users WHERE id = 1' }), ALICE);
        await confirmedRun(executor, { source: 'db', query: 'DELETE FROM users WHERE id = 2' }, ALICE);
        expect(only(calls, 'execute').map((c) => c.query).filter((q) => q.startsWith('DELETE'))).toEqual(['DELETE FROM users WHERE id = 1', 'DELETE FROM users WHERE id = 2']);
    });

    it('lists one entry per write of a script, none for a read, and does not run the reads either', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { readOnly: false });
        const result = await executor.executeAsync(write({ query: 'SELECT 1; DELETE FROM users WHERE id = 1; INSERT INTO users VALUES (1); CREATE TABLE t (a int)' }), ALICE);
        expect(result.errorCode).toBe('confirmation_required');
        expect(result.confirmation!.statements.map((s) => [s.statement, s.kind])).toEqual([
            ['DELETE FROM users WHERE id = 1', 'delete'],
            ['INSERT INTO users VALUES (1)', 'insert'],
            ['CREATE TABLE t (a int)', 'ddl'],
        ]);
        expect(result.confirmation!.statements[0].estimatedRows).toBe(7);
        expect(result.confirmation!.statements[1].estimatedRows).toBeUndefined();
        expect(only(calls, 'batch')).toEqual([]);
        expect(only(calls, 'execute')).toHaveLength(1);
    });

    it('does not ask for a script of reads', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { readOnly: false });
        expect((await executor.executeAsync(write({ query: 'SELECT 1; SELECT 2' }))).success).toBe(true);
    });

    it('leaves estimatedRows out when the count fails or throws', async () => {
        const failing = fullProvider([], { onExecute: () => okResult({ success: false, error: 'nope', rows: [], rowCount: 0, columns: null }) });
        const result = await harness(failing, { readOnly: false }).executor.executeAsync(write({ query: 'DELETE FROM users WHERE id = 1' }));
        expect(result.confirmation!.statements[0]).toEqual({ statement: 'DELETE FROM users WHERE id = 1', kind: 'delete', object: 'users' });
        const throwing = fullProvider([], { executeAsync: async () => { throw new Error('x'); } });
        const second = await harness(throwing, { readOnly: false }).executor.executeAsync(write({ query: 'DELETE FROM users' }));
        expect(second.confirmation!.statements[0].estimatedRows).toBeUndefined();
    });

    it('does not run an estimate whose count query fails a check', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { readOnly: false });
        try {
            for (const countQuery of ['SELECT COUNT(*) FROM users; DELETE FROM users', 'DELETE FROM users', "SELECT pg_read_file('/etc/passwd')"]) {
                hooks.estimate = () => ({ object: 'users', countQuery });
                const result = await executor.executeAsync(write({ query: 'DELETE FROM users WHERE id = 1' }));
                expect(result.confirmation!.statements[0]).toEqual({ statement: 'DELETE FROM users WHERE id = 1', kind: 'delete', object: 'users' });
            }
            // An object the source does not show and a masked column are refused the same way
            const restricted = harness(fullProvider(calls), { readOnly: false, allowedObjects: ['users'], maskColumns: ['ssn'] }).executor;
            for (const countQuery of ['SELECT COUNT(*) FROM audit', 'SELECT COUNT(ssn) FROM users']) {
                hooks.estimate = () => ({ object: 'users', countQuery });
                const result = await restricted.executeAsync(write({ query: 'DELETE FROM users WHERE id = 1' }));
                expect(result.confirmation!.statements[0].estimatedRows).toBeUndefined();
            }
            expect(calls).toEqual([]);
            hooks.estimate = () => ({ object: 'users', countQuery: 'SELECT COUNT(*) FROM users' });
            const fine = await executor.executeAsync(write({ query: 'DELETE FROM users WHERE id = 1' }));
            expect(fine.confirmation!.statements[0].estimatedRows).toBe(7);
        } finally {
            hooks.estimate = undefined;
        }
    });

    it('caps the estimate of a Mongo updateOne and deleteOne at 1', async () => {
        const calls: Call[] = [];
        const provider = fullProvider(calls, { onExecute: () => okResult({ language: L.Json, columns: null, rows: [{ n: 5 }] as unknown as Record<string, unknown>[], rowCount: 1 }) });
        const { executor } = harness(provider, { readOnly: false, language: L.Json });
        const one = await executor.executeAsync(write({ query: 'db.users.deleteOne({"a": 1})' }));
        expect(one.confirmation!.statements[0]).toMatchObject({ kind: 'delete', object: 'users', estimatedRows: 1 });
        const many = await executor.executeAsync(write({ query: 'db.users.updateMany({"a": 1}, {"$set": {"b": 2}})' }));
        expect(many.confirmation!.statements[0]).toMatchObject({ kind: 'update', estimatedRows: 5 });
    });

    it('changes nothing on a read-only source: the write is refused as before', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls));
        expect(await executor.executeAsync(write({ query: 'DELETE FROM users' }))).toMatchObject({ success: false, errorCode: 'read_only' });
        expect(calls).toEqual([]);
    });

    it('is not asked for a statement the checks refuse (the check comes first)', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { readOnly: false, allowedObjects: ['users'] });
        expect(await executor.executeAsync(write({ query: 'DELETE FROM audit' }))).toMatchObject({ errorCode: 'object_not_allowed' });
        expect(calls).toEqual([]);
    });
});

describe('exportRows', () => {
    const collect = () => {
        const chunks: { columns: string[] | null; rows: unknown[] }[] = [];
        return { chunks, onRows: async (columns: string[] | null, rows: unknown[]) => void chunks.push({ columns, rows: [...rows] }) };
    };

    it('needs the export permissions and answers forbidden without them', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { exportPermissions: ['data:export'] });
        const { onRows, chunks } = collect();
        const denied = await executor.exportRows({ source: 'db', query: 'SELECT 1' }, { userId: 'a', hasPermission: () => false }, {}, onRows);
        expect(denied).toMatchObject({ success: false, errorCode: 'forbidden' });
        const allowed = await executor.exportRows({ source: 'db', query: 'SELECT 1' }, { userId: 'a', hasPermission: () => true }, {}, onRows);
        expect(allowed.success).toBe(true);
        expect(calls.filter((c) => c.op === 'export')).toHaveLength(1);
        expect(chunks.length).toBeGreaterThan(0);
    });

    it('streams the chunks of a query through the column policy and counts the rows', async () => {
        const calls: Call[] = [];
        const provider = fullProvider(calls, {
            async exportRowsAsync(ctx, onRows) {
                calls.push({ op: 'export', query: ctx.query, maxRows: ctx.maxRows });
                await onRows(['id', 'email', 'ssn'], [[1, 'a', 's'], [2n ** 60n, 'b', 't']]);
                await onRows(['id', 'email', 'ssn'], [[3, 'c', 'u']]);
            },
        });
        const { executor, audits } = harness(provider, { maskColumns: ['email'], dropColumns: ['ssn'] });
        const { onRows, chunks } = collect();
        const result = await executor.exportRows({ source: 'db', query: 'SELECT id, email FROM users' }, ALICE, {}, onRows);
        expect(result).toEqual({ success: true, source: 'db', rows: 3, truncated: false });
        expect(chunks).toEqual([
            { columns: ['id', 'email'], rows: [[1, '***'], ['1152921504606846976', '***']] },
            { columns: ['id', 'email'], rows: [[3, '***']] },
        ]);
        expect(only(calls, 'export')[0]).toMatchObject({ query: 'SELECT id, email FROM users', maxRows: 100000 });
        expect(audits.map((a) => a.event)).toEqual(['data_export']);
        expect(audits[0].metadata).toMatchObject({ source: 'db', success: true, rowCount: 3 });
    });

    it('stops after exportMaxRows rows and says it was cut', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { exportMaxRows: 3 });
        const { onRows, chunks } = collect();
        const result = await executor.exportRows({ source: 'db', query: 'SELECT n FROM t' }, ALICE, {}, onRows);
        expect(result).toEqual({ success: true, source: 'db', rows: 3, truncated: true });
        expect(chunks.flatMap((c) => c.rows)).toEqual([[1], [2], [3]]);
        expect(only(calls, 'export')[0].maxRows).toBe(3);
        // Exactly the limit and no more is not cut
        const exact = await harness(fullProvider(calls), { exportMaxRows: 4 }).executor.exportRows({ source: 'db', query: 'SELECT n FROM t' }, ALICE, {}, async () => undefined);
        expect(exact).toMatchObject({ rows: 4, truncated: false });
    });

    it('reads with one executeAsync of exportMaxRows rows when the provider cannot stream', async () => {
        const calls: Call[] = [];
        const provider = fullProvider(calls, { exportRowsAsync: undefined, onExecute: () => okResult({ columns: ['n'], rows: [[1], [2], [3], [4]], rowCount: 4 }) });
        const { executor } = harness(provider, { exportMaxRows: 3 });
        const { onRows, chunks } = collect();
        const result = await executor.exportRows({ source: 'db', query: 'SELECT n FROM t' }, ALICE, {}, onRows);
        expect(result).toEqual({ success: true, source: 'db', rows: 3, truncated: true });
        expect(chunks).toEqual([{ columns: ['n'], rows: [[1], [2], [3]] }]);
        expect(only(calls, 'execute')[0]).toMatchObject({ maxRows: 3, optionMaxRows: 3 });
        const failing = harness(fullProvider([], { exportRowsAsync: undefined, onExecute: () => okResult({ success: false, error: 'bad', rows: [], rowCount: 0 }) }));
        expect(await failing.executor.exportRows({ source: 'db', query: 'SELECT n FROM t' }, ALICE, {}, onRows)).toMatchObject({ success: false, error: 'bad' });
    });

    it('applies the statement checks to a query', async () => {
        const calls: Call[] = [];
        const { executor } = harness(fullProvider(calls), { allowedObjects: ['users'] });
        const { onRows } = collect();
        expect(await executor.exportRows({ source: 'db', query: 'DELETE FROM users' }, ALICE, {}, onRows)).toMatchObject({ errorCode: 'read_only' });
        expect(await executor.exportRows({ source: 'db', query: 'SELECT * FROM audit' }, ALICE, {}, onRows)).toMatchObject({ errorCode: 'object_not_allowed' });
        expect(await executor.exportRows({ source: 'db', query: 'SELECT 1; SELECT 2' }, ALICE, {}, onRows)).toMatchObject({ errorCode: 'single_statement' });
        expect(await executor.exportRows({ source: 'db' }, ALICE, {}, onRows)).toMatchObject({ success: false });
        expect(calls).toEqual([]);
    });

    it('exports an object the way browse reads it, page after page, up to the limit', async () => {
        const calls: Call[] = [];
        const provider = fullProvider(calls, {
            async browseObjectAsync(object, request, fields, ctx): Promise<DataExplorerBrowseResult> {
                calls.push({ op: 'browse', object, request, fields, maxRows: ctx.maxRows });
                const page = request.page ?? 1;
                const rows = Array.from({ length: 200 }, (_, i) => [(page - 1) * 200 + i]);
                return { columns: ['id'], rows, rowCount: 200, truncated: false, executionTime: 1, page, size: 200, total: 1000 };
            },
        });
        const { executor } = harness(provider, { exportMaxRows: 450 });
        const { onRows, chunks } = collect();
        const result = await executor.exportRows({ source: 'db', object: 'users' }, ALICE, {}, onRows);
        expect(result).toEqual({ success: true, source: 'db', rows: 450, truncated: true });
        expect(chunks.map((c) => c.rows.length)).toEqual([200, 200, 50]);
        expect(only(calls, 'browse').map((c) => (c.request as { page: number }).page)).toEqual([1, 2, 3]);
        expect(only(calls, 'browse')[0].object).toEqual(USERS);
        expect(await executor.exportRows({ source: 'db', object: 'x"; DROP TABLE y; --' }, ALICE, {}, onRows)).toMatchObject({ errorCode: 'unknown_object' });
        expect(only(calls, 'browse')).toHaveLength(3);
    });

    it('is not_supported for an object export without browse', async () => {
        const { executor } = harness(schemaProvider([]));
        expect(await executor.exportRows({ source: 'db', object: 'users' }, ALICE, {}, async () => undefined)).toMatchObject({ errorCode: 'not_supported' });
    });
});

describe('audit of the structured operations', () => {
    it('writes data_browse, data_count, data_describe and data_explain with the object, outcome and duration', async () => {
        const { executor, audits } = harness(fullProvider([]));
        await executor.browseObject('db', { object: 'users' }, ALICE);
        await executor.countObject('db', 'users', ALICE);
        await executor.describeObject('db', 'users', ALICE);
        await executor.explain({ source: 'db', query: 'SELECT 1' }, ALICE);
        await executor.browseObject('db', { object: 'nope' }, ALICE);
        await executor.listObjects('db', {}, ALICE);
        await sleep(5);
        expect(audits.map((a) => a.event)).toEqual(['data_browse', 'data_count', 'data_describe', 'data_explain', 'data_browse']);
        expect(audits[0]).toMatchObject({ userId: 'alice', userName: 'Alice', metadata: { source: 'db', object: 'users', success: true, rowCount: 1 } });
        expect(typeof audits[0].metadata.durationMs).toBe('number');
        expect(audits[1].metadata).toMatchObject({ object: 'users', success: true });
        expect(audits[3].metadata.object).toBeUndefined();
        expect(audits[4].metadata).toMatchObject({ success: false, error: expect.stringContaining('nope') });
    });

    it('writes nothing when the source has audit off', async () => {
        const { executor, audits } = harness(fullProvider([]), { audit: false });
        await executor.countObject('db', 'users', ALICE);
        expect(audits).toEqual([]);
    });
});

describe('registry.schemaOf', () => {
    it('reads the provider schema filtered by the source policy, and answers undefined without a schema', async () => {
        const { registry } = harness(schemaProvider([]), { allowedObjects: ['users'], dropColumns: ['ssn'] });
        const schema = await registry.schemaOf(registry.get('db')!);
        expect(schema!.tables.map((t) => t.name)).toEqual(['users']);
        expect(schema!.tables[0].columns.map((c) => c.name)).toEqual(['id', 'email']);
        const bare = harness(executeOnlyProvider([]));
        expect(await bare.registry.schemaOf(bare.registry.get('db')!)).toBeUndefined();
    });
});
