import * as crypto from 'node:crypto';
import { SecretFieldsError } from '@qodalis/cli-server-abstractions';
import { SECRET_WORDS } from './wordlist';

/** Where the generator takes its randomness: tests inject a fixed source, the server uses node:crypto. */
export interface SecretRandom {
    /** `n` random bytes. */
    bytes(n: number): Buffer;
    /** A whole number from 0 up to, not including, `max` (no modulo bias). */
    int(max: number): number;
}

export const defaultSecretRandom: SecretRandom = {
    bytes: (n) => crypto.randomBytes(n),
    int: (max) => (max <= 1 ? 0 : crypto.randomInt(max)),
};

export type SecretGenerateKind = 'password' | 'token' | 'hex' | 'base64' | 'uuid' | 'passphrase';
export const SECRET_GENERATE_KINDS: readonly SecretGenerateKind[] = ['password', 'token', 'hex', 'base64', 'uuid', 'passphrase'];

export interface SecretGenerateOptions {
    kind: SecretGenerateKind;
    /** A password's characters, or the bytes of a token, hex or base64 value. */
    length?: number;
    upper?: boolean;
    lower?: boolean;
    digits?: boolean;
    symbols?: boolean;
    excludeAmbiguous?: boolean;
    /** A passphrase's words (2 to 32, default 5). */
    words?: number;
}

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const SYMBOLS = '!@#$%^&*()-_=+[]{}:,.?';
const AMBIGUOUS = '0O1lI';
const DEFAULT_BYTES = { token: 32, hex: 16, base64: 24 } as const;

const invalid = (field: string, message: string): never => {
    throw new SecretFieldsError({ [field]: message });
};

function whole(options: SecretGenerateOptions, field: 'length' | 'words', fallback: number, min: number, max: number): number {
    const raw = options[field];
    if (raw === undefined) return fallback;
    if (!Number.isInteger(raw) || raw < min || raw > max) return invalid(field, `must be a whole number from ${min} to ${max}`);
    return raw;
}

/** A random value of a kind (spec 1b.3, fixture `generate`): nothing is stored. `entropyBits` is the strength of the choice. */
export function generateSecret(options: SecretGenerateOptions, random: SecretRandom = defaultSecretRandom): { value: string; entropyBits: number } {
    if (!options || typeof options !== 'object') return invalid('kind', `must be one of ${SECRET_GENERATE_KINDS.join(', ')}`);
    for (const flag of ['upper', 'lower', 'digits', 'symbols', 'excludeAmbiguous'] as const) {
        if (options[flag] !== undefined && typeof options[flag] !== 'boolean') invalid(flag, 'must be true or false');
    }
    switch (options.kind) {
        case 'password': {
            const length = whole(options, 'length', 24, 4, 1024);
            const classes: string[] = [];
            for (const [flag, chars] of [['upper', UPPER], ['lower', LOWER], ['digits', DIGITS], ['symbols', SYMBOLS]] as const) {
                if (options[flag] === false) continue;
                classes.push(options.excludeAmbiguous ? [...chars].filter((c) => !AMBIGUOUS.includes(c)).join('') : chars);
            }
            if (!classes.length) return invalid('upper', 'at least one class of characters must be on');
            if (length < classes.length) return invalid('length', `must be at least ${classes.length} for the classes that are on`);
            const pool = classes.join('');
            const out = classes.map((c) => c[random.int(c.length)]);
            while (out.length < length) out.push(pool[random.int(pool.length)]);
            for (let i = length - 1; i > 0; i--) {
                const j = random.int(i + 1);
                [out[i], out[j]] = [out[j], out[i]];
            }
            return { value: out.join(''), entropyBits: Math.floor(length * Math.log2(pool.length)) };
        }
        case 'token':
        case 'hex':
        case 'base64': {
            const length = whole(options, 'length', DEFAULT_BYTES[options.kind], 1, 1024);
            const bytes = random.bytes(length);
            const value = options.kind === 'hex' ? bytes.toString('hex') : options.kind === 'base64' ? bytes.toString('base64') : bytes.toString('base64url');
            return { value, entropyBits: 8 * length };
        }
        case 'uuid': {
            const b = Buffer.from(random.bytes(16));
            b[6] = (b[6] & 0x0f) | 0x40;
            b[8] = (b[8] & 0x3f) | 0x80;
            const h = b.toString('hex');
            return { value: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`, entropyBits: 122 };
        }
        case 'passphrase': {
            const words = whole(options, 'words', 5, 2, 32);
            const out: string[] = [];
            for (let i = 0; i < words; i++) out.push(SECRET_WORDS[random.int(SECRET_WORDS.length)]);
            return { value: out.join('-'), entropyBits: 11 * words };
        }
        default:
            return invalid('kind', `must be one of ${SECRET_GENERATE_KINDS.join(', ')}`);
    }
}
