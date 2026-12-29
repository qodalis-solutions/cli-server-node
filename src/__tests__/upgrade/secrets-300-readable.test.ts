import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { QdSecrets } from '../../secrets/qd-secrets';
import { loadSecretKeys } from '../../secrets/secret-key';
import { JsonFileSecretStore } from '../../secrets/secret-stores';
import { openExportFile } from '../../secrets/secret-transfer';
import { itemsOfExport } from '../../secrets/secrets-transfer';

/** The files a 3.0.0 server wrote (the parity fixtures of that release, kept unchanged) and what 3.1.0 must still read from them. */
const root = path.join(__dirname, '..', 'fixtures', '3.0.0');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest-python.json'), 'utf8'));
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const temps: string[] = [];
afterEach(() => {
    for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});

describe('what 3.0.0 wrote is readable by 3.1.0', () => {
    it('a 3.0.0 vault (encrypted with the frozen AAD strings) reveals its values under the key given as QD_SECRETS_KEY', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-300-'));
        temps.push(dir);
        fs.cpSync(path.join(root, 'store'), dir, { recursive: true });
        const keys = loadSecretKeys({ env: { QD_SECRETS_KEY: manifest.masterKeyHex }, dataDir: dir, allowGenerated: false });
        const secrets = new QdSecrets({ store: new JsonFileSecretStore(path.join(dir, 'secrets.json')), keys, logger, now: () => Date.parse('2026-12-29T10:00:00.000Z'), instanceId: 'node-300' });
        try {
            await secrets.start();
            expect(secrets.getSync('demo/api-key')).toBe(manifest.store.apiKey);
            expect(secrets.getSync('demo/db', 'password')).toBe(manifest.store.dbPassword);
            expect(await secrets.revealVersion('demo/db', 1, 'password')).toBe(manifest.store.dbPasswordV1);
        } finally {
            secrets.stop();
        }
    });

    it('a 3.0.0 export file (.qcli, content unchanged) opens with its passphrase and imports: nothing is gated on the extension or the old content type', async () => {
        const text = fs.readFileSync(path.join(root, 'secrets-export.qcli'), 'utf8');
        const plain = await openExportFile(text, manifest.passphrase);
        const { items } = itemsOfExport(plain);
        expect(items.map((i) => `${i.name}${i.environment ? `@${i.environment}` : ''}`).sort()).toEqual(manifest.export.names);
        await expect(openExportFile(text, 'not-the-passphrase-123')).rejects.toBeTruthy();
    });
});
