/**
 * Saved queries of the data explorer: the three stores (memory, JSON file, database on SQLite) against one suite, the
 * service rules through the routes with the users plugin (private by default, shared for the people who may use the
 * source, `data:manage` for everything shared), an open server, and the plugin entry's choice of store (spec: web-cli
 * docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md, "Saved queries").
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import Database from 'better-sqlite3';
import { DataExplorerLanguage, DataExplorerOutputFormat, DataExplorerProviderOptions, IDataExplorerProvider } from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliUsersBuilder, UsersPluginResult, InMemoryAuditStore } from '../../plugins/users/index';
import { sqliteConnection } from '../../plugins/databases/index';
import * as databasesEntry from '../../plugins/databases/plugin';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import { MemorySavedQueryStore } from '../../plugins/data-explorer/saved-queries/memory-store';
import { JsonSavedQueryStore } from '../../plugins/data-explorer/saved-queries/json-store';
import { SqlSavedQueryStore } from '../../plugins/data-explorer/saved-queries/sql-store';
import { SavedQueryService, SAVED_QUERY_LIMITS } from '../../plugins/data-explorer/saved-queries/service';
import type { SavedQueryAuditEntry, SavedQuerySourceView } from '../../plugins/data-explorer/saved-queries/service';
import type { DataExplorerSavedQueryStore, SavedQueryFilter, SavedQueryInput, SavedQueryVisibility } from '../../plugins/data-explorer/saved-queries/store';

const L = DataExplorerLanguage;
const V1 = '/api/v1/qcli';
const DE = '/api/qcli/data-explorer';
const SQ = `${DE}/saved-queries`;
const ROOT_PASS = 'rootpass1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
};
afterAll(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const input = (over: Partial<SavedQueryInput> = {}): SavedQueryInput => ({ name: 'q', description: '', source: 'pg', language: 'sql', query: 'select 1', shared: false, ...over });

// ── The stores ──────────────────────────────────────────────────────

interface Made {
    store: DataExplorerSavedQueryStore;
    close(): void;
}
const FACTORIES: Record<string, () => Made> = {
    memory: () => ({ store: new MemorySavedQueryStore(), close: () => undefined }),
    json: () => ({ store: new JsonSavedQueryStore({ file: path.join(tempDir('qcli-sq-json-'), 'saved-queries.json') }), close: () => undefined }),
    database: () => {
        const db = new Database(path.join(tempDir('qcli-sq-db-'), 'sq.db'));
        return { store: new SqlSavedQueryStore({ connection: sqliteConnection(db) }), close: () => db.close() };
    },
};

const vis = (over: Partial<SavedQueryVisibility> = {}): SavedQueryVisibility => ({ userId: 'u1', manage: false, sources: ['pg', 'lite'], knownSources: ['pg', 'lite', 'secret'], languages: ['sql'], ...over });
const filter = (over: Partial<SavedQueryFilter> = {}): SavedQueryFilter => ({ ...vis(), scope: 'all', page: 1, size: 20, ...over });
const names = async (store: DataExplorerSavedQueryStore, over: Partial<SavedQueryFilter> = {}) => (await store.list(filter(over))).items.map((q) => q.name);
const owner = (id: string) => ({ id, name: `name-${id}` });

describe.each(Object.keys(FACTORIES))('saved query store: %s', (kind) => {
    let made: Made;
    let store: DataExplorerSavedQueryStore;
    beforeAll(() => {
        made = FACTORIES[kind]();
        store = made.store;
    });
    afterAll(() => made.close());

    it('reports its kind and becomes ready', async () => {
        expect(store.kind).toBe(kind);
        await store.ready;
    });

    it('creates (version 1, new id, both times now, copies kept), gets, and answers undefined for an unknown id', async () => {
        const before = Date.now();
        const created = await store.create(input({ name: 'first', description: 'd', parameters: { a: 1, b: ['x'] } }), owner('u1'));
        expect(created).toMatchObject({ name: 'first', description: 'd', source: 'pg', language: 'sql', query: 'select 1', parameters: { a: 1, b: ['x'] }, shared: false, ownerId: 'u1', ownerName: 'name-u1', version: 1 });
        expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
        expect(created.createdAt).toBe(created.updatedAt);
        expect(Date.parse(created.createdAt)).toBeGreaterThanOrEqual(before - 1);
        expect(await store.get(created.id)).toEqual(created);
        expect(await store.get('nope')).toBeUndefined();
        created.parameters!.a = 99;
        expect((await store.get(created.id))!.parameters).toEqual({ a: 1, b: ['x'] });
        expect(await store.delete(created.id)).toBe(true);
        expect(await store.delete(created.id)).toBe(false);
    });

    it('stores hostile text as data (quotes, SQL, unicode, percent signs)', async () => {
        const name = `x'); DROP TABLE y; -- "é" 日本 % _`;
        const created = await store.create(input({ name, query: `select '${name}'`, parameters: { "k'": "v'" } }), owner('u1'));
        expect(await store.get(created.id)).toMatchObject({ name, query: `select '${name}'`, parameters: { "k'": "v'" } });
        await store.delete(created.id);
    });

    describe('listing', () => {
        const mk = (name: string, who: string, over: Partial<SavedQueryInput> = {}) => store.create(input({ name, ...over }), owner(who));
        beforeAll(async () => {
            for (const q of (await store.list(filter({ scope: 'all', userId: 'u1', manage: true, size: 100 }))).items) await store.delete(q.id);
            await mk('alpha', 'u1');
            await mk('Beta', 'u1', { shared: true });
            await mk('gamma', 'u2', { description: 'the Quick fox' });
            await mk('delta', 'u2', { shared: true });
            await mk('epsilon', 'u2', { shared: true, source: 'secret' });
            await mk('zeta', 'u2', { shared: true, source: null });
            await mk('eta', 'u2', { shared: true, source: null, language: 'json' });
            await mk('theta', 'u2', { shared: true, source: 'gone' });
            await mk('iota', 'u1', { source: 'gone' });
        });

        it('shows a caller their own queries and the shared ones of the sources and languages they may use', async () => {
            expect(await names(store)).toEqual(['alpha', 'Beta', 'delta', 'iota', 'zeta']);
        });

        it('scope mine is their own only; scope shared is the shared ones, their own included', async () => {
            expect(await names(store, { scope: 'mine' })).toEqual(['alpha', 'Beta', 'iota']);
            expect(await names(store, { scope: 'shared' })).toEqual(['Beta', 'delta', 'zeta']);
            expect(await names(store, { scope: 'mine', userId: 'nobody' })).toEqual([]);
        });

        it('a manager also sees shared queries of sources that no longer exist, never those of sources they may not use', async () => {
            expect(await names(store, { manage: true })).toEqual(['alpha', 'Beta', 'delta', 'iota', 'theta', 'zeta']);
            expect(await names(store, { manage: true, scope: 'shared' })).toEqual(['Beta', 'delta', 'theta', 'zeta']);
            expect(await names(store, { manage: true, sources: ['pg', 'lite', 'secret'], languages: ['sql', 'json'] })).toEqual(['alpha', 'Beta', 'delta', 'epsilon', 'eta', 'iota', 'theta', 'zeta']);
        });

        it('a language the caller may use makes the any-source queries of that language visible', async () => {
            expect(await names(store, { languages: ['json'], sources: [] })).toEqual(['alpha', 'Beta', 'eta', 'iota']);
        });

        it('source narrows to that source plus the any-source queries of its language', async () => {
            expect(await names(store, { source: 'pg', sourceLanguage: 'sql' })).toEqual(['alpha', 'Beta', 'delta', 'zeta']);
            expect(await names(store, { source: 'pg' })).toEqual(['alpha', 'Beta', 'delta']);
            expect(await names(store, { source: 'gone' })).toEqual(['iota']);
        });

        it('q is a case-insensitive substring of the name or the description', async () => {
            expect(await names(store, { q: 'ETA' })).toEqual(['Beta', 'zeta']);
            expect(await names(store, { q: 'quick FOX', userId: 'u2' })).toEqual(['gamma']);
            expect(await names(store, { q: 'nothing' })).toEqual([]);
        });

        it('q takes % and _ literally', async () => {
            await mk('50% off_now!', 'u1');
            await mk('plain', 'u1');
            expect(await names(store, { q: '%' })).toEqual(['50% off_now!']);
            expect(await names(store, { q: '_' })).toEqual(['50% off_now!']);
            expect(await names(store, { q: '!' })).toEqual(['50% off_now!']);
            expect(await names(store, { q: '[' })).toEqual([]);
            expect(await names(store, { q: 'off_now' })).toEqual(['50% off_now!']);
            for (const q of (await store.list(filter({ q: 'plain' }))).items.concat((await store.list(filter({ q: 'off_now' }))).items)) await store.delete(q.id);
        });

        it('pages the ordered list and counts the total', async () => {
            const first = await store.list(filter({ size: 2 }));
            expect(first.items.map((q) => q.name)).toEqual(['alpha', 'Beta']);
            expect(first.total).toBe(5);
            expect((await store.list(filter({ size: 2, page: 2 }))).items.map((q) => q.name)).toEqual(['delta', 'iota']);
            expect((await store.list(filter({ size: 2, page: 3 }))).items.map((q) => q.name)).toEqual(['zeta']);
            expect((await store.list(filter({ size: 2, page: 4 }))).items).toEqual([]);
        });

        it('orders by name without regard to case, then by the last change first', async () => {
            const older = await mk('same', 'u1');
            await sleep(5);
            const newer = await mk('SAME', 'u1');
            expect((await store.list(filter({ q: 'same' }))).items.map((q) => q.id)).toEqual([newer.id, older.id]);
            await sleep(5);
            const updated = await store.update(older.id, input({ name: 'same' }), 1);
            expect(updated.ok).toBe(true);
            expect((await store.list(filter({ q: 'same' }))).items.map((q) => q.id)).toEqual([older.id, newer.id]);
            await store.delete(older.id);
            await store.delete(newer.id);
        });
    });

    describe('update, delete, count', () => {
        it('updates with the right version: new fields, version + 1, same owner and creation time, new update time', async () => {
            const created = await store.create(input({ name: 'u', parameters: { a: 1 } }), owner('u1'));
            await sleep(5);
            const result = await store.update(created.id, input({ name: 'renamed', description: 'dd', source: null, language: 'json', query: '{}', shared: true }), 1);
            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.query).toMatchObject({ id: created.id, name: 'renamed', description: 'dd', source: null, language: 'json', query: '{}', shared: true, ownerId: 'u1', ownerName: 'name-u1', createdAt: created.createdAt, version: 2 });
            expect(result.query).not.toHaveProperty('parameters');
            expect(result.query.updatedAt > created.updatedAt).toBe(true);
            expect(await store.get(created.id)).toEqual(result.query);
            await store.delete(created.id);
        });

        it('a wrong version is a conflict that carries the stored query and changes nothing; a missing id is missing', async () => {
            const created = await store.create(input({ name: 'v' }), owner('u1'));
            const first = await store.update(created.id, input({ name: 'v2' }), 1);
            expect(first.ok).toBe(true);
            const stale = await store.update(created.id, input({ name: 'v3' }), 1);
            expect(stale).toMatchObject({ ok: false, reason: 'conflict', current: { name: 'v2', version: 2 } });
            expect((await store.get(created.id))!.name).toBe('v2');
            expect(await store.update('nope', input(), 1)).toEqual({ ok: false, reason: 'missing' });
            await store.delete(created.id);
        });

        it('of two concurrent updates with the same version exactly one wins', async () => {
            const created = await store.create(input({ name: 'race' }), owner('u1'));
            const results = await Promise.all(Array.from({ length: 6 }, (_, i) => store.update(created.id, input({ name: `race-${i}` }), 1)));
            expect(results.filter((r) => r.ok)).toHaveLength(1);
            expect(results.filter((r) => !r.ok && r.reason === 'conflict')).toHaveLength(5);
            const winner = results.find((r) => r.ok) as { ok: true; query: { name: string } };
            const stored = await store.get(created.id);
            expect(stored).toMatchObject({ version: 2, name: winner.query.name });
            await store.delete(created.id);
        });

        it('counts the queries of an owner', async () => {
            const base = await store.countByOwner('counted');
            const a = await store.create(input(), owner('counted'));
            const b = await store.create(input({ shared: true }), owner('counted'));
            expect(await store.countByOwner('counted')).toBe(base + 2);
            expect(await store.countByOwner('nobody-at-all')).toBe(0);
            await store.delete(a.id);
            await store.delete(b.id);
            expect(await store.countByOwner('counted')).toBe(base);
        });
    });
});

describe('the JSON file store', () => {
    it('survives a restart: a second instance on the same file has the queries, the versions and the order', async () => {
        const file = path.join(tempDir('qcli-sq-json-restart-'), 'nested', 'saved-queries.json');
        const first = new JsonSavedQueryStore({ file });
        const a = await first.create(input({ name: 'a', parameters: { p: 1 } }), owner('u1'));
        await first.create(input({ name: 'b', shared: true }), owner('u2'));
        await first.update(a.id, input({ name: 'a2' }), 1);
        const second = new JsonSavedQueryStore({ file });
        expect(await names(second, { userId: 'u1' })).toEqual(['a2', 'b']);
        expect(await second.get(a.id)).toMatchObject({ name: 'a2', version: 2 });
        expect(await second.get(a.id)).not.toHaveProperty('parameters');
        expect(await second.countByOwner('u1')).toBe(1);
        await second.delete(a.id);
        expect(await names(new JsonSavedQueryStore({ file }), { userId: 'u1' })).toEqual(['b']);
        // the file holds no leftover temp file and is valid JSON
        expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(['saved-queries.json']);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).items).toHaveLength(1);
    });

    it('starts empty from a missing file and does not create it until something is written', async () => {
        const dir = tempDir('qcli-sq-json-missing-');
        const file = path.join(dir, 'saved-queries.json');
        const store = new JsonSavedQueryStore({ file });
        expect((await store.list(filter())).total).toBe(0);
        expect(fs.existsSync(file)).toBe(false);
    });

    it('recovers from a corrupt file: moves it aside, starts empty, warns once, and writes a fresh file', async () => {
        const dir = tempDir('qcli-sq-json-corrupt-');
        const file = path.join(dir, 'saved-queries.json');
        fs.writeFileSync(file, '{ "items": [ {"id": ');
        const warnings: string[] = [];
        const store = new JsonSavedQueryStore({ file, warn: (m) => warnings.push(m) });
        expect((await store.list(filter())).total).toBe(0);
        expect(warnings).toHaveLength(1);
        const moved = fs.readdirSync(dir).filter((f) => /^saved-queries\.corrupt-\d+\.json$/.test(f));
        expect(moved).toHaveLength(1);
        expect(fs.readFileSync(path.join(dir, moved[0]), 'utf8')).toContain('"items"');
        expect(fs.existsSync(file)).toBe(false);
        await store.create(input({ name: 'fresh' }), owner('u1'));
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).items).toHaveLength(1);
    });

    it('treats a file of the wrong shape as corrupt and drops a damaged entry', async () => {
        const dir = tempDir('qcli-sq-json-shape-');
        const file = path.join(dir, 'saved-queries.json');
        fs.writeFileSync(file, '[1, 2]');
        const warnings: string[] = [];
        expect((await new JsonSavedQueryStore({ file, warn: (m) => warnings.push(m) }).list(filter())).total).toBe(0);
        expect(warnings).toHaveLength(1);

        const good = { id: 'g', name: 'good', description: '', source: 'pg', language: 'sql', query: 'select 1', shared: false, ownerId: 'u1', ownerName: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', version: 1 };
        const file2 = path.join(dir, 'two.json');
        fs.writeFileSync(file2, JSON.stringify({ format: 1, items: [good, { id: 5 }, 'x'] }));
        expect(await names(new JsonSavedQueryStore({ file: file2 }))).toEqual(['good']);
    });

    it('undoes a change whose write failed', async () => {
        const dir = tempDir('qcli-sq-json-fail-');
        const file = path.join(dir, 'saved-queries.json');
        const store = new JsonSavedQueryStore({ file });
        const a = await store.create(input({ name: 'a' }), owner('u1'));
        // a directory where the temp file goes makes the write fail
        fs.mkdirSync(`${file}.${process.pid}.tmp`);
        await expect(store.create(input({ name: 'b' }), owner('u1'))).rejects.toThrow();
        await expect(store.update(a.id, input({ name: 'a2' }), 1)).rejects.toThrow();
        await expect(store.delete(a.id)).rejects.toThrow();
        expect(await names(store, { userId: 'u1' })).toEqual(['a']);
        expect((await store.get(a.id))!.version).toBe(1);
        fs.rmdirSync(`${file}.${process.pid}.tmp`);
        expect((await store.update(a.id, input({ name: 'a2' }), 1)).ok).toBe(true);
    });
});

describe('the database store', () => {
    it('makes its table through the migrations (table name from the naming helper, indexes on OwnerId and Source) and honours a table prefix', async () => {
        const db = new Database(path.join(tempDir('qcli-sq-db-names-'), 'sq.db'));
        const store = new SqlSavedQueryStore({ connection: sqliteConnection(db), tablePrefix: 'Zz' });
        await store.ready;
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
        expect(tables).toContain('ZzDataExplorerSavedQueries');
        const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ZzDataExplorerSavedQueries'").all() as { name: string }[]).map((t) => t.name);
        expect(indexes).toEqual(expect.arrayContaining(['IX_ZzDataExplorerSavedQueries_OwnerId', 'IX_ZzDataExplorerSavedQueries_Source']));
        const columns = (db.prepare('PRAGMA table_info(ZzDataExplorerSavedQueries)').all() as { name: string }[]).map((c) => c.name);
        expect(columns).toEqual(expect.arrayContaining(['Id', 'Name', 'Description', 'Source', 'Language', 'Query', 'Parameters', 'Shared', 'OwnerId', 'OwnerName', 'CreatedAt', 'UpdatedAt', 'Version']));
        db.close();
    });

    it('survives a restart on the same database', async () => {
        const file = path.join(tempDir('qcli-sq-db-restart-'), 'sq.db');
        const db1 = new Database(file);
        const first = new SqlSavedQueryStore({ connection: sqliteConnection(db1) });
        const created = await first.create(input({ name: 'kept' }), owner('u1'));
        db1.close();
        const db2 = new Database(file);
        const second = new SqlSavedQueryStore({ connection: sqliteConnection(db2) });
        expect(await second.get(created.id)).toEqual(created);
        db2.close();
    });
});

// ── The service and the routes ──────────────────────────────────────

function fakeProvider(): IDataExplorerProvider {
    return {
        async executeAsync() {
            return { success: true, source: '', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, executionTime: 1, columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, error: null };
        },
    };
}
function opts(name: string, language: DataExplorerLanguage, extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name, description: name, language, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra };
}
const addSources = (b: any) => {
    b.addDataExplorerProvider(fakeProvider(), opts('main', L.Sql));
    b.addDataExplorerProvider(fakeProvider(), opts('secret', L.Sql, { requiredPermissions: ['data:secret'] }));
    b.addDataExplorerProvider(fakeProvider(), opts('docs', L.Json, { requiredPermissions: ['data:docs'] }));
};

describe('saved queries over the routes (a protected server)', () => {
    let cli: CliServerResult;
    let users: UsersPluginResult;
    let store: MemorySavedQueryStore;
    let auditStore: InMemoryAuditStore;
    let app: CliServerResult['app'];
    let root: string;
    const tokens: Record<string, string> = {};
    const ids: Record<string, string> = {};
    const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
    const as = (who: string) => bearer(tokens[who]);

    async function login(name: string, password: string): Promise<string> {
        const res = await request(app).post(`${V1}/sessions`).send({ username: name, password });
        expect(res.status).toBe(201);
        return res.body.token as string;
    }
    async function createUser(name: string, groups: string[]): Promise<void> {
        await request(app).post(`${V1}/users`).set(bearer(root)).send({ name, email: `${name}@x.io`, password: `${name}-pass1`, groups }).expect(201);
        tokens[name] = await login(name, `${name}-pass1`);
        ids[name] = (await request(app).get(`${V1}/sessions/current`).set(as(name))).body.user.id;
    }

    beforeAll(async () => {
        store = new MemorySavedQueryStore();
        cli = createCliServer({
            configure: (b) => {
                addSources(b);
                b.pluginServices.set('data-explorer.saved-queries', store);
            },
        });
        auditStore = new InMemoryAuditStore();
        users = new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setProtectServer(true).setAuditStore(auditStore).build(() => {});
        await users.ready;
        cli.mountPlugin(users);
        app = cli.app;
        root = await login('root', ROOT_PASS);
        const group = (name: string, permissions: string[]) => request(app).post(`${V1}/groups`).set(bearer(root)).send({ name, permissions }).expect(201);
        await group('queriers', ['data:query']);
        await group('managers', ['data:query', 'data:manage']);
        await group('secretusers', ['data:query', 'data:secret']);
        await group('secretmanagers', ['data:query', 'data:secret', 'data:manage']);
        await group('docsusers', ['data:query', 'data:docs']);
        await group('nodata', ['commands:execute']);
        await group('dataall', ['data:*']);
        await createUser('owner', ['queriers']);
        await createUser('other', ['queriers']);
        await createUser('manager', ['managers']);
        await createUser('secretuser', ['secretusers']);
        await createUser('secretmgr', ['secretmanagers']);
        await createUser('docsuser', ['docsusers']);
        await createUser('nodata', ['nodata']);
        await createUser('wild', ['dataall']);
    });

    afterAll(() => {
        cli?.eventSocketManager.dispose();
        cli?.logSocketManager.dispose();
        users?.dispose();
    });

    // every test starts from an empty store
    afterEach(() => (store as unknown as { items: Map<string, unknown> }).items.clear());

    const get = (url: string, who = 'owner') => request(app).get(`${SQ}${url}`).set(as(who));
    const post = (body: unknown, who = 'owner') => request(app).post(SQ).set(as(who)).send(body as object);
    const put = (id: string, body: unknown, who = 'owner') => request(app).put(`${SQ}/${id}`).set(as(who)).send(body as object);
    const del = (id: string, who = 'owner') => request(app).delete(`${SQ}/${id}`).set(as(who));
    const body = (over: Record<string, unknown> = {}) => ({ name: 'My query', description: 'about it', source: 'main', query: 'SELECT 1', ...over });
    const nameList = async (who: string, qs = '') => (await get(qs, who).expect(200)).body.items.map((q: any) => q.name) as string[];

    it('creates a private query: 201 with the whole SavedQuery, the owner and language from the server', async () => {
        const res = await post(body({ parameters: { id: 7 }, language: 'json' })).expect(201);
        expect(res.body).toMatchObject({ name: 'My query', description: 'about it', source: 'main', language: 'sql', query: 'SELECT 1', parameters: { id: 7 }, shared: false, ownerId: ids.owner, ownerName: 'owner', version: 1 });
        expect(Object.keys(res.body).sort()).toEqual(['createdAt', 'description', 'id', 'language', 'name', 'ownerId', 'ownerName', 'parameters', 'query', 'shared', 'source', 'updatedAt', 'version']);
        expect(new Date(res.body.createdAt).toISOString()).toBe(res.body.createdAt);
        expect((await get(`/${res.body.id}`).expect(200)).body).toEqual(res.body);
    });

    it('trims the name, defaults the description, and ignores a client-sent ownerId, ownerName, version, id and timestamps', async () => {
        const res = await post(body({ name: '  spaced  ', description: undefined, ownerId: 'someone-else', ownerName: 'Mallory', version: 41, id: 'chosen', createdAt: '2000-01-01T00:00:00.000Z', updatedAt: '2000-01-01T00:00:00.000Z' })).expect(201);
        expect(res.body).toMatchObject({ name: 'spaced', description: '', ownerId: ids.owner, ownerName: 'owner', version: 1 });
        expect(res.body.id).not.toBe('chosen');
        expect(res.body.createdAt.startsWith('2000')).toBe(false);
    });

    it('a private query is invisible to another user: 404 on GET, PUT and DELETE (never 403), absent from every list', async () => {
        const created = (await post(body({ name: 'secret plan' })).expect(201)).body;
        await get(`/${created.id}`, 'other').expect(404);
        await put(created.id, { ...body({ name: 'hijack' }), version: 1 }, 'other').expect(404);
        await del(created.id, 'other').expect(404);
        await get(`/${created.id}`, 'manager').expect(404);
        await del(created.id, 'manager').expect(404);
        await get(`/${created.id}`, 'wild').expect(404);
        for (const scope of ['all', 'shared', 'mine']) expect(await nameList('other', `?scope=${scope}`)).toEqual([]);
        expect(await nameList('manager', '?scope=all')).toEqual([]);
        expect(await nameList('owner', '?scope=mine')).toEqual(['secret plan']);
        // untouched
        expect((await get(`/${created.id}`).expect(200)).body).toMatchObject({ name: 'secret plan', version: 1 });
    });

    it('answers 404 for an unknown id on GET, PUT and DELETE', async () => {
        await get('/nope').expect(404);
        await put('nope', { ...body(), version: 1 }).expect(404);
        await del('nope').expect(404);
    });

    it('lists with paging, q, scope and source; default page 1 size 20; bad paging is 400', async () => {
        for (const n of ['c', 'A', 'b']) await post(body({ name: n, description: n === 'b' ? 'needle inside' : '' })).expect(201);
        const all = (await get('').expect(200)).body;
        expect(all.items.map((q: any) => q.name)).toEqual(['A', 'b', 'c']);
        expect(all.total).toBe(3);
        const page2 = (await get('?page=2&size=2').expect(200)).body;
        expect(page2.items.map((q: any) => q.name)).toEqual(['c']);
        expect(page2.total).toBe(3);
        expect((await get('?size=2').expect(200)).body.items.map((q: any) => q.name)).toEqual(['A', 'b']);
        expect(await nameList('owner', '?q=NEEDLE')).toEqual(['b']);
        expect(await nameList('owner', '?source=main')).toEqual(['A', 'b', 'c']);
        expect(await nameList('owner', '?source=docs')).toEqual([]);
        expect(await nameList('owner', '?scope=shared')).toEqual([]);
        for (const bad of ['?page=0', '?page=x', '?size=0', '?size=101', '?scope=weird', '?size=1.5']) await get(bad).expect(400);
    });

    it('a shared query is listed only for callers who may use its source', async () => {
        const shared = (await post(body({ name: 'for secret', source: 'secret', shared: true }), 'secretmgr').expect(201)).body;
        expect(await nameList('secretuser')).toEqual(['for secret']);
        expect(await nameList('secretmgr', '?scope=mine')).toEqual(['for secret']);
        for (const who of ['owner', 'other', 'manager', 'docsuser']) {
            expect(await nameList(who), who).toEqual([]);
            await get(`/${shared.id}`, who).expect(404);
        }
        await get(`/${shared.id}`, 'secretuser').expect(200);
        // the caller may not name a source they may not use
        await post(body({ source: 'secret' }), 'owner').expect(400);
        await post(body({ source: 'secret' }), 'manager').expect(400);
    });

    it('an any-source shared query follows the language rule: visible to callers who may use at least one source of that language', async () => {
        const sql = (await post(body({ name: 'any sql', source: null, language: 'sql', shared: true }), 'manager').expect(201)).body;
        const json = (await post(body({ name: 'any json', source: null, language: 'json', shared: true }), 'manager').expect(201)).body;
        expect(sql).toMatchObject({ source: null, language: 'sql' });
        expect(await nameList('owner')).toEqual(['any sql']);
        expect(await nameList('docsuser')).toEqual(['any json', 'any sql']);
        await get(`/${json.id}`, 'owner').expect(404);
        await get(`/${json.id}`, 'docsuser').expect(200);
        // for a source: its own queries plus the any-source ones of its language
        await post(body({ name: 'on main' }), 'manager').expect(201);
        expect(await nameList('owner', '?source=main')).toEqual(['any sql']);
        expect(await nameList('manager', '?source=main')).toEqual(['any sql', 'on main']);
        expect(await nameList('docsuser', '?source=docs')).toEqual(['any json']);
    });

    it('sharing, editing, unsharing and deleting a shared query need data:manage: 403 without it, success with it', async () => {
        await post(body({ shared: true }), 'owner').expect(403).expect((r) => expect(r.body).toMatchObject({ errorCode: 'forbidden' }));
        const mine = (await post(body({ name: 'private mine' })).expect(201)).body;
        // an owner cannot share their own private query without the permission
        await put(mine.id, { ...body({ name: 'private mine', shared: true }), version: 1 }).expect(403);
        // the manager shares someone's: a manager cannot see a private one, so the owner's stays 404 to them
        await put(mine.id, { ...body({ name: 'private mine', shared: true }), version: 1 }, 'manager').expect(404);

        const shared = (await post(body({ name: 'team query', shared: true }), 'manager').expect(201)).body;
        expect(shared.shared).toBe(true);
        expect(await nameList('owner')).toEqual(['private mine', 'team query']);
        await get(`/${shared.id}`, 'owner').expect(200);
        // another holder of data:query changes nothing
        await put(shared.id, { ...body({ name: 'team query v2', shared: true }), version: 1 }, 'owner').expect(403);
        await put(shared.id, { ...body({ name: 'team query', shared: false }), version: 1 }, 'owner').expect(403);
        await del(shared.id, 'owner').expect(403);
        await del(shared.id, 'other').expect(403);
        expect((await get(`/${shared.id}`, 'owner').expect(200)).body).toMatchObject({ name: 'team query', version: 1 });
        // any manager (not only the owner) edits, unshares, and deletes
        const edited = (await put(shared.id, { ...body({ name: 'team query v2', shared: true }), version: 1 }, 'wild').expect(200)).body;
        expect(edited).toMatchObject({ name: 'team query v2', version: 2, ownerId: ids.manager, ownerName: 'manager' });
        const unshared = (await put(shared.id, { ...body({ name: 'team query v2', shared: false }), version: 2 }, 'manager').expect(200)).body;
        expect(unshared).toMatchObject({ shared: false, version: 3 });
        await get(`/${shared.id}`, 'owner').expect(404);
        const again = (await put(shared.id, { ...body({ name: 'team query v2', shared: true }), version: 3 }, 'manager').expect(200)).body;
        expect(again.shared).toBe(true);
        await del(again.id, 'manager').expect(204);
        await get(`/${again.id}`, 'manager').expect(404);
    });

    it('an owner without data:manage can read their own shared query but not change it, and a manager editing it leaves the owner unchanged', async () => {
        const created = await store.create(input({ name: 'shared by owner', source: 'main', shared: true }), { id: ids.owner, name: 'owner' });
        expect((await get(`/${created.id}`, 'owner').expect(200)).body.ownerId).toBe(ids.owner);
        expect(await nameList('owner', '?scope=mine')).toEqual(['shared by owner']);
        await put(created.id, { ...body({ name: 'x', shared: true }), version: 1 }, 'owner').expect(403);
        await del(created.id, 'owner').expect(403);
        const res = await put(created.id, { ...body({ name: 'edited by manager', shared: true }), version: 1 }, 'manager').expect(200);
        expect(res.body).toMatchObject({ name: 'edited by manager', ownerId: ids.owner, ownerName: 'owner', createdAt: created.createdAt });
    });

    it('a private query can be changed and deleted by its owner alone, and the owner never changes', async () => {
        const created = (await post(body({ name: 'p' })).expect(201)).body;
        const res = await put(created.id, { ...body({ name: 'p2', query: 'SELECT 2', description: '' }), version: 1, ownerId: 'someone', ownerName: 'x' }).expect(200);
        expect(res.body).toMatchObject({ name: 'p2', query: 'SELECT 2', version: 2, ownerId: ids.owner, ownerName: 'owner' });
        await del(created.id, 'other').expect(404);
        await del(created.id).expect(204);
        await get(`/${created.id}`).expect(404);
    });

    it('a version that is not the stored one answers 409 with the current query; the version grows by one with each update', async () => {
        const created = (await post(body({ name: 'v' })).expect(201)).body;
        const v2 = (await put(created.id, { ...body({ name: 'v-two' }), version: 1 }).expect(200)).body;
        expect(v2.version).toBe(2);
        const conflict = await put(created.id, { ...body({ name: 'v-late' }), version: 1 }).expect(409);
        expect(conflict.body).toMatchObject({ error: expect.any(String), current: v2 });
        const ahead = await put(created.id, { ...body({ name: 'v-ahead' }), version: 5 }).expect(409);
        expect(ahead.body.current.version).toBe(2);
        expect((await get(`/${created.id}`).expect(200)).body.name).toBe('v-two');
        const results = await Promise.all([1, 2, 3, 4].map((i) => put(created.id, { ...body({ name: `v-${i}` }), version: 2 })));
        expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    });

    it('does not hand a conflicting query to a caller who may no longer see it', async () => {
        const shared = (await post(body({ name: 's', shared: true }), 'manager').expect(201)).body;
        // the manager makes it private in between: a stale update by another manager cannot read it
        await put(shared.id, { ...body({ name: 's', shared: false }), version: 1 }, 'manager').expect(200);
        await put(shared.id, { ...body({ name: 's2', shared: true }), version: 1 }, 'wild').expect(404);
    });

    it('validates every field: 400 with a message', async () => {
        const bad = async (over: Record<string, unknown>, who = 'owner') => {
            const res = await post(body(over), who);
            expect(res.status, JSON.stringify(over)).toBe(400);
            expect(typeof res.body.error).toBe('string');
        };
        await bad({ name: undefined });
        await bad({ name: '' });
        await bad({ name: '   ' });
        await bad({ name: 5 });
        await bad({ name: 'n'.repeat(121) });
        await post(body({ name: 'n'.repeat(120) })).expect(201);
        await post(body({ name: ` ${'n'.repeat(120)} ` })).expect(201);
        await bad({ description: 5 });
        await bad({ description: 'd'.repeat(501) });
        await post(body({ description: 'd'.repeat(500) })).expect(201);
        await bad({ query: undefined });
        await bad({ query: '' });
        await bad({ query: '  \n ' });
        await bad({ query: 7 });
        await bad({ query: 'q'.repeat(100_001) });
        await post(body({ query: 'q'.repeat(100_000) })).expect(201);
        await bad({ parameters: [1] });
        await bad({ parameters: 'x' });
        await bad({ parameters: { big: 'x'.repeat(20_000) } });
        await post(body({ parameters: { ok: 'x'.repeat(19_000) } })).expect(201);
        await bad({ shared: 'yes' });
        await bad({ source: 5 });
        await bad({ source: 'unknown' });
        await bad({ source: 'secret' });
        await bad({ source: null, language: undefined });
        await bad({ source: null, language: '' });
        await bad({ source: null, language: 'cobol' });
        await bad({ source: null, language: 5 });
        const noBody = await request(app).post(SQ).set(as('owner')).send('[1]').set('Content-Type', 'application/json');
        expect(noBody.status).toBe(400);
        const res = await put((await post(body()).expect(201)).body.id, { ...body(), version: 'x' });
        expect(res.status).toBe(400);
        await put((await post(body()).expect(201)).body.id, body()).expect(400);
        await put((await post(body()).expect(201)).body.id, { ...body({ name: '' }), version: 1 }).expect(400);
    });

    it('takes the language from the source and ignores a different one from the client', async () => {
        const res = await post(body({ source: 'main', language: 'json' })).expect(201);
        expect(res.body.language).toBe('sql');
        const upd = await put(res.body.id, { ...body({ source: 'main', language: 'json' }), version: 1 }).expect(200);
        expect(upd.body.language).toBe('sql');
    });

    it('an any-source query needs a language: the server\'s source languages are the choices', async () => {
        const res = await post(body({ source: null, language: 'json' })).expect(201);
        expect(res.body).toMatchObject({ source: null, language: 'json' });
        const moved = await put(res.body.id, { ...body({ source: 'main' }), version: 1 }).expect(200);
        expect(moved.body).toMatchObject({ source: 'main', language: 'sql' });
    });

    it('limits an owner to 500 saved queries (400 with a message); other owners are unaffected; deleting makes room', async () => {
        for (let i = 0; i < SAVED_QUERY_LIMITS.maxPerOwner; i++) await store.create(input({ name: `bulk ${i}` }), { id: ids.owner, name: 'owner' });
        const res = await post(body({ name: 'one too many' })).expect(400);
        expect(res.body.error).toMatch(/500/);
        await post(body({ name: 'other can' }), 'other').expect(201);
        const first = (await get('?size=1').expect(200)).body.items[0];
        await del(first.id).expect(204);
        await post(body({ name: 'room again' })).expect(201);
    });

    it('a saved query whose source no longer exists stays: listed for its owner, and for managers when shared; by name as stored', async () => {
        const mine = await store.create(input({ name: 'orphan mine', source: 'removed-source' }), { id: ids.owner, name: 'owner' });
        const shared = await store.create(input({ name: 'orphan shared', source: 'removed-source', shared: true }), { id: ids.other, name: 'other' });
        expect(await nameList('owner')).toEqual(['orphan mine']);
        expect((await get(`/${mine.id}`).expect(200)).body.source).toBe('removed-source');
        expect(await nameList('other')).toEqual(['orphan shared']);
        expect(await nameList('manager')).toEqual(['orphan shared']);
        await get(`/${shared.id}`, 'owner').expect(404);
        expect((await get(`/${shared.id}`, 'manager').expect(200)).body.source).toBe('removed-source');
        // a manager can still edit the orphan, keeping its source; naming another removed source is refused
        const edited = await put(shared.id, { name: 'orphan shared 2', query: 'SELECT 9', source: 'removed-source', shared: true, version: 1 }, 'manager').expect(200);
        expect(edited.body).toMatchObject({ source: 'removed-source', language: 'sql', name: 'orphan shared 2' });
        await put(shared.id, { name: 'x', query: 'SELECT 9', source: 'other-gone', shared: true, version: 2 }, 'manager').expect(400);
        await del(shared.id, 'manager').expect(204);
    });

    it('the gate still requires data:query for every saved query route', async () => {
        await get('', 'nodata').expect(403);
        await post(body(), 'nodata').expect(403);
        await get('/x', 'nodata').expect(403);
        await put('x', { ...body(), version: 1 }, 'nodata').expect(403);
        await del('x', 'nodata').expect(403);
        await request(app).get(SQ).expect(401);
    });

    it('GET /sources reports savedQueries and manageSavedQueries for each user', async () => {
        const caps = async (who: string) => {
            const sources = (await request(app).get(`${DE}/sources`).set(as(who)).expect(200)).body;
            return sources.map((s: any) => [s.name, s.capabilities.savedQueries, s.capabilities.manageSavedQueries]);
        };
        expect(await caps('owner')).toEqual([['main', true, false]]);
        expect(await caps('manager')).toEqual([['main', true, true]]);
        expect(await caps('docsuser')).toEqual([['main', true, false], ['docs', true, false]]);
        expect(await caps('secretmgr')).toEqual([['main', true, true], ['secret', true, true]]);
        // a wildcard grant (data:*) and the administrator group (*) hold data:manage
        expect(await caps('wild')).toEqual([['main', true, true], ['secret', true, true], ['docs', true, true]]);
        expect((await request(app).get(`${DE}/sources`).set(bearer(root)).expect(200)).body.every((s: any) => s.capabilities.manageSavedQueries)).toBe(true);
    });

    it('audits create, update and delete as data_saved_query with the id, name, shared and action, and never the query text', async () => {
        const marker = 'SELECT secret_marker_text FROM t';
        const created = (await post(body({ name: 'audited', query: marker }), 'manager').expect(201)).body;
        const updated = (await put(created.id, { ...body({ name: 'audited 2', query: `${marker} WHERE 1`, shared: true }), version: 1 }, 'manager').expect(200)).body;
        await del(created.id, 'manager').expect(204);
        await sleep(30);
        const entries = (await auditStore.getEntries()).filter((e) => e.event === 'data_saved_query');
        expect(entries.map((e) => (e.metadata as any).action)).toEqual(expect.arrayContaining(['create', 'update', 'delete']));
        const forId = entries.filter((e) => (e.metadata as any).id === created.id);
        expect(forId).toHaveLength(3);
        const byAction = Object.fromEntries(forId.map((e) => [(e.metadata as any).action, e]));
        expect(byAction.create).toMatchObject({ username: 'manager', details: 'audited', metadata: { id: created.id, name: 'audited', shared: false, action: 'create' } });
        expect(byAction.update).toMatchObject({ metadata: { name: 'audited 2', shared: true, action: 'update' } });
        expect(byAction.delete).toMatchObject({ metadata: { name: 'audited 2', shared: true, action: 'delete' } });
        expect(updated.version).toBe(2);
        expect(JSON.stringify(entries)).not.toContain('secret_marker_text');
        // a refused write is not audited
        const before = (await auditStore.getEntries()).filter((e) => e.event === 'data_saved_query').length;
        await post(body({ shared: true }), 'owner').expect(403);
        await sleep(20);
        expect((await auditStore.getEntries()).filter((e) => e.event === 'data_saved_query').length).toBe(before);
    });
});

describe('the service apart from HTTP', () => {
    const views: SavedQuerySourceView[] = [
        { name: 'main', language: 'sql', usable: true },
        { name: 'secret', language: 'sql', usable: false },
    ];
    const caller = (userId: string, permissions: string[] = []) => ({ userId, userName: userId, hasPermission: (p: string) => permissions.includes(p) });

    it('writes audit entries without the query text, and an audit sink that throws or rejects does not fail the write', async () => {
        const entries: SavedQueryAuditEntry[] = [];
        let mode: 'ok' | 'reject' | 'throw' = 'ok';
        const service = new SavedQueryService({
            store: new MemorySavedQueryStore(),
            sources: () => views,
            audit: () => async (e) => {
                if (mode === 'throw') throw new Error('sink down');
                if (mode === 'reject') return Promise.reject(new Error('sink down'));
                entries.push(e);
            },
        });
        const created = await service.create(caller('a'), { name: 'n', source: 'main', query: 'SELECT private_text' });
        expect(entries).toEqual([{ event: 'data_saved_query', userId: 'a', userName: 'a', metadata: { id: created.id, name: 'n', shared: false, action: 'create' } }]);
        mode = 'reject';
        await service.update(caller('a'), created.id, { name: 'n2', source: 'main', query: 'SELECT 2', version: 1 });
        mode = 'throw';
        await service.remove(caller('a'), created.id);
        expect(entries).toHaveLength(1);
    });

    it('an open server (no hasPermission): everything is allowed and the owner is anonymous', async () => {
        const service = new SavedQueryService({ store: new MemorySavedQueryStore(), sources: () => views.map((v) => ({ ...v, usable: true })) });
        const created = await service.create(undefined, { name: 'open', source: 'main', query: 'SELECT 1', shared: true });
        expect(created).toMatchObject({ ownerId: 'anonymous', ownerName: '', shared: true });
        expect((await service.list(undefined, { scope: 'mine', page: 1, size: 10 })).items).toHaveLength(1);
        const updated = await service.update(undefined, created.id, { name: 'open', source: 'main', query: 'SELECT 2', shared: false, version: 1 });
        expect(updated).toMatchObject({ shared: false, version: 2, ownerId: 'anonymous' });
        await service.remove(undefined, created.id);
    });
});

// ── An open server and the plugin entry ─────────────────────────────

describe('an open server', () => {
    let cli: CliServerResult;
    beforeAll(() => {
        cli = createCliServer({ configure: (b) => { addSources(b); b.pluginServices.set('data-explorer.saved-queries', new MemorySavedQueryStore()); } });
    });
    afterAll(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });

    it('allows everything and uses the owner anonymous; the source says it may manage', async () => {
        const sources = (await request(cli.app).get(`${DE}/sources`).expect(200)).body;
        expect(sources.map((s: any) => [s.name, s.capabilities.savedQueries, s.capabilities.manageSavedQueries])).toEqual([['main', true, true], ['secret', true, true], ['docs', true, true]]);
        const shared = (await request(cli.app).post(SQ).send({ name: 'open one', source: 'secret', query: 'SELECT 1', shared: true }).expect(201)).body;
        expect(shared).toMatchObject({ ownerId: 'anonymous', ownerName: '', shared: true, language: 'sql' });
        const edited = (await request(cli.app).put(`${SQ}/${shared.id}`).send({ name: 'open two', source: 'secret', query: 'SELECT 2', shared: false, version: 1 }).expect(200)).body;
        expect(edited).toMatchObject({ shared: false, version: 2, ownerId: 'anonymous' });
        expect((await request(cli.app).get(`${SQ}?scope=mine`).expect(200)).body.total).toBe(1);
        await request(cli.app).delete(`${SQ}/${shared.id}`).expect(204);
    });
});

describe('without a store', () => {
    it('the engine without the plugin entry: capability false and every saved query route 404', async () => {
        const cli = createCliServer({ configure: addSources });
        try {
            const sources = (await request(cli.app).get(`${DE}/sources`).expect(200)).body;
            expect(sources.every((s: any) => s.capabilities.savedQueries === false && s.capabilities.manageSavedQueries === false)).toBe(true);
            await request(cli.app).get(SQ).expect(404);
            await request(cli.app).post(SQ).send({ name: 'x', source: 'main', query: 'SELECT 1' }).expect(404);
            await request(cli.app).get(`${SQ}/x`).expect(404);
            await request(cli.app).put(`${SQ}/x`).send({}).expect(404);
            await request(cli.app).delete(`${SQ}/x`).expect(404);
        } finally {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
    });
});

describe('the data-explorer plugin entry chooses the store', () => {
    const servers: CliServerResult[] = [];
    afterEach(() => {
        for (const s of servers.splice(0)) {
            s.eventSocketManager.dispose();
            s.logSocketManager.dispose();
        }
    });

    async function start(dir: string, configure: (b: any) => void): Promise<CliServerResult> {
        const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure });
        servers.push(cli);
        await cli.serverPlugins.ready();
        return cli;
    }
    const make = (app: CliServerResult['app'], name = 'kept') => request(app).post(SQ).send({ name, source: 'main', query: 'SELECT 1' });

    it('auto without a database: a JSON file in the plugin data directory, read again after a restart', async () => {
        const dir = tempDir('qcli-sq-entry-json-');
        const first = await start(dir, (b) => { addSources(b); b.addPlugin(dataExplorerEntry); });
        expect(first.serverPlugins.states().find((s) => s.name === 'data-explorer')).toMatchObject({ status: 'loaded' });
        expect(first.builder.pluginServices.get<DataExplorerSavedQueryStore>('data-explorer.saved-queries')!.kind).toBe('json');
        const created = (await make(first.app).expect(201)).body;
        const file = path.join(dir, 'plugin-data', 'data-explorer', 'saved-queries.json');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).items).toHaveLength(1);
        expect((await request(first.app).get(`${DE}/sources`).expect(200)).body[0].capabilities).toMatchObject({ savedQueries: true, manageSavedQueries: true });
        const second = await start(dir, (b) => { addSources(b); b.addPlugin(dataExplorerEntry); });
        expect((await request(second.app).get(`${SQ}/${created.id}`).expect(200)).body.name).toBe('kept');
    });

    it('memory: kept in memory only', async () => {
        const dir = tempDir('qcli-sq-entry-mem-');
        const cli = await start(dir, (b) => { addSources(b); b.addPlugin(dataExplorerEntry, { savedQueries: 'memory' }); });
        expect(cli.builder.pluginServices.get<DataExplorerSavedQueryStore>('data-explorer.saved-queries')!.kind).toBe('memory');
        await make(cli.app).expect(201);
        expect(fs.existsSync(path.join(dir, 'plugin-data', 'data-explorer', 'saved-queries.json'))).toBe(false);
    });

    it('off: no routes (404) and capabilities.savedQueries is false', async () => {
        const cli = await start(tempDir('qcli-sq-entry-off-'), (b) => { addSources(b); b.addPlugin(dataExplorerEntry, { savedQueries: 'off' }); });
        expect(cli.builder.pluginServices.has('data-explorer.saved-queries')).toBe(false);
        expect((await request(cli.app).get(`${DE}/sources`).expect(200)).body.every((s: any) => s.capabilities.savedQueries === false)).toBe(true);
        await request(cli.app).get(SQ).expect(404);
        await make(cli.app).expect(404);
    });

    it('database: a table of the databases plugin made by its migrations, rows kept across a restart', async () => {
        const dir = tempDir('qcli-sq-entry-db-');
        const setup = (b: any) => {
            addSources(b);
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'qcli-sq.db', name: 'local' });
            b.addPlugin(dataExplorerEntry, { database: 'local' });
        };
        const first = await start(dir, setup);
        const store = first.builder.pluginServices.get<DataExplorerSavedQueryStore>('data-explorer.saved-queries')!;
        expect(store.kind).toBe('database');
        const created = (await make(first.app, 'in the database').expect(201)).body;
        const migrations = (await request(first.app).get(`${V1}/databases/local/migrations`)).body;
        expect(migrations.sources).toContain('qcli-data-explorer');
        expect(migrations.migrations.find((m: any) => m.source === 'qcli-data-explorer')).toMatchObject({ id: '1', status: 'applied' });
        const files = fs.readdirSync(dir, { recursive: true }) as string[];
        const dbFile = files.find((f) => f.endsWith('qcli-sq.db'));
        expect(dbFile).toBeDefined();
        const second = await start(dir, setup);
        expect((await request(second.app).get(`${SQ}/${created.id}`).expect(200)).body.name).toBe('in the database');
        // the data is in the table, as rows
        first.eventSocketManager.dispose();
        const db = new Database(path.join(dir, dbFile!), { readonly: true });
        expect((db.prepare('SELECT Name, OwnerId, Shared, Version FROM QcliDataExplorerSavedQueries').all() as any[])).toEqual([{ Name: 'in the database', OwnerId: 'anonymous', Shared: 0, Version: 1 }]);
        db.close();
    });

    it('a named database that is not loaded: saved queries answer 500 with the reason instead of losing data to a file', async () => {
        const cli = await start(tempDir('qcli-sq-entry-nodb-'), (b) => { addSources(b); b.addPlugin(dataExplorerEntry, { database: 'missing' }); });
        const res = await make(cli.app);
        expect(res.status).toBe(500);
        expect(res.body.error).toMatch(/databases plugin is not loaded/);
    });
});
