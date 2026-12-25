/** The third set of expression vectors (flows-expression-vectors-3.json): what may read `secrets`. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { evaluate, renderCommandTemplate, renderTemplate } from '../../plugins/flows/expression';

const file = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures', 'flows-expression-vectors-3.json'), 'utf8')) as {
    cases: Array<{ name: string; expression?: string; template?: string; command?: string; context: unknown; result?: unknown; refused?: boolean; message?: string }>;
};

describe('expression vectors 3', () => {
    it.each(file.cases.map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', (_n, c) => {
        const run = () => (c.command !== undefined ? renderCommandTemplate(c.command, c.context) : c.template !== undefined ? renderTemplate(c.template, c.context) : evaluate(c.expression!, c.context));
        if (c.refused) expect(run).toThrow(c.message ?? 'secrets can only be read');
        else expect(run()).toEqual(c.result ?? null);
    });
});
