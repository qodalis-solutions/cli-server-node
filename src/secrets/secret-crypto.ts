import * as crypto from 'node:crypto';
import { SecretUnreadableError, type QdSecretRecord } from '@qodalis/server-abstractions';

export { SecretUnreadableError };

/** Random bytes; tests inject a fixed one. Draw order of {@link sealSecret}: data key (32), wrap IV (12), value IV (12). */
export type SecretRandom = (n: number) => Buffer;

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The key's id: the first 16 hex characters of its SHA-256. */
export function secretKid(key: Buffer): string {
    return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * FROZEN (never rename): these prefixes are the AES-GCM additional authenticated data of every secret stored by 3.0.0.
 * Changing a byte makes every stored secret undecryptable. They keep the product's old name on purpose; the rename
 * check (scripts/check-names.allow) allows them.
 */
const WRAP_AAD_PREFIX = 'qcli-secret-key:';
const VALUE_AAD_PREFIX = 'qcli-secret:';
const wrapAad = (name: string): Buffer => Buffer.from(`${WRAP_AAD_PREFIX}${name}`, 'utf8');
const valueAad = (name: string, version: number): Buffer => Buffer.from(`${VALUE_AAD_PREFIX}${name}:${version}`, 'utf8');

/** AES-256-GCM to `base64(iv12 | ciphertext | tag16)`. */
function encrypt(plain: Buffer, key: Buffer, aad: Buffer, iv: Buffer): string {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64');
}

/** The reverse; undefined when the text is malformed or fails authentication. */
function decrypt(text: string, key: Buffer, aad: Buffer): Buffer | undefined {
    const raw = Buffer.from(text, 'base64');
    if (raw.length < IV_BYTES + TAG_BYTES) return undefined;
    try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES));
        decipher.setAAD(aad);
        decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
        return Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]);
    } catch {
        return undefined;
    }
}

/** Seals a value: a random data key wrapped under the master key, the value under the data key. `name` is the record's key (`name@environment` for an environment record). */
export function sealSecret(
    name: string,
    version: number,
    value: string,
    masterKey: Buffer,
    random: SecretRandom = crypto.randomBytes,
): { kid: string; wrappedKey: string; value: string } {
    const dataKey = random(32);
    const wrappedKey = encrypt(dataKey, masterKey, wrapAad(name), random(IV_BYTES));
    return { kid: secretKid(masterKey), wrappedKey, value: encrypt(Buffer.from(value, 'utf8'), dataKey, valueAad(name, version), random(IV_BYTES)) };
}

type Sealed = Pick<QdSecretRecord, 'name' | 'version' | 'kid' | 'wrappedKey' | 'value'> & { environment?: string };

/** The name in the AAD of a record: its key, so an environment record never opens as the base or as another environment (spec 1b.6). */
const aadName = (record: Sealed): string => (record.environment ? `${record.name}@${record.environment}` : record.name);

/** The data key of a record; throws {@link SecretUnreadableError}. */
function unwrap(record: Sealed, keys: ReadonlyMap<string, Buffer>): Buffer {
    const master = keys.get(record.kid);
    if (!master) throw new SecretUnreadableError('unknown_key', record.kid);
    const dataKey = decrypt(record.wrappedKey, master, wrapAad(aadName(record)));
    if (!dataKey || dataKey.length !== 32) throw new SecretUnreadableError('tampered', record.kid);
    return dataKey;
}

/** Opens a record with the keys known (by kid); throws {@link SecretUnreadableError}. */
export function openSecret(record: Sealed, keys: ReadonlyMap<string, Buffer>): string {
    const dataKey = unwrap(record, keys);
    const plain = decrypt(record.value, dataKey, valueAad(aadName(record), record.version));
    if (!plain) throw new SecretUnreadableError('tampered', record.kid);
    return plain.toString('utf8');
}

/** Wraps the record's data key under the current master key; the `value` field is not touched. Draws one IV (12 bytes). */
export function rewrapSecret(
    record: QdSecretRecord,
    keys: ReadonlyMap<string, Buffer>,
    masterKey: Buffer,
    random: SecretRandom = crypto.randomBytes,
): QdSecretRecord {
    const dataKey = unwrap(record, keys);
    return { ...record, kid: secretKid(masterKey), wrappedKey: encrypt(dataKey, masterKey, wrapAad(aadName(record)), random(IV_BYTES)) };
}
