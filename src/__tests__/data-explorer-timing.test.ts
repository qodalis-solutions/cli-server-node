/** Proof that the timing helper detects a real regression: a quadratic call fails it, a linear one passes. */
import { describe, expect, it } from 'vitest';
import { checkLinear, TIMING_ON } from './data-explorer-timing';

let sink = 0;

// Wall-clock self-tests: outside CI only (DX_TIMING=1 runs them in CI)
describe.skipIf(!TIMING_ON)('the timing helper of the data explorer policy tests', () => {
    it('fails a quadratic call', { timeout: 60_000 }, () => {
        const quadratic = (n: number) => () => {
            let s = 0;
            for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) s += (i ^ j) & 1;
            sink += s;
        };
        expect(checkLinear('quadratic', quadratic, 16_000)).toMatch(/not linear/);
    });

    it('passes a linear call', () => {
        const linear = (n: number) => () => {
            let s = 0;
            for (let i = 0; i < n * 40; i++) s += i & 1;
            sink += s;
        };
        expect(checkLinear('linear', linear, 16_000)).toBeUndefined();
    });

    it('passes a call too fast to measure by the hang guard alone', () => {
        expect(checkLinear('tiny', () => () => undefined)).toBeUndefined();
    });
});
