import { randomUUID } from 'crypto';
import { createTransport, type Transporter } from 'nodemailer';
import { ProviderError, ProviderSettingsError, type ICliMessageProvider, type OutboundMessage, type ProviderSendResult, type ProviderType } from '@qodalis/cli-server-plugin-messaging';

export interface SmtpSettings {
    host: string;
    port: number;
    /** `none`: plain (STARTTLS is not used); `starttls`: upgrade, and refuse to send without it; `tls`: implicit TLS (port 465). */
    security: 'none' | 'starttls' | 'tls';
    user?: string;
    password?: string;
    from: string;
    rejectUnauthorized: boolean;
}

export function smtpSettingsOf(settings: Record<string, unknown>): SmtpSettings {
    const host = String(settings.host ?? '').trim();
    if (!host) throw new ProviderSettingsError('host');
    const from = String(settings.from ?? '').trim();
    if (!from) throw new ProviderSettingsError('from');
    const security = String(settings.security ?? 'starttls') as SmtpSettings['security'];
    if (!['none', 'starttls', 'tls'].includes(security)) throw new ProviderSettingsError('security');
    const port = Number(settings.port ?? 587);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProviderSettingsError('port');
    return {
        host,
        port,
        security,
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

    /** False when the server's certificate is not verified (`rejectUnauthorized` off): shown in the provider list. */
    readonly certificateVerified: boolean;

    constructor(
        readonly id: string,
        private readonly settings: SmtpSettings,
        logger?: { warn(message: string): void },
    ) {
        this.certificateVerified = settings.rejectUnauthorized;
        if (!settings.rejectUnauthorized) logger?.warn(`messaging: SMTP provider ${id} does not verify the server certificate (rejectUnauthorized is off); mail to ${settings.host} can be intercepted`);
        this.transport = createTransport({
            host: settings.host,
            port: settings.port,
            secure: settings.security === 'tls',
            requireTLS: settings.security === 'starttls',
            ignoreTLS: settings.security === 'none',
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
                // The Message-Id carries the domain of the From address (what receivers expect), not this machine's host name
                messageId: `<${randomUUID()}@${fromDomain(this.settings.from)}>`,
                text: m.text,
                html: m.html,
                // Sent as given (a plain `<url>`), never folded or RFC 2047-encoded by the library
                headers: m.headers ? Object.fromEntries(Object.entries(m.headers).map(([k, v]) => [k, { prepared: true, value: v }])) : undefined,
            });
            const rejected = rejectedOf(info);
            if (rejected.length >= m.to.length) throw Object.assign(new Error('every recipient was rejected'), { responseCode: rejected[0].code, rejected: info.rejected, rejectedErrors: info.rejectedErrors });
            // Some accepted: the message is sent; only 5xx rejects are invalid addresses (a 4xx reject is that address's temporary trouble)
            const invalid = rejected.filter((r) => isInvalidMailboxCode(r.code)).map((r) => r.address);
            // 4xx-refused recipients are not suppressed: the message is sent and an event names them
            const notAccepted = rejected.filter((r) => r.code < 500).map((r) => r.address);
            return { providerMessageId: String(info.messageId ?? `smtp-${m.id}`), status: 'sent', ...(invalid.length ? { invalidAddresses: invalid } : {}), ...(notAccepted.length ? { notAccepted } : {}) };
        } catch (err) {
            throw toProviderError(err, m.to);
        }
    }

    async test(): Promise<void> {
        await this.transport.verify();
    }
}

/** The domain of a From address (`Ana <ana@example.com>` or `ana@example.com`). */
function fromDomain(from: string): string {
    const m = /@([^\s>@]+)>?\s*$/.exec(from.trim());
    return m ? m[1] : 'localhost';
}

/** The mailbox is gone or invalid: 550, 551, 553 (other 5xx are about size, policy or the transaction). */
const isInvalidMailboxCode = (code: number): boolean => code === 550 || code === 551 || code === 553;

interface Rejection {
    address: string;
    code: number;
}

/** The addresses the server rejected with the reply code of each (`rejectedErrors` of nodemailer, aligned with `rejected`). */
function rejectedOf(info: { rejected?: unknown[]; rejectedErrors?: unknown[] }): Rejection[] {
    const addresses = (info.rejected ?? []).map((r) => (typeof r === 'string' ? r : (r as { address: string }).address));
    const errors = (info.rejectedErrors ?? []) as Array<{ responseCode?: number } | undefined>;
    return addresses.map((address, i) => ({ address, code: Number(errors[i]?.responseCode ?? 0) }));
}

/** 5xx replies are permanent (an invalid mailbox suppresses its address); 4xx replies, network errors and a refused login are temporary. */
export function toProviderError(err: unknown, to: string[]): ProviderError {
    if (err instanceof ProviderError) return err;
    const e = err as { message?: string; responseCode?: number; code?: string; command?: string; rejected?: unknown[]; rejectedErrors?: unknown[] };
    const message = e.message ?? String(err);
    const code = e.responseCode ?? 0;
    // A refused login is the settings' fault, not the message's: the next provider may work
    if (e.code === 'EAUTH') return new ProviderError(message, false, 'auth');
    // No STARTTLS offered while it is required, or the upgrade refused: the server's configuration (or an attacker stripping it), not the message
    if (e.command === 'STARTTLS' || /STARTTLS/i.test(message)) return new ProviderError(message, false, 'starttls');
    const rejected = rejectedOf(e);
    if (rejected.length > 0) {
        // Every recipient was rejected: permanent when all were 5xx, temporary as soon as one was a 4xx
        const temporary = rejected.some((r) => r.code < 500);
        if (temporary) return new ProviderError(message, false, `smtp_${rejected.find((r) => r.code < 500)!.code || 'reject'}`);
        return new ProviderError(message, true, `smtp_${code || rejected[0].code}`, undefined, rejected.filter((r) => isInvalidMailboxCode(r.code)).map((r) => r.address));
    }
    // A refused sender is the configuration's fault (the next provider may be allowed to send as this address)
    if (e.command === 'MAIL FROM' && code >= 400) return new ProviderError(message, false, `smtp_mail_from_${code}`);
    // Only a recipient-level refusal (RCPT TO) says the mailbox is bad; a refusal of the DATA stage fails the message without suppressing anyone
    if (code >= 500 && code < 600) return new ProviderError(message, true, `smtp_${code}`, undefined, isInvalidMailboxCode(code) && to.length === 1 && e.command === 'RCPT TO' ? to : []);
    return new ProviderError(message, false, e.code ?? (code ? `smtp_${code}` : 'network'));
}

export const smtpProviderType: ProviderType = {
    type: 'smtp',
    title: 'SMTP (email)',
    channels: ['email'],
    settings: [
        { key: 'host', label: 'Host', type: 'string', required: true },
        { key: 'port', label: 'Port', type: 'number', default: 587 },
        { key: 'security', label: 'Security', type: 'string', default: 'starttls', description: "none, starttls (upgrade, required) or tls (implicit TLS, port 465)" },
        { key: 'user', label: 'User', type: 'string' },
        { key: 'password', label: 'Password', type: 'string', secret: true },
        { key: 'from', label: 'From', type: 'string', required: true, description: 'Ana <ana@example.com>' },
        { key: 'rejectUnauthorized', label: 'Verify the certificate', type: 'boolean', default: true },
    ],
    create: (id, settings, deps) => new SmtpProvider(id, smtpSettingsOf(settings), deps.logger),
};
