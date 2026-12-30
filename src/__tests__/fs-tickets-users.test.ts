/** Download tickets against the real users plugin (sign-in, sessions, permissions), not a stub. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { createQdServer, QdServerResult } from '../create-qd-server';
import { QdUsersBuilder, UsersPluginResult } from '../../plugins/users/index';

const V1 = '/api/v1/qd';
const FS = '/api/qd/fs';
const ROOT_PASS = 'rootpass1';

let current: { cli: QdServerResult; users: UsersPluginResult } | undefined;

async function start() {
    const provider = new InMemoryFileStorageProvider();
    const cli = createQdServer({ configure: (b) => b.setFileStorageProvider(provider) });
    const users = new QdUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).build((msg) => cli.eventSocketManager.broadcastMessage(msg));
    await users.ready;
    cli.mountPlugin(users);
    current = { cli, users };
    const login = await request(cli.app).post(`${V1}/sessions`).send({ username: 'root', password: ROOT_PASS });
    if (login.status !== 201) throw new Error(`login failed ${login.status} ${JSON.stringify(login.body)}`);
    const token = login.body.token as string;
    const auth = { Authorization: `Bearer ${token}` };
    await provider.writeFile('/a.txt', 'alpha');
    await provider.writeFile('/b.pdf', '%PDF-1.4');
    const mint = async () => {
        const res = await request(cli.app).post(`${FS}/ticket`).set(auth);
        expect(res.status).toBe(200);
        return res.body.ticket as string;
    };
    return { cli, users, provider, auth, mint };
}

afterEach(() => {
    const h = current;
    current = undefined;
    if (!h) return;
    h.cli.eventSocketManager.dispose();
    h.cli.logSocketManager.dispose();
    h.users.dispose();
});

describe('download tickets with the users plugin', () => {
    it('a ticket minted by a signed-in user downloads without a session; the path is checked on every use', async () => {
        const s = await start();
        const ticket = await s.mint();
        const inline = await request(s.cli.app).get(`${FS}/download?path=/a.txt&inline=1&ticket=${ticket}`);
        expect(inline.status).toBe(200);
        expect(inline.text).toBe('alpha');
        expect(inline.headers['content-disposition']).toBe('inline');
        expect(inline.headers['cache-control']).toBe('private, max-age=300');
        // reusable, and a different path works with the same ticket (the ticket is not bound to a path)
        const other = await request(s.cli.app).get(`${FS}/download?path=/b.pdf&attachment=1&ticket=${ticket}`);
        expect(other.status).toBe(200);
        expect(other.headers['content-disposition']).toMatch(/^attachment; filename="b\.pdf"/);
        expect(other.headers['referrer-policy']).toBe('no-referrer');
        // wrong paths: missing file, outside the storage
        expect((await request(s.cli.app).get(`${FS}/download?path=/nope.txt&inline=1&ticket=${ticket}`)).status).toBe(404);
        const outside = await request(s.cli.app).get(`${FS}/download?path=/../../etc/passwd&inline=1&ticket=${ticket}`);
        expect(outside.status).toBeGreaterThanOrEqual(400);
        // without a session and without a ticket
        expect((await request(s.cli.app).get(`${FS}/download?path=/a.txt&inline=1`)).status).toBe(401);
    });

    it('needs exactly one of inline=1 or attachment=1 (400 invalid_request, before any file access) and works only on /download', async () => {
        const s = await start();
        const ticket = await s.mint();
        for (const q of ['', '&inline=0', '&inline=1&attachment=1']) {
            const res = await request(s.cli.app).get(`${FS}/download?path=/a.txt${q}&ticket=${ticket}`);
            expect(res.status, q).toBe(400);
            expect(res.body.code, q).toBe('invalid_request');
        }
        // even for a missing file the answer is 400, not 404: no file access happened
        expect((await request(s.cli.app).get(`${FS}/download?path=/missing&ticket=${ticket}`)).status).toBe(400);
        for (const url of [`${FS}/stat?path=/a.txt&inline=1&ticket=${ticket}`, `${FS}/cat?path=/a.txt&attachment=1&ticket=${ticket}`]) {
            expect((await request(s.cli.app).get(url)).status, url).toBe(401);
        }
    });

    it('an unknown ticket is 401 invalid_ticket; a ticket ends with the session that minted it', async () => {
        const s = await start();
        const bad = await request(s.cli.app).get(`${FS}/download?path=/a.txt&inline=1&ticket=${'0'.repeat(64)}`);
        expect(bad.status).toBe(401);
        expect(bad.body.code).toBe('invalid_ticket');
        const ticket = await s.mint();
        expect((await request(s.cli.app).get(`${FS}/download?path=/a.txt&inline=1&ticket=${ticket}`)).status).toBe(200);
        expect((await request(s.cli.app).delete(`${V1}/sessions/current`).set(s.auth)).status).toBeLessThan(300);
        const after = await request(s.cli.app).get(`${FS}/download?path=/a.txt&inline=1&ticket=${ticket}`);
        expect(after.status).toBe(401);
        expect(after.body.code).toBe('invalid_ticket');
    });
});
