/** `redirectRoot` on a server the users plugin protects: `/` redirects without a session; with the setting off the host's own `/` answers. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createQdServer } from '../create-qd-server';
import { QdUsersBuilder } from '../../plugins/users/index';
import { QdAdminBuilder } from '../../plugins/admin/index';
import { BASE, ROOT_PASS, auth, login } from './users-test-helpers';

const disposables: Array<() => void> = [];
afterEach(() => {
    for (const d of disposables.splice(0)) d();
});

async function start(usersFirst: boolean) {
    const cli = createQdServer();
    const users = new QdUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setMinPasswordLength(4).build(cli.eventBus);
    await users.ready;
    const admin = new QdAdminBuilder().setCredentials('a', 'b').setJwtSecret('s').setAuthProvider(users.serverAuth).build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
    admin.logBuffer.restoreConsole();
    if (usersFirst) {
        cli.mountPlugin(users);
        cli.mountPlugin(admin);
    } else {
        cli.mountPlugin(admin);
        cli.mountPlugin(users);
    }
    cli.app.get('/', (_req, res) => void res.status(200).send('host home'));
    disposables.push(() => {
        admin.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    const root = (await login(cli.app, 'root', ROOT_PASS)).token;
    const set = (v: boolean) => request(cli.app).patch(`${BASE}/config/console/address`).set(auth(root)).send({ changes: { redirectRoot: v } }).expect(200);
    return { app: cli.app, set };
}

describe('redirectRoot on a protected server', () => {
    for (const usersFirst of [false, true]) {
        it(`on: an unauthenticated GET / and HEAD / answer 302 (users mounted ${usersFirst ? 'first' : 'last'}); off: the host's / answers`, async () => {
            const { app, set } = await start(usersFirst);
            await set(true);
            expect((await request(app).get('/').redirects(0).expect(302)).headers.location).toBe('/qd/admin/');
            await request(app).head('/?x=1').redirects(0).expect(302);
            await set(false);
            expect((await request(app).get('/').redirects(0).expect(200)).text).toBe('host home');
        });
    }
});
