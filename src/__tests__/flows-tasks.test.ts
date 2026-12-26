/** Tasks for people (contract section 7c): the step human.task, actors, claim, complete, the API, commands, MCP and YAML. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { usersDirectory } from '../../plugins/flows/tasks/directory';
import { protect, runCommand } from './command-test-helpers';
import type { UsersPluginResult } from '../../plugins/users/index';

const V1 = '/api/v1/qcli';
const F = `${V1}/flows`;
const running: Array<{ cli: CliServerResult; flows: CliFlowsPluginResult }> = [];
afterEach(async () => {
    for (const { cli, flows } of running.splice(0)) {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

const PERMS = {
    ann: ['flows:read', 'flows:tasks', 'commands:execute'],
    bob: ['flows:tasks'],
    cara: ['flows:read', 'flows:tasks', 'flows:admin', 'flows:run', 'flows:edit', 'flows:publish'],
    dave: ['flows:read'],
    eve: ['flows:tasks'],
};

async function start(configure?: (b: CliFlowsBuilder) => void) {
    const cli = createCliServer({ allowAnonymousAdmin: true, mcp: true });
    let users: UsersPluginResult | undefined;
    const b = new CliFlowsBuilder()
        .useMemory()
        .setConsoleDir(false)
        .setTaskSweep(0)
        .setNotifications(() => cli.notifications)
        .setTaskDirectory(() => (users ? usersDirectory({ get: () => ({ userStore: users!.userStore }) as never }) : undefined));
    configure?.(b);
    const flows = b.build();
    cli.mountPlugin(flows);
    running.push({ cli, flows });
    const auth = await protect(cli, PERMS);
    users = auth.plugin;
    const tokens = auth.tokens;
    const api = (method: 'get' | 'post', path: string, who: string, body?: object) => {
        const r = request(cli.app)[method](`${F}${path}`).set({ Authorization: `Bearer ${tokens[who]}` });
        return body ? r.send(body) : r;
    };
    const events: string[] = [];
    cli.eventBus.subscribe('flow:*', (e) => void (e.type.startsWith('flow:task-') && events.push(e.type)));
    return { cli, flows, tokens, api, events, users: auth.plugin };
}

const flowOf = (task: object = {}) => ({
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: { params: [{ name: 'amount', type: 'number', default: 5 }, { name: 'manager', type: 'string', default: 'ann' }] } },
        { id: 'ask', type: 'human.task', config: { title: 'Approve {{ trigger.input.amount }}', description: 'Please look', actors: { groups: ['anns'] }, form: [{ name: 'note', type: 'text', required: true }], ...task } },
        { id: 'yes', type: 'control.end', config: { output: { result: 'approved', note: '{{ steps.ask.output.values.note }}', by: '{{ steps.ask.output.completedBy.name }}' } } },
        { id: 'no', type: 'control.end', config: { output: { result: 'rejected' } } },
        { id: 'late', type: 'control.end', config: { output: { result: 'late' } } },
        { id: 'bad', type: 'control.end', config: { output: { result: 'failed', code: '{{ steps.ask.error.code }}' } } },
    ],
    edges: [
        { id: 'e1', from: 'trigger', to: 'ask', port: 'out' },
        { id: 'e2', from: 'ask', to: 'yes', port: 'approve' },
        { id: 'e3', from: 'ask', to: 'no', port: 'reject' },
        ...('due' in task ? [{ id: 'e4', from: 'ask', to: 'late', port: 'timeout' }] : []),
    ],
});
const make = async (t: Awaited<ReturnType<typeof start>>, name: string, task: object = {}, extra: object = {}) => {
    const flow = await t.flows.service.create(SYSTEM_CALLER, { name, definition: { ...flowOf(task), ...extra } });
    await t.flows.service.publish(SYSTEM_CALLER, flow.id, {});
    return flow;
};
const startRun = async (t: Awaited<ReturnType<typeof start>>, name: string, input: object = {}) => (await t.flows.service.startRun(name, { input }, SYSTEM_CALLER)).runId;
const waitFor = async <T>(read: () => Promise<T | undefined | false>, ms = 8000): Promise<T> => {
    const until = Date.now() + ms;
    for (;;) {
        const v = await read();
        if (v) return v;
        if (Date.now() > until) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 15));
    }
};
const runDone = (t: Awaited<ReturnType<typeof start>>, runId: string) => waitFor(async () => {
    const run = await t.flows.service.run(SYSTEM_CALLER, runId);
    return ['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status) ? run : undefined;
});
const firstTask = async (t: Awaited<ReturnType<typeof start>>, who = 'cara') =>
    waitFor(async () => (await t.api('get', '/tasks?scope=all', who)).body.items?.[0]);

describe('the step and the lists', () => {
    it('creates one task per run, parks the run, lists it for its actors only, counts it and notifies', async () => {
        const t = await start();
        await make(t, 'refunds');
        const runId = await startRun(t, 'refunds', { amount: 120 });
        const task = await firstTask(t);
        expect(task).toMatchObject({ status: 'open', title: 'Approve 120', runId, flowName: 'refunds', nodeId: 'ask', visit: 1, actors: { groups: ['anns'] }, outcomes: [{ name: 'approve' }, { name: 'reject' }] });
        expect((await t.flows.service.run(SYSTEM_CALLER, runId)).status).toBe('waiting');
        expect((await t.api('get', '/tasks', 'ann')).body).toMatchObject({ total: 1, items: [{ id: task.id }] });
        for (const other of ['bob', 'eve']) expect((await t.api('get', '/tasks', other)).body.total).toBe(0);
        expect((await t.api('get', '/tasks/count', 'ann')).body).toEqual({ open: 1, claimedByMe: 0 });
        expect((await t.api('get', '/tasks/count', 'bob')).body).toEqual({ open: 0, claimedByMe: 0 });
        expect((await t.api('get', `/tasks/${task.id}`, 'ann')).body.id).toBe(task.id);
        expect((await t.api('get', `/tasks/${task.id}`, 'bob')).status).toBe(404);
        expect((await t.api('get', `/tasks/${task.id}`, 'cara')).body.id).toBe(task.id);
        const note = t.cli.notifications.get(`flows:task:${task.id}`)!;
        const annId = (await t.users.userStore.getUser('ann'))!.id;
        expect(note).toMatchObject({ title: 'Approve 120', link: `/x/flows/tasks/${task.id}`, requiredPermission: 'flows:tasks', audienceUsers: [annId] });
        expect(t.events).toContain('flow:task-created');
    });

    it('the notification reaches the users named and the members of the groups named, resolved when it is made, and nobody else; a permission actor keeps the permission audience', async () => {
        const t = await start();
        // notifications are kept in the data directory between runs: a title of its own
        const amount = 100_000 + Math.floor(Math.random() * 900_000);
        const title = `Approve ${amount}`;
        const id = async (name: string) => (await t.users.userStore.getUser(name))!.id;
        const viewer = async (name: string, perms = ['flows:tasks']) => ({ userId: await id(name), can: (p: string) => perms.includes(p) });
        const listed = async (name: string, perms?: string[]) => t.cli.notifications.list(await viewer(name, perms)).items.filter((n) => n.kind === 'flows.task' && n.title === title).map((n) => n.title);
        await make(t, 'people', { actors: { users: ['bob'], groups: ['anns'] }, form: [] });
        await startRun(t, 'people', { amount });
        const task = await firstTask(t);
        // bob by name, ann through her group anns; eve, who holds flows:tasks too, does not see it nor count it
        expect(await listed('bob')).toEqual([title]);
        expect(await listed('ann')).toEqual([title]);
        expect(await listed('eve')).toEqual([]);
        expect(t.cli.notifications.list(await viewer('eve'), { unread: true }).items.filter((n) => n.title === title)).toEqual([]);
        expect(t.cli.notifications.list(await viewer('bob'), { unread: true }).items.filter((n) => n.title === title)).toHaveLength(1);
        // a user who joins the group later is not told of a task that is already open (the groups are read when the notification is made)
        // reassign to eve only: bob and ann lose it, eve gets it
        await t.api('post', `/tasks/${task.id}/reassign`, 'cara', { actors: { users: ['eve'] } });
        expect(await listed('eve')).toEqual([title]);
        expect(await listed('bob')).toEqual([]);
        expect(await listed('ann')).toEqual([]);
        // a permission actor: everyone who holds the permission sees it, named users do not matter
        await t.api('post', `/tasks/${task.id}/reassign`, 'cara', { actors: { permission: 'flows:read' } });
        expect(await listed('ann', ['flows:tasks', 'flows:read'])).toEqual([title]);
        expect(await listed('eve')).toEqual([]);
        expect(t.cli.notifications.get(`flows:task:${task.id}:permission`)).toMatchObject({ requiredPermission: 'flows:read' });
        expect(t.cli.notifications.get(`flows:task:${task.id}`)).toBeUndefined();
        // answering removes every notification of the task
        const done = await t.api('post', `/tasks/${task.id}/complete`, 'cara', { outcome: 'approve' });
        expect(done.status).toBe(200);
        expect(t.cli.notifications.get(`flows:task:${task.id}:permission`)).toBeUndefined();
    });

    it('the run filter lists the tasks of one run only, total included, with status, scope and paging', async () => {
        const t = await start();
        await make(t, 'refunds');
        await make(t, 'other-refunds');
        const first = await startRun(t, 'refunds', { amount: 1 });
        const second = await startRun(t, 'other-refunds', { amount: 2 });
        await startRun(t, 'refunds', { amount: 3 });
        await waitFor(async () => (await t.api('get', '/tasks?scope=all', 'cara')).body.total >= 3);
        const mine = (await t.api('get', `/tasks?scope=all&run=${first}&status=open`, 'cara')).body;
        expect(mine.total).toBe(1);
        expect(mine.items.map((x: any) => x.runId)).toEqual([first]);
        expect((await t.api('get', `/tasks?scope=all&run=${second}`, 'cara')).body.items.map((x: any) => x.flowName)).toEqual(['other-refunds']);
        expect((await t.api('get', '/tasks?scope=all&run=nope', 'cara')).body).toMatchObject({ total: 0, items: [] });
        // the run filter works for an actor's own list too, and with paging
        expect((await t.api('get', `/tasks?run=${first}&page=1&size=1`, 'ann')).body).toMatchObject({ total: 1 });
        expect((await t.api('get', `/tasks?run=${first}&page=2&size=1`, 'ann')).body).toMatchObject({ total: 1, items: [] });
        expect((await t.api('get', '/tasks?scope=all&status=completed', 'cara')).body.total).toBe(0);
    });

    it('scope=all and the flow and status filters; scope=all needs flows:admin', async () => {
        const t = await start();
        await make(t, 'refunds');
        await make(t, 'other');
        await startRun(t, 'refunds');
        await startRun(t, 'other');
        await waitFor(async () => (await t.api('get', '/tasks?scope=all', 'cara')).body.total === 2);
        expect((await t.api('get', '/tasks?scope=all&flow=other', 'cara')).body.total).toBe(1);
        expect((await t.api('get', '/tasks?scope=all&status=completed', 'cara')).body.total).toBe(0);
        expect((await t.api('get', '/tasks?scope=all', 'ann')).status).toBe(403);
        expect((await t.api('get', '/tasks?status=nonsense', 'ann')).status).toBe(400);
        expect((await t.api('get', '/tasks?scope=all&size=1', 'cara')).body).toMatchObject({ total: 2 });
    });

    it('actors may come from the run (a template), be users by name or id, or a permission (a wildcard holder matches)', async () => {
        const t = await start();
        await make(t, 'by-user', { actors: { users: ['{{ trigger.input.manager }}'] } });
        await make(t, 'by-perm', { actors: { permission: 'flows:admin' } });
        await startRun(t, 'by-user', { manager: 'bob' });
        await startRun(t, 'by-perm');
        await waitFor(async () => (await t.api('get', '/tasks?scope=all', 'cara')).body.total === 2);
        expect((await t.api('get', '/tasks', 'bob')).body.items.map((x: any) => x.flowName)).toEqual(['by-user']);
        expect((await t.api('get', '/tasks', 'ann')).body.total).toBe(0);
        expect((await t.api('get', '/tasks', 'cara')).body.items.map((x: any) => x.flowName)).toEqual(['by-perm']);
        expect((await t.api('get', '/tasks', 'root')).body.items.map((x: any) => x.flowName)).toEqual(['by-perm']);
    });

    it('the step creates its task once per visit: a second create for the same run, node and visit answers the first', async () => {
        const t = await start();
        await make(t, 'refunds');
        const runId = await startRun(t, 'refunds');
        const task = await firstTask(t);
        const again = await t.flows.tasks.createForStep({ config: { title: 'x', actors: { groups: ['anns'] } }, runId, nodeId: 'ask', visit: 1, flow: { id: task.flowId, name: 'refunds', version: 1 }, now: () => new Date() } as never);
        expect(again.id).toBe(task.id);
    });
});

describe('how long a run may live', () => {
    it('a task answered after 3 days completes with the default maxRunSeconds of one day (waits do not use it up); a run alive past maxRunDays times out', async () => {
        let skew = 0;
        const t = await start((b) => b.setClock(() => new Date(Date.now() + skew)).setSettings(() => ({ maxRunSeconds: 86_400, maxRunDays: 30 })));
        await make(t, 'slow', { due: '10d' });
        const runId = await startRun(t, 'slow', { amount: 3 });
        const task = await waitFor(async () => (await t.api('get', '/tasks', 'ann')).body.items?.[0]);
        skew = 3 * 86_400_000;
        const done = await t.api('post', `/tasks/${task.id}/complete`, 'ann', { outcome: 'approve', values: { note: 'ok' } });
        expect(done.status).toBe(200);
        const run = await t.flows.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 20, timeoutMs: 8000 });
        expect(run).toMatchObject({ status: 'completed', output: { result: 'approved' } });

        const second = await startRun(t, 'slow', { amount: 4 });
        const task2 = await waitFor(async () => (await t.api('get', '/tasks', 'ann')).body.items?.find((x: { runId: string }) => x.runId === second));
        skew = 40 * 86_400_000;
        await t.api('post', `/tasks/${task2.id}/complete`, 'ann', { outcome: 'approve', values: { note: 'too late' } });
        const late = await t.flows.service.waitForRun(SYSTEM_CALLER, second, { pollMs: 20, timeoutMs: 8000 });
        expect(late).toMatchObject({ status: 'timed_out', error: { code: 'run_timeout', message: 'the run is older than 30 days' } });
    });
});

describe('claim, release and complete', () => {
    it('claim: only an actor; one claimer; release by the claimer or an admin; complete by the claimer only', async () => {
        const t = await start();
        await make(t, 'refunds');
        await startRun(t, 'refunds');
        const task = await firstTask(t);
        expect((await t.api('post', `/tasks/${task.id}/claim`, 'bob')).status).toBe(403);
        expect((await t.api('post', `/tasks/${task.id}/claim`, 'dave')).status).toBe(403);
        const claimed = await t.api('post', `/tasks/${task.id}/claim`, 'ann');
        expect(claimed.body.claimedBy.name).toBe('ann');
        expect((await t.api('post', `/tasks/${task.id}/claim`, 'ann')).status).toBe(200);
        expect((await t.api('get', '/tasks/count', 'ann')).body).toEqual({ open: 1, claimedByMe: 1 });
        expect((await t.api('post', `/tasks/${task.id}/release`, 'bob')).status).toBe(409);
        expect((await t.api('post', `/tasks/${task.id}/release`, 'cara')).body.claimedBy).toBeNull();
        await t.api('post', `/tasks/${task.id}/claim`, 'ann');
        // another actor cannot take a claimed task nor complete it
        await t.api('post', `/tasks/${task.id}/reassign`, 'cara', { actors: { groups: ['anns'], users: ['bob'] } });
        expect((await t.api('get', `/tasks/${task.id}`, 'ann')).body.claimedBy).toBeNull();
        await t.api('post', `/tasks/${task.id}/claim`, 'ann');
        expect((await t.api('post', `/tasks/${task.id}/complete`, 'bob', { outcome: 'approve', values: { note: 'x' } })).status).toBe(409);
        expect((await t.api('post', `/tasks/${task.id}/claim`, 'bob')).status).toBe(409);
    });

    it('complete checks the outcome and the form, resumes the run by the outcome with the output, and is refused the second time', async () => {
        const t = await start();
        await make(t, 'refunds');
        const runId = await startRun(t, 'refunds', { amount: 7 });
        const task = await firstTask(t);
        const complete = (who: string, body: object) => t.api('post', `/tasks/${task.id}/complete`, who, body);
        expect((await complete('ann', { outcome: 'maybe', values: { note: 'n' } })).body).toMatchObject({ error: 'invalid_input', field: 'outcome' });
        expect((await complete('ann', { outcome: 'approve' })).body).toMatchObject({ error: 'invalid_input', field: 'values.note' });
        expect((await complete('ann', { outcome: 'approve', values: { note: 1 } })).body).toMatchObject({ field: 'values.note' });
        expect((await complete('ann', { outcome: 'approve', values: { note: 'n', extra: 1 } })).body).toMatchObject({ field: 'values.extra' });
        expect((await complete('bob', { outcome: 'approve', values: { note: 'n' } })).status).toBe(403);
        const done = await complete('ann', { outcome: 'approve', values: { note: 'looks fine' }, comment: 'ok by me' });
        expect(done.status).toBe(200);
        expect(done.body).toMatchObject({ status: 'completed', outcome: 'approve', values: { note: 'looks fine' }, comment: 'ok by me', completedBy: { name: 'ann' } });
        const run = await runDone(t, runId);
        expect(run.status).toBe('completed');
        expect(run.output).toEqual({ result: 'approved', note: 'looks fine', by: 'ann' });
        const step = (await t.flows.service.steps(SYSTEM_CALLER, runId, {})).items.find((s) => s.nodeId === 'ask')!;
        expect(step).toMatchObject({ status: 'completed', port: 'approve', output: { outcome: 'approve', values: { note: 'looks fine' }, comment: 'ok by me', completedBy: { name: 'ann' } } });
        expect((await complete('ann', { outcome: 'reject', values: { note: 'n' } })).body).toMatchObject({ error: 'task_closed', status: 'completed' });
        expect(t.cli.notifications.get(`flows:task:${task.id}`)).toBeUndefined();
        expect(t.events).toEqual(expect.arrayContaining(['flow:task-created', 'flow:task-completed']));
    });

    it('two people completing at once: one wins, the other gets a conflict', async () => {
        const t = await start();
        await make(t, 'refunds', { actors: { groups: ['anns'], users: ['bob'] }, form: [] });
        await startRun(t, 'refunds');
        const task = await firstTask(t);
        const [a, b] = await Promise.all([t.api('post', `/tasks/${task.id}/complete`, 'ann', { outcome: 'approve' }), t.api('post', `/tasks/${task.id}/complete`, 'bob', { outcome: 'reject' })]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
    });

    it('custom outcomes are the ports; a flow wired by them runs the right branch', async () => {
        const t = await start();
        const def = flowOf({ outcomes: [{ name: 'refund' }, { name: 'escalate', style: 'danger' }], form: [] });
        def.nodes.push({ id: 'esc', type: 'control.end', config: { output: { result: 'escalated' } } });
        def.edges = [
            { id: 'e1', from: 'trigger', to: 'ask', port: 'out' },
            { id: 'e2', from: 'ask', to: 'yes', port: 'refund' },
            { id: 'e3', from: 'ask', to: 'esc', port: 'escalate' },
        ];
        const flow = await t.flows.service.create(SYSTEM_CALLER, { name: 'custom', definition: def });
        await t.flows.service.publish(SYSTEM_CALLER, flow.id, {});
        const runId = await startRun(t, 'custom');
        const task = await firstTask(t);
        await t.api('post', `/tasks/${task.id}/complete`, 'ann', { outcome: 'escalate' });
        expect((await runDone(t, runId)).output).toEqual({ result: 'escalated' });
    });
});

describe('administrators, due times, reminders and the end of runs', () => {
    it('reassign replaces the actors; cancel fails the step with task_cancelled (its error branch decides); both need flows:admin', async () => {
        const t = await start();
        await make(t, 'refunds');
        await startRun(t, 'refunds');
        const task = await firstTask(t);
        expect((await t.api('post', `/tasks/${task.id}/reassign`, 'ann', { actors: { users: ['bob'] } })).status).toBe(403);
        expect((await t.api('post', `/tasks/${task.id}/reassign`, 'cara', { actors: {} })).status).toBe(400);
        expect((await t.api('post', `/tasks/${task.id}/reassign`, 'cara', { actors: { users: ['bob'] } })).body.actors).toEqual({ users: ['bob'] });
        expect((await t.api('get', '/tasks', 'ann')).body.total).toBe(0);
        expect((await t.api('get', '/tasks', 'bob')).body.total).toBe(1);
        expect((await t.api('post', `/tasks/${task.id}/cancel`, 'bob')).status).toBe(403);
        const runBefore = (await t.api('get', '/tasks?scope=all', 'cara')).body.items[0].runId;
        expect((await t.api('post', `/tasks/${task.id}/cancel`, 'cara')).body.status).toBe('cancelled');
        const run = await runDone(t, runBefore);
        expect(run.status).toBe('failed');
        expect(run.error).toMatchObject({ code: 'task_cancelled', nodeId: 'ask' });
        expect(t.events).toContain('flow:task-cancelled');
        expect((await t.api('post', `/tasks/${task.id}/cancel`, 'cara')).body).toMatchObject({ error: 'task_closed' });
    });

    it('a task with due: the run leaves by timeout, the sweep expires the task, and completing after the due time is refused', async () => {
        const t = await start();
        await make(t, 'timed', { due: '1s', form: [] });
        const first = await startRun(t, 'timed');
        const task = await firstTask(t);
        const run = await runDone(t, first);
        expect(run.output).toEqual({ result: 'late' });
        // the run ended by its timeout port: its task expired (not cancelled) with it
        await waitFor(async () => (await t.api('get', `/tasks/${task.id}`, 'ann')).body.status === 'expired');
        expect(t.events).toContain('flow:task-expired');
        expect(await t.flows.tasks.sweep()).toMatchObject({ expired: 0 });
        expect((await t.api('post', `/tasks/${task.id}/complete`, 'ann', { outcome: 'approve' })).body).toMatchObject({ error: 'task_closed' });
    });

    it('completing past the due time before the sweep expires the task and answers task_closed', async () => {
        const t = await start();
        await make(t, 'timed2', { due: '1s', form: [] });
        await startRun(t, 'timed2');
        const task = await firstTask(t);
        await new Promise((r) => setTimeout(r, 1100));
        expect((await t.api('post', `/tasks/${task.id}/complete`, 'ann', { outcome: 'approve' })).body).toMatchObject({ error: 'task_closed', status: 'expired' });
    });

    it('a task past its due time is closed to every action, lists and the count, even before the worker ticked; the run leaves by timeout once', async () => {
        let skew = 0;
        const t = await start((b) => b.setClock(() => new Date(Date.now() + skew)).setSettings(() => ({ workerIntervalMs: 60_000 })));
        await make(t, 'overdue', { due: '1h', form: [] });
        const actions: Array<[string, string, object | undefined]> = [['claim', 'ann', undefined], ['release', 'ann', undefined], ['complete', 'ann', { outcome: 'approve' }], ['reassign', 'cara', { actors: { users: ['bob'] } }], ['cancel', 'cara', undefined]];
        for (const [action, who, body] of actions) {
            const runId = await startRun(t, 'overdue', { amount: 1 });
            await t.flows.worker.tick();
            const task = await waitFor(async () => (await t.api('get', '/tasks', 'ann')).body.items?.find((x: { runId: string }) => x.runId === runId));
            skew += 2 * 3_600_000;
            // the due time passed and nobody swept: the action expires the task and is refused
            const answer = await t.api('post', `/tasks/${task.id}/${action}`, who, body);
            expect([action, answer.status, answer.body.error, answer.body.status]).toEqual([action, 409, 'task_closed', 'expired']);
            expect((await t.api('get', `/tasks/${task.id}`, 'cara')).body.status).toBe('expired');
            // the run is taken out of its wait by its timeout, once
            for (let i = 0; i < 100 && (await t.flows.service.run(SYSTEM_CALLER, runId)).status !== 'completed'; i++) {
                await t.flows.worker.tick();
                await new Promise((r) => setTimeout(r, 10));
            }
            const run = await runDone(t, runId);
            expect(run.output).toEqual({ result: 'late' });
        }
        expect(t.events.filter((e) => e === 'flow:task-expired')).toHaveLength(actions.length);
        expect(await t.flows.tasks.sweep()).toMatchObject({ expired: 0 });
        // lists and the count do not show a past-due open task as open
        const runId = await startRun(t, 'overdue', { amount: 2 });
        await t.flows.worker.tick();
        await waitFor(async () => (await t.api('get', '/tasks', 'ann')).body.items?.find((x: { runId: string }) => x.runId === runId));
        expect((await t.api('get', '/tasks/count', 'ann')).body.open).toBe(1);
        skew += 2 * 3_600_000;
        expect((await t.api('get', '/tasks/count', 'ann')).body.open).toBe(0);
        expect((await t.api('get', '/tasks?status=open', 'ann')).body.total).toBe(0);
        const expiredRows = (await t.api('get', '/tasks?status=expired&scope=all', 'cara')).body.items as Array<{ id: string; runId: string; status: string }>;
        const late = expiredRows.find((x) => x.runId === runId)!;
        expect(late.status).toBe('expired');
        expect((await t.api('get', '/tasks?scope=all&status=open,expired&run=' + runId, 'cara')).body.items[0].status).toBe('expired');
        expect((await t.api('get', `/tasks/${late.id}`, 'cara')).body.status).toBe('expired');
        // reads never write: the stored task is still open, nothing was published, the sweep is the one that closes it
        const expiredEvents = () => t.events.filter((e) => e === 'flow:task-expired').length;
        const before = expiredEvents();
        expect((await t.flows.store.getTask(late.id))?.status).toBe('open');
        expect(await t.flows.tasks.sweep()).toMatchObject({ expired: 1 });
        expect(expiredEvents()).toBe(before + 1);
        expect((await t.flows.store.getTask(late.id))?.status).toBe('expired');
    }, 30_000);

    it('a reminder notifies again (warning) once, at the remind time', async () => {
        const t = await start();
        await make(t, 'remind', { due: '1h', remind: '1s', form: [] });
        await startRun(t, 'remind');
        const task = await firstTask(t);
        expect(t.cli.notifications.get(`flows:task:${task.id}`)!.severity).toBe('info');
        await new Promise((r) => setTimeout(r, 1100));
        expect(await t.flows.tasks.sweep()).toMatchObject({ reminded: 1 });
        expect(t.cli.notifications.get(`flows:task:${task.id}`)).toMatchObject({ severity: 'warning', title: 'Reminder: Approve 5' });
        expect(await t.flows.tasks.sweep()).toMatchObject({ reminded: 0 });
    });

    it('cancelling the run cancels its open tasks; a run that ends elsewhere does too', async () => {
        const t = await start();
        await make(t, 'refunds');
        const runId = await startRun(t, 'refunds');
        const task = await firstTask(t);
        await t.flows.service.cancel(SYSTEM_CALLER, runId);
        await runDone(t, runId);
        await waitFor(async () => (await t.api('get', `/tasks/${task.id}`, 'cara')).body.status === 'cancelled');
        expect(t.cli.notifications.get(`flows:task:${task.id}`)).toBeUndefined();
    });

    it('audit: claim, release, complete, reassign and cancel are recorded', async () => {
        const audited: string[] = [];
        const t = await start((b) => b.setAudit(async (e: { event: string }) => void audited.push(e.event)));
        await make(t, 'refunds', { form: [] });
        await startRun(t, 'refunds');
        const task = await firstTask(t);
        await t.api('post', `/tasks/${task.id}/claim`, 'ann');
        await t.api('post', `/tasks/${task.id}/release`, 'ann');
        await t.api('post', `/tasks/${task.id}/reassign`, 'cara', { actors: { groups: ['anns'] } });
        await t.api('post', `/tasks/${task.id}/complete`, 'ann', { outcome: 'reject' });
        expect(audited.filter((e) => e.startsWith('flows.task.'))).toEqual(['flows.task.claim', 'flows.task.release', 'flows.task.reassign', 'flows.task.complete']);
    });
});

describe('permissions', () => {
    it('every task route answers 403 without flows:tasks, and a person with only flows:tasks reaches them (the gate has its own entry)', async () => {
        const t = await start();
        await make(t, 'refunds');
        await startRun(t, 'refunds');
        const task = await firstTask(t);
        for (const [m, path] of [['get', '/tasks'], ['get', '/tasks/count'], ['get', `/tasks/${task.id}`], ['post', `/tasks/${task.id}/claim`], ['post', `/tasks/${task.id}/release`], ['post', `/tasks/${task.id}/complete`], ['post', `/tasks/${task.id}/reassign`], ['post', `/tasks/${task.id}/cancel`]] as const) {
            const res = await t.api(m, path, 'dave', m === 'post' ? {} : undefined);
            expect([m, path, res.status]).toEqual([m, path, 403]);
        }
        // bob holds only flows:tasks: no flows:read, yet the task routes work
        expect((await t.api('get', '/tasks', 'bob')).status).toBe(200);
        expect((await t.api('get', '', 'bob')).status).toBe(403);
    });

    it('every reserved flow name is refused by the service (one list for the service and the YAML reader)', async () => {
        const { RESERVED_FLOW_NAMES } = await import('../../plugins/flows/model');
        expect([...RESERVED_FLOW_NAMES].sort()).toEqual(['actions', 'hooks', 'import', 'runs', 'schema', 'sources', 'stats', 'steps', 'tasks', 'validate', 'yaml']);
        const t = await start();
        for (const name of RESERVED_FLOW_NAMES) {
            const made = await t.api('post', '', 'cara', { name, definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }], edges: [] } });
            expect([name, made.status]).toEqual([name, 400]);
            expect(made.body.message).toContain('reserved');
        }
    });

    it('tasks is a reserved flow name', async () => {
        const t = await start();
        const res = await t.api('post', '', 'cara', { name: 'tasks', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }], edges: [] } });
        expect(res.status).toBe(400);
    });
});

describe('validation of the step', () => {
    it('actors, outcomes (names, reserved words, duplicates), form, due and remind are checked', async () => {
        const t = await start();
        const issues = async (task: object) => {
            const flow = await t.flows.service.create(SYSTEM_CALLER, { name: `v${Math.random().toString(36).slice(2, 8)}`, definition: flowOf(task) });
            return (await t.flows.service.validate(SYSTEM_CALLER, flow.id, {})).issues.filter((i) => i.nodeId === 'ask').map((i) => i.field);
        };
        expect(await issues({})).toEqual([]);
        expect(await issues({ actors: {} })).toEqual(['actors']);
        expect(await issues({ actors: { groups: [] } })).toEqual(['actors']);
        expect(await issues({ actors: { nobody: ['x'] } })).toEqual(expect.arrayContaining(['actors.nobody']));
        expect(await issues({ outcomes: [{ name: 'Bad' }] })).toEqual(['outcomes.0.name']);
        expect(await issues({ outcomes: [{ name: 'timeout' }] })).toEqual(['outcomes.0.name']);
        expect(await issues({ outcomes: [{ name: 'error' }] })).toEqual(['outcomes.0.name']);
        // names of keys of a step are fine now
        expect(await issues({ outcomes: [{ name: 'retry' }, { name: 'next' }, { name: 'title' }] })).toEqual([]);
        expect(await issues({ outcomes: [{ name: 'a' }, { name: 'a' }] })).toEqual(['outcomes.1.name']);
        expect(await issues({ form: [{ name: 'Bad', type: 'string' }] })).toEqual(['form.0.name']);
        expect(await issues({ due: 'soon' })).toEqual(['due']);
        expect(await issues({ due: '31d' })).toEqual(['due']);
        expect(await issues({ remind: 'x' })).toEqual(['remind']);
    });
});

describe('terminal and MCP', () => {
    it('flows tasks lists, shows, claims, completes with --outcome/--values/--comment (--json), and releases', async () => {
        const t = await start();
        await make(t, 'refunds');
        await startRun(t, 'refunds');
        const task = await firstTask(t);
        const run = (line: string, who: string) => runCommand(t.cli, line, t.tokens[who]);
        const listed = await run('flows tasks', 'ann');
        expect(listed.text).toContain('Approve 5');
        expect(JSON.parse((await run('flows tasks --json', 'ann')).text).total).toBe(1);
        expect((await run('flows tasks --all', 'ann')).exitCode).toBe(1);
        expect((await run(`flows tasks show ${task.id}`, 'ann')).text).toContain('Please look');
        expect((await run(`flows tasks claim ${task.id}`, 'ann')).exitCode).toBe(0);
        expect((await run(`flows tasks release ${task.id}`, 'ann')).exitCode).toBe(0);
        expect((await run(`flows tasks complete ${task.id} --outcome nope`, 'ann')).exitCode).toBe(1);
        expect((await run(`flows tasks complete ${task.id} --outcome approve --values '{"note":"n"}' --comment hi --json`, 'ann')).text).toContain('"completed"');
        expect((await run('flows tasks', 'dave')).status).toBe(403);
    });

    it('MCP flows_tasks, flows_task_get and flows_task_complete use the caller', async () => {
        const t = await start();
        await make(t, 'refunds');
        await startRun(t, 'refunds');
        const task = await firstTask(t);
        const tool = (name: string) => t.flows.mcpProviders[0].getTools().find((x) => x.name === name)!;
        const as = (who: string) => ({ auth: { userId: who, userName: who, permissions: PERMS[who as keyof typeof PERMS] } });
        expect((await tool('flows_tasks').call({}, as('ann'))).structured).toMatchObject({ total: 1 });
        expect((await tool('flows_tasks').call({}, as('bob'))).structured).toMatchObject({ total: 0 });
        expect((await tool('flows_task_get').call({ id: task.id }, as('ann'))).structured).toMatchObject({ id: task.id });
        expect((await tool('flows_task_complete').call({ id: task.id, outcome: 'approve' }, as('ann'))).isError).toBe(true);
        expect((await tool('flows_task_complete').call({ id: task.id, outcome: 'approve', values: { note: 'n' } }, as('ann'))).structured).toMatchObject({ status: 'completed' });
        expect(tool('flows_tasks').requiredPermissions).toEqual(['flows:tasks']);
    });
});

describe('YAML', () => {
    it('a task step reads with its outcomes as wiring keys and timeout, and writes back the same', async () => {
        const t = await start();
        const yaml = `name: refunds-yaml
trigger:
  type: manual
  params:
    - name: amount
      type: number
steps:
  - id: approve
    type: task
    title: "Approve {{ trigger.input.amount }}"
    actors:
      groups: [finance]
    form:
      - name: note
        type: text
    outcomes:
      - name: refund
        title: Refund
      - name: reject
        title: Reject
        style: danger
    due: 2d
    refund: pay
    reject: end
    timeout: escalate
  - id: pay
    type: set
    with:
      values: { paid: true }
    next: end
  - id: escalate
    type: set
    with:
      values: { escalated: true }
`;
        const read = await t.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(read.errors).toEqual([]);
        const def = read.flows[0].definition;
        expect(def.nodes.find((n: any) => n.id === 'approve')).toMatchObject({ type: 'human.task', config: { title: 'Approve {{ trigger.input.amount }}', actors: { groups: ['finance'] }, due: '2d' } });
        expect(def.edges.filter((e: any) => e.from === 'approve').map((e: any) => [e.port, e.to]).sort()).toEqual([['refund', 'pay'], ['timeout', 'escalate']]);
        await t.flows.service.importYaml(SYSTEM_CALLER, { yaml });
        const out = (await t.flows.service.toYaml(SYSTEM_CALLER, { ids: ['refunds-yaml'] })).yaml;
        expect(out).toContain('    type: task\n');
        // the wiring is written in each outcome (always `next`); the timeout stays a step key
        expect(out).toMatch(/- name: refund\n\s+title: Refund\n\s+next: pay\n\s+- name: reject\n\s+title: Reject\n\s+style: danger\n\s+next: end/);
        expect(out).toMatch(/timeout: escalate/);
        expect(out).not.toMatch(/\n\s+refund: pay/);
        expect((await t.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: out })).errors).toEqual([]);
        // the outcome name as a step key is read too; written back as `next` in the outcome
        const byKey = await t.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(byKey.flows[0].definition.edges.filter((e: any) => e.from === 'approve').map((e: any) => [e.port, e.to]).sort()).toEqual([['refund', 'pay'], ['timeout', 'escalate']]);
        // any outcome name but timeout and error: `title`, `due` or `retry` collide with keys of the step and are wired by next
        const odd = `name: odd
trigger:
  type: manual
steps:
  - id: ask
    type: task
    title: T
    actors: { users: [ann] }
    outcomes:
      - name: retry
        next: again
      - name: title
        next: end
      - name: due
        next: ask
    retry: { times: 2 }
  - id: again
    type: set
    with: { values: { a: 1 } }
`;
        const oddRead = await t.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: odd });
        expect(oddRead.errors).toEqual([]);
        const oddDef = oddRead.flows[0].definition;
        expect(oddDef.edges.filter((e: any) => e.from === 'ask').map((e: any) => [e.port, e.to]).sort()).toEqual([['due', 'ask'], ['retry', 'again']]);
        expect(oddDef.nodes.find((n: any) => n.id === 'ask').policy).toEqual({ retries: 2 });
        // an unknown key is an error at its position
        const wrong = await t.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: yaml.replace('refund: pay', 'refnd: pay') });
        expect(wrong.errors.map((e) => e.code)).toEqual(['unknown_key']);
        // default outcomes: approve and reject
        const dflt = await t.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: 'name: d\ntrigger:\n  type: manual\nsteps:\n  - id: ask\n    type: task\n    title: T\n    actors: { users: [ann] }\n    approve: end\n    reject: end\n' });
        expect(dflt.errors).toEqual([]);
    });
});

describe('who may start a flow (runners) and lanes', () => {
    const definition = (extra: object = {}, nodeExtra: object = {}) => ({
        schema: 1,
        nodes: [
            { id: 'trigger', type: 'trigger.manual', config: {} },
            { id: 'done', type: 'control.end', config: { output: { ok: true } }, ...nodeExtra },
        ],
        edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }],
        ...extra,
    });
    const RUN_PERMS = { ann: ['flows:read', 'flows:run'], bob: ['flows:read', 'flows:run'], cara: ['flows:read', 'flows:run', 'flows:admin', 'flows:edit', 'flows:publish'], dave: ['flows:read'] };
    const setup = async (runners?: object) => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setTaskSweep(0).build();
        cli.mountPlugin(flows);
        running.push({ cli, flows });
        const auth = await protect(cli, RUN_PERMS);
        const api = (method: 'get' | 'post', path: string, who: string, body?: object) => {
            const r = request(cli.app)[method](`${F}${path}`).set({ Authorization: `Bearer ${auth.tokens[who]}` });
            return body ? r.send(body) : r;
        };
        const flow = await flows.service.create(SYSTEM_CALLER, { name: 'gated', definition: definition(runners ? { runners } : {}) });
        await flows.service.publish(SYSTEM_CALLER, flow.id, {});
        return { cli, flows, api };
    };

    it('without runners anyone with flows:run starts it; with runners only a match (a user by name, a group) or flows:admin; the list and view say canRun', async () => {
        const open = await setup();
        expect((await open.api('post', '/gated/run', 'ann', {})).status).toBe(202);
        expect((await open.api('get', '/gated', 'ann')).body.canRun).toBe(true);
        expect((await open.api('get', '/gated', 'dave')).body.canRun).toBe(false);

        const t = await setup({ users: ['ann'], groups: ['bobs'] });
        expect((await t.api('post', '/gated/run', 'ann', {})).status).toBe(202);
        expect((await t.api('post', '/gated/run', 'bob', {})).status).toBe(202);
        expect((await t.api('post', '/gated/run', 'cara', {})).status).toBe(202);
        const lists: Record<string, boolean> = {};
        for (const who of ['ann', 'bob', 'cara', 'dave']) lists[who] = (await t.api('get', '', who)).body.items.find((f: any) => f.name === 'gated').canRun;
        expect(lists).toEqual({ ann: true, bob: true, cara: true, dave: false });
    });

    it('a caller who is not a runner is refused with 403 not_runner, and a trigger still starts the flow', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setTaskSweep(0).build();
        cli.mountPlugin(flows);
        running.push({ cli, flows });
        const auth = await protect(cli, { ann: ['flows:read', 'flows:run'] });
        const flow = await flows.service.create(SYSTEM_CALLER, { name: 'only-bob', definition: definition({ runners: { users: ['bob'] } }) });
        await flows.service.publish(SYSTEM_CALLER, flow.id, {});
        const res = await request(cli.app).post(`${F}/only-bob/run`).set({ Authorization: `Bearer ${auth.tokens.ann}` }).send({});
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('not_runner');
        expect((await request(cli.app).get(`${F}/only-bob`).set({ Authorization: `Bearer ${auth.tokens.ann}` })).body.canRun).toBe(false);
        // the permission form of runners
        await flows.service.saveDraft(SYSTEM_CALLER, flow.id, { definition: definition({ runners: { permission: 'flows:run' } }), expectedRevision: flow.draftRevision });
        await flows.service.publish(SYSTEM_CALLER, flow.id, {});
        expect((await request(cli.app).post(`${F}/only-bob/run`).set({ Authorization: `Bearer ${auth.tokens.ann}` }).send({})).status).toBe(202);
    });

    it('runners and lanes are validated, canonical, and survive YAML both ways', async () => {
        const t = await setup();
        const bad = await t.flows.service.create(SYSTEM_CALLER, { name: 'bad-runners', definition: definition({ runners: { nobody: [1] } }, { lane: '' }) });
        expect(bad.issues.map((i) => i.field).sort()).toEqual(['lane', 'runners.nobody']);
        const yaml = `name: laned
runners:
  groups: [finance]
trigger:
  type: manual
steps:
  - id: ask
    lane: Finance
    type: set
    with:
      values: { a: 1 }
    next: end
`;
        const read = await t.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(read.errors).toEqual([]);
        const def = read.flows[0].definition;
        expect(def.runners).toEqual({ groups: ['finance'] });
        expect(def.nodes.find((n: any) => n.id === 'ask').lane).toBe('Finance');
        await t.flows.service.importYaml(SYSTEM_CALLER, { yaml });
        const out = (await t.flows.service.toYaml(SYSTEM_CALLER, { ids: ['laned'] })).yaml;
        expect(out).toContain('runners:\n  groups: [finance]');
        expect(out).toMatch(/- id: ask\n\s+lane: Finance\n\s+type: set/);
        expect((await t.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: out })).errors).toEqual([]);
        // runners: {} is the same as none
        const flow = await t.flows.service.create(SYSTEM_CALLER, { name: 'empty-runners', definition: definition({ runners: {} }) });
        expect(flow.definition.runners).toBeUndefined();
    });

    it('a lane changes nothing about a run', async () => {
        const t = await setup();
        const flow = await t.flows.service.create(SYSTEM_CALLER, { name: 'lane-run', definition: definition({}, { lane: 'Warehouse' }) });
        await t.flows.service.publish(SYSTEM_CALLER, flow.id, {});
        const { runId } = await t.flows.service.startRun('lane-run', {}, SYSTEM_CALLER);
        const run = await waitFor(async () => {
            const r = await t.flows.service.run(SYSTEM_CALLER, runId);
            return r.status === 'completed' ? r : undefined;
        });
        expect(run.output).toEqual({ ok: true });
    });
});
