import { X509Certificate, createPrivateKey } from 'node:crypto';
import {
    CLI_SECRET_MAX_LARGE_BYTES,
    CLI_SECRET_MAX_VALUE_BYTES,
    SecretFieldsError,
    SecretTooLargeError,
    type CliSecretCertificateInfo,
    type CliSecretType,
} from '@qodalis/cli-server-abstractions';

/** What a typed secret holds once checked: the fields in their stored order, the string that is sealed and what a record keeps in the clear. */
export interface SecretContent {
    type: CliSecretType;
    /** `{ value }` for text, `{ $: document }` for json, else the fields. */
    fields: Record<string, unknown>;
    /** The string the envelope seals: the text, the canonical JSON of the document (json) or of the fields. */
    sealed: string;
    /** The names a list shows (`text` none; `json` the top-level keys of an object). */
    fieldNames: string[];
    certificate?: CliSecretCertificateInfo;
    file?: { fileName: string; contentType: string; size: number };
}

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const MAX_KEYS = 100;
const LOGIN_FIELDS = ['username', 'password', 'url', 'notes'];
const CERTIFICATE_FIELDS = ['certificate', 'privateKey', 'chain', 'passphrase'];
const FILE_FIELDS = ['content', 'fileName', 'contentType'];
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONTENT_TYPE = /^[A-Za-z0-9][A-Za-z0-9.+_-]*\/[A-Za-z0-9][A-Za-z0-9.+_-]*$/;
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The most the sealed string of a type may hold, in UTF-8 bytes. */
export function secretSealedLimit(type: CliSecretType): number {
    return type === 'certificate' || type === 'file' ? CLI_SECRET_MAX_LARGE_BYTES : CLI_SECRET_MAX_VALUE_BYTES;
}

/** The canonical JSON of a value: keys in insertion order, no whitespace, non-ASCII kept (what every server seals). */
export function canonicalJson(value: unknown): string {
    return JSON.stringify(value);
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

/** The names of the top-level keys of a document that is an object, else none. */
const keysOfDocument = (doc: unknown): string[] => (isRecord(doc) ? Object.keys(doc) : []);

function certificateInfo(cert: X509Certificate): CliSecretCertificateInfo {
    const name = (dn: string): string => dn.split('\n').join(', ');
    return {
        subject: name(cert.subject),
        issuer: name(cert.issuer),
        notBefore: new Date(cert.validFrom).toISOString(),
        notAfter: new Date(cert.validTo).toISOString(),
        fingerprint256: cert.fingerprint256,
    };
}

/** Checks a certificate secret: the certificate, its key (which must match, and open with the passphrase), the chain. */
function checkCertificate(f: Record<string, unknown>, errors: Record<string, string>): CliSecretCertificateInfo | undefined {
    let cert: X509Certificate | undefined;
    if (typeof f.certificate !== 'string' || f.certificate === '') errors.certificate = 'a PEM certificate is required';
    else {
        try {
            cert = new X509Certificate(f.certificate);
        } catch {
            errors.certificate = 'not a PEM certificate that can be read';
        }
    }
    if (f.passphrase !== undefined && typeof f.passphrase !== 'string') errors.passphrase = 'must be text';
    if (f.privateKey !== undefined) {
        if (typeof f.privateKey !== 'string') errors.privateKey = 'must be a PEM private key';
        else {
            try {
                const key = createPrivateKey({ key: f.privateKey, ...(typeof f.passphrase === 'string' ? { passphrase: f.passphrase } : {}) });
                if (cert && !cert.checkPrivateKey(key)) errors.privateKey = 'does not match the certificate';
            } catch {
                errors.privateKey = 'not a PEM private key that can be read (an encrypted key needs its passphrase)';
            }
        }
    }
    if (f.chain !== undefined) {
        if (typeof f.chain !== 'string') errors.chain = 'must be PEM text';
        else {
            const blocks = f.chain.match(PEM_CERTIFICATE) ?? [];
            let good = blocks.length > 0;
            for (const block of blocks) {
                try {
                    new X509Certificate(block);
                } catch {
                    good = false;
                }
            }
            if (!good) errors.chain = 'must hold PEM certificates that can be read';
        }
    }
    return cert && !errors.certificate ? certificateInfo(cert) : undefined;
}

/**
 * Checks the fields of a secret of a type and makes what is sealed and what the record keeps in the clear. `patch` is what the writer
 * sends: with `current` (the stored fields) it is an update: a field in the patch replaces (a new one is appended after the existing
 * ones), `null` removes one, a field left out keeps its value; a json document is replaced whole by `{ $: document }`.
 * Throws {@link SecretFieldsError} (the names of the fields, never a value) or {@link SecretTooLargeError}.
 */
export function buildSecretContent(type: CliSecretType, patch: Record<string, unknown>, current?: Record<string, unknown>): SecretContent {
    const errors: Record<string, string> = {};
    if (!isRecord(patch)) throw new SecretFieldsError({ fields: 'must be an object' });
    const allowed = type === 'login' ? LOGIN_FIELDS : type === 'certificate' ? CERTIFICATE_FIELDS : type === 'file' ? FILE_FIELDS : type === 'json' ? ['$'] : type === 'text' ? ['value'] : undefined;
    // Merge, in order: the existing fields, then the new ones
    const merged: Record<string, unknown> = { ...(current ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
        if (allowed && !allowed.includes(key)) {
            errors[key] = `a ${type} secret has no such field`;
            continue;
        }
        if (type === 'keyvalue' && !KEY_PATTERN.test(key)) {
            errors[key] = 'a key starts with a letter or _ and holds letters, digits and _ . - (at most 64 characters)';
            continue;
        }
        if (value === null && type !== 'json') delete merged[key];
        else merged[key] = value;
    }
    let fieldNames: string[] = [];
    let certificate: CliSecretCertificateInfo | undefined;
    let file: SecretContent['file'];
    let sealed = '';

    if (type === 'text') {
        if (typeof merged.value !== 'string') errors.value = 'must be text';
        else sealed = merged.value;
    } else if (type === 'json') {
        if (!has(merged, '$') || merged.$ === undefined) errors.$ = 'a JSON document is required';
        else {
            try {
                sealed = JSON.stringify(merged.$) ?? '';
                if (sealed === '') errors.$ = 'must be a JSON document';
            } catch {
                errors.$ = 'must be a JSON document';
            }
            fieldNames = keysOfDocument(merged.$);
        }
    } else {
        for (const [key, value] of Object.entries(merged)) {
            if (errors[key]) continue;
            if (type === 'login' || type === 'keyvalue') {
                if (typeof value !== 'string') errors[key] = 'must be text';
            }
        }
        if (type === 'certificate') certificate = checkCertificate(merged, errors);
        if (type === 'file') {
            if (typeof merged.content !== 'string' || merged.content === '') errors.content = 'base64 content is required';
            else if (!BASE64.test(merged.content)) errors.content = 'not valid base64';
            if (merged.fileName !== undefined && (typeof merged.fileName !== 'string' || merged.fileName === '' || merged.fileName.length > 255 || /[/\\]/.test(merged.fileName) || CONTROL.test(merged.fileName))) {
                errors.fileName = 'a file name has 1 to 255 characters, no / or \\ and no control characters';
            }
            if (merged.contentType !== undefined && (typeof merged.contentType !== 'string' || !CONTENT_TYPE.test(merged.contentType))) errors.contentType = 'must look like type/subtype';
            if (!errors.fileName && merged.fileName === undefined) merged.fileName = 'file';
            if (!errors.contentType && merged.contentType === undefined) merged.contentType = 'application/octet-stream';
        }
        const names = Object.keys(merged);
        if (type === 'keyvalue' && names.length > MAX_KEYS) errors.fields = `at most ${MAX_KEYS} keys`;
        if (names.length === 0 && Object.keys(errors).length === 0) errors.fields = 'at least one field is required';
        fieldNames = names;
        if (Object.keys(errors).length === 0) {
            sealed = canonicalJson(merged);
            if (type === 'file') file = { fileName: String(merged.fileName), contentType: String(merged.contentType), size: Buffer.from(String(merged.content), 'base64').length };
        }
    }
    if (Object.keys(errors).length > 0) throw new SecretFieldsError(errors);
    if (Buffer.byteLength(sealed, 'utf8') > secretSealedLimit(type)) {
        throw new SecretTooLargeError(`a ${type} secret is at most ${secretSealedLimit(type) / 1024} KiB`);
    }
    return { type, fields: type === 'text' ? { value: sealed } : merged, sealed, fieldNames, ...(certificate ? { certificate } : {}), ...(file ? { file } : {}) };
}

/** The fields object of a sealed string (`{ value }` for text, `{ $: document }` for json), or undefined when it does not parse. */
export function fieldsOfSealed(type: CliSecretType, sealed: string): Record<string, unknown> | undefined {
    if (type === 'text') return { value: sealed };
    try {
        const parsed: unknown = JSON.parse(sealed);
        if (type === 'json') return { $: parsed };
        return isRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

const ARRAY_INDEX = /^(0|[1-9][0-9]*)$/;

/** A value of a document as text: a string as it is, anything else its JSON text. */
const textOf = (value: unknown): string => (typeof value === 'string' ? value : canonicalJson(value));

/**
 * The text a reference gives: without a field the text, a login's password, else the sealed JSON; with a field, that field of a typed
 * secret (a json secret follows a dot path). Undefined when there is no such field.
 */
export function readSecretField(type: CliSecretType, sealed: string, field?: string): string | undefined {
    if (field === undefined) {
        if (type === 'login') {
            const f = fieldsOfSealed(type, sealed);
            return typeof f?.password === 'string' ? f.password : undefined;
        }
        return sealed;
    }
    if (field === '' || type === 'text') return undefined;
    const f = fieldsOfSealed(type, sealed);
    if (!f) return undefined;
    if (type !== 'json') {
        return has(f, field) && typeof f[field] === 'string' ? (f[field] as string) : undefined;
    }
    let node: unknown = f.$;
    for (const step of field.split('.')) {
        if (step === '') return undefined;
        if (Array.isArray(node)) {
            if (!ARRAY_INDEX.test(step) || Number(step) >= node.length) return undefined;
            node = node[Number(step)];
        } else if (isRecord(node) && has(node, step)) {
            node = node[step];
        } else {
            return undefined;
        }
    }
    return textOf(node);
}
