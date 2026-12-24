/** Parameters and templates of runtime jobs (contract section 7b), on a server WITHOUT the flows plugin, and jobs that run any action. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliJobsBuilder, SYSTEM_JOBS_CALLER, type CliJobsPluginResult } from '../../plugins/jobs/index';
import { protect, runCommand } from './command-test-helpers';
import { canonicalizeJob, validateJob } from '../../plugins/jobs/definitions/model';

const V1 = '/api/v1/qcli';
const running: Array<{ cli: CliServerResult; jobs: CliJobsPluginResult }> = [];
afterEach(async () => {
    for (const { cli, jobs } of running.splice(0)) {
        await jobs.scheduler.stop();
        await jobs.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

async function start(users?: Record<string, string[]>) {
    const ran: string[] = [];
    const cli = createCliServer({
        allowAnonymousAdmin: true,
        mcp: true,
        configure: (b) => b.addProcessor({ command: 'echo', description: 'echo', version: '1.0.0', acceptsValue: true, handleAsync: async (c: any) => (ran.push(String(c.value ?? '')), String(c.value ?? '')) } as never),
    });
    const jobs = new CliJobsBuilder().setCommandExecutor(() => cli.builder.pluginServices.get('commands.executor') as never).build(cli.eventBus);
    cli.mountPlugin(jobs);
    running.push({ cli, jobs });
    await jobs.ready;
    const auth = users ? await protect(cli, users) : undefined;
    return { cli, jobs, ran, tokens: auth?.tokens ?? {} };
}

const greet = { name: 'greet', params: [{ name: 'name', type: 'string', default: 'world' }], permissions: ['commands:execute'], run: { type: 'command', commands: ['echo Hello, {{ params.name }}'] } };
const wait = async (jobs: CliJobsPluginResult, id: string) => {
    for (let i = 0; i < 100; i++) {
        const run = (await jobs.scheduler.queryExecutions({ jobIds: [id], limit: 1 })).items[0];
        if (run && run.status !== 'running') return run;
        await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('the run did not finish');
};

describe('job parameters without the flows plugin', () => {
    it('a template reads params, job and run; a trigger gives values, the defaults fill the rest, the run records them', async () => {
        const { cli, jobs, ran } = await start();
        await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: greet });
        const listed = (await request(cli.app).get(`${V1}/jobs/def:greet`)).body;
        expect(listed.params).toEqual([{ name: 'name', type: 'string', default: 'world' }]);
        expect((await request(cli.app).post(`${V1}/jobs/def:greet/trigger`).send({})).status).toBe(200);
        await wait(jobs, 'def:greet');
        expect(ran).toEqual(['Hello, world']);
        const second = await request(cli.app).post(`${V1}/jobs/def:greet/trigger`).send({ params: { name: 'Ana' } });
        expect(second.status).toBe(200);
        await new Promise((r) => setTimeout(r, 100));
        const run = (await jobs.scheduler.queryExecutions({ jobIds: ['def:greet'], limit: 1 })).items[0];
        expect(ran).toEqual(['Hello, world', 'Hello, Ana']);
        expect(run.properties).toMatchObject({ params: { name: 'Ana' }, kind: 'command' });
    });

    it('a trigger with wrong values is 400 invalid_input with the field; a job without params takes none', async () => {
        const { cli, jobs } = await start();
        await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { ...greet, params: [{ name: 'count', type: 'number', required: true }] } });
        const bad = await request(cli.app).post(`${V1}/jobs/def:greet/trigger`).send({ params: { count: 'x' } });
        expect([bad.status, bad.body.code, bad.body.field]).toEqual([400, 'invalid_input', 'count']);
        const missing = await request(cli.app).post(`${V1}/jobs/def:greet/trigger`).send({ params: {} });
        expect([missing.status, missing.body.field]).toEqual([400, 'count']);
        await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'plain', run: { type: 'command', commands: ['echo x'] }, permissions: ['commands:execute'] } });
        const extra = await request(cli.app).post(`${V1}/jobs/def:plain/trigger`).send({ params: { a: 1 } });
        expect([extra.status, extra.body.field]).toEqual([400, 'a']);
        expect((await request(cli.app).post(`${V1}/jobs/def:plain/trigger`).send({})).status).toBe(200);
    });

    it('the test route and the terminal take params; the log shows the rendered command', async () => {
        const { cli, jobs } = await start();
        await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: greet });
        const tested = await jobs.definitions.test(SYSTEM_JOBS_CALLER, 'greet', { params: { name: 'Test' } });
        expect(tested.status).toBe('completed');
        expect(tested.logs.map((l) => l.message)).toContain('$ echo Hello, Test');
        await expect(jobs.definitions.test(SYSTEM_JOBS_CALLER, 'greet', { params: { nope: 1 } })).rejects.toMatchObject({ status: 400, code: 'invalid_input', field: 'nope' });
        const term = await runCommand(cli, `jobs trigger greet --params '{"name":"Term"}' --json`);
        expect(JSON.parse(term.text)).toMatchObject({ ok: true, id: 'def:greet' });
        const bad = await runCommand(cli, `jobs trigger greet --params '{"name":5}'`);
        expect(bad.exitCode).toBe(1);
        const viaTest = await runCommand(cli, `jobs definitions test greet --params '{"name":"T2"}' --json`);
        expect(JSON.parse(viaTest.text).logs.map((l: { message: string }) => l.message)).toContain('$ echo Hello, T2');
    });

    it('MCP jobs_trigger and jobs_definitions_test take params', async () => {
        const { cli, jobs, ran } = await start();
        await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: greet });
        const tools = (provider: string) => (cli.builder.pluginServices.get('mcp.providers') as never as undefined) ?? provider;
        void tools;
        const test = jobs.mcpProviders.flatMap((p: any) => p.getTools()).find((t: any) => t.name === 'jobs_definitions_test');
        const result = await test.call({ name: 'greet', params: { name: 'Mcp' } }, { auth: { userId: 'r', userName: 'r', permissions: ['*'] } });
        expect(result.isError).toBe(false);
        expect(JSON.stringify(result.structured)).toContain('echo Hello, Mcp');
        expect(ran).toContain('Hello, Mcp');
    });

    it('a code job declares params and gets the checked values in its context', async () => {
        const { cli, jobs } = await start();
        const seen: Array<Record<string, unknown>> = [];
        jobs.scheduler.register({ params: [{ name: 'n', type: 'number', default: 2 }], async executeAsync(ctx: any) { seen.push(ctx.params); } } as never, { id: 'code-job', name: 'code-job', description: 'x', maxRetries: 0 } as never);
        expect((await request(cli.app).get(`${V1}/jobs/code-job`)).body.params).toEqual([{ name: 'n', type: 'number', default: 2 }]);
        await jobs.scheduler.triggerAsync('code-job');
        await wait(jobs, 'code-job');
        await jobs.scheduler.triggerAsync('code-job', { params: { n: 7 } });
        await new Promise((r) => setTimeout(r, 100));
        expect(seen).toEqual([{ n: 2 }, { n: 7 }]);
    });
});

describe('definition rules for params and templates', () => {
    const base = { name: 'a', permissions: ['commands:execute'], run: { type: 'command', commands: ['echo x'] } };
    it('params are validated like the shared list; a required parameter without a default is an issue on a scheduled, interval or event job', async () => {
        const check = async (d: object) => validateJob(canonicalizeJob(d), {}).map((e) => e.field);
        expect(await check({ ...base, params: [{ name: 'Bad', type: 'string' }] })).toEqual(['params.0.name']);
        const required = { name: 'n', type: 'string', required: true };
        expect(await check({ ...base, params: [required] })).toEqual([]);
        expect(await check({ ...base, interval: '1m', params: [required] })).toEqual(['params.0.required']);
        expect(await check({ ...base, schedule: '* * * * *', params: [required] })).toEqual(['params.0.required']);
        expect(await check({ ...base, onEvent: 'user:*', params: [required] })).toEqual(['params.0.required']);
        expect(await check({ ...base, interval: '1m', params: [{ ...required, default: 'x' }] })).toEqual([]);
    });

    it('templates: a wrong one is an issue, unknown roots are issues, event only on an on_event job, secrets need the flows plugin', async () => {
        const check = async (run: object, extra: object = {}) => validateJob(canonicalizeJob({ ...base, ...extra, run }), {}).map((e) => [e.code, e.field]);
        expect(await check({ type: 'command', commands: ['echo {{ job.name }} {{ run.id }} {{ params.x }}'] })).toEqual([]);
        expect(await check({ type: 'command', commands: ['echo {{ '] })).toEqual([['invalid_expression', 'run.commands.0']]);
        expect(await check({ type: 'command', commands: ['echo {{ vars.x }}'] })).toEqual([['invalid_expression', 'run.commands.0']]);
        expect(await check({ type: 'command', commands: ['echo {{ event.data.a }}'] })).toEqual([['invalid_expression', 'run.commands.0']]);
        expect(await check({ type: 'command', commands: ['echo {{ event.data.a }}'] }, { onEvent: 'user:*' })).toEqual([]);
        expect(await check({ type: 'command', commands: ['echo {{ secrets.k }}'] })).toEqual([['flows_required', 'run.commands.0']]);
    });
});

describe('YAML', () => {
    it('params is written after permissions and read back; the file job of the spec', async () => {
        const { jobs } = await start();
        const yaml = 'name: greet\npermissions: [commands:execute]\nparams:\n  - name: name\n    title: Name\n    type: string\n    default: world\nrun:\n  type: command\n  commands:\n    - echo Hello, {{ params.name }}\n';
        const checked = await jobs.definitions.yamlCheck(SYSTEM_JOBS_CALLER, { yaml });
        expect(checked.errors).toEqual([]);
        expect(checked.jobs[0].definition.params).toEqual([{ name: 'name', title: 'Name', type: 'string', default: 'world' }]);
        await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: checked.jobs[0].definition });
        const out = await jobs.definitions.toYaml(SYSTEM_JOBS_CALLER, { ids: ['greet'] });
        // the writer's canonical form: a plain scalar with {{ }} is quoted, the commands are a flow list
        expect(out.yaml).toBe('name: greet\npermissions: [commands:execute]\nparams:\n  - name: name\n    title: Name\n    type: string\n    default: world\nrun:\n  type: command\n  commands: ["echo Hello, {{ params.name }}"]\n');
    });
});
