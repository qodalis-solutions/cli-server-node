import { createCipheriv, createDecipheriv, pbkdf2, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { CliSecretError, isValidSecretName } from '@qodalis/cli-server-abstractions';

/** Import (`.env` and JSON files) and the encrypted export file of the vault (spec 1b.7). Pure: nothing here reads or writes the vault. */

export const SECRET_EXPORT_FORMAT = 1;
export const SECRET_EXPORT_KDF = 'pbkdf2-sha256';
export const SECRET_EXPORT_ITERATIONS = 600_000;
export const SECRET_EXPORT_MIN_PASSPHRASE = 12;
export const SECRET_EXPORT_CONTENT_TYPE = 'application/vnd.qcli.secrets';
/** The most an import body or an export file may hold, in characters. */
export const SECRET_TRANSFER_MAX_CHARS = 1_000_000;

export interface ParsedEntries {
    entries: Array<{ key: string; value: string; line: number }>;
    errors: Array<{ line: number; reason: string }>;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };

/**
 * `.env` text: `KEY=value` per line; an `export ` prefix, blank lines and `#` comments are skipped; a value may be in double quotes (the
 * escapes `\n \r \t \" \\`), in single quotes (literal) or bare (an inline ` #` comment ends it, the value is trimmed). A key that comes
 * again replaces the earlier value (at the place of the first). A line that is none of these is an error with its line number, never its text.
 */
export function parseEnv(content: string): ParsedEntries {
    const entries: ParsedEntries['entries'] = [];
    const errors: ParsedEntries['errors'] = [];
    const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
    lines.forEach((raw, index) => {
        const line = index + 1;
        let s = raw.trim();
        if (s === '' || s.startsWith('#')) return;
        if (/^export\s/.test(s)) s = s.slice(6).trimStart();
        const eq = s.indexOf('=');
        if (eq < 1) return void errors.push({ line, reason: 'not KEY=value' });
        const key = s.slice(0, eq).trim();
        if (!ENV_KEY.test(key)) return void errors.push({ line, reason: 'invalid key' });
        const rest = s.slice(eq + 1).trimStart();
        let value: string;
        if (rest.startsWith('"') || rest.startsWith("'")) {
            const quote = rest[0];
            let out = '';
            let i = 1;
            let closed = false;
            for (; i < rest.length; i++) {
                const c = rest[i];
                if (quote === '"' && c === '\\' && i + 1 < rest.length) {
                    const next = rest[i + 1];
                    out += ESCAPES[next] ?? `\\${next}`;
                    i++;
                } else if (c === quote) {
                    closed = true;
                    break;
                } else out += c;
            }
            if (!closed) return void errors.push({ line, reason: 'unterminated quote' });
            const after = rest.slice(i + 1).trim();
            if (after !== '' && !after.startsWith('#')) return void errors.push({ line, reason: 'text after the closing quote' });
            value = out;
        } else {
            const hash = rest.search(/\s#/);
            value = (hash < 0 ? rest : rest.slice(0, hash)).trim();
        }
        const existing = entries.find((e) => e.key === key);
        if (existing) {
            existing.value = value;
            existing.line = line;
        } else entries.push({ key, value, line });
    });
    return { entries, errors };
}

/** A JSON file of `{ "KEY": "value" }`: text, numbers and booleans are taken as text; anything else is an error naming the key. */
export function entriesOfJson(content: string): ParsedEntries {
    let doc: unknown;
    try {
        doc = JSON.parse(content.replace(/^\uFEFF/, ''));
    } catch {
        return { entries: [], errors: [{ line: 0, reason: 'not a JSON document' }] };
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { entries: [], errors: [{ line: 0, reason: 'the document is not an object of key and value' }] };
    const entries: ParsedEntries['entries'] = [];
    const errors: ParsedEntries['errors'] = [];
    Object.entries(doc as Record<string, unknown>).forEach(([key, value], i) => {
        if (typeof value === 'string') entries.push({ key, value, line: i + 1 });
        else if (typeof value === 'number' || typeof value === 'boolean') entries.push({ key, value: String(value), line: i + 1 });
        else errors.push({ line: i + 1, reason: `the value of ${key} is not text` });
    });
    return { entries, errors };
}

/** The name an imported key gets: lower case with `_` as `-` (unless `keepNames`), below the folder. */
export function importName(key: string, folder: string | undefined, keepNames: boolean): string {
    const base = keepNames ? key : key.toLowerCase().replace(/_/g, '-');
    const prefix = (folder ?? '').replace(/^\/+|\/+$/g, '');
    return prefix ? `${prefix}/${base}` : base;
}

/** Whether the name an import would make is usable. */
export const importNameProblem = (name: string): string | undefined => (isValidSecretName(name) ? undefined : 'not a valid secret name');

// The export file

/** Every failure of opening a file is this one: the passphrase is wrong or the file is damaged (nothing says which). */
export class SecretExportFileError extends CliSecretError {
    constructor() {
        super('invalid_export_file', 'the file cannot be opened: the passphrase is wrong or the file is damaged');
    }
}

const pbkdf2Async = promisify(pbkdf2);
const derive = (passphrase: string, salt: Buffer, iterations: number): Promise<Buffer> => pbkdf2Async(Buffer.from(passphrase, 'utf8'), salt, iterations, 32, 'sha256');

/**
 * The file: `{ format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 600000, salt }, iv, data }` (base64), `data` being AES-256-GCM of the
 * JSON text with the 16-byte tag after the ciphertext, no additional data. The key is PBKDF2-HMAC-SHA256 of the UTF-8 passphrase.
 * `random` is for tests with fixed vectors.
 */
export async function sealExportFile(plain: string, passphrase: string, random: { salt?: Buffer; iv?: Buffer } = {}): Promise<string> {
    const salt = random.salt ?? randomBytes(16);
    const iv = random.iv ?? randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', await derive(passphrase, salt, SECRET_EXPORT_ITERATIONS), iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return JSON.stringify({ format: SECRET_EXPORT_FORMAT, kdf: { name: SECRET_EXPORT_KDF, iterations: SECRET_EXPORT_ITERATIONS, salt: salt.toString('base64') }, iv: iv.toString('base64'), data: data.toString('base64') });
}

const b64 = (v: unknown, bytes?: number): Buffer | undefined => {
    if (typeof v !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return undefined;
    const b = Buffer.from(v, 'base64');
    return bytes !== undefined && b.length !== bytes ? undefined : b;
};

/** Opens a file; anything wrong (not JSON, another format, a changed byte, the wrong passphrase) throws {@link SecretExportFileError}. */
export async function openExportFile(file: string | object, passphrase: string): Promise<string> {
    try {
        const doc = (typeof file === 'string' ? JSON.parse(file) : file) as { format?: unknown; kdf?: { name?: unknown; iterations?: unknown; salt?: unknown }; iv?: unknown; data?: unknown };
        if (!doc || doc.format !== SECRET_EXPORT_FORMAT || doc.kdf?.name !== SECRET_EXPORT_KDF || doc.kdf.iterations !== SECRET_EXPORT_ITERATIONS) throw new Error('format');
        const salt = b64(doc.kdf.salt);
        const iv = b64(doc.iv, 12);
        const data = b64(doc.data);
        if (!salt || salt.length < 8 || salt.length > 64 || !iv || !data || data.length < 16) throw new Error('shape');
        const decipher = createDecipheriv('aes-256-gcm', await derive(String(passphrase), salt, SECRET_EXPORT_ITERATIONS), iv);
        decipher.setAuthTag(data.subarray(data.length - 16));
        return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
    } catch {
        throw new SecretExportFileError();
    }
}
