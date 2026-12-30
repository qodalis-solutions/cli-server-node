/**
 * The setup wizard's kept answers (`<dataDir>/server-plugins/setup-answers.json`): applied inside the plugin's
 * `context.settings(...)` when it first loads (through the config service, so validation and secret handling hold), a typed
 * secret moved out of its `setup:<id>:<key>` vault entry, rejected, unclaimed and ambiguous answers dropped, early plugins
 * taking none.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createQdServer, QdServerResult } from '../create-qd-server';
import { QdSetupAnswers } from '../server-plugins/qd-setup-answers';
import { runCommand } from './command-test-helpers';

const PKG = '@acme/server-plugin-probe';
const dirs: string[] = [];
const servers: QdServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
        s.builder.secrets?.stop();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const dataDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'qd-setup-'));
    dirs.push(dir);
    return dir;
};

/** A package whose entry asks for two sections of settings and a command that prints the values. */
function writeProbe(dir: string, qodalis: Record<string, unknown> = {}, entry?: string): void {
    const root = join(dir, 'server-plugins', 'node_modules', PKG);
    mkdirSync(join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: PKG, version: '1.0.0', qodalis: { kind: 'server', plugin: 'probe', entry: './lib/plugin.js', ...qodalis } }));
    writeFileSync(
        join(root, 'lib', 'plugin.js'),
        entry ??
            `exports.createPlugin = async (context) => {
    const main = await context.settings({
        sections: [
            { id: 'main', title: 'Main', settings: [
                { key: 'region', type: 'string', default: '', required: true, validation: { pattern: '^[a-z]{2}$' } },
                { key: 'days', type: 'number', default: 1, validation: { min: 1, max: 9 } },
                { key: 'apiKey', type: 'secret', default: null },
            ] },
            { id: 'other', title: 'Other', settings: [ { key: 'color', type: 'string', default: 'red' } ] },
        ],
    });
    if (!main.value('main', 'region')) return context.needsConfiguration(['main.region']);
    return { name: 'probe', version: '1.0.0', description: 'p', author: { name: 'a' }, processors: [ {
        command: 'probe', description: 'values',
        handleAsync: async () => JSON.stringify({ region: main.value('main', 'region'), days: main.value('main', 'days'), color: main.value('other', 'color'), key: await context.secrets.resolve(String(main.value('main', 'apiKey') ?? '')) }),
    } ] };
};
`,
    );
    mkdirSync(join(dir, 'server-plugins'), { recursive: true });
    writeFileSync(
        join(dir, 'server-plugins', 'installed.json'),
        JSON.stringify({ plugins: [{ name: 'probe', package: PKG, version: '1.0.0', integrity: 'sha512-test', installedAt: '2026-12-30T10:00:00.000Z', installedBy: 'admin' }] }),
    );
}

const answersFile = (dir: string): string => join(dir, 'server-plugins', 'setup-answers.json');
const keep = (dir: string, answers: Record<string, unknown>): Promise<void> => new QdSetupAnswers(join(dir, 'server-plugins')).put('probe', answers as never);

async function start(dir: string): Promise<QdServerResult> {
    const cli = createQdServer({ dataDir: dir, allowAnonymousAdmin: true });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

describe('kept setup answers: the file', () => {
    it('is written atomically with mode 0600, merges per plugin and goes away when empty', async () => {
        const dir = dataDir();
        const answers = new QdSetupAnswers(join(dir, 'server-plugins'));
        await answers.put('a', { x: { value: 1 }, y: { secretRef: 'shared' } });
        await answers.put('a', { x: null, z: { secret: 'setup:a:z' } });
        await answers.put('b', { k: { value: 'v' } });
        expect(answers.get('a')).toEqual({ y: { secretRef: 'shared' }, z: { secret: 'setup:a:z' } });
        expect((statSync(answersFile(dir)).mode & 0o777).toString(8)).toBe('600');
        const text = readFileSync(answersFile(dir), 'utf8');
        expect(text).not.toContain('value-of-a-secret');
        await answers.delete('a');
        await answers.delete('b');
        expect(existsSync(answersFile(dir))).toBe(false);
    });
});

describe('kept setup answers: applied when the plugin loads', () => {
    it('writes the answers for the keys it declares, in any section, and removes them from the file', async () => {
        const dir = dataDir();
        writeProbe(dir);
        await keep(dir, { region: { value: 'eu' }, days: { value: 5 }, color: { value: 'blue' } });
        const cli = await start(dir);
        expect(cli.serverPlugins.states()[0]).toMatchObject({ name: 'probe', status: 'loaded' });
        expect(JSON.parse((await runCommand(cli, 'probe')).text)).toMatchObject({ region: 'eu', days: 5, color: 'blue' });
        expect(existsSync(answersFile(dir))).toBe(false);
    });

    it('moves a typed secret into the setting (a managed secret) and deletes the setup secret', async () => {
        const dir = dataDir();
        writeProbe(dir);
        const first = await start(dir);
        await first.builder.secrets!.set('setup:probe:apiKey', 'sk-live-123', { owner: 'probe' } as never);
        await keep(dir, { region: { value: 'eu' }, apiKey: { secret: 'setup:probe:apiKey' } });
        first.eventSocketManager.dispose();
        first.logSocketManager.dispose();
        first.builder.secrets?.stop();
        servers.splice(0);

        const cli = await start(dir);
        expect(JSON.parse((await runCommand(cli, 'probe')).text).key).toBe('sk-live-123');
        expect(await cli.builder.secrets!.describe('setup:probe:apiKey')).toBeUndefined();
        expect(existsSync(answersFile(dir))).toBe(false);
    });

    it('drops an answer the config service rejects, logs it, and applies the rest', async () => {
        const dir = dataDir();
        writeProbe(dir);
        await keep(dir, { region: { value: 'eu' }, days: { value: 99 } });
        const cli = await start(dir);
        expect(JSON.parse((await runCommand(cli, 'probe')).text)).toMatchObject({ region: 'eu', days: 1 });
        expect(existsSync(answersFile(dir))).toBe(false);
    });

    it('a rejected required answer leaves the plugin needing configuration, as it would have', async () => {
        const dir = dataDir();
        writeProbe(dir);
        await keep(dir, { region: { value: 'EUROPE' } });
        const cli = await start(dir);
        expect(cli.serverPlugins.states()[0]).toMatchObject({ status: 'needs-configuration', missing: ['main.region'] });
        expect(existsSync(answersFile(dir))).toBe(false);
    });

    it('drops the answers of keys no settings call declares, and their setup secrets', async () => {
        const dir = dataDir();
        writeProbe(dir);
        const first = await start(dir);
        await first.builder.secrets!.set('setup:probe:ghost', 'x', { owner: 'probe' } as never);
        await keep(dir, { region: { value: 'eu' }, ghost: { secret: 'setup:probe:ghost' }, nothing: { value: 1 } });
        first.eventSocketManager.dispose();
        first.logSocketManager.dispose();
        first.builder.secrets?.stop();
        servers.splice(0);
        const cli = await start(dir);
        expect(cli.serverPlugins.states()[0].status).toBe('loaded');
        expect(await cli.builder.secrets!.describe('setup:probe:ghost')).toBeUndefined();
        expect(existsSync(answersFile(dir))).toBe(false);
    });

    it('drops a key two sections declare', async () => {
        const dir = dataDir();
        writeProbe(
            dir,
            {},
            `exports.createPlugin = async (context) => {
    const s = await context.settings({ sections: [
        { id: 'a', title: 'A', settings: [ { key: 'dup', type: 'string', default: 'a' } ] },
        { id: 'b', title: 'B', settings: [ { key: 'dup', type: 'string', default: 'b' } ] },
    ] });
    return { name: 'probe', version: '1.0.0', description: 'p', author: { name: 'a' }, processors: [ { command: 'probe', description: 'v', handleAsync: async () => s.value('a', 'dup') + s.value('b', 'dup') } ] };
};`,
        );
        await keep(dir, { dup: { value: 'zzz' } });
        const cli = await start(dir);
        expect((await runCommand(cli, 'probe')).text).toBe('ab');
        expect(existsSync(answersFile(dir))).toBe(false);
    });

    it('keeps the answers when the plugin fails to load, to try again at the next start', async () => {
        const dir = dataDir();
        writeProbe(dir, {}, `exports.createPlugin = async () => { throw new Error('boom'); };`);
        await keep(dir, { region: { value: 'eu' } });
        const cli = await start(dir);
        expect(cli.serverPlugins.states()[0].status).toBe('failed');
        expect(new QdSetupAnswers(join(dir, 'server-plugins')).get('probe')).toEqual({ region: { value: 'eu' } });
    });

    it('takes none for an early plugin (load order 20 or lower): dropped, not applied', async () => {
        const dir = dataDir();
        writeProbe(dir, { order: 20 });
        await keep(dir, { region: { value: 'eu' } });
        const cli = await start(dir);
        expect(cli.serverPlugins.states()[0]).toMatchObject({ status: 'needs-configuration' });
        expect(existsSync(answersFile(dir))).toBe(false);
        expect(cli.serverPlugins.isEarlyOrder(20)).toBe(true);
        expect(cli.serverPlugins.isEarlyOrder(21)).toBe(false);
    });
});
