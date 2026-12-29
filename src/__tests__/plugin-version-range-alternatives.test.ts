/** `||` in a plugin version range: alternatives, any one of which may hold; an empty alternative is not a range. */
import { describe, expect, it } from 'vitest';
import { isValidPluginVersionRange, satisfiesPluginVersionRange } from '@qodalis/cli-server-abstractions';

describe('plugin version ranges with ||', () => {
    it('a version in any alternative satisfies', () => {
        const range = '^1.0.0-beta.30 || ^3.0.0';
        expect(satisfiesPluginVersionRange('1.0.0-beta.35', range)).toBe(true);
        expect(satisfiesPluginVersionRange('3.0.0', range)).toBe(true);
        expect(satisfiesPluginVersionRange('3.4.1', range)).toBe(true);
        expect(satisfiesPluginVersionRange('1.0.0b35', range)).toBe(true);
    });

    it('a version in none does not', () => {
        const range = '^1.0.0-beta.30 || ^3.0.0';
        expect(satisfiesPluginVersionRange('1.0.0-beta.29', range)).toBe(false);
        expect(satisfiesPluginVersionRange('2.0.0', range)).toBe(false);
        expect(satisfiesPluginVersionRange('4.0.0', range)).toBe(false);
        expect(satisfiesPluginVersionRange(undefined, range)).toBe(false);
    });

    it('comparators inside an alternative all must hold; alternatives may be glued or spaced', () => {
        expect(satisfiesPluginVersionRange('1.5.0', '>=1.2 <1.4 || >=1.5 <1.6')).toBe(true);
        expect(satisfiesPluginVersionRange('1.4.0', '>=1.2 <1.4 || >=1.5 <1.6')).toBe(false);
        expect(satisfiesPluginVersionRange('2.0.0', '1.x'.replace('.x', '') + '||2')).toBe(true);
    });

    it('an alternative of * accepts everything', () => {
        expect(satisfiesPluginVersionRange('9.9.9', '^1 || *')).toBe(true);
    });

    it('an empty or unreadable alternative makes the range invalid', () => {
        for (const range of ['>=1.0 ||', '|| ^1', '^1 || || ^2', '^1 || abc', '||']) {
            expect(isValidPluginVersionRange(range), range).toBe(false);
            expect(satisfiesPluginVersionRange('1.0.0', range), range).toBe(false);
        }
        expect(isValidPluginVersionRange('^1.0.0-beta.30 || ^3.0.0')).toBe(true);
    });
});
