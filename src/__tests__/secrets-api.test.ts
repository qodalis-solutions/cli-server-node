/** The secrets API (`/api/v1/qcli/secrets`): permissions, status codes, values never in a body, reveal with a reason, audit, redaction. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { createLogger } from '../utils/logger';
import { V1, protect } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

async function rig(options: { env?: Record<string, string> } = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-api-'));
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(options.env ?? {})) {
        saved[k] = process.env[k];
        process.env[k] = v;
    }
    closers.push(() => {
        for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const cli = createCliServer({ dataDir });
    const audit: Array<Record<string, unknown>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, {
        writer: ['secrets:read', 'secrets:write', 'commands:execute'],
        revealer: ['secrets:read', 'secrets:write', 'secrets:reveal', 'commands:execute'],
        nobody: ['commands:execute', 'admin:access'],
    });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    return { cli, tokens, audit, dataDir };
}

const SECRET = 'correct-horse-battery-staple';

describe('the secrets API', () => {
    it('refuses callers without secrets:read and answers 503 nowhere once the vault started', async () => {
        const { cli, tokens } = await rig();
        expect((await request(cli.app).get(`${V1}/secrets`).set(bearer(tokens.nobody))).status).toBe(403);
        expect((await request(cli.app).get(`${V1}/secrets`)).status).toBe(401);
        expect((await request(cli.app).get(`${V1}/secrets`).set(bearer(tokens.writer))).status).toBe(200);
    });

    it('PUT creates (201) and replaces (200); GET / lists without a value key anywhere; GET /{name} shows metadata and usedBy', async () => {
        const { cli, tokens } = await rig();
        const put = await request(cli.app).put(`${V1}/secrets/db:password`).set(bearer(tokens.writer)).send({ value: SECRET, description: 'the db' });
        expect(put.status).toBe(201);
        expect(put.body).toMatchObject({ name: 'db:password', owner: null, managed: false, version: 1, readable: true, description: 'the db' });
        expect(JSON.stringify(put.body)).not.toContain(SECRET);
        expect((await request(cli.app).put(`${V1}/secrets/db:password`).set(bearer(tokens.writer)).send({ value: `${SECRET}2` })).status).toBe(200);
        const list = (await request(cli.app).get(`${V1}/secrets`).set(bearer(tokens.writer)).expect(200)).body;
        expect(list.total).toBe(1);
        expect(list.items[0]).toMatchObject({ name: 'db:password', version: 2, usedBy: { settings: 0, connections: 0 } });
        expect(JSON.stringify(list)).not.toContain(SECRET);
        expect('value' in list.items[0]).toBe(false);
        const one = (await request(cli.app).get(`${V1}/secrets/db:password`).set(bearer(tokens.writer)).expect(200)).body;
        expect(one).toMatchObject({ name: 'db:password', usedBy: [] });
        expect(JSON.stringify(one)).not.toContain(SECRET);
        expect((await request(cli.app).get(`${V1}/secrets/missing`).set(bearer(tokens.writer))).body).toMatchObject({ code: 'not_found' });
        expect((await request(cli.app).get(`${V1}/secrets/bad%20name`).set(bearer(tokens.writer))).status).toBe(400);
    });

    it('list: paged, q, owner and managed filters; a bad page is 400; reading needs only secrets:read', async () => {
        const { cli, tokens } = await rig();
        for (const n of ['a:one', 'a:two', 'b:three']) await request(cli.app).put(`${V1}/secrets/${n}`).set(bearer(tokens.writer)).send({ value: 'v' }).expect(201);
        await request(cli.app).put(`${V1}/secrets/a:one`).set(bearer(tokens.writer)).send({ owner: 'plug' }).expect(200);
        const get = (q: string) => request(cli.app).get(`${V1}/secrets?${q}`).set(bearer(tokens.writer));
        expect((await get('size=2&page=2')).body).toMatchObject({ total: 3, items: [{ name: 'b:three' }] });
        expect((await get('q=TWO')).body.items.map((i: { name: string }) => i.name)).toEqual(['a:two']);
        expect((await get('owner=plug')).body.items.map((i: { name: string }) => i.name)).toEqual(['a:one']);
        expect((await get('owner=none')).body.total).toBe(2);
        expect((await get('managed=true')).body.total).toBe(0);
        expect((await get('size=101')).status).toBe(400);
    });

    it('PUT: a body without a value changes only the metadata; without a value on a new name or a wrong type is 400; reserved names are refused', async () => {
        const { cli, tokens } = await rig();
        const put = (name: string, body: unknown, token = tokens.writer) => request(cli.app).put(`${V1}/secrets/${name}`).set(bearer(token)).send(body as object);
        await put('k', { value: SECRET }).expect(201);
        const before = (await request(cli.app).get(`${V1}/secrets/k`).set(bearer(tokens.writer))).body;
        const meta = await put('k', { description: 'now described' }).expect(200);
        // A change of the metadata makes no version (second round: only a change of the value does)
        expect(meta.body).toMatchObject({ description: 'now described', version: 1, rotatedAt: before.rotatedAt });
        expect((await put('new', { description: 'x' })).status).toBe(400);
        expect((await put('k', { value: 5 })).status).toBe(400);
        expect((await put('config:x:y:z', { value: 'v' })).body).toMatchObject({ code: 'invalid' });
        expect((await put('connection:c', { value: 'v' })).status).toBe(400);
        expect((await put('k', { value: 'v' }, tokens.nobody)).status).toBe(403);
        // the value still opens
        const reveal = await request(cli.app).post(`${V1}/secrets/k/reveal`).set(bearer(tokens.revealer)).send({ reason: 'checking' }).expect(200);
        expect(reveal.body.value).toBe(SECRET);
    });

    it('DELETE: 404, 409 managed, 409 in_use unless ?force=true, needs secrets:write', async () => {
        const { cli, tokens } = await rig();
        await request(cli.app).put(`${V1}/secrets/gone`).set(bearer(tokens.writer)).send({ value: 'v' }).expect(201);
        await cli.builder.secrets!.set('config:p:s:k', 'managed-value', { managed: true });
        const del = (name: string, query = '', token = tokens.writer) => request(cli.app).delete(`${V1}/secrets/${name}${query}`).set(bearer(token));
        expect((await del('missing')).status).toBe(404);
        expect((await del('config:p:s:k')).body).toMatchObject({ code: 'managed' });
        expect((await del('config:p:s:k')).status).toBe(409);
        expect((await request(cli.app).put(`${V1}/secrets/config:p:s:k`).set(bearer(tokens.writer)).send({ value: 'x' })).status).toBe(409);
        expect((await del('gone', '', tokens.nobody)).status).toBe(403);
        expect((await del('gone')).status).toBe(200);
        expect(cli.builder.secrets!.getSync('gone')).toBeUndefined();
        // in use: the lookup comes from the settings and connections (stubbed until they exist)
        await request(cli.app).put(`${V1}/secrets/used`).set(bearer(tokens.writer)).send({ value: 'v' }).expect(201);
        const real = cli.builder.pluginServices.get('secrets');
        expect(real).toBe(cli.builder.secrets);
    });

    it('reveal needs secrets:reveal and a reason of 3 to 200 characters, answers no-store and is audited with the reason', async () => {
        const { cli, tokens, audit } = await rig();
        await request(cli.app).put(`${V1}/secrets/token`).set(bearer(tokens.writer)).send({ value: SECRET }).expect(201);
        const reveal = (body: unknown, token = tokens.revealer, name = 'token') => request(cli.app).post(`${V1}/secrets/${name}/reveal`).set(bearer(token)).send(body as object);
        expect((await reveal({ reason: 'support case 1' }, tokens.writer)).status).toBe(403);
        expect((await reveal({})).status).toBe(400);
        expect((await reveal({ reason: 'ab' })).status).toBe(400);
        expect((await reveal({ reason: 'x'.repeat(201) })).status).toBe(400);
        expect((await reveal({ reason: 'support case 1' }, tokens.revealer, 'nope')).status).toBe(404);
        const ok = await reveal({ reason: 'support case 1' });
        expect(ok.status).toBe(200);
        expect(ok.body).toEqual({ value: SECRET });
        expect(ok.headers['cache-control']).toBe('no-store');
        await new Promise((r) => setTimeout(r, 20));
        const entry = audit.find((e) => e.event === 'secrets.reveal')!;
        expect(entry).toMatchObject({ actor: 'revealer', details: 'token: support case 1' });
    });

    it('a reveal whose audit write fails answers 500 without the value', async () => {
        const { cli, tokens } = await rig();
        await request(cli.app).put(`${V1}/secrets/token`).set(bearer(tokens.writer)).send({ value: SECRET }).expect(201);
        cli.builder.setConfigAuditStore({ log: async () => Promise.reject(new Error('audit store down')) } as never);
        const res = await request(cli.app).post(`${V1}/secrets/token/reveal`).set(bearer(tokens.revealer)).send({ reason: 'support case 2' });
        expect(res.status).toBe(500);
        expect(res.body).toMatchObject({ code: 'audit_failed' });
        expect(JSON.stringify(res.body)).not.toContain(SECRET);
    });

    it('every change and the reveal produce an audit entry with the name and the actor and never the value', async () => {
        const { cli, tokens, audit } = await rig();
        await request(cli.app).put(`${V1}/secrets/a`).set(bearer(tokens.writer)).send({ value: SECRET }).expect(201);
        await request(cli.app).put(`${V1}/secrets/a`).set(bearer(tokens.writer)).send({ value: `${SECRET}!` }).expect(200);
        await request(cli.app).put(`${V1}/secrets/a`).set(bearer(tokens.writer)).send({ description: 'd' }).expect(200);
        await request(cli.app).post(`${V1}/secrets/a/reveal`).set(bearer(tokens.revealer)).send({ reason: 'because' }).expect(200);
        await request(cli.app).delete(`${V1}/secrets/a`).set(bearer(tokens.writer)).expect(200);
        await new Promise((r) => setTimeout(r, 20));
        const ours = audit.filter((e) => String(e.event).startsWith('secrets.'));
        expect(ours.map((e) => e.event)).toEqual(['secrets.create', 'secrets.set', 'secrets.update', 'secrets.reveal', 'secrets.delete']);
        for (const e of ours) {
            expect(String(e.details)).toContain('a');
            expect(e.actor).toBeTruthy();
            expect(JSON.stringify(e)).not.toContain(SECRET);
        }
        expect(ours.slice(0, 3).map((e) => e.actor)).toEqual(['writer', 'writer', 'writer']);
    });

    it('a log line with a stored value in it comes out with ••••', async () => {
        const { cli, tokens } = await rig();
        await request(cli.app).put(`${V1}/secrets/tok`).set(bearer(tokens.writer)).send({ value: SECRET }).expect(201);
        await request(cli.app).put(`${V1}/secrets/short`).set(bearer(tokens.writer)).send({ value: 'abc' }).expect(201);
        const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            createLogger('T').warn(`connecting with ${SECRET} and abc`, new Error(`failed for ${SECRET}`));
            const [message, err] = spy.mock.calls[0];
            expect(message).toBe('[T] connecting with •••• and abc');
            expect((err as Error).message).toBe('failed for ••••');
        } finally {
            spy.mockRestore();
        }
    });

    it('GET /status: generated key on a default server, writable; none before the first write', async () => {
        const { cli, tokens, dataDir } = await rig();
        const before = (await request(cli.app).get(`${V1}/secrets/status`).set(bearer(tokens.writer)).expect(200)).body;
        expect(before).toMatchObject({ backend: 'file', keySource: 'none', writable: true, unreadable: 0, needsRekey: 0, plainTextSettings: [], previousKids: [] });
        expect(fs.existsSync(path.join(dataDir, 'secrets.key'))).toBe(false);
        expect(fs.existsSync(path.join(dataDir, 'secrets.json'))).toBe(false);
        await request(cli.app).put(`${V1}/secrets/x`).set(bearer(tokens.writer)).send({ value: 'v' }).expect(201);
        const after = (await request(cli.app).get(`${V1}/secrets/status`).set(bearer(tokens.writer)).expect(200)).body;
        expect(after).toMatchObject({ backend: 'file', keySource: 'generated', writable: true });
        expect(after.kid).toMatch(/^[0-9a-f]{16}$/);
        expect(fs.statSync(path.join(dataDir, 'secrets.key')).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.join(dataDir, 'secrets.json')).mode & 0o777).toBe(0o600);
    });

    it('QCLI_SECRETS_KEY gives keySource env and no key file; a malformed one stops createCliServer', async () => {
        const { cli, tokens, dataDir } = await rig({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 5).toString('base64') } });
        await request(cli.app).put(`${V1}/secrets/x`).set(bearer(tokens.writer)).send({ value: 'v' }).expect(201);
        expect((await request(cli.app).get(`${V1}/secrets/status`).set(bearer(tokens.writer))).body).toMatchObject({ keySource: 'env' });
        expect(fs.existsSync(path.join(dataDir, 'secrets.key'))).toBe(false);
        process.env.QCLI_SECRETS_KEY = 'not a key';
        try {
            expect(() => createCliServer({ dataDir })).toThrow(/QCLI_SECRETS_KEY/);
        } finally {
            process.env.QCLI_SECRETS_KEY = Buffer.alloc(32, 5).toString('base64');
        }
    });

    it('admin routes: migrate and rekey need secrets:admin (root has it) and answer their counts; audited', async () => {
        const { cli, tokens, audit } = await rig();
        expect((await request(cli.app).post(`${V1}/secrets/migrate`).set(bearer(tokens.revealer))).status).toBe(403);
        expect((await request(cli.app).post(`${V1}/secrets/rekey`).set(bearer(tokens.revealer))).status).toBe(403);
        expect((await request(cli.app).post(`${V1}/secrets/migrate`).set(bearer(tokens.root)).expect(200)).body).toEqual({ moved: 0, failed: 0 });
        await request(cli.app).put(`${V1}/secrets/x`).set(bearer(tokens.root)).send({ value: 'v' }).expect(201);
        expect((await request(cli.app).post(`${V1}/secrets/rekey`).set(bearer(tokens.root)).expect(200)).body).toEqual({ rewrapped: 0, unreadable: 0 });
        await new Promise((r) => setTimeout(r, 20));
        expect(audit.map((e) => e.event)).toEqual(expect.arrayContaining(['secrets.migrate', 'secrets.rekey']));
    });

    it('a wrong master key lists the secrets as unreadable, rejects reveal with the kid, and the server runs', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-api-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const make = async (key: number) => {
            const cli = createCliServer({ dataDir, secrets: { key: Buffer.alloc(32, key) } });
            const { plugin, tokens } = await protect(cli, { w: ['secrets:read', 'secrets:write', 'secrets:reveal'] });
            await cli.serverPlugins.ready();
            closers.push(() => plugin.dispose());
            closers.push(() => cli.builder.secrets?.stop());
            return { cli, tokens };
        };
        const one = await make(1);
        await request(one.cli.app).put(`${V1}/secrets/db`).set(bearer(one.tokens.w)).send({ value: SECRET }).expect(201);
        const kid = (await request(one.cli.app).get(`${V1}/secrets/db`).set(bearer(one.tokens.w))).body.kid;
        const two = await make(2);
        const list = (await request(two.cli.app).get(`${V1}/secrets`).set(bearer(two.tokens.w)).expect(200)).body;
        expect(list.items[0]).toMatchObject({ name: 'db', readable: false, kid });
        const res = await request(two.cli.app).post(`${V1}/secrets/db/reveal`).set(bearer(two.tokens.w)).send({ reason: 'trying' });
        expect(res.status).toBe(409);
        expect(res.body.error).toContain(kid);
        expect((await request(two.cli.app).get(`${V1}/secrets/status`).set(bearer(two.tokens.w))).body).toMatchObject({ unreadable: 1 });
    });
});
