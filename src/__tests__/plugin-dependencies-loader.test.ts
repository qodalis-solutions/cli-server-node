/**
 * Plugin dependencies in the loader: dependencies load first, a plugin whose hard dependency is missing, incompatible
 * or did not load is `needs-dependencies` (registers nothing, listed, kept in installed.json, notified, resolved once
 * it loads), the effective order moves a dependency before the AUTH threshold, host packages count as loaded,
 * `context.provide` and `context.plugin`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { CliPluginContext, CliPluginEntry, CliPluginEntryInfo, CliServerPluginRecord } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerOptions, type CliServerResult } from '../create-cli-server';

const dirs: string[] = [];
const servers: CliServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dataDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'qcli-deps-'));
    dirs.push(dir);
    return dir;
}

async function start(options: CliServerOptions): Promise<CliServerResult> {
    const cli = createCliServer({ dataDir: options.dataDir ?? dataDir(), allowAnonymousAdmin: true, ...options });
    servers.push(cli);
    await cli.serverPlugins.ready();
    await new Promise((r) => setImmediate(r));
    return cli;
}

/** A code plugin that records when it loads (`log`) and does `run` with its context. */
function entry(log: string[], info: Omit<CliPluginEntryInfo, 'package'> & { package?: string }, extra: { order?: number; run?: (c: CliPluginContext) => unknown } = {}): CliPluginEntry {
    return {
        plugin: { package: `@acme/cli-server-plugin-${info.id}`, version: '1.0.0', ...info },
        ...(extra.order !== undefined ? { order: extra.order } : {}),
        createPlugin: (context) => {
            log.push(info.id);
            return extra.run?.(context) as undefined;
        },
    };
}

const stateOf = (cli: CliServerResult, name: string) => cli.serverPlugins.states().find((s) => s.name === name);

describe('plugin dependencies: loading', () => {
    it('loads a dependency first and lists the declarations, the statuses and the dependents', async () => {
        const log: string[] = [];
        const cli = await start({
            configure: (b) =>
                b
                    .addPlugin(entry(log, { id: 'store', requires: { contacts: '>=1.2' }, optional: { search: '*' } }))
                    .addPlugin(entry(log, { id: 'contacts', version: '1.3.0', provides: ['contacts.directory'] })),
        });
        expect(log).toEqual(['contacts', 'store']);
        expect(stateOf(cli, 'store')).toMatchObject({
            status: 'loaded',
            requires: { contacts: '>=1.2' },
            optional: { search: '*' },
            dependencies: [
                { kind: 'requires', id: 'contacts', range: '>=1.2', status: 'ok', version: '1.3.0' },
                { kind: 'optional', id: 'search', range: '*', status: 'missing' },
            ],
        });
        expect(stateOf(cli, 'contacts')).toMatchObject({ status: 'loaded', provides: ['contacts.directory'], dependents: ['store'] });
        const contacts = cli.builder.installedPlugins.find((p) => p.id === '@acme/cli-server-plugin-contacts');
        expect(contacts).toMatchObject({ pluginId: 'contacts', provides: ['contacts.directory'], dependents: ['store'] });
        expect(contacts).not.toHaveProperty('status');
    });

    it('a missing or incompatible dependency: needs-dependencies, nothing registered, listed, notified; the others load', async () => {
        const log: string[] = [];
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const cli = await start({
            configure: (b) =>
                b
                    .addPlugin(entry(log, { id: 'store', requires: { contacts: '*', media: '>=2' }, optional: { search: '*' } }, { run: () => ({ name: 'store', processors: [] }) }))
                    .addPlugin(entry(log, { id: 'media', version: '1.1.0' }))
                    .addPlugin(entry(log, { id: 'notes' })),
        });
        expect(log).toEqual(['media', 'notes']);
        expect(stateOf(cli, 'store')).toMatchObject({
            status: 'needs-dependencies',
            dependencies: [
                { id: 'contacts', status: 'missing', message: 'needs contacts: not installed' },
                { id: 'media', status: 'incompatible', version: '1.1.0', message: 'needs media >=2: 1.1.0 is installed' },
                // kept in the state, never listed as a problem
                { kind: 'optional', id: 'search', status: 'missing' },
            ],
        });
        expect(cli.builder.installedPlugins.find((p) => p.id === '@acme/cli-server-plugin-store')).toMatchObject({ status: 'needs-dependencies', pluginId: 'store' });
        expect(cli.notifications.get('plugin.needs-dependencies:store')).toMatchObject({
            kind: 'plugin',
            severity: 'warning',
            title: 'Plugin store needs other plugins',
            message: 'needs contacts: not installed\nneeds media >=2: 1.1.0 is installed',
            link: '/plugins/%40acme%2Fcli-server-plugin-store',
        });
        // the log line lists what blocks it only (search is optional)
        const lines = warn.mock.calls.map((c) => String(c[0]));
        warn.mockRestore();
        expect(lines.filter((l) => l.includes('needs dependencies'))).toEqual([expect.stringMatching(/ store needs dependencies: contacts \(missing\), media >=2 \(found 1\.1\.0\)$/)]);
    });

    it('a dependency that fails or needs configuration makes its dependents not-loaded (a cascade); optional ones load', async () => {
        const log: string[] = [];
        const cli = await start({
            configure: (b) =>
                b
                    .addPlugin(entry(log, { id: 'site', requires: { store: '*' } }))
                    .addPlugin(entry(log, { id: 'store', requires: { contacts: '*' } }))
                    .addPlugin(entry(log, { id: 'contacts' }, { run: () => { throw new Error('no database'); } }))
                    .addPlugin(entry(log, { id: 'notes', optional: { contacts: '*' } }))
                    .addPlugin(entry(log, { id: 'mail', requires: { smtp: '*' } }))
                    .addPlugin(entry(log, { id: 'smtp' }, { run: (c) => c.needsConfiguration('settings.host') })),
        });
        expect(log).toEqual(['contacts', 'notes', 'smtp']);
        expect(stateOf(cli, 'contacts')?.status).toBe('failed');
        expect(stateOf(cli, 'store')).toMatchObject({ status: 'needs-dependencies', dependencies: [{ id: 'contacts', status: 'not-loaded', message: 'needs contacts: it did not load' }] });
        expect(stateOf(cli, 'site')).toMatchObject({ status: 'needs-dependencies', dependencies: [{ id: 'store', status: 'not-loaded' }] });
        expect(stateOf(cli, 'mail')).toMatchObject({ status: 'needs-dependencies', dependencies: [{ id: 'smtp', status: 'not-loaded' }] });
        expect(stateOf(cli, 'notes')?.status).toBe('loaded');
    });

    it('the effective order: a dependency of a sign-in plugin loads before it, before the requests are released', async () => {
        const log: string[] = [];
        const cli = await start({
            configure: (b) =>
                b
                    .addPlugin(entry(log, { id: 'other' }, { order: 30 }))
                    .addPlugin(entry(log, { id: 'auth', requires: { crypto: '*' } }, { order: 10 }))
                    .addPlugin(entry(log, { id: 'crypto' }, { order: 50 })),
        });
        expect(log).toEqual(['crypto', 'auth', 'other']);
        // the state keeps the plugin's own order
        expect(stateOf(cli, 'crypto')?.order).toBe(50);
    });

    it('a host package (installed without an entry) satisfies a requirement; its version is checked', async () => {
        const log: string[] = [];
        const cli = await start({
            configure: (b) =>
                b
                    .addInstalledPlugin({ id: '@acme/cli-server-plugin-contacts', name: 'Contacts', version: '1.0.0-beta.35' })
                    .addPlugin(entry(log, { id: 'portal', requires: { contacts: '>=1.0' } }))
                    .addPlugin(entry(log, { id: 'newer', requires: { contacts: '>=1.0.0-beta.40' } })),
        });
        expect(log).toEqual(['portal']);
        expect(stateOf(cli, 'newer')).toMatchObject({ status: 'needs-dependencies', dependencies: [{ id: 'contacts', status: 'incompatible', version: '1.0.0-beta.35' }] });
    });

    it('a capability is satisfied by any provider, which loads first', async () => {
        const log: string[] = [];
        const cli = await start({
            configure: (b) =>
                b
                    .addPlugin(entry(log, { id: 'store', requiresCapability: ['messaging.email'] }))
                    .addPlugin(entry(log, { id: 'smtp', provides: ['messaging.email'] }))
                    .addPlugin(entry(log, { id: 'lonely', requiresCapability: ['payments'] })),
        });
        expect(log).toEqual(['smtp', 'store']);
        expect(stateOf(cli, 'store')?.dependencies).toEqual([{ kind: 'capability', id: 'messaging.email', status: 'ok', providedBy: ['smtp'] }]);
        expect(stateOf(cli, 'lonely')).toMatchObject({ status: 'needs-dependencies', dependencies: [{ id: 'payments', status: 'missing' }] });
    });

    it('context.provide shares a service (a warning when another plugin replaces it); context.plugin describes plugins and host packages', async () => {
        const log: string[] = [];
        const seen: Record<string, unknown> = {};
        await start({
            configure: (b) =>
                b
                    .addPlugin(entry(log, { id: 'search', provides: ['search.index'] }, { run: (c) => c.provide!('search.index', { query: () => 42 }) }))
                    .addPlugin(entry(log, { id: 'broken' }, { run: () => { throw new Error('boom'); } }))
                    .addPlugin(
                        entry(log, { id: 'store', optional: { search: '*', broken: '*' } }, {
                            run: (c) => {
                                seen.search = c.plugin!('search');
                                seen.broken = c.plugin!('broken');
                                seen.core = c.plugin!('cli-server-node');
                                seen.unknown = c.plugin!('nope');
                                seen.later = c.plugin!('late');
                                seen.service = c.services.get<{ query(): number }>('search.index')?.query();
                                c.provide!('search.index', 'replaced');
                            },
                        }),
                    )
                    .addPlugin(entry(log, { id: 'late' }, { order: 90 })),
        });
        expect(seen.search).toEqual({ id: 'search', version: '1.0.0', status: 'loaded' });
        expect(seen.broken).toEqual({ id: 'broken', version: '1.0.0', status: 'failed' });
        expect(seen.core).toMatchObject({ id: 'cli-server-node', status: 'loaded' });
        expect(seen.unknown).toBeUndefined();
        expect(seen.later).toBeUndefined();
        expect(seen.service).toBe(42);
    });
});

describe('plugin dependencies: installed.json', () => {
    const record = (name: string, version = '1.0.0'): CliServerPluginRecord => ({
        name,
        package: `@acme/cli-server-plugin-${name}`,
        version,
        integrity: 'sha512-test',
        installedAt: '2026-12-02T10:00:00.000Z',
        installedBy: 'admin',
    });

    function writePackage(dir: string, name: string, version: string, qodalis: Record<string, unknown>): void {
        const root = join(dir, 'server-plugins', 'node_modules', `@acme/cli-server-plugin-${name}`);
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: `@acme/cli-server-plugin-${name}`, version, qodalis: { kind: 'server', entry: './plugin.js', ...qodalis } }));
        writeFileSync(join(root, 'plugin.js'), `exports.createPlugin = () => { (globalThis.__depsLog ??= []).push(${JSON.stringify(name)}); };`);
    }

    const list = (dir: string, records: CliServerPluginRecord[]) => {
        mkdirSync(join(dir, 'server-plugins'), { recursive: true });
        writeFileSync(join(dir, 'server-plugins', 'installed.json'), JSON.stringify({ plugins: records }));
    };
    const listed = (dir: string): CliServerPluginRecord[] => JSON.parse(readFileSync(join(dir, 'server-plugins', 'installed.json'), 'utf8')).plugins;

    it('keeps needs-dependencies with the unmet dependencies, cleared once they are installed; dependencies load first', async () => {
        const g = globalThis as { __depsLog?: string[] };
        g.__depsLog = [];
        const dir = dataDir();
        writePackage(dir, 'store', '1.2.0', { requires: { contacts: '>=1.2' }, optional: { search: '*' } });
        list(dir, [record('store', '1.2.0')]);
        const first = await start({ dataDir: dir });
        expect(g.__depsLog).toEqual([]);
        expect(stateOf(first, 'store')).toMatchObject({ status: 'needs-dependencies', source: 'marketplace', requires: { contacts: '>=1.2' } });
        expect(listed(dir)[0]).toMatchObject({
            status: 'needs-dependencies',
            unmetDependencies: [{ kind: 'requires', id: 'contacts', range: '>=1.2', status: 'missing', message: 'needs contacts >=1.2: not installed' }],
        });
        expect(first.notifications.get('plugin.needs-dependencies:store')).toBeDefined();

        // contacts installed: both load, contacts first; the status and the notification go
        writePackage(dir, 'contacts', '1.3.0', {});
        list(dir, [listed(dir)[0], record('contacts', '1.3.0')]);
        const second = await start({ dataDir: dir });
        expect(g.__depsLog).toEqual(['contacts', 'store']);
        expect(listed(dir)[0]).not.toHaveProperty('status');
        expect(listed(dir)[0]).not.toHaveProperty('unmetDependencies');
        expect(second.notifications.get('plugin.needs-dependencies:store')).toBeUndefined();
        delete g.__depsLog;
    });

    it('a plugin requiring an installed package that cannot be prepared is not-loaded', async () => {
        const dir = dataDir();
        writePackage(dir, 'store', '1.0.0', { requires: { contacts: '*' } });
        list(dir, [record('store'), record('contacts')]);
        const cli = await start({ dataDir: dir });
        expect(stateOf(cli, 'contacts')?.status).toBe('failed');
        expect(stateOf(cli, 'store')).toMatchObject({ status: 'needs-dependencies', dependencies: [{ id: 'contacts', status: 'not-loaded' }] });
    });

    it('a field of the entry wins over the package.json', async () => {
        const dir = dataDir();
        const root = join(dir, 'server-plugins', 'node_modules', '@acme/cli-server-plugin-store');
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@acme/cli-server-plugin-store', version: '1.0.0', qodalis: { kind: 'server', entry: './plugin.js', requires: { contacts: '*' }, provides: ['shop'] } }));
        writeFileSync(join(root, 'plugin.js'), `exports.plugin = { id: 'store', package: '@acme/cli-server-plugin-store', requires: {} }; exports.createPlugin = () => undefined;`);
        list(dir, [record('store')]);
        const cli = await start({ dataDir: dir });
        expect(stateOf(cli, 'store')).toMatchObject({ status: 'loaded', provides: ['shop'] });
        expect(stateOf(cli, 'store')).not.toHaveProperty('requires');
    });
});
