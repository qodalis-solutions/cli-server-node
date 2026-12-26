/**
 * The shared vectors of the second part of the tasks plugin (`fixtures/2026-12-26-tasks-vectors.json`, additive sections): due dates as typed,
 * the days of the daily reminders in a time zone, who is told what, the query of `todo ls`, how a command line is read, and which status
 * `done`, `toggle` and `move` reach. The Python and .NET plugins run the same sections.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { firstOfCategory, listQueryOf, pickStatus, toggleTarget, type ListOptions } from '../../plugins/tasks/actions';
import { parseLine, signed, type LineSpec } from '../../plugins/tasks/line';
import { NOTIFY_KINDS, planNotifications, type NotifyKind } from '../../plugins/tasks/notifications';
import { parseDueText, reminderKind, reminderWindows } from '../../plugins/tasks/when';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-tasks-vectors.json'), 'utf8'));

describe('vectors: due dates as typed', () => {
    it.each(vectors.dueText.cases)('$input', (c: { input: string; now?: string; timeZone?: string; allowClear?: boolean; expect: { value?: string | null; error?: boolean } }) => {
        const got = parseDueText(c.input, new Date(c.now ?? vectors.dueText.now), { timeZone: c.timeZone ?? 'UTC', allowClear: c.allowClear });
        if (c.expect.error) expect(got.ok, `${c.input} is not a date`).toBe(false);
        else expect(got).toEqual({ ok: true, value: c.expect.value });
    });
});

describe('vectors: the days of the daily reminders', () => {
    it.each(vectors.reminders.cases)('$name', (c: { now: string; timeZone: string; expect: Record<string, string>; classify: Array<[string, 'due' | 'overdue' | null]> }) => {
        const w = reminderWindows(new Date(c.now), c.timeZone);
        expect({ today: w.today, startOfToday: w.startOfToday.toISOString(), startOfTomorrow: w.startOfTomorrow.toISOString(), startOfDayAfter: w.startOfDayAfter.toISOString(), overdueFrom: w.overdueFrom.toISOString() }).toEqual(c.expect);
        for (const [dueAt, kind] of c.classify) expect(reminderKind(dueAt, w), `${dueAt} in ${c.timeZone}`).toBe(kind);
    });
});

describe('vectors: who is told what', () => {
    it.each(vectors.notifyPlan.cases)('$name', (c: { actorId?: string; assigned?: string[]; mentioned?: string[]; commentAudience?: string[]; statusAudience?: string[]; due?: string[]; overdue?: string[]; cannotSee?: string[]; disabled?: NotifyKind[]; expect: Array<[string, NotifyKind]> }) => {
        const got = planNotifications({ ...c, canSee: (id) => !(c.cannotSee ?? []).includes(id), enabled: (kind) => !(c.disabled ?? []).includes(kind) });
        expect(got.map((t) => [t.userId, t.kind])).toEqual(c.expect);
    });
    it('the kinds are the six of the spec, in the order of precedence', () => {
        expect([...NOTIFY_KINDS]).toEqual(['assigned', 'mentioned', 'comment', 'status', 'due', 'overdue']);
    });
});

describe('vectors: the todo commands', () => {
    it.each(vectors.listQuery.cases)('ls $options', (c: { options: ListOptions; expect?: Record<string, string>; error?: boolean }) => {
        if (c.error) expect(() => listQueryOf(c.options)).toThrow();
        else expect(listQueryOf(c.options)).toEqual(c.expect);
    });

    const editSpec: LineSpec = { values: ['due', 'priority', 'status', 'description'], lists: ['assignee', 'label'], bools: ['json'], short: { p: 'project', a: 'assignee', l: 'label', d: 'due' } };
    it.each(vectors.commandLine.edit)('edit: $line', (c: { line: string; expect: { positionals: string[]; lists: Record<string, string[]>; values: Record<string, string>; bools: string[] } }) => {
        // the words as the shell splits them: the vectors keep them as one line
        const words = (c.line.match(/"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^"|"$/g, ''));
        const got = parseLine(words, editSpec);
        expect({ positionals: got.positionals, lists: got.lists, values: got.values, bools: [...got.bools] }).toEqual(c.expect);
    });
    it.each(vectors.commandLine.signed)('signed values $input', (c: { input: string[]; person: boolean; expect: { add: string[]; remove: string[] } }) => {
        expect(signed(c.input, c.person)).toEqual(c.expect);
    });

    const wf = vectors.statusTargets.statuses;
    it('done is the first done status of the workflow, whatever the order of the list', () => {
        expect(firstOfCategory(wf, 'done')?.id).toBe(vectors.statusTargets.done);
    });
    it.each(vectors.statusTargets.toggle)('toggle from $current', (c: { current: 'todo' | 'active' | 'done'; expect: string }) => {
        expect(toggleTarget(wf, c.current)?.id).toBe(c.expect);
    });
    it.each(vectors.statusTargets.pick)('a status named "$text"', (c: { text: string; expect: string | null }) => {
        expect(pickStatus(wf, c.text)?.id ?? null).toBe(c.expect);
    });
});
