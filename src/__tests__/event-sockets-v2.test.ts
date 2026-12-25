/** Sockets (contract 3A.4): origin, limits, bounded queues, live permissions, protocol v2. */
import { describe, it, expect } from 'vitest';
import http from 'http';
import request from 'supertest';
import { WebSocket } from 'ws';
import { AddressInfo } from 'net';
import { eventFields, type CliEventAudienceSpec } from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliUsersBuilder } from '../../plugins/users/index';
import { runCommand } from './command-test-helpers';

const V1 = '/api/v1/qcli';
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms = 3000) => {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > ms) throw new Error('timeout');
        await sleep(10);
    }
};

function declare(cli: CliServerResult, type: string, audience: CliEventAudienceSpec, ...fields: string[]) {
    cli.builder.pluginServices.get<{ add(source: string, e: unknown[]): void }>('events.catalog').add('test', [{ type, description: type, group: 'Test', audience, schema: eventFields(...fields) }]);
}

async function listen(cli: CliServerResult) {
    const server = http.createServer(cli.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cli.eventSocketManager.attach(server);
    return { server, port: (server.address() as AddressInfo).port };
}
const stop = async (cli: CliServerResult, server: http.Server) => {
    cli.eventSocketManager.dispose();
    await new Promise<void>((r) => server.close(() => r()));
};

interface Client {
    ws: WebSocket;
    messages: any[];
    closed: Promise<{ code: number; reason: string }>;
    send(frame: unknown): void;
}
function open(port: number, path: string, headers: Record<string, string> = {}): Promise<Client> {
    return new Promise((resolve, reject) => {
        const messages: any[] = [];
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
        const closed = new Promise<{ code: number; reason: string }>((r) => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
        ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
        ws.on('open', () => resolve({ ws, messages, closed, send: (f) => ws.send(typeof f === 'string' ? f : JSON.stringify(f)) }));
        ws.on('unexpected-response', (_req, res) => reject(Object.assign(new Error(`upgrade refused: ${res.statusCode}`), { status: res.statusCode })));
        ws.on('error', () => undefined);
    });
}
const refused = (p: Promise<Client>) => p.then(() => 0, (e) => (e as { status: number }).status);

describe('protocol v2 on a server without sign-in', () => {
    async function setup(options: Parameters<typeof createCliServer>[0] = {}) {
        const cli = createCliServer(options);
        declare(cli, 'demo:one', 'authenticated', 'n');
        declare(cli, 'other:two', 'authenticated', 'n');
        const { server, port } = await listen(cli);
        return { cli, server, port };
    }

    it('hello on open, nothing until subscribe, then events carry the matching subscription ids', async () => {
        const { cli, server, port } = await setup({ instanceId: 'inst-1' });
        try {
            const c = await open(port, '/ws/v2/qcli/events');
            await waitFor(() => c.messages.length === 1);
            expect(c.messages[0]).toEqual({ op: 'hello', v: 2, instanceId: 'inst-1', limits: { subscriptions: 32, patterns: 16 } });
            await cli.eventBus.publish('demo:one', { n: 1, secret: 'x' });
            await sleep(50);
            expect(c.messages).toHaveLength(1);

            c.send({ op: 'subscribe', id: 'a', patterns: ['demo:*'] });
            c.send({ op: 'subscribe', id: 'b', patterns: ['demo:one', 'nothing:here'] });
            await waitFor(() => c.messages.filter((m) => m.op === 'subscribed').length === 2);
            await cli.eventBus.publish('demo:one', { n: 2, secret: 'x' });
            await cli.eventBus.publish('other:two', { n: 3 });
            await sleep(80);
            const events = c.messages.filter((m) => m.op === 'event');
            expect(events).toHaveLength(1);
            expect(events[0].subs.sort()).toEqual(['a', 'b']);
            expect(events[0].event).toMatchObject({ id: expect.any(String), type: 'demo:one', time: expect.any(String), source: 'core', data: { n: 2 } });

            c.send({ op: 'unsubscribe', id: 'a' });
            await waitFor(() => c.messages.some((m) => m.op === 'unsubscribed'));
            await cli.eventBus.publish('demo:one', { n: 4 });
            await waitFor(() => c.messages.filter((m) => m.op === 'event').length === 2);
            expect(c.messages.filter((m) => m.op === 'event')[1].subs).toEqual(['b']);

            c.send({ op: 'ping' });
            await waitFor(() => c.messages.some((m) => m.op === 'pong'));
            c.ws.close();
        } finally {
            await stop(cli, server);
        }
    });

    it('errors: bad frame, bad pattern, too many subscriptions; v1 stays flat with the implicit *', async () => {
        const { cli, server, port } = await setup();
        try {
            const c = await open(port, '/ws/v2/qcli/events');
            c.send('not json');
            c.send({ op: 'subscribe', id: 'x', patterns: ['bad pattern!'] });
            c.send({ op: 'subscribe', id: 'x', patterns: [] });
            c.send({ op: 'dance' });
            await waitFor(() => c.messages.filter((m) => m.op === 'error').length === 4);
            expect(c.messages.filter((m) => m.op === 'error').map((m) => m.code)).toEqual(['bad_frame', 'bad_pattern', 'bad_pattern', 'bad_frame']);
            for (let i = 0; i < 20; i++) c.send({ op: 'subscribe', id: `s${i}`, patterns: ['demo:*'] });
            await sleep(50);
            // 4 frames above + 20 = 24 in 10 s: the socket is closed 4408 after the 20th
            expect((await c.closed).code).toBe(4408);

            const d = await open(port, '/ws/v2/qcli/events');
            for (let i = 0; i < 16; i++) d.send({ op: 'subscribe', id: `s${i}`, patterns: ['demo:*'] });
            await waitFor(() => d.messages.filter((m) => m.op === 'subscribed').length === 16);
            d.ws.close();

            const v1 = await open(port, '/ws/v1/qcli/events');
            await cli.eventBus.publish('demo:one', { n: 9, secret: 'x' });
            await waitFor(() => v1.messages.length >= 2);
            expect(v1.messages[0]).toEqual({ type: 'connected' });
            expect(v1.messages[1]).toEqual({ type: 'demo:one', timestamp: expect.any(String), n: 9 });
            v1.ws.close();
        } finally {
            await stop(cli, server);
        }
    });

    it('a frame over 8 KB closes the socket (1009)', async () => {
        const { cli, server, port } = await setup();
        try {
            const c = await open(port, '/ws/v2/qcli/events');
            c.send('x'.repeat(9000));
            expect((await c.closed).code).toBe(1009);
        } finally {
            await stop(cli, server);
        }
    });
});

describe('origin and limits', () => {
    it('a foreign Origin is refused with 403 without sign-in too; the own origin and no Origin pass', async () => {
        const cli = createCliServer({});
        const { server, port } = await listen(cli);
        try {
            expect(await refused(open(port, '/ws/v1/qcli/events', { Origin: 'https://evil.example' }))).toBe(403);
            expect(await refused(open(port, '/ws/v2/qcli/events', { Origin: 'https://evil.example' }))).toBe(403);
            (await open(port, '/ws/v1/qcli/events', { Origin: `http://127.0.0.1:${port}` })).ws.close();
            (await open(port, '/ws/v1/qcli/events')).ws.close();
        } finally {
            await stop(cli, server);
        }
    });

    it('the total limit answers 429', async () => {
        const cli = createCliServer({ sockets: { total: 2 } });
        const { server, port } = await listen(cli);
        try {
            const a = await open(port, '/ws/v1/qcli/events');
            const b = await open(port, '/ws/v2/qcli/events');
            expect(await refused(open(port, '/ws/v1/qcli/events'))).toBe(429);
            a.ws.close();
            b.ws.close();
        } finally {
            await stop(cli, server);
        }
    });

    it('a socket whose queue is full drops events, counts them and is told when it drains (v2 lagged); order is kept', async () => {
        const cli = createCliServer({ sockets: { queueEvents: 5 } });
        declare(cli, 'demo:burst', 'authenticated', 'n');
        const { server, port } = await listen(cli);
        try {
            const c = await open(port, '/ws/v2/qcli/events');
            c.send({ op: 'subscribe', id: 'a', patterns: ['demo:burst'] });
            await waitFor(() => c.messages.some((m) => m.op === 'subscribed'));
            for (let i = 0; i < 200; i++) void cli.eventBus.publish('demo:burst', { n: i });
            await waitFor(() => c.messages.some((m) => m.op === 'lagged'));
            const got = c.messages.filter((m) => m.op === 'event').map((m) => m.event.data.n as number);
            const lagged = c.messages.find((m) => m.op === 'lagged');
            expect(got.length).toBeLessThan(200);
            expect(got.length + lagged.dropped).toBe(200);
            expect([...got].sort((x, y) => x - y)).toEqual(got);
            c.ws.close();
        } finally {
            await stop(cli, server);
        }
    });
});

describe('sign-in and live permissions', () => {
    it('a server with an auth provider refuses an events socket without a ticket; permissions follow a group change at once', async () => {
        const cli = createCliServer({});
        const users = new CliUsersBuilder().setDefaultAdminPassword('rootpass1').setIpRateLimit(10_000).build();
        await users.ready;
        cli.mountPlugin(users);
        declare(cli, 'demo:secret', { permission: 'jobs:read' }, 'n');
        const { server, port } = await listen(cli);
        try {
            const login = async (u: string, p: string) => (await request(cli.app).post(`${V1}/sessions`).send({ username: u, password: p }).expect(201)).body.token as string;
            const root = await login('root', 'rootpass1');
            await request(cli.app).post(`${V1}/groups`).set(bearer(root)).send({ name: 'readers', permissions: ['jobs:read'] }).expect(201);
            await request(cli.app).post(`${V1}/users`).set(bearer(root)).send({ name: 'reader', email: 'r@x.io', password: 'readerpass', groups: ['users', 'readers'] }).expect(201);
            const reader = await login('reader', 'readerpass');

            expect(await refused(open(port, '/ws/v2/qcli/events'))).toBe(401);

            const ticket = async () => (await request(cli.app).post(`${V1}/sessions/ws-ticket`).set(bearer(reader)).expect(201)).body.ticket as string;
            const c = await open(port, `/ws/v2/qcli/events?ticket=${await ticket()}`);
            c.send({ op: 'subscribe', id: 'a', patterns: ['demo:*'] });
            await waitFor(() => c.messages.some((m) => m.op === 'subscribed'));
            await cli.eventBus.publish('demo:secret', { n: 1 });
            await waitFor(() => c.messages.some((m) => m.op === 'event'));

            await request(cli.app).put(`${V1}/groups/readers`).set(bearer(root)).send({ permissions: [] }).expect(200);
            await sleep(300);
            await cli.eventBus.publish('demo:secret', { n: 2 });
            await sleep(150);
            expect(c.messages.filter((m) => m.op === 'event')).toHaveLength(1);
            c.ws.close();
        } finally {
            users.dispose();
            await stop(cli, server);
        }
    });
});

describe('an authenticated type reaches every signed-in user', () => {
    it.each(['the HTTP route', 'the events publish command'])('published by root through %s, a non-admin user gets it on v1, v2 and in the history', async (how) => {
        const cli = createCliServer({});
        const users = new CliUsersBuilder().setDefaultAdminPassword('rootpass1').setIpRateLimit(10_000).build();
        await users.ready;
        cli.mountPlugin(users);
        cli.builder.pluginServices.get<{ add(source: string, e: unknown[]): void }>('events.catalog').add('test', [{ type: 'demo:ping', description: 'x', group: 'Test', audience: 'authenticated', publishable: true, schema: eventFields('note') }]);
        const { server, port } = await listen(cli);
        try {
            const login = async (u: string, p: string) => (await request(cli.app).post(`${V1}/sessions`).send({ username: u, password: p }).expect(201)).body.token as string;
            const root = await login('root', 'rootpass1');
            await request(cli.app).post(`${V1}/groups`).set(bearer(root)).send({ name: 'watchers', permissions: ['admin:access', 'events:read'] }).expect(201);
            await request(cli.app).post(`${V1}/users`).set(bearer(root)).send({ name: 'ann', email: 'a@x.io', password: 'annpass123', groups: ['users', 'watchers'] }).expect(201);
            const ann = await login('ann', 'annpass123');
            const ticket = async () => (await request(cli.app).post(`${V1}/sessions/ws-ticket`).set(bearer(ann)).expect(201)).body.ticket as string;
            const v2 = await open(port, `/ws/v2/qcli/events?ticket=${await ticket()}`);
            v2.send({ op: 'subscribe', id: 'all', patterns: ['*'] });
            const v1 = await open(port, `/ws/qcli/events?ticket=${await ticket()}`);
            await waitFor(() => v2.messages.some((m) => m.op === 'subscribed'));
            if (how === 'the HTTP route') await request(cli.app).post(`${V1}/events/publish`).set(bearer(root)).send({ type: 'demo:ping', data: { note: 'http' } }).expect(201);
            else expect((await runCommand(cli, `events publish demo:ping --data ${JSON.stringify(JSON.stringify({ note: 'http' }))}`, root)).exitCode).toBe(0);
            await waitFor(() => v2.messages.filter((m) => m.op === 'event').length >= 1 && v1.messages.some((m) => m.type === 'demo:ping'));
            expect(v2.messages.find((m) => m.op === 'event').event.data).toEqual({ note: 'http' });
            const history = await request(cli.app).get(`${V1}/events/history?type=demo:ping`).set(bearer(ann)).expect(200);
            expect(history.body.items.map((e: { data: unknown }) => e.data)).toEqual([{ note: 'http' }]);
            v1.ws.close();
            v2.ws.close();
        } finally {
            users.dispose();
            await stop(cli, server);
        }
    });
});

describe('the socket namespace', () => {
    it('an unknown path under /ws/v<n>/qcli/ or /ws/qcli/ is refused at once with 404; other paths are left alone; capabilities list the events protocols', async () => {
        const cli = createCliServer({});
        const { server, port } = await listen(cli);
        try {
            expect(await refused(open(port, '/ws/v2/qcli/nothing'))).toBe(404);
            expect(await refused(open(port, '/ws/v9/qcli/events'))).toBe(404);
            expect(await refused(open(port, '/ws/qcli/typo'))).toBe(404);
            (await open(port, '/ws/qcli/events')).ws.close();
            // outside the prefixes the host's own handlers may serve it: here nobody does, so the upgrade is not answered by the server
            // outside the prefixes the host's own upgrade handler gets the request
            const hostSaw: string[] = [];
            server.on('upgrade', (req, socket) => {
                if (req.url === '/ws/elsewhere') {
                    hostSaw.push(req.url);
                    socket.destroy();
                }
            });
            void open(port, '/ws/elsewhere').catch(() => undefined);
            await sleep(200);
            expect(hostSaw).toEqual(['/ws/elsewhere']);
            const caps = await request(cli.app).get('/api/v1/qcli/capabilities').expect(200);
            expect(caps.body.sockets).toEqual({ events: [1, 2] });
        } finally {
            await stop(cli, server);
        }
    });
});
