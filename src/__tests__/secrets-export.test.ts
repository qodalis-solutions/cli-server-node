/** Export as an encrypted file and restore (spec 1b.7): the fixture vector, the route, the rate limit, the audit, all-or-nothing restore. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { SecretExportFileError, openExportFile, sealExportFile } from '../secrets/secret-transfer';
import { V1, protect, runCommand } from './command-test-helpers';

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const ex = vectors.export;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASS = 'a long passphrase 123';

describe('the export file (fixture export)', () => {
    it('sealing with the fixed salt and iv gives the fixed file', async () => {
        const file = await sealExportFile(ex.plain, ex.passphrase, { salt: Buffer.from(ex.saltHex, 'hex'), iv: Buffer.from(ex.ivHex, 'hex') });
        expect(file).toBe(ex.file);
        const doc = JSON.parse(file);
        expect(doc).toMatchObject({ format: 1, kdf: { name: 'pbkdf2-sha256', iterations: 600000 } });
        expect(Object.keys(doc)).toEqual(['format', 'kdf', 'iv', 'data']);
    });
    it('the file made by another implementation opens', async () => {
        expect(await openExportFile(ex.file, ex.passphrase)).toBe(ex.plain);
        expect(await openExportFile(JSON.parse(ex.file), ex.passphrase)).toBe(ex.plain);
    });
    it('a wrong passphrase, a changed byte, another format and rubbish are one error', async () => {
        const doc = JSON.parse(ex.file);
        const flip = (b64: string): string => {
            const b = Buffer.from(b64, 'base64');
            b[b.length >> 1] ^= 1;
            return b.toString('base64');
        };
        const cases: Array<[string, unknown]> = [
            ['wrong passphrase', [ex.file, 'not the passphrase']],
            ['changed data', [JSON.stringify({ ...doc, data: flip(doc.data) }), ex.passphrase]],
            ['changed iv', [JSON.stringify({ ...doc, iv: flip(doc.iv) }), ex.passphrase]],
            ['changed salt', [JSON.stringify({ ...doc, kdf: { ...doc.kdf, salt: flip(doc.kdf.salt) } }), ex.passphrase]],
            ['other format', [JSON.stringify({ ...doc, format: 2 }), ex.passphrase]],
            ['other iterations', [JSON.stringify({ ...doc, kdf: { ...doc.kdf, iterations: 1000 } }), ex.passphrase]],
            ['rubbish', ['not json at all', ex.passphrase]],
            ['empty', ['{}', ex.passphrase]],
        ];
        const messages = new Set<string>();
        for (const [label, [file, pass]] of cases as Array<[string, [string, string]]>) {
            const err = await openExportFile(file, pass).then(() => undefined, (e) => e);
            expect(err, label).toBeInstanceOf(SecretExportFileError);
            messages.add(`${err.code}|${err.message}`);
        }
        expect(messages.size).toBe(1);
    });
});

describe('export and restore through the API', () => {
    const closers: Array<() => void> = [];
    afterEach(() => {
        for (const c of closers.splice(0).reverse()) c();
    });
    async function server(options: { key?: string } = {}) {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-export-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir, ...(options.key ? { secrets: { key: options.key } } : {}) } as never);
        const audit: Array<Record<string, any>> = [];
        cli.builder.setConfigAuditStore({ log: async (e: unknown) => void audit.push(e as never), getEntries: async () => [...audit].reverse() } as never);
        const { plugin, tokens } = await protect(cli, {
            writer: ['secrets:read', 'secrets:write', 'commands:execute'],
            other: ['secrets:read', 'secrets:write', 'secrets:reveal', 'commands:execute'],
            admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
            admin2: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
        });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, token: string, body?: unknown) => {
            const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(token)).buffer(true).parse((res, cb) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => cb(null, Buffer.concat(chunks).toString('utf8')));
            });
            return body === undefined ? r : r.send(body as object);
        };
        const json = (res: { body: unknown; text?: string }): any => (typeof res.body === 'string' ? JSON.parse(res.body) : res.body);
        return { cli, tokens, call, audit, dataDir, json };
    }
    async function seeded() {
        const s = await server();
        const { call, tokens } = s;
        await call('put', '/prod/db', tokens.admin, { type: 'login', fields: { username: 'ann', password: 'db-password-1' }, description: 'Main database' });
        await call('put', '/prod/db', tokens.admin, { fields: { password: 'db-password-2' } });
        await call('put', '/prod/db/-/rules', tokens.admin, { rules: [] });
        await call('put', '/api-key', tokens.admin, { value: 'api-key-value-1' });
        await call('put', '/api-key?env=prod', tokens.admin, { value: 'api-key-prod-1' });
        await call('put', '/docs/notes', tokens.admin, { value: 'notes-value-123' });
        return s;
    }

    it('export needs secrets:admin, a passphrase of 12 characters and answers the file with its type and name', async () => {
        const { tokens, call, json, audit } = await seeded();
        expect((await call('post', '/export', tokens.other, { passphrase: PASS })).status).toBe(403);
        expect((await call('post', '/export', tokens.admin, { passphrase: 'short' })).status).toBe(400);
        expect(json(await call('post', '/export', tokens.admin, {}))).toMatchObject({ fields: { passphrase: expect.any(String) } });
        expect((await call('post', '/export', tokens.admin, { passphrase: PASS, paths: 'prod' })).status).toBe(400);
        const res = await call('post', '/export', tokens.admin, { passphrase: PASS });
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/^application\/vnd\.qcli\.secrets/);
        expect(res.headers['content-disposition']).toMatch(/^attachment; filename="secrets-\d{4}-\d{2}-\d{2}\.qcli"$/);
        expect(res.headers['cache-control']).toBe('no-store');
        const text = res.body as string;
        for (const v of ['db-password-2', 'api-key-value-1', 'api-key-prod-1', 'notes-value-123', 'ann']) expect(text).not.toContain(v);
        const plain = JSON.parse(await openExportFile(text, PASS));
        expect(plain.format).toBe(1);
        expect(plain.items.map((i: { name: string; environment?: string }) => [i.name, i.environment ?? null]).sort()).toEqual([['api-key', null], ['api-key', 'prod'], ['docs/notes', null], ['prod/db', null]].sort());
        expect(plain.items.find((i: { name: string }) => i.name === 'prod/db')).toMatchObject({ type: 'login', fields: { username: 'ann', password: 'db-password-2' }, description: 'Main database', version: 2 });
        expect(plain.items.find((i: { name: string }) => i.name === 'prod/db').history).toBeUndefined();
        await new Promise((r) => setTimeout(r, 30));
        const entry = audit.find((a) => a.event === 'secrets.export')!;
        expect(entry).toMatchObject({ actor: 'admin' });
        expect(entry.details).toMatch(/4 secret/);
        expect(JSON.stringify(audit)).not.toContain(PASS);
        expect(JSON.stringify(audit)).not.toContain('db-password');
    });

    it('paths narrow the export to those secrets and their folders; history is there only when asked', async () => {
        const { tokens, call } = await seeded();
        const narrow = await call('post', '/export', tokens.admin, { passphrase: PASS, paths: ['prod', 'api-key'], history: true });
        const plain = JSON.parse(await openExportFile(narrow.body as string, PASS));
        expect(plain.items.map((i: { name: string }) => i.name).sort()).toEqual(['api-key', 'api-key', 'prod/db']);
        const db = plain.items.find((i: { name: string }) => i.name === 'prod/db');
        expect(db.history).toEqual([expect.objectContaining({ version: 1, fields: { username: 'ann', password: 'db-password-1' } })]);
    });

    it('at most 3 exports an hour per person; another person has their own', async () => {
        const { tokens, call, json } = await seeded();
        for (let i = 0; i < 3; i++) expect((await call('post', '/export', tokens.admin, { passphrase: PASS, paths: ['api-key'] })).status).toBe(200);
        const fourth = await call('post', '/export', tokens.admin, { passphrase: PASS, paths: ['api-key'] });
        expect(fourth.status).toBe(429);
        expect(json(fourth)).toMatchObject({ code: 'rate_limited', retryAfterSeconds: expect.any(Number) });
        expect((await call('post', '/export', tokens.admin2, { passphrase: PASS, paths: ['api-key'] })).status).toBe(200);
    });

    it('restore on another server: preview rows say what would be created or overwritten, the chosen ones are written under that server\'s key', async () => {
        const a = await seeded();
        const file = (await a.call('post', '/export', a.tokens.admin, { passphrase: PASS })).body as string;
        const b = await server({ key: Buffer.alloc(32, 7).toString('hex') });
        await b.call('put', '/api-key', b.tokens.admin, { value: 'other-server-key' });
        const preview = await b.call('post', '/restore/preview', b.tokens.admin, { file, passphrase: PASS });
        expect(preview.status).toBe(200);
        const body = b.json(preview);
        expect(body.items.map((r: { name: string; environment?: string; action: string }) => [r.name, r.environment ?? null, r.action]).sort()).toEqual(
            [['api-key', null, 'update'], ['api-key', 'prod', 'create'], ['docs/notes', null, 'create'], ['prod/db', null, 'create']].sort(),
        );
        expect(body).toMatchObject({ overwrites: 1, counts: { create: 3, update: 1, same: 0, invalid: 0 } });
        for (const v of ['db-password-2', 'api-key-value-1', 'notes-value-123']) expect(preview.body as string).not.toContain(v);
        expect(b.cli.builder.secrets!.getSync('api-key')).toBe('other-server-key');
        const restored = await b.call('post', '/restore', b.tokens.admin, { file, passphrase: PASS, comment: 'moved' });
        expect(restored.status).toBe(200);
        expect(b.json(restored)).toMatchObject({ created: 3, updated: 1 });
        const s = b.cli.builder.secrets!;
        expect(s.getSync('api-key')).toBe('api-key-value-1');
        expect(s.getSync('api-key@prod', undefined, true)).toBe('api-key-prod-1');
        expect(s.getSync('prod/db', 'password')).toBe('db-password-2');
        expect(s.describeSync('prod/db')).toMatchObject({ type: 'login', description: 'Main database' });
        expect(s.describeSync('api-key')!.version).toBe(2);
        expect((await s.versions('api-key')).items[0]).toMatchObject({ comment: 'moved' });
        // the records on disk are sealed with the key of this server
        const onDisk = fs.readFileSync(path.join(b.dataDir, 'secrets.json'), 'utf8');
        expect(onDisk).not.toContain('api-key-value-1');
    });

    it('a wrong passphrase, a damaged file and a file that is not one all answer the same error', async () => {
        const a = await seeded();
        const file = (await a.call('post', '/export', a.tokens.admin, { passphrase: PASS, paths: ['api-key'] })).body as string;
        const doc = JSON.parse(file);
        const damaged = JSON.stringify({ ...doc, data: Buffer.from(Buffer.from(doc.data, 'base64').map((b, i) => (i === 3 ? b ^ 1 : b))).toString('base64') });
        const answers = [] as string[];
        for (const f of [file, damaged, 'garbage', '{}']) {
            for (const url of ['/restore/preview', '/restore']) {
                const res = await a.call('post', url, a.tokens.admin, { file: f, passphrase: f === file ? 'the wrong passphrase' : PASS });
                expect(res.status).toBe(400);
                answers.push(JSON.stringify(a.json(res)));
            }
        }
        expect(new Set(answers).size).toBe(1);
        expect(JSON.parse(answers[0])).toMatchObject({ code: 'invalid_export_file' });
        expect((await a.call('post', '/restore/preview', a.tokens.other, { file, passphrase: PASS })).status).toBe(403);
    });

    it('restore is all or nothing: one chosen row that cannot be written stops everything', async () => {
        const a = await seeded();
        const file = (await a.call('post', '/export', a.tokens.admin, { passphrase: PASS })).body as string;
        const b = await server();
        // a managed-looking clash: the target has "docs" as a secret already, so docs/notes would need a folder named like a secret? no: use a type clash
        await b.call('put', '/prod/db', b.tokens.admin, { value: 'text-not-login' });
        const preview = b.json(await b.call('post', '/restore/preview', b.tokens.admin, { file, passphrase: PASS }));
        expect(preview.items.find((r: { name: string }) => r.name === 'prod/db')).toMatchObject({ action: 'invalid' });
        const all = await b.call('post', '/restore', b.tokens.admin, { file, passphrase: PASS });
        expect(all.status).toBe(400);
        expect(b.cli.builder.secrets!.describeSync('api-key')).toBeUndefined();
        expect(b.cli.builder.secrets!.describeSync('docs/notes')).toBeUndefined();
        // choosing only the ones that can be written works
        const some = await b.call('post', '/restore', b.tokens.admin, { file, passphrase: PASS, names: ['api-key', 'docs/notes'] });
        expect(b.json(some)).toMatchObject({ created: 3 });
        expect(b.cli.builder.secrets!.getSync('api-key@prod', undefined, true)).toBe('api-key-prod-1');
    });

    it('all or nothing at the store: a write that fails half way puts everything back', async () => {
        const a = await seeded();
        const file = (await a.call('post', '/export', a.tokens.admin, { passphrase: PASS })).body as string;
        const b = await server();
        await b.call('put', '/api-key', b.tokens.admin, { value: 'before-restore-1' });
        const vault = b.cli.builder.secrets as any;
        const store = vault.options.store;
        const original = store.put.bind(store);
        let n = 0;
        store.put = async (...args: unknown[]) => {
            if (++n === 3) throw new Error('disk full');
            return original(...args);
        };
        const res = await b.call('post', '/restore', b.tokens.admin, { file, passphrase: PASS });
        store.put = original;
        expect(res.status).toBeGreaterThanOrEqual(500);
        expect(vault.getSync('api-key')).toBe('before-restore-1');
        expect(vault.describeSync('api-key')!.version).toBe(1);
        expect(vault.describeSync('prod/db')).toBeUndefined();
        expect(vault.describeSync('docs/notes')).toBeUndefined();
        const again = new (vault.constructor)({ ...vault.options, keys: vault.keys });
        await again.start();
        expect(again.describeSync('prod/db')).toBeUndefined();
        expect(again.getSync('api-key')).toBe('before-restore-1');
        again.stop();
    });

    it('the export and restore-file commands: the passphrase from a file or a prompt, never an argument; the file goes to the secrets-input folder', async () => {
        const a = await seeded();
        fs.mkdirSync(path.join(a.dataDir, 'secrets-input'), { recursive: true });
        fs.writeFileSync(path.join(a.dataDir, 'secrets-input', 'pass.txt'), `${PASS}\n`);
        expect((await runCommand(a.cli, 'secrets export --passphrase-file pass.txt', a.tokens.other)).status).toBe(403);
        const exported = await runCommand(a.cli, 'secrets export --passphrase-file pass.txt --paths api-key --json', a.tokens.admin);
        const info = JSON.parse(exported.text);
        expect(info).toMatchObject({ count: 2, file: expect.stringMatching(/^secrets-\d{4}-\d{2}-\d{2}\.qcli$/) });
        expect(exported.plain).not.toContain(PASS);
        expect(exported.plain).not.toContain('api-key-value-1');
        const stored = path.join(a.dataDir, 'secrets-input', info.file);
        expect(fs.statSync(stored).mode & 0o777).toBe(0o600);
        expect(JSON.parse(await openExportFile(fs.readFileSync(stored, 'utf8'), PASS)).items).toHaveLength(2);
        expect((await runCommand(a.cli, 'secrets export --passphrase short --paths api-key', a.tokens.admin)).plain).toMatch(/unknown|passphrase/i);
        const b = await server();
        fs.mkdirSync(path.join(b.dataDir, 'secrets-input'), { recursive: true });
        fs.copyFileSync(stored, path.join(b.dataDir, 'secrets-input', 'in.qcli'));
        fs.writeFileSync(path.join(b.dataDir, 'secrets-input', 'pass.txt'), PASS);
        const preview = JSON.parse((await runCommand(b.cli, 'secrets restore-file --file in.qcli --passphrase-file pass.txt --json', b.tokens.admin)).text);
        expect(preview.items).toHaveLength(2);
        expect(b.cli.builder.secrets!.describeSync('api-key')).toBeUndefined();
        const done = JSON.parse((await runCommand(b.cli, 'secrets restore-file --file in.qcli --passphrase-file pass.txt --apply --json', b.tokens.admin)).text);
        expect(done).toMatchObject({ created: 2 });
        expect(b.cli.builder.secrets!.getSync('api-key@prod', undefined, true)).toBe('api-key-prod-1');
        fs.writeFileSync(path.join(b.dataDir, 'secrets-input', 'bad.txt'), 'wrong passphrase 123');
        expect((await runCommand(b.cli, 'secrets restore-file --file in.qcli --passphrase-file bad.txt', b.tokens.admin)).plain).toMatch(/passphrase is wrong or the file is damaged/);
    });
});
