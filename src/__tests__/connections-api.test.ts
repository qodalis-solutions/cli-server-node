/** The connections API (`/api/v1/qcli/connections`): permissions, status codes, shapes, the picker route, tests with their rate limit, audit, no secret in any body. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

const PASSWORD = 'p@ss:w/rd?#%-secret';
const settings = (extra: Record<string, unknown> = {}) => ({ host: 'db.example.com', database: 'app', username: 'app', password: PASSWORD, ...extra });

async function rig(options: { allowAnonymousAdmin?: boolean } = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-connections-api-'));
    const cli = createCliServer({ dataDir, ...(options.allowAnonymousAdmin ? { allowAnonymousAdmin: true } : {}) });
    const audit: Array<Record<string, unknown>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, {
        reader: ['connections:read', 'commands:execute'],
        writer: ['connections:read', 'connections:write', 'commands:execute'],
        cfg: ['config:read'],
        dataadmin: ['data:admin'],
        nobody: ['commands:execute', 'admin:access'],
    });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const bodies: string[] = [];
    const call = async (method: 'get' | 'post' | 'put' | 'delete', url: string, token: string | undefined, body?: unknown) => {
        let r = request(cli.app)[method](`${V1}/connections${url}`);
        if (token) r = r.set(bearer(token));
        const res = await (body === undefined ? r : r.send(body as object));
        bodies.push(JSON.stringify(res.body));
        return res;
    };
    return { cli, tokens, audit, call, bodies, connections: cli.builder.connections! };
}

describe('the connections API', () => {
    it('permissions: reads need connections:read, writes connections:write, anonymous is 401', async () => {
        const { tokens, call } = await rig();
        expect((await call('get', '', undefined)).status).toBe(401);
        for (const url of ['', '/types', '/x']) expect((await call('get', url, tokens.nobody)).status).toBe(403);
        expect((await call('get', '', tokens.reader)).status).toBe(200);
        expect((await call('get', '/types', tokens.reader)).status).toBe(200);
        expect((await call('post', '', tokens.reader, { name: 'a', type: 'sqlite', settings: { file: 'a.db' } })).status).toBe(403);
        expect((await call('post', '/test', tokens.reader, { type: 'sqlite', settings: { file: 'a.db' } })).status).toBe(403);
        expect((await call('put', '/a/default', tokens.reader)).status).toBe(403);
        expect((await call('delete', '/a', tokens.reader)).status).toBe(403);
        expect((await call('post', '', tokens.writer, { name: 'a', type: 'sqlite', settings: { file: 'a.db' } })).status).toBe(201);
    });

    it('GET /types is a plain array: id, title, kind, dialect?, fields as data, testable', async () => {
        const { tokens, call, cli } = await rig();
        cli.builder.addConnectionTester('redis', async () => ({ ok: true }));
        const res = await call('get', '/types', tokens.reader);
        expect(Array.isArray(res.body)).toBe(true);
        const postgres = res.body.find((t: { id: string }) => t.id === 'postgres');
        expect(postgres).toMatchObject({ id: 'postgres', title: 'PostgreSQL', kind: 'sql', dialect: 'postgres', testable: false });
        expect(postgres.fields[0]).toEqual({ key: 'host', label: 'Host', description: '', type: 'string', default: null, validation: { required: true }, placeholder: 'db.example.com', endpoint: true });
        expect(postgres.fields.find((f: { key: string }) => f.key === 'password').type).toBe('secret');
        expect(res.body.find((t: { id: string }) => t.id === 'redis').testable).toBe(true);
        expect(res.body.find((t: { id: string }) => t.id === 'mongodb').dialect).toBeUndefined();
    });

    it('implicit uses are listed in GET /{name} (implicit: true), left out of the list counts, and do not block DELETE without force', async () => {
        const { tokens, call, connections } = await rig();
        await call('post', '', tokens.writer, { name: 'main', type: 'sqlite', settings: { file: 'a.db' } });
        await call('post', '', tokens.writer, { name: 'next', type: 'sqlite', settings: { file: 'b.db' } });
        connections.addUsageProvider((n) => (n === 'main' ? [{ kind: 'setting', provider: 'data-explorer', section: 'settings', key: 'database', implicit: true }] : []));
        const list = await call('get', '?q=main', tokens.reader);
        expect(list.body.items[0].usedBy).toEqual({ total: 0, settings: 0, sources: 0 });
        expect((await call('get', '/main', tokens.reader)).body.usedBy).toEqual([{ kind: 'setting', provider: 'data-explorer', section: 'settings', key: 'database', implicit: true }]);
        expect((await call('delete', '/main', tokens.writer)).status).toBe(200);
        expect((await call('get', '/next', tokens.reader)).body.isDefault).toBe(true);
    });

    it('POST creates (201, the record, no secret value); GET / is paged with usedBy counts; GET /{name} has usedBy as an array', async () => {
        const { tokens, call, connections } = await rig();
        const created = await call('post', '', tokens.writer, { name: 'main', type: 'postgres', description: 'orders', settings: settings() });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ name: 'main', type: 'postgres', kind: 'sql', description: 'orders', isDefault: true, origin: 'stored', version: 1, settings: { host: 'db.example.com', port: 5432, database: 'app', username: 'app', ssl: 'off' }, secrets: { password: { isSet: true }, connectionString: { isSet: false } } });
        expect(created.body.settings).not.toHaveProperty('password');
        expect(typeof created.body.version).toBe('number');
        connections.addUsageProvider((n) => (n === 'main' ? [{ kind: 'setting', provider: 'p', section: 's', key: 'k', requiresRestart: true }, { kind: 'source', source: 'orders' }] : []));
        await call('post', '', tokens.writer, { name: 'other', type: 'sqlite', settings: { file: 'o.db' } });
        const list = await call('get', '?size=1&page=1', tokens.reader);
        expect(list.body).toMatchObject({ total: 2, items: [{ name: 'main', usedBy: { total: 2, settings: 1, sources: 1 } }] });
        expect(list.body.items[0].defaultInCode).toBeUndefined();
        expect((await call('get', '?size=0', tokens.reader)).status).toBe(400);
        expect((await call('get', '?kind=redis', tokens.reader)).body.total).toBe(0);
        const one = await call('get', '/main', tokens.reader);
        expect(one.body.usedBy).toEqual([{ kind: 'setting', provider: 'p', section: 's', key: 'k', requiresRestart: true }, { kind: 'source', source: 'orders' }]);
        expect((await call('get', '/ghost', tokens.reader)).body).toMatchObject({ code: 'not_found' });
        expect((await call('get', '/bad%20name', tokens.reader)).status).toBe(400);
    });

    it('errors carry { error, code, fields? }: invalid 400, exists 409, version_conflict 409', async () => {
        const { tokens, call } = await rig();
        const invalid = await call('post', '', tokens.writer, { name: 'a', type: 'postgres', settings: { port: 'abc' } });
        expect(invalid.status).toBe(400);
        expect(invalid.body).toMatchObject({ code: 'invalid', fields: { host: 'is required', database: 'is required', port: expect.any(String) } });
        expect(typeof invalid.body.error).toBe('string');
        expect((await call('post', '', tokens.writer, { name: 'none', type: 'sqlite', settings: { file: 'a.db' } })).body.fields).toHaveProperty('name');
        expect((await call('post', '', tokens.writer, { name: 'a', type: 'nonsense', settings: {} })).body.fields).toHaveProperty('type');
        expect((await call('post', '', tokens.writer, { settings: {} })).status).toBe(400);
        await call('post', '', tokens.writer, { name: 'a', type: 'sqlite', settings: { file: 'a.db' } }).then((r) => expect(r.status).toBe(201));
        const dup = await call('post', '', tokens.writer, { name: 'a', type: 'sqlite', settings: { file: 'a.db' } });
        expect(dup.status).toBe(409);
        expect(dup.body).toMatchObject({ code: 'exists' });
        const stale = await call('put', '/a', tokens.writer, { settings: { file: 'b.db' }, expectedVersion: 9 });
        expect(stale.status).toBe(409);
        expect(stale.body.code).toBe('version_conflict');
    });

    it('PUT returns the record and restartNeeded; a key left out is kept, null clears, secretRef points', async () => {
        const { tokens, call, connections, cli } = await rig();
        await call('post', '', tokens.writer, { name: 'main', type: 'postgres', settings: settings() });
        connections.addUsageProvider(() => [{ kind: 'setting', provider: 'p', section: 's', key: 'k', requiresRestart: true }]);
        const put = await call('put', '/main', tokens.writer, { settings: { host: 'other.example.com', password: PASSWORD }, expectedVersion: 1 });
        expect(put.status).toBe(200);
        expect(put.body).toMatchObject({ name: 'main', version: 2, settings: { host: 'other.example.com' }, secrets: { password: { isSet: true } }, restartNeeded: [{ kind: 'setting', provider: 'p', section: 's', key: 'k', requiresRestart: true }] });
        expect(cli.builder.secrets!.getSync('connection:main:password')).toBe(PASSWORD);
        await cli.builder.secrets!.set('shared:pw', 'shared-password-1');
        const ref = await call('put', '/main', tokens.writer, { settings: { password: { secretRef: 'shared:pw' } }, expectedVersion: 2 });
        expect(ref.body.secrets.password).toEqual({ isSet: true, secretRef: 'shared:pw' });
        const bad = await call('put', '/main', tokens.writer, { settings: { password: { secretRef: 'missing' } }, expectedVersion: 3 });
        // a writer who is not an administrator hears the one message of every refusal
        expect(bad.body).toMatchObject({ code: 'invalid', fields: { password: 'that secret does not exist or you may not use it' } });
        const cleared = await call('put', '/main', tokens.writer, { settings: { password: null }, expectedVersion: 3 });
        expect(cleared.body.secrets.password).toEqual({ isSet: false });
        expect((await call('put', '/ghost', tokens.writer, { settings: {} })).status).toBe(404);
    });

    it('delete: 409 in_use with the users unless ?force=true; 404 when missing', async () => {
        const { tokens, call, connections } = await rig();
        await call('post', '', tokens.writer, { name: 'main', type: 'sqlite', settings: { file: 'a.db' } });
        connections.addUsageProvider(() => [{ kind: 'source', source: 'orders' }]);
        const blocked = await call('delete', '/main', tokens.writer);
        expect(blocked.status).toBe(409);
        expect(blocked.body).toMatchObject({ code: 'in_use', usedBy: [{ kind: 'source', source: 'orders' }] });
        expect((await call('delete', '/main?force=true', tokens.writer)).body).toEqual({ deleted: true });
        expect((await call('delete', '/main', tokens.writer)).status).toBe(404);
    });

    it('default: PUT /{name}/default moves it; on a kind fixed in code it is 409 default_in_code and the list says defaultInCode; code records are read_only_origin', async () => {
        const { tokens, call, cli } = await rig();
        await call('post', '', tokens.writer, { name: 'a', type: 'sqlite', settings: { file: 'a.db' } });
        await call('post', '', tokens.writer, { name: 'b', type: 'sqlite', settings: { file: 'b.db' } });
        expect((await call('put', '/b/default', tokens.writer)).body).toMatchObject({ name: 'b', isDefault: true });
        expect((await call('put', '/ghost/default', tokens.writer)).status).toBe(404);
        cli.builder.addConnection('host', { type: 'redis', settings: { host: 'cache', password: 'plain-literal-1' }, default: true });
        await call('post', '', tokens.writer, { name: 'r2', type: 'redis', settings: { host: 'r2' } });
        const fixed = await call('put', '/r2/default', tokens.writer);
        expect(fixed.status).toBe(409);
        expect(fixed.body.code).toBe('default_in_code');
        const list = await call('get', '?kind=redis', tokens.reader);
        expect(list.body.items.find((i: { name: string }) => i.name === 'host')).toMatchObject({ origin: 'code', isDefault: true, defaultInCode: true });
        expect(list.body.items.find((i: { name: string }) => i.name === 'r2').defaultInCode).toBeUndefined();
        const ro = await call('put', '/host', tokens.writer, { settings: {}, expectedVersion: 1 });
        expect(ro.status).toBe(409);
        expect(ro.body.code).toBe('read_only_origin');
        expect((await call('delete', '/host', tokens.writer)).body.code).toBe('read_only_origin');
    });

    it('GET /choices works with connections:read, config:read or data:admin alone, is 403 with none; kind and types filter; plain array', async () => {
        const { tokens, call } = await rig();
        await call('post', '', tokens.writer, { name: 'a', type: 'postgres', description: 'orders', settings: { host: 'h', database: 'd' } });
        await call('post', '', tokens.writer, { name: 'b', type: 'mysql', settings: { host: 'h', database: 'd' } });
        await call('post', '', tokens.writer, { name: 'r', type: 'redis', settings: { host: 'r' } });
        for (const t of [tokens.reader, tokens.cfg, tokens.dataadmin]) {
            const res = await call('get', '/choices', t);
            expect(res.status).toBe(200);
            expect(Array.isArray(res.body)).toBe(true);
            expect(res.body).toHaveLength(3);
        }
        expect((await call('get', '/choices', tokens.nobody)).status).toBe(403);
        expect((await call('get', '/choices', undefined)).status).toBe(401);
        const sql = await call('get', '/choices?kind=sql', tokens.cfg);
        expect(sql.body.map((c: { name: string }) => c.name)).toEqual(['a', 'b']);
        expect(sql.body[0]).toEqual({ name: 'a', type: 'postgres', kind: 'sql', description: 'orders', isDefault: true });
        expect((await call('get', '/choices?types=mysql,redis', tokens.cfg)).body.map((c: { name: string }) => c.name)).toEqual(['b', 'r']);
    });

    it('tests: POST /{name}/test and POST /test answer 200 with ok true or false; a name takes the stored secrets; the 11th within a minute is 429', async () => {
        const { tokens, call, cli } = await rig();
        let seen = '';
        cli.builder.addConnectionTester('postgres', async (c) => {
            seen = c.connectionString ?? '';
            return c.settings.host === 'down.example.com' ? { ok: false, message: `no route to ${c.connectionString}` } : { ok: true, serverVersion: '16.1' };
        });
        await call('post', '', tokens.writer, { name: 'main', type: 'postgres', settings: settings() });
        const stored = await call('post', '/main/test', tokens.writer);
        expect(stored.status).toBe(200);
        expect(stored.body).toMatchObject({ ok: true, serverVersion: '16.1', latencyMs: expect.any(Number) });
        const unsaved = await call('post', '/test', tokens.writer, { type: 'postgres', name: 'main', settings: { host: 'down.example.com', database: 'app', username: 'app', password: PASSWORD } });
        expect(unsaved.status).toBe(200);
        expect(unsaved.body.ok).toBe(false);
        expect(seen).toContain(encodeURIComponent(PASSWORD));
        expect(unsaved.body.message).not.toContain(PASSWORD);
        expect(unsaved.body.message).not.toContain(encodeURIComponent(PASSWORD));
        expect((await call('post', '/ghost/test', tokens.writer)).status).toBe(404);
        const invalid = await call('post', '/test', tokens.writer, { type: 'postgres', settings: { host: 'h' } });
        expect(invalid.status).toBe(400);
        expect(invalid.body.fields).toHaveProperty('database');
        // 2 tests passed the limit so far (the 404 and the 400 do not count when they fail before it); 8 more reach 10
        let last = 0;
        for (let i = 0; i < 12; i++) {
            const r = await call('post', '/main/test', tokens.writer);
            last = r.status;
            if (r.status === 429) {
                expect(r.body).toMatchObject({ code: 'rate_limited' });
                break;
            }
        }
        expect(last).toBe(429);
        // the limit is per caller
        expect((await call('post', '/main/test', tokens.root)).status).toBe(200);
    });

    it('the limit is exactly 10 per minute: the 11th is refused', async () => {
        const { tokens, call, cli } = await rig();
        cli.builder.addConnectionTester('sqlite', async () => ({ ok: true }));
        await call('post', '', tokens.writer, { name: 'a', type: 'sqlite', settings: { file: 'a.db' } });
        const statuses: number[] = [];
        for (let i = 0; i < 11; i++) statuses.push((await call('post', '/a/test', tokens.writer)).status);
        expect(statuses).toEqual([...Array(10).fill(200), 429]);
    });

    it('audit: create, update, delete, default and test are recorded with the name and the actor, never a value', async () => {
        const { tokens, call, audit, cli } = await rig();
        cli.builder.addConnectionTester('postgres', async () => ({ ok: true }));
        await call('post', '', tokens.writer, { name: 'main', type: 'postgres', settings: settings() });
        await call('post', '', tokens.writer, { name: 'two', type: 'postgres', settings: settings() });
        await call('put', '/main', tokens.writer, { settings: { host: 'x.example.com', password: PASSWORD }, expectedVersion: 1 });
        await call('put', '/two/default', tokens.writer);
        await call('post', '/main/test', tokens.writer);
        await call('delete', '/main', tokens.writer);
        await new Promise((r) => setTimeout(r, 30));
        const events = audit.map((e) => `${e.event}:${e.details}:${e.actor}`);
        expect(events).toEqual(['connections.create:main:writer', 'connections.create:two:writer', 'connections.update:main:writer', 'connections.default:two:writer', 'connections.test:main:writer', 'connections.delete:main:writer']);
        expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    });

    it('no response body of any route contains the password', async () => {
        const { tokens, call, bodies, cli } = await rig();
        cli.builder.addConnectionTester('postgres', async (c) => ({ ok: false, message: `failed ${c.connectionString} password=${PASSWORD}` }));
        await call('post', '', tokens.writer, { name: 'main', type: 'postgres', settings: settings({ connectionString: `postgres://x:${PASSWORD}@h/d` }) });
        await call('get', '', tokens.writer);
        await call('get', '/main', tokens.writer);
        await call('get', '/choices', tokens.writer);
        await call('post', '/main/test', tokens.writer);
        await call('put', '/main', tokens.writer, { settings: { host: 'y', password: PASSWORD }, expectedVersion: 1 });
        await call('post', '/test', tokens.writer, { type: 'postgres', settings: settings() });
        for (const body of bodies) {
            expect(body).not.toContain(PASSWORD);
            expect(body).not.toContain(encodeURIComponent(PASSWORD));
        }
    });

    it('an unprotected server: reads are open, writes are refused unless allowAnonymousAdmin', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-connections-anon-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const closed = createCliServer({ dataDir });
        await closed.serverPlugins.ready();
        closers.push(() => {
            closed.builder.connections?.stop();
            closed.builder.secrets?.stop();
        });
        expect((await request(closed.app).get(`${V1}/connections/types`)).status).toBe(200);
        expect((await request(closed.app).post(`${V1}/connections`).send({ name: 'a', type: 'sqlite', settings: { file: 'a.db' } })).status).toBe(403);
        const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-connections-anon-'));
        closers.push(() => fs.rmSync(dir2, { recursive: true, force: true }));
        const open = createCliServer({ dataDir: dir2, allowAnonymousAdmin: true });
        await open.serverPlugins.ready();
        closers.push(() => {
            open.builder.connections?.stop();
            open.builder.secrets?.stop();
        });
        expect((await request(open.app).post(`${V1}/connections`).send({ name: 'a', type: 'sqlite', settings: { file: 'a.db' } })).status).toBe(201);
    });
});
