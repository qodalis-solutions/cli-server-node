/**
 * The data explorer workbench routes (objects, describe, browse, count, execute, explain, cancel, export) and MCP
 * tools, over `createCliServer` with the users plugin: a fake provider that implements every optional method and
 * the real SQLite provider on a temp file (spec: web-cli
 * docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Writable } from 'stream';
import type { AddressInfo } from 'net';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import {
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    DataExplorerObject,
    DataExplorerResult,
    IDataExplorerProvider,
} from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliUsersBuilder, UsersPluginResult } from '../../plugins/users/index';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { writeExport } from '../../plugins/data-explorer/data-explorer-export';

const L = DataExplorerLanguage;
const V1 = '/api/v1/qcli';
const DE = '/api/qcli/data-explorer';
const MCP = '/api/qcli/mcp';
const ROOT_PASS = 'rootpass1';

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'full', description: 'Test db', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra };
}

function ok(columns: string[], rows: unknown[][], extra: Partial<DataExplorerResult> = {}): DataExplorerResult {
    return {
        success: true,
        source: 'full',
        language: L.Sql,
        defaultOutputFormat: DataExplorerOutputFormat.Table,
        executionTime: 1,
        columns,
        rows,
        rowCount: rows.length,
        truncated: false,
        error: null,
        ...extra,
    };
}

// ── The fake provider ───────────────────────────────────────────────

interface Logged {
    op: string;
    [key: string]: unknown;
}
const log: Logged[] = [];
const ops = (op: string) => log.filter((entry) => entry.op === op);

/** Armed by a test before it starts a slow request: resolves with the signal the provider was given. */
let slowWaiter: ((signal: AbortSignal | undefined) => void) | undefined;
const armSlow = () => new Promise<AbortSignal | undefined>((resolve) => (slowWaiter = resolve));
function slow(signal: AbortSignal | undefined): Promise<never> {
    slowWaiter?.(signal);
    slowWaiter = undefined;
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('driver aborted')), { once: true }));
}
const aborted = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve) => (signal?.aborted ? resolve() : signal?.addEventListener('abort', () => resolve(), { once: true })));

const OBJECTS: DataExplorerObject[] = [
    { name: 'users', label: 'users', type: 'table' },
    { name: 'order items', label: 'order items', type: 'table' },
    { name: 'audit', label: 'audit', type: 'table' },
];

const FIXTURE_COLUMNS = ['id', 'id', 'name', 'note', 'empty', 'data'];
const FIXTURE_ROWS: unknown[][] = [
    [1, 10, 'a,b', 'say "hi"\nbye', null, { a: 1, b: [2] }],
    [2, 20, '=1+1', '@x', null, [1, 2]],
    [3, 30, 'plain', '-12.5', null, Uint8Array.from([1, 2, 3])],
];

function fakeProvider(): IDataExplorerProvider {
    return {
        capabilities: { browse: 'page', browseSort: true, cancel: 'database' },
        async executeAsync(ctx) {
            log.push({ op: 'execute', query: ctx.query });
            if (ctx.query.includes('slow')) await slow(ctx.signal);
            if (ctx.query.includes('boom')) throw new Error('boom');
            return ok(['n'], [[1]]);
        },
        async getSchemaAsync() {
            return { source: 'full', tables: OBJECTS.map((o) => ({ name: o.name, type: o.type, columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }] })) };
        },
        async listObjectsAsync(request) {
            log.push({ op: 'list', ...request });
            const q = (request.q ?? '').toLowerCase();
            const all = OBJECTS.filter((o) => o.name.toLowerCase().includes(q));
            const size = request.size ?? 50;
            const page = request.page ?? 1;
            return { items: all.slice((page - 1) * size, page * size), total: all.length };
        },
        async describeObjectAsync(object) {
            log.push({ op: 'describe', object: object.name });
            return {
                fields: [
                    { name: 'id', type: 'int', key: 'primary', nullable: false },
                    { name: 'email', type: 'text' },
                ],
                indexes: [{ name: 'pk', fields: ['id'], unique: true, primary: true }],
                references: [],
                properties: [{ name: 'engine', value: 'fake' }],
            };
        },
        async browseObjectAsync(object, request, _fields, ctx) {
            log.push({ op: 'browse', object: object.name, request, maxRows: ctx.maxRows });
            return { columns: ['id', 'email'], rows: [[1, 'a@x.test'], [2, 'b@x.test']], rowCount: 2, truncated: false, executionTime: 1, page: request.page ?? 1, size: request.size ?? 50, total: 2 };
        },
        async countObjectAsync(object) {
            log.push({ op: 'count', object: object.name });
            return { count: 2, estimated: false };
        },
        async explainAsync(ctx) {
            log.push({ op: 'explain', query: ctx.query });
            if (ctx.query.includes('slow')) await slow(ctx.signal);
            return { format: 'tree', plan: { label: 'Seq Scan', detail: 'on users', children: [] }, raw: { node: 'Seq Scan' } };
        },
        async exportRowsAsync(ctx, onRows) {
            log.push({ op: 'export', query: ctx.query });
            const q = ctx.query;
            if (q.includes('slow')) await slow(ctx.signal);
            if (q.includes('earlyfail')) throw new Error('no cursor');
            if (q.includes('empty')) return;
            if (q.includes('latefail')) {
                await onRows(['n'], [[1]]);
                throw new Error('disk on fire');
            }
            if (q.includes('fixture')) {
                await onRows(FIXTURE_COLUMNS, [FIXTURE_ROWS[0]]);
                await onRows(FIXTURE_COLUMNS, FIXTURE_ROWS.slice(1));
                return;
            }
            if (q.includes('many')) {
                for (let start = 1; start <= 10; start += 4) {
                    await onRows(['n'], Array.from({ length: Math.min(4, 11 - start) }, (_, i) => [start + i]));
                }
                return;
            }
            await onRows(['n'], [[1], [2]]);
        },
    };
}

// ── The server ──────────────────────────────────────────────────────

let dir: string;
let sqlite: IDataExplorerProvider;
let cli: CliServerResult;
let users: UsersPluginResult;
let server: http.Server;
let app: express.Express;
let port: number;
let root: string;
const tokens: Record<string, string> = {};
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const as = (name: string) => bearer(tokens[name]);

async function login(name: string, password: string): Promise<string> {
    const res = await request(app).post(`${V1}/sessions`).send({ username: name, password });
    expect(res.status).toBe(201);
    return res.body.token as string;
}

async function createUser(name: string, groups: string[]): Promise<void> {
    await request(app).post(`${V1}/users`).set(bearer(root)).send({ name, email: `${name}@x.io`, password: `${name}-pass1`, groups }).expect(201);
    tokens[name] = await login(name, `${name}-pass1`);
}

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-dx-routes-'));
    const file = path.join(dir, 'data.db');
    const db = new Database(file);
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, note TEXT);
        CREATE TABLE "order items" (id INTEGER PRIMARY KEY, sku TEXT);
        INSERT INTO users (name, note) VALUES ('ann', 'a,b'), ('bob', '=2+2'), ('cyd', NULL);`);
    db.close();
    sqlite = new SqlDataExplorerProvider({ type: 'sqlite', filename: file });

    cli = createCliServer({
        mcp: true,
        configure: (b) => {
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'full', exportPermissions: ['data:export'] }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'capped', exportMaxRows: 5 }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'we ird;x' }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'restricted', allowedObjects: ['users'] }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'billing', requiredPermissions: ['data:billing'] }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'limited', rateLimit: { maxQueries: 2, windowSeconds: 60 } }));
            b.addDataExplorerProvider(sqlite, opts({ name: 'lite', description: 'SQLite' }));
        },
    });
    users = new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setProtectServer(true).build(() => {});
    await users.ready;
    cli.mountPlugin(users);
    app = cli.app;
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;

    root = await login('root', ROOT_PASS);
    const group = (name: string, permissions: string[]) => request(app).post(`${V1}/groups`).set(bearer(root)).send({ name, permissions }).expect(201);
    // commands:execute lets a caller reach the MCP endpoint at all
    await group('queriers', ['data:query', 'commands:execute']);
    await group('exporters', ['data:query', 'data:export', 'commands:execute']);
    await group('billers', ['data:query', 'data:billing', 'data:export', 'commands:execute']);
    await group('nodata', ['data:billing', 'commands:execute']);
    await createUser('querier', ['queriers']);
    await createUser('bob', ['queriers']);
    await createUser('exporter', ['exporters']);
    await createUser('biller', ['billers']);
    await createUser('nodata', ['nodata']);
});

afterAll(async () => {
    cli?.eventSocketManager.dispose();
    cli?.logSocketManager.dispose();
    users?.dispose();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
});

// ── Helpers ─────────────────────────────────────────────────────────

const get = (url: string, who = 'querier') => request(app).get(`${DE}${url}`).set(as(who));
const post = (url: string, body: unknown, who = 'querier') => request(app).post(`${DE}${url}`).set(as(who)).send(body as object);

/** A response body kept as bytes (a download is not JSON, and the byte order mark must survive). */
const bytes = (res: any, done: (err: Error | null, body?: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
};
const download = (body: object, who = 'exporter') => request(app).post(`${DE}/export`).set(as(who)).send(body).buffer(true).parse(bytes);
const text = (res: any) => (res.body as Buffer).toString('utf8');

/** A request over a real socket the test can drop. */
function openRequest(url: string, body: object, who = 'querier'): { req: http.ClientRequest; closed: Promise<http.IncomingMessage | undefined> } {
    const payload = JSON.stringify(body);
    let resolve!: (res: http.IncomingMessage | undefined) => void;
    const closed = new Promise<http.IncomingMessage | undefined>((r) => (resolve = r));
    const req = http.request(
        { host: '127.0.0.1', port, path: `${DE}${url}`, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...as(who) } },
        (res) => {
            res.resume();
            res.on('close', () => resolve(res));
        },
    );
    req.on('error', () => resolve(undefined));
    req.end(payload);
    return { req, closed };
}

const FIXTURE_CSV =
    '﻿id,id,name,note,empty,data\r\n' +
    '1,10,"a,b","say ""hi""\nbye",,"{""a"":1,""b"":[2]}"\r\n' +
    "2,20,'=1+1,'@x,,\"[1,2]\"\r\n" +
    '3,30,plain,-12.5,,AQID\r\n';
const FIXTURE_OBJECTS = [
    { id: 1, id_2: 10, name: 'a,b', note: 'say "hi"\nbye', empty: null, data: { a: 1, b: [2] } },
    { id: 2, id_2: 20, name: '=1+1', note: '@x', empty: null, data: [1, 2] },
    { id: 3, id_2: 30, name: 'plain', note: '-12.5', empty: null, data: { $binary: 'AQID', size: 3 } },
];

// ── /sources and /schema ────────────────────────────────────────────

describe('GET /sources and /schema', () => {
    it('lists kind, terms, capabilities and the row limit of each source', async () => {
        const res = await get('/sources').expect(200);
        const full = res.body.find((s: any) => s.name === 'full');
        expect(full).toMatchObject({
            kind: 'relational',
            terms: { object: 'table', field: 'column' },
            maxRows: 1000,
            readOnly: true,
            capabilities: { objects: true, describe: true, browse: 'page', browseSort: true, count: true, explain: true, cancel: 'database', export: false, savedQueries: false },
        });
        const lite = (await get('/sources').expect(200)).body.find((s: any) => s.name === 'lite');
        expect(lite.capabilities).toMatchObject({ objects: true, describe: true, browse: 'page', browseSort: true, count: true, explain: true, multipleResults: true, parameters: true, cancel: 'request' });
        const exporter = (await get('/sources', 'exporter').expect(200)).body.find((s: any) => s.name === 'full');
        expect(exporter.capabilities.export).toBe(true);
    });

    it('keeps /schema as it was, with its paging', async () => {
        const all = (await get('/schema?source=lite').expect(200)).body;
        expect(all.tables.map((t: any) => t.name)).toEqual(['order items', 'users']);
        const paged = (await get('/schema?source=lite&page=1&size=1').expect(200)).body;
        expect(paged).toMatchObject({ source: 'lite', total: 2 });
        expect(paged.items).toHaveLength(1);
        await get('/schema?source=zzz').expect(404);
        await get('/schema').expect(400);
    });
});

// ── Permissions ─────────────────────────────────────────────────────

describe('permissions', () => {
    const everyRoute: [string, string, object?][] = [
        ['get', '/sources'],
        ['get', '/schema?source=full'],
        ['get', '/objects?source=full'],
        ['get', '/objects/describe?source=full&object=users'],
        ['post', '/objects/browse', { source: 'full', object: 'users' }],
        ['post', '/objects/count', { source: 'full', object: 'users' }],
        ['post', '/execute', { source: 'full', query: 'SELECT 1' }],
        ['post', '/explain', { source: 'full', query: 'SELECT 1' }],
        ['post', '/cancel', { requestId: 'x' }],
        ['post', '/export', { source: 'full', query: 'SELECT 1', format: 'csv' }],
    ];

    it('a caller without data:query gets 403 from every route', async () => {
        for (const [method, url, body] of everyRoute) {
            const req = method === 'get' ? get(url, 'nodata') : post(url, body, 'nodata');
            expect((await req).status, `${method} ${url}`).toBe(403);
        }
    });

    it('a caller without the source\'s requiredPermissions gets 403 from every operation', async () => {
        const calls: [string, string, object?][] = [
            ['get', '/objects?source=billing'],
            ['get', '/objects/describe?source=billing&object=users'],
            ['post', '/objects/browse', { source: 'billing', object: 'users' }],
            ['post', '/objects/count', { source: 'billing', object: 'users' }],
            ['post', '/execute', { source: 'billing', query: 'SELECT 1' }],
            ['post', '/explain', { source: 'billing', query: 'SELECT 1' }],
            ['post', '/export', { source: 'billing', query: 'SELECT 1', format: 'csv' }],
        ];
        for (const [method, url, body] of calls) {
            const res = await (method === 'get' ? get(url) : post(url, body));
            expect(res.status, `${method} ${url}`).toBe(403);
            expect(res.body.error).toContain('data:billing');
        }
        expect((await get('/objects?source=billing', 'biller')).status).toBe(200);
    });

    it('answers 429 over the rate limit, counting every operation but the listing', async () => {
        const browse = () => post('/objects/browse', { source: 'limited', object: 'users' });
        expect((await browse()).status).toBe(200);
        expect((await get('/objects?source=limited')).status).toBe(200);
        expect((await post('/objects/count', { source: 'limited', object: 'users' })).status).toBe(200);
        const limited = await browse();
        expect(limited.status).toBe(429);
        expect(limited.body.error).toContain('Too many queries');
        expect((await post('/execute', { source: 'limited', query: 'SELECT 1' })).status).toBe(429);
        expect((await get('/objects?source=limited')).status).toBe(200);
        expect((await get('/objects/describe?source=limited&object=users')).status).toBe(429);
    });
});

// ── Objects ─────────────────────────────────────────────────────────

describe('GET /objects', () => {
    it('answers a page of the listed objects', async () => {
        const res = await get('/objects?source=full&size=2&page=1').expect(200);
        expect(res.body).toEqual({ source: 'full', items: [OBJECTS[0], OBJECTS[1]], total: 3 });
        const filtered = (await get('/objects?source=full&q=ORDER').expect(200)).body;
        expect(filtered.items.map((o: any) => o.name)).toEqual(['order items']);
    });

    it('lists the objects of a source that has only a schema', async () => {
        const res = await get('/objects?source=lite').expect(200);
        expect(res.body.items.map((o: any) => o.name)).toEqual(['order items', 'users']);
        expect(res.body.total).toBe(2);
    });

    it('validates its input with 400', async () => {
        for (const url of [
            '/objects',
            '/objects?source=',
            '/objects?source=full&size=0',
            '/objects?source=full&size=101',
            '/objects?source=full&page=0',
            '/objects?source=full&page=abc',
            `/objects?source=full&cursor=${'c'.repeat(513)}`,
            '/objects?source=a&source=b',
        ]) {
            const res = await get(url);
            expect(res.status, url).toBe(400);
            expect(typeof res.body.error).toBe('string');
        }
        expect((await get('/objects?source=full&size=100')).status).toBe(200);
        expect((await get(`/objects?source=full&cursor=${'c'.repeat(512)}`)).status).toBe(200);
    });

    it('answers 404 for an unknown source', async () => {
        const res = await get('/objects?source=zzz');
        expect(res.status).toBe(404);
        expect(res.body.errorCode).toBe('unknown_source');
    });

    it('hides what allowedObjects does not allow', async () => {
        const res = await get('/objects?source=restricted').expect(200);
        expect(res.body.items.map((o: any) => o.name)).toEqual(['users']);
    });
});

describe('GET /objects/describe', () => {
    it('describes a listed object, with a sample', async () => {
        const res = await get('/objects/describe?source=full&object=users').expect(200);
        expect(res.body).toMatchObject({
            source: 'full',
            object: { name: 'users' },
            fields: [{ name: 'id', key: 'primary' }, { name: 'email' }],
            indexes: [{ name: 'pk', primary: true }],
            properties: [{ name: 'engine', value: 'fake' }],
        });
        expect(res.body.sample).toBeDefined();
        const lite = (await get('/objects/describe?source=lite&object=users').expect(200)).body;
        expect(lite.fields.map((f: any) => f.name)).toEqual(['id', 'name', 'note']);
    });

    it('answers 400 without its fields, 404 for an unknown object, 404 for an unknown source', async () => {
        expect((await get('/objects/describe?source=full')).status).toBe(400);
        expect((await get('/objects/describe?object=users')).status).toBe(400);
        const unknown = await get('/objects/describe?source=full&object=nope');
        expect(unknown.status).toBe(404);
        expect(unknown.body.errorCode).toBe('unknown_object');
        expect((await get('/objects/describe?source=zzz&object=users')).status).toBe(404);
    });
});

describe('object names are never spliced into anything', () => {
    const hostile = ['x"; DROP TABLE y; --', 'a b', "users'--", 'users; DROP TABLE users', '../etc/passwd'];

    it('answers 404 for a name the list does not hold, and the provider never sees it as an object', async () => {
        log.length = 0;
        for (const name of hostile) {
            expect((await get(`/objects/describe?source=full&object=${encodeURIComponent(name)}`)).status, name).toBe(404);
            expect((await post('/objects/browse', { source: 'full', object: name })).status, name).toBe(404);
            expect((await post('/objects/count', { source: 'full', object: name })).status, name).toBe(404);
            expect((await download({ source: 'full', object: name, format: 'csv' })).status, name).toBe(404);
        }
        expect(log.filter((e) => ['describe', 'browse', 'count', 'execute', 'export'].includes(e.op))).toEqual([]);
    });

    it('does the same on the real SQLite source, and the tables survive', async () => {
        for (const name of hostile) {
            expect((await get(`/objects/describe?source=lite&object=${encodeURIComponent(name)}`)).status, name).toBe(404);
            // The name is not one the source lists: refused before the provider sees it
            expect((await post('/objects/browse', { source: 'lite', object: name })).body.errorCode, name).toBe('unknown_object');
            expect((await post('/objects/count', { source: 'lite', object: name })).body.errorCode, name).toBe('unknown_object');
            expect((await download({ source: 'lite', object: name, format: 'csv' }, 'exporter')).body.toString()).toContain('unknown_object');
        }
        const res = await post('/execute', { source: 'lite', query: 'SELECT count(*) AS n FROM users' }).expect(200);
        expect(res.body.rows).toEqual([[3]]);
    });

    it('allowedObjects hides an object: 404 for describe, browse and count, and the provider is not asked', async () => {
        log.length = 0;
        expect((await get('/objects/describe?source=restricted&object=audit')).status).toBe(404);
        expect((await post('/objects/browse', { source: 'restricted', object: 'audit' })).status).toBe(404);
        expect((await post('/objects/count', { source: 'restricted', object: 'audit' })).status).toBe(404);
        expect(log.filter((e) => ['describe', 'browse', 'count'].includes(e.op))).toEqual([]);
        expect((await get('/objects/describe?source=restricted&object=users')).status).toBe(200);
    });
});

// ── Browse and count ────────────────────────────────────────────────

describe('POST /objects/browse and /objects/count', () => {
    it('browse answers a page with success, source and error: null', async () => {
        log.length = 0;
        const res = await post('/objects/browse', { source: 'full', object: 'users', page: 2, size: 25, sort: { field: 'email', descending: true } }).expect(200);
        expect(res.body).toMatchObject({ success: true, source: 'full', error: null, columns: ['id', 'email'], rows: [[1, 'a@x.test'], [2, 'b@x.test']], rowCount: 2, page: 2, size: 25, total: 2 });
        expect(ops('browse')[0]).toMatchObject({ object: 'users', request: { page: 2, size: 25, sort: { field: 'email', descending: true } }, maxRows: 1000 });
    });

    it('browse validates its input with 400', async () => {
        const bad: object[] = [
            { object: 'users' },
            { source: 'full' },
            { source: 'full', object: 5 },
            { source: 'full', object: 'users', size: 201 },
            { source: 'full', object: 'users', size: 0 },
            { source: 'full', object: 'users', page: 0 },
            { source: 'full', object: 'users', page: 'x' },
            { source: 'full', object: 'users', cursor: 'c'.repeat(513) },
            { source: 'full', object: 'users', sort: 'email' },
            { source: 'full', object: 'users', sort: { descending: true } },
            { source: 'full', object: 'users', sort: { field: 'email', descending: 'yes' } },
            { source: 'full', object: 'users', requestId: 7 },
        ];
        for (const body of bad) expect((await post('/objects/browse', body)).status, JSON.stringify(body)).toBe(400);
        expect((await post('/objects/browse', [1])).status).toBe(400);
        expect((await post('/objects/browse', { source: 'full', object: 'users', size: 200 })).status).toBe(200);
    });

    it('browse refuses a sort field that describe does not list with 200 and success false, and browses the real SQLite source', async () => {
        const sort = await post('/objects/browse', { source: 'full', object: 'users', sort: { field: 'nope' } }).expect(200);
        expect(sort.body).toMatchObject({ success: false, errorCode: 'not_supported' });
        const lite = await post('/objects/browse', { source: 'lite', object: 'users' }).expect(200);
        expect(lite.body).toMatchObject({ success: true, source: 'lite', columns: ['id', 'name', 'note'], rowCount: 3, total: 3, page: 1, size: 50 });
        expect((await post('/objects/browse', { source: 'full', object: 'nope' })).status).toBe(404);
        expect((await post('/objects/browse', { source: 'zzz', object: 'users' })).status).toBe(404);
    });

    it('count answers the number and whether it is an estimate', async () => {
        const res = await post('/objects/count', { source: 'full', object: 'users' }).expect(200);
        expect(res.body).toEqual({ source: 'full', object: 'users', count: 2, estimated: false });
        expect((await post('/objects/count', { source: 'full' })).status).toBe(400);
        expect((await post('/objects/count', { object: 'users' })).status).toBe(400);
        expect((await post('/objects/count', { source: 'full', object: 'nope' })).status).toBe(404);
        const lite = await post('/objects/count', { source: 'lite', object: 'users' }).expect(200);
        expect(lite.body).toEqual({ source: 'lite', object: 'users', count: 3, estimated: false });
    });
});

// ── Execute ─────────────────────────────────────────────────────────

describe('POST /execute', () => {
    it('answers an older client\'s body with today\'s fields, plus results and messages', async () => {
        const res = await post('/execute', { source: 'full', query: 'SELECT 1' }).expect(200);
        expect(Object.keys(res.body)).toEqual(
            expect.arrayContaining(['success', 'source', 'language', 'defaultOutputFormat', 'executionTime', 'columns', 'rows', 'rowCount', 'truncated', 'error', 'results', 'messages']),
        );
        expect(res.body).toMatchObject({ success: true, source: 'full', language: 'sql', columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, error: null });
        expect(res.body.results).toHaveLength(1);
        expect(res.body.messages).toEqual(['1 rows']);
    });

    it('keeps its other answers: 400 without fields, 403, 200 for a refusal and an unknown source', async () => {
        expect((await post('/execute', { source: 'full' })).status).toBe(400);
        expect((await post('/execute', { query: 'SELECT 1' })).status).toBe(400);
        expect((await post('/execute', { source: 'full', query: 5 })).status).toBe(400);
        expect((await post('/execute', { source: 'full', query: 'SELECT 1', parameters: 'x' })).status).toBe(400);
        expect((await post('/execute', { source: 'full', query: 'SELECT 1', statement: -1 })).status).toBe(400);
        expect((await post('/execute', { source: 'full', query: 'SELECT 1', confirmWrites: 'yes' })).status).toBe(400);
        expect((await post('/execute', { source: 'billing', query: 'SELECT 1' })).body.error).toContain('data:billing');
        const readOnly = await post('/execute', { source: 'full', query: 'DELETE FROM users' }).expect(200);
        expect(readOnly.body).toMatchObject({ success: false, errorCode: 'read_only' });
        expect((await post('/execute', { source: 'zzz', query: 'SELECT 1' })).body).toMatchObject({ success: false, errorCode: 'unknown_source' });
    });

    it('answers 409 for a requestId that is still running', async () => {
        const started = armSlow();
        const first = post('/execute', { source: 'full', query: 'SELECT slow', requestId: 'dup-1' }).then((r) => r);
        await started;
        const second = await post('/execute', { source: 'full', query: 'SELECT 2', requestId: 'dup-1' });
        expect(second.status).toBe(409);
        expect(second.body.errorCode).toBe('duplicate_request');
        // Another user's request with the same id is its own
        expect((await post('/execute', { source: 'full', query: 'SELECT 3', requestId: 'dup-1' }, 'bob')).status).toBe(200);
        expect((await post('/cancel', { requestId: 'dup-1' })).status).toBe(204);
        expect((await first).body).toMatchObject({ success: false, errorCode: 'cancelled' });
    });

    it('a provider that throws answers its message only', async () => {
        const res = await post('/execute', { source: 'full', query: 'SELECT boom' }).expect(200);
        expect(res.body).toMatchObject({ success: false, error: 'boom' });
        expect(JSON.stringify(res.body)).not.toMatch(/at .*\.ts|node_modules/);
    });
});

describe('POST /explain', () => {
    it('answers the plan', async () => {
        const res = await post('/explain', { source: 'full', query: 'SELECT 1' }).expect(200);
        expect(res.body).toEqual({ source: 'full', format: 'tree', plan: { label: 'Seq Scan', detail: 'on users', children: [] }, raw: { node: 'Seq Scan' } });
    });

    it('validates with 400, maps 404, and answers 200 success false for what is not supported or not allowed', async () => {
        expect((await post('/explain', { source: 'full' })).status).toBe(400);
        expect((await post('/explain', { query: 'SELECT 1' })).status).toBe(400);
        expect((await post('/explain', { source: 'full', query: 'SELECT 1', parameters: [] })).status).toBe(400);
        expect((await post('/explain', { source: 'zzz', query: 'SELECT 1' })).status).toBe(404);
        const lite = await post('/explain', { source: 'lite', query: 'SELECT 1' }).expect(200);
        expect(lite.body).toMatchObject({ source: 'lite', format: 'tree', plan: { label: 'Query plan' } });
        const write = await post('/explain', { source: 'full', query: 'DELETE FROM users' }).expect(200);
        expect(write.body).toMatchObject({ success: false, errorCode: 'read_only' });
        const several = await post('/explain', { source: 'full', query: 'SELECT 1; SELECT 2' }).expect(200);
        expect(several.body).toMatchObject({ success: false, errorCode: 'single_statement' });
    });
});

// ── Cancel and disconnect ───────────────────────────────────────────

describe('POST /cancel', () => {
    it('answers 204 for the owner and the run answers cancelled; 404 for another user and for an unknown id', async () => {
        const started = armSlow();
        const pending = post('/execute', { source: 'full', query: 'SELECT slow', requestId: 'cancel-1' }).then((r) => r);
        const signal = await started;
        expect((await post('/cancel', { requestId: 'cancel-1' }, 'bob')).status).toBe(404);
        expect(signal!.aborted).toBe(false);
        expect((await post('/cancel', { requestId: 'nope' })).status).toBe(404);
        const cancel = await post('/cancel', { requestId: 'cancel-1' });
        expect(cancel.status).toBe(204);
        expect(cancel.text).toBe('');
        const result = await pending;
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ success: false, errorCode: 'cancelled' });
        expect(signal!.aborted).toBe(true);
        expect((await post('/cancel', { requestId: 'cancel-1' })).status).toBe(404);
    });

    it('answers 400 without a requestId', async () => {
        expect((await post('/cancel', {})).status).toBe(400);
        expect((await post('/cancel', { requestId: 5 })).status).toBe(400);
        expect((await post('/cancel', [])).status).toBe(400);
    });

    it('stops an explain too', async () => {
        const started = armSlow();
        const pending = post('/explain', { source: 'full', query: 'SELECT slow', requestId: 'cancel-2' }).then((r) => r);
        await started;
        expect((await post('/cancel', { requestId: 'cancel-2' })).status).toBe(204);
        expect((await pending).body).toMatchObject({ success: false, errorCode: 'cancelled' });
    });
});

describe('a client that disconnects', () => {
    const cases: [string, string, object][] = [
        ['/execute', 'execute', { source: 'full', query: 'SELECT slow' }],
        ['/explain', 'explain', { source: 'full', query: 'SELECT slow' }],
        ['/export', 'export', { source: 'full', query: 'SELECT slow', format: 'csv' }],
    ];
    for (const [url, name, body] of cases) {
        it(`aborts the provider's signal during a slow ${name}`, async () => {
            const started = armSlow();
            const { req, closed } = openRequest(url, body, name === 'export' ? 'exporter' : 'querier');
            const signal = await started;
            expect(signal!.aborted).toBe(false);
            req.destroy();
            await aborted(signal);
            expect(signal!.aborted).toBe(true);
            await closed;
        });
    }
});

// ── Export ──────────────────────────────────────────────────────────

describe('POST /export', () => {
    it('answers 403 JSON without the source\'s exportPermissions, before any stream', async () => {
        const res = await post('/export', { source: 'full', query: 'SELECT 1', format: 'csv' });
        expect(res.status).toBe(403);
        expect(res.headers['content-type']).toMatch(/application\/json/);
        expect(res.headers['content-disposition']).toBeUndefined();
        expect(res.body.error).toContain('data:export');
    });

    it('sets the headers: type, attachment, the limit, no-store', async () => {
        const csv = await download({ source: 'full', query: 'SELECT 1', format: 'csv' }).expect(200);
        expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
        expect(csv.headers['content-disposition']).toMatch(/^attachment; filename="full-\d{8}-\d{6}\.csv"$/);
        expect(csv.headers['x-qcli-export-max-rows']).toBe('100000');
        expect(csv.headers['cache-control']).toBe('no-store');
        const json = await download({ source: 'full', query: 'SELECT 1', format: 'json' }).expect(200);
        expect(json.headers['content-type']).toMatch(/^application\/json/);
        expect(json.headers['content-disposition']).toMatch(/^attachment; filename="full-\d{8}-\d{6}\.json"$/);
        const nd = await download({ source: 'full', query: 'SELECT 1', format: 'ndjson' }).expect(200);
        expect(nd.headers['content-type']).toBe('application/x-ndjson');
        expect(nd.headers['content-disposition']).toMatch(/\.ndjson"$/);
        const capped = await download({ source: 'capped', query: 'SELECT 1', format: 'csv' }).expect(200);
        expect(capped.headers['x-qcli-export-max-rows']).toBe('5');
        const odd = await download({ source: 'we ird;x', query: 'SELECT 1', format: 'csv' }).expect(200);
        expect(odd.headers['content-disposition']).toMatch(/^attachment; filename="weirdx-\d{8}-\d{6}\.csv"$/);
    });

    it('writes the three formats byte for byte for a fixture', async () => {
        const csv = await download({ source: 'full', query: 'SELECT fixture', format: 'csv' }).expect(200);
        expect(text(csv)).toBe(FIXTURE_CSV);
        expect((csv.body as Buffer).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
        const json = await download({ source: 'full', query: 'SELECT fixture', format: 'json' }).expect(200);
        expect(text(json)).toBe(`[\n${FIXTURE_OBJECTS.map((o) => JSON.stringify(o)).join(',\n')}\n]\n`);
        expect(JSON.parse(text(json))).toEqual(FIXTURE_OBJECTS);
        const nd = await download({ source: 'full', query: 'SELECT fixture', format: 'ndjson' }).expect(200);
        expect(text(nd)).toBe(FIXTURE_OBJECTS.map((o) => `${JSON.stringify(o)}\n`).join(''));
    });

    it('answers an empty result as a valid file of each format', async () => {
        expect(text(await download({ source: 'full', query: 'SELECT empty', format: 'csv' }).expect(200))).toBe('﻿');
        expect(text(await download({ source: 'full', query: 'SELECT empty', format: 'json' }).expect(200))).toBe('[]\n');
        expect(text(await download({ source: 'full', query: 'SELECT empty', format: 'ndjson' }).expect(200))).toBe('');
    });

    it('delivers exactly exportMaxRows rows when more exist', async () => {
        const nd = await download({ source: 'capped', query: 'SELECT many', format: 'ndjson' }).expect(200);
        expect(text(nd).trimEnd().split('\n').map((l) => JSON.parse(l).n)).toEqual([1, 2, 3, 4, 5]);
        const json = await download({ source: 'capped', query: 'SELECT many', format: 'json' }).expect(200);
        expect(JSON.parse(text(json))).toHaveLength(5);
        const csv = await download({ source: 'capped', query: 'SELECT many', format: 'csv' }).expect(200);
        expect(text(csv).split('\r\n').filter(Boolean)).toHaveLength(6);
        const all = await download({ source: 'full', query: 'SELECT many', format: 'ndjson' }).expect(200);
        expect(text(all).trimEnd().split('\n')).toHaveLength(10);
    });

    it('exports an object through browse, and a query of the real SQLite source', async () => {
        const obj = await download({ source: 'full', object: 'users', format: 'ndjson' }).expect(200);
        expect(text(obj)).toBe('{"id":1,"email":"a@x.test"}\n{"id":2,"email":"b@x.test"}\n');
        const lite = await download({ source: 'lite', query: 'SELECT id, name, note FROM users ORDER BY id', format: 'csv' }, 'exporter').expect(200);
        expect(text(lite)).toBe("﻿id,name,note\r\n1,ann,\"a,b\"\r\n2,bob,'=2+2\r\n3,cyd,\r\n");
    });

    it('answers a refusal or an early failure as JSON with its status, never as a download', async () => {
        const cases: [object, number, string | undefined][] = [
            [{ source: 'zzz', query: 'SELECT 1', format: 'csv' }, 404, 'unknown_source'],
            [{ source: 'full', object: 'nope', format: 'csv' }, 404, 'unknown_object'],
            [{ source: 'full', query: 'DELETE FROM users', format: 'csv' }, 200, 'read_only'],
            [{ source: 'lite', object: 'nope', format: 'csv' }, 404, 'unknown_object'],
            [{ source: 'full', query: 'SELECT earlyfail', format: 'csv' }, 200, undefined],
            [{ source: 'full', query: 'SELECT 1', format: 'xml' }, 400, undefined],
            [{ source: 'full', query: 'SELECT 1' }, 400, undefined],
            [{ source: 'full', format: 'csv' }, 400, undefined],
            [{ source: 'full', query: 'SELECT 1', object: 'users', format: 'csv' }, 400, undefined],
            [{ query: 'SELECT 1', format: 'csv' }, 400, undefined],
            [{ source: 'full', query: 'SELECT 1', format: 'csv', parameters: 5 }, 400, undefined],
        ];
        for (const [body, status, code] of cases) {
            const res = await download(body).expect(status);
            expect(res.headers['content-type'], JSON.stringify(body)).toMatch(/application\/json/);
            expect(res.headers['content-disposition']).toBeUndefined();
            const parsed = JSON.parse(text(res));
            expect(typeof parsed.error).toBe('string');
            if (code) expect(parsed.errorCode).toBe(code);
            if (status === 200) expect(parsed.success).toBe(false);
        }
    });

    it('breaks the connection when the failure comes after the first rows', async () => {
        const payload = JSON.stringify({ source: 'full', query: 'SELECT latefail', format: 'csv' });
        // The server destroys the socket right after the failure: the client sees either a response that never completes or a reset
        const outcome = await new Promise<{ complete: boolean; status: number; received: string }>((resolve) => {
            const req = http.request(
                { host: '127.0.0.1', port, path: `${DE}/export`, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...as('exporter') } },
                (res) => {
                    let received = '';
                    res.setEncoding('utf8');
                    res.on('data', (c) => (received += c));
                    res.on('error', () => undefined);
                    res.on('close', () => resolve({ complete: res.complete, status: res.statusCode ?? 0, received }));
                },
            );
            req.on('error', () => resolve({ complete: false, status: 0, received: '' }));
            req.end(payload);
        });
        expect(outcome.complete).toBe(false);
        expect(outcome.received).not.toContain('disk on fire');
    });
});

describe('writeExport', () => {
    /** A writable that holds each chunk and, when `full`, says it is full until it is drained. */
    function sink(highWaterMark: number) {
        const chunks: string[] = [];
        let release: (() => void) | undefined;
        const stream = new Writable({
            highWaterMark,
            write(chunk, _enc, cb) {
                chunks.push(chunk.toString('utf8'));
                release = cb;
            },
        });
        return { stream, chunks, drainOne: () => release?.() };
    }

    it('waits for drain when the socket is full', async () => {
        const { stream, chunks, drainOne } = sink(1);
        const writer = writeExport('ndjson', stream);
        let settled = false;
        const first = writer.onRows(['n'], [[1]]).then(() => (settled = true));
        await new Promise((r) => setImmediate(r));
        expect(chunks).toEqual(['{"n":1}\n']);
        expect(settled).toBe(false);
        drainOne();
        await first;
        expect(settled).toBe(true);
    });

    it('rejects when the connection is closed', async () => {
        const { stream } = sink(1024);
        stream.destroy();
        await expect(writeExport('csv', stream).onRows(['n'], [[1]])).rejects.toThrow(/closed/);
    });

    it('names repeated columns id, id_2, id_3 and keeps object rows as they are', async () => {
        const { stream, chunks, drainOne } = sink(1 << 20);
        const writer = writeExport('ndjson', stream);
        const done = (async () => {
            await writer.onRows(['id', 'id', 'id'], [[1, 2, 3]]);
            await writer.onRows(null, [{ a: 1 }]);
        })();
        await new Promise((r) => setImmediate(r));
        drainOne();
        await done;
        expect(chunks.join('')).toBe('{"id":1,"id_2":2,"id_3":3}\n{"a":1}\n');
    });
});

// ── MCP ─────────────────────────────────────────────────────────────

describe('MCP tools', () => {
    let rpcId = 1;
    const rpc = (method: string, params: unknown, who = 'querier') =>
        request(app)
            .post(MCP)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .set(as(who))
            .send(JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }));
    const tool = async (name: string, args: object, who = 'querier') => (await rpc('tools/call', { name, arguments: args }, who).expect(200)).body;
    const WORKBENCH = ['data_objects', 'data_describe', 'data_browse', 'data_count', 'data_explain'];

    it('lists the workbench tools next to the old ones, for a caller with data:query, and hides them from one without', async () => {
        const names = (await rpc('tools/list', {}).expect(200)).body.result.tools.map((t: any) => t.name);
        expect(names).toEqual(expect.arrayContaining(['data_sources', 'data_schema', 'data_query', ...WORKBENCH]));
        const bare = (await rpc('tools/list', {}, 'nodata').expect(200)).body.result.tools.map((t: any) => t.name);
        expect(bare.filter((n: string) => n.startsWith('data_'))).toEqual([]);
        for (const name of WORKBENCH) {
            const refused = await tool(name, { source: 'full', object: 'users', query: 'SELECT 1' }, 'nodata');
            expect(refused.error?.code, name).toBe(-32602);
        }
    });

    it('describes each tool with its input schema', async () => {
        const tools = (await rpc('tools/list', {}).expect(200)).body.result.tools as any[];
        const byName = (n: string) => tools.find((t) => t.name === n);
        expect(byName('data_objects').inputSchema.properties).toHaveProperty('namespace');
        expect(byName('data_objects').inputSchema.required).toEqual(['source']);
        expect(byName('data_browse').inputSchema.required).toEqual(['source', 'object']);
        expect(byName('data_browse').inputSchema.properties).toHaveProperty('sort');
        expect(byName('data_explain').inputSchema.required).toEqual(['source', 'query']);
        for (const name of WORKBENCH) expect(byName(name).description.length, name).toBeGreaterThan(40);
    });

    it('runs them through the executor', async () => {
        const objects = await tool('data_objects', { source: 'full', size: 2 });
        expect(objects.result.isError).toBe(false);
        expect(objects.result.structuredContent).toMatchObject({ source: 'full', total: 3 });
        expect(objects.result.structuredContent.items).toHaveLength(2);
        expect((await tool('data_describe', { source: 'full', object: 'users' })).result.structuredContent.fields).toHaveLength(2);
        expect((await tool('data_browse', { source: 'full', object: 'users' })).result.structuredContent).toMatchObject({ rowCount: 2, columns: ['id', 'email'] });
        expect((await tool('data_count', { source: 'full', object: 'users' })).result.structuredContent).toEqual({ source: 'full', object: 'users', count: 2, estimated: false });
        expect((await tool('data_explain', { source: 'full', query: 'SELECT 1' })).result.structuredContent).toMatchObject({ format: 'tree', plan: { label: 'Seq Scan' } });
        const schema = await tool('data_schema', { source: 'restricted' });
        expect(schema.result.structuredContent.tables.map((t: any) => t.name)).toEqual(['users']);
    });

    it('applies the same checks: unknown and hidden objects, permissions, read-only, unsupported', async () => {
        for (const args of [
            { name: 'data_describe', args: { source: 'full', object: 'x"; DROP TABLE y; --' } },
            { name: 'data_browse', args: { source: 'restricted', object: 'audit' } },
            { name: 'data_count', args: { source: 'full', object: 'a b' } },
            { name: 'data_objects', args: { source: 'billing' } },
            { name: 'data_explain', args: { source: 'full', query: 'DELETE FROM users' } },
            { name: 'data_browse', args: { source: 'lite', object: 'nope' } },
            { name: 'data_objects', args: { source: 'zzz' } },
        ]) {
            const res = await tool(args.name, args.args);
            expect(res.result.isError, JSON.stringify(args)).toBe(true);
            expect(typeof res.result.content[0].text).toBe('string');
        }
    });
});
