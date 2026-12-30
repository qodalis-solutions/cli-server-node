/** The tool service: the tools a caller may use, called in process (permissions, order, arguments, classes, previews, the audit origin). */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { getQdCaller, type AuditEntry, type QdCaller } from '@qodalis/server-abstractions';
import request from 'supertest';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { mcpObjectSchema, type McpTool, type McpToolProvider } from '../mcp';
import { QD_TOOLS_SERVICE, QdToolNotFoundError, type QdTools } from '../tools/qd-tools';
import { protect } from './command-test-helpers';
import { DataExplorerLanguage, DataExplorerOutputFormat, type DataExplorerResult, type IDataExplorerProvider } from '@qodalis/server-abstractions';
import { QdUsersBuilder, InMemoryAuditStore } from '../../plugins/users/index';

const running: QdServerResult[] = [];
afterEach(() => {
    for (const cli of running.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

const caller = (permissions: string[]): QdCaller => ({ userId: 'u1', userName: 'ann', permissions });

function tool(name: string, init: Partial<McpTool> = {}): McpTool {
    return {
        name,
        description: `tool ${name}`,
        inputSchema: mcpObjectSchema({ n: { type: 'integer' } }, []),
        requiredPermissions: [],
        call: async () => ({ text: `${name} ran`, isError: false }),
        ...init,
    };
}

function provider(name: string, tools: McpTool[]): McpToolProvider {
    return { name, getTools: () => tools };
}

async function start(providers: McpToolProvider[], options: { protectServer?: boolean; mcp?: boolean } = {}) {
    const cli = createQdServer({ allowAnonymousAdmin: true, ...(options.mcp ? { mcp: true } : {}) });
    for (const p of providers) cli.builder.addMcpToolProvider(p);
    if (options.protectServer) await protect(cli, {});
    running.push(cli);
    return { cli, tools: cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)! };
}

describe('the tool service', () => {
    it('is a plugin service and works with the MCP endpoint off', async () => {
        const { tools } = await start([provider('a', [tool('one')])]);
        expect(tools).toBeDefined();
        const list = await tools.list(caller([]));
        expect(list.map((t) => t.name)).toContain('one');
        expect(list.find((t) => t.name === 'one')).toMatchObject({ provider: 'a', hasPreview: false, requiredPermissions: [] });
    });

    it('leaves out a tool whose permissions the caller lacks (get, call too)', async () => {
        const { tools } = await start([provider('a', [tool('open'), tool('secret', { requiredPermissions: ['x:do'] })])], { protectServer: true });
        const ann = caller(['commands:execute']);
        expect((await tools.list(ann)).map((t) => t.name)).toContain('open');
        expect((await tools.list(ann)).map((t) => t.name)).not.toContain('secret');
        expect(await tools.get(ann, 'secret')).toBeUndefined();
        await expect(tools.call(ann, 'secret', {})).rejects.toBeInstanceOf(QdToolNotFoundError);
        const bob = caller(['x:do']);
        expect((await tools.list(bob)).map((t) => t.name)).toContain('secret');
        expect((await tools.call(bob, 'secret', {})).text).toBe('secret ran');
    });

    it('lets the first provider win a name collision', async () => {
        const { tools } = await start([provider('first', [tool('dup', { description: 'from first' })]), provider('second', [tool('dup', { description: 'from second' })])]);
        const info = await tools.get(caller([]), 'dup');
        expect(info).toMatchObject({ description: 'from first', provider: 'first' });
    });

    it('filters to read-only tools on request', async () => {
        const { tools } = await start([provider('a', [tool('r', { annotations: { readOnlyHint: true } }), tool('w')])]);
        const names = (await tools.list(caller([]), { readOnly: true })).map((t) => t.name);
        expect(names).toContain('r');
        expect(names).not.toContain('w');
    });

    it('returns an error result for bad arguments without running the tool, and for a tool that throws', async () => {
        const run = vi.fn(async () => ({ text: 'ran', isError: false }));
        const { tools } = await start([provider('a', [tool('t', { call: run }), tool('boom', { call: async () => { throw new Error('kaput'); } })])]);
        const bad = await tools.call(caller([]), 't', { n: 'not a number' });
        expect(bad.isError).toBe(true);
        expect(run).not.toHaveBeenCalled();
        const boom = await tools.call(caller([]), 'boom', {});
        expect(boom.isError).toBe(true);
        expect(boom.text).toContain('kaput');
    });

    it('validate gives the reason the arguments do not fit, and nothing when they do (same check as call)', async () => {
        const { tools } = await start([provider('a', [tool('t')])]);
        expect(await tools.validate(caller([]), 't', { n: 3 })).toBeUndefined();
        expect(await tools.validate(caller([]), 't', { n: 'x' })).toMatch(/'n'/);
        expect(await tools.validate(caller([]), 't', { other: 1 })).toMatch(/other/);
        await expect(tools.validate(caller([]), 'missing', {})).rejects.toBeInstanceOf(QdToolNotFoundError);
    });

    it('classifies from the annotations, and a tool\'s own classify wins', async () => {
        const { tools } = await start([
            provider('a', [
                tool('d', { annotations: { destructiveHint: true } }),
                tool('r', { annotations: { readOnlyHint: true } }),
                tool('c'),
                tool('own', { annotations: { readOnlyHint: true }, classify: () => 'destructive' }),
            ]),
        ]);
        const ann = caller([]);
        expect(await tools.classify(ann, 'd', {})).toBe('destructive');
        expect(await tools.classify(ann, 'r', {})).toBe('read');
        expect(await tools.classify(ann, 'c', {})).toBe('change');
        expect(await tools.classify(ann, 'own', {})).toBe('destructive');
    });

    it('previews without calling the tool, and answers undefined without a preview', async () => {
        const run = vi.fn(async () => ({ text: 'ran', isError: false }));
        const blocks = [{ type: 'text', text: 'would change 2 rows' }] as any;
        const { tools } = await start([provider('a', [tool('p', { call: run, preview: async () => ({ blocks }) }), tool('np', { call: run })])]);
        const ann = caller([]);
        expect((await tools.get(ann, 'p'))?.hasPreview).toBe(true);
        expect(await tools.preview(ann, 'p', {})).toEqual({ blocks });
        expect(await tools.preview(ann, 'np', {})).toBeUndefined();
        expect(run).not.toHaveBeenCalled();
    });

    it('runs the tool as the caller passed in', async () => {
        let seen: QdCaller | undefined;
        const { tools } = await start([provider('a', [tool('who', { call: async () => { seen = getQdCaller(); return { text: 'ok', isError: false }; } })])]);
        const ann = caller([]);
        await tools.call(ann, 'who', {});
        expect(seen).toBe(ann);
    });

    it('stamps the audit entries written during a call with the origin, and only those', async () => {
        const entries: AuditEntry[] = [];
        let cli!: QdServerResult;
        const writer = tool('writer', { call: async () => { await cli.builder.auditSink?.({ timestamp: 1, event: 'x.inside', username: 'ann', metadata: { sessionId: 's' } }); return { text: 'ok', isError: false }; } });
        const started = await start([provider('a', [writer])]);
        cli = started.cli;
        cli.builder.setConfigAuditStore({ log: async (e: AuditEntry) => { entries.push(e); } } as any);
        const ann = caller([]);
        await started.tools.call(ann, 'writer', {}, { origin: { kind: 'ai', id: 'c1' } });
        await cli.builder.auditSink?.({ timestamp: 2, event: 'x.outside', username: 'ann' });
        const inside = entries.find((e) => e.event === 'x.inside')!;
        expect(inside.metadata).toMatchObject({ via: 'ai', viaId: 'c1', sessionId: 's' });
        const outside = entries.find((e) => e.event === 'x.outside')!;
        expect(outside.metadata?.via).toBeUndefined();
        expect(outside.metadata?.viaId).toBeUndefined();
    });

    it('serves the built-in tools while the MCP endpoint is off, and the endpoint stays off', async () => {
        const cli = createQdServer({ allowAnonymousAdmin: true, configure: (b) => b.setFileStorageProvider(new InMemoryFileStorageProvider()) });
        running.push(cli);
        const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
        const names = (await tools.list(caller([]))).map((t) => t.name);
        expect(names).toContain('server_info');
        expect(names.some((n) => n.startsWith('config_'))).toBe(true);
        expect(names.some((n) => n.startsWith('fs_'))).toBe(true);
        const res = await request(cli.app).post('/api/qd/mcp').send({ jsonrpc: '2.0', id: 1, method: 'ping' });
        expect(res.status).toBe(404);
    });

    it('stamps the data explorer audit entries too (they go straight to the sign-in provider)', async () => {
        const result: DataExplorerResult = {
            success: true, source: 'db', language: DataExplorerLanguage.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, executionTime: 1,
            columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, error: null,
        };
        const provider: IDataExplorerProvider = { capabilities: {}, async executeAsync() { return result; } };
        const audit = new InMemoryAuditStore();
        const cli = createQdServer({
            allowAnonymousAdmin: true,
            mcp: true,
            configure: (b) => b.addDataExplorerProvider(provider, { name: 'db', description: 'db', language: DataExplorerLanguage.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table }),
        });
        const users = new QdUsersBuilder().setDefaultAdminPassword('rootpass1').setIpRateLimit(10_000).setProtectServer(true).setAuditStore(audit).build(() => {});
        await users.ready;
        cli.mountPlugin(users);
        running.push(cli);
        const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
        const ann = caller(['data:query', 'commands:execute']);
        expect((await tools.call(ann, 'data_query', { source: 'db', query: 'SELECT 1' }, { origin: { kind: 'ai', id: 'c1' } })).isError).toBe(false);
        expect((await tools.call(ann, 'data_query', { source: 'db', query: 'SELECT 2' })).isError).toBe(false);
        const entries = (await audit.getEntries()).filter((e) => e.event === 'data_query');
        const withOrigin = entries.find((e) => (e.metadata as any)?.query === 'SELECT 1')!;
        const without = entries.find((e) => (e.metadata as any)?.query === 'SELECT 2')!;
        expect(withOrigin.metadata).toMatchObject({ via: 'ai', viaId: 'c1' });
        expect((without.metadata as any).via).toBeUndefined();
        expect((without.metadata as any).viaId).toBeUndefined();
    });
});
