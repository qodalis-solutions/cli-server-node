/**
 * Timing helper of the data explorer policy tests (shared approach with the Python and .NET ports).
 *
 * The policy checks must be linear in the length of the text. An absolute millisecond bound fails on a loaded machine though
 * the code is linear, so the tests compare the time at n with the time at 4n instead: a linear check takes about 4 times as
 * long, a quadratic one about 16 times, and a busy machine stretches both. Each time is the MINIMUM of several runs (a load
 * spike only ever makes a run slower, so the minimum is the most faithful), a size whose time is below a floor is grown until
 * it is measurable, and a failing comparison is measured once more before it fails. One generous absolute bound guards a hang.
 */
import { describe, expect, it } from 'vitest';

/** A hang guard, not a speed bound: a call that takes this long is stuck, however slow the machine. */
export const HANG_GUARD_MS = 10_000;
/** The bound of a call that is not measured against another: only a hang exceeds it, however slow the machine. */
export const COMPLETE_GUARD_MS = 60_000;
/** The most the time at 4n may be over the time at n (linear: about 4, quadratic: about 16). */
export const RATIO_LIMIT = 9;
/** A time below this is noise: the size is grown until the small run takes at least this long. */
export const FLOOR_MS = 2;
const SMALL_RUNS = 5;
const LARGE_RUNS = 3;
const EXTRA_RUNS = 4;

const timeOf = (call: () => unknown): number => {
    const start = performance.now();
    call();
    return performance.now() - start;
};

/** The fastest of at least `min` runs; more runs (up to `min + EXTRA_RUNS`) while two successive minima differ by over 10%. */
function fastest(call: () => unknown, min: number): number {
    let best = Infinity;
    let previous = Infinity;
    for (let run = 1; run <= min + EXTRA_RUNS; run++) {
        previous = best;
        best = Math.min(best, timeOf(call));
        if (run >= min && best >= previous * 0.9 && previous >= best) break;
    }
    return best;
}

export interface Measurement {
    /** The size of the small input; the large one is 4 times as long. */
    n: number;
    smallMs: number;
    largeMs: number;
    /** The small run stayed under the floor even at the biggest size: only the hang guard applies. */
    belowFloor: boolean;
}

/** Measure `build(n)` (the call on an input of n characters) at n and 4n, with 4n at most `maxN`. */
export function measure(build: (n: number) => () => unknown, maxN = 100_000, extraRuns = 0): Measurement {
    const cap = Math.floor(maxN / 4);
    // Not smaller than an eighth of the bound: the cost of some checks steps up between 6,000 and 12,000 characters (a cheaper
    // shape of the same work), and a comparison that straddles the step reads as a ratio of 30 without any check being quadratic
    let n = Math.max(1_000, Math.floor(maxN / 8));
    build(n)(); // warm the code up so the first size is not charged for compiling it
    while (n * 2 <= cap && timeOf(build(n)) < FLOOR_MS) n *= 2;
    const smallCall = build(n);
    smallCall();
    const smallMs = fastest(smallCall, SMALL_RUNS + extraRuns);
    const largeMs = fastest(build(n * 4), LARGE_RUNS + extraRuns);
    return { n, smallMs, largeMs, belowFloor: smallMs < FLOOR_MS };
}

/** `undefined` when the call is linear, else the reason it is not. Measured once more before a failure is reported. */
export function checkLinear(label: string, build: (n: number) => () => unknown, maxN = 100_000): string | undefined {
    let message: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
        // The second measurement takes many more runs of each size: a spike that covered every run of the first is unlikely to cover these
        const m = measure(build, maxN, attempt * 8);
        if (m.largeMs >= HANG_GUARD_MS) {
            message = `${label}: ${m.largeMs.toFixed(0)} ms at ${m.n * 4} characters (hang guard ${HANG_GUARD_MS} ms)`;
        } else if (!m.belowFloor && m.largeMs > RATIO_LIMIT * m.smallMs) {
            message = `${label}: not linear: ${m.smallMs.toFixed(1)} ms at ${m.n} characters, ${m.largeMs.toFixed(1)} ms at ${m.n * 4}`;
        } else {
            return undefined;
        }
    }
    return message;
}

/** Fails the test when `build(n)`'s call does not grow linearly with n. */
export function expectLinear(label: string, build: (n: number) => () => unknown, maxN = 100_000): void {
    if (completing()) {
        build(maxN)(); // completion variant: the call at the largest size returns (the test timeout guards a hang)
        return;
    }
    expect(checkLinear(label, build, maxN)).toBeUndefined();
}

/** Fails the test when one call takes the hang-guard time (for calls that are not a function of a size). */
export function expectNoHang(label: string, call: () => unknown): void {
    const ms = timeOf(call);
    // Generous enough for any runner: only a hang fails it
    expect(ms, `${label}: ${ms.toFixed(0)} ms`).toBeLessThan(COMPLETE_GUARD_MS);
}

/**
 * Wall-clock tests cannot be trusted on a loaded shared runner: they run only outside CI, unless DX_TIMING=1 is set.
 * In CI the same cases run as "(completes)" variants: each call runs once at the largest size under a generous
 * timeout, which only a hang can fail.
 */
export const TIMING_ON = !process.env.CI || process.env.DX_TIMING === '1';
const COMPLETES = ' (completes)';
/** Timeout of every test of a timing suite and of its completion variant. */
export const SUITE_TIMEOUT_MS = 60_000;

const completing = (): boolean => (expect.getState().currentTestName ?? '').includes(COMPLETES);

/** A suite whose tests call `expectLinear`: timing cases outside CI, completion cases (skipped otherwise) in CI. */
export function describeTiming(name: string, body: () => void): void {
    describe.skipIf(!TIMING_ON)(name, { timeout: SUITE_TIMEOUT_MS }, body);
    describe.skipIf(TIMING_ON)(name + COMPLETES, { timeout: SUITE_TIMEOUT_MS }, body);
}

/** A single test with a wall-clock bound: runs outside CI (unless DX_TIMING=1); in CI it is skipped and the test needs its own completion case. */
export const itTiming = (name: string, body: () => void): void => {
    it.skipIf(!TIMING_ON)(name, { timeout: SUITE_TIMEOUT_MS }, body);
};
