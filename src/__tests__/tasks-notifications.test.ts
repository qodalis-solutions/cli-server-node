/**
 * Notifications of the tasks plugin (spec section 10): who is told for each kind of event, never the actor, never someone who cannot see the
 * project when it is sent, each kind switched off by its setting; the daily job's selection of due and overdue tasks (injected clock, two
 * time zones), its idempotence, its registration with the jobs plugin only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { CliNotification } from '@qodalis/cli-server-abstractions';
import { CliTasksBuilder, DEFAULT_TASKS_SETTINGS, REMINDERS_JOB_ID, REMINDERS_SCHEDULE, CLEANUP_JOB_ID, type TasksSettings } from '../../plugins/tasks/index';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

const PEOPLE = { ann: ['tasks:use'], bob: ['tasks:use'], cy: ['tasks:use'], dee: ['tasks:use'], eve: ['tasks:use'] };

/** What a person sees in the bell: kinds and titles, oldest first. */
function inbox(w: TasksWorld, who: string, all = true): CliNotification[] {
    // The server's own notices (security, updates) are not ours
    const items = w.cli.notifications.list({ userId: w.ids[who], can: () => all }).items.filter((n) => n.kind.startsWith('tasks.'));
    return [...items].reverse();
}
const kinds = (w: TasksWorld, who: string): string[] => inbox(w, who).map((n) => n.kind);

/** The bell lists newest first by the millisecond: a clock that moves one second per notification gives every one its own place. */
function tick(w: TasksWorld): TasksWorld {
    let n = 0;
    (w.cli.notifications as unknown as { now: () => Date }).now = () => new Date(Date.UTC(2026, 11, 20) + ++n * 1000);
    return w;
}

const members = (...list: Array<[string, string]>) => ({ members: list.map(([subjectId, role]) => ({ kind: 'user', subjectId, role })) });
const TEAM = members(['ann', 'admin'], ['bob', 'member'], ['cy', 'member'], ['dee', 'member'], ['eve', 'member']);

describe.each(['memory', 'sql'] as const)('notifications (%s)', (store) => {
    async function start(configure?: (b: CliTasksBuilder) => void) {
        const w = tick(await startWorld({ store, users: PEOPLE, configure }));
        await makeProject(w, 'ann');
        await w.api('put', '/projects/RB/members', 'ann', TEAM).expect(200);
        return w;
    }

    it('assigned: the people named are told, the actor never; texts are English with the ref, a link and the key of the situation', async () => {
        const w = await start();
        const t = await makeTask(w, 'ann', 'RB', { title: 'Fix the login', assignees: ['ann', 'bob', 'cy'] });
        expect(kinds(w, 'ann')).toEqual([]);
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned']);
        expect(kinds(w, 'cy')).toEqual(['tasks.assigned']);
        expect(kinds(w, 'dee')).toEqual([]);
        const n = inbox(w, 'bob')[0];
        expect(n).toMatchObject({ title: 'ann assigned RB-1 to you', message: 'Fix the login', severity: 'info', link: '/x/tasks?task=RB-1', audienceUsers: [w.ids.bob] });
        expect(n.key).toBe(`tasks.assigned:${t.id}:${w.ids.bob}:v1`);
        expect(n.data).toMatchObject({ ref: 'RB-1', taskId: t.id, projectKey: 'RB', kind: 'assigned' });
        // an update that adds one person tells that person only; removing and the self-assignment tell nobody
        await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: t.version, assignees: ['bob', 'cy', 'dee'] }).expect(200);
        expect([kinds(w, 'bob'), kinds(w, 'cy'), kinds(w, 'dee')]).toEqual([['tasks.assigned'], ['tasks.assigned'], ['tasks.assigned']]);
        const v = (await w.api('get', `/tasks/${t.ref}`, 'ann')).body.version;
        await w.api('put', `/tasks/${t.ref}`, 'ann', { expectedVersion: v, assignees: ['ann', 'dee'] }).expect(200);
        expect([kinds(w, 'ann'), kinds(w, 'dee')]).toEqual([[], ['tasks.assigned']]);
    });

    it('mentioned: the people a description or a comment names are told and the mention is unread in My work; a person assigned and mentioned is told once', async () => {
        const w = await start();
        const t = await makeTask(w, 'ann', 'RB', { title: 'Docs', description: 'ask @eve and @bob', assignees: ['bob'] });
        expect(kinds(w, 'eve')).toEqual(['tasks.mentioned']);
        // bob is assigned and mentioned: the first kind that names him, assigned
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned']);
        expect(inbox(w, 'eve')[0]).toMatchObject({ title: 'ann mentioned you in RB-1', message: 'ask @eve and @bob' });
        const mine = (await w.api('get', '/my-work?kind=mentioned', 'eve')).body;
        expect(mine.items.map((i: { id: string }) => i.id)).toEqual(['RB-1']);
        // a comment mentions cy, tells the assignee bob and watcher ann is the author (not told)
        await w.api('post', `/tasks/${t.ref}/comments`, 'ann', { body: 'thanks @cy, bob please check' }).expect(201);
        expect(kinds(w, 'cy')).toEqual(['tasks.mentioned']);
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned', 'tasks.comment']);
        expect(kinds(w, 'ann')).toEqual([]);
        // an edit that keeps the mention tells nobody again; one that adds a mention tells that person
        const comments = (await w.api('get', `/tasks/${t.ref}/comments`, 'ann')).body.items;
        await w.api('put', `/tasks/${t.ref}/comments/${comments[0].id}`, 'ann', { body: 'thanks @cy and @dee, bob please check' }).expect(200);
        expect([kinds(w, 'cy'), kinds(w, 'dee')]).toEqual([['tasks.mentioned'], ['tasks.mentioned']]);
    });

    it('a comment tells the assignees and the watchers, not its author; status changes tell the watchers, not who moved it', async () => {
        const w = await start();
        const t = await makeTask(w, 'ann', 'RB', { title: 'Ship it', assignees: ['bob'] });
        await w.api('put', `/tasks/${t.ref}/watch`, 'cy').expect(200);
        // ann (author, a watcher as the reporter), bob (assigned: a watcher) and cy watch it
        await w.api('post', `/tasks/${t.ref}/comments`, 'bob', { body: 'on it' }).expect(201);
        expect([kinds(w, 'ann'), kinds(w, 'bob'), kinds(w, 'cy'), kinds(w, 'dee')]).toEqual([['tasks.comment'], ['tasks.assigned'], ['tasks.comment'], []]);
        const done = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'In progress');
        await w.api('post', `/tasks/${t.ref}/move`, 'bob', { statusId: done }).expect(200);
        expect(kinds(w, 'ann')).toEqual(['tasks.comment', 'tasks.status']);
        expect(inbox(w, 'ann')[1].title).toBe('bob moved RB-1 to In progress');
        expect(kinds(w, 'cy')).toEqual(['tasks.comment', 'tasks.status']);
        // bob moved it himself: not told
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned']);
        // a comment is a new notification each time, a repeat of the same text too
        await w.api('post', `/tasks/${t.ref}/comments`, 'bob', { body: 'on it' }).expect(201);
        expect(kinds(w, 'ann').filter((k) => k === 'tasks.comment')).toHaveLength(2);
    });

    it('never to someone who cannot see the project when it is sent: a person removed from a private project is not told', async () => {
        const w = await start();
        await makeProject(w, 'ann', { key: 'PR', name: 'Private', private: true });
        await w.api('put', '/projects/PR/members', 'ann', members(['ann', 'admin'], ['bob', 'member'], ['cy', 'member'])).expect(200);
        const t = await makeTask(w, 'ann', 'PR', { title: 'Secret', assignees: ['bob', 'cy'] });
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned']);
        await w.api('put', '/projects/PR/members', 'ann', members(['ann', 'admin'], ['cy', 'member'])).expect(200);
        await w.api('post', `/tasks/${t.ref}/comments`, 'ann', { body: 'still on?' }).expect(201);
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned']);
        expect(kinds(w, 'cy')).toEqual(['tasks.assigned', 'tasks.comment']);
        // a person who left and was mentioned before is not told about later mentions either: naming one now is refused
        await w.api('post', `/tasks/${t.ref}/comments`, 'ann', { body: 'hello @bob' }).expect(400);
    });

    it('each kind is switched off by its setting, live', async () => {
        let settings: TasksSettings = { ...DEFAULT_TASKS_SETTINGS, notify: { comment: false, status: false } };
        const w = await start((b) => b.setSettings(() => settings));
        const t = await makeTask(w, 'ann', 'RB', { title: 'Quiet', assignees: ['bob'] });
        await w.api('post', `/tasks/${t.ref}/comments`, 'ann', { body: 'hi' }).expect(201);
        const inProgress = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'In progress');
        await w.api('post', `/tasks/${t.ref}/move`, 'ann', { statusId: inProgress }).expect(200);
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned']);
        settings = { ...DEFAULT_TASKS_SETTINGS, notify: { assigned: false } };
        await makeTask(w, 'ann', 'RB', { title: 'Another', assignees: ['bob'] });
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned']);
        await w.api('post', `/tasks/${t.ref}/comments`, 'ann', { body: 'now on' }).expect(201);
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned', 'tasks.comment']);
    });

    it('without a notifications service or without the users plugin nothing fails and nobody is told', async () => {
        const quiet = await start((b) => b.setNotifications(undefined));
        await makeTask(quiet, 'ann', 'RB', { title: 'A', assignees: ['bob'] });
        expect(kinds(quiet, 'bob')).toEqual([]);
        const alone = await startWorld({ store, anonymous: true });
        const made = await alone.api('post', '/projects', undefined, { key: 'RB', name: 'RateBell' });
        expect(made.status).toBe(201);
        const task = await alone.api('post', '/tasks', undefined, { project: 'RB', title: 'A', assignees: ['bob'] });
        expect(task.status).toBe(201);
        expect(alone.cli.notifications.list({ userId: 'anonymous', can: () => true }).items.filter((n) => n.kind.startsWith('tasks.'))).toEqual([]);
    });
});

describe.each(['memory', 'sql'] as const)('the daily reminders (%s)', (store) => {
    const NOW = '2026-12-27T06:00:00.000Z';

    async function start(clock: { now: string }, timeZone = 'Europe/Chisinau', configure?: (b: CliTasksBuilder) => void) {
        const w = tick(await startWorld({ store, users: PEOPLE, configure: (b) => (b.setClock(() => new Date(clock.now)).setTimeZone(timeZone), configure?.(b)) }));
        await makeProject(w, 'ann');
        await w.api('put', '/projects/RB/members', 'ann', TEAM).expect(200);
        return w;
    }

    it('tells the assignees of the open tasks due tomorrow and of the tasks that became overdue; nobody for today, further ahead, long ago, done, archived or unassigned', async () => {
        const clock = { now: NOW };
        const w = await start(clock);
        const dones = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'Done');
        const due = async (title: string, dueAt: string | null, extra: Record<string, unknown> = {}) => makeTask(w, 'ann', 'RB', { title, assignees: ['bob'], ...(dueAt ? { dueAt } : {}), ...extra });
        const tomorrow = await due('tomorrow', '2026-12-28T10:00:00.000Z', { assignees: ['bob', 'cy'] });
        const overdue = await due('overdue', '2026-12-26T10:00:00.000Z');
        await due('today', '2026-12-27T10:00:00.000Z');
        await due('later', '2026-12-29T10:00:00.000Z');
        await due('old', '2026-12-19T10:00:00.000Z');
        await due('done', '2026-12-28T11:00:00.000Z', { statusId: dones });
        await due('nodue', null);
        await due('unassigned', '2026-12-28T12:00:00.000Z', { assignees: [] });
        await makeProject(w, 'ann', { key: 'AR', name: 'Archived' });
        await makeTask(w, 'ann', 'AR', { title: 'archived', assignees: ['bob'], dueAt: '2026-12-28T12:00:00.000Z' });
        await w.api('post', '/projects/AR/archive', 'ann').expect(200);

        const result = await w.tasks.sendReminders();
        expect(result).toMatchObject({ due: 1, overdue: 1, notified: 3 });
        expect(inbox(w, 'bob').filter((n) => n.kind !== 'tasks.assigned').map((n) => [n.kind, n.title, n.message, n.severity])).toEqual([
            ['tasks.due', 'RB-1 is due tomorrow', 'tomorrow', 'info'],
            ['tasks.overdue', 'RB-2 is overdue', 'overdue (was due 2026-12-26)', 'warning'],
        ]);
        expect(inbox(w, 'cy').filter((n) => n.kind === 'tasks.due').map((n) => n.title)).toEqual(['RB-1 is due tomorrow']);
        expect(inbox(w, 'bob').find((n) => n.kind === 'tasks.due')!.key).toBe(`tasks.due:${tomorrow.id}:${w.ids.bob}:2026-12-28`);
        expect(inbox(w, 'bob').find((n) => n.kind === 'tasks.overdue')!.key).toBe(`tasks.overdue:${overdue.id}:${w.ids.bob}:2026-12-26`);

        // the next run says the same things: nothing is added, what was read stays read
        const before = inbox(w, 'bob');
        w.cli.notifications.markRead({ userId: w.ids.bob, can: () => true }, before.find((n) => n.kind === 'tasks.due')!.id);
        await w.tasks.sendReminders();
        const after = inbox(w, 'bob');
        expect(after.map((n) => n.id)).toEqual(before.map((n) => n.id));
        expect(after.find((n) => n.kind === 'tasks.due')!.read).toBe(true);

        // the day after (08:00 local on the 28th): RB-1 is due today now, RB-3 became overdue, RB-4 and the new RB-9 are due tomorrow; RB-2 is not told twice
        clock.now = '2026-12-28T06:00:00.000Z';
        await due('next day', '2026-12-29T10:00:00.000Z');
        const next = await w.tasks.sendReminders();
        expect(next.due).toBe(2);
        expect(inbox(w, 'bob').filter((n) => n.kind === 'tasks.due').map((n) => n.title).sort()).toEqual(['RB-1 is due tomorrow', 'RB-4 is due tomorrow', 'RB-9 is due tomorrow']);
        expect(inbox(w, 'bob').filter((n) => n.kind === 'tasks.overdue').map((n) => n.title).sort()).toEqual(['RB-2 is overdue', 'RB-3 is overdue']);
    });

    it('the time zone decides which day it is: the same task is due tomorrow in one zone and today in another', async () => {
        const task = { title: 'edge', assignees: ['bob'], dueAt: '2026-12-29T00:00:00.000Z' };
        // The task is due on the 29th at 00:00 UTC: the 28th at 16:00 in Los Angeles, the 29th at 14:00 in Kiritimati, the 29th at 02:00 in Chisinau
        const cases: Array<[string, string, number]> = [
            ['America/Los_Angeles', '2026-12-27T23:30:00.000Z', 1],
            ['Pacific/Kiritimati', '2026-12-27T23:30:00.000Z', 1],
            ['America/Los_Angeles', '2026-12-28T20:00:00.000Z', 0],
            ['Pacific/Kiritimati', '2026-12-27T08:00:00.000Z', 0],
            ['Europe/Chisinau', '2026-12-27T06:00:00.000Z', 0],
        ];
        for (const [zone, now, due] of cases) {
            const clock = { now };
            const w = await start(clock, zone);
            await makeTask(w, 'ann', 'RB', task);
            expect((await w.tasks.sendReminders()).due, `${zone} at ${now}`).toBe(due);
            await disposeWorlds();
        }
    });

    it('a person who cannot see the project when the job runs is not told; a kind that is off is not sent', async () => {
        const clock = { now: NOW };
        let settings: TasksSettings = { ...DEFAULT_TASKS_SETTINGS };
        const w = await start(clock, 'UTC', (b) => b.setSettings(() => settings));
        await makeProject(w, 'ann', { key: 'PR', name: 'Private', private: true });
        await w.api('put', '/projects/PR/members', 'ann', members(['ann', 'admin'], ['bob', 'member'], ['cy', 'member'])).expect(200);
        await makeTask(w, 'ann', 'PR', { title: 'Secret', assignees: ['bob', 'cy'], dueAt: '2026-12-28T10:00:00.000Z' });
        await w.api('put', '/projects/PR/members', 'ann', members(['ann', 'admin'], ['cy', 'member'])).expect(200);
        expect((await w.tasks.sendReminders()).notified).toBe(1);
        expect([kinds(w, 'bob').includes('tasks.due'), kinds(w, 'cy').includes('tasks.due')]).toEqual([false, true]);
        settings = { ...DEFAULT_TASKS_SETTINGS, notify: { due: false } };
        await makeTask(w, 'ann', 'PR', { title: 'Secret 2', assignees: ['cy'], dueAt: '2026-12-28T11:00:00.000Z' });
        expect((await w.tasks.sendReminders()).notified).toBe(0);
    });

    it('finishing a task, or changing its due date, withdraws its reminder', async () => {
        const clock = { now: NOW };
        const w = await start(clock, 'UTC');
        const t = await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob'], dueAt: '2026-12-28T10:00:00.000Z' });
        await w.tasks.sendReminders();
        expect(kinds(w, 'bob')).toContain('tasks.due');
        const done = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'Done');
        await w.api('post', `/tasks/${t.ref}/move`, 'bob', { statusId: done }).expect(200);
        expect(kinds(w, 'bob')).not.toContain('tasks.due');
        const u = await makeTask(w, 'ann', 'RB', { title: 'Later', assignees: ['cy'], dueAt: '2026-12-28T10:00:00.000Z' });
        await w.tasks.sendReminders();
        expect(kinds(w, 'cy')).toContain('tasks.due');
        await w.api('put', `/tasks/${u.ref}`, 'ann', { expectedVersion: u.version, dueAt: '2026-12-30T10:00:00.000Z' }).expect(200);
        expect(kinds(w, 'cy')).not.toContain('tasks.due');
    });
});

describe('the reminders job', () => {
    function scheduler() {
        const registered: Array<{ id: string; schedule?: string; timeZone?: string; run: (context: { properties: Record<string, unknown> }) => Promise<void> }> = [];
        const unregistered: string[] = [];
        return {
            registered,
            unregistered,
            register(job: { executeAsync(context: never): Promise<void> }, options: Record<string, unknown>): string {
                registered.push({ id: String(options.id), schedule: options.schedule as string, timeZone: options.timeZone as string | undefined, run: (context) => job.executeAsync({ ...context, logger: { info: () => undefined } } as never) });
                return String(options.id);
            },
            unregister(id: string): boolean {
                unregistered.push(id);
                return true;
            },
        };
    }

    it('is one job at 08:00 in the server time zone, next to the cleanup, registered when the jobs plugin is there and run with the counts as its result', async () => {
        const jobs = scheduler();
        const w = await startWorld({ users: PEOPLE, configure: (b) => b.background(true).setScheduler(jobs).setClock(() => new Date('2026-12-27T06:00:00.000Z')).setTimeZone('UTC') });
        await w.tasks.ready;
        await new Promise((r) => setTimeout(r, 20));
        expect(jobs.registered.map((j) => [j.id, j.schedule, j.timeZone])).toEqual([
            [CLEANUP_JOB_ID, '30 3 * * *', undefined],
            [REMINDERS_JOB_ID, '0 8 * * *', undefined],
        ]);
        expect(REMINDERS_SCHEDULE).toBe('0 8 * * *');
        await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob'], dueAt: '2026-12-28T10:00:00.000Z' });
        const properties: Record<string, unknown> = {};
        await jobs.registered[1].run({ properties });
        expect(properties).toEqual({ checked: 1, due: 1, overdue: 0, notified: 1 });
        await w.tasks.dispose();
        expect(jobs.unregistered.sort()).toEqual([CLEANUP_JOB_ID, REMINDERS_JOB_ID].sort());
    });

    it('without the jobs plugin there is no reminder at all, and nothing else breaks', async () => {
        const w = await startWorld({ users: PEOPLE, configure: (b) => b.background(true) });
        await w.tasks.ready;
        await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob'], dueAt: '2026-12-28T10:00:00.000Z' });
        expect(kinds(w, 'bob')).toEqual(['tasks.assigned']);
    });
});
