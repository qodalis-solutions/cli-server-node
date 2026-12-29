/** Import (spec 1b.7): .env and JSON files, a preview that never holds a value, the chosen rows written together, the rules of the vault respected. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { entriesOfJson, importName, parseEnv } from '../secrets/secret-transfer';
import { V1, protect, runCommand } from './command-test-helpers';

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const parse = vectors.importParse;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

describe('the import grammar (fixture importParse)', () => {
    it('.env files', () => {
        for (const c of parse.env) {
            const r = parseEnv(c.content);
            expect(r.entries.map((e) => [e.key, e.value, e.line]), JSON.stringify(c.content)).toEqual(c.entries);
            expect(r.errors.map((e) => [e.line, e.reason]), JSON.stringify(c.content)).toEqual(c.errors);
        }
    });
    it('JSON files', () => {
        for (const c of parse.json) {
            const r = entriesOfJson(c.content);
            expect(r.entries.map((e) => [e.key, e.value, e.line]), c.content).toEqual(c.entries);
            expect(r.errors.map((e) => [e.line, e.reason]), c.content).toEqual(c.errors);
        }
    });
    it('names of keys', () => {
        for (const n of parse.names) expect(importName(n.key, n.folder, n.keepNames), JSON.stringify(n)).toBe(n.name);
    });
    it('an error carries the line and a reason, never the text of the line', () => {
        const r = parseEnv('SECRET_LOOKING_TEXT_WITHOUT_EQUALS');
        expect(JSON.stringify(r.errors)).not.toContain('SECRET_LOOKING');
    });
});

describe('import through the API', () => {
    const closers: Array<() => void> = [];
    afterEach(() => {
        for (const c of closers.splice(0).reverse()) c();
    });
    async function rig() {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-import-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir } as never);
        const audit: Array<Record<string, any>> = [];
        cli.builder.setConfigAuditStore({ log: async (e: unknown) => void audit.push(e as never), getEntries: async () => [...audit].reverse() } as never);
        const { plugin, tokens } = await protect(cli, {
            reader: ['secrets:read', 'commands:execute'],
            writer: ['secrets:read', 'secrets:write', 'commands:execute'],
            admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
        });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, token: string, body?: unknown) => {
            const r = request(cli.app)[method](`${V1}/secrets${url}`).set(bearer(token));
            return body === undefined ? r : r.send(body as object);
        };
        return { cli, tokens, call, audit, dataDir };
    }
    const ENV = 'DB_HOST=db.example.com\nDB_PASSWORD="s3cr3t-pass word"\nexport API_KEY=key-1234567890\nBROKEN LINE\n';

    it('the preview has one row per entry with its action and no value; invalid lines are rows too', async () => {
        const { cli, tokens, call } = await rig();
        await call('put', '/prod/db-host', tokens.admin, { value: 'old.example.com' }).expect(201);
        await call('put', '/prod/api-key', tokens.admin, { value: 'key-1234567890' }).expect(201);
        const res = await call('post', '/import/preview', tokens.writer, { format: 'env', content: ENV, folder: 'prod' });
        expect(res.status).toBe(200);
        expect(res.body.items).toEqual([
            { name: 'prod/db-host', originalName: 'DB_HOST', action: 'update', type: 'text', fields: [] },
            { name: 'prod/db-password', originalName: 'DB_PASSWORD', action: 'create', type: 'text', fields: [] },
            { name: 'prod/api-key', originalName: 'API_KEY', action: 'same', type: 'text', fields: [] },
            { name: '(line 4)', action: 'invalid', reason: 'not KEY=value', type: 'text', fields: [] },
        ]);
        expect(res.body.counts).toEqual({ create: 1, update: 1, same: 1, invalid: 1 });
        const text = JSON.stringify(res.body);
        for (const v of ['db.example.com', 's3cr3t-pass word', 'key-1234567890', 'old.example.com', 'BROKEN']) expect(text).not.toContain(v);
        expect(cli.builder.secrets!.getSync('prod/db-host')).toBe('old.example.com');
        expect(cli.builder.secrets!.describeSync('prod/db-password')).toBeUndefined();
    });

    it('keepNames, env, a JSON file, a name that is not valid, two keys with one name', async () => {
        const { tokens, call } = await rig();
        const kept = await call('post', '/import/preview', tokens.writer, { format: 'env', content: 'DB_PASSWORD=aaaaaaaaaa1', keepNames: true });
        expect(kept.body.items[0]).toMatchObject({ name: 'DB_PASSWORD', action: 'create' });
        const json = await call('post', '/import/preview', tokens.writer, { format: 'json', content: '{"A_B":"x1","a-b":"x2","bad name":"x3","N":5}' });
        expect(json.body.items.map((r: { name: string; action: string; reason?: string }) => [r.name, r.action, r.reason])).toEqual([
            ['a-b', 'create', undefined],
            ['a-b', 'invalid', 'the same name as another row'],
            ['bad name', 'invalid', 'not a valid secret name'],
            ['n', 'create', undefined],
        ]);
        expect((await call('post', '/import/preview', tokens.writer, { format: 'env', content: 'A=1', env: 'Nope' })).status).toBe(400);
        const unknown = await call('post', '/import/preview', tokens.writer, { format: 'env', content: 'A=1', env: 'nope' });
        expect(unknown.body.items[0]).toMatchObject({ action: 'invalid', reason: expect.stringMatching(/unknown environment/) });
        const noBase = await call('post', '/import/preview', tokens.writer, { format: 'env', content: 'A=1', env: 'prod' });
        expect(noBase.body.items[0]).toMatchObject({ name: 'a', action: 'invalid' });
        expect(noBase.body.items[0].reason).toMatch(/no secret a/);
        expect((await call('post', '/import/preview', tokens.writer, { format: 'yaml', content: 'A=1' })).status).toBe(400);
        expect((await call('post', '/import/preview', tokens.writer, { format: 'env' })).status).toBe(400);
        expect((await call('post', '/import/preview', tokens.reader, { format: 'env', content: 'A=1' })).status).toBe(403);
    });

    it('type keyvalue makes the whole file one secret, named by name (inside the folder)', async () => {
        const { cli, tokens, call } = await rig();
        const body = { format: 'env', content: 'HOST=h.example.com\nPASS=pw-123456789', type: 'keyvalue', name: 'app-config', folder: 'prod' };
        const preview = await call('post', '/import/preview', tokens.writer, body);
        expect(preview.body.items).toEqual([{ name: 'prod/app-config', action: 'create', type: 'keyvalue', fields: ['HOST', 'PASS'] }]);
        expect((await call('post', '/import/preview', tokens.writer, { ...body, name: undefined })).body.items[0]).toMatchObject({ action: 'invalid' });
        const done = await call('post', '/import', tokens.writer, { ...body, names: ['prod/app-config'] });
        expect(done.body).toMatchObject({ created: 1, updated: 0, same: 0 });
        expect(cli.builder.secrets!.getSync('prod/app-config', 'PASS')).toBe('pw-123456789');
    });

    it('import writes the chosen rows only, with the comment; update makes a new version, same writes nothing; the answer and the audit hold no value', async () => {
        const { cli, tokens, call, audit } = await rig();
        await call('put', '/prod/db-host', tokens.admin, { value: 'old.example.com' }).expect(201);
        await call('put', '/prod/api-key', tokens.admin, { value: 'key-1234567890' }).expect(201);
        const res = await call('post', '/import', tokens.writer, { format: 'env', content: ENV, folder: 'prod', names: ['prod/db-host', 'prod/db-password', 'prod/api-key'], comment: 'from the old server' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ created: 1, updated: 1, same: 1 });
        expect(res.body.items).toEqual([
            { name: 'prod/db-host', originalName: 'DB_HOST', action: 'update' },
            { name: 'prod/db-password', originalName: 'DB_PASSWORD', action: 'create' },
            { name: 'prod/api-key', originalName: 'API_KEY', action: 'same' },
        ]);
        const s = cli.builder.secrets!;
        expect(s.getSync('prod/db-host')).toBe('db.example.com');
        expect(s.getSync('prod/db-password')).toBe('s3cr3t-pass word');
        expect(s.describeSync('prod/api-key')!.version).toBe(1);
        expect(s.describeSync('prod/db-host')!.version).toBe(2);
        expect((await s.versions('prod/db-host')).items[0]).toMatchObject({ version: 2, comment: 'from the old server' });
        expect(JSON.stringify(res.body)).not.toContain('s3cr3t');
        await new Promise((r) => setTimeout(r, 30));
        expect(audit.find((a) => a.event === 'secrets.import')).toMatchObject({ actor: 'writer' });
        expect(JSON.stringify(audit)).not.toContain('s3cr3t');
        expect(JSON.stringify(audit)).not.toContain('db.example.com');
        // names left out: every create and update row
        const all = await call('post', '/import', tokens.writer, { format: 'json', content: '{"ONE":"one-value-1","TWO":"two-value-2"}', folder: 'more' });
        expect(all.body).toMatchObject({ created: 2 });
        // a chosen row that is invalid, or unknown, stops everything
        const bad = await call('post', '/import', tokens.writer, { format: 'env', content: 'OK=ok-value-123\nBAD LINE', names: ['ok', '(line 2)'] });
        expect(bad.status).toBe(400);
        expect((await call('post', '/import', tokens.writer, { format: 'env', content: 'OK=ok-value-123', names: ['nope'] })).status).toBe(400);
        expect(s.describeSync('ok')).toBeUndefined();
    });

    it('with env the values go to that environment of existing secrets', async () => {
        const { cli, tokens, call } = await rig();
        await call('put', '/db', tokens.admin, { value: 'base-value-123' }).expect(201);
        const res = await call('post', '/import', tokens.writer, { format: 'env', content: 'DB=prod-value-123', env: 'prod', names: ['db'] });
        expect(res.body).toMatchObject({ created: 1 });
        expect(cli.builder.secrets!.getSync('db@prod', undefined, true)).toBe('prod-value-123');
        expect(cli.builder.secrets!.getSync('db')).toBe('base-value-123');
    });

    it('the rules apply: where the caller may not write, or may not even read, the row is invalid and nothing is written', async () => {
        const { cli, tokens, call } = await rig();
        await call('put', '/prod/db', tokens.admin, { value: 'prod-db-value-1' }).expect(201);
        await call('put', '/-/folders/prod', tokens.admin, { rules: [{ subject: { kind: 'user', id: 'admin' }, actions: ['admin'] }] }).expect(200);
        const preview = await call('post', '/import/preview', tokens.writer, { format: 'env', content: 'DB=new-value-12345\nOTHER=x-value-123456', folder: 'prod' });
        expect(preview.body.items.map((r: { name: string; action: string }) => [r.name, r.action])).toEqual([['prod/db', 'invalid'], ['prod/other', 'invalid']]);
        expect(JSON.stringify(preview.body)).not.toMatch(/exists|already/);
        const res = await call('post', '/import', tokens.writer, { format: 'env', content: 'DB=new-value-12345', folder: 'prod', names: ['prod/db'] });
        expect(res.status).toBe(400);
        expect(cli.builder.secrets!.getSync('prod/db')).toBe('prod-db-value-1');
        expect((await call('post', '/import', tokens.admin, { format: 'env', content: 'DB=new-value-12345', folder: 'prod', names: ['prod/db'] })).body).toMatchObject({ updated: 1 });
    });

    it('content that is too large is refused', async () => {
        const { tokens, call } = await rig();
        const big = 'A=' + 'x'.repeat(5 * 1024 * 1024);
        const res = await call('post', '/import/preview', tokens.writer, { format: 'env', content: big });
        expect([400, 413]).toContain(res.status);
    });

    it('the secrets import command previews and, with --apply, writes; the file is read from the secrets-input folder', async () => {
        const { cli, tokens, dataDir } = await rig();
        fs.mkdirSync(path.join(dataDir, 'secrets-input'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'secrets-input', 'app.env'), 'DB_HOST=db.example.com\nDB_PASSWORD=pw-1234567890\n');
        const preview = JSON.parse((await runCommand(cli, 'secrets import --file app.env --format env --folder prod --json', tokens.writer)).text);
        expect(preview.items.map((r: { name: string; action: string }) => [r.name, r.action])).toEqual([['prod/db-host', 'create'], ['prod/db-password', 'create']]);
        expect(cli.builder.secrets!.describeSync('prod/db-host')).toBeUndefined();
        const applied = JSON.parse((await runCommand(cli, 'secrets import --file app.env --format env --folder prod --apply --json', tokens.writer)).text);
        expect(applied).toMatchObject({ created: 2 });
        expect(cli.builder.secrets!.getSync('prod/db-password')).toBe('pw-1234567890');
        expect((await runCommand(cli, 'secrets import --file ../x.env --format env', tokens.writer)).plain).toMatch(/inside the secrets-input/);
        expect((await runCommand(cli, 'secrets import --file app.env --format env', tokens.reader)).status).toBe(403);
    });
});
