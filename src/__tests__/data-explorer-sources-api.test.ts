/** The sources admin API (`/api/qcli/data-explorer/admin/sources`, `/source-types`) with real SQLite files: contract, permissions, paging, errors, no secret in any body. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { DataExplorerSourceType } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { protect } from './command-test-helpers';

const DE = '/api/qcli/data-explorer';
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

const sqliteType = (): DataExplorerSourceType => ({
    type: 'sqlite',
    title: 'SQLite',
    connectionTypes: ['sqlite'],
    language: 'sql' as never,
    dialect: 'sqlite',
    kind: 'relational',
    defaultOutputFormat: 'table' as never,
    settings: [{ key: 'masking', label: 'Masking', type: 'enum', validation: { options: ['strict', 'results', 'off'] } }],
    create: (connection) => new SqlDataExplorerProvider({ type: 'sqlite', filename: String(connection.settings.file) }),
    check: async () => undefined,
});

async function rig(options: { protectedServer?: boolean; withType?: boolean } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-de-api-'));
    const file = path.join(dir, 'app.db');
    const db = new Database(file);
    db.exec("create table t(a integer, b text); insert into t values (1,'x'),(2,'y')");
    db.close();
    const cli = createCliServer({ dataDir: dir, ...(options.protectedServer ? {} : { allowAnonymousAdmin: true }), configure: (b) => void (options.withType === false ? b.enableDataExplorer() : b.addDataExplorerSourceType(sqliteType())) });
    let tokens: Record<string, string> = {};
    if (options.protectedServer) {
        const p = await protect(cli, { querier: ['data:query'], admin: ['data:query', 'data:admin'], onlyadmin: ['data:admin'], conn: ['connections:read', 'config:read'] });
        tokens = p.tokens;
        closers.push(() => p.plugin.dispose());
    }
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await cli.builder.connections!.create({ name: 'app', type: 'sqlite', settings: { file } });
    const call = (method: 'get' | 'post' | 'put' | 'delete', url: string, token?: string, body?: unknown) => {
        let r = request(cli.app)[method](`${DE}${url}`);
        if (token) r = r.set(bearer(token));
        return body === undefined ? r : r.send(body as object);
    };
    return { cli, tokens, call, file, dir };
}

describe('GET /source-types', () => {
    it('is a plain array of the installed types with their settings', async () => {
        const { call } = await rig();
        const res = await call('get', '/source-types');
        expect(res.status).toBe(200);
        expect(res.body).toEqual([
            {
                type: 'sqlite',
                title: 'SQLite',
                connectionTypes: ['sqlite'],
                language: 'sql',
                dialect: 'sqlite',
                kind: 'relational',
                settings: [expect.objectContaining({ key: 'masking', type: 'enum' })],
            },
        ]);
    });

    it('is mounted when only a source type exists (no source, no data-explorer plugin)', async () => {
        const { call } = await rig();
        expect((await call('get', '/sources')).body).toEqual([]);
    });
});

describe('the admin routes', () => {
    it('permissions: data:admin is needed, data:query alone is 403, anonymous is 401', async () => {
        const { call, tokens } = await rig({ protectedServer: true });
        expect((await call('get', '/admin/sources')).status).toBe(401);
        expect((await call('get', '/admin/sources', tokens.querier)).status).toBe(403);
        expect((await call('post', '/admin/sources', tokens.querier, { name: 'a', connection: 'app' })).status).toBe(403);
        expect((await call('post', '/admin/sources/test', tokens.querier, { connection: 'app' })).status).toBe(403);
        expect((await call('delete', '/admin/sources/x', tokens.querier)).status).toBe(403);
        expect((await call('get', '/admin/sources', tokens.admin)).status).toBe(200);
        // the prefix keeps needing data:query
        expect((await call('get', '/admin/sources', tokens.onlyadmin)).status).toBe(403);
        expect((await call('get', '/source-types', tokens.querier)).status).toBe(200);
    });

    it('create 201, get, list paged with q, update with expectedVersion, delete, and the source answers queries', async () => {
        const { call } = await rig();
        const created = await call('post', '/admin/sources', undefined, { name: 'orders', description: 'Orders', connection: 'app', maxRows: 10 });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ name: 'orders', type: 'sqlite', connection: 'app', description: 'Orders', origin: 'stored', state: 'ready', version: 1, readOnly: true, timeoutMs: 30000, maxRows: 10, });
        expect(typeof created.body.createdAt).toBe('string');
        expect(created.body.updatedAt).toBe(created.body.createdAt);
        const query = await call('post', '/execute', undefined, { source: 'orders', query: 'select a from t order by a' });
        expect(query.body).toMatchObject({ success: true, rows: [[1], [2]] });

        await call('post', '/admin/sources', undefined, { name: 'extra', connection: 'app' }).expect(201);
        const list = (await call('get', '/admin/sources?page=1&size=1')).body;
        expect(list.total).toBe(2);
        expect(list.items).toHaveLength(1);
        expect((await call('get', '/admin/sources?q=ord')).body.items.map((s: { name: string }) => s.name)).toEqual(['orders']);

        expect((await call('get', '/admin/sources/orders')).body).toMatchObject({ name: 'orders', version: 1 });
        const put = await call('put', '/admin/sources/orders', undefined, { description: 'More', maxRows: 1, expectedVersion: 1 });
        expect(put.status).toBe(200);
        expect(put.body).toMatchObject({ description: 'More', maxRows: 1, version: 2, connection: 'app' });
        expect((await call('post', '/execute', undefined, { source: 'orders', query: 'select a from t' })).body).toMatchObject({ truncated: true });

        const gone = await call('delete', '/admin/sources/orders');
        expect(gone.status).toBe(200);
        expect(gone.body).toEqual({ deleted: true });
        expect((await call('post', '/execute', undefined, { source: 'orders', query: 'select 1' })).body).toMatchObject({ success: false, errorCode: 'unknown_source' });
        expect((await call('delete', '/admin/sources/orders')).status).toBe(404);
    });

    it('errors: 400 invalid with fields, 409 exists, 409 version_conflict, 404 not_found, 409 read_only_origin', async () => {
        const { call, cli } = await rig();
        cli.builder.addDataExplorerProvider(new SqlDataExplorerProvider({ type: 'sqlite', filename: ':memory:' }), { name: 'coded', description: 'Code', language: 'sql' as never, defaultOutputFormat: 'table' as never });
        const bad = await call('post', '/admin/sources', undefined, { name: 'x y', connection: 'nope', timeoutMs: -1 });
        expect(bad.status).toBe(400);
        expect(bad.body).toMatchObject({ code: 'invalid', error: expect.any(String), fields: { name: expect.any(String), connection: expect.any(String), timeoutMs: expect.any(String) } });
        await call('post', '/admin/sources', undefined, { name: 'one', connection: 'app' }).expect(201);
        const dup = await call('post', '/admin/sources', undefined, { name: 'one', connection: 'app' });
        expect(dup.status).toBe(409);
        expect(dup.body).toMatchObject({ code: 'exists' });
        expect((await call('post', '/admin/sources', undefined, { name: 'coded', connection: 'app' })).body.code).toBe('exists');
        const conflict = await call('put', '/admin/sources/one', undefined, { description: 'x', expectedVersion: 7 });
        expect(conflict.status).toBe(409);
        expect(conflict.body.code).toBe('version_conflict');
        const noVersion = await call('put', '/admin/sources/one', undefined, { description: 'x' });
        expect(noVersion.status).toBe(400);
        expect((await call('get', '/admin/sources/ghost')).status).toBe(404);
        expect((await call('get', '/admin/sources/ghost')).body.code).toBe('not_found');
        const ro = await call('put', '/admin/sources/coded', undefined, { description: 'x', expectedVersion: 1 });
        expect(ro.status).toBe(409);
        expect(ro.body.code).toBe('read_only_origin');
        expect((await call('delete', '/admin/sources/coded')).body.code).toBe('read_only_origin');
        // the code source is listed, read-only
        expect((await call('get', '/admin/sources/coded')).body).toMatchObject({ origin: 'code', state: 'ready', connection: '' });
    });

    it('POST /admin/sources/test answers ok, level?, message?, serverVersion?, latencyMs; a missing connection is ok false', async () => {
        const { call } = await rig();
        const ok = await call('post', '/admin/sources/test', undefined, { connection: 'app' });
        expect(ok.status).toBe(200);
        expect(ok.body).toMatchObject({ ok: true, latencyMs: expect.any(Number) });
        const missing = await call('post', '/admin/sources/test', undefined, { connection: 'ghost', type: 'sqlite' });
        expect(missing.status).toBe(200);
        expect(missing.body).toMatchObject({ ok: false, message: expect.any(String), latencyMs: expect.any(Number) });
        expect((await call('post', '/admin/sources/test', undefined, {})).status).toBe(400);
    });

    it('a deleted connection leaves the source in error in the list (200), never a 500', async () => {
        const { call, cli } = await rig();
        await call('post', '/admin/sources', undefined, { name: 'one', connection: 'app' }).expect(201);
        await cli.builder.connections!.delete('app', { force: true });
        const list = await call('get', '/admin/sources');
        expect(list.status).toBe(200);
        expect(list.body.items[0]).toMatchObject({ name: 'one', state: 'error', message: expect.stringContaining('app') });
    });

    it('GET /sources items carry type and origin', async () => {
        const { call } = await rig();
        await call('post', '/admin/sources', undefined, { name: 'one', connection: 'app' }).expect(201);
        expect((await call('get', '/sources')).body).toEqual([expect.objectContaining({ name: 'one', type: 'sqlite', origin: 'stored' })]);
    });

    it('the choice provider data-sources lists the sources with the type as badge, for data:admin or data:query', async () => {
        const { call, cli, tokens } = await rig({ protectedServer: true });
        await call('post', '/admin/sources', tokens.admin, { name: 'one', connection: 'app' }).expect(201);
        const asking = (...held: string[]) => cli.builder.choices.list('data-sources', { params: {}, caller: { hasPermission: (p: string) => held.includes(p) } as never });
        expect((await asking('data:admin')).items).toEqual([expect.objectContaining({ value: 'one', badge: 'sqlite' })]);
        expect((await asking('data:query')).items.map((c) => c.value)).toEqual(['one']);
        expect((await asking('files:read')).items).toEqual([]);
    });

    it('never leaks a password or connection string in any body', async () => {
        const { call, cli } = await rig();
        await cli.builder.connections!.create({ name: 'pg', type: 'postgres', settings: { host: 'db.example.com', database: 'app', username: 'u', password: 'p@ss:w/rd?#%-secret' } });
        const bodies: string[] = [];
        for (const r of [await call('post', '/admin/sources', undefined, { name: 'pgs', connection: 'pg', type: 'sqlite' }), await call('get', '/admin/sources'), await call('post', '/admin/sources/test', undefined, { connection: 'pg' }), await call('get', '/sources')]) bodies.push(JSON.stringify(r.body));
        for (const b of bodies) {
            expect(b).not.toContain('p@ss');
            expect(b).not.toContain('postgres://');
        }
    });
});
