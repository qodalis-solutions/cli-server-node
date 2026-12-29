/** The contract of the secrets router: each route asks `options.can` for its own permission by name (never `undefined`). */
import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createSecretsRouter, SECRETS_READ, type QdSecretsApiOptions } from '../secrets/secrets-controller';
import { authHasPermission } from '../auth/qd-server-auth';

describe('createSecretsRouter permissions', () => {
    it('GET /status asks can() for secrets:read', async () => {
        const can = vi.fn(() => true);
        const status = { keySource: 'file', previousKids: [], unreadable: 0, needsRekey: false, writable: true };
        const options = {
            secrets: { forCaller: () => ({ status: () => status }), environment: undefined },
            usedBy: () => [],
            plainTextSettings: async () => [],
            migrate: async () => ({ moved: 0, failed: 0 }),
            can,
        } as unknown as QdSecretsApiOptions;
        const app = express().use('/secrets', createSecretsRouter(options));
        const res = await request(app).get('/secrets/status');
        expect(res.status).toBe(200);
        expect(SECRETS_READ).toBe('secrets:read');
        expect(can).toHaveBeenCalledWith(expect.anything(), 'secrets:read');
        expect(can.mock.calls.every((c) => typeof c[1] === 'string' && c[1].length > 0)).toBe(true);
    });
});

describe('authHasPermission', () => {
    it('never grants and never asks the auth for a missing permission name', () => {
        const hasPermission = vi.fn(() => true);
        const ctx = {} as never;
        for (const p of [undefined, null, '']) expect(authHasPermission({ hasPermission }, ctx, p as never)).toBe(false);
        expect(hasPermission).not.toHaveBeenCalled();
        expect(authHasPermission({ hasPermission }, ctx, 'secrets:read')).toBe(true);
    });
});
