import { createSign } from 'crypto';
import { readFileSync } from 'fs';
import {
    ProviderError,
    ProviderSettingsError,
    type ICliMessageProvider,
    type OutboundMessage,
    type ProviderDeps,
    type ProviderSendResult,
    type ProviderType,
} from '@qodalis/cli-server-plugin-messaging';

export interface ServiceAccount {
    project_id: string;
    client_email: string;
    private_key: string;
    token_uri?: string;
}

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

const b64url = (v: Buffer | string) => Buffer.from(v).toString('base64url');

/**
 * Parses the service account: its JSON text, or (only from code, `allowFiles`) the path of the file. Any problem is a
 * `ProviderSettingsError`: never a message that could carry a file's content or path.
 */
export function readServiceAccount(value: string, allowFiles = true): ServiceAccount {
    let sa: Partial<ServiceAccount>;
    try {
        const trimmed = value.trim();
        const text = trimmed.startsWith('{') ? trimmed : allowFiles ? readFileSync(trimmed, 'utf8') : '';
        sa = JSON.parse(text) as Partial<ServiceAccount>;
    } catch {
        throw new ProviderSettingsError('serviceAccount');
    }
    if (!sa || typeof sa !== 'object' || typeof sa.project_id !== 'string' || typeof sa.client_email !== 'string' || typeof sa.private_key !== 'string' || !sa.project_id || !sa.client_email || !sa.private_key) {
        throw new ProviderSettingsError('serviceAccount');
    }
    return sa as ServiceAccount;
}

/** Sends push notifications through Firebase Cloud Messaging (HTTP v1) with a service account's OAuth token, cached until it expires. */
export class FcmProvider implements ICliMessageProvider {
    readonly type = 'fcm';
    readonly channels = ['push'] as const;
    private token?: { value: string; expiresAt: number };

    constructor(
        readonly id: string,
        private readonly account: ServiceAccount,
        private readonly deps: ProviderDeps,
        private readonly endpoints: { fcm: string } = { fcm: 'https://fcm.googleapis.com' },
    ) {}

    private async accessToken(force = false): Promise<string> {
        const now = this.deps.now().getTime();
        if (!force && this.token && this.token.expiresAt - 60_000 > now) return this.token.value;
        const uri = this.account.token_uri ?? 'https://oauth2.googleapis.com/token';
        const iat = Math.floor(now / 1000);
        const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
        const claims = b64url(JSON.stringify({ iss: this.account.client_email, scope: SCOPE, aud: uri, iat, exp: iat + 3600 }));
        const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(this.account.private_key).toString('base64url');
        let res: Response;
        try {
            res = await this.deps.fetch(uri, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }).toString() });
        } catch (err) {
            throw new ProviderError(`Google sign-in is unreachable: ${err instanceof Error ? err.message : String(err)}`, false, 'network');
        }
        if (!res.ok) throw new ProviderError(`Google sign-in answered HTTP ${res.status}`, res.status === 400 || res.status === 401 ? false : res.status < 500 && res.status !== 429, `oauth_${res.status}`);
        const body = (await res.json()) as { access_token?: string; expires_in?: number };
        if (!body.access_token) throw new ProviderError('Google sign-in returned no token', false, 'oauth');
        this.token = { value: body.access_token, expiresAt: now + (body.expires_in ?? 3600) * 1000 };
        return this.token.value;
    }

    private payload(m: OutboundMessage, token: string) {
        const data = Object.fromEntries(Object.entries(m.data ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
        return { message: { token, ...(m.subject || m.text ? { notification: { ...(m.subject ? { title: m.subject } : {}), ...(m.text ? { body: m.text } : {}) } } : {}), ...(Object.keys(data).length ? { data } : {}), ...(m.priority === 'high' ? { android: { priority: 'HIGH' } } : {}) } };
    }

    /** One token; throws a {@link ProviderError}. */
    private async sendOne(m: OutboundMessage, token: string, retried = false): Promise<string> {
        const auth = await this.accessToken(retried);
        let res: Response;
        try {
            res = await this.deps.fetch(`${this.endpoints.fcm}/v1/projects/${encodeURIComponent(this.account.project_id)}/messages:send`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(this.payload(m, token)),
            });
        } catch (err) {
            throw new ProviderError(`FCM is unreachable: ${err instanceof Error ? err.message : String(err)}`, false, 'network');
        }
        const body = (await res.json().catch(() => ({}))) as { name?: string; error?: { status?: string; message?: string; details?: Array<{ errorCode?: string; fieldViolations?: Array<{ field?: string }> }> } };
        if (res.ok && body.name) return body.name;
        const status = body.error?.status ?? '';
        const code = body.error?.details?.find((d) => d.errorCode)?.errorCode ?? status;
        const message = `FCM answered HTTP ${res.status} ${code}${body.error?.message ? `: ${body.error.message}` : ''}`;
        if (res.status === 401 && !retried) return this.sendOne(m, token, true);
        if (code === 'UNREGISTERED') return Promise.reject(new ProviderError(message, true, 'UNREGISTERED', undefined, [token]));
        if (code === 'INVALID_ARGUMENT' || res.status === 400) {
            // Only a complaint about the token marks it invalid; a bad payload is the message's fault
            const aboutToken = body.error?.details?.some((d) => d.fieldViolations?.some((v) => /token/i.test(v.field ?? ''))) || /registration token|not a valid FCM/i.test(body.error?.message ?? '');
            return Promise.reject(new ProviderError(message, true, 'INVALID_ARGUMENT', undefined, aboutToken ? [token] : undefined));
        }
        const retryAfter = Number(res.headers.get('retry-after'));
        // Another 404 or 403 (wrong project, sender mismatch) is the configuration's fault, not the token's: temporary
        if (res.status === 404 || res.status === 403) return Promise.reject(new ProviderError(message, false, code || `http_${res.status}`));
        if (res.status === 429 || res.status >= 500 || res.status === 401 || res.status === 408) {
            return Promise.reject(new ProviderError(message, false, code || `http_${res.status}`, Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 7200) : undefined));
        }
        return Promise.reject(new ProviderError(message, true, code || `http_${res.status}`));
    }

    async send(m: OutboundMessage): Promise<ProviderSendResult> {
        const names: string[] = [];
        const invalid: string[] = [];
        let lastError: ProviderError | undefined;
        for (const token of m.to) {
            try {
                names.push(await this.sendOne(m, token));
            } catch (err) {
                if (!(err instanceof ProviderError)) throw err;
                if (!err.permanent) throw err; // a temporary error retries the whole message
                invalid.push(...(err.invalidAddresses ?? []));
                lastError = err;
            }
        }
        if (names.length === 0 && lastError) throw new ProviderError(lastError.message, true, lastError.code, undefined, invalid);
        return { providerMessageId: names[0], status: 'sent', ...(invalid.length ? { invalidAddresses: invalid } : {}) };
    }

    async test(): Promise<void> {
        await this.accessToken(true);
    }
}

export const fcmProviderType: ProviderType = {
    type: 'fcm',
    title: 'Firebase Cloud Messaging (push)',
    channels: ['push'],
    settings: [{ key: 'serviceAccount', label: 'Service account', type: 'text', required: true, secret: true, description: 'The JSON text of the service account key (a file path only works for a provider made in code)' }],
    create(id, settings, deps) {
        return new FcmProvider(id, readServiceAccount(String(settings.serviceAccount ?? ''), deps.allowFiles !== false), deps);
    },
};
