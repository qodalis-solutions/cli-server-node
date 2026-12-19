/**
 * Chart data computed on the server (contract section 7): bucketing in the run's time zone, aggregation, split,
 * top-N and "Other", percent. Everything that draws a chart (Console, terminal, exporters) uses these numbers.
 */
import type { Aggregate, ColumnType, ReportChart, ReportChartData, ReportColumn } from './model';
import { bucketStart, nextBucket, parseInstant, type TimeBucket } from './time';

export interface ChartDataset {
    columns: Pick<ReportColumn, 'key' | 'label' | 'type'>[];
    rows: unknown[][];
    truncated?: boolean;
}

export const OTHER_LABEL = 'Other';
export const EMPTY_LABEL = '(empty)';
/** At most this many buckets on a filled time axis. */
export const MAX_BUCKETS = 10_000;
const SPLIT_LIMIT = 8;

/** A number from a cell (numbers and numeric text), else undefined. */
export function toNumber(v: unknown): number | undefined {
    if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
    }
    if (typeof v === 'boolean') return v ? 1 : 0;
    return undefined;
}

/** Aggregates numbers; count counts the non-null values; no values: undefined. */
export function aggregate(values: number[], kind: Aggregate | 'first' | 'last'): number | undefined {
    if (values.length === 0) return undefined;
    switch (kind) {
        case 'count':
            return values.length;
        case 'avg':
            return values.reduce((a, b) => a + b, 0) / values.length;
        case 'min':
            return values.reduce((a, b) => (b < a ? b : a));
        case 'max':
            return values.reduce((a, b) => (b > a ? b : a));
        case 'first':
            return values[0];
        case 'last':
            return values[values.length - 1];
        default:
            return values.reduce((a, b) => a + b, 0);
    }
}

interface Point {
    x: string | number;
    xs: number; // sort key (instant or number); NaN for categories
    split: string;
    values: Map<number, number[]>; // series index -> numeric values (count: non-null)
}

const isDateType = (t: ColumnType | undefined) => t === 'date' || t === 'datetime';

/**
 * Computes the data of one chart block from a dataset. `range` (ISO instants, `to` exclusive) is the report's date
 * range: with a bucket, empty buckets of the range are filled (null for lines, 0 for bars).
 */
export function computeChartData(chart: ReportChart, dataset: ChartDataset, timeZone: string, range?: { from: string; to: string }): ReportChartData {
    const keys = dataset.columns.map((c) => c.key);
    const idx = (key: string) => keys.indexOf(key);
    const xi = idx(chart.x);
    const splitIdx = chart.splitBy ? idx(chart.splitBy) : -1;
    const seriesDefs = chart.series;
    const seriesIdx = seriesDefs.map((s) => idx(s.column));
    const xType: ReportChartData['xType'] = chart.kind === 'scatter' ? 'number' : chart.bucket || isDateType(dataset.columns[xi]?.type) ? 'date' : 'category';
    const bucket = chart.kind === 'scatter' ? undefined : (chart.bucket as TimeBucket | undefined);
    const effKind = (i: number): 'bar' | 'line' => (chart.kind === 'combo' ? seriesDefs[i].kind ?? 'bar' : chart.kind === 'bar' ? 'bar' : 'line');
    const aggOf = (i: number): Aggregate => seriesDefs[i].aggregate ?? 'sum';
    const baseKeys = seriesDefs.map((s, i) => (seriesDefs.some((o, j) => j !== i && o.column === s.column) ? `${s.column}.${aggOf(i)}` : s.column));
    const labelOf = (i: number) => seriesDefs[i].label ?? dataset.columns[seriesIdx[i]]?.label ?? seriesDefs[i].column;
    let truncated = !!dataset.truncated;

    const out = (categories: (string | number)[], series: ReportChartData['series'], extra: Partial<ReportChartData> = {}): ReportChartData => ({
        kind: chart.kind,
        categories,
        xType,
        series,
        ...extra,
        ...(truncated ? { truncated: true } : {}),
    });

    if (xi < 0 || seriesIdx.some((i) => i < 0)) return out([], seriesDefs.map((s, i) => ({ key: baseKeys[i], label: labelOf(i), values: [], ...(chart.kind === 'combo' ? { kind: effKind(i), axis: s.axis ?? 'left' } : {}) })));

    // --- Scatter: one point per row, no aggregation ---
    if (chart.kind === 'scatter') {
        const pts: { x: number; split: string; ys: (number | undefined)[] }[] = [];
        for (const row of dataset.rows) {
            const x = toNumber(row[xi]);
            if (x === undefined) continue;
            pts.push({ x, split: splitIdx >= 0 ? splitLabel(row[splitIdx]) : '', ys: seriesIdx.map((i) => toNumber(row[i])) });
        }
        const categories = pts.map((p) => p.x);
        let splits = [''];
        if (splitIdx >= 0) splits = rankSplits(pts.map((p) => p.split), (v) => pts.filter((p) => p.split === v).reduce((a, p) => a + (p.ys[0] ?? 0), 0), (v) => v);
        const mapSplit = splitIdx >= 0 ? topSplit(splits, pts.map((p) => p.split)) : (s: string) => s;
        const series: ReportChartData['series'] = [];
        for (const sp of splits) {
            seriesDefs.forEach((s, i) => {
                const key = splitIdx >= 0 ? `${baseKeys[i]}:${sp}` : baseKeys[i];
                const label = splitIdx >= 0 ? (seriesDefs.length > 1 ? `${sp} · ${labelOf(i)}` : sp) : labelOf(i);
                series.push({ key, label, values: pts.map((p) => (mapSplit(p.split) === sp ? p.ys[i] ?? null : null)) });
            });
        }
        return out(categories, series);
    }

    // --- Group the rows into points (x bucket or category) per split ---
    const splitOf = (row: unknown[]) => (splitIdx >= 0 ? splitLabel(row[splitIdx]) : '');
    const xOf = (row: unknown[]): { x: string | number; xs: number } | undefined => {
        const v = row[xi];
        if (xType === 'date') {
            const ms = parseInstant(v, timeZone);
            if (ms === undefined) return undefined;
            const start = bucket ? bucketStart(ms, bucket, timeZone) : ms;
            return { x: new Date(start).toISOString(), xs: start };
        }
        if (v === null || v === undefined || v === '') return { x: EMPTY_LABEL, xs: NaN };
        const n = typeof v === 'number' ? v : undefined;
        return { x: n !== undefined ? n : String(v), xs: NaN };
    };

    interface Cell {
        x: string | number;
        xs: number;
        split: string;
        values: number[][];
    }
    const build = (xMap: (x: string | number) => string | number, splitMap: (s: string) => string): Cell[] => {
        const cells = new Map<string, Cell>();
        for (const row of dataset.rows) {
            const xv = xOf(row);
            if (!xv) continue;
            const x = xType === 'date' ? xv.x : xMap(xv.x);
            const split = splitMap(splitOf(row));
            const k = `${typeof x}:${x}\u0000${split}`;
            let c = cells.get(k);
            if (!c) {
                c = { x, xs: xType === 'date' ? xv.xs : NaN, split, values: seriesDefs.map(() => []) };
                cells.set(k, c);
            }
            seriesIdx.forEach((si, i) => {
                const raw = row[si];
                if (aggOf(i) === 'count') {
                    if (raw !== null && raw !== undefined) c!.values[i].push(1);
                } else {
                    const n = toNumber(raw);
                    if (n !== undefined) c!.values[i].push(n);
                }
            });
        }
        return [...cells.values()];
    };
    const value = (c: Cell | undefined, i: number): number | undefined => (c ? aggregate(c.values[i], aggOf(i)) : undefined);

    // Top N categories (bar, donut) by the first series, the rest as Other
    let xMap = (x: string | number): string | number => x;
    let orderedByValue: (string | number)[] | undefined;
    if (chart.limit !== undefined && xType !== 'date' && (chart.kind === 'bar' || chart.kind === 'donut' || chart.kind === 'combo')) {
        const per = new Map<string | number, number>();
        const order: (string | number)[] = [];
        for (const c of build((x) => x, (s) => s)) {
            if (!per.has(c.x)) {
                per.set(c.x, 0);
                order.push(c.x);
            }
            per.set(c.x, (per.get(c.x) ?? 0) + (value(c, 0) ?? 0));
        }
        const ranked = order.map((x, n) => ({ x, n, v: per.get(x)! })).sort((a, b) => b.v - a.v || a.n - b.n);
        if (ranked.length > chart.limit) {
            const keep = new Set(ranked.slice(0, chart.limit).map((r) => r.x));
            xMap = (x) => (keep.has(x) ? x : OTHER_LABEL);
            orderedByValue = [...ranked.slice(0, chart.limit).map((r) => r.x), OTHER_LABEL];
        } else orderedByValue = ranked.map((r) => r.x);
    }

    // Split: top 8 by total, the rest as Other
    let splitMap = (s: string) => s;
    let splits = [''];
    if (splitIdx >= 0) {
        const first = build(xMap, (s) => s);
        const totals = new Map<string, number>();
        const order: string[] = [];
        for (const c of first) {
            if (!totals.has(c.split)) {
                totals.set(c.split, 0);
                order.push(c.split);
            }
            totals.set(c.split, totals.get(c.split)! + seriesDefs.reduce((a, _s, i) => a + (value(c, i) ?? 0), 0));
        }
        const ranked = order.map((s, n) => ({ s, n, v: totals.get(s)! })).sort((a, b) => b.v - a.v || a.n - b.n);
        const keep = ranked.slice(0, SPLIT_LIMIT).map((r) => r.s);
        splits = keep;
        if (ranked.length > SPLIT_LIMIT) {
            const set = new Set(keep);
            splitMap = (s) => (set.has(s) ? s : OTHER_LABEL);
            splits = [...keep, OTHER_LABEL];
        }
    }

    const cells = build(xMap, splitMap);
    const lookup = new Map<string, Cell>();
    for (const c of cells) lookup.set(`${typeof c.x}:${c.x}\u0000${c.split}`, c);

    // Categories
    let categories: (string | number)[];
    if (xType === 'date') {
        const starts = [...new Set(cells.map((c) => c.xs))].sort((a, b) => a - b);
        if (bucket) {
            let lo = starts[0];
            let hi = starts[starts.length - 1];
            if (range) {
                const from = parseInstant(range.from, timeZone);
                const to = parseInstant(range.to, timeZone);
                if (from !== undefined && to !== undefined && to > from) {
                    lo = lo === undefined ? bucketStart(from, bucket, timeZone) : Math.min(lo, bucketStart(from, bucket, timeZone));
                    const last = bucketStart(to - 1, bucket, timeZone);
                    hi = hi === undefined ? last : Math.max(hi, last);
                }
            }
            categories = [];
            if (lo !== undefined && hi !== undefined) {
                for (let t = lo; t <= hi; t = nextBucket(t, bucket, timeZone)) {
                    if (categories.length >= MAX_BUCKETS) {
                        truncated = true;
                        break;
                    }
                    categories.push(new Date(t).toISOString());
                }
            }
        } else categories = starts.map((t) => new Date(t).toISOString());
    } else if (orderedByValue) {
        categories = orderedByValue.filter((x) => lookup.size === 0 || cells.some((c) => c.x === x));
    } else {
        categories = [];
        const seen = new Set<string>();
        for (const c of cells) {
            const k = `${typeof c.x}:${c.x}`;
            if (!seen.has(k)) {
                seen.add(k);
                categories.push(c.x);
            }
        }
    }

    // Series
    const series: ReportChartData['series'] = [];
    const empty = (i: number): number | null => (effKind(i) === 'bar' || chart.kind === 'donut' ? 0 : null);
    seriesDefs.forEach((s, i) => {
        for (const sp of splits) {
            const values = categories.map((cat) => value(lookup.get(`${typeof cat}:${cat}\u0000${sp}`), i) ?? empty(i));
            const key = splitIdx >= 0 ? `${baseKeys[i]}:${sp}` : baseKeys[i];
            const label = splitIdx >= 0 ? (seriesDefs.length > 1 ? `${sp} · ${labelOf(i)}` : sp) : labelOf(i);
            series.push({ key, label, values, ...(chart.kind === 'combo' ? { kind: effKind(i), axis: s.axis ?? 'left' } : {}) });
        }
    });

    if (chart.kind === 'donut') {
        const raw = series[0]?.values ?? [];
        const total = raw.reduce<number>((a, v) => a + (v ?? 0), 0);
        if (chart.percent && total !== 0) series[0].values = raw.map((v) => (v === null ? null : (v * 100) / total));
        return out(categories, series, { total });
    }
    if (chart.percent && (chart.kind === 'bar' || chart.kind === 'area')) {
        const sums = categories.map((_c, n) => series.reduce((a, s) => a + (s.values[n] ?? 0), 0));
        for (const s of series) s.values = s.values.map((v, n) => (v === null || sums[n] === 0 ? v : (v * 100) / sums[n]));
    }
    return out(categories, series);
}

function splitLabel(v: unknown): string {
    return v === null || v === undefined || v === '' ? EMPTY_LABEL : String(v);
}

/** Split values by descending total (ties: first appearance), at most the top 8, the rest folded into Other (last). */
function rankSplits(all: string[], total: (v: string) => number, _label: (v: string) => string): string[] {
    const order = [...new Set(all)];
    const ranked = order.map((s, n) => ({ s, n, v: total(s) })).sort((a, b) => b.v - a.v || a.n - b.n);
    const keep = ranked.slice(0, SPLIT_LIMIT).map((r) => r.s);
    return ranked.length > SPLIT_LIMIT ? [...keep, OTHER_LABEL] : keep;
}

function topSplit(splits: string[], all: string[]): (s: string) => string {
    if (!splits.includes(OTHER_LABEL) || new Set(all).size <= splits.length - 1) return (s) => s;
    const keep = new Set(splits);
    return (s) => (keep.has(s) ? s : OTHER_LABEL);
}
