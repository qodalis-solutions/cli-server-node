import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { aboutDocument, homeDocument, landingDocument, type DemoDocument } from '../../demo/src/demo-site';

// The engine is a dependency of the site plugin, not of the server itself
const engine = createRequire(path.resolve(__dirname, '../../plugins/site/package.json'))('@qodalis/site-engine') as typeof import('../../plugins/site/node_modules/@qodalis/site-engine');
const { catalog, normalizeDocument, validateDocument } = engine;
const links = { home: 'p0', landing: 'p1', about: 'p2', blog: 'p3' };
const check = (doc: DemoDocument) =>
    validateDocument(normalizeDocument(doc as never, catalog), catalog, { menuIds: [], pageIds: ['p0', 'p1', 'p2', 'p3'] });
const types = (doc: DemoDocument): string[] => {
    const walk = (blocks: DemoDocument['blocks']): string[] => blocks.flatMap((b) => [b.type, ...walk(b.children ?? [])]);
    return walk(doc.blocks);
};

describe('the demo site pages', () => {
    it.each([
        ['home', homeDocument(links)],
        ['landing', landingDocument(links)],
        ['about', aboutDocument(links)],
    ] as const)('the %s page is valid for the engine', (_name, doc) => {
        expect(check(doc)).toEqual([]);
    });

    it('the checker is not vacuous: an unknown block is reported', () => {
        expect(check({ version: 1, blocks: [{ id: 'x', type: 'nope', settings: {} }] }).length).toBeGreaterThan(0);
    });

    it('the Landing and About pages only link to pages that exist when the seed makes them', () => {
        expect(check(landingDocument({ home: 'p0', landing: '', about: '', blog: '' }))).toEqual([]);
        expect(check(aboutDocument({ home: 'p0', landing: 'p1', about: '', blog: '' }))).toEqual([]);
    });

    it('the home page is a full showcase', () => {
        expect(types(homeDocument(links))).toEqual(
            expect.arrayContaining(['banner', 'hero', 'stats', 'features', 'steps', 'tabs', 'testimonials', 'pricing', 'faq', 'cta']),
        );
    });

    it('every block id of a page is unique', () => {
        for (const doc of [homeDocument(links), landingDocument(links), aboutDocument(links)]) {
            const ids: string[] = [];
            const walk = (blocks: DemoDocument['blocks']) => blocks.forEach((b) => { ids.push(b.id); walk(b.children ?? []); });
            walk(doc.blocks);
            expect(new Set(ids).size).toBe(ids.length);
        }
    });
});
