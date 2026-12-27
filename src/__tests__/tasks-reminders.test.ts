/**
 * The daily reminders (spec section 17): one digest per person per day ("2 tasks are due tomorrow, 1 is overdue") over the calendar days of the
 * tasks time zone, a due task is never "overdue" on its own day, the job runs once per day per deployment (the day is claimed in
 * `QcliTasksReminderRuns`), and who is left out (deleted, done, archived, disabled, without `tasks:use`, no longer a member).
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { CliNotification } from '@qodalis/cli-server-abstractions';
import { CliTasksBuilder, DEFAULT_TASKS_SETTINGS, REMINDERS_JOB_ID, REMINDERS_SCHEDULE, CLEANUP_JOB_ID, type TasksSettings } from '../../plugins/tasks/index';
import { runCommand } from './command-test-helpers';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

const PEOPLE = { ann: ['tasks:use', 'commands:execute'], bob: ['tasks:use'], cy: ['tasks:use'], dee: ['tasks:use'] };
const members = (...list: Array<[string, string]>) => ({ members: list.map(([subjectId, role]) => ({ kind: 'user', subjectId, role })) });
const TEAM = members(['ann', 'admin'], ['bob', 'member'], ['cy', 'member'], ['dee', 'member']);

/** The digests of a person, oldest first. */
function digests(w: TasksWorld, who: string): CliNotification[] {
    return w.cli.notifications.list({ userId: w.ids[who], can: () => true }).items.filter((n) => n.kind === 'tasks.reminders').reverse();
}

describe.each(['memory', 'sql'] as const)('the daily reminders (%s)', (store) => {
    async function start(clock: { now: string }, timeZone = 'UTC', configure?: (b: CliTasksBuilder) => void) {
        const w = await startWorld({ store, users: PEOPLE, configure: (b) => (b.setClock(() => new Date(clock.now)).setTimeZone(timeZone), configure?.(b)) });
        await makeProject(w, 'ann');
        await w.api('put', '/projects/RB/members', 'ann', TEAM).expect(200);
        return w;
    }

    it('one digest per person: the tasks due tomorrow and the overdue ones of the last 7 days; nothing for today, further ahead, long ago, done, unassigned or archived', async () => {
        const clock = { now: '2026-12-28T08:00:00.000Z' };
        const w = await start(clock);
        const done = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'Done');
        const due = (title: string, dueAt: string | null, extra: Record<string, unknown> = {}) => makeTask(w, 'ann', 'RB', { title, assignees: ['bob'], ...(dueAt ? { dueAt } : {}), ...extra });
        await due('tomorrow', '2026-12-29', { assignees: ['bob', 'cy'] });
        await due('overdue', '2026-12-27');
        await due('overdue a week ago', '2026-12-21');
        await due('today', '2026-12-28');
        await due('later', '2026-12-30');
        await due('old', '2026-12-20');
        await due('done', '2026-12-29', { statusId: done });
        await due('nodue', null);
        await due('unassigned', '2026-12-29', { assignees: [] });
        await makeProject(w, 'ann', { key: 'AR', name: 'Archived' });
        await makeTask(w, 'ann', 'AR', { title: 'archived', assignees: ['bob'], dueAt: '2026-12-29' });
        await w.api('post', '/projects/AR/archive', 'ann').expect(200);

        const result = await w.tasks.sendReminders();
        expect(result).toMatchObject({ due: 1, overdue: 2, notified: 2, skipped: false });
        const bob = digests(w, 'bob');
        expect(bob).toHaveLength(1);
        expect(bob[0]).toMatchObject({
            key: `tasks.reminders:${w.ids.bob}:2026-12-28`,
            title: '1 task is due tomorrow, 2 are overdue',
            severity: 'warning',
            link: '/x/tasks',
            audienceUsers: [w.ids.bob],
        });
        // the oldest first
        expect(bob[0].message).toBe('Overdue: RB-3 overdue a week ago; RB-2 overdue. Due tomorrow: RB-1 tomorrow');
        expect(bob[0].data).toMatchObject({ day: '2026-12-28', due: 1, overdue: 2, refs: ['RB-3', 'RB-2', 'RB-1'] });
        expect(digests(w, 'cy')[0]).toMatchObject({ title: '1 task is due tomorrow', severity: 'info' });
        expect(digests(w, 'dee')).toEqual([]);
        expect(digests(w, 'ann')).toEqual([]);
        // there is no notification per task any more
        expect(w.cli.notifications.list({ userId: w.ids.bob, can: () => true }).items.filter((n) => n.kind === 'tasks.due' || n.kind === 'tasks.overdue')).toEqual([]);
    });

    it('a day is run once: the second run of the same day is skipped, and what was read stays read', async () => {
        const clock = { now: '2026-12-28T08:00:00.000Z' };
        const w = await start(clock);
        await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob'], dueAt: '2026-12-29' });
        expect(await w.tasks.sendReminders()).toMatchObject({ due: 1, notified: 1, skipped: false });
        w.cli.notifications.markRead({ userId: w.ids.bob, can: () => true }, digests(w, 'bob')[0].id);
        expect(await w.tasks.sendReminders()).toEqual({ checked: 0, due: 0, overdue: 0, notified: 0, skipped: true });
        expect(digests(w, 'bob')).toHaveLength(1);
        expect(digests(w, 'bob')[0].read).toBe(true);
    });

    it('the next day the digest of the day before is resolved; with nothing left to say a person has no digest', async () => {
        const clock = { now: '2026-12-28T08:00:00.000Z' };
        const w = await start(clock);
        await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob'], dueAt: '2026-12-29' });
        await makeTask(w, 'ann', 'RB', { title: 'Later', assignees: ['cy'], dueAt: '2026-12-29' });
        await w.tasks.sendReminders();
        expect(digests(w, 'bob').map((n) => n.title)).toEqual(['1 task is due tomorrow']);
        // 29 December: the task is due today, which is neither "tomorrow" nor "overdue": bob is told nothing and the old digest is gone
        clock.now = '2026-12-29T08:00:00.000Z';
        await makeTask(w, 'ann', 'RB', { title: 'Next', assignees: ['cy'], dueAt: '2026-12-30' });
        await w.tasks.sendReminders();
        expect(digests(w, 'bob')).toEqual([]);
        expect(digests(w, 'cy').map((n) => [n.key, n.title])).toEqual([[`tasks.reminders:${w.ids.cy}:2026-12-29`, '1 task is due tomorrow']]);
        // 30 December: both became overdue
        clock.now = '2026-12-30T08:00:00.000Z';
        await w.tasks.sendReminders();
        expect(digests(w, 'bob').map((n) => n.title)).toEqual(['1 task is overdue']);
        expect(digests(w, 'cy').map((n) => n.title)).toEqual(['1 task is overdue']);
        // after 7 days nobody is told again and the digest goes
        clock.now = '2027-01-06T08:00:00.000Z';
        await w.tasks.sendReminders();
        expect(digests(w, 'bob')).toEqual([]);
    });

    it('a task typed as `todo add x --due tomorrow` in America/New_York is "due tomorrow" the morning before, not overdue on its own day (the review of part 2)', async () => {
        // 08:00 in New York on the 28th is 13:00 UTC
        const clock = { now: '2026-12-28T13:00:00.000Z' };
        const w = await start(clock, 'America/New_York');
        await w.api('put', '/projects/RB/members', 'ann', members(['ann', 'admin'], ['bob', 'member'])).expect(200);
        const added = await runCommand(w.cli, 'todo add "Ship it" -p RB -a @bob --due tomorrow --json', w.tokens.ann, { outputVersion: 2 });
        expect(added.exitCode).toBe(0);
        expect(JSON.parse(added.text).dueAt).toBe('2026-12-29T00:00:00.000Z');
        await w.tasks.sendReminders();
        expect(digests(w, 'bob').map((n) => n.title)).toEqual(['1 task is due tomorrow']);
        // the due day: nothing is overdue yet
        clock.now = '2026-12-29T13:00:00.000Z';
        await w.tasks.sendReminders();
        expect(digests(w, 'bob')).toEqual([]);
        expect((await w.api('get', '/tasks?due=overdue', 'bob')).body.total).toBe(0);
        expect((await w.api('get', '/tasks?due=today', 'bob')).body.total).toBe(1);
        // the day after it is
        clock.now = '2026-12-30T13:00:00.000Z';
        await w.tasks.sendReminders();
        expect(digests(w, 'bob').map((n) => n.title)).toEqual(['1 task is overdue']);
        expect((await w.api('get', '/tasks?due=overdue', 'bob')).body.total).toBe(1);
    });

    // A task due on the 29th: what each zone says at a moment (the day in the zone is not always the day in UTC)
    it.each([
        ['America/New_York', '2026-12-29T03:00:00.000Z', 'due', '22:00 on the 28th in New York (already the 29th in UTC)'],
        ['UTC', '2026-12-29T03:00:00.000Z', null, 'the 29th in UTC: due today'],
        ['Europe/Chisinau', '2026-12-28T21:30:00.000Z', 'due', '23:30 on the 28th in Chisinau'],
        ['Europe/Chisinau', '2026-12-28T22:30:00.000Z', null, '00:30 on the 29th in Chisinau: due today'],
        ['Pacific/Kiritimati', '2026-12-28T09:59:00.000Z', 'due', '23:59 on the 28th in Kiritimati'],
        ['Pacific/Kiritimati', '2026-12-28T10:00:00.000Z', null, '00:00 on the 29th in Kiritimati: due today'],
        ['Pacific/Kiritimati', '2026-12-29T10:00:00.000Z', 'overdue', 'the 30th in Kiritimati: overdue'],
        ['America/New_York', '2026-12-30T04:59:00.000Z', null, '23:59 on the 29th in New York: still due today'],
        ['America/New_York', '2026-12-30T05:00:00.000Z', 'overdue', '00:00 on the 30th in New York: overdue'],
    ] as const)('%s at %s: %s', async (zone, now, expected, _what) => {
        const w = await start({ now }, zone);
        await makeTask(w, 'ann', 'RB', { title: 'edge', assignees: ['bob'], dueAt: '2026-12-29' });
        const result = await w.tasks.sendReminders();
        expect([result.due, result.overdue], `${zone} at ${now}`).toEqual([expected === 'due' ? 1 : 0, expected === 'overdue' ? 1 : 0]);
        expect(digests(w, 'bob').length).toBe(expected ? 1 : 0);
    });

    it('left out: a person who cannot see the project now, a kind that is off, a deleted task, a disabled account, an account without tasks:use', async () => {
        const clock = { now: '2026-12-28T08:00:00.000Z' };
        let settings: TasksSettings = { ...DEFAULT_TASKS_SETTINGS };
        const w = await start(clock, 'UTC', (b) => b.setSettings(() => settings));
        await makeProject(w, 'ann', { key: 'PR', name: 'Private', private: true });
        await w.api('put', '/projects/PR/members', 'ann', members(['ann', 'admin'], ['bob', 'member'], ['cy', 'member'], ['dee', 'member'])).expect(200);
        await makeTask(w, 'ann', 'PR', { title: 'Secret', assignees: ['bob', 'cy', 'dee'], dueAt: '2026-12-29' });
        const gone = await makeTask(w, 'ann', 'PR', { title: 'Gone', assignees: ['cy'], dueAt: '2026-12-29' });
        await w.api('delete', `/tasks/${gone.ref}?expectedVersion=${gone.version}`, 'ann').expect(204);
        // bob is removed from the private project, dee's account is disabled
        await w.api('put', '/projects/PR/members', 'ann', members(['ann', 'admin'], ['cy', 'member'], ['dee', 'member'])).expect(200);
        await request(w.cli.app).put('/api/v1/qcli/users/dee').set('Authorization', `Bearer ${w.tokens.root}`).send({ disabled: true }).expect(200);
        await w.tasks.service.cache!.local.deleteByTag('directory');
        const result = await w.tasks.sendReminders();
        expect(result.notified).toBe(1);
        expect([digests(w, 'bob').length, digests(w, 'cy').length, digests(w, 'dee').length]).toEqual([0, 1, 0]);
        // cy's digest names the one task they still have, not the deleted one
        expect(digests(w, 'cy')[0].data).toMatchObject({ due: 1, refs: ['PR-1'] });

        // both reminder kinds switched off: no run, and the day is not used up
        settings = { ...DEFAULT_TASKS_SETTINGS, notify: { due: false, overdue: false } };
        clock.now = '2026-12-29T08:00:00.000Z';
        expect(await w.tasks.sendReminders()).toEqual({ checked: 0, due: 0, overdue: 0, notified: 0, skipped: false });
        settings = { ...DEFAULT_TASKS_SETTINGS };
        expect((await w.tasks.sendReminders()).skipped).toBe(false);
    });

    it('an account whose group lost tasks:use is not told', async () => {
        const clock = { now: '2026-12-28T08:00:00.000Z' };
        const w = await start(clock);
        await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob', 'cy'], dueAt: '2026-12-29' });
        const root = w.tokens.root;
        await request(w.cli.app).put('/api/v1/qcli/groups/bobs').set('Authorization', `Bearer ${root}`).send({ permissions: ['commands:execute'] }).expect(200);
        await w.tasks.service.cache!.local.deleteByTag('directory');
        await w.tasks.sendReminders();
        expect([digests(w, 'bob').length, digests(w, 'cy').length]).toEqual([0, 1]);
    });

    it('a kind that is off is left out of the digest', async () => {
        const clock = { now: '2026-12-28T08:00:00.000Z' };
        const settings: TasksSettings = { ...DEFAULT_TASKS_SETTINGS, notify: { overdue: false } };
        const w = await start(clock, 'UTC', (b) => b.setSettings(() => settings));
        await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob'], dueAt: '2026-12-29' });
        await makeTask(w, 'ann', 'RB', { title: 'Late', assignees: ['bob'], dueAt: '2026-12-26' });
        await w.tasks.sendReminders();
        expect(digests(w, 'bob').map((n) => [n.title, n.severity])).toEqual([['1 task is due tomorrow', 'info']]);
    });
});

describe.each(['memory', 'sql'] as const)('two copies of the server on one database (%s)', (store) => {
    it('only one of them sends the reminders of a day, and the claim is kept 30 days', async () => {
        const clock = { now: '2026-12-28T08:00:00.000Z' };
        const w = await startWorld({ store, users: PEOPLE, configure: (b) => b.setClock(() => new Date(clock.now)).setTimeZone('UTC') });
        await makeProject(w, 'ann');
        await w.api('put', '/projects/RB/members', 'ann', TEAM).expect(200);
        await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob'], dueAt: '2026-12-29' });
        // a second copy: its own service and notifications, the same store
        const second = new CliTasksBuilder().background(false).useStore(w.tasks.store).setClock(() => new Date(clock.now)).setTimeZone('UTC').setDirectory(() => undefined).build();
        const copyNotes: string[] = [];
        second.setNotifications({ notify: (n: { key: string }) => (copyNotes.push(n.key), {} as never), resolve: () => false, resolveMissing: () => 0, get: () => undefined });
        const [a, b] = await Promise.all([w.tasks.sendReminders(), second.sendReminders()]);
        // the second copy has no users directory, so it would tell nobody anyway: the claim is what is checked
        expect([a.skipped, b.skipped].sort()).toEqual([false, true]);
        await second.dispose();
        // thirty days later the old rows are removed by the job
        clock.now = '2027-02-02T08:00:00.000Z';
        await w.tasks.sendReminders();
        clock.now = '2026-12-28T08:00:00.000Z';
        expect(await w.tasks.store.claimReminderRun('2026-12-28', '2026-12-28T08:00:00.000Z')).toBe(true);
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

    it('is one job at 08:00 in the tasks time zone (registered with it), next to the cleanup, run with the counts as its result', async () => {
        const jobs = scheduler();
        const w = await startWorld({ users: PEOPLE, configure: (b) => b.background(true).setScheduler(jobs).setClock(() => new Date('2026-12-28T06:00:00.000Z')).setTimeZone('Europe/Chisinau') });
        await w.tasks.ready;
        await new Promise((r) => setTimeout(r, 20));
        expect(jobs.registered.map((j) => [j.id, j.schedule, j.timeZone])).toEqual([
            [CLEANUP_JOB_ID, '30 3 * * *', undefined],
            [REMINDERS_JOB_ID, '0 8 * * *', 'Europe/Chisinau'],
        ]);
        expect(REMINDERS_SCHEDULE).toBe('0 8 * * *');
        await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob'], dueAt: '2026-12-29' });
        const properties: Record<string, unknown> = {};
        await jobs.registered[1].run({ properties });
        expect(properties).toEqual({ checked: 1, due: 1, overdue: 0, notified: 1, skipped: false });
        await w.tasks.dispose();
        expect(jobs.unregistered.sort()).toEqual([CLEANUP_JOB_ID, REMINDERS_JOB_ID].sort());
    });

    it('without a time zone the job takes the zone of the server', async () => {
        const jobs = scheduler();
        const w = await startWorld({ users: PEOPLE, configure: (b) => b.background(true).setScheduler(jobs) });
        await w.tasks.ready;
        await new Promise((r) => setTimeout(r, 20));
        expect(jobs.registered.find((j) => j.id === REMINDERS_JOB_ID)!.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    });

    it('without the jobs plugin there is no reminder at all, and nothing else breaks', async () => {
        const w = await startWorld({ users: PEOPLE, configure: (b) => b.background(true) });
        await w.tasks.ready;
        await makeProject(w, 'ann');
        await makeTask(w, 'ann', 'RB', { title: 'Soon', assignees: ['bob'], dueAt: '2026-12-29' });
        expect(w.cli.notifications.list({ userId: w.ids.bob, can: () => true }).items.filter((n) => n.kind.startsWith('tasks.')).map((n) => n.kind)).toEqual(['tasks.assigned']);
    });
});
