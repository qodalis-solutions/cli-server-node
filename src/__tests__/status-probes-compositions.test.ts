/**
 * `/status/live` and `/status/ready` are the probes of an orchestrator: they answer 200 without credentials on every
 * composition of the server, while `/status/copies` stays guarded. The .NET port had a bug exactly here: the admin plugin's
 * guard over the `/status` prefix refused the probes, and the tests only covered the bare server.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliUsersBuilder, UsersPluginResult } from '../../plugins/users/index';
import { CliAdminBuilder, CliAdminPluginResult } from '../../plugins/admin';
import { V1, ROOT_PASS } from './command-test-helpers';

const ADMIN_USER = 'dashadmin';
const ADMIN_PASS = 'dashpass';

interface Host {
    cli: CliServerResult;
    users?: UsersPluginResult;
    admin?: CliAdminPluginResult;
}

const hosts: Host[] = [];
afterEach(async () => {
    for (const h of hosts.splice(0)) {
        h.admin?.dispose();
        h.users?.dispose();
        h.cli.copies.stop();
        await h.cli.eventBus.stop();
        h.cli.eventSocketManager.dispose();
        h.cli.logSocketManager.dispose();
    }
});

async function start(withUsers: boolean, withAdmin: boolean): Promise<Host> {
    const cli = createCliServer();
    const users = withUsers ? new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).build() : undefined;
    await users?.ready;
    let admin: CliAdminPluginResult | undefined;
    if (withAdmin) {
        const builder = new CliAdminBuilder().setCredentials(ADMIN_USER, ADMIN_PASS).setJwtSecret('test-secret');
        if (users) builder.setAuthProvider(users.serverAuth);
        admin = builder.build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
        admin.logBuffer.restoreConsole();
        cli.mountPlugin(admin); // the demo's order: admin first, then users
    }
    if (users) cli.mountPlugin(users);
    await cli.startEvents();
    const host = { cli, users, admin };
    hosts.push(host);
    return host;
}

describe('the probes need no credentials on every composition, the copies list stays guarded', () => {
    // [name, users plugin, admin plugin]: the guard of /status/copies is the sign-in of the users plugin, as for every other
    // admin route (a server without one, even with the admin plugin and its own Console credentials, answers like the rest of its API)
    const compositions: Array<[string, boolean, boolean]> = [
        ['no plugins', false, false],
        ['the users plugin only', true, false],
        ['the admin plugin only', false, true],
        ['the admin and users plugins', true, true],
    ];

    for (const [name, withUsers, withAdmin] of compositions) {
        it(`${name}: /status/live and /status/ready answer 200 without credentials${withUsers ? ', /status/copies is refused' : ''}`, async () => {
            const { cli } = await start(withUsers, withAdmin);
            const live = await request(cli.app).get(`${V1}/status/live`);
            expect(live.status).toBe(200);
            const ready = await request(cli.app).get(`${V1}/status/ready`);
            expect(ready.status).toBe(200);
            // nothing of the copy is revealed to a caller without credentials
            expect(JSON.stringify([live.body, ready.body])).not.toContain(cli.instanceId);
            const copies = await request(cli.app).get(`${V1}/status/copies`);
            if (withUsers) {
                expect(copies.status).toBe(401);
                expect(JSON.stringify(copies.body)).not.toContain(cli.instanceId);
            } else {
                // no sign-in at all: the same open answer as the rest of the API
                expect(copies.status).toBe(200);
            }
        });
    }

    it('with the users plugin the admin plugin does not refuse the probes to a caller whose token is wrong either', async () => {
        const { cli } = await start(true, true);
        for (const path of ['live', 'ready']) {
            const res = await request(cli.app).get(`${V1}/status/${path}`).set('Authorization', 'Bearer not-a-token');
            expect(res.status, path).toBe(200);
        }
        await request(cli.app).get(`${V1}/status/copies`).set('Authorization', 'Bearer not-a-token').expect(401);
    });

    it('a server without sign-in answers the probes for any Host name, and still refuses other routes for an unknown host', async () => {
        const { cli } = await start(false, false);
        for (const path of ['live', 'ready']) {
            await request(cli.app).get(`${V1}/status/${path}`).set('Host', 'service.example.com').expect(200);
            await request(cli.app).head(`${V1}/status/${path}`).set('Host', 'service.example.com').expect(200);
        }
        const other = await request(cli.app).get(`${V1}/version`).set('Host', 'service.example.com');
        expect(other.status).toBe(403);
        expect(other.body.code).toBe('host_not_allowed');
        const copies = await request(cli.app).get(`${V1}/status/copies`).set('Host', 'service.example.com');
        expect(copies.status).toBe(403);
    });
});

describe('a problem of the copies that ended leaves no health entry behind', () => {
    it('reports it as failing, then removes the entry when it is resolved', async () => {
        const { cli } = await start(false, false);
        const health = cli.builder.serviceHealth;
        const report = (cli.copies as unknown as { source: { report: (k: string, t: string, f: boolean, d?: string) => void } }).source.report;
        report('no_consumer:g', 'No copy consumes g', true, 'detail');
        expect(health.get('copies:no_consumer:g')?.state).toBe('failing');
        report('no_consumer:g', 'no_consumer:g', false);
        expect(health.get('copies:no_consumer:g')).toBeUndefined();
    });
});
