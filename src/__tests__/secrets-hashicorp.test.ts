/** The HashiCorp Vault backend (spec 1b.8) against a fake Vault: KV v2 and v1, nested folders, versions, token and AppRole auth with renewal, and every way the server fails. */
import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as https from 'node:https';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { CliSecretBackendClient, CliSecretBackendContext } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { hashicorpSecretsPluginEntry, hashicorpVaultBackend, HASHICORP_BACKEND_ID, hashicorpSettingDefinitions } from '@qodalis/cli-server-plugin-secrets-hashicorp';

const TOKEN = 's.the-root-token-0001';
const SECRET_ID = 'approle-secret-id-9999';

interface Version {
    data: Record<string, unknown> | null;
    created: string;
    deleted?: boolean;
}
interface Fake {
    url: string;
    kv2: Map<string, Version[]>;
    kv1: Map<string, Record<string, unknown>>;
    tokens: Map<string, number>;
    state: { sealed: boolean; delayMs: number; nonJson: boolean; ttlSeconds: number; logins: number; namespace?: string; leak: boolean; lastTokenHeader?: string };
    now: { value: number };
    close(): Promise<void>;
}

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of servers.splice(0)) await close();
});

async function fakeVault(options: { tls?: { key: string; cert: string } } = {}): Promise<Fake> {
    const kv2 = new Map<string, Version[]>();
    const kv1 = new Map<string, Record<string, unknown>>();
    const tokens = new Map<string, number>([[TOKEN, Number.MAX_SAFE_INTEGER]]);
    const now = { value: 1_000_000 };
    const state: Fake['state'] = { sealed: false, delayMs: 0, nonJson: false, ttlSeconds: 100, logins: 0, leak: false };
    const send = (res: http.ServerResponse, status: number, body: unknown) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(body));
    };
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () =>
            setTimeout(() => {
                const url = new URL(req.url ?? '/', 'http://x');
                const raw = Buffer.concat(chunks).toString('utf8');
                const body = raw ? JSON.parse(raw) : {};
                state.namespace = req.headers['x-vault-namespace'] as string | undefined;
                state.lastTokenHeader = req.headers['x-vault-token'] as string | undefined;
                if (state.nonJson) return void res.end('<html>a proxy error page</html>');
                if (url.pathname === '/v1/sys/health') return state.sealed ? send(res, 503, { initialized: true, sealed: true }) : send(res, 200, { initialized: true, sealed: false, version: '1.15.2' });
                if (url.pathname === '/v1/auth/approle/login' || url.pathname === '/v1/auth/corp-approle/login') {
                    if (body.role_id !== 'role-1' || body.secret_id !== SECRET_ID) return send(res, 400, { errors: [`invalid secret id ${body.secret_id ?? ''}`] });
                    state.logins++;
                    const token = `s.approle-${state.logins}`;
                    tokens.set(token, now.value + state.ttlSeconds * 1000);
                    return send(res, 200, { auth: { client_token: token, lease_duration: state.ttlSeconds, renewable: true } });
                }
                const token = req.headers['x-vault-token'] as string | undefined;
                const expires = token ? tokens.get(token) : undefined;
                if (expires === undefined || expires <= now.value) return send(res, 403, { errors: ['permission denied'] });
                if (state.leak) return send(res, 500, { errors: [`internal error for token ${token}`] });
                if (url.pathname === '/v1/auth/token/lookup-self') return send(res, 200, { data: { ttl: 0 } });
                const list = url.searchParams.get('list') === 'true';
                const m2 = /^\/v1\/secret\/(data|metadata)\/(.*)$/.exec(url.pathname);
                if (m2) {
                    const key = decodeURIComponent(m2[2]).replace(/\/$/, '');
                    if (m2[1] === 'metadata' && list) {
                        const prefix = key ? `${key}/` : '';
                        const children = new Set<string>();
                        for (const k of kv2.keys()) if (k.startsWith(prefix)) children.add(k.slice(prefix.length).includes('/') ? `${k.slice(prefix.length).split('/')[0]}/` : k.slice(prefix.length));
                        return children.size ? send(res, 200, { data: { keys: [...children].sort() } }) : send(res, 404, { errors: [] });
                    }
                    const versions = kv2.get(key);
                    if (m2[1] === 'metadata') {
                        if (!versions) return send(res, 404, { errors: [] });
                        return send(res, 200, {
                            data: { current_version: versions.length, versions: Object.fromEntries(versions.map((v, i) => [String(i + 1), { created_time: v.created, deletion_time: v.deleted ? v.created : '', destroyed: false }])) },
                        });
                    }
                    if (req.method === 'POST') {
                        const list2 = kv2.get(key) ?? [];
                        list2.push({ data: body.data, created: new Date(now.value).toISOString() });
                        kv2.set(key, list2);
                        return send(res, 200, { data: { version: list2.length } });
                    }
                    if (req.method === 'DELETE') {
                        const last = versions?.[versions.length - 1];
                        if (last) last.deleted = true;
                        res.statusCode = 204;
                        return void res.end();
                    }
                    if (!versions) return send(res, 404, { errors: [] });
                    const wanted = Number(url.searchParams.get('version') ?? versions.length);
                    const version = versions[wanted - 1];
                    if (!version || version.deleted) return send(res, 404, { data: { metadata: { version: wanted, deletion_time: version?.created ?? '' } } });
                    return send(res, 200, { data: { data: version.data, metadata: { version: wanted, created_time: version.created, deletion_time: '', destroyed: false } } });
                }
                const m1 = /^\/v1\/kv1\/(.*)$/.exec(url.pathname);
                if (m1) {
                    const key = decodeURIComponent(m1[1]).replace(/\/$/, '');
                    if (list) {
                        const prefix = key ? `${key}/` : '';
                        const children = new Set<string>();
                        for (const k of kv1.keys()) if (k.startsWith(prefix)) children.add(k.slice(prefix.length).includes('/') ? `${k.slice(prefix.length).split('/')[0]}/` : k.slice(prefix.length));
                        return children.size ? send(res, 200, { data: { keys: [...children].sort() } }) : send(res, 404, { errors: [] });
                    }
                    if (req.method === 'POST') {
                        kv1.set(key, body);
                        res.statusCode = 204;
                        return void res.end();
                    }
                    if (req.method === 'DELETE') {
                        kv1.delete(key);
                        res.statusCode = 204;
                        return void res.end();
                    }
                    const data = kv1.get(key);
                    return data ? send(res, 200, { data }) : send(res, 404, { errors: [] });
                }
                send(res, 404, { errors: ['unsupported path'] });
            }, state.delayMs),
        );
    };
    const server = options.tls ? https.createServer(options.tls, handler) : http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const close = () => new Promise<void>((resolve) => (server.closeAllConnections?.(), server.close(() => resolve())));
    servers.push(close);
    return { url: `${options.tls ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`, kv2, kv1, tokens, state, now, close };
}

const context = (over: Partial<CliSecretBackendContext> = {}): CliSecretBackendContext => ({ mount: 'prod', readOnly: false, timeoutMs: 2000, logger: { debug() {}, info() {}, warn() {} }, ...over });
const connect = (fake: Fake, settings: Record<string, unknown> = {}, ctx: Partial<CliSecretBackendContext> = {}, backendOptions: { now?: () => number } = {}): CliSecretBackendClient =>
    hashicorpVaultBackend({ now: () => fake.now.value, ...backendOptions }).connect({ address: fake.url, token: TOKEN, ...settings } as never, context(ctx));
const put = (fake: Fake, key: string, data: Record<string, unknown>) => fake.kv2.set(key, [...(fake.kv2.get(key) ?? []), { data, created: '2026-12-01T10:00:00.000Z' }]);

describe('the hashicorp-vault backend', () => {
    it('describes itself: an id, a form of settings with hints, what it can do', () => {
        const backend = hashicorpVaultBackend();
        expect(backend.id).toBe(HASHICORP_BACKEND_ID);
        expect(HASHICORP_BACKEND_ID).toBe('hashicorp-vault');
        expect(backend.capabilities).toEqual({ write: true, versions: true, list: true });
        const keys = backend.settings.map((s) => s.key);
        expect(keys).toEqual(['address', 'namespace', 'mountPath', 'kvVersion', 'pathPrefix', 'auth', 'token', 'roleId', 'secretId', 'approleMount', 'caCert', 'skipTlsVerify']);
        const by = Object.fromEntries(backend.settings.map((s) => [s.key, s]));
        expect(by.token.type).toBe('secret');
        expect(by.secretId.type).toBe('secret');
        expect(by.address.validation?.required).toBe(true);
        expect(by.address.placeholder).toContain('https://');
        expect(by.token.visibleWhen).toMatchObject({ key: 'auth', equals: 'token' });
        expect(by.roleId.visibleWhen).toMatchObject({ key: 'auth', equals: 'approle' });
        expect(by.caCert.advanced).toBe(true);
        expect(hashicorpSettingDefinitions().map((s) => s.key)).toEqual(keys);
    });

    it('refuses settings it cannot use, without echoing a credential', () => {
        const backend = hashicorpVaultBackend();
        expect(() => backend.connect({ address: 'ftp://x', token: TOKEN } as never, context())).toThrow(/http/);
        expect(() => backend.connect({ address: 'not a url', token: TOKEN } as never, context())).toThrow(/address/);
        expect(() => backend.connect({ address: 'http://x', auth: 'token' } as never, context())).toThrow(/token/);
        expect(() => backend.connect({ address: 'http://x', auth: 'approle', roleId: 'r' } as never, context())).toThrow(/secretId/);
        expect(() => backend.connect({ address: 'http://x', token: TOKEN, kvVersion: '3' } as never, context())).toThrow(/kvVersion/);
        for (const bad of [{ address: 'ftp://x', token: TOKEN }, { address: 'http://x', token: TOKEN, mountPath: '' }]) {
            try {
                backend.connect(bad as never, context());
            } catch (err) {
                expect((err as Error).message).not.toContain(TOKEN);
            }
        }
    });

    it('health: reads the Vault version; a bad token and a sealed Vault are told apart', async () => {
        const fake = await fakeVault();
        expect(await connect(fake).health()).toEqual({ ok: true, serverVersion: '1.15.2' });
        const denied = await connect(fake, { token: 's.wrong' }).health();
        expect(denied.ok).toBe(false);
        expect(denied.message).toMatch(/permission denied|refused/i);
        expect(denied.message).not.toContain('s.wrong');
        fake.state.sealed = true;
        const sealed = await connect(fake).health();
        expect(sealed.ok).toBe(false);
        expect(sealed.message).toMatch(/sealed/i);
    });

    it('lists nested folders and maps each KV map to a typed secret: one `value` is text, a map is keyvalue; versions and dates come with it', async () => {
        const fake = await fakeVault();
        put(fake, 'app/db', { username: 'svc', password: 'p4ss-word-1' });
        put(fake, 'app/db', { username: 'svc', password: 'p4ss-word-2' });
        put(fake, 'app/api-key', { value: 'k-0123456789' });
        put(fake, 'top', { value: 'x-top-secret' });
        put(fake, 'deep/a/b/c/d', { n: 5, flag: true, nested: { x: 1 } });
        const items = await connect(fake).list('');
        expect(items.map((i) => i.name).sort()).toEqual(['app/api-key', 'app/db', 'deep/a/b/c/d', 'top']);
        const by = Object.fromEntries(items.map((i) => [i.name, i]));
        expect(by['app/api-key']).toMatchObject({ type: 'text', value: 'k-0123456789' });
        expect(by['app/db']).toMatchObject({ type: 'keyvalue', fields: { username: 'svc', password: 'p4ss-word-2' }, version: 2, createdAt: '2026-12-01T10:00:00.000Z' });
        expect(by['deep/a/b/c/d']).toMatchObject({ type: 'keyvalue', fields: { n: '5', flag: 'true', nested: '{"x":1}' } });
        const part = await connect(fake).list('app');
        expect(part.map((i) => i.name).sort()).toEqual(['app/api-key', 'app/db']);
        expect(await connect(fake).list('nothing/here')).toEqual([]);
    });

    it('gets one secret, undefined for a missing or deleted one; keeps metadata of the versions and reads an old one', async () => {
        const fake = await fakeVault();
        put(fake, 'app/db', { password: 'old-pass-1234' });
        put(fake, 'app/db', { password: 'new-pass-5678' });
        const client = connect(fake);
        expect(await client.get('app/db')).toMatchObject({ name: 'app/db', fields: { password: 'new-pass-5678' }, version: 2 });
        expect(await client.get('app/none')).toBeUndefined();
        expect((await client.versions!('app/db')).map((v) => [v.version, v.current ?? false])).toEqual([[1, false], [2, true]]);
        expect(JSON.stringify(await client.versions!('app/db'))).not.toContain('pass');
        expect(await client.getVersion!('app/db', 1)).toMatchObject({ fields: { password: 'old-pass-1234' }, version: 1 });
        expect(await client.getVersion!('app/db', 9)).toBeUndefined();
        await client.delete!('app/db');
        expect(await client.get('app/db')).toBeUndefined();
        expect(await client.versions!('app/gone')).toEqual([]);
    });

    it('sends the namespace and the token headers, and reads under the mount path and a path prefix', async () => {
        const fake = await fakeVault();
        put(fake, 'team/web/key', { value: 'abcdef123456' });
        const items = await connect(fake, { namespace: 'admin/team1', pathPrefix: 'team/' }).list('');
        expect(items.map((i) => i.name)).toEqual(['web/key']);
        expect(fake.state.namespace).toBe('admin/team1');
        expect(fake.state.lastTokenHeader).toBe(TOKEN);
        expect(await connect(fake, { pathPrefix: 'team' }).get('web/key')).toMatchObject({ value: 'abcdef123456' });
    });

    it('writes and deletes through the mount, as the type says; a read-only mount has no put or delete', async () => {
        const fake = await fakeVault();
        const client = connect(fake);
        await client.put!('new/one', { type: 'text', value: 'text-value-1' });
        await client.put!('new/two', { type: 'keyvalue', fields: { user: 'u', pass: 'p-1234567' } });
        expect(fake.kv2.get('new/one')![0].data).toEqual({ value: 'text-value-1' });
        expect(fake.kv2.get('new/two')![0].data).toEqual({ user: 'u', pass: 'p-1234567' });
        expect(await client.delete!('new/one')).toBe(true);
        expect(await client.get('new/one')).toBeUndefined();
        const readOnly = connect(fake, {}, { readOnly: true });
        expect(readOnly.put).toBeUndefined();
        expect(readOnly.delete).toBeUndefined();
    });

    it('reads and writes KV version 1', async () => {
        const fake = await fakeVault();
        fake.kv1.set('legacy/db', { user: 'u', password: 'p-0001-1234' });
        fake.kv1.set('legacy/api', { value: 'v1-value-0000' });
        const client = connect(fake, { mountPath: 'kv1', kvVersion: '1' });
        expect((await client.list('')).map((i) => [i.name, i.type]).sort()).toEqual([['legacy/api', 'text'], ['legacy/db', 'keyvalue']]);
        expect(await client.get('legacy/db')).toMatchObject({ fields: { password: 'p-0001-1234' } });
        await client.put!('legacy/new', { type: 'text', value: 'new-v1-value' });
        expect(fake.kv1.get('legacy/new')).toEqual({ value: 'new-v1-value' });
        expect(await client.delete!('legacy/new')).toBe(true);
        expect(fake.kv1.has('legacy/new')).toBe(false);
        expect(client.versions).toBeUndefined();
    });

    it('encodes awkward names in the URL and lists them back', async () => {
        const fake = await fakeVault();
        put(fake, 'a b/ü ñ#1?x', { value: 'awkward-name-1' });
        const client = connect(fake);
        expect((await client.list('')).map((i) => i.name)).toEqual(['a b/ü ñ#1?x']);
        expect(await client.get('a b/ü ñ#1?x')).toMatchObject({ value: 'awkward-name-1' });
    });

    it('403 and a server error are short messages without the token; the body of an error is not echoed with a credential', async () => {
        const fake = await fakeVault();
        put(fake, 'app/x', { value: 'abcdef123456' });
        const wrong = connect(fake, { token: 's.not-valid-token' });
        const err = await wrong.list('').catch((e: Error) => e);
        expect((err as Error).message).toMatch(/permission denied/);
        expect((err as Error).message).not.toContain('s.not-valid-token');
        fake.state.leak = true;
        const leaked = await connect(fake).list('').catch((e: Error) => e);
        expect((leaked as Error).message).toMatch(/500/);
        expect((leaked as Error).message).not.toContain(TOKEN);
    });

    it('a sealed Vault (503) is said so; a response that is not JSON is an error; a slow server hits the timeout', async () => {
        const fake = await fakeVault();
        fake.state.sealed = true;
        put(fake, 'a', { value: 'abcdef123456' });
        expect(((await connect(fake).health()) as { message?: string }).message).toMatch(/sealed/i);
        fake.state.sealed = false;
        fake.state.nonJson = true;
        const bad = await connect(fake).list('').catch((e: Error) => e);
        expect((bad as Error).message).toMatch(/not JSON/);
        fake.state.nonJson = false;
        fake.state.delayMs = 400;
        const started = Date.now();
        const slow = await connect(fake, {}, { timeoutMs: 100 }).list('').catch((e: Error) => e);
        expect((slow as Error).message).toMatch(/timed out/);
        expect(Date.now() - started).toBeLessThan(380);
    });

    it('does not answer for a closed port: a connection error names the address, not a credential', async () => {
        const fake = await fakeVault();
        const url = fake.url;
        await fake.close();
        servers.pop();
        const err = await hashicorpVaultBackend().connect({ address: url, token: TOKEN } as never, context()).list('').catch((e: Error) => e);
        expect((err as Error).message).toMatch(/cannot be reached|ECONNREFUSED/);
        expect((err as Error).message).not.toContain(TOKEN);
    });

    it('AppRole: logs in with the role, uses the token it got, renews before it expires, and logs in again after a 403', async () => {
        const fake = await fakeVault();
        put(fake, 'app/x', { value: 'abcdef123456' });
        const client = connect(fake, { auth: 'approle', token: undefined, roleId: 'role-1', secretId: SECRET_ID });
        expect((await client.list('')).length).toBe(1);
        expect(fake.state.logins).toBe(1);
        expect(fake.state.lastTokenHeader).toBe('s.approle-1');
        await client.list('');
        expect(fake.state.logins).toBe(1);
        // 100 s lease: past 70% of it the token is replaced before the call
        fake.now.value += 80_000;
        await client.list('');
        expect(fake.state.logins).toBe(2);
        expect(fake.state.lastTokenHeader).toBe('s.approle-2');
        // revoked on the server: one 403, one new login, the call succeeds
        fake.tokens.clear();
        expect((await client.list('')).length).toBe(1);
        expect(fake.state.logins).toBe(3);
        // a custom auth mount
        expect(await connect(fake, { auth: 'approle', token: undefined, roleId: 'role-1', secretId: SECRET_ID, approleMount: 'corp-approle' }).health()).toMatchObject({ ok: true });
    });

    it('AppRole with a wrong secret id fails with a message that holds neither the secret id nor the token', async () => {
        const fake = await fakeVault();
        const client = connect(fake, { auth: 'approle', token: undefined, roleId: 'role-1', secretId: 'wrong-secret-id-1' });
        const err = await client.list('').catch((e: Error) => e);
        expect((err as Error).message).toMatch(/AppRole/);
        expect((err as Error).message).not.toContain('wrong-secret-id-1');
        const health = await client.health();
        expect(health.ok).toBe(false);
        expect(health.message).not.toContain('wrong-secret-id-1');
    });

    const openssl = (() => {
        try {
            execFileSync('openssl', ['version'], { stdio: 'ignore' });
            return true;
        } catch {
            return false;
        }
    })();
    it.skipIf(!openssl)('TLS: a self-signed Vault fails by default, works with its CA, and with skipTlsVerify', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-hcv-tls-'));
        try {
            execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' });
            const cert = fs.readFileSync(path.join(dir, 'c.pem'), 'utf8');
            const fake = await fakeVault({ tls: { key: fs.readFileSync(path.join(dir, 'k.pem'), 'utf8'), cert } });
            const refused = await connect(fake).health();
            expect(refused.ok).toBe(false);
            expect(refused.message).toMatch(/certificate|TLS|self.signed/i);
            expect(await connect(fake, { caCert: cert }).health()).toMatchObject({ ok: true });
            expect(await connect(fake, { skipTlsVerify: true }).health()).toMatchObject({ ok: true });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('the plugin entry', () => {
    it('registers the backend on the server; a mount of it shows the Vault secrets in the vault and resolves them, and leaves no value on disk', async () => {
        const fake = await fakeVault();
        put(fake, 'apps/db', { username: 'svc', password: 'vault-pass-777' });
        put(fake, 'apps/key', { value: 'vault-api-key-42' });
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-hcv-plugin-'));
        const cli = createCliServer({ dataDir });
        try {
            cli.builder.addPlugin(hashicorpSecretsPluginEntry);
            await cli.serverPlugins.ready();
            expect(cli.builder.secretBackends.has('hashicorp-vault')).toBe(true);
            const mounts = cli.builder.secretMounts!;
            const info = await mounts.create({ id: 'prod', path: 'vault/prod', backend: 'hashicorp-vault', settings: { address: fake.url, token: TOKEN, pathPrefix: 'apps' } as never, readOnly: true });
            expect(info).toMatchObject({ state: 'ok', count: 2, writable: false });
            const secrets = cli.builder.secrets!;
            expect((await secrets.list({ managed: false })).items.map((i) => i.name).sort()).toEqual(['vault/prod/db', 'vault/prod/key']);
            expect(secrets.getSync('vault/prod/key')).toBe('vault-api-key-42');
            expect(await secrets.get('vault/prod/db', 'password')).toBe('vault-pass-777');
            for (const file of fs.readdirSync(dataDir, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(dataDir, f)).isFile())) {
                const text = fs.readFileSync(path.join(dataDir, file), 'utf8');
                for (const secret of ['vault-pass-777', 'vault-api-key-42', TOKEN]) expect(text, file).not.toContain(secret);
            }
        } finally {
            cli.builder.secrets?.stop();
            cli.builder.secretMounts?.stop();
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
});
