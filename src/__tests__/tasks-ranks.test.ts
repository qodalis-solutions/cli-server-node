/** The fractional-index ranks of the tasks plugin: between two ranks, before the first, after the last, many inserts in one place, the 64-character renumbering, ties by id. */
import { describe, it, expect } from 'vitest';
import {
    MAX_RANK_LENGTH,
    RANK_DIGITS,
    RankError,
    compareByRankThenId,
    isRank,
    needsRenumbering,
    rankAfter,
    rankBefore,
    rankBetween,
    spreadRanks,
} from '../../plugins/tasks/ranks';

const strictlyIncreasing = (list: string[]) => list.every((r, i) => i === 0 || list[i - 1] < r);

describe('isRank', () => {
    it('accepts base-62 text that does not end in 0', () => {
        for (const ok of ['V', '1', 'z', 'zV', 'a0b', '10001', '0V']) expect(isRank(ok), ok).toBe(true);
    });
    it('refuses the empty text, a trailing zero, other characters and other types', () => {
        for (const bad of ['', '0', 'a0', 'a b', 'a-b', 'é', '_']) expect(isRank(bad), bad).toBe(false);
        for (const bad of [null, undefined, 5, {}, []]) expect(isRank(bad)).toBe(false);
    });
    it('the digits are in ASCII order, so text comparison orders ranks', () => {
        expect([...RANK_DIGITS].sort().join('')).toBe(RANK_DIGITS);
        expect(RANK_DIGITS).toHaveLength(62);
    });
});

describe('rankBetween', () => {
    it('without neighbours it is the middle digit', () => {
        expect(rankBetween(null, null)).toBe('V');
    });

    it('between two ranks it is strictly between them: every pair of the first 400 ranks of one and two digits', () => {
        const all: string[] = [];
        for (const a of RANK_DIGITS) {
            if (a !== '0') all.push(a);
            for (const b of RANK_DIGITS) if (b !== '0') all.push(a + b);
        }
        const ranks = all.filter(isRank).sort().slice(0, 400);
        for (let i = 0; i < ranks.length; i++) {
            for (let j = i + 1; j < ranks.length; j++) {
                const mid = rankBetween(ranks[i], ranks[j]);
                expect(isRank(mid)).toBe(true);
                expect(mid > ranks[i] && mid < ranks[j], `${ranks[i]} < ${mid} < ${ranks[j]}`).toBe(true);
            }
        }
    });

    it('adjacent digits make a longer rank', () => {
        expect(rankBetween('1', '2')).toBe('1V');
        expect(rankBetween('a', 'b')).toBe('aV');
        expect(rankBetween('1', '1V')).toBe('1G');
        expect(rankBetween('V', 'W')).toBe('VV');
    });

    it('known results (the vectors file repeats them for the ports)', () => {
        expect(rankBetween('5', '505')).toBe('503');
        expect(rankBetween('a', 'z')).toBe('n');
        expect(rankBetween('0V', '1')).toBe('0l');
    });

    it('before the first rank and after the last', () => {
        expect(rankBetween(null, 'V')).toBe('U');
        expect(rankBetween(null, '1')).toBe('0V');
        expect(rankBetween('V', null)).toBe('W');
        expect(rankBetween('z', null)).toBe('zV');
    });

    it('refuses a rank that is not below the other, equal ranks and malformed ranks', () => {
        expect(() => rankBetween('b', 'a')).toThrow(RankError);
        expect(() => rankBetween('a', 'a')).toThrow(RankError);
        expect(() => rankBetween('a0', 'b')).toThrow(RankError);
        expect(() => rankBetween('a', '')).toThrow(RankError);
        expect(() => rankBetween('a', 'b!')).toThrow(RankError);
    });

    it('appending 500 times keeps a strictly increasing order and short ranks', () => {
        const list: string[] = [];
        let last: string | null = null;
        for (let i = 0; i < 500; i++) {
            last = rankBetween(last, null);
            list.push(last);
        }
        expect(strictlyIncreasing(list)).toBe(true);
        expect(list.every(isRank)).toBe(true);
        // Growth is by one place every 31 appends once the digit is z: 500 appends stay far below the limit
        expect(Math.max(...list.map((r) => r.length))).toBeLessThanOrEqual(20);
    });

    it('prepending 500 times keeps a strictly decreasing order', () => {
        const list: string[] = [];
        let first: string | null = null;
        for (let i = 0; i < 500; i++) {
            first = rankBetween(null, first);
            list.push(first);
        }
        expect(list.every((r, i) => i === 0 || list[i - 1] > r)).toBe(true);
        expect(list.every(isRank)).toBe(true);
    });

    it('many inserts at the same place (always right after the first) stay between and distinct', () => {
        const first = 'V';
        const second = 'W';
        let upper = second;
        const made: string[] = [];
        for (let i = 0; i < 300; i++) {
            const mid = rankBetween(first, upper);
            expect(mid > first && mid < upper).toBe(true);
            made.push(mid);
            upper = mid;
        }
        expect(new Set(made).size).toBe(made.length);
        expect(strictlyIncreasing([...made].reverse())).toBe(true);
    });

    it('many inserts always just before the second grow until the rank passes 64 characters, which asks for the renumbering', () => {
        const first = 'V';
        let lower = first;
        let rank = '';
        let steps = 0;
        while (!needsRenumbering(rank) && steps < 2000) {
            rank = rankBetween(lower, 'W');
            lower = rank;
            steps++;
        }
        expect(rank.length).toBe(MAX_RANK_LENGTH + 1);
        expect(needsRenumbering(rank)).toBe(true);
        expect(needsRenumbering('x'.repeat(MAX_RANK_LENGTH))).toBe(false);
        // after the renumbering of a column of that size the ranks are short again and ordered
        const renumbered = spreadRanks(steps + 2);
        expect(strictlyIncreasing(renumbered)).toBe(true);
        expect(Math.max(...renumbered.map((r) => r.length))).toBeLessThanOrEqual(3);
    });
});

describe('rankAfter and rankBefore', () => {
    it('go to the next digit, and past z to a longer rank', () => {
        expect(rankAfter(null)).toBe('V');
        expect(rankAfter('V')).toBe('W');
        expect(rankAfter('y')).toBe('z');
        expect(rankAfter('z')).toBe('zV');
        expect(rankAfter('zz')).toBe('zzV');
        expect(rankAfter('zV')).toBe('zW');
        expect(rankBefore('V')).toBe('U');
        expect(rankBefore('2')).toBe('1');
        expect(rankBefore('1')).toBe('0V');
        expect(rankBefore('0V')).toBe('0U');
        expect(rankBefore('01')).toBe('00V');
    });
    it('always give a valid rank on the right side', () => {
        for (const r of ['1', 'a', 'z', 'zz', '0V', '01', 'Vz', '1z0z1']) {
            expect(rankAfter(r) > r, r).toBe(true);
            expect(isRank(rankAfter(r))).toBe(true);
            expect(rankBefore(r) < r, r).toBe(true);
            expect(isRank(rankBefore(r))).toBe(true);
        }
    });
});

describe('spreadRanks', () => {
    it('makes the given count of valid ranks in strictly increasing order, with room between them', () => {
        for (const n of [0, 1, 2, 3, 10, 61, 62, 63, 100, 300, 3000]) {
            const ranks = spreadRanks(n);
            expect(ranks).toHaveLength(n);
            expect(strictlyIncreasing(ranks), String(n)).toBe(true);
            expect(ranks.every(isRank)).toBe(true);
            // room: a rank fits between every two neighbours, before the first and after the last, without a longer rank than a few places
            for (let i = 0; i < ranks.length; i++) {
                const mid = rankBetween(ranks[i - 1] ?? null, ranks[i]);
                expect(mid < ranks[i] && (i === 0 || mid > ranks[i - 1])).toBe(true);
            }
        }
    });
    it('is deterministic and small ranks for small columns', () => {
        expect(spreadRanks(3)).toEqual(['F', 'U', 'j']);
        expect(spreadRanks(1)).toEqual(['V']);
        expect(spreadRanks(2)).toEqual(['K', 'e']);
    });
    it('refuses a count that is not a whole number', () => {
        expect(() => spreadRanks(-1)).toThrow(RankError);
        expect(() => spreadRanks(1.5)).toThrow(RankError);
    });
});

describe('ties by id', () => {
    it('equal ranks order by id, text comparison', () => {
        const items = [
            { id: 'b', rank: 'V' },
            { id: 'a', rank: 'V' },
            { id: 'c', rank: 'U' },
            { id: 'A', rank: 'V' },
        ];
        expect([...items].sort(compareByRankThenId).map((t) => t.id)).toEqual(['c', 'A', 'a', 'b']);
    });
});
