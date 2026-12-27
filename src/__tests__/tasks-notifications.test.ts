/**
 * Notifications of the tasks plugin (spec section 10): who is told for each kind of event, never the actor, never someone who cannot see the
 * project when it is sent, each kind switched off by its setting. The daily reminders have their own file (`tasks-reminders.test.ts`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { CliNotification } from '@qodalis/cli-server-abstractions';
import { CliTasksBuilder, DEFAULT_TASKS_SETTINGS, type TasksSettings } from '../../plugins/tasks/index';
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

