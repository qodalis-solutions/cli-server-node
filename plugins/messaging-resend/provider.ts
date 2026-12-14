import { createHmac, timingSafeEqual } from 'crypto';
import {
    MessagingError,
    ProviderError,
    ProviderSettingsError,
    type ICliMessageProvider,
    type OutboundMessage,
    type ProviderDeps,
    type ProviderSendResult,
    type ProviderType,
    type ProviderWebhookEvent,
    type ProviderWebhookRequest,
} from '@qodalis/cli-server-plugin-messaging';

export interface ResendSettings {
    apiKey: string;
    from: string;
    /** The Svix signing secret of the webhook (`whsec_...`). */
    webhookSecret?: string;
    baseUrl: string;
}

const TOLERANCE_SECONDS = 300;

/** Sends email through the Resend API and reads its delivery webhooks (signed with Svix headers). */
export class ResendProvider implements ICliMessageProvider {
    readonly type = 'resend';
    readonly channels = ['email'] as const;

    constructor(
        readonly id: string,
        private readonly settings: ResendSettings,
        private readonly deps: ProviderDeps,
    ) {}

    private async call(path: string, init: RequestInit): Promise<Response> {
        try {
            return await this.deps.fetch(`${this.settings.baseUrl}${path}`, { ...init, headers: { Authorization: `Bearer ${this.settings.apiKey}`, 'Content-Type': 'application/json', ...(init.headers as Record<string, string> | undefined) } });
        } catch (err) {
            throw new ProviderError(`Resend is unreachable: ${err instanceof Error ? err.message : String(err)}`, false, 'network');
        }
    }

    async send(m: OutboundMessage): Promise<ProviderSendResult> {
        const body = { from: this.settings.from, to: m.to, subject: m.subject, text: m.text, html: m.html, ...(m.headers ? { headers: m.headers } : {}), ...(m.tags.length ? { tags: m.tags.slice(0, 5).map((t) => ({ name: 'tag', value: t.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256) })) } : {}) };
        const res = await this.call('/emails', { method: 'POST', body: JSON.stringify(body), headers: { 'Idempotency-Key': m.id } });
        const text = await res.text();
        let payload: { id?: string; name?: string; message?: string } = {};
        try {
            payload = JSON.parse(text) as typeof payload;
        } catch {
            // not JSON
        }
        if (res.ok && payload.id) return { providerMessageId: payload.id, status: 'sent' };
        const message = `Resend answered HTTP ${res.status}${payload.message ? `: ${payload.message}` : ''}`;
        const retryAfter = Number(res.headers.get('retry-after'));
        if (res.status === 429 || res.status >= 500 || res.status === 408) {
            return Promise.reject(new ProviderError(message, false, `http_${res.status}`, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined));
        }
        // 401/403 are the key or the sender domain: the next provider may work, so it is not an invalid address
        if (res.status === 401 || res.status === 403) return Promise.reject(new ProviderError(message, false, `http_${res.status}`));
        const invalid = payload.name === 'invalid_to_address' || /invalid.*(to|recipient)/i.test(payload.message ?? '');
        return Promise.reject(new ProviderError(message, true, payload.name ?? `http_${res.status}`, undefined, invalid ? m.to : undefined));
    }

    async test(): Promise<void> {
        const res = await this.call('/domains', { method: 'GET' });
        if (!res.ok) throw new Error(`Resend answered HTTP ${res.status}${res.status === 401 ? ' (the API key is not valid)' : ''}`);
    }

    parseWebhook(request: ProviderWebhookRequest): ProviderWebhookEvent[] {
        const secret = this.settings.webhookSecret;
        if (!secret) throw new MessagingError('the webhook signing secret is not set', 401);
        const id = request.headers['svix-id'];
        const timestamp = request.headers['svix-timestamp'];
        const signatures = request.headers['svix-signature'];
        if (!id || !timestamp || !signatures) throw new MessagingError('missing signature headers', 401);
        const age = Math.abs(this.deps.now().getTime() / 1000 - Number(timestamp));
        if (!Number.isFinite(age) || age > TOLERANCE_SECONDS) throw new MessagingError('the webhook timestamp is too old or too new', 401);
        const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
        const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${request.body}`).digest();
        const ok = signatures.split(' ').some((entry) => {
            const [version, value] = entry.split(',');
            if (version !== 'v1' || !value) return false;
            const given = Buffer.from(value, 'base64');
            return given.length === expected.length && timingSafeEqual(given, expected);
        });
        if (!ok) throw new MessagingError('the webhook signature is not valid', 401);
        let event: { type?: string; data?: { email_id?: string; to?: string[]; bounce?: { type?: string; message?: string }; reason?: string } };
        try {
            event = JSON.parse(request.body);
        } catch {
            throw new MessagingError('the webhook body is not JSON', 400);
        }
        const data = event.data ?? {};
        if (!data.email_id) return [];
        const base = { providerMessageId: data.email_id, address: data.to?.[0] };
        switch (event.type) {
            case 'email.delivered':
                return [{ ...base, status: 'delivered' }];
            case 'email.bounced':
                return [{ ...base, status: 'bounced', detail: data.bounce?.message ?? 'bounced', hard: (data.bounce?.type ?? 'Permanent').toLowerCase() === 'permanent' }];
            case 'email.complained':
                return [{ ...base, status: 'complained', detail: 'the recipient marked it as spam' }];
            case 'email.delivery_delayed':
                return [{ ...base, status: 'event', detail: 'delivery delayed' }];
            case 'email.failed':
                return [{ ...base, status: 'failed', detail: data.reason ?? 'failed' }];
            default:
                return [];
        }
    }
}

export const resendProviderType: ProviderType = {
    type: 'resend',
    title: 'Resend (email)',
    channels: ['email'],
    settings: [
        { key: 'apiKey', label: 'API key', type: 'string', required: true, secret: true },
        { key: 'from', label: 'From', type: 'string', required: true, description: 'Ana <ana@example.com>, a verified domain' },
        { key: 'webhookSecret', label: 'Webhook signing secret', type: 'string', secret: true, description: 'whsec_...; the webhook URL is /api/qcli/messaging/webhooks/<provider id>' },
        { key: 'baseUrl', label: 'API URL', type: 'string', default: 'https://api.resend.com' },
    ],
    create(id, settings, deps) {
        const apiKey = String(settings.apiKey ?? '').trim();
        const from = String(settings.from ?? '').trim();
        if (!apiKey) throw new ProviderSettingsError('apiKey');
        if (!from) throw new ProviderSettingsError('from');
        return new ResendProvider(id, { apiKey, from, webhookSecret: settings.webhookSecret ? String(settings.webhookSecret) : undefined, baseUrl: String(settings.baseUrl || 'https://api.resend.com').replace(/\/+$/, '') }, deps);
    },
};
