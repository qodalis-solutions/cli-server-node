/**
 * The users plugin's `serverAccessPermission`: a signed-in account without it is refused on every route and
 * socket the gate protects (403 `server_access`), except the self-service routes.
 * Contract: web-cli/docs/superpowers/specs/2026-12-24-server-access-permission-design.md
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import request from 'supertest';
import { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliEchoCommandProcessor } from '../../demo/src/processors/cli-echo-command-processor';
import { CliUsersBuilder, UsersPluginResult } from '../../plugins/users/index';
import { CliAdminBuilder, CliAdminPluginResult } from '../../plugins/admin/index';
import { CliIdentityBuilder } from '../../plugins/identity/index';
import { BASE, ROOT_PASS, auth, login } from './users-test-helpers';

const REFUSED = { error: 'forbidden: this account cannot use this server', code: 'server_access' };
const PERMISSION = 'store:access';

interface Harness {
    cli: CliServerResult;
    users: UsersPluginResult;
    admin: CliAdminPluginResult;
    server: http.Server;
    port: number;
    root: string;
    /** Signed-in sessions: `member` holds the permission, `nobody` has a group without it, `bare` has no group. */
    tokens: Record<'member' | 'nobody' | 'bare', string>;
}

let current: Harness | undefined;

interface StartOptions {
    users?: (b: CliUsersBuilder) => void;
    admin?: (b: CliAdminBuilder) => void;
    plugin?: Record<string, unknown>;
    /** The host signs users in: no root, no sessions. */
    external?: boolean;
}

async function start(option: string | null = PERMISSION, withIdentity = false, opts: StartOptions = {}): Promise<Harness> {
    const cli = createCliServer({ mcp: true, enableShell: true, shell: { sessionCheckIntervalMs: 50 }, configure: (b) => b.addProcessor(new CliEchoCommandProcessor()) });
    const builder = new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setMinPasswordLength(4);
    if (option !== null) builder.setServerAccessPermission(option);
    opts.users?.(builder);
    const users = builder.build(cli.eventBus);
    await users.ready;
    const adminBuilder = new CliAdminBuilder().setCredentials('a', 'b').setJwtSecret('s').setAuthProvider(users.serverAuth);
    opts.admin?.(adminBuilder);
    const admin = adminBuilder.build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
    admin.logBuffer.restoreConsole();
    cli.mountPlugin(admin);
    cli.mountPlugin(users);
    if (opts.plugin) cli.mountPlugin(opts.plugin as never);
    if (withIdentity) cli.mountPlugin(new CliIdentityBuilder().setSecret('x'.repeat(40)).useEventBus(cli.eventBus).build(users));
    const server = http.createServer(cli.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cli.eventSocketManager.attach(server);
    cli.logSocketManager.attach(server);

    if (!opts.external) await users.groupStore.createGroup({ name: 'members', permissions: [PERMISSION, 'commands:execute', 'jobs:read', 'shell:execute', 'logs:read'] });
    if (!opts.external) await users.groupStore.createGroup({ name: 'others', permissions: ['commands:execute', 'jobs:read', 'shell:execute', 'logs:read'] });
    if (opts.external) {
        current = { cli, users, admin, server, port: (server.address() as AddressInfo).port, root: '', tokens: {} as Harness['tokens'] };
        return current;
    }
    const root = (await login(cli.app, 'root', ROOT_PASS)).token;
    const make = async (name: string, groups: string[]) => {
        const created = await request(cli.app).post(`${BASE}/users`).set(auth(root)).send({ name, password: 'pass1234', email: `${name}@x.io`, groups });
        expect(created.status).toBe(201);
        return (await login(cli.app, name, 'pass1234')).token;
    };
    const tokens = { member: await make('member', ['members']), nobody: await make('nobody', ['others']), bare: await make('bare', []) };
    current = { cli, users, admin, server, port: (server.address() as AddressInfo).port, root, tokens };
    return current;
}

afterEach(async () => {
    const h = current;
    current = undefined;
    if (!h) return;
    h.cli.eventSocketManager.dispose();
    h.cli.logSocketManager.dispose();
    h.admin.dispose();
    h.users.dispose();
    h.server.closeAllConnections?.();
    await new Promise<void>((r) => h.server.close(() => r()));
});

const mcpCall = (h: Harness, token: string) =>
    request(h.cli.app)
        .post('/api/qcli/mcp')
        .set(auth(token))
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));

const probes = (h: Harness, token: string): Array<[string, () => request.Test]> => [
    ['GET /commands', () => request(h.cli.app).get(`${BASE}/commands`).set(auth(token))],
    ['GET /permissions', () => request(h.cli.app).get(`${BASE}/permissions`).set(auth(token))],
    ['GET /groups', () => request(h.cli.app).get(`${BASE}/groups`).set(auth(token))],
    ['GET /sessions/current', () => request(h.cli.app).get(`${BASE}/sessions/current`).set(auth(token))],
    ['POST /sessions/ws-ticket', () => request(h.cli.app).post(`${BASE}/sessions/ws-ticket`).set(auth(token))],
    ['POST /execute', () => request(h.cli.app).post(`${BASE}/execute`).set(auth(token)).send({ command: 'echo', value: 'hi', chainCommands: [], args: {}, rawCommand: 'echo hi' })],
    ['GET /jobs', () => request(h.cli.app).get(`${BASE}/jobs`).set(auth(token))],
    ['MCP', () => mcpCall(h, token)],
];

async function expectRefusedEverywhere(h: Harness, token: string): Promise<void> {
    for (const [name, call] of probes(h, token)) {
        const res = await call();
        expect(res.status, name).toBe(403);
        expect(res.body, name).toEqual(REFUSED);
    }
}

describe('serverAccessPermission unset', () => {
    it('changes nothing: an account without permissions reads what needs none, no field in auth/me', async () => {
        const h = await start(null);
        expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(h.tokens.bare))).status).toBe(200);
        expect((await request(h.cli.app).get(`${BASE}/permissions`).set(auth(h.tokens.bare))).status).toBe(200);
        const me = await request(h.cli.app).get(`${BASE}/auth/me`).set(auth(h.root));
        expect(me.status).toBe(200);
        expect(me.body).not.toHaveProperty('serverAccess');
    });
});

describe('serverAccessPermission set', () => {
    it('refuses a signed-in account without the permission on every route', async () => {
        const h = await start();
        await expectRefusedEverywhere(h, h.tokens.nobody);
        await expectRefusedEverywhere(h, h.tokens.bare);
    });

    it('does not touch an account with the permission, nor root (`*`)', async () => {
        const h = await start();
        for (const token of [h.tokens.member, h.root]) {
            expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(token))).status).toBe(200);
            expect((await request(h.cli.app).get(`${BASE}/permissions`).set(auth(token))).status).toBe(200);
            expect((await request(h.cli.app).get(`${BASE}/sessions/current`).set(auth(token))).status).toBe(200);
        }
    });

    it('a member of `admin` is unaffected', async () => {
        const h = await start();
        const created = await request(h.cli.app).post(`${BASE}/users`).set(auth(h.root)).send({ name: 'boss', password: 'pass1234', email: 'boss@x.io', groups: ['admin'] });
        expect(created.status).toBe(201);
        const boss = (await login(h.cli.app, 'boss', 'pass1234')).token;
        expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(boss))).status).toBe(200);
    });

    it('public routes and anonymous callers keep their answers (401 stays 401)', async () => {
        const h = await start();
        expect((await request(h.cli.app).get(`${BASE}/commands`)).status).toBe(401);
        expect((await request(h.cli.app).get(`${BASE}/version`)).status).toBe(200);
        // version and capabilities are public GETs: no sign-in, so no check, signed in or not
        expect((await request(h.cli.app).get(`${BASE}/capabilities`).set(auth(h.tokens.bare))).status).toBe(200);
        expect((await request(h.cli.app).post(`${BASE}/sessions`).send({ username: 'bare', password: 'pass1234' })).status).toBe(201);
    });

    it('an API token of such a user is refused the same way, and works for a member', async () => {
        const h = await start();
        const tokenOf = async (session: string) => {
            const res = await request(h.cli.app).post(`${BASE}/tokens`).set(auth(session)).send({ name: 't' });
            expect(res.status).toBe(201);
            return res.body.token as string;
        };
        await expectRefusedEverywhere(h, await tokenOf(h.tokens.nobody));
        expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(await tokenOf(h.tokens.member)))).status).toBe(200);
    });

    it('lets the self-service routes through: sign-out, own password, own tokens, auth/me', async () => {
        const h = await start();
        const t = h.tokens.nobody;
        const me = await request(h.cli.app).get(`${BASE}/auth/me`).set(auth(t));
        expect(me.status).toBe(200);
        expect(me.body).toMatchObject({ username: 'nobody', serverAccess: false });

        const created = await request(h.cli.app).post(`${BASE}/tokens`).set(auth(t)).send({ name: 'mine' });
        expect(created.status).toBe(201);
        expect((await request(h.cli.app).get(`${BASE}/tokens`).set(auth(t))).status).toBe(200);
        expect((await request(h.cli.app).delete(`${BASE}/tokens/${created.body.apiToken.id}`).set(auth(t))).status).toBe(204);

        const id = (await request(h.cli.app).get(`${BASE}/sessions/current`).set(auth(h.root))).body.user.id; // root, to find ids below
        expect(id).toBeTruthy();
        const nobody = (await request(h.cli.app).get(`${BASE}/users/nobody`).set(auth(h.root))).body.id;
        const pw = await request(h.cli.app).put(`${BASE}/users/${nobody}/password`).set(auth(t)).send({ currentPassword: 'pass1234', password: 'pass5678' });
        expect(pw.status).toBeLessThan(300);
        // Not the password of someone else: still refused (as today, by the controller)
        const other = (await request(h.cli.app).get(`${BASE}/users/bare`).set(auth(h.root))).body.id;
        expect((await request(h.cli.app).put(`${BASE}/users/${other}/password`).set(auth(t)).send({ currentPassword: 'x', password: 'pass5678' })).status).toBe(403);

        expect((await request(h.cli.app).delete(`${BASE}/sessions/current`).set(auth(t))).status).toBe(204);
        expect((await request(h.cli.app).get(`${BASE}/auth/me`).set(auth(t))).status).toBe(401);
    });

    it('auth/me answers serverAccess: true for a member, and a member without admin:access still gets 403 as today', async () => {
        const h = await start();
        expect((await request(h.cli.app).get(`${BASE}/auth/me`).set(auth(h.root))).body).toMatchObject({ username: 'root', serverAccess: true });
        const res = await request(h.cli.app).get(`${BASE}/auth/me`).set(auth(h.tokens.member));
        expect(res.status).toBe(403);
        expect(res.body.error).toContain('admin:access');
    });

    it('password change required still wins over the refusal', async () => {
        const h = await start();
        const created = await request(h.cli.app).post(`${BASE}/users`).set(auth(h.root)).send({ name: 'fresh', password: 'pass1234', email: 'f@x.io', groups: [] });
        expect(created.status).toBe(201);
        // An administrator's reset leaves a temporary password: the user must change it
        expect((await request(h.cli.app).put(`${BASE}/users/${created.body.id}/password`).set(auth(h.root)).send({ password: 'pass5678' })).status).toBeLessThan(300);
        const t = (await login(h.cli.app, 'fresh', 'pass5678')).token;
        for (const path of [`${BASE}/commands`, `${BASE}/groups`]) {
            const res = await request(h.cli.app).get(path).set(auth(t));
            expect(res.status).toBe(403);
            expect(res.body.error).toBe('password change required');
            expect(res.body.code).toBeUndefined();
        }
    });

    it('the setting can be changed at run time (users provider), and cleared', async () => {
        const h = await start(null);
        expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(h.tokens.bare))).status).toBe(200);
        const users = h.cli.builder.configRegistry.find('users')!;
        await users.update('serverAccess', { serverAccessPermission: PERMISSION }, undefined);
        expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(h.tokens.bare))).body).toEqual(REFUSED);
        await users.update('serverAccess', { serverAccessPermission: '' }, undefined);
        expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(h.tokens.bare))).status).toBe(200);
    });

    it('a route registered as self-service works, and still needs sign-in and its own permission', async () => {
        const h = await start();
        h.cli.builder.addSelfServiceRoute('GET', `${BASE}/zzz`);
        h.cli.builder.addSelfServiceRoute('GET', `${BASE}/deep/*`);
        const probe = (method: 'get' | 'post', path: string, token?: string) => {
            const r = request(h.cli.app)[method](`${BASE}${path}`);
            return token ? r.set(auth(token)) : r;
        };
        // (nothing serves these paths: a 404 is "through the gate")
        expect((await probe('get', '/zzz', h.tokens.bare)).status).toBe(404);
        expect((await probe('get', '/zzz')).status).toBe(401);
        expect((await probe('get', '/deep', h.tokens.bare)).status).toBe(404);
        expect((await probe('get', '/deep/a/b', h.tokens.bare)).status).toBe(404);
        // another method, another path, a sibling that only shares the prefix text
        expect((await probe('post', '/zzz', h.tokens.bare)).body).toEqual(REFUSED);
        expect((await probe('get', '/zzzz', h.tokens.bare)).body).toEqual(REFUSED);
        expect((await probe('get', '/deeper', h.tokens.bare)).body).toEqual(REFUSED);
        expect((await probe('get', '/jobs', h.tokens.bare)).body).toEqual(REFUSED);
    });

    it('a plugin declares its self-service routes under its own mount only', () => {
        const cli = createCliServer();
        const plugin = { prefix: '/api/v1/qcli/thing', router: (undefined as never), selfServiceRoutes: ['GET /api/v1/qcli/other/x'] };
        expect(() => cli.mountPlugin(plugin as never)).toThrow('invalid self-service route: GET /api/v1/qcli/other/x');
    });

    it('the identity plugin registers its signed-in routes as self-service, not the admin ones', async () => {
        const h = await start(PERMISSION, true);
        const t = h.tokens.nobody;
        const links = await request(h.cli.app).get(`${BASE}/identity/links`).set(auth(t));
        expect(links.status).toBe(200);
        expect((await request(h.cli.app).post(`${BASE}/identity/link-intents`).set(auth(t)).send({ provider: 'github' })).body.code).not.toBe('server_access');
        expect((await request(h.cli.app).delete(`${BASE}/identity/links/github`).set(auth(t))).body.code).not.toBe('server_access');
        const admin = await request(h.cli.app).get(`${BASE}/identity/users/${'x'}/links`).set(auth(t));
        expect(admin.status).toBe(403);
        expect(admin.body).toMatchObject(REFUSED);
    });

    describe('sockets', () => {
        // A ticket cannot be issued once access is refused (POST /sessions/ws-ticket is not self-service): it is issued
        // before the permission is set, so the socket checks themselves are reached
        async function ticket(h: Harness, token: string): Promise<string> {
            const res = await request(h.cli.app).post(`${BASE}/sessions/ws-ticket`).set(auth(token));
            expect(res.status).toBe(201);
            return res.body.ticket;
        }
        const upgrade = (h: Harness, path: string, t: string) =>
            new Promise<{ status?: number; code?: number; reason?: string }>((resolve) => {
                const ws = new WebSocket(`ws://127.0.0.1:${h.port}${path}?ticket=${t}`);
                ws.on('unexpected-response', (_q, res) => resolve({ status: res.statusCode }));
                ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
                ws.on('open', () => setTimeout(() => (ws.close(), resolve({ status: 101 })), 300));
                ws.on('error', () => undefined);
            });

        it('the events and logs upgrades are refused with HTTP 403 for an account without access', async () => {
            const h = await start(null);
            const tickets = new Map<string, string>();
            for (const path of ['events', 'logs']) {
                tickets.set(`${path}:nobody`, await ticket(h, h.tokens.nobody));
                tickets.set(`${path}:member`, await ticket(h, h.tokens.member));
            }
            h.users.authService.serverAccessPermission = PERMISSION;
            for (const path of ['events', 'logs']) {
                expect(await upgrade(h, `/ws/v1/qcli/${path}`, tickets.get(`${path}:nobody`)!), path).toEqual({ status: 403 });
                expect((await upgrade(h, `/ws/v1/qcli/${path}`, tickets.get(`${path}:member`)!)).status, path).toBe(101);
            }
        });

        it('the shell closes with 4403 for an account without access', async () => {
            const h = await start(null);
            const t = await ticket(h, h.tokens.nobody);
            h.users.authService.serverAccessPermission = PERMISSION;
            expect(await upgrade(h, '/ws/v1/qcli/shell', t)).toEqual({ code: 4403, reason: REFUSED.error });
        });

        it('an open shell is closed when the account loses access at run time', async () => {
            const h = await start(null);
            const t = await ticket(h, h.tokens.nobody);
            const closed = await new Promise<{ code: number; reason: string } | 'open'>((resolve) => {
                const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/v1/qcli/shell?ticket=${t}`);
                ws.on('open', () => setTimeout(() => (h.users.authService.serverAccessPermission = PERMISSION), 100));
                ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
                ws.on('error', () => undefined);
                setTimeout(() => (ws.close(), resolve('open')), 4000);
            });
            expect(closed).not.toBe('open');
            expect((closed as { code: number }).code).toBe(4401);
        });
    });

    describe('review amendments', () => {
        const withGroup = async (h: Harness, name: string, permissions: string[]) => {
            await h.users.groupStore.createGroup({ name: `g-${name}`, permissions });
            const created = await request(h.cli.app).post(`${BASE}/users`).set(auth(h.root)).send({ name, password: 'pass1234', email: `${name}@x.io`, groups: [`g-${name}`] });
            expect(created.status).toBe(201);
            return { id: created.body.id as string, token: (await login(h.cli.app, name, 'pass1234')).token };
        };

        it('R1: an account without access cannot reset another password or touch other tokens, whatever it may otherwise do', async () => {
            const h = await start();
            const power = await withGroup(h, 'power', ['users:update', 'users:read', 'tokens:read', 'tokens:revoke']);
            const victim = (await request(h.cli.app).get(`${BASE}/users/member`).set(auth(h.root))).body.id;
            for (const target of [victim, 'member']) {
                const res = await request(h.cli.app).put(`${BASE}/users/${target}/password`).set(auth(power.token)).send({ password: 'hacked12' });
                expect(res.body, target).toEqual(REFUSED);
            }
            // the victim's password is unchanged
            expect((await request(h.cli.app).post(`${BASE}/sessions`).send({ username: 'member', password: 'pass1234' })).status).toBe(201);
            const mine = await request(h.cli.app).put(`${BASE}/users/${power.id}/password`).set(auth(power.token)).send({ currentPassword: 'pass1234', password: 'pass5678' });
            expect(mine.status).toBeLessThan(300);

            const ownToken = await request(h.cli.app).post(`${BASE}/tokens`).set(auth(h.tokens.member)).send({ name: 'm' });
            const power2 = (await login(h.cli.app, 'power', 'pass5678')).token;
            expect((await request(h.cli.app).get(`${BASE}/tokens?all=true`).set(auth(power2))).body).toEqual(REFUSED);
            expect((await request(h.cli.app).get(`${BASE}/tokens`).set(auth(power2))).status).toBe(200);
            expect((await request(h.cli.app).delete(`${BASE}/tokens/${ownToken.body.apiToken.id}`).set(auth(power2))).body).toEqual(REFUSED);
            // a member with the same permissions still may (as today)
            const member = await withGroup(h, 'power2', ['users:update', 'tokens:read', 'tokens:revoke', PERMISSION]);
            expect((await request(h.cli.app).get(`${BASE}/tokens?all=true`).set(auth(member.token))).status).toBe(200);
        });

        it('R2: serverAccess on auth/me with the host signing users in (external mode)', async () => {
            const adapter = (req: { headers: Record<string, unknown> }) => {
                const id = req.headers['x-host-user'];
                const u = { id: String(id), name: String(id), email: `${id}@h.io`, groups: [], createdAt: 0, updatedAt: 0 };
                return id === 'alice' ? { user: u, isAdmin: true } : id === 'bob' ? { user: u } : null;
            };
            const h = await start(PERMISSION, false, { external: true, users: (b) => b.setAuthAdapter(adapter as never) });
            const bob = await request(h.cli.app).get(`${BASE}/auth/me`).set('X-Host-User', 'bob');
            expect(bob.status).toBe(200);
            expect(bob.body).toMatchObject({ username: 'bob', serverAccess: false });
            expect((await request(h.cli.app).get(`${BASE}/auth/me`).set('X-Host-User', 'alice')).body).toMatchObject({ username: 'alice', serverAccess: true });
            expect((await request(h.cli.app).get(`${BASE}/commands`).set('X-Host-User', 'bob')).body).toEqual(REFUSED);
        });

        it('R3: an unprotected server applies nothing and adds no field', async () => {
            const h = await start(PERMISSION, false, { users: (b) => b.setProtectServer(false) });
            expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(h.tokens.bare))).status).toBe(200);
            expect((await request(h.cli.app).get(`${BASE}/groups`).set(auth(h.tokens.bare))).status).toBe(200);
            expect((await request(h.cli.app).get(`${BASE}/auth/me`).set(auth(h.root))).body).not.toHaveProperty('serverAccess');
        });

        it('R4: on a public prefix an account without access is anonymous', async () => {
            const { Router } = await import('express');
            const handler = (req: { qcliServerAuth?: { userName: string } }, res: { json(b: unknown): void }) => res.json({ user: req.qcliServerAuth?.userName ?? null });
            const h = await start(PERMISSION, false, {
                plugin: { prefix: '/api/v1/qcli/pubx', router: Router(), assetRoutes: [{ prefix: '/api/pubx-assets', handler }], publicRoutes: ['GET /api/pubx-assets/*'] },
            });
            const read = (t?: string) => (t ? request(h.cli.app).get('/api/pubx-assets/a').set(auth(t)) : request(h.cli.app).get('/api/pubx-assets/a'));
            expect((await read(h.tokens.member)).body).toEqual({ user: 'member' });
            expect((await read(h.tokens.nobody)).body).toEqual({ user: null });
            expect((await read()).body).toEqual({ user: null });
        });

        it('R6: an open events socket is closed with 4401 when the account loses access', async () => {
            const h = await start(null);
            const t = (await request(h.cli.app).post(`${BASE}/sessions/ws-ticket`).set(auth(h.tokens.nobody))).body.ticket;
            for (const path of ['events', 'logs']) {
                const ticket = path === 'events' ? t : (await request(h.cli.app).post(`${BASE}/sessions/ws-ticket`).set(auth(h.tokens.nobody))).body.ticket;
                const closed = await new Promise<{ code: number; reason: string } | 'open'>((resolve) => {
                    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/v1/qcli/${path}?ticket=${ticket}`);
                    ws.on('open', () => setTimeout(() => (h.users.authService.serverAccessPermission = PERMISSION), 100));
                    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
                    ws.on('error', () => undefined);
                    setTimeout(() => (ws.close(), resolve('open')), 5000);
                });
                expect(closed, path).toEqual({ code: 4401, reason: 'permission removed' });
                h.users.authService.serverAccessPermission = undefined;
            }
        });

        it('R7: members of admin keep access whatever the permission is, and no one sets a permission they lack', async () => {
            const h = await start('nobody:holds:this');
            const boss = await request(h.cli.app).post(`${BASE}/users`).set(auth(h.root)).send({ name: 'boss', password: 'pass1234', email: 'b@x.io', groups: ['admin'] });
            expect(boss.status).toBe(201);
            const t = (await login(h.cli.app, 'boss', 'pass1234')).token;
            expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(t))).status).toBe(200);
            expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(h.tokens.member))).body).toEqual(REFUSED);

            const g = await withGroup(h, 'cfg', ['config:read', 'config:write', 'admin:access', PERMISSION]);
            const set = (value: string) => request(h.cli.app).patch(`${BASE}/config/users/serverAccess`).set(auth(g.token)).send({ changes: { serverAccessPermission: value } });
            h.users.authService.serverAccessPermission = PERMISSION;
            const refused = await set('other:permission');
            expect(refused.status).toBe(400);
            expect(refused.body.errors.serverAccessPermission).toBe('you do not hold this permission yourself');
            expect((await set(PERMISSION)).status).toBe(200);
            expect((await set('')).status).toBe(200);
        });

        it('R7: a member of admin keeps access when the admin group holds no permissions at all', async () => {
            const h = await start('nobody:holds:this');
            const created = await request(h.cli.app).post(`${BASE}/users`).set(auth(h.root)).send({ name: 'boss', password: 'pass1234', email: 'b@x.io', groups: ['admin'] });
            expect(created.status).toBe(201);
            const t = (await login(h.cli.app, 'boss', 'pass1234')).token;
            // the group no longer grants `*`: only the explicit rule can let the member in
            await h.users.groupStore.updateGroup('admin', { permissions: [] });
            expect((await h.users.groupStore.getGroup('admin'))?.permissions).toEqual([]);
            expect((await request(h.cli.app).get(`${BASE}/permissions`).set(auth(t))).status).toBe(200);
            expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(t))).status).toBe(200);
            expect((await request(h.cli.app).get(`${BASE}/commands`).set(auth(h.tokens.member))).body).toEqual(REFUSED);
            expect((await request(h.cli.app).get(`${BASE}/auth/me`).set(auth(h.tokens.nobody))).body).toMatchObject({ serverAccess: false });
        });

        it('R9: HEAD auth/me answers like GET', async () => {
            const h = await start();
            expect((await request(h.cli.app).head(`${BASE}/auth/me`).set(auth(h.root))).status).toBe(200);
        });

        it('R10: the Console is not embeddable by other sites; allowFraming adds origins', async () => {
            const h = await start();
            const res = await request(h.cli.app).get('/qcli/admin/theme.json');
            expect(res.headers['content-security-policy']).toBe("frame-ancestors 'self'");
            expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
            expect(() => new CliAdminBuilder().setAllowFraming(["https://x.com; script-src *"])).toThrow('invalid framing origin');
        });

        it('R10: allowFraming', async () => {
            const h = await start(PERMISSION, false, { admin: (b) => b.setAllowFraming(['https://portal.example.com/']) });
            const res = await request(h.cli.app).get('/qcli/admin/theme.json');
            expect(res.headers['content-security-policy']).toBe("frame-ancestors 'self' https://portal.example.com");
            expect(res.headers['x-frame-options']).toBeUndefined();
        });
    });
});
