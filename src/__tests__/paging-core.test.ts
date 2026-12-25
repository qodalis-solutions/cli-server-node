/** Paging of the core lists: fs/ls, commands, notifications, ws clients. */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { InMemoryFileStorageProvider } from '@qodalis/cli-server-plugin-filesystem';
import { createFilesystemRouter } from '../controllers/filesystem-controller';
import { createWsClientsController } from '../../plugins/admin/controllers/ws-clients-controller';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { expectPaged } from './paging-checks';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
});
const server = (options: Parameters<typeof createCliServer>[0] = {}): CliServerResult => {
    const cli = createCliServer(options);
    cleanups.push(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    return cli;
};

describe('fs/ls', () => {
    it('pages with a name filter, directories first; without page the entries as before', async () => {
        const provider = new InMemoryFileStorageProvider();
        const app = express();
        app.use(express.json());
        app.use('/fs', createFilesystemRouter(provider));
        for (const d of ['zeta', 'alpha', 'mid']) await provider.mkdir(`/${d}`);
        for (const f of ['b.txt', 'a.txt', 'c.log', 'd.txt', 'e.txt']) await provider.writeFile(`/${f}`, 'x');
        await expectPaged({ app, url: '/fs/ls?path=/', total: 8, idOf: (e) => e.name, compat: (body) => expect(body.entries.map((e: any) => e.name).sort()).toEqual(['a.txt', 'alpha', 'b.txt', 'c.log', 'd.txt', 'e.txt', 'mid', 'zeta']) });
        const all = (await request(app).get('/fs/ls?path=/&page=1&size=100')).body.items.map((e: any) => `${e.type[0]}:${e.name}`);
        expect(all).toEqual(['d:alpha', 'd:mid', 'd:zeta', 'f:a.txt', 'f:b.txt', 'f:c.log', 'f:d.txt', 'f:e.txt']);
        // the filter runs before paging, and also without paging
        await expectPaged({ app, url: '/fs/ls?path=/&q=TXT', total: 4, idOf: (e) => e.name, compat: (body) => expect(body.entries).toHaveLength(4) });
        expect((await request(app).get('/fs/ls?path=/&q=nothing&page=1')).body).toEqual({ items: [], total: 0 });
    });
});

describe('ws clients', () => {
    it('pages newest connection first with a text filter; without page the array', async () => {
        const clients = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, connectedAt: `2026-12-15T10:0${i}:00Z`, remoteAddress: i % 2 ? '10.0.0.1' : '10.0.0.2', type: i < 3 ? 'events' : 'shell' }));
        const app = express();
        app.use('/ws/clients', createWsClientsController({ getClients: () => clients }));
        await expectPaged({ app, url: '/ws/clients', total: 5, idOf: (c) => c.id, compat: (body) => expect(body).toHaveLength(5) });
        expect((await request(app).get('/ws/clients?page=1&size=5')).body.items.map((c: any) => c.id)).toEqual(['c4', 'c3', 'c2', 'c1', 'c0']);
        await expectPaged({ app, url: '/ws/clients?q=shell', total: 2, idOf: (c) => c.id, compat: (body) => expect(body).toHaveLength(2) });
    });
});

describe('commands', () => {
    it('pages by name with q over name, description and aliases; without page the array', async () => {
        const cli = server();
        for (const [command, description, aliases] of [['zebra', 'Stripes', ['zz']], ['apple', 'Fruit', []], ['mango', 'Tropical fruit', ['mg']], ['kiwi', 'Green', []], ['plum', 'Purple', []]] as const) {
            cli.builder.addProcessor({ command, description, aliases: [...aliases], version: '1.0.0', author: { name: 't', email: 't@example.com' }, handleAsync: async () => 'ok' } as never);
        }
        const url = '/api/v1/qcli/commands';
        const total = (await request(cli.app).get(`${url}?page=1&size=100`)).body.total;
        await expectPaged({ app: cli.app, url, total, idOf: (c) => c.command, compat: (body) => expect(Array.isArray(body) && body.length === total).toBe(true) });
        const names = (await request(cli.app).get(`${url}?page=1&size=100`)).body.items.map((c: any) => c.command);
        expect(names).toEqual([...names].sort());
        const fruit = await request(cli.app).get(`${url}?page=1&q=fruit`);
        expect(fruit.body.items.map((c: any) => c.command)).toEqual(['apple', 'mango']);
        expect((await request(cli.app).get(`${url}?page=1&q=ZZ`)).body.items.map((c: any) => c.command)).toEqual(['zebra']);
        // q also matches the module name and the required permissions
        cli.builder.addProcessor({ command: 'secretcmd', description: 'x', version: '1.0.0', author: { name: 't', email: 't@example.com' }, requiredPermissions: ['vault:read'], module: 'Vault Tools', handleAsync: async () => 'ok' } as never);
        expect((await request(cli.app).get(`${url}?page=1&q=VAULT:`)).body.items.map((c: any) => c.command)).toEqual(['secretcmd']);
        const moduleOf = (await request(cli.app).get(`${url}?page=1&size=100`)).body.items.find((c: any) => c.command === 'secretcmd');
        expect(moduleOf?.module).toBe('Vault Tools');
        if (moduleOf) expect((await request(cli.app).get(`${url}?page=1&size=100&q=${encodeURIComponent(moduleOf.module.toUpperCase())}`)).body.items.map((c: any) => c.command)).toContain(moduleOf.command);
        expect((await request(cli.app).get(`${url}?q=kiwi`)).body.map((c: any) => c.command)).toEqual(['kiwi']);
    });
});

describe('notifications', () => {
    it('pages newest first with unread and severity filters and the unreadCount of everything visible; without page the list as before', async () => {
        const cli = server();
        const note = (key: string, severity: 'info' | 'warning' | 'error') => cli.notifications.notify({ key, kind: 'test', severity, title: `About ${key}`, message: 'Details' });
        const first = note('n0', 'info');
        for (let i = 1; i < 5; i++) note(`n${i}`, i % 2 ? 'error' : 'warning');
        cli.notifications.markRead({ userId: undefined, can: () => true } as never, first.id);
        const url = '/api/v1/qcli/notifications';
        const all = (await request(cli.app).get(`${url}?page=1&size=100`)).body;
        expect([all.total, all.items.length, typeof all.unreadCount]).toEqual([all.total, all.items.length, 'number']);
        await expectPaged({ app: cli.app, url, total: all.total, idOf: (n) => n.id, compat: (body) => expect([Array.isArray(body.items), typeof body.unreadCount, body.total]).toEqual([true, 'number', undefined]) });
        const errors = await expectPagedCount(cli, `${url}?severity=error`);
        expect(errors).toBeGreaterThanOrEqual(2);
        expect((await request(cli.app).get(`${url}?page=1&severity=nope`)).status).toBe(400);
        // the unread count does not shrink with the filter
        const filtered = (await request(cli.app).get(`${url}?page=1&severity=error`)).body;
        expect(filtered.unreadCount).toBe(all.unreadCount);
    });
});

async function expectPagedCount(cli: CliServerResult, url: string): Promise<number> {
    const total = (await request(cli.app).get(`${url}&page=1&size=100`)).body.total as number;
    await expectPaged({ app: cli.app, url, total, idOf: (n) => n.id });
    return total;
}

describe('/ws/clients needs events:admin', () => {
    it('a session without it gets 403, one with it (or the static admin) the list', async () => {
        const mk = (permissions?: string[]) => {
            const app = express();
            app.use((req, _res, next) => {
                if (permissions) (req as any).user = { username: 'u', permissions };
                next();
            });
            app.use('/ws/clients', createWsClientsController({ getClients: () => [{ id: 'c1', connectedAt: '2026-01-01T00:00:00Z', remoteAddress: '1.2.3.4', type: 'events' }] }));
            return app;
        };
        expect((await request(mk(['admin:access'])).get('/ws/clients')).status).toBe(403);
        expect((await request(mk(['events:admin'])).get('/ws/clients')).status).toBe(200);
        expect((await request(mk()).get('/ws/clients')).status).toBe(200);
    });
});
