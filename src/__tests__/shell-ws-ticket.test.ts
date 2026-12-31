/** Shell WebSocket tickets in token mode (no users plugin): the core route and the shell socket. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'http';
import request from 'supertest';
import { WebSocket } from 'ws';
import { AddressInfo } from 'net';
import { createQdServer, QdServerResult } from '../create-qd-server';
import { QdShellOptions } from '../services/qd-shell-options';
import { QdUsersBuilder } from '../../plugins/users/index';

const URL_PATH = '/api/v1/qd/sessions/ws-ticket';
const TOKEN = 'shell-secret-123';
const bearer = { Authorization: `Bearer ${TOKEN}` };

const open: Array<{ cli: QdServerResult; server: http.Server; stop?: () => void }> = [];

async function start(opts: { enableShell?: boolean; shell?: QdShellOptions; users?: boolean } = {}) {
    const cli = createQdServer({ enableShell: opts.enableShell ?? true, shell: opts.shell });
    let users: ReturnType<QdUsersBuilder['build']> | undefined;
    if (opts.users) {
        users = new QdUsersBuilder().setDefaultAdminPassword('rootpass1').setIpRateLimit(10_000).build(() => undefined);
        await users.ready;
        cli.mountPlugin(users);
    }
    const server = http.createServer(cli.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    // Authorised sessions end at once with 1000: no PTY is needed to see who got in
    vi.spyOn(cli.eventSocketManager.shellManager as any, 'spawn').mockImplementation((session: any) => session.ws.close(1000, 'ok'));
    cli.eventSocketManager.attach(server);
    open.push({ cli, server, stop: () => users?.dispose() });
    return { cli, port: (server.address() as AddressInfo).port };
}

afterEach(async () => {
    while (open.length) {
        const h = open.pop()!;
        h.cli.eventSocketManager.dispose();
        h.stop?.();
        h.server.closeAllConnections?.();
        await new Promise<void>((r) => h.server.close(() => r()));
    }
});

function closeOf(port: number, path: string, headers: Record<string, string> = {}): Promise<{ code: number; opened: boolean; out: string }> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
        let opened = false;
        let out = '';
        ws.on('message', (raw) => {
            const m = JSON.parse(raw.toString());
            if (m.type === 'ready') opened = true;
            if (m.type === 'stdout') out += m.data;
        });
        ws.on('error', () => undefined);
        ws.on('close', (code) => resolve({ code, opened, out }));
    });
}

const issue = async (h: { cli: QdServerResult }) => {
    const res = await request(h.cli.app).post(URL_PATH).set(bearer).send({});
    expect(res.status).toBe(201);
    return res.body.ticket as string;
};
const cmd = (ticket: string) => `/ws/v1/qd/shell?cmd=${encodeURIComponent('echo hi-ticket')}&ticket=${ticket}`;

describe('token mode ws-ticket route', () => {
    it('issues a 64-hex ticket for the right bearer', async () => {
        const h = await start({ shell: { token: TOKEN } });
        const res = await request(h.cli.app).post(URL_PATH).set('Authorization', `bearer ${TOKEN}`).send({});
        expect(res.status).toBe(201);
        expect(res.body.ticket).toMatch(/^[0-9a-f]{64}$/);
        expect(res.body.expiresIn).toBe(30);
        expect(res.headers['cache-control']).toBe('no-store');
    });

    it('401 without a bearer, 403 with a wrong one', async () => {
        const h = await start({ shell: { token: TOKEN } });
        expect((await request(h.cli.app).post(URL_PATH).send({})).status).toBe(401);
        expect((await request(h.cli.app).post(URL_PATH).set('Authorization', 'Basic abc').send({})).status).toBe(401);
        expect((await request(h.cli.app).post(URL_PATH).set('Authorization', 'Bearer nope').send({})).status).toBe(403);
    });

    it('opens the shell once per ticket', async () => {
        const h = await start({ shell: { token: TOKEN } });
        const t = await issue(h);
        const first = await closeOf(h.port, cmd(t));
        expect(first.code).toBe(1000);
        expect((await closeOf(h.port, cmd(t))).code).toBe(4401);
    });

    it('refuses an unknown ticket and an expired one', async () => {
        const h = await start({ shell: { token: TOKEN } });
        expect((await closeOf(h.port, cmd('a'.repeat(64)))).code).toBe(4401);
        let now = 1_000_000;
        h.cli.eventSocketManager.shellManager.tickets.now = () => now;
        const t = await issue(h);
        now += 31_000;
        expect((await closeOf(h.port, cmd(t))).code).toBe(4401);
    });

    it('a ticket decides alone: a stray valid header does not rescue a bad ticket', async () => {
        const h = await start({ shell: { token: TOKEN } });
        expect((await closeOf(h.port, cmd('b'.repeat(64)), bearer)).code).toBe(4401);
    });

    it('header and _header_Authorization still open the shell', async () => {
        const h = await start({ shell: { token: TOKEN } });
        const cmdPath = `/ws/v1/qd/shell?cmd=${encodeURIComponent('echo hi-ticket')}`;
        expect((await closeOf(h.port, cmdPath, bearer)).code).toBe(1000);
        expect((await closeOf(h.port, `${cmdPath}&_header_Authorization=${encodeURIComponent(`Bearer ${TOKEN}`)}`)).code).toBe(1000);
        expect((await closeOf(h.port, cmdPath)).code).toBe(4401);
    });

    it('answers 503 at the cap and issues nothing', async () => {
        const h = await start({ shell: { token: TOKEN } });
        h.cli.eventSocketManager.shellManager.tickets.max = 2;
        await issue(h);
        await issue(h);
        const res = await request(h.cli.app).post(URL_PATH).set(bearer).send({});
        expect(res.status).toBe(503);
        expect(res.body.ticket).toBeUndefined();
    });
});

describe('ws-ticket route is not served in other modes', () => {
    it('404 when the shell is disabled', async () => {
        const h = await start({ enableShell: false, shell: { token: TOKEN } });
        expect((await request(h.cli.app).post(URL_PATH).set(bearer).send({})).status).toBe(404);
    });

    it('404 for anonymous, locked and custom shells', async () => {
        for (const shell of [{ allowAnonymous: true }, {}, { authorize: () => true }] as QdShellOptions[]) {
            const h = await start({ shell });
            expect((await request(h.cli.app).post(URL_PATH).set(bearer).send({})).status).toBe(404);
        }
    });

    it('with the users plugin its own route answers, the shell token is not a session', async () => {
        const h = await start({ shell: { token: TOKEN }, users: true });
        const res = await request(h.cli.app).post(URL_PATH).set(bearer).send({});
        expect(res.status).toBe(401);
        expect(res.body.ticket).toBeUndefined();
    });
});
