/**
 * Notifications never fail or delay a write (spec section 17): they are sent after the write was committed and answered, the audience reads and
 * the user directory sit inside that step, each notification has its own guard, and a bulk request tells each person once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { CliNotification } from '@qodalis/cli-server-abstractions';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';

afterEach(async () => {
    vi.restoreAllMocks();
    await disposeWorlds();
});

const PEOPLE = { ann: ['tasks:use'], bob: ['tasks:use'], cy: ['tasks:use'], dee: ['tasks:use'] };
const TEAM = { members: [['ann', 'admin'], ['bob', 'member'], ['cy', 'member'], ['dee', 'member']].map(([subjectId, role]) => ({ kind: 'user', subjectId, role })) };

function inbox(w: TasksWorld, who: string): CliNotification[] {
    return w.cli.notifications.list({ userId: w.ids[who], can: () => true }).items.filter((n) => n.kind.startsWith('tasks.')).reverse();
}
const kinds = (w: TasksWorld, who: string) => inbox(w, who).map((n) => n.kind);

describe.each(['memory', 'sql'] as const)('notifications after the write (%s)', (store) => {
    async function start(configure?: (b: import('../../plugins/tasks/index').CliTasksBuilder) => void) {
        const w = await startWorld({ store, users: PEOPLE, configure });
        await makeProject(w, 'ann');
        await w.api('put', '/projects/RB/members', 'ann', TEAM).expect(200);
        return w;
    }

    it('a notification that throws does not fail the write, and the others are still told', async () => {
        const w = await start();
        const notify = vi.spyOn(w.cli.notifications, 'notify');
        notify.mockImplementationOnce(() => {
            throw new Error('the key is longer than 200 characters');
        });
        const res = await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'Fix', assignees: ['bob', 'cy', 'dee'] });
        expect(res.status).toBe(201);
        expect(notify).toHaveBeenCalledTimes(3);
        // the first one failed, the other two arrived
        expect([kinds(w, 'bob'), kinds(w, 'cy'), kinds(w, 'dee')].map((k) => k.length).sort()).toEqual([0, 1, 1]);
    });

    it('the watchers cannot be read: the comment is written once, the answer is 201, and a move is 200 (the failure is only logged)', async () => {
        const warnings: string[] = [];
        const w = await start((b) => b.setLogger({ info: () => undefined, warn: (m: string) => void warnings.push(m), error: () => undefined, debug: () => undefined } as never));
        const t = await makeTask(w, 'ann', 'RB', { title: 'Fix', assignees: ['bob'] });
        vi.spyOn(w.tasks.store, 'listWatchers').mockRejectedValue(new Error('database blip'));
        const comment = await w.api('post', `/tasks/${t.ref}/comments`, 'ann', { body: 'hello' });
        expect(comment.status).toBe(201);
        const inProgress = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'In progress');
        expect((await w.api('post', `/tasks/${t.ref}/move`, 'ann', { statusId: inProgress })).status).toBe(200);
        const moved = (await w.api('get', `/tasks?q=${t.ref}`, 'ann')).body.items[0];
        const edit = await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: moved.version, statusId: statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'Done') });
        expect(edit.status).toBe(200);
        // the comment exists once: nothing made the client retry
        expect((await w.api('get', `/tasks/${t.ref}/comments`, 'ann')).body.total).toBe(1);
        expect(warnings.some((m) => m.includes('database blip'))).toBe(true);
    });

    it('a slow user directory does not delay the write; the notification arrives when the directory answers', async () => {
        const w = await start();
        const t = await makeTask(w, 'ann', 'RB', { title: 'Fix', assignees: ['bob'] });
        // The directory the notifier reads (the events of the write read theirs from the cache, which is warm): a cold cache and a slow users plugin
        const notifier = (w.tasks.service as unknown as { notifier: { options: { users: () => Promise<unknown[]> } } }).notifier;
        const real = notifier.options.users;
        notifier.options.users = async () => {
            await new Promise((r) => setTimeout(r, 1500));
            return real();
        };
        const started = Date.now();
        const res = await request(w.cli.app).post(`/api/v1/qcli/tasks/tasks/${t.ref}/comments`).set('Authorization', `Bearer ${w.tokens.ann}`).send({ body: 'any news?' });
        const took = Date.now() - started;
        expect(res.status).toBe(201);
        expect(took).toBeLessThan(700);
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned']);
        await w.tasks.whenNotified();
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned', 'tasks.comment']);
    });

    it('a bulk request tells each person once: "ann assigned you 30 tasks", with the first refs', async () => {
        const w = await start();
        const refs: string[] = [];
        for (let i = 0; i < 30; i++) refs.push((await makeTask(w, 'ann', 'RB', { title: `Task ${i + 1}` })).ref);
        const res = await w.api('post', '/tasks/bulk', 'ann', { refs, set: { addAssignees: ['bob', 'cy'] } }).expect(200);
        expect(res.body.succeeded).toBe(30);
        for (const who of ['bob', 'cy']) {
            const mine = inbox(w, who);
            expect(mine, who).toHaveLength(1);
            expect(mine[0]).toMatchObject({ kind: 'tasks.assigned', title: 'ann assigned you 30 tasks', link: '/x/tasks', audienceUsers: [w.ids[who]] });
            expect(mine[0].message).toBe('RB-1 Task 1; RB-2 Task 2; RB-3 Task 3; RB-4 Task 4; RB-5 Task 5; and 25 more');
            expect(mine[0].data).toMatchObject({ kind: 'assigned', count: 30 });
        }
        expect(inbox(w, 'ann')).toEqual([]);
    });

    it('a bulk of one task reads like a single write; a person who is assigned and watches is told once, by the first kind; a status change tells the watchers once', async () => {
        const w = await start();
        const a = await makeTask(w, 'ann', 'RB', { title: 'A', assignees: ['cy'] });
        const b = await makeTask(w, 'ann', 'RB', { title: 'B', assignees: ['cy'] });
        const c = await makeTask(w, 'ann', 'RB', { title: 'C', assignees: ['cy'] });
        await w.api('post', '/tasks/bulk', 'ann', { refs: [a.ref], set: { addAssignees: ['bob'] } }).expect(200);
        expect(inbox(w, 'bob').map((n) => n.title)).toEqual(['ann assigned RB-1 to you']);
        const inProgress = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'In progress');
        const before = inbox(w, 'cy').length;
        await w.api('post', '/tasks/bulk', 'ann', { refs: [a.ref, b.ref, c.ref], set: { statusId: inProgress, addAssignees: ['bob'] } }).expect(200);
        // cy watches the three tasks (assigned): one notification for the request
        const cy = inbox(w, 'cy').slice(before);
        expect(cy).toHaveLength(1);
        expect(cy[0]).toMatchObject({ kind: 'tasks.status', title: 'ann moved 3 tasks to In progress' });
        // bob: assigned to two more tasks (RB-1 already had him), told once, by the first kind
        const bob = inbox(w, 'bob');
        expect(bob.filter((n) => n.title.includes('bulk'))).toEqual([]);
        expect(bob).toHaveLength(2);
        expect(bob[1]).toMatchObject({ kind: 'tasks.assigned', title: 'ann assigned you 2 tasks' });
    });

    it('a bulk that fails for some tasks tells only about the ones that changed', async () => {
        const w = await start();
        const a = await makeTask(w, 'ann', 'RB', { title: 'A' });
        const b = await makeTask(w, 'ann', 'RB', { title: 'B' });
        const res = await w.api('post', '/tasks/bulk', 'ann', { refs: [a.ref, 'RB-99', b.ref], set: { addAssignees: ['bob'] } }).expect(200);
        expect([res.body.succeeded, res.body.failed]).toEqual([2, 1]);
        expect(inbox(w, 'bob').map((n) => n.title)).toEqual(['ann assigned you 2 tasks']);
    });
});
