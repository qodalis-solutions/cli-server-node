/**
 * The second-round routes of the secrets API (spec 1b.9a): names with slashes and the `/-/` action prefix, typed secrets, versions,
 * the list filters, the answers of the errors, reveals that are audited and rate limited, and the first-round routes unchanged.
 */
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

async function rig(options: { revealLimit?: { max: number; windowMs: number } } = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-types-'));
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const cli = createCliServer({ dataDir, ...(options.revealLimit ? { secrets: { revealRateLimit: options.revealLimit } } : {}) } as never);
    const audit: Array<Record<string, any>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, {
        reader: ['secrets:read', 'commands:execute'],
        writer: ['secrets:read', 'secrets:write', 'commands:execute'],
        revealer: ['secrets:read', 'secrets:write', 'secrets:reveal', 'commands:execute'],
        admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
    });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, token: string, body?: unknown) => {
        const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(token));
        return body === undefined ? r : r.send(body as object);
    };
    return { cli, tokens, audit, call, dataDir };
}

const PW = 'zx9-very-secret-password-zx9';

describe('secrets with paths', () => {
    it('PUT creates a typed secret under a path (201), GET answers metadata with its fields and no value, the name is the whole path', async () => {
        const { tokens, call } = await rig();
        const put = await call('put', '/prod/db/password', tokens.writer, { type: 'login', fields: { username: 'ann', password: PW }, description: 'main db' });
        expect(put.status).toBe(201);
        expect(put.body).toMatchObject({ name: 'prod/db/password', type: 'login', fields: ['username', 'password'], version: 1, readable: true, owner: null, managed: false, onExpiry: 'warn', status: 'ok' });
        expect(JSON.stringify(put.body)).not.toContain(PW);
        const one = await call('get', '/prod/db/password', tokens.reader);
        expect(one.body).toMatchObject({ name: 'prod/db/password', type: 'login', usedBy: [] });
        expect(JSON.stringify(one.body)).not.toContain(PW);
        expect((await call('put', '/prod/db/password', tokens.writer, { fields: { password: `${PW}2` } })).status).toBe(200);
        expect((await call('get', '/prod/nothing', tokens.reader)).body).toMatchObject({ code: 'not_found' });
        expect((await call('put', '/bad%20name', tokens.writer, { value: 'x' })).body).toMatchObject({ code: 'invalid_name' });
        // `-` is the marker of an action, never a segment of a name: a PUT behind it is no route
        expect((await call('put', '/a/-/b', tokens.writer, { value: 'x' })).status).toBe(404);
    });

    it('errors: invalid with the fields, type_change, version_conflict, too_large, managed, unreadable', async () => {
        const { cli, tokens, call } = await rig();
        await call('put', '/l', tokens.writer, { type: 'login', fields: { password: PW } }).expect(201);
        const bad = await call('put', '/m', tokens.writer, { type: 'login', fields: { token: 'x', password: 5 } });
        expect(bad.status).toBe(400);
        expect(bad.body).toMatchObject({ code: 'invalid', fields: { token: expect.any(String), password: expect.any(String) } });
        expect((await call('put', '/l', tokens.writer, { type: 'text', value: 'x' })).status).toBe(409);
        expect((await call('put', '/l', tokens.writer, { type: 'text', value: 'x' })).body.code).toBe('type_change');
        const conflict = await call('put', '/l', tokens.writer, { fields: { password: 'abc-abc-abc' }, expectedVersion: 5 });
        expect(conflict.status).toBe(409);
        expect(conflict.body.code).toBe('version_conflict');
        const big = await call('put', '/big', tokens.writer, { value: 'a'.repeat(65537) });
        expect(big.status).toBe(413);
        expect(big.body.code).toBe('too_large');
        await cli.builder.secrets!.set('config:p:s:k', 'managed-value-1', { managed: true });
        expect((await call('put', '/config:p:s:k', tokens.writer, { value: 'x' })).body.code).toBe('managed');
        expect((await call('delete', '/config:p:s:k', tokens.writer)).body.code).toBe('managed');
        expect((await call('put', '/status', tokens.writer, { value: 'x' })).status).toBe(400);
    });

    it('PUT: a body without content changes only the metadata and makes no version; a cleared description is "", fields left out keep their value', async () => {
        const { tokens, call } = await rig();
        await call('put', '/k', tokens.writer, { value: PW, description: 'one' }).expect(201);
        const meta = await call('put', '/k', tokens.writer, { description: '' }).expect(200);
        expect(meta.body).toMatchObject({ version: 1 });
        expect(meta.body.description ?? '').toBe('');
        expect((await call('post', '/k/reveal', tokens.revealer, { reason: 'checking' })).body.value).toBe(PW);
    });
});

describe('the list', () => {
    async function seeded() {
        const r = await rig();
        const put = (n: string, body: object) => r.call('put', `/${n}`, r.tokens.writer, body).expect(201);
        await put('prod/db', { type: 'login', fields: { password: PW } });
        await put('prod/api/key', { value: 'k-1234567890' });
        await put('prod/api/token', { value: 't-1234567890' });
        await put('dev/db', { type: 'keyvalue', fields: { A: '1' } });
        await put('root-one', { value: 'r-1234567890' });
        await put('db:legacy', { value: 'l-1234567890' });
        await r.cli.builder.secrets!.set('config:p:s:k', 'managed-value-1', { managed: true });
        await r.cli.builder.secrets!.set('connection:c:password', 'managed-value-2', { managed: true });
        return r;
    }
    const names = (res: { body: { items: Array<{ name: string }> } }) => res.body.items.map((i) => i.name);

    it('the item has the second-round shape and no value', async () => {
        const { tokens, call } = await seeded();
        const res = await call('get', '?q=prod/db', tokens.reader);
        expect(res.body.items[0]).toMatchObject({
            name: 'prod/db', type: 'login', fields: ['password'], owner: null, managed: false, version: 1, readable: true, onExpiry: 'warn', status: 'ok',
            usedBy: { settings: 0, connections: 0 },
        });
        expect(typeof res.body.items[0].createdAt).toBe('string');
        expect(typeof res.body.items[0].rotatedAt).toBe('string');
        expect(JSON.stringify(res.body)).not.toContain(PW);
        expect('value' in res.body.items[0]).toBe(false);
    });

    it('folder takes the folder and everything below, direct only its own; the root is folder= with direct', async () => {
        const { tokens, call } = await seeded();
        const get = (q: string) => call('get', `?${q}&managed=false`, tokens.reader);
        expect(names(await get('folder=prod'))).toEqual(['prod/api/key', 'prod/api/token', 'prod/db']);
        expect(names(await get('folder=prod&direct=true'))).toEqual(['prod/db']);
        expect(names(await get('folder=prod/api'))).toEqual(['prod/api/key', 'prod/api/token']);
        expect(names(await get('folder=&direct=true'))).toEqual(['db:legacy', 'root-one']);
        expect((await get('folder=')).body.total).toBe(6);
        expect(names(await get('folder=nothing'))).toEqual([]);
        // a name that merely starts with the text is not in the folder
        expect(names(await get('folder=pro'))).toEqual([]);
    });

    it('type, managed, owner, q, sort and dir', async () => {
        const { tokens, call } = await seeded();
        const get = (q: string) => call('get', `?${q}`, tokens.reader);
        expect(names(await get('type=login&managed=false'))).toEqual(['prod/db']);
        expect(names(await get('type=keyvalue'))).toEqual(['dev/db']);
        expect(names(await get('managed=true'))).toEqual(['config:p:s:k', 'connection:c:password']);
        expect((await get('managed=false')).body.total).toBe(6);
        expect(names(await get('folder=%24settings&managed=true'))).toEqual(['config:p:s:k']);
        expect(names(await get('folder=%24connections&managed=true'))).toEqual(['connection:c:password']);
        expect(names(await get('managed=false&sort=name&dir=desc')).slice(0, 2)).toEqual(['root-one', 'prod/db']);
        expect(names(await get('managed=false&sort=updatedAt&dir=asc&size=2'))).toHaveLength(2);
        expect((await get('sort=bogus')).status).toBe(400);
        expect((await get('dir=sideways')).status).toBe(400);
        expect((await get('type=bogus')).status).toBe(400);
    });

    it('readable=false lists only the unreadable ones, neverUsed=true those with no use', async () => {
        const { tokens, call } = await seeded();
        expect((await call('get', '?readable=false', tokens.reader)).body.total).toBe(0);
        expect((await call('get', '?neverUsed=true&managed=false', tokens.reader)).body.total).toBe(6);
    });

    it('folders: the user folders with the count below them, and the two built-in ones', async () => {
        const { tokens, call } = await seeded();
        const res = await call('get', '/folders', tokens.reader);
        expect(res.status).toBe(200);
        expect(res.body).toEqual([
            { path: 'dev', count: 1 },
            { path: 'prod', count: 3 },
            { path: 'prod/api', count: 2 },
            { path: '$settings', count: 1, builtin: 'settings' },
            { path: '$connections', count: 1, builtin: 'connections' },
        ]);
    });
});

describe('versions', () => {
    async function withHistory() {
        const r = await rig();
        await r.call('put', '/prod/db', r.tokens.writer, { type: 'login', fields: { username: 'ann', password: 'old-old-old-1' }, comment: 'created' }).expect(201);
        await r.call('put', '/prod/db', r.tokens.writer, { fields: { password: 'new-new-new-2' }, comment: 'changed the password' }).expect(200);
        return r;
    }

    it('GET /-/versions pages the history newest first, with the fields and what changed, never a value', async () => {
        const { tokens, call } = await withHistory();
        const res = await call('get', '/prod/db/-/versions', tokens.reader);
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(2);
        expect(res.body.items).toMatchObject([
            { version: 2, current: true, comment: 'changed the password', fields: ['username', 'password'], changedFields: ['password'], readable: true },
            { version: 1, current: false, comment: 'created', changedFields: ['username', 'password'] },
        ]);
        expect(res.body.items[0].createdBy).toBeTruthy();
        expect(JSON.stringify(res.body)).not.toMatch(/old-old|new-new/);
        expect((await call('get', '/prod/db/-/versions?page=2&size=1', tokens.reader)).body.items.map((i: { version: number }) => i.version)).toEqual([1]);
        expect((await call('get', '/missing/-/versions', tokens.reader)).status).toBe(404);
    });

    it('reveal of a field and of a version need secrets:reveal, answer no-store and are audited without the value', async () => {
        const { tokens, call, audit } = await withHistory();
        expect((await call('post', '/prod/db/-/reveal', tokens.writer, {})).status).toBe(403);
        const field = await call('post', '/prod/db/-/reveal', tokens.revealer, { field: 'username' });
        expect(field.status).toBe(200);
        expect(field.body).toEqual({ value: 'ann' });
        expect(field.headers['cache-control']).toBe('no-store');
        expect((await call('post', '/prod/db/-/reveal', tokens.revealer, {})).body).toEqual({ value: 'new-new-new-2' });
        expect((await call('post', '/prod/db/-/reveal', tokens.revealer, { field: 'nope' })).status).toBe(404);
        const old = await call('post', '/prod/db/-/versions/1/reveal', tokens.revealer, {});
        expect(old.body).toEqual({ value: 'old-old-old-1' });
        expect((await call('post', '/prod/db/-/versions/1/reveal', tokens.revealer, { field: 'username' })).body).toEqual({ value: 'ann' });
        expect((await call('post', '/prod/db/-/versions/9/reveal', tokens.revealer, {})).status).toBe(404);
        const entries = audit.map((e) => `${e.event} ${e.details}`);
        expect(entries.some((e) => /^secrets\.reveal prod\/db/.test(e))).toBe(true);
        expect(entries.some((e) => /^secrets\.reveal prod\/db.*v1/.test(e))).toBe(true);
        expect(JSON.stringify(audit)).not.toMatch(/old-old|new-new|ann"/);
        // the first-round form still works for a one-segment name and still wants a reason
        await call('put', '/k', tokens.writer, { value: PW });
        expect((await call('post', '/k/reveal', tokens.revealer, {})).status).toBe(400);
        expect((await call('post', '/k/reveal', tokens.revealer, { reason: 'checking' })).body).toEqual({ value: PW });
    });

    it('a reveal is refused, the value withheld, when it cannot be audited', async () => {
        const { cli, tokens, call } = await withHistory();
        cli.builder.setConfigAuditStore({ log: async () => { throw new Error('disk full'); } } as never);
        const res = await call('post', '/prod/db/-/reveal', tokens.revealer, {});
        expect(res.status).toBe(500);
        expect(JSON.stringify(res.body)).not.toContain('new-new');
    });

    it('restore makes a new version with the old value and a comment; it needs secrets:write and is audited', async () => {
        const { tokens, call, audit } = await withHistory();
        expect((await call('post', '/prod/db/-/versions/1/restore', tokens.reader, {})).status).toBe(403);
        const res = await call('post', '/prod/db/-/versions/1/restore', tokens.writer, {});
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ name: 'prod/db', version: 3 });
        expect(JSON.stringify(res.body)).not.toContain('old-old');
        expect((await call('post', '/prod/db/-/reveal', tokens.revealer, { field: 'password' })).body.value).toBe('old-old-old-1');
        expect((await call('get', '/prod/db/-/versions', tokens.reader)).body.items[0]).toMatchObject({ version: 3, comment: 'restored from v1' });
        expect(audit.some((e) => /^secrets\.restore prod\/db/.test(`${e.event} ${e.details}`))).toBe(true);
        expect((await call('post', '/prod/db/-/versions/42/restore', tokens.writer, {})).status).toBe(404);
    });

    it('DELETE /-/versions/{v} needs secrets:admin and refuses the current one', async () => {
        const { tokens, call } = await withHistory();
        expect((await call('delete', '/prod/db/-/versions/1', tokens.revealer)).status).toBe(403);
        expect((await call('delete', '/prod/db/-/versions/2', tokens.admin)).status).toBe(400);
        expect((await call('delete', '/prod/db/-/versions/1', tokens.admin)).body).toEqual({ deleted: true });
        expect((await call('get', '/prod/db/-/versions', tokens.reader)).body.total).toBe(1);
        expect((await call('delete', '/prod/db/-/versions/1', tokens.admin)).status).toBe(404);
    });

    it('reveals are rate limited per person: 429 with retryAfterSeconds, and the limit counts the version reveals too', async () => {
        const { tokens, call } = await rig({ revealLimit: { max: 3, windowMs: 60_000 } });
        await call('put', '/k', tokens.writer, { value: PW }).expect(201);
        await call('put', '/k', tokens.writer, { value: `${PW}2` }).expect(200);
        expect((await call('post', '/k/-/reveal', tokens.revealer, {})).status).toBe(200);
        expect((await call('post', '/k/-/versions/1/reveal', tokens.revealer, {})).status).toBe(200);
        expect((await call('post', '/k/reveal', tokens.revealer, { reason: 'checking' })).status).toBe(200);
        const limited = await call('post', '/k/-/reveal', tokens.revealer, {});
        expect(limited.status).toBe(429);
        expect(limited.body).toMatchObject({ code: 'rate_limited', retryAfterSeconds: expect.any(Number) });
        expect(limited.body.retryAfterSeconds).toBeGreaterThan(0);
        expect(JSON.stringify(limited.body)).not.toContain(PW);
    });
});
