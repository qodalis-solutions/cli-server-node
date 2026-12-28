import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { secretKid } from './secret-crypto';

export type CliSecretKeySource = 'env' | 'file' | 'code' | 'generated' | 'none';

const HEX = /^[0-9a-fA-F]{64}$/;
const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** A master key as base64, base64url or hex of exactly 32 bytes; anything else throws. */
export function parseSecretKey(text: string): Buffer {
    const trimmed = text.trim();
    let key: Buffer | undefined;
    if (HEX.test(trimmed)) key = Buffer.from(trimmed, 'hex');
    else if (BASE64.test(trimmed)) key = Buffer.from(trimmed, 'base64');
    if (!key || key.length !== 32) throw new Error('a secrets key must be base64, base64url or hex of exactly 32 bytes');
    return key;
}

function keyOf(value: string | Buffer): Buffer {
    if (typeof value === 'string') return parseSecretKey(value);
    if (value.length !== 32) throw new Error('a secrets key must be exactly 32 bytes');
    return value;
}

/**
 * Creates `<dataDir>/secrets.key` with a new key (flag `wx`, mode 0600), or reads it when another process created it
 * first. Called on the first write of a vault that has no key.
 */
export function generateSecretKey(dataDir: string): CliSecretKeys {
    const file = path.join(dataDir, 'secrets.key');
    fs.mkdirSync(dataDir, { recursive: true });
    let key: Buffer = crypto.randomBytes(32);
    try {
        fs.writeFileSync(file, `${key.toString('base64')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.chmodSync(file, 0o600);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        key = parseSecretKey(fs.readFileSync(file, 'utf8'));
    }
    return { current: key, source: 'generated', keys: new Map([[secretKid(key), key]]) };
}

export interface CliSecretKeys {
    current?: Buffer;
    source: CliSecretKeySource;
    /** By kid: the current key and the previous ones. */
    keys: Map<string, Buffer>;
}

/**
 * The master keys. Current key, first that is set wins: `QCLI_SECRETS_KEY`, the file `QCLI_SECRETS_KEY_FILE`, the
 * host's `code.key`, `<dataDir>/secrets.key` (created with a new key when `allowGenerated`), else `none`. A key that is
 * set but malformed throws. Previous keys: `QCLI_SECRETS_KEY_PREVIOUS` (comma-separated) and `code.previousKeys`.
 */
export function loadSecretKeys(options: {
    env: NodeJS.ProcessEnv;
    dataDir: string;
    code?: { key?: string | Buffer; previousKeys?: Array<string | Buffer> };
    allowGenerated: boolean;
}): CliSecretKeys {
    const { env, code } = options;
    const keys = new Map<string, Buffer>();
    let current: Buffer | undefined;
    let source: CliSecretKeySource = 'none';
    const envKey = env.QCLI_SECRETS_KEY?.trim();
    const envFile = env.QCLI_SECRETS_KEY_FILE?.trim();
    const generatedFile = path.join(options.dataDir, 'secrets.key');
    if (envKey) {
        try {
            current = parseSecretKey(envKey);
        } catch (err) {
            throw new Error(`QCLI_SECRETS_KEY: ${(err as Error).message}`);
        }
        source = 'env';
    } else if (envFile) {
        let text: string;
        try {
            text = fs.readFileSync(envFile, 'utf8');
        } catch (err) {
            throw new Error(`QCLI_SECRETS_KEY_FILE ${envFile} cannot be read: ${(err as Error).message}`);
        }
        try {
            current = parseSecretKey(text);
        } catch (err) {
            throw new Error(`QCLI_SECRETS_KEY_FILE ${envFile}: ${(err as Error).message}`);
        }
        source = 'file';
    } else if (code?.key !== undefined) {
        current = keyOf(code.key);
        source = 'code';
    } else if (fs.existsSync(generatedFile)) {
        try {
            current = parseSecretKey(fs.readFileSync(generatedFile, 'utf8'));
        } catch (err) {
            throw new Error(`${generatedFile}: ${(err as Error).message}`);
        }
        source = 'generated';
    } else if (options.allowGenerated) {
        current = crypto.randomBytes(32);
        fs.mkdirSync(options.dataDir, { recursive: true });
        fs.writeFileSync(generatedFile, `${current.toString('base64')}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(generatedFile, 0o600);
        source = 'generated';
    }
    if (current) keys.set(secretKid(current), current);
    const previous: Array<string | Buffer> = [
        ...(env.QCLI_SECRETS_KEY_PREVIOUS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
        ...(code?.previousKeys ?? []),
    ];
    for (const value of previous) {
        const key = keyOf(value);
        const kid = secretKid(key);
        if (!keys.has(kid)) keys.set(kid, key);
    }
    return { current, source, keys };
}
