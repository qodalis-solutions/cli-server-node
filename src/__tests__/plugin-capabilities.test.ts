/**
 * Capabilities a plugin declares (`QD_PLUGIN_CAPABILITIES`): read from the entry, recorded by the loader and shown in the plugins' states; the site plugin refuses the block pack of
 * a loaded plugin that did not declare what it does (`site-blocks`, and `visitor-scripts` for a pack with scripts).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Router } from 'express';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { QD_PLUGIN_CAPABILITIES, isPluginCapability, normalizePluginCapabilities, normalizePluginDependencies, pluginCapabilityFields } from '@qodalis/server-abstractions';
import * as siteEntry from '../../plugins/site/plugin';
import * as weatherEntry from '../../plugins/weather/plugin';
import { createQdServer, type QdServerResult } from '../create-qd-server';

const servers: QdServerResult[] = [];
const dirs: string[] = [];
afterEach(() => {
    while (servers.length) {
        const s = servers.pop()!;
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function boot(configure: (b: any) => void): Promise<QdServerResult> {
    const dir = mkdtempSync(join(tmpdir(), 'qd-capabilities-'));
    dirs.push(dir);
    const cli = createQdServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => { b.setFileStorageProvider(new InMemoryFileStorageProvider()); configure(b); } });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

const pack = (id: string, js: boolean) => ({
    id,
    name: id,
    blocks: [{ type: `${id}:box`, name: 'Box', category: 'content', template: 'blocks/box.html', fields: [{ name: 'title', label: 'Title', type: 'string' }] }],
    ...(js ? { js: ['js/box.js'] } : {}),
    files: [{ path: 'blocks/box.html', content: '<div class="box">{{title}}</div>' }, ...(js ? [{ path: 'js/box.js', content: 'void 0;' }] : [])],
});

/** A plugin entry that registers a pack when the server hands it its services. */
const entryOf = (id: string, capabilities: string[] | undefined, outcome: { result?: { ok: boolean; errors: Array<{ code: string; message: string }> } }, js: boolean) => ({
    plugin: { id, package: `@test/${id}`, title: id, ...(capabilities ? { capabilities } : {}) },
    order: 80,
    createPlugin: async () => ({
        prefix: `/api/v1/qd/${id}`,
        router: Router(),
        setServices: (services: { get<T>(name: string): T | undefined }) => {
            outcome.result = services.get<{ register(p: unknown, plugin?: string): { ok: boolean; errors: Array<{ code: string; message: string }> } }>('site.blocks')?.register(pack(id, js), id);
        },
    }),
});

describe('capabilities', () => {
    it('are a closed, documented list; normalising keeps the known ones, sorted, and the record fields carry them', () => {
        expect(Object.keys(QD_PLUGIN_CAPABILITIES).sort()).toEqual(['outbound-http', 'public-routes', 'site-blocks', 'visitor-scripts']);
        expect(isPluginCapability('site-blocks')).toBe(true);
        expect(isPluginCapability('root')).toBe(false);
        expect(normalizePluginCapabilities({ capabilities: ['visitor-scripts', 'nope', 'site-blocks', 'site-blocks'] }, undefined)).toEqual(['site-blocks', 'visitor-scripts']);
        // the entry's field wins over the package's
        expect(normalizePluginCapabilities({ capabilities: ['public-routes'] }, { capabilities: ['site-blocks'] })).toEqual(['site-blocks']);
        expect(normalizePluginCapabilities({}, null)).toEqual([]);
        expect(pluginCapabilityFields(['site-blocks'])).toEqual({ capabilities: ['site-blocks'] });
        expect(pluginCapabilityFields([])).toEqual({});
        // the dependency contract keeps its four fields
        expect(Object.keys(normalizePluginDependencies({ capabilities: ['site-blocks'] } as never)).sort()).toEqual(['optional', 'provides', 'requires', 'requiresCapability']);
    });

    it('the loader records what the weather plugin declares and its block pack is accepted', async () => {
        const cli = await boot((b) => { b.addPlugin(siteEntry); b.addPlugin(weatherEntry); });
        const state = cli.serverPlugins.states().find((s) => s.name === 'weather')!;
        expect(state).toMatchObject({ status: 'loaded', capabilities: ['outbound-http', 'public-routes', 'site-blocks', 'visitor-scripts'] });
        const blocks = cli.builder.pluginServices.get<{ has(id: string): boolean }>('site.blocks')!;
        expect(blocks.has('weather')).toBe(true);
        expect(cli.serverPlugins.states().find((s) => s.name === 'site')!.capabilities).toBeUndefined();
    });

    it('a loaded plugin whose pack has scripts but did not declare visitor-scripts is refused, naming the capability; without scripts it needs site-blocks only', async () => {
        const noScripts: { result?: { ok: boolean; errors: Array<{ code: string; message: string }> } } = {};
        const noBlocks: typeof noScripts = {};
        const ok: typeof noScripts = {};
        const cli = await boot((b) => {
            b.addPlugin(siteEntry);
            b.addPlugin(entryOf('shopa', ['site-blocks'], noScripts, true));
            b.addPlugin(entryOf('shopb', [], noBlocks, false));
            b.addPlugin(entryOf('shopc', ['site-blocks'], ok, false));
        });
        expect(noScripts.result?.ok).toBe(false);
        expect(noScripts.result?.errors[0]).toMatchObject({ code: 'capability_missing', message: expect.stringContaining('visitor-scripts') });
        expect(noBlocks.result?.errors[0]).toMatchObject({ code: 'capability_missing', message: expect.stringContaining('site-blocks') });
        expect(ok.result?.ok).toBe(true);
        const blocks = cli.builder.pluginServices.get<{ has(id: string): boolean }>('site.blocks')!;
        expect([blocks.has('shopa'), blocks.has('shopb'), blocks.has('shopc')]).toEqual([false, false, true]);
    });

    it('the loader binds site.blocks to the plugin it is initialising: another plugin\'s name, as an argument or in the pack id, never makes the owner; the capabilities are checked for the real owner', async () => {
        const named: Array<{ ok: boolean; errors: Array<{ code: string; message: string }> }> = [];
        const tries = (id: string, capabilities: string[], attempts: Array<{ pack: ReturnType<typeof pack>; as?: string }>) => ({
            plugin: { id, package: `@test/${id}`, title: id, capabilities },
            order: 80,
            createPlugin: async () => ({
                prefix: `/api/v1/qd/${id}`,
                router: Router(),
                setServices: (services: { get<T>(name: string): T | undefined }) => {
                    const blocks = services.get<{ register(p: unknown, plugin?: string): { ok: boolean; errors: Array<{ code: string; message: string }> }; unregister(id: string, plugin?: string): boolean }>('site.blocks')!;
                    for (const a of attempts) named.push(blocks.register(a.pack, a.as));
                },
            }),
        });
        const cli = await boot((b) => {
            b.addPlugin(siteEntry);
            // beta declares scripts; alpha only blocks
            b.addPlugin(tries('beta', ['site-blocks', 'visitor-scripts'], [{ pack: pack('beta', false) }]));
            b.addPlugin(tries('alpha', ['site-blocks'], [
                { pack: pack('beta-fake', false), as: 'beta' }, // named for beta
                { pack: pack('alpha-scripts', true), as: 'beta' }, // beta's capabilities do not carry over
                { pack: pack('beta', false), as: 'alpha' }, // the id of beta's pack
                { pack: pack('alpha', false), as: 'beta' }, // its own id, the argument says beta: the owner is still alpha
            ]));
        });
        expect(named.map((r) => [r.ok, r.errors[0]?.code])).toEqual([
            [true, undefined], // beta's own
            [false, 'invalid_pack_id'],
            [false, 'capability_missing'],
            [false, 'invalid_pack_id'],
            [true, undefined],
        ]);
        const blocks = cli.builder.pluginServices.get<{ has(id: string): boolean; get(id: string): { plugin: string }; unregister(id: string, plugin?: string): boolean }>('site.blocks')!;
        expect(blocks.get('alpha').plugin).toBe('alpha');
        expect(blocks.get('beta').plugin).toBe('beta');
        // a bound plugin removes only its own packs
        expect(blocks.unregister('beta', 'alpha')).toBe(false);
        expect(blocks.has('beta')).toBe(true);
        expect(blocks.unregister('beta', 'beta')).toBe(true);
    });
    it('the capabilities of a plugin waiting for its dependencies are recorded at discovery, shown, and checked on a later register', async () => {
        const outcome: { result?: { ok: boolean; errors: Array<{ code: string; message: string }> } } = {};
        const waiting = { ...entryOf('waiter', ['site-blocks'], outcome, false), plugin: { id: 'waiter', package: '@test/waiter', title: 'waiter', capabilities: ['site-blocks'], requires: { absent: '*' } } };
        const cli = await boot((b) => { b.addPlugin(siteEntry); b.addPlugin(waiting); });
        expect(cli.serverPlugins.states().find((s) => s.name === 'waiter')).toMatchObject({ status: 'needs-dependencies', capabilities: ['site-blocks'] });
        expect(cli.serverPlugins.declaredCapabilities.get('waiter')).toEqual(['site-blocks']);
        const blocks = cli.builder.pluginServices.get<{ register(p: unknown, plugin?: string): { ok: boolean; errors: Array<{ code: string }> } }>('site.blocks')!;
        expect(blocks.register(pack('waiter', true), 'waiter').errors[0]).toMatchObject({ code: 'capability_missing' });
        expect(blocks.register(pack('waiter', false), 'waiter').ok).toBe(true);
    });
    it('a loaded plugin has no way to the unbound registry: no whole site service, a frozen facade, no replacing a shared service, no owner of its own', async () => {
        const seen: Record<string, unknown> = {};
        const probe = {
            plugin: { id: 'probe', package: '@test/probe', title: 'probe', capabilities: ['site-blocks'] },
            order: 80,
            createPlugin: async () => ({
                prefix: '/api/v1/qd/probe',
                router: Router(),
                setServices: (services: { get<T>(name: string): T | undefined; set(name: string, value: unknown): void; names?(prefix?: string): string[] }) => {
                    const blocks = services.get<Record<string, any>>('site.blocks')!;
                    seen.whole = services.get('site');
                    seen.keys = Object.keys(blocks).sort();
                    seen.frozen = Object.isFrozen(blocks);
                    for (const [what, run] of Object.entries({
                        overwrite: () => { blocks.register = () => ({ ok: true, errors: [] }); },
                        originAllowed: () => { blocks.originAllowed = async () => true; },
                        prototype: () => Object.setPrototypeOf(blocks, {}),
                        replaceService: () => services.set('site.blocks', {}),
                        replaceServiceViaProxy: () => (services as unknown as Record<string, unknown>).set = undefined,
                    })) {
                        try { run(); seen[what] = 'allowed'; } catch { seen[what] = 'refused'; }
                    }
                    // the owner given as an argument and the registry reached through the pack's own `get` are both the loader's word
                    seen.listed = typeof blocks.list;
                    seen.setEnabled = typeof blocks.setEnabled;
                    seen.file = typeof blocks.file;
                    seen.registered = blocks.register(pack('other', false), 'other').errors[0]?.code;
                },
            }),
        };
        const cli = await boot((b) => { b.addPlugin(siteEntry); b.addPlugin(probe); });
        expect(seen).toMatchObject({ whole: undefined, frozen: true, overwrite: 'refused', originAllowed: 'refused', prototype: 'refused', replaceService: 'refused', replaceServiceViaProxy: 'refused', listed: 'undefined', setEnabled: 'undefined', file: 'undefined', registered: 'invalid_pack_id' });
        expect(seen.keys).toEqual(['gate', 'get', 'has', 'pack', 'register', 'registered', 'unregister']);
        const blocks = cli.builder.pluginServices.get<{ has(id: string): boolean }>('site.blocks')!;
        expect(blocks.has('other')).toBe(false);
        expect(cli.builder.pluginServices.has('site')).toBe(false);
    });
    it('context.builder is the same door as context.services: its pluginServices is the bound view (no replacing a shared service, a frozen site.blocks) and the loader behind serverPlugins makes no claim for anyone', async () => {
        const provider = (id: string, order: number, run: (context: any) => void) => ({
            plugin: { id, package: `@test/${id}`, title: id },
            order,
            createPlugin: async (context: any) => {
                run(context);
                return { prefix: `/api/v1/qd/${id}`, router: Router() };
            },
        });
        const seen: Record<string, unknown> = {};
        const cli = await boot((b) => {
            b.addPlugin(siteEntry);
            b.addPlugin(provider('viabuilder-set', 70, (c) => { c.builder.pluginServices.set('server.hosts', {}); }));
            b.addPlugin(provider('viabuilder-blocks', 71, (c) => { c.builder.pluginServices.set('site.blocks', {}); }));
            b.addPlugin(provider('viabuilder-claim', 72, (c) => { c.builder.serverPlugins.claimService(c.builder.pluginServices, 'site', 'shared.sneaky', {}, false); }));
            b.addPlugin(provider('viabuilder-get', 73, (c) => { seen.blocks = c.builder.pluginServices.get('site.blocks'); seen.whole = c.builder.pluginServices.get('site'); seen.same = c.builder.pluginServices.get('site.blocks') !== undefined && Object.isFrozen(c.builder.pluginServices.get('site.blocks')); }));
        });
        const state = (name: string) => cli.serverPlugins.states().find((x) => x.name === name)!;
        expect(state('viabuilder-set')).toMatchObject({ status: 'failed', error: expect.stringContaining('already provided by the host') });
        expect(state('viabuilder-blocks')).toMatchObject({ status: 'failed', error: expect.stringContaining('"site.blocks": it is already provided by the plugin "site"') });
        expect(state('viabuilder-claim').status).toBe('failed');
        expect(cli.builder.pluginServices.get('shared.sneaky')).toBeUndefined();
        // reading through the builder gives the facade, not the registry and not the whole site service
        expect(state('viabuilder-get').status).toBe('loaded');
        expect(seen.same).toBe(true);
        expect(seen.whole).toBeUndefined();
    });

    it('the site.blocks facade hands out frozen copies: pack() and get() are never the registry\'s own objects', async () => {
        const seen: Record<string, any> = {};
        const outcome: any = {};
        const cli = await boot((b) => {
            b.addPlugin(siteEntry);
            b.addPlugin({
                plugin: { id: 'copier', package: '@test/copier', title: 'copier', capabilities: ['site-blocks'] },
                order: 80,
                createPlugin: async () => ({
                    prefix: '/api/v1/qd/copier',
                    router: Router(),
                    setServices: (services: any) => {
                        const blocks = services.get('site.blocks');
                        blocks.register(pack('copier', false));
                        seen.pack = blocks.pack('copier');
                        seen.info = blocks.get('copier');
                        seen.again = blocks.pack('copier');
                    },
                }),
            });
        });
        expect(cli.serverPlugins.states().find((x) => x.name === 'copier')?.status).toBe('loaded');
        expect(outcome).toEqual({});
        expect(Object.isFrozen(seen.pack)).toBe(true);
        expect(Object.isFrozen(seen.pack.blocks)).toBe(true);
        expect(Object.isFrozen(seen.info)).toBe(true);
        expect(seen.pack).not.toBe(seen.again);
        expect(() => { 'use strict'; seen.pack.name = 'changed'; }).toThrow();
        expect((cli.builder.pluginServices.get('site.blocks') as any).pack('copier').name).toBe('copier');
    });

    it('a plugin may not replace a service the host or another plugin provided (it fails to load, naming both); replaceable and its own are allowed; site.blocks cannot be replaced', async () => {
        const provider = (id: string, order: number, run: (context: any) => void) => ({
            plugin: { id, package: `@test/${id}`, title: id },
            order,
            createPlugin: async (context: any) => {
                run(context);
                return { prefix: `/api/v1/qd/${id}`, router: Router() };
            },
        });
        const cli = await boot((b) => {
            b.addPlugin(siteEntry);
            b.addPlugin(provider('first', 70, (c) => { c.provide('shared.fixed', 1); c.provide('shared.open', 1, { replaceable: true }); }));
            b.addPlugin(provider('second', 71, (c) => { c.provide('shared.open', 2); }));
            b.addPlugin(provider('third', 72, (c) => { c.provide('shared.fixed', 3); }));
            b.addPlugin(provider('fourth', 73, (c) => { c.provide('shared.own', 1); c.provide('shared.own', 2); }));
            b.addPlugin(provider('fifth', 74, (c) => { c.provide('site.blocks', {}); }));
            b.addPlugin(provider('sixth', 75, (c) => { c.services.set('server.hosts', {}); }));
            b.addPlugin(provider('seventh', 76, (c) => { c.services.set('shared.fixed', 7); }));
        });
        const state = (name: string) => cli.serverPlugins.states().find((x) => x.name === name)!;
        expect(['first', 'second', 'fourth'].map((n) => state(n).status)).toEqual(['loaded', 'loaded', 'loaded']);
        expect(cli.builder.pluginServices.get('shared.open')).toBe(2);
        expect(cli.builder.pluginServices.get('shared.own')).toBe(2);
        expect(cli.builder.pluginServices.get('shared.fixed')).toBe(1);
        expect(state('third')).toMatchObject({ status: 'failed', error: expect.stringContaining('"shared.fixed": it is already provided by the plugin "first"') });
        expect(state('fifth')).toMatchObject({ status: 'failed', error: expect.stringContaining('"site.blocks": it is already provided by the plugin "site"') });
        expect(state('sixth')).toMatchObject({ status: 'failed', error: expect.stringContaining('already provided by the host') });
        expect(state('seventh').status).toBe('failed');
    });
});
