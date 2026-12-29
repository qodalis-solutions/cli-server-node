/**
 * Review findings 1, 2 and 9 of the connections and secrets feature: a reference in a connection, a setting, a mount or a flow is resolved only for someone
 * who may use the secret (their own view, people's rules included); a changed address asks for the credentials again; the field definitions the mount
 * form reads carry their `visibleWhen` and `group`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliConfigError, CliStoredConfigProvider, InMemoryConfigStore, cliConfigContext, type CliPluginLogger, type ICliSecretBackend } from '@qodalis/cli-server-abstractions';
import { CliConfigRegistry } from '../config/cli-config-registry';
import { CliConfigService } from '../config/cli-config-service';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { createConfigSecretResolver } from '../secrets/secret-settings';
import { createCliServer } from '../create-cli-server';
import { CliFlowsBuilder } from '../../plugins/flows/index';
import { startJobs } from './jobs-test-helpers';
import { V1, protect } from './command-test-helpers';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => unknown> = [];
afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
});
const HIDDEN = 'hidden-prod-db-password-1';
const OPEN = 'open-shared-password-22';
const TOKEN = 'stored-vault-token-0001';

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-review-refs-'));
    const cli = createCliServer({ dataDir } as never);
    const connects: Array<Record<string, unknown>> = [];
    const backend: ICliSecretBackend = {
        id: 'fake',
        title: 'Fake vault',
        settings: [
            { key: 'address', label: 'Address', type: 'string', default: '', endpoint: true, validation: { required: true } },
            { key: 'auth', label: 'Authentication', type: 'enum', default: 'token', validation: { options: ['token', 'approle'] } },
            { key: 'token', label: 'Token', type: 'secret', default: null, visibleWhen: { key: 'auth', equals: 'token' }, group: 'Sign-in' },
        ],
        capabilities: { write: false, versions: false, list: true },
        connect: (settings) => {
            connects.push({ ...settings });
            return { async health() { return { ok: true }; }, async list() { return []; }, async get() { return undefined; } } as never;
        },
    };
    cli.builder.addSecretBackend(backend);
    const seen: Array<Record<string, unknown>> = [];
    cli.builder.addConnectionTester('postgres', async (resolved) => {
        seen.push({ ...resolved.settings });
        return { ok: true };
    });
    const { plugin, tokens } = await protect(cli, {
        cw: ['connections:read', 'connections:write', 'secrets:read', 'commands:execute'],
        adm: ['connections:read', 'connections:write', 'secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
    });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
        cli.builder.secretMounts?.stop();
    });
    const sec = (method: 'get' | 'put' | 'post', url: string, token: string, body?: unknown) => {
        const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(token));
        return body === undefined ? r : r.send(body as object);
    };
    const con = (method: 'get' | 'put' | 'post' | 'delete', url: string, token: string, body?: unknown) => {
        const r = request(cli.app)[method](`${V1}/connections${url}`).set(bearer(token));
        return body === undefined ? r : r.send(body as object);
    };
    await sec('put', '/prod/db', tokens.adm, { value: HIDDEN }).expect(201);
    await sec('put', '/open/shared', tokens.adm, { value: OPEN }).expect(201);
    await sec('put', '/ro/viewonly', tokens.adm, { value: 'view-only-password-3' }).expect(201);
    await sec('put', '/-/folders/prod', tokens.adm, { rules: [{ subject: { kind: 'group', id: 'readers' }, actions: ['read'] }] }).expect(200);
    await sec('put', '/-/folders/ro', tokens.adm, { rules: [{ subject: { kind: 'group', id: 'cws' }, actions: ['read'] }] }).expect(200);
    cli.builder.secrets!.set('plugin-owned', 'owned-by-weather-4', { owner: 'weather' } as never);
    return { cli, tokens, sec, con, seen, connects };
}
const pg = (extra: Record<string, unknown> = {}) => ({ host: 'db.example.com', database: 'app', username: 'app', ...extra });

describe('a reference is resolved only for someone who may use the secret (findings 1 and 9)', () => {
    it('an unsaved test never reads a secret the caller may not use, and every refusal says the same', async () => {
        const { tokens, con, seen } = await rig();
        const messages = new Set<string>();
        for (const name of ['prod/db', 'prod/nope', 'ro/viewonly', 'plugin-owned', 'connection:main:password', 'db@prod']) {
            const res = await con('post', '/test', tokens.cw, { type: 'postgres', settings: pg({ host: 'attacker.example', password: { secretRef: name } }) });
            expect(res.status, name).toBe(400);
            expect(res.body.fields?.password, name).toBeTruthy();
            messages.add(res.body.fields.password);
            expect(JSON.stringify(res.body)).not.toContain(HIDDEN);
        }
        expect(messages.size).toBe(1);
        expect([...messages][0]).toBe(fixture.secretReferences.refusal);
        expect(seen).toEqual([]);
    });

    it('a secret the caller may use is resolved through the connection, in a test, a create and an update', async () => {
        const { tokens, con, seen } = await rig();
        const ok = await con('post', '/test', tokens.cw, { type: 'postgres', settings: pg({ password: { secretRef: 'open/shared' } }) });
        expect(ok.status).toBe(200);
        expect(seen[0].password).toBe(OPEN);
        expect((await con('post', '', tokens.cw, { name: 'main', type: 'postgres', settings: pg({ password: { secretRef: 'open/shared' } }) })).status).toBe(201);
        expect((await con('post', '', tokens.cw, { name: 'bad', type: 'postgres', settings: pg({ password: { secretRef: 'prod/db' } }) })).status).toBe(400);
        const v = (await con('get', '/main', tokens.cw)).body.version;
        const upd = await con('put', '/main', tokens.cw, { settings: { password: { secretRef: 'prod/db' } }, expectedVersion: v });
        expect(upd.status).toBe(400);
        expect(upd.body.fields.password).toBe(fixture.secretReferences.refusal);
    });

    it('an administrator is told the precise reason', async () => {
        const { tokens, con } = await rig();
        const res = await con('post', '/test', tokens.adm, { type: 'postgres', settings: pg({ password: { secretRef: 'prod/nope' } }) });
        expect(res.status).toBe(400);
        expect(res.body.fields.password).toBe('there is no secret prod/nope');
    });
});

describe('a changed address asks for the credentials again (finding 2)', () => {
    it('a mount test with a saved id and a new address does not send the stored token', async () => {
        const { cli, tokens, sec, connects } = await rig();
        await request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.adm)).send({ id: 'v', path: 'vault/v', backend: 'fake', settings: { address: 'https://vault.example', token: TOKEN } }).expect(201);
        connects.length = 0;
        const res = await sec('post', '/-/mounts/test', tokens.adm, { id: 'v', backend: 'fake', settings: { address: 'https://attacker.example' } });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid');
        expect(res.body.fields.token).toBe(fixture.secretReferences.addressChanged);
        expect(JSON.stringify(connects)).not.toContain(TOKEN);
        // the same address keeps working with the stored token; the token sent again works with a new address
        const same = await sec('post', '/-/mounts/test', tokens.adm, { id: 'v', backend: 'fake', settings: { address: 'https://vault.example' } });
        expect(same.status).toBe(200);
        expect(connects[0].token).toBe(TOKEN);
        const again = await sec('post', '/-/mounts/test', tokens.adm, { id: 'v', backend: 'fake', settings: { address: 'https://other.example', token: 'new-token-123456' } });
        expect(again.status).toBe(200);
        // an update of the address without the token is refused too
        const upd = await request(cli.app).put(`${V1}/secrets/-/mounts/v`).set(bearer(tokens.adm)).send({ settings: { address: 'https://attacker.example' }, expectedVersion: 1 });
        expect(upd.status).toBe(400);
        expect(upd.body.fields.token).toBe(fixture.secretReferences.addressChanged);
    });

    it('a connection test or update with a saved name and a new host does not send the stored password', async () => {
        const { tokens, con, seen } = await rig();
        await con('post', '', tokens.cw, { name: 'main', type: 'postgres', settings: pg({ password: 'stored-db-password-9' }) }).expect(201);
        const res = await con('post', '/test', tokens.cw, { name: 'main', type: 'postgres', settings: { host: 'attacker.example' } });
        expect(res.status).toBe(400);
        expect(res.body.fields.password).toBe(fixture.secretReferences.addressChanged);
        expect(JSON.stringify(seen)).not.toContain('stored-db-password-9');
        const port = await con('post', '/test', tokens.cw, { name: 'main', type: 'postgres', settings: { port: 5999 } });
        expect(port.status).toBe(400);
        const v = (await con('get', '/main', tokens.cw)).body.version;
        const upd = await con('put', '/main', tokens.cw, { settings: { host: 'attacker.example' }, expectedVersion: v });
        expect(upd.status).toBe(400);
        expect(upd.body.fields.password).toBe(fixture.secretReferences.addressChanged);
        // the same host, or a new host with the password sent again, is fine
        expect((await con('post', '/test', tokens.cw, { name: 'main', type: 'postgres', settings: { host: 'db.example.com', database: 'other' } })).status).toBe(200);
        expect(seen[0].password).toBe('stored-db-password-9');
        expect((await con('put', '/main', tokens.cw, { settings: { host: 'new.example.com', password: 'typed-again-12345' }, expectedVersion: v })).status).toBe(200);
    });

    it('the mount form reads visibleWhen and group of the fields', async () => {
        const { cli, tokens } = await rig();
        const backends = (await request(cli.app).get(`${V1}/secrets/-/backends`).set(bearer(tokens.adm)).expect(200)).body;
        const token = backends[0].fields.find((f: { key: string }) => f.key === 'token');
        expect(token.visibleWhen).toEqual({ key: 'auth', equals: 'token' });
        expect(token.group).toBe('Sign-in');
    });
});

describe('the endpoint fields of the fixture', () => {
    it('are the ones the types and backends mark', async () => {
        const { BUILTIN_CONNECTION_TYPES } = await import('../connections/connection-types');
        const got: Record<string, string[]> = {};
        for (const t of BUILTIN_CONNECTION_TYPES) got[t.id] = t.fields.filter((f) => f.endpoint).map((f) => f.key);
        expect(got).toEqual(fixture.secretReferences.connectionEndpointFields);
    });

    it('are the ones the secret backends mark', async () => {
        const { hashicorpSettingDefinitions, HASHICORP_BACKEND_ID } = await import('../../plugins/secrets-hashicorp/hashicorp');
        const { awsSettingDefinitions, AWS_BACKEND_ID } = await import('../../plugins/secrets-aws/aws');
        const { azureSettingDefinitions, AZURE_BACKEND_ID } = await import('../../plugins/secrets-azure/azure');
        const keys = (defs: Array<{ key: string; endpoint?: boolean }>) => defs.filter((f) => f.endpoint).map((f) => f.key);
        expect({ [HASHICORP_BACKEND_ID]: keys(hashicorpSettingDefinitions()), [AWS_BACKEND_ID]: keys(awsSettingDefinitions()), [AZURE_BACKEND_ID]: keys(azureSettingDefinitions()) }).toEqual(fixture.secretReferences.backendEndpointFields);
    });
});

describe('a setting that saves a reference needs the right to use the secret (finding 9)', () => {
    it('refuses a hidden, a missing and an environment reference alike for a person, tells an administrator why, and lets a permitted one through', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-review-settings-'));
        closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        const logger: CliPluginLogger = { debug() {}, info() {}, warn() {}, error() {} };
        const registry = new CliConfigRegistry();
        registry.setStore(new InMemoryConfigStore());
        registry.add(new CliStoredConfigProvider({ id: 'billing', title: 'Billing', sections: [{ id: 'invoices', settings: [{ key: 'apiKey', type: 'secret' }] }] }));
        registry.start();
        await registry.ready();
        const secrets = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: dir, allowGenerated: false }), logger } as never);
        await secrets.start();
        closers.push(() => secrets.stop());
        registry.setSecretResolver(createConfigSecretResolver(secrets));
        await secrets.set('prod/db', HIDDEN);
        await secrets.set('prod/db@prod', 'env-record-value-1');
        await secrets.set('open/shared', OPEN);
        await secrets.putFolder('prod', { rules: [{ subject: { kind: 'group', id: 'readers' }, actions: ['read'] }] });
        const service = new CliConfigService(registry);
        const ann = cliConfigContext({ userName: 'ann', groups: ['cws'], permissions: ['config:write'] } as never, 'api');
        const root = cliConfigContext({ userName: 'root', permissions: ['config:write', 'secrets:admin'] } as never, 'api');
        const set = (name: string, context: typeof ann) => service.update('billing', 'invoices', { changes: { apiKey: { secretRef: name } } as never }, context).then(() => undefined, (e) => e as CliConfigError);
        const refusals = new Set<string>();
        for (const name of ['prod/db', 'prod/nope', 'prod/db@prod']) {
            const err = await set(name, ann);
            expect(err, name).toBeInstanceOf(CliConfigError);
            refusals.add(String(err?.errors?.apiKey));
        }
        expect([...refusals]).toEqual([fixture.secretReferences.refusal]);
        expect((await set('prod/nope', root))?.errors?.apiKey).toBe('there is no secret prod/nope');
        expect(await set('open/shared', ann)).toBeUndefined();
        expect(await set('prod/db', root)).toBeUndefined();
    });
});

describe('a flow that newly reads a secret needs the right to use it (finding 9)', () => {
    it('refuses a person a hidden secret, keeps existing references working and lets an administrator and a permitted secret through', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-review-flows-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir } as never);
        const flows = new CliFlowsBuilder()
            .useMemory()
            .setConsoleDir(false)
            .setSecretUse(() => cli.builder.pluginServices.get('flows.secretUse') as never)
            .build();
        cli.mountPlugin(flows);
        closers.push(() => void flows.dispose());
        const { plugin, tokens } = await protect(cli, { editor: ['flows:read', 'flows:edit', 'commands:execute'] });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        const put = (name: string, value: string) => request(cli.app).put(`${V1}/secrets/${name}`).set(bearer(tokens.root)).send({ value }).expect(201);
        await put('prod/db', HIDDEN);
        await put('open/shared', OPEN);
        await request(cli.app).put(`${V1}/secrets/-/folders/prod`).set(bearer(tokens.root)).send({ rules: [{ subject: { kind: 'group', id: 'readers' }, actions: ['read'] }] }).expect(200);
        const def = (secret: string) => ({ schema: 1, nodes: [{ id: 't', type: 'trigger.webhook', config: { secret: `{{ secrets["${secret}"] }}` } }, { id: 'e', type: 'end' }], edges: [{ from: 't', to: 'e' }] });
        const post = (token: string, body: object) => request(cli.app).post(`${V1}/flows`).set(bearer(token)).send(body);
        const refused = await post(tokens.editor, { name: 'sneaky', definition: def('prod/db') });
        expect(refused.status).toBe(400);
        expect(refused.body.message).toContain(fixture.secretReferences.refusal);
        expect((await post(tokens.editor, { name: 'fine', definition: def('open/shared') })).status).toBe(201);
        const mine = await post(tokens.root, { name: 'admins', definition: def('prod/db') });
        expect(mine.status).toBe(201);
        // an edit that leaves an existing reference alone is not refused for the person who may not use it
        const loaded = (await request(cli.app).get(`${V1}/flows/${mine.body.id}`).set(bearer(tokens.editor))).body;
        const keep = await request(cli.app).put(`${V1}/flows/${mine.body.id}`).set(bearer(tokens.editor)).send({ title: 'x', definition: def('prod/db'), expectedRevision: loaded.draftRevision });
        expect(keep.status).toBe(200);
        // a name that is not in the vault yet is judged by the folders above it, like the secret it may become (re-review finding 3)
        const planted = await request(cli.app).put(`${V1}/flows/${mine.body.id}`).set(bearer(tokens.editor)).send({ definition: def('prod/other-hidden-1'), expectedRevision: keep.body.draftRevision });
        expect(planted.status).toBe(400);
        await put('prod/other-hidden-2', 'x-value-12345');
        const bad = await request(cli.app).put(`${V1}/flows/${mine.body.id}`).set(bearer(tokens.editor)).send({ definition: def('prod/other-hidden-2'), expectedRevision: keep.body.draftRevision });
        expect(bad.status).toBe(400);
    });
});

describe('a job that newly reads a secret needs the right to use it (finding 9)', () => {
    it('refuses a person a hidden secret in the templates of the run, and lets a permitted one and an unchanged reference through', async () => {
        const h = await startJobs({ flows: true });
        closers.push(() => void h.dispose());
        await h.cli.serverPlugins.ready();
        const vault = h.cli.builder.secrets!;
        // startJobs uses the default data folder: leave nothing in it
        closers.push(async () => {
            for (const name of ['prod/db', 'open/shared']) await vault.delete(name).catch(() => undefined);
            await vault.deleteFolder('prod').catch(() => undefined);
            vault.stop();
        });
        await vault.set('prod/db', HIDDEN);
        await vault.set('open/shared', OPEN);
        await vault.putFolder('prod', { rules: [{ subject: { kind: 'group', id: 'readers' }, actions: ['read'] }] });
        const ann = { userName: 'ann', groups: ['cws'], can: (p: string) => p !== 'secrets:admin' } as never;
        const job = (name: string, secret: string) => ({ name, interval: '1m', permissions: ['commands:execute'], run: { type: 'command', commands: [`echo {{ secrets["${secret}"] }}`] } });
        const refused = await h.jobs.definitions.create(ann, { definition: job('sneaky', 'prod/db') }).then(() => undefined, (e) => e as Error);
        expect(refused?.message).toContain(fixture.secretReferences.refusal);
        await h.jobs.definitions.create(ann, { definition: job('fine', 'open/shared') });
        const admin = { userName: 'root', can: () => true, groups: [] } as never;
        const mine = await h.jobs.definitions.create(admin, { definition: job('admins', 'prod/db') });
        const same = await h.jobs.definitions.update(ann, 'admins', { definition: job('admins', 'prod/db'), expectedRevision: (mine as { revision: number }).revision }).then(() => 'ok', (e) => (e as Error).message);
        expect(same).toBe('ok');
    });
});

describe('a plugin creates its own secrets only where the rules let it (finding 9)', () => {
    it('cannot create a new name inside a folder that cuts it off or inside a mount', async () => {
        const { cli, tokens } = await rig();
        const vault = cli.builder.secrets!;
        await vault.putFolder('locked', { rules: [{ subject: { kind: 'plugin', id: 'mailer' }, actions: ['write'] }], inherit: false });
        const err = async (p: Promise<unknown>) => (await p.then(() => undefined, (e) => e as { code?: string }))?.code;
        expect(await err(vault.scoped('weather').set('locked/x', 'weather-value-12'))).toBe('scope');
        expect(await err(vault.scoped('mailer').set('locked/x', 'mailer-value-123'))).toBeUndefined();
        expect(await err(vault.scoped('weather').set('free/x', 'weather-value-12'))).toBeUndefined();
        await request(cli.app).post(`${V1}/secrets/-/mounts`).set(bearer(tokens.adm)).send({ id: 'v', path: 'vault/v', backend: 'fake', settings: { address: 'https://vault.example', token: TOKEN } }).expect(201);
        expect(await err(vault.scoped('weather').set('vault/v/new', 'weather-value-12'))).toBe('scope');
    });
});
