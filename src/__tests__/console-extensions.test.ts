/**
 * Console extensions (qodalis-console docs/extensions.md): `builder.addConsoleExtension`,
 * a mounted plugin's `consoleExtensions`, and `GET /api/v1/qd/console/extensions`
 * (admin plugin).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { Router } from 'express';
import request from 'supertest';
import { QdConsoleExtension, validateConsoleExtension } from '@qodalis/server-abstractions';
import { createQdServer, QdServerResult } from '../create-qd-server';
import { QdBuilder } from '../extensions/qd-builder';
import { CliCommandRegistry } from '../services';
import { QdAdminBuilder, QdAdminPluginResult } from '../../plugins/admin';
import { QdUsersBuilder } from '../../plugins/users/index';

const V1 = '/api/v1/qd';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'secret';

const marketplace: QdConsoleExtension = {
    id: 'marketplace',
    title: 'Marketplace',
    titles: { de: 'Marktplatz', 'pt-BR': 'Mercado' },
    icon: '🧩',
    group: 'data',
    order: 10,
    permission: 'marketplace:moderate',
    entry: '/qd/marketplace/admin/extension.js',
    styles: ['/qd/marketplace/admin/extension.css'],
    version: '0.1.0',
};

const disposables: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
});

function serverWithAdmin(configure?: (cli: QdServerResult) => void): { cli: QdServerResult; admin: QdAdminPluginResult } {
    const cli = createQdServer();
    configure?.(cli);
    const admin = new QdAdminBuilder()
        .setCredentials(ADMIN_USER, ADMIN_PASS)
        .setJwtSecret('console-extensions-test')
        .build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
    cli.mountPlugin(admin);
    disposables.push(() => {
        admin.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    return { cli, admin };
}

async function adminToken(cli: QdServerResult): Promise<string> {
    const res = await request(cli.app).post(`${V1}/auth/login`).send({ username: ADMIN_USER, password: ADMIN_PASS });
    return res.body.token;
}

describe('Console extensions: registration', () => {
    const builder = () => new QdBuilder(new CliCommandRegistry());

    it('keeps the registration order and only the known fields', () => {
        const b = builder();
        b.addConsoleExtension(marketplace);
        b.addConsoleExtension({ id: 'billing', title: 'Billing', entry: 'https://cdn.example.com/billing.js', extra: 1 } as QdConsoleExtension);
        expect(b.consoleExtensions).toEqual([marketplace, { id: 'billing', title: 'Billing', entry: 'https://cdn.example.com/billing.js' }]);
    });

    it('refuses an id registered twice', () => {
        const b = builder().addConsoleExtension(marketplace);
        expect(() => b.addConsoleExtension({ ...marketplace, title: 'Again' })).toThrow('Console extension already registered: marketplace');
    });

    it('removes an extension at runtime; its id can be registered again', () => {
        const b = builder().addConsoleExtension(marketplace).addConsoleExtension({ id: 'billing', title: 'Billing', entry: '/b.js' });
        expect(b.removeConsoleExtension('marketplace')).toBe(true);
        expect(b.removeConsoleExtension('marketplace')).toBe(false);
        expect(b.consoleExtensions.map((e) => e.id)).toEqual(['billing']);
        b.addConsoleExtension({ ...marketplace, title: 'Again' });
        expect(b.consoleExtensions.map((e) => e.title)).toEqual(['Billing', 'Again']);
    });

    it('auditSink: the config audit store, else none', async () => {
        const b = builder();
        expect(b.auditSink).toBeUndefined();
        const logged: unknown[] = [];
        b.setConfigAuditStore({ log: async (e) => void logged.push(e), getEntries: async () => [], clear: async () => {} });
        await b.auditSink!({ timestamp: 1, event: 'x.y', username: 'u' });
        expect(logged).toEqual([{ timestamp: 1, event: 'x.y', username: 'u' }]);
    });

    it('turns an unknown group into system', () => {
        expect(validateConsoleExtension({ id: 'x', title: 'X', entry: '/x.js', group: 'elsewhere' }).group).toBe('system');
    });

    it.each([
        [{ id: 'Bad Id', title: 'X', entry: '/x.js' }, 'id must match'],
        [{ id: '-x', title: 'X', entry: '/x.js' }, 'id must match'],
        [{ id: 'x'.repeat(41), title: 'X', entry: '/x.js' }, 'id must match'],
        [{ id: 'x', title: '', entry: '/x.js' }, 'title must be 1-40 characters'],
        [{ id: 'x', title: 'y'.repeat(41), entry: '/x.js' }, 'title must be 1-40 characters'],
        [{ id: 'x', title: 'X', entry: '//evil.example/x.js' }, 'entry must be'],
        [{ id: 'x', title: 'X', entry: 'javascript:alert(1)' }, 'entry must be'],
        [{ id: 'x', title: 'X', entry: 'x.js' }, 'entry must be'],
        [{ id: 'x', title: 'X', entry: '/x\t.js' }, 'entry must be'],
        [{ id: 'x', title: 'X', entry: '/x.js', titles: { 'not a code': 'X' } }, 'titles must map'],
        [{ id: 'x', title: 'X', entry: '/x.js', icon: '<img>' }, 'icon must be'],
        [{ id: 'x', title: 'X', entry: '/x.js', icon: 'ab' }, 'icon must be'],
        [{ id: 'x', title: 'X', entry: '/x.js', order: 1.5 }, 'order must be an integer'],
        [{ id: 'x', title: 'X', entry: '/x.js', permission: '' }, 'permission must be'],
        [{ id: 'x', title: 'X', entry: '/x.js', styles: ['/a.css', '/b.css', '/c.css', '/d.css', '/e.css', '/f.css'] }, 'styles must be'],
        [{ id: 'x', title: 'X', entry: '/x.js', styles: ['//evil/a.css'] }, 'styles must be'],
        [{ id: 'x', title: 'X', entry: '/x.js', version: '' }, 'version must be'],
    ])('refuses %j', (extension, reason) => {
        expect(() => validateConsoleExtension(extension as QdConsoleExtension)).toThrow(`invalid Console extension: `);
        expect(() => validateConsoleExtension(extension as QdConsoleExtension)).toThrow(reason);
    });

    it('accepts emoji made of several code points and image URLs as icons', () => {
        for (const icon of ['🧩', '🇷🇴', '👨‍👩‍👧', '/icons/billing.svg', 'https://cdn.example.com/i.png']) {
            expect(validateConsoleExtension({ id: 'x', title: 'X', entry: '/x.js', icon }).icon).toBe(icon);
        }
    });
});

describe('GET /api/v1/qd/console/extensions', () => {
    it('lists the extensions of the builder and of mounted plugins, in registration order', async () => {
        const { cli } = serverWithAdmin((c) => {
            c.builder.addConsoleExtension(marketplace);
            c.mountPlugin({
                prefix: '/billing',
                router: Router(),
                qdRoutes: false,
                consoleExtensions: [{ id: 'billing', title: 'Billing', entry: '/billing/admin.js' }],
            });
        });
        const token = await adminToken(cli);
        const res = await request(cli.app).get(`${V1}/console/extensions`).set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-cache');
        expect(res.body).toEqual({ extensions: [marketplace, { id: 'billing', title: 'Billing', entry: '/billing/admin.js' }] });
    });

    it('answers an empty list when no plugin added a page', async () => {
        const { cli } = serverWithAdmin();
        const token = await adminToken(cli);
        const res = await request(cli.app).get(`${V1}/console/extensions`).set('Authorization', `Bearer ${token}`);
        expect(res.body).toEqual({ extensions: [] });
    });

    it('fails startup for a plugin bringing an invalid or duplicate extension', () => {
        const cli = createQdServer();
        disposables.push(() => {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        });
        cli.builder.addConsoleExtension(marketplace);
        expect(() => cli.mountPlugin({ prefix: '/m', router: Router(), qdRoutes: false, consoleExtensions: [marketplace] })).toThrow(
            'Console extension already registered: marketplace',
        );
        expect(() => cli.mountPlugin({ prefix: '/n', router: Router(), qdRoutes: false, consoleExtensions: [{ id: 'n', title: 'N', entry: 'n.js' }] })).toThrow(
            'invalid Console extension: n: entry must be',
        );
    });

    it('needs a sign-in, on an open and on a protected server', async () => {
        const open = serverWithAdmin((c) => c.builder.addConsoleExtension(marketplace));
        expect((await request(open.cli.app).get(`${V1}/console/extensions`)).status).toBe(401);

        const cli = createQdServer();
        const users = new QdUsersBuilder().setOptions({ defaultAdminPassword: 'root-pass-123' }).build(cli.eventBus);
        await users.ready;
        cli.mountPlugin(users);
        cli.builder.addConsoleExtension(marketplace);
        const admin = new QdAdminBuilder().setAuthProvider(users.serverAuth).build({
            registry: cli.registry,
            eventSocketManager: cli.eventSocketManager,
            builder: cli.builder,
            broadcastFn: () => {},
        });
        cli.mountPlugin(admin);
        disposables.push(() => {
            admin.dispose();
            users.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        });
        expect((await request(cli.app).get(`${V1}/console/extensions`)).status).toBe(401);
        const login = await request(cli.app).post(`${V1}/sessions`).send({ username: 'root', password: 'root-pass-123' });
        const res = await request(cli.app).get(`${V1}/console/extensions`).set('Authorization', `Bearer ${login.body.token}`);
        expect(res.status).toBe(200);
        // Besides the users plugin's own pages (tokens, audit) when their builds are present
        expect(res.body.extensions.map((e: QdConsoleExtension) => e.id)).toContain('marketplace');
    });
});

describe('a mounted plugin: assetRoutes', () => {
    it('serves each handler at its prefix outside the API, without sign-in; unhandled paths fall through', async () => {
        const cli = createQdServer();
        cli.mountPlugin({
            prefix: '/api/v1/qd/x',
            router: Router(),
            assetRoutes: [
                {
                    prefix: '/qd/assets-test',
                    handler: (req, res, next) => (req.url === '/hello.js' ? void res.type('text/javascript').send('ok') : next()),
                },
            ],
        });
        try {
            expect((await request(cli.app).get('/qd/assets-test/hello.js')).text).toBe('ok');
            expect((await request(cli.app).get('/qd/assets-test/other.js')).status).toBe(404);
        } finally {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
    });
});
