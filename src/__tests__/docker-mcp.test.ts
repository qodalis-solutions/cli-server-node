/** The Docker plugin's MCP tools: the list, annotations, permissions, results and the rules (hide, protect, read-only, audit). */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { startDocker, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { protect } from './command-test-helpers';

const MCP = '/api/qd/mcp';
const harnesses: DockerHarness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(options: DockerHarnessOptions = {}) {
    const h = await startDocker({ ...options, mcp: true });
    harnesses.push(h);
    let id = 1;
    const rpc = (method: string, params?: unknown, token?: string) => {
        const req = request(h.cli.app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
        if (token) req.set('Authorization', `Bearer ${token}`);
        return req.send({ jsonrpc: '2.0', id: id++, method, ...(params !== undefined ? { params } : {}) });
    };
    const tools = async (token?: string): Promise<any[]> => (await rpc('tools/list', {}, token)).body.result.tools.filter((t: any) => t.name.startsWith('docker_'));
    const call = async (name: string, args: Record<string, unknown> = {}, token?: string) => (await rpc('tools/call', { name, arguments: args }, token)).body;
    return { h, rpc, tools, call };
}

const MANAGE = ['docker_start', 'docker_stop', 'docker_restart'];
const STRUCTURED_ONLY = (n: string) => READ.includes(n) || MANAGE.includes(n) || n === 'docker_exec';
const READ = ['docker_list_containers', 'docker_inspect_container', 'docker_logs', 'docker_stats', 'docker_list_images', 'docker_list_stacks', 'docker_system_info'];

describe('docker MCP tools', () => {
    it('lists the structured tools (and no remove or prune tool) with their hints; the commands become tools too', async () => {
        const { h, tools, rpc } = await start();
        const list = await tools();
        // the provider's own tools: no remove and no prune tool among them
        expect(h.plugin.mcpProviders[0].getTools().map((t) => t.name).sort()).toEqual([...READ, ...MANAGE, 'docker_exec'].sort());
        expect(list.map((t) => t.name).filter(STRUCTURED_ONLY).sort()).toEqual([...READ, ...MANAGE, 'docker_exec'].sort());
        for (const t of list.filter((x) => READ.includes(x.name))) expect(t.annotations).toEqual({ readOnlyHint: true });
        expect(list.find((t) => t.name === 'docker_exec').annotations).toEqual({ destructiveHint: true });
        // start only changes; stop and restart interrupt what runs in the container
        expect(list.find((t) => t.name === 'docker_start').annotations).toBeUndefined();
        expect(list.find((t) => t.name === 'docker_stop').annotations).toEqual({ destructiveHint: true });
        expect(list.find((t) => t.name === 'docker_restart').annotations).toEqual({ destructiveHint: true });
        // the commands are tools too (the structured ones win where the names are the same), with their own permissions
        const all = (await rpc('tools/list', {})).body.result.tools.map((t: any) => t.name);
        expect(all).toEqual(expect.arrayContaining(['docker', 'docker_ps', 'docker_rm', 'docker_system_df']));
    });

    it('docker_list_containers, docker_inspect_container, docker_logs, docker_stats, images, stacks and info return the REST shapes', async () => {
        const { call } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
        const containers = (await call('docker_list_containers', { all: false, stack: 'jobs' })).result;
        expect(containers.isError).toBe(false);
        expect(containers.structuredContent.containers.map((c: any) => c.name)).toEqual(['scheduler']);
        expect(JSON.parse(containers.content[0].text)).toEqual(containers.structuredContent);
        const inspect = (await call('docker_inspect_container', { container: 'db' })).result.structuredContent.container;
        expect(inspect.env).toContain('POSTGRES_PASSWORD=••••••');
        const logs = (await call('docker_logs', { container: 'web', tail: 1 })).result;
        expect(logs.structuredContent.lines).toHaveLength(1);
        expect(logs.content[0].text).toBe('2026-12-04T10:10:45.250000000Z 172.20.0.1 - - "GET /health HTTP/1.1" 200 2');
        expect((await call('docker_stats', { containers: ['web'] })).result.structuredContent.stats[0]).toMatchObject({ name: 'web', cpuPercent: 50 });
        expect((await call('docker_list_images')).result.structuredContent.images).toHaveLength(8);
        expect((await call('docker_list_stacks')).result.structuredContent.stacks.map((s: any) => s.name)).toEqual(['analytics', 'jobs', 'shop']);
        expect((await call('docker_system_info')).result.structuredContent.version).toBe('27.4.1');
        expect((await call('docker_list_containers', { host: 'nope' })).result).toMatchObject({ isError: true, content: [{ text: 'unknown Docker host: nope' }] });
        expect((await call('docker_inspect_container', { container: 'internal-agent' })).result.isError).toBe(true);
    });

    it('docker_start, docker_stop and docker_restart act on the container (and audit it); a protected one or read-only is refused', async () => {
        const { h, call } = await start({ settings: { protect: ['postgres*'] } });
        expect((await call('docker_stop', { container: 'web' })).result.content[0].text).toBe('stop: web is running');
        expect((await call('docker_restart', { container: 'db' })).result.isError).toBe(false);
        expect((await call('docker_start', { container: 'worker' })).result.structuredContent.ok).toBe(true);
        expect(h.audit.map((a) => a.event)).toEqual(['docker.container.stop', 'docker.container.restart', 'docker.container.start']);
        const refused = (await call('docker_stop', { container: 'postgres-prod' })).result;
        expect([refused.isError, refused.content[0].text]).toEqual([true, 'container postgres-prod is protected']);
        h.settings.readOnly = true;
        expect((await call('docker_restart', { container: 'web' })).result.content[0].text).toBe('the Docker plugin is read-only');
    });

    it('docker_exec returns the output and the exit code (a failing command is an error result); arguments are validated', async () => {
        const { h, call } = await start();
        const ok = (await call('docker_exec', { container: 'web', command: ['echo', 'hi'] })).result;
        expect(ok.isError).toBe(false);
        expect(ok.structuredContent).toEqual({ exitCode: 0, stdout: 'hello from the container\n', stderr: 'warning: demo\n', truncated: false });
        const failed = (await call('docker_exec', { container: 'web', command: ['sh', '-c', 'exit 3'] })).result;
        expect([failed.isError, failed.structuredContent.exitCode]).toEqual([true, 3]);
        expect(h.audit.map((a) => a.event)).toEqual(['docker.exec.run', 'docker.exec.run']);
        const bad = await call('docker_exec', { container: 'web', command: 'ls' });
        expect(bad.error ?? bad.result).toBeTruthy();
        expect((await call('docker_exec', { container: 'web' })).error).toBeTruthy();
    });

    it('on a protected server the tools follow the permissions: read tools for docker:read, manage tools for docker:manage, exec for docker:exec', async () => {
        const { h, tools, call } = await start();
        const { plugin, tokens } = await protect(h.cli, {
            reader: ['commands:execute', 'docker:read'],
            manager: ['commands:execute', 'docker:read', 'docker:manage'],
            exec: ['commands:execute', 'docker:exec'],
            none: ['commands:execute'],
        });
        disposables.push(() => plugin.dispose());
        const names = async (token: string) => (await tools(token)).map((t) => t.name).filter(STRUCTURED_ONLY).sort();
        expect(await names(tokens.reader)).toEqual([...READ].sort());
        expect(await names(tokens.manager)).toEqual([...READ, ...MANAGE].sort());
        expect(await names(tokens.exec)).toEqual(['docker_exec']);
        expect(await names(tokens.none)).toEqual([]);
        expect((await call('docker_stop', { container: 'web' }, tokens.reader)).error ?? (await call('docker_stop', { container: 'web' }, tokens.reader)).result?.isError).toBeTruthy();
        expect((await call('docker_stop', { container: 'web' }, tokens.manager)).result.isError).toBe(false);
        expect(h.audit[0]).toMatchObject({ event: 'docker.container.stop', username: 'manager' });
        expect((await call('docker_exec', { container: 'web', command: ['id', '-un'] }, tokens.exec)).result.structuredContent.stdout).toBe('root\n');
    });
});
