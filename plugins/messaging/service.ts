import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { registerPluginHealth, type AuditEntry, type QdPluginHealthHandle, type IQdEventBus } from '@qodalis/server-abstractions';
import { BUILTIN_PROVIDER_TYPES } from './builtin-providers';
import {
    pageParams,
    BACKOFF_SECONDS,
    CATEGORIES,
    CHANNELS,
    DEFAULT_MAX_ATTACHMENT_BYTES,
    MAX_ATTACHMENTS,
    MESSAGE_STATUSES,
    MessagingError,
    MessagingPermissions,
    PRIORITIES,
    ProviderError,
    currentSendSignal,
    runWithSendSignal,
    type ProviderSendResult,
    ProviderSettingsError,
    SUPPRESSION_REASONS,
    SECRET_MASK_PREFIX,
    maskAddress,
    maskSecret,
    newId,
    type AttachmentInfo,
    type AttachmentInput,
    type CaptureRecord,
    type Channel,
    type MessageAttachment,
    type IQdMessageProvider,
    type MessageEvent,
    type MessageQuery,
    type MessageRecord,
    type MessageStatus,
    type OutboundMessage,
    type ProviderDeps,
    type ProviderRecord,
    type ProviderType,
    type ProviderWebhookRequest,
    type SuppressionReason,
    type SuppressionRecord,
    type TemplateRecord,
} from './model';
import type { MessagingStore } from './store';
import { guardedFetch } from './safe-http';
import { DuplicateIdempotencyKeyError } from './store';
import { TemplateSyntaxError, compileTemplate, renderTemplate } from './template';

/** Who is calling: the signed-in user with their permissions, or (code, jobs, a server without sign-in) the system, which may do everything. */
export interface MessagingCaller {
    name?: string;
    userId?: string;
    signedIn: boolean;
    can(permission: string): boolean;
}

export const SYSTEM_CALLER: MessagingCaller = { signedIn: false, can: () => true };

/** What `send` takes (the `Message` of the spec). */
export interface SendInput {
    channel: Channel;
    to?: string[];
    userId?: string;
    subject?: string;
    text?: string;
    html?: string;
    template?: string;
    data?: Record<string, unknown>;
    language?: string;
    category?: 'transactional' | 'marketing';
    tags?: string[];
    priority?: 'normal' | 'high';
    sendAt?: string | Date;
    idempotencyKey?: string;
    provider?: string;
    /** Files to send along (base64 text or bytes): up to 10, together up to the `maxAttachmentBytes` setting; the channel's provider must support them. */
    attachments?: AttachmentInput[];
}

export interface SendResult {
    /** The message (the first one when push or chat was split per recipient). */
    id: string;
    status: MessageStatus;
    /** Every message made: one per recipient for push and chat, else just `id`. */
    ids: string[];
}

/** The public face of the plugin for other plugins and the host (`context.services.get('messaging')`). */
export interface IQdMessaging {
    send(message: SendInput, caller?: MessagingCaller): Promise<SendResult>;
    /** True when a provider that would send on this channel (the named one, when given) supports attachments. */
    supportsAttachments(channel: Channel, provider?: string): boolean;
    /** Adds a default template (an admin override wins). */
    registerTemplate(template: TemplateDefault): void;
}

export interface TemplateDefault {
    key: string;
    language?: string;
    channel: Channel;
    subject?: string;
    text: string;
    html?: string;
}

export type RecipientResolver = (userId: string, channel: Channel) => string[] | Promise<string[]>;

export interface MessagingServiceOptions {
    store: MessagingStore;
    version?: string;
    now?: () => Date;
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>;
    logger?: { info(message: string): void; warn(message: string): void };
    fetch?: typeof fetch;
    /** Messages per channel and address per hour (default 20; transactional `high` priority is exempt). */
    perRecipientPerHour?: number;
    /** Days to keep delivered, sent and failed messages (default 90). */
    retentionDays?: number;
    /** Maps a user id to addresses when a message has no `to`. */
    recipientResolver?: RecipientResolver;
    /** Encrypts the secrets of stored providers and signs the unsubscribe links (a random one per process when empty). */
    secret?: string;
    /** The server's public base URL (`https://api.example.com`): the unsubscribe links of marketing email. */
    publicUrl?: string;
    /** Pause between ticks of the delivery worker in milliseconds (default 2000; 0 disables the timer: tests call `tick()`). */
    tickMs?: number;
    /** Time limit of every HTTP call of a provider in milliseconds (default 30000). */
    providerTimeoutMs?: number;
    /** Lets the webhook provider call private, loopback and link-local addresses (default: refused). */
    allowPrivateWebhookHosts?: boolean;
    /** Sends in parallel per process (default 4). */
    concurrency?: number;
    /** The lease of a claim in milliseconds (default 300000): until then no other worker takes the message. */
    leaseMs?: number;
    /** The overall time limit of one send, every protocol step included (default 120000, below the lease); past it the send is a temporary error. */
    sendDeadlineMs?: number;
    /** How long shutdown waits for sends in flight (default 30000). */
    drainMs?: number;
    /** The most decoded bytes of attachments one message takes (default 10485760, 10 MB). */
    maxAttachmentBytes?: number;
}

/** Settings that say where a provider connects: changing one of a stored provider needs its secrets again. */
const ENDPOINT_SETTINGS = new Set(['host', 'port', 'security', 'baseUrl', 'url', 'rejectUnauthorized']);
const UNDECRYPTABLE = 'secret cannot be decrypted; enter it again';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const DAY = 86_400_000;
const STUCK_CHECK_MS = 60_000;
const PROVIDER_RELOAD_MS = 60_000;
const LEASE_MS = 5 * 60_000;
const SEND_DEADLINE_MS = 2 * 60_000;
const PROVIDER_TIMEOUT_MS = 30_000;
/** FROZEN (never rename): the scrypt salt of the key that signs stored messaging links; a changed byte invalidates every issued link. Allowed by scripts/check-names.allow. */
const MESSAGING_KEY_SALT = 'qcli-messaging';

/** The per-call timeout combined with the signal of the send in progress (the deadline's). */
const sendSignal = (timeoutMs: number): AbortSignal => AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(currentSendSignal() ? [currentSendSignal()!] : [])]);

/** JSON with sorted keys: two records with the same content compare equal whatever the order the database gave. */
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The delivery log, templates, providers and suppressions: the logic behind the API, the commands and MCP. */
export class MessagingService implements IQdMessaging {
    readonly store: MessagingStore;
    eventBus?: IQdEventBus;
    private readonly providerTypes = new Map<string, ProviderType>();
    /** The health list (contract 37): one entry per provider that reaches something outside the process, `messaging:<provider id>`. */
    private healthServices?: { get<T = unknown>(name: string): T | undefined };
    private readonly healthHandles = new Map<string, QdPluginHealthHandle>();
    private readonly providers = new Map<string, { provider: IQdMessageProvider; priority: number; readOnly: boolean; record?: ProviderRecord }>();
    private readonly defaults = new Map<string, TemplateDefault & { language: string; version: number }>();
    private timer?: NodeJS.Timeout;
    private ticking = false;
    private again = false;
    private readonly key: Buffer;
    private readonly deps: ProviderDeps;
    /** What providers made from stored settings get: no file access. */
    private readonly storedDeps: ProviderDeps;
    /** Failed to start a stored provider (type unknown, settings invalid): shown in the list. */
    readonly providerErrors = new Map<string, string>();
    private signSecret: string;

    constructor(readonly options: MessagingServiceOptions) {
        this.store = options.store;
        this.signSecret = options.secret || randomBytes(32).toString('hex');
        this.key = scryptSync(this.signSecret, MESSAGING_KEY_SALT, 32);
        for (const type of BUILTIN_PROVIDER_TYPES) this.providerTypes.set(type.type, type);
        const baseFetch = options.fetch ?? ((input: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(input, init));
        const timeoutMs = options.providerTimeoutMs ?? PROVIDER_TIMEOUT_MS;
        this.deps = {
            // Every provider call is cut after 30 s (a timeout is a temporary error)
            fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) => baseFetch(input, { ...init, signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), sendSignal(timeoutMs)]) })) as typeof fetch,
            now: () => this.now(),
            logger: options.logger,
            capture: (m) => this.capture(m),
        };
        // The webhook provider's target is checked (same guard as the content importer); a fetch injected by a test is used as it is
        const guardedDeps: Partial<ProviderDeps> = options.fetch
            ? {}
            : {
                  guardedFetch: (url, init) =>
                      guardedFetch(url, { ...init, signal: sendSignal(timeoutMs), allowPrivate: options.allowPrivateWebhookHosts === true }),
              };
        Object.assign(this.deps, guardedDeps);
        this.storedDeps = { ...this.deps, allowFiles: false };
        if (!options.secret) options.logger?.warn('messaging: no secret is set: unsubscribe links stop working and stored provider secrets are not encrypted across a restart');
    }

    now(): Date {
        return (this.options.now ?? (() => new Date()))();
    }

    private iso(date: Date = this.now()): string {
        return date.toISOString();
    }

    // ---------------------------------------------------------------- audit

    private async audit(event: string, caller: MessagingCaller, target: string, details: string, properties?: Record<string, unknown>): Promise<void> {
        if (!this.options.audit) return;
        try {
            const username = caller.name ?? (caller.signedIn ? caller.userId : undefined) ?? 'system';
            await this.options.audit({ event, username, actor: username, target, details, ...(properties ? { properties } : {}) });
        } catch (err) {
            this.options.logger?.warn(`messaging: audit failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private require(caller: MessagingCaller, permission: string): void {
        if (!caller.can(permission)) throw new MessagingError(`requires ${permission}`, 403);
    }

    // ------------------------------------------------------------- secrets

    private encrypt(text: string): string {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', this.key, iv);
        const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
        return `enc1:${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${body.toString('base64')}`;
    }

    private decrypt(value: string): string {
        if (!value.startsWith('enc1:')) return value;
        const [iv, tag, body] = value.slice(5).split('.');
        const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'));
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
    }

    private secretKeys(type: string): Set<string> {
        return new Set((this.providerTypes.get(type)?.settings ?? []).filter((s) => s.secret).map((s) => s.key));
    }

    /** Settings as stored: the secrets encrypted when the server has a secret. */
    private sealSettings(type: string, settings: Record<string, unknown>): Record<string, unknown> {
        if (!this.options.secret) return settings;
        const secrets = this.secretKeys(type);
        return Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, secrets.has(k) && typeof v === 'string' && v && !v.startsWith('enc1:') ? this.encrypt(v) : v]));
    }

    /**
     * The settings with the secrets decrypted. A secret that cannot be decrypted (the `secret` option changed or was removed)
     * counts as missing: it is left out and named in `undecryptable`; nothing throws.
     */
    private openSettingsSafe(type: string, settings: Record<string, unknown>): { settings: Record<string, unknown>; undecryptable: string[] } {
        const secrets = this.secretKeys(type);
        const undecryptable: string[] = [];
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(settings)) {
            if (secrets.has(k) && typeof v === 'string') {
                try {
                    out[k] = this.decrypt(v);
                } catch {
                    undecryptable.push(k);
                }
            } else out[k] = v;
        }
        return { settings: out, undecryptable };
    }

    private openSettings(type: string, settings: Record<string, unknown>): Record<string, unknown> {
        return this.openSettingsSafe(type, settings).settings;
    }

    // ------------------------------------------------------ provider types

    registerProviderType(type: ProviderType): void {
        this.providerTypes.set(type.type, type);
        // Stored providers of this type that could not start before
        void this.startStored().catch(() => undefined);
    }

    listProviderTypes(): ProviderType[] {
        return [...this.providerTypes.values()];
    }

    /** Gets the server's plugin services: the providers are listed in the health list from now on (and again after every change). */
    setHealthServices(services: { get<T = unknown>(name: string): T | undefined }): void {
        this.healthServices = services;
        this.syncHealth();
    }

    /** Lists every provider that reaches something outside the process (not `console` and `capture`) as `messaging:<id>`: `unknown` until its first send. */
    private syncHealth(): void {
        if (!this.healthServices) return;
        const wanted = new Map<string, string>();
        for (const [id, { provider }] of this.providers) {
            if (provider.type === 'console' || provider.type === 'capture') continue;
            wanted.set(id, provider.type);
        }
        for (const [id, handle] of [...this.healthHandles]) {
            if (!wanted.has(id)) {
                handle.unregister();
                this.healthHandles.delete(id);
            }
        }
        for (const [id, type] of wanted) {
            if (!this.healthHandles.has(id)) this.healthHandles.set(id, registerPluginHealth(this.healthServices, `messaging:${id}`, `Messaging: ${id}`, `${type} provider`));
        }
    }

    /** Takes the entries out of the health list (the plugin stops). */
    clearHealth(): void {
        for (const handle of this.healthHandles.values()) handle.unregister();
        this.healthHandles.clear();
    }

    /** Registers a provider instance made in code (read-only in the Console); `priority` orders the failover (lower first). */
    addProvider(provider: IQdMessageProvider, priority = 100): void {
        this.providers.set(provider.id, { provider, priority, readOnly: true });
        this.syncHealth();
    }

    /** Registers a built-in provider (`console` or `capture`, all channels) as a code provider. */
    addBuiltinProvider(type: 'console' | 'capture', id: string = type, priority = 1000): void {
        this.addProvider(this.providerTypes.get(type)!.create(id, {}, this.deps), priority);
    }

    async start(): Promise<void> {
        await this.store.ready;
        await this.startStored();
        await this.store.requeueStuck(this.iso());
    }

    private async startStored(): Promise<void> {
        for (const record of await this.store.listProviders()) {
            const known = this.providers.get(record.id);
            if (known?.readOnly) continue;
            try {
                this.instantiate(record);
                this.providerErrors.delete(record.id);
            } catch (err) {
                const text = err instanceof ProviderSettingsError || (err instanceof MessagingError && err.message === UNDECRYPTABLE) ? err.message : err instanceof Error && /^unknown provider type/.test(err.message) ? err.message : 'invalid settings';
                // A provider that does not start is not used (an instance from before the change must not keep sending)
                this.providers.delete(record.id);
                this.providerErrors.set(record.id, text);
                this.options.logger?.warn(`messaging: provider ${record.id} did not start: ${text}`);
            }
        }
        this.syncHealth();
    }

    private instantiate(record: ProviderRecord): void {
        const type = this.providerTypes.get(record.type);
        if (!type) throw new Error(`unknown provider type: ${record.type} (is its package installed?)`);
        const { settings, undecryptable } = this.openSettingsSafe(record.type, record.settings);
        if (undecryptable.length > 0) throw new MessagingError(UNDECRYPTABLE, 400, undecryptable[0]);
        const provider = type.create(record.id, settings, this.storedDeps);
        this.providers.set(record.id, { provider, priority: record.priority, readOnly: false, record });
    }

    // ----------------------------------------------------------- templates

    registerTemplate(template: TemplateDefault): void {
        const language = template.language ?? 'en';
        try {
            compileTemplate(template.text);
            if (template.subject) compileTemplate(template.subject);
            if (template.html) compileTemplate(template.html);
        } catch (err) {
            throw new Error(`default template ${template.key}: ${err instanceof Error ? err.message : String(err)}`);
        }
        this.defaults.set(`${template.key}\u0000${template.channel}\u0000${language}`, { ...template, language, version: 1 });
    }

    private defaultRecord(t: TemplateDefault & { language: string; version: number }): TemplateRecord {
        return { key: t.key, language: t.language, channel: t.channel, subject: t.subject ?? null, text: t.text, html: t.html ?? null, version: t.version, updatedAt: null, updatedBy: null, isDefault: true };
    }

    /** (key, channel, language), then the language's base (`pt-BR` to `pt`), then `en`; an override wins over a default at each step. */
    async findTemplate(key: string, channel: Channel, language: string): Promise<TemplateRecord | undefined> {
        const languages = [language, language.split('-')[0], 'en'].filter((l, i, all) => l && all.indexOf(l) === i);
        for (const l of languages) {
            const override = await this.store.getTemplate(key, channel, l);
            if (override) return override;
            const d = this.defaults.get(`${key}\u0000${channel}\u0000${l}`);
            if (d) return this.defaultRecord(d);
        }
        return undefined;
    }


    /** The template keys (defaults and stored), one per key with the channels it has: what a form picks from (the caller's permission is checked by the choice provider). */
    async templateChoices(): Promise<Array<{ key: string; channels: string[] }>> {
        const out = new Map<string, Set<string>>();
        for (const d of this.defaults.values()) (out.get(d.key) ?? out.set(d.key, new Set()).get(d.key)!).add(d.channel);
        for (const o of await this.store.listTemplates()) (out.get(o.key) ?? out.set(o.key, new Set()).get(o.key)!).add(o.channel);
        return [...out.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, channels]) => ({ key, channels: [...channels].sort() }));
    }

    /** The channels and the providers that send on them (enabled ones only). */
    channelChoices(): Array<{ channel: string; providers: string[] }> {
        return CHANNELS.map((channel) => ({
            channel,
            providers: [...this.providers.entries()].filter(([, e]) => (e.record ? e.record.enabled : true) && (e.provider.channels as readonly string[]).includes(channel)).map(([id]) => id).sort(),
        }));
    }

    async listTemplates(caller: MessagingCaller, query: Record<string, unknown> = {}) {
        this.require(caller, MessagingPermissions.Manage);
        const { skip, size } = pageParams(query);
        const overrides = await this.store.listTemplates();
        const out = new Map<string, TemplateRecord>();
        for (const d of this.defaults.values()) out.set(`${d.key}\u0000${d.channel}\u0000${d.language}`, this.defaultRecord(d));
        for (const o of overrides) out.set(`${o.key}\u0000${o.channel}\u0000${o.language}`, o);
        const all = [...out.values()].sort((a, b) => (a.key + a.channel + a.language < b.key + b.channel + b.language ? -1 : 1));
        return { items: all.slice(skip, skip + size), total: all.length };
    }

    private checkChannel(channel: unknown): Channel {
        if (typeof channel !== 'string' || !(CHANNELS as readonly string[]).includes(channel)) throw new MessagingError(`channel must be one of: ${CHANNELS.join(', ')}`, 400, 'channel');
        return channel as Channel;
    }

    private checkLanguage(language: unknown): string {
        const l = typeof language === 'string' && language ? language : 'en';
        if (l.length > 35 || !LANGUAGE.test(l)) throw new MessagingError('language must be a language code such as en or pt-BR', 400, 'language');
        return l;
    }

    async getTemplate(caller: MessagingCaller, key: string, channel: string, language: string) {
        this.require(caller, MessagingPermissions.Manage);
        const c = this.checkChannel(channel);
        const override = await this.store.getTemplate(key, c, language);
        const d = this.defaults.get(`${key}\u0000${c}\u0000${language}`);
        const found = override ?? (d ? this.defaultRecord(d) : undefined);
        if (!found) throw new MessagingError('template not found', 404);
        return found;
    }

    private compileAll(body: { subject?: string | null; text?: string | null; html?: string | null }): void {
        for (const field of ['subject', 'text', 'html'] as const) {
            const source = body[field];
            if (typeof source !== 'string' || source === '') continue;
            try {
                compileTemplate(source);
            } catch (err) {
                if (err instanceof TemplateSyntaxError) throw this.syntaxError(source, err, field);
                throw err;
            }
        }
    }

    async saveTemplate(caller: MessagingCaller, key: string, channelRaw: string, language: string, body: unknown): Promise<TemplateRecord> {
        this.require(caller, MessagingPermissions.Manage);
        const channel = this.checkChannel(channelRaw);
        this.checkLanguage(language);
        if (!/^[\w.:-]{1,200}$/.test(key)) throw new MessagingError('the template key may contain letters, digits and . _ : -', 400, 'key');
        const b = isObject(body) ? body : {};
        const text = typeof b.text === 'string' ? b.text : '';
        if (!text.trim()) throw new MessagingError('text is required', 400, 'text');
        const subject = typeof b.subject === 'string' && b.subject ? b.subject : null;
        const html = typeof b.html === 'string' && b.html ? b.html : null;
        if (text.length > 100_000 || (html?.length ?? 0) > 200_000 || (subject?.length ?? 0) > 500) throw new MessagingError('the template is too long', 400, 'text');
        this.compileAll({ subject, text, html });
        const existing = (await this.store.getTemplate(key, channel, language)) ?? (this.defaults.has(`${key}\u0000${channel}\u0000${language}`) ? this.defaultRecord(this.defaults.get(`${key}\u0000${channel}\u0000${language}`)!) : undefined);
        const record: TemplateRecord = {
            key,
            channel,
            language,
            subject,
            text,
            html,
            version: (existing?.version ?? 0) + 1,
            updatedAt: this.iso(),
            updatedBy: caller.name ? caller.name.slice(0, 200) : null,
            isDefault: false,
        };
        await this.store.saveTemplate(record);
        await this.audit('messaging.template.save', caller, `messaging:template/${key}/${channel}/${language}`, `Template saved: ${key} ${channel} ${language}`, { key, channel, language, version: record.version });
        return record;
    }

    async resetTemplate(caller: MessagingCaller, key: string, channelRaw: string, language: string): Promise<void> {
        this.require(caller, MessagingPermissions.Manage);
        const channel = this.checkChannel(channelRaw);
        if (!(await this.store.deleteTemplate(key, channel, language))) throw new MessagingError('there is no override to reset', 404);
        await this.audit('messaging.template.reset', caller, `messaging:template/${key}/${channel}/${language}`, `Template reset to its default: ${key} ${channel} ${language}`, { key, channel, language });
    }

    private renderParts(t: { subject?: string | null; text?: string | null; html?: string | null }, data: Record<string, unknown>) {
        try {
            return {
                subject: t.subject ? renderTemplate(t.subject, data, 'text') : null,
                text: t.text ? renderTemplate(t.text, data, 'text') : null,
                html: t.html ? renderTemplate(t.html, data, 'html') : null,
            };
        } catch (err) {
            if (err instanceof TemplateSyntaxError) throw this.syntaxError(t.text ?? '', err);
            throw err;
        }
    }

    /** `400 { error, position, line, column }` (position 0-based, line and column 1-based) of a template that does not compile. */
    private syntaxError(source: string, err: TemplateSyntaxError, field?: string): MessagingError {
        const before = source.slice(0, err.position).split('\n');
        return new MessagingError(field ? `${field}: ${err.message}` : err.message, 400, field, err.position, before.length, before[before.length - 1].length + 1);
    }

    async preview(caller: MessagingCaller, body: unknown) {
        this.require(caller, MessagingPermissions.Manage);
        const b = isObject(body) ? body : {};
        const data = isObject(b.data) ? b.data : {};
        if (isObject(b.source)) {
            const src = { subject: typeof b.source.subject === 'string' ? b.source.subject : null, text: typeof b.source.text === 'string' ? b.source.text : null, html: typeof b.source.html === 'string' ? b.source.html : null };
            this.compileAll(src);
            return this.renderParts(src, data);
        }
        const channel = this.checkChannel(b.channel);
        const t = await this.findTemplate(String(b.key ?? ''), channel, this.checkLanguage(b.language));
        if (!t) throw new MessagingError('template not found', 404, 'key');
        return this.renderParts(t, data);
    }

    async testSend(caller: MessagingCaller, body: unknown): Promise<{ id: string; ids?: string[] }> {
        this.require(caller, MessagingPermissions.Manage);
        const b = isObject(body) ? body : {};
        const to = typeof b.to === 'string' ? [b.to] : Array.isArray(b.to) ? b.to : [];
        // Audited (`messaging.send`) and recorded as created by the real caller
        const { id, ids } = await this.enqueue({ channel: this.checkChannel(b.channel), to: to as string[], template: String(b.key ?? ''), language: typeof b.language === 'string' ? b.language : undefined, data: isObject(b.data) ? b.data : {}, tags: ['test'], priority: 'high' }, caller);
        return ids.length > 1 ? { id, ids } : { id };
    }

    // ---------------------------------------------------------------- send

    /** The subject, text and html of a message: a template rendered with its data, or the given parts, under the rules every message follows. */
    private async contentOf(input: SendInput, channel: Channel, language: string): Promise<{ subject: string | null; text: string | null; html: string | null }> {
        let { subject, text, html } = { subject: input.subject ?? null, text: input.text ?? null, html: input.html ?? null };
        for (const [field, value] of [['subject', subject], ['text', text], ['html', html]] as const) {
            if (value !== null && typeof value !== 'string') throw new MessagingError(`${field} must be a text`, 400, field);
        }
        if (input.data !== undefined && !isObject(input.data)) throw new MessagingError('data must be an object', 400, 'data');
        if (input.template) {
            const t = await this.findTemplate(String(input.template), channel, language);
            if (!t) throw new MessagingError(`unknown template: ${input.template} (${channel}, ${language})`, 400, 'template');
            ({ subject, text, html } = this.renderParts(t, input.data ?? {}));
        }
        if (!text && !html) throw new MessagingError('text or html is required (or a template)', 400, 'text');
        // A line break in a header would let the subject inject other headers
        if (subject) subject = subject.replace(/[\r\n]+/g, ' ');
        if (channel === 'email' && !subject) throw new MessagingError('subject is required for email', 400, 'subject');
        if ((subject?.length ?? 0) > 500) throw new MessagingError('subject is too long (500 characters)', 400, 'subject');
        if ((text?.length ?? 0) + (html?.length ?? 0) > 1_000_000) throw new MessagingError('the message is too large', 400, 'text');
        return { subject, text, html };
    }

    /**
     * What `send` would do with `input`, without doing it: the same permission and checks of the content and the recipients, the template rendered with
     * its data, and per recipient whether the message would be kept or dropped (suppressed, rate limited). Nothing is queued, no provider is called and no
     * recipient is looked up: only the addresses given are shown, and the templates run no code.
     */
    async checkSend(input: SendInput, caller: MessagingCaller = SYSTEM_CALLER): Promise<{ channel: Channel; to: string[]; dropped: string[]; subject: string | null; text: string | null; html: string | null; template: string | null; priority: string; sendAt: string | null }> {
        this.require(caller, MessagingPermissions.Send);
        const raw = input as unknown;
        if (!isObject(raw)) throw new MessagingError('the message must be an object', 400);
        const channel = this.checkChannel(input.channel);
        const category = input.category === undefined ? 'transactional' : input.category;
        if (!(CATEGORIES as readonly string[]).includes(category)) throw new MessagingError(`category must be one of: ${CATEGORIES.join(', ')}`, 400, 'category');
        const priority = input.priority === undefined ? 'normal' : input.priority;
        if (!(PRIORITIES as readonly string[]).includes(priority)) throw new MessagingError(`priority must be one of: ${PRIORITIES.join(', ')}`, 400, 'priority');
        const language = this.checkLanguage(input.language);
        let sendAt: string | null = null;
        if (input.sendAt !== undefined && input.sendAt !== null && input.sendAt !== '') {
            const d = input.sendAt instanceof Date ? input.sendAt : new Date(String(input.sendAt));
            if (Number.isNaN(d.getTime())) throw new MessagingError('sendAt must be a date and time (ISO 8601)', 400, 'sendAt');
            sendAt = this.iso(d);
        }
        if (input.to !== undefined && !Array.isArray(input.to)) throw new MessagingError('to must be a list', 400, 'to');
        const recipients: unknown[] = Array.isArray(input.to) ? input.to : [];
        if (recipients.length === 0) throw new MessagingError('to: at least one recipient is required', 400, 'to');
        if (recipients.length > 50) throw new MessagingError('to: at most 50 recipients', 400, 'to');
        const to = [...new Set(recipients.map((a) => this.normalizeAddress(channel, a)))];
        const content = await this.contentOf(input, channel, language);
        const now = this.now();
        const dropped: string[] = [];
        const limit = this.options.perRecipientPerHour ?? 20;
        const exempt = priority === 'high' && category === 'transactional';
        for (const address of to) {
            const s = await this.store.getSuppression(channel, address);
            if (s && (s.reason !== 'unsubscribe' || category === 'marketing')) dropped.push(`${maskAddress(address)} suppressed (${s.reason})`);
            else if (!exempt && limit > 0 && (await this.store.countRecent(channel, address, this.iso(new Date(now.getTime() - 3_600_000)))) >= limit) dropped.push(`${maskAddress(address)} rate limited`);
        }
        return { channel, to, dropped, ...content, template: input.template ? String(input.template) : null, priority, sendAt };
    }

    private normalizeAddress(channel: Channel, address: unknown): string {
        if (typeof address !== 'string' || !address.trim()) throw new MessagingError('every recipient must be a non-empty string', 400, 'to');
        const a = address.trim();
        if (a.length > 320) throw new MessagingError('a recipient is too long', 400, 'to');
        if (channel === 'email') {
            if (!EMAIL.test(a)) throw new MessagingError(`not a valid email address: ${a}`, 400, 'to');
            return a.toLowerCase();
        }
        return a;
    }

    /** True when a provider that would send on this channel (the named one, when given) supports attachments. */
    supportsAttachments(channel: Channel, provider?: string): boolean {
        return this.chainFor({ channel, providerForced: provider ?? null, attachments: [{ name: '', contentType: '', size: 0 }] } as MessageRecord).length > 0;
    }

    /** Checks the attachments of a send and returns them as base64 with the size taken from the decoded bytes. */
    private normalizeAttachments(raw: unknown): MessageAttachment[] {
        if (raw === undefined || raw === null) return [];
        if (!Array.isArray(raw)) throw new MessagingError('attachments must be a list', 400, 'attachments', undefined, undefined, undefined, 'invalid_attachment');
        if (raw.length > MAX_ATTACHMENTS) throw new MessagingError(`attachments: at most ${MAX_ATTACHMENTS}`, 400, 'attachments', undefined, undefined, undefined, 'too_many_attachments');
        const max = this.options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
        const bad = (message: string, n: number) => new MessagingError(`attachments[${n}]: ${message}`, 400, 'attachments', undefined, undefined, undefined, 'invalid_attachment');
        let total = 0;
        return raw.map((item: unknown, n) => {
            if (!isObject(item)) throw bad('must be an object', n);
            const { name, content } = item;
            // A name is shown and saved by receivers: a path or a control character would let a sender choose where it lands
            if (typeof name !== 'string' || name.length < 1 || name.length > 200 || /[\\/\u0000-\u001f\u007f]/.test(name) || name === '.' || name === '..') {
                throw bad('name: 1 to 200 characters, no path separators or control characters', n);
            }
            const contentType = item.contentType === undefined || item.contentType === null || item.contentType === '' ? 'application/octet-stream' : item.contentType;
            if (typeof contentType !== 'string' || contentType.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(\s*;[ -~]*)?$/.test(contentType)) {
                throw bad('contentType must be a media type such as application/pdf', n);
            }
            let bytes: Buffer;
            if (typeof content === 'string') {
                const b64 = content.replace(/\s+/g, '');
                if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw bad('content must be base64', n);
                // Refused from the length alone, before decoding a huge text
                if (Math.floor((b64.length * 3) / 4) - 2 > max - total) throw this.tooLarge(max);
                bytes = Buffer.from(b64, 'base64');
            } else if (content instanceof Uint8Array) {
                bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
            } else throw bad('content must be base64 text or bytes', n);
            total += bytes.length;
            if (total > max) throw this.tooLarge(max);
            return { name, contentType: contentType.trim(), content: bytes.toString('base64'), size: bytes.length };
        });
    }

    private tooLarge(max: number): MessagingError {
        return new MessagingError(`attachments: at most ${max} bytes in all`, 400, 'attachments', undefined, undefined, undefined, 'attachments_too_large');
    }

    async send(input: SendInput, caller: MessagingCaller = SYSTEM_CALLER): Promise<SendResult> {
        this.require(caller, MessagingPermissions.Send);
        return this.enqueue(input, caller);
    }

    /** Sends in progress per idempotency key in this process: a concurrent duplicate waits for the first and gets its answer. */
    private readonly keyLocks = new Map<string, Promise<unknown>>();

    private async enqueue(input: SendInput, caller: MessagingCaller): Promise<SendResult> {
        const key = isObject(input as unknown) && typeof input.idempotencyKey === 'string' ? input.idempotencyKey : undefined;
        if (!key) return this.enqueueNow(input, caller);
        const previous = this.keyLocks.get(key) ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(() => this.enqueueNow(input, caller));
        this.keyLocks.set(key, run);
        try {
            return await run;
        } finally {
            if (this.keyLocks.get(key) === run) this.keyLocks.delete(key);
        }
    }

    private async enqueueNow(input: SendInput, caller: MessagingCaller): Promise<SendResult> {
        const raw = input as unknown;
        if (!isObject(raw)) throw new MessagingError('the message must be an object', 400);
        const channel = this.checkChannel(input.channel);
        const category = input.category === undefined ? 'transactional' : input.category;
        if (!(CATEGORIES as readonly string[]).includes(category)) throw new MessagingError(`category must be one of: ${CATEGORIES.join(', ')}`, 400, 'category');
        const priority = input.priority === undefined ? 'normal' : input.priority;
        if (!(PRIORITIES as readonly string[]).includes(priority)) throw new MessagingError(`priority must be one of: ${PRIORITIES.join(', ')}`, 400, 'priority');
        const tagsIn = input.tags === undefined ? [] : input.tags;
        if (!Array.isArray(tagsIn) || tagsIn.length > 20 || tagsIn.some((t) => typeof t !== 'string' || !t || t.length > 64)) throw new MessagingError('tags: up to 20 texts of up to 64 characters', 400, 'tags');
        const tags = [...new Set(tagsIn)];
        if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey || input.idempotencyKey.length > 190 || input.idempotencyKey.includes('#'))) throw new MessagingError('idempotencyKey: a text of up to 190 characters without #', 400, 'idempotencyKey');
        if (input.provider !== undefined && (typeof input.provider !== 'string' || input.provider.length > 64)) throw new MessagingError('provider: a provider id', 400, 'provider');
        const language = this.checkLanguage(input.language);
        let sendAt: string | null = null;
        if (input.sendAt !== undefined && input.sendAt !== null && input.sendAt !== '') {
            const d = input.sendAt instanceof Date ? input.sendAt : new Date(String(input.sendAt));
            if (Number.isNaN(d.getTime())) throw new MessagingError('sendAt must be a date and time (ISO 8601)', 400, 'sendAt');
            sendAt = this.iso(d);
        }

        // The same idempotency key within 24 hours: the first message
        const now = this.now();
        if (input.idempotencyKey) {
            const since = this.iso(new Date(now.getTime() - DAY));
            const first = await this.store.findByIdempotencyKey(input.idempotencyKey, since);
            if (first) return this.idempotentAnswer(input.idempotencyKey, first, now);
        }

        // Recipients: the given ones, else what the host resolves for the user
        let recipients: unknown[] = Array.isArray(input.to) ? input.to : [];
        if (input.to !== undefined && !Array.isArray(input.to)) throw new MessagingError('to must be a list', 400, 'to');
        if (recipients.length === 0 && input.userId) {
            if (!this.options.recipientResolver) throw new MessagingError('no recipients: to is empty and the host has no recipient resolver', 400, 'to');
            recipients = await this.options.recipientResolver(String(input.userId), channel);
        }
        if (recipients.length === 0) throw new MessagingError('to: at least one recipient is required', 400, 'to');
        if (recipients.length > 50) throw new MessagingError('to: at most 50 recipients', 400, 'to');
        const all = [...new Set(recipients.map((a) => this.normalizeAddress(channel, a)))];

        // Content: a template rendered now (the log keeps what was sent), or the given parts
        const { subject, text, html } = await this.contentOf(input, channel, language);
        const attachments = this.normalizeAttachments(input.attachments);
        // Providers exist for the channel but none sends files: the caller decides what to do (the reports plugin sends links)
        if (attachments.length > 0 && !this.supportsAttachments(channel, input.provider) && this.providersFor(channel, input.provider).length > 0) {
            throw new MessagingError(`no ${channel} provider${input.provider ? ` named ${input.provider}` : ''} supports attachments`, 400, 'attachments', undefined, undefined, undefined, 'attachments_unsupported');
        }
        const attachmentInfo: AttachmentInfo[] = attachments.map(({ name, contentType, size }) => ({ name, contentType, size }));

        // Suppression and the rate limit, per recipient
        const dropped: string[] = [];
        let kept: string[] = [];
        let suppressedAny = false;
        const limit = this.options.perRecipientPerHour ?? 20;
        const exempt = priority === 'high' && category === 'transactional';
        for (const address of all) {
            const s = await this.store.getSuppression(channel, address);
            if (s && (s.reason !== 'unsubscribe' || category === 'marketing')) {
                dropped.push(`${maskAddress(address)} suppressed (${s.reason})`);
                suppressedAny = true;
                continue;
            }
            if (!exempt && limit > 0 && (await this.store.countRecent(channel, address, this.iso(new Date(now.getTime() - 3_600_000)))) >= limit) {
                dropped.push(`${maskAddress(address)} rate limited`);
                continue;
            }
            kept.push(address);
        }
        const createdAt = this.iso(now);
        const base: MessageRecord = {
            id: newId(now.getTime()),
            channel,
            to: all,
            userId: input.userId ? String(input.userId).slice(0, 200) : null,
            subject,
            text,
            html,
            template: input.template ? String(input.template) : null,
            data: input.data ?? null,
            language: input.template ? language : null,
            category,
            tags,
            priority,
            sendAt,
            idempotencyKey: input.idempotencyKey ?? null,
            providerForced: input.provider ?? null,
            provider: null,
            providerMessageId: null,
            status: 'queued',
            attachments: attachmentInfo,
            attempts: 0,
            providerAttempts: 0,
            nextAttemptAt: null,
            claimToken: null,
            leaseUntil: null,
            error: null,
            createdAt,
            updatedAt: createdAt,
            createdBy: caller.name ? caller.name.slice(0, 200) : null,
        };
        if (kept.length === 0) {
            // Nothing is sent: the final status is the answer
            const status: MessageStatus = suppressedAny ? 'suppressed' : 'rate_limited';
            const message = { ...base, status };
            await this.store.insertMessage(message, { messageId: message.id, status, at: createdAt, detail: dropped.join('; ') });
            await this.audit('messaging.send', caller, `messaging:message/${message.id}`, `Message ${status}`, { id: message.id });
            this.publishStatus(message);
            return { id: message.id, status, ids: [message.id] };
        }
        // Push and chat: one message per recipient (a retry never repeats a delivery that worked for another device or chat);
        // email keeps one message for all its recipients
        const groups = channel === 'email' ? [kept] : kept.map((a) => [a]);
        const made = groups.map((to, n) => ({
            message: { ...base, id: n === 0 ? base.id : newId(now.getTime()), to, idempotencyKey: base.idempotencyKey && n > 0 ? `${base.idempotencyKey}#${n + 1}` : base.idempotencyKey } as MessageRecord,
            event: { messageId: '', status: 'queued' as MessageStatus, at: createdAt, detail: n === 0 && dropped.length ? `dropped: ${dropped.join('; ')}` : null },
            // The content is kept per message (a retry, even after a restart, sends it again) and goes with the message's retention
            ...(attachments.length ? { attachments } : {}),
        }));
        for (const item of made) item.event.messageId = item.message.id;
        try {
            // A key older than the 24 h window is released first so it can be used again
            if (base.idempotencyKey) await this.store.releaseIdempotencyKeys(made.map((m) => m.message.idempotencyKey!), this.iso(new Date(now.getTime() - DAY)));
            // All the messages of one send together: a concurrent duplicate sees all of them or none
            await this.store.insertMessages(made);
        } catch (err) {
            // The unique index: a send with the same key got in first (another process, or this one a moment ago). Its messages are the answer.
            if (err instanceof DuplicateIdempotencyKeyError && input.idempotencyKey) {
                const first = await this.store.findByIdempotencyKey(input.idempotencyKey, this.iso(new Date(now.getTime() - DAY)));
                if (first) return this.idempotentAnswer(input.idempotencyKey, first, now);
            }
            throw err;
        }
        const ids: string[] = [];
        for (const { message } of made) {
            await this.audit('messaging.send', caller, `messaging:message/${message.id}`, 'Message queued', { id: message.id });
            this.publishStatus(message);
            ids.push(message.id);
        }
        this.wake();
        return { id: ids[0], status: 'queued', ids };
    }

    /** The answer for a repeated key: the first message (and, for push and chat, the others made from it: `<key>#2`, `#3`, ...). */
    private async idempotentAnswer(key: string, first: MessageRecord, now: Date): Promise<SendResult> {
        const since = this.iso(new Date(now.getTime() - DAY));
        const ids = [first.id];
        for (let n = 2; ; n++) {
            const next = await this.store.findByIdempotencyKey(`${key}#${n}`, since);
            if (!next) break;
            ids.push(next.id);
        }
        return { id: first.id, status: first.status, ids };
    }

    // -------------------------------------------------------------- worker

    /** Starts the delivery worker (a tick every 2 seconds). */
    startWorker(): void {
        const ms = this.options.tickMs ?? 2000;
        if (this.timer || ms <= 0) return;
        this.timer = setInterval(() => {
            this.tick().catch((err) => this.options.logger?.warn(`messaging: delivery tick failed: ${String(err)}`));
        }, ms);
        this.timer.unref();
    }

    /** Stops claiming; the sends in flight are not cancelled (see `drain`). */
    stopWorker(): void {
        this.stopping = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    /** Stops the worker and waits for the sends in flight to finish, up to `drainMs` (default 30 s). */
    async drain(): Promise<void> {
        this.stopWorker();
        if (this.inflight.size === 0) return;
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([Promise.allSettled([...this.inflight]), new Promise((resolve) => (timer = setTimeout(resolve, this.options.drainMs ?? 30_000)))]);
        clearTimeout(timer);
    }

    /** Wakes the worker after a send. */
    wake(): void {
        if (!this.timer) return;
        setImmediate(() => {
            this.tick().catch((err) => this.options.logger?.warn(`messaging: delivery tick failed: ${String(err)}`));
        });
    }

    /** Sends in flight; shutdown waits for them. */
    private readonly inflight = new Set<Promise<void>>();
    private stopping = false;

    private filling = false;
    private refill = false;
    private claimed = 0;

    /**
     * One pass of the worker: delivers the queued messages that are due, up to `concurrency` at a time, and returns when nothing
     * is left to do; the number handled. A slot that frees is filled at once (a fast message never waits behind a slow send).
     */
    async tick(): Promise<number> {
        // Outside the delivery loop: a slow send never delays handing back the messages of a crashed worker
        await this.requeueStuckSometimes().catch((err) => this.options.logger?.warn(`messaging: requeueing stuck messages failed: ${String(err)}`));
        await this.reloadProvidersSometimes().catch((err) => this.options.logger?.warn(`messaging: reloading the providers failed: ${String(err)}`));
        const before = this.claimed;
        // Another pass is already running: it only has to look again (it waits for the work, this call does not)
        if (this.ticking) {
            await this.fill();
            return 0;
        }
        this.ticking = true;
        try {
            await this.fill();
            await this.settle();
        } finally {
            this.ticking = false;
        }
        return this.claimed - before;
    }

    /** Waits for what is in flight, and for the refills their completion triggers. */
    private async settle(): Promise<void> {
        while (this.inflight.size > 0 || this.filling) {
            if (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
            else await new Promise((resolve) => setTimeout(resolve, 1));
        }
    }

    /** Claims and starts due messages while there are free slots. Only one fill runs at a time; a call during one asks it to look again. */
    private async fill(): Promise<void> {
        if (this.filling) {
            this.refill = true;
            return;
        }
        this.filling = true;
        try {
            do {
                this.refill = false;
                const slots = () => Math.max(1, this.options.concurrency ?? 4) - this.inflight.size;
                while (!this.stopping && slots() > 0) {
                    const queue = await this.store.listDue(this.iso(), 50);
                    let started = 0;
                    for (const listed of queue) {
                        if (this.stopping || slots() <= 0) break;
                        // One conditional statement: still queued and due now; the row delivered is the one claimed, never the listed snapshot
                        const now = this.now();
                        const message = await this.store.claim(listed.id, this.iso(now), { token: newId(now.getTime()), leaseUntil: this.iso(new Date(now.getTime() + (this.options.leaseMs ?? LEASE_MS))) });
                        if (!message) continue;
                        this.claimed++;
                        started++;
                        const run: Promise<void> = this.deliver(message)
                            .catch((err) => this.options.logger?.warn(`messaging: delivering ${message.id} failed: ${String(err)}`))
                            .finally(() => {
                                this.inflight.delete(run);
                                // A slot is free: look for more at once
                                this.fill().catch((err) => this.options.logger?.warn(`messaging: delivery tick failed: ${String(err)}`));
                            });
                        this.inflight.add(run);
                    }
                    if (started === 0) break;
                }
            } while (this.refill);
        } finally {
            this.filling = false;
        }
    }

    private lastStuckCheck = 0;
    private lastProviderReload = 0;
    private reloading?: Promise<void>;
    /** Local provider writes in flight, and a counter of the finished ones: a reload that overlapped one is read again. */
    private providerWrites = 0;
    private providerEpoch = 0;

    /**
     * Stored providers are shared by every process on the database: one added, changed or removed through the API of another
     * process is picked up here, every minute. (The process that made the change applies it at once.)
     */
    private async reloadProvidersSometimes(): Promise<void> {
        const now = this.now().getTime();
        if (now - this.lastProviderReload < PROVIDER_RELOAD_MS) return;
        this.lastProviderReload = now;
        await this.reloadProviders();
    }

    /** Brings the stored providers in line with the database: new and changed ones are (re)started, removed ones are dropped. */
    async reloadProviders(): Promise<void> {
        // One reload at a time: a caller during a reload shares it
        if (this.reloading) return this.reloading;
        this.reloading = this.reloadProvidersOnce().finally(() => (this.reloading = undefined));
        return this.reloading;
    }

    /**
     * Reads the stored providers and applies them in one synchronous step. A provider created, changed or deleted in this
     * process while the list was being read is not undone: the list is read again (a few times) until no local write overlapped it;
     * if one still does, this reload gives way to the next (the changed provider is already right in memory).
     */
    private async reloadProvidersOnce(): Promise<void> {
        let stored: ProviderRecord[] | undefined;
        for (let attempt = 0; attempt < 3 && !stored; attempt++) {
            const epoch = this.providerEpoch;
            const read = await this.store.listProviders();
            if (this.providerWrites === 0 && this.providerEpoch === epoch) stored = read;
            else await new Promise((resolve) => setTimeout(resolve, 5));
        }
        if (!stored) return;
        this.applyStoredProviders(stored);
    }

    private applyStoredProviders(stored: ProviderRecord[]): void {
        const ids = new Set(stored.map((r) => r.id));
        for (const [id, entry] of [...this.providers]) {
            if (!entry.readOnly && !ids.has(id)) {
                this.providers.delete(id);
                this.providerErrors.delete(id);
            }
        }
        for (const record of stored) {
            const known = this.providers.get(record.id);
            if (known?.readOnly) continue;
            if (known?.record && canonical(known.record) === canonical(record)) continue;
            try {
                this.instantiate(record);
                this.providerErrors.delete(record.id);
            } catch (err) {
                const text = err instanceof ProviderSettingsError || (err instanceof MessagingError && err.message === UNDECRYPTABLE) ? err.message : err instanceof Error && /^unknown provider type/.test(err.message) ? err.message : 'invalid settings';
                this.providers.delete(record.id);
                this.providerErrors.set(record.id, text);
                this.options.logger?.warn(`messaging: provider ${record.id} did not start: ${text}`);
            }
        }
        this.syncHealth();
    }


    /** Puts messages whose lease ended (a crashed worker) back in the queue; every process, once a minute. */
    private async requeueStuckSometimes(): Promise<void> {
        const now = this.now().getTime();
        if (now - this.lastStuckCheck < STUCK_CHECK_MS) return;
        this.lastStuckCheck = now;
        await this.store.requeueStuck(this.iso());
    }

    /** The enabled providers of a channel (the named one only, when given). */
    private providersFor(channel: Channel, forced?: string | null): IQdMessageProvider[] {
        return [...this.providers.values()].filter((p) => (p.record ? p.record.enabled : true) && p.provider.channels.includes(channel) && (!forced || p.provider.id === forced)).map((p) => p.provider);
    }

    private chainFor(message: MessageRecord): Array<{ provider: IQdMessageProvider; priority: number }> {
        // A message with attachments goes only to providers that send them
        const enabled = [...this.providers.values()].filter((p) => (p.record ? p.record.enabled : true) && p.provider.channels.includes(message.channel) && (!message.attachments?.length || p.provider.attachments === true));
        if (message.providerForced) return enabled.filter((p) => p.provider.id === message.providerForced);
        return enabled.sort((a, b) => a.priority - b.priority || (a.provider.id < b.provider.id ? -1 : 1));
    }

    /**
     * Writes a status change guarded by the claim (while the message is ours) or by the statuses it may leave (a webhook, a
     * cancel, a retry); false when the guard no longer holds, in which case nothing was written.
     */
    private async move(message: MessageRecord, status: MessageStatus, detail: string | null, onlyFrom?: MessageStatus[]): Promise<boolean> {
        const at = this.iso();
        // A failed message waits for nothing
        if (status === 'failed') message.nextAttemptAt = null;
        const guard = onlyFrom ? { onlyFrom } : message.claimToken ? { claimToken: message.claimToken } : { onlyFrom: [message.status] };
        message.status = status;
        message.updatedAt = at;
        // Leaving `sending` ends the claim
        if (status !== 'sending') {
            message.claimToken = null;
            message.leaseUntil = null;
        }
        const written = await this.store.updateMessage(message, { messageId: message.id, status, at, detail }, guard);
        if (written) this.publishStatus(message);
        else this.options.logger?.warn(`messaging: message ${message.id} changed while it was being handled (${status} discarded)`);
        return written;
    }

    private async deliver(message: MessageRecord): Promise<void> {
        // Suppression is checked again now: an address may have bounced, complained or unsubscribed since it was queued (sendAt, retries)
        const live: string[] = [];
        for (const address of message.to) {
            const s = await this.store.getSuppression(message.channel, address);
            if (!(s && (s.reason !== 'unsubscribe' || message.category === 'marketing'))) live.push(address);
        }
        if (live.length === 0) {
            message.error = null;
            await this.move(message, 'suppressed', 'every recipient is suppressed now');
            return;
        }
        if (live.length < message.to.length) message.to = live;
        let chain = this.chainFor(message);
        // A send forced to a provider this process does not know may name one added through another process: read the stored providers once before failing
        if (chain.length === 0 && message.providerForced && !this.providers.has(message.providerForced)) {
            await this.reloadProviders().catch((err) => this.options.logger?.warn(`messaging: reloading the providers failed: ${String(err)}`));
            this.lastProviderReload = this.now().getTime();
            chain = this.chainFor(message);
        }
        // The position in the failover chain follows the provider's id, so reordering the providers never moves a message in flight
        let index = message.provider ? chain.findIndex((c) => c.provider.id === message.provider) : 0;
        if (index < 0) {
            // The provider it was on is gone or disabled: from the start of the chain
            index = 0;
            message.providerAttempts = 0;
        }
        if (index >= chain.length) {
            message.error = chain.length === 0 ? `no provider for the ${message.channel} channel${message.providerForced ? ` named ${message.providerForced}` : ''}${message.attachments?.length ? ' that supports attachments' : ''}` : 'every provider failed';
            await this.move(message, 'failed', message.error);
            return;
        }
        const { provider } = chain[index];
        // The content of the attachments is read from the store on every attempt: a retry never depends on memory
        let attachments: MessageAttachment[] = [];
        if (message.attachments?.length) {
            attachments = await this.store.getAttachments(message.id);
            if (attachments.length !== message.attachments.length) {
                message.error = 'the attachments of this message are no longer stored';
                await this.move(message, 'failed', message.error);
                return;
            }
        }
        message.provider = provider.id;
        message.attempts += 1;
        message.providerAttempts += 1;
        const outbound: OutboundMessage = {
            id: message.id,
            channel: message.channel,
            to: message.to,
            ...(message.subject ? { subject: message.subject } : {}),
            ...(message.text ? { text: message.text } : {}),
            ...(message.html ? { html: message.html } : {}),
            ...(message.data ? { data: message.data } : {}),
            category: message.category,
            tags: message.tags,
            priority: message.priority,
            ...(this.headersFor(message) ? { headers: this.headersFor(message) } : {}),
            ...(attachments.length ? { attachments } : {}),
        };
        try {
            const result = await this.sendWithDeadline(provider, outbound);
            for (const address of result.invalidAddresses ?? []) await this.suppress(message.channel, address, 'invalid', 'the provider refused the address');
            message.providerMessageId = result.providerMessageId.slice(0, 200);
            message.error = null;
            message.nextAttemptAt = null;
            this.healthHandles.get(provider.id)?.ok();
            const written = await this.move(message, result.status, `${provider.id} accepted it (attempt ${message.providerAttempts})`);
            // Some recipients were accepted and others temporarily refused: sent, with an event naming the addresses not accepted
            if (written && result.notAccepted?.length) {
                const note = { messageId: message.id, status: message.status, at: this.iso(), detail: `${provider.id}: not accepted (temporary): ${result.notAccepted.map(maskAddress).join(', ')}` };
                await this.store.updateMessage(message, note, { onlyFrom: [message.status] });
            }
        } catch (err) {
            await this.onFailure(message, chain, index, err);
        }
    }

    /** The provider's send with an overall deadline (every protocol step included); past it the send is a temporary error. */
    private async sendWithDeadline(provider: IQdMessageProvider, outbound: OutboundMessage): Promise<ProviderSendResult> {
        const ms = this.options.sendDeadlineMs ?? SEND_DEADLINE_MS;
        const controller = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                // The signal aborts the connections the send holds (HTTP calls, the SMTP socket): a slow server cannot accept it after the deadline
                runWithSendSignal(controller.signal, () => provider.send(outbound)),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        controller.abort();
                        reject(new ProviderError(`the send did not finish within ${Math.round(ms / 1000)} s`, false, 'deadline'));
                    }, ms);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    private async onFailure(message: MessageRecord, chain: Array<{ provider: IQdMessageProvider }>, index: number, err: unknown): Promise<void> {
        const providerId = chain[index].provider.id;
        const pe = err instanceof ProviderError ? err : new ProviderError(err instanceof Error ? err.message : String(err), false, 'unexpected');
        message.error = pe.message.slice(0, 500);
        // A temporary error (the provider unreachable, a deadline, a rate limit) fails the entry; a permanent one is about the message, not the provider
        if (!pe.permanent) this.healthHandles.get(providerId)?.failing(pe.message);
        if (pe.permanent) {
            for (const address of pe.invalidAddresses ?? []) await this.suppress(message.channel, address, 'invalid', pe.message);
            await this.move(message, 'failed', `${providerId}: ${pe.message}`);
            return;
        }
        const now = this.now().getTime();
        if (message.providerAttempts <= BACKOFF_SECONDS.length) {
            // A provider's Retry-After never holds a message longer than the largest backoff (2 h)
            const delay = Math.min(pe.retryAfterSeconds ?? BACKOFF_SECONDS[message.providerAttempts - 1], BACKOFF_SECONDS[BACKOFF_SECONDS.length - 1]);
            message.nextAttemptAt = this.iso(new Date(now + delay * 1000));
            await this.move(message, 'queued', `${providerId}: ${pe.message}; retry ${message.providerAttempts} in ${delay} s`);
            return;
        }
        // This provider is out of attempts: the next one, from the start
        if (index + 1 < chain.length) {
            message.provider = chain[index + 1].provider.id;
            message.providerAttempts = 0;
            message.nextAttemptAt = this.iso(new Date(now));
            await this.move(message, 'queued', `${providerId}: ${pe.message}; failing over to the next provider`);
            return;
        }
        await this.move(message, 'failed', `${providerId}: ${pe.message}; no provider is left`);
    }

    private headersFor(message: MessageRecord): Record<string, string> | undefined {
        if (message.channel !== 'email' || message.category !== 'marketing' || !this.options.publicUrl || message.to.length !== 1) return undefined;
        const url = this.unsubscribeUrl(message.channel, message.to[0]);
        return { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
    }

    private publishStatus(message: MessageRecord): void {
        this.eventBus?.publish('messaging:status', { id: message.id, channel: message.channel, status: message.status }).catch(() => undefined);
    }

    // ------------------------------------------------------------ messages

    /** Caller without `messaging:manage` sees masked addresses and no bodies. */
    private view(message: MessageRecord, caller: MessagingCaller) {
        const full = caller.can(MessagingPermissions.Manage);
        const base = {
            id: message.id,
            channel: message.channel,
            to: full ? message.to : message.to.map(maskAddress),
            userId: message.userId,
            template: message.template,
            language: message.language,
            category: message.category,
            tags: message.tags,
            priority: message.priority,
            sendAt: message.sendAt,
            idempotencyKey: message.idempotencyKey,
            provider: message.provider,
            providerMessageId: message.providerMessageId,
            status: message.status,
            attempts: message.attempts,
            nextAttemptAt: message.nextAttemptAt,
            error: full ? message.error : null,
            // Name, type and size only, never the content
            attachments: message.attachments ?? [],
            createdAt: message.createdAt,
            updatedAt: message.updatedAt,
            createdBy: message.createdBy,
        };
        return { ...base, subject: full ? message.subject : null, text: full ? message.text : null, html: full ? message.html : null, data: full ? message.data : null };
    }

    parseQuery(q: Record<string, unknown>): MessageQuery {
        const one = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
        const status = one(q.status);
        if (status && !(MESSAGE_STATUSES as readonly string[]).includes(status)) throw new MessagingError(`status must be one of: ${MESSAGE_STATUSES.join(', ')}`, 400, 'status');
        const channel = one(q.channel);
        if (channel) this.checkChannel(channel);
        const date = (v: unknown, field: string) => {
            const s = one(v);
            if (!s) return undefined;
            const d = new Date(s);
            if (Number.isNaN(d.getTime())) throw new MessagingError(`${field} must be a date`, 400, field);
            return d.toISOString();
        };
        const { skip, size } = pageParams(q);
        return {
            status: status as MessageStatus | undefined,
            channel: channel as Channel | undefined,
            to: one(q.to)?.toLowerCase(),
            template: one(q.template),
            tag: one(q.tag),
            since: date(q.since, 'since'),
            until: date(q.until, 'until'),
            skip,
            take: size,
        };
    }

    async listMessages(caller: MessagingCaller, query: MessageQuery) {
        this.require(caller, MessagingPermissions.Read);
        const { items, total } = await this.store.listMessages(query);
        return { items: items.map((m) => this.view(m, caller)), total };
    }

    async getMessage(caller: MessagingCaller, id: string) {
        this.require(caller, MessagingPermissions.Read);
        const m = await this.store.getMessage(id);
        if (!m) throw new MessagingError('message not found', 404);
        const events = await this.store.listEvents(id);
        const v = this.view(m, caller);
        return { ...v, rendered: { subject: v.subject, text: v.text, html: v.html }, events: events.map((e) => ({ status: e.status, at: e.at, detail: caller.can(MessagingPermissions.Manage) ? e.detail : null })) };
    }

    async retry(caller: MessagingCaller, id: string) {
        this.require(caller, MessagingPermissions.Manage);
        const m = await this.store.getMessage(id);
        if (!m) throw new MessagingError('message not found', 404);
        if (m.status !== 'failed') throw new MessagingError('only a failed message can be retried', 409);
        m.provider = null;
        m.providerAttempts = 0;
        m.nextAttemptAt = null;
        m.error = null;
        // Conditional: only while it is still failed (another retry, or nothing else, changed it)
        if (!(await this.move(m, 'queued', `retried by ${caller.name ?? 'system'}`, ['failed']))) throw new MessagingError('only a failed message can be retried', 409);
        await this.audit('messaging.retry', caller, `messaging:message/${id}`, 'Message retried', { id });
        this.wake();
        return this.getMessage(caller, id);
    }

    async cancel(caller: MessagingCaller, id: string) {
        this.require(caller, MessagingPermissions.Manage);
        const m = await this.store.getMessage(id);
        if (!m) throw new MessagingError('message not found', 404);
        if (m.status !== 'queued') throw new MessagingError('only a queued message can be cancelled', 409);
        // Conditional on `queued`: a worker that claimed it first wins and the cancel is a 409
        if (!(await this.move(m, 'cancelled', `cancelled by ${caller.name ?? 'system'}`, ['queued']))) throw new MessagingError('only a queued message can be cancelled', 409);
        await this.audit('messaging.cancel', caller, `messaging:message/${id}`, 'Message cancelled', { id });
        return this.getMessage(caller, id);
    }

    async stats(caller: MessagingCaller, sinceRaw?: unknown) {
        this.require(caller, MessagingPermissions.Read);
        let since = this.iso(new Date(this.now().getTime() - DAY));
        if (typeof sinceRaw === 'string' && sinceRaw) {
            const d = new Date(sinceRaw);
            if (Number.isNaN(d.getTime())) throw new MessagingError('since must be a date', 400, 'since');
            since = d.toISOString();
        }
        return { since, ...(await this.store.stats(since)) };
    }

    /** The daily cleanup: delivered, sent and failed messages older than `retentionDays`; the count. */
    async cleanup(): Promise<number> {
        const days = this.options.retentionDays ?? 90;
        const before = this.iso(new Date(this.now().getTime() - days * DAY));
        // The capture inbox ages out with the log
        const captured = await this.store.deleteCaptureOlderThan(before);
        return (await this.store.deleteOlderThan(before)) + captured;
    }

    // ------------------------------------------------------- suppressions

    private async suppress(channel: Channel, address: string, reason: SuppressionReason, detail: string | null): Promise<boolean> {
        const a = channel === 'email' ? address.trim().toLowerCase() : address.trim();
        return this.store.addSuppression({ channel, address: a, reason, createdAt: this.iso(), detail });
    }

    async listSuppressions(caller: MessagingCaller, q: Record<string, unknown>) {
        this.require(caller, MessagingPermissions.Admin);
        const { skip, size } = pageParams(q);
        const channel = typeof q.channel === 'string' && q.channel ? this.checkChannel(q.channel) : undefined;
        return this.store.listSuppressions({ channel, q: typeof q.q === 'string' && q.q ? q.q : undefined, skip, take: size });
    }

    async addSuppression(caller: MessagingCaller, body: unknown): Promise<SuppressionRecord> {
        this.require(caller, MessagingPermissions.Admin);
        const b = isObject(body) ? body : {};
        const channel = this.checkChannel(b.channel);
        const address = this.normalizeAddress(channel, b.address);
        const reason = b.reason === undefined ? 'manual' : b.reason;
        if (typeof reason !== 'string' || !(SUPPRESSION_REASONS as readonly string[]).includes(reason)) throw new MessagingError(`reason must be one of: ${SUPPRESSION_REASONS.join(', ')}`, 400, 'reason');
        const record: SuppressionRecord = { channel, address, reason: reason as SuppressionReason, createdAt: this.iso(), detail: typeof b.detail === 'string' ? b.detail.slice(0, 500) : null };
        if (!(await this.store.addSuppression(record))) throw new MessagingError('the address is suppressed already', 409);
        await this.audit('messaging.suppression.add', caller, `messaging:suppression/${channel}/${maskAddress(address)}`, `Suppressed ${channel} ${maskAddress(address)} (${record.reason})`, { channel, reason: record.reason });
        return record;
    }

    async removeSuppression(caller: MessagingCaller, channelRaw: string, addressRaw: string): Promise<void> {
        this.require(caller, MessagingPermissions.Admin);
        const channel = this.checkChannel(channelRaw);
        const address = channel === 'email' ? addressRaw.trim().toLowerCase() : addressRaw.trim();
        if (!(await this.store.removeSuppression(channel, address))) throw new MessagingError('suppression not found', 404);
        await this.audit('messaging.suppression.remove', caller, `messaging:suppression/${channel}/${maskAddress(address)}`, `Suppression removed: ${channel} ${maskAddress(address)}`, { channel });
    }

    // --------------------------------------------------------- unsubscribe

    private sign(payload: string): string {
        return createHmac('sha256', this.signSecret).update(payload).digest('hex');
    }

    /** A signed link that unsubscribes the address from marketing messages (`GET/POST /api/qd/messaging/unsubscribe?t=`). */
    unsubscribeUrl(channel: Channel, address: string): string {
        const payload = Buffer.from(`${channel}\n${address}`).toString('base64url');
        const base = (this.options.publicUrl ?? '').replace(/\/+$/, '');
        return `${base}/api/qd/messaging/unsubscribe?t=${payload}.${this.sign(payload)}`;
    }

    /** The channel and address of a valid unsubscribe link; throws 400 for any other text (never anything else). */
    verifyUnsubscribe(token: string): { channel: Channel; address: string } {
        const [payload, mac, extra] = String(token).split('.');
        const bad = () => new MessagingError('the unsubscribe link is not valid', 400);
        if (!payload || !mac || extra !== undefined) throw bad();
        const given = Buffer.from(mac);
        const expected = Buffer.from(this.sign(payload));
        // Compared as bytes: a multibyte character has the length of the text but not of the bytes
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw bad();
        const [channel, address] = Buffer.from(payload, 'base64url').toString().split('\n');
        if (!address) throw bad();
        return { channel: this.checkChannel(channel), address };
    }

    async unsubscribe(token: string): Promise<{ channel: Channel; address: string }> {
        const { channel, address } = this.verifyUnsubscribe(token);
        await this.suppress(channel, address, 'unsubscribe', 'unsubscribed through the link');
        await this.audit('messaging.suppression.add', SYSTEM_CALLER, `messaging:suppression/${channel}/${maskAddress(address)}`, `Unsubscribed ${channel} ${maskAddress(address)}`, { channel, reason: 'unsubscribe' });
        return { channel, address };
    }

    // ----------------------------------------------------------- providers

    private providerJson(id: string) {
        const entry = this.providers.get(id);
        const record = entry?.record;
        const secrets = this.secretKeys(record?.type ?? entry?.provider.type ?? '');
        const opened = record ? this.openSettingsSafe(record.type, record.settings) : { settings: {}, undecryptable: [] as string[] };
        const settings = Object.fromEntries(Object.entries(opened.settings).map(([k, v]) => [k, secrets.has(k) ? maskSecret(v) : v]));
        const error = opened.undecryptable.length > 0 ? UNDECRYPTABLE : (this.providerErrors.get(id) ?? undefined);
        return {
            id,
            type: entry?.provider.type ?? record?.type,
            channels: entry?.provider.channels ?? record?.channels,
            attachments: entry?.provider.attachments === true,
            settings,
            priority: entry?.priority ?? record?.priority ?? 100,
            enabled: record ? record.enabled : true,
            readOnly: entry?.readOnly ?? false,
            ...(error ? { error } : {}),
            // Present (false) only when a provider says it does not verify its server's certificate
            ...((entry?.provider as { certificateVerified?: boolean } | undefined)?.certificateVerified === false ? { certificateVerified: false } : {}),
        };
    }

    async listProviders(caller: MessagingCaller, query: Record<string, unknown> = {}) {
        this.require(caller, MessagingPermissions.Admin);
        const { skip, size } = pageParams(query);
        const stored = await this.store.listProviders();
        const ids = new Set([...this.providers.keys(), ...stored.map((p) => p.id)]);
        const items = [...ids].map((id) => {
            const j = this.providerJson(id);
            if (j.type === undefined) {
                const record = stored.find((p) => p.id === id)!;
                return { ...j, type: record.type, channels: record.channels, priority: record.priority, enabled: record.enabled };
            }
            return j;
        });
        items.sort((a, b) => (a.priority as number) - (b.priority as number) || (a.id < b.id ? -1 : 1));
        return { items: items.slice(skip, skip + size), total: items.length };
    }

    private async saveProviderRecord(caller: MessagingCaller, id: string, body: unknown, creating: boolean) {
        this.require(caller, MessagingPermissions.Admin);
        if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) throw new MessagingError('the provider id may contain letters, digits and . _ - (up to 64)', 400, 'id');
        const existing = this.providers.get(id);
        if (existing?.readOnly) throw new MessagingError('this provider is registered in code and cannot be changed here', 409);
        const stored = (await this.store.listProviders()).find((p) => p.id === id);
        if (creating && (existing || stored)) throw new MessagingError('a provider with this id exists', 409, 'id');
        if (!creating && !stored) throw new MessagingError('provider not found', 404);
        const b = isObject(body) ? body : {};
        const typeName = String(b.type ?? stored?.type ?? '');
        const type = this.providerTypes.get(typeName);
        if (!type) throw new MessagingError(`unknown provider type: ${typeName || '(missing)'}. Known: ${[...this.providerTypes.keys()].join(', ')}`, 400, 'type');
        const incoming = isObject(b.settings) ? b.settings : {};
        const secrets = this.secretKeys(type.type);
        const previous = stored ? this.openSettings(stored.type, stored.settings) : {};
        // A value the server itself produced (`enc1:`) is never accepted back
        for (const def of type.settings) {
            const v = incoming[def.key];
            if (secrets.has(def.key) && typeof v === 'string' && v.startsWith('enc1:')) throw new MessagingError(`${def.key}: not a valid value`, 400, def.key);
        }
        const merged: Record<string, unknown> = { ...(stored && stored.type === type.type ? previous : {}) };
        // Pointing a stored provider at another endpoint would hand its secrets to whoever runs it: the secrets must be sent again
        if (stored && stored.type === type.type) {
            const moved = type.settings.some((def) => ENDPOINT_SETTINGS.has(def.key) && def.key in incoming && String(incoming[def.key] ?? '') !== String(previous[def.key] ?? def.default ?? ''));
            if (moved) {
                for (const key of secrets) {
                    if (!previous[key]) continue;
                    const v = incoming[key];
                    if (typeof v !== 'string' || v === '' || v.startsWith(SECRET_MASK_PREFIX)) throw new MessagingError('secrets required: a changed endpoint needs its secrets sent again', 400, key);
                    delete merged[key];
                }
            }
        }
        for (const def of type.settings) {
            if (!(def.key in incoming)) continue;
            const v = incoming[def.key];
            // The masked value of a secret means "unchanged"
            if (secrets.has(def.key) && (v === undefined || v === null || v === '' || (typeof v === 'string' && v.startsWith(SECRET_MASK_PREFIX)))) continue;
            if (def.type === 'number' && v !== undefined && v !== null && v !== '') {
                // A number is stored as a number (a form may send "587")
                const n = Number(v);
                if (!Number.isFinite(n)) throw new MessagingError(`${def.key} must be a number`, 400, def.key);
                merged[def.key] = n;
                continue;
            }
            merged[def.key] = v;
        }
        for (const def of type.settings) if (def.default !== undefined && merged[def.key] === undefined) merged[def.key] = def.default;
        for (const def of type.settings) {
            if (def.required && (merged[def.key] === undefined || merged[def.key] === '')) throw new MessagingError(`${def.key} is required`, 400, def.key);
        }
        const channels = Array.isArray(b.channels) ? (b.channels as unknown[]).map((c) => this.checkChannel(c)) : (stored?.channels ?? [...type.channels]);
        if (channels.length === 0) throw new MessagingError('channels: at least one', 400, 'channels');
        for (const c of channels) if (!type.channels.includes(c)) throw new MessagingError(`the ${type.type} provider does not support the ${c} channel`, 400, 'channels');
        const record: ProviderRecord = {
            id,
            type: type.type,
            channels,
            settings: this.sealSettings(type.type, merged),
            priority: Number.isFinite(Number(b.priority)) ? Math.trunc(Number(b.priority)) : (stored?.priority ?? 100),
            enabled: b.enabled === undefined ? (stored?.enabled ?? true) : b.enabled === true,
        };
        // A reload that read the store before this change is finished must not undo it: it waits out (and retries after) a local write
        this.providerWrites++;
        try {
            // It must start with these settings
            try {
                const provider = type.create(id, merged, this.storedDeps);
                const withChannels = Object.create(provider, { channels: { value: channels } }) as IQdMessageProvider;
                this.providers.set(id, { provider: withChannels, priority: record.priority, readOnly: false, record });
            } catch (err) {
                // Never the provider's own words: a file it tried to read, a library's message
                if (err instanceof ProviderSettingsError) throw new MessagingError(err.message, 400, err.field);
                throw new MessagingError('invalid settings', 400, 'settings');
            }
            await this.store.saveProvider(record);
        } finally {
            this.providerWrites--;
            this.providerEpoch++;
        }
        this.providerErrors.delete(id);
        this.syncHealth();
        this.providersChanged(id);
        await this.audit(creating ? 'messaging.provider.create' : 'messaging.provider.update', caller, `messaging:provider/${id}`, `Provider ${creating ? 'created' : 'updated'}: ${id} (${type.type})`, { id, type: type.type, channels, enabled: record.enabled });
        return this.providerJson(id);
    }

    createProvider(caller: MessagingCaller, body: unknown) {
        const id = isObject(body) ? String(body.id ?? '') : '';
        return this.saveProviderRecord(caller, id, body, true);
    }

    updateProvider(caller: MessagingCaller, id: string, body: unknown) {
        return this.saveProviderRecord(caller, id, body, false);
    }

    /** Tells every copy to read the providers again at once (contract 35.7); the one-minute reload is the safety net when this fails. */
    private providersChanged(id: string): void {
        this.eventBus?.publish('messaging:providers-changed', { id }).catch(() => undefined);
    }

    async deleteProvider(caller: MessagingCaller, id: string): Promise<void> {
        this.require(caller, MessagingPermissions.Admin);
        if (this.providers.get(id)?.readOnly) throw new MessagingError('this provider is registered in code and cannot be deleted here', 409);
        this.providerWrites++;
        try {
            if (!(await this.store.deleteProvider(id))) throw new MessagingError('provider not found', 404);
            this.providers.delete(id);
            this.providerErrors.delete(id);
        } finally {
            this.providerWrites--;
            this.providerEpoch++;
        }
        this.syncHealth();
        this.providersChanged(id);
        await this.audit('messaging.provider.delete', caller, `messaging:provider/${id}`, `Provider deleted: ${id}`, { id });
    }

    async testProvider(caller: MessagingCaller, id: string): Promise<{ ok: boolean; error?: string }> {
        this.require(caller, MessagingPermissions.Admin);
        const entry = this.providers.get(id);
        if (!entry) throw new MessagingError('provider not found', 404);
        try {
            await entry.provider.test?.();
            return { ok: true };
        } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
    }

    // ------------------------------------------------------------ webhooks

    /** A provider's webhook: verified by the provider, then statuses and suppressions follow. Throws 401 for a bad signature, 404 for an unknown provider. */
    async handleWebhook(providerId: string, request: ProviderWebhookRequest): Promise<number> {
        const entry = this.providers.get(providerId);
        if (!entry || typeof entry.provider.parseWebhook !== 'function') throw new MessagingError('unknown provider', 404);
        let events;
        try {
            events = entry.provider.parseWebhook(request);
        } catch (err) {
            if (err instanceof MessagingError) throw err;
            throw new MessagingError(err instanceof Error ? err.message : 'bad webhook', 400);
        }
        let applied = 0;
        for (const event of events) {
            const message = await this.store.findByProviderMessageId(providerId, event.providerMessageId);
            if (!message) continue; // not ours (or deleted): ignored
            const detail = event.detail ?? null;
            if (event.status === 'event') {
                await this.store.updateMessage(message, { messageId: message.id, status: message.status, at: this.iso(), detail: `${providerId}: ${detail ?? 'event'}` }, { onlyFrom: [message.status] });
                continue;
            }
            const from = message.status;
            const allowed: Record<string, MessageStatus[]> = {
                delivered: ['sent'],
                bounced: ['sent', 'delivered'],
                complained: ['sent', 'delivered'],
                failed: ['sent', 'sending'],
            };
            if (!allowed[event.status]?.includes(from)) continue;
            if (event.status === 'bounced' || event.status === 'complained') {
                // One address of several: the message was delivered to the others, so only the event is recorded
                const single = message.to.length === 1 && !!event.address && event.address.toLowerCase() === message.to[0].toLowerCase();
                if (!single) {
                    await this.store.updateMessage(message, { messageId: message.id, status: message.status, at: this.iso(), detail: `${providerId}: ${event.status} for ${event.address ? maskAddress(event.address) : 'a recipient'} (one of ${message.to.length})` }, { onlyFrom: [message.status] });
                    continue;
                }
            }
            // Conditional on the status it was read in: a retry, a cancel or the worker's own result may have changed it meanwhile
            if (!(await this.move(message, event.status, `${providerId}: ${detail ?? event.status}`, allowed[event.status]))) continue;
            applied++;
            if (event.status === 'complained' || (event.status === 'bounced' && event.hard)) {
                await this.suppress(message.channel, message.to[0], event.status === 'complained' ? 'complaint' : 'bounce', detail);
            }
        }
        return applied;
    }

    // -------------------------------------------------------------- capture

    private async capture(m: OutboundMessage): Promise<void> {
        const attachments = (m.attachments ?? []).map(({ name, contentType, size }) => ({ name, contentType, size }));
        const record: CaptureRecord = { id: newId(this.now().getTime()), messageId: m.id, channel: m.channel, to: m.to, subject: m.subject ?? null, text: m.text ?? null, html: m.html ?? null, data: m.data ?? null, attachments, createdAt: this.iso() };
        await this.store.addCapture(record, m.attachments);
    }

    /** One attachment of a capture item (`messaging:manage`, like the bodies): its bytes and type. */
    async getCaptureAttachment(caller: MessagingCaller, id: string, index: number): Promise<{ name: string; contentType: string; content: Buffer }> {
        this.require(caller, MessagingPermissions.Manage);
        const item = await this.store.getCapture(id);
        const a = item && Number.isInteger(index) && index >= 0 ? (await this.store.getAttachments(id))[index] : undefined;
        if (!item || !a) throw new MessagingError('not found', 404);
        return { name: a.name, contentType: a.contentType, content: Buffer.from(a.content, 'base64') };
    }

    async listCapture(caller: MessagingCaller, query: Record<string, unknown> = {}) {
        this.require(caller, MessagingPermissions.Read);
        const { skip, size } = pageParams(query);
        const { items, total } = await this.store.listCapture(skip, size);
        const full = caller.can(MessagingPermissions.Manage);
        return { items: items.map((c) => ({ id: c.id, channel: c.channel, to: full ? c.to : c.to.map(maskAddress), subject: full ? c.subject : null, text: full ? c.text : null, html: full ? c.html : null, data: full ? c.data : null, attachments: c.attachments ?? [], createdAt: c.createdAt })), total };
    }

    async clearCapture(caller: MessagingCaller): Promise<void> {
        this.require(caller, MessagingPermissions.Manage);
        await this.store.clearCapture();
        await this.audit('messaging.capture.clear', caller, 'messaging:capture', 'Capture inbox emptied');
    }
}

