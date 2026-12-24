/** The config schema check (the JSON Schema subset of contract section 7): codes, dotted fields, formats. */
import { describe, it, expect } from 'vitest';
import { checkConfig, cronProblem, isTimeZone } from '../../plugins/flows/steps/check-config';

describe('checkConfig', () => {
    const schema = {
        type: 'object',
        required: ['name'],
        properties: {
            name: { type: 'string' },
            n: { type: 'integer', minimum: 1, maximum: 5 },
            x: { type: 'number' },
            on: { type: 'boolean' },
            mode: { type: 'string', enum: ['a', 'b'] },
            list: { type: 'array', items: { type: 'string' } },
            free: { type: 'object' },
            nested: { type: 'object', properties: { inner: { type: 'string' } }, required: ['inner'] },
            cond: { type: 'string', format: 'expression' },
            any: {},
        },
    };
    const codes = (config: Record<string, unknown>) => checkConfig(schema, config).map((i) => `${i.code}:${i.field}`);

    it('a valid config has no issue', () => {
        expect(codes({ name: 'x', n: 3, x: 1.5, on: true, mode: 'a', list: ['a'], free: { k: [1, { z: 'ok' }] }, nested: { inner: 'i' }, cond: 'a > 1', any: [1, 'two'] })).toEqual([]);
    });

    it('missing_field: a required field absent, null or empty, also nested', () => {
        expect(codes({})).toEqual(['missing_field:name']);
        expect(codes({ name: null })).toEqual(['missing_field:name']);
        expect(codes({ name: '' })).toEqual(['missing_field:name']);
        expect(codes({ name: 'x', nested: {} })).toEqual(['missing_field:nested.inner']);
    });

    it('invalid_field: type, enum, range and unknown key, with dotted paths', () => {
        expect(codes({ name: 5 })).toEqual(['invalid_field:name']);
        expect(codes({ name: 'x', n: 6, x: 'a', on: 'true', mode: 'c' }).sort()).toEqual(['invalid_field:mode', 'invalid_field:n', 'invalid_field:on', 'invalid_field:x']);
        expect(codes({ name: 'x', n: 1.5 })).toEqual(['invalid_field:n']);
        expect(codes({ name: 'x', list: ['a', 2] })).toEqual([]); // a number in a list of strings is accepted (section 7)
        expect(codes({ name: 'x', list: ['a', true] })).toEqual(['invalid_field:list.1']);
        expect(codes({ name: 'x', free: 'no' })).toEqual(['invalid_field:free']);
        expect(codes({ name: 'x', extra: 1 })).toEqual(['invalid_field:extra']);
        expect(codes({ name: 'x', nested: { inner: 'i', more: 1 } })).toEqual(['invalid_field:nested.more']);
        expect(checkConfig({ ...schema, additionalProperties: true }, { name: 'x', extra: 1 })).toEqual([]);
    });

    it('invalid_expression: an expression field and a {{ }} in any string, with the dotted path', () => {
        expect(codes({ name: 'x', cond: 'a >' })).toEqual(['invalid_expression:cond']);
        expect(codes({ name: 'a {{ b +', free: { deep: ['{{ ) }}'] } }).sort()).toEqual(['invalid_expression:free.deep.0', 'invalid_expression:name']);
        expect(codes({ name: 'a {{ b }} c' })).toEqual([]);
    });

    it('cron, time zone and duration formats', () => {
        const formats = { type: 'object', properties: { c: { type: 'string', format: 'cron' }, z: { type: 'string', format: 'time-zone' }, d: { type: 'string', format: 'duration' } } };
        const bad = (config: Record<string, unknown>) => checkConfig(formats, config).map((i) => i.field);
        expect(bad({ c: '*/5 0-6 1,15 * 1-5', z: 'Europe/Bucharest', d: '1.5h' })).toEqual([]);
        expect(bad({ c: '* * * *', z: 'Mars/Base', d: '5' })).toEqual(['c', 'z', 'd']);
        // a placeholder is rendered later and checked then
        expect(bad({ c: '{{ vars.cron }}', z: '{{ vars.zone }}', d: '{{ vars.d }}' })).toEqual([]);
    });

    it('cronProblem: five fields of digits and * / , - within range', () => {
        for (const ok of ['* * * * *', '0 0 * * 0', '*/15 9-17 * * 1-5', '0,30 * 1 1 7', '5/10 * * * *']) expect(cronProblem(ok), ok).toBeUndefined();
        for (const bad of ['* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '5-1 * * * *', '*/0 * * * *', '? * * * *', '@daily', 'L * * * *', '* * * JAN *', '* * * * MON']) {
            expect(cronProblem(bad), bad).toBeDefined();
        }
    });

    it('isTimeZone: IANA names only', () => {
        expect(isTimeZone('UTC')).toBe(true);
        expect(isTimeZone('America/New_York')).toBe(true);
        expect(isTimeZone('Nowhere/City')).toBe(false);
        expect(isTimeZone('')).toBe(false);
    });
});

