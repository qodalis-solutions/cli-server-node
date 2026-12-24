/** Steps from plugins: the service flows.steps:<pluginId>, mount errors, plugins that come and go, messaging.send and jobs.trigger. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { FlowStepError, type FlowStepType } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, pluginStepsFromServices, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { CliJobsBuilder, type CliJobsPluginResult } from '../../plugins/jobs/index';
import { CliMessagingBuilder, type CliMessagingPluginResult } from '../../plugins/messaging/index';
import { createMessagingFlowSteps } from '../../plugins/messaging/flow-steps';
import { FakeProvider } from './messaging/messaging-test-helpers';

const V1 = '/api/v1/qcli';
const running: Array<{ cli: CliServerResult; flows: CliFlowsPluginResult; messaging?: CliMessagingPluginResult }> = [];
afterEach(async () => {
    for (const { cli, flows, messaging } of running.splice(0)) {
        await flows.dispose();
        await messaging?.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

const echo = (extra: Partial<FlowStepType> = {}): FlowStepType => ({
    type: 'acme.echo',
    title: 'Echo',
    group: 'acme',
    ports: ['out'],
    configSchema: { type: 'object', properties: { text: { type: 'string', title: 'Text', description: 'What to echo' } }, required: ['text'] },
    outputSchema: { type: 'object', properties: { said: { type: 'string' } } },
    async execute(ctx) {
        return { port: 'out', output: { said: `echo ${String(ctx.config.text)}` } };
    },
    ...extra,
});

async function start(options: { jobs?: boolean; messaging?: boolean; configure?: (b: CliFlowsBuilder, cli: CliServerResult) => void; before?: (cli: CliServerResult) => void } = {}) {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    let jobs: CliJobsPluginResult | undefined;
    let messaging: CliMessagingPluginResult | undefined;
    const provider = new FakeProvider('fake', ['email']);
    if (options.jobs) {
        jobs = new CliJobsBuilder().build();
        cli.mountPlugin(jobs);
        jobs.scheduler.register({ executeAsync: async () => undefined }, { id: 'nightly', name: 'Nightly job' });
    }
    if (options.messaging) {
        messaging = new CliMessagingBuilder().useMemory().addProvider(provider).tickMs(0).build();
        cli.mountPlugin(messaging);
    }
    options.before?.(cli);
    const b = new CliFlowsBuilder().useMemory().setConsoleDir(false).setPluginSteps(pluginStepsFromServices(cli.builder.pluginServices));
    options.configure?.(b, cli);
    const flows = b.build();
    cli.mountPlugin(flows);
    running.push({ cli, flows, messaging });
    // the bus subscription (server:plugins-changed) is made once the store is ready
    await flows.ready;
    await new Promise((r) => setTimeout(r, 20));
    const service = flows.service;
    const make = async (name: string, definition: object, publish = true) => {
        await service.create(SYSTEM_CALLER, { name, definition });
        if (publish) await service.publish(SYSTEM_CALLER, name, {});
    };
    const run = async (name: string, input?: unknown) => service.waitForRun(SYSTEM_CALLER, (await service.startRun(name, { input })).runId, { timeoutMs: 15_000 });
    return { cli, flows, service, jobs, messaging, provider, make, run };
}

const chain = (steps: Array<{ id: string; type: string; config: Record<string, unknown>; policy?: object }>, permissions: string[] = []) => ({
    schema: 1,
    nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, ...steps, { id: 'done', type: 'control.end', config: {} }],
    edges: [{ from: 'trigger', to: steps[0].id }, ...steps.map((s, i) => ({ from: s.id, to: i + 1 < steps.length ? steps[i + 1].id : 'done' })), ].map((e, i) => ({ id: `e${i + 1}`, port: 'out', ...e })),
    ...(permissions.length ? { permissions } : {}),
});

describe('plugin steps', () => {
    it('a step shared as flows.steps:<pluginId> appears in GET /flows/steps and /flows/schema with its schema and ports, and changes their ETags', async () => {
        const { cli } = await start();
        const steps0 = await request(cli.app).get(`${V1}/flows/steps`);
        const schema0 = await request(cli.app).get(`${V1}/flows/schema`);
        expect(steps0.body.some((s: any) => s.type === 'acme.echo')).toBe(false);
        cli.builder.pluginServices.set('flows.steps:acme', [echo()]);
        await cli.eventBus.publish('server:plugins-changed', {});
        await new Promise((r) => setTimeout(r, 20));
        const steps1 = await request(cli.app).get(`${V1}/flows/steps`);
        const entry = steps1.body.find((s: any) => s.type === 'acme.echo');
        expect(entry).toMatchObject({ plugin: 'acme', group: 'acme', ports: ['out'], available: true, configSchema: { required: ['text'] } });
        expect(entry.configSchema.properties.text).toMatchObject({ title: 'Text', description: 'What to echo' });
        expect(steps1.headers.etag).not.toBe(steps0.headers.etag);
        const schema1 = await request(cli.app).get(`${V1}/flows/schema`);
        expect(schema1.headers.etag).not.toBe(schema0.headers.etag);
        const stepSchema = schema1.body.properties.steps.items.oneOf.find((s: any) => s.properties.type.const === 'acme.echo');
        expect(stepSchema.properties.with.properties.text).toMatchObject({ title: 'Text', description: 'What to echo' });
    });

    it('a type without the plugin prefix, with a reserved prefix, or with a bad name is refused at mount, naming the plugin', async () => {
        for (const [type, why] of [['other.thing', /must start with acme\./], ['action.thing', /reserved prefix/], ['control.thing', /reserved prefix/], ['acme.Bad-name', /invalid name/], ['nodot', /<prefix>\.<name>/]] as const) {
            const cli = createCliServer({ allowAnonymousAdmin: true });
            cli.builder.pluginServices.set('flows.steps:acme', [echo({ type })]);
            expect(() => new CliFlowsBuilder().useMemory().setPluginSteps(pluginStepsFromServices(cli.builder.pluginServices)).build()).toThrow(/acme/);
            expect(() => new CliFlowsBuilder().useMemory().setPluginSteps(pluginStepsFromServices(cli.builder.pluginServices)).build()).toThrow(why);
        }
    });

    it('a flow using a plugin step runs it and exposes its output to the next step; a function-valued service works; a host step through addStep too', async () => {
        const { cli, make, run } = await start({
            configure: (b) => b.addStep({ ...echo(), type: 'host.echo', title: 'Host echo' }),
            before: (cli) => cli.builder.pluginServices.set('flows.steps:acme', () => [echo()]),
        });
        void cli;
        await make(
            'chain',
            chain([
                { id: 'say', type: 'acme.echo', config: { text: 'hi {{ trigger.input.who }}' } },
                { id: 'host', type: 'host.echo', config: { text: '{{ steps.say.output.said }}' } },
                { id: 'keep', type: 'control.set', config: { values: { heard: '{{ steps.host.output.said }}' } } },
            ]),
        );
        const finished = await run('chain', { who: 'Ana' });
        expect(finished.status).toBe('completed');
        expect(finished.state.vars.heard).toBe('echo echo hi Ana');
    });

    it('a step added after server:plugins-changed appears without a restart', async () => {
        const { cli, flows } = await start();
        expect(flows.registry.has('late.step')).toBe(false);
        cli.builder.pluginServices.set('flows.steps:late', [echo({ type: 'late.step' })]);
        await cli.eventBus.publish('server:plugins-changed', {});
        await new Promise((r) => setTimeout(r, 20));
        expect(flows.registry.isAvailable('late.step')).toBe(true);
    });

    it('a flow whose plugin step is gone cannot be published (unknown_type) and a run in flight fails the step with step_unavailable', async () => {
        const { cli, flows, make, service } = await start({ before: (c) => c.builder.pluginServices.set('flows.steps:acme', [echo()]) });
        // a run that waits one second before the plugin step
        await make('waits', {
            schema: 1,
            nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'pause', type: 'control.wait', config: { duration: '1s' } }, { id: 'say', type: 'acme.echo', config: { text: 'x' } }],
            edges: [
                { id: 'e1', from: 'trigger', to: 'pause', port: 'out' },
                { id: 'e2', from: 'pause', to: 'say', port: 'out' },
            ],
        });
        await make('later', chain([{ id: 'say', type: 'acme.echo', config: { text: 'x' } }]), false);
        const started = await service.startRun('waits', {});
        cli.builder.pluginServices.set('flows.steps:acme', undefined);
        await cli.eventBus.publish('server:plugins-changed', {});
        await new Promise((r) => setTimeout(r, 20));
        const entry = flows.registry.catalog().find((s) => s.type === 'acme.echo')!;
        expect(entry).toMatchObject({ available: false, unavailableReason: 'the plugin acme is not installed' });
        await expect(service.publish(SYSTEM_CALLER, 'later', {})).rejects.toMatchObject({ code: 'invalid_definition', details: { issues: [expect.objectContaining({ code: 'unknown_type', nodeId: 'say' })] } });
        const run = await service.waitForRun(SYSTEM_CALLER, started.runId, { timeoutMs: 15_000 });
        expect(run.status).toBe('failed');
        expect(run.error).toMatchObject({ code: 'step_unavailable', nodeId: 'say' });
        expect(run.error?.message).toContain('the plugin acme is not installed');
        // it comes back with the plugin
        cli.builder.pluginServices.set('flows.steps:acme', [echo()]);
        await cli.eventBus.publish('server:plugins-changed', {});
        await new Promise((r) => setTimeout(r, 20));
        expect(flows.registry.isAvailable('acme.echo')).toBe(true);
    });

    it('an inline plugin step costs no extra transaction', async () => {
        const inline = await start({ before: (c) => c.builder.pluginServices.set('flows.steps:acme', [echo({ inline: true })]) });
        const plain = await start({ before: (c) => c.builder.pluginServices.set('flows.steps:acme', [echo()]) });
        const count = async (t: Awaited<ReturnType<typeof start>>) => {
            let saves = 0;
            const real = t.flows.store.saveRun.bind(t.flows.store);
            t.flows.store.saveRun = async (...args) => {
                saves++;
                return real(...args);
            };
            await t.make('one', chain([{ id: 'say', type: 'acme.echo', config: { text: 'x' } }]));
            const finished = await t.run('one');
            expect(finished.status).toBe('completed');
            return saves;
        };
        const inlineSaves = await count(inline);
        const plainSaves = await count(plain);
        expect(inlineSaves).toBe(1);
        expect(plainSaves).toBeGreaterThan(inlineSaves);
    });
});

describe('messaging.send', () => {
    it('queues a message through the real messaging plugin, as YAML under with, end to end; output messageId', async () => {
        const { service, messaging, provider, run } = await start({ messaging: true });
        const yaml = `name: tell
title: Tell
enabled: true
permissions: [messaging:send]
trigger:
  type: manual
steps:
  - id: mail
    type: messaging.send
    with:
      channel: email
      to: "{{ trigger.input.to }}"
      subject: Hello {{ trigger.input.name }}
      body: |-
        line one
        line two
  - id: keep
    type: set
    values:
      id: "{{ steps.mail.output.messageId }}"
`;
        const check = await service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(check.errors).toEqual([]);
        const imported = await service.importYaml(SYSTEM_CALLER, { yaml });
        expect(imported.flows[0].name).toBe('tell');
        const finished = await run('tell', { to: 'ana@example.com', name: 'Ana' });
        expect(finished.status).toBe('completed');
        const id = finished.state.vars.id as string;
        await messaging!.service.tick();
        expect(provider.sent).toHaveLength(1);
        expect(provider.sent[0]).toMatchObject({ subject: 'Hello Ana', text: 'line one\nline two' });
        expect(provider.sent[0].to).toEqual(['ana@example.com']);
        expect((await messaging!.service.getMessage(SYSTEM_CALLER as never, id)) as { id: string }).toMatchObject({ id });
    });

    it('fails with permission_denied when the flow does not grant messaging:send; a messaging error is config_error or step_error', async () => {
        const { make, service, run } = await start({ messaging: true });
        await make('nogrant', chain([{ id: 'mail', type: 'messaging.send', config: { channel: 'email', to: 'a@example.com', subject: 's', body: 'b' } }]), false);
        const draft = await service.waitForRun(SYSTEM_CALLER, (await service.startRun('nogrant', { version: 'draft' })).runId, { timeoutMs: 15_000 });
        expect(draft.status).toBe('failed');
        expect(draft.error).toMatchObject({ code: 'permission_denied', nodeId: 'mail' });
        await make('badto', chain([{ id: 'mail', type: 'messaging.send', config: { channel: 'email', to: 'nope', subject: 's', body: 'b' } }], ['messaging:send']));
        const bad = await run('badto');
        expect(bad.status).toBe('failed');
        expect(bad.error?.code).toBe('config_error');
    });

    it('the idempotency key reaches messaging: the same step key sends once', async () => {
        const { messaging, provider } = await start({ messaging: true });
        const [step] = createMessagingFlowSteps(messaging!.service);
        const ctx: any = {
            config: { channel: 'email', to: 'a@example.com', subject: 's', body: 'b' },
            idempotencyKey: 'run1:mail:1',
            caller: { userId: 'flow:tell', userName: 'flow:tell', permissions: ['messaging:send'] },
        };
        const first: any = await step.execute!(ctx);
        const again: any = await step.execute!(ctx);
        expect(again.output.messageId).toBe(first.output.messageId);
        await messaging!.service.tick();
        expect(provider.sent).toHaveLength(1);
        const refused = await step.execute!({ ...ctx, idempotencyKey: 'other', caller: { userId: 'u', userName: 'u', permissions: [] } }).catch((e) => e);
        expect(refused).toBeInstanceOf(FlowStepError);
    });
});

describe('jobs.trigger', () => {
    it('starts the job and returns its runId (by id or by name); an unknown job is config_error; permission_denied without jobs:manage', async () => {
        const { make, run, service, jobs } = await start({ jobs: true });
        const yaml = `name: kick
trigger:
  type: manual
permissions: [jobs:manage]
steps:
  - id: go
    type: jobs.trigger
    with:
      job: nightly
`;
        expect((await service.yamlCheck(SYSTEM_CALLER, { yaml })).errors).toEqual([]);
        await service.importYaml(SYSTEM_CALLER, { yaml });
        await service.publish(SYSTEM_CALLER, 'kick', {});
        const finished = await run('kick');
        expect(finished.status).toBe('completed');
        const runId = (await service.steps(SYSTEM_CALLER, finished.id, {})).items.find((s) => s.nodeId === 'go')!.output as { runId: string };
        expect(typeof runId.runId).toBe('string');
        const executions = (await jobs!.scheduler.queryExecutions({ jobIds: ['nightly'], limit: 5 })).items;
        expect(executions.map((e) => e.id)).toContain(runId.runId);
        await make('byname', chain([{ id: 'go', type: 'jobs.trigger', config: { job: 'Nightly job' } }], ['jobs:manage']));
        expect((await run('byname')).status).toBe('completed');
        await make('ghost', chain([{ id: 'go', type: 'jobs.trigger', config: { job: 'nope' } }], ['jobs:manage']));
        const ghost = await run('ghost');
        expect(ghost.error).toMatchObject({ code: 'config_error', nodeId: 'go' });
        await make('nogrant', chain([{ id: 'go', type: 'jobs.trigger', config: { job: 'nightly' } }]), false);
        const denied = await service.waitForRun(SYSTEM_CALLER, (await service.startRun('nogrant', { version: 'draft' })).runId, { timeoutMs: 15_000 });
        expect(denied.error).toMatchObject({ code: 'permission_denied' });
    });
});
