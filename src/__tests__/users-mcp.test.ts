/** The `users_*` MCP tools: read-only, behind users:read, built from an explicit list of fields. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createQdServer, QdServerResult } from '../create-qd-server';
import { QdUsersBuilder, UsersPluginResult } from '../../plugins/users/index';

const MCP = '/api/qd/mcp';
const V1 = '/api/v1/qd';
const ROOT_PASS = 'rootpass1';

let rpcId = 0;
const rpc = async (cli: QdServerResult, method: string, params: Record<string, unknown>, token: string) =>
    (await request(cli.app).post(MCP).set('Authorization', `Bearer ${token}`).send({ jsonrpc: '2.0', id: ++rpcId, method, params })).body;
const call = (cli: QdServerResult, name: string, args: Record<string, unknown>, token: string) => rpc(cli, 'tools/call', { name, arguments: args }, token);

describe('users MCP tools', () => {
    let cli: QdServerResult;
    let users: UsersPluginResult;
    const tokens: Record<string, string> = {};

    beforeAll(async () => {
        cli = createQdServer({ mcp: true });
        users = new QdUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setMinPasswordLength(4).build();
        await users.ready;
        cli.mountPlugin(users);
        const login = async (username: string, password: string) => (await request(cli.app).post(`${V1}/sessions`).send({ username, password })).body.token as string;
        tokens.root = await login('root', ROOT_PASS);
        const mk = async (name: string, permissions: string[]) => {
            await request(cli.app).post(`${V1}/groups`).set('Authorization', `Bearer ${tokens.root}`).send({ name: `${name}s`, description: `The ${name}s`, permissions }).expect(201);
            await request(cli.app).post(`${V1}/users`).set('Authorization', `Bearer ${tokens.root}`).send({ name, email: `${name}@x.io`, password: `${name}pass`, groups: [`${name}s`], data: { note: 'private' } }).expect(201);
            tokens[name] = await login(name, `${name}pass`);
        };
        await mk('runner', ['commands:execute']);
        await mk('reader', ['commands:execute', 'users:read']);
    });
    afterAll(() => users.dispose());

    const names = async (token: string) => ((await rpc(cli, 'tools/list', {}, token)).result.tools as any[]).filter((t) => t.name.startsWith('users_')).map((t) => t.name);

    it('are listed for users:read only, and are read-only tools', async () => {
        expect(await names(tokens.runner)).toEqual([]);
        expect(await names(tokens.reader)).toEqual(['users_list', 'users_get', 'users_groups']);
        const tools = (await rpc(cli, 'tools/list', {}, tokens.reader)).result.tools as any[];
        for (const t of tools.filter((x) => x.name.startsWith('users_'))) expect(t.annotations).toMatchObject({ readOnlyHint: true });
        expect((await call(cli, 'users_list', {}, tokens.runner)).error.message).toBe('Unknown tool: users_list');
    });

    it('users_list pages and filters; users_get shows the permissions of the groups; users_groups counts the members', async () => {
        const all = (await call(cli, 'users_list', {}, tokens.reader)).result.structuredContent;
        expect(all.total).toBe(3);
        expect(all.items.map((u: any) => u.name)).toEqual(['reader', 'root', 'runner']);
        expect(all.items[0]).toMatchObject({ name: 'reader', email: 'reader@x.io', groups: ['readers'], disabled: false });
        expect(all.items[0].lastSignIn).toEqual(expect.any(String));
        const filtered = (await call(cli, 'users_list', { q: 'runn', size: 1 }, tokens.reader)).result.structuredContent;
        expect(filtered).toMatchObject({ total: 1 });
        expect(filtered.items.map((u: any) => u.name)).toEqual(['runner']);
        expect((await call(cli, 'users_list', { page: 2, size: 2 }, tokens.reader)).result.structuredContent.items.map((u: any) => u.name)).toEqual(['runner']);
        const one = (await call(cli, 'users_get', { user: 'reader' }, tokens.reader)).result.structuredContent;
        expect(one).toMatchObject({ name: 'reader', groups: ['readers'], permissions: ['commands:execute', 'users:read'] });
        expect((await call(cli, 'users_get', { user: 'nobody' }, tokens.reader)).result).toMatchObject({ isError: true });
        const groups = (await call(cli, 'users_groups', {}, tokens.reader)).result.structuredContent;
        expect(groups.items.find((g: any) => g.name === 'readers')).toEqual({ name: 'readers', description: 'The readers', permissions: ['commands:execute', 'users:read'], memberCount: 1 });
    });

    it('never return a secret: no credential, token, session or account data field', async () => {
        const out = JSON.stringify([
            await call(cli, 'users_list', {}, tokens.reader),
            await call(cli, 'users_get', { user: 'runner' }, tokens.reader),
            await call(cli, 'users_groups', {}, tokens.reader),
        ]);
        for (const word of ['password', 'hash', 'salt', 'token', 'secret', 'mfa', 'totp', 'private', 'readerpass', 'runnerpass']) expect(out.toLowerCase(), word).not.toContain(word);
        expect(Object.keys((await call(cli, 'users_get', { user: 'runner' }, tokens.reader)).result.structuredContent).sort()).toEqual(['disabled', 'email', 'groups', 'id', 'lastSignIn', 'name', 'permissions']);
    });
});
