import { createTransport, type Transporter } from 'nodemailer';
import { ProviderError, type ICliMessageProvider, type OutboundMessage, type ProviderSendResult, type ProviderType } from '@qodalis/cli-server-plugin-messaging';

export interface SmtpSettings {
    host: string;
    port: number;
    /** Implicit TLS (port 465). Otherwise STARTTLS is used when the server offers it. */
    secure: boolean;
    /** Refuse to send without STARTTLS. */
    requireTls: boolean;
    user?: string;
    password?: string;
    from: string;
    rejectUnauthorized: boolean;
}

export function smtpSettingsOf(settings: Record<string, unknown>): SmtpSettings {
    const host = String(settings.host ?? '').trim();
    if (!host) throw new Error('host is required');
    const from = String(settings.from ?? '').trim();
    if (!from) throw new Error('from is required');
    const port = Number(settings.port ?? 587);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be 1-65535');
    return {
        host,
        port,
        secure: settings.secure === true || settings.secure === 'true',
        requireTls: settings.requireTls === true || settings.requireTls === 'true',
        user: settings.user ? String(settings.user) : undefined,
        password: settings.password ? String(settings.password) : undefined,
        from,
        rejectUnauthorized: !(settings.rejectUnauthorized === false || settings.rejectUnauthorized === 'false'),
    };
}

/** Sends email through an SMTP server with nodemailer. */
export class SmtpProvider implements ICliMessageProvider {
    readonly type = 'smtp';
    readonly channels = ['email'] as const;
    private readonly transport: Transporter;

    constructor(
        readonly id: string,
        private readonly settings: SmtpSettings,
    ) {
        this.transport = createTransport({
            host: settings.host,
            port: settings.port,
            secure: settings.secure,
            requireTLS: settings.requireTls,
            auth: settings.user ? { user: settings.user, pass: settings.password ?? '' } : undefined,
            tls: { rejectUnauthorized: settings.rejectUnauthorized },
            connectionTimeout: 15_000,
            greetingTimeout: 15_000,
            socketTimeout: 30_000,
        });
    }

    async send(m: OutboundMessage): Promise<ProviderSendResult> {
        try {
            const info = await this.transport.sendMail({
                from: this.settings.from,
                to: m.to,
                subject: m.subject,
                text: m.text,
                html: m.html,
                headers: m.headers,
            });
            const rejected = (info.rejected ?? []).map((r: string | { address: string }) => (typeof r === 'string' ? r : r.address));
            if (rejected.length >= m.to.length) throw Object.assign(new Error('every recipient was rejected'), { responseCode: 550, rejected });
            return { providerMessageId: String(info.messageId ?? `smtp-${m.id}`), status: 'sent', ...(rejected.length ? { invalidAddresses: rejected } : {}) };
        } catch (err) {
            throw toProviderError(err, m.to);
        }
    }

    async test(): Promise<void> {
        await this.transport.verify();
    }
}

/** 5xx replies are permanent (invalid recipients are suppressed), 4xx and network errors temporary. */
export function toProviderError(err: unknown, to: string[]): ProviderError {
    if (err instanceof ProviderError) return err;
    const e = err as { message?: string; responseCode?: number; code?: string; rejected?: Array<string | { address: string }> };
    const message = e.message ?? String(err);
    const code = e.responseCode ?? 0;
    // A refused login is the settings' fault, not the message's: the next provider may work
    if (e.code === 'EAUTH') return new ProviderError(message, false, 'auth');
    if (code >= 500 && code < 600) {
        const rejected = (e.rejected ?? []).map((r) => (typeof r === 'string' ? r : r.address));
        // A message too big or refused for policy reasons does not name an address
        const invalid = [550, 551, 553].includes(code) ? (rejected.length ? rejected : to.length === 1 ? to : []) : [];
        return new ProviderError(message, true, `smtp_${code}`, undefined, invalid);
    }
    return new ProviderError(message, false, e.code ?? (code ? `smtp_${code}` : 'network'));
}

export const smtpProviderType: ProviderType = {
    type: 'smtp',
    title: 'SMTP (email)',
    channels: ['email'],
    settings: [
        { key: 'host', label: 'Host', type: 'string', required: true },
        { key: 'port', label: 'Port', type: 'number', default: 587 },
        { key: 'secure', label: 'Implicit TLS (port 465)', type: 'boolean', default: false },
        { key: 'requireTls', label: 'Require STARTTLS', type: 'boolean', default: false },
        { key: 'user', label: 'User', type: 'string' },
        { key: 'password', label: 'Password', type: 'string', secret: true },
        { key: 'from', label: 'From', type: 'string', required: true, description: 'Ana <ana@example.com>' },
        { key: 'rejectUnauthorized', label: 'Verify the certificate', type: 'boolean', default: true },
    ],
    create: (id, settings) => new SmtpProvider(id, smtpSettingsOf(settings)),
};
