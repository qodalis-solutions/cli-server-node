/**
 * Spec 19.2 (review of the ports): only a step's own create is deduplicated (S1); `canPublish` is asked for every run that is not the published
 * version as it is (S2); guards in a command run by a step judge an account, never the flow's memberships; the order in a plugin trigger; ending
 * more than a page of parked waits; and a flow identity that only the flows engine can make.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { hasCliPermission, isFlowCaller, markFlowCaller } from '@qodalis/cli-server-abstractions';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { callerFromAuth } from '../../plugins/tasks/controller';
import { ORDERS, addFlowMember, disposeBoth, finishedRun, newProject, newTask, publishFlow, startBoth, until, type Both } from './tasks-flows-helpers';

afterEach(disposeBoth);

const USERS: Record<string, string[]> = {
    ann: ['tasks:use', 'flows:read'],
    bob: ['flows:read'],
    eve: ['tasks:use', 'flows:read', 'flows:edit', 'flows:publish', 'flows:run'],
};
const person = (w: Both, name: string) => ({ userId: w.ids[name], userName: name, can: (p: string) => hasCliPermission(USERS[name], p), permissions: USERS[name] });
const noop = [{ id: 'noop', type: 'control.set', config: { values: {} } }];

describe.each(ORDERS)('S1: only the create step is deduplicated (%s)', (order) => {
    it('two `todo add` in one run make two tasks, with sourceRef = the run id', async () => {
        const w = await startBoth({ order, users: USERS, commands: true });
        await newProject(w, 'ann', 'LP');
        const id = await publishFlow(w, 'adder', { type: 'trigger.manual', config: {} }, [
            { id: 'one', type: 'action.command', config: { command: 'todo add "first" -p LP' } },
            { id: 'two', type: 'action.command', config: { command: 'todo add "second" -p LP' } },
        ], ['tasks:use', 'commands:execute']);
        await addFlowMember(w, 'LP', id, 'member');
        const { runId } = await w.flows.service.startRun('adder', {}, SYSTEM_CALLER);
        expect((await finishedRun(w, runId)).status).toBe('completed');
        const list = (await w.api('get', '/tasks?project=LP', 'ann')).body;
        expect(list.total).toBe(2);
        expect((await w.api('get', '/tasks/LP-2', 'ann')).body).toMatchObject({ title: 'second', sourceRef: runId });
    });

    it('two concurrent creates of the same step key on the SQL store make one task; the same run id without a key makes two', async () => {
        const w = await startBoth({ store: 'sql', users: USERS });
        await newProject(w, 'ann', 'RB');
        const id = await publishFlow(w, 'twice', { type: 'trigger.manual', config: {} }, noop);
        await addFlowMember(w, 'RB', id, 'member');
        const caller = (key?: string) => ({ userName: 'flow:twice', permissions: ['tasks:use'], can: (p: string) => p === 'tasks:use', flow: { id, name: 'twice', runId: 'run-9', hops: 0, ...(key ? { key } : {}) } });
        const [a, b] = await Promise.all([w.tasks.service.createTask(caller('run-9:s:1'), { project: 'RB', title: 'Once' }), w.tasks.service.createTask(caller('run-9:s:1'), { project: 'RB', title: 'Once' })]);
        expect(a.ref).toBe(b.ref);
        expect((await w.api('get', '/tasks?project=RB', 'ann')).body.total).toBe(1);
        await w.tasks.service.createTask(caller(), { project: 'RB', title: 'No key 1' });
        await w.tasks.service.createTask(caller(), { project: 'RB', title: 'No key 2' });
        expect((await w.api('get', '/tasks?project=RB', 'ann')).body.total).toBe(3);
    });
});

describe.each(ORDERS)('S2: canPublish for every run that is not the published version as it is (%s)', (order) => {
    async function world() {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'SEC', { private: true });
        const id = await publishFlow(w, 'helper', { type: 'trigger.manual', config: {} }, noop);
        // a second published version, so version 1 is a named older one
        const draft = await w.flows.service.get(SYSTEM_CALLER, id);
        await w.flows.service.saveDraft(SYSTEM_CALLER, id, { definition: { ...draft.definition, nodes: draft.definition.nodes.map((n: any) => (n.id === 'noop' ? { ...n, config: { values: { v: 2 } } } : n)) }, expectedRevision: draft.draftRevision });
        await w.flows.service.publish(SYSTEM_CALLER, id, {});
        await addFlowMember(w, 'SEC', id, 'member');
        return { w, id };
    }

    it('a named older version, a debug run, a debug run with mocks are refused for a non-member; the published version started unchanged is not', async () => {
        const { w, id } = await world();
        const eve = person(w, 'eve');
        await expect(w.flows.service.startRun('helper', { version: 1 }, eve as never)).rejects.toMatchObject({ status: 403, code: 'forbidden' });
        await expect(w.flows.service.startRun('helper', { debug: true }, eve as never)).rejects.toMatchObject({ status: 403 });
        await expect(w.flows.service.startRun('helper', { debug: true, mocks: { noop: { port: 'out' } } }, eve as never)).rejects.toMatchObject({ status: 403 });
        await expect(w.flows.service.startRun('helper', {}, eve as never)).resolves.toMatchObject({ runId: expect.any(String) });
        await expect(w.flows.service.startRun('helper', { version: 2 }, eve as never)).resolves.toMatchObject({ runId: expect.any(String) });
        // the system and an admin of the project are not refused
        await expect(w.flows.service.startRun('helper', { version: 1 }, SYSTEM_CALLER)).resolves.toBeDefined();
        void id;
    });

    it('a replay of a run with changes (another version) is refused the same way; mocks set while debugging are asked too', async () => {
        const { w } = await world();
        const eve = person(w, 'eve');
        const first = await w.flows.service.startRun('helper', {}, SYSTEM_CALLER);
        await finishedRun(w, first.runId);
        await expect(w.flows.service.startRun('helper', { fromRun: first.runId, version: 1 }, eve as never)).rejects.toMatchObject({ status: 403 });
        const dbg = await w.flows.service.startRun('helper', { debug: true, pause: 'first' }, SYSTEM_CALLER);
        await until(async () => (await w.flows.service.run(SYSTEM_CALLER, dbg.runId)).status === 'waiting');
        await expect(w.flows.service.debugAction(eve as never, dbg.runId, { action: 'step', mocks: { noop: { port: 'out' } } })).rejects.toMatchObject({ status: 403 });
    });
});

describe.each(ORDERS)('guards in a command run by a step (%s)', (order) => {
    it('judge an account, not the flow\'s memberships: a flow that is a member of the private project still gets the run data hidden', async () => {
        const w = await startBoth({ order, users: USERS, commands: true });
        await newProject(w, 'ann', 'SEC', { private: true });
        const watch = await publishFlow(w, 'watch', { type: 'trigger.task', config: { on: ['created'], project: 'SEC' } }, noop);
        await addFlowMember(w, 'SEC', watch, 'member');
        await until(() => w.flows.triggers.index.match('task:created').length === 1 || undefined, 'the index');
        await newTask(w, 'ann', 'SEC', { title: 'secret plan' });
        const run = await until(async () => (await w.flows.service.runs(SYSTEM_CALLER, { flow: 'watch', size: 5 })).items[0] as { id: string } | undefined, 'a run');
        await finishedRun(w, run.id);
        const reader = await publishFlow(w, 'reader', { type: 'trigger.manual', config: {} }, [{ id: 'show', type: 'action.command', config: { command: `flows runs show ${run.id}` } }], ['flows:read', 'commands:execute', 'tasks:use']);
        await addFlowMember(w, 'SEC', reader, 'admin');
        const { runId } = await w.flows.service.startRun('reader', {}, SYSTEM_CALLER);
        const done = await finishedRun(w, runId);
        expect(JSON.stringify(done)).not.toContain('secret plan');
        // while a flow that cannot even be told apart from an account is judged as one: the run read through the command is hidden
        const steps = await w.flows.service.steps(SYSTEM_CALLER, runId);
        expect(JSON.stringify(steps)).not.toContain('secret plan');
    });
});

describe('a flow identity only the engine can make', () => {
    it('a request or an adapter that sends a `flow` field does not become a flow; the engine\'s caller does', async () => {
        const forged = { userId: 'u1', userName: 'mallory', permissions: ['tasks:use'], flow: { id: 'f1', name: 'x', hops: 0 } };
        expect(callerFromAuth(forged).flow).toBeUndefined();
        expect(callerFromAuth(forged).userName).toBe('mallory');
        const made = markFlowCaller({ userId: 'flow:x', userName: 'flow:x', permissions: ['tasks:use'], flow: { id: 'f1', name: 'x', hops: 0 } });
        expect(isFlowCaller(made)).toBe(true);
        expect(callerFromAuth(made).flow).toMatchObject({ id: 'f1' });
        // a copy loses the mark
        expect(isFlowCaller({ ...made })).toBe(false);
        expect(callerFromAuth({ ...made }).flow).toBeUndefined();
    });
});
