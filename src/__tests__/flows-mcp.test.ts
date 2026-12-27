/** The flows MCP tools: schemas and permissions, the service behind them, refusals, flows_run with wait, the server's tool list. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { protect } from './command-test-helpers';

const hello = {
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'set', type: 'control.set', config: { values: { text: "Hello, {{ coalesce(trigger.input.name, 'world') }}!" } } },
        { id: 'done', type: 'control.end', config: { output: { greeting: '{{ vars.text }}' } } },
    ],
    edges: [
        { id: 'e1', from: 'trigger', to: 'set', port: 'out' },
        { id: 'e2', from: 'set', to: 'done', port: 'out' },
    ],
};
const boom = { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'bad', type: 'control.fail', config: { message: 'no luck' } }], edges: [{ id: 'e1', from: 'trigger', to: 'bad', port: 'out' }] };

const running: Array<{ cli: CliServerResult; flows: CliFlowsPluginResult }> = [];
afterEach(async () => {
    for (const { cli, flows } of running.splice(0)) {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

const TOOLS = ['flows_list', 'flows_get', 'flows_steps', 'flows_sources', 'flows_schema', 'flows_check_yaml', 'flows_import', 'flows_export', 'flows_validate', 'flows_save_draft', 'flows_publish', 'flows_set_enabled', 'flows_run', 'flows_runs', 'flows_stats', 'flows_run_get', 'flows_run_explain', 'flows_run_retry', 'flows_run_cancel', 'flows_actions_list', 'flows_action_get', 'flows_action_save', 'flows_action_delete', 'flows_action_test', 'flows_tasks', 'flows_task_get', 'flows_task_complete'];

async function start() {
    const cli = createCliServer({ allowAnonymousAdmin: true, mcp: true });
    const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).build();
    cli.mountPlugin(flows);
    running.push({ cli, flows });
    const { tokens } = await protect(cli, {
        none: ['commands:execute'],
        reader: ['commands:execute', 'flows:read'],
        editor: ['commands:execute', 'flows:read', 'flows:edit'],
        publisher: ['commands:execute', 'flows:read', 'flows:publish'],
        runner: ['commands:execute', 'flows:read', 'flows:run'],
        dev: ['commands:execute', 'flows:read', 'flows:run', 'flows:edit'],
    });
    let id = 1;
    const rpc = (method: string, params: unknown, token?: string) => {
        const r = request(cli.app).post('/api/qcli/mcp').set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
        if (token) r.set('Authorization', `Bearer ${token}`);
        return r.send({ jsonrpc: '2.0', id: id++, method, params });
    };
    const call = async (name: string, args: object, token: string) => {
        const res = await rpc('tools/call', { name, arguments: args }, token);
        return res.body.result;
    };
    const tool = (name: string) => flows.mcpProviders[0].getTools().find((t) => t.name === name)!;
    return { cli, flows, tokens, rpc, call, tool };
}

describe('flows MCP tools', () => {
    it('every tool has a schema, its permissions and the right hints; only flows_action_delete is destructive', async () => {
        const { flows } = await start();
        const tools = flows.mcpProviders[0].getTools();
        expect(tools.map((t) => t.name)).toEqual(TOOLS);
        for (const t of tools) {
            expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
            expect(t.description.length).toBeGreaterThan(20);
            expect(t.requiredPermissions.length).toBe(1);
            expect(t.annotations?.destructiveHint).toBe(t.name === 'flows_action_delete' ? true : undefined);
        }
        const perm = Object.fromEntries(tools.map((t) => [t.name, t.requiredPermissions[0]]));
        expect(perm).toMatchObject({ flows_list: 'flows:read', flows_steps: 'flows:read', flows_save_draft: 'flows:edit', flows_publish: 'flows:publish', flows_set_enabled: 'flows:publish', flows_run: 'flows:run', flows_run_retry: 'flows:run', flows_run_cancel: 'flows:run', flows_run_get: 'flows:read', flows_sources: 'flows:admin' });
        for (const name of ['flows_list', 'flows_get', 'flows_steps', 'flows_sources', 'flows_schema', 'flows_check_yaml', 'flows_export', 'flows_validate', 'flows_runs', 'flows_stats', 'flows_run_get', 'flows_run_explain', 'flows_actions_list', 'flows_action_get']) expect(tools.find((t) => t.name === name)!.annotations).toEqual({ readOnlyHint: true });
        expect(tools.find((t) => t.name === 'flows_save_draft')!.description).toMatch(/validate.*save the draft.*publish.*run/is);
        expect(tools.find((t) => t.name === 'flows_run')!.inputSchema.properties.wait).toMatchObject({ type: 'boolean' });
    });

    it('the server lists them per permission when MCP is on', async () => {
        const { rpc, tokens, flows } = await start();
        const own = new Set(flows.mcpProviders[0].getTools().map((t) => t.name));
        const names = async (token: string) => (await rpc('tools/list', {}, token)).body.result.tools.map((t: any) => t.name).filter((n: string) => own.has(n));
        expect((await names(tokens.root)).sort()).toEqual([...TOOLS].sort());
        expect(await names(tokens.none)).toEqual([]);
        expect((await names(tokens.reader)).sort()).toEqual(['flows_action_get', 'flows_actions_list', 'flows_check_yaml', 'flows_export', 'flows_get', 'flows_list', 'flows_run_explain', 'flows_run_get', 'flows_runs', 'flows_schema', 'flows_stats', 'flows_steps', 'flows_validate']);
        expect((await names(tokens.runner)).sort()).toEqual(['flows_action_get', 'flows_action_test', 'flows_actions_list', 'flows_check_yaml', 'flows_export', 'flows_get', 'flows_list', 'flows_run', 'flows_run_cancel', 'flows_run_explain', 'flows_run_get', 'flows_run_retry', 'flows_runs', 'flows_schema', 'flows_stats', 'flows_steps', 'flows_validate']);
    });

    it('flows_run_explain answers why a run failed and where a run is stuck', async () => {
        const { flows, call, tokens } = await start();
        await flows.service.create(SYSTEM_CALLER, { name: 'boom', definition: boom });
        await flows.service.publish(SYSTEM_CALLER, 'boom', {});
        const failed = await call('flows_run', { name: 'boom', wait: true }, tokens.runner);
        const why = await call('flows_run_explain', { id: failed.structuredContent.id }, tokens.reader);
        expect(why.isError).toBe(false);
        expect(why.structuredContent).toMatchObject({ status: 'failed', debug: false, error: { code: 'failed', nodeId: 'bad' }, failingStep: { nodeId: 'bad', status: 'failed', error: { message: 'no luck' } } });
        // a debug run stopped at its first step: waitingFor says the debugger, and the steps carry their traces
        await flows.service.create(SYSTEM_CALLER, { name: 'hello', definition: hello });
        await flows.service.publish(SYSTEM_CALLER, 'hello', {});
        const { runId } = await flows.service.startRun('hello', { debug: true, pause: 'first' }, SYSTEM_CALLER);
        for (let i = 0; i < 100; i++) {
            if ((await flows.service.run(SYSTEM_CALLER, runId)).status === 'waiting') break;
            await new Promise((r) => setTimeout(r, 20));
        }
        const stuck = await call('flows_run_explain', { id: runId }, tokens.reader);
        expect(stuck.structuredContent).toMatchObject({ status: 'waiting', debug: true, waitingFor: { kind: 'debugger', nodeId: 'set', detail: 'paused before set' } });
        await flows.service.debugAction(SYSTEM_CALLER, runId, { action: 'continue' });
        for (let i = 0; i < 100; i++) {
            if ((await flows.service.run(SYSTEM_CALLER, runId)).status === 'completed') break;
            await new Promise((r) => setTimeout(r, 20));
        }
        const done = await call('flows_run_explain', { id: runId }, tokens.reader);
        expect(done.structuredContent.steps.find((x: any) => x.nodeId === 'set').trace.evaluations[0]).toMatchObject({ path: 'values.text', value: 'Hello, world!' });
    });

    it('save, validate, publish, run (queued and with wait), runs, run_get, retry, cancel, enable: they call the service', async () => {
        const { flows, call, tokens } = await start();
        const saved = await call('flows_save_draft', { name: 'hello', title: 'Hello', definition: hello }, tokens.editor);
        expect(saved.isError).toBe(false);
        expect(saved.structuredContent).toMatchObject({ name: 'hello', draftRevision: 1 });
        const again = await call('flows_save_draft', { name: 'hello', title: 'Hello 2', definition: hello, expectedRevision: 1 }, tokens.editor);
        expect(again.structuredContent).toMatchObject({ title: 'Hello 2', draftRevision: 2 });
        const stale = await call('flows_save_draft', { name: 'hello', definition: hello, expectedRevision: 1 }, tokens.editor);
        expect(stale.isError).toBe(true);
        expect(stale.structuredContent.error).toBe('conflict');
        expect((await call('flows_validate', { name: 'hello' }, tokens.reader)).structuredContent).toEqual({ valid: true, issues: [] });
        const bad = await call('flows_validate', { name: 'hello', definition: { schema: 1, nodes: [{ id: 'x', type: 'nope.type', config: {} }], edges: [] } }, tokens.reader);
        expect(bad.structuredContent.valid).toBe(false);
        expect((await call('flows_publish', { name: 'hello', note: 'n' }, tokens.publisher)).structuredContent).toEqual({ version: 1, issues: [] });
        expect((await call('flows_set_enabled', { name: 'hello', enabled: true }, tokens.publisher)).structuredContent.enabled).toBe(true);
        expect((await call('flows_set_enabled', { name: 'hello', enabled: false }, tokens.publisher)).structuredContent.enabled).toBe(false);

        const queued = await call('flows_run', { name: 'hello', input: { name: 'Ana' } }, tokens.runner);
        expect(queued.structuredContent.runId).toBeTruthy();
        const waited = await call('flows_run', { name: 'hello', input: { name: 'Ana' }, wait: true }, tokens.runner);
        expect(waited.isError).toBe(false);
        expect(waited.structuredContent).toMatchObject({ status: 'completed', finished: true, output: { greeting: 'Hello, Ana!' } });
        expect(waited.structuredContent.steps.map((s: any) => s.nodeId)).toEqual(['set', 'done']);
        expect(waited.structuredContent.state).toBeUndefined();

        const listed = await call('flows_list', { q: 'hel' }, tokens.reader);
        // canRun depends on the caller (the reader may not run flows)
        const noRun = (page: any) => ({ ...page, items: page.items.map(({ canRun: _c, ...row }: any) => row) });
        expect(noRun(listed.structuredContent)).toEqual(noRun(JSON.parse(JSON.stringify(await flows.service.list(SYSTEM_CALLER, { q: 'hel' })))));
        expect((await call('flows_get', { name: 'hello' }, tokens.reader)).structuredContent.definition.nodes).toHaveLength(3);
        expect((await call('flows_steps', {}, tokens.reader)).structuredContent.items.map((s: any) => s.type)).toContain('control.if');
        const runs = await call('flows_runs', { flow: 'hello', status: 'completed' }, tokens.reader);
        expect(runs.structuredContent.total).toBe(2);
        const stats = await call('flows_stats', { range: '1h' }, tokens.reader);
        expect(stats.structuredContent).toMatchObject({ range: '1h', bucketSeconds: 60, runs: { completed: 2 } });
        expect((await call('flows_stats', { range: null }, tokens.reader)).structuredContent).toMatchObject({ range: '24h' });
        expect((await call('flows_stats', { range: '2h' }, tokens.reader)).structuredContent.error).toBe('invalid_field');
        const got = await call('flows_run_get', { id: waited.structuredContent.id }, tokens.reader);
        expect(got.structuredContent).toMatchObject({ status: 'completed', stepsTotal: 2 });
        expect(got.structuredContent.steps).toHaveLength(2);

        await flows.service.create(SYSTEM_CALLER, { name: 'boom', definition: boom });
        await flows.service.publish(SYSTEM_CALLER, 'boom', {});
        const failed = await call('flows_run', { name: 'boom', wait: true }, tokens.runner);
        expect(failed.structuredContent).toMatchObject({ status: 'failed', finished: true });
        expect((await call('flows_run_retry', { id: failed.structuredContent.id }, tokens.runner)).isError).toBe(false);
        expect((await call('flows_run_cancel', { id: waited.structuredContent.id }, tokens.runner)).structuredContent.error).toBe('not_cancellable');
        // a draft run needs flows:edit as well
        await flows.service.create(SYSTEM_CALLER, { name: 'only-draft', definition: hello });
        expect((await call('flows_run', { name: 'only-draft', draft: true }, tokens.runner)).isError).toBe(true);
        const draft = await call('flows_run', { name: 'only-draft', draft: true, wait: true }, tokens.dev);
        expect(draft.structuredContent.status).toBe('completed');
    });

    it('a call without the permission is refused', async () => {
        const { call, tokens, flows } = await start();
        await flows.service.create(SYSTEM_CALLER, { name: 'hello', definition: hello });
        await flows.service.publish(SYSTEM_CALLER, 'hello', {});
        const denied: Array<[string, object, string]> = [
            ['flows_list', {}, 'none'],
            ['flows_save_draft', { name: 'x', definition: hello }, 'reader'],
            ['flows_publish', { name: 'hello' }, 'editor'],
            ['flows_set_enabled', { name: 'hello', enabled: true }, 'reader'],
            ['flows_run', { name: 'hello' }, 'reader'],
            ['flows_run_cancel', { id: 'x' }, 'publisher'],
        ];
        for (const [name, args, who] of denied) {
            const r = await call(name, args, tokens[who]);
            // listed tools are filtered by permission, and a call to one the caller may not use is an error
            expect([name, r?.isError ?? true]).toEqual([name, true]);
        }
        // the service checks again with the same caller when a tool is called directly
        const direct = await flows.mcpProviders[0].getTools().find((t) => t.name === 'flows_publish')!.call({ name: 'hello' }, { auth: { userId: 'u', userName: 'u', permissions: ['flows:read'] } });
        expect(direct).toMatchObject({ isError: true });
        expect(direct.structuredContent ?? direct.structured).toMatchObject({ error: 'forbidden' });
    });

    it('YAML tools: schema, check, import, export, and flows_save_draft with yaml', async () => {
        const { call, tokens, flows } = await start();
        const yaml = 'name: shout\ntitle: Shout\ntrigger:\n  type: manual\nsteps:\n  - id: a\n    type: set\n    values: {n: 1}\n  - id: done\n    type: end\n';
        const schema = await call('flows_schema', {}, tokens.reader);
        expect(schema.structuredContent.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
        const checked = await call('flows_check_yaml', { yaml }, tokens.reader);
        expect(checked.structuredContent.errors).toEqual([]);
        expect(checked.structuredContent.flows[0].name).toBe('shout');
        const bad = await call('flows_check_yaml', { yaml: 'name: x\nfoo: 1\n' }, tokens.reader);
        expect(bad.structuredContent.errors[0]).toMatchObject({ line: 2, column: 1, code: 'unknown_key' });
        expect((await call('flows_import', { yaml }, tokens.reader))?.isError ?? true).toBe(true);
        const imported = await call('flows_import', { yaml }, tokens.editor);
        expect(imported.structuredContent.flows).toEqual([expect.objectContaining({ name: 'shout', created: true })]);
        const failed = await call('flows_import', { yaml: 'name: z\ntrigger: manual\n' }, tokens.editor);
        expect(failed.isError).toBe(true);
        expect(failed.structuredContent).toMatchObject({ error: 'invalid_yaml', errors: [expect.objectContaining({ code: 'invalid_type' })] });
        const exported = await call('flows_export', { name: 'shout' }, tokens.reader);
        expect(exported.structuredContent.yaml).toBe((await flows.service.toYaml(SYSTEM_CALLER, { ids: ['shout'] })).yaml);
        const saved = await call('flows_save_draft', { name: 'viayaml', yaml: yaml.replace('name: shout', 'name: viayaml') }, tokens.editor);
        expect(saved.structuredContent).toMatchObject({ name: 'viayaml', title: 'Shout' });
        const mismatch = await call('flows_save_draft', { name: 'other', yaml }, tokens.editor);
        expect(mismatch.isError).toBe(true);
        const both = await call('flows_save_draft', { name: 'viayaml', yaml, definition: hello, expectedRevision: 1 }, tokens.editor);
        expect(both.isError).toBe(true);
    });
});
