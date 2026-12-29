/** Body limits: 1 MB everywhere, 2 MB on an import and its preview, 3 MB on a restore and its preview, so the routes' own limits can be reached. */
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
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-body-limits-'));
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const cli = createCliServer({ dataDir } as never);
    const { plugin, tokens } = await protect(cli, { admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'] });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    const call = (method: 'put' | 'post', url: string, body: object) => request(cli.app)[method](`${V1}/secrets${url}`).set({ Authorization: `Bearer ${tokens.admin}` }).send(body);
    return { call };
}
const text = (n: number) => 'a'.repeat(n);

describe('body limits of the secrets API', () => {
    it('a restore reads a file of 1.5 MB: the route answers, not the parser', async () => {
        const { call } = await rig();
        for (const url of ['/restore', '/restore/preview']) {
            const res = await call('post', url, { file: text(1_500_000), passphrase: 'a-long-passphrase-123' });
            expect(res.status, url).toBe(400);
            expect(res.body.fields?.file).toBeUndefined();
            expect(res.body.error).not.toBe('request body too large');
        }
    });
    it('a restore file over 2,000,000 characters is refused by the route with its field', async () => {
        const { call } = await rig();
        for (const url of ['/restore', '/restore/preview']) {
            const res = await call('post', url, { file: text(2_100_000), passphrase: 'a-long-passphrase-123' });
            expect(res.status, url).toBe(400);
            expect(res.body.fields).toEqual({ file: 'is too large' });
        }
    });
    it('an import content over 1,000,000 characters is refused by the route with its field', async () => {
        const { call } = await rig();
        for (const url of ['/import', '/import/preview']) {
            const res = await call('post', url, { format: 'env', content: text(1_200_000) });
            expect(res.status, url).toBe(400);
            expect(res.body.fields).toEqual({ content: 'is too large' });
        }
    });
    it('an import body of 2.5 MB is 413, and so is a restore body of 3.5 MB', async () => {
        const { call } = await rig();
        for (const url of ['/import', '/import/preview']) {
            const res = await call('post', url, { format: 'env', content: text(2_500_000) });
            expect(res.status, url).toBe(413);
            expect(res.body).toEqual({ error: 'request body too large' });
        }
        for (const url of ['/restore', '/restore/preview']) {
            const res = await call('post', url, { file: text(3_500_000), passphrase: 'a-long-passphrase-123' });
            expect(res.status, url).toBe(413);
            expect(res.body).toEqual({ error: 'request body too large' });
        }
    });
    it('everywhere else 1 MB stays the limit', async () => {
        const { call } = await rig();
        const res = await call('put', '/x', { value: text(1_500_000) });
        expect(res.status).toBe(413);
        expect(res.body).toEqual({ error: 'request body too large' });
    });
    it('the duplicate-key check still runs on an import body', async () => {
        const { app, token } = await rigApp();
        const res = await request(app).post(`${V1}/secrets/import/preview`).set({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }).send('{"format":"env","content":"A=1","content":"B=2"}');
        expect(res.status).toBe(400);
        expect(res.body.fields).toEqual({ content: 'given twice' });
    });
});

async function rigApp() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-body-limits-'));
    closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const cli = createCliServer({ dataDir } as never);
    const { plugin, tokens } = await protect(cli, { admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'commands:execute'] });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    return { app: cli.app, token: tokens.admin };
}
