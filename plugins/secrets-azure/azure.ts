/**
 * Azure Key Vault secrets as an external backend of the secrets vault (spec 1b.8). Plain HTTPS calls with the built-in `fetch`; the token
 * is an OAuth2 client credentials token of an app registration (tenant, client id and secret), cached and renewed before it expires. Key Vault
 * names hold only letters, digits and `-`, so a folder separator (default `--`) stands for `/`: the secret `prod--db` appears as `prod/db`.
 * Messages never hold a client secret or a token.
 */
import {
    addConfigHints,
    type CliConfigSettingDefinition,
    type CliConfigValue,
    type CliSecretBackendClient,
    type CliSecretBackendContext,
    type CliSecretBackendHealth,
    type CliSecretBackendItem,
    type CliSecretBackendVersion,
    type CliSecretType,
    type ICliSecretBackend,
} from '@qodalis/cli-server-abstractions';

export const AZURE_BACKEND_ID = 'azure-key-vault';
const API_VERSION = '7.4';
const MAX_SECRETS = 5000;
const READ_PARALLEL = 8;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_PAGES = 200;

export interface AzureKeyVaultOptions {
    /** The clock, ms (a test's own). */
    now?: () => number;
}

export function azureSettingDefinitions(): CliConfigSettingDefinition[] {
    const settings: CliConfigSettingDefinition[] = [
        { key: 'vaultUrl', label: 'Vault URL', description: 'The address of the Key Vault (https://<name>.vault.azure.net)', type: 'string', default: '', validation: { required: true, max: 300 } },
        { key: 'tenantId', label: 'Tenant id', description: 'The Microsoft Entra tenant of the app registration', type: 'string', default: '', validation: { required: true, max: 100 } },
        { key: 'clientId', label: 'Client id', description: 'The application (client) id of the app registration. It needs get and list on the vault secrets (set and delete for a writable mount)', type: 'string', default: '', validation: { required: true, max: 100 } },
        { key: 'clientSecret', label: 'Client secret', description: 'A client secret of the app registration. Kept as a managed secret, never returned', type: 'secret', default: null },
        { key: 'separator', label: 'Folder separator', description: 'What stands for `/` in the secret names (Key Vault names have no `/`): prod--db appears as prod/db', type: 'string', default: '--', validation: { max: 10 } },
        { key: 'authorityHost', label: 'Sign-in address', description: 'The sign-in server of the cloud (https://login.microsoftonline.com; another for sovereign clouds)', type: 'string', default: 'https://login.microsoftonline.com', validation: { max: 300 } },
        { key: 'scope', label: 'Token scope', description: 'The scope of the token (https://vault.azure.net/.default; another for sovereign clouds)', type: 'string', default: 'https://vault.azure.net/.default', validation: { max: 300 } },
    ];
    return addConfigHints(settings, {
        vaultUrl: { placeholder: 'https://my-vault.vault.azure.net', endpoint: true },
        tenantId: { placeholder: '00000000-0000-0000-0000-000000000000' },
        clientId: { placeholder: '00000000-0000-0000-0000-000000000000' },
        separator: { advanced: true, group: 'advanced' },
        authorityHost: { advanced: true, group: 'advanced', endpoint: true },
        scope: { advanced: true, group: 'advanced' },
    });
}

interface Config {
    vault: URL;
    tenant: string;
    clientId: string;
    clientSecret: string;
    separator: string;
    authority: URL;
    scope: string;
}

const text = (settings: Record<string, CliConfigValue>, key: string): string => (typeof settings[key] === 'string' ? (settings[key] as string).trim() : '');

function configOf(settings: Record<string, CliConfigValue>): Config {
    const url = (key: string, fallback?: string): URL => {
        const raw = text(settings, key) || fallback || '';
        if (!raw) throw new Error(`${key} is required`);
        let u: URL;
        try {
            u = new URL(raw);
        } catch {
            throw new Error(`${key} is not a valid URL`);
        }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${key} must be an https:// URL`);
        u.username = '';
        u.password = '';
        return u;
    };
    const vault = url('vaultUrl');
    const authority = url('authorityHost', 'https://login.microsoftonline.com');
    const tenant = text(settings, 'tenantId');
    if (!tenant) throw new Error('tenantId is required');
    if (!/^[A-Za-z0-9._-]+$/.test(tenant)) throw new Error('tenantId is a GUID or a domain name');
    const clientId = text(settings, 'clientId');
    if (!clientId) throw new Error('clientId is required');
    const clientSecret = text(settings, 'clientSecret');
    if (!clientSecret) throw new Error('clientSecret is required');
    const separator = typeof settings.separator === 'string' ? settings.separator : '--';
    if (separator !== '' && !/^[A-Za-z0-9-]+$/.test(separator)) throw new Error('separator holds letters, digits and - only');
    return { vault, tenant, clientId, clientSecret, separator, authority, scope: text(settings, 'scope') || 'https://vault.azure.net/.default' };
}

class AzureClient implements CliSecretBackendClient {
    put?: CliSecretBackendClient['put'];
    delete?: CliSecretBackendClient['delete'];
    private token?: string;
    private tokenFrom = 0;
    private tokenFor = 0;
    private signing?: Promise<void>;

    constructor(
        private readonly config: Config,
        private readonly context: CliSecretBackendContext,
        private readonly now: () => number,
    ) {
        if (!context.readOnly) {
            this.put = (name, item) => this.write(name, item);
            this.delete = (name) => this.remove(name);
        }
    }

    private scrub(message: string): string {
        let out = message;
        for (const s of [this.config.clientSecret, this.token ?? '']) if (s) out = out.split(s).join('••••');
        return out.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.-]+/g, '••••').replace(/\s+/g, ' ').slice(0, 300);
    }

    /** The vault name of a secret of the mount (`prod/db` -> `prod--db`), or undefined when it has characters a Key Vault name cannot hold. */
    private vaultName(name: string): string {
        const v = this.config.separator ? name.split('/').join(this.config.separator) : name;
        if (!/^[A-Za-z0-9-]{1,127}$/.test(v)) throw new Error(`the name ${name} cannot be a Key Vault name (letters, digits and - only, 127 characters at most; / is written ${this.config.separator || 'nothing'})`);
        return v;
    }

    private mountName(vaultName: string): string {
        return this.config.separator ? vaultName.split(this.config.separator).filter((s) => s !== '').join('/') : vaultName;
    }

    private async send(method: string, url: URL, headers: Record<string, string>, body?: string): Promise<{ status: number; json: Record<string, any> }> {
        let res: Response;
        let raw: string;
        try {
            res = await fetch(url, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(this.context.timeoutMs), redirect: 'error' });
            raw = await readLimited(res);
        } catch (err) {
            const e = err as Error & { name?: string };
            if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new Error(`Azure at ${url.origin} timed out after ${Math.round(this.context.timeoutMs / 1000)} s`);
            if (e.message === 'too large') throw new Error('Azure answered with more than 4 MB');
            throw new Error(`Azure at ${url.origin} cannot be reached (${(e.cause as { code?: string } | undefined)?.code ?? 'connection error'})`);
        }
        let json: Record<string, any> = {};
        if (raw.trim() !== '') {
            try {
                const parsed = JSON.parse(raw);
                json = parsed && typeof parsed === 'object' ? parsed : {};
            } catch {
                throw new Error(`Azure at ${url.origin} answered something that is not JSON (HTTP ${res.status})`);
            }
        }
        return { status: res.status, json };
    }

    /** The access token, from the cache until 80% of its life (and never in the last minute), else a new one. */
    private async bearer(): Promise<string> {
        const due = this.token === undefined || this.now() >= this.tokenFrom + Math.min(this.tokenFor * 800, this.tokenFor * 1000 - 60_000);
        if (due) {
            this.signing ??= this.signIn().finally(() => {
                this.signing = undefined;
            });
            await this.signing;
        }
        return this.token as string;
    }

    private async signIn(): Promise<void> {
        const url = new URL(`${this.config.authority.origin}${this.config.authority.pathname.replace(/\/+$/, '')}/${encodeURIComponent(this.config.tenant)}/oauth2/v2.0/token`);
        const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: this.config.clientId, client_secret: this.config.clientSecret, scope: this.config.scope });
        const { status, json } = await this.send('POST', url, { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, form.toString());
        const token = json.access_token;
        if (status !== 200 || typeof token !== 'string') {
            const why = typeof json.error_description === 'string' ? json.error_description.split(/\r?\n/)[0] : typeof json.error === 'string' ? json.error : `HTTP ${status}`;
            throw new Error(`Azure refused the sign-in of the app registration: ${this.scrub(why)}`);
        }
        this.token = token;
        this.tokenFrom = this.now();
        this.tokenFor = typeof json.expires_in === 'number' ? json.expires_in : Number(json.expires_in) || 3600;
    }

    /** A Key Vault call; a 401 gets one new token. `status` 404 is the answer for a missing secret, anything else that is not 2xx throws. */
    private async call(method: string, path: string, options: { query?: Record<string, string>; body?: unknown; absolute?: URL; retry?: boolean } = {}): Promise<{ status: number; json: Record<string, any> }> {
        const url = options.absolute ?? new URL(`${this.config.vault.origin}${this.config.vault.pathname.replace(/\/+$/, '')}${path}`);
        if (!options.absolute) {
            url.searchParams.set('api-version', API_VERSION);
            for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
        }
        const out = await this.send(method, url, { authorization: `Bearer ${await this.bearer()}`, accept: 'application/json', ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}) }, options.body === undefined ? undefined : JSON.stringify(options.body));
        if (out.status === 401 && options.retry !== false) {
            this.token = undefined;
            return this.call(method, path, { ...options, retry: false });
        }
        if (out.status >= 200 && out.status < 300) return out;
        if (out.status === 404) return out;
        const err = out.json.error as { code?: string; message?: string } | undefined;
        const detail = err?.message ? `: ${this.scrub(err.message)}` : '';
        if (out.status === 403) throw new Error(`Azure Key Vault refused the request (${err?.code ?? 'Forbidden'})${detail}: give the app registration the permission`);
        if (out.status === 429 || out.status === 503) throw new Error(`Azure Key Vault is busy or unavailable (HTTP ${out.status}): try again`);
        throw new Error(`Azure Key Vault answered HTTP ${out.status}${err?.code ? ` (${err.code})` : ''}${detail}`);
    }

    async health(): Promise<CliSecretBackendHealth> {
        try {
            await this.call('GET', '/secrets', { query: { maxresults: '1' } });
            return { ok: true };
        } catch (err) {
            return { ok: false, message: this.scrub((err as Error).message) };
        }
    }

    async list(prefix: string): Promise<CliSecretBackendItem[]> {
        const names: string[] = [];
        let next: URL | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
            const r = next ? await this.call('GET', '', { absolute: next }) : await this.call('GET', '/secrets', { query: { maxresults: '25' } });
            for (const s of (r.json.value ?? []) as Array<{ id?: string; attributes?: { enabled?: boolean } }>) {
                if (typeof s.id !== 'string' || s.attributes?.enabled === false) continue;
                const vaultName = decodeURIComponent(s.id.split('/secrets/')[1]?.split('/')[0] ?? '');
                if (!vaultName) continue;
                const name = this.mountName(vaultName);
                if (name && (prefix === '' || name === prefix || name.startsWith(`${prefix}/`))) names.push(name);
            }
            if (names.length > MAX_SECRETS) throw new Error(`more than ${MAX_SECRETS} secrets: use a vault of its own for the mount`);
            if (typeof r.json.nextLink !== 'string' || !r.json.nextLink) break;
            next = new URL(r.json.nextLink);
            if (next.origin !== this.config.vault.origin) throw new Error('Azure answered a page link of another host: refused');
        }
        const items: Array<CliSecretBackendItem | undefined> = new Array(names.length);
        let at = 0;
        const worker = async (): Promise<void> => {
            while (at < names.length) {
                const i = at++;
                items[i] = await this.get(names[i]);
            }
        };
        await Promise.all(Array.from({ length: Math.min(READ_PARALLEL, names.length) }, worker));
        return items.filter((i): i is CliSecretBackendItem => i !== undefined);
    }

    get(name: string): Promise<CliSecretBackendItem | undefined> {
        return this.read(name);
    }

    private async read(name: string, versionId?: string): Promise<CliSecretBackendItem | undefined> {
        const r = await this.call('GET', `/secrets/${encodeURIComponent(this.vaultName(name))}${versionId ? `/${encodeURIComponent(versionId)}` : ''}`);
        if (r.status === 404 || typeof r.json.value !== 'string') return undefined;
        return this.item(name, r.json);
    }

    private item(name: string, j: Record<string, any>): CliSecretBackendItem {
        const attr = (j.attributes ?? {}) as { created?: number; updated?: number; exp?: number; enabled?: boolean };
        if (attr.enabled === false) return { name, type: 'text', value: '' };
        const base: CliSecretBackendItem = { name };
        if (typeof attr.created === 'number') base.createdAt = new Date(attr.created * 1000).toISOString();
        if (typeof attr.updated === 'number') base.updatedAt = new Date(attr.updated * 1000).toISOString();
        if (typeof attr.exp === 'number') base.expiresAt = new Date(attr.exp * 1000).toISOString();
        const value = j.value as string;
        if (j.contentType === 'application/json') {
            try {
                const parsed = JSON.parse(value);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
                    return { ...base, type: 'keyvalue', fields: Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, typeof v === 'string' ? v : v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)])) };
                }
            } catch {
                // plain text
            }
        }
        return { ...base, type: 'text', value };
    }

    private async write(name: string, item: { type: CliSecretType; value?: string; fields?: Record<string, unknown> }): Promise<void> {
        const json = item.type !== 'text' && item.fields !== undefined;
        const r = await this.call('PUT', `/secrets/${encodeURIComponent(this.vaultName(name))}`, { body: { value: json ? JSON.stringify(item.fields) : (item.value ?? ''), ...(json ? { contentType: 'application/json' } : {}) } });
        if (r.status === 404) throw new Error('Azure Key Vault has no such vault');
    }

    private async remove(name: string): Promise<boolean> {
        const r = await this.call('DELETE', `/secrets/${encodeURIComponent(this.vaultName(name))}`);
        // The vault soft-deletes it: it can be recovered there until it is purged
        return r.status !== 404;
    }

    async versions(name: string): Promise<CliSecretBackendVersion[]> {
        return (await this.versionList(name)).map((v, i, all) => ({ version: i + 1, ...(v.createdAt ? { createdAt: v.createdAt } : {}), ...(i === all.length - 1 ? { current: true } : {}) }));
    }

    async getVersion(name: string, version: number): Promise<CliSecretBackendItem | undefined> {
        const id = (await this.versionList(name))[version - 1]?.id;
        return id ? this.read(name, id) : undefined;
    }

    private async versionList(name: string): Promise<Array<{ id: string; createdAt?: string; created: number }>> {
        const out: Array<{ id: string; createdAt?: string; created: number }> = [];
        let next: URL | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
            const r = next ? await this.call('GET', '', { absolute: next }) : await this.call('GET', `/secrets/${encodeURIComponent(this.vaultName(name))}/versions`, { query: { maxresults: '25' } });
            if (r.status === 404) return [];
            for (const v of (r.json.value ?? []) as Array<{ id?: string; attributes?: { created?: number } }>) {
                const id = typeof v.id === 'string' ? v.id.split('/').pop() : undefined;
                if (!id) continue;
                const created = v.attributes?.created ?? 0;
                out.push({ id, created, ...(created ? { createdAt: new Date(created * 1000).toISOString() } : {}) });
            }
            if (typeof r.json.nextLink !== 'string' || !r.json.nextLink) break;
            next = new URL(r.json.nextLink);
            if (next.origin !== this.config.vault.origin) throw new Error('Azure answered a page link of another host: refused');
        }
        return out.sort((a, b) => a.created - b.created);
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

/** The backend `azure-key-vault`. */
export function azureKeyVaultBackend(options: AzureKeyVaultOptions = {}): ICliSecretBackend {
    const now = options.now ?? Date.now;
    return {
        id: AZURE_BACKEND_ID,
        title: 'Azure Key Vault',
        description: 'The secrets of an Azure Key Vault, read with an app registration (client credentials)',
        settings: azureSettingDefinitions(),
        capabilities: { write: true, versions: true, list: true },
        connect: (settings, context) => new AzureClient(configOf(settings), context, now),
    };
}
