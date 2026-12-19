import { describe, it, expect } from 'vitest';
import { runReport, bindParams, previousRange, normalizeDataset, inferColumnType, wireValue, ReportError, type ExecuteDataset, type ReportDefinition } from '../../plugins/reports/index';

const NOW = Date.parse('2026-12-19T10:30:00Z');

const def = (): ReportDefinition => ({
    id: 'sales',
    title: 'Sales',
    origin: 'code',
    version: 3,
    parameters: [
        { key: 'range', label: 'Range', type: 'dateRange', default: 'last-7-days' },
        { key: 'channel', label: 'Channel', type: 'string' },
    ],
    datasets: [
        { id: 'daily', source: { provider: 'code', source: 'h' } },
        { id: 'top', source: { provider: 'data-explorer', source: 'main', query: 'select ...' }, params: { start: 'range.from', end: 'range.to' } },
    ],
    blocks: [
        { id: 'total', type: 'stat', dataset: 'daily', value: 'amount', aggregate: 'sum', compare: 'previous-period', sparkline: { x: 'day' } },
        { id: 'trend', type: 'chart', dataset: 'daily', chart: { kind: 'bar', x: 'day', bucket: 'day', series: [{ column: 'amount' }] } },
        { id: 'note', type: 'text', markdown: 'Rows: {{ datasets.daily.rowCount }} on {{ run.startedAt | date:\'yyyy-MM-dd\' }} from {{ params.range.from | date:\'yyyy-MM-dd\' }}' },
    ],
});

const rowsFor = (from: string) => {
    const t = Date.parse(from);
    return [[new Date(t + 3_600_000).toISOString(), 10], [new Date(t + 86_400_000 + 3_600_000).toISOString(), 5]];
};

describe('runReport', () => {
    it('runs datasets, computes stats with previous period, sparklines, charts and texts', async () => {
        const calls: { id: string; bound: Record<string, unknown> }[] = [];
        const executeDataset: ExecuteDataset = (ds, bound) => {
            calls.push({ id: ds.id, bound });
            if (ds.id === 'top') return { columns: ['k', 'v'], rows: [['a', 1]] };
            return { columns: ['day', 'amount'], rows: rowsFor(String(bound.range_from)).map((r) => [r[0], String(bound.range_from) < '2026-12-13' ? (r[1] as number) / 2 : r[1]]) };
        };
        const run = await runReport({ definition: def(), params: {}, timeZone: 'UTC', user: 'ann', trigger: 'api', now: NOW, maxRows: 100, timeoutMs: 5000, executeDataset });

        expect(run.status).toBe('completed');
        expect(run.reportId).toBe('sales');
        expect(run.reportVersion).toBe(3);
        expect(run.user).toBe('ann');
        expect(run.trigger).toBe('api');
        expect(run.startedAt).toBe('2026-12-19T10:30:00.000Z');
        expect(run.params).toEqual({ range: { from: '2026-12-13T00:00:00.000Z', to: '2026-12-20T00:00:00.000Z' }, channel: null });
        expect(run.datasets.daily.columns).toEqual([{ key: 'day', type: 'datetime' }, { key: 'amount', type: 'integer' }]);
        expect(run.stats.total.value).toBe(15);
        expect(run.stats.total.previous).toBe(7.5);
        expect(run.stats.total.change).toBe(1);
        expect(run.stats.total.sparkline).toEqual([10, 5, 0, 0, 0, 0, 0]);
        expect(run.charts.trend.categories).toHaveLength(7);
        expect(run.charts.trend.series[0].values).toEqual([10, 5, 0, 0, 0, 0, 0]);
        expect(run.texts.note).toBe('Rows: 2 on 2026-12-19 from 2026-12-13');

        // the dateRange is bound as range_from/range_to, mapped names are added, the compare run uses the shifted range
        const top = calls.find((c) => c.id === 'top')!;
        expect(top.bound).toMatchObject({ range_from: '2026-12-13T00:00:00.000Z', range_to: '2026-12-20T00:00:00.000Z', start: '2026-12-13T00:00:00.000Z', end: '2026-12-20T00:00:00.000Z', channel: null });
        const daily = calls.filter((c) => c.id === 'daily');
        expect(daily).toHaveLength(2);
        expect(daily[1].bound.range_from).toBe('2026-12-06T00:00:00.000Z');
        expect(daily[1].bound.range_to).toBe('2026-12-13T00:00:00.000Z');
    });

    it('a failing dataset makes the run partial, all failing makes it failed', async () => {
        const partial = await runReport({
            definition: def(),
            now: NOW,
            maxRows: 10,
            timeoutMs: 5000,
            executeDataset: (ds) => {
                if (ds.id === 'top') throw new ReportError(400, 'unknown_column', 'no such column', {});
                return { columns: ['day', 'amount'], rows: [] };
            },
        });
        expect(partial.status).toBe('partial');
        expect(partial.datasets.top.error).toEqual({ code: 'unknown_column', message: 'no such column' });
        expect(partial.datasets.daily.error).toBeUndefined();

        const failed = await runReport({ definition: def(), now: NOW, maxRows: 10, timeoutMs: 5000, executeDataset: () => Promise.reject(new Error('boom')) });
        expect(failed.status).toBe('failed');
        expect(failed.datasets.daily.error).toEqual({ code: 'dataset_failed', message: 'boom' });
        expect(failed.stats.total).toEqual({ value: null });
        expect(failed.charts.trend).toBeUndefined();
    });

    it('runs at most 4 datasets at once', async () => {
        const d = def();
        d.datasets = Array.from({ length: 10 }, (_, i) => ({ id: `d${i}`, source: { provider: 'code', source: 'h' } as const }));
        d.blocks = [];
        let active = 0;
        let peak = 0;
        await runReport({
            definition: d,
            now: NOW,
            maxRows: 10,
            timeoutMs: 5000,
            executeDataset: async () => {
                active++;
                peak = Math.max(peak, active);
                await new Promise((r) => setTimeout(r, 10));
                active--;
                return { columns: ['a'], rows: [[1]] };
            },
        });
        expect(peak).toBe(4);
    });

    it('the overall timeout aborts the datasets that did not finish', async () => {
        const d = def();
        d.blocks = [];
        let aborted = false;
        const run = await runReport({
            definition: d,
            now: NOW,
            maxRows: 10,
            timeoutMs: 40,
            executeDataset: (_ds, _b, signal) =>
                new Promise((resolve) => {
                    signal.addEventListener('abort', () => (aborted = true));
                    setTimeout(() => resolve({ columns: ['a'], rows: [] }), 2000);
                }),
        });
        expect(aborted).toBe(true);
        expect(run.status).toBe('failed');
        expect(run.datasets.daily.error?.code).toBe('timeout');
        expect(run.datasets.top.error?.code).toBe('timeout');
    });

    it('caps rows at maxRows and marks the dataset truncated', async () => {
        const d = def();
        d.blocks = [];
        const run = await runReport({ definition: d, now: NOW, maxRows: 3, timeoutMs: 5000, executeDataset: () => ({ columns: ['n'], rows: [[1], [2], [3], [4], [5]] }) });
        expect(run.datasets.daily.rows).toEqual([[1], [2], [3]]);
        expect(run.datasets.daily.rowCount).toBe(3);
        expect(run.datasets.daily.truncated).toBe(true);
    });

    it('rejects an invalid parameter before running anything', async () => {
        let ran = false;
        await expect(runReport({ definition: def(), params: { range: 'someday' }, now: NOW, maxRows: 10, timeoutMs: 1000, executeDataset: () => ((ran = true), { rows: [] }) })).rejects.toMatchObject({ code: 'invalid_parameter' });
        expect(ran).toBe(false);
    });

    it('a template error in a text block does not fail the run', async () => {
        const d = def();
        d.blocks = [{ id: 'note', type: 'text', markdown: '{{ broken' }];
        const run = await runReport({ definition: d, now: NOW, maxRows: 10, timeoutMs: 1000, executeDataset: () => ({ columns: ['a'], rows: [] }) });
        expect(run.status).toBe('completed');
        expect(run.texts.note).toMatch(/^\[template error/);
    });
});

describe('helpers', () => {
    it('bindParams flattens ranges and applies mappings', () => {
        const d = def();
        const resolved = { range: { from: 'A', to: 'B' }, channel: 'web' };
        expect(bindParams(d, { params: { s: 'range.from', c: 'channel' } }, resolved)).toEqual({ range_from: 'A', range_to: 'B', channel: 'web', s: 'A', c: 'web' });
    });

    it('previousRange shifts back by its own length', () => {
        expect(previousRange({ from: '2026-12-08T00:00:00.000Z', to: '2026-12-10T00:00:00.000Z' })).toEqual({ from: '2026-12-06T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z' });
    });

    it('infers column types from the first values', () => {
        expect(inferColumnType([1, 2, null])).toBe('integer');
        expect(inferColumnType([1, 2.5])).toBe('number');
        expect(inferColumnType([true, false])).toBe('boolean');
        expect(inferColumnType(['2026-12-01', '2026-12-02'])).toBe('date');
        expect(inferColumnType(['2026-12-01T10:00:00Z'])).toBe('datetime');
        expect(inferColumnType(['2026-12-01', 'x'])).toBe('string');
        expect(inferColumnType(['1', '2'])).toBe('string');
        expect(inferColumnType([null, null])).toBe('string');
    });

    it('normalizes object rows (columns from the first object), declared types win, wire values', () => {
        const ds = { id: 'd', source: { provider: 'code', source: 'h' }, columns: [{ key: 'n', type: 'number' as const, label: 'N', format: 'currency' as const }] };
        const r = normalizeDataset(ds, { rows: [{ n: 1, when: new Date('2026-12-01T00:00:00Z'), big: 2n ** 60n, none: undefined }] }, 10);
        expect(r.columns).toEqual([{ key: 'n', type: 'number', label: 'N', format: 'currency' }, { key: 'when', type: 'datetime' }, { key: 'big', type: 'string' }, { key: 'none', type: 'string' }]);
        expect(r.rows).toEqual([[1, '2026-12-01T00:00:00.000Z', '1152921504606846976', null]]);
        expect(wireValue(5n)).toBe(5);
        expect(wireValue(Number.NaN)).toBeNull();
    });

    it('text blocks render dates in the run time zone (a Europe/Chisinau local midnight shows the local day)', async () => {
        const d = def();
        d.datasets = [];
        d.parameters = [{ key: 'range', label: 'Range', type: 'dateRange' }];
        d.blocks = [{ id: 'note', type: 'text', markdown: "{{ params.range.from | date:'yyyy-MM-dd HH:mm' }} / {{ run.startedAt | date:'yyyy-MM-dd HH:mm' }}" }];
        const run = await runReport({ definition: d, params: { range: '2026-12-19..2026-12-19' }, timeZone: 'Europe/Chisinau', now: NOW, maxRows: 10, timeoutMs: 5000, executeDataset: () => ({ rows: [] }) });
        expect(run.params.range).toMatchObject({ from: '2026-12-18T22:00:00.000Z' });
        expect(run.texts.note).toBe('2026-12-19 00:00 / 2026-12-19 12:30');
    });
});
