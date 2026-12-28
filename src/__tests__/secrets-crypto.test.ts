/**
 * The secrets envelope: AES-256-GCM, a data key per secret wrapped under the master key, AAD bound to the name and
 * version, previous keys and rewrap, tampering, key parsing. The `crypto` section of the shared vectors fixes the bytes
 * the Python and .NET servers must reproduce.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliSecretRecord } from '@qodalis/cli-server-abstractions';
import { openSecret, rewrapSecret, sealSecret, secretKid, SecretUnreadableError } from '../secrets/secret-crypto';
import { loadSecretKeys, parseSecretKey } from '../secrets/secret-key';
import vectors from './fixtures/2026-12-28-connections-and-secrets-vectors.json';

const crypto_ = vectors.crypto;
const masterKey = Buffer.from(crypto_.masterKey, 'hex');
const previousKey = Buffer.from(crypto_.previousKey, 'hex');
const keys = new Map<string, Buffer>([
    [secretKid(masterKey), masterKey],
    [secretKid(previousKey), previousKey],
]);

/** A random source that hands out the given chunks in order. */
function fixed(...chunks: string[]): (n: number) => Buffer {
    const queue = chunks.map((c) => Buffer.from(c, 'hex'));
    return (n) => {
        const next = queue.shift();
        if (!next || next.length !== n) throw new Error(`unexpected random request of ${n} bytes`);
        return next;
    };
}

const record = (over: Partial<CliSecretRecord> = {}): CliSecretRecord => {
    const sealed = sealSecret('db:password', 3, 'hunter2 hunter2', masterKey);
    return {
        name: 'db:password', owner: null, managed: false, version: 3, createdAt: 'a', updatedAt: 'b', rotatedAt: 'c', ...sealed, ...over,
    };
};

describe('secret crypto', () => {
    it('seals and opens a value', () => {
        const sealed = sealSecret('db:password', 3, 'hunter2 \u00e9\ud83d\ude00', masterKey);
        expect(sealed.kid).toBe(secretKid(masterKey));
        expect(sealed.value).not.toContain('hunter2');
        expect(openSecret({ name: 'db:password', version: 3, ...sealed }, keys)).toBe('hunter2 \u00e9\ud83d\ude00');
    });

    it('the same input with an injected random gives the vector\'s bytes', () => {
        expect(crypto_.records.length).toBeGreaterThanOrEqual(3);
        for (const r of crypto_.records) {
            const random = fixed(r.dataKey, r.wrapIv, r.valueIv);
            const sealed = sealSecret(r.name, r.version, r.plain, Buffer.from(r.masterKey, 'hex'), random);
            expect(sealed).toEqual({ kid: r.kid, wrappedKey: r.wrappedKey, value: r.value });
            // and the stored record opens to the plain text
            expect(openSecret({ name: r.name, version: r.version, kid: r.kid, wrappedKey: r.wrappedKey, value: r.value }, keys)).toBe(r.plain);
        }
        expect(crypto_.records.some((r) => r.plain === '')).toBe(true);
        expect(crypto_.records.some((r) => /[^\x00-\x7f]/.test(r.plain))).toBe(true);
        expect(crypto_.records.some((r) => r.masterKey === crypto_.previousKey)).toBe(true);
    });

    it('a record under a previous key opens and rewrap moves it to the current kid without changing the value field', () => {
        const old = record({ ...sealSecret('db:password', 3, 'old secret', previousKey) });
        expect(old.kid).toBe(secretKid(previousKey));
        const moved = rewrapSecret(old, keys, masterKey);
        expect(moved.kid).toBe(secretKid(masterKey));
        expect(moved.value).toBe(old.value);
        expect(moved.wrappedKey).not.toBe(old.wrappedKey);
        expect(moved.version).toBe(old.version);
        expect(openSecret(moved, keys)).toBe('old secret');
        // the vector: rewrap with injected IV
        const v = crypto_.rewrap;
        const input = crypto_.records.find((r) => r.name === v.name)!;
        const rewrapped = rewrapSecret(
            { ...record(), name: input.name, version: input.version, kid: input.kid, wrappedKey: input.wrappedKey, value: input.value },
            keys, masterKey, fixed(v.iv),
        );
        expect(rewrapped.kid).toBe(v.kid);
        expect(rewrapped.wrappedKey).toBe(v.wrappedKey);
        expect(rewrapped.value).toBe(input.value);
    });

    it('a flipped byte in value or wrappedKey throws tampered', () => {
        const r = record();
        const flip = (text: string): string => {
            const raw = Buffer.from(text, 'base64');
            raw[20] ^= 1;
            return raw.toString('base64');
        };
        for (const bad of [{ value: flip(r.value) }, { wrappedKey: flip(r.wrappedKey) }, { value: 'AAAA' }]) {
            try {
                openSecret({ ...r, ...bad }, keys);
                expect.unreachable();
            } catch (err) {
                expect(err).toBeInstanceOf(SecretUnreadableError);
                expect((err as SecretUnreadableError).reason).toBe('tampered');
            }
        }
    });

    it('an unknown kid throws unknown_key with the kid', () => {
        const other = Buffer.alloc(32, 7);
        const r = record({ ...sealSecret('db:password', 3, 'x', other) });
        try {
            openSecret(r, keys);
            expect.unreachable();
        } catch (err) {
            expect(err).toBeInstanceOf(SecretUnreadableError);
            expect((err as SecretUnreadableError).reason).toBe('unknown_key');
            expect((err as SecretUnreadableError).kid).toBe(secretKid(other));
        }
    });

    it('a record moved to another name does not open', () => {
        const r = record();
        expect(() => openSecret({ ...r, name: 'db:other' }, keys)).toThrow(SecretUnreadableError);
        expect(() => openSecret({ ...r, version: 4 }, keys)).toThrow(SecretUnreadableError);
    });

    it('parseSecretKey accepts base64, base64url and hex of 32 bytes and refuses 31 bytes and a passphrase', () => {
        const key = Buffer.from(Array.from({ length: 32 }, (_, i) => 0xf0 + (i % 16)));
        expect(parseSecretKey(key.toString('hex')).equals(key)).toBe(true);
        expect(parseSecretKey(key.toString('base64')).equals(key)).toBe(true);
        expect(parseSecretKey(key.toString('base64url')).equals(key)).toBe(true);
        expect(parseSecretKey(`  ${key.toString('hex')}\n`).equals(key)).toBe(true);
        expect(() => parseSecretKey(key.subarray(0, 31).toString('base64'))).toThrow();
        expect(() => parseSecretKey(key.subarray(0, 31).toString('hex'))).toThrow();
        expect(() => parseSecretKey('correct horse battery staple')).toThrow();
        expect(() => parseSecretKey('')).toThrow();
    });
});

describe('loadSecretKeys', () => {
    const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-keys-'));
    const hex = (b: number) => Buffer.alloc(32, b).toString('hex');

    it('takes the env key before the key file, the code key and the generated file', () => {
        const d = dir();
        const keyFile = path.join(d, 'k');
        fs.writeFileSync(keyFile, hex(2));
        const env = { QCLI_SECRETS_KEY: hex(1), QCLI_SECRETS_KEY_FILE: keyFile };
        expect(loadSecretKeys({ env, dataDir: d, code: { key: hex(3) }, allowGenerated: true }).current).toEqual(Buffer.alloc(32, 1));
        const second = loadSecretKeys({ env: { QCLI_SECRETS_KEY_FILE: keyFile }, dataDir: d, code: { key: hex(3) }, allowGenerated: true });
        expect(second.source).toBe('file');
        expect(second.current).toEqual(Buffer.alloc(32, 2));
        const third = loadSecretKeys({ env: {}, dataDir: d, code: { key: Buffer.alloc(32, 3) }, allowGenerated: true });
        expect(third.source).toBe('code');
        fs.rmSync(d, { recursive: true });
    });

    it('generates secrets.key (mode 0600) once and reuses it; refuses to when not allowed', () => {
        const d = dir();
        expect(loadSecretKeys({ env: {}, dataDir: d, allowGenerated: false })).toMatchObject({ source: 'none', current: undefined });
        expect(fs.existsSync(path.join(d, 'secrets.key'))).toBe(false);
        const first = loadSecretKeys({ env: {}, dataDir: d, allowGenerated: true });
        expect(first.source).toBe('generated');
        expect(fs.statSync(path.join(d, 'secrets.key')).mode & 0o777).toBe(0o600);
        const again = loadSecretKeys({ env: {}, dataDir: d, allowGenerated: false });
        expect(again.source).toBe('generated');
        expect(again.current).toEqual(first.current);
        fs.rmSync(d, { recursive: true });
    });

    it('a malformed key stops the load; previous keys are listed by kid', () => {
        const d = dir();
        expect(() => loadSecretKeys({ env: { QCLI_SECRETS_KEY: 'nope' }, dataDir: d, allowGenerated: true })).toThrow(/QCLI_SECRETS_KEY/);
        const keys2 = loadSecretKeys({
            env: { QCLI_SECRETS_KEY: hex(1), QCLI_SECRETS_KEY_PREVIOUS: `${hex(2)}, ${hex(3)}` }, dataDir: d, code: { previousKeys: [Buffer.alloc(32, 4)] }, allowGenerated: false,
        });
        expect([...keys2.keys.keys()].sort()).toEqual([1, 2, 3, 4].map((b) => secretKid(Buffer.alloc(32, b))).sort());
        fs.rmSync(d, { recursive: true });
    });
});
