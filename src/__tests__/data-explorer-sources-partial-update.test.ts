/** A change of a stored source names what changes: a key that is absent stays as it was, `null` clears it. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { DataExplorerSourceType } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';

const DE = '/api/qcli/data-explorer';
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-de-partial-'));
    const file = path.join(dir, 'app.db');
    new Database(file).exec('create table t(a integer)');
    const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => void b.addDataExplorerSourceType(sqliteType()) });
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await cli.builder.connections!.create({ name: 'app', type: 'sqlite', settings: { file } });
    const call = (method: 'get' | 'post' | 'put' | 'delete', url: string, body?: unknown) => {
        const r = request(cli.app)[method](`${DE}${url}`);
        return body === undefined ? r : r.send(body as object);
    };
    return { cli, call };
}

const FULL = {
    name: 'main',
    connection: 'app',
    type: 'sqlite',
    description: 'the main one',
    readOnly: false,
    timeoutMs: 5000,
    maxRows: 50,
    masking: 'strict',
    maskColumns: ['email'],
    dropColumns: ['ssn'],
    allowedObjects: ['t'],
    requiredPermissions: ['data:query'],
    exportPermissions: ['data:export'],
    audit: true,
};

describe('PUT /admin/sources/:name', () => {
    for (const key of ['masking', 'maskColumns', 'dropColumns', 'allowedObjects', 'requiredPermissions', 'exportPermissions', 'audit', 'description', 'readOnly', 'timeoutMs', 'maxRows'] as const) {
        it(`a body without ${key} leaves it as it was`, async () => {
            const { call } = await rig();
            const created = await call('post', '/admin/sources', FULL);
            expect(created.status).toBe(201);
            const other = key === 'description' ? { maxRows: 60 } : { description: 'changed' };
            const put = await call('put', '/admin/sources/main', { expectedVersion: created.body.version, ...other });
            expect(put.status).toBe(200);
            const got = (await call('get', '/admin/sources/main')).body;
            expect(got[key]).toEqual((FULL as Record<string, unknown>)[key]);
        });
    }

    it('null clears the optional blocks, one by one, and leaves the others', async () => {
        const { call } = await rig();
        const created = await call('post', '/admin/sources', FULL);
        const put = await call('put', '/admin/sources/main', { expectedVersion: created.body.version, masking: null, audit: null, maskColumns: null });
        expect(put.status).toBe(200);
        const got = (await call('get', '/admin/sources/main')).body;
        expect(got.masking).toBeUndefined();
        expect(got.audit).toBeUndefined();
        expect(got.maskColumns).toBeUndefined();
        expect(got).toMatchObject({ dropColumns: ['ssn'], allowedObjects: ['t'], requiredPermissions: ['data:query'], exportPermissions: ['data:export'] });
    });
});
