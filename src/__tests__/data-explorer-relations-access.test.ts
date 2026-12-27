/**
 * The relations (diagram) and access (the connection's permissions) operations of the data explorer: the executor's
 * rules over a fake provider (allowed objects, masked and dropped columns, limits, cache, who sees grants), the two
 * routes and the two MCP tools over `createCliServer`, and the real SQLite provider on a temp file. The catalog
 * queries of each engine are tested in the engine's own test file.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import Database from 'better-sqlite3';
import {
    DataExplorerAccessRequest,
    DataExplorerAccessResult,
    DataExplorerCaller,
    DataExplorerLanguage,
    DataExplorerObject,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    DataExplorerRelationsResult,
    DataExplorerRelationsRequest,
    IDataExplorerProvider,
} from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliUsersBuilder, UsersPluginResult } from '../../plugins/users/index';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { ACCESS_CACHE_MS } from '../../plugins/data-explorer/data-explorer-operations';

const L = DataExplorerLanguage;

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'db', description: 'Test db', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra };
}

type RelObject = DataExplorerRelationsResult['objects'][number];
const obj = (name: string, fields: [string, string?][], namespace?: string): RelObject => ({
    name,
    ...(namespace ? { namespace } : {}),
    type: 'table',
    fields: fields.map(([n, key]) => ({ name: n, type: 'int', ...(key ? { key: key as 'primary' } : {}) })),
});
const fk = (from: string, fromFields: string[], to: string, toFields: string[], extra: object = {}) => ({ name: `fk_${from}_${to}`, from: { object: from, fields: fromFields }, to: { object: to, fields: toFields }, ...extra });

const CUSTOMERS = obj('customers', [['id', 'primary'], ['email'], ['ssn']]);
const ORDERS = obj('sales.orders', [['id', 'primary'], ['customer_id', 'foreign']], 'sales');
const ITEMS = obj('order items', [['order_id', 'foreign'], ['line', 'primary'], ['sku']]);
const AUDIT = obj('audit', [['id', 'primary']]);
const EMPLOYEES = obj('employees', [['id', 'primary'], ['manager_id', 'foreign']]);

interface Log {
    relations: DataExplorerRelationsRequest[];
    access: number;
    objectsCalled: number;
}

/** A provider with a relations answer of its own and an access answer that asks the server for the objects. */
function fakeProvider(log: Log, over: { relations?: DataExplorerRelationsResult; access?: (request: DataExplorerAccessRequest) => Promise<DataExplorerAccessResult>; withMembers?: boolean } = {}): IDataExplorerProvider {
    const relations: DataExplorerRelationsResult = over.relations ?? {
        objects: [CUSTOMERS, ORDERS, ITEMS, AUDIT, EMPLOYEES],
        relations: [
            fk('sales.orders', ['customer_id'], 'customers', ['id'], { onDelete: 'cascade', onUpdate: 'no action' }),
            fk('order items', ['order_id', 'line'], 'sales.orders', ['id', 'customer_id']),
            fk('employees', ['manager_id'], 'employees', ['id']),
            fk('audit', ['id'], 'customers', ['id']),
        ],
    };
    const provider: IDataExplorerProvider = {
        async executeAsync(ctx) {
            return { success: true, source: ctx.options.name, language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, executionTime: 1, columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, error: null };
        },
        async listObjectsAsync(request) {
            const all: DataExplorerObject[] = relations.objects.map((o) => ({ name: o.name, ...(o.namespace ? { namespace: o.namespace } : {}), label: o.namespace ? o.name.split('.').pop()! : o.name, type: o.type }));
            const size = request.size ?? 50;
            const page = request.page ?? 1;
            return { items: all.slice((page - 1) * size, page * size), total: all.length };
        },
    };
    if (over.withMembers !== false) {
        provider.listRelationsAsync = async (request) => {
            log.relations.push(request);
            return relations;
        };
        provider.describeAccessAsync =
            over.access ??
            (async (request) => {
                log.access++;
                const listed = await request.objects();
                log.objectsCalled++;
                return {
                    account: { name: 'app_ro', host: '10.0.0.1', database: 'shop', superuser: false },
                    roles: ['readers'],
                    server: { product: 'Fake', version: '1.0' },
                    summary: { read: 'some', write: 'none', ddl: 'no', admin: 'no' },
                    objects: [...listed.map((o) => ({ object: o.name, ...(o.namespace ? { namespace: o.namespace } : {}), privileges: ['select'] })), { object: 'hidden_by_provider_mistake', privileges: ['select'] }],
                    grants: ['GRANT SELECT ON shop.* TO app_ro'],
                    notes: ['from the provider'],
                };
            });
    }
    return provider;
}

function harness(provider: IDataExplorerProvider, extra: Partial<DataExplorerProviderOptions> = {}) {
    const registry = new DataExplorerRegistry();
    registry.register(provider, opts(extra));
    const audits: unknown[] = [];
    const executor = new DataExplorerExecutor(registry, { audit: () => async (entry) => void audits.push(entry) });
    return { registry, executor, audits };
}

const newLog = (): Log => ({ relations: [], access: 0, objectsCalled: 0 });
const ALICE: DataExplorerCaller = { userId: 'alice', userName: 'Alice', hasPermission: (p) => p === 'data:query' };
const MANAGER: DataExplorerCaller = { userId: 'mary', userName: 'Mary', hasPermission: (p) => p === 'data:query' || p === 'data:manage' };

describe('relations through the executor', () => {
    it('lists objects named as /objects names them, with their keys and the relations among them', async () => {
        const { executor } = harness(fakeProvider(newLog()));
        const result = await executor.listRelations('db', {}, ALICE);
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.truncated).toBe(false);
        // in the order `/objects` lists them, whatever order the catalog answered
        expect(result.objects.map((o) => o.name)).toEqual(['audit', 'customers', 'employees', 'order items', 'sales.orders']);
        expect(result.objects.find((o) => o.name === 'sales.orders')).toMatchObject({ name: 'sales.orders', namespace: 'sales', label: 'orders', type: 'table' });
        expect(result.relations).toHaveLength(4);
        // composite foreign key: both fields in key order; a self reference stays; rules are kept
        expect(result.relations.find((r) => r.from.object === 'order items')).toMatchObject({ from: { fields: ['order_id', 'line'] }, to: { object: 'sales.orders', fields: ['id', 'customer_id'] } });
        expect(result.relations.find((r) => r.from.object === 'employees')).toMatchObject({ to: { object: 'employees', fields: ['id'] } });
        expect(result.relations.find((r) => r.from.object === 'sales.orders')).toMatchObject({ onDelete: 'cascade', onUpdate: 'no action' });
    });

    it('leaves out objects that allowedObjects does not allow, and the relations with an end among them', async () => {
        const { executor } = harness(fakeProvider(newLog()), { allowedObjects: ['customers', 'sales.*', 'order items', 'employees'] });
        const result = await executor.listRelations('db', {}, ALICE);
        if (!result.success) throw new Error(result.error);
        expect(result.objects.map((o) => o.name)).toEqual(['customers', 'employees', 'order items', 'sales.orders']);
        // audit is not allowed: its relation to customers is gone, the others stay
        expect(result.relations.map((r) => r.from.object)).toEqual(['sales.orders', 'order items', 'employees']);
    });

    it('leaves masked and dropped columns out of fields, and a relation over one out of the relations', async () => {
        const { executor } = harness(fakeProvider(newLog()), { dropColumns: ['customer_id'], maskColumns: ['ssn'] });
        const result = await executor.listRelations('db', {}, ALICE);
        if (!result.success) throw new Error(result.error);
        const fieldsOf = (name: string) => result.objects.find((o) => o.name === name)!.fields.map((f) => f.name);
        expect(fieldsOf('customers')).toEqual(['id', 'email']);
        expect(fieldsOf('sales.orders')).toEqual(['id']);
        // the composite key of order items touches the dropped customer_id on its other end; the plain one on sales.orders is the dropped column itself
        expect(result.relations.map((r) => r.from.object)).toEqual(['employees', 'audit']);
    });

    it('lists at most limit objects, says truncated, and drops the relations to the ones left out', async () => {
        const { executor } = harness(fakeProvider(newLog()));
        const result = await executor.listRelations('db', { limit: 2 }, ALICE);
        if (!result.success) throw new Error(result.error);
        expect(result.objects.map((o) => o.name)).toEqual(['audit', 'customers']);
        expect(result.truncated).toBe(true);
        expect(result.relations.map((r) => r.from.object)).toEqual(['audit']);
        const same = await executor.listRelations('db', { limit: 5 }, ALICE);
        expect(same.success && same.truncated).toBe(false);
        // default 200, maximum 500
        const many = obj('wide', []);
        const big: DataExplorerRelationsResult = { objects: Array.from({ length: 600 }, (_, i) => ({ ...many, name: `t${i}` })), relations: [] };
        const h = harness(fakeProvider(newLog(), { relations: big }));
        const dflt = await h.executor.listRelations('db', {}, ALICE);
        expect(dflt.success && dflt.objects.length).toBe(200);
        const max = await h.executor.listRelations('db', { limit: 9999 }, ALICE);
        expect(max.success && max.objects.length).toBe(500);
        expect(max.success && max.truncated).toBe(true);
    });

    it('answers total: the objects that matched before the limit cut the list', async () => {
        const { executor } = harness(fakeProvider(newLog()));
        const all = await executor.listRelations('db', {}, ALICE);
        expect(all.success && [all.total, all.objects.length]).toEqual([5, 5]);
        const cut = await executor.listRelations('db', { limit: 2 }, ALICE);
        expect(cut.success && [cut.total, cut.objects.length, cut.truncated]).toEqual([5, 2, true]);
        // the filters count, the limit does not
        const filtered = await executor.listRelations('db', { q: 'order', limit: 1 }, ALICE);
        expect(filtered.success && [filtered.total, filtered.objects.length]).toEqual([2, 1]);
        const none = await executor.listRelations('db', { q: 'zzz' }, ALICE);
        expect(none.success && none.total).toBe(0);
        const many = obj('wide', []);
        const big: DataExplorerRelationsResult = { objects: Array.from({ length: 600 }, (_, i) => ({ ...many, name: `t${i}` })), relations: [] };
        const h = harness(fakeProvider(newLog(), { relations: big }));
        const capped = await h.executor.listRelations('db', {}, ALICE);
        expect(capped.success && [capped.total, capped.objects.length]).toEqual([600, 200]);
    });

    it('caps the fields of an object at 60, keeps its key fields and counts the rest in moreFields', async () => {
        const fields = Array.from({ length: 70 }, (_, i): [string, string?] => (i === 65 ? [`f${i}`, 'primary'] : i === 66 ? [`f${i}`, 'foreign'] : [`f${i}`]));
        const { executor } = harness(fakeProvider(newLog(), { relations: { objects: [obj('wide', fields), obj('narrow', [['id']])], relations: [] } }));
        const result = await executor.listRelations('db', {}, ALICE);
        if (!result.success) throw new Error(result.error);
        const [narrow, wide] = result.objects;
        expect(wide.fields).toHaveLength(60);
        expect(wide.moreFields).toBe(10);
        expect(wide.fields.map((f) => f.name)).toContain('f65');
        expect(wide.fields.map((f) => f.name)).toContain('f66');
        // column order is kept
        expect(wide.fields[0].name).toBe('f0');
        expect(narrow.moreFields).toBeUndefined();
    });

    it('narrows by namespace and by q', async () => {
        const log = newLog();
        const { executor } = harness(fakeProvider(log));
        const bySchema = await executor.listRelations('db', { namespace: 'sales' }, ALICE);
        expect(bySchema.success && bySchema.objects.map((o) => o.name)).toEqual(['sales.orders']);
        expect(log.relations[0]).toEqual({ namespace: 'sales' });
        const byText = await executor.listRelations('db', { q: 'ORDER' }, ALICE);
        expect(byText.success && byText.objects.map((o) => o.name)).toEqual(['order items', 'sales.orders']);
        expect(byText.success && byText.relations).toHaveLength(1);
    });

    it('answers not_supported without the member (it does not describe every object) and when the source switches it off', async () => {
        const log = newLog();
        const bare = harness(fakeProvider(log, { withMembers: false }));
        const refused = await bare.executor.listRelations('db', {}, ALICE);
        expect(refused).toMatchObject({ success: false, errorCode: 'not_supported' });
        expect(bare.registry.getSources(ALICE)[0].capabilities).toMatchObject({ relations: false, access: false });
        const off = harness(fakeProvider(log), { relations: false, access: false });
        expect(await off.executor.listRelations('db', {}, ALICE)).toMatchObject({ success: false, errorCode: 'not_supported' });
        expect(await off.executor.describeAccess('db', {}, ALICE)).toMatchObject({ success: false, errorCode: 'not_supported' });
        expect(off.registry.getSources(ALICE)[0].capabilities).toMatchObject({ relations: false, access: false });
        expect(harness(fakeProvider(log)).registry.getSources(ALICE)[0].capabilities).toMatchObject({ relations: true, access: true });
        expect(log.relations).toHaveLength(0);
    });

    it('applies the unknown source, the source permissions, the audit and a failing provider', async () => {
        const { executor, audits } = harness(fakeProvider(newLog()), { requiredPermissions: ['data:billing'] });
        expect(await executor.listRelations('zzz', {}, ALICE)).toMatchObject({ errorCode: 'unknown_source' });
        expect(await executor.listRelations('db', {}, ALICE)).toMatchObject({ errorCode: 'forbidden' });
        const failing = harness({ ...fakeProvider(newLog()), listRelationsAsync: async () => Promise.reject(new Error('catalog down')) });
        expect(await failing.executor.listRelations('db', {}, ALICE)).toMatchObject({ success: false, error: 'catalog down' });
        const ok = harness(fakeProvider(newLog()));
        await ok.executor.listRelations('db', {}, ALICE);
        expect(ok.audits).toEqual([expect.objectContaining({ event: 'data_relations', metadata: expect.objectContaining({ source: 'db', success: true, rowCount: 5 }) })]);
        // refusals are audited too
        expect(audits).toHaveLength(1);
    });

    it('stops at the source timeout', async () => {
        const slow = fakeProvider(newLog(), {});
        slow.listRelationsAsync = (_r, ctx) => new Promise((_, reject) => ctx.signal?.addEventListener('abort', () => reject(new Error('driver aborted'))));
        const { executor } = harness(slow, { timeout: 30 });
        expect(await executor.listRelations('db', {}, ALICE)).toMatchObject({ success: false, errorCode: 'timeout' });
    });
});

describe('access through the executor', () => {
    afterEach(() => vi.restoreAllMocks());

    it('reports the account, hides grants and roles from a caller without data:manage, and shows them to one with it', async () => {
        const { executor } = harness(fakeProvider(newLog()), { readOnly: true });
        const plain = await executor.describeAccess('db', {}, ALICE);
        if (!plain.success) throw new Error(plain.error);
        expect(plain).toMatchObject({ source: 'db', account: { name: 'app_ro', host: '10.0.0.1', database: 'shop', superuser: false }, server: { product: 'Fake' }, readOnlySource: true, summary: { read: 'some', write: 'none', ddl: 'no', admin: 'no' } });
        expect(plain).not.toHaveProperty('grants');
        expect(plain).not.toHaveProperty('roles');
        const manager = await executor.describeAccess('db', {}, MANAGER);
        expect(manager.success && manager.grants).toEqual(['GRANT SELECT ON shop.* TO app_ro']);
        expect(manager.success && manager.roles).toEqual(['readers']);
        // the caller without data:manage can tell "hidden" from "none"
        expect(plain.grantsHidden).toBe(true);
        expect(manager.success && manager).not.toHaveProperty('grantsHidden');
        // a trusted in-process caller (none) gets everything
        const trusted = await executor.describeAccess('db', {}, undefined, { trusted: true });
        expect(trusted.success && trusted.grants).toBeDefined();
        expect(trusted).not.toHaveProperty('grantsHidden');
        // an open server (a caller without permission checks) too
        const open = await executor.describeAccess('db', {}, { userId: 'x' });
        expect(open.success && open.roles).toEqual(['readers']);
    });

    it('lists only the objects allowedObjects allows (and gives the provider only those), paged and searchable', async () => {
        const log = newLog();
        const seen: string[][] = [];
        const provider = fakeProvider(log);
        const inner = provider.describeAccessAsync!;
        provider.describeAccessAsync = async (request, ctx) => {
            const wrapped: DataExplorerAccessRequest = { allowed: request.allowed, objects: async () => { const list = await request.objects(); seen.push(list.map((o) => o.name)); return list; } };
            return inner(wrapped, ctx);
        };
        const { executor } = harness(provider, { allowedObjects: ['customers', 'sales.*', 'order items'] });
        const result = await executor.describeAccess('db', {}, ALICE);
        if (!result.success) throw new Error(result.error);
        expect(seen).toEqual([['customers', 'sales.orders', 'order items']]);
        // the provider's own mistake (an object outside the list) is filtered by the server as well
        expect(result.objects.items.map((o) => o.object)).toEqual(['customers', 'sales.orders', 'order items']);
        expect(result.objects.total).toBe(3);
        const page = await executor.describeAccess('db', { page: 2, size: 2 }, ALICE);
        expect(page.success && page.objects).toEqual({ items: [{ object: 'order items', privileges: ['select'] }], total: 3 });
        const search = await executor.describeAccess('db', { q: 'ORD' }, ALICE);
        expect(search.success && search.objects.items.map((o) => o.object)).toEqual(['sales.orders', 'order items']);
        // the summary is about all objects, not about the search
        expect(search.success && search.summary.read).toBe('some');
    });

    it('keeps the answer 60 seconds per source and reads again on refresh', async () => {
        let now = 1_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const log = newLog();
        const { executor } = harness(fakeProvider(log));
        await executor.describeAccess('db', {}, ALICE);
        await executor.describeAccess('db', { page: 1 }, MANAGER);
        expect(log.access).toBe(1);
        now += ACCESS_CACHE_MS - 1;
        await executor.describeAccess('db', {}, ALICE);
        expect(log.access).toBe(1);
        await executor.describeAccess('db', { refresh: true }, ALICE);
        expect(log.access).toBe(2);
        now += ACCESS_CACHE_MS;
        await executor.describeAccess('db', {}, ALICE);
        expect(log.access).toBe(3);
        // the cache holds one answer for every caller: the grants are still hidden from the one without data:manage
        const again = await executor.describeAccess('db', {}, ALICE);
        expect(again.success && 'grants' in again).toBe(false);
    });

    it('does not keep a failed answer, and says the source is read-only although the account may write', async () => {
        let fail = true;
        const provider = fakeProvider(newLog(), {
            access: async () => {
                if (fail) throw new Error('connection refused');
                return { account: { name: 'root' }, server: { product: 'Fake', version: '2' }, summary: { read: 'all', write: 'all', ddl: 'yes', admin: 'yes' }, objects: [], notes: [] };
            },
        });
        const { executor } = harness(provider, { readOnly: true });
        expect(await executor.describeAccess('db', {}, ALICE)).toMatchObject({ success: false, error: 'connection refused' });
        fail = false;
        const result = await executor.describeAccess('db', {}, ALICE);
        if (!result.success) throw new Error(result.error);
        expect(result.readOnlySource).toBe(true);
        expect(result.notes).toContain('The source is read-only here although the account may write.');
        const writable = harness(provider, { readOnly: false });
        const w = await writable.executor.describeAccess('db', {}, ALICE);
        expect(w.success && w.notes).toEqual([]);
    });

    it('does not list the objects when the provider does not ask for them', async () => {
        const log = newLog();
        const listed = vi.fn();
        const provider = fakeProvider(log, {
            access: async () => ({ account: { name: 'default' }, server: { product: 'Redis', version: '7' }, summary: { read: 'all', write: 'all', ddl: 'no', admin: 'yes' }, objects: [], notes: [] }),
        });
        provider.listObjectsAsync = async () => {
            listed();
            return { items: [], total: 0 };
        };
        const { executor } = harness(provider);
        const result = await executor.describeAccess('db', {}, ALICE);
        expect(result.success && result.objects).toEqual({ items: [], total: 0 });
        expect(listed).not.toHaveBeenCalled();
    });

    it('applies unknown source, permissions and the audit', async () => {
        const { executor, audits } = harness(fakeProvider(newLog()));
        expect(await executor.describeAccess('zzz', {}, ALICE)).toMatchObject({ errorCode: 'unknown_source' });
        await executor.describeAccess('db', {}, ALICE);
        expect(audits).toEqual([expect.objectContaining({ event: 'data_access' })]);
        const hidden = harness(fakeProvider(newLog()), { requiredPermissions: ['data:billing'] });
        expect(await hidden.executor.describeAccess('db', {}, ALICE)).toMatchObject({ errorCode: 'forbidden' });
    });
});

// ── Routes and MCP ──────────────────────────────────────────────────

const V1 = '/api/v1/qcli';
const DE = '/api/qcli/data-explorer';
const MCP = '/api/qcli/mcp';
const ROOT_PASS = 'rootpass1';

let dir: string;
let cli: CliServerResult;
let users: UsersPluginResult;
let server: http.Server;
let root: string;
const tokens: Record<string, string> = {};
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const as = (name: string) => bearer(tokens[name]);
const routeLog = newLog();

async function login(name: string, password: string): Promise<string> {
    const res = await request(cli.app).post(`${V1}/sessions`).send({ username: name, password });
    expect(res.status).toBe(201);
    return res.body.token as string;
}

async function createUser(name: string, groups: string[]): Promise<void> {
    await request(cli.app).post(`${V1}/users`).set(bearer(root)).send({ name, email: `${name}@x.io`, password: `${name}-pass1`, groups }).expect(201);
    tokens[name] = await login(name, `${name}-pass1`);
}

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-dx-relacc-'));
    const file = path.join(dir, 'shop.db');
    const db = new Database(file);
    db.exec(`PRAGMA foreign_keys = ON;
        CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT NOT NULL);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE ON UPDATE SET NULL, total NUMERIC);
        CREATE TABLE "order items" (order_id INTEGER NOT NULL REFERENCES orders(id), line INTEGER NOT NULL, sku TEXT, PRIMARY KEY (order_id, line));
        CREATE TABLE "line notes" (order_id INTEGER, line INTEGER, note TEXT, FOREIGN KEY (order_id, line) REFERENCES "order items" (order_id, line));
        CREATE TABLE employees (id INTEGER PRIMARY KEY, manager_id INTEGER REFERENCES employees);
        CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100;`);
    db.close();

    cli = createCliServer({
        mcp: true,
        configure: (b) => {
            b.addDataExplorerProvider(fakeProvider(routeLog), opts({ name: 'fake' }));
            b.addDataExplorerProvider(fakeProvider(routeLog, { withMembers: false }), opts({ name: 'bare' }));
            b.addDataExplorerProvider(fakeProvider(routeLog), opts({ name: 'billing', requiredPermissions: ['data:billing'] }));
            b.addDataExplorerProvider(fakeProvider(routeLog), opts({ name: 'limited', rateLimit: { maxQueries: 2, windowSeconds: 60 } }));
            b.addDataExplorerProvider(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'lite', dialect: 'sqlite', readOnly: true }));
        },
    });
    users = new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setProtectServer(true).build(() => {});
    await users.ready;
    cli.mountPlugin(users);
    server = http.createServer(cli.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    root = await login('root', ROOT_PASS);
    const group = (name: string, permissions: string[]) => request(cli.app).post(`${V1}/groups`).set(bearer(root)).send({ name, permissions }).expect(201);
    await group('queriers', ['data:query', 'commands:execute']);
    await group('managers', ['data:query', 'data:manage', 'commands:execute']);
    await group('nodata', ['data:billing', 'commands:execute']);
    await createUser('querier', ['queriers']);
    await createUser('manager', ['managers']);
    await createUser('nodata', ['nodata']);
});

afterAll(async () => {
    cli?.eventSocketManager.dispose();
    cli?.logSocketManager.dispose();
    users?.dispose();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
});

const get = (url: string, who = 'querier') => request(cli.app).get(`${DE}${url}`).set(as(who));

describe('GET /relations', () => {
    it('answers the objects and relations of a source', async () => {
        const res = await get('/relations?source=fake').expect(200);
        expect(res.body).toMatchObject({ source: 'fake', truncated: false, total: 5 });
        expect(res.body).not.toHaveProperty('success');
        expect(res.body.objects).toHaveLength(5);
        expect(res.body.relations).toHaveLength(4);
        const limited = (await get('/relations?source=fake&limit=2&namespace=sales').expect(200)).body;
        expect(limited.objects.map((o: any) => o.name)).toEqual(['sales.orders']);
    });

    it('uses the contract status codes', async () => {
        await get('/relations').expect(400);
        await get('/relations?source=fake&limit=0').expect(400);
        await get('/relations?source=fake&limit=501').expect(400);
        await get('/relations?source=fake&limit=abc').expect(400);
        expect((await get('/relations?source=zzz').expect(404)).body.errorCode).toBe('unknown_source');
        const unsupported = await get('/relations?source=bare').expect(400);
        expect(unsupported.body).toMatchObject({ errorCode: 'not_supported' });
        await get('/relations?source=billing').expect(403);
        await get('/relations?source=fake', 'nodata').expect(403);
        await request(cli.app).get(`${DE}/relations?source=fake`).expect(401);
    });

    it('is rate limited like the neighbouring read routes', async () => {
        await get('/relations?source=limited').expect(200);
        await get('/relations?source=limited').expect(200);
        const third = await get('/relations?source=limited').expect(429);
        expect(third.body.errorCode).toBe('rate_limited');
    });

    it('reads a real SQLite database: keys, composite foreign keys, a self reference and the rules', async () => {
        const res = (await get('/relations?source=lite').expect(200)).body;
        expect(res.objects.map((o: any) => o.name)).toEqual(['big_orders', 'customers', 'employees', 'line notes', 'order items', 'orders']);
        const fieldsOf = (name: string) => res.objects.find((o: any) => o.name === name).fields;
        expect(fieldsOf('customers')).toEqual([
            { name: 'id', type: 'INTEGER', nullable: false, key: 'primary' },
            { name: 'email', type: 'TEXT', nullable: true, key: 'unique' },
            { name: 'name', type: 'TEXT', nullable: false },
        ]);
        expect(fieldsOf('orders').find((f: any) => f.name === 'customer_id')).toMatchObject({ key: 'foreign' });
        expect(fieldsOf('order items').map((f: any) => [f.name, f.key])).toEqual([['order_id', 'primary'], ['line', 'primary'], ['sku', undefined]]);
        expect(res.objects.find((o: any) => o.name === 'big_orders').type).toBe('view');
        const rels = res.relations as any[];
        expect(rels).toHaveLength(4);
        expect(rels.find((r) => r.from.object === 'orders')).toEqual({ from: { object: 'orders', fields: ['customer_id'] }, to: { object: 'customers', fields: ['id'] }, onDelete: 'cascade', onUpdate: 'set null' });
        expect(rels.find((r) => r.from.object === 'line notes')).toMatchObject({ from: { fields: ['order_id', 'line'] }, to: { object: 'order items', fields: ['order_id', 'line'] } });
        // written without a target column: the parent's primary key
        expect(rels.find((r) => r.from.object === 'employees')).toMatchObject({ to: { object: 'employees', fields: ['id'] } });
        expect(rels.find((r) => r.from.object === 'order items')).toMatchObject({ onDelete: 'no action', onUpdate: 'no action' });
    });
});

describe('GET /access', () => {
    it('hides grants and roles without data:manage and shows them with it', async () => {
        const plain = (await get('/access?source=fake').expect(200)).body;
        expect(plain).toMatchObject({ source: 'fake', account: { name: 'app_ro' }, readOnlySource: true, summary: { read: 'some', write: 'none', ddl: 'no', admin: 'no' } });
        expect(plain).not.toHaveProperty('grants');
        expect(plain).not.toHaveProperty('roles');
        expect(plain.grantsHidden).toBe(true);
        const manager = (await get('/access?source=fake&refresh=true', 'manager').expect(200)).body;
        expect(manager).not.toHaveProperty('grantsHidden');
        expect(manager.grants).toEqual(['GRANT SELECT ON shop.* TO app_ro']);
        expect(manager.roles).toEqual(['readers']);
    });

    it('pages and searches the objects and uses the contract status codes', async () => {
        const page = (await get('/access?source=fake&page=2&size=2').expect(200)).body;
        // the five objects and the provider's own extra one (without allowedObjects nothing filters it)
        expect(page.objects.total).toBe(6);
        expect(page.objects.items).toHaveLength(2);
        const search = (await get('/access?source=fake&q=order').expect(200)).body;
        expect(search.objects.items.map((o: any) => o.object)).toEqual(['sales.orders', 'order items']);
        await get('/access').expect(400);
        await get('/access?source=fake&page=0').expect(400);
        await get('/access?source=fake&refresh=maybe').expect(400);
        await get('/access?source=zzz').expect(404);
        expect((await get('/access?source=bare').expect(400)).body.errorCode).toBe('not_supported');
        await get('/access?source=billing').expect(403);
        await get('/access?source=fake', 'nodata').expect(403);
    });

    it('describes a real SQLite file: no account, the file is the account', async () => {
        const res = (await get('/access?source=lite').expect(200)).body;
        expect(res).toMatchObject({ account: { name: 'shop.db' }, server: { product: 'SQLite' }, readOnlySource: true, summary: { read: 'all', write: 'all', ddl: 'yes', admin: 'no' } });
        expect(res).not.toHaveProperty('grants');
        // nothing exists to hide on SQLite
        expect(res).not.toHaveProperty('grantsHidden');
        expect(res.notes).toContain('The source is read-only here although the account may write.');
        expect(res.objects.items.find((o: any) => o.object === 'customers').privileges).toEqual(['select', 'insert', 'update', 'delete']);
        expect(res.objects.items.find((o: any) => o.object === 'big_orders').privileges).toEqual(['select']);
    });

    it('lists the capabilities in /sources', async () => {
        const sources = (await get('/sources').expect(200)).body;
        expect(sources.find((s: any) => s.name === 'fake').capabilities).toMatchObject({ relations: true, access: true });
        expect(sources.find((s: any) => s.name === 'bare').capabilities).toMatchObject({ relations: false, access: false });
        expect(sources.find((s: any) => s.name === 'lite').capabilities).toMatchObject({ relations: true, access: true });
    });
});

describe('MCP tools data_relations and data_access', () => {
    let rpcId = 1;
    const rpc = (method: string, params: unknown, who = 'querier') =>
        request(cli.app)
            .post(MCP)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .set(as(who))
            .send(JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }));
    const tool = async (name: string, args: object, who = 'querier') => (await rpc('tools/call', { name, arguments: args }, who).expect(200)).body;

    it('lists them with their input schemas, for a caller with data:query only', async () => {
        const tools = (await rpc('tools/list', {}).expect(200)).body.result.tools as any[];
        const relations = tools.find((t) => t.name === 'data_relations');
        const access = tools.find((t) => t.name === 'data_access');
        expect(relations.inputSchema.required).toEqual(['source']);
        expect(relations.inputSchema.properties).toHaveProperty('limit');
        expect(relations.inputSchema.properties).toHaveProperty('namespace');
        expect(access.inputSchema.required).toEqual(['source']);
        expect(access.inputSchema.properties).toHaveProperty('refresh');
        expect(relations.description.length).toBeGreaterThan(40);
        const bare = (await rpc('tools/list', {}, 'nodata').expect(200)).body.result.tools.map((t: any) => t.name);
        expect(bare).not.toContain('data_relations');
        expect(bare).not.toContain('data_access');
        expect((await tool('data_relations', { source: 'fake' }, 'nodata')).error?.code).toBe(-32602);
        expect((await tool('data_access', { source: 'fake' }, 'nodata')).error?.code).toBe(-32602);
    });

    it('runs them through the executor with the same permission rule for grants', async () => {
        const rel = await tool('data_relations', { source: 'fake', limit: 2 });
        expect(rel.result.isError).toBe(false);
        expect(rel.result.structuredContent).toMatchObject({ source: 'fake', truncated: true, total: 5 });
        const plain = await tool('data_access', { source: 'fake', refresh: true });
        expect(plain.result.structuredContent).toMatchObject({ source: 'fake', account: { name: 'app_ro' } });
        expect(plain.result.structuredContent).not.toHaveProperty('grants');
        expect(plain.result.structuredContent.grantsHidden).toBe(true);
        const manager = await tool('data_access', { source: 'fake', refresh: true }, 'manager');
        expect(manager.result.structuredContent.grants).toEqual(['GRANT SELECT ON shop.* TO app_ro']);
    });

    it('answers the failures as tool errors', async () => {
        for (const [name, args] of [
            ['data_relations', { source: 'bare' }],
            ['data_access', { source: 'bare' }],
            ['data_relations', { source: 'zzz' }],
            ['data_access', { source: 'billing' }],
        ] as [string, object][]) {
            const res = await tool(name, args);
            expect(res.result.isError, name + JSON.stringify(args)).toBe(true);
        }
    });
});

describe('SQLite provider on a file it may not write', () => {
    it('reports write none and ddl no for a read-only file', async () => {
        const file = path.join(dir, 'ro.db');
        const db = new Database(file);
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY); CREATE VIEW v AS SELECT * FROM t;');
        db.close();
        fs.chmodSync(file, 0o444);
        const { executor } = harness(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), { dialect: 'sqlite', readOnly: false });
        const result = await executor.describeAccess('db', {}, ALICE);
        if (!result.success) throw new Error(result.error);
        // a root user can write to a 0444 file: only assert what holds for the user running the tests
        let writable = true;
        try {
            fs.accessSync(file, fs.constants.W_OK);
        } catch {
            writable = false;
        }
        expect(result.summary).toEqual({ read: 'all', write: writable ? 'all' : 'none', ddl: writable ? 'yes' : 'no', admin: 'no' });
        expect(result.objects.items.find((o) => o.object === 't')?.privileges).toEqual(writable ? ['select', 'insert', 'update', 'delete'] : ['select']);
        expect(result.account.name).toBe('ro.db');
    });

    it('reports a memory database as writable', async () => {
        const { executor } = harness(new SqlDataExplorerProvider({ type: 'sqlite' }), { dialect: 'sqlite' });
        const result = await executor.describeAccess('db', {}, ALICE);
        expect(result.success && result.account.name).toBe(':memory:');
        expect(result.success && result.summary.write).toBe('all');
    });
});

describe('what each engine offers', () => {
    it('lists the relations of the SQL engines only and describes the account of every engine', async () => {
        const { PostgresDataExplorerProvider } = await import('../../plugins/data-explorer-postgres/postgres-data-explorer-provider');
        const { MysqlDataExplorerProvider } = await import('../../plugins/data-explorer-mysql/mysql-data-explorer-provider');
        const { MssqlDataExplorerProvider } = await import('../../plugins/data-explorer-mssql/mssql-data-explorer-provider');
        const { MongoDataExplorerProvider } = await import('../../plugins/data-explorer-mongo/mongo-data-explorer-provider');
        const { RedisDataExplorerProvider } = await import('../../plugins/data-explorer-redis/redis-data-explorer-provider');
        const { ElasticsearchDataExplorerProvider } = await import('../../plugins/data-explorer-elasticsearch/elasticsearch-data-explorer-provider');
        const sql: IDataExplorerProvider[] = [
            new SqlDataExplorerProvider({ type: 'sqlite' }),
            new PostgresDataExplorerProvider({ connectionString: 'postgresql://x@localhost/x' }),
            new MysqlDataExplorerProvider({ connectionString: 'mysql://x@localhost/x' }),
            new MssqlDataExplorerProvider({ connectionString: 'Server=localhost;Database=x' }),
        ];
        const other: IDataExplorerProvider[] = [
            new MongoDataExplorerProvider({ connectionString: 'mongodb://localhost', database: 'x' }),
            new RedisDataExplorerProvider({ connectionString: 'redis://localhost' }),
            new ElasticsearchDataExplorerProvider({ node: 'http://localhost:9200' }),
        ];
        for (const p of sql) expect(typeof p.listRelationsAsync).toBe('function');
        for (const p of other) expect(p.listRelationsAsync).toBeUndefined();
        for (const p of [...sql, ...other]) expect(typeof p.describeAccessAsync).toBe('function');
    });

    it('leaves out of the per-object list the objects the account has no privilege on', async () => {
        const provider = fakeProvider(newLog(), {
            access: async () => ({
                account: { name: 'a' },
                server: { product: 'Fake', version: '1' },
                summary: { read: 'some', write: 'none', ddl: 'no', admin: 'no' },
                objects: [{ object: 'customers', privileges: ['select'] }, { object: 'audit', privileges: [] }],
                notes: [],
            }),
        });
        const { executor } = harness(provider);
        const result = await executor.describeAccess('db', {}, ALICE);
        expect(result.success && result.objects).toEqual({ items: [{ object: 'customers', privileges: ['select'] }], total: 1 });
    });
});
