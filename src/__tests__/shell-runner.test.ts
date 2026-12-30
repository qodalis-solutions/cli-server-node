/** One shell command without a terminal (`QdShellRunner`) and the `shell_*` tools over it. */
import { afterEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import request from 'supertest';
import { runAsQdCaller, type AuditEntry, type QdCaller } from '@qodalis/server-abstractions';
import { QdShellRunner, type ShellRunAudit } from '../services/qd-shell-runner';
import { QdShellSessionManager } from '../services/qd-shell-session-manager';
import { buildShellEnv, type QdShellOptions } from '../services/qd-shell-options';
import type { IQdServerAuth } from '../auth/qd-server-auth';
import { ShellMcpToolProvider } from '../mcp/providers/shell-provider';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { QD_TOOLS_SERVICE, type QdTools } from '../tools/qd-tools';

const caller = (userId: string, permissions: string[] = ['shell:execute']): QdCaller => ({ userId, userName: userId, permissions });
const ann = caller('ann');

const managers: QdShellSessionManager[] = [];
const servers: QdServerResult[] = [];
afterEach(() => {
    for (const m of managers.splice(0)) m.dispose();
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
});

/** A stand-in for the users plugin: the permission list of the caller decides. */
const fakeAuth = { protectServer: true, hasPermission: (ctx: QdCaller, permission: string) => ctx.permissions.includes(permission) || ctx.permissions.includes('*') } as unknown as IQdServerAuth;

function setup(shell: QdShellOptions = { allowAnonymous: true }, options: { users?: boolean; enabled?: boolean } = {}) {
    const manager = new QdShellSessionManager({ enabled: options.enabled ?? true, shell });
    if (options.users) manager.setAuth(fakeAuth);
    managers.push(manager);
    const audits: Array<Parameters<ShellRunAudit>[0]> = [];
    const runner = new QdShellRunner({ manager, audit: (entry) => void audits.push(entry) });
    return { manager, runner, audits };
}

/** The command lines of every process on the machine that contain `marker`. */
const processesWith = (marker: string): string[] =>
    execSync('ps -eo command', { encoding: 'utf8' })
        .split('\n')
        .filter((l) => l.includes(marker) && !l.includes('ps -eo'));

async function gone(marker: string, waitMs = 3000): Promise<boolean> {
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
        if (processesWith(marker).length === 0) return true;
        await new Promise((r) => setTimeout(r, 50));
    }
    return processesWith(marker).length === 0;
}

describe('QdShellRunner.run', () => {
    it('runs a command and returns its exit code and output', async () => {
        const { runner } = setup();
        const ok = await runner.run({ command: 'echo hi' }, ann);
        expect(ok).toMatchObject({ exitCode: 0, truncated: false, timedOut: false });
        expect(ok.output.trim()).toBe('hi');
        const failed = await runner.run({ command: 'echo oops >&2; exit 3' }, ann);
        expect(failed.exitCode).toBe(3);
        expect(failed.output.trim()).toBe('oops');
    });

    it('keeps the first and the last 128 KiB of a 1 MiB output', async () => {
        const { runner } = setup();
        const res = await runner.run({ command: `awk 'BEGIN{for(i=0;i<100000;i++) printf "line %07d\\n", i}'` }, ann);
        expect(res.truncated).toBe(true);
        const bytes = Buffer.byteLength(res.output, 'utf8');
        expect(bytes).toBeLessThanOrEqual(256 * 1024);
        expect(bytes).toBeGreaterThan(250 * 1024);
        expect(res.output).toContain('line 0000000');
        expect(res.output).toContain('line 0099999');
        expect(res.output).not.toContain('line 0050000');
    }, 30_000);

    it('kills the whole process tree on timeout', async () => {
        const { runner } = setup();
        const res = await runner.run({ command: 'sleep 5.01; echo done', timeoutMs: 150 }, ann);
        expect(res.timedOut).toBe(true);
        expect(res.output).not.toContain('done');
        expect(await gone('sleep 5.01')).toBe(true);
    });

    it('kills it when the signal aborts', async () => {
        const { runner } = setup();
        const controller = new AbortController();
        const pending = runner.run({ command: 'sleep 5.02; echo done' }, ann, controller.signal);
        setTimeout(() => controller.abort(), 150);
        const res = await pending;
        expect(res.timedOut).toBe(false);
        expect(res.exitCode).not.toBe(0);
        expect(await gone('sleep 5.02')).toBe(true);
    });

    it('does not start a command whose signal is already aborted', async () => {
        const { runner } = setup();
        const controller = new AbortController();
        controller.abort();
        const res = await runner.run({ command: 'echo ran > /dev/null; sleep 5.03' }, ann, controller.signal);
        expect(res.exitCode).toBeNull();
        expect(processesWith('sleep 5.03')).toEqual([]);
    });

    it('returns a string that survives JSON for binary output (NUL, 0xff)', async () => {
        const { runner } = setup();
        const res = await runner.run({ command: `printf 'a\\000b\\377c\\033[31m\\n'` }, ann);
        expect(JSON.parse(JSON.stringify(res.output))).toBe(res.output);
        expect(res.output).not.toContain('\u0000');
        expect(res.output).not.toContain('\u001b');
        expect(res.output).toContain('a');
        expect(res.output).toContain('c');
    });

    it('never leaves a stray process of a finished command', async () => {
        const { runner } = setup();
        const res = await runner.run({ command: 'sleep 5.04 & echo started' }, ann);
        expect(res.output.trim()).toBe('started');
        expect(await gone('sleep 5.04')).toBe(true);
    });

    it('uses the working directory it is given, and refuses one that does not exist', async () => {
        const { runner } = setup({ allowAnonymous: true, cwd: '/tmp' });
        const home = await runner.run({ command: 'pwd -P' }, ann);
        expect(home.output.trim()).toBe(execSync('cd /tmp && pwd -P', { encoding: 'utf8' }).trim());
        const given = await runner.run({ command: 'pwd -P', cwd: '/usr' }, ann);
        expect(given.output.trim()).toBe('/usr');
        await expect(runner.run({ command: 'pwd', cwd: '/definitely/not/here' }, ann)).rejects.toMatchObject({ code: 'invalid_cwd' });
        await expect(runner.run({ command: 'pwd', cwd: '/etc/passwd' }, ann)).rejects.toMatchObject({ code: 'invalid_cwd' });
    });

    it('passes the minimal environment of the shell options, nothing else', async () => {
        process.env.QD_TEST_LEAK = 'leak';
        try {
            const { runner, manager } = setup({ allowAnonymous: true, shell: '/bin/sh', env: { set: { QD_TEST_SET: 'yes' } } });
            const res = await runner.run({ command: 'env' }, ann);
            const keys = res.output.split('\n').map((l) => l.split('=')[0]).filter(Boolean);
            expect(keys).not.toContain('QD_TEST_LEAK');
            expect(res.output).toContain('QD_TEST_SET=yes');
            const info = manager.getShellInfo('x');
            const expected = Object.keys(buildShellEnv(manager.options.env, { shell: info.shell, cols: 80, rows: 24 }));
            // what the shell adds itself (bash/sh) and the marker the process tree kill uses
            const allowed = new Set([...expected, 'QD_SHELL_ID', 'PWD', 'OLDPWD', 'SHLVL', '_', 'LC_CTYPE', 'LANG', 'BASH_EXECUTION_STRING']);
            expect(keys.filter((k) => !allowed.has(k))).toEqual([]);
        } finally {
            delete process.env.QD_TEST_LEAK;
        }
    });

    it('refuses a caller without shell:execute in users mode with permission_denied', async () => {
        const { runner } = setup({}, { users: true });
        await expect(runner.run({ command: 'echo hi' }, caller('bob', ['commands:execute']))).rejects.toMatchObject({ code: 'permission_denied' });
        expect((await runner.run({ command: 'echo hi' }, caller('carl', ['shell:execute']))).output.trim()).toBe('hi');
    });

    it('exists only in users and anonymous mode', () => {
        expect(setup({ allowAnonymous: true }).runner.available()).toBe(true);
        expect(setup({}, { users: true }).runner.available()).toBe(true);
        expect(setup({ token: 'secret' }).runner.available()).toBe(false);
        expect(setup({ authorize: () => true }).runner.available()).toBe(false);
        expect(setup({}).runner.available()).toBe(false);
        expect(setup({ allowAnonymous: true }, { enabled: false }).runner.available()).toBe(false);
        // a users-mode shell that also needs a token or a host check decides from a request: the runner has none
        expect(setup({ token: 'secret' }, { users: true }).runner.available()).toBe(false);
        expect(setup({ authorize: () => true }, { users: true }).runner.available()).toBe(false);
    });

    it('refuses to run where it is not available', async () => {
        const { runner } = setup({ token: 'secret' });
        await expect(runner.run({ command: 'echo hi' }, ann)).rejects.toMatchObject({ code: 'unavailable' });
    });

    it('counts a running command against maxSessionsPerUser', async () => {
        const { runner } = setup({ allowAnonymous: true, maxSessionsPerUser: 1 }, { users: true });
        const { id } = await runner.start({ command: 'sleep 5.05' }, ann);
        await expect(runner.run({ command: 'echo hi' }, ann)).rejects.toMatchObject({ code: 'too_many_sessions' });
        await expect(runner.start({ command: 'echo hi' }, ann)).rejects.toMatchObject({ code: 'too_many_sessions' });
        // another person has their own budget
        expect((await runner.run({ command: 'echo hi' }, caller('bob'))).output.trim()).toBe('hi');
        await runner.stop(id, ann);
        expect((await runner.run({ command: 'echo hi' }, ann)).output.trim()).toBe('hi');
        expect(await gone('sleep 5.05')).toBe(true);
    });

    it('counts against maxSessions in total', async () => {
        const { runner } = setup({ allowAnonymous: true, maxSessions: 1 }, { users: true });
        const { id } = await runner.start({ command: 'sleep 5.06' }, ann);
        await expect(runner.run({ command: 'echo hi' }, caller('bob'))).rejects.toMatchObject({ code: 'too_many_sessions' });
        await runner.stop(id, ann);
    });

    it('writes one shell.run audit entry per command: who, command, cwd, exit code, duration', async () => {
        const { runner, audits } = setup({ allowAnonymous: true, cwd: '/tmp' });
        await runner.run({ command: 'exit 4' }, ann);
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ event: 'shell.run', username: 'ann', userId: 'ann' });
        expect(audits[0].metadata).toMatchObject({ command: 'exit 4', exitCode: 4, timedOut: false, background: false });
        expect(String(audits[0].metadata.cwd)).toContain('tmp');
        expect(typeof audits[0].metadata.durationMs).toBe('number');
    });
});

describe('QdShellRunner background commands', () => {
    it('start, read from an offset until it ends, then read again', async () => {
        const { runner, audits } = setup();
        const { id } = await runner.start({ command: 'echo one; sleep 0.4; echo two' }, ann);
        let seen = '';
        let next = 0;
        let state = runner.read(id, ann, { after: next });
        const until = Date.now() + 5000;
        while (state.running && Date.now() < until) {
            seen += state.output;
            next = state.next;
            await new Promise((r) => setTimeout(r, 50));
            state = runner.read(id, ann, { after: next });
        }
        seen += state.output;
        expect(state.running).toBe(false);
        expect(state.exitCode).toBe(0);
        expect(seen.replace(/\s+/g, ' ').trim()).toBe('one two');
        // finished commands stay readable for a while, from any offset
        expect(runner.read(id, ann, { after: 0 }).output.replace(/\s+/g, ' ').trim()).toBe('one two');
        expect(runner.read(id, ann, { after: state.next }).output).toBe('');
        expect(audits.filter((a) => a.event === 'shell.run').map((a) => a.metadata.background)).toEqual([true]);
    });

    it('stop kills the tree', async () => {
        const { runner } = setup();
        const { id } = await runner.start({ command: 'sleep 5.07; echo x' }, ann);
        expect(runner.read(id, ann).running).toBe(true);
        await runner.stop(id, ann);
        expect(runner.read(id, ann).running).toBe(false);
        expect(await gone('sleep 5.07')).toBe(true);
    });

    it('stopStartedBy kills the background commands started under one origin and leaves the others (and plain starts) running', async () => {
        const { runner } = setup({ allowAnonymous: true, maxSessionsPerUser: 10 });
        const as = (id: string) => ({ ...ann, origin: { kind: 'ai', id } });
        const a1 = await runAsQdCaller(as('conv-1'), () => runner.start({ command: 'sleep 5.31' }, ann));
        const a2 = await runAsQdCaller(as('conv-1'), () => runner.start({ command: 'sleep 5.32' }, ann));
        const other = await runAsQdCaller(as('conv-2'), () => runner.start({ command: 'sleep 5.33' }, ann));
        const plain = await runner.start({ command: 'sleep 5.34' }, ann);
        expect(await runner.stopStartedBy({ kind: 'ai', id: 'conv-1' })).toBe(2);
        expect([a1, a2].map((j) => runner.read(j.id, ann).running)).toEqual([false, false]);
        expect([other, plain].map((j) => runner.read(j.id, ann).running)).toEqual([true, true]);
        expect(await runner.stopStartedBy({ kind: 'ai', id: 'conv-1' })).toBe(0);
        await runner.stop(other.id, ann);
        await runner.stop(plain.id, ann);
        expect(await gone('sleep 5.3')).toBe(true);
    });

    it('refuses to read or stop the command of another person, as it does an unknown id', async () => {
        const { runner } = setup({ allowAnonymous: true }, { users: true });
        const { id } = await runner.start({ command: 'sleep 5.08' }, ann);
        const bob = caller('bob');
        expect(() => runner.read(id, bob)).toThrowError(expect.objectContaining({ code: 'not_found' }));
        await expect(runner.stop(id, bob)).rejects.toMatchObject({ code: 'not_found' });
        expect(() => runner.read('sh-nope', ann)).toThrowError(expect.objectContaining({ code: 'not_found' }));
        expect(runner.read(id, ann).running).toBe(true);
        await runner.stop(id, ann);
    });

    it('is killed when the session manager shuts down', async () => {
        const { runner, manager } = setup();
        await runner.start({ command: 'sleep 5.09' }, ann);
        const pending = runner.run({ command: 'sleep 5.10' }, ann);
        await new Promise((r) => setTimeout(r, 200));
        expect(processesWith('sleep 5.09').length).toBeGreaterThan(0);
        manager.dispose();
        expect((await pending).exitCode).not.toBe(0);
        expect(await gone('sleep 5.09')).toBe(true);
        expect(await gone('sleep 5.10')).toBe(true);
    });

    it('ends a background command at maxDurationMs', async () => {
        const { runner } = setup({ allowAnonymous: true, maxDurationMs: 300 });
        const { id } = await runner.start({ command: 'sleep 5.11' }, ann);
        await new Promise((r) => setTimeout(r, 900));
        expect(runner.read(id, ann).running).toBe(false);
        expect(await gone('sleep 5.11')).toBe(true);
    });

    it('does not keep an unbounded number of finished commands', async () => {
        const { runner } = setup({ allowAnonymous: true, maxSessions: 1000, maxSessionsPerUser: 1000 });
        const ids: string[] = [];
        for (let i = 0; i < 60; i++) {
            const { id } = await runner.start({ command: `echo ${i}` }, ann);
            ids.push(id);
            while (runner.read(id, ann).running) await new Promise((r) => setTimeout(r, 5));
        }
        expect(runner.finishedCount()).toBeLessThanOrEqual(50);
        expect(() => runner.read(ids[0], ann)).toThrowError(expect.objectContaining({ code: 'not_found' }));
        expect(runner.read(ids[59], ann).output.trim()).toBe('59');
    }, 30_000);
});

describe('the shell tools', () => {
    const provider = (opts: Parameters<typeof setup>) => {
        const s = setup(...opts);
        return { ...s, provider: new ShellMcpToolProvider(s.runner) };
    };

    it('are named shell and have no tools where the runner is not available', async () => {
        expect(provider([{ allowAnonymous: true }]).provider.name).toBe('shell');
        for (const shell of [{ token: 't' }, { authorize: () => true }, {}] as QdShellOptions[]) {
            expect(await provider([shell]).provider.getTools()).toEqual([]);
        }
        expect(await provider([{ allowAnonymous: true }, { enabled: false }]).provider.getTools()).toEqual([]);
    });

    it('declare the four tools with the permission and the hints', async () => {
        const tools = await provider([{ allowAnonymous: true }]).provider.getTools();
        expect(tools.map((t) => t.name)).toEqual(['shell_run', 'shell_start', 'shell_read', 'shell_stop']);
        for (const t of tools) expect(t.requiredPermissions).toEqual(['shell:execute']);
        expect(tools.find((t) => t.name === 'shell_read')!.annotations).toEqual({ readOnlyHint: true });
        for (const name of ['shell_run', 'shell_start', 'shell_stop']) expect(tools.find((t) => t.name === name)!.annotations).toEqual({ destructiveHint: true });
        expect(Object.keys(tools[0].inputSchema.properties!)).toEqual(['command', 'cwd', 'timeoutSeconds']);
    });

    it('run, start, read and stop through the tool calls; an error is an error result', async () => {
        const { provider: p } = provider([{ allowAnonymous: true }]);
        const tools = Object.fromEntries((await p.getTools()).map((t) => [t.name, t]));
        const ctx = { signal: new AbortController().signal };
        const run = await tools.shell_run.call({ command: 'echo hi' }, ctx);
        expect(run.isError).toBe(false);
        expect(run.structured).toMatchObject({ exitCode: 0, truncated: false, timedOut: false });
        expect(String(run.structured!.output).trim()).toBe('hi');
        const started = await tools.shell_start.call({ command: 'echo bg; sleep 0.2' }, ctx);
        const id = String(started.structured!.id);
        await new Promise((r) => setTimeout(r, 600));
        const read = await tools.shell_read.call({ id }, ctx);
        expect(read.structured).toMatchObject({ running: false, exitCode: 0 });
        expect(String(read.structured!.output).trim()).toBe('bg');
        expect((await tools.shell_stop.call({ id }, ctx)).isError).toBe(false);
        const bad = await tools.shell_read.call({ id: 'sh-none' }, ctx);
        expect(bad.isError).toBe(true);
        expect(bad.text).toContain('not_found');
        const nocwd = await tools.shell_run.call({ command: 'pwd', cwd: '/not/there' }, ctx);
        expect(nocwd.isError).toBe(true);
    });

    it('turn a refusal into an error result with the code', async () => {
        const { runner } = setup({}, { users: true });
        const tools = Object.fromEntries((await new ShellMcpToolProvider(runner).getTools()).map((t) => [t.name, t]));
        const res = await tools.shell_run.call({ command: 'echo hi' }, { signal: new AbortController().signal, auth: caller('bob', ['commands:execute']) as never });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('permission_denied');
    });
});

describe('the shell tools in a server', () => {
    const MCP = '/api/qd/mcp';
    const rpc = (app: QdServerResult['app'], method: string, params?: unknown) =>
        request(app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) });

    function start(options: Parameters<typeof createQdServer>[0] = {}) {
        const cli = createQdServer({ allowAnonymousAdmin: true, enableShell: true, shell: { allowAnonymous: true }, ...options });
        servers.push(cli);
        return { cli, tools: cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)! };
    }

    it('are in the tool service whether or not the MCP endpoint is on, and hidden on the endpoint unless mcp.shell', async () => {
        const off = start({ mcp: true });
        const names = (await off.tools.list(ann)).map((t) => t.name);
        expect(names).toEqual(expect.arrayContaining(['shell_run', 'shell_start', 'shell_read', 'shell_stop']));
        const listed = (await rpc(off.cli.app, 'tools/list')).body.result.tools.map((t: { name: string }) => t.name);
        expect(listed.filter((n: string) => n.startsWith('shell_'))).toEqual([]);

        // exactly the answer of a tool that does not exist
        const shell = await rpc(off.cli.app, 'tools/call', { name: 'shell_run', arguments: { command: 'echo hi' } });
        const unknown = await rpc(off.cli.app, 'tools/call', { name: 'shell_nothing', arguments: { command: 'echo hi' } });
        expect(shell.body.error.code).toBe(unknown.body.error.code);
        expect(shell.body.error.message).toBe(unknown.body.error.message.replace('shell_nothing', 'shell_run'));

        const noEndpoint = start();
        expect((await noEndpoint.tools.list(ann)).map((t) => t.name)).toContain('shell_run');

        const on = start({ mcp: { shell: true } });
        const listedOn = (await rpc(on.cli.app, 'tools/list')).body.result.tools.map((t: { name: string }) => t.name);
        expect(listedOn).toEqual(expect.arrayContaining(['shell_run', 'shell_start', 'shell_read', 'shell_stop']));
        const ran = await rpc(on.cli.app, 'tools/call', { name: 'shell_run', arguments: { command: 'echo hi' } });
        expect(ran.body.result.isError).toBe(false);
        expect(ran.body.result.content[0].text).toContain('hi');
    });

    it('have no tools when the shell is off or locked', async () => {
        const off = start({ enableShell: false, shell: undefined });
        expect((await off.tools.list(ann)).map((t) => t.name).filter((n) => n.startsWith('shell_'))).toEqual([]);
        const locked = start({ shell: {} });
        expect((await locked.tools.list(ann)).map((t) => t.name).filter((n) => n.startsWith('shell_'))).toEqual([]);
        const token = start({ shell: { token: 'secret' } });
        expect((await token.tools.list(ann)).map((t) => t.name).filter((n) => n.startsWith('shell_'))).toEqual([]);
    });

    it('mark the audit entry of an assistant call with its origin', async () => {
        const entries: AuditEntry[] = [];
        const { cli, tools } = start();
        cli.builder.setConfigAuditStore({ log: async (e: AuditEntry) => void entries.push(e) } as never);
        expect((await tools.call(ann, 'shell_run', { command: 'echo hi' }, { origin: { kind: 'ai', id: 'c1' } })).isError).toBe(false);
        expect((await tools.call(ann, 'shell_run', { command: 'echo again' })).isError).toBe(false);
        const runs = entries.filter((e) => e.event === 'shell.run');
        expect(runs).toHaveLength(2);
        expect(runs[0].metadata).toMatchObject({ via: 'ai', viaId: 'c1', command: 'echo hi' });
        expect((runs[1].metadata as Record<string, unknown>).via).toBeUndefined();
    });
});

describe('running commands and the terminal share the limits', () => {
    /** Opens the shell socket and answers how it was closed (a refused one closes at once). */
    const closeOfSocket = (port: number): Promise<{ code: number; reason: string } | 'open'> =>
        new Promise((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/qd/shell`);
            const timer = setTimeout(() => {
                ws.terminate();
                resolve('open');
            }, 1500);
            ws.on('close', (code, reason) => {
                clearTimeout(timer);
                resolve({ code, reason: reason.toString() });
            });
        });

    async function listening(shell: QdShellOptions) {
        const cli = createQdServer({ enableShell: true, shell });
        servers.push(cli);
        const server = http.createServer(cli.app);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        cli.eventSocketManager.attach(server);
        const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
        return { cli, tools, port: (server.address() as AddressInfo).port, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
    }

    it('a running command blocks a terminal over maxSessions, with the usual refusal', async () => {
        const h = await listening({ allowAnonymous: true, maxSessions: 1, maxSessionsPerUser: 5 });
        try {
            const started = await h.tools.call(ann, 'shell_start', { command: 'sleep 5.12' });
            expect(started.isError).toBe(false);
            expect(await closeOfSocket(h.port)).toEqual({ code: 4429, reason: 'too many shell sessions' });
            await h.tools.call(ann, 'shell_stop', { id: String(started.structured!.id) });
            expect(await closeOfSocket(h.port)).toBe('open');
        } finally {
            await h.close();
        }
    });

    it('running commands of a person count against their maxSessionsPerUser for a terminal (users mode)', async () => {
        const { manager, runner } = setup({ maxSessionsPerUser: 1 }, { users: true });
        const ticketAuth = manager.auth as unknown as { consumeTicket?: unknown };
        ticketAuth.consumeTicket = async () => ({ userId: 'ann', userName: 'ann', permissions: ['shell:execute'] });
        const { id } = await runner.start({ command: 'sleep 5.13' }, ann);
        const server = http.createServer();
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const closed = new Promise<{ code: number; reason: string }>((resolve) => {
            const wss = new (require('ws').WebSocketServer)({ server });
            wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
                void manager.accept(ws, req, new URL(req.url!, 'http://x'));
                ws.on('close', (code: number, reason: Buffer) => resolve({ code, reason: reason.toString() }));
            });
            new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/shell?ticket=t`);
        });
        try {
            expect(await closed).toEqual({ code: 4429, reason: 'too many shell sessions' });
        } finally {
            await runner.stop(id, ann);
            server.closeAllConnections?.();
            server.close();
        }
    });
});

describe('shutdown', () => {
    it('kills a command that ignores TERM and HUP right away', async () => {
        const { runner, manager } = setup();
        await runner.start({ command: `trap '' TERM HUP; sleep 30.14; echo after` }, ann);
        await new Promise((r) => setTimeout(r, 300));
        expect(processesWith('sleep 30.14').length).toBeGreaterThan(0);
        manager.dispose();
        // no grace period: gone at once (the escalation of a timeout would take a second)
        expect(await gone('sleep 30.14', 300)).toBe(true);
    });
});
