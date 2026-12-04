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

/** Opens a session: resolves once it is open; a refused upgrade rejects with its HTTP status. */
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

const status = (promise: Promise<unknown>): Promise<number | undefined> =>
    promise.then(
        () => undefined,
        (err) => err.status,
    );

describe('docker exec socket', () => {
    it('speaks the shell protocol: ready, stdout, stdin echoed, exit; the session ends the socket with 1000', async () => {
        const { h, port } = await start();
        const s = await open(port, 'container=web');
        await until(() => s.messages.some((m) => m.type === 'stdout'));
        expect(s.messages[0]).toEqual({ type: 'ready', shell: '/bin/sh -c command -v bash >/dev/null 2>&1 && exec bash || exec sh', os: 'linux' });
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
        expect(s.messages[0]).toMatchObject({ type: 'ready', shell: 'bash -l' });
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

    it('refuses the upgrade with the status of the REST error: 400 no container, 404 unknown or hidden, 404 host, 409 protected or not running, 403 read-only', async () => {
        const { h, port } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
        expect(await status(open(port, ''))).toBe(400);
        expect(await status(open(port, 'container=nope'))).toBe(404);
        expect(await status(open(port, 'container=internal-agent'))).toBe(404);
        expect(await status(open(port, 'container=web&host=nope'))).toBe(404);
        expect(await status(open(port, 'container=postgres-prod'))).toBe(409);
        expect(await status(open(port, 'container=worker'))).toBe(409);
        expect(await status(open(port, 'container=cache'))).toBe(409);
        expect(await status(open(port, 'container=aa11bb'))).toBe(400);
        h.settings.hosts = { dead: { endpoint: 'tcp://127.0.0.1:1' } };
        expect(await status(open(port, 'container=web&host=dead'))).toBe(502);
        h.settings.readOnly = true;
        expect(await status(open(port, 'container=web'))).toBe(403);
        expect(h.audit).toHaveLength(0);
    });

    it('a protected server: 401 without a ticket, 403 without docker:exec, a session with it; the audit entry names the user', async () => {
        const { h, port } = await start();
        const { plugin, tokens } = await protect(h.cli, { reader: ['commands:execute', 'docker:read', 'docker:manage', 'docker:admin'], exec: ['commands:execute', 'docker:exec'] });
        disposables.push(() => plugin.dispose());
        const ticket = async (token: string) => (await request(h.cli.app).post('/api/v1/qcli/sessions/ws-ticket').set('Authorization', `Bearer ${token}`).expect(201)).body.ticket;
        expect(await status(open(port, 'container=web'))).toBe(401);
        expect(await status(open(port, 'container=web&ticket=bogus'))).toBe(401);
        expect(await status(open(port, `container=web&ticket=${await ticket(tokens.reader)}`))).toBe(403);
        const s = await open(port, `container=web&ticket=${await ticket(tokens.exec)}`);
        await until(() => s.messages.length >= 2);
        s.send({ type: 'stdin', data: 'exit\r' });
        await s.closed;
        expect(h.audit).toHaveLength(1);
        expect(h.audit[0]).toMatchObject({
            event: 'docker.exec.session', username: 'exec', actor: 'exec', target: 'docker:local/container/web', properties: { host: 'local', container: 'web', command: ['/bin/sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'] },
        });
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
