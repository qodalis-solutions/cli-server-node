import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from 'crypto';

/** The cookie that carries one sign-in attempt from `/start` to `/callback`. */
export const COOKIE_NAME = 'qcli_identity';
export const COOKIE_PATH = '/api/v1/qcli/identity';
export const COOKIE_MAX_AGE_SECONDS = 600;
/** HKDF-SHA256 `info` of the cookie key. */
export const COOKIE_KEY_INFO = 'qcli-identity-cookie-v1';
/** Prefix of the sealed value. */
export const COOKIE_VERSION = 'v1.';

/** What the cookie holds. `exp` is epoch milliseconds. */
export interface AttemptCookie {
    state: string;
    verifier: string;
    provider: string;
    returnTo: string;
    mode: 'signin' | 'link';
    userId?: string;
    exp: number;
}

/** The AES-256 key: HKDF-SHA256 of the secret (a string is its UTF-8 bytes), empty salt, info `qcli-identity-cookie-v1`. */
export function deriveCookieKey(secret: string | Buffer): Buffer {
    const ikm = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : secret;
    return Buffer.from(hkdfSync('sha256', ikm, Buffer.alloc(0), COOKIE_KEY_INFO, 32));
}

/**
 * `v1.` + base64url(iv (12 bytes) ‖ ciphertext ‖ GCM tag (16 bytes)) of the payload's JSON, AES-256-GCM with the
 * cookie's name as additional authenticated data.
 */
export function sealCookie(key: Buffer, payload: AttemptCookie): string {
    return seal(key, COOKIE_NAME, payload);
}

/** Additional authenticated data of a sealed link intent, and of a sealed link confirmation code. */
export const INTENT_AAD = 'qcli_identity_intent';
export const LINK_AAD = 'qcli_identity_link';

/** `v1.` + base64url(iv ‖ ciphertext ‖ tag) of the JSON of `payload`, AES-256-GCM, `aad` as additional authenticated data. */
export function seal(key: Buffer, aad: string, payload: object): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return COOKIE_VERSION + Buffer.concat([iv, data, cipher.getAuthTag()]).toString('base64url');
}

/** The JSON of a value sealed with the same `aad`; undefined when it is not one, was tampered with or is not an object. */
export function open(key: Buffer, aad: string, value: string | undefined): Record<string, unknown> | undefined {
    if (!value || !value.startsWith(COOKIE_VERSION)) return undefined;
    try {
        const raw = Buffer.from(value.slice(COOKIE_VERSION.length), 'base64url');
        if (raw.length < 12 + 16) return undefined;
        const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
        decipher.setAAD(Buffer.from(aad, 'utf8'));
        decipher.setAuthTag(raw.subarray(raw.length - 16));
        const json = JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8'));
        return json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
}

/** The payload of a sealed value; undefined when it is not one, was tampered with, or its shape is wrong. */
export function openCookie(key: Buffer, value: string | undefined): AttemptCookie | undefined {
    const p = open(key, COOKIE_NAME, value) as Partial<AttemptCookie> | undefined;
    if (!p) return undefined;
    const text = (v: unknown) => typeof v === 'string' && v.length > 0;
    if (!text(p.state) || !text(p.verifier) || !text(p.provider) || !text(p.returnTo) || (p.mode !== 'signin' && p.mode !== 'link') || typeof p.exp !== 'number') return undefined;
    if (p.userId !== undefined && !text(p.userId)) return undefined;
    return p as AttemptCookie;
}

/** The value of cookie `name` in a `Cookie` header. */
export function readCookie(header: string | undefined, name: string): string | undefined {
    if (!header) return undefined;
    for (const part of header.split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return undefined;
}

const attributes = (secure: boolean) => `Path=${COOKIE_PATH}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

/** The `Set-Cookie` of an attempt: HttpOnly, SameSite=Lax, Secure on https, 10 minutes. */
export function setCookieHeader(value: string, secure: boolean): string {
    return `${COOKIE_NAME}=${value}; Max-Age=${COOKIE_MAX_AGE_SECONDS}; ${attributes(secure)}`;
}

/** The `Set-Cookie` that removes the cookie. */
export function clearCookieHeader(secure: boolean): string {
    return `${COOKIE_NAME}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; ${attributes(secure)}`;
}

/** 32 random bytes, base64url (the `state`, and the PKCE verifier). */
export function randomToken(): string {
    return randomBytes(32).toString('base64url');
}

/** The PKCE S256 challenge of a verifier. */
export function pkceChallenge(verifier: string): string {
    return createHash('sha256').update(verifier).digest('base64url');
}

/** Constant-time string comparison (both sides are hashed first, so lengths do not leak). */
export function safeEqual(a: string, b: string): boolean {
    return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}
