/** The demo's example flows and jobs (demo/flows, demo/jobs, demo/src/demo-flows.ts) running on a server built like the demo's. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { COMMANDS_EXECUTOR_SERVICE, type CliPluginCommandExecutor, type GuardedFetchFn, type GuardedResponse } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliJobsBuilder, SYSTEM_JOBS_CALLER, type CliJobsPluginResult } from '../../plugins/jobs/index';
import { CliMessagingBuilder, type CliMessagingPluginResult } from '../../plugins/messaging/index';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { CliTasksBuilder, type CliTasksPluginResult } from '../../plugins/tasks/index';
import { CliEchoCommandProcessor } from '../../demo/src/processors/cli-echo-command-processor';
import { createAccountAction, helloFromCodeFlow, rollDiceStep } from '../../demo/src/demo-flows';
import { waitUntil } from './jobs-test-helpers';
import request from 'supertest';

const ROOT = resolve(__dirname, '..', '..');
const DEMO = join(ROOT, 'demo');

interface Demo {
    messaging: CliMessagingPluginResult;
    cli: CliServerResult;
    jobs: CliJobsPluginResult;
    flows: CliFlowsPluginResult;
    tasks: CliTasksPluginResult;
    notes: Array<{ key: string; title: string; message: string; severity?: string; link?: string }>;
    requests: string[];
    dispose(): Promise<void>;
}
const open: Demo[] = [];
afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of open.splice(0)) await d.dispose();
});

let skew = 0;
async function startDemo(answer: unknown = { current: { temperature_2m: 12 } }): Promise<Demo> {
    skew = 0;
    // The demo's own echo command, which the custom actions of the demo (greet, create_account) run
    const cli = createCliServer({ allowAnonymousAdmin: true, configure: (b) => b.addProcessor(new CliEchoCommandProcessor()) });
    const notes: Demo['notes'] = [];
    const requests: string[] = [];
    const notifications = { notify: (n: Demo['notes'][number]) => (notes.push(n), n as never), resolve: () => undefined, resolveMissing: () => 0, get: () => undefined } as never;
    const fetch: GuardedFetchFn = async (url): Promise<GuardedResponse> => {
        requests.push(url);
        const text = JSON.stringify(answer);
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, headerValues: { 'content-type': 'application/json' }, text };
    };
    const executor = () => cli.builder.pluginServices.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE);
    const jobs = new CliJobsBuilder()
        .addJobDirectory(join(DEMO, 'jobs'), { baseDir: DEMO, id: 'demo-jobs', title: 'demo/jobs' })
        .setHttpAllowedHosts(() => ['api.open-meteo.com', 'cli.qodalis.com'])
        .setCommandExecutor(executor)
        .setNotifications(() => notifications)
        .build(cli.eventBus);
    // The permissions the users plugin registers in the demo (the example flows name them)
    cli.builder.addPermissions([{ name: 'users:read', description: 'Read users', group: 'Users' }] as never, 'cli');
    cli.mountPlugin(jobs);
    // The capture provider keeps the messages in a fake inbox, as in the demo
    const messaging = new CliMessagingBuilder().secret('demo-secret').setConsoleDir(false).build();
    messaging.service.addBuiltinProvider('capture');
    cli.mountPlugin(messaging);
    // The example flow task-follow-up uses the tasks plugin's trigger and steps, as the demo mounts it
    const tasks = new CliTasksBuilder().background(false).useMemory().build();
    cli.mountPlugin(tasks as never);
    const flows = new CliFlowsBuilder()
        .useMemory()
        .setConsoleDir(false)
        .addStep(rollDiceStep)
        .addAction(createAccountAction as never)
        .addFlow(helloFromCodeFlow)
        .addFlowDirectory(join(DEMO, 'flows'), { baseDir: DEMO, id: 'demo-flows', title: 'demo/flows' })
        .setHttpClient(fetch)
        .setSettings(() => ({ httpAllowedHosts: ['api.open-meteo.com', 'cli.qodalis.com'] }))
        .setScheduler(jobs.scheduler)
        // As the demo does: the declarations of the published events decide what a flow's trigger may read
        .setEventCatalog(() => cli.builder.pluginServices.get('events.catalog'))
        .setClock(() => new Date(Date.now() + skew))
        .setTaskDirectory(() => ({ groupsOf: async (id) => (id === 'ana' ? ['admin', 'it'] : id === 'fin' ? ['finance'] : []) }))
        .setExecutor(executor)
        .setNotifications(() => notifications)
        .build();
    cli.mountPlugin(flows);
    await Promise.all([tasks.ready, flows.ready]);
    await jobs.ready;
    await jobs.scheduler.start();
    const demo: Demo = {
        messaging,
        cli,
        jobs,
        flows,
        tasks,
        notes,
        requests,
        async dispose() {
            await jobs.scheduler.stop();
            await jobs.dispose();
            await flows.dispose();
            await tasks.dispose();
            await messaging.dispose?.();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        },
    };
    open.push(demo);
    return demo;
}

const finished = (d: Demo, flow: string, count = 1) =>
    waitUntil(async () => {
        const runs = (await d.flows.service.runs(SYSTEM_CALLER, { flow })).items.filter((r) => ['completed', 'failed', 'cancelled', 'timed_out'].includes(r.status));
        return runs.length >= count ? runs : undefined;
    });
const run = async (d: Demo, flow: string, input?: object) => {
    const { runId } = await d.flows.service.startRun(flow, { input }, SYSTEM_CALLER);
    return d.flows.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 20, timeoutMs: 10_000 });
};

describe('the demo examples', () => {
    it('every demo flow and job file is valid: every flow file, the code flow and the jobs load without errors', async () => {
        const d = await startDemo();
        const flows = (await d.flows.service.list(SYSTEM_CALLER, { size: 100 })).items;
        expect(flows.map((f) => [f.name, f.origin]).sort()).toEqual([
            ['debug-me', 'code'],
            ['employee-onboarding', 'code'],
            ['failed-job-alert', 'code'],
            ['follow-up', 'code'],
            ['hello', 'code'],
            ['hello-from-code', 'code'],
            ['incident-response', 'code'],
            ['nightly-report', 'code'],
            ['notify-on-call', 'code'],
            ['order-fulfilment', 'code'],
            ['refund-approval', 'code'],
            ['roll-dice', 'code'],
            ['weather-check', 'code'],
            ['welcome-user', 'code'],
        ]);
        expect(flows.find((f) => f.name === 'hello-from-code')!.originSource).toBe('code');
        expect(flows.find((f) => f.name === 'hello')!.originSource).toBe('demo-flows');
        for (const s of d.flows.sources.list()) expect(s.error, s.id).toBeUndefined();
        for (const s of d.jobs.sources.list()) expect(s.error, s.id).toBeUndefined();
        const list = await d.jobs.definitions.list(SYSTEM_JOBS_CALLER, {});
        expect(list.items.map((j: { name: string; origin: string }) => [j.name, j.origin]).sort()).toEqual([['daily-hello', 'file'], ['greet', 'file'], ['pack-order', 'file'], ['ping-site', 'file'], ['prune-flow-runs', 'file']]);
    });

    it('each job file is registered with its schedule', async () => {
        const d = await startDemo();
        expect(d.jobs.scheduler.get('def:prune-flow-runs')).toMatchObject({ origin: 'file', kind: 'command', schedule: '0 3 * * *', timeZone: 'Europe/Bucharest', maxRetries: 2, group: 'maintenance' });
        expect(d.jobs.scheduler.get('def:ping-site')).toMatchObject({ origin: 'file', kind: 'http', interval: '15m' });
        expect(d.jobs.scheduler.get('def:daily-hello')).toMatchObject({ origin: 'file', kind: 'flow', schedule: '0 9 * * *', group: 'demo' });
    });

    it('hello runs to completed and raises its notification', async () => {
        const d = await startDemo();
        const result = await run(d, 'hello', { name: 'Ana' });
        expect(result.status).toBe('completed');
        expect(result.output).toEqual({ greeting: 'Hello, Ana!' });
        expect(d.notes.find((n) => n.title === 'Flows demo')).toMatchObject({ message: 'Hello, Ana!' });
        expect((await run(d, 'hello-from-code')).status).toBe('completed');
    });

    it('roll-dice follows the branch of the dice', async () => {
        const d = await startDemo();
        vi.spyOn(Math, 'random').mockReturnValue(0.99);
        const won = await run(d, 'roll-dice');
        expect(won.status).toBe('completed');
        expect(d.notes.at(-1)).toMatchObject({ title: 'Dice', message: 'You rolled 6: you win.' });
        vi.spyOn(Math, 'random').mockReturnValue(0);
        expect((await run(d, 'roll-dice')).status).toBe('completed');
        expect(d.notes.at(-1)).toMatchObject({ title: 'Dice', message: 'You rolled 1: try again.' });
    });

    it('failed-job-alert starts when a job fails', async () => {
        const d = await startDemo();
        d.jobs.scheduler.register(
            {
                executeAsync: async () => {
                    throw new Error('the database is gone');
                },
            },
            { id: 'nightly-export', name: 'Nightly export', interval: '1h', maxRetries: 0 },
        );
        await d.jobs.scheduler.triggerAsync('nightly-export');
        const [alert] = await finished(d, 'failed-job-alert');
        expect(alert.status).toBe('completed');
        expect(d.notes.find((n) => n.title === 'Job nightly-export failed')).toMatchObject({ message: 'the database is gone', severity: 'error', link: '/x/jobs/nightly-export' });
    });

    it('welcome-user is started by the event it listens to', async () => {
        const d = await startDemo();
        await d.cli.eventBus.publish('user:created', { userName: 'ana' });
        const started = await waitUntil(async () => (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'welcome-user' })).items[0]);
        expect(started.status).toMatch(/^(queued|running|waiting)$/);
        const waiting = await waitUntil(async () => {
            const r = (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'welcome-user' })).items[0];
            return r.status === 'waiting' ? r : undefined;
        });
        expect(waiting.id).toBe(started.id);
        await d.flows.service.cancel(SYSTEM_CALLER, started.id);
    });

    it('weather-check runs through its scheduler job, calls the forecast and branches on the answer', async () => {
        const d = await startDemo({ current: { temperature_2m: -5 } });
        const job = d.jobs.scheduler.getAll().find((j) => /weather-check/.test(`${j.id} ${j.name}`));
        expect(job).toBeDefined();
        expect(job).toMatchObject({ schedule: '0 7 * * *', timeZone: 'Europe/Chisinau' });
        await d.jobs.scheduler.triggerAsync(job!.id);
        const [weather] = await finished(d, 'weather-check');
        expect(weather.status).toBe('completed');
        expect(d.requests[0]).toBe('https://api.open-meteo.com/v1/forecast?latitude=47.01&longitude=28.86&current=temperature_2m');
        expect(d.notes.find((n) => n.title === 'Freezing in Chisinau')).toMatchObject({ message: '-5 °C this morning.', severity: 'warning' });
    });

    it('daily-hello starts the hello flow with its input', async () => {
        const d = await startDemo();
        await d.jobs.scheduler.triggerAsync('def:daily-hello');
        const [hello] = await finished(d, 'hello');
        expect(hello.status).toBe('completed');
        expect(d.notes.find((n) => n.title === 'Flows demo')).toMatchObject({ message: 'Hello, the daily job!' });
        const done = await waitUntil(async () => (await d.jobs.scheduler.queryExecutions({ jobIds: ['def:daily-hello'], limit: 5 })).items.find((e) => e.status === 'completed'));
        expect(done.status).toBe('completed');
    });

    const person = (userId: string, permissions: string[] = ['flows:tasks']) => ({ userId, userName: userId, permissions, can: (p: string) => permissions.includes(p) });
    const openTask = (d: Demo) => waitUntil(async () => (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'refund-approval' })).items[0] && (await d.flows.tasks.list(person('ana'), {})).items[0]);

    it('refund-approval waits at a task for the group admin: approving pays, rejecting refuses, and each says so in a notification', async () => {
        const d = await startDemo();
        const started = await d.flows.service.startRun('refund-approval', { input: { amount: 120, order: 'A-17', customer: 'Dana' } }, SYSTEM_CALLER);
        const task = await openTask(d);
        expect(task).toMatchObject({ title: 'Refund 120 for order A-17?', actors: { groups: ['admin'] }, outcomes: [{ name: 'approve' }, { name: 'reject' }], form: [{ name: 'note', type: 'text' }] });
        expect(new Date(task.dueAt!).getTime() - new Date(task.createdAt).getTime()).toBe(2 * 86_400_000);
        expect((await d.flows.tasks.list(person('bob'), {})).total).toBe(0);
        await d.flows.tasks.complete(person('ana'), task.id, { outcome: 'approve', values: { note: 'ok, small amount' } });
        const done = await d.flows.service.waitForRun(SYSTEM_CALLER, started.runId, { pollMs: 20, timeoutMs: 10_000 });
        expect(done.output).toEqual({ result: 'approved', order: 'A-17', by: 'ana' });
        expect(d.notes.find((n) => n.title === 'Refund approved: order A-17')).toMatchObject({ message: '120 goes back to Dana. ok, small amount' });

        const second = await d.flows.service.startRun('refund-approval', { input: { amount: 9000, order: 'B-2' } }, SYSTEM_CALLER);
        const t2 = await waitUntil(async () => (await d.flows.tasks.list(person('ana'), {})).items.find((t) => t.runId === second.runId));
        await d.flows.tasks.complete(person('ana'), t2.id, { outcome: 'reject', values: { note: 'too much' } });
        expect((await d.flows.service.waitForRun(SYSTEM_CALLER, second.runId, { pollMs: 20, timeoutMs: 10_000 })).output).toEqual({ result: 'rejected', order: 'B-2' });
        expect(d.notes.find((n) => n.title === 'Refund rejected: order B-2')).toMatchObject({ message: 'ana says: too much', severity: 'warning' });
    });

    it('refund-approval: nobody answers, the run leaves by the timeout branch (the clock is moved past the due time)', async () => {
        const d = await startDemo();
        const started = await d.flows.service.startRun('refund-approval', { input: { amount: 5, order: 'C-3' } }, SYSTEM_CALLER);
        const task = await openTask(d);
        // a reminder a day in, the due time two days in; the missing amount is refused
        expect(new Date(task.remindAt!).getTime() - new Date(task.createdAt).getTime()).toBe(86_400_000);
        expect(await d.flows.service.startRun('refund-approval', { input: { order: 'x' } }, SYSTEM_CALLER).catch((e: { code?: string }) => e.code)).toBe('invalid_input');
        // 2.5 days later: past the due time, the wait does not use up maxRunSeconds
        skew = 2.5 * 86_400_000;
        d.flows.service['options'].onRunQueued?.();
        const done = await d.flows.service.waitForRun(SYSTEM_CALLER, started.runId, { pollMs: 20, timeoutMs: 10_000 });
        expect(done.status).toBe('completed');
        expect(done.output).toEqual({ result: 'expired', order: 'C-3' });
        expect(d.notes.find((n) => n.title === 'Nobody answered the refund of order C-3')).toMatchObject({ severity: 'error' });
        expect((await d.flows.tasks.list(person('ana'), { status: 'expired' })).items.map((t) => t.runId)).toContain(started.runId);
    });

    it('nightly-report goes through the list with a loop, starts hello for each name and checks the count', async () => {
        const d = await startDemo();
        const result = await run(d, 'nightly-report');
        expect(result.status).toBe('completed');
        expect(result.output).toEqual({ greeted: 3 });
        const hellos = await finished(d, 'hello', 3);
        expect(hellos.length).toBe(3);
        expect(d.notes.filter((n) => n.title === 'Flows demo').map((n) => n.message).sort()).toEqual(['Hello, Ana!', 'Hello, Elena!', 'Hello, Mihai!']);
    });

    const until = <T>(read: () => Promise<T | undefined>) => waitUntil(read);
    const nudge = async (d: Demo, ms: number) => {
        skew += ms;
        d.flows.service['options'].onRunQueued?.();
    };
    const runOf = async (d: Demo, flow: string, index = 0) => (await d.flows.service.runs(SYSTEM_CALLER, { flow })).items[index];
    const registerJob = (d: Demo, fails: { value: boolean }) =>
        d.jobs.scheduler.register(
            {
                executeAsync: async () => {
                    if (fails.value) throw new Error('still broken');
                },
            },
            { id: 'nightly-export', name: 'Nightly export', interval: '1h', maxRetries: 0 },
        );
    const fail = (d: Demo) => d.cli.eventBus.publish('job:failed', { jobId: 'nightly-export', error: 'the database is gone' });

    it('incident-response: a job that recovers by itself ends the flow quietly; another job completing changes nothing', async () => {
        const d = await startDemo();
        await fail(d);
        const waiting = await until(async () => {
            const r = await runOf(d, 'incident-response');
            return r?.status === 'waiting' ? r : undefined;
        });
        await d.cli.eventBus.publish('job:completed', { jobId: 'some-other-job' });
        await new Promise((r) => setTimeout(r, 150));
        expect((await runOf(d, 'incident-response')).status).toBe('waiting');
        await d.cli.eventBus.publish('job:completed', { jobId: 'nightly-export' });
        const done = await d.flows.service.waitForRun(SYSTEM_CALLER, waiting.id, { pollMs: 20, timeoutMs: 10_000 });
        expect(done.output).toEqual({ result: 'recovered' });
    });

    it('incident-response: no recovery in ten minutes, an admin chooses to retry, the job runs again and the flow ends fixed', async () => {
        const d = await startDemo();
        registerJob(d, { value: false });
        await fail(d);
        await until(async () => ((await runOf(d, 'incident-response'))?.status === 'waiting' ? true : undefined));
        await new Promise((r) => setTimeout(r, 100));
        await nudge(d, 11 * 60_000);
        const task = await until(async () => (await d.flows.tasks.list(person('ana'), {})).items[0]);
        expect(task).toMatchObject({ title: 'Job nightly-export is still failing', outcomes: [{ name: 'retry' }, { name: 'ignore' }, { name: 'escalate', style: 'danger' }] });
        await d.flows.tasks.complete(person('ana'), task.id, { outcome: 'retry' });
        const run = await runOf(d, 'incident-response');
        expect((await d.flows.service.waitForRun(SYSTEM_CALLER, run.id, { pollMs: 20, timeoutMs: 15_000 })).output).toEqual({ result: 'retried' });
    });

    it('incident-response: ignore ends quietly; escalate and a retry that keeps failing both call notify-on-call and publish incident:escalated', async () => {
        const d = await startDemo();
        const escalated: unknown[] = [];
        d.cli.eventBus.subscribe('incident:escalated', (e) => void escalated.push(e.data));
        const askFor = async (nth: number) => {
            await fail(d);
            const run = await until(async () => {
                const items = (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'incident-response' })).items;
                return items.length >= nth ? items[0] : undefined;
            });
            await until(async () => ((await d.flows.service.run(SYSTEM_CALLER, run.id)).status === 'waiting' ? true : undefined));
            await new Promise((r) => setTimeout(r, 100));
            await nudge(d, 11 * 60_000);
            const task = await until(async () => (await d.flows.tasks.list(person('ana'), {})).items.find((t) => t.runId === run.id));
            return { run, task };
        };
        const a = await askFor(1);
        await d.flows.tasks.complete(person('ana'), a.task.id, { outcome: 'ignore' });
        expect((await d.flows.service.waitForRun(SYSTEM_CALLER, a.run.id, { pollMs: 20, timeoutMs: 10_000 })).output).toEqual({ result: 'ignored' });
        const b = await askFor(2);
        await d.flows.tasks.complete(person('ana'), b.task.id, { outcome: 'escalate' });
        expect((await d.flows.service.waitForRun(SYSTEM_CALLER, b.run.id, { pollMs: 20, timeoutMs: 10_000 })).output).toEqual({ result: 'escalated' });
        expect(escalated).toEqual([{ job: 'nightly-export' }]);
        expect(d.notes.find((n) => n.title === 'On call: incident-response')).toMatchObject({ severity: 'error', message: 'Job nightly-export is down and nobody fixed it.' });
        const sub = (await d.flows.service.runs(SYSTEM_CALLER, { flow: 'notify-on-call' })).items;
        expect(sub.length).toBe(1);

        // a retry that fails twice more ends in the error branch: the same escalation
        registerJob(d, { value: true });
        const c = await askFor(3);
        await d.flows.tasks.complete(person('ana'), c.task.id, { outcome: 'retry' });
        for (let i = 0; i < 60; i++) {
            if (['completed', 'failed'].includes((await d.flows.service.run(SYSTEM_CALLER, c.run.id)).status)) break;
            await nudge(d, 60_000);
            await new Promise((r) => setTimeout(r, 60));
        }
        expect((await d.flows.service.run(SYSTEM_CALLER, c.run.id)).output).toEqual({ result: 'escalated' });
        expect(escalated.length).toBe(2);
    });

    const onboarding = { name: 'Dana', email: 'dana@example.com', team: 'support', startDate: '2020-01-01T09:00:00Z', manager: 'bob' };

    it('employee-onboarding: the manager confirms, the custom action makes the account, one task per checklist item goes to it in turn, the welcome follows', async () => {
        const d = await startDemo();
        const started = await d.flows.service.startRun('employee-onboarding', { input: onboarding }, SYSTEM_CALLER);
        const mine = (who: string) => until(async () => (await d.flows.tasks.list(person(who), {})).items.find((t) => t.runId === started.runId));
        // only the manager named in the input sees the first task
        const confirm = await mine('bob');
        expect(confirm).toMatchObject({ title: 'Is the equipment ready for Dana?', actors: { users: ['bob'] }, outcomes: [{ name: 'ready' }, { name: 'skip' }] });
        expect((await d.flows.tasks.list(person('ana'), {})).total).toBe(0);
        await d.flows.tasks.complete(person('bob'), confirm.id, { outcome: 'ready' });
        // the account is made by custom.create_account, then the checklist: laptop, email, badge, each for the group it
        const titles: string[] = [];
        for (const item of ['laptop', 'email', 'badge']) {
            const task = await until(async () => (await d.flows.tasks.list(person('ana'), {})).items.find((t) => t.runId === started.runId && t.title.includes(item)));
            titles.push(task.title);
            expect(task.actors).toEqual({ groups: ['it'] });
            await d.flows.tasks.complete(person('ana'), task.id, { outcome: 'done', values: { note: `${item} ok` } });
        }
        expect(titles).toEqual(['Prepare the laptop for Dana', 'Prepare the email for Dana', 'Prepare the badge for Dana']);
        const done = await d.flows.service.waitForRun(SYSTEM_CALLER, started.runId, { pollMs: 20, timeoutMs: 10_000 });
        expect(done.output).toEqual({ result: 'onboarded', account: 'dana@example.com' });
        expect(d.notes.find((n) => n.title === 'Welcome, Dana!')).toMatchObject({ message: 'Dana starts in support today. The account dana@example.com is ready.' });
    });

    it('employee-onboarding: an item that cannot be prepared stops the flow with a warning that carries the note', async () => {
        const d = await startDemo();
        const started = await d.flows.service.startRun('employee-onboarding', { input: onboarding }, SYSTEM_CALLER);
        const confirm = await until(async () => (await d.flows.tasks.list(person('bob'), {})).items.find((t) => t.runId === started.runId));
        await d.flows.tasks.complete(person('bob'), confirm.id, { outcome: 'skip' });
        const first = await until(async () => (await d.flows.tasks.list(person('ana'), {})).items.find((t) => t.runId === started.runId));
        await d.flows.tasks.complete(person('ana'), first.id, { outcome: 'blocked', values: { note: 'out of stock' } });
        expect((await d.flows.service.waitForRun(SYSTEM_CALLER, started.runId, { pollMs: 20, timeoutMs: 10_000 })).output).toEqual({ result: 'stuck' });
        expect(d.notes.find((n) => n.title === 'Onboarding of Dana is stuck')).toMatchObject({ severity: 'warning', message: 'The laptop could not be prepared: out of stock' });
        expect((await d.flows.service.startRun('employee-onboarding', { input: { name: 'x' } }, SYSTEM_CALLER).catch((e: { code?: string }) => e.code))).toBe('invalid_input');
    });

    const order = (over: object = {}) => ({ id: 'A-17', customer: 'Dana', email: 'dana@example.com', lines: [{ sku: 'mug', qty: 2, price: 8 }, { sku: 'pen', qty: 4, price: 1.5 }], ...over });
    const hook = async (d: Demo, body: object) => {
        const flow = await d.flows.service.get(SYSTEM_CALLER, 'order-fulfilment');
        const { path } = (await request(d.cli.app).get(`/api/v1/qcli/flows/${flow.id}/webhook`)).body;
        const res = await request(d.cli.app).post(path).send(body);
        expect(res.status).toBe(202);
        return res.body.runId as string;
    };
    const fulfilled = (d: Demo, runId: string) => d.flows.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 20, timeoutMs: 15_000 });
    const inbox = async (d: Demo) => (await d.messaging.service.listCapture({ signedIn: false, can: () => true } as never, {})).items;

    it('order-fulfilment: a small order is totalled by the loop, packed by the job and the customer is told', async () => {
        const d = await startDemo();
        const run = await fulfilled(d, await hook(d, order()));
        expect(run.status).toBe('completed');
        expect(run.output).toEqual({ result: 'shipped', order: 'A-17', total: 22 });
        const steps = (await d.flows.service.steps(SYSTEM_CALLER, run.id, { size: 100 })).items.map((s) => s.nodeId);
        expect(steps.filter((s) => s === 'add_line').length).toBe(2);
        expect(steps).toEqual(expect.arrayContaining(['has_lines', 'over_limit', 'pack', 'tell_customer']));
        expect(steps).not.toContain('review');
        const packed = await d.jobs.scheduler.queryExecutions({ jobIds: ['def:pack-order'], limit: 5 });
        expect(packed.items.length).toBe(1);
        await waitUntil(async () => ((await inbox(d)).length ? true : undefined));
        expect((await inbox(d))[0]).toMatchObject({ channel: 'email', to: ['dana@example.com'], subject: 'Order A-17 is on its way', text: 'Hello Dana, your order of 22 is packed.' });
    });

    it('order-fulfilment: an order over 1000 waits for finance; approving ships it, rejecting refuses it', async () => {
        const d = await startDemo();
        const big = order({ lines: [{ sku: 'server', qty: 1, price: 1500 }] });
        const run = await hook(d, big);
        const task = await until(async () => (await d.flows.tasks.list(person('fin'), {})).items.find((t) => t.runId === run));
        expect(task).toMatchObject({ title: 'Order A-17 is 1500: approve it?', actors: { groups: ['finance'] }, nodeId: 'review' });
        expect((await d.flows.tasks.list(person('bob'), {})).total).toBe(0);
        await d.flows.tasks.complete(person('fin'), task.id, { outcome: 'approve', values: { note: 'big but fine' } });
        expect((await fulfilled(d, run)).output).toEqual({ result: 'shipped', order: 'A-17', total: 1500 });

        const second = await hook(d, order({ id: 'B-9', lines: [{ sku: 'server', qty: 2, price: 900 }] }));
        const t2 = await until(async () => (await d.flows.tasks.list(person('fin'), {})).items.find((t) => t.runId === second));
        await d.flows.tasks.complete(person('fin'), t2.id, { outcome: 'reject', values: { note: 'credit limit' } });
        expect((await fulfilled(d, second)).output).toEqual({ result: 'rejected', order: 'B-9' });
        expect(d.notes.find((n) => n.title === 'Order B-9 was rejected')).toMatchObject({ message: 'credit limit', severity: 'warning' });
    });

    it('order-fulfilment: finance does not answer in two days, the admins get a day, then the flow gives up', async () => {
        const d = await startDemo();
        const run = await hook(d, order({ lines: [{ sku: 'server', qty: 1, price: 5000 }] }));
        await until(async () => (await d.flows.tasks.list(person('fin'), {})).items.find((t) => t.runId === run));
        await new Promise((r) => setTimeout(r, 150));
        await nudge(d, 2.5 * 86_400_000);
        const second = await until(async () => (await d.flows.tasks.list(person('ana'), {})).items.find((t) => t.runId === run && t.nodeId === 'escalate'));
        expect(second).toMatchObject({ title: 'Finance did not answer for order A-17 (5000)', actors: { groups: ['admin'] } });
        await new Promise((r) => setTimeout(r, 150));
        await nudge(d, 2 * 86_400_000);
        const done = await fulfilled(d, run);
        expect(done.status).toBe('failed');
        expect(done.error).toMatchObject({ code: 'failed', message: 'Nobody decided on the order', nodeId: 'abandoned' });
    });

    it('order-fulfilment: an empty order, a failing job and a failing message all end on the one alert step', async () => {
        const d = await startDemo();
        const empty = await fulfilled(d, await hook(d, order({ lines: [] })));
        expect(empty.status).toBe('failed');
        expect(empty.error).toMatchObject({ message: 'The order failed', nodeId: 'failed' });
        const alerts = () => d.notes.filter((n) => n.title.startsWith('Order ') && n.title.endsWith('could not be fulfilled'));
        expect(alerts().length).toBe(1);
        expect(alerts()[0].message).toBe('The step has_lines failed (check_failed): The order has no lines');
        expect((await d.flows.service.steps(SYSTEM_CALLER, empty.id, { size: 100 })).items.map((s) => s.nodeId)).toEqual(['has_lines', 'alert', 'failed']);

        // the job is gone: the pack step fails and lands on the same alert
        d.jobs.scheduler.unregister('def:pack-order');
        const noJob = await fulfilled(d, await hook(d, order({ id: 'C-1' })));
        expect(noJob.status).toBe('failed');
        expect((await d.flows.service.steps(SYSTEM_CALLER, noJob.id, { size: 100 })).items.map((s) => s.nodeId).slice(-3)).toEqual(['pack', 'alert', 'failed']);
        expect(alerts().length).toBe(2);
        expect(alerts()[1].message).toMatch(/^The step pack failed /);
    });

    it('order-fulfilment: lines that are not a list fail the loop and land on the alert too', async () => {
        const d = await startDemo();
        const bad = await fulfilled(d, await hook(d, order({ id: 'D-1', lines: 'not a list' })));
        expect(bad.status).toBe('failed');
        const steps = (await d.flows.service.steps(SYSTEM_CALLER, bad.id, { size: 100 })).items.map((s) => s.nodeId);
        expect(steps.slice(-3)).toEqual(['each_line', 'alert', 'failed']);
        expect(d.notes.some((n) => n.title === 'Order D-1 could not be fulfilled' && n.message.startsWith('The step each_line failed'))).toBe(true);
    });

    it('debug-me can be debugged: pause first, step, trace, continue', async () => {
        const d = await startDemo();
        const flow = d.flows.service;
        const { runId } = await flow.startRun('debug-me', { input: { amount: 1500 }, debug: true, pause: 'first' }, SYSTEM_CALLER);
        const waitFor = async (kind: string, node?: string) => waitUntil(async () => { const w = (await flow.run(SYSTEM_CALLER, runId)).waitingFor; return w?.kind === kind && (!node || w.nodeId === node) ? w : undefined; });
        expect(await waitFor('debugger', 'quote')).toMatchObject({ detail: 'paused before quote' });
        await flow.debugAction(SYSTEM_CALLER, runId, { action: 'step' });
        expect(await waitFor('debugger', 'big')).toBeTruthy();
        await flow.debugAction(SYSTEM_CALLER, runId, { action: 'continue' });
        const wait = await waitFor('timer', 'pause');
        expect(wait.until).toBeTruthy();
        const explained = (await flow.explainRun(SYSTEM_CALLER, runId)) as { steps: Array<{ nodeId: string; trace?: { evaluations: Array<{ value: unknown }>; decision?: { port: string } } }> };
        expect(explained.steps.find((s) => s.nodeId === 'quote')!.trace!.evaluations.map((e) => e.value)).toEqual([30, 'Order of 1500']);
        expect(explained.steps.find((s) => s.nodeId === 'big')!.trace!.decision!.port).toBe('true');
    });

    it('the demo copies equal the canonical fixtures byte for byte', () => {
        const same = (demoDir: string, fixtureDir: string, ext: string) => {
            const files = readdirSync(join(ROOT, fixtureDir)).filter((f) => f.endsWith(ext)).sort();
            expect(files.length).toBeGreaterThan(0);
            expect(readdirSync(join(ROOT, demoDir)).filter((f) => f.endsWith(ext)).sort()).toEqual(files);
            for (const f of files) expect(readFileSync(join(ROOT, demoDir, f), 'utf8'), f).toBe(readFileSync(join(ROOT, fixtureDir, f), 'utf8'));
        };
        same('demo/flows', 'plugins/flows/test/fixtures/flows-examples', '.flow.yaml');
        same('demo/jobs', 'plugins/jobs/test/fixtures/jobs-examples', '.job.yaml');
    });
});
