import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { createFilesystemRouter } from '../controllers/filesystem-controller';
import { createServerAuthGate } from '../auth/qd-server-auth-gate';
import { DownloadTickets } from '../filesystem/download-tickets';
import { QdCache } from '../cache/qd-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';
import type { IQdServerAuth, QdServerAuthContext } from '../auth/qd-server-auth';

/** A sign-in provider with one bearer, a mutable permission list and a switch to end the session. */
function setup(protectServer = true) {
    let clock = Date.now();
    const state = { permissions: ['files:read'], ended: false };
    const ctx = (): QdServerAuthContext => ({ userId: 'u1', userName: 'ann', sessionId: 's1', permissions: [...state.permissions] });
    const auth: IQdServerAuth = {
        protectServer,
        handlesPath: () => false,
        authenticateRequest: async (req) => {
            if (req.headers.authorization !== 'Bearer good') throw Object.assign(new Error('unauthorized'), { status: 401 });
            return ctx();
        },
        consumeTicket: async () => undefined,
        hasPermission: (c, p) => c.permissions.includes(p) || c.permissions.includes('*'),
        revalidate: async () => (state.ended ? undefined : ctx()),
    };
    const cache = new QdCache({ store: new MemoryCacheStore({ maxEntries: 100, maxBytes: 1_000_000 }), now: () => clock });
    const tickets = new DownloadTickets(cache, () => auth, () => clock);
    const provider = new InMemoryFileStorageProvider();
    const app = express();
    app.use(
        createServerAuthGate(() => auth, {
            registry: {} as never,
            qdPrefixes: ['/api/v1/qd'],
            publicRoutes: new Set(),
            downloadTickets: { resolve: (t) => tickets.resolve(t) },
        }),
    );
    app.use('/api/qd/fs', createFilesystemRouter(provider, {}, undefined, tickets));
    const issue = async () => (await request(app).post('/api/qd/fs/ticket').set('Authorization', 'Bearer good')).body as { ticket: string; expiresIn: number };
    return { app, provider, state, issue, advance: (ms: number) => (clock += ms) };
}

const URL = '/api/qd/fs/download?path=/pic.txt&inline=1';

describe('download tickets (ticket-1 ... ticket-9)', () => {
    it('ticket-1: POST /ticket answers { ticket, expiresIn: 300 } (256 random bits) and needs the read permission and a sign-in', async () => {
        const s = setup();
        const res = await request(s.app).post('/api/qd/fs/ticket').set('Authorization', 'Bearer good');
        expect(res.status).toBe(200);
        expect(res.body.ticket).toMatch(/^[0-9a-f]{64}$/);
        expect(res.body.expiresIn).toBe(300);
        expect((await s.issue()).ticket).not.toBe(res.body.ticket);
        expect((await request(s.app).post('/api/qd/fs/ticket')).status).toBe(401);
        s.state.permissions = ['files:write'];
        expect((await request(s.app).post('/api/qd/fs/ticket').set('Authorization', 'Bearer good')).status).toBe(403);
    });

    it('ticket-2: the ticket opens GET /download?inline=1 without a sign-in, with the sandbox headers, Cache-Control and Referrer-Policy; reusable within its life', async () => {
        const s = setup();
        await s.provider.writeFile('/pic.txt', 'hello');
        const { ticket } = await s.issue();
        for (let i = 0; i < 3; i++) {
            const res = await request(s.app).get(`${URL}&ticket=${ticket}`);
            expect(res.status).toBe(200);
            expect(res.text).toBe('hello');
            expect(res.headers['content-disposition']).toBe('inline');
            expect(res.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
            expect(res.headers['x-content-type-options']).toBe('nosniff');
            expect(res.headers['cache-control']).toBe('private, max-age=300');
            expect(res.headers['referrer-policy']).toBe('no-referrer');
        }
        // a normal sign-in download carries neither
        const plain = await request(s.app).get(URL).set('Authorization', 'Bearer good');
        expect(plain.headers['cache-control']).toBeUndefined();
        expect(plain.headers['referrer-policy']).toBeUndefined();
    });

    it('ticket-3: a wrong, malformed or empty ticket is 401 invalid_ticket', async () => {
        const s = setup();
        await s.provider.writeFile('/pic.txt', 'x');
        for (const t of ['nope', 'a'.repeat(64), 'a'.repeat(300)]) {
            const res = await request(s.app).get(`${URL}&ticket=${t}`);
            expect(res.status, t).toBe(401);
            expect(res.body.code).toBe('invalid_ticket');
        }
        // empty: no ticket at all, so the normal sign-in applies
        expect((await request(s.app).get(`${URL}&ticket=`)).status).toBe(401);
    });

    it('ticket-4: the ticket expires after 300 s (fake clock)', async () => {
        const s = setup();
        await s.provider.writeFile('/pic.txt', 'x');
        const { ticket } = await s.issue();
        s.advance(299_000);
        expect((await request(s.app).get(`${URL}&ticket=${ticket}`)).status).toBe(200);
        s.advance(2_000);
        const res = await request(s.app).get(`${URL}&ticket=${ticket}`);
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('invalid_ticket');
    });

    it('ticket-5: a ticket on any other route or method is ignored: 401 as unauthenticated; on /download it needs exactly one of inline=1 / attachment=1 (400)', async () => {
        const s = setup();
        await s.provider.writeFile('/pic.txt', 'x');
        const { ticket } = await s.issue();
        for (const url of [
            `/api/qd/fs/stat?path=/pic.txt&inline=1&ticket=${ticket}`,
            `/api/qd/fs/ls?path=/&ticket=${ticket}`,
            `/api/qd/fs/cat?path=/pic.txt&inline=1&ticket=${ticket}`,
        ]) {
            const res = await request(s.app).get(url);
            expect(res.status, url).toBe(401);
            expect(res.body.code, url).toBeUndefined();
        }
        expect((await request(s.app).post(`/api/qd/fs/ticket?inline=1&ticket=${ticket}`)).status).toBe(401);
        for (const q of ['', '&inline=0', '&inline=1&attachment=1']) {
            const res = await request(s.app).get(`/api/qd/fs/download?path=/pic.txt${q}&ticket=${ticket}`);
            expect(res.status, q).toBe(400);
            expect(res.body.code, q).toBe('invalid_request');
        }
    });

    it('ticket-5b: attachment=1 with a ticket forces Content-Disposition: attachment, without the inline headers', async () => {
        const s = setup();
        await s.provider.writeFile('/pic.txt', 'hello');
        const { ticket } = await s.issue();
        const res = await request(s.app).get(`/api/qd/fs/download?path=/pic.txt&attachment=1&ticket=${ticket}`);
        expect(res.status).toBe(200);
        expect(res.text).toBe('hello');
        expect(res.headers['content-disposition']).toBe('attachment; filename="pic.txt"');
        expect(res.headers['content-security-policy']).toBeUndefined();
        expect(res.headers['cache-control']).toBe('private, max-age=300');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
    });

    it('ticket-6: the read permission is re-checked on every request: revoked after issue is 403', async () => {
        const s = setup();
        await s.provider.writeFile('/pic.txt', 'x');
        const { ticket } = await s.issue();
        expect((await request(s.app).get(`${URL}&ticket=${ticket}`)).status).toBe(200);
        s.state.permissions = [];
        expect((await request(s.app).get(`${URL}&ticket=${ticket}`)).status).toBe(403);
    });

    it('ticket-7: an ended session or a disabled user ends its tickets: 401 invalid_ticket', async () => {
        const s = setup();
        await s.provider.writeFile('/pic.txt', 'x');
        const { ticket } = await s.issue();
        s.state.ended = true;
        const res = await request(s.app).get(`${URL}&ticket=${ticket}`);
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('invalid_ticket');
    });

    it('ticket-8: a range request with a ticket is 206; the path is still validated (missing file 404, folder 400)', async () => {
        const s = setup();
        await s.provider.writeFile('/pic.txt', '0123456789');
        await s.provider.mkdir('/d', true);
        const { ticket } = await s.issue();
        const r = await request(s.app).get(`${URL}&ticket=${ticket}`).set('Range', 'bytes=2-4');
        expect(r.status).toBe(206);
        expect(r.headers['content-range']).toBe('bytes 2-4/10');
        expect(r.text).toBe('234');
        expect(r.headers['cache-control']).toBe('private, max-age=300');
        expect((await request(s.app).get(`/api/qd/fs/download?path=/missing&inline=1&ticket=${ticket}`)).status).toBe(404);
        const dir = await request(s.app).get(`/api/qd/fs/download?path=/d&inline=1&ticket=${ticket}`);
        expect(dir.status).toBe(400);
        expect(dir.headers['cache-control']).toBeUndefined();
    });

    it('ticket-9: an unprotected server has the route and the ticket is simply accepted (the download needs none)', async () => {
        const s = setup(false);
        await s.provider.writeFile('/pic.txt', 'x');
        const res = await request(s.app).post('/api/qd/fs/ticket');
        expect(res.status).toBe(200);
        expect(res.body.ticket).toMatch(/^[0-9a-f]{64}$/);
        expect(res.body.expiresIn).toBe(300);
        const dl = await request(s.app).get(`${URL}&ticket=${res.body.ticket}`);
        expect(dl.status).toBe(200);
        expect(dl.headers['cache-control']).toBe('private, max-age=300');
    });
});
