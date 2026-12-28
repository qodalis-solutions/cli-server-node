/** Secret settings kept in the vault as references: writes, reads, shared references, clearing, a lost secret, plain-text scan and migration. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    CliConfigError,
    CliStoredConfigProvider,
    InMemoryConfigStore,
    cliConfigContext,
    type CliPluginLogger,
} from '@qodalis/cli-server-abstractions';
import { CliConfigRegistry } from '../config/cli-config-registry';
import { CliConfigService } from '../config/cli-config-service';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys, type CliSecretKeys } from '../secrets/secret-key';
import { ConfigStoreSecretStore, JsonFileSecretStore } from '../secrets/secret-stores';
import { createConfigSecretResolver, findPlainTextSettings, migratePlainTextSettings, settingsUsing } from '../secrets/secret-settings';
import { createCliServer } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';

const logger = (): CliPluginLogger => ({ debug() {}, info() {}, warn() {}, error() {} });
const keysOf = (byte: number): CliSecretKeys => loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, byte).toString('hex') }, dataDir: os.tmpdir(), allowGenerated: false });
const ctx = cliConfigContext(undefined, 'api');
const LITERAL = 'literal-api-key-123';

let dir: string;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secret-settings-'));
});
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function billing() {
    const applied: unknown[] = [];
    const provider = new CliStoredConfigProvider({
        id: 'billing',
        title: 'Billing',
        sections: [
            {
                id: 'invoices',
                settings: [
                    { key: 'apiKey', type: 'secret', required: true, apply: (v) => void applied.push(v) },
                    { key: 'other', type: 'secret' },
                    { key: 'dueDays', type: 'number', default: 30 },
                ],
            },
        ],
    });
    return { provider, applied };
}

async function rig(options: { secretStore?: ConstructorParameters<typeof CliSecrets>[0]['store']; keys?: CliSecretKeys; before?: (store: InMemoryConfigStore) => Promise<void> } = {}) {
    const configStore = new InMemoryConfigStore();
    await options.before?.(configStore);
    const registry = new CliConfigRegistry();
    registry.setStore(configStore);
    const { provider, applied } = billing();
    registry.add(provider);
    registry.start();
    await registry.ready();
    const secrets = new CliSecrets({ store: options.secretStore ?? new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys: options.keys ?? keysOf(1), logger: logger() });
    await secrets.start();
    registry.setSecretResolver(createConfigSecretResolver(secrets));
    secrets.addUsageProvider((name) => settingsUsing(registry, name));
    const service = new CliConfigService(registry);
    const entry = async (key = 'apiKey') => (await service.get('billing', ctx)).sections[0].entries.find((e) => e.key === key)!;
    const set = (changes: Record<string, unknown>) => service.update('billing', 'invoices', { changes: changes as never }, ctx);
    return { configStore, registry, provider, applied, secrets, service, entry, set };
}

describe('secret settings as references', () => {
    it('a literal is stored as secret://config:<p>:<s>:<k>, the value sits in the vault as a managed secret and value() returns the literal', async () => {
        const r = await rig();
        await r.set({ apiKey: LITERAL });
        expect((await r.configStore.read('billing', 'invoices')).values.apiKey).toBe('secret://config:billing:invoices:apiKey');
        expect(await r.secrets.describe('config:billing:invoices:apiKey')).toMatchObject({ owner: null, managed: true, readable: true });
        expect(r.secrets.getSync('config:billing:invoices:apiKey')).toBe(LITERAL);
        expect(r.provider.value('invoices', 'apiKey')).toBe(LITERAL);
        expect(r.applied.at(-1)).toBe(LITERAL);
        expect(JSON.stringify(await r.configStore.read('billing', 'invoices'))).not.toContain(LITERAL);
        r.secrets.stop();
    });

    it('the API entry has value null and isSet true, and no secretRef for a managed secret', async () => {
        const r = await rig();
        await r.set({ apiKey: LITERAL });
        const entry = await r.entry();
        expect(entry).toMatchObject({ value: null, isSet: true, sensitive: true });
        expect('secretRef' in entry).toBe(false);
        expect(JSON.stringify(entry)).not.toContain(LITERAL);
        const untouched = await r.entry('other');
        expect(untouched).toMatchObject({ value: null, isSet: false });
        expect('secretRef' in untouched).toBe(false);
        r.secrets.stop();
    });

    it('{ secretRef } stores secret://<name>, value() resolves it and the entry shows secretRef', async () => {
        const r = await rig();
        await r.secrets.set('shared-x', 'the-shared-value');
        await r.set({ apiKey: { secretRef: 'shared-x' } });
        expect((await r.configStore.read('billing', 'invoices')).values.apiKey).toBe('secret://shared-x');
        expect(r.provider.value('invoices', 'apiKey')).toBe('the-shared-value');
        expect(await r.entry()).toMatchObject({ value: null, isSet: true, secretRef: 'shared-x' });
        expect(settingsUsing(r.registry, 'shared-x')).toEqual([{ kind: 'setting', provider: 'billing', section: 'invoices', key: 'apiKey' }]);
        expect(r.secrets.usages('shared-x')).toHaveLength(1);
        r.secrets.stop();
    });

    it('a secretRef to a missing, managed or plugin-owned secret is a 400 on that key', async () => {
        const r = await rig();
        await r.set({ other: LITERAL });
        await r.secrets.set('mine', 'plugin-owned-value', { owner: 'some-plugin' });
        for (const name of ['nope', 'config:billing:invoices:other', 'mine']) {
            const err = (await r.set({ apiKey: { secretRef: name } }).catch((e) => e)) as CliConfigError;
            expect(err).toBeInstanceOf(CliConfigError);
            expect(err.status).toBe(400);
            expect(Object.keys(err.errors ?? {})).toEqual(['apiKey']);
        }
        const bad = (await r.set({ apiKey: { secretRef: 'no spaces allowed' } }).catch((e) => e)) as CliConfigError;
        expect(bad.status).toBe(400);
        r.secrets.stop();
    });

    it('clearing deletes the managed secret and leaves a shared one', async () => {
        const r = await rig();
        await r.set({ apiKey: LITERAL });
        await r.set({ apiKey: null });
        expect(await r.secrets.describe('config:billing:invoices:apiKey')).toBeUndefined();
        expect((await r.configStore.read('billing', 'invoices')).values).not.toHaveProperty('apiKey');
        await r.secrets.set('shared-x', 'the-shared-value');
        await r.set({ apiKey: { secretRef: 'shared-x' } });
        await r.set({ apiKey: null });
        expect(r.secrets.getSync('shared-x')).toBe('the-shared-value');
        // from a literal to a shared secret drops the managed one
        await r.set({ apiKey: LITERAL });
        await r.set({ apiKey: { secretRef: 'shared-x' } });
        expect(await r.secrets.describe('config:billing:invoices:apiKey')).toBeUndefined();
        r.secrets.stop();
    });

    it('a reference to a deleted or unreadable secret reads as empty: not set, missingRequired lists the key', async () => {
        const r = await rig();
        await r.secrets.set('shared-x', 'the-shared-value');
        await r.set({ apiKey: { secretRef: 'shared-x' } });
        expect(r.provider.missingRequired()).toEqual([]);
        await r.secrets.delete('shared-x');
        expect(r.provider.value('invoices', 'apiKey')).toBeNull();
        expect(r.provider.missingRequired()).toEqual(['invoices.apiKey']);
        expect(await r.entry()).toMatchObject({ isSet: false, secretRef: 'shared-x' });

        // a record sealed under a key this server does not have
        const file = path.join(dir, 'lost.json');
        const lost = new CliSecrets({ store: new JsonFileSecretStore(file), keys: keysOf(7), logger: logger() });
        await lost.start();
        await lost.set('shared-y', 'sealed-under-seven');
        lost.stop();
        const r2 = await rig({ secretStore: new JsonFileSecretStore(file), keys: keysOf(8) });
        expect((await r2.secrets.list()).items[0].readable).toBe(false);
        await r2.configStore.write('billing', 'invoices', { apiKey: 'secret://shared-y' }, undefined);
        await r2.registry.moveProvider('billing', r2.configStore);
        await r2.registry.ready();
        expect(r2.provider.value('invoices', 'apiKey')).toBeNull();
        expect(r2.provider.missingRequired()).toEqual(['invoices.apiKey']);
        r.secrets.stop();
        r2.secrets.stop();
    });

    it('a plain literal already in the store keeps working and is counted; migrate moves it, a second migrate moves 0', async () => {
        const r = await rig({ before: (s) => s.write('billing', 'invoices', { apiKey: LITERAL, other: 'another-literal-1' }, undefined).then(() => undefined) });
        expect(r.provider.value('invoices', 'apiKey')).toBe(LITERAL);
        expect(await findPlainTextSettings(r.registry)).toEqual([
            { provider: 'billing', section: 'invoices', key: 'apiKey' },
            { provider: 'billing', section: 'invoices', key: 'other' },
        ]);
        expect(await migratePlainTextSettings(r.registry, r.secrets)).toEqual({ moved: 2, failed: 0 });
        expect((await r.configStore.read('billing', 'invoices')).values.apiKey).toBe('secret://config:billing:invoices:apiKey');
        expect(r.provider.value('invoices', 'apiKey')).toBe(LITERAL);
        expect(await findPlainTextSettings(r.registry)).toEqual([]);
        expect(await migratePlainTextSettings(r.registry, r.secrets)).toEqual({ moved: 0, failed: 0 });
        r.secrets.stop();
    });

    it('without a usable vault (shared store, generated key) literals are stored as today and migrate fails them', async () => {
        const vaultStore = new ConfigStoreSecretStore(new InMemoryConfigStore());
        const keys = loadSecretKeys({ env: {}, dataDir: dir, allowGenerated: false });
        const r = await rig({ secretStore: vaultStore, keys });
        expect(r.secrets.status().writable).toBe(false);
        await r.set({ apiKey: LITERAL });
        expect((await r.configStore.read('billing', 'invoices')).values.apiKey).toBe(LITERAL);
        expect(r.provider.value('invoices', 'apiKey')).toBe(LITERAL);
        expect(await r.entry()).toMatchObject({ isSet: true });
        expect(await migratePlainTextSettings(r.registry, r.secrets)).toEqual({ moved: 0, failed: 1 });
        r.secrets.stop();
    });

    it('a stale version is refused before the vault is touched', async () => {
        const r = await rig();
        await r.set({ dueDays: 10 });
        const err = (await r.service.update('billing', 'invoices', { changes: { apiKey: LITERAL }, version: '0' }, ctx).catch((e) => e)) as CliConfigError;
        expect(err.status).toBe(409);
        expect(await r.secrets.describe('config:billing:invoices:apiKey')).toBeUndefined();
        r.secrets.stop();
    });
});

describe('secret settings in a server', () => {
    const closers: Array<() => void> = [];
    afterEach(() => {
        for (const c of closers.splice(0).reverse()) c();
    });

    it('a provider registered before the vault gets the resolver; GET /secrets/{name} lists the settings; status lists plain-text ones; migrate moves them', async () => {
        const { provider } = billing();
        const cli = createCliServer({ dataDir: dir, configure: (b) => void b.addConfigProvider(provider) });
        const { plugin, tokens } = await protect(cli, { admin: ['secrets:read', 'secrets:write', 'secrets:admin', 'config:read', 'config:write', 'commands:execute'] });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        const bearer = { Authorization: `Bearer ${tokens.admin}` };
        // a literal written before the vault resolved it stays plain until migrated
        await provider.update('invoices', { dueDays: 12 }, undefined);
        const store = cli.builder.configRegistry.storeOf(provider)!;
        await store.write('billing', 'invoices', { apiKey: 'plain-literal-value' }, undefined);
        await cli.builder.configRegistry.moveProvider('billing', store);
        await cli.builder.configRegistry.ready();
        const status = (await request(cli.app).get(`${V1}/secrets/status`).set(bearer).expect(200)).body;
        expect(status.plainTextSettings).toEqual([{ provider: 'billing', section: 'invoices', key: 'apiKey' }]);
        expect((await request(cli.app).post(`${V1}/secrets/migrate`).set(bearer).expect(200)).body).toEqual({ moved: 1, failed: 0 });
        expect((await request(cli.app).get(`${V1}/secrets/status`).set(bearer).expect(200)).body.plainTextSettings).toEqual([]);
        // a shared secret used by a setting
        await request(cli.app).put(`${V1}/secrets/shared-x`).set(bearer).send({ value: 'shared-secret-value' }).expect(201);
        await cli.builder.config.update('billing', 'invoices', { changes: { other: { secretRef: 'shared-x' } } }, ctx);
        const one = (await request(cli.app).get(`${V1}/secrets/shared-x`).set(bearer).expect(200)).body;
        expect(one.usedBy).toEqual([{ kind: 'setting', provider: 'billing', section: 'invoices', key: 'other' }]);
        const list = (await request(cli.app).get(`${V1}/secrets`).set(bearer).expect(200)).body;
        expect(list.items.find((i: { name: string }) => i.name === 'shared-x').usedBy).toEqual({ settings: 1, connections: 0 });
        expect((await request(cli.app).delete(`${V1}/secrets/shared-x`).set(bearer)).status).toBe(409);
        const entry = (await cli.builder.config.get('billing', ctx)).sections[0].entries.find((e) => e.key === 'other');
        expect(entry).toMatchObject({ value: null, isSet: true, secretRef: 'shared-x' });
    });
});
