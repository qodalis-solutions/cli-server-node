/**
 * The admin plugin's setting `console` / `address` / `redirectRoot` ("Open the Console at the server's address"): `GET` and `HEAD` of exactly `/`
 * answer 302 to the Console while it is on; a change applies without a restart; nothing else is touched.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createQdServer } from '../create-qd-server';
import { QdAdminBuilder } from '../../plugins/admin';

const V1 = '/api/v1/qd';
const disposables: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
});

async function setup(configure: (admin: QdAdminBuilder) => void = () => {}) {
    const cli = createQdServer();
    const builder = new QdAdminBuilder().setCredentials('admin', 'adminpass').setJwtSecret('redirect-root-test');
    configure(builder);
    const admin = builder.build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
    cli.mountPlugin(admin);
    // the host's own page at `/`, registered after the plugin
    cli.app.get('/', (_req, res) => void res.status(200).send('host home'));
    disposables.push(() => {
        admin.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    const token = (await request(cli.app).post(`${V1}/auth/login`).send({ username: 'admin', password: 'adminpass' })).body.token as string;
    const auth = { Authorization: `Bearer ${token}` };
    const set = (value: boolean) => request(cli.app).patch(`${V1}/config/console/address`).set(auth).send({ changes: { redirectRoot: value } }).expect(200);
    return { app: cli.app, auth, set };
}

describe('redirectRoot', () => {
    it('is declared as a boolean setting of the console provider, off by default, with its label and description', async () => {
        const { app, auth } = await setup();
        const provider = (await request(app).get(`${V1}/config`).set(auth).expect(200)).body.providers.find((p: any) => p.id === 'console');
        const section = provider.sections.find((s: any) => s.id === 'address');
        expect(section.entries).toHaveLength(1);
        expect(section.entries[0]).toMatchObject({
            key: 'redirectRoot',
            label: "Open the Console at the server's address",
            description: "For a server that only serves the Console: its root address (/) redirects to the Console.",
            type: 'boolean',
            value: false,
        });
    });

    it('off: the plugin does not handle / and the request falls through to the host', async () => {
        const { app } = await setup();
        const res = await request(app).get('/').expect(200);
        expect(res.text).toBe('host home');
    });

    it('on: GET / answers 302 to the Console, with or without a query string; HEAD too', async () => {
        const { app, set } = await setup();
        await set(true);
        for (const url of ['/', '/?a=1&b=2']) {
            const res = await request(app).get(url).redirects(0).expect(302);
            expect(res.headers.location).toBe('/qd/admin/');
        }
        const head = await request(app).head('/').redirects(0).expect(302);
        expect(head.headers.location).toBe('/qd/admin/');
    });

    it('on: any other path or method is untouched', async () => {
        const { app, set } = await setup();
        await set(true);
        await request(app).post('/').redirects(0).expect(404);
        await request(app).get('/health-not-there').redirects(0).expect(404);
        await request(app).get('/qd/admin/theme.json').redirects(0).expect(200);
        await request(app).get('//').redirects(0).expect((res) => {
            expect(res.status).not.toBe(302);
        });
    });

    it('a change applies without a restart, in both directions', async () => {
        const { app, set } = await setup();
        await request(app).get('/').redirects(0).expect(200);
        await set(true);
        await request(app).get('/').redirects(0).expect(302);
        await set(false);
        const res = await request(app).get('/').redirects(0).expect(200);
        expect(res.text).toBe('host home');
    });

    it('the builder default turns it on; a stored setting wins over it', async () => {
        const { app, set, auth } = await setup((admin) => admin.setRedirectRoot(true));
        await request(app).get('/').redirects(0).expect(302);
        const provider = (await request(app).get(`${V1}/config`).set(auth).expect(200)).body.providers.find((p: any) => p.id === 'console');
        expect(provider.sections.find((s: any) => s.id === 'address').entries[0].value).toBe(true);
        await set(false);
        await request(app).get('/').redirects(0).expect(200);
    });

    it('on: an app mounted under a sub-path redirects to that path + /qd/admin/, never from a header', async () => {
        const { app, set } = await setup();
        await set(true);
        const parent = express();
        parent.use('/sub', app);
        const res = await request(parent).get('/sub/').set('X-Forwarded-Prefix', '/evil').set('Host', 'evil.example').redirects(0).expect(302);
        expect(res.headers.location).toBe('/sub/qd/admin/');
    });
});
