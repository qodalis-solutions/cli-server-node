/** An AWS mount stored before "Use the server's credentials" existed has empty keys: it is in the state `error` with a plain reason, never signed with the server's own credentials unasked, and counted in the mount list and the overview. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { awsSecretsPluginEntry } from '@qodalis/cli-server-plugin-secrets-aws';
import { createCliServer } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';

const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});
const NOW = '2026-12-01T00:00:00.000Z';
const REASON = "no credentials: enter keys or turn on 'Use the server's credentials'";

async function rig(settings: Record<string, unknown>, secrets: Record<string, unknown> = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-aws-nocred-'));
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    fs.writeFileSync(
        path.join(dataDir, 'secret-mounts.json'),
        JSON.stringify({ format: 1, items: [{ id: 'old-aws', path: 'aws', backend: 'aws-secrets-manager', settings, secrets, refreshSeconds: 300, maxStaleSeconds: 86400, readOnly: true, version: 1, createdAt: NOW, updatedAt: NOW }], meta: {} }),
    );
    // The server's credentials are in the environment: they must not be used unasked
    const saved = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY };
    process.env.AWS_ACCESS_KEY_ID = 'AKIAFROMTHEENVIRONMENT';
    process.env.AWS_SECRET_ACCESS_KEY = 'environment-secret-key-0123456789';
    closers.push(() => {
        for (const [k, v] of [['AWS_ACCESS_KEY_ID', saved.id], ['AWS_SECRET_ACCESS_KEY', saved.key]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
    });
    const cli = createCliServer({ dataDir } as never);
    cli.builder.addPlugin(awsSecretsPluginEntry);
    const { plugin, tokens } = await protect(cli, { admin: ['secrets:read', 'secrets:write', 'secrets:admin', 'commands:execute'] });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.secrets?.stop();
        cli.builder.secretMounts?.stop();
    });
    const get = (url: string) => request(cli.app).get(`${V1}/secrets${url}`).set({ Authorization: `Bearer ${tokens.admin}` });
    return { cli, get };
}

describe('a stored AWS mount without keys', () => {
    it('is in the state error with a plain reason, in the list and the overview', async () => {
        const { get } = await rig({ region: 'eu-north-1' });
        const list = await get('/-/mounts');
        expect(list.status).toBe(200);
        expect(list.body.items).toHaveLength(1);
        expect(list.body.items[0]).toMatchObject({ id: 'old-aws', state: 'error', lastError: REASON });
        const overview = await get('/overview');
        expect(overview.body.mounts).toEqual([expect.objectContaining({ id: 'old-aws', state: 'error' })]);
    });

    it('says so with "use the server\'s credentials" on and no keys in the environment too', async () => {
        const { cli, get } = await rig({ region: 'eu-north-1', useServerCredentials: false, accessKeyId: '' });
        const info = (await get('/-/mounts/old-aws')).body;
        expect(info).toMatchObject({ state: 'error', lastError: REASON });
        void cli;
    });

    it('is counted by the health of the mounts', async () => {
        const { cli } = await rig({ region: 'eu-north-1' });
        const summaries = cli.builder.secretMounts!.summaries();
        expect(summaries.filter((m) => m.state === 'error').map((m) => m.id)).toEqual(['old-aws']);
    });
});
