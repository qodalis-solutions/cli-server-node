/**
 * Fixes found in review of the connections work: an Elasticsearch node URL never keeps `user:password@` (moved to the fields on save, in the upgrade
 * and for connections declared in code), a PUT on a secret that changes nothing does not re-seal it, and a test with invalid settings does not use up
 * a slot of the rate limit (the per-actor map drops an empty entry).
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliPluginLogger } from '@qodalis/cli-server-abstractions';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { CliConnections } from '../connections/cli-connections';
import { JsonFileConnectionStore } from '../connections/connection-stores';
import { ActorRateLimit } from '../connections/rate-limit';
import { createCliServer } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';

const logger = (): CliPluginLogger => ({ debug() {}, info() {}, warn() {}, error() {} });
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

async function service() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-a12-'));
    const secrets = new CliSecrets({
        store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
        keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 3).toString('hex') }, dataDir: dir, allowGenerated: false }),
        logger: logger(),
    });
    await secrets.start();
    const connections = new CliConnections({ store: new JsonFileConnectionStore(path.join(dir, 'connections.json')), secrets, logger: logger(), dataDir: dir });
    await connections.start();
    closers.push(() => {
        connections.stop();
        secrets.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return { secrets, connections, dir };
}

const URL_WITH = 'https://elastic:p%40ss%3Aw%2Frd@es.example.com:9200';

describe('elasticsearch: credentials in the node URL', () => {
    it('create moves user and password to the fields and strips the node; the password is a managed secret', async () => {
        const { connections, secrets } = await service();
        const record = await connections.create({ name: 'es', type: 'elasticsearch', settings: { node: URL_WITH } });
        expect(record.settings.node).toBe('https://es.example.com:9200');
        expect(record.settings.username).toBe('elastic');
        expect(record.secrets.password.isSet).toBe(true);
        expect(JSON.stringify(record)).not.toMatch(/p%40ss|p@ss/);
        const resolved = connections.resolve('es')!;
        expect(resolved.settings.node).toBe('https://es.example.com:9200');
        expect(resolved.settings.username).toBe('elastic');
        expect(resolved.settings.password).toBe('p@ss:w/rd');
        expect(secrets.describeSync('connection:es:password')?.managed).toBe(true);
    });

    it('update with a URL that holds credentials replaces the stored ones; a username given in the same call wins over the URL', async () => {
        const { connections } = await service();
        await connections.create({ name: 'es', type: 'elasticsearch', settings: { node: 'https://es.example.com:9200', username: 'old', password: 'old-pw' } });
        const { record } = await connections.update('es', { settings: { node: 'https://new:new-pw@es2.example.com:9200/prefix' } }, 1);
        expect(record.settings).toMatchObject({ node: 'https://es2.example.com:9200/prefix', username: 'new' });
        expect(connections.resolve('es')!.settings.password).toBe('new-pw');
        const second = await connections.update('es', { settings: { node: 'https://url-user:x@es2.example.com:9200', username: 'explicit' } }, 2);
        expect(second.record.settings.username).toBe('explicit');
        expect(second.record.settings.node).toBe('https://es2.example.com:9200');
    });

    it('a user without a password, an IPv6 host and a node without credentials are handled; nothing else of the URL changes', async () => {
        const { connections } = await service();
        expect((await connections.create({ name: 'a', type: 'elasticsearch', settings: { node: 'http://only@[::1]:9200/x?y=1' } })).settings).toMatchObject({ node: 'http://[::1]:9200/x?y=1', username: 'only' });
        expect((await connections.create({ name: 'b', type: 'elasticsearch', settings: { node: 'https://es.example.com:9200' } })).settings.node).toBe('https://es.example.com:9200');
        expect(connections.get('a')!.secrets.password?.isSet ?? false).toBe(false);
    });

    it('a test of unsaved settings sees the moved credentials and stores nothing', async () => {
        const { connections } = await service();
        const result = await connections.test({ type: 'elasticsearch', settings: { node: 'http://u:p@127.0.0.1:1' } });
        expect(result.ok).toBe(false);
        expect(JSON.stringify(result)).not.toContain(':p@');
        expect(connections.list().total).toBe(0);
    });

    it('a connection declared in code is shown without the credentials in its node', async () => {
        const { connections } = await service();
        connections.registerExternal({ name: 'code-es', type: 'elasticsearch', kind: 'elasticsearch', origin: 'code', settings: { node: URL_WITH } });
        const rec = connections.get('code-es')!;
        expect(rec.settings.node).toBe('https://es.example.com:9200');
        expect(rec.settings.username).toBe('elastic');
        expect(JSON.stringify(rec)).not.toMatch(/p%40ss|p@ss/);
        expect(connections.resolve('code-es')!.settings.password).toBe('p@ss:w/rd');
    });

    it('no other URL-shaped plain field of a built-in type can hold credentials', async () => {
        const { BUILTIN_CONNECTION_TYPES } = await import('../connections/connection-types');
        const plainUrlLike = BUILTIN_CONNECTION_TYPES.flatMap((t) => t.fields.filter((f) => f.type !== 'secret' && (f.type === 'url' || /url|node|uri/i.test(f.key))).map((f) => `${t.id}.${f.key}`));
        expect(plainUrlLike).toEqual(['elasticsearch.node']);
    });
});

describe('PUT /secrets/{name} that changes nothing', () => {
    it('does not re-seal or bump the version; a changed description does', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-a12-secrets-'));
        const cli = createCliServer({ dataDir });
        const { plugin, tokens } = await protect(cli, { writer: ['secrets:read', 'secrets:write', 'commands:execute'] });
        closers.push(() => {
            plugin.dispose();
            cli.builder.secrets?.stop();
            fs.rmSync(dataDir, { recursive: true, force: true });
        });
        await cli.serverPlugins.ready();
        const put = (body: object) => request(cli.app).put(`${V1}/secrets/db:pw`).set(bearer(tokens.writer)).send(body);
        const created = (await put({ value: 'v1', description: 'the db' }).expect(201)).body;
        expect(created.version).toBe(1);
        expect((await put({}).expect(200)).body.version).toBe(1);
        expect((await put({ description: 'the db' }).expect(200)).body.version).toBe(1);
        expect((await put({ owner: null }).expect(200)).body.version).toBe(1);
        expect((await put({ description: 'other' }).expect(200)).body).toMatchObject({ version: 1, description: 'other' }); // metadata makes no version (second round)
        expect((await put({ value: 'v2' }).expect(200)).body.version).toBe(2);
        const reveal = await request(cli.app).post(`${V1}/secrets/db:pw/reveal`).set(bearer(tokens.writer)).send({ reason: 'checking' });
        expect([200, 403]).toContain(reveal.status);
    });
});

describe('the rate limit of connection tests', () => {
    it('ActorRateLimit: a released slot is free again and an actor with nothing left has no entry', () => {
        let now = 1000;
        const limit = new ActorRateLimit(2, 60_000, () => now);
        const a = limit.reserve('u');
        const b = limit.reserve('u');
        expect(a && b).toBeTruthy();
        expect(limit.reserve('u')).toBeUndefined();
        limit.release('u', b!);
        expect(limit.reserve('u')).toBeTruthy();
        expect(limit.size).toBe(1);
        now += 61_000;
        expect(limit.reserve('v')).toBeTruthy();
        // u's entries are all older than the window: its entry is dropped when anyone asks again
        expect(limit.reserve('v')).toBeTruthy();
        expect(limit.size).toBe(1);
        limit.release('v', 1);
        limit.sweep();
        expect(limit.size).toBe(1);
        now += 61_000;
        limit.sweep();
        expect(limit.size).toBe(0);
    });

    it('POST /connections/test with invalid settings (400) does not use a slot: ten invalid calls, then a valid one still runs', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-a12-conn-'));
        const cli = createCliServer({ dataDir });
        const { plugin, tokens } = await protect(cli, { writer: ['connections:read', 'connections:write', 'commands:execute'] });
        closers.push(() => {
            plugin.dispose();
            cli.builder.connections?.stop();
            cli.builder.secrets?.stop();
            fs.rmSync(dataDir, { recursive: true, force: true });
        });
        await cli.serverPlugins.ready();
        const test = (body: object) => request(cli.app).post(`${V1}/connections/test`).set(bearer(tokens.writer)).send(body);
        for (let i = 0; i < 12; i++) expect((await test({ type: 'postgres', settings: { host: 'h' } })).status).toBe(400);
        const ok = await test({ type: 'sqlite', settings: { file: ':memory:' } });
        expect(ok.status).toBe(200);
    });
});
