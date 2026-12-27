/**
 * Names a SQL statement declares or assigns itself (`DECLARE @x`, `SET @x = 1`, `@x := 1`, `SELECT @x = 1`, `INTO @x`)
 * are its own variables, not parameters: no value is needed, a supplied value is not used and is reported in the
 * answer's `messages`. The cases are shared (`2026-12-27-sql-declared-names-vectors.json`: the Python and .NET servers
 * run the same file); the rule is in the doc comment of `declaredNames` and in the plugin README.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { bindNamedParameters, declaredNames, ignoredParameterMessages, MissingParameterError, SqlParameterStyle } from '@qodalis/cli-server-abstractions';
import { DataExplorerExecutor, DataExplorerRegistry } from '@qodalis/cli-server-plugin-data-explorer';
import { DataExplorerExecutionContext, DataExplorerLanguage, DataExplorerProviderOptions, DataExplorerResultSet } from '@qodalis/cli-server-abstractions';

/** The Python driver styles `format` (`%s`) and `pyformat` (`%(name)s`) read the SQL as `question` and `named` do; Node has no such drivers. */
const READS_AS: Record<string, SqlParameterStyle> = { format: 'question', pyformat: 'named' };
const styleOf = (style: string): SqlParameterStyle => READS_AS[style] ?? (style as SqlParameterStyle);
const isPythonDriverStyle = (style: string): boolean => style in READS_AS;

interface DeclaredCase {
    name: string;
    query: string;
    style: string;
    declared: string[];
}

interface BindCase {
    name: string;
    query: string;
    parameters: Record<string, unknown>;
    style: string;
    scriptDeclared?: string[];
    sql?: string;
    values?: unknown;
    declared?: string[];
    ignored?: string[];
    error?: { code: string; parameter: string };
}

const FILE = '2026-12-27-sql-declared-names-vectors.json';
const COPY = join(__dirname, 'fixtures', FILE);
const SPEC = join(__dirname, '..', '..', '..', 'wt-dx-web-cli', 'docs', 'superpowers', 'specs', FILE);
const vectors: { declared: DeclaredCase[]; bind: BindCase[] } = JSON.parse(readFileSync(COPY, 'utf8'));

import { confirmedRun } from './helpers/dx-confirm';

describe('declared names: the shared cases', () => {
    it('has the shared cases', () => {
        expect([vectors.declared.length, vectors.bind.length]).toEqual([38, 10]);
    });

    it.skipIf(!existsSync(SPEC))('the fixture is byte-identical to the spec file', () => {
        expect(readFileSync(COPY, 'utf8')).toBe(readFileSync(SPEC, 'utf8'));
    });

    for (const v of vectors.declared) {
        it(`declared: ${v.name}`, () => {
            expect(declaredNames(v.query, styleOf(v.style))).toEqual(v.declared);
        });
    }

    for (const v of vectors.bind) {
        it(`bind: ${v.name}`, () => {
            if (v.error) {
                let thrown: unknown;
                try {
                    bindNamedParameters(v.query, v.parameters, styleOf(v.style), v.scriptDeclared);
                } catch (e) {
                    thrown = e;
                }
                expect(thrown).toBeInstanceOf(MissingParameterError);
                expect((thrown as MissingParameterError).code).toBe(v.error.code);
                expect((thrown as MissingParameterError).parameter).toBe(v.error.parameter);
                return;
            }
            const bound = bindNamedParameters(v.query, v.parameters, styleOf(v.style), v.scriptDeclared);
            // The placeholders of the Python drivers (`%s`, `%(p)s`) have no Node counterpart: only the names are compared
            if (!isPythonDriverStyle(v.style)) {
                expect(bound.sql).toBe(v.sql);
                expect(bound.values).toEqual(v.values);
            }
            expect(bound.declared).toEqual(v.declared);
            expect(bound.ignored).toEqual(v.ignored);
        });
    }
});

describe('ignoredParameterMessages', () => {
    it('gives one message per supplied name, in the order the statement writes them', () => {
        expect(ignoredParameterMessages('DECLARE @b int; DECLARE @a int; SELECT @p', { a: 1, b: 2, p: 3 }, 'named')).toEqual([
            'The value given for @b is not used: the statement declares or assigns @b itself.',
            'The value given for @a is not used: the statement declares or assigns @a itself.',
        ]);
    });

    it('names the supplied spelling and the statement\'s', () => {
        expect(ignoredParameterMessages('SET @Total = 1', { TOTAL: 1 }, 'question')).toEqual([
            'The value given for @TOTAL is not used: the statement declares or assigns @Total itself.',
        ]);
    });

    it('gives none without parameters, without a declared name or for PostgreSQL', () => {
        expect(ignoredParameterMessages('DECLARE @x int', undefined, 'named')).toEqual([]);
        expect(ignoredParameterMessages('DECLARE @x int', {}, 'named')).toEqual([]);
        expect(ignoredParameterMessages('SELECT @p', { p: 1 }, 'named')).toEqual([]);
        expect(ignoredParameterMessages('SET @x = 1', { x: 1 }, 'dollar')).toEqual([]);
    });
});

describe('through the executor', () => {
    function setup(dialect: 'mssql' | 'mysql' | 'postgres') {
        const seen: { query: string; parameters?: Record<string, unknown> }[] = [];
        const set = (): DataExplorerResultSet => ({ columns: ['x'], rows: [[1]], rowCount: 1, truncated: false, executionTimeMs: 0 });
        const registry = new DataExplorerRegistry();
        registry.register(
            {
                executeAsync: async (c: DataExplorerExecutionContext) => {
                    seen.push({ query: c.query, parameters: c.parameters });
                    return { success: true, source: 'db', ...set(), error: null, executionTimeMs: 0 };
                },
                executeBatchAsync: async (c: DataExplorerExecutionContext, statements: string[]) => {
                    statements.forEach((query) => seen.push({ query, parameters: c.parameters }));
                    return statements.map(() => set());
                },
            } as never,
            { name: 'db', description: '', language: DataExplorerLanguage.Sql, dialect, readOnly: false } as DataExplorerProviderOptions,
        );
        return { executor: new DataExplorerExecutor(registry), seen };
    }

    it('reports the value given for a name a T-SQL script declares itself', async () => {
        const { executor } = setup('mssql');
        const result = await executor.executeAsync({ source: 'db', query: 'DECLARE @x int = 1; SELECT @x, @p', parameters: { x: 5, p: 7 } });
        expect(result.success).toBe(true);
        expect(result.messages).toContain('The value given for @x is not used: the statement declares or assigns @x itself.');
    });

    it('reports it for a single MySQL statement and says nothing for PostgreSQL', async () => {
        const my = await confirmedRun(setup('mysql').executor, { source: 'db', query: 'SET @x := 1', parameters: { x: 5, p: 7 } });
        expect(my.success).toBe(true);
        expect((my.messages ?? []).filter((m) => m.includes('not used'))).toEqual(['The value given for @x is not used: the statement declares or assigns @x itself.']);
        const pg = await setup('postgres').executor.executeAsync({ source: 'db', query: 'SELECT 1', parameters: { x: 5 } });
        expect((pg.messages ?? []).filter((m) => m.includes('not used'))).toEqual([]);
    });
});
