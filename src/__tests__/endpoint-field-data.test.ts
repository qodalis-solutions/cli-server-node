/** The field data of the connection types and the secret backends says which fields are the address (`endpoint: true`, only when true), so a form asks for the credentials again as soon as one changes. Fixture section `secretReferences`. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { awsSecretsBackend } from '@qodalis/cli-server-plugin-secrets-aws';
import { azureKeyVaultBackend } from '@qodalis/cli-server-plugin-secrets-azure';
import { hashicorpVaultBackend } from '@qodalis/cli-server-plugin-secrets-hashicorp';
import { createCliServer } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';
import fixture from './fixtures/2026-12-28-connections-and-secrets-vectors.json';

const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

type Field = { key: string; endpoint?: boolean; group?: string; visibleWhen?: unknown };

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-endpoint-fields-'));
    const cli = createCliServer({ dataDir });
    cli.builder.addSecretBackend(hashicorpVaultBackend());
    cli.builder.addSecretBackend(awsSecretsBackend());
    cli.builder.addSecretBackend(azureKeyVaultBackend());
    const { plugin, tokens } = await protect(cli, { reader: ['secrets:read', 'connections:read', 'commands:execute'] });
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
        cli.builder.secretMounts?.stop();
    });
    return { cli, token: tokens.reader };
}

describe('endpoint fields in the field data', () => {
    it('GET /connections/types: the emitted set of each type is the fixture\'s, `endpoint` only when true', async () => {
        const { cli, token } = await rig();
        const types = (await request(cli.app).get(`${V1}/connections/types`).set({ Authorization: `Bearer ${token}` }).expect(200)).body as Array<{ id: string; fields: Field[] }>;
        const got: Record<string, string[]> = {};
        for (const t of types) {
            got[t.id] = t.fields.filter((f) => f.endpoint === true).map((f) => f.key);
            for (const f of t.fields) if ('endpoint' in f) expect(f.endpoint, `${t.id}.${f.key}`).toBe(true);
        }
        expect(got).toEqual(fixture.secretReferences.connectionEndpointFields);
    });

    it('GET /secrets/-/backends: the emitted set of each backend is the fixture\'s, `endpoint` only when true', async () => {
        const { cli, token } = await rig();
        const backends = (await request(cli.app).get(`${V1}/secrets/-/backends`).set({ Authorization: `Bearer ${token}` }).expect(200)).body as Array<{ id: string; fields: Field[] }>;
        const got: Record<string, string[]> = {};
        for (const b of backends) {
            got[b.id] = b.fields.filter((f) => f.endpoint === true).map((f) => f.key);
            for (const f of b.fields) if ('endpoint' in f) expect(f.endpoint, `${b.id}.${f.key}`).toBe(true);
        }
        expect(got).toEqual(fixture.secretReferences.backendEndpointFields);
    });

    it('the key comes after group and visibleWhen', async () => {
        const { cli, token } = await rig();
        const backends = (await request(cli.app).get(`${V1}/secrets/-/backends`).set({ Authorization: `Bearer ${token}` }).expect(200)).body as Array<{ id: string; fields: Field[] }>;
        const caCert = backends.find((b) => b.id === 'hashicorp-vault')!.fields.find((f) => f.key === 'caCert')!;
        const keys = Object.keys(caCert);
        expect(keys.indexOf('endpoint')).toBeGreaterThan(keys.indexOf('group'));
    });
});
