/**
 * The secrets service: values in memory and on disk, scopes, change events, two copies over one shared settings store,
 * a lost or wrong master key, a corrupt file, redaction and limits.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { InMemoryConfigStore, SecretNoKeyError, SecretScopeError, SecretValueError, type CliPluginLogger } from '@qodalis/cli-server-abstractions';
import { CliSecrets } from '../secrets/cli-secrets';
import { generateSecretKey, loadSecretKeys, type CliSecretKeys } from '../secrets/secret-key';
import { ConfigStoreSecretStore, JsonFileSecretStore } from '../secrets/secret-stores';

const logger = (): CliPluginLogger & { warnings: string[] } => {
    const warnings: string[] = [];
    return { debug() {}, info() {}, warn: (m: string) => void warnings.push(m), error: (m: string) => void warnings.push(m), warnings };
};
const keysOf = (byte: number): CliSecretKeys => loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, byte).toString('hex') }, dataDir: os.tmpdir(), allowGenerated: false });

let dir: string;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-'));
});
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

const make = (opts: Partial<ConstructorParameters<typeof CliSecrets>[0]> = {}) =>
    new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys: keysOf(1), logger: logger(), ...opts });

describe('CliSecrets', () => {
    it('set then getSync and get return the value; list never carries a value field', async () => {
        const s = make();
        await s.start();
        const info = await s.set('db:password', 'p@ss w\u00f6rd', { description: 'the db' });
        expect(info).toMatchObject({ name: 'db:password', owner: null, managed: false, version: 1, readable: true, description: 'the db' });
        expect(s.getSync('db:password')).toBe('p@ss w\u00f6rd');
        expect(await s.get('db:password')).toBe('p@ss w\u00f6rd');
        expect(await s.resolve('secret://db:password')).toBe('p@ss w\u00f6rd');
        expect(s.resolveSync('plain')).toBe('plain');
        expect(s.resolveSync('secret://missing')).toBeUndefined();
        const list = await s.list();
        expect(list.total).toBe(1);
        expect(Object.keys(list.items[0])).not.toContain('value');
        expect(JSON.stringify(list)).not.toContain('p@ss');
        const again = await s.set('db:password', 'changed');
        expect(again.version).toBe(2);
        expect(again.rotatedAt >= info.rotatedAt).toBe(true);
        expect(await s.delete('db:password')).toBe(true);
        expect(await s.delete('db:password')).toBe(false);
        expect(s.getSync('db:password')).toBeUndefined();
        s.stop();
    });

    it('the JSON file is mode 0600 and holds no plain value', async () => {
        const file = path.join(dir, 'secrets.json');
        const s = make();
        await s.start();
        await s.set('token', 'super-secret-value');
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        const text = fs.readFileSync(file, 'utf8');
        expect(text).not.toContain('super-secret-value');
        const parsed = JSON.parse(text);
        expect(parsed.format).toBe(1);
        expect(parsed.items[0]).toMatchObject({ name: 'token', version: 1, owner: null, managed: false });
        expect(parsed.items[0].kid).toHaveLength(16);
        // a new service over the same file reads it back
        s.stop();
        const next = make();
        await next.start();
        expect(next.getSync('token')).toBe('super-secret-value');
        next.stop();
    });

    it('a scoped view cannot read or overwrite another plugin\'s secret and can read a shared one', async () => {
        const s = make();
        await s.start();
        await s.set('shared', 'S');
        await s.set('a:own', 'A', { owner: 'a' });
        const a = s.scoped('a');
        const b = s.scoped('b');
        expect(a.getSync('shared')).toBe('S');
        expect(a.getSync('a:own')).toBe('A');
        expect(b.getSync('a:own')).toBeUndefined();
        expect(await b.get('a:own')).toBeUndefined();
        expect(await b.describe('a:own')).toBeUndefined();
        await expect(b.set('a:own', 'X')).rejects.toBeInstanceOf(SecretScopeError);
        await expect(a.set('shared', 'X')).rejects.toBeInstanceOf(SecretScopeError);
        await expect(b.delete('a:own')).rejects.toBeInstanceOf(SecretScopeError);
        const made = await b.set('b:new', 'B', { owner: 'other' });
        expect(made.owner).toBe('b');
        expect((await b.list()).items.map((i) => i.name).sort()).toEqual(['b:new', 'shared']);
        expect(s.getSync('a:own')).toBe('A');
        s.stop();
    });

    it('managed secrets are listed with managed true', async () => {
        const s = make();
        await s.start();
        await s.set('config:p:key', 'v', { managed: true, owner: 'p' });
        await s.set('plain', 'v');
        const managed = await s.list({ managed: true });
        expect(managed.items.map((i) => i.name)).toEqual(['config:p:key']);
        expect(managed.items[0].managed).toBe(true);
        expect((await s.list({ q: 'PLA' })).items.map((i) => i.name)).toEqual(['plain']);
        expect((await s.list({ owner: 'p' })).total).toBe(1);
        expect((await s.list({ owner: null })).total).toBe(1);
        expect((await s.list({ size: 1, page: 2 })).items).toHaveLength(1);
        await expect(s.set('connection:x', 'v')).rejects.toBeInstanceOf(SecretValueError);
        s.stop();
    });

    it('onChange fires for set and delete', async () => {
        const published: string[] = [];
        const s = make({ publish: (n, c) => void published.push(`${c}:${n}`) });
        await s.start();
        const seen: string[] = [];
        const off = s.onChange((n, c) => void seen.push(`${c}:${n}`));
        await s.set('x', 'v');
        await s.delete('x');
        off();
        await s.set('y', 'v');
        expect(seen).toEqual(['set:x', 'deleted:x']);
        expect(published).toEqual(['set:x', 'deleted:x', 'set:y']);
        s.stop();
    });

    it('a second service on the same ConfigStoreSecretStore sees a write after refresh()', async () => {
        const settings = new InMemoryConfigStore();
        const keys = keysOf(1);
        const one = new CliSecrets({ store: new ConfigStoreSecretStore(settings), keys, logger: logger() });
        const two = new CliSecrets({ store: new ConfigStoreSecretStore(settings), keys, logger: logger() });
        await one.start();
        await two.start();
        const seen: string[] = [];
        two.onChange((n, c) => void seen.push(`${c}:${n}`));
        await one.set('shared:key', 'from one');
        expect(two.getSync('shared:key')).toBeUndefined();
        await two.refresh();
        expect(two.getSync('shared:key')).toBe('from one');
        expect(seen).toEqual(['set:shared:key']);
        await two.set('shared:key', 'from two');
        await one.refresh();
        expect(one.getSync('shared:key')).toBe('from two');
        await one.delete('shared:key');
        await two.refresh();
        expect(two.getSync('shared:key')).toBeUndefined();
        // the stored record is one JSON string per name under qcli.secrets / items
        await one.set('k2', 'v');
        expect(Object.keys((await settings.read('qcli.secrets', 'items')).values)).toEqual(['k2']);
        one.stop();
        two.stop();
    });

    it('two copies writing the same secret at once do not lose a version silently', async () => {
        const settings = new InMemoryConfigStore();
        const keys = keysOf(1);
        const one = new CliSecrets({ store: new ConfigStoreSecretStore(settings), keys, logger: logger() });
        const two = new CliSecrets({ store: new ConfigStoreSecretStore(settings), keys, logger: logger() });
        await one.start();
        await two.start();
        await one.set('k', 'v1');
        // two has not refreshed: its write is based on version 0 and must not overwrite
        await expect(two.set('k', 'v2')).rejects.toMatchObject({ code: 'conflict' });
        await two.refresh();
        await two.set('k', 'v2');
        expect((await settings.read('qcli.secrets', 'items')).values.k).toBeDefined();
        one.stop();
        two.stop();
    });

    it('a shared store with a generated key is not writable and set throws no_key', async () => {
        const keys = loadSecretKeys({ env: {}, dataDir: dir, allowGenerated: true });
        expect(keys.source).toBe('generated');
        const log = logger();
        const s = new CliSecrets({ store: new ConfigStoreSecretStore(new InMemoryConfigStore()), keys, logger: log });
        await s.start();
        expect(s.status().writable).toBe(false);
        expect(log.warnings.join('\n')).toContain('QCLI_SECRETS_KEY');
        await expect(s.set('a', 'b')).rejects.toBeInstanceOf(SecretNoKeyError);
        await expect(s.set('a', 'b')).rejects.toMatchObject({ code: 'no_key' });
        // the same key with a file store is writable
        const local = make({ keys });
        await local.start();
        expect(local.status()).toMatchObject({ writable: true, keySource: 'generated' });
        s.stop();
        local.stop();
    });

    it('a shared store without any key is not writable and writes are refused', async () => {
        const s = make({ store: new ConfigStoreSecretStore(new InMemoryConfigStore()), keys: loadSecretKeys({ env: {}, dataDir: dir, allowGenerated: false }), generateKey: () => generateSecretKey(dir) });
        await s.start();
        expect(s.status()).toMatchObject({ keySource: 'none', writable: false });
        await expect(s.set('a', 'b')).rejects.toBeInstanceOf(SecretNoKeyError);
        expect(fs.existsSync(path.join(dir, 'secrets.key'))).toBe(false);
        s.stop();
        const bare = make({ keys: loadSecretKeys({ env: {}, dataDir: dir, allowGenerated: false }) });
        await bare.start();
        await expect(bare.set('a', 'b')).rejects.toBeInstanceOf(SecretNoKeyError);
        bare.stop();
    });

    it('the key file is created on the first write, not at start', async () => {
        const log = logger();
        const keyFile = path.join(dir, 'secrets.key');
        const s = make({ keys: loadSecretKeys({ env: {}, dataDir: dir, allowGenerated: false }), generateKey: () => generateSecretKey(dir), logger: log });
        await s.start();
        expect(fs.existsSync(keyFile)).toBe(false);
        expect(s.status()).toMatchObject({ keySource: 'none', writable: true, kid: undefined });
        expect(log.warnings).toEqual([]);
        await s.set('a', 'value one');
        expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
        expect(s.status()).toMatchObject({ keySource: 'generated', writable: true });
        expect(s.status().kid).toHaveLength(16);
        expect(log.warnings.filter((w) => w.includes('generated'))).toHaveLength(1);
        const kid = s.status().kid;
        await s.set('b', 'value two');
        expect(s.status().kid).toBe(kid);
        expect(log.warnings.filter((w) => w.includes('generated'))).toHaveLength(1);
        s.stop();
        // a later start finds the file
        const next = make({ keys: loadSecretKeys({ env: {}, dataDir: dir, allowGenerated: false }), generateKey: () => generateSecretKey(dir) });
        await next.start();
        expect(next.getSync('a')).toBe('value one');
        expect(next.status().keySource).toBe('generated');
        next.stop();
    });

    it('generateSecretKey reads the file when another process created it first', () => {
        const first = generateSecretKey(dir);
        const second = generateSecretKey(dir);
        expect(second.current).toEqual(first.current);
        expect(second.source).toBe('generated');
        expect(fs.readdirSync(dir)).toEqual(['secrets.key']);
    });

    it('a scoped view never sees, creates or overwrites managed secrets, and cannot use reserved names', async () => {
        const s = make();
        await s.start();
        await s.set('config:p:k', 'managed-value', { managed: true, owner: null });
        await s.set('connection:c:password', 'conn-value', { managed: true, owner: 'p' });
        await s.set('shared', 'S');
        const p = s.scoped('p');
        const q = s.scoped('q');
        expect(p.getSync('config:p:k')).toBeUndefined();
        expect(q.getSync('config:p:k')).toBeUndefined();
        expect(p.getSync('connection:c:password')).toBe('conn-value'); // its own managed secret
        expect(q.getSync('connection:c:password')).toBeUndefined();
        expect(await p.resolve('secret://config:p:k')).toBeUndefined();
        expect(q.resolveSync('secret://connection:c:password')).toBeUndefined();
        expect(await p.describe('config:p:k')).toBeUndefined();
        expect((await p.list()).items.map((i) => i.name)).toEqual(['connection:c:password', 'shared']);
        expect((await q.list()).items.map((i) => i.name)).toEqual(['shared']);
        await expect(p.set('config:p:new', 'x', { managed: true })).rejects.toBeInstanceOf(SecretValueError);
        await expect(p.set('connection:p:new', 'x')).rejects.toBeInstanceOf(SecretValueError);
        await expect(p.set('connection:c:password', 'x')).rejects.toBeInstanceOf(SecretScopeError);
        await expect(p.set('config:p:k', 'x')).rejects.toBeInstanceOf(SecretScopeError);
        await expect(p.delete('connection:c:password')).rejects.toBeInstanceOf(SecretScopeError);
        const own = await p.set('own', 'mine', { managed: true });
        expect(own.managed).toBe(false);
        const seen: string[] = [];
        p.onChange((n) => void seen.push(n));
        await s.set('config:p:k', 'again', { managed: true });
        await s.set('shared', 'S2');
        await s.set('connection:c:password', 'again', { managed: true });
        expect(seen).toEqual(['shared', 'connection:c:password']);
        expect(s.getSync('config:p:k')).toBe('again');
        s.stop();
    });

    it('starting with a different key lists the secret as unreadable, keeps the record bytes, getSync is undefined', async () => {
        const file = path.join(dir, 'secrets.json');
        const first = make();
        await first.start();
        await first.set('db:password', 'right key value');
        first.stop();
        const before = fs.readFileSync(file, 'utf8');
        const log = logger();
        const second = new CliSecrets({ store: new JsonFileSecretStore(file), keys: keysOf(2), logger: log });
        await second.start();
        expect(second.getSync('db:password')).toBeUndefined();
        expect(await second.get('db:password')).toBeUndefined();
        const kidNeeded = JSON.parse(before).items[0].kid;
        const list = await second.list();
        expect(list.items[0]).toMatchObject({ name: 'db:password', readable: false, kid: kidNeeded });
        expect(second.status()).toMatchObject({ unreadable: 1, writable: true });
        expect(log.warnings.join('\n')).toContain(kidNeeded);
        expect(log.warnings.join('\n')).not.toContain('right key value');
        expect(fs.readFileSync(file, 'utf8')).toBe(before);
        // other secrets still work and the unreadable record stays as it was
        await second.set('other', 'fine');
        expect(second.getSync('other')).toBe('fine');
        const kept = JSON.parse(fs.readFileSync(file, 'utf8')).items.find((i: { name: string }) => i.name === 'db:password');
        expect(kept).toEqual(JSON.parse(before).items[0]);
        second.stop();
        // with the key back it reads again
        const third = make();
        await third.start();
        expect(third.getSync('db:password')).toBe('right key value');
        third.stop();
    });

    it('a previous key reads the record and rekey wraps it under the current key', async () => {
        const file = path.join(dir, 'secrets.json');
        const old = make();
        await old.start();
        await old.set('k', 'value');
        old.stop();
        const rotated = new CliSecrets({
            store: new JsonFileSecretStore(file),
            keys: loadSecretKeys({
                env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 9).toString('hex'), QCLI_SECRETS_KEY_PREVIOUS: Buffer.alloc(32, 1).toString('hex') },
                dataDir: dir, allowGenerated: false,
            }),
            logger: logger(),
        });
        await rotated.start();
        expect(rotated.getSync('k')).toBe('value');
        expect(rotated.status()).toMatchObject({ needsRekey: 1, unreadable: 0 });
        expect(rotated.status().previousKids).toHaveLength(1);
        const stored = JSON.parse(fs.readFileSync(file, 'utf8')).items[0];
        expect(await rotated.rekey()).toEqual({ rewrapped: 1, unreadable: 0 });
        const after = JSON.parse(fs.readFileSync(file, 'utf8')).items[0];
        expect(after.kid).toBe(rotated.status().kid);
        expect(after.value).toBe(stored.value);
        expect(after.version).toBe(stored.version);
        expect(rotated.status().needsRekey).toBe(0);
        rotated.stop();
    });

    it('a corrupt secrets.json is moved aside and the service starts empty', async () => {
        const file = path.join(dir, 'secrets.json');
        fs.writeFileSync(file, '{ not json');
        const log = logger();
        const s = new CliSecrets({ store: new JsonFileSecretStore(file, log), keys: keysOf(1), logger: log });
        await s.start();
        expect((await s.list()).total).toBe(0);
        const moved = fs.readdirSync(dir).filter((f) => f.startsWith('secrets.json.corrupt'));
        expect(moved).toHaveLength(1);
        expect(fs.readFileSync(path.join(dir, moved[0]), 'utf8')).toBe('{ not json');
        expect(log.warnings.join('\n')).toContain('corrupt');
        await s.set('a', 'b');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).items).toHaveLength(1);
        s.stop();
    });

    it('values of 8+ characters are passed to redact, shorter are not', async () => {
        const redacted: string[] = [];
        const s = make({ redact: (v) => void redacted.push(v) });
        await s.start();
        await s.set('long', '12345678');
        await s.set('short', '1234567');
        expect(redacted).toEqual(['12345678']);
        s.stop();
        // values already stored are passed at start
        const again: string[] = [];
        const next = make({ redact: (v) => void again.push(v) });
        await next.start();
        expect(again).toEqual(['12345678']);
        next.stop();
    });

    it('a value over 64 KiB is refused', async () => {
        const s = make();
        await s.start();
        await s.set('max', 'x'.repeat(65536));
        await expect(s.set('big', 'x'.repeat(65537))).rejects.toBeInstanceOf(SecretValueError);
        // bytes, not characters
        await expect(s.set('big2', '\u00e9'.repeat(32769))).rejects.toBeInstanceOf(SecretValueError);
        await expect(s.set('bad name', 'v')).rejects.toBeInstanceOf(SecretValueError);
        await expect(s.set('', 'v')).rejects.toBeInstanceOf(SecretValueError);
        expect(s.getSync('big')).toBeUndefined();
        s.stop();
    });

    it('the refresh timer of a shared store is unref\'d and stop() clears it', async () => {
        vi.useFakeTimers();
        try {
            const s = new CliSecrets({ store: new ConfigStoreSecretStore(new InMemoryConfigStore()), keys: keysOf(1), logger: logger(), refreshMs: 1000 });
            const spy = vi.spyOn(s, 'refresh');
            await s.start();
            await vi.advanceTimersByTimeAsync(3100);
            expect(spy).toHaveBeenCalledTimes(3);
            s.stop();
            await vi.advanceTimersByTimeAsync(3000);
            expect(spy).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
        }
    });
});
