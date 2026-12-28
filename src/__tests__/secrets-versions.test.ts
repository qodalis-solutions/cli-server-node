/**
 * The secrets service, second round: typed secrets, versions and restore, keepVersions, a store written by the first round,
 * rekey over the history, an unreadable history entry, and no value in anything the service lets out.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    SecretFieldsError,
    SecretNotFoundError,
    SecretTooLargeError,
    SecretTypeChangeError,
    SecretVersionConflictError,
    type CliPluginLogger,
    type CliSecretRecord,
} from '@qodalis/cli-server-abstractions';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys, type CliSecretKeys } from '../secrets/secret-key';
import { sealSecret } from '../secrets/secret-crypto';
import { JsonFileSecretStore } from '../secrets/secret-stores';

const logger = (): CliPluginLogger => ({ debug() {}, info() {}, warn() {}, error() {} });
const keysOf = (byte: number, previous?: number): CliSecretKeys =>
    loadSecretKeys({
        env: { QCLI_SECRETS_KEY: Buffer.alloc(32, byte).toString('hex'), ...(previous !== undefined ? { QCLI_SECRETS_KEY_PREVIOUS: Buffer.alloc(32, previous).toString('hex') } : {}) },
        dataDir: os.tmpdir(),
        allowGenerated: false,
    });

let dir: string;
let file: string;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-v-'));
    file = path.join(dir, 'secrets.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const make = (opts: Partial<ConstructorParameters<typeof CliSecrets>[0]> = {}) => new CliSecrets({ store: new JsonFileSecretStore(file), keys: keysOf(1), logger: logger(), ...opts });
const stored = (): { format: number; items: Array<Record<string, any>> } => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('typed secrets', () => {
    it('a login keeps its field names in the record, its password is the default value and a field is read with #', async () => {
        const s = make();
        await s.start();
        const info = await s.put('prod/db', { type: 'login', fields: { username: 'ann', password: 'hunter2-hunter2', url: 'https://db.test' } });
        expect(info).toMatchObject({ name: 'prod/db', type: 'login', fields: ['username', 'password', 'url'], version: 1, readable: true });
        expect(s.getSync('prod/db')).toBe('hunter2-hunter2');
        expect(s.getSync('prod/db', 'username')).toBe('ann');
        expect(s.resolveSync('secret://prod/db#url')).toBe('https://db.test');
        expect(s.resolveSync('secret://prod/db#nope')).toBeUndefined();
        expect(s.resolveSync('secret://prod/db')).toBe('hunter2-hunter2');
        expect(await s.resolve('secret://prod/db#username')).toBe('ann');
        const text = fs.readFileSync(file, 'utf8');
        expect(text).not.toContain('hunter2');
        expect(text).not.toContain('ann');
        expect(stored().items[0]).toMatchObject({ format: 2, type: 'login', fields: ['username', 'password', 'url'] });
        s.stop();
    });

    it('a json secret is read by dot path, a keyvalue by key, a file and a certificate carry their public part', async () => {
        const s = make();
        await s.start();
        await s.put('cfg/app', { type: 'json', fields: { $: { smtp: { user: 'u', port: 587 }, list: [1, 'x'] } } });
        expect(s.resolveSync('secret://cfg/app#smtp.user')).toBe('u');
        expect(s.resolveSync('secret://cfg/app#smtp.port')).toBe('587');
        expect(s.resolveSync('secret://cfg/app#list.1')).toBe('x');
        expect(s.getSync('cfg/app')).toBe('{"smtp":{"user":"u","port":587},"list":[1,"x"]}');
        expect((await s.describe('cfg/app'))!.fields).toEqual(['smtp', 'list']);
        await s.put('env/prod', { type: 'keyvalue', fields: { A: '1', 'b.c': '2' } });
        expect(s.resolveSync('secret://env/prod#b.c')).toBe('2');
        const file1 = await s.put('files/hello', { type: 'file', fields: { content: 'aGVsbG8=', fileName: 'hello.txt', contentType: 'text/plain' } });
        expect(file1.file).toEqual({ fileName: 'hello.txt', contentType: 'text/plain', size: 5 });
        expect(s.resolveSync('secret://files/hello#content')).toBe('aGVsbG8=');
        const certs = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8')).secretFields.certificates;
        const cert = await s.put('tls/site', { type: 'certificate', fields: { certificate: certs.a.certificate, privateKey: certs.a.privateKey } });
        expect(cert.certificate).toMatchObject({ subject: 'C=SE, O=Qodalis, CN=vault.example.test', fingerprint256: expect.stringMatching(/^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/) });
        // the parsed part is in the record in the clear, the key is not
        expect(fs.readFileSync(file, 'utf8')).not.toContain('PRIVATE KEY');
        expect(stored().items.find((i) => i.name === 'tls/site')!.certificate.subject).toBe('C=SE, O=Qodalis, CN=vault.example.test');
        s.stop();
    });

    it('an update changes the fields it names, keeps the others and removes a field set to null', async () => {
        const s = make();
        await s.start();
        await s.put('l', { type: 'login', fields: { username: 'ann', password: 'one-one-one' } });
        const v2 = await s.put('l', { fields: { password: 'two-two-two' } });
        expect(v2.version).toBe(2);
        expect(s.getSync('l', 'username')).toBe('ann');
        expect(s.getSync('l')).toBe('two-two-two');
        const v3 = await s.put('l', { fields: { username: null } });
        expect(v3).toMatchObject({ version: 3, fields: ['password'] });
        expect(s.getSync('l', 'username')).toBeUndefined();
        await expect(s.put('l', { fields: { password: null } })).rejects.toBeInstanceOf(SecretFieldsError);
        expect(s.getSync('l')).toBe('two-two-two');
        s.stop();
    });

    it('a type cannot change, a stale expectedVersion conflicts, a value over the limit is too large, bad fields name the field', async () => {
        const s = make();
        await s.start();
        await s.put('l', { type: 'login', fields: { password: 'abc-abc-abc' } });
        await expect(s.put('l', { type: 'text', value: 'x' })).rejects.toBeInstanceOf(SecretTypeChangeError);
        await expect(s.set('l', 'x')).rejects.toBeInstanceOf(SecretTypeChangeError);
        await expect(s.put('l', { fields: { password: 'new-new-new' }, expectedVersion: 7 })).rejects.toBeInstanceOf(SecretVersionConflictError);
        expect(s.getSync('l')).toBe('abc-abc-abc');
        await expect(s.put('big', { type: 'text', value: 'a'.repeat(65537) })).rejects.toBeInstanceOf(SecretTooLargeError);
        await expect(s.put('bad', { type: 'login', fields: { token: 'x' } })).rejects.toMatchObject({ fields: { token: expect.any(String) } });
        await expect(s.put('new/one', { description: 'no content on a new secret' })).rejects.toMatchObject({ code: 'invalid' });
        await expect(s.put('status', { value: 'x' })).rejects.toMatchObject({ code: 'invalid' });
        await expect(s.put('a/-/b', { value: 'x' })).rejects.toMatchObject({ code: 'invalid' });
        s.stop();
    });
});

describe('versions', () => {
    it('a change of the value makes version n+1 and moves the replaced envelope to the history; a metadata change or the same value make none', async () => {
        const s = make();
        await s.start();
        await s.set('k', 'value-one-one');
        const before = stored().items[0];
        expect(before.history ?? []).toEqual([]);
        const meta = await s.put('k', { description: 'about k' });
        expect(meta).toMatchObject({ version: 1, description: 'about k' });
        expect((await s.put('k', { value: 'value-one-one' })).version).toBe(1);
        expect((await s.set('k', 'value-one-one')).version).toBe(1);
        const v2 = await s.put('k', { value: 'value-two-two', comment: 'rotated by hand', by: 'ann' });
        expect(v2.version).toBe(2);
        const after = stored().items[0];
        expect(after.history).toHaveLength(1);
        expect(after.history[0]).toMatchObject({ version: 1, kid: before.kid, wrappedKey: before.wrappedKey, value: before.value, fields: [] });
        expect(JSON.stringify(after)).not.toContain('value-one-one');
        s.stop();
    });

    it('keeps at most keepVersions, newest first; 0 keeps none', async () => {
        const s = make({ keepVersions: () => 3 });
        await s.start();
        for (let i = 1; i <= 7; i++) await s.set('k', `value-number-${i}`);
        const history = stored().items[0].history;
        expect(history.map((h: { version: number }) => h.version)).toEqual([6, 5, 4]);
        expect((await s.versions('k')).items.map((v) => v.version)).toEqual([7, 6, 5, 4]);
        s.stop();
        fs.rmSync(file);
        const none = make({ keepVersions: () => 0 });
        await none.start();
        await none.set('k', 'value-number-1');
        await none.set('k', 'value-number-2');
        expect(stored().items[0].history ?? []).toEqual([]);
        expect((await none.versions('k')).items.map((v) => v.version)).toEqual([2]);
        none.stop();
    });

    it('the default is 10 and a value outside 0 to 50 is clamped', async () => {
        const s = make();
        await s.start();
        for (let i = 1; i <= 14; i++) await s.set('k', `value-number-${i}`);
        expect(stored().items[0].history).toHaveLength(10);
        s.stop();
        fs.rmSync(file);
        const big = make({ keepVersions: () => 500 });
        await big.start();
        for (let i = 1; i <= 55; i++) await big.set('k', `value-number-${i}`);
        expect(stored().items[0].history).toHaveLength(50);
        big.stop();
    });

    it('lists who and when, which version is current, the fields and which fields changed; never a value', async () => {
        const s = make();
        await s.start();
        await s.put('l', { type: 'login', fields: { username: 'ann', password: 'pass-pass-pass' }, by: 'ann', comment: 'first' });
        await s.put('l', { fields: { password: 'pass-pass-two' }, by: 'bob' });
        await s.put('l', { fields: { url: 'https://x.test' }, by: 'bob', comment: 'added a url' });
        const { items, total } = await s.versions('l');
        expect(total).toBe(3);
        expect(items).toMatchObject([
            { version: 3, current: true, createdBy: 'bob', comment: 'added a url', fields: ['username', 'password', 'url'], changedFields: ['url'], readable: true },
            { version: 2, current: false, createdBy: 'bob', fields: ['username', 'password'], changedFields: ['password'] },
            { version: 1, current: false, createdBy: 'ann', comment: 'first', fields: ['username', 'password'], changedFields: ['username', 'password'] },
        ]);
        expect(items.every((v) => typeof v.createdAt === 'string')).toBe(true);
        expect(JSON.stringify(items)).not.toContain('pass-pass');
        expect(JSON.stringify(items)).not.toContain('https://x.test');
        expect((await s.versions('l', { page: 2, size: 2 })).items.map((v) => v.version)).toEqual([1]);
        s.stop();
    });

    it('reveals an old version and restores it as a new version with a comment', async () => {
        const s = make();
        await s.start();
        await s.put('l', { type: 'login', fields: { username: 'ann', password: 'old-old-old' } });
        await s.put('l', { fields: { password: 'new-new-new' } });
        expect(await s.revealVersion('l', 1)).toBe('old-old-old');
        expect(await s.revealVersion('l', 1, 'username')).toBe('ann');
        expect(await s.revealVersion('l', 2)).toBe('new-new-new');
        const restored = await s.restore('l', 1, { by: 'cid' });
        expect(restored.version).toBe(3);
        expect(s.getSync('l')).toBe('old-old-old');
        const top = (await s.versions('l')).items[0];
        expect(top).toMatchObject({ version: 3, current: true, createdBy: 'cid', comment: 'restored from v1' });
        await expect(s.revealVersion('l', 9)).rejects.toBeInstanceOf(SecretNotFoundError);
        await expect(s.restore('l', 9)).rejects.toBeInstanceOf(SecretNotFoundError);
        // restoring what is already current makes no version
        expect((await s.restore('l', 3)).version).toBe(3);
        s.stop();
    });

    it('deletes a version from the history but not the current one', async () => {
        const s = make();
        await s.start();
        for (let i = 1; i <= 3; i++) await s.set('k', `value-number-${i}`);
        await s.deleteVersion('k', 2);
        expect((await s.versions('k')).items.map((v) => v.version)).toEqual([3, 1]);
        await expect(s.deleteVersion('k', 3)).rejects.toMatchObject({ code: 'invalid' });
        await expect(s.deleteVersion('k', 2)).rejects.toBeInstanceOf(SecretNotFoundError);
        expect(s.getSync('k')).toBe('value-number-3');
        s.stop();
    });

    it('an unreadable history entry is listed as such, can be deleted and never blocks the current value', async () => {
        const s = make();
        await s.start();
        for (let i = 1; i <= 3; i++) await s.set('k', `value-number-${i}`);
        s.stop();
        const data = stored();
        data.items[0].history[0].value = Buffer.alloc(40, 7).toString('base64');
        fs.writeFileSync(file, JSON.stringify(data));
        const again = make();
        await again.start();
        expect(again.getSync('k')).toBe('value-number-3');
        const listed = (await again.versions('k')).items;
        expect(listed.map((v) => [v.version, v.readable])).toEqual([[3, true], [2, false], [1, true]]);
        await expect(again.revealVersion('k', 2)).rejects.toMatchObject({ code: 'tampered' });
        await again.deleteVersion('k', 2);
        expect((await again.versions('k')).items.map((v) => v.version)).toEqual([3, 1]);
        again.stop();
    });

    it('rekey wraps the data keys of the history under the current key too', async () => {
        const first = make();
        await first.start();
        await first.set('k', 'value-number-1');
        await first.set('k', 'value-number-2');
        first.stop();
        const rotated = make({ keys: keysOf(2, 1) });
        await rotated.start();
        expect(rotated.status().needsRekey).toBe(1);
        expect(await rotated.rekey()).toEqual({ rewrapped: 1, unreadable: 0 });
        const record = stored().items[0];
        expect(record.kid).toBe(rotated.status().kid);
        expect(record.history[0].kid).toBe(rotated.status().kid);
        rotated.stop();
        const only = make({ keys: keysOf(2) });
        await only.start();
        expect(only.getSync('k')).toBe('value-number-2');
        expect(await only.revealVersion('k', 1)).toBe('value-number-1');
        only.stop();
    });
});

describe('a store written by the first round', () => {
    function firstRound(): CliSecretRecord {
        const sealed = sealSecret('db:password', 3, 'old-first-round', Buffer.alloc(32, 1));
        return { name: 'db:password', description: 'the db', owner: null, managed: false, version: 3, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', rotatedAt: '2026-12-02T00:00:00.000Z', ...sealed };
    }

    it('loads unchanged, reads as a text secret, and is rewritten in the new shape only on its first change', async () => {
        const record = firstRound();
        fs.writeFileSync(file, JSON.stringify({ format: 1, items: [record] }, null, 2));
        const bytes = fs.readFileSync(file, 'utf8');
        const s = make();
        await s.start();
        expect(s.getSync('db:password')).toBe('old-first-round');
        expect(await s.describe('db:password')).toMatchObject({ type: 'text', fields: [], version: 3, readable: true });
        await s.list();
        await s.put('db:password', { description: 'the db' });
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        await s.put('db:password', { description: 'the production db' });
        const afterMeta = stored().items[0];
        expect(afterMeta).toMatchObject({ version: 3, description: 'the production db', format: 2 });
        const changed = await s.set('db:password', 'a-new-value-now');
        expect(changed.version).toBe(4);
        expect(stored().items[0]).toMatchObject({ format: 2, type: 'text', version: 4 });
        expect(stored().items[0].history).toHaveLength(1);
        expect(await s.revealVersion('db:password', 3)).toBe('old-first-round');
        s.stop();
    });
});

describe('no value leaves the service', () => {
    it('not in a list, an info, a version list, an error message or the logs', async () => {
        const messages: string[] = [];
        const s = make({ logger: { debug: (m) => void messages.push(String(m)), info: (m) => void messages.push(String(m)), warn: (m) => void messages.push(String(m)), error: (m) => void messages.push(String(m)) } as CliPluginLogger });
        await s.start();
        const secretValue = 'zx9-top-secret-value-zx9';
        const out: unknown[] = [];
        out.push(await s.put('a/b', { type: 'login', fields: { username: 'name-visible-user', password: secretValue } }));
        out.push(await s.put('a/b', { fields: { password: `${secretValue}-2` } }));
        out.push(await s.list());
        out.push(await s.versions('a/b'));
        out.push(await s.describe('a/b'));
        const errors: string[] = [];
        for (const attempt of [() => s.put('a/b', { type: 'text', value: secretValue }), () => s.put('a/b', { fields: { token: secretValue } }), () => s.put('x', { type: 'login', fields: { password: 5 as never } }), () => s.restore('a/b', 99)]) {
            try {
                await attempt();
            } catch (err) {
                errors.push(`${(err as Error).message} ${JSON.stringify((err as { fields?: unknown }).fields ?? {})}`);
            }
        }
        const everything = JSON.stringify(out) + errors.join('\n') + messages.join('\n');
        expect(everything).not.toContain(secretValue);
        // user names are not secret, so a list may show a field's name but never any value
        expect(JSON.stringify(out)).not.toContain('name-visible-user');
        s.stop();
    });
});
