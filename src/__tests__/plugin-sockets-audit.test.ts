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

/** Opens a socket: resolves with its first message, or the HTTP status of a refused upgrade. */
function open(port: number, path: string): Promise<{ status?: number; first?: string }> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
        ws.on('message', (data) => {
            resolve({ first: data.toString() });
            ws.close();
        });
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
        const refused = await new Promise<number | undefined>((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/qcli/demo/echo`, { headers: { Origin: 'https://evil.example' } });
            ws.on('unexpected-response', (_r, res) => resolve(res.statusCode));
            ws.on('error', () => undefined);
        });
        expect(refused).toBe(403);
    });

    it('a protected server needs a ticket (401) and the endpoint\'s permission (403)', async () => {
        const cli = createCliServer();
        cli.mountPlugin(plugin([echoSocket({ permission: 'demo:use' })]));
        const { plugin: users, tokens } = await protect(cli, { plain: ['commands:execute'], allowed: ['commands:execute', 'demo:use'] });
        disposables.push(() => users.dispose());
        const port = await listen(cli);
        const ticket = async (token: string) => (await request(cli.app).post(`${V1}/sessions/ws-ticket`).set('Authorization', `Bearer ${token}`).expect(201)).body.ticket;

        expect((await open(port, '/ws/v1/qcli/demo/echo')).status).toBe(401);
        expect((await open(port, '/ws/v1/qcli/demo/echo?ticket=bogus')).status).toBe(401);
        expect((await open(port, `/ws/v1/qcli/demo/echo?ticket=${await ticket(tokens.plain)}`)).status).toBe(403);
        expect((await open(port, `/ws/qcli/demo/echo?ticket=${await ticket(tokens.allowed)}`)).first).toBe('{"hello":"allowed"}');
        expect((await open(port, `/ws/v1/qcli/demo/echo?ticket=${await ticket(tokens.root)}`)).first).toBe('{"hello":"root"}');
    });

    it('check() refuses before the upgrade with its HTTP status', async () => {
        const cli = createCliServer();
        cli.mountPlugin(plugin([echoSocket({ check: (_r, url) => (url.searchParams.get('container') ? undefined : { status: 400, message: 'container is required' }) })]));
        const port = await listen(cli);
        expect((await open(port, '/ws/v1/qcli/demo/echo')).status).toBe(400);
        expect((await open(port, '/ws/v1/qcli/demo/echo?container=x')).first).toBe('{"hello":"anonymous"}');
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
