/** Hosts and origins (contract 21.2): a server without sign-in answers only the hosts it knows; DNS rebinding is not "same origin". */
import { afterEach, describe, expect, it } from 'vitest';
import http from 'http';
import request from 'supertest';
import { WebSocket } from 'ws';
import { AddressInfo } from 'net';
import { createCliServer } from '../create-cli-server';
import { CliUsersBuilder } from '../../plugins/users/index';
import { hostnameOf, isLoopbackOrIpHost, parseAllowedHosts } from '../auth/allowed-hosts';

const saved = { ...process.env };
afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
});

const V1 = '/api/v1/qcli';

async function listen(cli: ReturnType<typeof createCliServer>) {
    const server = http.createServer(cli.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cli.eventSocketManager.attach(server);
    return { server, port: (server.address() as AddressInfo).port, stop: async () => { cli.eventSocketManager.dispose(); await new Promise<void>((r) => server.close(() => r())); } };
}
/** The status an upgrade ends with: 101 (open) or the refusal. */
const upgrade = (port: number, path: string, headers: Record<string, string>): Promise<number> =>
    new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
        ws.on('open', () => (ws.close(), resolve(101)));
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('error', () => undefined);
    });

describe('host names', () => {
    it('parse and classify', () => {
        expect(hostnameOf('Example.COM:8080')).toBe('example.com');
        expect(hostnameOf('https://app.example.com/x')).toBe('app.example.com');
        expect(hostnameOf('[::1]:8047')).toBe('::1');
        expect(['localhost', 'a.localhost', '127.0.0.1', '10.1.2.3', '::1'].every(isLoopbackOrIpHost)).toBe(true);
        expect(['example.com', 'localhost.evil.example', 'xlocalhost'].some(isLoopbackOrIpHost)).toBe(false);
        expect(parseAllowedHosts(['A.example.com:80'], 'b.example.com, *.c.example.com')).toEqual(['a.example.com', 'b.example.com', '*.c.example.com']);
    });
});

describe('a server without sign-in', () => {
    it('refuses a domain Host with 403 host_not_allowed; loopback names and IP literals pass', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const refused = await request(cli.app).get(`${V1}/version`).set('Host', 'evil.example:8047');
        expect(refused.status).toBe(403);
        expect(refused.body.code).toBe('host_not_allowed');
        for (const host of ['localhost:8047', 'app.localhost', '127.0.0.1:8047', '10.0.0.5', '[::1]:8047']) expect((await request(cli.app).get(`${V1}/version`).set('Host', host)).status, host).toBe(200);
    });

    it('allowedHosts, QCLI_ALLOWED_HOSTS and the host of an allowed origin admit a name (wildcards too)', async () => {
        process.env.QCLI_ALLOWED_HOSTS = 'env.example, *.wild.example';
        const cli = createCliServer({ allowAnonymousAdmin: true, allowedHosts: ['opt.example'], allowedOrigins: ['https://origin.example'] });
        for (const host of ['opt.example', 'env.example:80', 'a.wild.example', 'ORIGIN.example']) expect((await request(cli.app).get(`${V1}/version`).set('Host', host)).status, host).toBe(200);
        for (const host of ['wild.example', 'x.evil.example', 'opt.example.evil']) expect((await request(cli.app).get(`${V1}/version`).set('Host', host)).status, host).toBe(403);
    });

    it('* accepts every name, for a deployment that chose to', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true, allowedHosts: ['*'] });
        expect((await request(cli.app).get(`${V1}/version`).set('Host', 'anything.example')).status).toBe(200);
    });

    it('a DNS-rebinding page is not same origin: its upgrade is refused (403) whatever its Origin says; localhost and IPs open', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const { port, stop } = await listen(cli);
        try {
            expect(await upgrade(port, '/ws/v2/qcli/events', { Host: `evil.example:${port}`, Origin: `http://evil.example:${port}` })).toBe(403);
            expect(await upgrade(port, '/ws/v2/qcli/events', { Host: `evil.example:${port}` })).toBe(403);
            expect(await upgrade(port, '/ws/v2/qcli/events', {})).toBe(101);
            expect(await upgrade(port, '/ws/v2/qcli/events', { Origin: `http://127.0.0.1:${port}` })).toBe(101);
            expect(await upgrade(port, '/ws/v2/qcli/events', { Host: `localhost:${port}`, Origin: `http://localhost:${port}` })).toBe(101);
        } finally {
            await stop();
        }
    });

    it('the Origin of a listed host is own origin; an unlisted one that matches the Host header is not', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true, allowedHosts: ['console.example'] });
        const { port, stop } = await listen(cli);
        try {
            expect(await upgrade(port, '/ws/v2/qcli/events', { Host: `console.example:${port}`, Origin: `http://console.example:${port}` })).toBe(101);
            expect(await upgrade(port, '/ws/v2/qcli/events', { Host: `other.example:${port}`, Origin: `http://other.example:${port}` })).toBe(403);
        } finally {
            await stop();
        }
    });
});

describe('a server with sign-in', () => {
    it('is not affected: any Host answers (a rebinding page has no session)', async () => {
        const cli = createCliServer({});
        const users = new CliUsersBuilder().setDefaultAdminPassword('rootpass1').setIpRateLimit(10_000).build();
        await users.ready;
        cli.mountPlugin(users);
        const res = await request(cli.app).get(`${V1}/version`).set('Host', 'evil.example');
        expect(res.status).not.toBe(403);
        users.dispose();
    });
});
