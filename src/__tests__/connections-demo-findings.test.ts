/** Findings from running the demo against the Console: the sqlite folder, readable test messages, implicit uses that do not block a delete. */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { dataExplorerConnectionTester, describeConnectionError, type CliPluginLogger, type CliResolvedConnection } from '@qodalis/cli-server-abstractions';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { CliConnections } from '../connections/cli-connections';
import { JsonFileConnectionStore } from '../connections/connection-stores';
import { testReachable } from '../connections/connection-test';
import { settingsUsingConnection } from '../connections/connection-settings';
import { sqlConnectionTester } from '../../plugins/databases/plugin';

const logger = (): CliPluginLogger => ({ debug() {}, info() {}, warn() {}, error() {} });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

async function service() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-demo-findings-'));
    const secrets = new CliSecrets({
        store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
        keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 3).toString('hex') }, dataDir: dir, allowGenerated: false }),
        logger: logger(),
    });
    await secrets.start();
    const connections = new CliConnections({ store: new JsonFileConnectionStore(path.join(dir, 'connections.json')), secrets, logger: logger(), dataDir: dir });
    await connections.start();
    closers.push(() => {
        connections.stop();
        secrets.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return { connections, dir };
}

/** A port nothing listens on. */
const closedPort = (): Promise<number> =>
    new Promise((resolve) => {
        const server = net.createServer();
        server.listen(0, '127.0.0.1', () => {
            const port = (server.address() as net.AddressInfo).port;
            server.close(() => resolve(port));
        });
    });

describe('a sqlite connection with a relative file', () => {
    it('creates <dataDir>/connections (0700) on save and again before it is opened', async () => {
        const { connections, dir } = await service();
        const folder = path.join(dir, 'connections');
        expect(fs.existsSync(folder)).toBe(false);
        await connections.create({ name: 'demo', type: 'sqlite', settings: { file: 'demo.db' } });
        expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
        fs.rmSync(folder, { recursive: true });
        // resolved (about to be opened): the folder is back
        expect(connections.resolve('demo')?.connectionString).toBe(path.join(folder, 'demo.db'));
        expect(fs.existsSync(folder)).toBe(true);
    });

    it('an update to another relative file makes its folder; an absolute file makes none', async () => {
        const { connections, dir } = await service();
        await connections.create({ name: 'demo', type: 'sqlite', settings: { file: 'a.db' } });
        const { record } = await connections.update('demo', { settings: { file: 'nested/b.db' } }, 1);
        expect(record.version).toBe(2);
        expect(fs.existsSync(path.join(dir, 'connections', 'nested'))).toBe(true);
        const abs = path.join(dir, 'elsewhere', 'x.db');
        await connections.create({ name: 'abs', type: 'sqlite', settings: { file: abs } });
        expect(fs.existsSync(path.dirname(abs))).toBe(false);
    });
});

describe('describeConnectionError', () => {
    const target = { host: 'localhost', port: 5432, user: 'alice' };
    const aggregate = Object.assign(new AggregateError([Object.assign(new Error('connect ECONNREFUSED ::1:5432'), { code: 'ECONNREFUSED' })], ''), { code: 'ECONNREFUSED' });

    it('names what happened in words, for the codes Node gives (an AggregateError has an empty message)', () => {
        expect(aggregate.message).toBe('');
        expect(describeConnectionError(aggregate, target)).toBe('connection refused (localhost:5432)');
        expect(describeConnectionError(new AggregateError([Object.assign(new Error(''), { code: 'ECONNREFUSED' })], ''), target)).toBe('connection refused (localhost:5432)');
        expect(describeConnectionError(Object.assign(new Error('getaddrinfo ENOTFOUND db.example.com'), { code: 'ENOTFOUND' }), { host: 'db.example.com', port: 5432 })).toBe('host not found (db.example.com)');
        expect(describeConnectionError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }), target, 10)).toBe('timed out after 10 s');
        expect(describeConnectionError(new Error('Connection terminated due to connection timeout'), target, 5)).toBe('timed out after 5 s');
        expect(describeConnectionError(Object.assign(new Error('x'), { code: 'EHOSTUNREACH' }), target)).toBe('host unreachable (localhost:5432)');
    });

    it('authentication failures of every driver become one sentence naming the user, never the password', () => {
        for (const message of ['password authentication failed for user "alice"', "Access denied for user 'alice'@'10.0.0.1' (using password: YES)", "Login failed for user 'alice'.", 'Authentication failed.', 'WRONGPASS invalid username-password pair', 'ACCESS_REFUSED - Login was refused using authentication mechanism PLAIN', 'Request failed with status code 401']) {
            expect(describeConnectionError(new Error(message), target), message).toBe('authentication failed for user alice');
        }
        expect(describeConnectionError(new Error('Authentication failed.'), { host: 'h', port: 1 })).toBe('authentication failed');
    });

    it('any other message stays, an empty one says the connection could not be opened', () => {
        expect(describeConnectionError(new Error('database "x" does not exist'), target)).toBe('database "x" does not exist');
        expect(describeConnectionError(new Error(''), target)).toBe('the connection could not be opened');
        expect(describeConnectionError('plain text', target)).toBe('plain text');
    });
});

describe('what the tests answer when the server is down', () => {
    it('the TCP fallback says connection refused with the host and port', async () => {
        const port = await closedPort();
        const resolved: CliResolvedConnection = { name: 'x', type: 'weird', kind: 'weird', settings: { host: '127.0.0.1', port } };
        const result = await testReachable(resolved, undefined, 2000);
        expect(result).toEqual({ ok: false, message: `connection refused (127.0.0.1:${port})` });
    });

    it('the SQL tester answers the same for a postgres connection to a closed port, without the password or the connection string', async () => {
        const port = await closedPort();
        const resolved: CliResolvedConnection = { name: 'pg', type: 'postgres', kind: 'sql', settings: { host: 'localhost', port, username: 'alice', password: 'hunter2hunter2' }, connectionString: `postgres://alice:hunter2hunter2@localhost:${port}/db` };
        const result = await sqlConnectionTester('postgres', os.tmpdir())(resolved);
        expect(result.ok).toBe(false);
        expect(result.message).toBe(`connection refused (localhost:${port})`);
        expect(JSON.stringify(result)).not.toMatch(/hunter2|postgres:\/\//);
    });
});

describe('the data explorer tester (mongodb, redis, elasticsearch, mssql, mysql, postgres, sqlite)', () => {
    it('a refused connection is "connection refused (host:port)" even when the provider would fail with an empty message', async () => {
        const port = await closedPort();
        const type = { type: 'x', language: 'sql', defaultOutputFormat: 'table', create: () => { throw new Error(''); } } as never;
        const result = await dataExplorerConnectionTester(type)({ name: 'm', type: 'mongodb', kind: 'mongodb', settings: { host: 'localhost', port }, connectionString: `mongodb://localhost:${port}` });
        expect(result).toEqual({ ok: false, message: `connection refused (localhost:${port})` });
    });

    it('an empty provider error becomes the generic sentence; an authentication error names the user', async () => {
        const server = net.createServer((s) => s.end());
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        closers.push(() => server.close());
        const port = (server.address() as net.AddressInfo).port;
        const connection = { name: 'm', type: 'redis', kind: 'redis', settings: { host: '127.0.0.1', port, username: 'bob' } } as CliResolvedConnection;
        const failing = (message: string) => ({ type: 'x', language: 'sql', defaultOutputFormat: 'table', create: () => { throw new Error(message); } }) as never;
        expect((await dataExplorerConnectionTester(failing(''))(connection)).message).toBe('the connection could not be opened');
        expect((await dataExplorerConnectionTester(failing('WRONGPASS invalid username-password pair'))(connection)).message).toBe('authentication failed for user bob');
    });
});

describe('implicit uses do not block deleting the default', () => {
    it('only explicit uses block; a delete that has only implicit ones goes through and the next connection becomes the default', async () => {
        const { connections } = await service();
        await connections.create({ name: 'one', type: 'sqlite', settings: { file: 'a.db' } });
        await connections.create({ name: 'two', type: 'sqlite', settings: { file: 'b.db' } });
        expect(connections.get('one')?.isDefault).toBe(true);
        const implicit = { kind: 'setting' as const, provider: 'data-explorer', section: 'settings', key: 'database', implicit: true as const };
        connections.addUsageProvider((n) => (n === 'one' ? [implicit] : []));
        expect(await connections.delete('one')).toBe(true);
        expect(connections.get('two')?.isDefault).toBe(true);
    });

    it('an explicit use still blocks, next to implicit ones', async () => {
        const { connections } = await service();
        await connections.create({ name: 'one', type: 'sqlite', settings: { file: 'a.db' } });
        connections.addUsageProvider(() => [{ kind: 'setting', provider: 'a', section: 's', key: 'k', implicit: true }, { kind: 'source', source: 'orders' }]);
        await expect(connections.delete('one')).rejects.toMatchObject({ code: 'in_use' });
    });

    it('a setting with an empty value that falls back to the default is implicit; one that names the connection is not', async () => {
        const { connections } = await service();
        await connections.create({ name: 'one', type: 'sqlite', settings: { file: 'a.db' } });
        const declared = { kind: 'sql', optional: true } as never;
        const registry = {
            providers: [
                { id: 'p', connectionSettings: () => [{ section: 's', key: 'empty', value: '', connection: declared, requiresRestart: false }, { section: 's', key: 'named', value: 'one', connection: declared, requiresRestart: true }] },
            ],
        };
        const uses = settingsUsingConnection(registry as never, connections, 'one');
        expect(uses).toEqual([{ kind: 'setting', provider: 'p', section: 's', key: 'empty', implicit: true }, { kind: 'setting', provider: 'p', section: 's', key: 'named', requiresRestart: true }]);
    });
});
