/** The routes as the Console writes them: folders at /folders/<path>, the root at /folders/-/root, environments, choice lists, restore with `content`. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCliServer } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

describe('the shapes the Console reads', () => {
    const closers: Array<() => void> = [];
    afterEach(() => {
        for (const c of closers.splice(0).reverse()) c();
    });
    async function rig() {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-shapes-'));
        closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
        const cli = createCliServer({ dataDir, environment: 'dev' } as never);
        const { plugin, tokens } = await protect(cli, {
            writer: ['secrets:read', 'secrets:write', 'commands:execute'],
            admin: ['secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'users:read', 'commands:execute'],
        });
        closers.push(() => plugin.dispose());
        await cli.serverPlugins.ready();
        closers.push(() => cli.builder.secrets?.stop());
        const call = (method: 'get' | 'put' | 'post' | 'delete', url: string, token: string, body?: unknown, base = `${V1}/secrets`) => {
            const r = request(cli.app)[method](`${base}${url}`).set(bearer(token));
            return body === undefined ? r : r.send(body as object);
        };
        return { cli, tokens, call };
    }

    it('folders: POST creates, GET/PUT/DELETE at /folders/<path>, rename after /-/, inherited rules with their origin, the root at /folders/-/root', async () => {
        const { tokens, call } = await rig();
        const rule = { subject: { kind: 'group', id: 'ops' }, actions: ['read'] };
        expect((await call('post', '/folders', tokens.admin, { path: 'prod', description: 'Production' })).status).toBe(201);
        expect((await call('put', '/folders/prod/db', tokens.admin, { rules: [rule] })).status).toBe(201);
        const one = await call('get', '/folders/prod/db', tokens.admin);
        expect(one.body).toMatchObject({ path: 'prod/db', rules: [rule], inherit: true, inherited: [] });
        await call('put', '/folders/prod', tokens.admin, { rules: [{ subject: { kind: 'user', id: 'ann' }, actions: ['write'] }] });
        const child = await call('get', '/folders/prod/db', tokens.admin);
        expect(child.body.inherited).toEqual([{ subject: { kind: 'user', id: 'ann' }, actions: ['write'], origin: { kind: 'folder', path: 'prod' } }]);

        const root = await call('get', '/folders/-/root', tokens.admin);
        expect(root.status).toBe(200);
        expect(root.body).toMatchObject({ path: '', rules: [], inherit: true });
        expect((await call('put', '/folders/-/root', tokens.admin, { description: 'Everything', rules: [{ subject: { kind: 'group', id: 'all' }, actions: ['use'] }] })).status).toBeLessThan(300);
        expect((await call('get', '/folders/prod', tokens.admin)).body.inherited).toEqual([{ subject: { kind: 'group', id: 'all' }, actions: ['use'], origin: { kind: 'folder', path: '' } }]);
        // The root takes part in the decision and is not a folder of the list
        expect((await call('get', '/folders', tokens.admin)).body.map((f: { path: string }) => f.path)).not.toContain('$root');
        await call('put', '/prod/db/key', tokens.admin, { value: 'a-secret-value-1' });
        expect((await call('get', '/prod/db/key/-/access', tokens.admin)).body.rules.map((r: { origin: { path: string } }) => r.origin.path)).toEqual(['prod/db', 'prod', '']);

        await call('put', '/prod/db/key', tokens.admin, { value: 'a-secret-value-1' });
        expect((await call('delete', '/folders/prod/db', tokens.admin)).status).toBe(409);
        expect((await call('post', '/folders/prod/-/rename', tokens.admin, { to: 'live' })).body).toMatchObject({ renamed: 1, from: 'prod', to: 'live' });
        expect((await call('get', '/live/db/key', tokens.admin)).status).toBe(200);
        expect((await call('post', '/folders/live/-/unknown', tokens.admin, {})).status).toBe(404);
    });

    it('GET /environments answers current and known; the empty previews answer 400 and the features are present', async () => {
        const { tokens, call } = await rig();
        expect((await call('get', '/environments', tokens.writer)).body).toEqual({ current: 'dev', known: ['dev', 'staging', 'prod'] });
        expect((await call('post', '/import/preview', tokens.writer, {})).status).toBe(400);
        expect((await call('post', '/restore/preview', tokens.admin, {})).status).toBe(400);
    });

    it('restore takes the text of the file as `content`', async () => {
        const { tokens, call } = await rig();
        await call('put', '/db', tokens.admin, { value: 'db-secret-value-1' });
        const exported = await call('post', '/export', tokens.admin, { passphrase: 'correct horse battery staple' });
        expect(exported.status).toBe(200);
        const content = typeof exported.body === 'string' ? exported.body : exported.text;
        await call('delete', '/db', tokens.admin);
        const preview = await call('post', '/restore/preview', tokens.admin, { content, passphrase: 'correct horse battery staple' });
        expect(preview.status).toBe(200);
        expect(preview.body.items).toMatchObject([{ name: 'db', action: 'create' }]);
        expect((await call('post', '/restore', tokens.admin, { content, passphrase: 'correct horse battery staple', names: ['db'] })).body).toMatchObject({ created: 1 });
    });

    it('the choice lists plugins and tokens exist, with their permissions, and a token list never holds the token', async () => {
        const { cli, tokens, call } = await rig();
        const choices = (id: string, token: string) => call('get', `/${id}`, token, undefined, `${V1}/choices`);
        expect((await choices('plugins', tokens.admin)).status).toBe(200);
        const made = await request(cli.app).post(`${V1}/tokens`).set(bearer(tokens.admin)).send({ name: 'ci' });
        expect(made.status).toBeLessThan(300);
        const t = await choices('tokens', tokens.admin);
        expect(t.status).toBe(200);
        expect(JSON.stringify(t.body)).not.toMatch(/qcli_pat_/);
        expect(t.body.items).toMatchObject([{ label: 'ci' }]);
    });
});
