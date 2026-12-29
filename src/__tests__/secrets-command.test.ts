/** The `secrets` command: each sub-command needs its route's permission and prints no value except `reveal`. */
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
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-cmd-'));
    const cli = createCliServer({ dataDir });
    const audit: Array<Record<string, unknown>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, {
        reader: ['secrets:read', 'commands:execute'],
        writer: ['secrets:read', 'secrets:write', 'commands:execute'],
        revealer: ['secrets:read', 'secrets:reveal', 'commands:execute'],
        nobody: ['commands:execute'],
    });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    return { cli, tokens, audit };
}
const VALUE = 'hunter2-hunter2';

describe('the secrets command', () => {
    it('each sub-command declares the permission of its route', async () => {
        const { cli } = await rig();
        expect(subPermissions(cli, 'secrets')).toEqual({
            list: ['secrets:read'],
            status: ['secrets:read'],
            set: ['secrets:write'],
            rm: ['secrets:write'],
            reveal: ['secrets:reveal'],
            versions: ['secrets:read'],
            restore: ['secrets:write'],
            rotate: ['secrets:write'],
            generate: ['secrets:write'],
            activity: ['secrets:read'],
            folders: ['secrets:read'],
            folder: ['secrets:read'],
            'folder-set': ['secrets:write'],
            'folder-rm': ['secrets:write'],
            'folder-rename': ['secrets:admin'],
            rules: ['secrets:read'],
            'rules-set': ['secrets:write'],
            access: ['secrets:read'],
            envs: ['secrets:read'],
            import: ['secrets:write'],
            export: ['secrets:admin'],
            'restore-file': ['secrets:admin'],
            migrate: ['secrets:admin'],
            rekey: ['secrets:admin'],
            mounts: ['secrets:read'],
            'mount-backends': ['secrets:read'],
            'mount-add': ['secrets:admin'],
            'mount-test': ['secrets:admin'],
            'mount-refresh': ['secrets:admin'],
            'mount-rm': ['secrets:admin'],
        });
    });

    it('refuses callers without the permission', async () => {
        const { cli, tokens } = await rig();
        expect((await runCommand(cli, 'secrets list', tokens.nobody)).status).toBe(403);
        expect((await runCommand(cli, 'secrets set a --value x', tokens.reader)).status).toBe(403);
        expect((await runCommand(cli, 'secrets reveal a --reason because', tokens.writer)).status).toBe(403);
        expect((await runCommand(cli, 'secrets rekey', tokens.revealer)).status).toBe(403);
        expect((await runCommand(cli, 'secrets migrate', tokens.writer)).status).toBe(403);
        expect(cli.builder.secrets!.getSync('a')).toBeUndefined();
    });

    it('set --value stores it and prints no value; list and status print none either', async () => {
        const { cli, tokens, audit } = await rig();
        const set = await runCommand(cli, `secrets set db:password --value ${VALUE} --description "the db"`, tokens.writer);
        expect(set.text).toContain('Created db:password');
        expect(set.text).not.toContain(VALUE);
        expect(cli.builder.secrets!.getSync('db:password')).toBe(VALUE);
        const list = await runCommand(cli, 'secrets list', tokens.reader);
        expect(list.text).toContain('db:password');
        expect(list.text).not.toContain(VALUE);
        const status = await runCommand(cli, 'secrets status', tokens.reader);
        expect(status.text).toContain('generated');
        expect(status.text).not.toContain(VALUE);
        expect((await runCommand(cli, 'secrets', tokens.reader)).text).toContain('Key source');
        const denied = await runCommand(cli, 'secrets', tokens.nobody);
        expect(denied.text).toContain('forbidden: missing permission secrets:read');
        expect(denied.exitCode).toBe(1);
        await new Promise((r) => setTimeout(r, 20));
        expect(audit.some((e) => e.event === 'secrets.create' && e.details === 'db:password' && e.actor === 'writer')).toBe(true);
        expect(JSON.stringify(audit)).not.toContain(VALUE);
    });

    it('set without --value asks for it with a password prompt when the terminal can; otherwise it says so', async () => {
        const { cli, tokens } = await rig();
        const noTty = await runCommand(cli, 'secrets set k', tokens.writer);
        expect(noTty.text).toContain('--value');
        expect(cli.builder.secrets!.getSync('k')).toBeUndefined();
        const asked = await runInteractive(cli, 'secrets set k --description "from a prompt"', () => ({ value: VALUE }));
        expect(asked.prompts.map((p) => p.kind)).toEqual(['password']);
        expect(asked.exitCode).toBe(0);
        expect(asked.plain).not.toContain(VALUE);
        expect(cli.builder.secrets!.getSync('k')).toBe(VALUE);
        const cancelled = await runInteractive(cli, 'secrets set j', () => ({ cancelled: true }));
        expect(cancelled.exitCode).toBe(1);
        expect(cli.builder.secrets!.getSync('j')).toBeUndefined();
    });

    it('reveal needs --reason and prints the value; rm deletes', async () => {
        const { cli, tokens, audit } = await rig();
        await cli.builder.secrets!.set('tok', VALUE);
        const noReason = await runCommand(cli, 'secrets reveal tok', tokens.revealer);
        expect(noReason.text).toContain('--reason');
        expect(noReason.text).not.toContain(VALUE);
        const ok = await runCommand(cli, 'secrets reveal tok --reason "support case"', tokens.revealer);
        expect(ok.text).toContain(VALUE);
        await new Promise((r) => setTimeout(r, 20));
        expect(audit.find((e) => e.event === 'secrets.reveal')).toMatchObject({ details: 'tok: support case', actor: 'revealer' });
        const rm = await runCommand(cli, 'secrets rm tok', tokens.writer);
        expect(rm.text).toContain('Deleted tok');
        expect(cli.builder.secrets!.getSync('tok')).toBeUndefined();
        expect((await runCommand(cli, 'secrets rm tok', tokens.writer)).text).toContain('no secret tok');
    });

    it('managed secrets cannot be set or removed; rekey and migrate run for root', async () => {
        const { cli, tokens } = await rig();
        await cli.builder.secrets!.set('config:p:s:k', VALUE, { managed: true });
        expect((await runCommand(cli, 'secrets rm config:p:s:k', tokens.writer)).text).toContain('managed');
        expect((await runCommand(cli, 'secrets set config:p:s:k --value x', tokens.writer)).text).toContain('managed');
        expect(cli.builder.secrets!.getSync('config:p:s:k')).toBe(VALUE);
        expect((await runCommand(cli, 'secrets rekey', tokens.root)).text).toContain('0 secret(s) re-wrapped');
        expect((await runCommand(cli, 'secrets migrate', tokens.root)).text).toContain('0 setting(s) moved');
        expect(cli.registry.findProcessor('secrets')).toBeTruthy();
    });
});
