/**
 * The exec start request of the fake Engine API (and of the plugin's client) when the connection is hijacked: the
 * JSON body belongs to the request, never to the stream. A real engine reads Content-Length bytes of body before it
 * answers `101`; TCP may deliver headers and body in any number of segments, so the fake must not depend on it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import net from 'net';
import { FakeEngine } from './docker/fake-engine';
import { EngineClient } from '../../plugins/docker/engine';
import { until } from './docker/docker-test-helpers';

const engines: FakeEngine[] = [];
afterEach(async () => {
    while (engines.length) await engines.pop()!.close();
});

async function startEngine(options: ConstructorParameters<typeof FakeEngine>[0] = {}): Promise<FakeEngine> {
    const e = await new FakeEngine(options).listen();
    engines.push(e);
    return e;
}

/** Creates a tty exec in `toolbox` over HTTP and returns its id. */
function createExec(port: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ Cmd: ['sh'], Tty: true });
        const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/containers/toolbox/exec', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString()).Id));
        });
        r.on('error', reject);
        r.end(body);
    });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('fake engine: the body of a hijacked exec start request', () => {
    it('is not stdin, even when it arrives late and in pieces (headers, pause, body in two writes, then input)', async () => {
        const engine = await startEngine();
        const id = await createExec(engine.port);
        const body = JSON.stringify({ Detach: false, Tty: true });
        const headers = `POST /exec/${id}/start HTTP/1.1\r\nHost: engine\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`;
        const socket = net.connect(engine.port, '127.0.0.1');
        socket.setNoDelay(true);
        let received = '';
        socket.on('data', (d) => (received += d.toString()));
        await new Promise<void>((r) => socket.on('connect', r));
        socket.write(headers);
        await sleep(150);
        socket.write(body.slice(0, 5));
        await sleep(150);
        socket.write(body.slice(5));
        await sleep(150);
        socket.write('ls\r');
        await until(() => received.includes('echo: ls\r')).catch((e) => { throw new Error(JSON.stringify({ received, stdin: engine.stdin })); });
        expect(engine.stdin).toEqual(['ls\r']);
        expect(received).not.toContain('Detach');
        socket.destroy();
    });

    it('is not stdin when the body comes with the headers, and input right behind it is input', async () => {
        const engine = await startEngine();
        const id = await createExec(engine.port);
        const body = JSON.stringify({ Detach: false, Tty: true });
        const socket = net.connect(engine.port, '127.0.0.1');
        let received = '';
        socket.on('data', (d) => (received += d.toString()));
        await new Promise<void>((r) => socket.on('connect', r));
        socket.write(`POST /exec/${id}/start HTTP/1.1\r\nHost: engine\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${body}ls\r`);
        await until(() => received.includes('echo: ls\r'));
        expect(engine.stdin).toEqual(['ls\r']);
        socket.destroy();
    });

    it('keeps the body out of stdin when the answer is delayed and the body is still in flight', async () => {
        const engine = await startEngine({ execStartDelayMs: 200 });
        const id = await createExec(engine.port);
        const body = JSON.stringify({ Detach: false, Tty: true });
        const socket = net.connect(engine.port, '127.0.0.1');
        let received = '';
        socket.on('data', (d) => (received += d.toString()));
        await new Promise<void>((r) => socket.on('connect', r));
        socket.write(`POST /exec/${id}/start HTTP/1.1\r\nHost: engine\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`);
        await sleep(50);
        socket.write(body);
        await sleep(300);
        socket.write('pwd\r');
        await until(() => received.includes('echo: pwd\r'));
        expect(engine.stdin).toEqual(['pwd\r']);
        socket.destroy();
    });
});

describe('docker client: upgrade', () => {
    it('sends the whole body with its Content-Length and input written right after the 101 never lands before it', async () => {
        const engine = await startEngine({ execStartDelayMs: 100 });
        const id = await createExec(engine.port);
        const client = new EngineClient('fake', { endpoint: engine.endpoint });
        const { socket, head } = await client.upgrade(`/exec/${id}/start`, { Detach: false, Tty: true });
        let received = head.toString();
        socket.on('data', (d) => (received += d.toString()));
        socket.write('echo hi\r'); // the very first thing a session does after the upgrade resolves
        await until(() => received.includes('echo: echo hi\r'));
        expect(engine.stdin).toEqual(['echo hi\r']);
        socket.destroy();
    });
});
