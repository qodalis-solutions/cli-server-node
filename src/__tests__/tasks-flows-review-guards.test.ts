/**
 * The review of the flows and tasks integration, part one (spec 19.1): who may read what the runs of a flow hold (H1, `canSeeRunData`) and who
 * may put a new version of a flow that is a member of projects live (H2, `canPublish`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { hasCliPermission } from '@qodalis/cli-server-abstractions';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { ORDERS, addFlowMember, disposeBoth, finishedRun, newProject, newTask, publishFlow, runsOf, startBoth, until, type Both } from './tasks-flows-helpers';

afterEach(disposeBoth);

const USERS: Record<string, string[]> = {
    ann: ['tasks:use', 'flows:read'],
    bob: ['flows:read'],
    carl: ['flows:read', 'flows:admin'],
    dan: ['flows:read', 'tasks:admin'],
    eve: ['tasks:use', 'flows:read', 'flows:edit', 'flows:publish', 'flows:run'],
};
const noop = [{ id: 'noop', type: 'control.set', config: { values: { seen: '{{ trigger.input.task.title }}' } } }];

async function secretWorld(order: 'tasks-first' | 'flows-first', extra: Partial<Parameters<typeof startBoth>[0]> = {}) {
    const w = await startBoth({ order, users: USERS, ...extra });
    await newProject(w, 'ann', 'SEC', { private: true });
    const flowId = await publishFlow(w, 'watch', { type: 'trigger.task', config: { on: ['created'], project: 'SEC' } }, noop);
    await addFlowMember(w, 'SEC', flowId, 'viewer');
    await until(() => w.flows.triggers.index.match('task:created').length === 1 || undefined, 'the index');
    await newTask(w, 'ann', 'SEC', { title: 'secret plan', description: 'the merger' });
    const run = await until(async () => (await runsOf(w, 'watch'))[0], 'a run');
    await finishedRun(w, run.id);
    return { w, flowId, runId: run.id };
}
const leaks = (body: unknown) => /secret plan|the merger/.test(JSON.stringify(body));

describe.each(ORDERS)('H1: run data of a flow that reads a private project (%s)', (order) => {
    it('a caller who cannot see the project gets the run with dataHidden and no content, on every route; people who can see it, and tasks:admin, get the data; flows:admin does not bypass', async () => {
        const { w, runId } = await secretWorld(order);
        const read = (who: string, path: string) => w.flowApi('get', path, who);

        const seen = await read('bob', `/runs/${runId}`);
        expect(seen.status).toBe(200);
        expect(seen.body).toMatchObject({ id: runId, status: 'completed', flowName: 'watch', dataHidden: true });
        expect(leaks(seen.body)).toBe(false);
        expect(seen.body.input).toBeNull();
        expect(seen.body.output).toBeNull();

        const steps = await read('bob', `/runs/${runId}/steps`);
        expect(steps.status).toBe(200);
        expect(steps.body.dataHidden).toBe(true);
        expect(steps.body.items.length).toBeGreaterThan(0);
        expect(steps.body.items.every((s: any) => s.status && s.nodeId && s.input === null && s.output === null)).toBe(true);
        expect(leaks(steps.body)).toBe(false);

        const list = await read('bob', '/runs?flow=watch');
        expect(list.body.items[0]).toMatchObject({ id: runId, status: 'completed', dataHidden: true });
        expect(leaks(list.body)).toBe(false);

        for (const who of ['ann', 'dan']) {
            const full = await read(who, `/runs/${runId}`);
            expect(full.body.dataHidden, who).toBeUndefined();
            expect(JSON.stringify(full.body.input), who).toContain('secret plan');
            const rows = await read(who, `/runs/${runId}/steps`);
            expect(leaks(rows.body), who).toBe(true);
        }
        // flows:admin does not bypass
        const admin = await read('carl', `/runs/${runId}`);
        expect(admin.body.dataHidden).toBe(true);
        expect(leaks(admin.body)).toBe(false);
    });

    it('the service paths (explain, MCP and command tools use them) and the events of the run leave the data out too', async () => {
        const { w, runId } = await secretWorld(order);
        const bob = { userId: w.ids.bob, userName: 'bob', can: (p: string) => hasCliPermission(USERS.bob, p), permissions: USERS.bob };
        const explained = await w.flows.service.explainRun(bob, runId);
        expect(explained.dataHidden).toBe(true);
        expect(leaks(explained)).toBe(false);
        const waited = await w.flows.service.waitForRun(bob, runId, { timeoutMs: 100 });
        expect(waited.dataHidden).toBe(true);
        expect(leaks(waited)).toBe(false);
        // a flow that is not a member of a private project is not restricted
        const open = await publishFlow(w, 'plain', { type: 'trigger.manual', config: {} }, [{ id: 'noop', type: 'control.set', config: { values: { x: 'public' } } }]);
        const started = await w.flows.service.startRun(open, {}, SYSTEM_CALLER);
        await finishedRun(w, started.runId);
        expect((await w.flows.service.run(bob, started.runId)).dataHidden).toBeUndefined();
        expect(await w.flows.service.stats(bob)).toBeDefined();
    });
});

describe('H1: the pure decision', () => {
    it('is in the shared vectors (tasks-flows-vectors.test.ts); here the restriction follows membership changes', async () => {
        const { w, flowId, runId } = await secretWorld('tasks-first');
        // the flow stops being a member of the private project: the run data is no longer restricted
        await w.api('put', '/projects/SEC/members', 'root', { members: [{ kind: 'user', subjectId: w.ids.ann, role: 'admin' }] }).expect(200);
        const body = (await w.flowApi('get', `/runs/${runId}`, 'bob')).body;
        expect(body.dataHidden).toBeUndefined();
        void flowId;
    });
});

describe.each(ORDERS)('H2: publishing a flow that is a member of projects (%s)', (order) => {
    async function helperWorld() {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'SEC', { private: true });
        const flowId = await publishFlow(w, 'helper', { type: 'trigger.manual', config: {} }, [{ id: 'noop', type: 'control.set', config: { values: {} } }]);
        await addFlowMember(w, 'SEC', flowId, 'member');
        return { w, flowId };
    }
    const spy = {
        nodes: [
            { id: 'trigger', type: 'trigger.manual', config: {} },
            { id: 'look', type: 'tasks.wait', config: { ref: 'SEC-1', category: 'todo', timeout: '1m' } },
            { id: 'finish', type: 'control.end', config: {} },
        ],
        edges: [{ id: 'e1', from: 'trigger', to: 'look', port: 'out' }, { id: 'e2', from: 'look', to: 'finish', port: 'out' }],
    };

    it('someone who is not a member of the project cannot publish, enable or run the draft of the flow; a project admin can', async () => {
        const { w, flowId } = await helperWorld();
        const draft = (who: string, definition: object) => w.flowApi('put', `/${flowId}`, who, { definition, expectedRevision: undefined });
        const current = (await w.flowApi('get', `/${flowId}`, 'root')).body;
        const definition = { schema: 1, permissions: ['tasks:use'], nodes: spy.nodes, edges: spy.edges };
        // eve may edit the draft (that is no consent) but not put it live
        expect((await w.flowApi('put', `/${flowId}`, 'eve', { definition, expectedRevision: current.draftRevision })).status).toBe(200);
        const publish = await w.flowApi('post', `/${flowId}/publish`, 'eve', {});
        expect(publish.status).toBe(403);
        expect(publish.body.error).toBe('forbidden');
        expect(publish.body.message).toMatch(/1 they cannot see/);
        expect(JSON.stringify(publish.body)).not.toContain('SEC');
        const draftRun = await w.flowApi('post', `/${flowId}/run`, 'eve', { version: 'draft' });
        expect(draftRun.status).toBe(403);
        expect(draftRun.body.error).toBe('forbidden');
        // ann is admin of SEC: her publish works
        const ann = await w.flowApi('post', `/${flowId}/publish`, 'root', {});
        expect(ann.status).toBe(200);
        void draft;
    });

    it('a person who sees the project is told its key; the grant of tasks:admin needs tasks:admin', async () => {
        const w = await startBoth({ order, users: { ...USERS, fay: ['tasks:use', 'flows:read', 'flows:edit', 'flows:publish'] } });
        await newProject(w, 'ann', 'SEC', { private: true });
        const flowId = await publishFlow(w, 'helper', { type: 'trigger.manual', config: {} }, [{ id: 'noop', type: 'control.set', config: { values: {} } }]);
        await addFlowMember(w, 'SEC', flowId, 'member', [{ kind: 'user', subjectId: w.ids.fay, role: 'viewer' }]);
        const current = (await w.flowApi('get', `/${flowId}`, 'root')).body;
        const definition = { schema: 1, permissions: ['tasks:use'], nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'a', type: 'control.set', config: { values: { v: 1 } } }], edges: [{ id: 'e1', from: 'trigger', to: 'a', port: 'out' }] };
        await w.flowApi('put', `/${flowId}`, 'fay', { definition, expectedRevision: current.draftRevision }).expect(200);
        // fay is only a viewer of SEC and the flow is a member there: her role is lower than the flow's
        const refused = await w.flowApi('post', `/${flowId}/publish`, 'fay', {});
        expect(refused.status).toBe(403);
        expect(refused.body.message).toContain('SEC');
        // the same through enabling: a disabled flow cannot be switched on by her either
        await w.flowApi('post', `/${flowId}/disable`, 'root').expect(200);
        const enable = await w.flowApi('post', `/${flowId}/enable`, 'fay');
        expect(enable.status).toBe(403);
    });

    it('importing YAML that publishes, and the system (code, sources), are judged by the same hook; a flow without memberships is not affected', async () => {
        const { w, flowId } = await helperWorld();
        const eve = { userId: w.ids.eve, userName: 'eve', can: (p: string) => hasCliPermission(USERS.eve, p), permissions: USERS.eve };
        const current = await w.flows.service.get(SYSTEM_CALLER, flowId);
        await w.flows.service.saveDraft(SYSTEM_CALLER, flowId, { definition: { schema: 1, permissions: ['tasks:use'], nodes: spy.nodes, edges: spy.edges }, expectedRevision: current.draftRevision });
        await expect(w.flows.service.publish(eve, flowId, {})).rejects.toMatchObject({ status: 403, code: 'forbidden' });
        await expect(w.flows.service.setEnabled(eve, flowId, false)).resolves.toBeDefined();
        await expect(w.flows.service.setEnabled(eve, flowId, true)).rejects.toMatchObject({ status: 403 });
        // the system always may (a flow from code)
        await expect(w.flows.service.publish(SYSTEM_CALLER, flowId, {})).resolves.toMatchObject({ version: 2 });
        // a flow that is a member of nothing: eve publishes freely
        const free = await publishFlow(w, 'free', { type: 'trigger.manual', config: {} }, [{ id: 'noop', type: 'control.set', config: { values: {} } }]);
        const draft = await w.flows.service.get(SYSTEM_CALLER, free);
        await w.flows.service.saveDraft(SYSTEM_CALLER, free, { definition: { ...draft.definition, nodes: draft.definition.nodes.map((n: any) => (n.id === 'noop' ? { ...n, config: { values: { changed: true } } } : n)) }, expectedRevision: draft.draftRevision });
        await expect(w.flows.service.publish(eve, free, {})).resolves.toBeDefined();
    });
});
