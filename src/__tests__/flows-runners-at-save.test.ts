/** Runners are for people (spec 7c): jobs, custom actions and subflow steps are checked when they are saved, not when they run. */
import { afterEach, describe, expect, it } from 'vitest';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { startJobs, type Harness } from './jobs-test-helpers';
import { waitUntil } from './jobs-test-helpers';

const open: Harness[] = [];
afterEach(async () => {
    for (const h of open.splice(0)) await h.dispose();
});

const caller = (userId: string, ...permissions: string[]) => ({ userId, userName: userId, permissions, can: (p: string) => permissions.includes(p) });
const flowDef = (extra: object = {}) => ({
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'done', type: 'control.end', config: { output: { ok: true } } },
    ],
    edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }],
    ...extra,
});
const jobOf = (name: string, flow: string) => ({ name, interval: '1m', permissions: ['flows:run'], run: { type: 'flow', flow } });

async function setup() {
    const h = await startJobs({ flows: true });
    open.push(h);
    // Only bob may start the gated flow; ann holds flows:run but is not a runner
    h.flows!.service.setActorMatcher(async (c, actors) => !!actors.users?.includes(c.userId ?? ''));
    const gated = await h.flows!.service.create(SYSTEM_CALLER, { name: 'gated', definition: flowDef({ runners: { users: ['bob'] } }) });
    await h.flows!.service.publish(SYSTEM_CALLER, gated.id, {});
    const open1 = await h.flows!.service.create(SYSTEM_CALLER, { name: 'open', definition: flowDef() });
    await h.flows!.service.publish(SYSTEM_CALLER, open1.id, {});
    return h;
}

describe('runners are checked when a job, an action or a flow is saved', () => {
    it('a job of kind flow: the saver must be a runner (permission_escalation naming the flow); the run itself is not checked again', async () => {
        const h = await setup();
        const ann = caller('ann', 'jobs:edit', 'jobs:read', 'flows:run');
        const bob = caller('bob', 'jobs:edit', 'jobs:read', 'flows:run');
        await expect(h.jobs.definitions.create(ann, { definition: jobOf('by-ann', 'gated') })).rejects.toMatchObject({ status: 403, code: 'permission_escalation', details: { flow: 'gated' } });
        await expect(h.jobs.definitions.create(ann, { definition: jobOf('by-ann', 'gated') })).rejects.toThrow(/gated/);
        expect((await h.jobs.definitions.create(ann, { definition: jobOf('open-by-ann', 'open') })).name).toBe('open-by-ann');
        expect((await h.jobs.definitions.create(bob, { definition: jobOf('by-bob', 'gated') })).name).toBe('by-bob');
        // the job runs as itself (no user): the flow's runners do not stop it
        await h.jobs.scheduler.triggerAsync('def:by-bob');
        await waitUntil(async () => ((await h.flows!.service.runs(SYSTEM_CALLER, { flow: 'gated' })).items[0]?.status === 'completed' ? true : undefined));
    });

    it('a custom action of kind flow is checked on create and update', async () => {
        const h = await setup();
        const action = { name: 'start_gated', run: { type: 'flow', flow: 'gated' } };
        const ann = caller('ann', 'flows:edit', 'flows:read', 'flows:run');
        const bob = caller('bob', 'flows:edit', 'flows:read', 'flows:run');
        await expect(h.flows!.actions.create(ann, { definition: action })).rejects.toMatchObject({ status: 403, code: 'permission_escalation', details: { flow: 'gated' } });
        const made = await h.flows!.actions.create(bob, { definition: action });
        await expect(h.flows!.actions.update(ann, 'start_gated', { definition: { ...action, title: 'x' }, expectedRevision: made.revision })).rejects.toMatchObject({ code: 'permission_escalation' });
        expect((await h.flows!.actions.create(ann, { definition: { name: 'start_open', run: { type: 'flow', flow: 'open' } } })).name).toBe('start_open');
    });

    it('testing an action of kind flow checks the tester against the runners of the target, as a manual start would', async () => {
        const h = await setup();
        const bob = caller('bob', 'flows:edit', 'flows:read', 'flows:run');
        const ann = caller('ann', 'flows:edit', 'flows:read', 'flows:run');
        await h.flows!.actions.create(bob, { definition: { name: 'start_gated', permissions: ['flows:run'], run: { type: 'flow', flow: 'gated' } } });
        await expect(h.flows!.actions.test(ann, 'start_gated', {})).rejects.toMatchObject({ status: 403, code: 'not_runner' });
        expect((await h.flows!.actions.test(bob, 'start_gated', {})).status).toBe('completed');
        // a templated name is checked as the flow starts: the tester is not a runner either
        await h.flows!.actions.create(bob, { definition: { name: 'start_any', permissions: ['flows:run'], inputs: [{ name: 'f', type: 'string' }], run: { type: 'flow', flow: '{{ input.f }}' } } });
        expect(await h.flows!.actions.test(ann, 'start_any', { input: { f: 'gated' } })).toMatchObject({ status: 'failed', error: { code: 'not_runner' } });
        expect((await h.flows!.actions.test(ann, 'start_any', { input: { f: 'open' } })).status).toBe('completed');
    });

    it('a job of kind flow whose flow name is a template starts only a flow that names no runners', async () => {
        const h = await setup();
        const bob = caller('bob', 'jobs:edit', 'jobs:read', 'flows:run');
        const job = (name: string, f: string) => ({ name, interval: '1h', permissions: ['flows:run'], params: [{ name: 'f', type: 'string', default: f }], run: { type: 'flow', flow: '{{ params.f }}' } });
        await h.jobs.definitions.create(bob, { definition: job('any-gated', 'gated') });
        await h.jobs.definitions.create(bob, { definition: job('any-open', 'open') });
        await h.jobs.scheduler.triggerAsync('def:any-gated');
        await h.jobs.scheduler.triggerAsync('def:any-open');
        await waitUntil(async () => ((await h.flows!.service.runs(SYSTEM_CALLER, { flow: 'open' })).items[0]?.status === 'completed' ? true : undefined));
        // the same job reaches the gated flow only when it names the flow itself; with a template it is permission_denied
        expect((await h.flows!.service.runs(SYSTEM_CALLER, { flow: 'gated' })).total).toBe(0);
    });

    it('a flow with a run_flow step is checked when it is published; the subflow then starts without a runner check', async () => {
        const h = await setup();
        const parent = (_name: string) => ({
            schema: 1,
            nodes: [
                { id: 'trigger', type: 'trigger.manual', config: {} },
                { id: 'call', type: 'control.subflow', config: { flow: 'gated' } },
            ],
            permissions: ['flows:run'],
            edges: [{ id: 'e1', from: 'trigger', to: 'call', port: 'out' }],
        });
        const ann = caller('ann', 'flows:read', 'flows:edit', 'flows:publish', 'flows:run');
        const bob = caller('bob', 'flows:read', 'flows:edit', 'flows:publish', 'flows:run');
        const byAnn = await h.flows!.service.create(ann, { name: 'by-ann', definition: parent('by-ann') });
        await expect(h.flows!.service.publish(ann, byAnn.id, {})).rejects.toMatchObject({ status: 403, code: 'permission_escalation', details: { flow: 'gated' } });
        const byBob = await h.flows!.service.create(bob, { name: 'by-bob', definition: parent('by-bob') });
        await h.flows!.service.publish(bob, byBob.id, {});
        // ann may start by-bob (no runners there); the subflow step runs as ann and is not refused at run time
        const { runId } = await h.flows!.service.startRun('by-bob', {}, ann);
        const run = await h.flows!.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 20, timeoutMs: 8000 });
        expect(run.status).toBe('completed');
        // starting the gated flow by hand is still refused for ann
        await expect(h.flows!.service.startRun('gated', {}, ann)).rejects.toMatchObject({ code: 'not_runner' });
    });
});
