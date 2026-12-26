/**
 * Ranks: fractional indexes that order the tasks of a status column. A rank is a non-empty text of base-62 digits
 * (`0-9A-Za-z`, in ASCII order, so plain text comparison orders them) read as the fraction `0.d1d2d3...`; it never ends
 * in `0` (a trailing zero changes nothing). `rankBetween` makes a rank strictly between two others, so a move writes
 * one row. Everything here is deterministic (no randomness, no clock), so the Python and .NET ports match byte for byte.
 */

export const RANK_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = RANK_DIGITS.length;
/** A rank longer than this makes the column renumber (section 4). */
export const MAX_RANK_LENGTH = 64;

export class RankError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RankError';
    }
}

const digit = (c: string): number => RANK_DIGITS.indexOf(c);

/** True for a well-formed rank: base-62 digits, not empty, not ending in `0`. */
export function isRank(value: unknown): value is string {
    if (typeof value !== 'string' || value.length === 0 || value.endsWith('0')) return false;
    for (const c of value) if (digit(c) < 0) return false;
    return true;
}

/** Text comparison by code unit, the order of the ranks (and of a binary collation in a database). */
export function compareRanks(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/** The order of a column: by rank, ties by id. */
export function compareByRankThenId(a: { rank: string; id: string }, b: { rank: string; id: string }): number {
    return compareRanks(a.rank, b.rank) || compareRanks(a.id, b.id);
}

/**
 * A rank strictly between `a` and `b` (`a` < `b`); `a` null: before everything, `b` null: after everything. Both null: the
 * middle of the range. Throws {@link RankError} when `a` is not below `b` or a rank is malformed.
 */
export function rankBetween(a: string | null, b: string | null): string {
    if (a !== null && !isRank(a)) throw new RankError(`not a rank: ${a}`);
    if (b !== null && !isRank(b)) throw new RankError(`not a rank: ${b}`);
    if (a !== null && b !== null && a >= b) throw new RankError(`${a} is not below ${b}`);
    if (a === null && b === null) return RANK_DIGITS[Math.floor(BASE / 2)];
    if (a === null) return rankBefore(b as string);
    if (b === null) return rankAfter(a);
    return midpoint(a, b);
}

/** The next rank after the last one: the first digit goes up, or `z` and the next place (it grows by one place every 31 appends at most). */
export function rankAfter(a: string | null): string {
    if (a === null) return RANK_DIGITS[Math.floor(BASE / 2)];
    if (!isRank(a)) throw new RankError(`not a rank: ${a}`);
    return after(a);
}

function after(a: string): string {
    if (a === '') return RANK_DIGITS[Math.floor(BASE / 2)];
    const d = digit(a[0]);
    if (d < BASE - 1) return RANK_DIGITS[d + 1];
    return RANK_DIGITS[BASE - 1] + after(a.slice(1));
}

/** A rank below `b` (the first of a column). */
export function rankBefore(b: string): string {
    if (!isRank(b)) throw new RankError(`not a rank: ${b}`);
    return before(b);
}

function before(b: string): string {
    const d = digit(b[0]);
    if (d > 1) return RANK_DIGITS[d - 1];
    // `1...`: `0` and a middle digit sits below it; `0...`: the first digit stays and the rest goes down
    if (d === 1) return RANK_DIGITS[0] + RANK_DIGITS[Math.floor(BASE / 2)];
    return RANK_DIGITS[0] + before(b.slice(1));
}

/** The midpoint of `a` and `b` as fractions (`a` may be empty: zero; `b` null: one). Integer arithmetic only, the middle digit rounds up. */
function midpoint(a: string, b: string | null): string {
    if (b !== null) {
        // The common prefix stays; compare what follows (a missing digit of `a` is a zero)
        let n = 0;
        while ((a[n] ?? RANK_DIGITS[0]) === b[n]) n++;
        if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
    }
    const da = a ? digit(a[0]) : 0;
    const db = b !== null ? digit(b[0]) : BASE;
    if (db - da > 1) return RANK_DIGITS[Math.floor((da + db + 1) / 2)];
    if (b !== null && b.length > 1) return b.slice(0, 1);
    return RANK_DIGITS[da] + midpoint(a.slice(1), null);
}

/** True when a rank must trigger the renumbering of its column. */
export const needsRenumbering = (rank: string): boolean => rank.length > MAX_RANK_LENGTH;

/**
 * `count` ranks in order, evenly spread over the range, as many places as it takes to leave room for inserts between them
 * (about three times the count). The renumbering of a column assigns these in the column's order.
 */
export function spreadRanks(count: number): string[] {
    if (!Number.isInteger(count) || count < 0) throw new RankError('count must be a whole number');
    if (count === 0) return [];
    let places = 1;
    let range = BigInt(BASE);
    const wanted = BigInt(count + 1) * 3n;
    while (range < wanted) {
        places++;
        range *= BigInt(BASE);
    }
    const step = range / BigInt(count + 1);
    const out: string[] = [];
    for (let i = 1; i <= count; i++) {
        let v = step * BigInt(i);
        let text = '';
        for (let p = 0; p < places; p++) {
            text = RANK_DIGITS[Number(v % BigInt(BASE))] + text;
            v /= BigInt(BASE);
        }
        out.push(text.replace(/0+$/, ''));
    }
    return out;
}
