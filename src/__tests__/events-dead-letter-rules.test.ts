/** The older dead-letter routes and the `events dead-letters` command obey the rules of the group actions (contract 32). */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { V1, protect, runCommand } from './command-test-helpers';

const E = `${V1}/events`;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const open: CliServerResult[] = [];
afterEach(async () => {
    for (const cli of open.splice(0)) {
        cli.copies.stop();
        await cli.eventBus.stop();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

async function withLetters(cli: CliServerResult, group: string, n: number, options: { system?: boolean } = {}) {
    cli.eventBus.subscribe('dl:*', () => {
        throw new Error('boom');
    }, { group, maxAttempts: 1, parallel: 50, ...(options.system ? { system: true, source: 'core' } : {}) });
    await cli.startEvents();
    for (let i = 0; i < n; i++) await cli.eventBus.publish('dl:x', { i });
    await cli.eventBus.idle();
    await new Promise((r) => setTimeout(r, 20));
}
const letters = async (cli: CliServerResult, group: string) => (await cli.eventBus.deadLetters(group, 1, 1000)).total;

describe('POST /events/dead-letters/replay and /discard', () => {
    it('need events:operate: events:admin alone is 403, and every attempt is audited', async () => {
        const cli = createCliServer({});
        open.push(cli);
        const audits: Array<{ event: string; username?: string; details?: string }> = [];
        cli.builder.setConfigAuditStore({ log: async (entry: never) => void audits.push(entry) } as never);
        const { tokens } = await protect(cli, { adminOnly: ['events:read', 'events:admin'], operator: ['events:read', 'events:admin', 'events:operate'] });
        await withLetters(cli, 'w.work', 2);
        for (const action of ['replay', 'discard']) {
            const denied = await request(cli.app).post(`${E}/dead-letters/${action}`).set(bearer(tokens.adminOnly)).send({ group: 'w.work' }).expect(403);
            expect(denied.body.error).toContain('events:operate');
        }
        expect(await letters(cli, 'w.work')).toBe(2);
        const ok = await request(cli.app).post(`${E}/dead-letters/discard`).set(bearer(tokens.operator)).send({ group: 'w.work' }).expect(200);
        expect(ok.body).toMatchObject({ discarded: 2, more: false });
        const mine = audits.filter((a) => a.event.startsWith('events.replay') || a.event.startsWith('events.discard')).map((a) => [a.event, a.username, a.details]);
        expect(mine).toEqual([
            ['events.replay', 'adminOnly', 'w.work refused forbidden'],
            ['events.discard', 'adminOnly', 'w.work refused forbidden'],
            ['events.discard', 'operator', 'w.work 2'],
        ]);
    });

    it('refuse an anonymous caller on a server without sign-in', async () => {
        const cli = createCliServer({});
        open.push(cli);
        await withLetters(cli, 'w.work', 1);
        await request(cli.app).post(`${E}/dead-letters/discard`).send({ group: 'w.work' }).expect(403);
        await request(cli.app).post(`${E}/dead-letters/replay`).send({ group: 'w.work', ids: ['x'] }).expect(403);
        expect(await letters(cli, 'w.work')).toBe(1);
    });

    it('a system group needs confirm=<group> (409 confirm_required), with ids and without', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        open.push(cli);
        await withLetters(cli, 'sys.group', 2, { system: true });
        const id = (await cli.eventBus.deadLetters('sys.group', 1, 10)).items[0].id;
        for (const body of [{ group: 'sys.group' }, { group: 'sys.group', ids: [id] }, { group: 'sys.group', confirm: 'other' }]) {
            const res = await request(cli.app).post(`${E}/dead-letters/discard`).send(body).expect(409);
            expect(res.body.code).toBe('confirm_required');
        }
        expect(await letters(cli, 'sys.group')).toBe(2);
        expect((await request(cli.app).post(`${E}/dead-letters/discard`).send({ group: 'sys.group', ids: [id], confirm: 'sys.group' }).expect(200)).body).toEqual({ discarded: 1 });
        expect(await letters(cli, 'sys.group')).toBe(1);
    });

    it('act on at most 500 ids a call (400 too_many_ids) and without ids on 500 letters, saying whether more are left', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        open.push(cli);
        await withLetters(cli, 'big.group', 600);
        const tooMany = await request(cli.app).post(`${E}/dead-letters/discard`).send({ group: 'big.group', ids: Array.from({ length: 501 }, (_, i) => `id${i}`) }).expect(400);
        expect(tooMany.body.code).toBe('too_many_ids');
        const first = await request(cli.app).post(`${E}/dead-letters/discard`).send({ group: 'big.group' }).expect(200);
        expect(first.body).toEqual({ discarded: 500, more: true, before: expect.any(String) });
        expect(await letters(cli, 'big.group')).toBe(100);
        const second = await request(cli.app).post(`${E}/dead-letters/discard`).send({ group: 'big.group', before: first.body.before }).expect(200);
        expect(second.body).toMatchObject({ discarded: 100, more: false });
    });

    it('answer unknown_group and group_required, and clean what goes into the audit entry', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        open.push(cli);
        const audits: Array<{ event: string; details?: string }> = [];
        cli.builder.setConfigAuditStore({ log: async (entry: never) => void audits.push(entry) } as never);
        expect((await request(cli.app).post(`${E}/dead-letters/replay`).send({ group: 'no.such' }).expect(404)).body.code).toBe('unknown_group');
        await request(cli.app).post(`${E}/dead-letters/replay`).send({}).expect(400);
        await request(cli.app).post(`${E}/dead-letters/replay`).send({ group: 'g', ids: 'x' }).expect(400);
        const nasty = `evil\n${'x'.repeat(500)}‮`;
        await request(cli.app).post(`${E}/dead-letters/replay`).send({ group: nasty }).expect(404);
        const detail = audits.filter((a) => a.event === 'events.replay').map((a) => a.details!);
        expect(detail.at(-1)).toMatch(/^evil x{195} refused unknown_group$/);
        expect(detail.at(-1)).not.toMatch(/[\n‮]/);
    });
});

describe('events replay and events discard', () => {
    it('need events:operate; --all acts like the group action (500, before) and a system group needs --confirm; ids are capped', async () => {
        const cli = createCliServer({});
        open.push(cli);
        const audits: Array<{ event: string; username?: string; details?: string }> = [];
        cli.builder.setConfigAuditStore({ log: async (entry: never) => void audits.push(entry) } as never);
        const { tokens } = await protect(cli, {
            adminOnly: ['commands:execute', 'events:read', 'events:admin'],
            operator: ['commands:execute', 'events:read', 'events:admin', 'events:operate'],
        });
        await withLetters(cli, 'sys.group', 3, { system: true });
        const denied = await runCommand(cli, 'events discard --group sys.group --all --yes', tokens.adminOnly);
        expect(`${denied.status}:${denied.exitCode}:${denied.plain}`).toMatch(/events:operate|403|forbidden/);
        expect(await letters(cli, 'sys.group')).toBe(3);
        const noConfirm = await runCommand(cli, 'events discard --group sys.group --all --yes', tokens.operator);
        expect(noConfirm.text).toContain('confirm_required');
        expect(await letters(cli, 'sys.group')).toBe(3);
        const done = await runCommand(cli, 'events discard --group sys.group --all --yes --confirm sys.group', tokens.operator);
        expect(done.text).toContain('Discarded 3 dead letter(s) of sys.group');
        expect(await letters(cli, 'sys.group')).toBe(0);
        const mine = audits.filter((a) => a.event === 'events.discard').map((a) => [a.username, a.details]);
        expect(mine).toContainEqual(['operator', 'sys.group refused confirm_required']);
        expect(mine).toContainEqual(['operator', 'sys.group 3']);
    });
});

// Contract 34: the bodies of the older routes, from the shared vectors
describe('the bodies of the older dead-letter routes (shared vectors)', () => {
    const cases = (JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-review5-vectors.json'), 'utf8')).oldDeadLetterBodies.cases) as Array<{ body: Record<string, unknown>; status: number; code?: string }>;
    for (const action of ['replay', 'discard']) {
        for (const c of cases) {
            it(`${action} ${JSON.stringify(c.body)} is ${c.status}${c.code ? ` ${c.code}` : ''}`, async () => {
                const cli = createCliServer({ allowAnonymousAdmin: true });
                open.push(cli);
                await withLetters(cli, 'w.work', 1);
                const res = await request(cli.app).post(`${E}/dead-letters/${action}`).send({ group: 'w.work', ...c.body });
                expect(res.status).toBe(c.status);
                if (c.code) expect(res.body.code).toBe(c.code);
                // a refused body leaves the letters where they are
                if (c.status === 400) expect(await letters(cli, 'w.work')).toBe(1);
                // the same `before` on the group actions
                if (!('ids' in c.body)) {
                    const all = await request(cli.app).post(`${E}/groups/w.work/dead-letters/${action}-all`).send(c.body);
                    expect(all.status).toBe(c.status);
                    if (c.code) expect(all.body.code).toBe(c.code);
                }
            });
        }
    }

    it('checks the permission before the body, and audits a refused body', async () => {
        const cli = createCliServer({});
        open.push(cli);
        const audits: Array<{ event: string; details?: string }> = [];
        cli.builder.setConfigAuditStore({ log: async (entry: never) => void audits.push(entry) } as never);
        const { tokens } = await protect(cli, { reader: ['events:read'], operator: ['events:read', 'events:operate'] });
        await withLetters(cli, 'w.work', 1);
        const bad = await request(cli.app).post(`${E}/dead-letters/discard`).set(bearer(tokens.reader)).send({ group: 'w.work', ids: [] });
        expect(bad.status).toBe(403);
        const refused = await request(cli.app).post(`${E}/dead-letters/discard`).set(bearer(tokens.operator)).send({ group: 'w.work', ids: [] });
        expect(refused.status).toBe(400);
        expect(audits.map((a) => [a.event, a.details]).filter((a) => a[0] === 'events.discard')).toEqual([
            ['events.discard', 'w.work refused forbidden'],
            ['events.discard', 'w.work refused invalid_request'],
        ]);
    });
});
