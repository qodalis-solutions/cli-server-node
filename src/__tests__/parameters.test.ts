/** The shared parameter model: validation, schema, value check. */
import { describe, expect, it } from 'vitest';
import { canonicalizeParameters, checkParameterValues, parametersToSchema, validateParameters, type ParameterDefinition } from '@qodalis/cli-server-abstractions';

const list: ParameterDefinition[] = [
    { name: 'name', title: 'Name', type: 'string', required: true, default: 'world' },
    { name: 'count', type: 'number', required: true },
    { name: 'level', type: 'select', options: ['low', 'high'], default: 'low', description: 'How loud' },
    { name: 'loud', type: 'boolean' },
    { name: 'note', type: 'text' },
    { name: 'extra', type: 'json' },
];

describe('validateParameters', () => {
    it('accepts a good list and an absent one', () => {
        expect(validateParameters(list)).toEqual([]);
        expect(validateParameters(undefined)).toEqual([]);
    });
    it('reports names, types, options, defaults, duplicates and the limit with the field path', () => {
        const f = (l: unknown, field?: string) => validateParameters(l, field).map((i) => [i.code, i.field]);
        expect(f('x')).toEqual([['invalid_field', 'params']]);
        expect(f([{ name: 'Bad', type: 'string' }])).toEqual([['invalid_field', 'params.0.name']]);
        expect(f([{ name: 'a', type: 'string' }, { name: 'a', type: 'string' }])).toEqual([['invalid_field', 'params.1.name']]);
        expect(f([{ name: 'a', type: 'colour' }], 'inputs')).toEqual([['invalid_field', 'inputs.0.type']]);
        expect(f([{ name: 'a', type: 'select' }])).toEqual([['missing_field', 'params.0.options']]);
        expect(f([{ name: 'a', type: 'select', options: ['x', 'x'] }])).toEqual([['missing_field', 'params.0.options']]);
        expect(f([{ name: 'a', type: 'string', options: ['x'] }])).toEqual([['invalid_field', 'params.0.options']]);
        expect(f([{ name: 'a', type: 'select', options: ['x'], default: 'y' }])).toEqual([['invalid_field', 'params.0.default']]);
        expect(f([{ name: 'a', type: 'number', default: '1' }])).toEqual([['invalid_field', 'params.0.default']]);
        expect(f([{ name: 'a', type: 'string', required: 'yes' }])).toEqual([['invalid_field', 'params.0.required']]);
        expect(f(Array.from({ length: 31 }, (_, i) => ({ name: `p${i}`, type: 'string' })))).toEqual([['invalid_field', 'params']]);
        expect(validateParameters([{ name: 'a', type: 'string', default: 'x' }], 'params', (v, at) => [{ code: 'custom', field: at, message: v, severity: 'error' }]).map((i) => i.field)).toEqual(['params.0.default']);
    });
});

describe('parametersToSchema', () => {
    it('titles, descriptions, defaults, enum, multiline and required (only without a default)', () => {
        expect(parametersToSchema(list)).toEqual({
            type: 'object',
            properties: {
                name: { type: 'string', title: 'Name', default: 'world' },
                count: { type: 'number', title: 'count' },
                level: { type: 'string', enum: ['low', 'high'], title: 'level', description: 'How loud', default: 'low' },
                loud: { type: 'boolean', title: 'loud' },
                note: { type: 'string', format: 'multiline', title: 'note' },
                extra: { title: 'extra' },
            },
            required: ['count'],
        });
        expect(parametersToSchema(undefined)).toEqual({ type: 'object', properties: {} });
    });
});

describe('checkParameterValues', () => {
    it('applies defaults, keeps typed values and leaves optional ones absent', () => {
        expect(checkParameterValues(list, { count: 3, loud: true, extra: { a: 1 } })).toEqual({ name: 'world', count: 3, level: 'low', loud: true, extra: { a: 1 } });
        expect(checkParameterValues(list, { count: 1, name: '' })).toMatchObject({ name: 'world' });
        expect(checkParameterValues(undefined, undefined)).toEqual({});
    });
    it('invalid_input with the field: unknown name, wrong type, select outside options, missing required', () => {
        const fail = (values: unknown) => {
            try {
                checkParameterValues(list, values);
            } catch (err) {
                return [(err as { code: string }).code, (err as { field: string }).field];
            }
            return null;
        };
        expect(fail({})).toEqual(['invalid_input', 'count']);
        expect(fail({ count: 1, nope: 1 })).toEqual(['invalid_input', 'nope']);
        expect(fail({ count: '1' })).toEqual(['invalid_input', 'count']);
        expect(fail({ count: 1, level: 'mid' })).toEqual(['invalid_input', 'level']);
        expect(fail({ count: 1, loud: 'yes' })).toEqual(['invalid_input', 'loud']);
        expect(fail({ count: 1, extra: 5 })).toEqual(['invalid_input', 'extra']);
        expect(fail([1])).toEqual(['invalid_input', '']);
    });
});

describe('canonicalizeParameters', () => {
    it('drops empty members and keeps required only when true', () => {
        expect(canonicalizeParameters([{ name: 'a', type: 'select', options: ['x'], title: '', required: false, default: null }])).toEqual([{ name: 'a', type: 'select', options: ['x'] }]);
    });
});
