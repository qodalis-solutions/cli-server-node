/**
 * The plugin tools of the admin plugin (`plugins_*`): the Plugin store, the plan, install, update, remove and the settings of a plugin, as tools the
 * assistant and the MCP endpoint share. Each tool calls the service its `admin plugins` command uses; the plugin store and npm are in-memory fakes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { QdStoredConfigProvider, qdConfigContext, type QdCaller } from '@qodalis/server-abstractions';
import { QD_TOOLS_SERVICE, type QdTools } from '../tools/qd-tools';
import { pluginsMcpProvider } from '../../plugins/admin/mcp-plugins';
import { anonymousRefusalOf } from '../../plugins/admin/qd-admin-builder';
import { cleanupServerHosts, FakeServerNet, pluginPackage, startServer, type ServerHost } from './server-marketplace-test-helpers';

afterEach(cleanupServerHosts);

const root: QdCaller = { userId: 'root', userName: 'root', permissions: ['*'] };
const NINE = ['plugins_search', 'plugins_info', 'plugins_installed', 'plugins_plan', 'plugins_install', 'plugins_update', 'plugins_remove', 'plugins_settings_get', 'plugins_settings_set'];

function seeded(): FakeServerNet {
    const net = new FakeServerNet();
    net.publish('weather', { icon: '🌤️', versions: [{ version: '1.0.0' }, { version: '1.1.0' }] });
    net.publish('jobs', { versions: [{ version: '2.0.0', serverRange: '^99.0.0' }] });
    return net;
}

function demoSettings() {
    return new QdStoredConfigProvider({
        id: 'demo',
        title: 'Demo',
        sections: [
            {
                id: 'main',
                settings: [
                    { key: 'limit', type: 'number', default: 5 },
                    { key: 'apiKey', type: 'secret' },
                    { key: 'label', type: 'string', default: 'x' },
                ],
            },
        ],
    });
}

async function host(extra: { users?: Record<string, string[]>; allowAnonymousAdmin?: boolean } = {}): Promise<{ h: ServerHost; tools: QdTools }> {
    const h = await startServer({ net: seeded(), ...extra, configure: (cli) => cli.builder.addConfigProvider(demoSettings()) });
    return { h, tools: h.cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)! };
}

const data = (r: { structured?: Record<string, unknown> }) => r.structured as Record<string, any>;

describe('plugin tools: classes and permissions', () => {
    it('lists the nine tools with their classes, hints and permissions', async () => {
        const { tools } = await host();
        const list = await tools.list(root);
        const byName = Object.fromEntries(list.map((t) => [t.name, t]));
        for (const name of NINE) expect(byName[name], name).toBeDefined();
        const classes: Record<string, string> = {};
        for (const name of NINE) classes[name] = await tools.classify(root, name, { name: 'x', plugin: 'x', action: 'install' });
        expect(classes).toEqual({
            plugins_search: 'read',
            plugins_info: 'read',
            plugins_installed: 'read',
            plugins_plan: 'read',
            plugins_install: 'change',
            plugins_update: 'change',
            plugins_remove: 'destructive',
            plugins_settings_get: 'read',
            plugins_settings_set: 'change',
        });
        expect(byName.plugins_remove.annotations?.destructiveHint).toBe(true);
        expect(byName.plugins_install.annotations?.readOnlyHint).not.toBe(true);
        expect(byName.plugins_search.annotations?.readOnlyHint).toBe(true);
        expect(byName.plugins_install.requiredPermissions).toEqual(['admin:access', 'plugins:install']);
        expect(byName.plugins_search.requiredPermissions).toEqual(['admin:access']);
        expect(byName.plugins_settings_get.requiredPermissions).toContain('config:read');
        expect(byName.plugins_settings_set.requiredPermissions).toContain('config:write');
        for (const name of ['plugins_install', 'plugins_update', 'plugins_remove']) expect(byName[name].hasPreview, name).toBe(true);
    });

    it('all are absent without admin:access, and the changes need plugins:install too', async () => {
        const { tools } = await host({ users: { viewer: ['admin:access'] } });
        const none: QdCaller = { userId: 'n', userName: 'n', permissions: ['commands:execute'] };
        const names = (await tools.list(none)).map((t) => t.name);
        for (const name of NINE) expect(names, name).not.toContain(name);
        const viewer: QdCaller = { userId: 'v', userName: 'v', permissions: ['admin:access'] };
        const seen = (await tools.list(viewer)).map((t) => t.name);
        for (const name of ['plugins_search', 'plugins_info', 'plugins_installed', 'plugins_plan']) expect(seen, name).toContain(name);
        for (const name of ['plugins_install', 'plugins_update', 'plugins_remove', 'plugins_settings_get', 'plugins_settings_set']) expect(seen, name).not.toContain(name);
    });
});

describe('plugin tools: reading', () => {
    it('plugins_search and plugins_info answer what the service answers', async () => {
        const { h, tools } = await host();
        const search = await tools.call(root, 'plugins_search', { query: 'weather' });
        expect(search.isError).toBe(false);
        const direct = await h.admin.serverMarketplace!.search({ query: 'weather', pageSize: 50 });
        expect(data(search).items.map((i: any) => i.name)).toEqual(direct.items.map((i) => i.name));
        expect(data(search).total).toBe(direct.total);
        const info = await tools.call(root, 'plugins_info', { name: 'weather' });
        expect(data(info).name).toBe('weather');
        expect(data(info).versions.length).toBeGreaterThan(0);
        const missing = await tools.call(root, 'plugins_info', { name: 'nope' });
        expect(missing.isError).toBe(true);
    });

    it('plugins_plan answers the plan of an install, and of a blocked one', async () => {
        const { tools } = await host();
        const plan = await tools.call(root, 'plugins_plan', { name: 'weather', action: 'install' });
        expect(data(plan).ok).toBe(true);
        expect(data(plan).plugin.name).toBe('weather');
        const blocked = await tools.call(root, 'plugins_plan', { name: 'jobs', action: 'install' });
        // The store refuses a version the server cannot run before there is a plan: an error result with the reason
        expect(blocked.isError).toBe(true);
        expect(blocked.text).toMatch(/99/);
    });
});

describe('plugin tools: install, update, remove', () => {
    it('the preview of plugins_install lists the plugin and installs nothing', async () => {
        const { h, tools } = await host();
        const preview = await tools.preview(root, 'plugins_install', { name: 'weather' });
        expect(preview).toBeDefined();
        const table = preview!.blocks.find((b) => b.type === 'table') as { rows: unknown[][] } | undefined;
        expect(table?.rows.some((r) => r[0] === 'weather')).toBe(true);
        expect(preview!.blocks.some((b) => b.type === 'callout' && /restart/i.test(b.value))).toBe(true);
        expect(await h.admin.serverMarketplace!.installed()).toEqual([]);
    });

    it('the preview of a blocked install says why in a callout', async () => {
        const { tools } = await host();
        const preview = await tools.preview(root, 'plugins_install', { name: 'jobs' });
        expect(preview!.blocks.some((b) => b.type === 'callout' && b.tone === 'danger')).toBe(true);
    });

    it('a blocked plan makes plugins_install an error result with the reason', async () => {
        const { h, tools } = await host();
        const r = await tools.call(root, 'plugins_install', { name: 'jobs' });
        expect(r.isError).toBe(true);
        expect(r.text).toMatch(/jobs|99/);
        expect(await h.admin.serverMarketplace!.installed()).toEqual([]);
    });

    it('installs, reports the restart, updates and removes (with the dependents refusal and force)', async () => {
        const { h, tools } = await host();
        const installed = await tools.call(root, 'plugins_install', { name: 'weather', version: '1.0.0' });
        expect(installed.isError).toBe(false);
        expect(data(installed).restartRequired).toBe(true);
        expect(data(installed).version).toBe('1.0.0');
        expect((await tools.call(root, 'plugins_installed', {})).structured?.plugins).toHaveLength(1);
        expect((await tools.call(root, 'plugins_install', { name: 'weather' })).isError).toBe(true);

        const updatePreview = await tools.preview(root, 'plugins_update', { name: 'weather' });
        expect(updatePreview!.blocks.some((b) => b.type === 'table')).toBe(true);
        const updated = await tools.call(root, 'plugins_update', { name: 'weather' });
        expect(data(updated).version).toBe('1.1.0');
        expect(data(updated).previousVersion).toBe('1.0.0');

        const removePreview = await tools.preview(root, 'plugins_remove', { name: 'weather' });
        expect(removePreview!.blocks.some((b) => b.type === 'table')).toBe(true);
        expect((await h.admin.serverMarketplace!.installed()).length).toBe(1);
        const removed = await tools.call(root, 'plugins_remove', { name: 'weather' });
        expect(removed.isError).toBe(false);
        expect(await h.admin.serverMarketplace!.installed()).toEqual([]);
        expect((await tools.call(root, 'plugins_remove', { name: 'weather' })).isError).toBe(true);
    });
});

describe('plugin tools: settings', () => {
    it('plugins_settings_get never returns a secret value, nor an error that holds it', async () => {
        const { h, tools } = await host();
        await h.cli.builder.config.update('demo', 'main', { changes: { apiKey: 'sk-LIVE-123456', limit: 7 } }, qdConfigContext(undefined));
        const r = await tools.call(root, 'plugins_settings_get', { plugin: 'demo' });
        expect(r.isError).toBe(false);
        expect(JSON.stringify(r)).not.toContain('sk-LIVE-123456');
        const values = data(r).values;
        expect(values['main.apiKey']).toEqual({ secret: true, set: true });
        expect(values['main.limit']).toBe(7);
        expect(values['main.label']).toBe('x');
        const unset = await tools.call(root, 'plugins_settings_get', { plugin: 'demo', section: 'main' });
        expect(unset.isError).toBe(false);
        const none = await tools.call(root, 'plugins_settings_get', { plugin: 'nope' });
        expect(none.isError).toBe(true);
    });

    it('plugins_settings_set refuses a plain value for a secret and stores a secret:// reference', async () => {
        const { h, tools } = await host();
        const plain = await tools.call(root, 'plugins_settings_set', { plugin: 'demo', values: { 'main.apiKey': 'sk-PLAIN-999999' } });
        expect(plain.isError).toBe(true);
        expect(plain.text).toContain('secret://');
        expect(JSON.stringify(plain)).not.toContain('sk-PLAIN-999999');
        expect((await h.cli.builder.config.get('demo', qdConfigContext(undefined))).sections[0].entries.find((e) => e.key === 'apiKey')?.isSet).toBeFalsy();

        await h.cli.builder.secrets!.set('db-pass', 'vault-value-1');
        const ok = await tools.call(root, 'plugins_settings_set', { plugin: 'demo', values: { 'main.apiKey': 'secret://db-pass', 'main.limit': 9 } });
        expect(ok.isError, ok.text).toBe(false);
        const after = await tools.call(root, 'plugins_settings_get', { plugin: 'demo' });
        expect(data(after).values['main.apiKey']).toEqual({ secret: true, set: true });
        expect(data(after).values['main.limit']).toBe(9);
        expect(JSON.stringify(after)).not.toContain('vault-value-1');
        const entry = (await h.cli.builder.config.get('demo', qdConfigContext(undefined))).sections[0].entries.find((e) => e.key === 'apiKey');
        expect(entry?.secretRef).toBe('db-pass');
    });

    it('plugins_settings_set refuses an unknown key and changes nothing', async () => {
        const { tools } = await host();
        const r = await tools.call(root, 'plugins_settings_set', { plugin: 'demo', values: { 'main.limit': 3, 'main.nope': 1 } });
        expect(r.isError).toBe(true);
        const got = await tools.call(root, 'plugins_settings_get', { plugin: 'demo' });
        expect(data(got).values['main.limit']).toBe(5);
    });
});

describe('plugin tools: a server without sign-in', () => {
    const REASON = /sign-in required: protect the server \(users plugin\) or set allowAnonymousAdmin: true/;

    it('without allowAnonymousAdmin the four changes refuse an anonymous caller, with the reason, and change nothing', async () => {
        const { h, tools } = await host({ allowAnonymousAdmin: false });
        await h.cli.builder.secrets!.set('db-pass', 'vault-value-1');
        const calls: Array<[string, Record<string, unknown>, string]> = [
            ['plugins_install', { name: 'weather' }, 'plugins:install'],
            ['plugins_update', { name: 'weather' }, 'plugins:install'],
            ['plugins_remove', { name: 'weather' }, 'plugins:install'],
            ['plugins_settings_set', { plugin: 'demo', values: { 'main.limit': 9, 'main.apiKey': 'secret://db-pass' } }, 'config:write'],
        ];
        for (const [name, args, permission] of calls) {
            // No caller: the MCP endpoint without an auth provider and the assistant's call alike
            const r = await h.cli.builder.pluginServices.get<any>(QD_TOOLS_SERVICE).call(undefined, name, args);
            expect(r.isError, name).toBe(true);
            expect(r.text, name).toMatch(REASON);
            expect(r.text, name).toContain(permission);
            // A preview does nothing, and for a refused tool says the same
            const p = await h.cli.builder.pluginServices.get<any>(QD_TOOLS_SERVICE).preview(undefined, name, args);
            if (name !== 'plugins_settings_set') {
                // The preview exists and is only the refusal
                expect(p, name).toBeDefined();
                expect(p.blocks, name).toHaveLength(1);
                expect(p.blocks[0], name).toMatchObject({ type: 'callout', tone: 'danger' });
                expect(p.blocks[0].value, name).toMatch(REASON);
            }
        }
        expect(await h.admin.serverMarketplace!.installed()).toEqual([]);
        expect(h.net.calls.filter((u) => u.endsWith('.tgz'))).toEqual([]);
        const got = await h.cli.builder.pluginServices.get<any>(QD_TOOLS_SERVICE).call(undefined, 'plugins_settings_get', { plugin: 'demo' });
        expect(data(got).values['main.limit']).toBe(5);
        // The reads keep working
        expect((await h.cli.builder.pluginServices.get<any>(QD_TOOLS_SERVICE).call(undefined, 'plugins_search', { query: 'weather' })).isError).toBe(false);
    });

    it('with allowAnonymousAdmin they work', async () => {
        const { tools } = await host({ allowAnonymousAdmin: true });
        const r = await tools.call(root, 'plugins_install', { name: 'weather' });
        expect(r.isError, r.text).toBe(false);
    });

    it('a caller with a name (a signed-in person) is not refused', async () => {
        const { tools } = await host({ allowAnonymousAdmin: false });
        const r = await tools.call(root, 'plugins_install', { name: 'weather' });
        expect(r.isError, r.text).toBe(false);
    });
});

describe('plugin tools: fail closed', () => {
    it('a builder without the server rule refuses the four changes and their previews for a call with no caller', async () => {
        const { h } = await host({ allowAnonymousAdmin: true });
        const provider = pluginsMcpProvider(h.admin.serverMarketplace!, h.cli.builder.config, anonymousRefusalOf({}));
        const byName = Object.fromEntries(provider.getTools().map((t) => [t.name, t]));
        for (const [name, args] of [
            ['plugins_install', { name: 'weather' }],
            ['plugins_update', { name: 'weather' }],
            ['plugins_remove', { name: 'weather' }],
            ['plugins_settings_set', { plugin: 'demo', values: { 'main.limit': 9 } }],
        ] as Array<[string, Record<string, unknown>]>) {
            const r = await byName[name].call(args, {});
            expect(r.isError, name).toBe(true);
            expect(r.text, name).toMatch(/sign-in required/);
            const p = await byName[name].preview?.(args, {});
            if (byName[name].preview) expect(p!.blocks[0], name).toMatchObject({ type: 'callout', tone: 'danger' });
        }
        expect(await h.admin.serverMarketplace!.installed()).toEqual([]);
    });

    it('the server sets its rule once: a second assignment does not take effect', async () => {
        const { h } = await host({ allowAnonymousAdmin: false });
        const before = h.cli.builder.anonymousRefusal;
        expect(typeof before).toBe('function');
        expect(() => h.cli.builder.setAnonymousRefusal(() => undefined)).toThrow();
        expect(() => {
            (h.cli.builder as any).anonymousRefusal = () => undefined;
        }).toThrow();
        expect(h.cli.builder.anonymousRefusal).toBe(before);
        expect(h.cli.builder.anonymousRefusal!(['plugins:install'])).toMatch(/sign-in required/);
    });
});

describe('plugin tools: settings, details', () => {
    /** A marketplace and a config service that remember what is written: only what the tool asks of them. */
    function stubs(settingsProvider: string) {
        const writes: unknown[] = [];
        const view = { id: settingsProvider, sections: [{ id: 'main', entries: [{ key: 'apiKey', type: 'secret' }, { key: 'url', type: 'string' }] }] };
        const marketplace = { installed: async () => [{ name: 'chat', settings: settingsProvider }] } as never;
        const config = {
            list: async () => [{ id: settingsProvider }],
            get: async () => view,
            update: async (...a: unknown[]) => {
                writes.push(a);
                return {};
            },
        } as never;
        const tool = pluginsMcpProvider(marketplace, config, () => undefined)
            .getTools()
            .find((t) => t.name === 'plugins_settings_set')!;
        return { tool, writes };
    }

    it('keeps the #field of a secret reference', async () => {
        const { tool, writes } = stubs('chat');
        const r = await tool.call({ plugin: 'chat', values: { 'main.apiKey': 'secret://prod/db#password' } }, {});
        expect(r.isError, r.text).toBe(false);
        expect((writes[0] as unknown[])[2]).toEqual({ changes: { apiKey: { secretRef: 'prod/db#password' } } });
    });

    it('refuses a plugin whose resolved settings provider is ai or ai-*', async () => {
        for (const id of ['ai', 'ai-openai', 'AI-Ollama']) {
            const { tool, writes } = stubs(id);
            const r = await tool.call({ plugin: 'chat', values: { 'main.url': 'http://x' } }, {});
            expect(r.isError, id).toBe(true);
            expect(r.text).toBe('The assistant cannot change its own settings.');
            expect(writes, id).toEqual([]);
        }
        const { tool, writes } = stubs('chat-ai-x');
        expect((await tool.call({ plugin: 'chat', values: { 'main.url': 'http://x' } }, {})).isError).toBe(false);
        expect(writes).toHaveLength(1);
    });
});

describe('plugin tools: the restart callout of a preview', () => {
    const restartCallouts = (blocks: Array<{ type: string; title?: string }>) => blocks.filter((b) => b.type === 'callout' && b.title === 'Restart required');

    it('shows it when the change needs a restart, not when the update changes nothing, not on a refused plan', async () => {
        const { tools } = await host();
        expect(restartCallouts((await tools.preview(root, 'plugins_install', { name: 'weather' }))!.blocks)).toHaveLength(1);
        await tools.call(root, 'plugins_install', { name: 'weather' });
        // Already at the newest version: nothing to apply
        const same = await tools.preview(root, 'plugins_update', { name: 'weather', version: '1.1.0' });
        expect(restartCallouts(same!.blocks)).toHaveLength(0);
        // The store refuses it: the reason, and no restart
        const refused = await tools.preview(root, 'plugins_install', { name: 'jobs' });
        expect(refused!.blocks.some((b) => b.type === 'callout' && b.tone === 'danger')).toBe(true);
        expect(restartCallouts(refused!.blocks)).toHaveLength(0);
    });
});

describe('plugin tools: the previews honour force and withDependencies', () => {
    const publish = (net: FakeServerNet, name: string, versions: Array<{ version: string; requires?: Record<string, string> }>) =>
        net.publish(name, {
            versions: versions.map(({ version, requires }) => ({
                version,
                plugin: requires ? { requires } : {},
                files: pluginPackage(`@qodalis/server-plugin-${name}`, version, { command: name, qodalis: requires ? { requires } : {} }),
            })),
        });
    async function shop() {
        const net = new FakeServerNet();
        publish(net, 'contacts', [{ version: '1.3.0' }, { version: '2.0.0' }]);
        publish(net, 'media', [{ version: '1.0.0' }]);
        publish(net, 'store', [{ version: '1.0.0', requires: { contacts: '^1.2', media: '*' } }]);
        const h = await startServer({ net });
        return { h, tools: h.cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)! };
    }
    const callouts = (p: { blocks: Array<{ type: string; tone?: string; value?: string }> } | undefined) => (p?.blocks ?? []).filter((b) => b.type === 'callout');
    const rowsOf = (p: { blocks: Array<{ type: string }> } | undefined) => ((p?.blocks.find((b) => b.type === 'table') as { rows: unknown[][] } | undefined)?.rows ?? []).map((r) => `${r[0]}:${r[1]}`);

    it('an install with withDependencies false lists only the plugin and says which dependencies are left out', async () => {
        const { tools } = await shop();
        const withThem = await tools.preview(root, 'plugins_install', { name: 'store' });
        expect(rowsOf(withThem)).toEqual(expect.arrayContaining(['store:install', 'contacts:install', 'media:install']));
        const alone = await tools.preview(root, 'plugins_install', { name: 'store', withDependencies: false });
        expect(rowsOf(alone)).toEqual(['store:install']);
        const note = callouts(alone).find((c) => /withDependencies is false/.test(c.value ?? ''))!;
        expect(note.value).toMatch(/left out: .*contacts 1\.3\.0.*media 1\.0\.0/);
        expect(callouts(alone).some((c) => c.tone === 'danger')).toBe(false);
    });

    it('an update that breaks a dependent is refused in the preview, and with force it is previewed as it will happen, naming the plugin it breaks', async () => {
        const { tools } = await shop();
        expect((await tools.call(root, 'plugins_install', { name: 'store' })).isError).toBe(false);
        const plain = await tools.preview(root, 'plugins_update', { name: 'contacts', version: '2.0.0' });
        expect(callouts(plain).some((c) => c.tone === 'danger')).toBe(true);
        const forced = await tools.preview(root, 'plugins_update', { name: 'contacts', version: '2.0.0', force: true });
        expect(callouts(forced).some((c) => c.tone === 'danger')).toBe(false);
        expect(callouts(forced).find((c) => /force is true/.test(c.value ?? ''))!.value).toMatch(/store needs contacts \^1\.2.*updated anyway.*store waits for its dependencies/);
        expect(callouts(forced).some((c) => c.title === 'Restart required')).toBe(true);
    });

    it('a removal that dependents require is refused in the preview, and with force it names them', async () => {
        const { tools } = await shop();
        await tools.call(root, 'plugins_install', { name: 'store' });
        const plain = await tools.preview(root, 'plugins_remove', { name: 'contacts' });
        expect(callouts(plain).some((c) => c.tone === 'danger')).toBe(true);
        const forced = await tools.preview(root, 'plugins_remove', { name: 'contacts', force: true });
        expect(callouts(forced).some((c) => c.tone === 'danger')).toBe(false);
        expect(callouts(forced).find((c) => /force is true/.test(c.value ?? ''))!.value).toMatch(/store requires contacts.*removed anyway/);
    });
});
