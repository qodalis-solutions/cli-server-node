/**
 * `bindNamedParameters` against the shared vectors (fixtures/reports-param-binding-vectors.json: the Python and .NET
 * servers run the same file), plus what a JSON file cannot hold (Dates).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { bindNamedParameters, hasParameters, MissingParameterError, SqlParameterStyle } from '@qodalis/cli-server-abstractions';

interface Vector {
    name: string;
    query: string;
    parameters: Record<string, unknown>;
    style: SqlParameterStyle;
    sql?: string;
    values?: unknown;
    error?: { code: string; parameter: string };
}

const vectors: Vector[] = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'reports-param-binding-vectors.json'), 'utf8'));

describe('bindNamedParameters vectors', () => {
    it('has at least 25 cases', () => {
        expect(vectors.length).toBeGreaterThanOrEqual(25);
    });

    for (const v of vectors) {
        it(v.name, () => {
            if (v.error) {
                let thrown: unknown;
                try {
                    bindNamedParameters(v.query, v.parameters, v.style);
                } catch (e) {
                    thrown = e;
                }
                expect(thrown).toBeInstanceOf(MissingParameterError);
                expect((thrown as MissingParameterError).code).toBe(v.error.code);
                expect((thrown as MissingParameterError).parameter).toBe(v.error.parameter);
                expect((thrown as Error).message).toContain(`@${v.error.parameter}`);
                return;
            }
            const bound = bindNamedParameters(v.query, v.parameters, v.style);
            expect(bound.sql).toBe(v.sql);
            expect(bound.values).toEqual(v.values);
        });
    }
});

describe('bindNamedParameters values', () => {
    it('passes Date objects through', () => {
        const d = new Date('2026-12-19T10:00:00Z');
        expect(bindNamedParameters('SELECT @d', { d }, 'dollar').values[0]).toBe(d);
        expect(bindNamedParameters('SELECT @d', { d }, 'question').values[0]).toBe(d);
        expect(bindNamedParameters('SELECT @d', { d }, 'named').values.d).toBe(d);
    });

    it('treats undefined as missing and null as a value', () => {
        expect(() => bindNamedParameters('SELECT @a', { a: undefined }, 'dollar')).toThrow(MissingParameterError);
        expect(bindNamedParameters('SELECT @a', { a: null }, 'dollar').values).toEqual([null]);
    });

    it('does not read inherited properties as values', () => {
        expect(() => bindNamedParameters('SELECT @toString', {}, 'dollar')).toThrow(MissingParameterError);
    });

    it('hasParameters is false for none', () => {
        expect(hasParameters(undefined)).toBe(false);
        expect(hasParameters({})).toBe(false);
        expect(hasParameters({ a: 1 })).toBe(true);
    });
});
