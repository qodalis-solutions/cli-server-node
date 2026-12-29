/**
 * F2x: a use is counted with its real consumer (`setting:<provider>/<section>/<key>`, `flow:<id>`), the audit part of the activity reads the
 * users plugin's audit (no `setConfigAuditStore` needed) with the filter in the store query, and the expiry notification links to the Secrets tab.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliNotificationInput } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { SecretUsageStore } from '../secrets/secret-usage';
import { SecretExpiryMonitor } from '../secrets/secret-expiry-monitor';
import { createConfigSecretResolver } from '../secrets/secret-settings';
import { V1, protect } from './command-test-helpers';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-consumers-'));
    dirs.push(d);
    return d;
};

describe('a use is counted with its consumer', () => {
    const make = () => {
        const dir = tmp();
        const usage = new SecretUsageStore({ file: false });
        const secrets = new CliSecrets({
            store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
            keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: dir, allowGenerated: false }),
            logger,
            usage,
        } as never);
        return { secrets, usage };
    };

    it("a setting's read is counted as setting:<provider>/<section>/<key>; a probe (isSet) counts nothing; the old call without the setting keeps working as `setting`", async () => {
        const { secrets, usage } = make();
        await secrets.start();
        await secrets.set('shared-key', 'shared-value-1');
        const resolver = createConfigSecretResolver(secrets);
        expect(resolver.resolve('secret://shared-key', { provider: 'weather', section: 'api', key: 'apiKey' })).toBe('shared-value-1');
        expect(usage.consumers('shared-key').map((r) => r.consumer)).toEqual(['setting:weather/api/apiKey']);
        expect(resolver.resolve('secret://shared-key', { provider: 'weather', section: 'api', key: 'apiKey', probe: true })).toBe('shared-value-1');
        expect(usage.consumers('shared-key')[0].count).toBe(1);
        expect(resolver.resolve('secret://shared-key')).toBe('shared-value-1');
        expect(usage.consumers('shared-key').map((r) => r.consumer).sort()).toEqual(['setting', 'setting:weather/api/apiKey']);
        secrets.stop();
    });

    it("the server's flows.secrets service counts flow:<id> for a flow and plain `flow` for the old call without one", async () => {
        const dir = tmp();
        const cli = createCliServer({ dataDir: dir });
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        await cli.builder.secrets!.set('api-key', 'flow-key-value-1');
        const service = cli.builder.pluginServices.get<{ get(name: string, flow?: { id: string; name?: string }): string | null }>('flows.secrets')!;
        expect(service.get('api-key', { id: 'f-1', name: 'nightly' })).toBe('flow-key-value-1');
        expect(service.get('api-key')).toBe('flow-key-value-1');
        const consumers = (cli.builder.secrets as unknown as CliSecrets).usageOf('api-key').map((r) => r.consumer).sort();
        expect(consumers).toEqual(['flow', 'flow:f-1']);
    });
});

describe('the expiry notification', () => {
    it('links to the Secrets tab of the System page, filtered by the status', async () => {
        const dir = tmp();
        const clock = Date.parse('2026-12-28T12:00:00.000Z');
        const secrets = new CliSecrets({
            store: new JsonFileSecretStore(path.join(dir, 'secrets.json')),
            keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 1).toString('hex') }, dataDir: dir, allowGenerated: false }),
            logger,
            now: () => clock,
        } as never);
        await secrets.start();
        await secrets.put('old', { value: 'old-value-111', expiresAt: '2026-12-01T00:00:00Z' });
        await secrets.put('soon', { value: 'soon-value-11', expiresAt: '2026-12-30T00:00:00Z' });
        const notes: CliNotificationInput[] = [];
        const monitor = new SecretExpiryMonitor({
            secrets,
            notifications: { get: () => undefined, notify: (n: CliNotificationInput) => (notes.push(n), n as never), resolveMissing: () => undefined },
            publish: () => undefined,
            now: () => clock,
        } as never);
        monitor.check();
        expect(notes.map((n) => [n.data?.name, n.link]).sort()).toEqual([
            ['old', '/system/secrets?status=expired'],
            ['soon', '/system/secrets?status=due_soon'],
        ]);
        secrets.stop();
    });
});

describe('the activity reads the users plugin audit', () => {
    async function rig(withStore: boolean) {
        const dataDir = tmp();
        const cli = createCliServer({ dataDir } as never);
        const queries: Array<Record<string, unknown>> = [];
        if (withStore) {
            const audit: Array<Record<string, any>> = [];
            cli.builder.setConfigAuditStore({
                log: async (e: unknown) => void audit.push(e as never),
                getEntries: async (o: Record<string, unknown>) => (queries.push(o), [...audit].reverse().filter((e) => !o?.q || JSON.stringify(e).toLowerCase().includes(String(o.q).toLowerCase()))),
            } as never);
        }
        const { plugin, tokens } = await protect(cli, { writer: ['secrets:read', 'secrets:write', 'commands:execute'] });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        return { cli, tokens, queries };
    }

    it('on a server whose audit goes to the users plugin (no setConfigAuditStore), the audit entries of a secret are listed', async () => {
        const { cli, tokens } = await rig(false);
        await request(cli.app).put(`${V1}/secrets/prod/db`).set(bearer(tokens.writer)).send({ value: 'db-value-12345' }).expect(201);
        await request(cli.app).put(`${V1}/secrets/prod/db`).set(bearer(tokens.writer)).send({ value: 'db-value-67890' }).expect(200);
        await request(cli.app).put(`${V1}/secrets/prod/other`).set(bearer(tokens.writer)).send({ value: 'other-value-1' }).expect(201);
        // The audit write is not awaited by the route
        await new Promise((r) => setTimeout(r, 50));
        const res = await request(cli.app).get(`${V1}/secrets/prod/db/-/activity?kind=audit`).set(bearer(tokens.writer));
        expect(res.status).toBe(200);
        const events = res.body.items.map((i: { event: string }) => i.event).sort();
        expect(events).toEqual(['secrets.create', 'secrets.set']);
        expect(res.body.items.every((i: { details: string }) => i.details === 'prod/db')).toBe(true);
        expect(JSON.stringify(res.body)).not.toContain('db-value');
    });

    it('the filter goes to the store query (q), in bounded pages, never the whole log', async () => {
        const { cli, tokens, queries } = await rig(true);
        await request(cli.app).put(`${V1}/secrets/prod/db`).set(bearer(tokens.writer)).send({ value: 'db-value-12345' }).expect(201);
        await new Promise((r) => setTimeout(r, 50));
        await request(cli.app).get(`${V1}/secrets/prod/db/-/activity?kind=audit`).set(bearer(tokens.writer)).expect(200);
        expect(queries.length).toBeGreaterThan(0);
        for (const q of queries) {
            // the secret, and the folders above it (their rule changes are part of its activity)
            expect(['prod/db', 'prod']).toContain(q.q);
            expect(typeof q.limit).toBe('number');
            expect(q.limit as number).toBeLessThanOrEqual(500);
        }
    });
});
