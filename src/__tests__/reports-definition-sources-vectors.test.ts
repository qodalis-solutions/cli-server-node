/** The shared vectors of report definition sources (2026-12-20-report-definition-sources-vectors.json): `contents` runs on the three servers, `configuration` is for .NET. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DefinitionContentError, parseDefinitionContent } from '../../plugins/reports/index';

const vectors = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'reports', 'test', 'fixtures', '2026-12-20-report-definition-sources-vectors.json'), 'utf8'));

describe('definition source vectors: contents', () => {
    it('has the cases', () => {
        expect(vectors.contents.length).toBeGreaterThanOrEqual(20);
        expect(vectors.configuration.length).toBeGreaterThanOrEqual(10);
    });

    for (const c of vectors.contents as Array<{ name: string; content: string; expected: { ids?: string[]; error?: { path: string; message: string } } }>) {
        it(c.name, () => {
            if (c.expected.error) {
                let caught: unknown;
                try {
                    parseDefinitionContent(c.content);
                } catch (err) {
                    caught = err;
                }
                expect(caught).toBeInstanceOf(DefinitionContentError);
                expect({ path: (caught as DefinitionContentError).path, message: (caught as DefinitionContentError).reason }).toEqual(c.expected.error);
            } else {
                expect(parseDefinitionContent(c.content).map((d) => d.id)).toEqual(c.expected.ids);
            }
        });
    }
});
