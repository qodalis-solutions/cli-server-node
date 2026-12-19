/** The shared vectors of the reports plugin (2026-12-19-reports-vectors.json): the same file runs on the three servers. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { compileQuery, computeChartData, csvText, niceRange, niceScale, resolvePreset, resolveParams, ReportError } from '../../plugins/reports/index';

const vectors = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'reports', 'test', 'fixtures', '2026-12-19-reports-vectors.json'), 'utf8'));

describe('reports vectors', () => {
    it('has at least 80 cases', () => {
        const total = ['presets', 'dateRanges', 'chartData', 'builder', 'csv', 'niceScale', 'niceRange'].reduce((n, k) => n + vectors[k].length, 0);
        expect(total).toBeGreaterThanOrEqual(80);
    });

    describe('dateRanges', () => {
        const def = { parameters: [{ key: 'range', label: 'Range', type: 'dateRange' as const }] };
        for (const c of vectors.dateRanges) it(c.name, () => expect(resolveParams(def, { range: c.value }, c.timeZone, Date.parse('2026-12-19T10:30:00Z')).range).toEqual(c.expected));
    });

    describe('presets', () => {
        for (const c of vectors.presets) it(c.name, () => expect(resolvePreset(c.preset, Date.parse(c.now), c.timeZone)).toEqual(c.expected));
    });

    describe('chartData', () => {
        for (const c of vectors.chartData) it(c.name, () => expect(computeChartData(c.chart, { columns: c.columns, rows: c.rows }, c.timeZone, c.range)).toEqual(c.expected));
    });

    describe('builder', () => {
        for (const c of vectors.builder) {
            it(c.name, () => {
                const run = () => compileQuery(c.model, c.dialect, vectors.schemas[c.schema], c.params ?? {}, c.maxRows !== undefined ? { maxRows: c.maxRows } : {});
                if (c.expected.error) {
                    let error: unknown;
                    try {
                        run();
                    } catch (e) {
                        error = e;
                    }
                    expect(error).toBeInstanceOf(ReportError);
                    const e = error as ReportError;
                    expect(e.code).toBe(c.expected.error.code);
                    if (c.expected.error.column) expect(e.extra.column).toBe(c.expected.error.column);
                    if (c.expected.error.parameter) expect(e.extra.parameter).toBe(c.expected.error.parameter);
                } else {
                    expect(run()).toEqual(c.expected);
                }
            });
        }
    });

    describe('csv', () => {
        for (const c of vectors.csv) it(c.name, () => expect(csvText(c.columns, c.rows, c.separator === 'semicolon' ? ';' : ',')).toBe(c.expected));
    });

    describe('niceScale', () => {
        for (const c of vectors.niceScale) it(`niceScale(${c.value}${c.integer ? ', integer' : ''})`, () => expect(niceScale(c.value, c.integer)).toEqual(c.expected));
        for (const c of vectors.niceRange) it(`niceRange(${c.min}, ${c.max}${c.integer ? ', integer' : ''})`, () => expect(niceRange(c.min, c.max, c.integer)).toEqual(c.expected));
    });
});
