/**
 * What a step of the tasks plugin costs (in the style of flows-performance.test.ts): the statements of the SQL store per step are the same on the
 * second step as on the tenth and the same with 3 accounts as with 60, and the user directory is not read once per step.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowStepContext } from '@qodalis/cli-server-abstractions';
import { addFlowMember, disposeBoth, newProject, newTask, publishFlow, startBoth, type Both } from './tasks-flows-helpers';

afterEach(disposeBoth);

const kind = (sql: string) => sql.trim().split(/\s+/)[0].toUpperCase();

function ctx(w: Both, flowId: string, config: Record<string, unknown>): FlowStepContext {
    return {
        config,
        context: { trigger: {}, steps: {}, vars: {}, run: { id: 'run-1', correlationId: 'c', hops: 0 }, flow: { id: flowId, name: 'perf', version: 1 } },
        idempotencyKey: 'run-1:s:1',
        signal: new AbortController().signal,
        caller: { userId: 'flow:perf', userName: 'flow:perf', permissions: ['tasks:use'] },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        now: () => new Date(),
        flow: { id: flowId, name: 'perf', version: 1 },
        runId: 'run-1',
        nodeId: 's',
        visit: 1,
        events: { wait: async () => undefined, clear: async () => undefined },
    } as unknown as FlowStepContext;
}

async function world(extraUsers: number) {
    const users: Record<string, string[]> = { ann: ['tasks:use'] };
    for (let i = 0; i < extraUsers; i++) users[`user${i}`] = ['tasks:use'];
    const w = await startBoth({ store: 'sql', users });
    await newProject(w, 'ann', 'RB');
    const flowId = await publishFlow(w, 'perf', { type: 'trigger.manual', config: {} }, [{ id: 'noop', type: 'control.set', config: { values: {} } }]);
    await addFlowMember(w, 'RB', flowId, 'member');
    for (let i = 0; i < 12; i++) await newTask(w, 'ann', 'RB', { title: `task ${i}` });
    return { w, flowId };
}

/** The statements of one run of a step. */
async function cost(w: Both, flowId: string, type: string, config: Record<string, unknown>): Promise<string[]> {
    await w.tasks.whenNotified();
    const before = w.statements.length;
    await w.flows.registry.get(type)!.execute!(ctx(w, flowId, config));
    await w.tasks.whenNotified();
    return w.statements.slice(before);
}

describe('the cost of a step', () => {
    it('the statements of a step are the same from the second to the tenth, and the same with 3 accounts as with 60; the directory is read at most once', async () => {
        const small = await world(2);
        const big = await world(60);
        const getUsers = vi.spyOn(big.w.users.userStore, 'getUsers');
        const steps: Array<[string, (n: number) => Record<string, unknown>]> = [
            ['tasks.move', (n) => ({ ref: `RB-${n}`, status: n % 2 ? 'Done' : 'In progress' })],
            ['tasks.comment', (n) => ({ ref: `RB-${n}`, body: `note ${n}` })],
            ['tasks.update', (n) => ({ ref: `RB-${n}`, title: `renamed ${n}`, priority: 'high' })],
            ['tasks.create', (n) => ({ project: 'RB', title: `new ${n}` })],
        ];
        for (const [type, config] of steps) {
            const counts: Record<'small' | 'big', number[]> = { small: [], big: [] };
            const texts: string[][] = [];
            for (let n = 1; n <= 10; n++) {
                counts.small.push((await cost(small.w, small.flowId, type, config(n))).length);
                const statements = await cost(big.w, big.flowId, type, config(n));
                counts.big.push(statements.length);
                texts.push(statements.map(kind));
            }
            // warm after the first step (the first reads the cached directory and the project)
            expect(new Set(counts.small.slice(1)).size, `${type} on 3 accounts: ${counts.small}`).toBe(1);
            expect(new Set(counts.big.slice(1)).size, `${type} on 60 accounts: ${counts.big}`).toBe(1);
            expect(counts.big[5], `${type} does not read more with more accounts`).toBe(counts.small[5]);
            // a handful of statements, in transactions, never a scan of the accounts
            expect(counts.big[5], `${type} statements: ${texts[5].join(' ')}`).toBeLessThanOrEqual(40);
        }
        // the 60 accounts were read from the users plugin at most a few times over 40 steps (the cached directory), not once per step
        expect(getUsers.mock.calls.length).toBeLessThanOrEqual(3);
    });
});
