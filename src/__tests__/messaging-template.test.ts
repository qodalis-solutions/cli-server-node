/** The template renderer against the shared vectors (every server runs the same file) and a few more cases. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { TemplateSyntaxError, compileTemplate, renderTemplate } from '../../plugins/messaging/index';

interface Vector {
    name: string;
    mode: 'text' | 'html';
    template: string;
    data: unknown;
    expected?: string;
    error?: boolean;
    position?: number;
    timeZone?: string;
}
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'messaging', 'template-vectors.json'), 'utf8')) as { cases: Vector[] };

describe('template vectors', () => {
    it('has the vectors', () => {
        expect(vectors.cases.length).toBeGreaterThanOrEqual(30);
    });
    for (const v of vectors.cases) {
        it(v.name, () => {
            if (v.error) {
                let error: unknown;
                try {
                    renderTemplate(v.template, v.data, v.mode);
                } catch (err) {
                    error = err;
                }
                expect(error).toBeInstanceOf(TemplateSyntaxError);
                expect((error as TemplateSyntaxError).position).toBe(v.position);
            } else {
                expect(renderTemplate(v.template, v.data, v.mode, { timeZone: v.timeZone })).toBe(v.expected);
            }
        });
    }
});

describe('template extras', () => {
    it('compiles once and renders many times; does not execute anything', () => {
        const c = compileTemplate('{{ a }}-{{ constructor }}-{{ __proto__ }}');
        expect(renderTemplate(c, { a: 1 })).toBe('1--');
        expect(renderTemplate(c, { a: 2 })).toBe('2--');
    });
    it('objects render as JSON, inherited properties are not read', () => {
        expect(renderTemplate('{{ o }}', { o: { x: 1 } })).toBe('{"x":1}');
        expect(renderTemplate('{{ toString }}{{ a.hasOwnProperty }}', { a: {} })).toBe('');
    });
    it('quoted filter arguments may hold a colon or a pipe', () => {
        expect(renderTemplate("{{ d | date:'HH:mm | yyyy' }}", { d: '2026-12-14T21:05:00Z' })).toBe('21:05 | 2026');
    });
    it('errors name the position of the tag', () => {
        expect(() => compileTemplate('ab{{#each x}}{{ y }}')).toThrow(/at 2/);
        expect(() => compileTemplate('{{ else }}')).toThrow(TemplateSyntaxError);
        expect(() => compileTemplate('{{ a b }}')).toThrow(/invalid expression/);
    });
});
