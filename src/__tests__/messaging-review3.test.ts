/** Idempotency under a unique index (two servers on one database), key release after 24 h, events for recipients not accepted. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { CliDatabasesBuilder, mysqlConnection, postgresConnection, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { CliMessagingBuilder, MESSAGING_TABLES } from '../../plugins/messaging/index';
import { ADMIN, STORES, FakeProvider, startMessaging, type Harness } from './messaging/messaging-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});
const mail = (extra: object = {}) => ({ channel: 'email', to: ['a@example.com'], subject: 'S', text: 'T', ...extra });

describe.each(STORES)('idempotency key (%s)', (kind) => {
    it('a key older than 24 hours is released (the old message loses it) and can be used again', async () => {
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(new FakeProvider('p')) });
        harnesses.push(h);
        const send = async () => (await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ idempotencyKey: 'order-7' }))).body;
        const first = await send();
        h.advance(24 * 3600 + 1);
        const second = await send();
        expect(second.id).not.toBe(first.id);
        expect((await h.plugin.store.getMessage(first.id))!.idempotencyKey).toBeNull();
        expect((await h.plugin.store.getMessage(second.id))!.idempotencyKey).toBe('order-7');
        expect((await send()).id).toBe(second.id);
    });

    it('a recipient the provider could not take now is an event on a message that is sent', async () => {
        const p = new FakeProvider('p', ['email'], [{ providerMessageId: 'ok', status: 'sent', notAccepted: ['busy@example.com'] }]);
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(p) });
        harnesses.push(h);
        const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ to: ['a@example.com', 'busy@example.com'] }))).body;
        await h.plugin.service.tick();
        const m = (await request(h.cli.app).get(`${ADMIN}/messages/${id}`)).body;
        expect(m.status).toBe('sent');
        expect(m.events.map((e: any) => e.detail).join('|')).toMatch(/not accepted \(temporary\): b\*\*\*@example\.com/);
    });
});

describe('two servers on one database', () => {
    const kinds = STORES.filter((k) => k === 'sqlite' || k === 'postgres' || k === 'mysql');
    it.each(kinds)('concurrent sends with one key from two builders create one message (%s)', async (kind) => {
        const prefix = `M${Math.random().toString(36).slice(2, 10)}`;
        let cleanup = async () => undefined as unknown;
        const build = (): CliMessagingBuilder => {
            const b = new CliMessagingBuilder().tickMs(0).concurrency(1).secret('s').setConsoleDir(false).addProvider(new FakeProvider('p'));
            if (kind === 'sqlite') return b.useDatabase(shared.databases!, 'main');
            return b.useConnection(shared.connection!, { tablePrefix: prefix });
        };
        const shared: { databases?: ReturnType<CliDatabasesBuilder['build']>; connection?: ReturnType<typeof postgresConnection> } = {};
        if (kind === 'sqlite') {
            const db = new Database(':memory:');
            shared.databases = new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
            cleanup = async () => db.close();
        } else {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const driver = kind === 'postgres' ? require('pg') : require('mysql2/promise');
            const pool = kind === 'postgres' ? new driver.Pool({ connectionString: process.env.MESSAGING_TEST_PG, max: 10 }) : driver.createPool({ uri: process.env.MESSAGING_TEST_MYSQL, connectionLimit: 10 });
            shared.connection = kind === 'postgres' ? postgresConnection(pool) : mysqlConnection(pool);
            cleanup = async () => {
                const quote = (n: string) => (kind === 'postgres' ? `"${n}"` : `\`${n}\``);
                for (const base of [...MESSAGING_TABLES].reverse().concat(['Migrations', 'MigrationRuns'] as never)) await pool.query(`DROP TABLE IF EXISTS ${quote(`${prefix}${base}`)}`);
                await pool.end();
            };
        }
        const a = build().build();
        await a.ready;
        const b = build().build();
        await b.ready;
        try {
            const sends = await Promise.all(Array.from({ length: 16 }, (_, i) => (i % 2 ? a : b).service.send({ channel: 'email', to: ['x@example.com'], subject: 'S', text: 'T', idempotencyKey: 'dup-key' })));
            expect(new Set(sends.map((s) => s.id)).size).toBe(1);
            const all = await a.store.listMessages({ skip: 0, take: 100 } as never);
            expect(all.items.filter((m) => m.idempotencyKey === 'dup-key')).toHaveLength(1);
        } finally {
            await a.dispose();
            await b.dispose();
            await cleanup();
        }
    });
});

describe('deadline aborts the send', () => {
    it('a slow SMTP server cannot accept the message after the deadline: the connection is destroyed', async () => {
        const { SMTPServer } = await import('smtp-server');
        const { smtpProviderType } = await import('../../plugins/messaging-smtp/index');
        let accepted = 0;
        let connections = 0;
        const closed = new Set<string>();
        const server = new SMTPServer({
            onClose: (session) => void closed.add(session.id),
            authOptional: true,
            disabledCommands: ['STARTTLS'],
            onConnect(_s, cb) {
                connections++;
                cb();
            },
            onData(stream, session, cb) {
                stream.on('data', () => undefined);
                stream.on('end', () => setTimeout(() => (closed.has(session.id) ? cb(new Error('gone')) : (accepted++, cb())), 1500));
            },
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const port = (server.server.address() as { port: number }).port;
        try {
            const smtp = smtpProviderType.create('smtp', { host: '127.0.0.1', port, from: 'a@example.com', security: 'none' }, { fetch, now: () => new Date(), capture: async () => undefined });
            const h = await startMessaging('memory', { configure: (b) => b.addProvider(smtp).sendTimeouts({ sendDeadlineMs: 400 }) });
            harnesses.push(h);
            const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail())).body;
            await h.plugin.service.tick();
            const m = (await h.plugin.store.getMessage(id))!;
            expect([m.status, m.error]).toEqual(['queued', expect.stringContaining('did not finish')]);
            await new Promise((r) => setTimeout(r, 2000));
            expect(connections).toBe(1);
            expect(accepted).toBe(0); // the connection was closed, so the server never answered 250
        } finally {
            await new Promise((r) => server.close(() => r(undefined)));
        }
    });

    it('an HTTP provider call is aborted by the deadline (the signal reaches fetch)', async () => {
        let aborted = false;
        const hung: typeof fetch = (_url, init) =>
            new Promise((_res, reject) => {
                init?.signal?.addEventListener('abort', () => {
                    aborted = true;
                    reject(init.signal!.reason);
                });
            });
        const { webhookProviderType } = await import('../../plugins/messaging/index');
        const h = await startMessaging('memory', { configure: (b) => b.registerProviderType(webhookProviderType).setFetch(hung).providerTimeoutMs(60_000).sendTimeouts({ sendDeadlineMs: 100 }) });
        harnesses.push(h);
        await request(h.cli.app).post(`${ADMIN}/providers`).send({ id: 'w', type: 'webhook', settings: { url: 'https://hook.example/x' } });
        await request(h.cli.app).post(`${ADMIN}/send`).send({ channel: 'chat', to: ['1'], text: 'T' });
        await h.plugin.service.tick();
        expect(aborted).toBe(true);
    });
});

describe.each(STORES)('split sends and settings (%s)', (kind) => {
    it('concurrent duplicate push sends all answer with the full id set', async () => {
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(new FakeProvider('p', ['push'])) });
        harnesses.push(h);
        const sends = await Promise.all(Array.from({ length: 12 }, () => h.plugin.service.send({ channel: 'push', to: ['t1', 't2', 't3'], text: 'T', idempotencyKey: 'push-key' })));
        expect(new Set(sends.map((s) => JSON.stringify(s.ids))).size).toBe(1);
        expect(sends[0].ids).toHaveLength(3);
        expect((await h.plugin.store.listMessages({ channel: 'push', skip: 0, take: 100 } as never)).total).toBe(3);
    });

    it('a number setting is stored as a number even when the form sends text', async () => {
        const { smtpProviderType } = await import('../../plugins/messaging-smtp/index');
        const h = await startMessaging(kind, { configure: (b) => b.registerProviderType(smtpProviderType) });
        harnesses.push(h);
        const res = await request(h.cli.app).post(`${ADMIN}/providers`).send({ id: 'm', type: 'smtp', settings: { host: '127.0.0.1', port: '2525', from: 'a@example.com' } });
        expect(res.body.settings.port).toBe(2525);
        expect((await h.plugin.store.listProviders())[0].settings.port).toBe(2525);
        expect((await request(h.cli.app).post(`${ADMIN}/providers`).send({ id: 'n', type: 'smtp', settings: { host: 'h', port: 'abc', from: 'a@example.com' } })).body.field).toBe('port');
    });
});
