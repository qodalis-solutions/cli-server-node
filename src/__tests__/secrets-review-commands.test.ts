/** Security review: the reveal and export commands take the limits and the audit of their routes; the options they read are declared (findings 4, 10f, 10g). */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { protect, runCommand, subPermissions } from './command-test-helpers';

const closers: Array<() => unknown> = [];
afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
});

async function rig(failAudit = false) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-review-commands-'));
    const cli = createCliServer({ dataDir, secrets: { revealRateLimit: { max: 2, windowMs: 60_000 } } } as never);
    const audit: unknown[] = [];
    const state = { fail: failAudit };
    cli.builder.setConfigAuditStore({ log: async (e: unknown) => { if (state.fail) throw new Error('audit store down'); audit.push(e); } } as never);
    const { plugin, tokens } = await protect(cli, { admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'] });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    await cli.builder.secrets!.set('app/key', 'the-secret-value-12');
    fs.mkdirSync(path.join(dataDir, 'secrets-input'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'secrets-input', 'pass.txt'), 'a-long-passphrase-123\n');
    return { cli, tokens, audit, state, dataDir };
}

describe('the reveal command (finding 4)', () => {
    it('takes a slot of the reveal limit that the routes share', async () => {
        const { cli, tokens } = await rig();
        const reveal = () => runCommand(cli, 'secrets reveal app/key --reason testing', tokens.admin);
        expect((await reveal()).exitCode).toBe(0);
        expect((await reveal()).exitCode).toBe(0);
        const third = await reveal();
        expect(third.exitCode).toBe(1);
        expect(third.text).toContain('too many reveals');
    });
    it('prints no value when the reveal cannot be audited', async () => {
        const { cli, tokens, state } = await rig();
        state.fail = true;
        const res = await runCommand(cli, 'secrets reveal app/key --reason testing', tokens.admin);
        expect(res.exitCode).toBe(1);
        expect(res.text).not.toContain('the-secret-value-12');
        expect(res.text).toContain('could not be audited');
    });
});

describe('the export command (finding 10f)', () => {
    it('writes no file when the export cannot be audited', async () => {
        const { cli, tokens, state, dataDir } = await rig();
        state.fail = true;
        const res = await runCommand(cli, 'secrets export --passphrase-file pass.txt', tokens.admin);
        expect(res.exitCode).toBe(1);
        expect(res.text).toContain('could not be audited');
        expect(fs.readdirSync(path.join(dataDir, 'secrets-input')).filter((f) => f.endsWith('.qcli'))).toEqual([]);
    });
});

describe('declared options (finding 10g)', () => {
    it('access declares --env; rules refuses one like its route', async () => {
        const { cli, tokens } = await rig();
        const declared = (name: string) => (cli.registry.findProcessor('secrets') as any).processors.find((p: any) => p.command === name).parameters.map((p: any) => p.name);
        expect(declared('access')).toContain('env');
        expect(declared('rules')).not.toContain('env');
        const res = await runCommand(cli, 'secrets rules app/key --env prod', tokens.admin);
        expect(res.exitCode).toBe(1);
        expect(res.text).toContain('rules belong to the secret');
        expect(subPermissions(cli, 'secrets')).toBeDefined();
    });
});
