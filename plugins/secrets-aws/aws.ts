/**
 * AWS Secrets Manager as an external backend of the secrets vault (spec 1b.8). Plain HTTPS calls with the built-in `fetch`, signed with
 * AWS Signature Version 4 by `node:crypto` (no SDK, no dependency). The credentials are an access key id and secret (managed secrets of the
 * mount) or, when the mount has none, the standard environment variables. Throttling is retried a few times; messages never hold a key.
 */
import { createHash, createHmac } from 'node:crypto';
import {
    addConfigHints,
    type CliConfigSettingDefinition,
    type CliConfigVisibleWhen,
    type CliConfigValue,
    type CliSecretBackendClient,
    type CliSecretBackendContext,
    type CliSecretBackendHealth,
    type CliSecretBackendItem,
    type CliSecretBackendVersion,
    type CliSecretType,
    type ICliSecretBackend,
} from '@qodalis/cli-server-abstractions';

export const AWS_BACKEND_ID = 'aws-secrets-manager';
const MAX_SECRETS = 5000;
const READ_PARALLEL = 8;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_ATTEMPTS = 4;

export interface AwsSecretsOptions {
    /** The clock, ms (a test's own). */
    now?: () => number;
    /** Waits between the attempts of a throttled call (a test's own). */
    sleep?: (ms: number) => Promise<void>;
    /** The environment the standard variables are read from (default `process.env`). */
    env?: Record<string, string | undefined>;
}

const NOT_SERVER_CREDENTIALS: CliConfigVisibleWhen = { key: 'useServerCredentials', anyOf: [{ key: 'useServerCredentials', equals: false }, { key: 'useServerCredentials', equals: null }] };

export function awsSettingDefinitions(): CliConfigSettingDefinition[] {
    const settings: CliConfigSettingDefinition[] = [
        { key: 'region', label: 'Region', description: 'The AWS region of the secrets (eu-north-1)', type: 'string', default: '', validation: { required: true, max: 40 } },
        { key: 'accessKeyId', label: 'Access key id', description: 'The access key of an IAM user or role. Leave it empty only with "Use the server\'s AWS credentials"', type: 'string', default: '', validation: { max: 128 } },
        { key: 'useServerCredentials', label: 'Use the server\'s AWS credentials', description: 'Sign with the credentials the server itself runs with (the environment variables AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY), so this mount can reach everything the server\'s account can. Off: the keys above are required', type: 'boolean', default: false },
        { key: 'secretAccessKey', label: 'Secret access key', description: 'Its secret. Kept as a managed secret, never returned', type: 'secret', default: null },
        { key: 'sessionToken', label: 'Session token', description: 'The token of temporary credentials (STS). Kept as a managed secret, never returned', type: 'secret', default: null },
        { key: 'namePrefix', label: 'Name prefix', description: 'Only the secrets whose name starts with this appear, and the prefix is dropped from the names (prod/)', type: 'string', default: '', validation: { max: 200 } },
        { key: 'endpoint', label: 'Endpoint', description: 'A different endpoint (a VPC endpoint, LocalStack); empty for https://secretsmanager.<region>.amazonaws.com', type: 'string', default: '', validation: { max: 500 } },
    ];
    return addConfigHints(settings, {
        region: { placeholder: 'eu-north-1', endpoint: true },
        // The keys are for a mount that signs with its own: with the server's credentials on they are not asked (a switch never set counts as off)
        accessKeyId: { placeholder: 'AKIA…', visibleWhen: NOT_SERVER_CREDENTIALS },
        secretAccessKey: { visibleWhen: NOT_SERVER_CREDENTIALS },
        sessionToken: { advanced: true, group: 'advanced' },
        namePrefix: { placeholder: 'prod/', group: 'advanced' },
        endpoint: { advanced: true, group: 'advanced', endpoint: true, placeholder: 'https://secretsmanager.eu-north-1.amazonaws.com' },
    });
}

// ---- SigV4 ----------------------------------------------------------------------------------------------------------------------------

const sha256 = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data, 'utf8').digest();
/** RFC 3986 percent-encoding, uppercase hex. */
const rfc3986 = (v: string): string => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SigV4Input {
    method: string;
    url: URL;
    headers: Record<string, string>;
    body: string;
    region: string;
    service: string;
    accessKey: string;
    secretKey: string;
    sessionToken?: string;
    /** `YYYYMMDDTHHMMSSZ` */
    amzDate: string;
}

export interface SigV4Output {
    signedHeaders: string;
    payloadHash: string;
    canonicalRequest: string;
    signature: string;
    authorization: string;
}

/** The AWS Signature Version 4 of a request: the headers it signs are `host`, `x-amz-date`, the session token when given and those in `headers`. */
export function signV4(input: SigV4Input): SigV4Output {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ');
    headers.host = input.url.host;
    headers['x-amz-date'] = input.amzDate;
    if (input.sessionToken) headers['x-amz-security-token'] = input.sessionToken;
    const names = Object.keys(headers).sort();
    const signedHeaders = names.join(';');
    const payloadHash = sha256(input.body);
    const query = [...input.url.searchParams.entries()].map(([k, v]) => [rfc3986(k), rfc3986(v)] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('&');
    const canonicalRequest = [input.method, input.url.pathname || '/', query, names.map((n) => `${n}:${headers[n]}\n`).join(''), signedHeaders, payloadHash].join('\n');
    const date = input.amzDate.slice(0, 8);
    const scope = `${date}/${input.region}/${input.service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256(canonicalRequest)].join('\n');
    let key: Buffer = hmac(`AWS4${input.secretKey}`, date);
    for (const part of [input.region, input.service, 'aws4_request']) key = hmac(key, part);
    const signature = createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex');
    return { signedHeaders, payloadHash, canonicalRequest, signature, authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

const amzDateOf = (ms: number): string => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, '');

// ---- the backend ------------------------------------------------------------------------------------------------------------------------

interface Config {
    region: string;
    endpoint: URL;
    accessKey: string;
    secretKey: string;
    sessionToken: string;
    prefix: string;
}

const text = (settings: Record<string, CliConfigValue>, key: string): string => (typeof settings[key] === 'string' ? (settings[key] as string).trim() : '');

function configOf(settings: Record<string, CliConfigValue>, env: Record<string, string | undefined>): Config {
    const region = text(settings, 'region');
    if (!region) throw new Error('region is required');
    if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Error('region is not an AWS region (eu-north-1)');
    // The server's own credentials are used only when the form says so: empty keys never fall back to them silently
    const useServer = settings.useServerCredentials === true && !text(settings, 'accessKeyId');
    const accessKey = text(settings, 'accessKeyId') || (useServer ? (env.AWS_ACCESS_KEY_ID ?? '').trim() : '');
    const secretKey = text(settings, 'accessKeyId') ? text(settings, 'secretAccessKey') : useServer ? (env.AWS_SECRET_ACCESS_KEY ?? '').trim() : '';
    // A mount stored before "Use the server's credentials" existed has no keys: it says so, it never signs with the server's own
    if (!accessKey) throw new Error(useServer ? 'the server has no AWS_ACCESS_KEY_ID' : "no credentials: enter keys or turn on 'Use the server's credentials'");
    if (!secretKey) throw new Error(useServer ? 'the server has no AWS_SECRET_ACCESS_KEY' : 'secretAccessKey is required');
    const rawEndpoint = text(settings, 'endpoint') || `https://secretsmanager.${region}.amazonaws.com`;
    let endpoint: URL;
    try {
        endpoint = new URL(rawEndpoint);
    } catch {
        throw new Error('endpoint is not a valid URL');
    }
    if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') throw new Error('endpoint must be an http:// or https:// URL');
    endpoint.username = '';
    endpoint.password = '';
    return {
        region,
        endpoint,
        accessKey,
        secretKey,
        sessionToken: text(settings, 'sessionToken') || (useServer ? (env.AWS_SESSION_TOKEN ?? '').trim() : ''),
        prefix: text(settings, 'namePrefix'),
    };
}

class AwsClient implements CliSecretBackendClient {
    put?: CliSecretBackendClient['put'];
    delete?: CliSecretBackendClient['delete'];

    constructor(
        private readonly config: Config,
        private readonly context: CliSecretBackendContext,
        private readonly now: () => number,
        private readonly sleep: (ms: number) => Promise<void>,
    ) {
        if (!context.readOnly) {
            this.put = (name, item) => this.write(name, item);
            this.delete = (name) => this.remove(name);
        }
    }

    private scrub(message: string): string {
        let out = message;
        for (const s of [this.config.accessKey, this.config.secretKey, this.config.sessionToken]) if (s) out = out.split(s).join('••••');
        return out.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b/g, '••••').replace(/\s+/g, ' ').slice(0, 300);
    }

    /** One API call (`target`: `ListSecrets`); throttling is retried; anything else that is not 200 throws a short message. */
    private async call(target: string, body: Record<string, unknown>): Promise<Record<string, any>> {
        const payload = JSON.stringify(body);
        for (let attempt = 1; ; attempt++) {
            const url = new URL(this.config.endpoint.href);
            if (url.pathname === '') url.pathname = '/';
            const headers: Record<string, string> = { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': `secretsmanager.${target}` };
            // One reading of the clock: the time that is signed is the time that is sent
            const amzDate = amzDateOf(this.now());
            const signed = signV4({ method: 'POST', url, headers, body: payload, region: this.config.region, service: 'secretsmanager', accessKey: this.config.accessKey, secretKey: this.config.secretKey, ...(this.config.sessionToken ? { sessionToken: this.config.sessionToken } : {}), amzDate });
            const sent: Record<string, string> = { ...headers, 'X-Amz-Date': amzDate, Authorization: signed.authorization };
            if (this.config.sessionToken) sent['X-Amz-Security-Token'] = this.config.sessionToken;
            let res: Response;
            let raw: string;
            try {
                res = await fetch(url, { method: 'POST', headers: sent, body: payload, signal: AbortSignal.timeout(this.context.timeoutMs), redirect: 'error' });
                raw = await readLimited(res);
            } catch (err) {
                const e = err as Error & { name?: string };
                if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new Error(`AWS Secrets Manager timed out after ${Math.round(this.context.timeoutMs / 1000)} s`);
                if (e.message === 'too large') throw new Error('AWS answered with more than 4 MB');
                throw new Error(`AWS Secrets Manager at ${url.origin} cannot be reached (${(e.cause as { code?: string } | undefined)?.code ?? 'connection error'})`);
            }
            let json: Record<string, any> = {};
            if (raw.trim() !== '') {
                try {
                    const parsed = JSON.parse(raw);
                    json = parsed && typeof parsed === 'object' ? parsed : {};
                } catch {
                    throw new Error(`AWS Secrets Manager answered something that is not JSON (HTTP ${res.status})`);
                }
            }
            if (res.ok) return json;
            const type = String(json.__type ?? json.code ?? '').split('#').pop() ?? '';
            const message = this.scrub(String(json.Message ?? json.message ?? ''));
            if ((type === 'ThrottlingException' || type === 'TooManyRequestsException' || res.status === 429 || res.status === 503) && attempt < MAX_ATTEMPTS) {
                await this.sleep(Math.min(2000, 100 * 2 ** attempt));
                continue;
            }
            const error = new Error(`AWS Secrets Manager refused the call (${type || `HTTP ${res.status}`})${message ? `: ${message}` : ''}`);
            (error as Error & { awsType?: string }).awsType = type;
            throw error;
        }
    }

    private full(name: string): string {
        return `${this.config.prefix}${name}`;
    }

    private rel(vaultName: string): string | undefined {
        return vaultName.startsWith(this.config.prefix) ? vaultName.slice(this.config.prefix.length) : undefined;
    }

    async health(): Promise<CliSecretBackendHealth> {
        try {
            await this.call('ListSecrets', { MaxResults: 1 });
            return { ok: true };
        } catch (err) {
            return { ok: false, message: this.scrub((err as Error).message) };
        }
    }

    async list(prefix: string): Promise<CliSecretBackendItem[]> {
        const wanted = this.full(prefix);
        const names: string[] = [];
        let token: string | undefined;
        do {
            const page = await this.call('ListSecrets', { MaxResults: 100, ...(token ? { NextToken: token } : {}), ...(wanted ? { Filters: [{ Key: 'name', Values: [wanted] }] } : {}) });
            for (const s of (page.SecretList ?? []) as Array<{ Name?: string; DeletedDate?: unknown }>) {
                if (typeof s.Name !== 'string' || s.DeletedDate) continue;
                const rel = this.rel(s.Name);
                if (rel === undefined || rel === '' || !(rel === prefix || rel.startsWith(prefix ? `${prefix}/` : '') || prefix === '')) continue;
                names.push(rel);
            }
            if (names.length > MAX_SECRETS) throw new Error(`more than ${MAX_SECRETS} secrets: narrow the mount with a name prefix`);
            token = typeof page.NextToken === 'string' ? page.NextToken : undefined;
        } while (token);
        const items: Array<CliSecretBackendItem | undefined> = new Array(names.length);
        let next = 0;
        const worker = async (): Promise<void> => {
            while (next < names.length) {
                const at = next++;
                items[at] = await this.get(names[at]);
            }
        };
        await Promise.all(Array.from({ length: Math.min(READ_PARALLEL, names.length) }, worker));
        return items.filter((i): i is CliSecretBackendItem => i !== undefined);
    }

    async get(name: string): Promise<CliSecretBackendItem | undefined> {
        return this.read(name);
    }

    private async read(name: string, versionId?: string): Promise<CliSecretBackendItem | undefined> {
        try {
            const r = await this.call('GetSecretValue', { SecretId: this.full(name), ...(versionId ? { VersionId: versionId } : {}) });
            return this.item(name, r);
        } catch (err) {
            if ((err as { awsType?: string }).awsType === 'ResourceNotFoundException') return undefined;
            // A secret scheduled for deletion cannot be read: it is gone as far as the vault goes
            if ((err as { awsType?: string }).awsType === 'InvalidRequestException' && /marked for deletion|scheduled for deletion/i.test((err as Error).message)) return undefined;
            throw err;
        }
    }

    private item(name: string, r: Record<string, any>): CliSecretBackendItem {
        const base: CliSecretBackendItem = { name };
        if (typeof r.CreatedDate === 'number') base.createdAt = new Date(r.CreatedDate * 1000).toISOString();
        if (typeof r.SecretString === 'string') {
            const s = r.SecretString as string;
            try {
                const parsed = JSON.parse(s);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
                    return { ...base, type: 'keyvalue', fields: Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, typeof v === 'string' ? v : v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)])) };
                }
            } catch {
                // plain text
            }
            return { ...base, type: 'text', value: s };
        }
        if (typeof r.SecretBinary === 'string') return { ...base, type: 'file', fields: { content: r.SecretBinary, fileName: name.split('/').pop() || 'secret', contentType: 'application/octet-stream' } };
        return { ...base, type: 'text', value: '' };
    }

    private async write(name: string, item: { type: CliSecretType; value?: string; fields?: Record<string, unknown> }): Promise<void> {
        const binary = item.type === 'file' && typeof item.fields?.content === 'string';
        const content = binary ? { SecretBinary: item.fields!.content as string } : { SecretString: item.type === 'text' || item.fields === undefined ? (item.value ?? '') : JSON.stringify(item.fields) };
        try {
            await this.call('PutSecretValue', { SecretId: this.full(name), ...content });
        } catch (err) {
            if ((err as { awsType?: string }).awsType !== 'ResourceNotFoundException') throw err;
            await this.call('CreateSecret', { Name: this.full(name), ...content });
        }
    }

    private async remove(name: string): Promise<boolean> {
        if ((await this.read(name)) === undefined) return false;
        // With the default recovery window of Secrets Manager: it can be restored there for 30 days
        await this.call('DeleteSecret', { SecretId: this.full(name) });
        return true;
    }

    async versions(name: string): Promise<CliSecretBackendVersion[]> {
        const all = await this.versionIds(name);
        return all.map((v, i) => ({ version: i + 1, ...(v.createdAt ? { createdAt: v.createdAt } : {}), ...(v.stages.includes('AWSCURRENT') ? { current: true } : {}) }));
    }

    async getVersion(name: string, version: number): Promise<CliSecretBackendItem | undefined> {
        const id = (await this.versionIds(name))[version - 1]?.id;
        return id ? this.read(name, id) : undefined;
    }

    private async versionIds(name: string): Promise<Array<{ id: string; createdAt?: string; stages: string[] }>> {
        try {
            const r = await this.call('ListSecretVersionIds', { SecretId: this.full(name), IncludeDeprecated: true });
            return ((r.Versions ?? []) as Array<{ VersionId?: string; CreatedDate?: number; VersionStages?: string[] }>)
                .filter((v) => typeof v.VersionId === 'string')
                .sort((a, b) => (a.CreatedDate ?? 0) - (b.CreatedDate ?? 0))
                .map((v) => ({ id: v.VersionId as string, ...(typeof v.CreatedDate === 'number' ? { createdAt: new Date(v.CreatedDate * 1000).toISOString() } : {}), stages: v.VersionStages ?? [] }));
        } catch (err) {
            if ((err as { awsType?: string }).awsType === 'ResourceNotFoundException') return [];
            throw err;
        }
    }
}

async function readLimited(res: Response): Promise<string> {
    const reader = res.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BODY) {
            await reader.cancel().catch(() => undefined);
            throw new Error('too large');
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
}

/** The backend `aws-secrets-manager`. */
export function awsSecretsBackend(options: AwsSecretsOptions = {}): ICliSecretBackend {
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    return {
        id: AWS_BACKEND_ID,
        title: 'AWS Secrets Manager',
        description: 'The secrets of an AWS account and region, signed with an access key or the environment',
        settings: awsSettingDefinitions(),
        capabilities: { write: true, versions: true, list: true },
        connect: (settings, context) => new AwsClient(configOf(settings, options.env ?? process.env), context, now, sleep),
    };
}
