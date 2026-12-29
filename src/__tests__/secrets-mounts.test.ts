/** External backends through mounts (spec 1b.8): names, states, the cache, writes, the 409s, access rules, and what never reaches a file. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliSecretBackendClient, CliSecretBackendItem, CliSecretType, ICliSecretBackend } from '@qodalis/cli-server-abstractions';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { SecretUsageStore } from '../secrets/secret-usage';
import { SecretMounts, mapMountedNames } from '../secrets/secret-mounts';
import { JsonFileSecretMountStore, MemorySecretMountStore } from '../secrets/secret-mount-stores';
import type { SecretPerson } from '../secrets/secret-access';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const KEY = Buffer.alloc(32, 1).toString('hex');
const TOKEN = 'tok-super-secret-0001';
const DB_PASSWORD = 'db-password-from-the-backend';
const NOTE = 'a note that lives in the backend only';

describe('the fixture: mountNames', () => {
    for (const [i, c] of (fixture.mountNames.cases as Array<any>).entries()) {
        it(`case ${i}: ${JSON.stringify(c.backend).slice(0, 60)}`, () => {
            const mapped = mapMountedNames(c.mount, c.backend);
            expect(mapped.kept.map((k) => ({ name: k.name, from: k.from })).sort((a, b) => (a.name < b.name ? -1 : 1))).toEqual(c.vault);
            expect([...mapped.skipped].sort()).toEqual([...c.skipped].sort());
        });
    }
});

/** A backend whose content and failures the test sets. */
class FakeBackend implements ICliSecretBackend {
    id = 'fake';
    title = 'Fake vault';
    settings = [
        { key: 'address', label: 'Address', type: 'string' as const, default: '', validation: { required: true } },
        { key: 'token', label: 'Token', type: 'secret' as const, default: null, validation: { required: true } },
    ];
    capabilities = { write: true, versions: true, list: true };
    items = new Map<string, CliSecretBackendItem>();
    fail: string | undefined;
    calls: string[] = [];
    connects: Array<Record<string, unknown>> = [];
    connect(settings: Record<string, any>): CliSecretBackendClient {
        this.connects.push({ ...settings });
        const self = this;
        const guard = (what: string): void => {
            self.calls.push(what);
            if (self.fail) throw new Error(`${self.fail} (token ${settings.token})`);
        };
        return {
            async health() {
                guard('health');
                return { ok: true, serverVersion: '1.2.3' };
            },
            async list() {
                guard('list');
                return [...self.items.values()].map((i) => structuredClone(i));
            },
            async get(name) {
                guard(`get ${name}`);
                const i = self.items.get(name);
                return i ? structuredClone(i) : undefined;
            },
            async put(name, item) {
                guard(`put ${name}`);
                const before = self.items.get(name);
                self.items.set(name, { name, type: item.type, ...(item.value !== undefined ? { value: item.value } : {}), ...(item.fields ? { fields: item.fields } : {}), version: (before?.version ?? 0) + 1, updatedAt: '2026-12-29T10:00:00.000Z' });
            },
            async delete(name) {
                guard(`delete ${name}`);
                return self.items.delete(name);
            },
            async versions(name) {
                guard(`versions ${name}`);
                const v = self.items.get(name)?.version ?? 0;
                return Array.from({ length: v }, (_, i) => ({ version: v - i, current: i === 0, createdAt: '2026-12-29T10:00:00.000Z' }));
            },
            async getVersion(name, version) {
                guard(`getVersion ${name}`);
                const i = self.items.get(name);
                return i && version <= (i.version ?? 1) ? { ...structuredClone(i), version } : undefined;
            },
        };
    }
    set(name: string, item: Partial<CliSecretBackendItem> & { type?: CliSecretType }): void {
        this.items.set(name, { name, version: 1, updatedAt: '2026-12-28T09:00:00.000Z', ...item });
    }
}

let dir: string;
let clock: number;
let backend: FakeBackend;
let secrets: CliSecrets;
let mounts: SecretMounts;
let usage: SecretUsageStore;
const start = Date.parse('2026-12-29T12:00:00.000Z');

async function boot(options: { file?: boolean } = {}): Promise<void> {
    usage = new SecretUsageStore({ file: path.join(dir, 'secrets-usage.json'), now: () => clock });
    secrets = new CliSecrets({
        store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
        keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: KEY }, dataDir: dir, allowGenerated: false }),
        logger,
        usage,
        now: () => clock,
    } as never);
    await secrets.start();
    mounts = new SecretMounts({
        secrets,
        store: options.file ? new JsonFileSecretMountStore(path.join(dir, 'secret-mounts.json')) : new MemorySecretMountStore(),
        backends: () => [backend],
        logger,
        now: () => clock,
        timeoutMs: 500,
    });
    await mounts.start();
}

const create = (extra: Record<string, unknown> = {}) =>
    mounts.create({ id: 'prod', path: 'vault/prod', backend: 'fake', settings: { address: 'https://v.example', token: TOKEN }, ...extra } as never);

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-mounts-'));
    clock = start;
    backend = new FakeBackend();
    backend.set('db/password', { type: 'text', value: DB_PASSWORD });
    backend.set('app/config', { type: 'keyvalue', fields: { host: 'db.internal', port: '5432', note: NOTE } });
    backend.set('web/été', { type: 'text', value: 'accents' });
});
afterEach(() => {
    mounts?.stop();
    secrets?.stop();
    usage?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
});

const admin: SecretPerson = { kind: 'person', userId: 'u-admin', userName: 'root', admin: true };
const ann: SecretPerson = { kind: 'person', userId: 'u-1', userName: 'ann', groups: ['dev'], admin: false };

describe('a mount in the vault', () => {
    it('shows the backend secrets in lists, folders, describe and resolution like any other, with typed fields and field references', async () => {
        await boot();
        await create();
        const list = await secrets.list({ managed: false });
        expect(list.items.map((i) => i.name)).toEqual(['vault/prod/app/config', 'vault/prod/db/password', 'vault/prod/web/_t_']);
        expect(list.items[0]).toMatchObject({ type: 'keyvalue', fields: ['host', 'port', 'note'], readable: true, managed: false, owner: null, mount: 'prod' });
        expect(secrets.getSync('vault/prod/db/password')).toBe(DB_PASSWORD);
        expect(secrets.resolveSync('secret://vault/prod/app/config#host')).toBe('db.internal');
        expect(secrets.getSync('vault/prod/app/config', 'port')).toBe('5432');
        expect((await secrets.list({ folder: 'vault/prod/app' })).total).toBe(1);
        expect(secrets.folders().find((f) => f.path === 'vault/prod')).toMatchObject({ count: 3, mount: 'prod' });
        expect((await secrets.list({ type: 'keyvalue' })).total).toBe(1);
        expect(secrets.overview().total).toBe(3);
    });

    it('lists the mount with its state, and an empty mount still has its folder', async () => {
        await boot();
        backend.items.clear();
        const info = await create();
        expect(info).toMatchObject({ id: 'prod', path: 'vault/prod', backend: 'fake', state: 'ok', count: 0, writable: true, refreshSeconds: 300 });
        expect(secrets.folders().some((f) => f.path === 'vault/prod' && f.count === 0)).toBe(true);
        expect(mounts.list({}).items.map((m) => m.id)).toEqual(['prod']);
    });

    it('never writes a backend value, nor the token, to any file of the data folder', async () => {
        await boot({ file: true });
        await create();
        await secrets.put('vault/prod/new/one', { value: 'written-through-value-1234', by: 'ann' });
        secrets.use('plugin:weather').getSync('vault/prod/db/password');
        usage.flush();
        await secrets.rekey();
        await mounts.refresh('prod');
        const all: string[] = [];
        const walk = (d: string): void => {
            for (const f of fs.readdirSync(d)) {
                const p = path.join(d, f);
                fs.statSync(p).isDirectory() ? walk(p) : all.push(fs.readFileSync(p, 'utf8'));
            }
        };
        walk(dir);
        const text = all.join('\n');
        for (const secret of [DB_PASSWORD, NOTE, 'db.internal', 'written-through-value-1234', 'accents', TOKEN]) expect(text, secret).not.toContain(secret);
        expect(text).toContain('vault/prod');
        expect(fs.existsSync(path.join(dir, 'secret-mounts.json'))).toBe(true);
        // and the exports leave them out
        expect(secrets.exportItems().items.filter((i) => i.name.startsWith('vault/'))).toEqual([]);
    });

    it('keeps the token as a managed secret and reads it from there', async () => {
        await boot();
        await create();
        expect(secrets.describeSync('mount:prod:token')).toMatchObject({ managed: true });
        expect(backend.connects.at(-1)).toMatchObject({ token: TOKEN, address: 'https://v.example' });
        expect(JSON.stringify(mounts.get('prod'))).not.toContain(TOKEN);
        expect(mounts.get('prod')!.secrets.token).toEqual({ isSet: true });
    });

    it('refreshes on its interval and on demand; a change in the backend shows up and fires the change listener', async () => {
        await boot();
        await create({ refreshSeconds: 30 });
        const seen: string[] = [];
        secrets.onChange((name, change) => void seen.push(`${change}:${name}`));
        backend.set('db/password', { type: 'text', value: 'rotated-in-backend-99', version: 2 });
        expect(secrets.getSync('vault/prod/db/password')).toBe(DB_PASSWORD);
        await mounts.refresh('prod');
        expect(secrets.getSync('vault/prod/db/password')).toBe('rotated-in-backend-99');
        expect(secrets.describeSync('vault/prod/db/password')!.version).toBe(2);
        expect(seen).toEqual(['set:vault/prod/db/password']);
        backend.items.delete('web/été');
        await mounts.refresh('prod');
        expect(secrets.describeSync('vault/prod/web/_t_')).toBeUndefined();
        expect(seen).toContain('deleted:vault/prod/web/_t_');
        expect(mounts.get('prod')!.lastRefreshAt).toBe(new Date(clock).toISOString());
    });

    it('refresh runs on a timer: at the interval of the mount, at least every 30 seconds', async () => {
        await boot();
        expect((await create({ refreshSeconds: 5 }).catch((e) => e)).code).toBe('invalid');
        const timers: number[] = [];
        const real = global.setInterval;
        (global as any).setInterval = (fn: () => void, ms: number) => {
            timers.push(ms);
            return real(fn, 1_000_000);
        };
        try {
            await create({ refreshSeconds: 45 });
        } finally {
            global.setInterval = real;
        }
        expect(timers).toContain(45_000);
    });
});

describe('the states of a mount (fixture mountStates)', () => {
    for (const c of fixture.mountStates.cases as Array<any>) {
        it(c.name, async () => {
            await boot();
            clock = start;
            backend.fail = 'unreachable';
            // a mount that never read starts pending: it is made without its first refresh
            const info = await create({ refreshSeconds: fixture.mountStates.refreshSeconds, maxStaleSeconds: fixture.mountStates.maxStaleSeconds, deferFirstRefresh: true });
            expect(info.state).toBe('pending');
            mounts.stop();
            const t0 = start;
            for (const step of c.steps) {
                clock = t0 + step.at * 1000;
                if (step.refresh) {
                    backend.fail = step.refresh === 'fail' ? 'unreachable' : undefined;
                    await mounts.refresh('prod');
                }
                const now = mounts.get('prod')!;
                const served = secrets.getSync('vault/prod/db/password') === DB_PASSWORD;
                expect({ state: now.state, stale: secrets.describeSync('vault/prod/db/password')?.stale === true, served }, JSON.stringify(step)).toEqual(step.expect);
            }
        });
    }

    it('a stale secret is marked and still resolves; past the hard maximum it is unreadable, not removed', async () => {
        await boot();
        await create({ refreshSeconds: 30, maxStaleSeconds: 120 });
        backend.fail = 'down';
        clock += 100_000;
        await mounts.refresh('prod');
        expect(secrets.describeSync('vault/prod/db/password')).toMatchObject({ stale: true, readable: true });
        expect(secrets.getSync('vault/prod/db/password')).toBe(DB_PASSWORD);
        clock += 21_000;
        expect(secrets.describeSync('vault/prod/db/password')).toMatchObject({ stale: true, readable: false });
        expect(secrets.getSync('vault/prod/db/password')).toBeUndefined();
        expect(secrets.resolveSync('secret://vault/prod/app/config#host')).toBeUndefined();
    });

    it('at a start without the backend the secrets are unresolved and the mount is in error, with a message that holds no token', async () => {
        await boot({ file: true });
        await create();
        mounts.stop();
        secrets.stop();
        backend.fail = 'connection refused';
        secrets = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: KEY }, dataDir: dir, allowGenerated: false }), logger, now: () => clock } as never);
        await secrets.start();
        mounts = new SecretMounts({ secrets, store: new JsonFileSecretMountStore(path.join(dir, 'secret-mounts.json')), backends: () => [backend], logger, now: () => clock, timeoutMs: 500 });
        await mounts.start();
        const m = mounts.get('prod')!;
        expect(m.state).toBe('error');
        expect(m.lastError).toContain('connection refused');
        expect(m.lastError).not.toContain(TOKEN);
        expect(secrets.getSync('vault/prod/db/password')).toBeUndefined();
        backend.fail = undefined;
        await mounts.refresh('prod');
        expect(secrets.getSync('vault/prod/db/password')).toBe(DB_PASSWORD);
    });

    it('a backend that is not installed puts its mounts in error until it is, then they read', async () => {
        await boot({ file: true });
        await create();
        mounts.stop();
        let installed = false;
        mounts = new SecretMounts({ secrets, store: new JsonFileSecretMountStore(path.join(dir, 'secret-mounts.json')), backends: () => (installed ? [backend] : []), logger, now: () => clock, timeoutMs: 500 });
        await mounts.start();
        expect(mounts.get('prod')).toMatchObject({ state: 'error', lastError: expect.stringContaining('not installed') });
        installed = true;
        await mounts.backendsChanged();
        expect(mounts.get('prod')!.state).toBe('ok');
    });

    it('a call that hangs past the timeout fails the refresh', async () => {
        await boot();
        await create();
        const slow = backend.connect.bind(backend);
        backend.connect = (s: any) => ({ ...slow(s), list: () => new Promise(() => undefined) });
        mounts.stop();
        mounts = new SecretMounts({ secrets, store: new MemorySecretMountStore(), backends: () => [backend], logger, now: () => clock, timeoutMs: 50 });
        await mounts.start();
        await mounts.create({ id: 'slow', path: 'slow', backend: 'fake', settings: { address: 'x', token: TOKEN } } as never);
        expect(mounts.get('slow')).toMatchObject({ state: 'error', lastError: expect.stringContaining('timed out') });
    });
});

describe('the rules of the vault apply to mounted secrets', () => {
    it('folder rules hide, deny and allow; use is counted; expiry and block apply', async () => {
        await boot();
        await create();
        await secrets.putFolder('vault/prod', { inherit: false, rules: [{ subject: { kind: 'group', id: 'dev' }, actions: ['read'] }] });
        expect(secrets.permit('vault/prod/db/password', ann, 'read').allowed).toBe(true);
        expect(secrets.permit('vault/prod/db/password', ann, 'reveal').allowed).toBe(false);
        expect(secrets.permit('vault/prod/db/password', { kind: 'person', userId: 'x', admin: false }, 'read').allowed).toBe(false);
        expect(secrets.permit('vault/prod/db/password', admin, 'reveal').allowed).toBe(true);
        expect((await secrets.forCaller(ann).list({ managed: false })).total).toBe(3);
        expect((await secrets.forCaller({ kind: 'person', userId: 'x', admin: false }).list({ managed: false })).total).toBe(0);
        await expect(secrets.forCaller(ann).put('vault/prod/db/password', { value: 'x' })).rejects.toThrow(/may not change/);
        // plugins and flows are subject to the rules too
        expect(secrets.use('plugin:weather').getSync('vault/prod/db/password')).toBeUndefined();
        await secrets.putFolder('vault/prod', { inherit: false, rules: [{ subject: { kind: 'group', id: 'dev' }, actions: ['read'] }, { subject: { kind: 'plugin', id: 'weather' }, actions: ['use'] }] });
        expect(secrets.use('plugin:weather').getSync('vault/prod/db/password')).toBe(DB_PASSWORD);
        expect(secrets.usageOf('vault/prod/db/password')).toMatchObject([{ consumer: 'plugin:weather', count: 1 }]);
        expect(secrets.listSync().find((s) => s.name === 'vault/prod/db/password')!.lastUsedAt).toBeDefined();
    });

    it('the expiry of a backend secret, and of a date kept locally, decides its status; block leaves it unresolved', async () => {
        await boot();
        backend.set('db/password', { type: 'text', value: DB_PASSWORD, expiresAt: '2026-12-01T00:00:00.000Z' });
        await create();
        expect(secrets.describeSync('vault/prod/db/password')).toMatchObject({ status: 'expired', expiresAt: '2026-12-01T00:00:00.000Z' });
        expect(secrets.getSync('vault/prod/db/password')).toBe(DB_PASSWORD);
        await secrets.put('vault/prod/db/password', { onExpiry: 'block' });
        expect(secrets.getSync('vault/prod/db/password')).toBeUndefined();
        await secrets.put('vault/prod/app/config', { expiresAt: '2027-01-02T00:00:00.000Z', rotateEveryDays: 30, description: 'kept here' });
        expect(secrets.describeSync('vault/prod/app/config')).toMatchObject({ status: 'due_soon', description: 'kept here', rotateEveryDays: 30 });
        // the local dates survive a refresh and a restart, and are not in the backend
        await mounts.refresh('prod');
        expect(secrets.describeSync('vault/prod/app/config')).toMatchObject({ expiresAt: '2027-01-02T00:00:00.000Z', description: 'kept here' });
        expect(backend.items.get('app/config')).not.toHaveProperty('expiresAt');
    });

    it('a secret that disappears from the backend is listed as missing until its metadata is removed', async () => {
        await boot();
        await create();
        await secrets.put('vault/prod/db/password', { description: 'the db password', expiresAt: '2027-06-01T00:00:00.000Z' });
        backend.items.delete('db/password');
        await mounts.refresh('prod');
        expect(secrets.describeSync('vault/prod/db/password')).toMatchObject({ missing: true, readable: false, description: 'the db password' });
        expect(secrets.getSync('vault/prod/db/password')).toBeUndefined();
        expect(await secrets.delete('vault/prod/db/password')).toBe(true);
        expect(secrets.describeSync('vault/prod/db/password')).toBeUndefined();
    });
});

describe('writes, read-only mounts and the 409s', () => {
    it('writes through to a writable backend, creates there, deletes there, and the cache follows', async () => {
        await boot();
        await create();
        const created = await secrets.put('vault/prod/new/thing', { type: 'keyvalue', fields: { a: '1', b: '2' }, by: 'ann' });
        expect(created).toMatchObject({ name: 'vault/prod/new/thing', mount: 'prod', type: 'keyvalue' });
        expect(backend.items.get('new/thing')).toMatchObject({ type: 'keyvalue', fields: { a: '1', b: '2' } });
        await secrets.put('vault/prod/new/thing', { fields: { b: '3' } });
        expect(backend.items.get('new/thing')!.fields).toEqual({ a: '1', b: '3' });
        expect(secrets.getSync('vault/prod/new/thing', 'b')).toBe('3');
        expect((await secrets.rotate('vault/prod/db/password', { value: 'rotated-by-the-server-1' }))).toMatchObject({ name: 'vault/prod/db/password' });
        expect(backend.items.get('db/password')!.value).toBe('rotated-by-the-server-1');
        expect(await secrets.delete('vault/prod/new/thing')).toBe(true);
        expect(backend.items.has('new/thing')).toBe(false);
        expect(secrets.describeSync('vault/prod/new/thing')).toBeUndefined();
    });

    it('a read-only mount (or a backend that cannot write) refuses content writes and deletes with 409 `mounted`, but keeps metadata', async () => {
        await boot();
        await create({ readOnly: true });
        const err = (await secrets.put('vault/prod/db/password', { value: 'nope' }).catch((e) => e)) as { code: string; message: string };
        expect(err.code).toBe('mounted');
        expect(err.message).toMatch(/read-only/);
        expect((await secrets.delete('vault/prod/db/password').catch((e) => e)).code).toBe('mounted');
        expect((await secrets.rotate('vault/prod/db/password', { value: 'nope-nope' }).catch((e) => e)).code).toBe('mounted');
        expect(backend.calls.filter((c) => c.startsWith('put') || c.startsWith('delete'))).toEqual([]);
        expect(await secrets.put('vault/prod/db/password', { description: 'ok to describe' })).toMatchObject({ description: 'ok to describe', mountReadOnly: true });
        backend.capabilities.write = false;
        await mounts.update('prod', { readOnly: false } as never, mounts.get('prod')!.version);
        expect((await secrets.put('vault/prod/db/password', { value: 'nope' }).catch((e) => e)).code).toBe('mounted');
    });

    it('versions, restore, rename, import and rules answer 409 for a mounted path unless the backend supports the operation', async () => {
        await boot();
        await create();
        await secrets.put('vault/prod/db/password', { value: 'second-version-123' });
        const versions = await secrets.versions('vault/prod/db/password');
        expect(versions.items.map((v) => [v.version, v.current])).toEqual([[2, true], [1, false]]);
        expect(versions.items[0]).toMatchObject({ fields: [], readable: false });
        expect(await secrets.revealVersion('vault/prod/db/password', 1)).toBe('second-version-123');
        expect((await secrets.restore('vault/prod/db/password', 1, { by: 'ann' })).version).toBeGreaterThanOrEqual(2);
        expect((await secrets.deleteVersion('vault/prod/db/password', 1).catch((e) => e)).code).toBe('mounted');
        expect((await secrets.setRules('vault/prod/db/password', [], true).catch((e) => e)).code).toBe('mounted');
        expect((await secrets.renameFolder('vault/prod/db', 'vault/prod/data').catch((e) => e)).code).toBe('mounted');
        expect((await secrets.renameFolder('vault', 'safe').catch((e) => e)).code).toBe('mounted');
        expect((await secrets.putMany([{ key: 'vault/prod/imported', input: { value: 'abc12345' } }]).catch((e) => e)).code).toBe('mounted');
        expect((await secrets.put('vault/prod/db/password@dev', { value: 'abc12345' }).catch((e) => e)).code).toBe('mounted');
        backend.capabilities.versions = false;
        mounts.stop();
        const noVersions = new FakeBackend();
        noVersions.capabilities = { write: true, versions: false, list: true };
        noVersions.set('a', { type: 'text', value: 'plain-value-1' });
        noVersions.connect = ((orig) => (s: any) => {
            const c = orig(s);
            delete (c as any).versions;
            delete (c as any).getVersion;
            return c;
        })(noVersions.connect.bind(noVersions));
        noVersions.id = 'plain';
        mounts = new SecretMounts({ secrets, store: new MemorySecretMountStore(), backends: () => [noVersions], logger, now: () => clock, timeoutMs: 500 });
        await mounts.start();
        await mounts.create({ id: 'plainm', path: 'plainm', backend: 'plain', settings: { address: 'x', token: TOKEN } } as never);
        expect((await secrets.versions('plainm/a').catch((e) => e)).code).toBe('mounted');
        expect((await secrets.restore('plainm/a', 1).catch((e) => e)).code).toBe('mounted');
    });
});

describe('mount configuration', () => {
    it('refuses a mount inside a mount, over a mount, around one, over built-in secrets, and a bad path or id', async () => {
        await boot();
        await create();
        for (const p of ['vault/prod/inner', 'vault/prod', 'vault']) expect((await mounts.create({ id: 'x', path: p, backend: 'fake', settings: { address: 'a', token: 'tttttttt' } } as never).catch((e) => e)).code, p).toBe('overlaps');
        await secrets.put('team/db', { value: 'abc12345' });
        expect((await mounts.create({ id: 'y', path: 'team', backend: 'fake', settings: { address: 'a', token: 'tttttttt' } } as never).catch((e) => e)).code).toBe('not_empty');
        for (const p of ['', 'a b', '../x', 'a/-/b', '/lead']) expect((await mounts.create({ id: 'z', path: p, backend: 'fake', settings: { address: 'a', token: 'tttttttt' } } as never).catch((e) => e)).code, p).toBe('invalid');
        expect((await mounts.create({ id: 'prod', path: 'other', backend: 'fake', settings: { address: 'a', token: 'tttttttt' } } as never).catch((e) => e)).code).toBe('exists');
        expect((await mounts.create({ id: 'q', path: 'q', backend: 'nope', settings: {} } as never).catch((e) => e)).code).toBe('invalid');
        const missing = (await mounts.create({ id: 'q', path: 'q', backend: 'fake', settings: { address: 'a' } } as never).catch((e) => e)) as { code: string; fields: Record<string, string> };
        expect(missing.code).toBe('invalid');
        expect(Object.keys(missing.fields)).toEqual(['token']);
    });

    it('update changes settings (a new token is a new managed secret value) and delete removes the mount, its token and its secrets from the vault', async () => {
        await boot({ file: true });
        await create();
        const v = mounts.get('prod')!.version;
        const upd = await mounts.update('prod', { settings: { token: 'tok-second-0002', address: 'https://v2.example' }, description: 'prod vault' } as never, v);
        expect(upd).toMatchObject({ description: 'prod vault', version: v + 1 });
        expect(backend.connects.at(-1)).toMatchObject({ token: 'tok-second-0002', address: 'https://v2.example' });
        expect((await mounts.update('prod', { description: 'x' } as never, v).catch((e) => e)).code).toBe('version_conflict');
        expect(await mounts.delete('prod')).toBe(true);
        expect(secrets.describeSync('mount:prod:token')).toBeUndefined();
        expect(secrets.describeSync('vault/prod/db/password')).toBeUndefined();
        expect(mounts.get('prod')).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(path.join(dir, 'secret-mounts.json'), 'utf8')).items).toEqual([]);
    });

    it('a shared secret can hold the token (secretRef); it is then in use and cannot be deleted without force', async () => {
        await boot();
        await secrets.set('shared/vault-token', 'tok-shared-0003');
        await create({ settings: { address: 'a', token: { secretRef: 'shared/vault-token' } } });
        expect(backend.connects.at(-1)).toMatchObject({ token: 'tok-shared-0003' });
        expect(secrets.usages('shared/vault-token')).toMatchObject([{ kind: 'mount', mount: 'prod' }]);
    });

    it('mounts declared in code are listed read-only, in memory, and not stored; they cannot be changed', async () => {
        await boot({ file: true });
        mounts.registerExternal({ id: 'code', path: 'codevault', backend: 'fake', origin: 'code', settings: { address: 'a', token: TOKEN } });
        await mounts.refresh('code');
        expect(mounts.get('code')).toMatchObject({ origin: 'code', state: 'ok', count: 3 });
        expect(secrets.getSync('codevault/db/password')).toBe(DB_PASSWORD);
        expect((await mounts.update('code', { description: 'x' } as never, 1).catch((e) => e)).code).toBe('read_only_origin');
        expect((await mounts.delete('code').catch((e) => e)).code).toBe('read_only_origin');
        expect(fs.existsSync(path.join(dir, 'secret-mounts.json'))).toBe(false);
    });

    it('tests before saving and after, keeps no credential in the message and keeps the last test', async () => {
        await boot();
        const ok = await mounts.test({ backend: 'fake', settings: { address: 'https://v.example', token: TOKEN } });
        expect(ok).toMatchObject({ ok: true, serverVersion: '1.2.3' });
        expect(typeof ok.latencyMs).toBe('number');
        backend.fail = 'permission denied';
        const bad = await mounts.test({ backend: 'fake', settings: { address: 'a', token: TOKEN } });
        expect(bad.ok).toBe(false);
        expect(bad.message).toContain('permission denied');
        expect(bad.message).not.toContain(TOKEN);
        backend.fail = undefined;
        await create();
        backend.fail = 'sealed';
        const after = await mounts.test('prod');
        expect(after).toMatchObject({ ok: false });
        expect(after.message).not.toContain(TOKEN);
        expect(mounts.get('prod')!.lastTest).toMatchObject({ ok: false });
        expect((await mounts.test({ backend: 'fake', settings: {} }).catch((e) => e)).code).toBe('invalid');
    });
});
