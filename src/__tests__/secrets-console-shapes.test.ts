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

    it('restore says the history of a file is not restored (historyRestored: false) in the preview and the result', async () => {
        const { tokens, call } = await rig();
        await call('put', '/db', tokens.admin, { value: 'db-secret-value-1' });
        await call('put', '/db', tokens.admin, { value: 'db-secret-value-2' });
        const exported = await call('post', '/export', tokens.admin, { passphrase: 'correct horse battery staple', history: true });
        const content = typeof exported.body === 'string' ? exported.body : exported.text;
        await call('delete', '/db', tokens.admin);
        const body = { content, passphrase: 'correct horse battery staple', names: ['db'] };
        expect((await call('post', '/restore/preview', tokens.admin, body)).body.historyRestored).toBe(false);
        const done = await call('post', '/restore', tokens.admin, body);
        expect(done.body).toMatchObject({ created: 1, historyRestored: false });
        expect((await call('get', '/db/-/versions', tokens.admin)).body.total).toBe(1);
    });

    it('resolved=true lists what an environment resolves: its own value (environment) or the base (fallback), with paging and access rules', async () => {
        const { tokens, call } = await rig();
        await call('put', '/a', tokens.admin, { value: 'a-base-value-1' });
        await call('put', '/b', tokens.admin, { value: 'b-base-value-1' });
        await call('put', '/b?env=prod', tokens.admin, { value: 'b-prod-value-1' });
        await call('put', '/c?env=prod', tokens.admin, { value: 'c-prod-value-1' }); // no base: not listed as a secret
        const own = await call('get', '/?env=prod', tokens.admin);
        expect(own.body.items.map((i: { name: string }) => i.name)).toEqual(['b']);
        const all = await call('get', '/?env=prod&resolved=true', tokens.admin);
        expect(all.body.total).toBe(2);
        expect(all.body.items).toMatchObject([{ name: 'a', fallback: true }, { name: 'b', environment: 'prod' }]);
        expect(all.body.items[1].fallback).toBeUndefined();
        expect((await call('get', '/?env=prod&resolved=true&size=1&page=2', tokens.admin)).body).toMatchObject({ total: 2, items: [{ name: 'b' }] });
        expect((await call('get', '/a?env=prod', tokens.admin)).status).toBe(404);
        expect((await call('get', '/a?env=prod&resolved=true', tokens.admin)).body).toMatchObject({ name: 'a', fallback: true });
        expect((await call('get', '/b?env=prod&resolved=true', tokens.admin)).body).toMatchObject({ name: 'b', environment: 'prod' });
    });

    it('rule subjects carry a read-only label where it can be resolved, in access, folders and the check; never stored', async () => {
        const { cli, tokens, call } = await rig();
        const users = (await request(cli.app).get(`${V1}/users`).set(bearer(tokens.root))).body;
        const admin = (Array.isArray(users) ? users : users.items).find((u: { name: string }) => u.name === 'admin');
        await call('put', '/db', tokens.admin, { value: 'db-secret-value-1' });
        const rules = [
            { subject: { kind: 'user', id: admin.id, label: 'ignored' }, actions: ['read'] },
            { subject: { kind: 'group', id: 'admins' }, actions: ['use'] },
            { subject: { kind: 'user', id: 'ghost' }, actions: ['use'] },
        ];
        const put = await call('put', '/db/-/rules', tokens.admin, { rules });
        expect(put.status).toBe(200);
        expect(put.body.access.rules[0].subject).toEqual({ kind: 'user', id: admin.id, label: 'admin' });
        expect(put.body.access.rules[2].subject).toEqual({ kind: 'user', id: 'ghost' });
        const access = await call('get', '/db/-/access', tokens.admin);
        expect(access.body.rules.map((r: { subject: object }) => r.subject)).toEqual([{ kind: 'user', id: admin.id, label: 'admin' }, { kind: 'group', id: 'admins', label: 'admins' }, { kind: 'user', id: 'ghost' }]);
        await call('put', '/folders/prod', tokens.admin, { rules: [rules[0]] });
        expect((await call('get', '/folders/prod', tokens.admin)).body.rules[0].subject.label).toBe('admin');
        const check = await call('get', `/-/access/check?name=db&subject=user:${admin.id}&action=read`, tokens.admin);
        expect(check.body.subject).toEqual({ kind: 'user', id: admin.id, label: 'admin' });
        expect(JSON.stringify(cli.builder.secrets!.explainAccess('db'))).not.toContain('label');
    });
});
