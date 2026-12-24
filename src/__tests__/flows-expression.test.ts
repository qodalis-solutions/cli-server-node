/** The shared expression vectors (contract section 5): every case of the file, plus the cache and clock. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FlowExpressionError, checkExpression, checkTemplate, evaluate, parseExpression, renderConfig, renderTemplate } from '../../plugins/flows/expression';

interface Vector {
    name: string;
    expression?: string;
    template?: string;
    context?: unknown;
    result?: unknown;
    error?: { code: string; position?: number };
}
const file = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures', '2026-12-24-flows-expression-vectors.json'), 'utf8')) as { now: string; cases: Vector[] };
const now = () => new Date(file.now);

describe('expression vectors', () => {
    it.each(file.cases.map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', (_name, c) => {
        const run = () => (c.template !== undefined ? renderTemplate(c.template, c.context ?? {}, { now }) : evaluate(c.expression!, c.context ?? {}, { now }));
        if (c.error) {
            let caught: unknown;
            try {
                run();
            } catch (err) {
                caught = err;
            }
            expect(caught, 'expected a parse error').toBeInstanceOf(FlowExpressionError);
            const err = caught as FlowExpressionError;
            expect(err.code).toBe(c.error.code);
            if (c.error.position !== undefined) expect(err.position).toBe(c.error.position);
        } else {
            expect(run()).toEqual(c.result);
        }
    });
});

describe('expression engine', () => {
    it('checkExpression and checkTemplate answer the parse error or undefined', () => {
        expect(checkExpression('a + 1')).toBeUndefined();
        expect(checkExpression('a +')).toMatchObject({ code: 'expression_syntax', position: 4 });
        expect(checkTemplate('x {{ a }} y')).toBeUndefined();
        expect(checkTemplate('x {{ a')).toMatchObject({ code: 'expression_syntax', position: 3 });
    });

    it('parses once: the cache answers the same tree', () => {
        expect(parseExpression('a.b + 1')).toBe(parseExpression('a.b + 1'));
    });

    it('reads own keys only', () => {
        expect(evaluate('__proto__', {})).toBeNull();
        expect(evaluate('a.constructor', { a: {} })).toBeNull();
        expect(evaluate('a.toString', { a: {} })).toBeNull();
        expect(evaluate('a.__proto__', JSON.parse('{"a":{"__proto__":5}}'))).toBe(5);
    });

    it('now() reads the injected clock', () => {
        expect(evaluate('now()', {}, { now: () => new Date('2030-01-02T03:04:05.006Z') })).toBe('2030-01-02T03:04:05.006Z');
    });

    it('a long left-associative chain does not recurse', () => {
        const source = Array(990).fill('1').join('+');
        expect(source.length).toBeLessThan(2000);
        expect(evaluate(source, {})).toBe(990);
    });

    it('renderConfig renders strings anywhere except expression fields, and not keys', () => {
        const schema = { type: 'object', properties: { condition: { type: 'string', format: 'expression' }, values: { type: 'object' } } };
        const out = renderConfig({ condition: 'a > 1', values: { '{{ k }}': 'v {{ a }}', list: ['{{ a }}', 5, true, null] }, n: 3 }, schema, { a: 2, k: 'key' });
        expect(out).toEqual({ condition: true, values: { '{{ k }}': 'v 2', list: [2, 5, true, null] }, n: 3 });
    });
});
