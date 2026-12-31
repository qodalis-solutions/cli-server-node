/**
 * The official plugins' dependency declarations: the load order of today's official set is the order before
 * dependencies existed (by `order`, code first, then as added), whatever order they are added in; nothing is blocked
 * when all of them are there; users-postgres needs the users plugin.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { QD_PLUGIN_LOAD_ORDER, resolvePluginDependencies, satisfiesPluginVersionRange, type QdPluginEntry, type QdPluginGraphNode } from '@qodalis/server-abstractions';

const PLUGINS = resolve(__dirname, '..', '..', 'plugins');

/** Every official plugin with an entry: its id, order, version and declarations. */
async function officialSet(): Promise<QdPluginGraphNode[]> {
    const nodes: QdPluginGraphNode[] = [];
    for (const name of readdirSync(PLUGINS).sort()) {
        const file = ['plugin.ts', 'src/plugin.ts'].map((f) => join(PLUGINS, name, f)).find(existsSync);
        if (!file) continue;
        const entry = (await import(file)) as QdPluginEntry;
        if (!entry.plugin) continue;
        const pkg = JSON.parse(readFileSync(join(PLUGINS, name, 'package.json'), 'utf8')) as { version: string };
        const { id, requires, optional, requiresCapability, provides } = entry.plugin;
        nodes.push({ id, version: pkg.version, order: entry.order ?? QD_PLUGIN_LOAD_ORDER.DEFAULT, source: 'code', requires, optional, requiresCapability, provides });
    }
    return nodes;
}

/** The order before dependencies: by `order`, stable. */
const legacy = (nodes: QdPluginGraphNode[]) =>
    nodes
        .map((n, i) => ({ n, i }))
        .sort((a, b) => (a.n.order ?? 50) - (b.n.order ?? 50) || a.i - b.i)
        .map((x) => x.n.id);

describe('official plugins: dependencies', () => {
    it('declare only what was verified in their code', async () => {
        const declared = Object.fromEntries(
            (await officialSet())
                .filter((n) => n.requires || n.optional || n.requiresCapability || n.provides)
                .map((n) => [n.id, { ...(n.requires ? { requires: n.requires } : {}), ...(n.optional ? { optional: n.optional } : {}) }]),
        );
        const source = { optional: { 'data-explorer': '*' } };
        const aiProvider = { requires: { ai: '*' } };
        expect(declared).toEqual({
            ai: { optional: { databases: '*', users: '*' } },
            'ai-anthropic': aiProvider,
            'ai-ollama': aiProvider,
            'ai-openai': aiProvider,
            'data-explorer-elasticsearch': source,
            'data-explorer-mongo': source,
            'data-explorer-mssql': source,
            'data-explorer-mysql': source,
            'data-explorer-postgres': source,
            'data-explorer-redis': source,
            'data-explorer-sql': source,
            'events-database': { optional: { databases: '*' } },
            'events-rabbitmq': { optional: { databases: '*' } },
            flows: { optional: { databases: '*', jobs: '*', messaging: '*' } },
            identity: { requires: { users: '*' } },
            'identity-github': { requires: { identity: '*' } },
            jobs: { optional: { databases: '*' } },
            portal: { optional: { docs: '*', 'public-api': '*' } },
            'public-api': { optional: { users: '*' } },
            reports: { optional: { 'data-explorer': '*', jobs: '*', messaging: '*' } },
            'reports-pdf': { requires: { reports: '*' } },
            'reports-xlsx': { requires: { reports: '*' } },
            site: { requires: { filesystem: '*' } },
            tasks: { requires: { databases: '*', users: '*' }, optional: { jobs: '*' } },
            'users-postgres': { requires: { users: 'before:*' } },
            weather: { optional: { site: '*' } },
        });
    }, 30_000); // imports every official plugin: slow on a loaded machine

    it('load in the same order as before, in any order added, nothing blocked', async () => {
        const nodes = await officialSet();
        for (const set of [nodes, [...nodes].reverse()]) {
            const resolution = resolvePluginDependencies(set);
            expect(resolution.blocked).toEqual({});
            expect(resolution.order).toEqual(legacy(set));
            // The thresholds (AUTH, CONFIG_STORE) see the same orders
            for (const n of set) expect(resolution.effectiveOrder[n.id], n.id).toBe(n.order);
        }
    });

    it('at the repository version every declared range (entry and package.json) accepts every official plugin, and none is refused as incompatible', async () => {
        const nodes = await officialSet();
        const root = JSON.parse(readFileSync(resolve(PLUGINS, '..', 'package.json'), 'utf8')) as { version: string };
        for (const n of nodes) expect(n.version, n.id).toBe(root.version);
        const text = (r: unknown) => (typeof r === 'string' ? r : ((r as { range?: string }).range ?? '*')).replace(/^before:/, '');
        const ranges: Array<[string, string]> = [];
        for (const n of nodes) for (const group of [n.requires, n.optional]) for (const [dep, r] of Object.entries(group ?? {})) ranges.push([`${n.id} -> ${dep}`, text(r)]);
        for (const name of readdirSync(PLUGINS)) {
            const file = join(PLUGINS, name, 'package.json');
            if (!existsSync(file)) continue;
            const q = (JSON.parse(readFileSync(file, 'utf8')) as { qodalis?: { requires?: Record<string, unknown>; optional?: Record<string, unknown> } }).qodalis ?? {};
            for (const group of [q.requires, q.optional]) for (const [dep, r] of Object.entries(group ?? {})) ranges.push([`${name} (package.json) -> ${dep}`, text(r)]);
        }
        expect(ranges.length).toBeGreaterThan(20);
        for (const [label, range] of ranges) expect(satisfiesPluginVersionRange(root.version, range), `${label}: ${range}`).toBe(true);
        const resolution = resolvePluginDependencies(nodes);
        expect(Object.values(resolution.blocked).flat().filter((d) => d.status === 'incompatible')).toEqual([]);
        expect(resolution.blocked).toEqual({});
    }, 30_000);

    it('users-postgres without the users plugin needs it; with users as a host package it loads', async () => {
        const nodes = (await officialSet()).filter((n) => n.id !== 'users');
        const without = resolvePluginDependencies(nodes);
        expect(without.blocked['users-postgres']).toEqual([expect.objectContaining({ id: 'users', status: 'missing', order: 'before' })]);
        const host = resolvePluginDependencies(nodes, [{ id: 'users', version: '1.0.0-beta.35' }]);
        expect(host.blocked).toEqual({});
    });
});
