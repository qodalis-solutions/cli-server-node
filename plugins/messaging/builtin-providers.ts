import { createHmac } from 'crypto';
import { CHANNELS, maskAddress, ProviderError, ProviderSettingsError, type ICliMessageProvider, type OutboundMessage, type ProviderDeps, type ProviderSendResult, type ProviderType } from './model';

/** Logs the message and counts it delivered (development). */
class ConsoleProvider implements ICliMessageProvider {
    readonly type = 'console';
    readonly channels = CHANNELS;
    readonly attachments = true;
    constructor(
        readonly id: string,
        private readonly deps: ProviderDeps,
    ) {}
    async send(m: OutboundMessage): Promise<ProviderSendResult> {
        this.deps.logger?.info(`messaging[${this.id}]: ${m.channel} to ${m.to.map(maskAddress).join(', ')}: ${m.subject ?? ''} ${(m.text ?? '').slice(0, 200)}${m.attachments?.length ? ` [attachments: ${m.attachments.map((a) => `${a.name} (${a.size} bytes)`).join(', ')}]` : ''}`.trim());
        return { providerMessageId: `console-${m.id}`, status: 'delivered' };
    }
}

/** Keeps the message in the capture inbox (a Console tab, `GET /capture`): a fake inbox for development and tests. */
class CaptureProvider implements ICliMessageProvider {
    readonly type = 'capture';
    readonly channels = CHANNELS;
    readonly attachments = true;
    constructor(
        readonly id: string,
        private readonly deps: ProviderDeps,
    ) {}
    async send(m: OutboundMessage): Promise<ProviderSendResult> {
        await this.deps.capture(m);
        return { providerMessageId: `capture-${m.id}`, status: 'delivered' };
    }
}

/** POSTs the message as JSON to a URL, signed: `X-Qcli-Signature: sha256=<hex HMAC of the body with the secret>`. */
class WebhookProvider implements ICliMessageProvider {
    readonly type = 'webhook';
    readonly channels = ['chat'] as const;
    readonly attachments = true;
    constructor(
        readonly id: string,
        private readonly url: string,
        private readonly secret: string,
        private readonly deps: ProviderDeps,
    ) {}
    async send(m: OutboundMessage): Promise<ProviderSendResult> {
        const body = JSON.stringify({ id: m.id, channel: m.channel, to: m.to, subject: m.subject ?? null, text: m.text ?? null, html: m.html ?? null, data: m.data ?? null, ...(m.attachments?.length ? { attachments: m.attachments.map(({ name, contentType, size, content }) => ({ name, contentType, size, content })) } : {}) });
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (this.secret) headers['X-Qcli-Signature'] = `sha256=${createHmac('sha256', this.secret).update(body).digest('hex')}`;
        let res: { ok: boolean; status: number; headers: { get(name: string): string | null } };
        try {
            res = this.deps.guardedFetch ? await this.deps.guardedFetch(this.url, { method: 'POST', headers, body }) : await this.deps.fetch(this.url, { method: 'POST', headers, body });
        } catch (err) {
            throw new ProviderError(`the webhook is unreachable: ${err instanceof Error ? err.message : String(err)}`, false, 'network');
        }
        if (res.ok) return { providerMessageId: res.headers.get('x-message-id') ?? `webhook-${m.id}`, status: 'sent' };
        const retryable = res.status >= 500 || res.status === 429 || res.status === 408;
        const retryAfter = Number(res.headers.get('retry-after'));
        throw new ProviderError(`the webhook answered HTTP ${res.status}`, !retryable, `http_${res.status}`, Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 7200) : undefined);
    }
    async test(): Promise<void> {
        if (!/^https?:\/\//i.test(this.url)) throw new Error('the URL must be http or https');
    }
}

export const consoleProviderType: ProviderType = {
    type: 'console',
    title: 'Console (log)',
    channels: CHANNELS,
    settings: [],
    create: (id, _settings, deps) => new ConsoleProvider(id, deps),
};

export const captureProviderType: ProviderType = {
    type: 'capture',
    title: 'Capture inbox (fake, for development)',
    channels: CHANNELS,
    settings: [],
    create: (id, _settings, deps) => new CaptureProvider(id, deps),
};

export const webhookProviderType: ProviderType = {
    type: 'webhook',
    title: 'Webhook (chat)',
    channels: ['chat'],
    settings: [
        { key: 'url', label: 'URL', type: 'string', required: true, description: 'Receives a JSON POST per message' },
        { key: 'secret', label: 'Secret', type: 'string', secret: true, description: 'Signs the body: X-Qcli-Signature: sha256=<hex HMAC>' },
    ],
    create(id, settings, deps) {
        const url = String(settings.url ?? '').trim();
        if (!/^https?:\/\//i.test(url)) throw new ProviderSettingsError('url');
        return new WebhookProvider(id, url, String(settings.secret ?? ''), deps);
    },
};

export const BUILTIN_PROVIDER_TYPES: ProviderType[] = [consoleProviderType, captureProviderType, webhookProviderType];
