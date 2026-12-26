/**
 * Terminal parity with the Console's plugin pages (cli-server-node#89): `admin plugins show`, enable/disable with a
 * confirm, the plan before install/update/remove, `admin plugins info`, `admin updates [check]`, `admin console
 * config` and `info --store`, and the prompts of every destructive command: declined, `--yes`, not interactive.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { CliCollectingOutput, type CliServerPluginState, type CliUpdatesResult } from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliAdminBuilder, CliAdminPluginResult } from '../../plugins/admin/index';
import { AdminPluginsShowProcessor } from '../../plugins/admin/commands/admin-plugin-show-command';
import { AdminUpdatesProcessor } from '../../plugins/admin/commands/admin-updates-command';
import { ModuleRegistry } from '../../plugins/admin/services/module-registry';
import type { UpdateCheckerApi } from '../../plugins/admin/services/update-checker';
import { DefaultLibraryAuthor } from '../abstractions/cli-command-author';
import type { ICliCommandProcessor, ICliModule } from '@qodalis/cli-server-abstractions';
import { runCommand, runInteractive } from './command-test-helpers';
import { BASE, FakeNet, MARKET, TICKETS, auth, cleanupMarketplaceHosts, start, startProtected } from './console-marketplace-test-helpers';
import { FakeServerNet, cleanupServerHosts, startServer } from './server-marketplace-test-helpers';

const hosts: Array<{ cli: CliServerResult; admin: CliAdminPluginResult }> = [];
afterEach(() => {
    for (const h of hosts.splice(0)) {
        h.admin.dispose();
        h.cli.eventSocketManager.dispose();
        h.cli.logSocketManager.dispose();
    }
    cleanupMarketplaceHosts();
    cleanupServerHosts();
});

const weather: ICliModule = {
    name: 'weather',
    version: '2.0.0',
    description: 'Weather',
    author: DefaultLibraryAuthor,
    processors: [{ command: 'forecast', description: 'Forecast', author: DefaultLibraryAuthor, version: '2.0.0', handleAsync: async () => 'sunny' } as ICliCommandProcessor],
};

/** A server with the weather module and the admin plugin (no plugin store). */
function modules() {
    const cli = createCliServer();
    cli.builder.addModule(weather);
    const admin = new CliAdminBuilder().setCredentials('admin', 'pass').setJwtSecret('secret').build({
        registry: cli.registry,
        eventSocketManager: cli.eventSocketManager,
        builder: cli.builder,
        executor: cli.executor,
        broadcastFn: () => {},
    });
    admin.logBuffer.restoreConsole();
    admin.statusSampler.stop();
    cli.mountPlugin(admin);
    hosts.push({ cli, admin });
    return cli;
}

const yes = () => ({ value: true });
const no = () => ({ value: false });

describe('admin plugins show', () => {
    it('a command module: version, source, module state, commands; actions Disable and Dependencies', async () => {
        const cli = modules();
        const res = await runCommand(cli, 'admin plugins show weather');
        expect(res.exitCode).toBe(0);
        expect(res.plain.split('\n')).toEqual([
            'weather 2.0.0',
            'Source: code',
            'Module: enabled',
            'Commands: forecast',
            `Author: ${DefaultLibraryAuthor.name}`,
            'Description: Weather',
            'Settings: none',
            'Required by: none',
            'Disable: admin plugins disable weather',
        ]);
        const v2 = (await runCommand(cli, 'admin plugins show weather', undefined, { outputVersion: 2 })).body.outputs;
        expect(v2.map((b: { type: string }) => b.type)).toEqual(['heading', 'key-value', 'actions']);
        expect(v2[0]).toEqual({ type: 'heading', text: 'weather 2.0.0', icon: 'plug' });
        expect(v2[1].entries.find((e: { key: string }) => e.key === 'Module')).toEqual({ key: 'Module', value: 'enabled', type: 'status', tones: { enabled: 'success', disabled: 'muted' } });
        expect(v2[1].entries.find((e: { key: string }) => e.key === 'Commands')).toMatchObject({ value: ['forecast'], type: 'tags' });
        expect(JSON.parse((await runCommand(cli, 'admin plugins show Weather --json')).text)).toMatchObject({ module: { id: 'weather', enabled: true }, plugin: null, installed: null });
        // The admin module is never offered for disabling
        expect((await runCommand(cli, 'admin plugins show admin')).plain).not.toContain('Disable');
    });

    it('the module list opens show for each row', async () => {
        const cli = modules();
        const table = (await runCommand(cli, 'admin plugins', undefined, { outputVersion: 2 })).body.outputs[0];
        expect(table.rowCommands).toContain('admin plugins show weather');
    });

    it('unknown or missing id: exit 1', async () => {
        const cli = modules();
        const unknown = await runCommand(cli, 'admin plugins show nope');
        expect(unknown.exitCode).toBe(1);
        expect(unknown.text).toBe('Error: unknown plugin: nope (admin plugins lists the command modules, admin plugins installed the plugins from the plugin store)');
        expect((await runCommand(cli, 'admin plugins show a b')).text).toBe('Error: name one plugin: admin plugins show <id>');
    });

    it('a plugin in needs-configuration: the callout, Configure -> config get <provider>, Restart', async () => {
        const cli = createCliServer();
        const registry = new ModuleRegistry(cli.registry, cli.builder);
        const state: CliServerPluginState = {
            name: 'databases',
            package: '@qodalis/cli-server-plugin-databases',
            version: '1.0.0',
            status: 'needs-configuration',
            missing: ['settings.connectionString'],
            source: 'code',
            settings: 'databases',
            order: 0,
        };
        const show = new AdminPluginsShowProcessor({ registry, states: () => [state], canRestart: true });
        const out = new CliCollectingOutput({ version: 2 });
        const code = await show.handleOutputAsync({ command: 'show', value: 'databases', positionals: ['databases'], args: {} } as any, out);
        expect(code).toBe(0);
        const blocks = out.blocks as any[];
        expect(blocks.map((b) => b.type)).toEqual(['heading', 'key-value', 'callout', 'actions']);
        expect(blocks[1].entries).toContainEqual({ key: 'Status', value: 'needs-configuration', type: 'status', tones: expect.objectContaining({ 'needs-configuration': 'warning' }) });
        expect(blocks[1].entries).toContainEqual({ key: 'Settings', value: 'config get databases' });
        expect(blocks[2]).toEqual({
            type: 'callout',
            tone: 'warning',
            title: 'Needs configuration',
            value: 'databases loaded without its commands: settings.connectionString need a value. Save them (config set databases.<section>.<key> <value>), then restart the server.',
        });
        expect(blocks[3].items).toEqual([
            { label: 'Configure', command: 'config get databases' },
            { label: 'Restart', command: 'admin restart' },
        ]);
    });
});

describe('admin plugins enable / disable', () => {
    it('disable asks: declined changes nothing, accepted disables; --yes and -y skip it; not interactive needs --yes', async () => {
        const cli = modules();
        const declined = await runInteractive(cli, 'admin plugins disable weather', no);
        expect(declined.prompts).toEqual([{ id: 'p1', kind: 'confirm', message: 'Disable weather? Its 1 command is refused until it is enabled again.' }]);
        expect(declined.exitCode).toBe(0);
        expect(declined.plain).toBe('Not disabled.');
        expect((await runCommand(cli, 'forecast')).text).toBe('sunny');

        const accepted = await runInteractive(cli, 'admin plugins disable weather', yes);
        expect(accepted.plain).toBe('Disabled weather (1 command).');
        expect(accepted.blocks).toEqual([{ type: 'text', value: 'Disabled weather (1 command).', style: 'success' }]);
        expect((await runCommand(cli, 'forecast')).exitCode).toBe(1);
        expect((await runCommand(cli, 'admin plugins enable weather')).text).toBe('Enabled weather (1 command).');

        const notInteractive = await runCommand(cli, 'admin plugins disable weather');
        expect(notInteractive.exitCode).toBe(1);
        expect(notInteractive.body.outputs).toEqual([
            { type: 'text', value: 'This command needs an answer (Disable weather? Its 1 command is refused until it is enabled again.). Run it in an interactive terminal, or pass --yes', style: 'error' },
        ]);
        expect((await runCommand(cli, 'admin plugins disable weather -y')).text).toBe('Disabled weather (1 command).');
        expect((await runCommand(cli, 'admin plugins enable weather --yes')).text).toBe('Enabled weather (1 command).');
        expect((await runCommand(cli, 'admin plugins disable weather --yes')).text).toBe('Disabled weather (1 command).');
    });

    it('--json: the module with changed, as the toggle route answers it', async () => {
        const cli = modules();
        expect(JSON.parse((await runCommand(cli, 'admin plugins disable weather --yes --json')).text)).toMatchObject({ id: 'weather', enabled: false, changed: true });
        expect(JSON.parse((await runCommand(cli, 'admin plugins enable weather --json')).text)).toMatchObject({ id: 'weather', enabled: true, changed: true });
        expect(JSON.parse((await runCommand(cli, 'admin plugins enable weather --json')).text)).toMatchObject({ changed: false });
    });
});

function storeNet(): FakeServerNet {
    const net = new FakeServerNet();
    net.publish('weather', { versions: [{ version: '1.0.0' }, { version: '1.1.0' }] });
    return net;
}

describe('admin plugins install / update / remove: the confirms', () => {
    it('install: asked with a default yes; declined installs nothing', async () => {
        const h = await startServer({ net: storeNet() });
        const declined = await runInteractive(h.cli, 'admin plugins install weather@1.0.0', no);
        expect(declined.prompts).toEqual([{ id: 'p1', kind: 'confirm', message: 'Install weather 1.0.0?', default: true }]);
        expect(declined.plain).toBe('Not installed.');
        expect(declined.exitCode).toBe(0);
        expect((await runCommand(h.cli, 'admin plugins installed --json')).text).toBe('[]');

        const accepted = await runInteractive(h.cli, 'admin plugins install weather@1.0.0', yes);
        expect(accepted.exitCode).toBe(0);
        // A progress, done with the result line; the restart callout and action
        expect(accepted.blocks.map((b) => b.type)).toEqual(['progress', 'progress', 'callout', 'actions']);
        expect(accepted.blocks[1]).toEqual({ type: 'progress', id: 'progress-1', label: 'Installed weather: @qodalis/cli-server-plugin-weather@1.0.0.', done: true });
        expect(accepted.blocks[2]).toEqual({ type: 'callout', tone: 'warning', title: 'Restart required', value: 'Restart the server to apply it: admin restart (or the Console).' });
        // --yes: no prompt
        const update = await runInteractive(h.cli, 'admin plugins update weather --yes', () => {
            throw new Error('asked');
        });
        expect(update.plain.split('\n')[0]).toBe('Updated weather from 1.0.0 to 1.1.0.');
        // --json: the change result, no progress
        expect(JSON.parse((await runCommand(h.cli, 'admin plugins update weather --json')).text)).toMatchObject({ name: 'weather', changed: false });
    });

    it('update: declined changes nothing', async () => {
        const h = await startServer({ net: storeNet() });
        await runCommand(h.cli, 'admin plugins install weather@1.0.0');
        const declined = await runInteractive(h.cli, 'admin plugins update weather', no);
        expect(declined.prompts.map((p) => p.message)).toEqual(['Update weather from 1.0.0 to 1.1.0?']);
        expect(declined.plain).toBe('Not updated.');
        expect(JSON.parse((await runCommand(h.cli, 'admin plugins installed --json')).text)[0].version).toBe('1.0.0');
    });

    it('remove: declined keeps it, accepted removes it, --force answers yes, not interactive needs --yes', async () => {
        const h = await startServer({ net: storeNet() });
        await runCommand(h.cli, 'admin plugins install weather@1.0.0');
        const declined = await runInteractive(h.cli, 'admin plugins remove weather', no);
        expect(declined.prompts).toEqual([{ id: 'p1', kind: 'confirm', message: 'Remove the server plugin weather 1.0.0?' }]);
        expect(declined.plain).toBe('Not removed.');
        expect(JSON.parse((await runCommand(h.cli, 'admin plugins installed --json')).text)).toHaveLength(1);

        const notInteractive = await runCommand(h.cli, 'admin plugins remove weather');
        expect(notInteractive.exitCode).toBe(1);
        expect(notInteractive.text).toBe('This command needs an answer (Remove the server plugin weather 1.0.0?). Run it in an interactive terminal, or pass --yes');

        const accepted = await runInteractive(h.cli, 'admin plugins remove weather', yes);
        expect(accepted.plain.split('\n')[0]).toBe('Removed weather (@qodalis/cli-server-plugin-weather@1.0.0).');
        await runCommand(h.cli, 'admin plugins install weather@1.0.0');
        expect((await runCommand(h.cli, 'admin plugins remove weather --force')).text).toContain('Removed weather');
        // Not installed: no confirm, the plugin store's refusal
        expect((await runCommand(h.cli, 'admin plugins remove weather')).text).toBe('Error: not installed: weather');
    });
});

describe('admin console remove: the confirm', () => {
    it('declined keeps it, accepted removes it, -y skips it', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { title: 'Tickets', versions: [{ version: '1.0.0' }] });
        const h = await start({ net });
        await runCommand(h.cli, `admin console install ${TICKETS}`);
        const declined = await runInteractive(h.cli, `admin console remove ${TICKETS}`, no);
        expect(declined.prompts).toEqual([{ id: 'p1', kind: 'confirm', message: `Remove the Console plugin ${TICKETS}@1.0.0 (the page tickets) and its settings?` }]);
        expect(declined.plain).toBe('Not removed.');
        const accepted = await runInteractive(h.cli, `admin console remove ${TICKETS}`, yes);
        expect(accepted.blocks).toEqual([{ type: 'text', value: `Removed ${TICKETS}@1.0.0 (the page tickets).`, style: 'success' }]);
        await runCommand(h.cli, `admin console install ${TICKETS}`);
        expect((await runCommand(h.cli, `admin console remove ${TICKETS} -y`)).text).toBe(`Removed ${TICKETS}@1.0.0 (the page tickets).`);
    });
});

const SETTINGS = {
    entries: [
        { key: 'refreshSeconds', type: 'number', default: 30, validation: { min: 5, max: 3600 } },
        { key: 'mode', type: 'enum', default: 'compact', validation: { options: ['compact', 'full'] } },
    ],
};

describe('admin console config', () => {
    it('the settings with their values, where they live; --json as the config route', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { title: 'Tickets', versions: [{ version: '1.0.0', config: SETTINGS }] });
        net.publish('@acme/cli-dashboard-plain', { versions: [{ version: '1.0.0' }] });
        const h = await start({ net });
        await runCommand(h.cli, `admin console install ${TICKETS} --config '{"mode":"full"}'`);
        await runCommand(h.cli, 'admin console install @acme/cli-dashboard-plain');
        const res = await runCommand(h.cli, `admin console config ${TICKETS}`);
        expect(res.plain.split('\n')).toEqual([
            `${TICKETS} settings`,
            'Key | Value | Type | Default | Rule | Changed',
            'refreshSeconds | 30 | number | 30 | min 5; max 3600 | no',
            'mode | full | enum | compact | one of compact, full | yes',
            'Changing them: They live in the config provider console-plugins, section tickets (version 1): config set console-plugins.tickets.<key> <value> changes one, config reset console-plugins.tickets.<key> restores its default.',
            'Show in config: config get console-plugins.tickets',
            'Change: config set console-plugins.tickets.refreshSeconds <value>',
        ]);
        const route = (await request(h.cli.app).get(`${BASE}/installed/${TICKETS}/config`).set(auth(h.token))).body;
        expect(JSON.parse((await runCommand(h.cli, `admin console config ${TICKETS} --json`)).text)).toEqual(route);
        expect((await runCommand(h.cli, 'admin console config @acme/cli-dashboard-plain')).text).toBe('@acme/cli-dashboard-plain has no settings.');
        const missing = await runCommand(h.cli, 'admin console config @acme/none');
        expect(missing.text).toBe('Error: not installed: @acme/none');
        expect(missing.exitCode).toBe(1);
        // The settings action of the installed plugin's info
        expect((await runCommand(h.cli, `admin console info ${TICKETS}`)).plain).toContain(`Settings: admin console config ${TICKETS}`);
    });

    it('info --store: the plugin store entry and its versions, installed or not', async () => {
        const net = new FakeNet();
        net.publish(TICKETS, { title: 'Tickets', versions: [{ version: '1.0.0' }, { version: '1.1.0' }] });
        const h = await start({ net });
        const lines = (await runCommand(h.cli, `admin console info ${TICKETS} --store`)).plain.split('\n');
        expect(lines.slice(0, 8)).toEqual(['Tickets', `Package: ${TICKETS}`, 'Latest: 1.1.0', 'Installed: no', 'Status: installable', 'Publisher: @acme', 'Verified: yes', 'Versions']);
        expect(lines[8]).toBe('Version | Published | Allowed | Reason');
        expect(lines.at(-1)).toBe(`Install: admin console install ${TICKETS}`);
        expect(JSON.parse((await runCommand(h.cli, `admin console info ${TICKETS} --store --json`)).text)).toMatchObject({ name: TICKETS, installed: null });
    });
});

/** A checker answering `result` (and `check` the same, or throwing); typed as the checker's API, so a new method must be added here. */
function fakeChecker(result: CliUpdatesResult, fail = false): UpdateCheckerApi {
    const check = async (): Promise<CliUpdatesResult> => (fail ? Promise.reject(new Error('plugin store unreachable')) : result);
    return { result: () => result, current: async () => result, check, checkIfDue: check };
}

const item = (kind: 'dashboard' | 'server' | 'core', name: string, source: 'marketplace' | 'code' | 'npm', canUpdate: boolean, extra: Record<string, unknown> = {}) => ({
    kind,
    name,
    package: name.startsWith('@') ? name : `@qodalis/cli-server-plugin-${name}`,
    title: name,
    current: '1.0.0',
    latest: '1.1.0',
    source,
    updateAvailable: true,
    canUpdate,
    ...extra,
});

describe('admin updates', () => {
    const result = {
        checkedAt: '2026-12-03T10:00:00.000Z',
        checking: false,
        server: item('core', '@qodalis/cli-server-node', 'npm', false, { reason: 'update in code' }),
        consolePlugins: [item('dashboard', TICKETS, 'marketplace', true)],
        dashboardPlugins: [],
        serverPlugins: [item('server', 'weather', 'marketplace', true)],
        codePlugins: [item('server', 'jobs', 'code', false, { install: { node: 'npm install @qodalis/cli-server-plugin-jobs@1.1.0' } })],
        count: 4,
    } as unknown as CliUpdatesResult;

    it('lists the updates: a key-value, a table with the command that updates each, action Check now', async () => {
        const out = new CliCollectingOutput({ version: 2 });
        expect(await new AdminUpdatesProcessor(fakeChecker(result)).handleOutputAsync({ command: 'updates', args: {} } as any, out)).toBe(0);
        const blocks = out.blocks as any[];
        expect(blocks.map((b) => b.type)).toEqual(['key-value', 'table', 'actions']);
        expect(blocks[0].entries).toEqual([
            { key: 'Last checked', value: '2026-12-03T10:00:00.000Z', type: 'datetime' },
            { key: 'Updates', value: 4, type: 'number' },
        ]);
        expect(blocks[1].headers).toEqual(['Kind', 'Name', 'Package', 'Current', 'Latest', 'Update with']);
        expect(blocks[1].rows).toEqual([
            ['server plugin', 'weather', '@qodalis/cli-server-plugin-weather', '1.0.0', '1.1.0', 'admin plugins update weather'],
            ['Console plugin', TICKETS, TICKETS, '1.0.0', '1.1.0', `admin console update ${TICKETS}`],
            ['server plugin', 'jobs', '@qodalis/cli-server-plugin-jobs', '1.0.0', '1.1.0', 'npm install @qodalis/cli-server-plugin-jobs@1.1.0'],
            ['server', '@qodalis/cli-server-node', '@qodalis/cli-server-node', '1.0.0', '1.1.0', 'update in code'],
        ]);
        expect(blocks[1].rowCommands).toEqual(['admin plugins update weather', `admin console update ${TICKETS}`, null, null]);
        expect(blocks[2].items).toEqual([{ label: 'Check now', command: 'admin updates check' }]);
    });

    it('nothing to update, never checked, a failed check', async () => {
        const none = { ...result, server: null, consolePlugins: [], serverPlugins: [], codePlugins: [], count: 0 } as unknown as CliUpdatesResult;
        let out = new CliCollectingOutput({ version: 1 });
        await new AdminUpdatesProcessor(fakeChecker(none)).handleOutputAsync({ command: 'updates', args: {} } as any, out);
        expect((out.blocks as any[]).map((b) => b.value ?? b.type)).toEqual(['key-value', 'Everything is up to date.', 'list']);
        out = new CliCollectingOutput({ version: 1 });
        await new AdminUpdatesProcessor(fakeChecker({ ...none, checkedAt: null })).handleOutputAsync({ command: 'updates', args: {} } as any, out);
        expect((out.blocks as any[])[1].value).toBe('Not checked yet: admin updates check asks the plugin store now.');
        out = new CliCollectingOutput({ version: 2 });
        const check = new AdminUpdatesProcessor(fakeChecker(none, true)).processors[0];
        expect(await check.handleOutputAsync!({ command: 'check', args: {} } as any, out)).toBe(1);
        expect((out.blocks as any[]).at(-1)).toEqual({ type: 'progress', id: 'progress-1', label: 'Error: plugin store unreachable', done: true, tone: 'error' });
    });

    it('on a server: admin updates and check, --json as GET /updates, updates:read or plugins:install needed', async () => {
        const h = await startProtected({ viewer: ['admin:access', 'commands:execute'], reader: ['admin:access', 'commands:execute', 'updates:read'] });
        h.net.publish(TICKETS, { versions: [{ version: '1.0.0' }] });
        const denied = await runCommand(h.cli, 'admin updates', h.tokens.viewer);
        expect(denied.text).toBe('Error: forbidden: missing permission updates:read');
        expect(denied.exitCode).toBe(1);
        const route = (await request(h.cli.app).get(`${'/api/v1/qcli'}/updates`).set(auth(h.tokens.reader))).body;
        expect(JSON.parse((await runCommand(h.cli, 'admin updates --json', h.tokens.reader)).text)).toEqual(route);
        const checked = await runCommand(h.cli, 'admin updates check', h.tokens.reader);
        expect(checked.exitCode).toBe(0);
        expect(checked.plain.split('\n')[0]).toBe('Checked.');
        expect(checked.plain).toContain('Last checked: 20');
        expect(MARKET).toBeTruthy();
    });
});
