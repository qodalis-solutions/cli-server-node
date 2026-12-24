/**
 * A host that mounts plugins with their builders (as demo/src/index.ts does), in either order: the flows plugin lists the steps
 * the jobs and messaging plugins share (`jobs.trigger`, `messaging.send`), and a flow using `jobs.trigger` starts a real job.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { COMMANDS_EXECUTOR_SERVICE, type CliPluginCommandExecutor } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliJobsBuilder, type CliJobsPluginResult } from '../../plugins/jobs/index';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { CliMessagingBuilder, type CliMessagingPluginResult } from '../../plugins/messaging/index';
import { FakeProvider } from './messaging/messaging-test-helpers';
import { waitUntil } from './jobs-test-helpers';

const F = '/api/v1/qcli/flows';
interface Host {
    cli: CliServerResult;
    jobs: CliJobsPluginResult;
    flows: CliFlowsPluginResult;
    messaging: CliMessagingPluginResult;
    ran: string[];
}
const hosts: Host[] = [];
afterEach(async () => {
    for (const h of hosts.splice(0)) {
        await h.jobs.scheduler.stop();
        await h.jobs.dispose();
        await h.flows.dispose();
        await h.messaging.dispose();
        h.cli.eventSocketManager.dispose();
        h.cli.logSocketManager.dispose();
    }
});

async function build(order: Array<'jobs' | 'messaging' | 'flows'>): Promise<Host> {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const ran: string[] = [];
    const jobs = new CliJobsBuilder()
        .addJob({ executeAsync: async () => void ran.push('nightly') }, { id: 'nightly', name: 'Nightly', interval: '1h', maxRetries: 0 })
        .addJob(
            {
                executeAsync: async () => {
                    ran.push('broken');
                    throw new Error('the export failed');
                },
            },
            { id: 'broken', name: 'Broken', interval: '1h', maxRetries: 0 },
        )
        .build(cli.eventBus);
    const messaging = new CliMessagingBuilder().useMemory().addProvider(new FakeProvider('fake', ['email'])).tickMs(0).build();
    const flows = new CliFlowsBuilder()
        .useMemory()
        .setConsoleDir(false)
        .setScheduler(jobs.scheduler)
        .setExecutor(() => cli.builder.pluginServices.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE))
        .build();
    const parts = { jobs, messaging, flows };
    for (const name of order) cli.mountPlugin(parts[name]);
    await flows.ready;
    await jobs.scheduler.start();
    const host = { cli, jobs, flows, messaging, ran };
    hosts.push(host);
    return host;
}

const triggerFlow = (job: string, wait: boolean) => ({
    schema: 1,
    permissions: ['jobs:manage'],
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'run', type: 'jobs.trigger', config: { job, wait } },
        { id: 'done', type: 'control.end', config: { output: { runId: '{{ steps.run.output.runId }}', status: '{{ coalesce(steps.run.output.status, "started") }}' } } },
    ],
    edges: [
        { id: 'e1', from: 'trigger', to: 'run', port: 'out' },
        { id: 'e2', from: 'run', to: 'done', port: 'out' },
    ],
});

async function runFlow(h: Host, name: string, definition: object) {
    const flow = await h.flows.service.create(SYSTEM_CALLER, { name, definition });
    await h.flows.service.publish(SYSTEM_CALLER, flow.id, {});
    const { runId } = await h.flows.service.startRun(flow.id, {}, SYSTEM_CALLER);
    return h.flows.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 20, timeoutMs: 15_000 });
}

describe.each([
    ['jobs, messaging, flows', ['jobs', 'messaging', 'flows'] as const],
    ['flows first, then jobs and messaging', ['flows', 'jobs', 'messaging'] as const],
    ['messaging, flows, jobs', ['messaging', 'flows', 'jobs'] as const],
])('a host mounting %s', (_label, order) => {
    it('GET /flows/steps lists jobs.trigger and messaging.send with their group, title and settings', async () => {
        const h = await build([...order]);
        const steps = (await request(h.cli.app).get(`${F}/steps`)).body as Array<{ type: string; group: string; title: string; icon?: string; description?: string; available: boolean; configSchema: any; requiredPermissions: string[] }>;
        const job = steps.find((s) => s.type === 'jobs.trigger')!;
        expect(job).toMatchObject({ group: 'Jobs', title: 'Trigger a job', available: true, requiredPermissions: ['jobs:manage'] });
        expect(job.icon).toBeTruthy();
        expect(job.description).toBeTruthy();
        expect(job.configSchema.properties.job).toMatchObject({ type: 'string', format: 'job' });
        expect(job.configSchema.properties.wait).toMatchObject({ type: 'boolean', default: false });
        expect(job.configSchema.required).toEqual(['job']);
        expect(steps.find((s) => s.type === 'messaging.send')).toMatchObject({ group: 'Messaging', title: 'Send a message', available: true });
        expect(steps.find((s) => s.type === 'demo.nothing')).toBeUndefined();
    });

    it('a flow using jobs.trigger starts a real job; with wait it follows the run, and a failing job fails the step', async () => {
        const h = await build([...order]);
        const started = await runFlow(h, 'start-nightly', triggerFlow('nightly', false));
        expect(started.status).toBe('completed');
        await waitUntil(() => h.ran.includes('nightly'));
        const waited = await runFlow(h, 'wait-nightly', triggerFlow('Nightly', true));
        expect(waited.status).toBe('completed');
        expect(waited.output).toMatchObject({ status: 'completed' });
        expect(h.ran.filter((r) => r === 'nightly')).toHaveLength(2);
        const failed = await runFlow(h, 'wait-broken', triggerFlow('broken', true));
        expect(failed.status).toBe('failed');
        expect(failed.error).toMatchObject({ code: 'step_error', message: expect.stringContaining('Broken failed') });
        // The step's own output stays readable on the error branch
        const steps = (await h.flows.service.steps(SYSTEM_CALLER, failed.id, {})).items;
        expect(steps.find((s: any) => s.nodeId === 'run')).toMatchObject({ status: 'failed', output: { status: 'failed' } });
    });
});
