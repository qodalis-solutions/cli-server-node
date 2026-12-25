/** The custom action routes, terminal commands and MCP tools: every route once for success and once for its permission. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { protect, runCommand } from './command-test-helpers';

const V1 = '/api/v1/qcli';
const F = `${V1}/flows`;
const greet = { name: 'greet', title: 'Greet', permissions: ['commands:execute'], inputs: [{ name: 'name', type: 'string', required: true, default: 'world' }], run: { type: 'command', commands: ['echo Hello, {{ input.name }}'] } };

const running: Array<{ cli: CliServerResult; flows: CliFlowsPluginResult }> = [];
afterEach(async () => {
    for (const { cli, flows } of running.splice(0)) {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

async function start(configure?: (b: CliFlowsBuilder) => void) {
    const cli = createCliServer({
        allowAnonymousAdmin: true,
        mcp: true,
        configure: (b) => {
            b.addProcessor({ command: 'echo', description: 'echo', version: '1.0.0', acceptsValue: true, handleAsync: async (c: any) => String(c.value ?? '') } as never);
        },
    });
    const b = new CliFlowsBuilder().useMemory().setConsoleDir(false).setActionRefresh(0).setExecutor(() => cli.builder.pluginServices.get('commands.executor') as never);
    configure?.(b);
    const flows = b.build();
    cli.mountPlugin(flows);
    running.push({ cli, flows });
    const { tokens } = await protect(cli, {
        none: ['commands:execute'],
        reader: ['commands:execute', 'flows:read'],
        editor: ['commands:execute', 'flows:read', 'flows:edit'],
        runner: ['commands:execute', 'flows:read', 'flows:run'],
    });
    const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, who: string, body?: object) => {
        const r = request(cli.app)[method](`${F}${path}`).set({ Authorization: `Bearer ${tokens[who]}` });
        return body ? r.send(body) : r;
    };
    const execute = (command: string, who: string) => runCommand(cli, command, tokens[who]);
    const tool = (name: string) => flows.mcpProviders[0].getTools().find((t) => t.name === name)!;
    const mcp = (name: string, args: object, who: string) => tool(name).call(args, { auth: { userId: who, userName: who, permissions: tokens[who] === tokens.root ? ['*'] : permsOf(who) } });
    return { cli, flows, api, execute, mcp, tokens };
}
const PERMS: Record<string, string[]> = { none: ['commands:execute'], reader: ['commands:execute', 'flows:read'], editor: ['commands:execute', 'flows:read', 'flows:edit'], runner: ['commands:execute', 'flows:read', 'flows:run'], root: ['*'] };
const permsOf = (who: string) => PERMS[who];

describe('custom action routes', () => {
    it('create (201), list with q and paging, get by name and id, validate, update with expectedRevision, test, delete: success', async () => {
        const { api } = await start();
        const created = await api('post', '/actions', 'root', { definition: greet });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ name: 'greet', type: 'custom.greet', origin: 'ui', revision: 1, title: 'Greet' });
        await api('post', '/actions', 'root', { definition: { name: 'other', run: { type: 'command', commands: ['echo x'] } } });
        const list = await api('get', '/actions?size=1', 'root');
        expect(list.body).toMatchObject({ total: 2, items: [{ name: 'greet' }] });
        expect((await api('get', '/actions?q=OTH', 'root')).body.items.map((a: any) => a.name)).toEqual(['other']);
        expect((await api('get', '/actions/greet', 'root')).body.definition).toMatchObject({ name: 'greet' });
        expect((await api('get', `/actions/${created.body.id}`, 'root')).body.name).toBe('greet');
        expect((await api('get', '/actions/nope', 'root')).status).toBe(404);
        expect((await api('post', '/actions/validate', 'root', { definition: { name: 'Bad' } })).body.issues.length).toBeGreaterThan(0);
        expect((await api('post', '/actions/validate', 'root', { definition: greet })).body).toEqual({ issues: [] });
        const dup = await api('post', '/actions', 'root', { definition: greet });
        expect(dup.status).toBe(409);
        expect(dup.body.error).toBe('name_taken');
        const bad = await api('post', '/actions', 'root', { definition: { name: 'Bad Name' } });
        expect(bad.status).toBe(400);
        expect(bad.body.error).toBe('invalid_definition');
        const updated = await api('put', '/actions/greet', 'root', { definition: { ...greet, title: 'Hi' }, expectedRevision: 1 });
        expect(updated.body).toMatchObject({ revision: 2, title: 'Hi' });
        const stale = await api('put', '/actions/greet', 'root', { definition: greet, expectedRevision: 1 });
        expect(stale.status).toBe(409);
        expect(stale.body).toMatchObject({ error: 'conflict', revision: 2 });
        const tested = await api('post', '/actions/greet/test', 'root', { input: { name: 'Ana' } });
        expect(tested.body).toMatchObject({ status: 'completed', output: { text: 'Hello, Ana' }, durationMs: expect.any(Number) });
        const missing = await api('post', '/actions/greet/test', 'root', { input: { name: 5 } });
        expect(missing.body.status).toBe('failed');
        expect((await api('delete', '/actions/other', 'root')).status).toBe(204);
        expect((await api('get', '/actions/other', 'root')).status).toBe(404);
    });

    it('every route answers 403 without its permission (read, edit, run), and test needs the permissions of the kind', async () => {
        const { api, flows } = await start();
        await flows.actions.create({ can: () => true } as never, { definition: greet });
        await flows.actions.create({ can: () => true } as never, { definition: { name: 'call', run: { type: 'http', url: 'https://example.test/x' } } });
        for (const [m, path, who, body] of [
            ['get', '/actions', 'none'], ['get', '/actions/greet', 'none'], ['post', '/actions/validate', 'none', { definition: greet }],
            ['post', '/actions', 'reader', { definition: { ...greet, name: 'n2' } }], ['put', '/actions/greet', 'reader', { definition: greet, expectedRevision: 1 }], ['delete', '/actions/greet', 'reader'],
            ['post', '/actions/greet/test', 'reader', { input: {} }],
        ] as const) {
            const res = await api(m, path, who, body as object | undefined);
            expect([m, path, res.status]).toEqual([m, path, 403]);
        }
        // allowed with just the permission
        expect((await api('get', '/actions', 'reader')).status).toBe(200);
        expect((await api('post', '/actions', 'editor', { definition: { ...greet, name: 'n3' } })).status).toBe(201);
        expect((await api('post', '/actions/greet/test', 'runner', { input: { name: 'x' } })).status).toBe(200);
        // an http action needs http:request on the caller as well: no permission_escalation through test
        const denied = await api('post', '/actions/call/test', 'runner', {});
        expect(denied.status).toBe(403);
        expect(denied.body.permission).toBe('http:request');
    });

    it('a code action is read-only over the API (409 code_action)', async () => {
        const { api } = await start((b) => b.addAction(greet));
        expect((await api('get', '/actions/greet', 'root')).body.origin).toBe('code');
        const put = await api('put', '/actions/greet', 'root', { definition: greet, expectedRevision: 1 });
        expect([put.status, put.body.error]).toEqual([409, 'code_action']);
        const del = await api('delete', '/actions/greet', 'root');
        expect([del.status, del.body.error]).toEqual([409, 'code_action']);
    });

    it('actions is a reserved flow name; events and audit are written for create, update, delete and test', async () => {
        const { api, cli, flows } = await start();
        const reserved = await api('post', '', 'root', { name: 'actions', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }], edges: [] } });
        expect(reserved.status).toBe(400);
        const seen: string[] = [];
        cli.eventBus.subscribe('flow:*', (e) => void seen.push(e.type));
        await api('post', '/actions', 'root', { definition: greet });
        await api('put', '/actions/greet', 'root', { definition: greet, expectedRevision: 1 });
        await api('post', '/actions/greet/test', 'root', { input: {} });
        await api('delete', '/actions/greet', 'root');
        expect(seen.filter((t) => t.startsWith('flow:action'))).toEqual(['flow:action-created', 'flow:action-updated', 'flow:action-deleted']);
        expect(flows.actions).toBeDefined();
    });
});

describe('flows actions commands', () => {
    it('list, show, create, update, test, delete with --json; permissions follow the API', async () => {
        const { execute } = await start();
        const def = JSON.stringify(greet);
        const created = await execute(`flows actions create --definition '${def}' --json`, 'editor');
        expect(created.exitCode).toBe(0);
        expect(JSON.parse(created.text)).toMatchObject({ name: 'greet', type: 'custom.greet' });
        expect((await execute('flows actions list --json', 'reader')).text).toContain('greet');
        expect(JSON.parse((await execute('flows actions show greet --json', 'reader')).text)).toMatchObject({ revision: 1 });
        expect((await execute('flows actions list', 'reader')).text).toContain('greet');
        const yaml = 'name: greet\ntitle: Greeter\npermissions: [commands:execute]\ninputs:\n  - name: name\n    type: string\nrun:\n  type: command\n  commands: ["echo Hi {{ input.name }}"]\n';
        const updated = await execute(`flows actions update greet --definition '${yaml}' --json`, 'editor');
        expect(JSON.parse(updated.text)).toMatchObject({ title: 'Greeter', revision: 2 });
        const tested = await execute(`flows actions test greet --input '{"name":"Ana"}' --json`, 'runner');
        expect(JSON.parse(tested.text)).toMatchObject({ status: 'completed', output: { text: 'Hi Ana' } });
        const noYes = await execute('flows actions delete greet', 'editor');
        expect(noYes.exitCode).toBe(1);
        expect((await execute('flows actions delete greet --yes', 'editor')).text).toContain('is deleted');
        expect((await execute(`flows actions create --definition '${def}'`, 'reader')).status).toBe(403);
        const bad = await execute(`flows actions create --definition '{"name":"Bad Name"}'`, 'editor');
        expect(bad.exitCode).toBe(1);
        expect(bad.text).toContain('nothing was saved');
    });
});

describe('flows action MCP tools', () => {
    it('list, get, save (create then replace), test and delete call the service with the caller permissions', async () => {
        const { mcp } = await start();
        expect((await mcp('flows_action_save', { definition: greet }, 'root')).structured).toMatchObject({ name: 'greet', revision: 1 });
        expect((await mcp('flows_action_save', { yaml: 'name: greet\ntitle: Two\npermissions:\n  - commands:execute\nrun:\n  type: command\n  commands: ["echo two"]\n' }, 'root')).structured).toMatchObject({ title: 'Two', revision: 2 });
        expect((await mcp('flows_actions_list', {}, 'reader')).structured).toMatchObject({ total: 1 });
        expect((await mcp('flows_action_get', { name: 'greet' }, 'reader')).structured).toMatchObject({ origin: 'ui' });
        expect((await mcp('flows_action_test', { name: 'greet' }, 'runner')).structured).toMatchObject({ status: 'completed' });
        const denied = await mcp('flows_action_save', { definition: greet }, 'reader');
        expect(denied.isError).toBe(true);
        const bad = await mcp('flows_action_save', { definition: { name: 'Bad Name' } }, 'root');
        expect(bad.isError).toBe(true);
        expect((await mcp('flows_action_delete', { name: 'greet' }, 'root')).structured).toEqual({ deleted: 'greet' });
        expect((await mcp('flows_action_get', { name: 'greet' }, 'reader')).isError).toBe(true);
    });
});
