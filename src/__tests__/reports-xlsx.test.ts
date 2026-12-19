import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import { xlsxExporter, sheetName, numberFormat, xlsxPluginEntry, XLSX_CONTENT_TYPE } from '../../plugins/reports-xlsx/index';
import { exportFileName, type ICliReports, type IReportExporter, type ReportDefinition, type ReportRun } from '../../plugins/reports/index';

const def: ReportDefinition = {
    id: 'sales',
    title: 'Sales report',
    description: 'Per plan',
    origin: 'code',
    version: 1,
    parameters: [
        { key: 'range', label: 'Range', type: 'dateRange' },
        { key: 'plan', label: 'Plan', type: 'string' },
    ],
    datasets: [{ id: 'orders', source: { kind: 'handler', handler: 'h' } }],
    blocks: [
        { id: 'total', type: 'stat', dataset: 'orders', value: 'amount', aggregate: 'sum', label: 'Revenue' },
        { id: 'trend', type: 'chart', dataset: 'orders', title: 'Revenue per day', chart: { kind: 'line', x: 'at', series: [{ column: 'amount' }] } },
    ],
};

const run: ReportRun = {
    id: 'r1',
    reportId: 'sales',
    reportVersion: 1,
    reportTitle: 'Sales report',
    params: { range: { from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' }, plan: 'pro' },
    timeZone: 'Europe/Chisinau',
    status: 'partial',
    startedAt: '2026-12-19T10:30:00Z',
    duration: 12,
    trigger: 'manual',
    datasets: {
        orders: {
            columns: [
                { key: 'id', label: 'Id', type: 'integer' },
                { key: 'note', label: 'Note', type: 'string' },
                { key: 'amount', label: 'Amount', type: 'number', format: 'currency', currency: 'EUR' },
                { key: 'fee', label: 'Fee', type: 'number', format: 'currency', currencyColumn: 'cur' },
                { key: 'cur', type: 'string', hidden: true },
                { key: 'rate', label: 'Rate', type: 'number', format: 'percent' },
                { key: 'paid', label: 'Paid', type: 'boolean' },
                { key: 'day', label: 'Day', type: 'date' },
                { key: 'at', label: 'At', type: 'datetime' },
                { key: 'took', label: 'Took', type: 'duration' },
                { key: 'size', label: 'Size', type: 'integer', format: 'bytes' },
            ],
            rows: [
                [1, '=1+1', 12.5, 3, 'USD', 25, true, '2026-12-14', '2026-12-14T22:30:00Z', 3_723_000, 2048],
                [2, null, null, 1.25, 'SEK', null, false, null, null, null, null],
            ],
            rowCount: 2,
            truncated: false,
        },
        'a/b:c*d?[e]\\f-this-name-is-far-too-long': { columns: [{ key: 'x', type: 'string' }], rows: [['v']], rowCount: 1, truncated: false },
        Summary: { columns: [{ key: 'x', type: 'string' }], rows: [], rowCount: 0, truncated: false },
        broken: { columns: [], rows: [], rowCount: 0, truncated: false, error: { code: 'dataset_failed', message: 'relation "x" does not exist' } },
    },
    charts: {},
    stats: { total: { value: 12.5, previous: 10, change: 0.25 } },
    texts: {},
    files: [],
};

async function open(r: ReportRun = run, d: ReportDefinition = def): Promise<ExcelJS.Workbook> {
    const buf = await xlsxExporter.export(r, d, {});
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
    return wb;
}

describe('xlsx exporter', () => {
    it('describes itself', () => {
        expect(xlsxExporter.format).toBe('xlsx');
        expect(xlsxExporter.extension).toBe('xlsx');
        expect(xlsxExporter.contentType).toBe(XLSX_CONTENT_TYPE);
        expect(exportFileName(run, xlsxExporter.extension)).toBe('sales-2026-12-19-1230.xlsx');
    });

    it('a Summary sheet first, then a sheet per dataset with sanitized unique names', async () => {
        const wb = await open();
        const names = wb.worksheets.map((s) => s.name);
        expect(names[0]).toBe('Summary');
        expect(names[1]).toBe('orders');
        expect(names[2]).toBe('a_b_c_d__e__f-this-name-is-far-');
        expect(names[2].length).toBeLessThanOrEqual(31);
        expect(names[3]).toBe('Summary_2');
        expect(names[4]).toBe('broken');
    });

    it('sheetName replaces invalid characters, trims apostrophes, cuts to 31 and de-duplicates case-insensitively', () => {
        const used = new Set<string>();
        expect(sheetName("'x[1]:y*z?/\\'", used)).toBe('x_1__y_z___');
        expect(sheetName('ABC', used)).toBe('ABC');
        expect(sheetName('abc', used)).toBe('abc_2');
        expect(sheetName('', used)).toBe('Sheet');
        expect(sheetName('x'.repeat(40), used)).toHaveLength(31);
        expect(sheetName('x'.repeat(40), used)).toHaveLength(31);
        expect(used.size).toBe(6);
    });

    it('the header is bold, frozen and filtered; hidden columns are skipped', async () => {
        const ws = (await open()).getWorksheet('orders')!;
        const header = ws.getRow(1).values as unknown[];
        expect(header.slice(1)).toEqual(['Id', 'Note', 'Amount', 'Fee', 'Rate', 'Paid', 'Day', 'At', 'Took', 'Size']);
        expect(ws.getRow(1).getCell(1).font?.bold).toBe(true);
        expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
        expect(ws.autoFilter).toBe('A1:J1');
        expect(ws.columnCount).toBe(10);
    });

    it('typed cells: numbers, text that looks like a formula, booleans, dates in the run time zone, durations', async () => {
        const ws = (await open()).getWorksheet('orders')!;
        const r = ws.getRow(2);
        expect(r.getCell(1).value).toBe(1);
        expect(r.getCell(1).type).toBe(ExcelJS.ValueType.Number);
        expect(r.getCell(2).value).toBe('=1+1');
        expect(r.getCell(2).type).toBe(ExcelJS.ValueType.String);
        expect(r.getCell(3).value).toBe(12.5);
        expect(r.getCell(5).value).toBe(25);
        expect(r.getCell(6).value).toBe(true);
        expect(r.getCell(6).type).toBe(ExcelJS.ValueType.Boolean);
        // Date only: the day; datetime: the wall clock of Europe/Chisinau (UTC+2 in December)
        expect((r.getCell(7).value as Date).toISOString()).toBe('2026-12-14T00:00:00.000Z');
        expect((r.getCell(8).value as Date).toISOString()).toBe('2026-12-15T00:30:00.000Z');
        // 1h 2m 3s: Excel reads a [h]:mm:ss cell back as a time of day (the serial is 0.0431)
        expect((r.getCell(9).value as Date).toISOString()).toBe('1899-12-30T01:02:03.000Z');
        expect(r.getCell(10).value).toBe(2048);
        const empty = ws.getRow(3);
        expect(empty.getCell(3).value).toBeNull();
        expect(empty.getCell(6).value).toBe(false);
    });

    it('number formats follow the column format', async () => {
        const ws = (await open()).getWorksheet('orders')!;
        const r = ws.getRow(2);
        expect(r.getCell(1).numFmt).toBe('#,##0');
        expect(r.getCell(3).numFmt).toBe('#,##0.00 "EUR"');
        expect(r.getCell(4).numFmt).toBe('#,##0.00 "USD"');
        expect(ws.getRow(3).getCell(4).numFmt).toBe('#,##0.00 "SEK"');
        expect(r.getCell(5).numFmt).toBe('#,##0.0"%"');
        expect(r.getCell(7).numFmt).toBe('yyyy-mm-dd');
        expect(r.getCell(8).numFmt).toBe('yyyy-mm-dd hh:mm');
        expect(r.getCell(9).numFmt).toBe('[h]:mm:ss');
        expect(r.getCell(10).numFmt).toBe('#,##0');
        expect(numberFormat({ type: 'number', decimals: 3 })).toBe('#,##0.000');
        expect(numberFormat({ type: 'number' })).toBe('General');
        expect(numberFormat({ type: 'string' })).toBeUndefined();
    });

    it('a failed dataset is a sheet with its error', async () => {
        const ws = (await open()).getWorksheet('broken')!;
        expect(ws.getCell('A2').value).toBe('relation "x" does not exist');
        expect(ws.getCell('B2').value).toBe('dataset_failed');
    });

    it('the Summary sheet has the title, run time, parameters, stats and the charts note', async () => {
        const ws = (await open()).getWorksheet('Summary')!;
        const rows = new Map<string, ExcelJS.Row>();
        ws.eachRow((row) => rows.set(String(row.getCell(1).value), row));
        expect(ws.getCell('A1').value).toBe('Sales report');
        expect((rows.get('Run time')!.getCell(2).value as Date).toISOString()).toBe('2026-12-19T12:30:00.000Z');
        expect(rows.get('Time zone')!.getCell(2).value).toBe('Europe/Chisinau');
        expect(rows.get('Status')!.getCell(2).value).toBe('partial');
        expect(rows.get('Range')!.getCell(2).value).toBe('2026-12-01 02:00 → 2026-12-08 02:00');
        expect(rows.get('Plan')!.getCell(2).value).toBe('pro');
        expect(rows.get('Revenue')!.getCell(2).value).toBe(12.5);
        expect(rows.get('Revenue')!.getCell(3).value).toBe(0.25);
        const note = [...rows.keys()].find((k) => k.startsWith('The chart is not drawn'));
        expect(note).toContain('Revenue per day');
    });

    it('large integers sent as text stay text', async () => {
        const r: ReportRun = { ...run, datasets: { t: { columns: [{ key: 'n', type: 'integer' }], rows: [['9007199254740993'], ['42']], rowCount: 2, truncated: false } } };
        const ws = (await open(r)).getWorksheet('t')!;
        expect(ws.getCell('A2').value).toBe('9007199254740993');
        expect(ws.getCell('A3').value).toBe(42);
    });
});

describe('xlsx plugin entry', () => {
    it('adds its exporter to the reports service', async () => {
        const added: IReportExporter[] = [];
        const reports = { addExporter: (e: IReportExporter) => void added.push(e) } as unknown as ICliReports;
        await xlsxPluginEntry.createPlugin({ services: { get: (n: string) => (n === 'reports' ? reports : undefined) } } as never);
        expect(added).toEqual([xlsxExporter]);
        expect(xlsxPluginEntry.order).toBe(71);
        expect(xlsxPluginEntry.plugin.id).toBe('reports-xlsx');
    });

    it('fails clearly without the reports service', async () => {
        await expect(xlsxPluginEntry.createPlugin({ services: { get: () => undefined } } as never)).rejects.toThrow(/reports plugin is not loaded/);
    });
});
