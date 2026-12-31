/**
 * Flows migration step 13 (what a plugin made a flow from, `RecipeJson`) on real PostgreSQL, MySQL and SQL Server (QD_TEST_POSTGRES, QD_TEST_MYSQL, QD_TEST_MSSQL; skipped without them):
 * a database with flows in it goes back to step 12 and up to 13 again, the rows stay and read, and a recipe is stored after it.
 */
import { describe, expect, it } from 'vitest';
import { REAL_KINDS, openPool } from './tasks-test-helpers';
import { FLOWS_TABLES, SqlFlowsStore, flowsMigrations } from '../../plugins/flows/sql-store';
import type { FlowRecord } from '../../plugins/flows/store';

const at = '2026-12-31T10:00:00.000Z';
const flow = (id: string): FlowRecord => ({
    id, name: `flow-${id}`, title: `Flow ${id}`, description: '', enabled: false, publishedVersion: null, hasDraftChanges: true, trigger: { type: 'trigger.manual' }, limits: { maxConcurrentRuns: 10, overlap: 'queue', maxQueued: 1000 },
    runners: null, scope: null, origin: 'ui', originSource: null, originDetail: null, contentHash: null, missing: false, enabledBySource: false, lastRun: null, createdAt: at, createdBy: 'root', updatedAt: at, updatedBy: 'root',
    draft: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }], edges: [] }, draftRevision: 1,
} as FlowRecord);

(REAL_KINDS.length ? describe.each(REAL_KINDS.map((k) => [k])) : describe.skip.each([['postgres' as const]]))('flows step 13 on a real database (%s)', (kind) => {
    it('a database with flows goes down to step 12 and up to 13 again: the flows stay, the recipe column comes back empty and takes a recipe', async () => {
        const { connection, close } = await openPool(kind as never);
        const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
        const store = new SqlFlowsStore({ connection, tablePrefix: prefix });
        try {
            await store.ready();
            await store.insertFlow(flow('f1'));
            await store.insertFlow(flow('f2'));
            const steps = await flowsMigrations({ tablePrefix: prefix }).load();
            expect(steps.map((s: any) => s.id).slice(-2)).toEqual(['12', '13']);
            // back to the released schema (step 12): the column is gone and the flows are still there
            await connection.session((s: any) => steps[12].down!(s));
            expect((await store.getFlow('f1'))?.name).toBe('flow-f1');
            // the upgrade: the column is added empty, the rows read back without a recipe, and a recipe is kept after it
            await connection.session((s: any) => steps[12].up(s));
            expect((await store.getFlow('f2'))?.recipe).toBeUndefined();
            await store.setFlowState('f2', { recipe: { recipe: 'notify-me', params: {}, hash: 'h' } } as never, { updatedAt: at });
            expect((await store.getFlow('f2'))?.recipe).toMatchObject({ recipe: 'notify-me' });
            expect((await store.getFlow('f1'))?.name).toBe('flow-f1');
        } finally {
            const quote = (n: string) => (kind === 'mysql' ? `\`${n}\`` : kind === 'mssql' ? `[${n}]` : `"${n}"`);
            for (const table of [...FLOWS_TABLES].reverse().concat(['MigrationRuns', 'Migrations'] as never)) await connection.session((x: any) => x.exec(`DROP TABLE IF EXISTS ${quote(`${prefix}${table}`)}`));
            await close();
        }
    });
});
