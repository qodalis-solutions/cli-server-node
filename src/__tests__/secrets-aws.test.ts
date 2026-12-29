/** The AWS Secrets Manager backend (spec 1b.8) against a fake service that checks the SigV4 signature of every request: listing in pages, typed content, versions, writes, throttling and every way the service fails. */
import { afterEach, describe, expect, it } from 'vitest';
import * as os from 'node:os';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { CliSecretBackendClient, CliSecretBackendContext } from '@qodalis/cli-server-abstractions';
import { awsSecretsPluginEntry, awsSecretsBackend, awsSettingDefinitions, signV4, AWS_BACKEND_ID } from '@qodalis/cli-server-plugin-secrets-aws';
import { createCliServer } from '../create-cli-server';

const ACCESS = 'AKIAQODALISEXAMPLE';
const SECRET = 'qodalis/Example+SecretAccessKey0123456789';
const SESSION = 'FwoGZXIvYXdzEXAMPLE//////////token==';
const NOW = Date.parse('2026-12-28T10:15:00Z');

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));

interface Stored {
    versions: Array<{ id: string; string?: string; binary?: string; created: number }>;
    deleted?: boolean;
}
interface Fake {
    url: string;
    secrets: Map<string, Stored>;
    state: { pageSize: number; throttle: number; delayMs: number; nonJson: boolean; status?: number; leak: boolean; calls: string[]; sessionSeen?: string };
    close(): Promise<void>;
}

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of servers.splice(0)) await close();
});

async function fakeAws(): Promise<Fake> {
    const secrets = new Map<string, Stored>();
    const state: Fake['state'] = { pageSize: 100, throttle: 0, delayMs: 0, nonJson: false, leak: false, calls: [] };
    const send = (res: http.ServerResponse, status: number, body: unknown) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/x-amz-json-1.1');
        res.end(JSON.stringify(body));
    };
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () =>
            setTimeout(() => {
                const raw = Buffer.concat(chunks).toString('utf8');
                if (state.nonJson) return void res.end('<html>gateway</html>');
                const target = String(req.headers['x-amz-target'] ?? '').replace('secretsmanager.', '');
                state.calls.push(target);
                state.sessionSeen = req.headers['x-amz-security-token'] as string | undefined;
                const date = String(req.headers['x-amz-date'] ?? '');
                const headers: Record<string, string> = { 'content-type': String(req.headers['content-type']), 'x-amz-target': String(req.headers['x-amz-target']) };
                const expected = signV4({ method: 'POST', url: new URL(`http://${req.headers.host}${req.url}`), headers, body: raw, region: 'eu-north-1', service: 'secretsmanager', accessKey: ACCESS, secretKey: SECRET, ...(state.sessionSeen ? { sessionToken: SESSION } : {}), amzDate: date });
                if (req.headers.authorization !== expected.authorization) return send(res, 400, { __type: 'InvalidSignatureException', message: `The request signature does not match for ${ACCESS} ${SECRET}` });
                if (state.status) return send(res, state.status, state.leak ? { __type: 'InternalFailure', message: `boom ${SECRET}` } : {});
                if (state.throttle > 0) {
                    state.throttle--;
                    return send(res, 400, { __type: 'ThrottlingException', message: 'Rate exceeded' });
                }
                const body = raw ? JSON.parse(raw) : {};
                const need = (id: string): Stored | undefined => (secrets.get(id) && !secrets.get(id)!.deleted ? secrets.get(id) : undefined);
                const current = (s: Stored) => s.versions[s.versions.length - 1];
                if (target === 'ListSecrets') {
                    const prefix: string = body.Filters?.[0]?.Values?.[0] ?? '';
                    const all = [...secrets.entries()].filter(([n, s]) => n.startsWith(prefix) && !s.deleted).map(([Name]) => ({ Name })).sort((a, b) => (a.Name < b.Name ? -1 : 1));
                    const from = body.NextToken ? Number(body.NextToken) : 0;
                    const size = Math.min(state.pageSize, body.MaxResults ?? 100);
                    const page = all.slice(from, from + size);
                    return send(res, 200, { SecretList: page, ...(from + size < all.length ? { NextToken: String(from + size) } : {}) });
                }
                if (target === 'GetSecretValue') {
                    const s = need(body.SecretId);
                    if (!s) return send(res, 400, { __type: 'ResourceNotFoundException', message: "Secrets Manager can't find the specified secret." });
                    const v = body.VersionId ? s.versions.find((x) => x.id === body.VersionId) : current(s);
                    if (!v) return send(res, 400, { __type: 'ResourceNotFoundException', message: 'version' });
                    return send(res, 200, { Name: body.SecretId, VersionId: v.id, CreatedDate: v.created, ...(v.binary ? { SecretBinary: v.binary } : { SecretString: v.string }) });
                }
                if (target === 'ListSecretVersionIds') {
                    const s = need(body.SecretId);
                    if (!s) return send(res, 400, { __type: 'ResourceNotFoundException', message: 'x' });
                    return send(res, 200, { Versions: s.versions.map((v, i) => ({ VersionId: v.id, CreatedDate: v.created, VersionStages: i === s.versions.length - 1 ? ['AWSCURRENT'] : ['AWSPREVIOUS'] })) });
                }
                if (target === 'PutSecretValue') {
                    const s = need(body.SecretId);
                    if (!s) return send(res, 400, { __type: 'ResourceNotFoundException', message: 'x' });
                    s.versions.push({ id: `v${s.versions.length + 1}`, string: body.SecretString, binary: body.SecretBinary, created: 1_800_000_000 + s.versions.length });
                    return send(res, 200, {});
                }
                if (target === 'CreateSecret') {
                    secrets.set(body.Name, { versions: [{ id: 'v1', string: body.SecretString, binary: body.SecretBinary, created: 1_800_000_000 }] });
                    return send(res, 200, { Name: body.Name });
                }
                if (target === 'DeleteSecret') {
                    const s = need(body.SecretId);
                    if (!s) return send(res, 400, { __type: 'ResourceNotFoundException', message: 'x' });
                    s.deleted = true;
                    return send(res, 200, { Name: body.SecretId });
                }
                send(res, 400, { __type: 'UnknownOperationException' });
            }, state.delayMs),
        );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const close = () => new Promise<void>((resolve) => (server.closeAllConnections?.(), server.close(() => resolve())));
    servers.push(close);
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, secrets, state, close };
}

const context = (over: Partial<CliSecretBackendContext> = {}): CliSecretBackendContext => ({ mount: 'aws', readOnly: false, timeoutMs: 2000, logger: { debug() {}, info() {}, warn() {} }, ...over });
const sleeps: number[] = [];
const connect = (fake: Fake, settings: Record<string, unknown> = {}, ctx: Partial<CliSecretBackendContext> = {}, env: Record<string, string> = {}): CliSecretBackendClient =>
    awsSecretsBackend({ now: () => NOW, sleep: async (ms) => void sleeps.push(ms), env }).connect({ region: 'eu-north-1', endpoint: fake.url, accessKeyId: ACCESS, secretAccessKey: SECRET, ...settings } as never, context(ctx));
const add = (fake: Fake, name: string, body: { string?: string; binary?: string }, versions = 1) => {
    const list: Stored['versions'] = [];
    for (let i = 1; i <= versions; i++) list.push({ id: `v${i}`, created: 1_800_000_000 + i, ...(i === versions ? body : { string: `old-${i}` }) });
    fake.secrets.set(name, { versions: list });
};

describe('SigV4', () => {
    for (const c of fixture.sigv4.cases as Array<any>) {
        it(`signs like the fixture: ${c.name}`, () => {
            const url = new URL(`https://${c.host}${c.path}`);
            for (const [k, v] of Object.entries(c.query)) url.searchParams.set(k, v as string);
            const out = signV4({ method: c.method, url, headers: c.headers, body: c.body, region: c.region, service: c.service, accessKey: c.accessKey, secretKey: c.secretKey, ...(c.sessionToken ? { sessionToken: c.sessionToken } : {}), amzDate: c.amzDate });
            expect(out).toEqual(c.expected);
        });
    }
});

describe('the aws-secrets-manager backend', () => {
    it('describes itself: an id, a form with hints, what it can do', () => {
        const backend = awsSecretsBackend();
        expect(backend.id).toBe(AWS_BACKEND_ID);
        expect(AWS_BACKEND_ID).toBe('aws-secrets-manager');
        expect(backend.capabilities).toEqual({ write: true, versions: true, list: true });
        const by = Object.fromEntries(backend.settings.map((s) => [s.key, s]));
        expect(Object.keys(by)).toEqual(['region', 'accessKeyId', 'useServerCredentials', 'secretAccessKey', 'sessionToken', 'namePrefix', 'endpoint']);
        expect(by.secretAccessKey.type).toBe('secret');
        expect(by.sessionToken.type).toBe('secret');
        expect(by.region.validation?.required).toBe(true);
        expect(by.region.placeholder).toBe('eu-north-1');
        expect(by.endpoint.advanced).toBe(true);
        expect(awsSettingDefinitions().map((s) => s.key)).toEqual(Object.keys(by));
    });

    it('refuses settings it cannot use, with no credential in the message; the environment variables stand in for missing keys', async () => {
        const backend = awsSecretsBackend({ env: {} });
        expect(() => backend.connect({ accessKeyId: ACCESS, secretAccessKey: SECRET } as never, context())).toThrow(/region/);
        expect(() => backend.connect({ region: 'mars', accessKeyId: ACCESS, secretAccessKey: SECRET } as never, context())).toThrow(/region/);
        expect(() => backend.connect({ region: 'eu-north-1' } as never, context())).toThrow(/no credentials: enter keys or turn on/);
        expect(() => backend.connect({ region: 'eu-north-1', accessKeyId: ACCESS } as never, context())).toThrow(/secretAccessKey/);
        try {
            backend.connect({ region: 'eu-north-1', accessKeyId: ACCESS, endpoint: 'ftp://x' } as never, context());
        } catch (err) {
            expect((err as Error).message).not.toContain(ACCESS);
        }
        const fake = await fakeAws();
        add(fake, 'one', { string: 'plain-text-value' });
        const viaEnv = connect(fake, { accessKeyId: undefined, secretAccessKey: undefined, useServerCredentials: true }, {}, { AWS_ACCESS_KEY_ID: ACCESS, AWS_SECRET_ACCESS_KEY: SECRET, AWS_SESSION_TOKEN: SESSION });
        expect((await viaEnv.list('')).map((i) => i.name)).toEqual(['one']);
        expect(fake.state.sessionSeen).toBe(SESSION);
    });

    it('health: a good signature is ok; a wrong key is told apart without echoing the key', async () => {
        const fake = await fakeAws();
        expect(await connect(fake).health()).toEqual({ ok: true });
        const wrong = await connect(fake, { secretAccessKey: 'a-wrong-secret-key-1234567' }).health();
        expect(wrong.ok).toBe(false);
        expect(wrong.message).toMatch(/InvalidSignature/);
        expect(wrong.message).not.toContain('a-wrong-secret-key-1234567');
        expect(wrong.message).not.toContain(ACCESS);
    });

    it('lists in pages, maps the content to types (JSON object → keyvalue, text, binary → file), and applies the name prefix', async () => {
        const fake = await fakeAws();
        fake.state.pageSize = 2;
        add(fake, 'prod/db', { string: '{"user":"svc","password":"aws-pass-1","port":5432}' });
        add(fake, 'prod/token', { string: 'plain-token-value' });
        add(fake, 'prod/nested/cert', { binary: 'AQIDBA==' });
        add(fake, 'prod/list', { string: '[1,2,3]' });
        add(fake, 'other/x', { string: 'not-under-the-prefix' });
        const items = await connect(fake, { namePrefix: 'prod/' }).list('');
        expect(items.map((i) => i.name).sort()).toEqual(['db', 'list', 'nested/cert', 'token']);
        const by = Object.fromEntries(items.map((i) => [i.name, i]));
        expect(by.db).toMatchObject({ type: 'keyvalue', fields: { user: 'svc', password: 'aws-pass-1', port: '5432' } });
        expect(by.token).toMatchObject({ type: 'text', value: 'plain-token-value' });
        expect(by.list).toMatchObject({ type: 'text', value: '[1,2,3]' });
        expect(by['nested/cert']).toMatchObject({ type: 'file', fields: { content: 'AQIDBA==', fileName: 'cert' } });
        expect(fake.state.calls.filter((c) => c === 'ListSecrets').length).toBeGreaterThan(1);
        expect((await connect(fake, { namePrefix: 'prod/' }).list('nested')).map((i) => i.name)).toEqual(['nested/cert']);
    });

    it('gets one secret, undefined for a missing or deleted one; versions are numbered by age and an old one can be read', async () => {
        const fake = await fakeAws();
        add(fake, 'app/pass', { string: 'newest-value-3' }, 3);
        const client = connect(fake);
        expect(await client.get('app/pass')).toMatchObject({ type: 'text', value: 'newest-value-3', createdAt: new Date(1_800_000_003 * 1000).toISOString() });
        expect(await client.get('app/none')).toBeUndefined();
        expect((await client.versions!('app/pass')).map((v) => [v.version, v.current ?? false])).toEqual([[1, false], [2, false], [3, true]]);
        expect(await client.getVersion!('app/pass', 1)).toMatchObject({ value: 'old-1' });
        expect(await client.getVersion!('app/pass', 9)).toBeUndefined();
        expect(await client.versions!('app/none')).toEqual([]);
    });

    it('writes (a new version, or a new secret) and deletes when the mount can; a read-only mount has no put or delete', async () => {
        const fake = await fakeAws();
        const client = connect(fake, { namePrefix: 'prod/' });
        await client.put!('new', { type: 'text', value: 'created-value-1' });
        expect(fake.secrets.get('prod/new')!.versions[0].string).toBe('created-value-1');
        await client.put!('new', { type: 'keyvalue', fields: { user: 'u', pass: 'p-1' } });
        expect(fake.secrets.get('prod/new')!.versions.map((v) => v.string)).toEqual(['created-value-1', '{"user":"u","pass":"p-1"}']);
        expect(await client.delete!('new')).toBe(true);
        expect(await client.delete!('new')).toBe(false);
        const readOnly = connect(fake, {}, { readOnly: true });
        expect(readOnly.put).toBeUndefined();
        expect(readOnly.delete).toBeUndefined();
    });

    it('retries throttling with a growing wait, and gives up with a clear message after a few tries', async () => {
        const fake = await fakeAws();
        add(fake, 'a', { string: 'abcdef123456' });
        sleeps.length = 0;
        fake.state.throttle = 2;
        expect((await connect(fake).list('')).length).toBe(1);
        expect(sleeps.length).toBe(2);
        expect(sleeps[1]).toBeGreaterThan(sleeps[0]);
        fake.state.throttle = 10;
        const err = await connect(fake).list('').catch((e: Error) => e);
        expect((err as Error).message).toMatch(/ThrottlingException/);
    });

    it('a 5xx answer, a response that is not JSON and a closed port are errors; the message holds no key', async () => {
        const fake = await fakeAws();
        fake.state.status = 500;
        fake.state.leak = true;
        const boom = await connect(fake).list('').catch((e: Error) => e);
        expect((boom as Error).message).toMatch(/InternalFailure/);
        expect((boom as Error).message).not.toContain(SECRET);
        fake.state.status = undefined;
        fake.state.nonJson = true;
        expect(((await connect(fake).list('').catch((e: Error) => e)) as Error).message).toMatch(/not JSON/);
        const url = fake.url;
        await fake.close();
        servers.pop();
        const gone = await awsSecretsBackend({ now: () => NOW }).connect({ region: 'eu-north-1', endpoint: url, accessKeyId: ACCESS, secretAccessKey: SECRET } as never, context()).list('').catch((e: Error) => e);
        expect((gone as Error).message).toMatch(/cannot be reached/);
        expect((gone as Error).message).not.toContain(SECRET);
    });

    it('a slow service hits the timeout', async () => {
        const fake = await fakeAws();
        fake.state.delayMs = 400;
        const started = Date.now();
        const err = await connect(fake, {}, { timeoutMs: 100 }).list('').catch((e: Error) => e);
        expect((err as Error).message).toMatch(/timed out/);
        expect(Date.now() - started).toBeLessThan(380);
    });
});

describe('the plugin entry', () => {
    it('registers the backend aws-secrets-manager on the server', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-aws-plugin-'));
        const cli = createCliServer({ dataDir });
        try {
            cli.builder.addPlugin(awsSecretsPluginEntry);
            await cli.serverPlugins.ready();
            expect(cli.builder.secretBackends.get('aws-secrets-manager')?.title).toBeTruthy();
        } finally {
            cli.builder.secrets?.stop();
            cli.builder.secretMounts?.stop();
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
});
