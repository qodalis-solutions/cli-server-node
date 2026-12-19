/** Axis scales: `niceScale` is a port of the Console kit's chartUtils (`kit/src/components/charts/chartUtils.ts`), so ticks match. */

/** A round axis maximum at or above `value`, with its ticks (0 and 1-4 more); `integer` keeps whole steps (counts). */
export function niceScale(value: number, integer = false): { max: number; ticks: number[] } {
    if (!(value > 0)) return { max: 1, ticks: [0, 1] };
    const magnitude = 10 ** Math.floor(Math.log10(value));
    const step =
        [0.2, 0.25, 0.5, 1, 2, 2.5, 5, 10]
            .map((m) => m * magnitude)
            .filter((s) => !integer || Number.isInteger(s))
            .find((s) => value / s <= 4) ?? magnitude * 10;
    const max = Math.ceil(value / step) * step;
    const ticks: number[] = [];
    for (let tick = 0; tick <= max + step / 2; tick += step) ticks.push(Number(tick.toPrecision(12)));
    return { max, ticks };
}

/** A scale over `[min, max]`: from 0 for non-negative data (like `niceScale`), else steps that cover both ends. */
export function niceRange(min: number, max: number, integer = false): { min: number; max: number; ticks: number[] } {
    if (!(min < 0)) {
        const s = niceScale(max, integer);
        return { min: 0, max: s.max, ticks: s.ticks };
    }
    const base = niceScale(Math.max(Math.abs(min), max > 0 ? max : 0), integer);
    const step = base.ticks[1] - base.ticks[0];
    const lo = Number((Math.floor(min / step) * step).toPrecision(12));
    let hi = Number((Math.ceil(max / step) * step).toPrecision(12));
    if (hi <= lo) hi = lo + step;
    const ticks: number[] = [];
    for (let t = lo; t <= hi + step / 2; t += step) ticks.push(Number(t.toPrecision(12)) + 0);
    return { min: lo, max: hi, ticks };
}

/** About `count` evenly spread tick positions over `length` columns, always including the last. */
export function spreadTicks(length: number, count: number): number[] {
    if (length <= 0) return [];
    const step = Math.max(1, Math.ceil(length / count));
    const ticks: number[] = [];
    for (let i = length - 1; i >= 0; i -= step) ticks.unshift(i);
    return ticks;
}
