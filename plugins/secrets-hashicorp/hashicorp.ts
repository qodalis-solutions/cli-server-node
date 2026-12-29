/**
 * HashiCorp Vault as an external backend of the secrets vault (spec 1b.8): a KV engine (version 2, or 1) attached to a folder by a mount.
 * Plain HTTP calls with `node:http`/`node:https` (no SDK, no dependency; the TLS options of a private Vault need the `https` agent options that
 * `fetch` does not take). Auth by token or AppRole (the token of a login is replaced at 70% of its lease and after a 403). Every error message
 * is short and holds neither a token, a role secret nor a response body that echoes one.
 */
import * as http from 'node:http';
import * as https from 'node:https';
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

export const HASHICORP_BACKEND_ID = 'hashicorp-vault';

/** Folders below this depth, or more secrets than this under a mount, are refused: mount a deeper folder (`pathPrefix`). */
const MAX_DEPTH = 12;
const MAX_SECRETS = 5000;
const READ_PARALLEL = 8;
const MAX_BODY = 4 * 1024 * 1024;

export interface HashicorpVaultOptions {
    /** The clock, ms (a test's own). */
    now?: () => number;
}

/** The form of a mount of this backend (key, type, default and meaning; the hints draw it). */
export function hashicorpSettingDefinitions(): CliConfigSettingDefinition[] {
    const settings: CliConfigSettingDefinition[] = [
        { key: 'address', label: 'Address', description: 'The Vault server: scheme, host and port (https://vault.example.com:8200)', type: 'string', default: '', validation: { required: true, max: 500 } },
        { key: 'namespace', label: 'Namespace', description: 'A Vault Enterprise namespace (X-Vault-Namespace); empty for none', type: 'string', default: '', validation: { max: 200 } },
        { key: 'mountPath', label: 'KV mount path', description: 'Where the KV secrets engine is mounted in Vault (`secret` by default)', type: 'string', default: 'secret', validation: { required: true, max: 200 } },
        { key: 'kvVersion', label: 'KV version', description: 'The version of the KV engine: 2 (versioned) or 1', type: 'enum', default: '2', validation: { options: ['2', '1'] } },
        { key: 'pathPrefix', label: 'Folder in the engine', description: 'Only this folder of the engine appears under the mount; empty for all of it', type: 'string', default: '', validation: { max: 500 } },
        { key: 'auth', label: 'Authentication', description: 'How the server signs in to Vault: a token, or an AppRole (a role id and a secret id)', type: 'enum', default: 'token', validation: { options: ['token', 'approle'] } },
        { key: 'token', label: 'Token', description: 'A Vault token that can read (and write, for a writable mount) the engine. Kept as a managed secret, never returned', type: 'secret', default: null },
        { key: 'roleId', label: 'Role id', description: 'The role id of the AppRole', type: 'string', default: '', validation: { max: 200 } },
        { key: 'secretId', label: 'Secret id', description: 'The secret id of the AppRole. Kept as a managed secret, never returned', type: 'secret', default: null },
        { key: 'approleMount', label: 'AppRole mount', description: 'Where the AppRole auth method is mounted (`approle` by default)', type: 'string', default: 'approle', validation: { max: 200 } },
        { key: 'caCert', label: 'CA certificate', description: 'PEM of the certificate authority that signed the Vault certificate, for a private CA', type: 'string', default: '', validation: { max: 20000 } },
        { key: 'skipTlsVerify', label: 'Skip TLS verification', description: 'Trust any certificate. For a test Vault only: it removes the protection of the connection', type: 'boolean', default: false },
    ];
    return addConfigHints(settings, {
        address: { placeholder: 'https://vault.example.com:8200', endpoint: true },
        namespace: { placeholder: 'admin/team1', advanced: true, group: 'advanced' },
        mountPath: { placeholder: 'secret' },
        pathPrefix: { placeholder: 'apps/prod', group: 'advanced' },
        token: { visibleWhen: { key: 'auth', equals: 'token' } },
        roleId: { visibleWhen: { key: 'auth', equals: 'approle' } },
        secretId: { visibleWhen: { key: 'auth', equals: 'approle' } },
        approleMount: { visibleWhen: { key: 'auth', equals: 'approle' }, advanced: true, group: 'advanced' },
        caCert: { editor: 'textarea', advanced: true, group: 'advanced', endpoint: true, placeholder: '-----BEGIN CERTIFICATE-----' },
        skipTlsVerify: { advanced: true, group: 'advanced', endpoint: true },
    });
}

/** What the backend answered, as the client reads it. */
interface Reply {
    status: number;
    json: Record<string, any>;
}

interface Config {
    base: URL;
    namespace: string;
    mount: string;
    kv: 1 | 2;
    prefix: string;
    auth: 'token' | 'approle';
    token: string;
    roleId: string;
    secretId: string;
    approleMount: string;
    ca?: string;
    insecure: boolean;
}

const trimSlashes = (v: string): string => v.replace(/^\/+|\/+$/g, '');
const encode = (path: string): string => path.split('/').map(encodeURIComponent).join('/');
const asText = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** The settings of a mount as a validated {@link Config}; throws a message about the setting (never its value). */
function configOf(settings: Record<string, CliConfigValue>): Config {
    const text = (key: string): string => (typeof settings[key] === 'string' ? (settings[key] as string).trim() : '');
    const address = text('address');
    if (!address) throw new Error('address is required');
    let base: URL;
    try {
        base = new URL(address);
    } catch {
        throw new Error('address is not a valid URL');
    }
    if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('address must be an http:// or https:// URL');
    base.username = '';
    base.password = '';
    const kvRaw = String(settings.kvVersion ?? '2').trim();
    if (kvRaw !== '1' && kvRaw !== '2') throw new Error('kvVersion is 1 or 2');
    const mount = trimSlashes(text('mountPath') || 'secret');
    if (!mount) throw new Error('mountPath is required');
    const auth = (text('auth') || 'token') as string;
    if (auth !== 'token' && auth !== 'approle') throw new Error('auth is token or approle');
    const token = text('token');
    const roleId = text('roleId');
    const secretId = text('secretId');
    if (auth === 'token' && !token) throw new Error('token is required with the authentication token');
    if (auth === 'approle' && !roleId) throw new Error('roleId is required with the authentication approle');
    if (auth === 'approle' && !secretId) throw new Error('secretId is required with the authentication approle');
    return {
        base,
        namespace: trimSlashes(text('namespace')),
        mount,
        kv: kvRaw === '1' ? 1 : 2,
        prefix: trimSlashes(text('pathPrefix')),
        auth,
        token,
        roleId,
        secretId,
        approleMount: trimSlashes(text('approleMount') || 'approle'),
        ...(text('caCert') ? { ca: text('caCert') } : {}),
        insecure: settings.skipTlsVerify === true,
    };
}

const TLS_CODES = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_NOT_YET_VALID']);

class VaultClient implements CliSecretBackendClient {
    private token?: string;
    private tokenAt = 0;
    private lease = 0;
    private login?: Promise<void>;
    private readonly secretsToHide: string[];

    // The optional methods are set in the constructor (a read-only mount has no put and delete; KV 1 has no versions)
    put?: CliSecretBackendClient['put'];
    delete?: CliSecretBackendClient['delete'];
    versions?: CliSecretBackendClient['versions'];
    getVersion?: CliSecretBackendClient['getVersion'];

    constructor(
        private readonly config: Config,
        private readonly context: CliSecretBackendContext,
        private readonly now: () => number,
    ) {
        this.secretsToHide = [config.token, config.secretId].filter((v) => v.length > 0);
        if (config.auth === 'token') this.token = config.token;
        if (!context.readOnly) {
            this.put = (name, item) => this.write(name, item);
            this.delete = (name) => this.remove(name);
        }
        if (config.kv === 2) {
            this.versions = (name) => this.versionList(name);
            this.getVersion = (name, version) => this.read(name, version);
        }
    }

    /** A message without anything that could be a credential. */
    private scrub(message: string): string {
        let out = message;
        for (const secret of this.secretsToHide) out = out.split(secret).join('••••');
        return out.replace(/\b(?:hv[sbr]\.|s\.)[A-Za-z0-9_-]{8,}/g, '••••').replace(/\s+/g, ' ').slice(0, 300);
    }

    private origin(): string {
        return this.config.base.origin;
    }

    private send(method: string, path: string, headers: Record<string, string>, body: string | undefined): Promise<{ status: number; text: string }> {
        const { base, ca, insecure } = this.config;
        const secure = base.protocol === 'https:';
        const basePath = base.pathname.replace(/\/+$/, '');
        const url = new URL(`${basePath}${path}`, base.origin);
        return new Promise((resolve, reject) => {
            let settled = false;
            const done = (fn: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                fn();
            };
            const req = (secure ? https : http).request(
                url,
                {
                    method,
                    headers: { ...headers, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}) },
                    ...(secure ? { ...(ca ? { ca } : {}), ...(insecure ? { rejectUnauthorized: false } : {}) } : {}),
                    agent: false,
                },
                (res) => {
                    const chunks: Buffer[] = [];
                    let size = 0;
                    res.on('data', (c: Buffer) => {
                        size += c.length;
                        if (size > MAX_BODY) return void req.destroy(new Error('too large'));
                        chunks.push(c);
                    });
                    res.on('end', () => done(() => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })));
                    res.on('error', (err) => done(() => reject(err)));
                },
            );
            const timer = setTimeout(() => {
                req.destroy();
                done(() => reject(new Error(`Vault at ${this.origin()} timed out after ${Math.round(this.context.timeoutMs / 1000)} s`)));
            }, this.context.timeoutMs);
            req.on('error', (err: NodeJS.ErrnoException) =>
                done(() => {
                    if (err.message === 'too large') return reject(new Error('Vault answered with more than 4 MB'));
                    if (err.code && TLS_CODES.has(err.code)) return reject(new Error(`the TLS certificate of Vault at ${this.origin()} is not trusted (${err.code}): add its CA certificate`));
                    reject(new Error(`Vault at ${this.origin()} cannot be reached (${err.code ?? 'connection error'})`));
                }),
            );
            if (body !== undefined) req.write(body);
            req.end();
        });
    }

    /** One call: the JSON answer, `status` 404 for a missing path; any other failure throws. */
    private async call(method: string, path: string, options: { body?: unknown; authed?: boolean; retry?: boolean } = {}): Promise<Reply> {
        const authed = options.authed !== false;
        const headers: Record<string, string> = {};
        if (this.config.namespace) headers['x-vault-namespace'] = this.config.namespace;
        if (authed) headers['x-vault-token'] = await this.ensureToken();
        const { status, text } = await this.send(method, path, headers, options.body === undefined ? undefined : JSON.stringify(options.body));
        let json: Record<string, any> = {};
        if (text.trim() !== '') {
            try {
                const parsed = JSON.parse(text);
                json = parsed && typeof parsed === 'object' ? parsed : {};
            } catch {
                throw new Error(`Vault at ${this.origin()} answered something that is not JSON (HTTP ${status}): is the address the Vault server?`);
            }
        }
        const errors = Array.isArray(json.errors) ? json.errors.filter((e: unknown): e is string => typeof e === 'string') : [];
        if (status >= 200 && status < 300) return { status, json };
        if (status === 404) return { status, json };
        if (status === 403 && authed && this.config.auth === 'approle' && options.retry !== false) {
            // The token was revoked or expired early: sign in again once
            this.token = undefined;
            return this.call(method, path, { ...options, retry: false });
        }
        if (status === 403) throw new Error(`Vault refused the request (HTTP 403): ${this.scrub(errors[0] ?? 'permission denied')}`);
        if (status === 503 || json.sealed === true) throw new Error('Vault is sealed or not ready (HTTP 503): unseal it first');
        throw new Error(`Vault answered HTTP ${status}${errors[0] ? `: ${this.scrub(errors[0])}` : ''}`);
    }

    /** The token of the next call: the static one, or the AppRole's, signed in again at 70% of its lease. */
    private async ensureToken(): Promise<string> {
        if (this.config.auth === 'token') return this.config.token;
        const due = this.token === undefined || (this.lease > 0 && this.now() >= this.tokenAt + this.lease * 700);
        if (due) {
            this.login ??= this.signIn().finally(() => {
                this.login = undefined;
            });
            await this.login;
        }
        return this.token as string;
    }

    private async signIn(): Promise<void> {
        const reply = await this.call('POST', `/v1/auth/${encode(this.config.approleMount)}/login`, { body: { role_id: this.config.roleId, secret_id: this.config.secretId }, authed: false }).catch((err: Error) => {
            throw new Error(`Vault refused the AppRole login: ${this.scrub(err.message)}`);
        });
        const auth = reply.json.auth as { client_token?: string; lease_duration?: number } | undefined;
        if (reply.status !== 200 || !auth?.client_token) throw new Error('Vault refused the AppRole login: no token in the answer');
        this.token = auth.client_token;
        this.secretsToHide.push(auth.client_token);
        this.tokenAt = this.now();
        this.lease = typeof auth.lease_duration === 'number' ? auth.lease_duration : 0;
    }

    private full(name: string): string {
        return [this.config.prefix, trimSlashes(name)].filter(Boolean).join('/');
    }

    private dataPath(name: string, version?: number): string {
        const path = this.config.kv === 2 ? `/v1/${encode(this.config.mount)}/data/${encode(this.full(name))}` : `/v1/${encode(this.config.mount)}/${encode(this.full(name))}`;
        return version !== undefined ? `${path}?version=${version}` : path;
    }

    async health(): Promise<CliSecretBackendHealth> {
        try {
            const sys = await this.call('GET', '/v1/sys/health?standbyok=true&perfstandbyok=true', { authed: false });
            if (sys.json.sealed === true) return { ok: false, message: 'Vault is sealed: unseal it first' };
            await this.call('GET', '/v1/auth/token/lookup-self');
            const version = typeof sys.json.version === 'string' ? sys.json.version : undefined;
            return { ok: true, ...(version ? { serverVersion: version } : {}) };
        } catch (err) {
            return { ok: false, message: this.scrub((err as Error).message) };
        }
    }

    private async keys(folder: string): Promise<string[]> {
        const base = `/v1/${encode(this.config.mount)}/${this.config.kv === 2 ? 'metadata/' : ''}${folder ? `${encode(folder)}/` : ''}?list=true`;
        const reply = await this.call('GET', base);
        if (reply.status === 404) return [];
        const keys = reply.json.data?.keys;
        return Array.isArray(keys) ? keys.filter((k: unknown): k is string => typeof k === 'string' && k.length > 0) : [];
    }

    async list(prefix: string): Promise<CliSecretBackendItem[]> {
        const root = this.full(prefix);
        const leaves: string[] = [];
        const walk = async (folder: string, depth: number): Promise<void> => {
            if (depth > MAX_DEPTH) throw new Error(`the Vault folders are nested deeper than ${MAX_DEPTH} levels: mount a deeper folder`);
            for (const key of await this.keys(folder)) {
                if (key.endsWith('/')) await walk([folder, key.slice(0, -1)].filter(Boolean).join('/'), depth + 1);
                else leaves.push([folder, key].filter(Boolean).join('/'));
                if (leaves.length > MAX_SECRETS) throw new Error(`the Vault folder holds more than ${MAX_SECRETS} secrets: mount a deeper folder (the setting Folder in the engine)`);
            }
        };
        await walk(root, 0);
        const strip = this.config.prefix ? this.config.prefix.length + 1 : 0;
        const items: Array<CliSecretBackendItem | undefined> = new Array(leaves.length);
        let next = 0;
        const worker = async (): Promise<void> => {
            while (next < leaves.length) {
                const at = next++;
                items[at] = await this.read(leaves[at].slice(strip));
            }
        };
        await Promise.all(Array.from({ length: Math.min(READ_PARALLEL, leaves.length) }, worker));
        return items.filter((i): i is CliSecretBackendItem => i !== undefined);
    }

    get(name: string): Promise<CliSecretBackendItem | undefined> {
        return this.read(name);
    }

    private async read(name: string, version?: number): Promise<CliSecretBackendItem | undefined> {
        const reply = await this.call('GET', this.dataPath(name, version));
        if (reply.status === 404) return undefined;
        const data = reply.json.data;
        if (this.config.kv === 1) return data && typeof data === 'object' ? this.item(name, data, {}) : undefined;
        const map = data?.data;
        if (!map || typeof map !== 'object') return undefined;
        const meta = (data.metadata ?? {}) as Record<string, unknown>;
        if (meta.destroyed === true || (typeof meta.deletion_time === 'string' && meta.deletion_time !== '')) return undefined;
        return this.item(name, map, meta);
    }

    /** A KV map as a typed secret: only a `value` is `text`; anything else is a `keyvalue` whose values are text. */
    private item(name: string, map: Record<string, unknown>, meta: Record<string, unknown>): CliSecretBackendItem {
        const keys = Object.keys(map);
        const base: CliSecretBackendItem = { name };
        if (typeof meta.version === 'number') base.version = meta.version;
        if (typeof meta.created_time === 'string' && meta.created_time) base.createdAt = meta.created_time;
        const custom = meta.custom_metadata as Record<string, unknown> | null | undefined;
        if (custom && typeof custom.description === 'string') base.description = custom.description;
        if (keys.length === 1 && keys[0] === 'value' && typeof map.value === 'string') return { ...base, type: 'text', value: map.value };
        return { ...base, type: 'keyvalue', fields: Object.fromEntries(keys.map((k) => [k, asText(map[k])])) };
    }

    private async write(name: string, item: { type: CliSecretType; value?: string; fields?: Record<string, unknown> }): Promise<void> {
        const data = item.type === 'text' || (item.fields === undefined && item.value !== undefined) ? { value: item.value ?? '' } : (item.fields ?? {});
        const reply = await this.call('POST', this.dataPath(name), { body: this.config.kv === 2 ? { data } : data });
        if (reply.status === 404) throw new Error(`Vault has no engine at ${this.config.mount}: check the KV mount path`);
    }

    private async remove(name: string): Promise<boolean> {
        if ((await this.read(name)) === undefined) return false;
        // KV 2: deletes the latest version (it can be undeleted in Vault); KV 1 deletes the key
        await this.call('DELETE', this.dataPath(name));
        return true;
    }

    private async versionList(name: string): Promise<CliSecretBackendVersion[]> {
        const reply = await this.call('GET', `/v1/${encode(this.config.mount)}/metadata/${encode(this.full(name))}`);
        if (reply.status === 404) return [];
        const data = reply.json.data as { current_version?: number; versions?: Record<string, { created_time?: string; deletion_time?: string; destroyed?: boolean }> } | undefined;
        const out: CliSecretBackendVersion[] = [];
        for (const [key, v] of Object.entries(data?.versions ?? {})) {
            const version = Number(key);
            if (!Number.isInteger(version)) continue;
            out.push({
                version,
                ...(v.created_time ? { createdAt: v.created_time } : {}),
                ...(version === data?.current_version ? { current: true } : {}),
                ...(v.destroyed === true || (typeof v.deletion_time === 'string' && v.deletion_time !== '') ? { deleted: true } : {}),
            });
        }
        return out.sort((a, b) => a.version - b.version);
    }
}

/** The backend `hashicorp-vault`. `options.now` is the clock (a test's own). */
export function hashicorpVaultBackend(options: HashicorpVaultOptions = {}): ICliSecretBackend {
    const now = options.now ?? Date.now;
    return {
        id: HASHICORP_BACKEND_ID,
        title: 'HashiCorp Vault',
        description: 'A KV secrets engine (version 2 or 1) of a HashiCorp Vault server, signed in with a token or an AppRole',
        settings: hashicorpSettingDefinitions(),
        capabilities: { write: true, versions: true, list: true },
        connect: (settings, context) => new VaultClient(configOf(settings), context, now),
    };
}
