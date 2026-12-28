/** The `secrets` command, second round (first part): paths, `--type`, `--field`, `--file`, `versions`, `restore`, `reveal --field`, `--json`. */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { protect, runCommand, runInteractive, subPermissions } from './command-test-helpers';

const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-cmd2-'));
    const cli = createCliServer({ dataDir });
    const audit: Array<Record<string, unknown>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, {
        reader: ['secrets:read', 'commands:execute'],
        writer: ['secrets:read', 'secrets:write', 'commands:execute'],
        revealer: ['secrets:read', 'secrets:reveal', 'commands:execute'],
        admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
    });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    return { cli, tokens, audit, dataDir };
}
const VALUE = 'hunter2-hunter2';

describe('the secrets command: types, versions and restore', () => {
    it('declares the permission of each new sub-command', async () => {
        const { cli } = await rig();
        expect(subPermissions(cli, 'secrets')).toMatchObject({ versions: ['secrets:read'], restore: ['secrets:write'], reveal: ['secrets:reveal'], set: ['secrets:write'] });
    });

    it('set takes a path name, --type and --field names; each field is asked without echo, none comes from an argument', async () => {
        const { cli } = await rig();
        const asked = await runInteractive(cli, 'secrets set prod/db --type login --field username,password --description "main db"', (p) => ({ value: p.message.includes('password') ? VALUE : 'ann' }));
        expect(asked.exitCode).toBe(0);
        expect(asked.prompts).toHaveLength(2);
        expect(asked.prompts.every((p) => p.kind === 'password')).toBe(true);
        expect(asked.plain).not.toContain(VALUE);
        expect(cli.builder.secrets!.getSync('prod/db')).toBe(VALUE);
        expect(cli.builder.secrets!.getSync('prod/db', 'username')).toBe('ann');
        expect(await cli.builder.secrets!.describe('prod/db')).toMatchObject({ type: 'login', fields: ['username', 'password'], description: 'main db' });
        // a field that is asked for again on an existing secret changes only that field
        const again = await runInteractive(cli, 'secrets set prod/db --field password', () => ({ value: `${VALUE}-2` }));
        expect(again.exitCode).toBe(0);
        expect(cli.builder.secrets!.getSync('prod/db', 'username')).toBe('ann');
        expect(cli.builder.secrets!.getSync('prod/db')).toBe(`${VALUE}-2`);
        // a terminal that cannot ask is told how to give the value
        const { cli: other, tokens } = await rig();
        const noTty = await runCommand(other, 'secrets set prod/db --type login --field password', tokens.writer);
        expect(noTty.exitCode).toBe(1);
        expect(noTty.text).toContain('--field password=@');
        expect(other.builder.secrets!.getSync('prod/db')).toBeUndefined();
    });

    it('--file and --field name=@file read from <dataDir>/secrets-input, nowhere else', async () => {
        const { cli, tokens, dataDir } = await rig();
        const input = path.join(dataDir, 'secrets-input');
        fs.mkdirSync(input, { recursive: true });
        fs.writeFileSync(path.join(input, 'token.txt'), 'file-token-value\n');
        fs.writeFileSync(path.join(input, 'doc.json'), '{"smtp":{"user":"u"}}');
        fs.writeFileSync(path.join(input, 'blob.bin'), Buffer.from('hello'));
        fs.writeFileSync(path.join(dataDir, 'outside.txt'), 'outside');
        const run = (line: string) => runCommand(cli, line, tokens.writer);
        expect((await run('secrets set tok --file token.txt')).exitCode).toBe(0);
        expect(cli.builder.secrets!.getSync('tok')).toBe('file-token-value\n');
        expect((await run('secrets set cfg/app --type json --file doc.json')).exitCode).toBe(0);
        expect(cli.builder.secrets!.resolveSync('secret://cfg/app#smtp.user')).toBe('u');
        expect((await run('secrets set blobs/b --type file --file blob.bin')).exitCode).toBe(0);
        expect(await cli.builder.secrets!.describe('blobs/b')).toMatchObject({ type: 'file', file: { fileName: 'blob.bin', size: 5 } });
        expect((await run('secrets set l --type login --field password=@token.txt,username=@doc.json')).exitCode).toBe(0);
        for (const bad of ['../outside.txt', '/etc/passwd', 'sub/../../outside.txt', 'missing.txt']) {
            const r = await run(`secrets set bad --file ${bad}`);
            expect(r.exitCode, bad).toBe(1);
            expect(r.text).not.toContain('outside');
            expect(cli.builder.secrets!.getSync('bad')).toBeUndefined();
        }
    });

    it('list takes --folder and --type and --json; versions and restore work and print no value', async () => {
        const { cli, tokens, audit } = await rig();
        const s = cli.builder.secrets!;
        await s.put('prod/db', { type: 'login', fields: { username: 'ann', password: VALUE }, by: 'seed' });
        await s.put('prod/db', { fields: { password: `${VALUE}-2` }, by: 'seed' });
        await s.set('root-secret', 'another-value-1');
        const list = await runCommand(cli, 'secrets list --folder prod --json', tokens.reader);
        const parsed = JSON.parse(list.text);
        expect(parsed.total).toBe(1);
        expect(parsed.items[0]).toMatchObject({ name: 'prod/db', type: 'login', fields: ['username', 'password'] });
        expect(list.text).not.toContain(VALUE);
        expect((await runCommand(cli, 'secrets list --type text --json', tokens.reader)).text).toContain('root-secret');
        const table = await runCommand(cli, 'secrets list', tokens.reader);
        expect(table.text).toContain('prod/db');
        expect(table.text).not.toContain(VALUE);
        const versions = await runCommand(cli, 'secrets versions prod/db --json', tokens.reader);
        expect(JSON.parse(versions.text).items.map((v: { version: number }) => v.version)).toEqual([2, 1]);
        expect(versions.text).not.toContain(VALUE);
        expect((await runCommand(cli, 'secrets versions prod/db', tokens.reader)).text).toContain('changed');
        expect((await runCommand(cli, 'secrets versions missing', tokens.reader)).exitCode).toBe(1);
        expect((await runCommand(cli, 'secrets restore prod/db --version 1', tokens.reader)).status).toBe(403);
        const restored = await runCommand(cli, 'secrets restore prod/db --version 1 --json', tokens.writer);
        expect(restored.exitCode).toBe(0);
        expect(JSON.parse(restored.text)).toMatchObject({ name: 'prod/db', version: 3 });
        expect(s.getSync('prod/db')).toBe(VALUE);
        expect((await runCommand(cli, 'secrets restore prod/db --version 99', tokens.writer)).exitCode).toBe(1);
        expect((await runCommand(cli, 'secrets restore prod/db', tokens.writer)).exitCode).toBe(1);
        await new Promise((r) => setTimeout(r, 20));
        expect(audit.some((e) => e.event === 'secrets.restore' && String(e.details).startsWith('prod/db'))).toBe(true);
        expect(JSON.stringify(audit)).not.toContain(VALUE);
    });

    it('reveal takes --field, needs a reason, prints only that value, is audited; show --json is metadata only', async () => {
        const { cli, tokens, audit } = await rig();
        await cli.builder.secrets!.put('prod/db', { type: 'login', fields: { username: 'ann', password: VALUE } });
        const field = await runCommand(cli, 'secrets reveal prod/db --field username --reason "support case"', tokens.revealer);
        expect(field.text).toContain('ann');
        expect(field.text).not.toContain(VALUE);
        const whole = await runCommand(cli, 'secrets reveal prod/db --reason "support case"', tokens.revealer);
        expect(whole.text).toContain(VALUE);
        const json = await runCommand(cli, 'secrets reveal prod/db --field password --reason "support case" --json', tokens.revealer);
        expect(JSON.parse(json.text)).toEqual({ value: VALUE });
        expect((await runCommand(cli, 'secrets reveal prod/db --field nope --reason "support case"', tokens.revealer)).exitCode).toBe(1);
        await new Promise((r) => setTimeout(r, 20));
        expect(audit.filter((e) => e.event === 'secrets.reveal').length).toBe(3);
        expect(JSON.stringify(audit)).not.toContain(VALUE);
        const status = await runCommand(cli, 'secrets status --json', tokens.reader);
        expect(JSON.parse(status.text)).toMatchObject({ backend: 'file', writable: true });
    });
});
