import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { hashToken, isApiToken } from '../../../plugins/users/index';
import { BASE, ROOT_PASS, auth, createTestServer, login } from '../users-test-helpers';

describe('API tokens issued by 3.0.0 (qcli_pat_)', () => {
    it('are API tokens; one stored by its hash still signs in after the upgrade, and new ones are qd_pat_', async () => {
        expect(isApiToken('qcli_pat_abc')).toBe(true);
        expect(isApiToken('qd_pat_abc')).toBe(true);
        expect(isApiToken('other')).toBe(false);
        const { app, plugin } = await createTestServer();
        const root = await login(app, 'root', ROOT_PASS);
        const made = await request(app).post(`${BASE}/tokens`).set(auth(root.token)).send({ name: 'ci' });
        expect(made.body.token).toMatch(/^qd_pat_/);
        // the same bytes under the old prefix, as the 3.0.0 server stored them (its hash is of the whole token): rewrite the stored token
        const stored = (await plugin.apiTokenStore.getToken(made.body.apiToken.id))!;
        const oldToken = 'qcli_pat_' + made.body.token.slice('qd_pat_'.length);
        await plugin.apiTokenStore.createToken({ ...stored, id: 'old-one', name: 'from-3-0-0', tokenHash: hashToken(oldToken) });
        const list = await request(app).get(`${BASE}/tokens`).set(auth(oldToken));
        expect(list.status).toBe(200);
        expect(list.body.map((t: { name: string }) => t.name)).toContain('from-3-0-0');
    });
});
