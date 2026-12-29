/** Security review, smaller findings: the AWS date and credentials, the journal of a folder rename, the version delete event, the rows of a restore file (10a to 10e). */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { CliSecretRecord, CliSecretFolderRecord, ICliSecretStore } from '@qodalis/cli-server-abstractions';
import { awsSecretsBackend, awsSettingDefinitions, signV4 } from '@qodalis/cli-server-plugin-secrets-aws';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { buildRestore } from '../secrets/secrets-transfer';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const closers: Array<() => unknown> = [];
afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
});
const context = { mount: 'aws', readOnly: false, timeoutMs: 2000, logger };

describe('AWS (10a, 10b)', () => {
    it('signs with the same time it sends', async () => {
        const seen: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => (body += c));
            req.on('end', () => {
                seen.push({ headers: req.headers, body });
                res.setHeader('Content-Type', 'application/x-amz-json-1.1');
                res.end(JSON.stringify({ SecretList: [] }));
            });
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        closers.push(() => new Promise<void>((r) => (server.closeAllConnections?.(), server.close(() => r()))));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        // A clock that moves a second on every reading: two readings in one call give two different times
        let t = Date.UTC(2026, 11, 28, 10, 0, 0);
        const client = awsSecretsBackend({ now: () => (t += 1000) }).connect({ region: 'eu-north-1', endpoint: url, accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-access-key-1' } as never, context as never);
        await client.list('');
        const { headers, body } = seen[0];
        const amzDate = String(headers['x-amz-date']);
        const signed = signV4({
            method: 'POST',
            url: new URL(`${url}/`),
            headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': String(headers['x-amz-target']) },
            body,
            region: 'eu-north-1',
            service: 'secretsmanager',
            accessKey: 'AKIDEXAMPLE',
            secretKey: 'secret-access-key-1',
            amzDate,
        });
        expect(headers.authorization).toBe(signed.authorization);
    });

    it('signs with the server\'s own credentials only when the form says so', () => {
        const env = { AWS_ACCESS_KEY_ID: 'AKIDAMBIENT', AWS_SECRET_ACCESS_KEY: 'ambient-secret-key-1' };
        const settings = { region: 'eu-north-1' } as never;
        expect(() => awsSecretsBackend({ env }).connect(settings, context as never)).toThrow(/no credentials: enter keys or turn on 'Use the server's credentials'/);
        expect(() => awsSecretsBackend({ env }).connect({ region: 'eu-north-1', useServerCredentials: true } as never, context as never)).not.toThrow();
        const field = awsSettingDefinitions().find((s) => s.key === 'useServerCredentials');
        expect(field).toMatchObject({ type: 'boolean', default: false });
        expect(field?.label).not.toMatch(/ambient|env/i);
    });
});

/** A store that dies after a number of writes: nothing more reaches it, as when the process is gone. */
class DyingStore implements ICliSecretStore {
    readonly shared = false;
    writes = 0;
    limit = Infinity;
    constructor(readonly inner: JsonFileSecretStore) {}
    private tick(): void {
        if (++this.writes > this.limit) throw new Error('process died');
    }
    list() { return this.inner.list(); }
    get(k: string) { return this.inner.get(k); }
    async put(r: CliSecretRecord, v?: number) { this.tick(); return this.inner.put(r, v); }
    async delete(k: string) { this.tick(); return this.inner.delete(k); }
    listFolders() { return this.inner.listFolders!(); }
    async putFolder(f: CliSecretFolderRecord) { this.tick(); return this.inner.putFolder!(f); }
    async deleteFolder(p: string) { this.tick(); return this.inner.deleteFolder!(p); }
}

describe('a folder rename that is cut short (10c)', () => {
    it('leaves, after a restart, every secret under the old name or every one under the new, after a stop at each write', async () => {
        const keys = () => loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: os.tmpdir(), allowGenerated: false });
        for (let stopAfter = 0; stopAfter < 40; stopAfter++) {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-rename-'));
            closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
            const file = path.join(dir, 'secrets.json');
            const dying = new DyingStore(new JsonFileSecretStore(file));
            const first = new CliSecrets({ store: dying, keys: keys(), logger } as never);
            await first.start();
            await first.set('old/a', 'value-of-a-123456');
            await first.set('old/b', 'value-of-b-123456');
            await first.putFolder('old', { description: 'the folder' });
            dying.writes = 0;
            dying.limit = stopAfter;
            const result = await first.renameFolder('old', 'new').then(() => 'done', () => 'cut');
            first.stop();
            const again = new CliSecrets({ store: new JsonFileSecretStore(file), keys: keys(), logger } as never);
            await again.start();
            const names = (await again.list({})).items.map((i) => i.name).sort();
            const folders = again.folderRecords().map((f) => f.path).filter((p) => !p.startsWith('$'));
            const label = `stop after ${stopAfter} (${result})`;
            expect(['["new/a","new/b"]', '["old/a","old/b"]'], `${label}: ${names}`).toContain(JSON.stringify(names));
            expect(folders, label).toEqual(names[0].startsWith('new') ? ['new'] : ['old']);
            expect(again.getSync(`${names[0]}`), label).toBe('value-of-a-123456');
            expect(again.folderRecords().some((f) => f.path === '$journal'), label).toBe(false);
            again.stop();
            if (result === 'done') break;
        }
    });
});

describe('deleting a version (10d)', () => {
    it('publishes the change and tells the listeners, like its siblings', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-delver-'));
        closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        const published: string[] = [];
        const s = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 's.json')), keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: dir, allowGenerated: false }), logger, publish: (name: string, change: string, kind?: string) => void published.push(`${name}:${change}:${kind}`) } as never);
        await s.start();
        await s.set('a/b', 'first-value-123456');
        await s.set('a/b', 'second-value-12345');
        const heard: string[] = [];
        s.onChange((name, change) => void heard.push(`${name}:${change}`));
        published.length = 0;
        await s.deleteVersion('a/b', 1);
        expect(heard).toEqual(['a/b:set']);
        expect(published).toEqual(['a/b:set:metadata']);
        s.stop();
    });
});

describe('a restore file with odd rows (10e)', () => {
    it('answers an invalid row for a description or owner that is not text', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-restore-'));
        closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        const s = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 's.json')), keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: dir, allowGenerated: false }), logger } as never);
        await s.start();
        const view = s.forCaller({ kind: 'person', admin: true });
        const plan = await buildRestore(view, [
            { name: 'x/one', type: 'text', fields: { value: 'restored-value-1' }, description: 5 } as never,
            { name: 'x/two', type: 'text', fields: { value: 'restored-value-2' }, owner: { a: 1 } } as never,
            { name: 'x/three', type: 'text', fields: { value: 'restored-value-3' } } as never,
        ], 'root');
        expect(plan.rows.map((r) => r.action)).toEqual(['invalid', 'invalid', 'create']);
        s.stop();
    });
});
