/**
 * Route permissions a plugin declares (`MountablePlugin.routePermissions`): a protected server requires `read` for
 * GET/HEAD and `write` for other methods under the path; mountPlugin validates them.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { Router } from 'express';
import request from 'supertest';
import { requiredServerPermissions } from '../auth/qd-server-auth-gate';
import { createQdServer } from '../create-qd-server';
import { QdUsersBuilder } from '../../plugins/users/index';

const options = (routePermissions: { path: string; read: string; write?: string }[]) =>
    ({ registry: {}, qdPrefixes: ['/api/v1/qd'], publicRoutes: new Set(), routePermissions }) as never;

const disposables: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
});

describe('route permissions', () => {
    it('reads for GET and HEAD, writes for the rest, the longest path first', () => {
        const opts = options([
            { path: '/api/v1/qd/databases', read: 'databases:read', write: 'databases:migrate' },
            { path: '/api/v1/qd/databases/secret', read: 'secret:read' },
        ]);
        expect(requiredServerPermissions('GET', '/api/v1/qd/databases', undefined, opts)).toEqual(['databases:read']);
        expect(requiredServerPermissions('HEAD', '/api/v1/qd/databases/main', undefined, opts)).toEqual(['databases:read']);
        expect(requiredServerPermissions('POST', '/api/v1/qd/databases/main/up', undefined, opts)).toEqual(['databases:migrate']);
        expect(requiredServerPermissions('POST', '/api/v1/qd/databases/secret/x', undefined, opts)).toEqual(['secret:read']);
        expect(requiredServerPermissions('GET', '/api/v1/qd/databasesx', undefined, opts)).toEqual([]);
    });

    it('refuses a path outside the plugin or without a permission', () => {
        const cli = createQdServer();
        disposables.push(() => {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        });
        const mount = (routePermissions: never) => cli.mountPlugin({ prefix: '/api/v1/qd/databases', router: Router(), routePermissions });
        expect(() => mount([{ path: '/api/v1/qd/jobs', read: 'x:read' }] as never)).toThrow('invalid route permission: /api/v1/qd/jobs');
        expect(() => mount([{ path: '/api/v1/qd/databases', read: '' }] as never)).toThrow('invalid route permission');
    });

    it('a protected server answers 403 without the permission and lets the holder through', async () => {
        const cli = createQdServer();
        const users = new QdUsersBuilder().setOptions({ defaultAdminPassword: 'root-pass-123' }).build(cli.eventBus);
        await users.ready;
        cli.mountPlugin(users);
        const router = Router();
        router.get('/', (_req, res) => res.json({ ok: true }));
        router.post('/run', (_req, res) => res.json({ ran: true }));
        cli.mountPlugin({
            prefix: '/api/v1/qd/databases',
            router,
            routePermissions: [{ path: '/api/v1/qd/databases', read: 'databases:read', write: 'databases:migrate' }],
        });
        disposables.push(() => {
            users.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        });
        const root = (await request(cli.app).post('/api/v1/qd/sessions').send({ username: 'root', password: 'root-pass-123' })).body.token;
        expect((await request(cli.app).get('/api/v1/qd/databases')).status).toBe(401);
        expect((await request(cli.app).get('/api/v1/qd/databases').set('Authorization', `Bearer ${root}`)).body).toEqual({ ok: true });

        // a reader without databases:migrate
        await users.groupStore.createGroup({ name: 'readers', permissions: ['databases:read'] });
        await users.userStore.createUser({ name: 'reader', email: 'r@example.com', groups: ['readers'] });
        const reader = await users.userStore.getUser('reader');
        await users.authService.setPassword(reader!.id, 'reader-pass-123');
        const token = (await request(cli.app).post('/api/v1/qd/sessions').send({ username: 'reader', password: 'reader-pass-123' })).body.token;
        expect((await request(cli.app).get('/api/v1/qd/databases').set('Authorization', `Bearer ${token}`)).status).toBe(200);
        expect((await request(cli.app).post('/api/v1/qd/databases/run').set('Authorization', `Bearer ${token}`)).status).toBe(403);
    });
});
