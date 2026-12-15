/** Paging of the users plugin lists: users, sessions, groups, tokens. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { protect, V1 } from './command-test-helpers';
import { expectPaged } from './paging-checks';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
    const cli: CliServerResult = createCliServer();
    cleanups.push(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    const { plugin, tokens } = await protect(cli, { ana: [], bob: [], cleo: [], dan: [] });
    cleanups.push(() => plugin.dispose());
    const h = { Authorization: `Bearer ${tokens.root}` };
    return { cli, tokens, h };
}

describe('users plugin lists page', () => {
    it('users: q, group and disabled filters, ordered by name; without page the array as before', async () => {
        const { cli, h } = await setup();
        await request(cli.app).post(`${V1}/users`).set(h).send({ name: 'eve', email: 'eve@acme.io', password: 'evepass', disabled: true }).expect(201);
        const url = `${V1}/users`;
        const total = (await request(cli.app).get(`${url}?page=1&size=100`).set(h)).body.total;
        expect(total).toBe(6); // root, ana, bob, cleo, dan, eve
        await expectPaged({ app: cli.app, url, total, headers: h, idOf: (u) => u.id, compat: (body) => expect(Array.isArray(body) && body.length === total).toBe(true) });
        expect((await request(cli.app).get(`${url}?page=1&size=100`).set(h)).body.items.map((u: any) => u.name)).toEqual(['ana', 'bob', 'cleo', 'dan', 'eve', 'root']);
        await expectPaged({ app: cli.app, url: `${url}?q=ACME`, total: 1, headers: h, idOf: (u) => u.id });
        await expectPaged({ app: cli.app, url: `${url}?q=BOBS`, total: 1, headers: h, idOf: (u) => u.id }); // group name
        await expectPaged({ app: cli.app, url: `${url}?group=anas`, total: 1, headers: h, idOf: (u) => u.id });
        await expectPaged({ app: cli.app, url: `${url}?disabled=true`, total: 1, headers: h, idOf: (u) => u.id });
        expect((await request(cli.app).get(`${url}?page=1&disabled=maybe`).set(h)).status).toBe(400);
        // the existing skip/take keep working
        expect((await request(cli.app).get(`${url}?skip=1&take=2`).set(h)).body).toHaveLength(2);
    });

    it('groups: q over name and description, by name; without page the array', async () => {
        const { cli, h } = await setup();
        const url = `${V1}/groups`;
        const total = (await request(cli.app).get(`${url}?page=1&size=100`).set(h)).body.total;
        await expectPaged({ app: cli.app, url, total, headers: h, idOf: (g) => g.name, compat: (body) => expect(Array.isArray(body) && body.length === total).toBe(true) });
        await expectPaged({ app: cli.app, url: `${url}?q=ANA`, total: 1, headers: h, idOf: (g) => g.name });
    });

    it('sessions: user and q filters, newest first; without page the array', async () => {
        const { cli, h } = await setup();
        const url = `${V1}/sessions`;
        const total = (await request(cli.app).get(`${url}?page=1&size=100`).set(h)).body.total;
        expect(total).toBeGreaterThanOrEqual(5);
        await expectPaged({ app: cli.app, url, total, headers: h, idOf: (s) => s.id, compat: (body) => expect(Array.isArray(body) && body.length === total).toBe(true) });
        const items = (await request(cli.app).get(`${url}?page=1&size=100`).set(h)).body.items;
        expect(items.map((s: any) => s.createdAt)).toEqual([...items.map((s: any) => s.createdAt)].sort((a: number, b: number) => b - a));
        await expectPaged({ app: cli.app, url: `${url}?user=ana`, total: 1, headers: h, idOf: (s) => s.id });
        await expectPaged({ app: cli.app, url: `${url}?q=BOB`, total: 1, headers: h, idOf: (s) => s.id });
    });

    it('tokens: own and all=true, q and user filters, newest first, usage on the page; without page the array', async () => {
        const { cli, h, tokens } = await setup();
        for (const who of ['root', 'ana', 'bob', 'cleo', 'dan']) {
            for (let i = 0; i < 2; i++) await request(cli.app).post(`${V1}/tokens`).set({ Authorization: `Bearer ${tokens[who]}` }).send({ name: `${who}-token-${i}` }).expect(201);
        }
        const url = `${V1}/tokens?all=true`;
        await expectPaged({ app: cli.app, url, total: 10, headers: h, idOf: (t) => t.id, compat: (body) => expect(Array.isArray(body) && body.length === 10).toBe(true) });
        const items = (await request(cli.app).get(`${url}&page=1&size=100`).set(h)).body.items;
        expect(items.map((t: any) => t.createdAt)).toEqual([...items.map((t: any) => t.createdAt)].sort((a: number, b: number) => b - a));
        await expectPaged({ app: cli.app, url: `${url}&user=ana`, total: 2, headers: h, idOf: (t) => t.id });
        await expectPaged({ app: cli.app, url: `${url}&q=bob-token-1`, total: 1, headers: h, idOf: (t) => t.id });
        // own tokens only without all
        await expectPaged({ app: cli.app, url: `${V1}/tokens`, total: 2, headers: { Authorization: `Bearer ${tokens.ana}` }, idOf: (t) => t.id });
        expect((await request(cli.app).get(`${url}&page=1`).set({ Authorization: `Bearer ${tokens.ana}` })).status).toBe(403);
    });

    it('GET /users/stats: the counts of the users page (users:read), and memberCount on groups', async () => {
        const { cli, h, tokens } = await setup();
        await request(cli.app).post(`${V1}/users`).set(h).send({ name: 'eve', email: 'eve@acme.io', password: 'evepass', disabled: true }).expect(201);
        const stats = (await request(cli.app).get(`${V1}/users/stats`).set(h).expect(200)).body;
        // root, ana, bob, cleo, dan signed in (sessions); eve never did
        expect(stats).toMatchObject({ users: 6, disabled: 1, neverSignedIn: 1, activeLast7Days: 5, newLast30Days: 6, sessions: 5, usersWithSessions: 5 });
        expect(typeof stats.mustChangePassword).toBe('number');
        const groups = (await request(cli.app).get(`${V1}/groups`).set(h)).body;
        expect(stats.groups).toBe(groups.length);
        expect(stats.customGroups).toBe(groups.filter((g: any) => !g.builtIn).length);
        expect(stats.customGroups).toBeGreaterThanOrEqual(4);
        expect(groups.find((g: any) => g.name === 'anas').memberCount).toBe(1);
        expect(groups.every((g: any) => typeof g.memberCount === 'number')).toBe(true);
        const paged = (await request(cli.app).get(`${V1}/groups?page=1&size=100`).set(h)).body.items;
        expect(paged.find((g: any) => g.name === 'bobs').memberCount).toBe(1);
        // a caller without users:read gets the groups without memberCount, paged and unpaged
        const ana = { Authorization: `Bearer ${tokens.ana}` };
        const plain = (await request(cli.app).get(`${V1}/groups`).set(ana).expect(200)).body;
        expect(plain.length).toBe(groups.length);
        expect(plain.some((g: any) => 'memberCount' in g)).toBe(false);
        const plainPaged = (await request(cli.app).get(`${V1}/groups?page=1&size=100`).set(ana).expect(200)).body.items;
        expect(plainPaged.length).toBe(groups.length);
        expect(plainPaged.some((g: any) => 'memberCount' in g)).toBe(false);
        // permission: ana holds no users:read
        expect((await request(cli.app).get(`${V1}/users/stats`).set({ Authorization: `Bearer ${tokens.ana}` })).status).toBe(403);
    });
});
