/**
 * Due words in the API (spec section 18): `dueAt` takes `today`, `tomorrow`, `yesterday`, a weekday and `+3d`/`-2d`/`+2w` besides ISO dates, from
 * `POST /tasks`, `PUT /tasks/{ref}`, bulk and the MCP tools, resolved by one function of the service from today in the tasks time zone. The shared
 * vectors (`dueTexts`) run through that function; the routes and tools answer the resolved day; `GET /my-work/count` names the zone and today.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { TasksError } from '../../plugins/tasks/errors';
import { disposeWorlds, makeProject, makeTask, startWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

interface DueCase {
    now: string;
    timeZone: string;
    text: string;
    day?: string;
    error?: true;
}
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-tasks-vectors.json'), 'utf8')).dueTexts as { cases: DueCase[] };
const marker = (day: string) => `${day}T00:00:00.000Z`;

describe('vectors: dueTexts', () => {
    it('has the cases the spec names', () => {
        expect(vectors.cases.length).toBeGreaterThan(250);
        expect(new Set(vectors.cases.map((c) => c.timeZone))).toEqual(new Set(['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/New_York', 'Europe/Chisinau', 'Australia/Sydney']));
        expect(vectors.cases.some((c) => c.error)).toBe(true);
        expect(vectors.cases.some((c) => c.day && c.text.trim() === '+0d')).toBe(true);
    });

    it('runs through the service function, one clock and one time zone at a time', async () => {
        const zones = [...new Set(vectors.cases.map((c) => c.timeZone))];
        for (const zone of zones) {
            const clock = { now: '2026-12-27T10:00:00.000Z' };
            const w = await startWorld({ users: { ann: ['tasks:use'] }, configure: (b) => b.setClock(() => new Date(clock.now)).setTimeZone(zone) });
            const service = w.tasks.service;
            for (const c of vectors.cases.filter((x) => x.timeZone === zone)) {
                clock.now = c.now;
                const label = `${c.timeZone} ${c.now} ${JSON.stringify(c.text)}`;
                if (c.error) {
                    let thrown: unknown;
                    try {
                        service.resolveDueAt(c.text, 'dueAt');
                    } catch (err) {
                        thrown = err;
                    }
                    expect(thrown, label).toBeInstanceOf(TasksError);
                    expect(thrown, label).toMatchObject({ code: 'invalid_field', field: 'dueAt' });
                } else {
                    expect(service.resolveDueAt(c.text, 'dueAt'), label).toBe(marker(c.day as string));
                }
            }
        }
    });

    it('null clears and a value that is not text is refused', async () => {
        const w = await startWorld({ users: { ann: ['tasks:use'] } });
        expect(w.tasks.service.resolveDueAt(null)).toBeNull();
        for (const v of [5, true, {}, [], undefined]) expect(() => w.tasks.service.resolveDueAt(v), String(v)).toThrow(TasksError);
    });
});

describe.each(['memory', 'sql'] as const)('due words through the routes and tools (%s)', (store) => {
    // 2026-12-27 is a Sunday in UTC; in Kiritimati (+14) it is already Monday 28th at 10:00 UTC
    async function start(timeZone = 'UTC', now = '2026-12-27T10:00:00.000Z') {
        const clock = { now };
        const w = await startWorld({ store, users: { ann: ['commands:execute', 'tasks:use'] }, server: { mcp: true }, configure: (b) => b.setClock(() => new Date(clock.now)).setTimeZone(timeZone) });
        await makeProject(w, 'ann');
        let id = 1;
        const call = async (name: string, args: object) => {
            const r = await request(w.cli.app)
                .post('/api/qcli/mcp')
                .set('Content-Type', 'application/json')
                .set('Accept', 'application/json, text/event-stream')
                .set('Authorization', `Bearer ${w.tokens.ann}`)
                .send({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } });
            return r.body.result;
        };
        return { w, clock, call };
    }

    it('POST /tasks, PUT /tasks/{ref} and bulk take a word and answer the resolved day', async () => {
        const { w } = await start();
        const created = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'a', dueAt: 'Tomorrow' }).expect(201);
        expect(created.body.dueAt).toBe(marker('2026-12-28'));
        const put = await w.api('put', `/tasks/${created.body.ref}`, 'ann', { expectedVersion: created.body.version, dueAt: ' FRI ' }).expect(200);
        expect(put.body.dueAt).toBe(marker('2027-01-01'));
        const other = await makeTask(w, 'ann', 'RB', { title: 'b' });
        const bulk = await w.api('post', '/tasks/bulk', 'ann', { refs: [other.ref, created.body.ref], set: { dueAt: '+2w' } }).expect(200);
        expect(bulk.body.results.map((r: { task: { dueAt: string } }) => r.task.dueAt)).toEqual([marker('2027-01-10'), marker('2027-01-10')]);
        expect((await w.api('get', `/tasks/${other.ref}`, 'ann')).body.dueAt).toBe(marker('2027-01-10'));
    });

    it('counts the words from today in the tasks time zone', async () => {
        const { w } = await start('Pacific/Kiritimati');
        const t = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'a', dueAt: 'today' }).expect(201);
        expect(t.body.dueAt).toBe(marker('2026-12-28'));
        expect((await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'b', dueAt: '-1d' }).expect(201)).body.dueAt).toBe(marker('2026-12-27'));
    });

    it('refuses none, clear, - and garbage with 400 invalid_field on dueAt; null clears', async () => {
        const { w } = await start();
        for (const dueAt of ['none', 'clear', '-', 'None', '', '   ', 'someday', '+12345d', '2026-02-31']) {
            const res = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'x', dueAt });
            expect(res.status, JSON.stringify(dueAt)).toBe(400);
            expect(res.body, JSON.stringify(dueAt)).toMatchObject({ error: 'invalid_field', field: 'dueAt' });
        }
        const t = await makeTask(w, 'ann', 'RB', { title: 'x', dueAt: 'today' });
        const put = await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: t.version, dueAt: 'none' });
        expect(put.status).toBe(400);
        expect(put.body).toMatchObject({ error: 'invalid_field', field: 'dueAt' });
        const bulk = await w.api('post', '/tasks/bulk', 'ann', { refs: [t.ref], set: { dueAt: 'clear' } });
        expect(bulk.status).toBe(400);
        expect(bulk.body).toMatchObject({ error: 'invalid_field', field: 'set.dueAt' });
        expect((await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: t.version, dueAt: null }).expect(200)).body.dueAt).toBeNull();
    });

    it('the bulk request resolves the word once, so every task gets the same day', async () => {
        const { w } = await start();
        const refs = [(await makeTask(w, 'ann', 'RB', { title: 'a' })).ref, (await makeTask(w, 'ann', 'RB', { title: 'b' })).ref];
        const bulk = await w.api('post', '/tasks/bulk', 'ann', { refs, set: { dueAt: 'monday' } }).expect(200);
        expect(bulk.body.results.map((r: { task: { dueAt: string } }) => r.task.dueAt)).toEqual([marker('2026-12-28'), marker('2026-12-28')]);
    });

    it('tasks_create and tasks_update take a word; null clears; none is refused', async () => {
        const { call } = await start('America/New_York', '2026-12-28T03:00:00.000Z');
        // in New York it is still Sunday the 27th
        const created = await call('tasks_create', { project: 'RB', title: 'a', dueAt: 'Tomorrow' });
        expect(created.isError).toBe(false);
        expect(created.structuredContent.dueAt).toBe(marker('2026-12-28'));
        const updated = await call('tasks_update', { ref: created.structuredContent.ref, dueAt: '+3d' });
        expect(updated.structuredContent.dueAt).toBe(marker('2026-12-30'));
        const versioned = await call('tasks_update', { ref: created.structuredContent.ref, dueAt: 'sat', expectedVersion: updated.structuredContent.version });
        expect(versioned.structuredContent.dueAt).toBe(marker('2027-01-02'));
        for (const args of [{ dueAt: 'none' }, { dueAt: 'someday' }, { dueAt: 'none', expectedVersion: versioned.structuredContent.version }]) {
            const bad = await call('tasks_update', { ref: created.structuredContent.ref, ...args });
            expect(bad.isError, JSON.stringify(args)).toBe(true);
            expect(bad.structuredContent).toMatchObject({ error: 'invalid_field', field: 'dueAt' });
        }
        const cleared = await call('tasks_update', { ref: created.structuredContent.ref, dueAt: null });
        expect(cleared.structuredContent.dueAt).toBeNull();
        const again = await call('tasks_update', { ref: created.structuredContent.ref, dueAt: '2026-12-31', expectedVersion: cleared.structuredContent.version });
        expect(again.structuredContent.dueAt).toBe(marker('2026-12-31'));
        const clearedVersioned = await call('tasks_update', { ref: created.structuredContent.ref, dueAt: null, expectedVersion: again.structuredContent.version });
        expect(clearedVersioned.structuredContent.dueAt).toBeNull();
    });
});

describe.each(['memory', 'sql'] as const)('GET /my-work/count names the time zone and today (%s)', (store) => {
    it('answers timeZone and today in that zone', async () => {
        for (const [zone, now, today] of [
            ['Pacific/Kiritimati', '2026-12-27T10:00:00.000Z', '2026-12-28'],
            ['Pacific/Pago_Pago', '2026-12-27T10:00:00.000Z', '2026-12-26'],
            ['UTC', '2026-12-27T23:59:00.000Z', '2026-12-27'],
        ]) {
            const w = await startWorld({ store, users: { ann: ['tasks:use'] }, configure: (b) => b.setClock(() => new Date(now)).setTimeZone(zone) });
            const body = (await w.api('get', '/my-work/count', 'ann').expect(200)).body;
            expect(body).toMatchObject({ timeZone: zone, today });
            await disposeWorlds();
        }
    });

    it('today is not cached: a cached count answers the new day after midnight', async () => {
        const clock = { now: '2026-12-27T23:59:00.000Z' };
        const w = await startWorld({ store, users: { ann: ['tasks:use'] }, configure: (b) => b.setClock(() => new Date(clock.now)).setTimeZone('UTC') });
        const first = (await w.api('get', '/my-work/count', 'ann').expect(200)).body;
        expect(first.today).toBe('2026-12-27');
        // nothing changed, so the second answer comes from the cache; the day is the new one
        clock.now = '2026-12-28T00:01:00.000Z';
        const second = (await w.api('get', '/my-work/count', 'ann').expect(200)).body;
        expect(second.today).toBe('2026-12-28');
        expect(second.timeZone).toBe('UTC');
        expect(second.totals).toEqual(first.totals);
    });
});
