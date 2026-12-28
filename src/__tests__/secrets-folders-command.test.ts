/** The commands of folders, rules, access and environments: each needs its route's permission, answers `--json` as the API does, and goes through the rules of the vault. */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { protect, runCommand, subPermissions } from './command-test-helpers';

const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-folders-cmd-'));
    const cli = createCliServer({ dataDir });
    const audit: Array<Record<string, any>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, {
        reader: ['secrets:read', 'commands:execute'],
        writer: ['secrets:read', 'secrets:write', 'commands:execute'],
        ruler: ['secrets:read', 'secrets:write', 'commands:execute'],
        admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'],
        nobody: ['commands:execute'],
    });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    return { cli, tokens, audit, dataDir };
}
const json = (r: { text: string }) => JSON.parse(r.text);

describe('the folder, rules, access and env commands', () => {
    it('each declares the permission of its route', async () => {
        const { cli } = await rig();
        expect(subPermissions(cli, 'secrets')).toMatchObject({
            folders: ['secrets:read'],
            folder: ['secrets:read'],
            'folder-set': ['secrets:write'],
            'folder-rm': ['secrets:write'],
            'folder-rename': ['secrets:admin'],
            rules: ['secrets:read'],
            'rules-set': ['secrets:write'],
            access: ['secrets:read'],
            envs: ['secrets:read'],
        });
    });

    it('folder makes and shows a folder, folders lists them, folder-rm deletes an empty one, folder-rename moves one (admin)', async () => {
        const { cli, tokens, audit } = await rig();
        expect((await runCommand(cli, 'secrets folder-set ops/tools --description Tools --json', tokens.writer)).status).toBe(200);
        expect(json(await runCommand(cli, 'secrets folder ops/tools --json', tokens.reader))).toMatchObject({ path: 'ops/tools', description: 'Tools', rules: [], inherit: true, count: 0, explicit: true });
        await runCommand(cli, 'secrets set ops/tools/key --value tool-key-value-1', tokens.writer);
        const folders = json(await runCommand(cli, 'secrets folders --json', tokens.reader));
        expect(folders.map((f: { path: string; count: number }) => [f.path, f.count]).filter(([p]: [string]) => !p.startsWith('$'))).toEqual([['ops', 1], ['ops/tools', 1]]);
        expect((await runCommand(cli, 'secrets folder-rm ops/tools', tokens.writer)).plain).toMatch(/still holds/);
        expect((await runCommand(cli, 'secrets folder-rename ops/tools --to utils', tokens.writer)).status).toBe(403);
        const renamed = await runCommand(cli, 'secrets folder-rename ops/tools --to utils --json', tokens.admin);
        expect(json(renamed)).toMatchObject({ renamed: 1, from: 'ops/tools', to: 'utils' });
        expect(cli.builder.secrets!.getSync('utils/key')).toBe('tool-key-value-1');
        await runCommand(cli, 'secrets rm utils/key', tokens.writer);
        expect((await runCommand(cli, 'secrets folder-rm utils', tokens.writer)).plain).toMatch(/Deleted/);
        expect(audit.map((a) => a.event)).toEqual(expect.arrayContaining(['secrets.folder.put', 'secrets.folder.rename', 'secrets.folder.delete']));
        expect(JSON.stringify(audit)).not.toContain('tool-key-value-1');
    });

    it('rules sets the rules of a secret (admin right needed), shows them, access answers who may do what', async () => {
        const { cli, tokens } = await rig();
        await runCommand(cli, 'secrets set prod/db --value prod-db-value-1', tokens.writer);
        // writer holds secrets:write only: no rule edit without secrets:admin or the admin action
        expect((await runCommand(cli, 'secrets rules-set prod/db --rule user:ann=read,write', tokens.writer)).plain).toMatch(/admin/);
        const set = await runCommand(cli, 'secrets rules-set prod/db --rule "user:ann=read,write;group:dev=read" --json', tokens.admin);
        expect(set.status).toBe(200);
        const shown = json(await runCommand(cli, 'secrets rules prod/db --json', tokens.admin));
        expect(shown.rules).toEqual([
            { subject: { kind: 'user', id: 'ann' }, actions: ['read', 'write'], source: { kind: 'secret', path: 'prod/db' } },
            { subject: { kind: 'group', id: 'dev' }, actions: ['read'], source: { kind: 'secret', path: 'prod/db' } },
        ]);
        expect(json(await runCommand(cli, 'secrets access prod/db --check user:ann --action write --json', tokens.admin))).toMatchObject({ allowed: true, reason: 'rule' });
        expect(json(await runCommand(cli, 'secrets access prod/db --check user:bob --action read --json', tokens.admin))).toMatchObject({ allowed: false });
        expect((await runCommand(cli, 'secrets access prod/db --check nonsense', tokens.admin)).plain).toMatch(/kind:id/);
        expect((await runCommand(cli, 'secrets rules-set prod/db --clear --no-inherit --json', tokens.admin)).status).toBe(200);
        expect(json(await runCommand(cli, 'secrets rules prod/db --json', tokens.admin))).toMatchObject({ inherit: false, rules: [] });
        expect((await runCommand(cli, 'secrets rules-set prod/db --rule robot:x=read', tokens.admin)).plain).toMatch(/kind/);
    });

    it('a secret the caller may not read is not found by any command', async () => {
        const { cli, tokens } = await rig();
        await runCommand(cli, 'secrets set prod/db --value prod-db-value-1', tokens.admin);
        await runCommand(cli, 'secrets folder-set prod --rule user:admin=admin', tokens.admin);
        await runCommand(cli, 'secrets folder-set prod --rule user:admin=admin --json', tokens.admin);
        expect((await runCommand(cli, 'secrets rules prod/db --json', tokens.reader)).plain).toMatch(/no secret/);
        expect((await runCommand(cli, 'secrets versions prod/db', tokens.reader)).plain).toMatch(/no secret|not found/i);
        expect(json(await runCommand(cli, 'secrets list --json', tokens.reader)).total).toBe(0);
        expect(json(await runCommand(cli, 'secrets list --json', tokens.admin)).total).toBe(1);
    });

    it('envs shows the environment of the server and the known ones; --env works on set, reveal, versions, rm and list', async () => {
        const { cli, tokens } = await rig();
        expect(json(await runCommand(cli, 'secrets envs --json', tokens.reader))).toEqual({ environment: null, environments: ['dev', 'staging', 'prod'] });
        await runCommand(cli, 'secrets set db --value base-value-1111', tokens.writer);
        expect((await runCommand(cli, 'secrets set db --env prod --value prod-value-1111', tokens.writer)).status).toBe(200);
        expect((await runCommand(cli, 'secrets set db --env nope --value x-value-123456', tokens.writer)).plain).toMatch(/unknown environment/);
        expect((await runCommand(cli, 'secrets set db --env Bad --value x-value-123456', tokens.writer)).plain).toMatch(/environment name/);
        expect((await runCommand(cli, 'secrets reveal db --env prod --reason testing --json', tokens.admin)).text).toContain('prod-value-1111');
        expect((await runCommand(cli, 'secrets reveal db --reason testing --json', tokens.admin)).text).toContain('base-value-1111');
        expect(json(await runCommand(cli, 'secrets list --env prod --json', tokens.reader)).items.map((i: { name: string; environment: string }) => [i.name, i.environment])).toEqual([['db', 'prod']]);
        expect(json(await runCommand(cli, 'secrets versions db --env prod --json', tokens.reader)).total).toBe(1);
        expect((await runCommand(cli, 'secrets rm db --env prod', tokens.writer)).plain).toMatch(/Deleted/);
        expect(cli.builder.secrets!.describeSync('db')!.environments).toEqual([]);
    });
});
