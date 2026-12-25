/** A socket whose principal cannot be resolved any more is closed at once (contract 21.1), also when the change was made on another copy. */
import { describe, it, expect } from 'vitest';
import http from 'http';
import request from 'supertest';
import { WebSocket } from 'ws';
import { AddressInfo } from 'net';
import { createCliServer } from '../create-cli-server';
import { CliUsersBuilder, InMemoryApiTokenStore, InMemoryUserStore } from '../../plugins/users/index';

const V1 = '/api/v1/qcli';
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup() {
    const cli = createCliServer({});
    // The raw store: a write straight on it is what another copy's change looks like (no local event)
    const rawStore = new InMemoryUserStore();
    const rawTokens = new InMemoryApiTokenStore();
    const users = new CliUsersBuilder().setUserStore(rawStore).setApiTokenStore(rawTokens).setDefaultAdminPassword('rootpass1').setIpRateLimit(10_000).build();
    await users.ready;
    cli.mountPlugin(users);
    const server = http.createServer(cli.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cli.eventSocketManager.attach(server);
    const port = (server.address() as AddressInfo).port;
    const login = async (u: string, p: string) => (await request(cli.app).post(`${V1}/sessions`).send({ username: u, password: p }).expect(201)).body.token as string;
    const root = await login('root', 'rootpass1');
    const created = await request(cli.app).post(`${V1}/users`).set(bearer(root)).send({ name: 'reader', email: 'r@x.io', password: 'readerpass', groups: ['users'] }).expect(201);
    const reader = await login('reader', 'readerpass');
    const connect = async (token: string) => {
        const ticket = (await request(cli.app).post(`${V1}/sessions/ws-ticket`).set(bearer(token)).expect(201)).body.ticket as string;
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v2/qcli/events?ticket=${ticket}`);
        const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
        await new Promise<void>((r) => ws.on('open', () => r()));
        return { ws, closed };
    };
    const stop = async () => {
        users.dispose();
        cli.eventSocketManager.dispose();
        await new Promise<void>((r) => server.close(() => r()));
    };
    return { cli, users, rawStore, rawTokens, root, reader, userId: created.body.id as string, connect, stop };
}

describe('sockets of a principal that is gone', () => {
    it('disabling the user closes their socket with 4401 at once, not at the next sweep', async () => {
        const t = await setup();
        try {
            const c = await t.connect(t.reader);
            await request(t.cli.app).put(`${V1}/users/reader`).set(bearer(t.root)).send({ disabled: true }).expect(200);
            expect(await Promise.race([c.closed, sleep(2000).then(() => 'open')])).toBe(4401);
        } finally {
            await t.stop();
        }
    });

    it('a change made on another copy (the store changed, the users event arrives on the bus) closes it too', async () => {
        const t = await setup();
        try {
            const c = await t.connect(t.reader);
            // The other copy wrote the store; this copy only gets the event
            await t.rawStore.updateUser(t.userId, { disabled: true });
            await t.cli.eventBus.publish('user:updated', { userId: t.userId, username: 'reader' });
            expect(await Promise.race([c.closed, sleep(2000).then(() => 'open')])).toBe(4401);
        } finally {
            await t.stop();
        }
    });

    it('an API token socket: the token revoked on another copy closes it with 4401 when the users event arrives', async () => {
        const t = await setup();
        try {
            const created = await request(t.cli.app).post(`${V1}/tokens`).set(bearer(t.reader)).send({ name: 'ci' }).expect(201);
            const c = await t.connect(created.body.token);
            await t.rawTokens.deleteToken(created.body.apiToken.id);
            await t.cli.eventBus.publish('token:revoked', { userId: t.userId, tokenId: created.body.apiToken.id });
            expect(await Promise.race([c.closed, sleep(2000).then(() => 'open')])).toBe(4401);
        } finally {
            await t.stop();
        }
    });

    it('revalidations of one socket run one at a time and the newest answer wins', async () => {
        const t = await setup();
        try {
            await t.connect(t.reader);
            const serverAuth = t.users.serverAuth as unknown as { revalidate(ctx: any, req?: any): Promise<any> };
            const real = serverAuth.revalidate.bind(serverAuth);
            let running = 0;
            let overlap = false;
            const answers = [{ permissions: ['old:perm'], delay: 80 }, { permissions: ['new:perm'], delay: 0 }];
            serverAuth.revalidate = async (ctx) => {
                running++;
                if (running > 1) overlap = true;
                const a = answers.shift() ?? { permissions: ['new:perm'], delay: 0 };
                await sleep(a.delay);
                running--;
                return { ...(await real(ctx)), permissions: a.permissions };
            };
            await Promise.all([t.cli.eventSocketManager.principalChanged(), t.cli.eventSocketManager.principalChanged()]);
            const metas = [...((t.cli.eventSocketManager as any)._clientMeta as Map<unknown, { auth?: { permissions: string[] } }>).values()];
            expect(overlap).toBe(false);
            expect(metas.map((m) => m.auth?.permissions)).toEqual([['new:perm']]);
        } finally {
            await t.stop();
        }
    });
});
