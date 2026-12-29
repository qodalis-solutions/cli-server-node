/** The Azure Key Vault backend (spec 1b.8) against a fake Entra sign-in and a fake vault: client credentials with a cached and renewed token, pages, versions, writes and every way the services fail. */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CliSecretBackendClient, CliSecretBackendContext } from '@qodalis/cli-server-abstractions';
import { azureSecretsPluginEntry, azureKeyVaultBackend, azureSettingDefinitions, AZURE_BACKEND_ID } from '@qodalis/cli-server-plugin-secrets-azure';
import { createCliServer } from '../create-cli-server';

const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CLIENT_SECRET = 'client~secret.value-0123456789';

interface Item {
    versions: Array<{ id: string; value: string; contentType?: string; created: number; exp?: number; enabled?: boolean }>;
    deleted?: boolean;
}
interface Fake {
    url: string;
    items: Map<string, Item>;
    state: { logins: number; expiresIn: number; pageSize: number; delayMs: number; nonJson: boolean; status?: number; leak: boolean; denyLogin: boolean; lastBody?: string };
    tokens: Map<string, number>;
    now: { value: number };
    close(): Promise<void>;
}

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of servers.splice(0)) await close();
});

async function fakeAzure(): Promise<Fake> {
    const items = new Map<string, Item>();
    const tokens = new Map<string, number>();
    const now = { value: 5_000_000 };
    const state: Fake['state'] = { logins: 0, expiresIn: 3600, pageSize: 25, delayMs: 0, nonJson: false, leak: false, denyLogin: false };
    let base = '';
    const send = (res: http.ServerResponse, status: number, body: unknown) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(body));
    };
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () =>
            setTimeout(() => {
                const raw = Buffer.concat(chunks).toString('utf8');
                state.lastBody = raw;
                const url = new URL(req.url ?? '/', 'http://x');
                if (state.nonJson) return void res.end('<html>proxy</html>');
                if (url.pathname === `/${TENANT}/oauth2/v2.0/token`) {
                    const form = new URLSearchParams(raw);
                    if (state.denyLogin || form.get('client_secret') !== CLIENT_SECRET || form.get('client_id') !== CLIENT || form.get('grant_type') !== 'client_credentials') return send(res, 401, { error: 'invalid_client', error_description: `AADSTS7000215: Invalid client secret provided ${form.get('client_secret')}.\r\nTrace ID: x` });
                    state.logins++;
                    const token = `eyJ.token-${state.logins}.signature-part`;
                    tokens.set(token, now.value + state.expiresIn * 1000);
                    return send(res, 200, { access_token: token, expires_in: state.expiresIn, token_type: 'Bearer' });
                }
                const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
                const expires = tokens.get(bearer);
                if (expires === undefined || expires <= now.value) return send(res, 401, { error: { code: 'Unauthorized', message: 'Bearer token invalid or expired' } });
                if (state.status) return send(res, state.status, state.leak ? { error: { code: 'InternalError', message: `boom ${bearer}` } } : {});
                if (url.searchParams.get('api-version') !== '7.4') return send(res, 400, { error: { code: 'BadParameter', message: 'api-version' } });
                const last = (i: Item) => i.versions[i.versions.length - 1];
                const bundle = (name: string, v: Item['versions'][number]) => ({ id: `${base}/secrets/${name}/${v.id}`, value: v.value, ...(v.contentType ? { contentType: v.contentType } : {}), attributes: { enabled: v.enabled !== false, created: v.created, updated: v.created, ...(v.exp ? { exp: v.exp } : {}) } });
                if (url.pathname === '/secrets' && req.method === 'GET') {
                    const names = [...items.entries()].filter(([, i]) => !i.deleted).map(([n]) => n).sort();
                    const from = Number(url.searchParams.get('$skiptoken') ?? 0);
                    const page = names.slice(from, from + state.pageSize);
                    return send(res, 200, { value: page.map((n) => ({ id: `${base}/secrets/${n}`, attributes: { enabled: last(items.get(n)!).enabled !== false } })), ...(from + state.pageSize < names.length ? { nextLink: `${base}/secrets?api-version=7.4&$skiptoken=${from + state.pageSize}` } : {}) });
                }
                const m = /^\/secrets\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
                if (m) {
                    const name = decodeURIComponent(m[1]);
                    const item = items.get(name);
                    const live = item && !item.deleted ? item : undefined;
                    if (m[2] === 'versions') {
                        if (!live) return send(res, 404, { error: { code: 'SecretNotFound', message: 'x' } });
                        return send(res, 200, { value: live.versions.map((v) => ({ id: `${base}/secrets/${name}/${v.id}`, attributes: { created: v.created } })) });
                    }
                    if (req.method === 'PUT') {
                        const body = JSON.parse(raw);
                        const entry = items.get(name) ?? { versions: [] };
                        entry.deleted = false;
                        entry.versions.push({ id: `ver${entry.versions.length + 1}`, value: body.value, contentType: body.contentType, created: 1_800_000_000 + entry.versions.length });
                        items.set(name, entry);
                        return send(res, 200, bundle(name, last(entry)));
                    }
                    if (req.method === 'DELETE') {
                        if (!live) return send(res, 404, { error: { code: 'SecretNotFound', message: 'x' } });
                        live.deleted = true;
                        return send(res, 200, {});
                    }
                    if (!live) return send(res, 404, { error: { code: 'SecretNotFound', message: 'A secret with (name/id) was not found in this key vault.' } });
                    const v = m[2] ? live.versions.find((x) => x.id === m[2]) : last(live);
                    return v ? send(res, 200, bundle(name, v)) : send(res, 404, { error: { code: 'SecretNotFound', message: 'version' } });
                }
                send(res, 404, { error: { code: 'NotFound', message: 'x' } });
            }, state.delayMs),
        );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const close = () => new Promise<void>((resolve) => (server.closeAllConnections?.(), server.close(() => resolve())));
    servers.push(close);
    return { url: base, items, state, tokens, now, close };
}

const context = (over: Partial<CliSecretBackendContext> = {}): CliSecretBackendContext => ({ mount: 'az', readOnly: false, timeoutMs: 2000, logger: { debug() {}, info() {}, warn() {} }, ...over });
const connect = (fake: Fake, settings: Record<string, unknown> = {}, ctx: Partial<CliSecretBackendContext> = {}): CliSecretBackendClient =>
    azureKeyVaultBackend({ now: () => fake.now.value }).connect({ vaultUrl: fake.url, authorityHost: fake.url, tenantId: TENANT, clientId: CLIENT, clientSecret: CLIENT_SECRET, ...settings } as never, context(ctx));
const add = (fake: Fake, name: string, value: string, extra: Partial<Item['versions'][number]> = {}, versions = 1) => {
    const list: Item['versions'] = [];
    for (let i = 1; i <= versions; i++) list.push({ id: `ver${i}`, value: i === versions ? value : `old-${i}`, created: 1_800_000_000 + i, ...(i === versions ? extra : {}) });
    fake.items.set(name, { versions: list });
};

describe('the azure-key-vault backend', () => {
    it('describes itself: an id, a form with hints, what it can do', () => {
        const backend = azureKeyVaultBackend();
        expect(backend.id).toBe(AZURE_BACKEND_ID);
        expect(AZURE_BACKEND_ID).toBe('azure-key-vault');
        expect(backend.capabilities).toEqual({ write: true, versions: true, list: true });
        const by = Object.fromEntries(backend.settings.map((s) => [s.key, s]));
        expect(Object.keys(by)).toEqual(['vaultUrl', 'tenantId', 'clientId', 'clientSecret', 'separator', 'authorityHost', 'scope']);
        expect(by.clientSecret.type).toBe('secret');
        expect(by.vaultUrl.validation?.required).toBe(true);
        expect(by.vaultUrl.placeholder).toContain('vault.azure.net');
        expect(by.authorityHost.advanced).toBe(true);
        expect(azureSettingDefinitions().map((s) => s.key)).toEqual(Object.keys(by));
    });

    it('refuses settings it cannot use, with no secret in the message', () => {
        const backend = azureKeyVaultBackend();
        const ok = { vaultUrl: 'https://v.vault.azure.net', tenantId: TENANT, clientId: CLIENT, clientSecret: CLIENT_SECRET };
        expect(() => backend.connect({ ...ok, vaultUrl: '' } as never, context())).toThrow(/vaultUrl/);
        expect(() => backend.connect({ ...ok, vaultUrl: 'not a url' } as never, context())).toThrow(/vaultUrl/);
        expect(() => backend.connect({ ...ok, vaultUrl: 'ftp://x' } as never, context())).toThrow(/https/);
        expect(() => backend.connect({ ...ok, tenantId: '' } as never, context())).toThrow(/tenantId/);
        expect(() => backend.connect({ ...ok, clientId: '' } as never, context())).toThrow(/clientId/);
        expect(() => backend.connect({ ...ok, clientSecret: '' } as never, context())).toThrow(/clientSecret/);
        expect(() => backend.connect({ ...ok, separator: '/' } as never, context())).toThrow(/separator/);
        for (const bad of [{ ...ok, vaultUrl: 'ftp://x' }, { ...ok, tenantId: 'bad tenant' }]) {
            try {
                backend.connect(bad as never, context());
            } catch (err) {
                expect((err as Error).message).not.toContain(CLIENT_SECRET);
            }
        }
    });

    it('health: signs in and lists one secret; a wrong client secret is told apart and never echoed', async () => {
        const fake = await fakeAzure();
        expect(await connect(fake).health()).toEqual({ ok: true });
        const wrong = await connect(fake, { clientSecret: 'wrong-client-secret-12345' }).health();
        expect(wrong.ok).toBe(false);
        expect(wrong.message).toMatch(/sign-in/);
        expect(wrong.message).toMatch(/AADSTS7000215/);
        expect(wrong.message).not.toContain('wrong-client-secret-12345');
        expect(wrong.message).not.toContain('Trace ID');
    });

    it('lists in pages; names with the separator become folders; disabled secrets are left out; JSON content becomes keyvalue; expiry comes along', async () => {
        const fake = await fakeAzure();
        fake.state.pageSize = 2;
        add(fake, 'prod--db', '{"user":"svc","password":"az-pass-1"}', { contentType: 'application/json' });
        add(fake, 'prod--token', 'plain-token-value', { exp: 1_900_000_000 });
        add(fake, 'prod--deep--key', 'deep-value-123');
        add(fake, 'top', 'top-value-1234');
        add(fake, 'off', 'disabled-value', { enabled: false });
        const items = await connect(fake).list('');
        expect(items.map((i) => i.name).sort()).toEqual(['prod/db', 'prod/deep/key', 'prod/token', 'top']);
        const by = Object.fromEntries(items.map((i) => [i.name, i]));
        expect(by['prod/db']).toMatchObject({ type: 'keyvalue', fields: { user: 'svc', password: 'az-pass-1' } });
        expect(by['prod/token']).toMatchObject({ type: 'text', value: 'plain-token-value', expiresAt: new Date(1_900_000_000 * 1000).toISOString() });
        expect((await connect(fake).list('prod')).map((i) => i.name).sort()).toEqual(['prod/db', 'prod/deep/key', 'prod/token']);
        expect((await connect(fake, { separator: '' }).list('')).map((i) => i.name).sort()).toEqual(['prod--db', 'prod--deep--key', 'prod--token', 'top']);
    });

    it('gets one secret, undefined for a missing one; versions are numbered by age and an old one can be read', async () => {
        const fake = await fakeAzure();
        add(fake, 'app--pass', 'newest-value-3', {}, 3);
        const client = connect(fake);
        expect(await client.get('app/pass')).toMatchObject({ type: 'text', value: 'newest-value-3' });
        expect(await client.get('app/none')).toBeUndefined();
        expect((await client.versions!('app/pass')).map((v) => [v.version, v.current ?? false])).toEqual([[1, false], [2, false], [3, true]]);
        expect(await client.getVersion!('app/pass', 1)).toMatchObject({ value: 'old-1' });
        expect(await client.getVersion!('app/pass', 9)).toBeUndefined();
        expect(await client.versions!('app/none')).toEqual([]);
    });

    it('writes and deletes when the mount can (a map as JSON with its content type); a name Key Vault cannot hold is refused; a read-only mount has no put or delete', async () => {
        const fake = await fakeAzure();
        const client = connect(fake);
        await client.put!('new/one', { type: 'text', value: 'created-value-1' });
        await client.put!('new/two', { type: 'keyvalue', fields: { user: 'u' } });
        expect(fake.items.get('new--one')!.versions[0].value).toBe('created-value-1');
        expect(fake.items.get('new--two')!.versions[0]).toMatchObject({ value: '{"user":"u"}', contentType: 'application/json' });
        await expect(client.put!('bad name_here', { type: 'text', value: 'x-value-1234' })).rejects.toThrow(/cannot be a Key Vault name/);
        expect(await client.delete!('new/one')).toBe(true);
        expect(await client.delete!('new/one')).toBe(false);
        const readOnly = connect(fake, {}, { readOnly: true });
        expect(readOnly.put).toBeUndefined();
        expect(readOnly.delete).toBeUndefined();
    });

    it('caches the token, renews it before it expires, and signs in again after a 401', async () => {
        const fake = await fakeAzure();
        add(fake, 'a', 'abcdef123456');
        fake.state.expiresIn = 100;
        const client = connect(fake);
        await client.list('');
        await client.list('');
        expect(fake.state.logins).toBe(1);
        fake.now.value += 90_000;
        await client.list('');
        expect(fake.state.logins).toBe(2);
        fake.tokens.clear();
        expect((await client.list('')).length).toBe(1);
        expect(fake.state.logins).toBe(3);
    });

    it('403, a busy vault, a 5xx with a token in its body, a response that is not JSON and a closed port are errors with no credential', async () => {
        const fake = await fakeAzure();
        add(fake, 'a', 'abcdef123456');
        fake.state.status = 403;
        expect(((await connect(fake).list('').catch((e: Error) => e)) as Error).message).toMatch(/refused/);
        fake.state.status = 429;
        expect(((await connect(fake).list('').catch((e: Error) => e)) as Error).message).toMatch(/busy/);
        fake.state.status = 500;
        fake.state.leak = true;
        const boom = (await connect(fake).list('').catch((e: Error) => e)) as Error;
        expect(boom.message).toMatch(/500/);
        expect(boom.message).not.toMatch(/eyJ/);
        fake.state.status = undefined;
        fake.state.nonJson = true;
        expect(((await connect(fake).list('').catch((e: Error) => e)) as Error).message).toMatch(/not JSON/);
        const url = fake.url;
        await fake.close();
        servers.pop();
        const gone = (await azureKeyVaultBackend().connect({ vaultUrl: url, authorityHost: url, tenantId: TENANT, clientId: CLIENT, clientSecret: CLIENT_SECRET } as never, context()).list('').catch((e: Error) => e)) as Error;
        expect(gone.message).toMatch(/cannot be reached/);
        expect(gone.message).not.toContain(CLIENT_SECRET);
    });

    it('a slow server hits the timeout', async () => {
        const fake = await fakeAzure();
        fake.state.delayMs = 400;
        const started = Date.now();
        const err = (await connect(fake, {}, { timeoutMs: 100 }).list('').catch((e: Error) => e)) as Error;
        expect(err.message).toMatch(/timed out/);
        expect(Date.now() - started).toBeLessThan(380);
    });
});

describe('the plugin entry', () => {
    it('registers the backend azure-key-vault on the server', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-azure-plugin-'));
        const cli = createCliServer({ dataDir });
        try {
            cli.builder.addPlugin(azureSecretsPluginEntry);
            await cli.serverPlugins.ready();
            expect(cli.builder.secretBackends.get('azure-key-vault')?.title).toBeTruthy();
        } finally {
            cli.builder.secrets?.stop();
            cli.builder.secretMounts?.stop();
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
});
