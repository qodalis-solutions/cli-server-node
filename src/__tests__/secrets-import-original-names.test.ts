/** An import renames keys (lower case, `_` as `-`) unless `keepNames`: the preview says so beside every name that changed, nothing is renamed silently. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';

const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

async function rig() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-orig-'));
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const cli = createCliServer({ dataDir } as never);
    const { plugin, tokens } = await protect(cli, { writer: ['secrets:read', 'secrets:write', 'commands:execute'] });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    const post = (url: string, body: object) => request(cli.app).post(`${V1}/secrets${url}`).set({ Authorization: `Bearer ${tokens.writer}` }).send(body);
    return { cli, tokens, post };
}

describe('the original name of an imported key', () => {
    const content = 'DB_PASSWORD=aaaaaaaaaa1\nPlain=bbbbbbbbbb2\nalready-fine=cccccccccc3\n';
    it('the preview says what each key became when it differs, and only then', async () => {
        const { post } = await rig();
        const res = await post('/import/preview', { format: 'env', content, folder: 'app' });
        expect(res.status).toBe(200);
        expect(res.body.items.map((r: { name: string; originalName?: string }) => [r.name, r.originalName ?? null])).toEqual([
            ['app/db-password', 'DB_PASSWORD'],
            ['app/plain', 'Plain'],
            ['app/already-fine', null],
        ]);
    });

    it('with keepNames nothing differs', async () => {
        const { post } = await rig();
        const res = await post('/import/preview', { format: 'env', content, keepNames: true });
        expect(res.body.items.every((r: { originalName?: string }) => r.originalName === undefined)).toBe(true);
    });

    it('rows that clash after the rename and the written result keep the original too', async () => {
        const { post } = await rig();
        const clash = await post('/import/preview', { format: 'env', content: 'A_B=aaaaaaaaaa1\nA-B=bbbbbbbbbb2\n' });
        expect(clash.body.items.map((r: { action: string; originalName?: string }) => [r.action, r.originalName ?? null])).toEqual([['create', 'A_B'], ['invalid', null]]);
        const done = await post('/import', { format: 'env', content });
        expect(done.body.items.find((i: { name: string }) => i.name === 'db-password')).toMatchObject({ originalName: 'DB_PASSWORD' });
    });
});
