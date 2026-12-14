/** The SMTP provider against a fake SMTP server in this process (smtp-server): delivery, auth, rejected recipients, temporary errors. */
import { describe, it, expect, afterEach } from 'vitest';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import type { AddressInfo } from 'net';
import { createServer } from 'net';
import { ProviderError, type OutboundMessage } from '../../plugins/messaging/index';
import { smtpProviderType } from '../../plugins/messaging-smtp/index';
import { ADMIN, startMessaging, type Harness } from './messaging/messaging-test-helpers';
import request from 'supertest';

interface Received {
    from: string;
    to: string[];
    data: string;
    user?: string;
}

const servers: SMTPServer[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
});

async function fakeSmtp(options: Partial<SMTPServerOptions> = {}, reject: Record<string, number> = {}) {
    const received: Received[] = [];
    const server = new SMTPServer({
        authOptional: true,
        disabledCommands: ['STARTTLS'],
        onAuth(auth, _session, cb) {
            if (auth.username === 'user' && auth.password === 'pass') cb(null, { user: auth.username });
            else cb(new Error('Invalid username or password'));
        },
        onRcptTo(address, _session, cb) {
            const code = reject[address.address];
            if (code) {
                const err = Object.assign(new Error(code >= 500 ? 'Mailbox unavailable' : 'Try again later'), { responseCode: code });
                return cb(err);
            }
            cb();
        },
        onData(stream, session, cb) {
            const chunks: Buffer[] = [];
            stream.on('data', (c) => chunks.push(c));
            stream.on('end', () => {
                received.push({ from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '', to: session.envelope.rcptTo.map((r) => r.address), data: Buffer.concat(chunks).toString('utf8'), user: (session as { user?: string }).user });
                cb();
            });
        },
        ...options,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return { port: (server.server.address() as AddressInfo).port, received };
}

const make = (port: number, extra: Record<string, unknown> = {}) =>
    smtpProviderType.create('smtp', { host: '127.0.0.1', port, from: 'Qodalis <noreply@example.com>', security: 'none', rejectUnauthorized: false, ...extra }, { fetch, now: () => new Date(), capture: async () => undefined });
const msg = (extra: Partial<OutboundMessage> = {}): OutboundMessage => ({ id: 'M1', channel: 'email', to: ['ana@example.com'], subject: 'Hello Ünïcode', text: 'Plain body', category: 'transactional', tags: [], priority: 'normal', ...extra });

describe('smtp Message-Id and partially accepted recipients', () => {
    it('the Message-Id carries the domain of the From address', async () => {
        const { port, received } = await fakeSmtp();
        await make(port, { from: 'Acme <news@mail.acme.test>' }).send(msg());
        expect(received[0].data).toMatch(/^Message-ID: <[^@>]+@mail\.acme\.test>$/im);
    });

    it('accepted plus 4xx-refused is sent and names the addresses not accepted; a 550 one is invalid', async () => {
        const { port } = await fakeSmtp({}, { 'busy@example.com': 450, 'gone@example.com': 550 });
        const result = await make(port).send(msg({ to: ['ana@example.com', 'busy@example.com', 'gone@example.com'] }));
        expect([result.status, result.notAccepted, result.invalidAddresses]).toEqual(['sent', ['busy@example.com'], ['gone@example.com']]);
    });
});

describe('smtp with STARTTLS required but not offered', () => {
    it('is a temporary error (configuration), so the next provider may work', async () => {
        const { port } = await fakeSmtp();
        const provider = make(port, { security: 'starttls' });
        const err = await provider.send(msg()).then(() => undefined, (e: ProviderError) => e);
        expect([err?.permanent, err?.invalidAddresses ?? []]).toEqual([false, []]);
    });
});

describe('smtp certificate warning', () => {
    it('logs a warning and reports certificateVerified=false when the certificate is not verified', () => {
        const warnings: string[] = [];
        const deps = { fetch, now: () => new Date(), capture: async () => undefined, logger: { info() {}, warn: (m: string) => warnings.push(m) } };
        const loose = smtpProviderType.create('a', { host: 'mail.example.com', from: 'a@example.com', rejectUnauthorized: false }, deps) as unknown as { certificateVerified: boolean };
        expect(loose.certificateVerified).toBe(false);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/does not verify the server certificate/);
        const strict = smtpProviderType.create('b', { host: 'mail.example.com', from: 'a@example.com' }, deps) as unknown as { certificateVerified: boolean };
        expect(strict.certificateVerified).toBe(true);
        expect(warnings).toHaveLength(1);
    });
});

describe('smtp provider', () => {
    it('delivers the message: envelope, headers, subject, text and html parts, the unsubscribe headers', async () => {
        const { port, received } = await fakeSmtp();
        const result = await make(port).send(msg({ to: ['ana@example.com', 'bob@example.com'], html: '<p>HTML body</p>', headers: { 'List-Unsubscribe': '<https://api.example.com/u?t=1>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }));
        expect(result.status).toBe('sent');
        expect(result.providerMessageId).toMatch(/^<.+@example\.com>$/);
        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({ from: 'noreply@example.com', to: ['ana@example.com', 'bob@example.com'] });
        const raw = received[0].data;
        expect(raw).toMatch(/From: Qodalis <noreply@example\.com>/);
        expect(raw).toMatch(/To: ana@example\.com, bob@example\.com/);
        expect(raw).toMatch(/Subject: =\?UTF-8\?/);
        expect(raw).toContain('List-Unsubscribe: <https://api.example.com/u?t=1>');
        expect(raw).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
        expect(raw).toContain('Plain body');
        expect(raw).toContain('<p>HTML body</p>');
        expect(raw).toMatch(/Content-Type: multipart\/alternative/);
    });

    it('authenticates when a user is set; a wrong password is a (temporary) error and test() says so', async () => {
        const { port, received } = await fakeSmtp({ authOptional: false });
        await make(port, { user: 'user', password: 'pass' }).send(msg());
        expect(received[0].user).toBe('user');
        const bad = make(port, { user: 'user', password: 'wrong' });
        const err = await bad.send(msg()).then(() => undefined, (e: ProviderError) => e);
        expect(err).toBeInstanceOf(ProviderError);
        expect(err).toMatchObject({ permanent: false, code: 'auth' });
        await expect(bad.test!()).rejects.toThrow(/Invalid username or password/);
        await make(port, { user: 'user', password: 'pass' }).test!();
    });

    it('a 550 for the recipient is permanent and names the address (suppressed); a 451 is temporary; a closed port is temporary', async () => {
        const { port } = await fakeSmtp({}, { 'gone@example.com': 550, 'busy@example.com': 451 });
        const p = make(port);
        const rejected = await p.send(msg({ to: ['gone@example.com'] })).then(() => undefined, (e: ProviderError) => e);
        expect(rejected).toMatchObject({ permanent: true, code: 'smtp_550', invalidAddresses: ['gone@example.com'] });
        const busy = await p.send(msg({ to: ['busy@example.com'] })).then(() => undefined, (e: ProviderError) => e);
        expect(busy).toMatchObject({ permanent: false });
        // one good, one bad recipient: sent, the bad one reported
        const partial = await p.send(msg({ to: ['gone@example.com', 'ana@example.com'] }));
        expect(partial.invalidAddresses).toEqual(['gone@example.com']);
        const closed = await new Promise<number>((resolve) => {
            const s = createServer();
            s.listen(0, '127.0.0.1', () => {
                const free = (s.address() as AddressInfo).port;
                s.close(() => resolve(free));
            });
        });
        const down = await make(closed).send(msg()).then(() => undefined, (e: ProviderError) => e);
        expect(down).toMatchObject({ permanent: false });
    });

    it('security: none sends in the clear, starttls refuses a server that does not offer it, an unknown value is refused', async () => {
        const { port } = await fakeSmtp();
        await make(port, { security: 'none' }).send(msg());
        const refused = await make(port, { security: 'starttls' }).send(msg()).then(() => undefined, (e: ProviderError) => e);
        expect(refused).toBeInstanceOf(ProviderError);
        expect(() => smtpProviderType.create('s', { host: 'h', from: 'a@b.co', security: 'ssl' }, undefined as never)).toThrow('invalid settings: security');
    });

    it('settings are validated; the password is a secret of the type', () => {
        expect(() => smtpProviderType.create('s', { from: 'a@b.co' }, undefined as never)).toThrow('invalid settings: host');
        expect(() => smtpProviderType.create('s', { host: 'h' }, undefined as never)).toThrow('invalid settings: from');
        expect(() => smtpProviderType.create('s', { host: 'h', from: 'a@b.co', port: 70000 }, undefined as never)).toThrow('invalid settings: port');
        expect(smtpProviderType.settings.filter((s) => s.secret).map((s) => s.key)).toEqual(['password']);
    });

    it('through the server: an SMTP provider created in the API delivers a queued message and the log shows it sent', async () => {
        const { port, received } = await fakeSmtp();
        const h = await startMessaging('memory', { configure: (b) => b.registerProviderType(smtpProviderType) });
        harnesses.push(h);
        const created = await request(h.cli.app).post(`${ADMIN}/providers`).send({ id: 'mail', type: 'smtp', settings: { host: '127.0.0.1', port, from: 'noreply@example.com', security: 'none', password: 'pw-secret-9999', rejectUnauthorized: false } });
        expect(created.body.settings).toMatchObject({ host: '127.0.0.1', password: '••••9999' });
        const sent = (await request(h.cli.app).post(`${ADMIN}/send`).send({ channel: 'email', to: ['ana@example.com'], subject: 'Via SMTP', text: 'Body' })).body;
        await h.plugin.service.tick();
        expect((await request(h.cli.app).get(`${ADMIN}/messages/${sent.id}`)).body).toMatchObject({ status: 'sent', provider: 'mail' });
        expect(received[0].data).toContain('Via SMTP');
        const test = await request(h.cli.app).post(`${ADMIN}/providers/mail/test`);
        expect(test.body).toEqual({ ok: true });
    });
});
