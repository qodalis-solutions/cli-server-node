/** The shared read-only SQL vectors (flows-sql-guard-vectors-3.json): the check of databases.query, per dialect. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { notReadOnly } from '../../plugins/databases/flow-steps';

const file = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures', 'flows-sql-guard-vectors-3.json'), 'utf8')) as {
    cases: Array<{ name: string; dialect: 'postgres' | 'mysql' | 'mssql' | 'sqlite'; sql: string; refused: boolean; why?: string }>;
};

describe('sql guard vectors 3', () => {
    it.each(file.cases.map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', (_n, c) => {
        const problem = notReadOnly(c.sql, c.dialect);
        expect(problem !== undefined).toBe(c.refused);
        if (c.why) expect(problem?.toLowerCase()).toContain(c.why.toLowerCase());
    });
});
