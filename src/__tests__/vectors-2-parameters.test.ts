/** The shared parameter vectors (parameters-vectors.json): the list, its canonical form, its JSON Schema and the check of values. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { canonicalizeParameters, checkParameterValues, parametersToSchema, validateParameters } from '@qodalis/cli-server-abstractions';

const file = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures', 'parameters-vectors.json'), 'utf8'));
const sorted = (l: Array<{ code: string; field: string }>) => [...l].map((i) => `${i.code} ${i.field}`).sort();

describe('parameter vectors', () => {
    it.each(file.validate.map((c: any, i: number) => [`${i}: ${c.name}`, c]))('validate %s', (_n, c: any) => {
        const issues = validateParameters(c.params, c.field).map((i) => ({ code: i.code, field: i.field }));
        expect(sorted(issues)).toEqual(sorted(c.issues));
        for (const i of validateParameters(c.params, c.field)) expect(i.severity).toBe('error');
    });
    it.each(file.canonical.map((c: any, i: number) => [`${i}: ${c.name}`, c]))('canonical %s', (_n, c: any) => {
        const out = canonicalizeParameters(c.params);
        expect(out).toEqual(c.result);
        expect(out.map((o) => Object.keys(o))).toEqual(c.result.map((o: object) => Object.keys(o)));
    });
    it.each(file.schema.map((c: any, i: number) => [`${i}: ${c.name}`, c]))('schema %s', (_n, c: any) => {
        expect(parametersToSchema(c.params)).toEqual(c.schema);
    });
    it.each(file.check.map((c: any, i: number) => [`${i}: ${c.name}`, c]))('check %s', (_n, c: any) => {
        if (c.error) {
            let thrown: { code?: string; field?: string } | undefined;
            try {
                checkParameterValues(c.params, c.values);
            } catch (e) {
                thrown = e as never;
            }
            expect({ code: thrown?.code, field: thrown?.field }).toEqual(c.error);
        } else expect(checkParameterValues(c.params, c.values)).toEqual(c.result);
    });
});
