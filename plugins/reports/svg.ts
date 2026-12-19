/**
 * Server-side chart drawing: `ReportChartData` to an SVG string (line, area, bar incl. stacked and horizontal, donut,
 * scatter, combo) with axes on nice ticks, a legend and the light palette of the Console. Text is escaped and the
 * image has no external reference (the `xmlns` of a standalone file is the only URL; the HTML export strips it).
 */
import { compactNumber, formatValue } from './format';
import type { ColumnFormat, ReportChartData } from './model';
import { niceRange, spreadTicks } from './scale';
import { localParts } from './time';

export interface ChartSvgOptions {
    width: number;
    height: number;
    title?: string;
    /** Format of the left axis (and the donut values). */
    format?: ColumnFormat;
    /** Format of the right axis of a combo chart. */
    format2?: ColumnFormat;
    /** `ReportChartData` does not carry these chart options: pass them from the chart definition. */
    stacked?: boolean;
    horizontal?: boolean;
    percent?: boolean;
    /** Zone of the date labels (default UTC). */
    timeZone?: string;
}

/** The Console's light palette (the solid tones of its tag colors: indigo, sky, emerald, amber, violet, pink, cyan, orange, lime). */
export const PALETTE = ['#4338ca', '#0369a1', '#047857', '#b45309', '#6d28d9', '#be185d', '#0e7490', '#c2410c', '#4d7c0f'];
export const OTHER_COLOR = '#9ca3af';
const GRID = '#e5e7eb';
const TEXT = '#374151';
const MUTED = '#6b7280';

export function escapeXml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const n2 = (n: number) => String(Math.round(n * 100) / 100);

function color(data: ReportChartData, i: number): string {
    const s = data.series[i];
    return data.kind === 'donut' ? '' : s.label === 'Other' ? OTHER_COLOR : PALETTE[i % PALETTE.length];
}

function categoryLabels(data: ReportChartData, timeZone: string): string[] {
    if (data.xType !== 'date') return data.categories.map((c) => (typeof c === 'number' ? compactNumber(c) : c));
    const count = data.categories.length;
    const parts = data.categories.map((c) => localParts(Date.parse(String(c)), timeZone));
    const pad = (n: number) => String(n).padStart(2, '0');
    const midnight = parts.every((p) => p.hour === 0 && p.minute === 0);
    const gaps = data.categories.slice(1).map((c, i) => Date.parse(String(c)) - Date.parse(String(data.categories[i])));
    const monthly = midnight && count >= 2 && parts.every((p) => p.day === 1) && gaps.every((g) => g >= 27 * 86_400_000);
    return parts.map((p) => (monthly ? `${p.year}-${pad(p.month)}` : midnight ? `${p.year}-${pad(p.month)}-${pad(p.day)}` : `${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`));
}

class Canvas {
    parts: string[] = [];
    add(s: string): void {
        this.parts.push(s);
    }
    text(x: number, y: number, s: string, o: { anchor?: string; size?: number; fill?: string; weight?: string } = {}): void {
        this.add(`<text x="${n2(x)}" y="${n2(y)}" font-size="${o.size ?? 11}" fill="${o.fill ?? MUTED}" text-anchor="${o.anchor ?? 'start'}"${o.weight ? ` font-weight="${o.weight}"` : ''}>${escapeXml(s)}</text>`);
    }
}

/** Renders the chart; a chart without data draws "No data". */
export function renderChartSvg(data: ReportChartData, options: ChartSvgOptions): string {
    const { width, height } = options;
    const tz = options.timeZone ?? 'UTC';
    const c = new Canvas();
    const empty = data.categories.length === 0 || data.series.length === 0;
    let top = 12;
    if (options.title) {
        c.text(12, 20, options.title, { size: 14, fill: TEXT, weight: '600' });
        top = 32;
    }
    // Legend (wrapped rows) under the title
    const showLegend = !empty && (data.series.length > 1 || data.kind === 'donut');
    if (showLegend) {
        const entries = data.kind === 'donut' ? data.categories.map((cat, i) => ({ label: String(cat), color: String(cat) === 'Other' ? OTHER_COLOR : PALETTE[i % PALETTE.length] })) : data.series.map((s, i) => ({ label: s.label, color: color(data, i) }));
        let x = 12;
        let y = top + 8;
        for (const e of entries) {
            const w = 22 + e.label.length * 6.2;
            if (x + w > width - 8 && x > 12) {
                x = 12;
                y += 16;
            }
            c.add(`<rect x="${n2(x)}" y="${n2(y - 8)}" width="10" height="10" rx="2" fill="${e.color}"/>`);
            c.text(x + 15, y + 1, e.label, { fill: TEXT });
            x += w;
        }
        top = y + 12;
    }
    if (empty) {
        c.text(width / 2, (height + top) / 2, 'No data', { anchor: 'middle', size: 13 });
    } else if (data.kind === 'donut') {
        drawDonut(c, data, options, top);
    } else if (data.kind === 'scatter') {
        drawXY(c, data, options, top, tz);
    } else {
        drawXY(c, data, options, top, tz);
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" role="img"${options.title ? ` aria-label="${escapeXml(options.title)}"` : ''}><rect width="${width}" height="${height}" fill="#ffffff"/>${c.parts.join('')}</svg>`;
}

function drawDonut(c: Canvas, data: ReportChartData, o: ChartSvgOptions, top: number): void {
    const values = (data.series[0]?.values ?? []).map((v) => (v !== null && v > 0 ? v : 0));
    const sum = values.reduce((a, b) => a + b, 0);
    const cx = o.width / 2;
    const cy = top + (o.height - top) / 2;
    const r = Math.max(10, Math.min(o.width, o.height - top) / 2 - 14);
    const inner = r * 0.62;
    if (sum <= 0) {
        c.text(cx, cy, 'No data', { anchor: 'middle', size: 13 });
        return;
    }
    let angle = -Math.PI / 2;
    values.forEach((v, i) => {
        if (v <= 0) return;
        const fill = String(data.categories[i]) === 'Other' ? OTHER_COLOR : PALETTE[i % PALETTE.length];
        const sweep = (v / sum) * Math.PI * 2;
        const title = `<title>${escapeXml(`${data.categories[i]}: ${formatValue(data.series[0].values[i], o.format)}`)}</title>`;
        if (sweep >= Math.PI * 2 - 1e-6) {
            c.add(`<path d="M${n2(cx - r)},${n2(cy)}A${n2(r)},${n2(r)} 0 1 1 ${n2(cx + r)},${n2(cy)}A${n2(r)},${n2(r)} 0 1 1 ${n2(cx - r)},${n2(cy)}ZM${n2(cx - inner)},${n2(cy)}A${n2(inner)},${n2(inner)} 0 1 0 ${n2(cx + inner)},${n2(cy)}A${n2(inner)},${n2(inner)} 0 1 0 ${n2(cx - inner)},${n2(cy)}Z" fill="${fill}" fill-rule="evenodd">${title}</path>`);
        } else {
            const a2 = angle + sweep;
            const large = sweep > Math.PI ? 1 : 0;
            const p = (rad: number, a: number) => `${n2(cx + rad * Math.cos(a))},${n2(cy + rad * Math.sin(a))}`;
            c.add(`<path d="M${p(r, angle)}A${n2(r)},${n2(r)} 0 ${large} 1 ${p(r, a2)}L${p(inner, a2)}A${n2(inner)},${n2(inner)} 0 ${large} 0 ${p(inner, angle)}Z" fill="${fill}" stroke="#ffffff" stroke-width="1">${title}</path>`);
        }
        angle += sweep;
    });
    const total = data.total ?? sum;
    c.text(cx, cy + 5, o.percent ? '100%' : formatValue(total, o.format), { anchor: 'middle', size: 16, fill: TEXT, weight: '600' });
}

interface Axis {
    min: number;
    max: number;
    ticks: number[];
}

function axisFor(values: (number | null)[][], integerHint: boolean, includeZero = true): Axis {
    const flat = values.flat().filter((v): v is number => v !== null && Number.isFinite(v));
    const min = includeZero ? Math.min(0, ...flat) : Math.min(...flat);
    const max = Math.max(0, ...flat);
    return niceRange(flat.length ? min : 0, flat.length ? max : 1, integerHint && flat.every(Number.isInteger));
}

function drawXY(c: Canvas, data: ReportChartData, o: ChartSvgOptions, top: number, tz: string): void {
    const horizontal = !!o.horizontal && data.kind === 'bar';
    const scatter = data.kind === 'scatter';
    const labels = scatter ? [] : categoryLabels(data, tz);
    const n = data.categories.length;
    const isBarKind = (i: number) => data.kind === 'bar' || (data.kind === 'combo' && data.series[i].kind !== 'line');
    const stacked = !!o.stacked && (data.kind === 'bar' || data.kind === 'area' || data.kind === 'combo');
    const rightIdx = data.series.map((s, i) => (data.kind === 'combo' && s.axis === 'right' ? i : -1)).filter((i) => i >= 0);
    const leftIdx = data.series.map((_s, i) => i).filter((i) => !rightIdx.includes(i));

    // Value axes: stacked totals for stacked series
    const stackedSums = (idx: number[]) =>
        Array.from({ length: n }, (_, k) => {
            let pos = 0;
            let neg = 0;
            for (const i of idx) {
                const v = data.series[i].values[k] ?? 0;
                if (v >= 0) pos += v;
                else neg += v;
            }
            return [pos, neg];
        });
    const axisOf = (idx: number[]): Axis => {
        if (!idx.length) return { min: 0, max: 1, ticks: [0, 1] };
        if (stacked) {
            const sums = stackedSums(idx);
            return axisFor([sums.map((s) => s[0]), sums.map((s) => s[1])], false);
        }
        return axisFor(idx.map((i) => data.series[i].values), false);
    };
    const left = axisOf(o.percent ? leftIdx : leftIdx);
    const right = axisOf(rightIdx);
    const fmtLeft = (v: number) => (o.format ? formatValue(v, o.format) : compactNumber(v));
    const fmtRight = (v: number) => (o.format2 ? formatValue(v, o.format2) : compactNumber(v));
    const widest = (a: Axis, f: (v: number) => string) => Math.max(...a.ticks.map((t) => f(t).length)) * 6.4 + 10;

    // Scatter x axis (numeric)
    const xs = scatter ? (data.categories as number[]) : [];
    const xAxis: Axis = scatter ? niceRange(Math.min(...xs, 0), Math.max(...xs, 1), false) : { min: 0, max: 1, ticks: [] };

    const bottom = 28;
    const leftPad = horizontal ? Math.max(...labels.map((l) => l.length)) * 6 + 12 : widest(left, fmtLeft);
    const rightPad = rightIdx.length ? widest(right, fmtRight) : 14;
    const x0 = Math.min(leftPad, o.width * 0.4);
    const x1 = o.width - rightPad;
    const y0 = top + 6;
    const y1 = o.height - bottom;
    const plotW = Math.max(10, x1 - x0);
    const plotH = Math.max(10, y1 - y0);

    const vy = (a: Axis, v: number) => y1 - ((v - a.min) / (a.max - a.min || 1)) * plotH;
    const vx = (a: Axis, v: number) => x0 + ((v - a.min) / (a.max - a.min || 1)) * plotW;
    const band = (k: number) => (horizontal ? plotH / n : plotW / n) * k;

    // Grid and value axis ticks
    if (horizontal) {
        for (const t of left.ticks) {
            const x = vx(left, t);
            c.add(`<line x1="${n2(x)}" y1="${n2(y0)}" x2="${n2(x)}" y2="${n2(y1)}" stroke="${GRID}" stroke-width="1"/>`);
            c.text(x, y1 + 14, fmtLeft(t), { anchor: 'middle' });
        }
        const step = spreadTicks(n, Math.max(2, Math.floor(plotH / 16)));
        for (const k of step) c.text(x0 - 6, y0 + band(k) + band(1) / 2 + 4, labels[k], { anchor: 'end' });
        c.add(`<line x1="${n2(x0)}" y1="${n2(y0)}" x2="${n2(x0)}" y2="${n2(y1)}" stroke="${MUTED}" stroke-width="1"/>`);
    } else {
        for (const t of left.ticks) {
            const y = vy(left, t);
            c.add(`<line x1="${n2(x0)}" y1="${n2(y)}" x2="${n2(x1)}" y2="${n2(y)}" stroke="${t === 0 ? MUTED : GRID}" stroke-width="1"/>`);
            c.text(x0 - 6, y + 4, fmtLeft(t), { anchor: 'end' });
        }
        if (rightIdx.length) for (const t of right.ticks) c.text(x1 + 6, vy(right, t) + 4, fmtRight(t), { anchor: 'start' });
        if (scatter) {
            for (const t of xAxis.ticks) c.text(vx(xAxis, t), y1 + 14, compactNumber(t), { anchor: 'middle' });
        } else {
            const barLike = data.series.some((_s, i) => isBarKind(i));
            const xPos = (k: number) => (barLike ? x0 + band(k) + band(1) / 2 : n === 1 ? x0 + plotW / 2 : x0 + (plotW * k) / (n - 1));
            for (const k of spreadTicks(n, Math.max(2, Math.floor(plotW / 64)))) c.text(xPos(k), y1 + 14, labels[k], { anchor: 'middle' });
        }
    }

    // Marks
    const barLike = data.series.some((_s, i) => isBarKind(i));
    const xPos = (k: number) => (scatter ? 0 : barLike ? x0 + band(k) + band(1) / 2 : n === 1 ? x0 + plotW / 2 : x0 + (plotW * k) / (n - 1));
    const barSeries = data.series.map((_s, i) => i).filter(isBarKind);
    const groupW = (horizontal ? plotH : plotW) / Math.max(n, 1);
    const slot = stacked ? groupW * 0.7 : (groupW * 0.7) / Math.max(barSeries.length, 1);
    const stackBase = { pos: new Array<number>(n).fill(0), neg: new Array<number>(n).fill(0) };
    const areaBase = new Array<number>(n).fill(0);

    data.series.forEach((s, i) => {
        const col = color(data, i);
        const axis = rightIdx.includes(i) ? right : left;
        const label = `${s.label}`;
        if (isBarKind(i)) {
            const order = barSeries.indexOf(i);
            s.values.forEach((v, k) => {
                if (v === null || v === 0) return;
                let a: number;
                let b: number;
                if (stacked) {
                    const base = v >= 0 ? stackBase.pos : stackBase.neg;
                    a = base[k];
                    b = a + v;
                    base[k] = b;
                } else {
                    a = 0;
                    b = v;
                }
                const lo = Math.min(a, b);
                const hi = Math.max(a, b);
                const tip = `<title>${escapeXml(`${data.categories[k]} · ${label}: ${formatValue(v, rightIdx.includes(i) ? o.format2 : o.format)}`)}</title>`;
                if (horizontal) {
                    const y = y0 + band(k) + (groupW - slot * (stacked ? 1 : barSeries.length)) / 2 + (stacked ? 0 : order * slot);
                    c.add(`<rect x="${n2(vx(axis, lo))}" y="${n2(y)}" width="${n2(Math.max(0.5, vx(axis, hi) - vx(axis, lo)))}" height="${n2(slot)}" fill="${col}">${tip}</rect>`);
                } else {
                    const x = x0 + band(k) + (groupW - slot * (stacked ? 1 : barSeries.length)) / 2 + (stacked ? 0 : order * slot);
                    c.add(`<rect x="${n2(x)}" y="${n2(vy(axis, hi))}" width="${n2(slot)}" height="${n2(Math.max(0.5, vy(axis, lo) - vy(axis, hi)))}" fill="${col}">${tip}</rect>`);
                }
            });
        } else if (scatter) {
            s.values.forEach((v, k) => {
                if (v === null) return;
                c.add(`<circle cx="${n2(vx(xAxis, xs[k]))}" cy="${n2(vy(axis, v))}" r="3.5" fill="${col}" fill-opacity="0.75"><title>${escapeXml(`${label}: ${formatValue(xs[k], undefined)}, ${formatValue(v, o.format)}`)}</title></circle>`);
            });
        } else {
            // line / area (and combo lines): segments split at nulls
            const stackLine = stacked && data.kind === 'area';
            const ys = s.values.map((v, k) => (v === null ? null : stackLine ? areaBase[k] + v : v));
            let seg: string[] = [];
            const flush = () => {
                if (seg.length === 0) return;
                c.add(`<polyline points="${seg.join(' ')}" fill="none" stroke="${col}" stroke-width="2" stroke-linejoin="round"/>`);
                if (seg.length === 1) {
                    const [px, py] = seg[0].split(',');
                    c.add(`<circle cx="${px}" cy="${py}" r="2.5" fill="${col}"/>`);
                }
                seg = [];
            };
            if (data.kind === 'area') {
                const pts = ys.map((v, k) => (v === null ? null : [xPos(k), vy(axis, v), vy(axis, stackLine ? areaBase[k] : 0)] as const));
                let run: (readonly number[])[] = [];
                const close = () => {
                    if (run.length > 1) c.add(`<path d="M${run.map((p) => `${n2(p[0])},${n2(p[1])}`).join('L')}L${run.slice().reverse().map((p) => `${n2(p[0])},${n2(p[2])}`).join('L')}Z" fill="${col}" fill-opacity="0.18"/>`);
                    run = [];
                };
                for (const p of pts) {
                    if (p) run.push(p);
                    else close();
                }
                close();
            }
            ys.forEach((v, k) => {
                if (v === null) flush();
                else seg.push(`${n2(xPos(k))},${n2(vy(axis, v))}`);
            });
            flush();
            if (stackLine) s.values.forEach((v, k) => (areaBase[k] += v ?? 0));
            if (n <= 40) ys.forEach((v, k) => v !== null && c.add(`<circle cx="${n2(xPos(k))}" cy="${n2(vy(axis, v))}" r="2.5" fill="${col}"><title>${escapeXml(`${data.categories[k]} · ${label}: ${formatValue(s.values[k], rightIdx.includes(i) ? o.format2 : o.format)}`)}</title></circle>`));
        }
    });
    if (!horizontal) c.add(`<line x1="${n2(x0)}" y1="${n2(y1)}" x2="${n2(x1)}" y2="${n2(y1)}" stroke="${MUTED}" stroke-width="1"/>`);
}
