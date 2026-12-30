/**
 * The shared test vectors of the plugin setup plan (`fixtures/plugin-setup-vectors.json`, copied from
 * web-cli/docs/superpowers/specs/2026-12-30-plugin-setup-vectors.json): the same file runs on the Python and .NET servers.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { parsePluginSetupManifest, pluginSetupPlan, type QdPluginSetupPlan, type QdPluginSetupPlanOptions } from '@qodalis/server-abstractions';

const vectors = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/plugin-setup-vectors.json'), 'utf8')) as {
    plans: Array<{ name: string; qodalis: unknown; options?: QdPluginSetupPlanOptions; expected: QdPluginSetupPlan }>;
};

describe('plugin setup vectors', () => {
    for (const v of vectors.plans) {
        it(v.name, () => {
            expect(pluginSetupPlan(v.qodalis, v.options ?? {})).toEqual(v.expected);
        });
    }
});

describe('parsePluginSetupManifest', () => {
    it('reports why a malformed block is ignored and never throws', () => {
        const reasons: string[] = [];
        expect(parsePluginSetupManifest({ intro: 3 }, (r) => reasons.push(r))).toBeUndefined();
        expect(parsePluginSetupManifest('x', (r) => reasons.push(r))).toBeUndefined();
        expect(reasons).toHaveLength(2);
        expect(parsePluginSetupManifest(undefined)).toBeUndefined();
    });
    it('keeps the fields and drops duplicates and unknown ones', () => {
        const parsed = parsePluginSetupManifest({ intro: 'hi', intros: { ro: 'salut' }, docs: 'https://a.example/x', extra: 1, permissions: [{ name: 'a:b', groups: ['users', 'users'] }, { name: 'a:b' }] });
        expect(parsed).toEqual({ intro: 'hi', intros: { ro: 'salut' }, docs: 'https://a.example/x', permissions: [{ name: 'a:b', groups: ['users'] }] });
    });
    it('rejects an intro of more than 500 characters', () => {
        expect(parsePluginSetupManifest({ intro: 'x'.repeat(501) })).toBeUndefined();
        expect(parsePluginSetupManifest({ intro: 'x'.repeat(500) })?.intro).toHaveLength(500);
    });
});
