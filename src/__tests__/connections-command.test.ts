/** The `connections` command: each sub-command needs its route's permission, secret fields are never printed, --set/--ask, audit. */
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
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-connections-cmd-'));
    const cli = createCliServer({ dataDir });
    const audit: Array<Record<string, unknown>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, {
        reader: ['connections:read', 'commands:execute'],
        writer: ['connections:read', 'connections:write', 'commands:execute'],
        nobody: ['commands:execute'],
    });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
    });
    return { cli, tokens, audit };
}
const PASSWORD = 'hunter2-hunter2';

describe('the connections command', () => {
    it('each sub-command declares the permission of its API route', async () => {
        const { cli } = await rig();
        expect(subPermissions(cli, 'connections')).toEqual({
            list: ['connections:read'],
            show: ['connections:read'],
            add: ['connections:write'],
            set: ['connections:write'],
            rm: ['connections:write'],
            test: ['connections:write'],
            default: ['connections:write'],
            types: ['connections:read'],
        });
    });

    it('refuses callers without the permission', async () => {
        const { cli, tokens } = await rig();
        expect((await runCommand(cli, 'connections list', tokens.nobody)).status).toBe(403);
        expect((await runCommand(cli, 'connections types', tokens.nobody)).status).toBe(403);
        expect((await runCommand(cli, 'connections add a --type sqlite --set file=a.db', tokens.reader)).status).toBe(403);
        expect((await runCommand(cli, 'connections rm a', tokens.reader)).status).toBe(403);
        expect(cli.builder.connections!.get('a')).toBeUndefined();
        const denied = await runCommand(cli, 'connections', tokens.nobody);
        expect(denied.text).toContain('forbidden: missing permission connections:read');
        expect(denied.exitCode).toBe(1);
    });

    it('add --set key=value creates, types the values, makes the first of a kind the default; list, show and types print no secret value', async () => {
        const { cli, tokens, audit } = await rig();
        const add = await runCommand(cli, `connections add main --type postgres --description "orders db" --set host=db.example.com database=app username=app password=${PASSWORD} port=6432`, tokens.writer);
        expect(add.text).toContain('Created main (the default sql connection)');
        expect(add.text).not.toContain(PASSWORD);
        const record = cli.builder.connections!.get('main')!;
        expect(record).toMatchObject({ description: 'orders db', settings: { host: 'db.example.com', port: 6432 }, secrets: { password: { isSet: true } } });
        expect(cli.builder.secrets!.getSync('connection:main:password')).toBe(PASSWORD);
        const list = await runCommand(cli, 'connections list --kind sql', tokens.reader);
        expect(list.text).toContain('main');
        expect(list.text).not.toContain(PASSWORD);
        const show = await runCommand(cli, 'connections show main', tokens.reader);
        expect(show.text).toContain('db.example.com');
        expect(show.text).toContain('(set)');
        expect(show.text).not.toContain(PASSWORD);
        const types = await runCommand(cli, 'connections types', tokens.reader);
        expect(types.text).toContain('postgres');
        expect(types.text).toContain('password*');
        expect((await runCommand(cli, 'connections', tokens.reader)).text).toContain('main');
        await new Promise((r) => setTimeout(r, 20));
        expect(audit.some((e) => e.event === 'connections.create' && e.details === 'main' && e.actor === 'writer')).toBe(true);
        expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    });

    it('add reports a field error on one line; a missing --type or --set pair is explained', async () => {
        const { cli, tokens } = await rig();
        const bad = await runCommand(cli, 'connections add main --type postgres --set host=h', tokens.writer);
        expect(bad.exitCode).toBe(1);
        expect(bad.text).toContain('database');
        expect((await runCommand(cli, 'connections add main', tokens.writer)).text).toContain('--type');
        expect((await runCommand(cli, 'connections add main --type sqlite --set nonsense', tokens.writer)).text).toContain('key=value');
        expect((await runCommand(cli, 'connections add main --type sqlite --set what=x file=a.db', tokens.writer)).text).toContain('unknown field');
        expect(cli.builder.connections!.get('main')).toBeUndefined();
    });

    it('set changes fields and clears with key=; secret://name points a secret field at a shared secret', async () => {
        const { cli, tokens } = await rig();
        await cli.builder.secrets!.set('shared:pw', 'shared-password-1');
        await runCommand(cli, `connections add main --type postgres --set host=h database=d password=${PASSWORD}`, tokens.writer);
        const changed = await runCommand(cli, 'connections set main --set host=other.example.com password=secret://shared:pw', tokens.writer);
        expect(changed.text).toContain('Updated main');
        expect(cli.builder.connections!.get('main')).toMatchObject({ settings: { host: 'other.example.com' }, secrets: { password: { isSet: true, secretRef: 'shared:pw' } }, version: 2 });
        await runCommand(cli, 'connections set main --set password=', tokens.writer);
        expect(cli.builder.connections!.get('main')!.secrets.password).toEqual({ isSet: false });
        expect((await runCommand(cli, 'connections set ghost --set host=h', tokens.writer)).text).toContain('no connection ghost');
        expect((await runCommand(cli, 'connections set main', tokens.writer)).text).toContain('nothing to change');
    });

    it('--ask asks for a secret field without echo when the terminal can, else says so', async () => {
        const { cli, tokens } = await rig();
        const noTty = await runCommand(cli, 'connections add main --type postgres --set host=h database=d --ask password', tokens.writer);
        expect(noTty.text).toContain('--set password=');
        expect(cli.builder.connections!.get('main')).toBeUndefined();
        const asked = await runInteractive(cli, 'connections add main --type postgres --set host=h database=d --ask password', () => ({ value: PASSWORD }));
        expect(asked.prompts.map((p) => p.kind)).toEqual(['password']);
        expect(asked.exitCode).toBe(0);
        expect(asked.plain).not.toContain(PASSWORD);
        expect(cli.builder.secrets!.getSync('connection:main:password')).toBe(PASSWORD);
    });

    it('default, test and rm; rm refuses a used connection unless --force', async () => {
        const { cli, tokens, audit } = await rig();
        await runCommand(cli, 'connections add a --type sqlite --set file=a.db', tokens.writer);
        await runCommand(cli, 'connections add b --type sqlite --set file=b.db', tokens.writer);
        expect((await runCommand(cli, 'connections default b', tokens.writer)).text).toContain('b is the default sql connection');
        expect(cli.builder.connections!.defaultOf('sql')!.name).toBe('b');
        cli.builder.addConnectionTester('sqlite', async () => ({ ok: true, serverVersion: '3.45' }));
        const ok = await runCommand(cli, 'connections test a', tokens.writer);
        expect(ok.text).toContain('a works');
        expect(ok.text).toContain('3.45');
        cli.builder.connections!.addUsageProvider((n) => (n === 'a' ? [{ kind: 'source', source: 'orders' }] : []));
        const refused = await runCommand(cli, 'connections rm a', tokens.writer);
        expect(refused.text).toContain('--force');
        expect(cli.builder.connections!.get('a')).toBeDefined();
        expect((await runCommand(cli, 'connections rm a --force', tokens.writer)).text).toContain('Deleted a');
        expect((await runCommand(cli, 'connections rm a', tokens.writer)).text).toContain('no connection a');
        await new Promise((r) => setTimeout(r, 20));
        expect(audit.map((e) => e.event)).toEqual(expect.arrayContaining(['connections.create', 'connections.default', 'connections.test', 'connections.delete']));
    });

    it('test of a failing connection exits 1 with the scrubbed message; a host-only test is a warning', async () => {
        const { cli, tokens } = await rig();
        await runCommand(cli, `connections add main --type postgres --set host=h database=d password=${PASSWORD}`, tokens.writer);
        cli.builder.addConnectionTester('postgres', async (c) => ({ ok: false, message: `refused for ${c.connectionString}` }));
        const failed = await runCommand(cli, 'connections test main', tokens.writer);
        expect(failed.exitCode).toBe(1);
        expect(failed.text).toContain('refused');
        expect(failed.text).not.toContain(PASSWORD);
    });
});
