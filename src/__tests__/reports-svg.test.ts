import { describe, it, expect } from 'vitest';
import { renderChartSvg, computeChartData, PALETTE, type ReportChartData } from '../../plugins/reports/index';

const data = (over: Partial<ReportChartData>): ReportChartData => ({
    kind: 'bar',
    categories: ['a', 'b', 'c'],
    xType: 'category',
    series: [{ key: 's', label: 'Sales', values: [3, 7, 5] }],
    ...over,
});
const o = { width: 600, height: 300 };

describe('renderChartSvg', () => {
    const kinds: ReportChartData['kind'][] = ['line', 'area', 'bar', 'donut', 'scatter', 'combo'];
    for (const kind of kinds) {
        it(`draws a ${kind} chart as well-formed standalone SVG`, () => {
            const d = data({ kind, categories: kind === 'scatter' ? [1, 2, 3] : ['a', 'b', 'c'], series: kind === 'combo' ? [{ key: 'a', label: 'A', values: [1, 2, 3], kind: 'bar', axis: 'left' }, { key: 'b', label: 'B', values: [10, 20, 15], kind: 'line', axis: 'right' }] : [{ key: 's', label: 'Sales', values: [3, 7, 5] }] });
            const svg = renderChartSvg(d, { ...o, title: 'T' });
            expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
            expect(svg.endsWith('</svg>')).toBe(true);
            expect(svg).toContain('>T</text>');
            // only the xmlns carries a URL
            expect(svg.replace(' xmlns="http://www.w3.org/2000/svg"', '')).not.toMatch(/https?:|url\(|xlink|href=/);
        });
    }

    it('axes use nice ticks (max 7 -> 0..8 in steps of 2)', () => {
        const svg = renderChartSvg(data({}), o);
        for (const t of ['>0<', '>2<', '>4<', '>6<', '>8<']) expect(svg).toContain(t);
        expect(svg).not.toContain('>10<');
    });

    it('draws one bar per value, in palette colors, with a legend for several series', () => {
        const svg = renderChartSvg(data({ series: [{ key: 'a', label: 'A', values: [1, 2, 3] }, { key: 'b', label: 'B', values: [3, 2, 1] }] }), o);
        expect((svg.match(/<rect[^>]*fill="#(?!ffffff)/g) ?? []).length).toBeGreaterThanOrEqual(6 + 2); // bars + legend swatches
        expect(svg).toContain(PALETTE[0]);
        expect(svg).toContain(PALETTE[1]);
        expect(svg).toContain('>A<');
        expect(svg).toContain('>B<');
    });

    it('stacked bars sum up on the axis', () => {
        const svg = renderChartSvg(data({ series: [{ key: 'a', label: 'A', values: [4, 4, 4] }, { key: 'b', label: 'B', values: [4, 4, 4] }] }), { ...o, stacked: true });
        expect(svg).toContain('>8<');
    });

    it('horizontal bars put the category labels on the left', () => {
        const svg = renderChartSvg(data({ categories: ['alpha', 'beta', 'gamma'] }), { ...o, horizontal: true });
        expect(svg).toMatch(/text-anchor="end"[^>]*>alpha<|>alpha<\/text>/);
    });

    it('breaks a line at null values', () => {
        const svg = renderChartSvg(data({ kind: 'line', categories: ['a', 'b', 'c', 'd', 'e'], series: [{ key: 's', label: 'S', values: [1, 2, null, 3, 4] }] }), o);
        expect((svg.match(/<polyline/g) ?? []).length).toBe(2);
    });

    it('escapes titles, labels and categories', () => {
        const svg = renderChartSvg(data({ categories: ['<b>&"x"</b>', 'b', 'c'], series: [{ key: 's', label: '</text><script>', values: [1, 2, 3] }, { key: 't', label: 'T', values: [1, 2, 3] }] }), { ...o, title: '<img src=x onerror=alert(1)>' });
        expect(svg).not.toContain('<script>');
        expect(svg).not.toContain('<img');
        expect(svg).toContain('&lt;img src=x');
        expect(svg).toContain('&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;');
    });

    it('donut draws a slice per positive value and the total in the middle', () => {
        const svg = renderChartSvg(data({ kind: 'donut', series: [{ key: 's', label: 'S', values: [1, 0, 3] }], total: 4 }), o);
        expect((svg.match(/<path/g) ?? []).length).toBe(2);
        expect(svg).toContain('>4<');
    });

    it('a single full slice is a ring', () => {
        const svg = renderChartSvg(data({ kind: 'donut', categories: ['only'], series: [{ key: 's', label: 'S', values: [5] }], total: 5 }), o);
        expect(svg).toContain('fill-rule="evenodd"');
    });

    it('draws "No data" for an empty chart', () => {
        expect(renderChartSvg(data({ categories: [], series: [{ key: 's', label: 'S', values: [] }] }), o)).toContain('No data');
    });

    it('labels date buckets in the zone', () => {
        const d = computeChartData({ kind: 'bar', x: 'd', bucket: 'day', series: [{ column: 'v' }] }, { columns: [{ key: 'd', type: 'datetime' }, { key: 'v', type: 'number' }], rows: [['2026-12-01T21:30:00Z', 1]] }, 'Europe/Chisinau');
        expect(renderChartSvg(d, { ...o, timeZone: 'Europe/Chisinau' })).toContain('>2026-12-01<');
        expect(renderChartSvg(d, o)).toContain('>11-30 22:00<');
    });

    it('formats the left axis', () => {
        const svg = renderChartSvg(data({ series: [{ key: 's', label: 'S', values: [10, 20, 30] }] }), { ...o, format: 'percent' });
        expect(svg).toContain('%');
    });

    it('negative values extend the axis below zero', () => {
        const svg = renderChartSvg(data({ series: [{ key: 's', label: 'S', values: [-5, 3, 5] }] }), o);
        expect(svg).toContain('>-6<');
    });
});
