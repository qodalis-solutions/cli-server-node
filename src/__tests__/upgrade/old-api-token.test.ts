import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { hashToken, isApiToken } from '../../../plugins/users/index';
import { BASE, ROOT_PASS, auth, createTestServer, login } from '../users-test-helpers';

describe('API tokens issued by 3.0.0 (qcli_pat_)', () => {
    it('are not API tokens any more: a stored one is refused with 401, a new qd_pat_ one works', async () => {
        expect(isApiToken('qcli_pat_abc')).toBe(false);
        expect(isApiToken('qd_pat_abc')).toBe(true);
        const { app, plugin } = await createTestServer();
        const root = await login(app, 'root', ROOT_PASS);
        const made = await request(app).post(`${BASE}/tokens`).set(auth(root.token)).send({ name: 'ci' });
        expect(made.body.token).toMatch(/^qd_pat_/);
        const stored = (await plugin.apiTokenStore.getToken(made.body.apiToken.id))!;
        const oldToken = 'qcli_pat_' + made.body.token.slice('qd_pat_'.length);
        await plugin.apiTokenStore.createToken({ ...stored, id: 'old-one', name: 'from-3-0-0', tokenHash: hashToken(oldToken) });
        expect((await request(app).get(`${BASE}/tokens`).set(auth(oldToken))).status).toBe(401);
        expect((await request(app).get(`${BASE}/tokens`).set(auth(made.body.token))).status).toBe(200);
    });
});
