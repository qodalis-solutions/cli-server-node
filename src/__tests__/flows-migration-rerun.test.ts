/**
 * Flows migration steps 12 and 13 can be run again after a partial failure (MySQL commits DDL at once, so a step that stopped half way is started again from its first statement):
 * every statement is guarded, so a second run over an already migrated table changes nothing and fails nothing.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { sqliteConnection } from '@qodalis/server-plugin-databases';
import { SqlFlowsStore, flowsMigrations } from '../../plugins/flows/sql-store';

describe('flows migration steps 12 and 13 run again', () => {
    it('step 12 (scope columns and index) and step 13 (recipe column) run twice over a migrated table without an error', async () => {
        const connection = sqliteConnection(new Database(':memory:'));
        const store = new SqlFlowsStore({ connection, tablePrefix: '' });
        await store.ready();
        const steps = await flowsMigrations({ tablePrefix: '' }).load();
        expect(steps.map((s: any) => s.id).slice(-2)).toEqual(['12', '13']);
        for (const step of [steps[11], steps[12], steps[11], steps[12]]) await connection.session((s: any) => step.up(s));
        // half way: the columns exist, the index does not (a step that stopped after its second statement)
        await connection.session((s: any) => s.exec('DROP INDEX IF EXISTS "IX_Flows_Scope"'));
        await connection.session((s: any) => steps[11].up(s));
        expect((await connection.session((s: any) => s.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name LIKE '%Scope'"))).length).toBe(1);
    });
});
