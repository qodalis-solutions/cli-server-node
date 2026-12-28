/** What a write did decides its audit entry, never a comparison of timestamps: writes in one millisecond are all audited. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';
import { JsonFileSecretStore } from '../secrets/secret-stores';
import { V1, protect } from './command-test-helpers';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

describe('putWithChange with a fixed clock', () => {
    it('says created, value, metadata, both and none from what happened', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-ms-'));
        try {
            const s = new CliSecrets({ store: new JsonFileSecretStore(path.join(dir, 's.json')), keys: loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 3).toString('hex') }, dataDir: dir, allowGenerated: false }), logger, now: () => 1_800_000_000_000 } as never);
            await s.start();
            const change = async (input: object) => (await s.putWithChange('a', input as never)).change;
            expect(await change({ value: 'first-value-123' })).toBe('created');
            expect(await change({ description: 'one' })).toBe('metadata');
            expect(await change({ description: 'two' })).toBe('metadata');
            expect(await change({ description: 'two' })).toBe('none');
            expect(await change({ value: 'second-value-12' })).toBe('value');
            expect(await change({ value: 'third-value-123', description: 'three' })).toBe('both');
            expect(await change({ value: 'third-value-123' })).toBe('none');
            s.stop();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('the PUT route', () => {
    const closers: Array<() => void> = [];
    afterEach(() => {
        vi.useRealTimers();
        for (const c of closers.splice(0).reverse()) c();
    });
    it('audits every update although the clock does not move', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-ms-api-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir } as never);
        const audit: Array<Record<string, any>> = [];
        cli.builder.setConfigAuditStore({ log: async (e: unknown) => void audit.push(e as never) } as never);
        const { plugin, tokens } = await protect(cli, { writer: ['secrets:read', 'secrets:write', 'commands:execute'] });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
        const put = (body: object) => request(cli.app).put(`${V1}/secrets/a`).set({ Authorization: `Bearer ${tokens.writer}` }).send(body);
        await put({ value: 'first-value-123' }).expect(201);
        await put({ description: 'one' }).expect(200);
        await put({ description: 'two' }).expect(200);
        await put({ description: 'two' }).expect(200);
        await put({ value: 'second-value-12' }).expect(200);
        vi.useRealTimers();
        await new Promise((r) => setTimeout(r, 30));
        expect(audit.map((e) => e.event)).toEqual(['secrets.create', 'secrets.update', 'secrets.update', 'secrets.set']);
    });
});
