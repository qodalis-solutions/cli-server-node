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
});
