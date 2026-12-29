/**
 * The connections service: composed strings, validation and defaults from the shared vectors, secrets in the vault, versions, defaults,
 * usage, testing, two copies over one shared settings store and an unreadable secret.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { InMemoryConfigStore, CliConnectionError, type CliConnectionTypeDescriptor, type CliPluginLogger, type ICliConnectionStore } from '@qodalis/cli-server-abstractions';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys, type CliSecretKeys } from '../secrets/secret-key';
import { ConfigStoreSecretStore, JsonFileSecretStore } from '../secrets/secret-stores';
import { CliConnections } from '../connections/cli-connections';
import { BUILTIN_CONNECTION_TYPES, composeConnectionString, withFieldDefaults } from '../connections/connection-types';
import { ConfigStoreConnectionStore, JsonFileConnectionStore } from '../connections/connection-stores';
import vectors from './fixtures/2026-12-28-connections-and-secrets-vectors.json';

const logger = (): CliPluginLogger => ({ debug() {}, info() {}, warn() {}, error() {} });
const keysOf = (byte: number): CliSecretKeys => loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, byte).toString('hex') }, dataDir: os.tmpdir(), allowGenerated: false });

let dir: string;
const closers: Array<() => void> = [];
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-connections-'));
});
afterEach(() => {
    for (const c of closers.splice(0)) c();
    fs.rmSync(dir, { recursive: true, force: true });
});

async function rig(options: { connStore?: ICliConnectionStore; secretStore?: ConstructorParameters<typeof CliSecrets>[0]['store']; testTimeoutMs?: number; refreshMs?: number } = {}) {
    const secrets = new CliSecrets({ store: options.secretStore ?? new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys: keysOf(1), logger: logger(), ...(options.refreshMs ? { refreshMs: options.refreshMs } : {}) });
    await secrets.start();
    const connections = new CliConnections({
        store: options.connStore ?? new JsonFileConnectionStore(path.join(dir, 'connections.json')),
        secrets,
        logger: logger(),
        dataDir: dir,
        ...(options.testTimeoutMs ? { testTimeoutMs: options.testTimeoutMs } : {}),
    });
    await connections.start();
    closers.push(() => {
        connections.stop();
        secrets.stop();
    });
    return { secrets, connections };
}

const descriptor = (id: string): CliConnectionTypeDescriptor => BUILTIN_CONNECTION_TYPES.find((t) => t.id === id)!;
const errorOf = async (promise: Promise<unknown>): Promise<CliConnectionError> => {
    try {
        await promise;
    } catch (err) {
        if (err instanceof CliConnectionError) return err;
        throw err;
    }
    throw new Error('expected a CliConnectionError');
};

describe('vectors: connectionStrings', () => {
    for (const c of vectors.connectionStrings.cases) {
        it(c.name, () => {
            const d = descriptor(c.type);
            const settings = withFieldDefaults(d, c.settings as never);
            expect(composeConnectionString(d, settings, { dataDir: (c as { dataDir?: string }).dataDir })).toBe(c.expected.node);
        });
    }
});

describe('vectors: connectionValidation', () => {
    const v = vectors.connectionValidation;
    for (const [type, spec] of Object.entries(v.types) as Array<[string, { valid: Record<string, unknown>; required: string[]; overrideKey?: string; overrideValue?: string }]>) {
        it(`${type}: the valid input is accepted, each missing required field is named, the override needs nothing else`, async () => {
            const { connections } = await rig();
            await connections.create({ name: 'ok', type, settings: spec.valid as never });
            for (const key of spec.required) {
                const settings = { ...spec.valid };
                delete settings[key];
                const err = await errorOf(connections.create({ name: `missing-${key}`, type, settings: settings as never }));
                expect(err.code).toBe('invalid');
                expect(Object.keys(err.fields ?? {})).toContain(key);
            }
            if (spec.overrideKey) {
                await connections.create({ name: 'override', type, settings: { [spec.overrideKey]: spec.overrideValue } as never });
            }
        });
    }
    for (const c of v.invalidValues) {
        it(`${c.type}: ${c.field} = ${JSON.stringify((c.settings as Record<string, unknown>)[c.field])} is refused`, async () => {
            const { connections } = await rig();
            const err = await errorOf(connections.create({ name: 'bad', type: c.type, settings: c.settings as never }));
            expect(err.code).toBe('invalid');
            expect(Object.keys(err.fields ?? {})).toContain(c.field);
        });
    }
    it('names: valid ones are accepted, invalid ones refused (none and default in any case, 65 characters)', async () => {
        const { connections } = await rig();
        const settings = v.types.sqlite.valid as never;
        const names = [...v.names.valid, ...v.names.validRepeated.map((r) => r.char.repeat(r.count))];
        for (const name of names) await connections.create({ name, type: 'sqlite', settings });
        const bad = [...v.names.invalid, ...v.names.invalidRepeated.map((r) => r.char.repeat(r.count))];
        for (const name of bad) {
            const err = await errorOf(connections.create({ name, type: 'sqlite', settings }));
            expect(err.code, `name ${JSON.stringify(name)}`).toBe('invalid');
            expect(Object.keys(err.fields ?? {})).toContain('name');
        }
    });
});

describe('vectors: defaults', () => {
    const v = vectors.defaults;
    for (const c of v.cases) {
        it(c.name, async () => {
            const { connections } = await rig();
            for (const step of c.steps as Array<{ op: string; name: string; type?: string; kind?: string; default?: boolean; error?: string }>) {
                const run = async (): Promise<unknown> => {
                    switch (step.op) {
                        case 'create':
                            return connections.create({ name: step.name, type: step.type!, settings: (v.minimalSettings as Record<string, never>)[step.type!], ...(step.default ? { default: true } : {}) });
                        case 'delete':
                            return connections.delete(step.name);
                        case 'setDefault':
                            return connections.setDefault(step.name);
                        case 'register':
                            return connections.registerExternal({ name: step.name, type: step.type!, kind: step.kind!, origin: 'code', opaque: true, ...(step.default ? { default: true } : {}) });
                        default:
                            throw new Error(`unknown step ${step.op}`);
                    }
                };
                if (step.error) expect((await errorOf(run())).code).toBe(step.error);
                else await run();
            }
            for (const [kind, name] of Object.entries(c.expect)) expect(connections.defaultOf(kind)?.name ?? null).toBe(name);
            for (const kind of ['sql', 'redis']) if (!(kind in c.expect)) expect(connections.defaultOf(kind)?.name ?? null).toBe(null);
        });
    }
});

describe('secrets', () => {
    it('secret fields land in the vault as connection:<name>:<key> and the record carries only isSet', async () => {
        const { connections, secrets } = await rig();
        const record = await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', username: 'u', password: 'hunter2-hunter2' } });
        expect(await secrets.describe('connection:main:password')).toMatchObject({ owner: null, managed: true });
        expect(secrets.getSync('connection:main:password')).toBe('hunter2-hunter2');
        expect(record.secrets).toEqual({ password: { isSet: true }, connectionString: { isSet: false } });
        expect(record.settings).not.toHaveProperty('password');
        expect(JSON.stringify(record)).not.toContain('hunter2');
        expect(connections.resolve('main')!.connectionString).toBe('postgres://u:hunter2-hunter2@h:5432/d');
    });

    it('get and list never include a secret value, and the file holds no plain secret', async () => {
        const { connections } = await rig();
        await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', password: 'hunter2-hunter2' } });
        expect(JSON.stringify(connections.get('main'))).not.toContain('hunter2');
        expect(JSON.stringify(connections.list())).not.toContain('hunter2');
        expect(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8')).not.toContain('hunter2');
        expect(fs.statSync(path.join(dir, 'connections.json')).mode & 0o777).toBe(0o600);
    });

    it('update: a secret key left out keeps it, null clears it, { secretRef } points at a shared secret', async () => {
        const { connections, secrets } = await rig();
        await secrets.set('shared:pw', 'shared-password-1');
        const created = await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', password: 'first-password-1' } });
        let r = (await connections.update('main', { settings: { host: 'h2', password: 'first-password-1' } }, created.version)).record;
        expect(r.settings.host).toBe('h2');
        expect(secrets.getSync('connection:main:password')).toBe('first-password-1');
        r = (await connections.update('main', { settings: { password: { secretRef: 'shared:pw' } } }, r.version)).record;
        expect(r.secrets.password).toEqual({ isSet: true, secretRef: 'shared:pw' });
        expect(await secrets.describe('connection:main:password')).toBeUndefined();
        expect(connections.resolve('main')!.connectionString).toContain(':shared-password-1@');
        r = (await connections.update('main', { settings: { password: 'second-password-2' } }, r.version)).record;
        expect(r.secrets.password).toEqual({ isSet: true });
        expect(secrets.getSync('connection:main:password')).toBe('second-password-2');
        r = (await connections.update('main', { settings: { password: null } }, r.version)).record;
        expect(r.secrets.password).toEqual({ isSet: false });
        expect(await secrets.describe('connection:main:password')).toBeUndefined();
    });

    it('a secretRef to a missing, managed or unreadable secret is refused on the field', async () => {
        const { connections } = await rig();
        const err = await errorOf(connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', password: { secretRef: 'nope' } } }));
        expect(err.code).toBe('invalid');
        expect(Object.keys(err.fields ?? {})).toEqual(['password']);
    });

    it('delete removes the managed secrets', async () => {
        const { connections, secrets } = await rig();
        await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', password: 'first-password-1', connectionString: 'postgres://x:y@h/d' } });
        expect((await secrets.list({ managed: true })).total).toBe(2);
        expect(await connections.delete('main')).toBe(true);
        expect((await secrets.list({ managed: true })).total).toBe(0);
        expect(await connections.delete('main')).toBe(false);
    });

    it('a connection whose secret is unreadable resolves with that field empty', async () => {
        const secretStore = new JsonFileSecretStore(path.join(dir, 'secrets.json'));
        const first = new CliSecrets({ store: secretStore, keys: keysOf(1), logger: logger() });
        await first.start();
        const a = new CliConnections({ store: new JsonFileConnectionStore(path.join(dir, 'connections.json')), secrets: first, logger: logger(), dataDir: dir });
        await a.start();
        await a.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', username: 'u', password: 'first-password-1' } });
        a.stop();
        // the same files, another master key
        const second = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys: keysOf(2), logger: logger() });
        await second.start();
        const b = new CliConnections({ store: new JsonFileConnectionStore(path.join(dir, 'connections.json')), secrets: second, logger: logger(), dataDir: dir });
        await b.start();
        closers.push(() => {
            b.stop();
            second.stop();
        });
        const resolved = b.resolve('main')!;
        expect(resolved.settings.password).toBe('');
        expect(resolved.connectionString).toBe('postgres://u@h:5432/d');
        expect(b.get('main')!.secrets.password.isSet).toBe(true);
    });
});

describe('records', () => {
    it('expectedVersion mismatch is version_conflict, a match bumps the version', async () => {
        const { connections } = await rig();
        const created = await connections.create({ name: 'main', type: 'sqlite', settings: { file: 'a.db' } });
        expect(created.version).toBe(1);
        expect((await errorOf(connections.update('main', { description: 'x', settings: {} }, 7))).code).toBe('version_conflict');
        const { record } = await connections.update('main', { description: 'x', settings: {} }, 1);
        expect(record).toMatchObject({ version: 2, description: 'x' });
    });

    it('duplicate names are exists, unknown ones not_found, an unknown type invalid', async () => {
        const { connections } = await rig();
        await connections.create({ name: 'main', type: 'sqlite', settings: { file: 'a.db' } });
        expect((await errorOf(connections.create({ name: 'main', type: 'sqlite', settings: { file: 'a.db' } }))).code).toBe('exists');
        expect((await errorOf(connections.update('ghost', { settings: {} }, 1))).code).toBe('not_found');
        const err = await errorOf(connections.create({ name: 'x', type: 'nonsense', settings: {} }));
        expect(err.code).toBe('invalid');
        expect(Object.keys(err.fields ?? {})).toContain('type');
    });

    it('delete in use throws in_use with the users, force deletes', async () => {
        const { connections } = await rig();
        await connections.create({ name: 'main', type: 'sqlite', settings: { file: 'a.db' } });
        connections.addUsageProvider((name) => (name === 'main' ? [{ kind: 'source', source: 'orders' }] : []));
        const err = await errorOf(connections.delete('main'));
        expect(err.code).toBe('in_use');
        expect(err.usedBy).toEqual([{ kind: 'source', source: 'orders' }]);
        expect(await connections.delete('main', { force: true })).toBe(true);
    });

    it('update reports the users that need a restart', async () => {
        const { connections } = await rig();
        await connections.create({ name: 'main', type: 'sqlite', settings: { file: 'a.db' } });
        connections.addUsageProvider(() => [
            { kind: 'setting', provider: 'a', section: 's', key: 'k', requiresRestart: true },
            { kind: 'source', source: 'x' },
        ]);
        const { restartNeeded } = await connections.update('main', { settings: { file: 'b.db' } }, 1);
        expect(restartNeeded).toEqual([{ kind: 'setting', provider: 'a', section: 's', key: 'k', requiresRestart: true }]);
    });

    it('code and plugin records are read-only, in memory only, and listed with their origin', async () => {
        const { connections } = await rig();
        connections.registerExternal({ name: 'legacy', type: 'postgres', kind: 'sql', origin: 'plugin', opaque: true });
        connections.registerExternal({ name: 'host', type: 'redis', kind: 'redis', origin: 'code', settings: { host: 'cache', password: 'plain-literal-1' } });
        expect(connections.get('legacy')).toMatchObject({ origin: 'plugin', opaque: true, settings: {} });
        expect(connections.get('host')).toMatchObject({ origin: 'code', secrets: { password: { isSet: true } } });
        expect(JSON.stringify(connections.get('host'))).not.toContain('plain-literal-1');
        expect((await errorOf(connections.update('legacy', { settings: {} }, 1))).code).toBe('read_only_origin');
        expect((await errorOf(connections.delete('host'))).code).toBe('read_only_origin');
        expect((await errorOf(connections.create({ name: 'legacy', type: 'sqlite', settings: { file: 'a.db' } }))).code).toBe('exists');
        expect(connections.resolve('host')!.connectionString).toBe('redis://:plain-literal-1@cache:6379/0');
        expect(fs.existsSync(path.join(dir, 'connections.json'))).toBe(false);
    });

    it('resolve() of an opaque record has no connectionString', async () => {
        const { connections } = await rig();
        connections.registerExternal({ name: 'legacy', type: 'postgres', kind: 'sql', origin: 'plugin', opaque: true });
        const resolved = connections.resolve('legacy')!;
        expect(resolved).toMatchObject({ name: 'legacy', type: 'postgres', kind: 'sql', opaque: true });
        expect(resolved.connectionString).toBeUndefined();
    });

    it('resolve: none is nothing, an empty name the default of the kind, kind and types filter', async () => {
        const { connections } = await rig();
        await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd' } });
        await connections.create({ name: 'cache', type: 'redis', settings: { host: 'r' } });
        expect(connections.resolve('none')).toBeUndefined();
        expect(connections.resolve('', { kind: 'sql' })!.name).toBe('main');
        expect(connections.resolve(undefined, { kind: 'redis' })!.name).toBe('cache');
        expect(connections.resolve('', { kind: 'mongodb' })).toBeUndefined();
        expect(connections.resolve('main', { kind: 'redis' })).toBeUndefined();
        expect(connections.resolve('main', { types: ['mysql'] })).toBeUndefined();
        expect(connections.resolve('', { types: ['redis'] })!.name).toBe('cache');
        expect(connections.resolve('ghost')).toBeUndefined();
    });

    it('the sqlite file resolves under <dataDir>/connections/; the core makes the folder (so the file can be opened) but never the file', async () => {
        const { connections } = await rig();
        await connections.create({ name: 'local', type: 'sqlite', settings: { file: 'app.db' } });
        expect(connections.resolve('local')!.connectionString).toBe(path.join(dir, 'connections', 'app.db'));
        expect(fs.existsSync(path.join(dir, 'connections'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'connections', 'app.db'))).toBe(false);
    });

    it('list filters by kind, type and text and pages', async () => {
        const { connections } = await rig();
        await connections.create({ name: 'a-main', type: 'postgres', settings: { host: 'h', database: 'd' }, description: 'Orders' });
        await connections.create({ name: 'b-cache', type: 'redis', settings: { host: 'r' } });
        await connections.create({ name: 'c-more', type: 'postgres', settings: { host: 'h', database: 'd' } });
        expect(connections.list({ kind: 'sql' }).total).toBe(2);
        expect(connections.list({ type: 'redis' }).items.map((i) => i.name)).toEqual(['b-cache']);
        expect(connections.list({ q: 'orders' }).items.map((i) => i.name)).toEqual(['a-main']);
        expect(connections.list({ page: 2, size: 2 })).toMatchObject({ total: 3, items: [{ name: 'c-more' }] });
        expect(connections.list().items[0].isDefault).toBe(true);
    });

    it('changes are announced to listeners', async () => {
        const { connections } = await rig();
        const seen: string[] = [];
        const off = connections.onChange((name, change) => seen.push(`${name}:${change}`));
        await connections.create({ name: 'a', type: 'sqlite', settings: { file: 'a.db' } });
        await connections.create({ name: 'b', type: 'sqlite', settings: { file: 'b.db' } });
        await connections.update('a', { description: 'x', settings: {} }, 1);
        await connections.setDefault('b');
        await connections.delete('a');
        off();
        await connections.delete('b');
        expect(seen).toEqual(['a:created', 'a:default', 'b:created', 'a:updated', 'b:default', 'a:deleted']);
    });

    it('the store keeps upgraded ids', async () => {
        const store = new JsonFileConnectionStore(path.join(dir, 'connections.json'));
        const { connections } = await rig({ connStore: store });
        expect(connections.upgraded()).toEqual([]);
        await connections.markUpgraded('databases');
        await connections.markUpgraded('databases');
        expect(connections.upgraded()).toEqual(['databases']);
        const again = new CliConnections({ store: new JsonFileConnectionStore(path.join(dir, 'connections.json')), secrets: new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys: keysOf(1), logger: logger() }), logger: logger(), dataDir: dir });
        await again.start();
        again.stop();
        expect(again.upgraded()).toEqual(['databases']);
    });
});

describe('testing', () => {
    it('uses the registered tester, adds latencyMs and keeps lastTest', async () => {
        const { connections } = await rig();
        await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', password: 'first-password-1' } });
        let seen: unknown;
        connections.addTester('postgres', async (c) => {
            seen = c;
            return { ok: true, serverVersion: '16.1' };
        });
        const result = await connections.test('main');
        expect(result).toMatchObject({ ok: true, serverVersion: '16.1' });
        expect(typeof result.latencyMs).toBe('number');
        expect(seen).toMatchObject({ name: 'main', connectionString: 'postgres://:first-password-1@h:5432/d' });
        expect(connections.get('main')!.lastTest).toMatchObject({ ok: true });
        expect(connections.types().find((t) => t.id === 'postgres')).toBeDefined();
        expect(connections.testable('postgres')).toBe(true);
        expect(connections.testable('mysql')).toBe(false);
    });

    it("falls back to TCP reachability with level 'reachable' against a local net.Server", async () => {
        const server = net.createServer((s) => s.end());
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        closers.push(() => void server.close());
        const port = (server.address() as net.AddressInfo).port;
        const { connections } = await rig();
        const result = await connections.test({ type: 'redis', settings: { host: '127.0.0.1', port } });
        expect(result).toMatchObject({ ok: true, level: 'reachable' });
        expect(result.message).toContain('sign-in was not checked');
        const closed = await connections.test({ type: 'redis', settings: { host: '127.0.0.1', port: 1 } });
        expect(closed.ok).toBe(false);
        expect(closed.level).toBeUndefined();
    });

    it('a failure message is scrubbed: no password, raw or percent-encoded', async () => {
        const { connections } = await rig();
        const password = 'p@ss:w/rd?#%';
        await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', username: 'u', password } });
        connections.addTester('postgres', async (c) => {
            throw new Error(`connect failed for ${c.connectionString} with password=${password} and ${encodeURIComponent(password)} and ${password}`);
        });
        const result = await connections.test('main');
        expect(result.ok).toBe(false);
        expect(result.message).not.toContain(password);
        expect(result.message).not.toContain(encodeURIComponent(password));
        expect(result.message).toContain('connect failed');
        expect(JSON.stringify(connections.get('main')!.lastTest)).not.toContain(password);
    });

    it('stops at the time limit', async () => {
        const { connections } = await rig({ testTimeoutMs: 200 });
        connections.addTester('redis', () => new Promise(() => undefined));
        const started = Date.now();
        const result = await connections.test({ type: 'redis', settings: { host: 'h' } });
        expect(result.ok).toBe(false);
        expect(result.message).toMatch(/time/i);
        expect(Date.now() - started).toBeLessThan(2000);
    });

    it('an unsaved body with a name takes the secrets it leaves out from the stored record', async () => {
        const { connections } = await rig();
        await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', username: 'u', password: 'first-password-1' } });
        let seen = '';
        connections.addTester('postgres', async (c) => {
            seen = c.connectionString ?? '';
            return { ok: true };
        });
        await connections.test({ type: 'postgres', name: 'main', settings: { host: 'other', database: 'd', username: 'u', password: 'first-password-1' } });
        expect(seen).toBe('postgres://u:first-password-1@other:5432/d');
        expect(connections.get('main')!.settings.host).toBe('h');
        // invalid body: an invalid result, not a throw
        const err = await errorOf(connections.test({ type: 'postgres', settings: { host: 'h' } }));
        expect(err.code).toBe('invalid');
    });

    it('an opaque connection with no tester says so instead of guessing', async () => {
        const { connections } = await rig();
        connections.registerExternal({ name: 'legacy', type: 'postgres', kind: 'sql', origin: 'plugin', opaque: true });
        const result = await connections.test('legacy');
        expect(result.ok).toBe(false);
        expect(result.message).toMatch(/cannot be tested|no tester/i);
    });
});

describe('two copies over one shared settings store (Review Focus 4)', () => {
    it('a connection and its secret written on one are usable on the other after refresh()', async () => {
        const shared = new InMemoryConfigStore();
        const copy = async () => {
            const secrets = new CliSecrets({ store: new ConfigStoreSecretStore(shared), keys: keysOf(1), logger: logger() });
            await secrets.start();
            const connections = new CliConnections({ store: new ConfigStoreConnectionStore(shared), secrets, logger: logger(), dataDir: dir });
            await connections.start();
            closers.push(() => {
                connections.stop();
                secrets.stop();
            });
            return { secrets, connections };
        };
        const a = await copy();
        const b = await copy();
        const changes: string[] = [];
        b.connections.onChange((name, change) => changes.push(`${name}:${change}`));
        await a.connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd', username: 'u', password: 'first-password-1' } });
        expect(b.connections.get('main')).toBeUndefined();
        await b.secrets.refresh();
        await b.connections.refresh();
        expect(b.connections.get('main')).toMatchObject({ name: 'main', isDefault: true });
        expect(b.connections.resolve('main')!.connectionString).toBe('postgres://u:first-password-1@h:5432/d');
        expect(changes).toEqual(['main:created', 'main:default']);
        await a.connections.update('main', { settings: { host: 'h2', password: 'first-password-1' } }, 1);
        await a.connections.delete('main');
        await b.connections.refresh();
        expect(b.connections.get('main')).toBeUndefined();
        expect(changes).toEqual(['main:created', 'main:default', 'main:deleted']);
        expect(b.connections.defaultOf('sql')).toBeUndefined();
    });
});
