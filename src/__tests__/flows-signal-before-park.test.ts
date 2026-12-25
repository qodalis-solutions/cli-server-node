/**
 * A signal that arrives before its step is parked is kept (contract 7c/9): the step made something answerable (a task, a child run,
 * an event wait) and is still executing when the answer comes. Forced by holding the checkpoint that parks the run.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createCliServer } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import type { FlowRunRecord, FlowRunStepRecord } from '../../plugins/flows/store';

/** A store whose "run parks on a signal" write waits until the test lets it through. */
class HoldStore extends MemoryFlowsStore {
    private gate: Promise<void> | undefined;
    private open: (() => void) | undefined;
    private entered: (() => void) | undefined;
    reached: Promise<void> = Promise.resolve();

    /** The next parking write of a run (a signal wait) stops here until `release()`. */
    holdNext(runFlowName?: string): void {
        this.gate = new Promise((resolve) => (this.open = resolve));
        this.reached = new Promise((resolve) => (this.entered = resolve));
        this.only = runFlowName;
    }
    private only: string | undefined;
    release(): void {
        this.open?.();
    }
    override async saveRun(run: FlowRunRecord, claimToken: string, steps?: { insert?: FlowRunStepRecord[]; update?: FlowRunStepRecord[] }): Promise<boolean> {
        const parks = run.status === 'waiting' && run.state.tokens[0]?.signal === true && (!this.only || run.flowName === this.only);
        if (parks && this.gate) {
            const gate = this.gate;
            this.gate = undefined;
            this.entered?.();
            await gate;
        }
        return super.saveRun(run, claimToken, steps);
    }
}

const open: Array<{ cli: ReturnType<typeof createCliServer>; flows: CliFlowsPluginResult }> = [];
afterEach(async () => {
    for (const { cli, flows } of open.splice(0)) {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function start() {
    const store = new HoldStore();
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const flows = new CliFlowsBuilder().useStore(store).setConsoleDir(false).setTaskSweep(0).setSettings(() => ({ maxParallelRuns: 10, workerIntervalMs: 50 })).build();
    cli.mountPlugin(flows);
    await flows.ready;
    open.push({ cli, flows });
    return { store, cli, flows };
}
const node = (id: string, type: string, config: object = {}) => ({ id, type, config });
const edge = (from: string, to: string, port = 'out') => ({ id: `${from}_${to}_${port}`, from, to, port });
const publish = async (flows: CliFlowsPluginResult, name: string, definition: object) => {
    const f = await flows.service.create(SYSTEM_CALLER, { name, definition: definition as never });
    await flows.service.publish(SYSTEM_CALLER, f.id, {});
    return f;
};
const finished = async (flows: CliFlowsPluginResult, runId: string, ms = 5000) => {
    for (let i = 0; i < ms / 20; i++) {
        const run = await flows.service.run(SYSTEM_CALLER, runId);
        if (['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return run;
        await wait(20);
    }
    return flows.service.run(SYSTEM_CALLER, runId);
};

describe('a signal that comes before the step is parked', () => {
    it('a task completed before the run parks: the answer is kept and the run goes on by the outcome', async () => {
        const { store, flows } = await start();
        await publish(flows, 'ask', { schema: 1, nodes: [node('trigger', 'trigger.manual'), node('ask', 'human.task', { title: 'Approve?', actors: { users: ['ann'] } }), node('yes', 'control.end', { output: 'approved' }), node('no', 'control.end', { output: 'rejected' })], edges: [edge('trigger', 'ask'), edge('ask', 'yes', 'approve'), edge('ask', 'no', 'reject')] });
        store.holdNext();
        const { runId } = await flows.service.startRun('ask', {}, SYSTEM_CALLER);
        await store.reached;
        // the task exists and can be answered, the run has not parked yet
        const task = (await flows.tasks.list(SYSTEM_CALLER as never, { scope: 'all', run: runId, size: 10 } as never)).items[0];
        expect(task).toBeTruthy();
        expect((await flows.service.run(SYSTEM_CALLER, runId)).status).toBe('running');
        await flows.tasks.complete({ userId: 'ann', userName: 'ann', can: () => true, permissions: ['flows:tasks'] } as never, task.id, { outcome: 'approve' });
        store.release();
        const done = await finished(flows, runId);
        expect([done.status, done.output]).toEqual(['completed', 'approved']);
    });

    it('a child run that finishes before the parent parks: the parent takes its output', async () => {
        const { store, flows } = await start();
        await publish(flows, 'child', { schema: 1, nodes: [node('trigger', 'trigger.manual'), node('done', 'control.end', { output: { n: 7 } })], edges: [edge('trigger', 'done')] });
        await publish(flows, 'parent', { schema: 1, permissions: ['flows:run'], nodes: [node('trigger', 'trigger.manual'), node('call', 'control.subflow', { flow: 'child' }), node('done', 'control.end', { output: '{{ steps.call.output.n }}' })], edges: [edge('trigger', 'call'), edge('call', 'done')] });
        store.holdNext('parent');
        const { runId } = await flows.service.startRun('parent', {}, SYSTEM_CALLER);
        await store.reached;
        // longer than the subflow's own retries of the notification, so only a kept signal can save the parent
        await wait(400);
        store.release();
        const done = await finished(flows, runId);
        expect([done.status, done.output]).toEqual(['completed', 7]);
    });

    it('an event that arrives between the subscription and the park: the wait takes it', async () => {
        const { store, cli, flows } = await start();
        await publish(flows, 'waiter', { schema: 1, nodes: [node('trigger', 'trigger.manual'), node('w', 'control.waitForEvent', { event: 'acme:ping', timeout: '1h' }), node('got', 'control.end', { output: '{{ steps.w.output.event.data.n }}' }), node('late', 'control.end', { output: 'timeout' })], edges: [edge('trigger', 'w'), edge('w', 'got'), edge('w', 'late', 'timeout')] });
        store.holdNext();
        const { runId } = await flows.service.startRun('waiter', {}, SYSTEM_CALLER);
        await store.reached;
        await cli.eventBus.publish('acme:ping', { n: 42 });
        await wait(100);
        store.release();
        const done = await finished(flows, runId);
        expect([done.status, done.output]).toEqual(['completed', 42]);
    });

    it('a signal for a step the run is not on, or after it ended, is not kept', async () => {
        const { flows } = await start();
        await publish(flows, 'quick', { schema: 1, nodes: [node('trigger', 'trigger.manual'), node('done', 'control.end')], edges: [edge('trigger', 'done')] });
        const { runId } = await flows.service.startRun('quick', {}, SYSTEM_CALLER);
        const done = await finished(flows, runId);
        expect(done.status).toBe('completed');
        expect(await flows.service.signal(runId, 'done', 1, { port: 'out' })).toBe(false);
        expect(await flows.service.signal(runId, 'nope', 1, { port: 'out' })).toBe(false);
    });
});
