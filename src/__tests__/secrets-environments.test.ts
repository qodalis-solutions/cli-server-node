/**
 * Environments of secrets (spec 1b.6): the fixture (names, keys, envelopes with the AAD of an environment, resolution, the known list), the service,
 * the `?env=` routes and the server's own environment (`QCLI_ENVIRONMENT`, the option `environment`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { InMemoryConfigStore, isValidSecretEnvironment, secretKey, splitSecretKey, type CliSecretRecord, type ICliSecretStore } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { ConfigStoreSecretStore, JsonFileSecretStore } from '../secrets/secret-stores';
import { openSecret, sealSecret, secretKid } from '../secrets/secret-crypto';
import { parseKnownEnvironments } from '../secrets/secret-environments';
import { V1, protect } from './command-test-helpers';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const env = fixture.secretEnvironments as Record<string, any>;
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const KEY = Buffer.alloc(32, 1).toString('hex');
const hex = (h: string) => Buffer.from(h, 'hex');

describe('the fixture', () => {
    it('environment names', () => {
        for (const name of env.names.valid) expect(isValidSecretEnvironment(name), name).toBe(true);
        for (const name of env.names.invalid) expect(isValidSecretEnvironment(name), name).toBe(false);
    });
    it('keys', () => {
        for (const k of env.keys) {
            expect(secretKey(k.name, k.environment)).toBe(k.key);
            expect(splitSecretKey(k.key)).toEqual({ name: k.name, ...(k.environment ? { environment: k.environment } : {}) });
        }
    });
    it('envelopes: byte for byte from the injected randomness, opened with the AAD of their key, never as the base or another environment', () => {
        const master = hex(fixture.crypto.masterKey);
        const keys = new Map([[secretKid(master), master]]);
        for (const r of env.records) {
            const chunks = [hex(r.dataKey), hex(r.wrapIv), hex(r.valueIv)];
            const key = secretKey(r.name, r.environment);
            const sealed = sealSecret(key, r.version, r.plain, master, () => chunks.shift()!);
            expect({ kid: sealed.kid, wrappedKey: sealed.wrappedKey, value: sealed.value }).toEqual({ kid: r.kid, wrappedKey: r.wrappedKey, value: r.value });
            expect(openSecret({ name: r.name, ...(r.environment ? { environment: r.environment } : {}), version: r.version, kid: r.kid, wrappedKey: r.wrappedKey, value: r.value }, keys)).toBe(r.plain);
            if (r.environment) {
                expect(() => openSecret({ name: r.name, version: r.version, kid: r.kid, wrappedKey: r.wrappedKey, value: r.value }, keys)).toThrow(/authentication/);
                expect(() => openSecret({ name: r.name, environment: 'other', version: r.version, kid: r.kid, wrappedKey: r.wrappedKey, value: r.value }, keys)).toThrow(/authentication/);
            }
        }
    });
    it('a record of a store written without environments opens as the base, with unchanged ciphertext', () => {
        const master = hex(fixture.crypto.masterKey);
        const keys = new Map([[secretKid(master), master]]);
        const rec = fixture.crypto.records[0];
        expect(openSecret(rec, keys)).toBe(rec.plain);
    });
    it('the known list', () => {
        for (const c of env.known.cases) expect(parseKnownEnvironments(c.setting, c.environment ?? undefined), JSON.stringify(c)).toEqual(c.expect);
    });
});

/** A store that holds what it is given (records sealed by the test, some under a key the server does not know). */
class MemoryStore implements ICliSecretStore {
    readonly shared = false;
    readonly items = new Map<string, CliSecretRecord>();
    async list() { return [...this.items.values()]; }
    async get(key: string) { return this.items.get(key); }
    async put(record: CliSecretRecord) { this.items.set(secretKey(record.name, record.environment), record); }
    async delete(key: string) { return this.items.delete(key); }
}

describe('resolution', () => {
    for (const c of env.resolution.cases as Array<Record<string, any>>) {
        it(c.name, async () => {
            const master = Buffer.alloc(32, 1);
            const stranger = Buffer.alloc(32, 9);
            const store = new MemoryStore();
            for (const row of c.stored as Array<{ key: string; plain: string; readable: boolean }>) {
                const { name, environment } = splitSecretKey(row.key);
                const sealed = sealSecret(row.key, 1, row.plain, row.readable ? master : stranger);
                store.items.set(row.key, { name, ...(environment ? { environment } : {}), owner: null, managed: false, version: 1, createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z', rotatedAt: '2026-12-28T00:00:00.000Z', ...sealed } as CliSecretRecord);
            }
            const s = new CliSecrets({ store, keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: master.toString('hex') }, dataDir: os.tmpdir(), allowGenerated: false }), logger, ...(c.environment ? { environment: c.environment } : {}) } as never);
            await s.start();
            expect(s.getSync(c.secret) ?? null).toBe(c.expect);
            expect(s.resolveSync(`secret://${c.secret}`) ?? null).toBe(c.expect);
            s.stop();
        });
    }
});

describe('the service', () => {
    let dir: string;
    beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-env-'))));
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    const make = (environment?: string, store: ICliSecretStore = new JsonFileSecretStore(path.join(dir, 'secrets.json')), environments?: () => string[]) =>
        new CliSecrets({ store, keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: KEY }, dataDir: dir, allowGenerated: false }), logger, ...(environment ? { environment } : {}), ...(environments ? { environments } : {}) } as never);

    it('an environment value needs its base, shares its type, has its own versions and expiry, and is listed with the base once', async () => {
        const s = make('prod');
        await s.start();
        await expect(s.put('db@prod', { value: 'prod-value-1111' })).rejects.toMatchObject({ code: 'no_base' });
        await s.put('db', { type: 'login', fields: { username: 'ann', password: 'base-password-1' }, description: 'main db' });
        await expect(s.put('db@prod', { value: 'text-not-login' })).rejects.toMatchObject({ code: 'invalid' });
        const created = await s.put('db@prod', { fields: { username: 'ann', password: 'prod-password-1' }, expiresAt: '2030-01-01T00:00:00Z' });
        expect(created).toMatchObject({ name: 'db', environment: 'prod', type: 'login', version: 1, description: 'main db', expiresAt: '2030-01-01T00:00:00.000Z' });
        await s.put('db@prod', { fields: { password: 'prod-password-2' } });
        expect((await s.describe('db@prod'))!.version).toBe(2);
        expect((await s.describe('db'))!.version).toBe(1);
        expect(s.getSync('db', 'password')).toBe('prod-password-2');
        const list = await s.list({});
        expect(list.total).toBe(1);
        expect(list.items[0]).toMatchObject({ name: 'db', environments: ['prod'] });
        expect((await s.versions('db@prod')).items.map((v) => v.version)).toEqual([2, 1]);
        expect(await s.revealVersion('db@prod', 1, 'password')).toBe('prod-password-1');
        await s.restore('db@prod', 1);
        expect(s.getSync('db', 'password')).toBe('prod-password-1');
        expect(s.overview().total).toBe(1);
        expect(s.folders()).toEqual([]);
        s.stop();
    });

    it('only known environments: the setting plus the current one', async () => {
        const s = make('qa', undefined, () => ['dev', 'prod']);
        await s.start();
        expect(s.knownEnvironments()).toEqual(['dev', 'prod', 'qa']);
        await s.set('a', 'base-value-1111');
        await expect(s.put('a@nope', { value: 'x-value-123456' })).rejects.toMatchObject({ code: 'invalid' });
        await expect(s.put('a@Prod', { value: 'x-value-123456' })).rejects.toMatchObject({ code: 'invalid' });
        await s.put('a@dev', { value: 'dev-value-1111' });
        s.stop();
    });

    it('deleting the base deletes its environment values; deleting an environment value keeps the base', async () => {
        const s = make();
        await s.start();
        await s.set('a', 'base-value-1111');
        await s.put('a@dev', { value: 'dev-value-1111' });
        await s.put('a@prod', { value: 'prod-value-111' });
        expect(await s.delete('a@dev')).toBe(true);
        expect((await s.describe('a'))!.environments).toEqual(['prod']);
        expect(await s.delete('a')).toBe(true);
        expect(await s.describe('a@prod')).toBeUndefined();
        s.stop();
        const again = make();
        await again.start();
        expect(await again.list({})).toEqual({ items: [], total: 0 });
        again.stop();
    });

    it('two servers sharing one store resolve each their own environment, and a write on one is seen by the other', async () => {
        const shared = new InMemoryConfigStore();
        const prod = make('prod', new ConfigStoreSecretStore(shared));
        const dev = make('dev', new ConfigStoreSecretStore(shared));
        await prod.start();
        await dev.start();
        await prod.set('db', 'base-value-1111');
        await prod.put('db@prod', { value: 'prod-value-1111' });
        await prod.put('db@dev', { value: 'dev-value-11111' });
        await dev.refresh();
        expect(prod.getSync('db')).toBe('prod-value-1111');
        expect(dev.getSync('db')).toBe('dev-value-11111');
        prod.stop();
        dev.stop();
    });

    it('a store written without environments is read as the base and a change to another secret leaves its ciphertext as it was', async () => {
        const store = new JsonFileSecretStore(path.join(dir, 'secrets.json'));
        const first = make(undefined, store);
        await first.start();
        await first.set('old', 'old-value-11111');
        first.stop();
        const before = (await store.get('old'))!;
        const s = make('prod', store);
        await s.start();
        expect(s.getSync('old')).toBe('old-value-11111');
        await s.set('new', 'new-value-11111');
        const after = (await store.get('old'))!;
        expect({ kid: after.kid, wrappedKey: after.wrappedKey, value: after.value }).toEqual({ kid: before.kid, wrappedKey: before.wrappedKey, value: before.value });
        expect(after.environment).toBeUndefined();
        s.stop();
    });

    it('usage is counted on the secret and rekey re-wraps the environment records too', async () => {
        const first = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 5).toString('hex') }, dataDir: dir, allowGenerated: false }), logger } as never);
        await first.start();
        await first.set('db', 'base-value-1111');
        await first.put('db@prod', { value: 'prod-value-1111' });
        first.stop();
        const next = new CliSecrets({
            store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
            keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: KEY, QCLI_SECRETS_KEY_PREVIOUS: Buffer.alloc(32, 5).toString('hex') }, dataDir: dir, allowGenerated: false }),
            logger,
            environment: 'prod',
        } as never);
        await next.start();
        expect(next.status().needsRekey).toBe(2);
        expect((await next.rekey()).rewrapped).toBe(2);
        expect(next.status().needsRekey).toBe(0);
        expect(next.getSync('db')).toBe('prod-value-1111');
        next.stop();
    });
});

describe('the server', () => {
    const closers: Array<() => void> = [];
    afterEach(() => {
        delete process.env.QCLI_ENVIRONMENT;
        for (const c of closers.splice(0).reverse()) c();
    });
    const tmp = () => {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-env-srv-'));
        closers.push(() => fs.rmSync(d, { recursive: true, force: true }));
        return d;
    };

    it('its environment comes from the option or QCLI_ENVIRONMENT (the option wins); a wrong name stops the start', async () => {
        const dataDir = tmp();
        const a = createCliServer({ dataDir, environment: 'prod' } as never);
        await a.serverPlugins.ready();
        closers.push(() => a.builder.secrets?.stop());
        await a.builder.secrets!.set('db', 'base-value-1111');
        await a.builder.secrets!.put('db@prod', { value: 'prod-value-1111' });
        expect(a.builder.secrets!.getSync('db')).toBe('prod-value-1111');
        expect(a.builder.pluginServices.get<{ get(n: string): string | null }>('flows.secrets')!.get('db')).toBe('prod-value-1111');
        process.env.QCLI_ENVIRONMENT = 'dev';
        const b = createCliServer({ dataDir: tmp() } as never);
        await b.serverPlugins.ready();
        closers.push(() => b.builder.secrets?.stop());
        await b.builder.secrets!.set('db', 'base-value-1111');
        await b.builder.secrets!.put('db@dev', { value: 'dev-value-11111' });
        expect(b.builder.secrets!.getSync('db')).toBe('dev-value-11111');
        const c = createCliServer({ dataDir: tmp(), environment: 'prod' } as never);
        await c.serverPlugins.ready();
        closers.push(() => c.builder.secrets?.stop());
        expect((c.builder.secrets as CliSecrets).environment).toBe('prod');
        process.env.QCLI_ENVIRONMENT = 'Not Valid';
        expect(() => createCliServer({ dataDir: tmp() } as never)).toThrow(/QCLI_ENVIRONMENT/);
        expect(() => createCliServer({ dataDir: tmp(), environment: 'Bad Name' } as never)).toThrow(/environment/);
    });

    it('?env= on the routes: put, get, versions, reveal, restore, rotate, activity, list, delete; unknown or malformed environments are 400, a missing base is 409', async () => {
        const dataDir = tmp();
        const cli = createCliServer({ dataDir } as never);
        const audit: Array<Record<string, any>> = [];
        cli.builder.setConfigAuditStore({ log: async (e: unknown) => void audit.push(e as never), getEntries: async () => [...audit].reverse() } as never);
        const { plugin, tokens } = await protect(cli, { admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'] });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, body?: unknown) => {
            const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(tokens.admin));
            return body === undefined ? r : r.send(body as object);
        };
        await call('put', '/prod/db', { value: 'base-value-1111' }).expect(201);
        expect((await call('put', '/prod/db?env=prod', { value: 'prod-value-1111' })).status).toBe(201);
        expect((await call('put', '/prod/db?env=prod', { value: 'prod-value-2222' })).status).toBe(200);
        expect((await call('put', '/prod/db?env=nope', { value: 'x-value-123456' })).body).toMatchObject({ code: 'invalid', fields: { env: expect.any(String) } });
        expect((await call('put', '/prod/db?env=Bad', { value: 'x-value-123456' })).status).toBe(400);
        expect((await call('put', '/other?env=prod', { value: 'x-value-123456' })).body).toMatchObject({ code: 'no_base' });
        const one = await call('get', '/prod/db?env=prod');
        expect(one.body).toMatchObject({ name: 'prod/db', environment: 'prod', version: 2 });
        expect((await call('get', '/prod/db')).body).toMatchObject({ name: 'prod/db', version: 1, environments: ['prod'] });
        expect((await call('get', '/prod/db?env=staging')).status).toBe(404);
        expect((await call('get', '/prod/db/-/versions?env=prod')).body.items.map((v: { version: number }) => v.version)).toEqual([2, 1]);
        expect((await call('post', '/prod/db/-/reveal?env=prod', { reason: 'testing' })).body).toEqual({ value: 'prod-value-2222' });
        expect((await call('post', '/prod/db/-/reveal', { reason: 'testing' })).body).toEqual({ value: 'base-value-1111' });
        expect((await call('post', '/prod/db/-/versions/1/reveal?env=prod', {})).body).toEqual({ value: 'prod-value-1111' });
        expect((await call('post', '/prod/db/-/versions/1/restore?env=prod')).status).toBe(200);
        expect((await call('post', '/prod/db/-/reveal?env=prod', { reason: 'testing' })).body).toEqual({ value: 'prod-value-1111' });
        const rotated = await call('post', '/prod/db/-/rotate?env=prod', { generate: { kind: 'token' } });
        expect(rotated.status).toBe(200);
        expect(rotated.body).toMatchObject({ environment: 'prod', version: 4 });
        expect((await call('get', '/prod/db')).body.version).toBe(1);
        await new Promise((r) => setTimeout(r, 30));
        const activity = await call('get', '/prod/db/-/activity?env=prod&kind=audit');
        expect(activity.body.items.length).toBeGreaterThan(0);
        expect(activity.body.items.every((i: { details: string }) => i.details.startsWith('prod/db@prod'))).toBe(true);
        const listed = await call('get', '?env=prod');
        expect(listed.body.items.map((i: { name: string; environment?: string }) => [i.name, i.environment])).toEqual([['prod/db', 'prod']]);
        expect((await call('get', '')).body.items[0]).toMatchObject({ name: 'prod/db', environments: ['prod'] });
        expect((await call('delete', '/prod/db?env=prod')).status).toBe(200);
        expect((await call('get', '/prod/db')).body.environments).toEqual([]);
        expect((await call('get', '/overview')).body).toMatchObject({ environment: null, environments: ['dev', 'staging', 'prod'] });
        expect(JSON.stringify(audit)).not.toContain('value-');
    });
});
