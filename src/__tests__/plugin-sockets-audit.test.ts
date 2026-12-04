/**
 * Core support for plugins that serve WebSockets and record audit entries: `MountablePlugin.sockets` (the versioned
 * and the unversioned path, origin and ticket checks, a permission, a pre-upgrade refusal, plugins mounted late from
 * the loader) and `CliPluginContext.audit` (the server's audit sink, a no-op without one).
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import { AddressInfo } from 'net';
import { Router } from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WebSocket } from 'ws';
import type { AuditEntry, CliPluginContext, CliPluginSocket, ICliAuditStore } from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult, type MountablePlugin } from '../create-cli-server';
import { protect } from './command-test-helpers';

const V1 = '/api/v1/qcli';

class MemoryAuditStore implements ICliAuditStore {
    entries: AuditEntry[] = [];
    async log(entry: AuditEntry): Promise<void> {
        this.entries.unshift(entry);
    }
    async getEntries(): Promise<AuditEntry[]> {
        return this.entries;
    }
    async clear(): Promise<void> {
        this.entries = [];
    }
}
const disposables: Array<() => unknown> = [];
const dataDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'qcli-sockets-'));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
};
afterEach(async () => {
    while (disposables.length) await disposables.pop()!();
});

async function listen(cli: CliServerResult): Promise<number> {
    const server = http.createServer(cli.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cli.eventSocketManager.attach(server);
    disposables.push(async () => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
    });
    return (server.address() as AddressInfo).port;
}

/** Opens a socket: resolves with its first message, or the code and reason it was closed with; an upgrade refused with an HTTP status gives `status`. */
function open(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status?: number; first?: string; code?: number; reason?: string }> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
        ws.on('message', (data) => {
            resolve({ first: data.toString() });
            ws.close();
        });
        ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
        ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode }));
        ws.on('error', () => undefined);
    });
}

const echoSocket = (extra: Partial<CliPluginSocket> = {}): CliPluginSocket => ({
    path: '/ws/v1/qcli/demo/echo',
    handle: (ws, _req, auth) => {
        (ws as WebSocket).send(JSON.stringify({ hello: (auth as { userName?: string } | undefined)?.userName ?? 'anonymous' }));
    },
    ...extra,
});

const plugin = (sockets: CliPluginSocket[]): MountablePlugin => ({ prefix: `${V1}/demo`, router: Router(), sockets });

describe('plugin sockets', () => {
    it('serves the versioned and the unversioned path; other paths are left alone', async () => {
        const cli = createCliServer();
        cli.mountPlugin(plugin([echoSocket()]));
        const port = await listen(cli);
        expect((await open(port, '/ws/v1/qcli/demo/echo')).first).toBe('{"hello":"anonymous"}');
        expect((await open(port, '/ws/qcli/demo/echo')).first).toBe('{"hello":"anonymous"}');
    });

    it('refuses a foreign origin like the server\'s own sockets (403)', async () => {
        const cli = createCliServer({ allowedOrigins: ['https://console.example'] });
        cli.mountPlugin(plugin([echoSocket()]));
        const port = await listen(cli);
        expect((await open(port, '/ws/v1/qcli/demo/echo', { Origin: 'https://evil.example' })).status).toBe(403);
        expect((await open(port, '/ws/v1/qcli/demo/echo', { Origin: 'https://console.example' })).first).toBe('{"hello":"anonymous"}');
    });

    it('a protected server: a missing or bad ticket closes 4401 login required, a missing permission 4403 forbidden (the shell socket\'s codes, never an HTTP status)', async () => {
        const cli = createCliServer();
        cli.mountPlugin(plugin([echoSocket({ permission: 'demo:use' })]));
        const { plugin: users, tokens } = await protect(cli, { plain: ['commands:execute'], allowed: ['commands:execute', 'demo:use'] });
        disposables.push(() => users.dispose());
        const port = await listen(cli);
        const ticket = async (token: string) => (await request(cli.app).post(`${V1}/sessions/ws-ticket`).set('Authorization', `Bearer ${token}`).expect(201)).body.ticket;

        expect(await open(port, '/ws/v1/qcli/demo/echo')).toEqual({ code: 4401, reason: 'login required' });
        expect(await open(port, '/ws/v1/qcli/demo/echo?ticket=bogus')).toEqual({ code: 4401, reason: 'login required' });
        expect(await open(port, `/ws/v1/qcli/demo/echo?ticket=${await ticket(tokens.plain)}`)).toEqual({ code: 4403, reason: 'forbidden' });
        expect((await open(port, `/ws/qcli/demo/echo?ticket=${await ticket(tokens.allowed)}`)).first).toBe('{"hello":"allowed"}');
        expect((await open(port, `/ws/v1/qcli/demo/echo?ticket=${await ticket(tokens.root)}`)).first).toBe('{"hello":"root"}');
        // a ticket is single use
        const used = await ticket(tokens.allowed);
        expect((await open(port, `/ws/v1/qcli/demo/echo?ticket=${used}`)).first).toBe('{"hello":"allowed"}');
        expect(await open(port, `/ws/v1/qcli/demo/echo?ticket=${used}`)).toEqual({ code: 4401, reason: 'login required' });
    });

    it('a session ends with 4401 permission removed when its user loses the socket\'s permission (re-checked, like the shell)', async () => {
        const cli = createCliServer();
        cli.mountPlugin(plugin([{ path: '/ws/v1/qcli/demo/hold', permission: 'demo:use', handle: () => undefined }]));
        const { plugin: users, tokens } = await protect(cli, { allowed: ['commands:execute', 'demo:use', 'groups:update'] });
        disposables.push(() => users.dispose());
        const port = await listen(cli);
        const ticket = (await request(cli.app).post(`${V1}/sessions/ws-ticket`).set('Authorization', `Bearer ${tokens.allowed}`).expect(201)).body.ticket;
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/qcli/demo/hold?ticket=${ticket}`);
        const closed = new Promise<{ code: number; reason: string }>((r) => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
        await new Promise((r) => ws.on('open', r));
        await new Promise((r) => setTimeout(r, 100));
        expect(ws.readyState).toBe(WebSocket.OPEN);
        // the group loses demo:use
        await request(cli.app).put(`${V1}/groups/alloweds`).set('Authorization', `Bearer ${tokens.root}`).send({ permissions: ['commands:execute'] }).expect(200);
        expect(await Promise.race([closed, new Promise<never>((_r, rej) => setTimeout(() => rej(new Error('still open')), 3000))])).toEqual({ code: 4401, reason: 'permission removed' });
    });

    it('a plugin cannot take the server\'s own socket paths (events, shell, logs; its unversioned path is theirs too)', () => {
        const cli = createCliServer();
        for (const name of ['events', 'shell', 'logs']) {
            expect(() => cli.mountPlugin(plugin([{ path: `/ws/v1/qcli/${name}`, handle: () => undefined }]))).toThrow(/belongs to the server/);
        }
    });

    it('the plugin refuses what is its own to refuse with a message and a normal close (a browser cannot read an upgrade status)', async () => {
        const cli = createCliServer();
        cli.mountPlugin(
            plugin([
                {
                    path: '/ws/v1/qcli/demo/refuse',
                    handle: (ws) => {
                        (ws as WebSocket).send(JSON.stringify({ type: 'error', message: 'nope' }));
                        (ws as WebSocket).close(1000, 'error');
                    },
                },
            ]),
        );
        const port = await listen(cli);
        expect((await open(port, '/ws/v1/qcli/demo/refuse')).first).toBe('{"type":"error","message":"nope"}');
    });

    it('a plugin loaded late (the loader) gets its sockets too, and context.audit reaches the server\'s audit sink', async () => {
        const store = new MemoryAuditStore();
        let context!: CliPluginContext;
        const cli = createCliServer({
            dataDir: dataDir(),
            configure: (b) => {
                b.setConfigAuditStore(store);
                b.addPlugin({
                    createPlugin: (ctx) => {
                        context = ctx;
                        return plugin([echoSocket()]);
                    },
                    plugin: { id: 'demo', package: '@acme/cli-server-plugin-demo' },
                });
            },
        });
        await cli.serverPlugins.ready();
        const port = await listen(cli);
        expect((await open(port, '/ws/v1/qcli/demo/echo')).first).toBe('{"hello":"anonymous"}');

        await context.audit({ event: 'demo.thing.done', username: 'ana', target: 'demo:x', properties: { a: 1 } });
        const entries: AuditEntry[] = await store.getEntries();
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ event: 'demo.thing.done', username: 'ana', target: 'demo:x', properties: { a: 1 } });
        expect(typeof entries[0].timestamp).toBe('number');
    });

    it('context.audit is a no-op without an audit log and never throws', async () => {
        let context!: CliPluginContext;
        const cli = createCliServer({
            dataDir: dataDir(),
            configure: (b) =>
                b.addPlugin({ createPlugin: (ctx) => void (context = ctx), plugin: { id: 'demo', package: '@acme/cli-server-plugin-demo' } }),
        });
        await cli.serverPlugins.ready();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
        await expect(context.audit({ event: 'x.y', username: 'u' })).resolves.toBeUndefined();
    });
});
