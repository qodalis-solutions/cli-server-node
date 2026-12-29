/**
 * Re-review finding 5: the fields that say how a connection is trusted (ssl, tls, encrypt, trustServerCertificate, a CA, skipping the check) count as the
 * address: changing one on a saved connection asks for the credentials again. A name with `@` is never resolved by a reference (the fixture's list).
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { createConfigSecretResolver } from '../secrets/secret-settings';
import { V1, protect } from './command-test-helpers';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => unknown> = [];
afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
});

describe('changing how a connection is trusted asks for the credentials again', () => {
    const cases: Array<{ type: string; settings: Record<string, unknown>; change: Record<string, unknown>; secret: string }> = [
        { type: 'postgres', settings: { host: 'db.example.com', database: 'app', username: 'app', password: 'a-database-password-1' }, change: { ssl: 'require' }, secret: 'password' },
        { type: 'mysql', settings: { host: 'db.example.com', database: 'app', username: 'app', password: 'a-database-password-1' }, change: { ssl: 'require' }, secret: 'password' },
        { type: 'mssql', settings: { host: 'sql.example.com', database: 'app', username: 'app', password: 'a-database-password-1' }, change: { trustServerCertificate: true }, secret: 'password' },
        { type: 'mssql', settings: { host: 'sql.example.com', database: 'app', username: 'app', password: 'a-database-password-1' }, change: { encrypt: false }, secret: 'password' },
        { type: 'redis', settings: { host: 'cache.example.com', password: 'a-database-password-1' }, change: { tls: true }, secret: 'password' },
        { type: 'rabbitmq', settings: { host: 'mq.example.com', username: 'app', password: 'a-database-password-1' }, change: { tls: true }, secret: 'password' },
    ];
    for (const c of cases) {
        it(`${c.type}: ${Object.keys(c.change)[0]}`, async () => {
            const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-rereview-trust-'));
            const cli = createCliServer({ dataDir } as never);
            const { plugin, tokens } = await protect(cli, { cw: ['connections:read', 'connections:write', 'secrets:read', 'commands:execute'] });
            // removed last, after what still writes there has stopped
            closers.push(async () => {
                await new Promise((r) => setTimeout(r, 600));
                fs.rmSync(dataDir, { recursive: true, force: true });
            });
            closers.push(() => plugin.dispose());
            await cli.serverPlugins.ready();
            closers.push(() => {
                cli.builder.connections?.stop();
                cli.builder.secrets?.stop();
                cli.builder.secretMounts?.stop();
            });
            const con = (method: 'get' | 'put' | 'post', url: string, body?: unknown) => {
                const r = request(cli.app)[method](`${V1}/connections${url}`).set(bearer(tokens.cw));
                return body === undefined ? r : r.send(body as object);
            };
            expect((await con('post', '', { name: 'main', type: c.type, settings: c.settings })).status).toBe(201);
            const version = (await con('get', '/main')).body.version;
            const res = await con('put', '/main', { settings: c.change, expectedVersion: version });
            expect(res.status).toBe(400);
            expect(res.body.fields[c.secret]).toBe(fixture.secretReferences.addressChanged);
            // the same change with the credentials sent again is accepted
            const again = await con('put', '/main', { settings: { ...c.change, [c.secret]: 'a-database-password-2' }, expectedVersion: version });
            expect(again.status).toBe(200);
        });
    }
});

describe('a name with @ is never resolved by a reference (the fixture list)', () => {
    it('is refused like a missing secret, and an administrator hears why', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-rereview-at-'));
        closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        const vault = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 's.json')), keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: dir, allowGenerated: false }), logger: { debug() {}, info() {}, warn() {}, error() {} } } as never);
        await vault.start();
        closers.push(() => vault.stop());
        await vault.set('db', 'a-base-value-12345');
        await vault.set('db@prod', 'a-prod-value-12345');
        const resolver = createConfigSecretResolver(vault);
        const person = (admin: boolean) => ({ hasPermission: (p: string) => admin && p === 'secrets:admin', caller: { userName: 'ann', groups: [] } }) as never;
        for (const name of fixture.secretReferences.atIsUnresolved as string[]) {
            expect(resolver.check(name, person(false)), name).toBe(fixture.secretReferences.refusal);
            expect(resolver.check(name, person(true)), name).toBe(`there is no secret ${name}`);
        }
    });
});
