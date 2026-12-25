/**
 * The Docker plugin on a protected server: the permission catalog, the permission each route needs (the longest
 * declared path decides: the root `docker:read` / `docker:manage`, `/exec` `docker:exec`, `/admin` `docker:admin`),
 * and the same rules for the terminal commands and the MCP tools.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { DOCKER, startDocker, type DockerHarness } from './docker/docker-test-helpers';
import { protect } from './command-test-helpers';

const harnesses: DockerHarness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function protectedServer() {
    const h = await startDocker();
    harnesses.push(h);
    const { plugin, tokens } = await protect(h.cli, {
        none: ['commands:execute'],
        reader: ['commands:execute', 'docker:read'],
        manager: ['commands:execute', 'docker:read', 'docker:manage'],
        manageOnly: ['commands:execute', 'docker:manage'],
        exec: ['commands:execute', 'docker:exec'],
        admin: ['commands:execute', 'docker:admin'],
    });
    disposables.push(() => plugin.dispose());
    const call = (method: 'get' | 'post' | 'delete', path: string, token?: string, body?: object) => {
        const req = request(h.cli.app)[method](`${DOCKER}${path}`);
        if (token) req.set('Authorization', `Bearer ${token}`);
        return body ? req.send(body) : req;
    };
    return { h, tokens, call };
}

describe('docker permissions', () => {
    it('the four permissions are in the catalog, group Docker, with their texts', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const entries = h.cli.builder.permissions.all().filter((p: any) => p.group === 'Docker');
        expect(entries.map((p: any) => [p.name, p.description, p.surface])).toEqual([
            ['docker:read', 'See Docker containers, images, stacks, volumes, networks, logs and stats', 'cli'],
            ['docker:manage', 'Start, stop and restart containers and stacks, pull images', 'cli'],
            ['docker:exec', 'Run commands inside containers', 'cli'],
            ['docker:admin', 'Remove containers and images, prune, create and remove volumes and networks', 'cli'],
        ]);
    });

    it('reads need docker:read (401 without a session, 403 without the permission)', async () => {
        const { tokens, call } = await protectedServer();
        const reads = ['/hosts', '/info', '/df', '/events', '/containers', '/containers/web', '/containers/web/logs', '/stats', '/stats/history', '/events/summary', '/images', '/stacks', '/stacks/shop', '/stacks/shop/logs', '/volumes', '/networks', '/operations'];
        for (const path of reads) {
            expect([path, (await call('get', path)).status]).toEqual([path, 401]);
            expect([path, (await call('get', path, tokens.none)).status]).toEqual([path, 403]);
            expect([path, (await call('get', path, tokens.exec)).status]).toEqual([path, 403]);
            expect([path, (await call('get', path, tokens.admin)).status]).toEqual([path, 403]);
            expect([path, (await call('get', path, tokens.reader)).status].join()).toMatch(/,(200|409)$/);
        }
    });

    it('changes at the root need docker:manage: start/stop/..., pull, stack actions', async () => {
        const { tokens, call } = await protectedServer();
        const changes: Array<[string, object | undefined]> = [['/containers/web/restart', undefined], ['/images/pull', { image: 'busybox:musl' }], ['/stacks/jobs/start', undefined], ['/stacks/jobs/pull', undefined]];
        for (const [path, body] of changes) {
            expect([path, (await call('post', path, tokens.reader, body)).status]).toEqual([path, 403]);
            expect([path, (await call('post', path, tokens.exec, body)).status]).toEqual([path, 403]);
            expect([path, (await call('post', path, tokens.admin, body)).status]).toEqual([path, 403]);
            expect([path, (await call('post', path, tokens.manager, body)).status].join()).toMatch(/,(200|202)$/);
        }
        // the permission of a method is the only one it needs
        expect((await call('post', '/containers/web/restart', tokens.manageOnly)).status).toBe(200);
    });

    it('exec needs docker:exec', async () => {
        const { tokens, call } = await protectedServer();
        const body = { command: ['id', '-un'] };
        for (const role of ['none', 'reader', 'manager', 'admin']) expect([role, (await call('post', '/exec/web', tokens[role], body)).status]).toEqual([role, 403]);
        expect((await call('post', '/exec/web', undefined, body)).status).toBe(401);
        const ok = await call('post', '/exec/web', tokens.exec, body);
        expect([ok.status, ok.body.stdout]).toEqual([200, 'root\n']);
    });

    it('removals, prunes, volumes, networks and stack down need docker:admin', async () => {
        const { tokens, call } = await protectedServer();
        const routes: Array<['post' | 'delete', string, object | undefined]> = [
            ['delete', '/admin/containers/worker', undefined], ['post', '/admin/containers/prune', undefined], ['delete', '/admin/images/busybox:musl', undefined], ['post', '/admin/images/prune', {}],
            ['post', '/admin/volumes', { name: 'qd-perm' }], ['delete', '/admin/volumes/old_data', undefined], ['post', '/admin/volumes/prune', undefined],
            ['post', '/admin/networks', { name: 'qd-perm' }], ['delete', '/admin/networks/backnet', undefined], ['post', '/admin/networks/prune', undefined], ['post', '/admin/stacks/jobs/down', undefined],
        ];
        for (const [method, path, body] of routes) {
            for (const role of ['none', 'reader', 'manager', 'exec']) expect([method, path, role, (await call(method, path, tokens[role], body)).status]).toEqual([method, path, role, 403]);
            expect([method, path, (await call(method, path, tokens.admin, body)).status].join()).toMatch(/,(200|201)$/);
        }
    });

    it('registries and network connect and disconnect need docker:admin; the login is stored under the name of the signed-in user', async () => {
        const { h, tokens, call } = await protectedServer();
        const login = { server: 'registry.example.com', username: 'ci', password: 'Zk3x-fixture-secret-91' };
        const routes: Array<['get' | 'post' | 'put' | 'delete', string, object | undefined, number]> = [
            ['get', '/admin/registries', undefined, 200],
            ['post', '/admin/registries', login, 201],
            ['put', '/admin/registries/registry.example.com', { password: login.password }, 200],
            ['post', '/admin/registries/registry.example.com/test', undefined, 200],
            ['post', '/admin/networks/backnet/connect', { container: 'toolbox' }, 200],
            ['post', '/admin/networks/backnet/disconnect', { container: 'toolbox' }, 200],
            ['delete', '/admin/registries/registry.example.com', undefined, 200],
        ];
        const send = (method: string, path: string, token: string | undefined, body?: object) => {
            const req = (request(h.cli.app) as any)[method](`${DOCKER}${path}`);
            if (token) req.set('Authorization', `Bearer ${token}`);
            return body ? req.send(body) : req;
        };
        for (const [method, path, body] of routes) {
            expect([method, path, (await send(method, path, undefined, body)).status]).toEqual([method, path, 401]);
            for (const role of ['none', 'reader', 'manager', 'manageOnly', 'exec']) expect([method, path, role, (await send(method, path, tokens[role], body)).status]).toEqual([method, path, role, 403]);
        }
        for (const [method, path, body, status] of routes) expect([method, path, (await send(method, path, tokens.admin, body)).status]).toEqual([method, path, status]);
        const adds = h.audit.filter((e) => e.event === 'docker.registry.add');
        expect(adds.map((e) => [e.username, e.actor])).toEqual([['admin', 'admin']]);
        // the entry itself was removed by the last route: add again to see who is recorded
        await send('post', '/admin/registries', tokens.admin, login).expect(201);
        expect((await send('get', '/admin/registries', tokens.admin).expect(200)).body.registries[0]).toMatchObject({ server: 'registry.example.com', addedBy: 'admin' });
    });

    it('the commands: docker needs docker:read, each sub-command adds its own', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const root = h.cli.registry.findProcessor('docker')!;
        expect(root.requiredPermissions).toEqual(['docker:read']);
        const perms: Record<string, string[] | undefined> = {};
        const walk = (p: any, prefix: string) => {
            for (const sub of p.processors ?? []) {
                perms[`${prefix}${sub.command}`] = sub.requiredPermissions;
                walk(sub, `${prefix}${sub.command} `);
            }
        };
        walk(root, '');
        expect(perms).toMatchObject({
            hosts: undefined, ps: undefined, inspect: undefined, logs: undefined, stats: undefined, images: undefined, stacks: undefined, volumes: undefined, networks: undefined, system: undefined,
            start: ['docker:manage'], stop: ['docker:manage'], restart: ['docker:manage'], kill: ['docker:manage'], pause: ['docker:manage'], unpause: ['docker:manage'], pull: ['docker:manage'],
            rm: ['docker:admin'], rmi: ['docker:admin'], exec: ['docker:exec'],
            'images prune': ['docker:admin'], 'stacks start': ['docker:manage'], 'stacks stop': ['docker:manage'], 'stacks restart': ['docker:manage'], 'stacks pull': ['docker:manage'], 'stacks down': ['docker:admin'],
            'volumes create': ['docker:admin'], 'volumes rm': ['docker:admin'], 'volumes prune': ['docker:admin'],
            'networks create': ['docker:admin'], 'networks rm': ['docker:admin'], 'networks prune': ['docker:admin'],
            'networks connect': ['docker:admin'], 'networks disconnect': ['docker:admin'],
            registries: ['docker:admin'], login: ['docker:admin'], logout: ['docker:admin'],
        });
    });
});
