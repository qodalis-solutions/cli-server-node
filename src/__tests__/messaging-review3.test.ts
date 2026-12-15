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

describe('stored providers are shared by every process on the database', () => {
    it.each(STORES.filter((k) => k !== 'memory'))('a provider added, changed and removed in one process reaches the other within a minute (%s)', async (kind) => {
        const { webhookProviderType } = await import('../../plugins/messaging/index');
        const prefix = `M${Math.random().toString(36).slice(2, 10)}`;
        const clock = { now: new Date('2026-12-14T10:00:00Z') };
        let cleanup = async () => undefined as unknown;
        const shared: { databases?: ReturnType<CliDatabasesBuilder['build']>; connection?: ReturnType<typeof postgresConnection> } = {};
        if (kind === 'sqlite') {
            const db = new Database(':memory:');
            shared.databases = new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
            cleanup = async () => db.close();
        } else {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const driver = kind === 'postgres' ? require('pg') : require('mysql2/promise');
            const pool = kind === 'postgres' ? new driver.Pool({ connectionString: process.env.MESSAGING_TEST_PG, max: 6 }) : driver.createPool({ uri: process.env.MESSAGING_TEST_MYSQL, connectionLimit: 6 });
            shared.connection = kind === 'postgres' ? postgresConnection(pool) : mysqlConnection(pool);
            cleanup = async () => {
                const quote = (n: string) => (kind === 'postgres' ? `"${n}"` : `\`${n}\``);
                for (const base of [...MESSAGING_TABLES].reverse().concat(['Migrations', 'MigrationRuns'] as never)) await pool.query(`DROP TABLE IF EXISTS ${quote(`${prefix}${base}`)}`);
                await pool.end();
            };
        }
        const build = () => {
            const b = new CliMessagingBuilder().tickMs(0).setClock(() => clock.now).secret('s').setConsoleDir(false).registerProviderType(webhookProviderType);
            return (kind === 'sqlite' ? b.useDatabase(shared.databases!, 'main') : b.useConnection(shared.connection!, { tablePrefix: prefix })).build();
        };
        const a = build();
        await a.ready;
        const b = build();
        await b.ready;
        const caller = { signedIn: false, can: () => true };
        try {
            await a.service.createProvider(caller, { id: 'hook', type: 'webhook', settings: { url: 'https://example.org/h' } });
            const ids = async () => (await b.service.listProviders(caller)).items.map((p: any) => p.id);
            // listed from the database at once; used (started) by the other process only after its next reload
            const started = () => (b.service as unknown as { providers: Map<string, unknown> }).providers.has('hook');
            expect(started()).toBe(false);
            await b.service.tick();
            expect(started()).toBe(true); // the first pass loads it
            await a.service.updateProvider(caller, 'hook', { enabled: false });
            await b.service.tick();
            expect(((b.service as unknown as { providers: Map<string, { record: { enabled: boolean } }> }).providers.get('hook')!.record.enabled)).toBe(true); // within the minute: unchanged
            clock.now = new Date(clock.now.getTime() + 61_000);
            await b.service.tick();
            expect(((b.service as unknown as { providers: Map<string, { record: { enabled: boolean } }> }).providers.get('hook')!.record.enabled)).toBe(false);
            await a.service.deleteProvider(caller, 'hook');
            clock.now = new Date(clock.now.getTime() + 61_000);
            await b.service.tick();
            expect(started()).toBe(false);
            expect(await ids()).toEqual([]);
        } finally {
            await a.dispose();
            await b.dispose();
            await cleanup();
        }
    });
});

describe('a send forced to an unknown provider', () => {
    it('reloads the stored providers once before failing permanently', async () => {
        const { webhookProviderType } = await import('../../plugins/messaging/index');
        const db = new Database(':memory:');
        const databases = new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
        const clock = { now: new Date('2026-12-14T10:00:00Z') };
        const build = () => new CliMessagingBuilder().tickMs(0).setClock(() => clock.now).secret('s').setConsoleDir(false).registerProviderType(webhookProviderType).useDatabase(databases, 'main').build();
        const a = build();
        await a.ready;
        const b = build();
        await b.ready;
        const caller = { signedIn: false, can: () => true };
        try {
            await b.service.tick(); // b's first reload: nothing stored yet
            await a.service.createProvider(caller, { id: 'hook', type: 'webhook', settings: { url: 'http://127.0.0.1:1/h' } });
            const known = () => (b.service as unknown as { providers: Map<string, unknown> }).providers.has('hook');
            expect(known()).toBe(false);
            // inside the minute: the timed reload does not run, the forced send finds the provider anyway
            const sent = await b.service.send({ channel: 'chat', to: ['room'], text: 'T', provider: 'hook' } as never);
            await b.service.tick();
            expect(known()).toBe(true);
            const message = (await b.store.getMessage(sent.ids[0]))!;
            expect(String(message.error ?? '')).not.toMatch(/^no provider/);
            // a name nobody stored still fails, once reloaded
            const lost = await b.service.send({ channel: 'chat', to: ['room'], text: 'T', provider: 'nobody' } as never);
            await b.service.tick();
            const failed = (await b.store.getMessage(lost.ids[0]))!;
            expect([failed.status, failed.error]).toEqual(['failed', 'no provider for the chat channel named nobody']);
        } finally {
            await a.dispose();
            await b.dispose();
            db.close();
        }
    });
});

describe.each(STORES)('a provider reload does not race local provider changes (%s)', (kind) => {
    it('a reload that read the store before a local create/update/delete finished does not drop or revert it, and reloads share one run', async () => {
        const { webhookProviderType } = await import('../../plugins/messaging/index');
        const h = await startMessaging(kind, { configure: (b) => b.registerProviderType(webhookProviderType) });
        harnesses.push(h);
        const service = h.plugin.service;
        const store = h.plugin.store as unknown as { listProviders: () => Promise<unknown[]> };
        const caller = { signedIn: false, can: () => true };
        const providers = () => (service as unknown as { providers: Map<string, { record?: { enabled: boolean } }> }).providers;
        const original = store.listProviders.bind(store);
        // every list is answered late, and with what the store held when the list was asked
        let calls = 0;
        store.listProviders = async () => {
            calls++;
            const snapshot = await original();
            await new Promise((r) => setTimeout(r, 60));
            return snapshot;
        };
        try {
            // created while a reload is reading: kept
            const reload = service.reloadProviders();
            const second = service.reloadProviders(); // shares the run in flight
            await service.createProvider(caller, { id: 'hook', type: 'webhook', settings: { url: 'http://127.0.0.1:1/h' } });
            await Promise.all([reload, second]);
            expect(providers().has('hook')).toBe(true);
            expect((await original()).length).toBe(1);
            // updated while a reload is reading: not reverted to the old record
            const r2 = service.reloadProviders();
            await service.updateProvider(caller, 'hook', { enabled: false });
            await r2;
            expect(providers().get('hook')!.record!.enabled).toBe(false);
            // deleted while a reload is reading: not brought back
            const r3 = service.reloadProviders();
            await service.deleteProvider(caller, 'hook');
            await r3;
            expect(providers().has('hook')).toBe(false);
            expect(calls).toBeGreaterThan(3);
        } finally {
            store.listProviders = original;
        }
    });
});

describe('shutdown on every normal stop', () => {
    const slowProvider = () => {
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        const provider = { id: 'p', type: 'fake', channels: ['email'] as const, async send(): Promise<{ providerMessageId: string; status: 'sent' }> { await held; return { providerMessageId: 'x', status: 'sent' }; } };
        return { provider, release };
    };

    it('closing the HTTP server waits for the sends in flight and stops claiming', async () => {
        const http = await import('http');
        const { provider, release } = slowProvider();
        const h = await startMessaging('memory', { configure: (b) => b.addProvider(provider as never) });
        harnesses.push(h);
        const server = http.createServer(h.cli.app);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        h.cli.eventSocketManager.attach(server);
        const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail())).body;
        const tick = h.plugin.service.tick();
        await new Promise((r) => setTimeout(r, 100));
        await new Promise<void>((r) => server.close(() => r()));
        // the hooks are running: the send is still held, so the message is not finished yet
        await new Promise((r) => setTimeout(r, 100));
        expect((await h.plugin.store.getMessage(id))!.status).toBe('sending');
        release();
        await tick;
        expect((await h.plugin.store.getMessage(id))!.status).toBe('sent');
        // no more claims after the stop began
        const later = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ to: ['z@example.com'] }))).body.id;
        await h.plugin.service.tick();
        expect((await h.plugin.store.getMessage(later))!.status).toBe('queued');
    });

    it('SIGTERM runs the shutdown hooks before the process ends (once)', async () => {
        const { provider, release } = slowProvider();
        const h = await startMessaging('memory', { configure: (b) => b.addProvider(provider as never) });
        harnesses.push(h);
        let ran = 0;
        h.cli.builder.restart.onShutdown('probe', () => void ran++);
        // another listener exists, so the handler does not re-raise the signal and end the test process
        const other = () => undefined;
        process.on('SIGTERM', other);
        try {
            process.emit('SIGTERM');
            process.emit('SIGTERM');
            await new Promise((r) => setTimeout(r, 50));
            expect(ran).toBe(1);
        } finally {
            process.off('SIGTERM', other);
            release();
        }
    });
});
