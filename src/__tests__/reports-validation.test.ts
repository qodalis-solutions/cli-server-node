import { describe, it, expect } from 'vitest';
import { validateDefinition, resolveParams, ReportError, type ReportDefinition } from '../../plugins/reports/index';

const base = (): Record<string, any> => ({
    id: 'sales.weekly',
    title: 'Sales',
    parameters: [{ key: 'range', label: 'Range', type: 'dateRange', default: 'last-7-days' }],
    datasets: [{ id: 'daily', source: { provider: 'data-explorer', source: 'main', query: 'select 1' }, columns: [{ key: 'day', type: 'datetime' }, { key: 'amount', type: 'number' }] }],
    blocks: [
        { id: 'total', type: 'stat', dataset: 'daily', value: 'amount', aggregate: 'sum', compare: 'previous-period' },
        { id: 'trend', type: 'chart', dataset: 'daily', width: 6, chart: { kind: 'line', x: 'day', bucket: 'day', series: [{ column: 'amount' }] } },
    ],
});

function invalid(def: unknown): { path: string; message: string } {
    try {
        validateDefinition(def);
    } catch (e) {
        expect(e).toBeInstanceOf(ReportError);
        expect((e as ReportError).code).toBe('invalid_definition');
        expect((e as ReportError).status).toBe(400);
        return { path: String((e as ReportError).extra.path), message: (e as Error).message };
    }
    throw new Error('expected invalid_definition');
}

describe('validateDefinition', () => {
    it('accepts a valid definition and defaults origin and version', () => {
        const d = validateDefinition(base());
        expect(d.origin).toBe('ui');
        expect(d.version).toBe(1);
    });

    it('checks the id pattern and required fields', () => {
        expect(invalid({ ...base(), id: 'Bad Id' }).path).toBe('id');
        expect(invalid({ ...base(), title: '' }).path).toBe('title');
        expect(invalid(null).path).toBe('');
    });

    it('requires unique ids', () => {
        const d = base();
        d.parameters.push({ ...d.parameters[0] });
        expect(invalid(d).path).toBe('parameters[1].key');
        const e = base();
        e.datasets.push({ ...e.datasets[0] });
        expect(invalid(e).path).toBe('datasets[1].id');
        const f = base();
        f.blocks[1].id = 'total';
        expect(invalid(f).path).toBe('blocks[1].id');
    });

    it('checks key patterns', () => {
        const d = base();
        d.parameters[0].key = '1bad';
        expect(invalid(d).path).toBe('parameters[0].key');
        const e = base();
        e.datasets[0].id = 'with space';
        expect(invalid(e).path).toBe('datasets[0].id');
    });

    it('blocks reference existing datasets and columns', () => {
        const d = base();
        d.blocks[0].dataset = 'nope';
        expect(invalid(d).path).toBe('blocks[0].dataset');
        const e = base();
        e.blocks[0].value = 'missing';
        expect(invalid(e).path).toBe('blocks[0].value');
        const f = base();
        f.blocks[1].chart.series[0].column = 'missing';
        expect(invalid(f).path).toBe('blocks[1].chart.series[0].column');
    });

    it('does not check columns of a dataset whose columns are unknown', () => {
        const d = base();
        delete d.datasets[0].columns;
        d.blocks[0].value = 'anything';
        expect(() => validateDefinition(d)).not.toThrow();
    });

    it('knows the output columns of a builder dataset', () => {
        const d = base();
        d.datasets = [{ id: 'b', source: { provider: 'data-explorer', source: 'main', model: { from: { table: 'orders' }, columns: [{ column: 'total', aggregate: 'sum' }] } } }];
        d.blocks = [{ id: 's', type: 'stat', dataset: 'b', value: 'sum_total' }];
        expect(() => validateDefinition(d)).not.toThrow();
        d.blocks[0].value = 'total';
        expect(invalid(d).path).toBe('blocks[0].value');
    });

    it('limits the width to 1-12', () => {
        for (const w of [0, 13, 1.5]) {
            const d = base();
            d.blocks[1].width = w;
            expect(invalid(d).path).toBe('blocks[1].width');
        }
        const ok = base();
        ok.blocks[1].width = 12;
        expect(() => validateDefinition(ok)).not.toThrow();
    });

    it('checks chart options', () => {
        const donut = base();
        donut.blocks[1].chart = { kind: 'donut', x: 'day', series: [{ column: 'amount' }, { column: 'amount' }] };
        expect(invalid(donut).path).toBe('blocks[1].chart.series');
        const combo = base();
        combo.blocks[1].chart = { kind: 'combo', x: 'day', series: [{ column: 'amount' }] };
        expect(invalid(combo).path).toBe('blocks[1].chart.series');
        const kind = base();
        kind.blocks[1].chart.series[0].kind = 'bar';
        expect(invalid(kind).path).toBe('blocks[1].chart.series[0]');
        const horizontal = base();
        horizontal.blocks[1].chart.horizontal = true;
        expect(invalid(horizontal).path).toBe('blocks[1].chart.horizontal');
        const empty = base();
        empty.blocks[1].chart.series = [];
        expect(invalid(empty).path).toBe('blocks[1].chart.series');
        const bucket = base();
        bucket.blocks[1].chart.bucket = 'decade';
        expect(invalid(bucket).path).toBe('blocks[1].chart.bucket');
    });

    it('compare needs exactly one dateRange parameter', () => {
        const none = base();
        none.parameters = [];
        expect(invalid(none).path).toBe('blocks[0].compare');
        const two = base();
        two.parameters.push({ key: 'other', label: 'Other', type: 'dateRange' });
        expect(invalid(two).path).toBe('blocks[0].compare');
    });

    it('checks the text template compiles', () => {
        const d = base();
        d.blocks.push({ id: 'note', type: 'text', markdown: 'Rows: {{ datasets.daily.rowCount }}' });
        expect(() => validateDefinition(d)).not.toThrow();
        d.blocks[2].markdown = '{{ unclosed';
        expect(invalid(d).path).toBe('blocks[2].markdown');
    });

    it('checks dataset parameter mappings', () => {
        const d = base();
        d.datasets[0].params = { start: 'range.from' };
        expect(() => validateDefinition(d)).not.toThrow();
        d.datasets[0].params = { start: 'range.middle' };
        expect(invalid(d).path).toBe('datasets[0].params.start');
        d.datasets[0].params = { start: 'nope' };
        expect(invalid(d).path).toBe('datasets[0].params.start');
    });

    it('checks enum options', () => {
        const d = base();
        d.parameters.push({ key: 'kind', label: 'Kind', type: 'enum' });
        expect(invalid(d).path).toBe('parameters[1].options');
        d.parameters[1].options = { dataset: 'nope', value: 'a', label: 'b' };
        expect(invalid(d).path).toBe('parameters.kind.options.dataset');
        d.parameters[1].options = [{ value: 'a', label: 'A' }];
        expect(() => validateDefinition(d)).not.toThrow();
    });

    it('checks a default against its parameter', () => {
        const d = base();
        d.parameters[0].default = 'next-decade';
        expect(invalid(d).path).toBe('parameters[0].default');
    });

    describe('builder models', () => {
        const model = (m: Record<string, any>) => {
            const d = base();
            d.datasets = [{ id: 'b', source: { provider: 'data-explorer', source: 'main', model: { from: { table: 'orders' }, columns: [{ column: 'id' }], ...m } } }];
            d.blocks = [];
            return d;
        };
        it('accepts a well-formed model', () => {
            expect(() => validateDefinition(model({ where: [{ column: 'created_at', op: 'inRange', value: { param: 'range' } }], limit: 10 }))).not.toThrow();
        });
        it('rejects unknown operators, missing columns, params that do not exist and bad limits', () => {
            expect(invalid(model({ where: [{ column: 'id', op: 'like', value: 1 }] })).path).toBe('datasets[0].source.model.where[0]');
            expect(invalid(model({ columns: [] })).path).toBe('datasets[0].source.model.columns');
            expect(invalid(model({ where: [{ column: 'id', op: '=', value: { param: 'nope' } }] })).path).toBe('datasets[0].source.model');
            expect(invalid(model({ limit: 0 })).path).toBe('datasets[0].source.model.limit');
            expect(invalid(model({ where: [{ column: 'id', op: 'between', value: [1] }] })).path).toBe('datasets[0].source.model.where[0]');
        });
        it('inRange needs a dateRange parameter', () => {
            const d = model({ where: [{ column: 'created_at', op: 'inRange', value: { param: 'range' } }] });
            d.parameters[0].type = 'string';
            delete d.parameters[0].default;
            expect(invalid(d).path).toBe('datasets[0].source.model.where[0]');
        });
    });
});

describe('resolveParams', () => {
    const NOW = Date.parse('2026-12-19T10:30:00Z');
    const def = (parameters: Record<string, unknown>[]): Pick<ReportDefinition, 'parameters'> => ({ parameters: parameters as never });
    const run = (parameters: Record<string, unknown>[], input: Record<string, unknown>, tz = 'UTC') => resolveParams(def(parameters), input, tz, NOW);
    const fails = (parameters: Record<string, unknown>[], input: Record<string, unknown>, parameter: string) => {
        try {
            run(parameters, input);
        } catch (e) {
            expect(e).toBeInstanceOf(ReportError);
            expect((e as ReportError).code).toBe('invalid_parameter');
            expect((e as ReportError).status).toBe(400);
            expect((e as ReportError).extra.parameter).toBe(parameter);
            return;
        }
        throw new Error('expected invalid_parameter');
    };

    it('coerces strings from a query string or --param', () => {
        const r = run(
            [
                { key: 'n', label: 'n', type: 'number' },
                { key: 'i', label: 'i', type: 'integer' },
                { key: 'b', label: 'b', type: 'boolean' },
                { key: 'd', label: 'd', type: 'date' },
                { key: 'dt', label: 'dt', type: 'datetime' },
                { key: 'm', label: 'm', type: 'multiEnum', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
            ],
            { n: '1.5', i: '7', b: 'true', d: '2026-12-01', dt: '2026-12-01T10:00:00+02:00', m: 'a,b' },
        );
        expect(r).toEqual({ n: 1.5, i: 7, b: true, d: '2026-12-01', dt: '2026-12-01T08:00:00.000Z', m: ['a', 'b'] });
    });

    it('accepts JSON arrays for multiEnum and objects for dateRange', () => {
        const r = run(
            [
                { key: 'm', label: 'm', type: 'multiEnum', options: [{ value: 'a', label: 'A' }] },
                { key: 'r', label: 'r', type: 'dateRange' },
            ],
            { m: '["a"]', r: '{"from":"2026-12-01","to":"2026-12-08"}' },
        );
        expect(r).toEqual({ m: ['a'], r: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z' } });
    });

    it('resolves dateRange dates and presets in the time zone', () => {
        const p = [{ key: 'r', label: 'r', type: 'dateRange' }];
        expect(run(p, { r: { from: '2026-12-01', to: '2026-12-02' } }, 'Europe/Chisinau')).toEqual({ r: { from: '2026-11-30T22:00:00.000Z', to: '2026-12-01T22:00:00.000Z' } });
        expect(run(p, { r: 'yesterday' }, 'Europe/Chisinau')).toEqual({ r: { from: '2026-12-17T22:00:00.000Z', to: '2026-12-18T22:00:00.000Z' } });
        expect(run(p, { r: '2026-12-01..2026-12-05' })).toEqual({ r: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-06T00:00:00.000Z' } });
        expect(run([{ ...p[0], default: 'last-month' }], {})).toEqual({ r: { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' } });
    });

    it('uses defaults, nulls optional parameters and requires required ones', () => {
        expect(run([{ key: 'a', label: 'a', type: 'string', default: 'x' }, { key: 'b', label: 'b', type: 'number' }], {})).toEqual({ a: 'x', b: null });
        fails([{ key: 'a', label: 'A', type: 'string', required: true }], {}, 'a');
    });

    it('rejects wrong types', () => {
        fails([{ key: 'n', label: 'n', type: 'number' }], { n: 'abc' }, 'n');
        fails([{ key: 'i', label: 'i', type: 'integer' }], { i: '1.5' }, 'i');
        fails([{ key: 'b', label: 'b', type: 'boolean' }], { b: 'maybe' }, 'b');
        fails([{ key: 'd', label: 'd', type: 'date' }], { d: '2026-13-40' }, 'd');
        fails([{ key: 'dt', label: 'dt', type: 'datetime' }], { dt: 'yesterday' }, 'dt');
        fails([{ key: 'r', label: 'r', type: 'dateRange' }], { r: 'next-year' }, 'r');
        fails([{ key: 'r', label: 'r', type: 'dateRange' }], { r: { from: '2026-12-09', to: '2026-12-01' } }, 'r');
    });

    it('checks min, max and enum membership', () => {
        fails([{ key: 'n', label: 'n', type: 'number', min: 1 }], { n: 0 }, 'n');
        fails([{ key: 'n', label: 'n', type: 'integer', max: 5 }], { n: 6 }, 'n');
        fails([{ key: 's', label: 's', type: 'string', max: 2 }], { s: 'abc' }, 's');
        fails([{ key: 's', label: 's', type: 'string', min: 2 }], { s: 'a' }, 's');
        fails([{ key: 'e', label: 'e', type: 'enum', options: [{ value: 'a', label: 'A' }] }], { e: 'z' }, 'e');
        fails([{ key: 'm', label: 'm', type: 'multiEnum', options: [{ value: 'a', label: 'A' }] }], { m: ['a', 'z'] }, 'm');
        expect(() => run([{ key: 'n', label: 'n', type: 'number', min: 1, max: 5 }], { n: 3 })).not.toThrow();
    });

    it('does not check membership against options taken from a dataset', () => {
        expect(run([{ key: 'e', label: 'e', type: 'enum', options: { dataset: 'd', value: 'v', label: 'l' } }], { e: 'anything' })).toEqual({ e: 'anything' });
    });

    it('rejects an unknown time zone', () => {
        try {
            resolveParams({ parameters: [] }, {}, 'Mars/Phobos', NOW);
            throw new Error('expected invalid_parameter');
        } catch (e) {
            expect((e as ReportError).code).toBe('invalid_parameter');
            expect((e as ReportError).extra.parameter).toBe('timeZone');
        }
    });
});
