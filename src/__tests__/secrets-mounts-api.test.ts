/** The mount routes and commands (spec 1b.8/1b.9a): permissions, status codes, pages, tests with a rate limit, no value or credential in any answer or audit entry. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliSecretBackendItem, ICliSecretBackend } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { V1, protect, runCommand, subPermissions } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});
const TOKEN = 'tok-api-secret-0001';
const VALUE = 'db-password-in-the-backend-77';

function fakeBackend(items: Map<string, CliSecretBackendItem>, state: { fail?: string; writes: string[] }): ICliSecretBackend {
    return {
        id: 'fake',
        title: 'Fake vault',
        settings: [
            { key: 'address', label: 'Address', type: 'string', default: '', validation: { required: true } },
            { key: 'token', label: 'Token', type: 'secret', default: null, validation: { required: true } },
        ],
        capabilities: { write: true, versions: false, list: true },
        connect: (settings) => ({
            async health() {
                if (state.fail) throw new Error(`${state.fail} with ${settings.token}`);
                return { ok: true, serverVersion: '9.9' };
            },
            async list() {
                if (state.fail) throw new Error(`${state.fail} with ${settings.token}`);
                return [...items.values()].map((i) => structuredClone(i));
            },
            async get(name) {
                return items.get(name) ? structuredClone(items.get(name)!) : undefined;
            },
            async put(name, item) {
                state.writes.push(name);
                items.set(name, { name, type: item.type, ...(item.value !== undefined ? { value: item.value } : {}), ...(item.fields ? { fields: item.fields } : {}), version: 1 });
            },
            async delete(name) {
                return items.delete(name);
            },
        }),
    };
}

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-mounts-api-'));
    const items = new Map<string, CliSecretBackendItem>([
        ['db/password', { name: 'db/password', type: 'text', value: VALUE }],
        ['app/config', { name: 'app/config', type: 'keyvalue', fields: { host: 'db.internal' } }],
    ]);
    const state: { fail?: string; writes: string[] } = { writes: [] };
    const cli = createCliServer({ dataDir, secrets: { mountTestRateLimit: { max: 3, windowMs: 60_000 } } });
    cli.builder.addSecretBackend(fakeBackend(items, state));
    cli.builder.addSecretMount('fromcode', { path: 'codevault', backend: 'fake', settings: { address: 'a', token: TOKEN } });
    const audit: Array<Record<string, any>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, {
        reader: ['secrets:read', 'commands:execute'],
        writer: ['secrets:read', 'secrets:write', 'commands:execute'],
        admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
    });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    closers.push(() => cli.builder.secretMounts?.stop());
    return { cli, tokens, audit, dataDir, items, state };
}
const body = { id: 'prod', path: 'vault/prod', backend: 'fake', settings: { address: 'https://v.example', token: TOKEN }, description: 'Production vault' };

describe('the mount routes', () => {
    it('lists the backends with their fields and what they can do; a code mount is listed read-only', async () => {
        const { cli, tokens } = await rig();
        const backends = (await request(cli.app).get(`${V1}/secrets/-/backends`).set(bearer(tokens.reader)).expect(200)).body;
        expect(backends).toMatchObject([{ id: 'fake', title: 'Fake vault', capabilities: { write: true, versions: false, list: true } }]);
        expect(backends[0].fields.map((f: { key: string; type: string }) => [f.key, f.type])).toEqual([['address', 'string'], ['token', 'secret']]);
        const list = (await request(cli.app).get(`${V1}/secrets/-/mounts`).set(bearer(tokens.reader)).expect(200)).body;
        expect(list).toMatchObject({ total: 1, items: [{ id: 'fromcode', origin: 'code', state: 'ok', count: 2, path: 'codevault' }] });
        expect(JSON.stringify(list)).not.toContain(TOKEN);
    });

    it('creates (201), shows, lists a page, updates, refreshes and removes a mount; its secrets appear in the vault and leave with it', async () => {
        const { cli, tokens, audit } = await rig();
        const created = await request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.admin)).send(body);
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ id: 'prod', path: 'vault/prod', backend: 'fake', origin: 'stored', state: 'ok', count: 2, writable: true, refreshSeconds: 300, version: 1, secrets: { token: { isSet: true } }, settings: { address: 'https://v.example' } });
        expect(JSON.stringify(created.body)).not.toContain(TOKEN);
        expect((await request(cli.app).get(`${V1}/secrets/-/mounts/prod`).set(bearer(tokens.reader)).expect(200)).body.id).toBe('prod');
        const page = (await request(cli.app).get(`${V1}/secrets/-/mounts?page=1&size=1`).set(bearer(tokens.reader)).expect(200)).body;
        expect(page.total).toBe(2);
        expect(page.items).toHaveLength(1);
        const list = (await request(cli.app).get(`${V1}/secrets?folder=vault/prod`).set(bearer(tokens.reader)).expect(200)).body;
        expect(list.items.map((i: { name: string }) => i.name)).toEqual(['vault/prod/app/config', 'vault/prod/db/password']);
        expect(JSON.stringify(list)).not.toContain(VALUE);
        const overview = (await request(cli.app).get(`${V1}/secrets/overview`).set(bearer(tokens.reader)).expect(200)).body;
        expect(overview.mounts).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'prod', path: 'vault/prod', backend: 'fake', state: 'ok', count: 2 })]));
        const folders = (await request(cli.app).get(`${V1}/secrets/folders`).set(bearer(tokens.reader)).expect(200)).body;
        expect(folders.find((f: { path: string }) => f.path === 'vault/prod')).toMatchObject({ count: 2, mount: 'prod' });
        const upd = await request(cli.app).put(`${V1}/secrets/-/mounts/prod`).set(bearer(tokens.admin)).send({ description: 'Prod', refreshSeconds: 60, expectedVersion: 1 }).expect(200);
        expect(upd.body).toMatchObject({ description: 'Prod', refreshSeconds: 60, version: 2 });
        expect((await request(cli.app).put(`${V1}/secrets/-/mounts/prod`).set(bearer(tokens.admin)).send({ description: 'x', expectedVersion: 1 })).status).toBe(409);
        expect((await request(cli.app).post(`${V1}/secrets/-/mounts/prod/refresh`).set(bearer(tokens.admin)).expect(200)).body).toMatchObject({ id: 'prod', state: 'ok' });
        expect((await request(cli.app).delete(`${V1}/secrets/-/mounts/prod`).set(bearer(tokens.admin)).expect(200)).body).toEqual({ deleted: true });
        expect((await request(cli.app).get(`${V1}/secrets/-/mounts/prod`).set(bearer(tokens.reader))).status).toBe(404);
        expect((await request(cli.app).get(`${V1}/secrets/vault/prod/db/password`).set(bearer(tokens.reader))).status).toBe(404);
        const text = JSON.stringify(audit);
        expect(text).toContain('secrets.mount.create');
        for (const secret of [TOKEN, VALUE]) expect(text).not.toContain(secret);
    });

    it('needs secrets:read to look and secrets:admin to change', async () => {
        const { cli, tokens } = await rig();
        expect((await request(cli.app).get(`${V1}/secrets/-/mounts`)).status).toBe(401);
        for (const call of [
            () => request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.writer)).send(body),
            () => request(cli.app).post(`${V1}/secrets/-/mounts/test`).set(bearer(tokens.writer)).send({ backend: 'fake', settings: {} }),
            () => request(cli.app).post(`${V1}/secrets/-/mounts/fromcode/refresh`).set(bearer(tokens.writer)),
            () => request(cli.app).post(`${V1}/secrets/-/mounts/fromcode/test`).set(bearer(tokens.writer)),
            () => request(cli.app).delete(`${V1}/secrets/-/mounts/fromcode`).set(bearer(tokens.writer)),
        ]) expect((await call()).status).toBe(403);
        // a mount declared in code cannot be changed or removed by anyone
        expect((await request(cli.app).delete(`${V1}/secrets/-/mounts/fromcode`).set(bearer(tokens.admin))).body).toMatchObject({ code: 'read_only_origin' });
    });

    it('an anonymous caller of a server without sign-in is refused the mount routes that change anything', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-mounts-anon-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir });
        cli.builder.addSecretBackend(fakeBackend(new Map(), { writes: [] }));
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        closers.push(() => cli.builder.secretMounts?.stop());
        expect((await request(cli.app).post(`${V1}/secrets/-/mounts`).send(body)).status).toBe(403);
        expect((await request(cli.app).post(`${V1}/secrets/-/mounts/test`).send({ backend: 'fake', settings: { address: 'a', token: TOKEN } })).status).toBe(403);
        expect((await request(cli.app).get(`${V1}/secrets/-/mounts`)).status).toBe(200);
    });

    it('validates: a field problem is 400 with fields, a path over another mount or over built-in secrets is 409, a bad id is 400', async () => {
        const { cli, tokens } = await rig();
        const missing = await request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.admin)).send({ ...body, settings: { address: 'x' } });
        expect(missing.status).toBe(400);
        expect(missing.body).toMatchObject({ code: 'invalid', fields: { token: 'is required' } });
        expect((await request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.admin)).send({ ...body, backend: 'nope' })).body.fields).toMatchObject({ backend: expect.stringContaining('unknown') });
        expect((await request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.admin)).send({ ...body, path: 'codevault/inner' })).body).toMatchObject({ code: 'overlaps' });
        await request(cli.app).put(`${V1}/secrets/team/db`).set(bearer(tokens.writer)).send({ value: 'abc12345' }).expect(201);
        expect((await request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.admin)).send({ ...body, path: 'team' })).body).toMatchObject({ code: 'not_empty' });
        expect((await request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.admin)).send({ ...body, id: 'bad id' })).status).toBe(400);
        expect((await request(cli.app).get(`${V1}/secrets/-/mounts/bad%20id`).set(bearer(tokens.reader))).status).toBe(400);
        expect((await request(cli.app).get(`${V1}/secrets/-/mounts?page=0`).set(bearer(tokens.reader))).status).toBe(400);
    });

    it('tests before saving and after; the message holds no credential; the tests are rate limited (429 with retryAfterSeconds); a field problem gives the slot back', async () => {
        const { cli, tokens, state } = await rig();
        const post = (b: object) => request(cli.app).post(`${V1}/secrets/-/mounts/test`).set(bearer(tokens.admin)).send(b);
        // a body that fails validation ran nothing: its slot is given back (three tests are allowed in this rig)
        for (let i = 0; i < 4; i++) expect((await post({ backend: 'fake', settings: {} })).status).toBe(400);
        const ok = await post({ backend: 'fake', settings: { address: 'a', token: TOKEN } }).expect(200);
        expect(ok.body).toMatchObject({ ok: true, serverVersion: '9.9', secrets: 2 });
        state.fail = 'permission denied';
        const bad = (await post({ backend: 'fake', settings: { address: 'a', token: TOKEN } }).expect(200)).body;
        expect(bad.ok).toBe(false);
        expect(bad.message).toContain('permission denied');
        expect(bad.message).not.toContain(TOKEN);
        const saved = await request(cli.app).post(`${V1}/secrets/-/mounts/fromcode/test`).set(bearer(tokens.admin)).expect(200);
        expect(saved.body.ok).toBe(false);
        expect(saved.body.message).not.toContain(TOKEN);
        const limited = await post({ backend: 'fake', settings: { address: 'a', token: TOKEN } });
        expect(limited.status).toBe(429);
        expect(limited.body).toMatchObject({ code: 'rate_limited', retryAfterSeconds: expect.any(Number) });
    });

    it('a mounted secret can be revealed (audited), written through when the backend writes, and refuses what the backend cannot do with 409', async () => {
        const { cli, tokens, items, state, audit } = await rig();
        await request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.admin)).send(body).expect(201);
        const reveal = await request(cli.app).post(`${V1}/secrets/vault/prod/db/password/-/reveal`).set(bearer(tokens.admin)).send({ reason: 'checking it' }).expect(200);
        expect(reveal.body).toEqual({ value: VALUE });
        expect(JSON.stringify(audit)).not.toContain(VALUE);
        const put = await request(cli.app).put(`${V1}/secrets/vault/prod/new/one`).set(bearer(tokens.writer)).send({ value: 'brand-new-value-1' });
        expect(put.status).toBe(201);
        expect(put.body).toMatchObject({ name: 'vault/prod/new/one', mount: 'prod', readable: true });
        expect(items.get('new/one')).toMatchObject({ value: 'brand-new-value-1' });
        expect(state.writes).toEqual(['new/one']);
        for (const call of [
            () => request(cli.app).get(`${V1}/secrets/vault/prod/db/password/-/versions`).set(bearer(tokens.reader)),
            () => request(cli.app).post(`${V1}/secrets/vault/prod/db/password/-/versions/1/restore`).set(bearer(tokens.writer)),
            () => request(cli.app).put(`${V1}/secrets/vault/prod/db/password/-/rules`).set(bearer(tokens.admin)).send({ rules: [] }),
            () => request(cli.app).post(`${V1}/secrets/folders/vault/prod/db/-/rename`).set(bearer(tokens.admin)).send({ to: 'vault/prod/data' }),
        ]) {
            const r = await call();
            expect(r.status).toBe(409);
            expect(r.body.code).toBe('mounted');
        }
        expect((await request(cli.app).delete(`${V1}/secrets/vault/prod/new/one`).set(bearer(tokens.writer)).expect(200)).body).toEqual({ deleted: true });
        expect(items.has('new/one')).toBe(false);
        // a read-only mount answers 409 to a write
        await request(cli.app).put(`${V1}/secrets/-/mounts/prod`).set(bearer(tokens.admin)).send({ readOnly: true, expectedVersion: 1 }).expect(200);
        expect((await request(cli.app).put(`${V1}/secrets/vault/prod/db/password`).set(bearer(tokens.writer)).send({ value: 'changed-12345' })).body).toMatchObject({ code: 'mounted' });
    });
});

describe('the mount commands', () => {
    it('declare the permission of their routes', async () => {
        const { cli } = await rig();
        expect(subPermissions(cli, 'secrets')).toMatchObject({ mounts: ['secrets:read'], 'mount-backends': ['secrets:read'], 'mount-add': ['secrets:admin'], 'mount-test': ['secrets:admin'], 'mount-refresh': ['secrets:admin'], 'mount-rm': ['secrets:admin'] });
    });

    it('add (a credential from a file of secrets-input, never an argument), list, test, refresh and remove; --json answers what the API answers', async () => {
        const { cli, tokens, dataDir, audit } = await rig();
        fs.mkdirSync(path.join(dataDir, 'secrets-input'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'secrets-input', 'vault-token'), `${TOKEN}\n`);
        expect((await runCommand(cli, 'secrets mount-add vault/prod --backend fake --setting address=https://v.example --secret token=@vault-token', tokens.writer)).status).toBe(403);
        const added = await runCommand(cli, 'secrets mount-add vault/prod --backend fake --id prod --setting address=https://v.example --secret token=@vault-token --json', tokens.admin);
        expect(JSON.parse(added.text)).toMatchObject({ id: 'prod', state: 'ok', count: 2 });
        expect(added.text).not.toContain(TOKEN);
        expect((await runCommand(cli, 'secrets mount-add vault/x --backend fake --secret token=plain-on-the-line --setting address=a', tokens.admin)).plain).toMatch(/never taken from an argument/);
        const listed = JSON.parse((await runCommand(cli, 'secrets mounts --json', tokens.reader)).text);
        expect(listed.items.map((m: { id: string }) => m.id).sort()).toEqual(['fromcode', 'prod']);
        expect(listed.total).toBe(2);
        expect((await runCommand(cli, 'secrets mount-backends --json', tokens.reader)).text).toContain('"fake"');
        expect(JSON.parse((await runCommand(cli, 'secrets mount-test prod --json', tokens.admin)).text)).toMatchObject({ ok: true });
        expect(JSON.parse((await runCommand(cli, 'secrets mount-refresh prod --json', tokens.admin)).text)).toMatchObject({ state: 'ok' });
        expect((await runCommand(cli, 'secrets mount-rm prod', tokens.admin)).plain).toMatch(/Removed/);
        expect((await runCommand(cli, 'secrets mount-rm prod', tokens.admin)).plain).toMatch(/no mount/);
        const text = JSON.stringify(audit);
        expect(text).toContain('secrets.mount.create');
        expect(text).not.toContain(TOKEN);
    });
});
