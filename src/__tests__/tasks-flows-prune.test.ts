/**
 * Stale flow memberships (spec 19.2 follow-up): a membership of kind `flow` whose flow was deleted while the tasks plugin was not listening is removed
 * once flows is ready (at start-up, when flows is mounted later) and by the daily cleanup; never from an answer that failed or is incomplete.
 */
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowsNamesPort } from '@qodalis/cli-server-abstractions';
import { disposeWorlds, makeProject, startWorld, type TasksWorld } from './tasks-api-helpers';
import { ORDERS, disposeBoth, publishFlow, startBoth } from './tasks-flows-helpers';

afterEach(async () => {
    vi.useRealTimers();
    await disposeWorlds();
    await disposeBoth();
});

const GONE = '11111111-1111-4111-8111-111111111111';
const members = async (w: { tasks: { store: { membershipsOf(k: 'flow', id: string): Promise<unknown[]> } } }, id: string) => (await w.tasks.store.membershipsOf('flow', id)).length;
const addStale = async (w: { tasks: { store: any } }, key: string, flowId: string) => {
    const project = await w.tasks.store.getProject({ key });
    const current = await w.tasks.store.getMembers(project.id);
    await w.tasks.store.replaceMembers(project.id, [...current, { projectId: project.id, kind: 'flow', subjectId: flowId, role: 'member' }], new Date().toISOString());
};
const fakeFlows = (port: Partial<FlowsNamesPort> & Record<string, unknown>) => ({ prefix: '/api/v1/qcli/flows-fake', router: express.Router(), shared: [{ name: 'flows', value: port }] });
async function tasksWorld(): Promise<TasksWorld> {
    const w = await startWorld({ users: { ann: ['tasks:use'] } });
    await makeProject(w, 'root');
    return w;
}

describe('pruning stale flow memberships', () => {
    it.each(ORDERS)('a membership of a missing flow is removed when flows is ready, and one of an existing flow stays (%s)', async (order) => {
        const w = await startBoth({ order, users: { ann: ['tasks:use'] } });
        await w.api('post', '/projects', 'root', { key: 'RB', name: 'RB' }).expect(201);
        const live = await publishFlow(w, 'alive', { type: 'trigger.manual', config: {} }, [{ id: 'n', type: 'control.set', config: { values: {} } }]);
        await addStale(w, 'RB', GONE);
        await addStale(w, 'RB', live);
        const result = await w.tasks.service.pruneStaleFlowMembers();
        expect(result).toMatchObject({ removed: 1 });
        expect(await members(w, GONE)).toBe(0);
        expect(await members(w, live)).toBe(1);
        const changed = w.events.filter((e) => e.type === 'task:project-changed');
        expect(changed.length).toBeGreaterThan(0);
        // idempotent
        expect(await w.tasks.service.pruneStaleFlowMembers()).toMatchObject({ removed: 0 });
    });

    it('the daily cleanup prunes too', async () => {
        const w = await startBoth({ users: { ann: ['tasks:use'] } });
        await w.api('post', '/projects', 'root', { key: 'RB', name: 'RB' }).expect(201);
        await addStale(w, 'RB', GONE);
        await w.tasks.cleanup();
        expect(await members(w, GONE)).toBe(0);
    });

    it('when flows is mounted after tasks, the prune runs as soon as it is ready', async () => {
        const w = await startBoth({ only: 'tasks', users: { ann: ['tasks:use'] } });
        await w.api('post', '/projects', 'root', { key: 'RB', name: 'RB' }).expect(201);
        await addStale(w, 'RB', GONE);
        expect(await w.tasks.service.pruneStaleFlowMembers()).toMatchObject({ removed: 0, skipped: 'absent' });
        expect(await members(w, GONE)).toBe(1);
        const { CliFlowsBuilder } = await import('../../plugins/flows/index');
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).build();
        w.cli.mountPlugin(flows as never);
        await flows.ready;
        const deadline = Date.now() + 8000;
        while ((await members(w, GONE)) > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
        expect(await members(w, GONE)).toBe(0);
        await flows.dispose();
    });

    it('nothing is removed when the flows plugin is absent', async () => {
        const w = await tasksWorld();
        await addStale(w, 'RB', GONE);
        expect(await w.tasks.service.pruneStaleFlowMembers()).toMatchObject({ removed: 0, skipped: 'absent' });
        await w.tasks.cleanup();
        expect(await members(w, GONE)).toBe(1);
    });

    it('nothing is removed when flows is not ready within 30 seconds (fake clock), and the next try works', async () => {
        const w = await tasksWorld();
        await addStale(w, 'RB', GONE);
        let release: () => void = () => undefined;
        let slow = true;
        const port = { flowNames: async () => ({}), ready: () => (slow ? new Promise<void>((r) => (release = r)) : Promise.resolve()) };
        w.cli.mountPlugin(fakeFlows(port) as never);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const attempt = w.tasks.service.pruneStaleFlowMembers();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await attempt).toMatchObject({ removed: 0, skipped: 'not_ready' });
        vi.useRealTimers();
        expect(await members(w, GONE)).toBe(1);
        slow = false;
        release();
        expect(await w.tasks.service.pruneStaleFlowMembers()).toMatchObject({ removed: 1 });
        expect(await members(w, GONE)).toBe(0);
    });

    it('nothing is removed when the lookup throws, even on a later page; or when flows failed to open (ready rejects) and answers empty', async () => {
        const w = await tasksWorld();
        await addStale(w, 'RB', GONE);
        let calls = 0;
        const port: FlowsNamesPort & { ready(): Promise<void> } = {
            ready: async () => undefined,
            flowNames: async (ids) => {
                calls++;
                if (calls > 1) throw new Error('the store went away');
                return Object.fromEntries(ids.slice(0, 0));
            },
        };
        w.cli.mountPlugin(fakeFlows(port) as never);
        // 205 stale ids: two pages of 200 and 5; the second call throws, so even the first page's missing ids are kept
        for (let i = 0; i < 204; i++) await addStale(w, 'RB', `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
        expect(await w.tasks.service.pruneStaleFlowMembers()).toMatchObject({ removed: 0, skipped: 'failed' });
        expect(calls).toBe(2);
        expect(await members(w, GONE)).toBe(1);
        // flows failed to open: ready rejects, the (empty) names are never trusted
        const w2 = await tasksWorld();
        await addStale(w2, 'RB', GONE);
        w2.cli.mountPlugin(fakeFlows({ ready: async () => Promise.reject(new Error('could not open')), flowNames: async () => ({}) }) as never);
        expect(await w2.tasks.service.pruneStaleFlowMembers()).toMatchObject({ removed: 0, skipped: 'failed' });
        expect(await members(w2, GONE)).toBe(1);
    });

    it('asks in pages of 200 ids and removes every missing one when all calls succeed', async () => {
        const w = await tasksWorld();
        const seen: number[] = [];
        const ids: string[] = [];
        for (let i = 0; i < 205; i++) ids.push(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
        for (const id of ids) await addStale(w, 'RB', id);
        const keep = ids[3];
        w.cli.mountPlugin(fakeFlows({ ready: async () => undefined, flowNames: async (asked: string[]) => (seen.push(asked.length), Object.fromEntries(asked.filter((i) => i === keep).map((i) => [i, 'kept']))) }) as never);
        // mounting flows starts the prune by itself; wait for it, then a second prune finds nothing more to remove
        const deadline = Date.now() + 8000;
        while ((await members(w, ids[0])) > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        expect(seen.slice(0, 2).sort((a, b) => b - a)).toEqual([200, 5]);
        expect(await members(w, ids[0])).toBe(0);
        expect(await members(w, ids[204])).toBe(0);
        expect(await members(w, keep)).toBe(1);
        expect(await w.tasks.service.pruneStaleFlowMembers()).toMatchObject({ removed: 0 });
    });

    it('two copies pruning at once remove the membership once and tell the project once', async () => {
        const w = await startBoth({ users: { ann: ['tasks:use'] } });
        await w.api('post', '/projects', 'root', { key: 'RB', name: 'RB' }).expect(201);
        await addStale(w, 'RB', GONE);
        const before = w.events.filter((e) => e.type === 'task:project-changed').length;
        const [a, b] = await Promise.all([w.tasks.service.pruneStaleFlowMembers(), w.tasks.service.pruneStaleFlowMembers()]);
        expect(((a as { removed: number }).removed) + ((b as { removed: number }).removed)).toBe(1);
        expect(await members(w, GONE)).toBe(0);
        expect(w.events.filter((e) => e.type === 'task:project-changed').length - before).toBe(1);
    });
});
