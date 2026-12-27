/**
 * Spec section 18, second part: `startAt` takes the same words as `dueAt` (routes, tools, commands; the shared `dueTexts` vectors run against it),
 * the status filter matches a name ignoring case, spaces, dashes and underscores (one project and across projects, both stores, the commands'
 * matcher), and every project answer says `member`. Plus: a project key is compared exactly by the SQL store.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { TasksError } from '../../plugins/tasks/errors';
import { parseDateText } from '../../plugins/tasks/model';
import { runCommand } from './command-test-helpers';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf } from './tasks-api-helpers';

afterEach(disposeWorlds);

interface DueCase {
    now: string;
    timeZone: string;
    text: string;
    day?: string;
    error?: true;
}
const cases = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-tasks-vectors.json'), 'utf8')).dueTexts.cases as DueCase[];
const marker = (day: string) => `${day}T00:00:00.000Z`;
// A start is an instant: an ISO date-time keeps its time of day, so those cases answer the instant instead of the day
const hasTime = (text: string) => /^\s*\d{4}-\d{2}-\d{2}[T ]\d/.test(text);

describe('startAt: the dueTexts vectors', () => {
    it('resolves every case like dueAt (a date-time stays the instant it names), in each time zone', async () => {
        for (const zone of [...new Set(cases.map((c) => c.timeZone))]) {
            const clock = { now: '2026-12-27T10:00:00.000Z' };
            const w = await startWorld({ users: { ann: ['tasks:use'] }, configure: (b) => b.setClock(() => new Date(clock.now)).setTimeZone(zone) });
            const service = w.tasks.service;
            for (const c of cases.filter((x) => x.timeZone === zone)) {
                clock.now = c.now;
                const label = `${zone} ${c.now} ${JSON.stringify(c.text)}`;
                if (c.error) {
                    let thrown: unknown;
                    try {
                        service.resolveStartAt(c.text);
                    } catch (err) {
                        thrown = err;
                    }
                    expect(thrown, label).toBeInstanceOf(TasksError);
                    expect(thrown, label).toMatchObject({ code: 'invalid_field', field: 'startAt' });
                } else if (hasTime(c.text)) {
                    expect(service.resolveStartAt(c.text), label).toBe(parseDateText(c.text.trim()));
                } else {
                    expect(service.resolveStartAt(c.text), label).toBe(marker(c.day as string));
                }
            }
            await disposeWorlds();
        }
    });
});

describe.each(['memory', 'sql'] as const)('startAt through the routes, tools and commands (%s)', (store) => {
    // Sunday 2026-12-27 in UTC
    async function start() {
        const w = await startWorld({ store, users: { ann: ['commands:execute', 'tasks:use'] }, server: { mcp: true }, configure: (b) => b.setClock(() => new Date('2026-12-27T10:00:00.000Z')).setTimeZone('UTC') });
        await makeProject(w, 'ann');
        let id = 1;
        const call = async (name: string, args: object) =>
            (
                await request(w.cli.app)
                    .post('/api/qcli/mcp')
                    .set('Content-Type', 'application/json')
                    .set('Accept', 'application/json, text/event-stream')
                    .set('Authorization', `Bearer ${w.tokens.ann}`)
                    .send({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } })
            ).body.result;
        return { w, call };
    }

    it('POST /tasks and PUT /tasks/{ref} take a word, an instant stays an instant, null clears, none is refused', async () => {
        const { w } = await start();
        const created = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'a', startAt: ' Tomorrow ' }).expect(201);
        expect(created.body.startAt).toBe(marker('2026-12-28'));
        const put = await w.api('put', `/tasks/${created.body.ref}`, 'ann', { expectedVersion: created.body.version, startAt: 'FRI', dueAt: '+2w' }).expect(200);
        expect(put.body).toMatchObject({ startAt: marker('2027-01-01'), dueAt: marker('2027-01-10') });
        const instant = await w.api('put', `/tasks/${created.body.ref}`, 'ann', { expectedVersion: put.body.version, startAt: '2026-12-30T08:15:00Z' }).expect(200);
        expect(instant.body.startAt).toBe('2026-12-30T08:15:00.000Z');
        for (const startAt of ['none', 'clear', '-', 'someday', '']) {
            const bad = await w.api('put', `/tasks/${created.body.ref}`, 'ann', { expectedVersion: instant.body.version, startAt });
            expect(bad.status, JSON.stringify(startAt)).toBe(400);
            expect(bad.body, JSON.stringify(startAt)).toMatchObject({ error: 'invalid_field', field: 'startAt' });
        }
        expect((await w.api('put', `/tasks/${created.body.ref}`, 'ann', { expectedVersion: instant.body.version, startAt: null }).expect(200)).body.startAt).toBeNull();
    });

    it('a start word after the due day is still refused by day', async () => {
        const { w } = await start();
        const res = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'a', startAt: 'tomorrow', dueAt: 'today' });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ field: 'startAt' });
    });

    it('tasks_create and tasks_update take a word and null', async () => {
        const { call } = await start();
        const created = await call('tasks_create', { project: 'RB', title: 'a', startAt: 'mon' });
        expect(created.structuredContent.startAt).toBe(marker('2026-12-28'));
        const updated = await call('tasks_update', { ref: created.structuredContent.ref, startAt: '+3d' });
        expect(updated.structuredContent.startAt).toBe(marker('2026-12-30'));
        const versioned = await call('tasks_update', { ref: created.structuredContent.ref, startAt: 'sat', expectedVersion: updated.structuredContent.version });
        expect(versioned.structuredContent.startAt).toBe(marker('2027-01-02'));
        const bad = await call('tasks_update', { ref: created.structuredContent.ref, startAt: 'none' });
        expect(bad.isError).toBe(true);
        expect(bad.structuredContent).toMatchObject({ error: 'invalid_field', field: 'startAt' });
        expect((await call('tasks_update', { ref: created.structuredContent.ref, startAt: null })).structuredContent.startAt).toBeNull();
    });

    it('todo add --start and todo edit --start pass the text through; the clear words clear', async () => {
        const { w } = await start();
        const add = await runCommand(w.cli, 'todo add "Plan" -p RB --start tomorrow --json', w.tokens.ann, { outputVersion: 2 });
        expect(add.exitCode, add.text).toBe(0);
        const task = JSON.parse(add.text);
        expect(task.startAt).toBe(marker('2026-12-28'));
        const edit = await runCommand(w.cli, `todo edit ${task.ref} --start +3d --json`, w.tokens.ann, { outputVersion: 2 });
        expect(edit.exitCode, edit.text).toBe(0);
        expect(JSON.parse(edit.text).startAt).toBe(marker('2026-12-30'));
        const cleared = await runCommand(w.cli, `todo edit ${task.ref} --start none --json`, w.tokens.ann, { outputVersion: 2 });
        expect(cleared.exitCode, cleared.text).toBe(0);
        expect(JSON.parse(cleared.text).startAt).toBeNull();
        const bad = await runCommand(w.cli, `todo edit ${task.ref} --start someday`, w.tokens.ann, { outputVersion: 2 });
        expect(bad.exitCode).toBe(1);
    });
});

describe.each(['memory', 'sql'] as const)('the status filter matches names loosely (%s)', (store) => {
    async function start() {
        const w = await startWorld({ store, users: { ann: ['commands:execute', 'tasks:use'], bob: ['commands:execute', 'tasks:use'] }, server: { mcp: true } });
        const rb = await makeProject(w, 'ann');
        const qa = await makeProject(w, 'ann', { key: 'QA', name: 'Quality' });
        const a = await makeTask(w, 'ann', 'RB', { title: 'rb progress', statusId: statusOf(rb, 'In progress'), assignees: ['ann'] });
        const b = await makeTask(w, 'ann', 'QA', { title: 'qa progress', statusId: statusOf(qa, 'In progress'), assignees: ['ann'] });
        await makeTask(w, 'ann', 'RB', { title: 'rb review', statusId: statusOf(rb, 'Review'), assignees: ['ann'] });
        await makeTask(w, 'ann', 'QA', { title: 'qa todo', assignees: ['ann'] });
        return { w, rb, qa, a, b };
    }
    const VARIANTS = ['In progress', 'in-progress', 'IN_PROGRESS', 'in  progress', ' In - Progress ', 'in_progress'];

    it('finds the status by any spelling, across projects and in one project', async () => {
        const { w } = await start();
        for (const status of VARIANTS) {
            const across = await w.api('get', `/tasks?status=${encodeURIComponent(status)}`, 'ann').expect(200);
            expect(across.body.items.map((t: { title: string }) => t.title).sort(), status).toEqual(['qa progress', 'rb progress']);
            expect(across.body.total, status).toBe(2);
            const one = await w.api('get', `/tasks?project=RB&status=${encodeURIComponent(status)}`, 'ann').expect(200);
            expect(one.body.items.map((t: { title: string }) => t.title), status).toEqual(['rb progress']);
        }
        for (const status of ['inprogress', 'in-progres']) expect((await w.api('get', `/tasks?status=${status}`, 'ann').expect(200)).body.total, status).toBe(0);
        expect((await w.api('get', '/tasks?status=done', 'ann').expect(200)).body.total).toBe(0);
    });

    it('a status id still matches exactly', async () => {
        const { w, rb, a } = await start();
        const res = await w.api('get', `/tasks?status=${statusOf(rb, 'In progress')}`, 'ann').expect(200);
        expect(res.body.items.map((t: { ref: string }) => t.ref)).toEqual([a.ref]);
    });

    it('the tool tasks_list and the command todo ls --status take the same spellings', async () => {
        const { w } = await start();
        let id = 1;
        const list = async (args: object) =>
            (
                await request(w.cli.app)
                    .post('/api/qcli/mcp')
                    .set('Content-Type', 'application/json')
                    .set('Accept', 'application/json, text/event-stream')
                    .set('Authorization', `Bearer ${w.tokens.ann}`)
                    .send({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name: 'tasks_list', arguments: args } })
            ).body.result.structuredContent;
        for (const status of VARIANTS) expect((await list({ status })).total, status).toBe(2);
        for (const status of ['in-progress', 'IN_PROGRESS', 'in_progress', 'In progress']) {
            const r = await runCommand(w.cli, `todo ls --status ${status.includes(' ') ? `"${status}"` : status} --json`, w.tokens.ann, { outputVersion: 2 });
            expect(r.exitCode, `${status}: ${r.text}`).toBe(0);
            const body = JSON.parse(r.text);
            expect((body.items ?? body).map((t: { title: string }) => t.title).sort(), status).toEqual(['qa progress', 'rb progress']);
        }
    });

    it('moves by name use the same matcher as the filter', async () => {
        const { w, a } = await start();
        const r = await runCommand(w.cli, `todo move ${a.ref} TO-DO`, w.tokens.ann, { outputVersion: 2 });
        expect(r.exitCode, r.text).toBe(0);
        // `inprogress` is not "In progress" for a command either: one matcher
        expect((await runCommand(w.cli, `todo move ${a.ref} inprogress`, w.tokens.ann, { outputVersion: 2 })).exitCode).toBe(1);
        expect((await w.api('get', `/tasks/${a.ref}`, 'ann')).body.status.name).toBe('To do');
    });
});

describe.each(['memory', 'sql'] as const)('the project answer says member (%s)', (store) => {
    async function start() {
        const w = await startWorld({ store, users: { ann: ['tasks:use'], cy: ['tasks:use'], boss: ['commands:execute', 'tasks:admin'], grp: ['tasks:use'] }, server: { mcp: true } });
        await makeProject(w, 'ann', { key: 'PRIV', name: 'Private', private: true });
        await makeProject(w, 'ann', { key: 'PUB', name: 'Public' });
        return w;
    }

    it('is true for an account in the list, false for one that only sees the project, false for tasks:admin outside the list', async () => {
        const w = await start();
        const roles = async (who: string) => Object.fromEntries((await w.api('get', '/projects', who).expect(200)).body.items.map((p: { key: string; role: string; member: boolean }) => [p.key, `${p.role}/${p.member}`]));
        expect(await roles('ann')).toEqual({ PRIV: 'admin/true', PUB: 'admin/true' });
        // cy sees only the public one, as a viewer, without being a member
        expect(await roles('cy')).toEqual({ PUB: 'viewer/false' });
        // tasks:admin has the role admin on everything, is in no list
        expect(await roles('boss')).toEqual({ PRIV: 'admin/false', PUB: 'admin/false' });
        expect((await w.api('get', '/projects/PRIV', 'boss').expect(200)).body).toMatchObject({ role: 'admin', member: false });
        expect((await w.api('get', '/projects/PUB', 'cy').expect(200)).body).toMatchObject({ role: 'viewer', member: false });
        expect((await w.api('get', '/projects/PRIV', 'ann').expect(200)).body).toMatchObject({ role: 'admin', member: true });
    });

    it('a group in the list makes its accounts members; the other answers (create, update, archive) carry it too', async () => {
        const w = await start();
        // every account has a group of its own, named like it with an s
        await w.api('put', '/projects/PRIV/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'group', subjectId: 'grps', role: 'member' }] }).expect(200);
        expect((await w.api('get', '/projects/PRIV', 'grp').expect(200)).body).toMatchObject({ role: 'member', member: true });
        const created = await w.api('post', '/projects', 'ann', { key: 'NEW', name: 'New' }).expect(201);
        expect(created.body.member).toBe(true);
        const updated = await w.api('put', '/projects/NEW', 'boss', { expectedVersion: created.body.version, name: 'Newer' }).expect(200);
        expect(updated.body).toMatchObject({ role: 'admin', member: false });
        const archived = await w.api('post', '/projects/NEW/archive', 'ann').expect(200);
        expect(archived.body.member).toBe(true);
    });

    it('the projects tool carries member next to role', async () => {
        const w = await start();
        const r = (
            await request(w.cli.app)
                .post('/api/qcli/mcp')
                .set('Content-Type', 'application/json')
                .set('Accept', 'application/json, text/event-stream')
                .set('Authorization', `Bearer ${w.tokens.boss}`)
                .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tasks_projects', arguments: {} } })
        ).body.result;
        const items = r.structuredContent.items as Array<{ key: string; role: string; member: boolean }>;
        expect(items.map((p) => `${p.key}:${p.role}:${p.member}`).sort()).toEqual(['PRIV:admin:false', 'PUB:admin:false']);
    });
});

describe.each(['memory', 'sql'] as const)('a project key is compared exactly (%s)', (store) => {
    it('the store finds a key only in the case it was stored; the service refuses a lower-case key before reaching it', async () => {
        const w = await startWorld({ store, users: { ann: ['tasks:use'] } });
        await makeProject(w, 'ann', { key: 'DEMO', name: 'Demo' });
        expect(await w.tasks.service['store'].getProject({ key: 'DEMO' })).toMatchObject({ key: 'DEMO' });
        expect(await w.tasks.service['store'].getProject({ key: 'demo' })).toBeUndefined();
        await w.api('get', '/projects/demo', 'ann').expect(404);
        await w.api('get', '/tasks?project=demo', 'ann').expect(404);
    });
});
