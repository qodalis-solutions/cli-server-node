/** A key the request does not take is a 400 that names it, never a silent success: `{ name, type, settings, secrets: { password } }` used to create the connection without the password and answer 201. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { DataExplorerSourceType } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { V1, protect } from './command-test-helpers';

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
    settings: [],
    create: (connection) => new SqlDataExplorerProvider({ type: 'sqlite', filename: String(connection.settings.file) }),
    check: async () => undefined,
});

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-unknown-keys-'));
    const file = path.join(dataDir, 'app.db');
    new Database(file).exec('create table t(a integer)');
    const cli = createCliServer({ dataDir, configure: (b) => void b.addDataExplorerSourceType(sqliteType()) } as never);
    const { plugin, tokens } = await protect(cli, {
        admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'connections:read', 'connections:write', 'data:admin', 'data:query', 'commands:execute'],
    });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const call = (method: 'get' | 'post' | 'put' | 'delete', url: string, body?: unknown) => {
        const r = request(cli.app)[method](url).set(bearer(tokens.admin));
        return body === undefined ? r : r.send(body as object);
    };
    return { cli, call, file };
}

const refused = (res: { status: number; body: any }, key: string) => {
    expect([res.status, res.body.code, res.body.fields?.[key] !== undefined, String(res.body.error)]).toEqual([400, 'invalid', true, expect.stringContaining(key)]);
};

describe('connections', () => {
    it('POST with a key the route does not take answers 400 and creates nothing', async () => {
        const { cli, call, file } = await rig();
        const res = await call('post', `${V1}/connections`, { name: 'main', type: 'sqlite', settings: { file }, secrets: { password: { value: 'pw-12345678' } } });
        refused(res, 'secrets');
        expect(cli.builder.connections!.get('main')).toBeUndefined();
    });
    it('PUT and the unsaved test refuse them too', async () => {
        const { cli, call, file } = await rig();
        await cli.builder.connections!.create({ name: 'main', type: 'sqlite', settings: { file } });
        refused(await call('put', `${V1}/connections/main`, { settings: { file }, secrets: {} }), 'secrets');
        refused(await call('post', `${V1}/connections/test`, { type: 'sqlite', settings: { file }, bogus: 1 }), 'bogus');
    });
    it('the keys of the contract still work', async () => {
        const { call, file } = await rig();
        expect((await call('post', `${V1}/connections`, { name: 'main', type: 'sqlite', description: 'd', settings: { file }, default: false })).status).toBe(201);
        const got = (await call('get', `${V1}/connections/main`)).body;
        expect((await call('put', `${V1}/connections/main`, { description: 'e', settings: { file }, expectedVersion: got.version })).status).toBe(200);
    });
});

describe('mounts', () => {
    it('create, update and test refuse an unknown key', async () => {
        const { call } = await rig();
        const M = `${V1}/secrets/-/mounts`;
        refused(await call('post', M, { path: 'ext', backend: 'hashicorp-vault', settings: {}, secrets: {} }), 'secrets');
        refused(await call('put', `${M}/nope`, { description: 'x', bogus: true }), 'bogus');
        refused(await call('post', `${M}/test`, { backend: 'hashicorp-vault', settings: {}, bogus: true }), 'bogus');
    });
});

describe('data sources', () => {
    it('create and update refuse an unknown key', async () => {
        const { call } = await rig();
        const S = '/api/qcli/data-explorer/admin/sources';
        // the connection name comes from a stored one
        refused(await call('post', S, { name: 's', connection: 'app', type: 'sqlite', maskingg: 'strict' }), 'maskingg');
        refused(await call('put', `${S}/s`, { expectedVersion: 1, maskingg: 'strict' }), 'maskingg');
    });
});

describe('secrets', () => {
    it('the write routes refuse an unknown key', async () => {
        const { cli, call } = await rig();
        const S = `${V1}/secrets`;
        refused(await call('put', `${S}/a/b`, { value: 'some-value-123', bogus: 1 }), 'bogus');
        expect(cli.builder.secrets!.describeSync('a/b')).toBeUndefined();
        await call('put', `${S}/a/b`, { value: 'some-value-123' }).expect(201);
        refused(await call('post', `${S}/a/b/-/rotate`, { value: 'other-value-12', bogus: 1 }), 'bogus');
        refused(await call('put', `${S}/a/b/-/rules`, { rules: [], bogus: 1 }), 'bogus');
        refused(await call('put', `${S}/-/folders/a`, { description: 'x', bogus: 1 }), 'bogus');
        refused(await call('post', `${S}/-/folders/a/rename`, { to: 'z', bogus: 1 }), 'bogus');
        refused(await call('post', `${S}/import`, { format: 'env', content: 'A=1', bogus: 1 }), 'bogus');
        refused(await call('post', `${S}/import/preview`, { format: 'env', content: 'A=1', bogus: 1 }), 'bogus');
        refused(await call('post', `${S}/export`, { passphrase: 'a-long-passphrase-123', bogus: 1 }), 'bogus');
        refused(await call('post', `${S}/restore`, { file: 'x', passphrase: 'y', bogus: 1 }), 'bogus');
        refused(await call('post', `${S}/restore/preview`, { file: 'x', passphrase: 'y', bogus: 1 }), 'bogus');
        expect(cli.builder.secrets!.describeSync('a/b')!.version).toBe(1);
    });
});
