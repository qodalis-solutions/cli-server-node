import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type { DataExplorerCaller } from '@qodalis/cli-server-abstractions';

/** How long a confirmation token is valid. */
export const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

/** Most tokens kept as used at once (a flood of confirmations cannot grow the set without bound). */
const MAX_USED_TOKENS = 100_000;

/** What a confirmation token is bound to: who, which source, the exact statements that run and their parameters. */
export interface ConfirmationBinding {
    /** The caller's identity: API token id, else user id, else client address, else `anonymous`. */
    caller: string;
    source: string;
    /** The statement texts as the executor runs them, in order (after its splitting and the `statement` choice). */
    statements: string[];
    parameters: Record<string, unknown>;
    /** The request's `parameterTypes`, when it has any (they change how a value is bound). */
    parameterTypes?: Record<string, string>;
}

/** The identity a token is bound to: the API token, else the user, else the client address, else everyone anonymous. */
export function confirmationCallerOf(caller: DataExplorerCaller | undefined): string {
    if (caller?.tokenId) return `token:${caller.tokenId}`;
    if (caller?.userId) return `user:${caller.userId}`;
    return `address:${caller?.remoteAddress ?? 'anonymous'}`;
}

/**
 * The canonical JSON of a value, so two servers (and two runs) write the same bytes for the same data: object keys
 * in ordinal order (UTF-16 code units), no whitespace, `undefined` members left out, a bigint as its digits in a
 * string, a non-finite number as `null`, arrays in order. Used for the parameters a confirmation token covers.
 */
export function canonicalJson(value: unknown): string {
    return JSON.stringify(canonical(value)) ?? 'null';
}

function canonical(value: unknown): unknown {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map((v) => canonical(v) ?? null);
    if (value !== null && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value).sort()) {
            const v = canonical((value as Record<string, unknown>)[key]);
            if (v !== undefined) out[key] = v;
        }
        return out;
    }
    return value;
}

/**
 * Single-use, short-lived tokens that tie a confirmed write to the preview the caller was shown. A token is an HMAC
 * (SHA-256) over the expiry, a random nonce and the canonical binding (caller, source, statements, parameters),
 * keyed by the plugin's `confirmationSecret` or, without one, a random key made when the process started. Used
 * tokens are remembered in memory until they expire (at most {@link MAX_USED_TOKENS}: expired ones go first, then the oldest) (no storage: a restart means confirming again). Behind a load
 * balancer every instance needs the same `confirmationSecret`, and a token is then single-use per instance.
 */
export class ConfirmationTokens {
    private readonly processKey = randomBytes(32);
    private readonly used = new Map<string, number>();

    /**
     * @param secret - The configured shared secret, read on every use (the plugin may load after the executor exists).
     * @param now - The clock (a test replaces it).
     */
    constructor(
        private readonly secret: () => string | undefined = () => undefined,
        private readonly now: () => number = Date.now,
        /** Most used tokens kept (a test lowers it). */
        private readonly maxUsed: number = MAX_USED_TOKENS,
    ) {}

    private mac(expires: string, nonce: string, binding: ConfirmationBinding): string {
        const configured = this.secret();
        const key = configured ? createHmac('sha256', 'qcli-data-explorer-confirmation').update(configured).digest() : this.processKey;
        const message = `${expires}.${nonce}.${canonicalJson({ caller: binding.caller, source: binding.source, statements: binding.statements, parameters: binding.parameters, ...(binding.parameterTypes ? { parameterTypes: binding.parameterTypes } : {}) })}`;
        return createHmac('sha256', key).update(message).digest('hex');
    }

    /** A token for the binding, valid for {@link CONFIRMATION_TTL_MS}. */
    issue(binding: ConfirmationBinding): string {
        const expires = (this.now() + CONFIRMATION_TTL_MS).toString(36);
        const nonce = randomBytes(12).toString('hex');
        return `v1.${expires}.${nonce}.${this.mac(expires, nonce, binding)}`;
    }

    /**
     * Whether `token` is a valid, unexpired, unused token for exactly this binding. A valid token is spent by this
     * call (a second call with it is refused); an invalid one spends nothing.
     */
    consume(token: unknown, binding: ConfirmationBinding): boolean {
        if (typeof token !== 'string' || token.length > 300) return false;
        const parts = token.split('.');
        if (parts.length !== 4 || parts[0] !== 'v1') return false;
        const [, expires, nonce, given] = parts;
        const expiresAt = parseInt(expires, 36);
        if (!Number.isFinite(expiresAt) || !/^[0-9a-f]{24}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(given)) return false;
        const now = this.now();
        if (expiresAt <= now || expiresAt > now + CONFIRMATION_TTL_MS) return false;
        const expected = Buffer.from(this.mac(expires, nonce, binding), 'hex');
        if (!timingSafeEqual(expected, Buffer.from(given, 'hex'))) return false;
        this.sweep(now);
        if (this.used.has(nonce)) return false;
        // Full of unexpired entries (that many confirmed writes within the 5 minutes): a full set must not refuse every write, so
        // the oldest entries go (the map keeps the order of use). Trade-off: a token spent that long ago, still unexpired, could be
        // used once more by its own caller for the very same statements; the alternative is to refuse all writes.
        while (this.used.size >= this.maxUsed) this.used.delete(this.used.keys().next().value as string);
        this.used.set(nonce, expiresAt);
        return true;
    }

    private sweep(now: number): void {
        for (const [nonce, expiresAt] of this.used) if (expiresAt <= now) this.used.delete(nonce);
    }
}
