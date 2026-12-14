import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import type { AuditEntry, ICliEventBus } from '@qodalis/cli-server-abstractions';
import { BUILTIN_PROVIDER_TYPES } from './builtin-providers';
import {
    BACKOFF_SECONDS,
    CATEGORIES,
    CHANNELS,
    MESSAGE_STATUSES,
    MessagingError,
    MessagingPermissions,
    PRIORITIES,
    ProviderError,
    SUPPRESSION_REASONS,
    SECRET_MASK_PREFIX,
    maskAddress,
    maskSecret,
    newId,
    type CaptureRecord,
    type Channel,
    type ICliMessageProvider,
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
}

export interface SendResult {
    id: string;
    status: MessageStatus;
}

/** The public face of the plugin for other plugins and the host (`context.services.get('messaging')`). */
export interface ICliMessaging {
    send(message: SendInput, caller?: MessagingCaller): Promise<SendResult>;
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
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const DAY = 86_400_000;
const STUCK_MS = 5 * 60_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The delivery log, templates, providers and suppressions: the logic behind the API, the commands and MCP. */
export class MessagingService implements ICliMessaging {
    readonly store: MessagingStore;
    eventBus?: ICliEventBus;
    private readonly providerTypes = new Map<string, ProviderType>();
    private readonly providers = new Map<string, { provider: ICliMessageProvider; priority: number; readOnly: boolean; record?: ProviderRecord }>();
    private readonly defaults = new Map<string, TemplateDefault & { language: string; version: number }>();
    private timer?: NodeJS.Timeout;
    private ticking = false;
    private again = false;
    private readonly key: Buffer;
    private readonly deps: ProviderDeps;
    /** Failed to start a stored provider (type unknown, settings invalid): shown in the list. */
    readonly providerErrors = new Map<string, string>();
    private signSecret: string;

    constructor(readonly options: MessagingServiceOptions) {
        this.store = options.store;
        this.signSecret = options.secret || randomBytes(32).toString('hex');
        this.key = scryptSync(this.signSecret, 'qcli-messaging', 32);
        for (const type of BUILTIN_PROVIDER_TYPES) this.providerTypes.set(type.type, type);
        this.deps = {
            fetch: options.fetch ?? ((input, init) => fetch(input, init)),
            now: () => this.now(),
            logger: options.logger,
            capture: (m) => this.capture(m),
        };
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

    private openSettings(type: string, settings: Record<string, unknown>): Record<string, unknown> {
        const secrets = this.secretKeys(type);
        return Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, secrets.has(k) && typeof v === 'string' ? this.decrypt(v) : v]));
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

    /** Registers a provider instance made in code (read-only in the Console); `priority` orders the failover (lower first). */
    addProvider(provider: ICliMessageProvider, priority = 100): void {
        this.providers.set(provider.id, { provider, priority, readOnly: true });
    }

    /** Registers a built-in provider (`console` or `capture`, all channels) as a code provider. */
    addBuiltinProvider(type: 'console' | 'capture', id: string = type, priority = 1000): void {
        this.addProvider(this.providerTypes.get(type)!.create(id, {}, this.deps), priority);
    }

    async start(): Promise<void> {
        await this.store.ready;
        await this.startStored();
        await this.store.requeueStuck(this.iso(new Date(this.now().getTime() - STUCK_MS)), this.iso());
    }

    private async startStored(): Promise<void> {
        for (const record of await this.store.listProviders()) {
            const known = this.providers.get(record.id);
            if (known?.readOnly) continue;
            try {
                this.instantiate(record);
                this.providerErrors.delete(record.id);
            } catch (err) {
                this.providerErrors.set(record.id, err instanceof Error ? err.message : String(err));
                this.options.logger?.warn(`messaging: provider ${record.id} did not start: ${this.providerErrors.get(record.id)}`);
            }
        }
    }

    private instantiate(record: ProviderRecord): void {
        const type = this.providerTypes.get(record.type);
        if (!type) throw new Error(`unknown provider type: ${record.type} (is its package installed?)`);
        const provider = type.create(record.id, this.openSettings(record.type, record.settings), this.deps);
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
        return { key: t.key, language: t.language, channel: t.channel, subject: t.subject ?? null, text: t.text, html: t.html ?? null, version: t.version, updatedAt: '', updatedBy: null, isDefault: true };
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


    async listTemplates(caller: MessagingCaller) {
        this.require(caller, MessagingPermissions.Manage);
        const overrides = await this.store.listTemplates();
        const out = new Map<string, TemplateRecord>();
        for (const d of this.defaults.values()) out.set(`${d.key}\u0000${d.channel}\u0000${d.language}`, this.defaultRecord(d));
        for (const o of overrides) out.set(`${o.key}\u0000${o.channel}\u0000${o.language}`, o);
        return { items: [...out.values()].sort((a, b) => (a.key + a.channel + a.language < b.key + b.channel + b.language ? -1 : 1)) };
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
        return new MessagingError(field ? `${field}: ${err.message}` : err.message, 400, undefined, err.position, before.length, before[before.length - 1].length + 1);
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

    async testSend(caller: MessagingCaller, body: unknown): Promise<{ id: string }> {
        this.require(caller, MessagingPermissions.Manage);
        const b = isObject(body) ? body : {};
        const to = typeof b.to === 'string' ? [b.to] : Array.isArray(b.to) ? b.to : [];
        const { id } = await this.enqueue({ channel: this.checkChannel(b.channel), to: to as string[], template: String(b.key ?? ''), language: typeof b.language === 'string' ? b.language : undefined, data: isObject(b.data) ? b.data : {}, tags: ['test'], priority: 'high' }, caller);
        return { id };
    }

    // ---------------------------------------------------------------- send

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

    async send(input: SendInput, caller: MessagingCaller = SYSTEM_CALLER): Promise<SendResult> {
        this.require(caller, MessagingPermissions.Send);
        return this.enqueue(input, caller);
    }

    private async enqueue(input: SendInput, caller: MessagingCaller): Promise<SendResult> {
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
        if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey || input.idempotencyKey.length > 200)) throw new MessagingError('idempotencyKey: a text of up to 200 characters', 400, 'idempotencyKey');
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
            const first = await this.store.findByIdempotencyKey(input.idempotencyKey, this.iso(new Date(now.getTime() - DAY)));
            if (first) return { id: first.id, status: first.status };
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
        if (channel === 'email' && !subject) throw new MessagingError('subject is required for email', 400, 'subject');
        if ((subject?.length ?? 0) > 500) throw new MessagingError('subject is too long (500 characters)', 400, 'subject');
        if ((text?.length ?? 0) + (html?.length ?? 0) > 1_000_000) throw new MessagingError('the message is too large', 400, 'text');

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
            attempts: 0,
            providerIndex: 0,
            providerAttempts: 0,
            nextAttemptAt: null,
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
            return { id: message.id, status };
        }
        const message = { ...base, to: kept };
        await this.store.insertMessage(message, { messageId: message.id, status: 'queued', at: createdAt, detail: dropped.length ? `dropped: ${dropped.join('; ')}` : null });
        await this.audit('messaging.send', caller, `messaging:message/${message.id}`, 'Message queued', { id: message.id });
        this.publishStatus(message);
        this.wake();
        return { id: message.id, status: 'queued' };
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

    stopWorker(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    /** Wakes the worker after a send. */
    wake(): void {
        if (!this.timer) return;
        setImmediate(() => {
            this.tick().catch((err) => this.options.logger?.warn(`messaging: delivery tick failed: ${String(err)}`));
        });
    }

    /** One pass of the worker: delivers the queued messages that are due (a batch of 50, oldest first); the number handled. */
    async tick(): Promise<number> {
        if (this.ticking) {
            this.again = true;
            return 0;
        }
        this.ticking = true;
        let handled = 0;
        try {
            do {
                this.again = false;
                const due = await this.store.listDue(this.iso(), 50);
                for (const message of due) {
                    if (!(await this.store.claim(message.id, this.iso()))) continue;
                    handled++;
                    await this.deliver({ ...message, status: 'sending' }).catch((err) => this.options.logger?.warn(`messaging: delivering ${message.id} failed: ${String(err)}`));
                }
            } while (this.again);
        } finally {
            this.ticking = false;
        }
        return handled;
    }

    private chainFor(message: MessageRecord): Array<{ provider: ICliMessageProvider; priority: number }> {
        const enabled = [...this.providers.values()].filter((p) => (p.record ? p.record.enabled : true) && p.provider.channels.includes(message.channel));
        if (message.providerForced) return enabled.filter((p) => p.provider.id === message.providerForced);
        return enabled.sort((a, b) => a.priority - b.priority || (a.provider.id < b.provider.id ? -1 : 1));
    }

    private async move(message: MessageRecord, status: MessageStatus, detail: string | null): Promise<void> {
        const at = this.iso();
        message.status = status;
        message.updatedAt = at;
        await this.store.updateMessage(message, { messageId: message.id, status, at, detail });
        this.publishStatus(message);
    }

    private async deliver(message: MessageRecord): Promise<void> {
        const chain = this.chainFor(message);
        if (message.providerIndex >= chain.length) {
            message.error = chain.length === 0 ? `no provider for the ${message.channel} channel${message.providerForced ? ` named ${message.providerForced}` : ''}` : 'every provider failed';
            await this.move(message, 'failed', message.error);
            return;
        }
        const { provider } = chain[message.providerIndex];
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
        };
        try {
            const result = await provider.send(outbound);
            for (const address of result.invalidAddresses ?? []) await this.suppress(message.channel, address, 'invalid', 'the provider refused the address');
            message.providerMessageId = result.providerMessageId.slice(0, 200);
            message.error = null;
            message.nextAttemptAt = null;
            await this.move(message, result.status, `${provider.id} accepted it (attempt ${message.providerAttempts})`);
        } catch (err) {
            await this.onFailure(message, chain.length, provider.id, err);
        }
    }

    private async onFailure(message: MessageRecord, providers: number, providerId: string, err: unknown): Promise<void> {
        const pe = err instanceof ProviderError ? err : new ProviderError(err instanceof Error ? err.message : String(err), false, 'unexpected');
        message.error = pe.message.slice(0, 500);
        if (pe.permanent) {
            for (const address of pe.invalidAddresses ?? []) await this.suppress(message.channel, address, 'invalid', pe.message);
            await this.move(message, 'failed', `${providerId}: ${pe.message}`);
            return;
        }
        const now = this.now().getTime();
        if (message.providerAttempts <= BACKOFF_SECONDS.length) {
            const delay = pe.retryAfterSeconds ?? BACKOFF_SECONDS[message.providerAttempts - 1];
            message.nextAttemptAt = this.iso(new Date(now + delay * 1000));
            await this.move(message, 'queued', `${providerId}: ${pe.message}; retry ${message.providerAttempts} in ${delay} s`);
            return;
        }
        // This provider is out of attempts: the next one, from the start
        if (message.providerIndex + 1 < providers) {
            message.providerIndex += 1;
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
        this.eventBus?.publish('messaging.message.status', { id: message.id, channel: message.channel, status: message.status }, { permission: MessagingPermissions.Read }).catch(() => undefined);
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
            error: message.error,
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
        const size = Math.min(Math.max(Number(q.size ?? 20) || 20, 1), 100);
        const page = Math.max(Number(q.page ?? 1) || 1, 1);
        return {
            status: status as MessageStatus | undefined,
            channel: channel as Channel | undefined,
            to: one(q.to)?.toLowerCase(),
            template: one(q.template),
            tag: one(q.tag),
            since: date(q.since, 'since'),
            until: date(q.until, 'until'),
            skip: (page - 1) * size,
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

    async retry(caller: MessagingCaller, id: string): Promise<{ id: string; status: MessageStatus }> {
        this.require(caller, MessagingPermissions.Manage);
        const m = await this.store.getMessage(id);
        if (!m) throw new MessagingError('message not found', 404);
        if (m.status !== 'failed') throw new MessagingError('only a failed message can be retried', 409);
        m.providerIndex = 0;
        m.providerAttempts = 0;
        m.nextAttemptAt = null;
        m.error = null;
        await this.move(m, 'queued', `retried by ${caller.name ?? 'system'}`);
        await this.audit('messaging.retry', caller, `messaging:message/${id}`, 'Message retried', { id });
        this.wake();
        return { id, status: 'queued' };
    }

    async cancel(caller: MessagingCaller, id: string): Promise<{ id: string; status: MessageStatus }> {
        this.require(caller, MessagingPermissions.Manage);
        const m = await this.store.getMessage(id);
        if (!m) throw new MessagingError('message not found', 404);
        if (m.status !== 'queued') throw new MessagingError('only a queued message can be cancelled', 409);
        // Claim it so the worker cannot take it meanwhile
        if (!(await this.store.claim(id, this.iso()))) throw new MessagingError('only a queued message can be cancelled', 409);
        m.status = 'sending';
        await this.move(m, 'cancelled', `cancelled by ${caller.name ?? 'system'}`);
        await this.audit('messaging.cancel', caller, `messaging:message/${id}`, 'Message cancelled', { id });
        return { id, status: 'cancelled' };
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
        return this.store.deleteOlderThan(this.iso(new Date(this.now().getTime() - days * DAY)));
    }

    // ------------------------------------------------------- suppressions

    private async suppress(channel: Channel, address: string, reason: SuppressionReason, detail: string | null): Promise<boolean> {
        const a = channel === 'email' ? address.trim().toLowerCase() : address.trim();
        return this.store.addSuppression({ channel, address: a, reason, createdAt: this.iso(), detail });
    }

    async listSuppressions(caller: MessagingCaller, q: Record<string, unknown>) {
        this.require(caller, MessagingPermissions.Admin);
        const size = Math.min(Math.max(Number(q.size ?? 50) || 50, 1), 200);
        const page = Math.max(Number(q.page ?? 1) || 1, 1);
        const channel = typeof q.channel === 'string' && q.channel ? this.checkChannel(q.channel) : undefined;
        return this.store.listSuppressions({ channel, q: typeof q.q === 'string' && q.q ? q.q : undefined, skip: (page - 1) * size, take: size });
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

    /** A signed link that unsubscribes the address from marketing messages (`GET/POST /api/qcli/messaging/unsubscribe?t=`). */
    unsubscribeUrl(channel: Channel, address: string): string {
        const payload = Buffer.from(`${channel}\n${address}`).toString('base64url');
        const base = (this.options.publicUrl ?? '').replace(/\/+$/, '');
        return `${base}/api/qcli/messaging/unsubscribe?t=${payload}.${this.sign(payload)}`;
    }

    async unsubscribe(token: string): Promise<{ channel: Channel; address: string }> {
        const [payload, mac] = token.split('.');
        const expected = payload ? this.sign(payload) : '';
        if (!payload || !mac || mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) throw new MessagingError('the unsubscribe link is not valid', 400);
        const [channel, address] = Buffer.from(payload, 'base64url').toString().split('\n');
        const c = this.checkChannel(channel);
        await this.suppress(c, address, 'unsubscribe', 'unsubscribed through the link');
        await this.audit('messaging.suppression.add', SYSTEM_CALLER, `messaging:suppression/${c}/${maskAddress(address)}`, `Unsubscribed ${c} ${maskAddress(address)}`, { channel: c, reason: 'unsubscribe' });
        return { channel: c, address };
    }

    // ----------------------------------------------------------- providers

    private providerJson(id: string) {
        const entry = this.providers.get(id);
        const record = entry?.record;
        const secrets = this.secretKeys(record?.type ?? entry?.provider.type ?? '');
        const settings = Object.fromEntries(Object.entries(record ? this.openSettings(record.type, record.settings) : {}).map(([k, v]) => [k, secrets.has(k) ? maskSecret(v) : v]));
        return {
            id,
            type: entry?.provider.type ?? record?.type,
            channels: entry?.provider.channels ?? record?.channels,
            settings,
            priority: entry?.priority ?? record?.priority ?? 100,
            enabled: record ? record.enabled : true,
            readOnly: entry?.readOnly ?? false,
        };
    }

    async listProviders(caller: MessagingCaller) {
        this.require(caller, MessagingPermissions.Admin);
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
        return { items };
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
        const merged: Record<string, unknown> = { ...(stored && stored.type === type.type ? previous : {}) };
        for (const def of type.settings) {
            if (!(def.key in incoming)) continue;
            const v = incoming[def.key];
            // The masked value of a secret means "unchanged"
            if (secrets.has(def.key) && (v === undefined || v === null || v === '' || (typeof v === 'string' && v.startsWith(SECRET_MASK_PREFIX)))) continue;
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
        // It must start with these settings
        try {
            const provider = type.create(id, merged, this.deps);
            const withChannels = Object.create(provider, { channels: { value: channels } }) as ICliMessageProvider;
            this.providers.set(id, { provider: withChannels, priority: record.priority, readOnly: false, record });
        } catch (err) {
            throw new MessagingError(err instanceof Error ? err.message : String(err), 400, 'settings');
        }
        await this.store.saveProvider(record);
        this.providerErrors.delete(id);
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

    async deleteProvider(caller: MessagingCaller, id: string): Promise<void> {
        this.require(caller, MessagingPermissions.Admin);
        if (this.providers.get(id)?.readOnly) throw new MessagingError('this provider is registered in code and cannot be deleted here', 409);
        if (!(await this.store.deleteProvider(id))) throw new MessagingError('provider not found', 404);
        this.providers.delete(id);
        this.providerErrors.delete(id);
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
                await this.store.updateMessage(message, { messageId: message.id, status: message.status, at: this.iso(), detail: `${providerId}: ${detail ?? 'event'}` });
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
            await this.move(message, event.status, `${providerId}: ${detail ?? event.status}`);
            applied++;
            if (event.status === 'complained' || (event.status === 'bounced' && event.hard)) {
                const addresses = event.address ? [event.address] : message.to;
                for (const address of addresses) await this.suppress(message.channel, address, event.status === 'complained' ? 'complaint' : 'bounce', detail);
            }
        }
        return applied;
    }

    // -------------------------------------------------------------- capture

    private async capture(m: OutboundMessage): Promise<void> {
        const record: CaptureRecord = { id: newId(this.now().getTime()), messageId: m.id, channel: m.channel, to: m.to, subject: m.subject ?? null, text: m.text ?? null, html: m.html ?? null, data: m.data ?? null, createdAt: this.iso() };
        await this.store.addCapture(record);
    }

    async listCapture(caller: MessagingCaller) {
        this.require(caller, MessagingPermissions.Read);
        const items = await this.store.listCapture(200);
        const full = caller.can(MessagingPermissions.Manage);
        return { items: items.map((c) => ({ id: c.id, channel: c.channel, to: full ? c.to : c.to.map(maskAddress), subject: full ? c.subject : null, text: full ? c.text : null, html: full ? c.html : null, data: full ? c.data : null, createdAt: c.createdAt })) };
    }

    async clearCapture(caller: MessagingCaller): Promise<void> {
        this.require(caller, MessagingPermissions.Manage);
        await this.store.clearCapture();
    }
}

