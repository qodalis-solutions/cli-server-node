/**
 * The shared vectors of the tasks plugin (`fixtures/2026-12-26-tasks-vectors.json`): ranks, refs and keys, who sees what, the place of a moved
 * card, the rules of statuses and categories, limits, mentions, dates and the order of My work. The Python and .NET plugins run the same file.
 * The permission matrix of the same file runs in `tasks-permissions.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
    LIMITS,
    changeCategoryProblem,
    completedAtAfter,
    defaultStatusOf,
    deleteStatusProblem,
    isProjectKey,
    parseDateText,
    parseMentions,
    addedMentionNames,
    parseTaskRef,
    planMove,
    planPlacement,
    statusMoveData,
    roleIn,
    textLength,
    withinLimit,
    workflowProblems,
    type LimitName,
} from '../../plugins/tasks/model';
import { RankError, compareByRankThenId, compareRanks, isRank, needsRenumbering, rankAfter, rankBefore, rankBetween, spreadRanks } from '../../plugins/tasks/ranks';
import { compareItems } from '../../plugins/tasks/service';
import type { MyWorkItem } from '../../plugins/tasks/my-work';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-tasks-vectors.json'), 'utf8'));

describe('vectors: ranks', () => {
    it.each(vectors.ranks.between)('between($a, $b) = $expect', ({ a, b, expect: want }: { a: string | null; b: string | null; expect: string }) => {
        const got = rankBetween(a, b);
        expect(got).toBe(want);
        expect(isRank(got)).toBe(true);
        if (a !== null) expect(got > a).toBe(true);
        if (b !== null) expect(got < b).toBe(true);
    });

    it.each(vectors.ranks.invalid)('refuses between($a, $b)', ({ a, b }: { a: string | null; b: string | null }) => {
        expect(() => rankBetween(a, b)).toThrow(RankError);
    });

    it('the sequences of inserts', () => {
        for (const s of vectors.ranks.sequences as Array<{ name: string; start: [string | null, string | null]; times: number; expect: string[] }>) {
            const got: string[] = [];
            if (s.name.startsWith('append')) {
                let last: string | null = null;
                for (let i = 0; i < s.times; i++) got.push((last = rankBetween(last, null)));
                expect(got.every((r, i) => i === 0 || got[i - 1] < r)).toBe(true);
            } else if (s.name.startsWith('prepend')) {
                let first: string | null = null;
                for (let i = 0; i < s.times; i++) got.push((first = rankBetween(null, first)));
                expect(got.every((r, i) => i === 0 || got[i - 1] > r)).toBe(true);
            } else {
                let upper = s.start[1] as string;
                for (let i = 0; i < s.times; i++) got.push((upper = rankBetween(s.start[0], upper)));
                expect(got.every((r, i) => i === 0 || got[i - 1] > r)).toBe(true);
            }
            expect(got, s.name).toEqual(s.expect);
        }
    });

    it.each(vectors.ranks.spread)('spreads $count ranks', ({ count, expect: want }: { count: number; expect: string[] }) => {
        expect(spreadRanks(count)).toEqual(want);
    });

    it.each(vectors.ranks.afterBefore)('after and before $a', ({ a, after, before }: { a: string; after: string; before: string }) => {
        expect(rankAfter(a)).toBe(after);
        expect(rankBefore(a)).toBe(before);
    });

    it('the renumbering starts past 64 characters', () => {
        for (const c of vectors.ranks.renumber as Array<{ length: number; expect: boolean }>) expect(needsRenumbering('x'.repeat(c.length))).toBe(c.expect);
    });

    it.each(vectors.ranks.compare)('compares $a and $b by code unit', ({ a, b, expect: want }: { a: string; b: string; expect: number }) => {
        expect(compareRanks(a, b)).toBe(want);
        expect(compareRanks(b, a)).toBe(want === 0 ? 0 : -want);
    });

    it('ties break by id', () => {
        for (const c of vectors.ranks.order as Array<{ items: Array<{ id: string; rank: string }>; expect: string[] }>) expect([...c.items].sort(compareByRankThenId).map((i) => i.id)).toEqual(c.expect);
    });
});

describe('vectors: refs and keys', () => {
    it.each(vectors.refs.parse)('parses $input', ({ input, expect: want }: { input: string; expect: unknown }) => {
        expect(parseTaskRef(input) ?? null).toEqual(want);
    });
    it('project keys', () => {
        for (const key of vectors.refs.projectKeys.valid) expect(isProjectKey(key), key).toBe(true);
        for (const key of vectors.refs.projectKeys.invalid) expect(isProjectKey(key), JSON.stringify(key)).toBe(false);
        expect(isProjectKey(5)).toBe(false);
    });
});

describe('vectors: who sees what', () => {
    it.each(vectors.access.roleIn)('$name', ({ project, members, subject, expect: want }: { project: { private: boolean }; members: never[]; subject: never; expect: string | null }) => {
        expect(roleIn(project, members, subject)).toBe(want);
    });
});

describe('vectors: the place of a moved card', () => {
    it.each(vectors.moves)('$name', ({ window, expect: want }: { window: never; expect: unknown }) => {
        expect(planMove(window)).toEqual(want);
    });
});

describe('vectors: mentions added, placement in the write, the data of a move', () => {
    it.each(vectors.mentionsAdded)('mentions added: $name', ({ before, after, expect: want }: { before: string; after: string; expect: string[] }) => {
        expect(addedMentionNames(before, after)).toEqual(want);
    });
    it.each(vectors.placement)('placement: $name', ({ windows, expect: want }: { windows: never[]; expect: { rank: string; renumber: boolean; renumbered: number } }) => {
        let renumbered = 0;
        // The first read is the window as it is; after a renumbering the next read is the following window of the vector
        const plan = planPlacement(
            () => windows[Math.min(renumbered, windows.length - 1)],
            () => void renumbered++,
        );
        expect({ ...plan, renumbered }).toEqual(want);
    });
    it.each(vectors.statusMove)('the data of a move: $name', ({ from, to, expect: want }: { from: { id: string; category: never } | null; to: { id: string; category: never }; expect: unknown }) => {
        expect(statusMoveData(from ?? undefined, to)).toEqual(want);
    });
});

describe('vectors: statuses and categories', () => {
    it.each(vectors.statusRules.completedAt)('completedAt: $name', ({ from, to, current, now, expect: want }: { from: never; to: never; current: string | null; now: string; expect: string | null }) => {
        expect(completedAtAfter(from, to, current, now)).toBe(want);
    });
    it.each(vectors.statusRules.deleteStatus)('delete: $name', ({ statuses, id, moveTo, expect: want }: { statuses: never[]; id: string; moveTo: string | null; expect: string | null }) => {
        expect(deleteStatusProblem(statuses, id, moveTo)).toBe(want);
    });
    it.each(vectors.statusRules.changeCategory)('category: $name', ({ statuses, id, category, expect: want }: { statuses: never[]; id: string; category: never; expect: string | null }) => {
        expect(changeCategoryProblem(statuses, id, category)).toBe(want);
    });
    it.each(vectors.statusRules.workflow)('workflow: $name', ({ statuses, expect: want }: { statuses: never[]; expect: string[] }) => {
        expect(workflowProblems(statuses)).toEqual(want);
    });
    it.each(vectors.statusRules.defaultStatus)('the status of a new task: $name', ({ statuses, expect: want }: { statuses: never[]; expect: string | null }) => {
        expect(defaultStatusOf(statuses)?.id ?? null).toBe(want);
    });
});

describe('vectors: limits, mentions, dates, My work', () => {
    it('limits are inclusive', () => {
        for (const c of vectors.limits.cases as Array<{ limit: LimitName; n: number; ok: boolean }>) expect(withinLimit(c.limit, c.n), `${c.limit} ${c.n}`).toBe(c.ok);
        expect(LIMITS.title).toBe(300);
        expect(LIMITS.statusesPerProject).toBe(20);
    });
    it('a length is counted in code points', () => {
        for (const c of vectors.limits.textLength as Array<{ text: string; expect: number }>) expect(textLength(c.text)).toBe(c.expect);
    });
    it.each(vectors.mentions)('mentions in $text', ({ text, expect: want }: { text: string; expect: string[] }) => {
        expect(parseMentions(text)).toEqual(want);
    });
    it.each(vectors.dates)('date $input', ({ input, expect: want }: { input: string; expect: string | null }) => {
        expect(parseDateText(input)).toBe(want);
    });
    it.each(vectors.myWorkOrder)('My work order: $name', ({ items, expect: want }: { items: Array<Pick<MyWorkItem, 'priority' | 'createdAt' | 'kind' | 'id'>>; expect: string[] }) => {
        const sorted = [...items].map((i) => ({ ...i, title: '', subtitle: '', url: '', dueAt: null, state: '', source: 'tasks' }) as MyWorkItem).sort(compareItems);
        expect(sorted.map((i) => i.id)).toEqual(want);
    });
    it('the shape of lists', () => {
        expect(vectors.lists.sortFields).toEqual(['created', 'updated', 'due', 'priority', 'title', 'number']);
        expect(vectors.lists.pageSize).toEqual({ default: 20, min: 1, max: 100 });
        expect(LIMITS.maxPageSize).toBe(100);
        expect(LIMITS.boardPageSize).toBe(vectors.lists.boardPageSize);
        expect(LIMITS.bulkRefs).toBe(vectors.lists.bulkMax);
    });
});
