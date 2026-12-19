import { AsyncLocalStorage } from 'async_hooks';
import { randomBytes } from 'crypto';

/** Permissions of the messaging plugin. */
export const MessagingPermissions = {
    Send: 'messaging:send',
    Read: 'messaging:read',
    Manage: 'messaging:manage',
    Admin: 'messaging:admin',
} as const;

export const CHANNELS = ['email', 'sms', 'push', 'chat'] as const;
export type Channel = (typeof CHANNELS)[number];
export const CATEGORIES = ['transactional', 'marketing'] as const;
export type MessageCategory = (typeof CATEGORIES)[number];
export const PRIORITIES = ['normal', 'high'] as const;
export type MessagePriority = (typeof PRIORITIES)[number];
export const MESSAGE_STATUSES = ['queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'failed', 'suppressed', 'rate_limited', 'cancelled'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
/** Statuses after which nothing more is sent. */
export const FINAL_STATUSES: readonly MessageStatus[] = ['delivered', 'bounced', 'complained', 'failed', 'suppressed', 'rate_limited', 'cancelled'];
export const SUPPRESSION_REASONS = ['bounce', 'complaint', 'invalid', 'manual', 'unsubscribe'] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

/** Delays before the retries on one provider; after the last one the next provider is tried. */
export const BACKOFF_SECONDS = [30, 120, 600, 1800, 7200] as const;

/** An error the API answers with `status` and `{ error, field? }`. */
export class MessagingError extends Error {
    constructor(
        message: string,
        readonly status: number = 400,
        readonly field?: string,
        readonly position?: number,
        readonly line?: number,
        readonly column?: number,
        /** A machine-readable code the API adds to its answer (`attachments_too_large`, `attachments_unsupported`, ...). */
        readonly code?: string,
    ) {
        super(message);
        this.name = 'MessagingError';
    }
}

/** Thrown by a provider: `permanent` errors are not retried; `retryAfterSeconds` overrides the backoff (HTTP 429). */
/** Thrown by a provider type's `create` for a setting that is missing or wrong; the API answers `invalid settings: <field>` and nothing more. */
export class ProviderSettingsError extends Error {
    constructor(readonly field: string) {
        super(`invalid settings: ${field}`);
        this.name = 'ProviderSettingsError';
    }
}

export class ProviderError extends Error {
    constructor(
        message: string,
        readonly permanent: boolean,
        readonly code: string = permanent ? 'permanent' : 'temporary',
        readonly retryAfterSeconds?: number,
        /** The addresses (device tokens, chat ids) the provider says are not valid: suppressed with the reason `invalid`. */
        readonly invalidAddresses?: string[],
    ) {
        super(message);
        this.name = 'ProviderError';
    }
}

/** The most attachments one message takes. */
export const MAX_ATTACHMENTS = 10;
/** The default of the `maxAttachmentBytes` setting: 10 MB of decoded content in all. */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 10_485_760;

/** A file sent with a message: `content` is base64, `size` the decoded byte count (computed by the service, never trusted from the caller). */
export interface MessageAttachment {
    name: string;
    contentType: string;
    /** Base64. */
    content: string;
    size: number;
}

/** What a caller may pass: `content` as base64 text or bytes, `size` is ignored. */
export interface AttachmentInput {
    name: string;
    contentType?: string;
    content: string | Uint8Array;
    size?: number;
}

/** What a message record keeps of an attachment (the content lives in the store's attachment content, not in the record). */
export interface AttachmentInfo {
    name: string;
    contentType: string;
    size: number;
}

export interface MessageRecord {
    id: string;
    /** Set by a claim (a ULID) while the message is `sending`: only its holder may write the result. */
    claimToken: string | null;
    /** The claim's lease: until then no other worker takes the message. */
    leaseUntil: string | null;
    channel: Channel;
    to: string[];
    userId: string | null;
    /** The rendered content (the template's output when a template was used). */
    subject: string | null;
    text: string | null;
    html: string | null;
    template: string | null;
    data: Record<string, unknown> | null;
    language: string | null;
    category: MessageCategory;
    tags: string[];
    priority: MessagePriority;
    sendAt: string | null;
    idempotencyKey: string | null;
    /** The provider the sender forced. */
    providerForced: string | null;
    /** The provider that took or last tried the message. */
    provider: string | null;
    providerMessageId: string | null;
    status: MessageStatus;
    /** Name, type and size of the attachments (their content is kept apart, for the retries). */
    attachments?: AttachmentInfo[];
    /** Attempts in all. */
    attempts: number;
    /** The attempts on the current provider (`provider` is its id: reordering the providers never moves a message in flight). */
    providerAttempts: number;
    nextAttemptAt: string | null;
    error: string | null;
    createdAt: string;
    updatedAt: string;
    createdBy: string | null;
}

export interface MessageEvent {
    messageId: string;
    status: MessageStatus;
    at: string;
    detail: string | null;
}

export interface TemplateRecord {
    key: string;
    language: string;
    channel: Channel;
    subject: string | null;
    text: string;
    html: string | null;
    version: number;
    updatedAt: string | null;
    updatedBy: string | null;
    isDefault: boolean;
}

export interface SuppressionRecord {
    channel: Channel;
    address: string;
    reason: SuppressionReason;
    createdAt: string;
    detail: string | null;
}

export interface ProviderRecord {
    id: string;
    type: string;
    channels: Channel[];
    settings: Record<string, unknown>;
    priority: number;
    enabled: boolean;
}

export interface CaptureRecord {
    id: string;
    messageId: string;
    channel: Channel;
    to: string[];
    subject: string | null;
    text: string | null;
    html: string | null;
    data: Record<string, unknown> | null;
    /** Name, type and size of the attachments; the content is fetched with the store's `getAttachments(id)`. */
    attachments?: AttachmentInfo[];
    createdAt: string;
}

export interface MessageQuery {
    status?: MessageStatus;
    channel?: Channel;
    to?: string;
    template?: string;
    tag?: string;
    since?: string;
    until?: string;
    skip: number;
    take: number;
}

/** What a provider gets to send. */
export interface OutboundMessage {
    id: string;
    channel: Channel;
    to: string[];
    subject?: string;
    text?: string;
    html?: string;
    data?: Record<string, unknown>;
    category: MessageCategory;
    tags: string[];
    priority: MessagePriority;
    /** Headers a provider that sends mail should add (`List-Unsubscribe`, ...). */
    headers?: Record<string, string>;
    /** Files to send along (base64 content): only given to a provider with `attachments: true`. */
    attachments?: MessageAttachment[];
}

export interface ProviderSendResult {
    /** Recipients a provider could not take now (a 4xx refusal) while it took the others: recorded as an event. */
    notAccepted?: string[];
    providerMessageId: string;
    status: 'sent' | 'delivered';
    /** Recipients the provider refused as invalid while it sent to the others: suppressed with the reason `invalid`. */
    invalidAddresses?: string[];
}

/** An event a provider's webhook reports. */
export interface ProviderWebhookEvent {
    providerMessageId: string;
    status: 'delivered' | 'bounced' | 'complained' | 'failed' | 'event';
    detail?: string;
    address?: string;
    /** A hard bounce: the address is suppressed. */
    hard?: boolean;
}

/** A webhook request as the plugin hands it to a provider (the body is the raw text, for the signature). */
export interface ProviderWebhookRequest {
    headers: Record<string, string | undefined>;
    body: string;
}

const sendContext = new AsyncLocalStorage<AbortSignal>();

/** Runs a provider's send with the signal the deadline aborts; everything it awaits can read it with {@link currentSendSignal}. */
export function runWithSendSignal<T>(signal: AbortSignal, fn: () => T): T {
    return sendContext.run(signal, fn);
}

/** The signal of the send in progress (aborted when its deadline passes), if any: providers pass it to their network calls. */
export function currentSendSignal(): AbortSignal | undefined {
    return sendContext.getStore();
}

/**
 * The paging of every list: `page` (a whole number, 1 or more, default 1) and `size` (1 to 100, default 20); anything else is a 400.
 */
export function pageParams(query: Record<string, unknown>): { page: number; size: number; skip: number } {
    const read = (name: string, fallback: number, min: number, max: number): number => {
        const raw = query[name];
        if (raw === undefined || raw === '') return fallback;
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(n) || n < min || n > max) throw new MessagingError(`${name} must be a whole number from ${min} to ${max}`, 400, name);
        return n;
    };
    const page = read('page', 1, 1, 1_000_000);
    const size = read('size', 20, 1, 100);
    return { page, size, skip: (page - 1) * size };
}

export interface ICliMessageProvider {
    /** The instance name (`resend`, `resend-eu`). */
    readonly id: string;
    /** The kind (`resend`, `smtp`, `console`). */
    readonly type: string;
    readonly channels: readonly Channel[];
    /** True when the provider sends `OutboundMessage.attachments`; a message with attachments only goes to such providers. */
    readonly attachments?: boolean;
    send(message: OutboundMessage): Promise<ProviderSendResult>;
    /** Verifies the signature and returns the events; throws {@link MessagingError} 401 for a bad signature. */
    parseWebhook?(request: ProviderWebhookRequest): ProviderWebhookEvent[];
    /** Checks the credentials; throws with the reason. */
    test?(): Promise<void>;
}

/** A setting of a provider type (the Console renders the form from these). */
export interface ProviderSettingDefinition {
    key: string;
    label: string;
    type: 'string' | 'number' | 'boolean' | 'text';
    required?: boolean;
    secret?: boolean;
    default?: string | number | boolean;
    description?: string;
}

/** A kind of provider the server can create from stored settings (`smtp`, `resend`, ...). */
export interface ProviderType {
    type: string;
    title: string;
    channels: readonly Channel[];
    settings: ProviderSettingDefinition[];
    /** Builds the provider; throws a plain Error naming the missing or bad setting. */
    create(id: string, settings: Record<string, unknown>, deps: ProviderDeps): ICliMessageProvider;
}

export interface ProviderDeps {
    /** The HTTP client of providers (tests replace it with recorded responses). */
    fetch: typeof fetch;
    /** Requests whose target is checked (private, loopback and link-local addresses refused, no redirects): the webhook provider uses it when present, else `fetch`. */
    guardedFetch?: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null } }>;
    now(): Date;
    logger?: { info(message: string): void; warn(message: string): void };
    /** False for a provider made from stored settings (the API): it never reads files. True or absent in code. */
    allowFiles?: boolean;
    /** Keeps a message in the capture inbox. */
    capture(message: OutboundMessage): Promise<void>;
}

/** `20261214T...`-sortable ULID, monotonic within a millisecond (uppercase Crockford base32). */
const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastTime = -1;
let lastRandom: number[] = [];
export function newId(time: number = Date.now()): string {
    // Never goes back (a test's clock, a clock set back): the ids of one process stay in order
    if (time < lastTime) time = lastTime;
    if (time === lastTime) {
        for (let i = 15; i >= 0; i--) {
            if (lastRandom[i] < 31) {
                lastRandom[i]++;
                break;
            }
            lastRandom[i] = 0;
        }
    } else {
        lastTime = time;
        lastRandom = [...randomBytes(16)].map((b) => b & 31);
    }
    let t = '';
    let n = time;
    for (let i = 0; i < 10; i++) {
        t = ENCODING[n % 32] + t;
        n = Math.floor(n / 32);
    }
    return t + lastRandom.map((r) => ENCODING[r]).join('');
}

/** Masks an address for callers without `messaging:manage`: `j***@example.com`, `+4***89`, `12***89`. */
export function maskAddress(address: string): string {
    const at = address.indexOf('@');
    if (at > 0) return `${address[0]}***${address.slice(at)}`;
    if (address.length <= 4) return '***';
    return `${address.slice(0, 2)}***${address.slice(-2)}`;
}

/** `••••` + the last 4 characters of a secret of 12 or more characters, else `••••`. */
export function maskSecret(value: unknown): string {
    const s = String(value ?? '');
    // The last four characters only of a secret long enough to stay secret without them
    return s ? (s.length >= 12 ? `••••${s.slice(-4)}` : '••••') : '';
}

export const SECRET_MASK_PREFIX = '••••';

export const toIso = (v: unknown): string | null => {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof Date) return v.toISOString();
    const s = String(v);
    const d = new Date(/(?:Z|[+-]\d\d:?\d\d)$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? s : d.toISOString();
};
