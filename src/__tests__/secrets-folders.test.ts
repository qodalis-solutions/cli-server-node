/** Folders of the vault (spec 1b.4): records with a description and rules, kept by the store, listed with counts, deleted when empty, renamed with their secrets and the references to them. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliStoredConfigProvider, InMemoryConfigStore, type CliSecretRecord, type ICliSecretStore } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { ConfigStoreSecretStore, JsonFileSecretStore } from '../secrets/secret-stores';
import { SecretUsageStore } from '../secrets/secret-usage';
import { V1, protect } from './command-test-helpers';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const KEY = Buffer.alloc(32, 1).toString('hex');
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

describe('the folders of the service', () => {
    let dir: string;
    beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-folders-'))));
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    const make = (store: ICliSecretStore = new JsonFileSecretStore(path.join(dir, 'secrets.json')), usage?: SecretUsageStore) =>
        new CliSecrets({ store, keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: KEY }, dataDir: dir, allowGenerated: false }), logger, ...(usage ? { usage } : {}) } as never);

    it('an explicit folder is kept (a file store, a settings store), listed beside the implied ones with its count, and survives a restart', async () => {
        for (const store of [() => new JsonFileSecretStore(path.join(dir, 'secrets.json')), (() => { const shared = new InMemoryConfigStore(); return () => new ConfigStoreSecretStore(shared); })()]) {
            const s = make(store());
            await s.start();
            await s.set('prod/db', 'prod-db-value-1');
            await s.putFolder('prod', { description: 'Production', rules: [{ subject: { kind: 'user', id: 'ann' }, actions: ['read'] }] });
            await s.putFolder('empty/deep', { description: 'Nothing here yet' });
            expect(s.folders().map((f) => [f.path, f.count, f.description, f.explicit])).toEqual([
                ['empty', 0, undefined, undefined],
                ['empty/deep', 0, 'Nothing here yet', true],
                ['prod', 1, 'Production', true],
            ]);
            s.stop();
            const again = make(store());
            await again.start();
            expect(again.folderRecords().map((f) => [f.path, f.description, f.inherit])).toEqual([['empty/deep', 'Nothing here yet', true], ['prod', 'Production', true]]);
            expect(again.explainAccess('prod/db').rules).toHaveLength(1);
            again.stop();
            fs.rmSync(path.join(dir, 'secrets.json'), { force: true });
        }
    });

    it('a folder path is validated; the built-in folders and managed names take none', async () => {
        const s = make();
        await s.start();
        for (const bad of ['', '$settings', 'a//b', 'a/-/b', '../x', 'a b', 'config:x']) await expect(s.putFolder(bad, {}), bad).rejects.toMatchObject({ code: expect.stringMatching(/invalid|managed/) });
        await expect(s.putFolder('a', { description: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'invalid' });
        await expect(s.putFolder('a', { rules: [{ subject: { kind: 'x', id: 'y' }, actions: ['read'] }] as never })).rejects.toMatchObject({ code: 'invalid' });
        s.stop();
    });

    it('delete: only an empty folder; one with secrets or folders below is refused; an unknown one answers false', async () => {
        const s = make();
        await s.start();
        await s.putFolder('a', {});
        await s.putFolder('a/b', {});
        await s.set('a/b/c', 'c-value-111111');
        await expect(s.deleteFolder('a')).rejects.toMatchObject({ code: 'not_empty' });
        await expect(s.deleteFolder('a/b')).rejects.toMatchObject({ code: 'not_empty' });
        await s.delete('a/b/c');
        await expect(s.deleteFolder('a')).rejects.toMatchObject({ code: 'not_empty' });
        expect(await s.deleteFolder('a/b')).toBe(true);
        expect(await s.deleteFolder('a')).toBe(true);
        expect(await s.deleteFolder('a')).toBe(false);
        s.stop();
    });

    it('rename: the secrets (with versions, environments, rules, expiry, usage) move under the new path and still open; the old names are gone', async () => {
        const usage = new SecretUsageStore({ file: false });
        const s = make(undefined, usage);
        await s.start();
        await s.put('old/db', { type: 'login', fields: { username: 'ann', password: 'password-one-1' }, expiresAt: '2030-01-01T00:00:00Z', comment: 'first' });
        await s.put('old/db', { fields: { password: 'password-two-2' } });
        await s.put('old/db@prod', { fields: { password: 'prod-password-1' } });
        await s.set('old/deep/key', 'deep-key-value-1');
        await s.setRules('old/db', [{ subject: { kind: 'user', id: 'ann' }, actions: ['read'] }]);
        await s.putFolder('old', { description: 'Old things' });
        await s.putFolder('old/deep', { description: 'Deeper', inherit: false });
        s.use('flow:f-1').getSync('old/db');
        const result = await s.renameFolder('old', 'new/place');
        expect(result).toMatchObject({ renamed: 3 });
        expect(s.getSync('old/db', 'password')).toBeUndefined();
        expect(await s.describe('old/db')).toBeUndefined();
        expect(s.getSync('new/place/db', 'password')).toBe('password-two-2');
        expect(s.getSync('new/place/deep/key')).toBe('deep-key-value-1');
        expect(await s.revealVersion('new/place/db', 1, 'password')).toBe('password-one-1');
        expect((await s.versions('new/place/db')).items.map((v) => [v.version, v.comment])).toEqual([[2, undefined], [1, 'first']]);
        expect((await s.describe('new/place/db'))).toMatchObject({ expiresAt: '2030-01-01T00:00:00.000Z', environments: ['prod'] });
        expect(s.explainAccess('new/place/db').rules.map((r) => r.subject.id)).toContain('ann');
        expect(usage.consumers('new/place/db')[0]).toMatchObject({ consumer: 'flow:f-1' });
        expect(usage.consumers('old/db')).toEqual([]);
        expect(s.folderRecords().map((f) => [f.path, f.description, f.inherit])).toEqual([['new/place', 'Old things', true], ['new/place/deep', 'Deeper', false]]);
        s.stop();
        // And it is what a restart reads: the records on disk were sealed again under the new names
        const again = make();
        await again.start();
        expect(again.getSync('new/place/db', 'password')).toBe('password-two-2');
        expect(await again.revealVersion('new/place/db', 1, 'password')).toBe('password-one-1');
        again.stop();
    });

    it('rename refuses a target that exists, a target inside the folder, a name that is not valid and a folder with an unreadable secret; nothing changes', async () => {
        const s = make();
        await s.start();
        await s.set('a/x', 'a-x-value-11111');
        await s.set('b/x', 'b-x-value-11111');
        await expect(s.renameFolder('a', 'b')).rejects.toMatchObject({ code: 'exists' });
        await expect(s.renameFolder('a', 'a/inner')).rejects.toMatchObject({ code: 'invalid' });
        await expect(s.renameFolder('a', 'bad name')).rejects.toMatchObject({ code: 'invalid' });
        await expect(s.renameFolder('nothing', 'else')).rejects.toMatchObject({ code: 'not_found' });
        s.stop();
        // A record sealed under a key the server does not know cannot be moved (its AAD names it)
        const store = new JsonFileSecretStore(path.join(dir, 'secrets.json'));
        const records = await store.list();
        await store.put({ ...records.find((r) => r.name === 'a/x')!, kid: 'ffffffffffffffff' } as CliSecretRecord);
        const t = make();
        await t.start();
        await expect(t.renameFolder('a', 'c')).rejects.toMatchObject({ code: 'unreadable' });
        expect((await t.describe('a/x'))!.readable).toBe(false);
        expect(await t.describe('c/x')).toBeUndefined();
        t.stop();
    });

    it('rename rewrites the references of settings and connections in the same operation, reports what it cannot rewrite (flows), and undoes everything when a rewrite fails', async () => {
        const s = make();
        await s.start();
        await s.set('prod/db', 'prod-db-value-1');
        const calls: string[] = [];
        s.addRenameRewriter(async (renames) => {
            calls.push(`rewrite ${[...renames].map(([a, b]) => `${a}>${b}`).join(',')}`);
            return { updated: 2, undo: async () => void calls.push('undo rewrite') };
        });
        s.addReferenceScanner(async (names) => (names.includes('prod/db') ? [{ kind: 'flow', name: 'nightly', id: 'f-1' }] : []));
        const ok = await s.renameFolder('prod', 'live');
        expect(ok).toMatchObject({ renamed: 1, references: { updated: 2 }, unrewritten: [{ kind: 'flow', name: 'nightly', id: 'f-1' }] });
        expect(calls).toEqual(['rewrite prod/db>live/db']);
        s.addRenameRewriter(async () => {
            throw new Error('the connections store is down');
        });
        await expect(s.renameFolder('live', 'again')).rejects.toThrow(/connections store is down/);
        expect(calls).toContain('undo rewrite');
        expect(s.getSync('live/db')).toBe('prod-db-value-1');
        expect(await s.describe('again/db')).toBeUndefined();
        s.stop();
        const again = make();
        await again.start();
        expect(again.getSync('live/db')).toBe('prod-db-value-1');
        expect(await again.describe('again/db')).toBeUndefined();
        again.stop();
    });
});

describe('the folders of a server', () => {
    const closers: Array<() => void> = [];
    afterEach(() => {
        for (const c of closers.splice(0).reverse()) c();
    });

    async function rig() {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-folders-api-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir } as never);
        const { plugin, tokens } = await protect(cli, {
            writer: ['secrets:read', 'secrets:write', 'commands:execute'],
            admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute', 'connections:read', 'connections:write'],
        });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, token: string, body?: unknown) => {
            const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(token));
            return body === undefined ? r : r.send(body as object);
        };
        return { cli, tokens, call };
    }

    it('PUT, GET, DELETE /-/folders/<path> and the list: description, rules, count; deleting needs the folder to be empty (409 not_empty)', async () => {
        const { tokens, call } = await rig();
        await call('put', '/prod/db', tokens.admin, { value: 'prod-db-value-1' }).expect(201);
        expect((await call('put', '/-/folders/prod', tokens.writer, { description: 'Production' })).status).toBe(200);
        expect((await call('put', '/-/folders/ops/tools', tokens.writer, { description: 'Tools' })).status).toBe(201);
        const one = await call('get', '/-/folders/prod', tokens.writer);
        expect(one.body).toMatchObject({ path: 'prod', description: 'Production', rules: [], inherit: true, count: 1, explicit: true });
        const list = await call('get', '/folders', tokens.writer);
        expect(list.body.map((f: { path: string; count: number; description?: string }) => [f.path, f.count, f.description])).toEqual(
            expect.arrayContaining([['ops', 0, undefined], ['ops/tools', 0, 'Tools'], ['prod', 1, 'Production'], ['$settings', 0, undefined], ['$connections', 0, undefined]]),
        );
        expect((await call('delete', '/-/folders/prod', tokens.writer)).body).toMatchObject({ code: 'not_empty' });
        expect((await call('delete', '/-/folders/ops/tools', tokens.writer)).body).toEqual({ deleted: true });
        expect((await call('delete', '/-/folders/ops/tools', tokens.writer)).status).toBe(404);
        expect((await call('put', '/-/folders/$settings', tokens.admin, {})).status).toBe(400);
        expect((await call('put', '/-/folders/bad%20path', tokens.admin, {})).status).toBe(400);
    });

    it('POST /-/folders/<path>/rename needs secrets:admin, moves the secrets and answers what it rewrote; the connection that pointed at a secret now points at the new name', async () => {
        const { cli, tokens, call } = await rig();
        await call('put', '/prod/redis-pass', tokens.admin, { value: 'redis-pass-value1' }).expect(201);
        const connections = cli.builder.connections!;
        await connections.create({ name: 'cache', type: 'redis', settings: { host: 'localhost', password: { secretRef: 'prod/redis-pass' } } } as never);
        const provider = new CliStoredConfigProvider({ id: 'tester', title: 'Tester', sections: [{ id: 's', settings: [{ key: 'k', label: 'K', type: 'secret' }] }] });
        cli.builder.addConfigProvider(provider);
        await cli.builder.configRegistry.ready().catch(() => undefined);
        await provider.update('s', { k: { secretRef: 'prod/redis-pass' } } as never, undefined, { hasPermission: () => true });
        expect((await call('post', '/-/folders/prod/rename', tokens.writer, { to: 'live' })).status).toBe(403);
        const renamed = await call('post', '/-/folders/prod/rename', tokens.admin, { to: 'live' });
        expect(renamed.status).toBe(200);
        expect(renamed.body).toMatchObject({ renamed: 1, from: 'prod', to: 'live', references: { settings: 1, connections: 1 }, unrewritten: [] });
        expect((await call('get', '/live/redis-pass', tokens.admin)).status).toBe(200);
        expect((await call('get', '/prod/redis-pass', tokens.admin)).status).toBe(404);
        expect(connections.get('cache')?.secrets.password).toMatchObject({ secretRef: 'live/redis-pass' });
        expect(provider.value('s', 'k')).toBe('redis-pass-value1');
        expect((await call('post', '/-/folders/live/rename', tokens.admin, { to: '' })).status).toBe(400);
        expect((await call('post', '/-/folders/live/rename', tokens.admin, {})).status).toBe(400);
        expect(JSON.stringify(renamed.body)).not.toContain('redis-pass-value1');
    });
});
