/** The shared custom action vectors (flows-actions-vectors-3.json): the definition text read, validated and canonicalized. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { parseActionText } from '../../plugins/flows/actions/parse';
import { canonicalizeAction, validateAction, type ActionDefinition } from '../../plugins/flows/actions/model';

const file = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures', 'flows-actions-vectors-3.json'), 'utf8')) as {
    cases: Array<{ name: string; text: string; canonical?: unknown; issues: Array<{ code: string; field: string }> }>;
};

describe('action vectors 3', () => {
    it.each(file.cases.map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', (_n, c) => {
        const parsed = parseActionText(c.text);
        const issues = validateAction(parsed).map((i) => ({ code: i.code, field: i.field }));
        expect(issues.sort((a, b) => a.field.localeCompare(b.field))).toEqual([...c.issues].sort((a, b) => a.field.localeCompare(b.field)));
        if (!c.issues.length) expect(canonicalizeAction(parsed as unknown as ActionDefinition)).toEqual(c.canonical);
    });
});
