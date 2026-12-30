/**
 * Previews and classes of existing tools (spec section 9): the dry run of the tools that save something (flows, custom actions, reports, jobs, messaging,
 * config) and the class `data_query` and `data_saved_run` get from their statement. A preview changes nothing, shows no secret value and never throws.
 */
import { QD_SECRET_REFERENCE_REFUSAL } from '@qodalis/server-abstractions';
import { afterEach, describe, expect, it } from 'vitest';
import { DataExplorerLanguage, DataExplorerOutputFormat, QdStoredConfigProvider, registerSecretRedaction, type CliOutputBlock, type DataExplorerProviderOptions, type IDataExplorerProvider } from '@qodalis/server-abstractions';
import { readFileSync } from 'fs';
import { join } from 'path';
import { diffBlock } from '../tools/diff-block';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import type { McpTool, McpToolCallContext } from '../mcp/mcp-types';
import { QdFlowsBuilder, type QdFlowsPluginResult } from '../../plugins/flows/index';
import { sampleReport, startReports, type Harness as ReportsHarness } from './reports/reports-test-helpers';
import { startJobs, type Harness as JobsHarness } from './jobs-test-helpers';
import { startMessaging, FakeProvider, type Harness as MessagingHarness } from './messaging/messaging-test-helpers';
import { ConfigMcpToolProvider } from '../mcp/providers/config-provider';
import { DataExplorerMcpToolProvider } from '../mcp/providers/data-explorer-provider';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { MemorySavedQueryStore } from '../../plugins/data-explorer/saved-queries/memory-store';

const context: McpToolCallContext = { auth: { userId: 'root', userName: 'root', permissions: ['*'] } as never, signal: new AbortController().signal };
const asTool = (t: unknown) => t as McpTool;
const toolOf = (tools: unknown[], name: string): McpTool => {
    const found = (tools as McpTool[]).find((t) => t.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
};
const previewOf = async (tool: McpTool, args: Record<string, unknown>): Promise<CliOutputBlock[]> => {
    expect(tool.preview, `${tool.name} has a preview`).toBeTypeOf('function');
    return (await tool.preview!(args, context)).blocks;
};
const callouts = (blocks: CliOutputBlock[]) => blocks.filter((b) => b.type === 'callout') as Array<Extract<CliOutputBlock, { type: 'callout' }>>;
const diffs = (blocks: CliOutputBlock[]) => blocks.filter((b) => b.type === 'diff') as Array<Extract<CliOutputBlock, { type: 'diff' }>>;
const everything = (blocks: CliOutputBlock[]) => JSON.stringify(blocks);

describe('diffBlock', () => {
    it('is a diff block of unified lines: removed with -, added with +, context kept short', () => {
        const block = diffBlock('a: 1\nb: 2\nc: 3\n', 'a: 1\nb: 5\nc: 3\n', 'yaml');
        expect(block.type).toBe('diff');
        const value = (block as { value: string }).value;
        expect(value).toContain('-b: 2');
        expect(value).toContain('+b: 5');
        expect(value).toContain(' a: 1');
    });
    it('against empty text every line is added; equal texts say so', () => {
        expect((diffBlock('', 'x: 1\ny: 2', 'yaml') as { value: string }).value).toContain('+x: 1');
        expect((diffBlock('same', 'same', 'yaml') as { value: string }).value).toBe('(no changes)');
    });
    it('masks a registered secret value on both sides', () => {
        registerSecretRedaction('hunter2-hunter2');
        const value = (diffBlock('token: hunter2-hunter2', 'token: other-other-other\npass: hunter2-hunter2', 'yaml') as { value: string }).value;
        expect(value).not.toContain('hunter2-hunter2');
        expect(value).toContain('••••');
    });
});

describe('flows previews', () => {
    const running: Array<{ cli: QdServerResult; flows: QdFlowsPluginResult }> = [];
    afterEach(async () => {
        for (const { cli, flows } of running.splice(0)) {
            await flows.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
    });
    async function start() {
        const cli = createQdServer({ allowAnonymousAdmin: true });
        const flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).build();
        cli.mountPlugin(flows);
        running.push({ cli, flows });
        const tools = flows.mcpProviders[0].getTools();
        const call = (name: string, args: Record<string, unknown>) => asTool(toolOf(tools, name)).call(args, context);
        return { tools, call, flows };
    }
    const flowYaml = (greeting: string) => `name: hello\ntitle: Hello\ntrigger:\n  type: manual\nsteps:\n  - id: done\n    type: end\n    output:\n      greeting: ${greeting}\n`;

    it('flows_save_draft: a new flow shows the check and the whole YAML as added; nothing is saved', async () => {
        const { tools, call } = await start();
        const blocks = await previewOf(toolOf(tools, 'flows_save_draft'), { name: 'hello', yaml: flowYaml('hi') });
        expect(callouts(blocks)[0].tone).not.toBe('danger');
        expect(diffs(blocks)).toHaveLength(1);
        expect(diffs(blocks)[0].value).toContain('+name: hello');
        expect((await call('flows_get', { name: 'hello' })).isError).toBe(true);
    });

    it('flows_save_draft: errors of the YAML come back as an error callout (no throw) with no draft saved', async () => {
        const { tools, call } = await start();
        const blocks = await previewOf(toolOf(tools, 'flows_save_draft'), { name: 'hello', yaml: 'name: hello\nnodes: [\n' });
        expect(callouts(blocks).some((c) => c.tone === 'danger')).toBe(true);
        expect((await call('flows_get', { name: 'hello' })).isError).toBe(true);
    });

    it('flows_save_draft: an existing flow is diffed against its current draft and the draft stays', async () => {
        const { tools, call } = await start();
        expect((await call('flows_save_draft', { name: 'hello', yaml: flowYaml('hi') })).isError).toBe(false);
        const before = (await call('flows_export', { name: 'hello' })).text;
        const blocks = await previewOf(toolOf(tools, 'flows_save_draft'), { name: 'hello', yaml: flowYaml('bye'), expectedRevision: 1 });
        const value = diffs(blocks)[0].value;
        expect(value).toMatch(/^-\s+greeting: hi$/m);
        expect(value).toMatch(/^\+\s+greeting: bye$/m);
        expect((await call('flows_export', { name: 'hello' })).text).toBe(before);
    });

    it('flows_save_draft: a stale expectedRevision is an error callout', async () => {
        const { tools, call } = await start();
        await call('flows_save_draft', { name: 'hello', yaml: flowYaml('hi') });
        const blocks = await previewOf(toolOf(tools, 'flows_save_draft'), { name: 'hello', yaml: flowYaml('bye'), expectedRevision: 99 });
        expect(callouts(blocks).some((c) => c.tone === 'danger')).toBe(true);
    });

    it('flows_publish: the draft against the published version; nothing is published', async () => {
        const { tools, call, flows } = await start();
        await call('flows_save_draft', { name: 'hello', yaml: flowYaml('hi') });
        // Before the first publication everything is new
        const first = await previewOf(toolOf(tools, 'flows_publish'), { name: 'hello' });
        expect(diffs(first)[0].value).toContain('+name: hello');
        expect((await call('flows_get', { name: 'hello' })).structured).toMatchObject({ publishedVersion: null });
        expect((await call('flows_publish', { name: 'hello' })).isError).toBe(false);
        await call('flows_save_draft', { name: 'hello', yaml: flowYaml('bye'), expectedRevision: 1 });
        const blocks = await previewOf(toolOf(tools, 'flows_publish'), { name: 'hello' });
        expect(diffs(blocks)[0].value).toMatch(/^-\s+greeting: hi$/m);
        expect(diffs(blocks)[0].value).toMatch(/^\+\s+greeting: bye$/m);
        expect((await call('flows_get', { name: 'hello' })).structured).toMatchObject({ publishedVersion: 1 });
        expect(flows).toBeDefined();
    });

    it('flows_publish: an unknown flow is an error callout', async () => {
        const { tools } = await start();
        const blocks = await previewOf(toolOf(tools, 'flows_publish'), { name: 'nope' });
        expect(callouts(blocks)[0].tone).toBe('danger');
    });

    it('flows_action_save: the check and a diff of the definition; nothing is saved', async () => {
        const { tools, call } = await start();
        const action = `name: shout\ntitle: Shout\nrun:\n  kind: command\n  command: echo\n`;
        const blocks = await previewOf(toolOf(tools, 'flows_action_save'), { yaml: action });
        expect(callouts(blocks).length).toBeGreaterThan(0);
        expect((await call('flows_action_get', { name: 'shout' })).isError).toBe(true);
        const broken = await previewOf(toolOf(tools, 'flows_action_save'), { yaml: 'name: [' });
        expect(callouts(broken).some((c) => c.tone === 'danger')).toBe(true);
    });
});

describe('flows previews refuse what the call refuses', () => {
    const user = (...permissions: string[]): McpToolCallContext => ({ ...context, auth: { userId: 'u', userName: 'ann', permissions } as never });
    const webhook = (secret: string) => ({ schema: 1, nodes: [{ id: 'trigger', type: 'trigger.webhook', config: { secret: `{{ secrets.${secret} }}` } }, { id: 'e', type: 'end' }], edges: [{ from: 'trigger', to: 'e' }] });
    async function rig(configure?: (b: QdFlowsBuilder, cli: QdServerResult) => void) {
        const cli = createQdServer({ allowAnonymousAdmin: true });
        const b = new QdFlowsBuilder().useMemory().setConsoleDir(false);
        configure?.(b, cli);
        const flows = b.build();
        cli.mountPlugin(flows);
        return {
            tools: flows.mcpProviders[0].getTools(),
            cli,
            done: async () => {
                await flows.dispose();
                cli.eventSocketManager.dispose();
                cli.logSocketManager.dispose();
            },
        };
    }
    const dangerOf = async (tool: McpTool, args: Record<string, unknown>, ctx: McpToolCallContext) => callouts((await tool.preview!(args, ctx)).blocks).filter((c) => c.tone === 'danger');

    it('flows_save_draft: a secret the caller may not use is refused by the preview as by the call', async () => {
        const r = await rig((b) => b.setSecretUse(() => (_caller, name) => name === 'open'));
        try {
            const save = toolOf(r.tools, 'flows_save_draft');
            const args = { name: 'sneaky', definition: webhook('hidden') };
            const ctx = user('flows:read', 'flows:edit');
            expect((await save.call(args, ctx)).isError).toBe(true);
            expect((await dangerOf(save, args, ctx)).length).toBe(1);
            expect((await save.call({ name: 'fine', definition: webhook('open') }, ctx)).isError).toBe(false);
            expect(await dangerOf(save, { name: 'fine2', definition: webhook('open') }, ctx)).toEqual([]);
            expect((await dangerOf(save, args, ctx))[0].value).toContain(QD_SECRET_REFERENCE_REFUSAL);
        } finally {
            await r.done();
        }
    });

    it('flows_publish: a guard of another plugin that refuses publishing is refused by the preview too', async () => {
        const r = await rig();
        try {
            const save = toolOf(r.tools, 'flows_save_draft');
            const publish = toolOf(r.tools, 'flows_publish');
            const ctx = user('flows:read', 'flows:edit', 'flows:publish');
            const yaml = 'name: hello\ntitle: Hello\ntrigger:\n  type: manual\nsteps:\n  - id: done\n    type: end\n    output:\n      greeting: hi\n';
            expect((await save.call({ name: 'hello', yaml }, ctx)).isError).toBe(false);
            expect(await dangerOf(publish, { name: 'hello' }, ctx)).toEqual([]);
            r.cli.builder.pluginServices.set('flows.guards:test', { canPublish: async () => ({ message: 'not on a Friday' }) });
            expect((await publish.call({ name: 'hello' }, ctx)).isError).toBe(true);
            const danger = await dangerOf(publish, { name: 'hello' }, ctx);
            expect(danger.map((c) => c.value).join()).toContain('not on a Friday');
        } finally {
            await r.done();
        }
    });

    it('flows_action_save: an action that lists a permission the caller lacks is refused by the preview too', async () => {
        const r = await rig();
        try {
            const save = toolOf(r.tools, 'flows_action_save');
            const definition = { name: 'shout', title: 'Shout', permissions: ['http:request'], run: { type: 'command', commands: ['echo hi'] } };
            const ctx = user('flows:read', 'flows:edit');
            const called = await save.call({ definition }, ctx);
            const danger = await dangerOf(save, { definition }, ctx);
            // Whatever the call says about this definition, the preview says the same: refused together or allowed together
            expect(danger.length > 0).toBe(called.isError);
            const lacking = { ...definition, permissions: ['not:held'] };
            expect((await save.call({ definition: lacking }, ctx)).isError).toBe(true);
            expect((await dangerOf(save, { definition: lacking }, ctx)).length).toBe(1);
        } finally {
            await r.done();
        }
    });
});

describe('reports previews', () => {
    const open: ReportsHarness[] = [];
    afterEach(async () => {
        while (open.length) await open.pop()!.dispose();
    });
    async function start() {
        const h = await startReports('memory');
        open.push(h);
        const tools = h.plugin.mcpProviders[0].getTools();
        return { h, tools, call: (name: string, args: Record<string, unknown>) => toolOf(tools, name).call(args, context) };
    }

    it('reports_create: the compile result and the definition as added; nothing is saved', async () => {
        const { tools, call } = await start();
        const blocks = await previewOf(toolOf(tools, 'reports_create'), { definition: sampleReport({ id: 'mine', title: 'Mine' }) });
        expect(callouts(blocks)[0].tone).not.toBe('danger');
        expect(diffs(blocks)[0].value).toContain('"id": "mine"');
        expect((await call('reports_get', { id: 'mine' })).isError).toBe(true);
    });

    it('reports_create: a definition error, or a taken id, is an error callout with the message', async () => {
        const { tools, call } = await start();
        const bad = await previewOf(toolOf(tools, 'reports_create'), { definition: { id: 'x' } });
        expect(callouts(bad).some((c) => c.tone === 'danger')).toBe(true);
        await call('reports_create', { definition: sampleReport({ id: 'mine', title: 'Mine' }) });
        const taken = await previewOf(toolOf(tools, 'reports_create'), { definition: sampleReport({ id: 'mine', title: 'Other' }) });
        expect(callouts(taken).some((c) => c.tone === 'danger' && /taken/.test(c.value as string))).toBe(true);
    });

    it('reports_update: the definition against the saved one; the saved one stays', async () => {
        const { tools, call } = await start();
        const created = (await call('reports_create', { definition: sampleReport({ id: 'mine', title: 'Mine' }) })).structured as { version: number };
        const blocks = await previewOf(toolOf(tools, 'reports_update'), { id: 'mine', definition: sampleReport({ id: 'mine', title: 'Renamed', version: created.version }) });
        const value = diffs(blocks)[0].value;
        expect(value).toContain('-  "title": "Mine"');
        expect(value).toContain('+  "title": "Renamed"');
        expect(((await call('reports_get', { id: 'mine' })).structured as { title: string }).title).toBe('Mine');
        const stale = await previewOf(toolOf(tools, 'reports_update'), { id: 'mine', definition: sampleReport({ id: 'mine', title: 'Renamed', version: 99 }) });
        expect(callouts(stale).some((c) => c.tone === 'danger')).toBe(true);
        const missing = await previewOf(toolOf(tools, 'reports_update'), { id: 'nope', definition: sampleReport({ id: 'nope' }) });
        expect(callouts(missing).some((c) => c.tone === 'danger')).toBe(true);
    });

    it('a caller without reports:write gets the permission error as a callout', async () => {
        const { tools } = await start();
        const tool = toolOf(tools, 'reports_create');
        const blocks = (await tool.preview!({ definition: sampleReport({ id: 'mine' }) }, { ...context, auth: { userId: 'u', userName: 'u', permissions: ['reports:read'] } as never })).blocks;
        expect(callouts(blocks)[0].tone).toBe('danger');
    });
});

describe('jobs previews', () => {
    const open: JobsHarness[] = [];
    afterEach(async () => {
        while (open.length) await open.pop()!.dispose();
    });
    const jobYaml = (command: string) => `name: greet\ntitle: Greet\npermissions:\n  - commands:execute\nrun:\n  type: command\n  commands:\n    - ${command}\n`;

    it('jobs_definitions_save: the check and a YAML diff against the saved job; nothing is saved', async () => {
        const h = await startJobs();
        open.push(h);
        const tools = h.jobs.mcpProviders[0].getTools();
        const fresh = await previewOf(toolOf(tools, 'jobs_definitions_save'), { yaml: jobYaml('echo hi') });
        expect(callouts(fresh)[0].tone).not.toBe('danger');
        expect(diffs(fresh)[0].value).toContain('+name: greet');
        expect((await toolOf(tools, 'jobs_definitions_get').call({ name: 'greet' }, context)).isError).toBe(true);
        expect((await toolOf(tools, 'jobs_definitions_save').call({ yaml: jobYaml('echo hi') }, context)).isError).toBe(false);
        const changed = await previewOf(toolOf(tools, 'jobs_definitions_save'), { yaml: jobYaml('echo bye') });
        expect(diffs(changed)[0].value).toMatch(/^-\s+commands: \[echo hi\]$/m);
        expect(diffs(changed)[0].value).toMatch(/^\+\s+commands: \[echo bye\]$/m);
        const stored = (await toolOf(tools, 'jobs_definitions_get').call({ name: 'greet', yaml: true }, context)).structured as { yaml: string };
        expect(stored.yaml).toContain('echo hi');
        const broken = await previewOf(toolOf(tools, 'jobs_definitions_save'), { yaml: 'name: [' });
        expect(callouts(broken).some((c) => c.tone === 'danger')).toBe(true);
    });
});

describe('secret references in previews', () => {
    it('a flow YAML with a secret:// reference shows the reference and no resolved value', async () => {
        const cli = createQdServer({ allowAnonymousAdmin: true });
        const flows = new QdFlowsBuilder().useMemory().setConsoleDir(false).build();
        cli.mountPlugin(flows);
        try {
            registerSecretRedaction('resolved-secret-value-9');
            const yaml = 'name: hook\ntitle: Hook\ntrigger:\n  type: manual\nsteps:\n  - id: done\n    type: end\n    output:\n      token: secret://api-token\n';
            const blocks = await previewOf(toolOf(flows.mcpProviders[0].getTools(), 'flows_save_draft'), { name: 'hook', yaml });
            const text = everything(blocks);
            expect(text).toContain('secret://api-token');
            expect(text).not.toContain('resolved-secret-value-9');
            expect(callouts(blocks)[0].tone).not.toBe('danger');
        } finally {
            await flows.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
    });
});

describe('messaging_send preview', () => {
    const open: MessagingHarness[] = [];
    afterEach(async () => {
        while (open.length) await open.pop()!.dispose();
    });
    it('renders the subject, text and recipients, queues nothing and masks secret values', async () => {
        const h = await startMessaging('memory', { server: { allowAnonymousAdmin: true } } as never);
        open.push(h);
        h.plugin.service.addProvider?.call(h.plugin.service, new FakeProvider('fake', ['email']) as never);
        registerSecretRedaction('s3cr3t-token-value');
        const tools = h.plugin.mcpProviders[0].getTools();
        const send = toolOf(tools, 'messaging_send');
        const blocks = await previewOf(send, { channel: 'email', to: ['ana@example.com', 'bo@example.com'], subject: 'Hello', text: 'Your token is s3cr3t-token-value' });
        const text = everything(blocks);
        expect(text).toContain('Hello');
        expect(text).toContain('ana@example.com');
        expect(text).toContain('bo@example.com');
        expect(text).not.toContain('s3cr3t-token-value');
        const log = (await toolOf(tools, 'messaging_log').call({}, context)).structured as { total: number };
        expect(log.total).toBe(0);
        const bad = await previewOf(send, { channel: 'email', to: ['not-an-address'], subject: 'S', text: 'T' });
        expect(callouts(bad).some((c) => c.tone === 'danger')).toBe(true);
        const noSubject = await previewOf(send, { channel: 'email', to: ['ana@example.com'], text: 'T' });
        expect(callouts(noSubject).some((c) => c.tone === 'danger')).toBe(true);
        expect(((await toolOf(tools, 'messaging_log').call({}, context)).structured as { total: number }).total).toBe(0);
    });

    it('a repeated idempotency key is "already sent" in the preview, which records nothing; a bad key, tags and provider are refused like the call', async () => {
        const h = await startMessaging('memory', { server: { allowAnonymousAdmin: true } } as never);
        open.push(h);
        h.plugin.service.addProvider?.call(h.plugin.service, new FakeProvider('fake', ['email']) as never);
        const tools = h.plugin.mcpProviders[0].getTools();
        const send = toolOf(tools, 'messaging_send');
        const message = { channel: 'email', to: ['ana@example.com'], subject: 'Once', text: 'T', idempotencyKey: 'order-1' };
        expect(callouts(await previewOf(send, message)).filter((c) => c.tone !== 'info' && c.tone !== 'warning')).toEqual([]);
        const sent = await send.call(message, context);
        expect(sent.isError).toBe(false);
        const total = async () => ((await toolOf(tools, 'messaging_log').call({}, context)).structured as { total: number }).total;
        const before = await total();
        const again = callouts(await previewOf(send, message));
        expect(again.map((c) => c.value).join('\n')).toMatch(/already sent as \S+/);
        expect(await total()).toBe(before);
        for (const bad of [{ idempotencyKey: 'a#b' }, { tags: ['x'.repeat(65)] }, { provider: 'p'.repeat(65) }]) {
            const args = { ...message, idempotencyKey: 'order-2', ...bad };
            expect((await send.call(args, context)).isError).toBe(true);
            expect(callouts(await previewOf(send, args)).some((c) => c.tone === 'danger')).toBe(true);
        }
    });

    it('a template is rendered with the data and the unknown one is an error callout; sending needs messaging:send', async () => {
        const h = await startMessaging('memory', { server: { allowAnonymousAdmin: true } } as never);
        open.push(h);
        const tools = h.plugin.mcpProviders[0].getTools();
        const send = toolOf(tools, 'messaging_send');
        const unknown = await previewOf(send, { channel: 'email', to: ['ana@example.com'], template: 'nope' });
        expect(callouts(unknown).some((c) => c.tone === 'danger')).toBe(true);
        const denied = (await send.preview!({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T' }, { ...context, auth: { userId: 'u', userName: 'u', permissions: ['messaging:read'] } as never })).blocks;
        expect(callouts(denied)[0].tone).toBe('danger');
    });
});

describe('config_set preview', () => {
    function provider() {
        return new QdStoredConfigProvider({
            id: 'app',
            title: 'App',
            sections: [{ id: 'main', settings: [{ key: 'limit', type: 'number', default: 5 }, { key: 'apiKey', type: 'secret' }] }],
        });
    }
    it('shows old and new value, a secret as the mask on both sides, and changes nothing', async () => {
        const cli = createQdServer({ allowAnonymousAdmin: true, configure: (b) => b.addConfigProvider(provider()) });
        try {
            const tools = new ConfigMcpToolProvider(cli.builder.config, () => undefined).getTools();
            const set = toolOf(tools, 'config_set');
            const ctx = { signal: context.signal } as McpToolCallContext;
            expect((await set.call({ provider: 'app', section: 'main', changes: { limit: 3, apiKey: 'first-secret-value-1' } }, ctx)).isError).toBe(false);
            const blocks = (await set.preview!({ provider: 'app', section: 'main', changes: { limit: 7, apiKey: 'second-secret-value-2' } }, ctx)).blocks;
            const text = everything(blocks);
            expect(text).not.toContain('first-secret-value-1');
            expect(text).not.toContain('second-secret-value-2');
            const table = blocks.find((b) => b.type === 'table') as { rows: unknown[][] };
            const row = (key: string) => table.rows.find((r) => String(r[0]).endsWith(key))!;
            expect(row('limit').slice(1, 3)).toEqual(['3', '7']);
            expect(row('apiKey').slice(1, 3)).toEqual(['***', '***']);
            // Resetting shows the default, clearing a secret shows it unset
            const reset = (await set.preview!({ provider: 'app', section: 'main', changes: { limit: null, apiKey: null } }, ctx)).blocks.find((b) => b.type === 'table') as { rows: unknown[][] };
            expect(reset.rows.find((r) => String(r[0]).endsWith('limit'))!.slice(1, 3)).toEqual(['3', '5 (default)']);
            // Nothing changed
            const get = (await toolOf(tools, 'config_get').call({ provider: 'app', section: 'main', key: 'limit' }, ctx)).structured as { entry: { value: unknown } };
            expect(get.entry.value).toBe(3);
            // Errors come back as callouts
            const unknown = (await set.preview!({ provider: 'app', section: 'main', changes: { nope: 1 } }, ctx)).blocks;
            expect(callouts(unknown).some((c) => c.tone === 'danger')).toBe(true);
            const missing = (await set.preview!({ provider: 'zzz', section: 'main', changes: { limit: 1 } }, ctx)).blocks;
            expect(callouts(missing).some((c) => c.tone === 'danger')).toBe(true);
        } finally {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
    });
});

// ── data_query and data_saved_run: the class of a statement ─────────────────────────────────────────

const L = DataExplorerLanguage;
function sourceOptions(name: string, extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name, description: name, language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra };
}
const fake = (): IDataExplorerProvider => ({ execute: async () => ({}) as never }) as unknown as IDataExplorerProvider;

describe('data_query and data_saved_run classes', () => {
    const registry = new DataExplorerRegistry();
    registry.register(fake(), sourceOptions('ro')); // read-only by default
    registry.register(fake(), sourceOptions('rw', { readOnly: false }));
    registry.register(fake(), sourceOptions('pg', { readOnly: false, dialect: 'postgres' as never }));
    registry.register(fake(), sourceOptions('mongo', { readOnly: false, language: L.Shell }));
    registry.register(fake(), sourceOptions('redis', { readOnly: false, language: L.Redis }));
    registry.register(fake(), sourceOptions('mongoro', { language: L.Shell }));
    const saved = new MemorySavedQueryStore();
    const provider = new DataExplorerMcpToolProvider(registry, new DataExplorerExecutor(registry), () => undefined, { store: () => saved });
    const query = toolOf(provider.getTools(), 'data_query');
    const savedRun = toolOf(provider.getTools(), 'data_saved_run');
    const classOf = (source: string, q: unknown) => query.classify!({ source, query: q }, context);

    it('select 1 is read, an insert or update is change', async () => {
        expect(await classOf('rw', 'select 1')).toBe('read');
        expect(await classOf('rw', 'update t set a = 1 where id = 2')).toBe('change');
        expect(await classOf('rw', 'insert into t (a) values (1)')).toBe('change');
    });

    it('any statement on a source that enforces read-only is read: the source refuses what writes', async () => {
        expect(await classOf('ro', 'update t set a = 1')).toBe('read');
        expect(await classOf('ro', 'drop table t')).toBe('read');
        expect(await classOf('mongoro', 'db.c.insertOne({a: 1})')).toBe('read');
    });

    it('several statements, or a text that cannot be told, take the most dangerous class: destructive, never read', async () => {
        for (const text of [
            'select 1; drop table t',
            'select 1;drop table t',
            'select 1 ; /* hi */ delete from t',
            'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x',
            'select * into copy from t',
            'exec sp_who',
            'call do_it()',
            'SeLeCt 1; DrOp TaBlE t',
            '/* select */ drop table t',
            '',
            'select 1 --\n; drop table t',
        ]) {
            expect(await classOf('rw', text), text).not.toBe('read');
        }
        expect(await classOf('rw', 'select 1; drop table t')).toBe('destructive');
        expect(await classOf('rw', 'exec sp_who')).toBe('destructive');
        expect(await classOf('pg', 'select 1; delete from t')).toBe('destructive');
    });

    it('a read with comments or casing is still read; a write hidden by them is not', async () => {
        expect(await classOf('rw', '/* note */ SeLeCt 1 -- trailing')).toBe('read');
        expect(await classOf('rw', 'select 1 as "drop table t"')).toBe('read');
    });

    it('other languages: Mongo and Redis commands that write are not read, a Mongo text that does not parse is destructive', async () => {
        expect(await classOf('mongo', 'db.c.find({})')).toBe('read');
        expect(await classOf('mongo', 'db.c.insertOne({a: 1})')).toBe('change');
        expect(await classOf('mongo', 'db.c.updateMany({}, {$set: {a: 1}})')).toBe('destructive');
        expect(await classOf('mongo', 'db.c.deleteMany({})')).toBe('destructive');
        expect(await classOf('mongo', 'db.c.deleteMany({a: 1})')).toBe('change');
        expect(await classOf('mongo', 'db.c.drop()')).not.toBe('read');
        expect(await classOf('mongo', 'db.c.aggregate([{$out: "x"}])')).not.toBe('read');
        expect(await classOf('mongo', 'not json at all')).toBe('destructive');
        expect(await classOf('redis', 'GET key')).toBe('read');
        expect(await classOf('redis', 'FLUSHALL')).not.toBe('read');
        expect(await classOf('redis', 'SET a 1')).not.toBe('read');
    });

    it('gives every case of the shared vectors (dataQueryClasses) its class', async () => {
        const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8')).dataQueryClasses.cases as Array<{ language: string; dialect?: string; readOnly: boolean; query: string; class: string }>;
        expect(vectors.length).toBeGreaterThan(20);
        for (const [i, v] of vectors.entries()) {
            const reg = new DataExplorerRegistry();
            reg.register(fake(), sourceOptions('s', { language: v.language as never, ...(v.dialect ? { dialect: v.dialect as never } : {}), readOnly: v.readOnly }));
            const tool = toolOf(new DataExplorerMcpToolProvider(reg, new DataExplorerExecutor(reg), () => undefined).getTools(), 'data_query');
            expect([i, v.query, await tool.classify!({ source: 's', query: v.query }, context)]).toEqual([i, v.query, v.class]);
        }
    });

    it('arguments that are not a source and a text, or an unknown source, are destructive (the most dangerous possibility)', async () => {
        expect(await query.classify!({}, context)).toBe('destructive');
        expect(await classOf('nope', 'select 1')).toBe('destructive');
        expect(await classOf('rw', 42)).toBe('destructive');
    });

    it('data_saved_run is classed from the saved statement', async () => {
        const create = async (name: string, text: string) => ((await provider.facade.savedCreate({ name, source: 'rw', language: 'sql', query: text }, {})).data as { id: string }).id;
        const reader = await create('reader', 'select 1');
        const writer = await create('writer', 'update t set a = 1 where id = 2');
        const multi = await create('multi', 'select 1; drop table t');
        expect(await savedRun.classify!({ id: reader }, context)).toBe('read');
        expect(await savedRun.classify!({ id: writer }, context)).toBe('change');
        expect(await savedRun.classify!({ id: multi }, context)).toBe('destructive');
        expect(await savedRun.classify!({ name: 'writer' }, context)).toBe('change');
        expect(await savedRun.classify!({ id: 'missing' }, context)).toBe('destructive');
        expect(await savedRun.classify!({}, context)).toBe('destructive');
    });
});

