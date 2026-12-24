/** What the identity plugin builds on in the users plugin: createSessionFor, hasPassword, the sign-in policy and error codes. */
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { BASE, ROOT_PASS, auth, createTestServer, createUser, login } from './users-test-helpers';

describe('users plugin: hooks for external sign-in', () => {
    it('createSessionFor opens the session a password login opens, without a password', async () => {
        const { app, plugin } = await createTestServer();
        const root = await login(app, 'root', ROOT_PASS);
        const id = await createUser(app, root.token, { name: 'mona', email: 'mona@example.com' });
        const result = await plugin.authService.createSessionFor(id, { remoteAddress: '10.0.0.1', userAgent: 'test' }, 'Login with GitHub');
        expect(result.token).toMatch(/^[0-9a-f]{64}$/);
        expect(result.session.user.id).toBe(id);
        const current = await request(app).get(`${BASE}/sessions/current`).set(auth(result.token)).expect(200);
        expect(current.body.id).toBe(result.session.id);
        const stored = await plugin.sessionStore.getSessionById(result.session.id);
        expect(stored!.metadata).toEqual({ remoteAddress: '10.0.0.1', userAgent: 'test' });
        expect((await plugin.userStore.getUser(id))!.lastLoginAt).toBeGreaterThan(0);
        const entry = (await plugin.auditStore.getEntries({})).find((e) => e.event === 'login' && e.userId === id)!;
        expect(entry.details).toBe('Login with GitHub');
        expect(entry.metadata).toMatchObject({ remoteAddress: '10.0.0.1', sessionId: result.session.id });
    });

    it('createSessionFor refuses an unknown user (404) and a disabled one (403 account disabled)', async () => {
        const { app, plugin } = await createTestServer();
        const root = await login(app, 'root', ROOT_PASS);
        const id = await createUser(app, root.token, { name: 'mona', email: 'mona@example.com' });
        await expect(plugin.authService.createSessionFor('nobody')).rejects.toMatchObject({ status: 404 });
        await request(app).put(`${BASE}/users/${id}`).set(auth(root.token)).send({ disabled: true }).expect(200);
        await expect(plugin.authService.createSessionFor(id)).rejects.toMatchObject({ status: 403, message: 'account disabled' });
        expect((await plugin.authService.listSessions()).filter((s) => s.userId === id)).toEqual([]);
    });

    it('hasPassword tells a user with a password from one without', async () => {
        const { app, plugin } = await createTestServer();
        const root = await login(app, 'root', ROOT_PASS);
        const withPassword = await createUser(app, root.token, { name: 'a', email: 'a@example.com', password: 'secret1' });
        const without = await createUser(app, root.token, { name: 'b', email: 'b@example.com' });
        expect(await plugin.authService.hasPassword(withPassword)).toBe(true);
        expect(await plugin.authService.hasPassword(without)).toBe(false);
    });

    it('the sign-in policy refuses a verified password with its own status and code, and is not consulted for a wrong one', async () => {
        const { app, plugin } = await createTestServer();
        const root = await login(app, 'root', ROOT_PASS);
        await createUser(app, root.token, { name: 'mona', email: 'mona@example.com', password: 'monapass' });
        const seen: string[] = [];
        plugin.authService.setSignInPolicy((user, method) => {
            seen.push(`${user.name}:${method}`);
            return user.name === 'mona' ? { code: 'nope', message: 'not today', status: 418 } : undefined;
        });
        const refused = await request(app).post(`${BASE}/sessions`).send({ username: 'mona', password: 'monapass' });
        expect(refused.status).toBe(418);
        expect(refused.body).toEqual({ error: 'not today', code: 'nope' });
        expect((await request(app).post(`${BASE}/sessions`).send({ username: 'mona', password: 'wrong' })).status).toBe(401);
        expect((await request(app).post(`${BASE}/sessions`).send({ username: 'root', password: ROOT_PASS })).status).toBe(201);
        expect(seen).toEqual(['mona:password', 'root:password']);
        plugin.authService.setSignInPolicy(undefined);
        expect((await request(app).post(`${BASE}/sessions`).send({ username: 'mona', password: 'monapass' })).status).toBe(201);
    });

    it('errors without a code keep the old shape { error }', async () => {
        const { app } = await createTestServer();
        const res = await request(app).post(`${BASE}/sessions`).send({ username: 'root', password: 'wrong' });
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: 'invalid credentials' });
    });
});
