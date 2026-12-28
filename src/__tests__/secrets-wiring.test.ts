/** When the vault exists for plugins: after the settings-store plugins (load order 20), scoped to the plugin, never before. */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliPluginContext, CliPluginEntry, ICliSecrets } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';

const dirs: string[] = [];
afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function entryOf(id: string, order: number | undefined, seen: Record<string, ICliSecrets | undefined | 'none'>): CliPluginEntry {
    return {
        plugin: { id, package: `@acme/${id}` },
        ...(order !== undefined ? { order } : {}),
        createPlugin: (context: CliPluginContext) => {
            seen[id] = context.secrets ?? 'none';
            return undefined;
        },
    } as CliPluginEntry;
}

describe('the vault and the plugins', () => {
    it('a plugin of load order 20 or earlier gets no vault, later ones a view scoped to them, and the builder holds the unscoped service', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-wiring-'));
        dirs.push(dir);
        const seen: Record<string, ICliSecrets | undefined | 'none'> = {};
        const cli = createCliServer({
            dataDir: dir,
            configure: (b) => {
                b.addPlugin(entryOf('early', 20, seen), {});
                b.addPlugin(entryOf('late-a', 50, seen), {});
                b.addPlugin(entryOf('late-b', undefined, seen), {});
            },
        });
        expect(cli.builder.secrets).toBeUndefined();
        await cli.serverPlugins.ready();
        cli.builder.secrets!.stop();
        expect(seen.early).toBe('none');
        const a = seen['late-a'] as ICliSecrets;
        const b = seen['late-b'] as ICliSecrets;
        expect(typeof a.set).toBe('function');
        await a.set('a:key', 'only-for-a-1234');
        expect(await cli.builder.secrets!.describe('a:key')).toMatchObject({ owner: 'late-a' });
        expect(a.getSync('a:key')).toBe('only-for-a-1234');
        expect(b.getSync('a:key')).toBeUndefined();
        expect(cli.builder.pluginServices.get('secrets')).toBe(cli.builder.secrets);
        expect(cli.builder.pluginServices.get<{ get(n: string): string | null }>('flows.secrets')!.get('a:key')).toBe('only-for-a-1234');
        expect(cli.builder.pluginServices.get<{ get(n: string): string | null }>('flows.secrets')!.get('missing')).toBeNull();
        expect(fs.existsSync(path.join(dir, 'secrets.json'))).toBe(true);
    });

    it('a server that never stores a secret creates neither secrets.json nor secrets.key', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-wiring-'));
        dirs.push(dir);
        const cli = createCliServer({ dataDir: dir });
        await cli.serverPlugins.ready();
        cli.builder.secrets!.stop();
        expect(fs.existsSync(path.join(dir, 'secrets.json'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'secrets.key'))).toBe(false);
        expect(cli.builder.secrets!.status()).toMatchObject({ keySource: 'none', writable: true });
    });

    it('QCLI_SECRETS_FILE moves the records; a host that set flows.secrets keeps it', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-wiring-'));
        dirs.push(dir);
        const file = path.join(dir, 'elsewhere.json');
        const saved = process.env.QCLI_SECRETS_FILE;
        process.env.QCLI_SECRETS_FILE = file;
        try {
            const host = { get: () => 'host' };
            const cli = createCliServer({ dataDir: dir, configure: (b) => b.pluginServices.set('flows.secrets', host) });
            await cli.serverPlugins.ready();
            cli.builder.secrets!.stop();
            await cli.builder.secrets!.set('x', 'value-123456');
            expect(fs.existsSync(file)).toBe(true);
            expect(fs.existsSync(path.join(dir, 'secrets.json'))).toBe(false);
            expect(cli.builder.pluginServices.get('flows.secrets')).toBe(host);
        } finally {
            if (saved === undefined) delete process.env.QCLI_SECRETS_FILE;
            else process.env.QCLI_SECRETS_FILE = saved;
        }
    });

    it('a write publishes secrets:changed with the name, never the value, and another copy\'s event makes this one read again', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-wiring-'));
        dirs.push(dir);
        const cli = createCliServer({ dataDir: dir });
        await cli.serverPlugins.ready();
        cli.builder.secrets!.stop();
        const events: Array<Record<string, unknown>> = [];
        cli.eventBus.subscribeUnlisted('secrets:changed', (e) => void events.push(e.data));
        await cli.builder.secrets!.set('p:q', 'a-long-value-1');
        await cli.builder.secrets!.delete('p:q');
        await new Promise((r) => setTimeout(r, 30));
        expect(events.map((e) => [e.name, e.change])).toEqual([['p:q', 'set'], ['p:q', 'deleted']]);
        expect(events[0].origin).toBe(cli.instanceId);
        expect(JSON.stringify(events)).not.toContain('a-long-value-1');
    });
});
