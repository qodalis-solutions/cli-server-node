/**
 * The shared test vectors of plugin dependencies (`fixtures/plugin-dependencies-vectors.json`, copied from
 * web-cli/docs/superpowers/specs/2026-12-02-plugin-dependencies-vectors.json): the same file runs on the Python and
 * .NET servers.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import {
    comparePluginVersions,
    isValidPluginVersionRange,
    normalizePluginDependencies,
    normalizePluginVersion,
    pluginDependenciesAtLoad,
    pluginDependencyProblems,
    pluginIdOfPackage,
    resolvePluginDependencies,
    satisfiesPluginVersionRange,
    type QdPluginGraphNode,
} from '@qodalis/server-abstractions';

interface Scenario {
    name: string;
    plugins: Array<QdPluginGraphNode>;
    host?: Array<{ id: string; version?: string }>;
    failAtLoad?: string[];
    expected: {
        order: string[];
        blocked: Record<string, Array<{ id: string; status: string }>>;
        effectiveOrder?: Record<string, number>;
        notLoaded?: string[];
    };
}

const vectors = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/plugin-dependencies-vectors.json'), 'utf8')) as {
    normalize: Array<{ input: string; output: string }>;
    ranges: Array<{ range: string; version: string; satisfies: boolean }>;
    invalidRanges: string[];
    resolution: { scenarios: Scenario[] };
};

/** The vectors' defaults: version 1.0.0, order 50, source code. */
const withDefaults = (p: QdPluginGraphNode): QdPluginGraphNode => ({ version: '1.0.0', order: 50, source: 'code', ...p });

/** Loads in order like the server does: a plugin whose hard dependency did not load is not-loaded. */
function simulateLoad(scenario: Scenario) {
    const plugins = scenario.plugins.map(withDefaults);
    const resolution = resolvePluginDependencies(plugins, scenario.host ?? []);
    const status = new Map<string, string>();
    for (const [id] of Object.entries(resolution.blocked)) status.set(id, 'needs-dependencies');
    const notLoaded: string[] = [];
    const host = new Set((scenario.host ?? []).map((h) => h.id));
    for (const i of resolution.indexes) {
        const id = plugins[i].id;
        const deps = pluginDependenciesAtLoad(resolution.plugins[i].dependencies, (x) => status.get(x) === 'loaded', (x) => host.has(x));
        if (deps.some((d) => d.status === 'not-loaded')) {
            status.set(id, 'needs-dependencies');
            notLoaded.push(id);
        } else status.set(id, scenario.failAtLoad?.includes(id) ? 'failed' : 'loaded');
    }
    return { resolution, notLoaded };
}

describe('plugin dependency vectors', () => {
    describe('normalize', () => {
        it.each(vectors.normalize)('$input -> $output', ({ input, output }) => {
            expect(normalizePluginVersion(input)).toBe(output);
        });
    });

    describe('ranges', () => {
        it.each(vectors.ranges)('"$range" with $version: $satisfies', ({ range, version, satisfies }) => {
            expect(satisfiesPluginVersionRange(version, range)).toBe(satisfies);
        });
    });

    describe('invalid ranges', () => {
        it.each(vectors.invalidRanges)('"%s" is invalid', (range) => {
            expect(isValidPluginVersionRange(range)).toBe(false);
            expect(satisfiesPluginVersionRange('1.0.0', range)).toBe(false);
        });
    });

    describe('resolution', () => {
        it.each(vectors.resolution.scenarios)('$name', (scenario) => {
            const { resolution, notLoaded } = simulateLoad(scenario);
            expect(resolution.order).toEqual(scenario.expected.order);
            const blocked = Object.fromEntries(Object.entries(resolution.blocked).map(([id, deps]) => [id, deps.map((d) => ({ id: d.id, status: d.status }))]));
            expect(blocked).toEqual(scenario.expected.blocked);
            if (scenario.expected.effectiveOrder) {
                for (const [id, order] of Object.entries(scenario.expected.effectiveOrder)) expect(resolution.effectiveOrder[id], id).toBe(order);
            }
            expect(notLoaded).toEqual(scenario.expected.notLoaded ?? []);
        });
    });
});

describe('plugin dependencies module', () => {
    it('compares versions by semver precedence', () => {
        expect(comparePluginVersions('1.0.0-beta.100', '1.0.0-beta.36')).toBe(1);
        expect(comparePluginVersions('1.0.0', '1.0.0-rc.1')).toBe(1);
        expect(comparePluginVersions('1.0.0b35', '1.0.0-beta.35')).toBe(0);
        expect(comparePluginVersions('not-a-version', '0.0.1')).toBe(-1);
    });

    it('normalizes declarations: the entry wins per field, the before form as a string, bad values kept as invalid', () => {
        const d = normalizePluginDependencies(
            { requires: { a: '*' }, optional: { s: '*' }, provides: ['x'] },
            { requires: { users: { range: '>=1.0', order: 'before' }, b: { range: 5 } as never, c: 7 as never }, provides: ['Bad Name', 'ok.cap'] },
        );
        expect(d).toEqual({
            requires: { users: 'before:>=1.0', b: 'invalid', c: 'invalid' },
            optional: { s: '*' },
            requiresCapability: [],
            provides: ['ok.cap'],
        });
    });

    it('marks invalid ids, capabilities and the invalid form as invalid', () => {
        const r = resolvePluginDependencies([{ id: 'a', requires: { 'Bad Id': '*', b: 7 as never }, requiresCapability: ['NOPE'] }, { id: 'b' }]);
        expect(r.blocked.a.map((d) => [d.id, d.status])).toEqual([
            ['Bad Id', 'invalid'],
            ['b', 'invalid'],
            ['NOPE', 'invalid'],
        ]);
    });

    it('accepts the "before:<range>" string form and reports dependents', () => {
        const r = resolvePluginDependencies([
            { id: 'users', order: 10, version: '1.0.0' },
            { id: 'users-postgres', order: 5, requires: { users: 'before:>=1.0' } },
            { id: 'portal', requiresCapability: ['users'] },
        ]);
        expect(r.order).toEqual(['users-postgres', 'users', 'portal']);
        expect(r.plugins[0].dependents).toEqual(['users-postgres', 'portal']);
        expect(r.plugins[1].dependencies).toEqual([{ kind: 'requires', id: 'users', range: '>=1.0', order: 'before', status: 'ok', version: '1.0.0' }]);
    });

    it('describes the problems in one line', () => {
        const r = resolvePluginDependencies([{ id: 'store', requires: { contacts: '*', messaging: '>=1.2' } }, { id: 'messaging', version: '1.1.0' }]);
        expect(pluginDependencyProblems(r.blocked.store)).toBe('contacts (missing), messaging >=1.2 (found 1.1.0)');
        // never an optional dependency, present or not
        const withOptional = resolvePluginDependencies([{ id: 'store', requires: { contacts: '*' }, optional: { search: '*' } }]);
        expect(pluginDependencyProblems(withOptional.plugins[0].dependencies)).toBe('contacts (missing)');
        expect(r.blocked.store.map((d) => d.message)).toEqual(['needs contacts: not installed', 'needs messaging >=1.2: 1.1.0 is installed']);
    });

    it('derives the id of a host package', () => {
        expect(pluginIdOfPackage('@qodalis/server-plugin-users')).toBe('users');
        expect(pluginIdOfPackage('qodalis-server-plugin-users-postgres')).toBe('users-postgres');
        expect(pluginIdOfPackage('Qodalis.Server.Plugin.Users.Postgres')).toBe('users-postgres');
        expect(pluginIdOfPackage('@acme/billing')).toBe('billing');
    });

    it('no longer understands the 3.0 .NET plugin id form', () => {
        expect(pluginIdOfPackage('Qodalis.Cli.Plugin.Users')).toBe('qodalis-cli-plugin-users');
    });
});
