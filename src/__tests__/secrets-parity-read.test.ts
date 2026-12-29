/**
 * Node reads what the other servers write: the stores, the export file, the rename journals, the connections and the usage counters written by
 * cli-server-python (fixtures/python-written) and cli-server-dotnet (fixtures/dotnet-written). A folder that is not there is skipped, visibly.
 * Layout and manifest: fixtures/README-parity.md. Demo values only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { JsonFileSecretMountStore } from '../secrets/secret-mount-stores';
import { SecretUsageStore } from '../secrets/secret-usage';
import { openExportFile } from '../secrets/secret-transfer';
import { itemsOfExport } from '../secrets/secrets-transfer';
import { CliConnections } from '../connections/cli-connections';
import { JsonFileConnectionStore } from '../connections/connection-stores';

const NOW = Date.parse('2026-12-29T10:00:00.000Z');
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const sorted = <T>(list: T[]): T[] => [...list].sort();

const temps: string[] = [];
afterEach(() => {
    for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});

for (const writer of ['python-written', 'dotnet-written']) {
    const root = path.join(__dirname, 'fixtures', writer);
    const present = fs.existsSync(path.join(root, 'manifest.json'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const manifest: any = present ? JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')) : {};

    if (!present) it.skip(`${writer}: not there yet (src/__tests__/fixtures/${writer}/manifest.json; see fixtures/README-parity.md)`, () => undefined);

    describe.skipIf(!present)(`Node reads the files written by ${writer}`, () => {
        /** A copy of a fixture folder (reading recovers and rewrites files) and the keys the manifest names. */
        const open = (sub: string) => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-parity-'));
            temps.push(dir);
            fs.cpSync(path.join(root, sub), dir, { recursive: true });
            const keys = loadSecretKeys({ env: { QCLI_SECRETS_KEY: manifest.masterKeyHex }, dataDir: dir, allowGenerated: false });
            return { dir, keys };
        };
        const secretsOf = async (sub: string, instanceId = 'node-reader') => {
            const { dir, keys } = open(sub);
            const secrets = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys, logger, now: () => NOW, instanceId });
            await secrets.start();
            return { secrets, dir };
        };

        it('the store: every secret, its versions, the environment value, the folder and its rules', async () => {
            const { secrets } = await secretsOf('store');
            const m = manifest.store;
            try {
                expect(sorted((await secrets.list({})).items.map((i) => i.name))).toEqual(m.names);
                expect(secrets.getSync('demo/api-key')).toBe(m.apiKey);
                expect(secrets.getSync('demo/db', 'username')).toBe(m.dbUsername);
                expect(secrets.getSync('demo/db', 'password')).toBe(m.dbPassword);
                expect((await secrets.describe('demo/db'))!.version).toBe(m.dbVersion);
                expect(await secrets.revealVersion('demo/db', 1, 'password')).toBe(m.dbPasswordV1);
                expect(await secrets.revealVersion('demo/db', 2, 'password')).toBe(m.dbPasswordV2);
                expect((await secrets.describe('demo/db@prod'))!.version).toBe(m.dbProdVersion);
                expect(await secrets.revealVersion('demo/db@prod', 1, 'password')).toBe(m.dbProdPassword);
                expect(secrets.folderRecords().find((f) => f.path === 'demo')?.rules).toEqual(m.folderRules);
                // optional keys: the type of each secret, by name
                for (const [name, type] of Object.entries((m.types ?? {}) as Record<string, string>)) expect((await secrets.describe(name))!.type, name).toBe(type);
            } finally {
                secrets.stop();
            }
        });

        it('the mounts file, when the manifest names one (optional key mounts: { file, ids })', async () => {
            if (!manifest.mounts) return;
            const doc = await new JsonFileSecretMountStore(path.join(root, manifest.mounts.file)).load();
            expect(sorted(doc.items.map((i) => i.id))).toEqual(sorted(manifest.mounts.ids));
        });

        it('the export file opens with the passphrase and holds the entries', async () => {
            const plain = await openExportFile(fs.readFileSync(path.join(root, 'export', 'secrets-export.qcli'), 'utf8'), manifest.passphrase);
            const { items } = itemsOfExport(plain);
            expect(sorted(items.map((i) => `${i.name}${i.environment ? `@${i.environment}` : ''}`))).toEqual(manifest.export.names);
            expect(items.length).toBe(manifest.export.count);
            await expect(openExportFile(fs.readFileSync(path.join(root, 'export', 'secrets-export.qcli'), 'utf8'), 'not-the-passphrase-123')).rejects.toBeTruthy();
        });

        for (const name of ['journal-writing', 'journal-deleting'] as const) {
            it(`the rename journal in the phase ${name === 'journal-writing' ? 'writing' : 'deleting'}: the file is as the manifest says and recovery completes as the spec says`, async () => {
                const m = manifest[name];
                const raw = JSON.parse(fs.readFileSync(path.join(root, name, 'secrets.json'), 'utf8')) as { items: Array<{ name: string }>; folders: Array<{ path: string; description?: string }> };
                expect(sorted(raw.items.map((i) => i.name))).toEqual(m.names);
                expect(sorted(raw.folders.map((f) => f.path))).toEqual(m.folders);
                expect(JSON.parse(raw.folders.find((f) => f.path === '$rename-journal')!.description!).phase).toBe(m.phase);
                const { secrets } = await secretsOf(name, 'node-b');
                try {
                    const names = sorted((await secrets.list({})).items.map((i) => i.name));
                    expect(names).toEqual(m.recovered.names);
                    expect(sorted(secrets.folderRecords().map((f) => f.path))).toEqual(m.recovered.folders);
                    expect(secrets.getSync(names[0])).toBe(m.recovered.valueOfFirst);
                } finally {
                    secrets.stop();
                }
            });
        }

        it('the connections store: a stored connection and the secret behind its password', async () => {
            const m = manifest.connections;
            const { dir, keys } = open('connections');
            const secrets = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys, logger, now: () => NOW });
            await secrets.start();
            const connections = new CliConnections({ store: new JsonFileConnectionStore(path.join(dir, 'connections.json')), secrets, logger, dataDir: dir } as never);
            await connections.start();
            try {
                const resolved = connections.resolve(m.name)!;
                expect(resolved.type).toBe(m.type);
                expect(resolved.kind).toBe(m.kind);
                expect(resolved.connectionString).toBe(m.connectionString);
                expect(resolved.settings).toEqual(m.settings);
                expect((await secrets.describe(m.managedSecret.name))?.managed).toBe(m.managedSecret.managed);
                expect(secrets.getSync(m.managedSecret.name)).toBe(m.managedSecret.value);
            } finally {
                connections.stop();
                secrets.stop();
            }
        });

        it('secrets-usage.json: the consumers and their counts', () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-parity-'));
            temps.push(dir);
            fs.copyFileSync(path.join(root, 'secrets-usage.json'), path.join(dir, 'secrets-usage.json'));
            const usage = new SecretUsageStore({ file: path.join(dir, 'secrets-usage.json'), now: () => NOW });
            usage.load();
            try {
                for (const [name, expected] of Object.entries(manifest.usage as Record<string, Array<[string, number]>>)) {
                    expect(usage.consumers(name).map((r) => [r.consumer, r.count]), name).toEqual(expected);
                }
            } finally {
                usage.stop();
            }
        });
    });
}
