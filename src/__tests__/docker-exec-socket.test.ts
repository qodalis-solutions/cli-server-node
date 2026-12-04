/**
 * The exec WebSocket (`/ws/v1/qcli/docker/exec`): the shell socket's message protocol over a fake exec stream, both
 * paths, the parameters, the refusals (the status of the REST error), tickets and `docker:exec` on a protected server,
 * and the audit entry.
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { startDocker, until, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { protect } from './command-test-helpers';

const harnesses: DockerHarness[] = [];
const disposables: Array<() => unknown> = [];
afterEach(async () => {
    while (disposables.length) await disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(options: DockerHarnessOptions = {}) {
    const h = await startDocker(options);
    harnesses.push(h);
    const server = http.createServer(h.cli.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    h.cli.eventSocketManager.attach(server);
    disposables.push(async () => {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
    });
    const port = (server.address() as AddressInfo).port;
    return { h, port };
}

interface Session {
    ws: WebSocket;
    messages: any[];
    closed: Promise<{ code: number; reason: string }>;
    send(message: unknown): void;
}

/** Opens a session: resolves once the socket is open (a refused upgrade, e.g. by origin, rejects with its HTTP status). */
function open(port: number, query: string, path = '/ws/v1/qcli/docker/exec'): Promise<Session> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}?${query}`);
        const messages: any[] = [];
        const closed = new Promise<{ code: number; reason: string }>((r) => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
        ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
        ws.on('open', () => resolve({ ws, messages, closed, send: (m) => ws.send(JSON.stringify(m)) }));
        ws.on('unexpected-response', (_req, res) => reject(Object.assign(new Error(`status ${res.statusCode}`), { status: res.statusCode })));
        ws.on('error', () => undefined);
    });
}

/** What a refused session says: its messages and how it closed. */
async function refused(port: number, query: string): Promise<{ messages: any[]; close: { code: number; reason: string } }> {
    const s = await open(port, query);
    const close = await s.closed;
    return { messages: s.messages, close };
}

describe('docker exec socket', () => {
    it('speaks the shell protocol: ready, stdout, stdin echoed, exit; the session ends the socket with 1000', async () => {
        const { h, port } = await start();
        const s = await open(port, 'container=web');
        await until(() => s.messages.some((m) => m.type === 'stdout'));
        expect(s.messages[0]).toEqual({ type: 'ready', shell: 'sh', os: 'linux' });
        expect(s.messages[1]).toEqual({ type: 'stdout', data: 'welcome to the fake shell\r\n$ ' });
        s.send({ type: 'stdin', data: 'ls\r' });
        await until(() => s.messages.some((m) => m.data === 'echo: ls\r'));
        s.send({ type: 'stdin', data: 'exit\r' });
        expect(await s.closed).toEqual({ code: 1000, reason: 'exit' });
        expect(s.messages.at(-2)).toEqual({ type: 'stdout', data: 'bye\r\n' });
        expect(s.messages.at(-1)).toEqual({ type: 'exit', code: 0 });
        // the exec: a TTY with stdin, the default shell command
        const create = h.engine.calls('POST', '/containers/')[0];
        expect(create.body).toMatchObject({ AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Cmd: ['/bin/sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'], Env: ['TERM=xterm-256color'] });
        expect(create.body.User).toBeUndefined();
        expect(h.engine.stdin).toEqual(['ls\r', 'exit\r']);
    });

    it('serves the unversioned path too; cmd, user, cols and rows go to the engine; resize messages resize the exec', async () => {
        const { h, port } = await start();
        const s = await open(port, 'container=web&cmd=' + encodeURIComponent('bash -l') + '&user=app&cols=100&rows=30', '/ws/qcli/docker/exec');
        await until(() => s.messages.length >= 2);
        expect(s.messages[0]).toMatchObject({ type: 'ready', shell: 'bash' });
        expect(h.engine.calls('POST', '/containers/')[0].body).toMatchObject({ Cmd: ['bash', '-l'], User: 'app' });
        await until(() => h.engine.resizes.length === 1);
        expect(h.engine.resizes[0]).toMatchObject({ w: '100', h: '30' });
        s.send({ type: 'resize', cols: 120, rows: 40 });
        await until(() => h.engine.resizes.length === 2);
        expect(h.engine.resizes[1]).toMatchObject({ w: '120', h: '40' });
        s.ws.close();
    });

    it('closing the socket ends the exec stream', async () => {
        const { h, port } = await start();
        const s = await open(port, 'container=web');
        await until(() => s.messages.length >= 2);
        s.ws.close();
        await s.closed;
        // the engine side is gone: nothing more is echoed and no error is raised
        await new Promise((r) => setTimeout(r, 50));
        expect(h.engine.stdin).toEqual([]);
    });

    it('a refusal is one error message with the REST error text, then a normal close (a browser cannot read an upgrade status)', async () => {
        const { h, port } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
        const text = async (query: string) => {
            const r = await refused(port, query);
            expect(r.close).toEqual({ code: 1000, reason: 'error' });
            expect(r.messages).toHaveLength(1);
            expect(r.messages[0].type).toBe('error');
            return r.messages[0].message;
        };
        expect(await text('')).toBe('container is required');
        expect(await text('container=nope')).toBe('no such container: nope');
        expect(await text('container=internal-agent')).toBe('no such container: internal-agent');
        expect(await text('container=web&host=nope')).toBe('unknown Docker host: nope');
        expect(await text('container=postgres-prod')).toBe('container postgres-prod is protected');
        expect(await text('container=worker')).toContain('is not running');
        expect(await text('container=cache')).toContain('paused');
        expect(await text('container=aa11bb')).toBe('more than one container matches aa11bb');
        h.settings.hosts = { dead: { endpoint: 'tcp://127.0.0.1:1' } };
        expect(await text('container=web&host=dead')).toBe('cannot reach Docker at dead: connection refused');
        h.settings.readOnly = true;
        expect(await text('container=web')).toBe('the Docker plugin is read-only');
        // refusals by protection and read-only mode are recorded, the others (not found, not running, unreachable) are not
        expect(h.audit.map((a) => [a.event, a.properties.error])).toEqual([
            ['docker.exec.session', 'container postgres-prod is protected'],
            ['docker.exec.session', 'the Docker plugin is read-only'],
        ]);
    });

    it('a foreign origin is refused with HTTP 403 before the upgrade, like the shell socket', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const cli = h.cli;
        // the server's own origin list
        const guarded = (await import('../create-cli-server')).createCliServer({ allowedOrigins: ['https://console.example'] });
        guarded.mountPlugin(h.plugin);
        const server = http.createServer(guarded.app);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        guarded.eventSocketManager.attach(server);
        disposables.push(async () => {
            guarded.eventSocketManager.dispose();
            guarded.logSocketManager.dispose();
            server.closeAllConnections?.();
            await new Promise<void>((r) => server.close(() => r()));
        });
        void cli;
        const port = (server.address() as AddressInfo).port;
        const status = await new Promise<number | undefined>((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/qcli/docker/exec?container=web`, { headers: { Origin: 'https://evil.example' } });
            ws.on('unexpected-response', (_r, res) => resolve(res.statusCode));
            ws.on('error', () => undefined);
        });
        expect(status).toBe(403);
    });

    it('a protected server: no ticket 4401, no docker:exec 4403 (the shell socket\'s codes); with it a session, and the audit entry names the user', async () => {
        const { h, port } = await start();
        const { plugin, tokens } = await protect(h.cli, { reader: ['commands:execute', 'docker:read', 'docker:manage', 'docker:admin'], exec: ['commands:execute', 'docker:exec'] });
        disposables.push(() => plugin.dispose());
        const ticket = async (token: string) => (await request(h.cli.app).post('/api/v1/qcli/sessions/ws-ticket').set('Authorization', `Bearer ${token}`).expect(201)).body.ticket;
        expect(await refused(port, 'container=web')).toEqual({ messages: [], close: { code: 4401, reason: 'login required' } });
        expect(await refused(port, 'container=web&ticket=bogus')).toEqual({ messages: [], close: { code: 4401, reason: 'login required' } });
        expect(await refused(port, `container=web&ticket=${await ticket(tokens.reader)}`)).toEqual({ messages: [], close: { code: 4403, reason: 'forbidden' } });
        const s = await open(port, `container=web&ticket=${await ticket(tokens.exec)}`);
        await until(() => s.messages.length >= 2);
        s.send({ type: 'stdin', data: 'exit\r' });
        await s.closed;
        expect(h.audit).toHaveLength(1);
        expect(h.audit[0]).toMatchObject({
            event: 'docker.exec.session', username: 'exec', actor: 'exec', target: 'docker:local/container/web', properties: { host: 'local', container: 'web', command: ['/bin/sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'] },
        });
    });

    it('the exit message carries the exec\'s real exit code (read once the engine says it stopped, polled)', async () => {
        const { port } = await start({ engine: { execRunningPolls: 2 } });
        const s = await open(port, 'container=web&cmd=' + encodeURIComponent("sh -c 'exit 3'"));
        await until(() => s.messages.some((m) => m.type === 'stdout'));
        s.send({ type: 'stdin', data: 'exit\r' });
        expect(await s.closed).toEqual({ code: 1000, reason: 'exit' });
        expect(s.messages.at(-1)).toEqual({ type: 'exit', code: 3 });
    });

    it('a client that leaves while the session starts does not leave the exec attached', async () => {
        const { h, port } = await start({ engine: { execStartDelayMs: 300 } });
        const s = await open(port, 'container=web');
        await until(() => h.engine.calls('POST', '/exec/').some((r) => r.path.endsWith('/start'))); // the exec is being started (slowly)
        s.ws.close();
        await s.closed;
        await until(() => h.engine.execSocketsClosed === 1);
        expect(s.messages.some((m) => m.type === 'ready')).toBe(false);
    });

    it('runs exactly the words of the session block\'s cmd: sh -c \'echo a; exit 3\'', async () => {
        const { h, port } = await start();
        const s = await open(port, 'container=web&cmd=' + encodeURIComponent('sh "-c" "echo a; exit 3"'));
        await until(() => s.messages.length >= 2);
        expect(s.messages[0]).toMatchObject({ type: 'ready', shell: 'sh' });
        expect(h.engine.calls('POST', '/containers/')[0].body.Cmd).toEqual(['sh', '-c', 'echo a; exit 3']);
        s.ws.close();
    });

    it('the sign-in rule: an unprotected server without allowUnprotected closes with 4401 login required', async () => {
        const { port } = await start({ settings: { allowUnprotected: false } });
        expect(await refused(port, 'container=web')).toEqual({ messages: [], close: { code: 4401, reason: 'login required' } });
    });

    it('a protected server: a ticket without docker:exec is refused on the unversioned path too (4403)', async () => {
        const { h, port } = await start({ settings: { allowUnprotected: false } });
        const { plugin, tokens } = await protect(h.cli, { reader: ['commands:execute', 'docker:read'], exec: ['commands:execute', 'docker:exec'] });
        disposables.push(() => plugin.dispose());
        const ticket = async (token: string) => (await request(h.cli.app).post('/api/v1/qcli/sessions/ws-ticket').set('Authorization', `Bearer ${token}`).expect(201)).body.ticket;
        const path = '/ws/qcli/docker/exec';
        const denied = await open(port, `container=web&ticket=${await ticket(tokens.reader)}`, path);
        expect(await denied.closed).toEqual({ code: 4403, reason: 'forbidden' });
        expect(denied.messages).toEqual([]);
        const noTicket = await open(port, 'container=web', path);
        expect(await noTicket.closed).toEqual({ code: 4401, reason: 'login required' });
        const ok = await open(port, `container=web&ticket=${await ticket(tokens.exec)}`, path);
        await until(() => ok.messages.some((m) => m.type === 'ready'));
        ok.ws.close();
    });

    it('the socket works for a plugin added through the plugin loader too (late mount)', async () => {
        const h = await startDocker({ noMount: true });
        harnesses.push(h);
        // mounted by the same code path as a plugin from the store
        h.cli.mountPlugin(h.plugin);
        const server = http.createServer(h.cli.app);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        h.cli.eventSocketManager.attach(server);
        disposables.push(async () => {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server.close(() => r()));
        });
        const s = await open((server.address() as AddressInfo).port, 'container=toolbox');
        await until(() => s.messages.length >= 2);
        s.ws.close();
    });
});
