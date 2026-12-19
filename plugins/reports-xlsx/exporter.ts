/**
 * The `xlsx` exporter of the reports plugin: a "Summary" sheet (title, run time, parameters, stats) and one sheet per
 * dataset with typed cells, number formats, a bold frozen header and an autofilter. Chart blocks are not drawn (a note
 * on the Summary sheet lists them): use the HTML, PDF or PNG export for pictures.
 *
 * Choices (the contract leaves them open):
 * - Dates and datetimes are written as Excel dates holding the wall-clock time of the run's time zone (a workbook has
 *   no zone), so the cell shows what the report shows.
 * - `percent` values are percentages already (25 = 25%): the number stays 25 and the cell format is `#,##0.0"%"`, so a sum
 *   or a chart in Excel works on the same numbers as the report. (`change` of a stat is a fraction and uses `0.0%`.)
 * - `duration` (milliseconds) is written as a fraction of a day with `[h]:mm:ss`; `bytes` as a plain number.
 * - A string is always a string: a value starting with `=` is stored as text, never as a formula.
 */
import ExcelJS from 'exceljs';
import { formatValue, orderedDatasets, type IReportExporter, type ReportBlock, type ReportColumn, type ReportDatasetResult, type ReportDefinition, type ReportRun } from '@qodalis/cli-server-plugin-reports';

export const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const MS_PER_DAY = 86_400_000;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_WIDTH = 60;
const MIN_WIDTH = 8;
const WIDTH_SAMPLE = 1000;
const HEADER_FILL = 'FFF3F4F6';

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Control characters XML cannot hold. */
function cleanText(s: string): string {
    return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

/** An instant as the Date whose UTC parts are the wall-clock parts of `timeZone` (what Excel shows). */
function wallClock(ms: number, timeZone: string): Date {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(ms));
    const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const d = new Date(0);
    d.setUTCFullYear(n('year'), n('month') - 1, n('day'));
    d.setUTCHours(n('hour'), n('minute'), n('second'), ms % 1000 < 0 ? 1000 + (ms % 1000) : ms % 1000);
    return d;
}

function parseDate(v: unknown, timeZone: string, dateOnly: boolean): Date | undefined {
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : wallClock(v.getTime(), timeZone);
    if (typeof v !== 'string') return undefined;
    const text = v.trim();
    const d = DATE_ONLY.exec(text);
    if (d) return new Date(Date.UTC(+d[1], +d[2] - 1, +d[3]));
    // A text without a zone is UTC (the wire format of the reports plugin)
    const iso = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(' ', 'T')}Z`;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return undefined;
    const local = wallClock(ms, timeZone);
    return dateOnly ? new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())) : local;
}

function toNumber(v: unknown): number | undefined {
    if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
    if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : undefined;
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        // A bigint above 2^53 comes as a string: it stays text rather than losing digits
        return Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n)) ? n : undefined;
    }
    return undefined;
}

function decimalsFormat(decimals: number | undefined, whole: boolean): string {
    const d = decimals ?? (whole ? 0 : undefined);
    if (d === undefined) return 'General';
    return d <= 0 ? '#,##0' : `#,##0.${'0'.repeat(Math.min(d, 15))}`;
}

function currencyCode(code: string | undefined): string | undefined {
    const c = (code ?? '').replace(/[^A-Za-z]/g, '').toUpperCase();
    return c || undefined;
}

/** The effective display format of a column (the column's `format`, else its type's). */
function effectiveFormat(column: Partial<ReportColumn>): string | undefined {
    return column.format ?? (column.type === 'date' ? 'date' : column.type === 'datetime' ? 'datetime' : column.type === 'duration' ? 'duration' : column.type === 'number' || column.type === 'integer' ? 'number' : undefined);
}

/** The Excel number format of a cell; `currency` is the code of the row (`currencyColumn`) or of the column. */
export function numberFormat(column: Partial<ReportColumn>, currency?: string): string | undefined {
    switch (effectiveFormat(column)) {
        case 'number':
            return decimalsFormat(column.decimals, column.type === 'integer');
        case 'percent':
            return `${decimalsFormat(column.decimals ?? 1, false)}"%"`;
        case 'currency': {
            const code = currencyCode(currency ?? column.currency);
            return code ? `${decimalsFormat(column.decimals ?? 2, false)} "${code}"` : decimalsFormat(column.decimals ?? 2, false);
        }
        case 'bytes':
            return '#,##0';
        case 'duration':
            return '[h]:mm:ss';
        case 'date':
            return 'yyyy-mm-dd';
        case 'datetime':
            return 'yyyy-mm-dd hh:mm';
        default:
            return undefined;
    }
}

interface Cell {
    value: ExcelJS.CellValue;
    format?: string;
}

/** A report value as a typed cell. */
function typedCell(v: unknown, column: ReportColumn, row: unknown[], columns: ReportColumn[], timeZone: string): Cell {
    if (v === null || v === undefined) return { value: null };
    const f = effectiveFormat(column);
    const currency = column.currencyColumn ? String(row[columns.findIndex((c) => c.key === column.currencyColumn)] ?? '') || undefined : undefined;
    const format = numberFormat(column, currency);
    if (column.type === 'boolean') {
        if (typeof v === 'boolean') return { value: v };
        if (v === 'true' || v === 'false') return { value: v === 'true' };
        if (v === 1 || v === 0) return { value: v === 1 };
    } else if (column.type === 'date' || column.type === 'datetime' || f === 'date' || f === 'datetime') {
        const d = parseDate(v, timeZone, column.type === 'date' || f === 'date');
        if (d) return { value: d, format: format ?? (column.type === 'date' ? 'yyyy-mm-dd' : 'yyyy-mm-dd hh:mm') };
    } else if (column.type === 'duration') {
        const n = toNumber(v);
        if (n !== undefined) return { value: n / MS_PER_DAY, format: '[h]:mm:ss' };
    } else if (column.type === 'number' || column.type === 'integer') {
        const n = toNumber(v);
        if (n !== undefined) return { value: n, ...(format ? { format } : {}) };
    }
    if (typeof v === 'number' && Number.isFinite(v)) return { value: v, ...(format ? { format } : {}) };
    if (typeof v === 'boolean') return { value: v };
    if (v instanceof Date) return { value: String(v.toISOString()) };
    return { value: cleanText(typeof v === 'object' ? JSON.stringify(v) : String(v)) };
}

/** A sheet name: no `[]:*?/\`, no apostrophe at the ends, at most 31 characters, unique (case-insensitive) among `used`. */
export function sheetName(id: string, used: Set<string>): string {
    const clean = id.replace(/[[\]:*?/\\]/g, '_').replace(/^'+|'+$/g, '').trim() || 'Sheet';
    let name = clean.slice(0, 31);
    for (let n = 2; used.has(name.toLowerCase()); n++) {
        const suffix = `_${n}`;
        name = `${clean.slice(0, 31 - suffix.length)}${suffix}`;
    }
    used.add(name.toLowerCase());
    return name;
}

function columnLabel(c: ReportColumn): string {
    return cleanText(c.label ?? c.key);
}

function addDatasetSheet(wb: ExcelJS.Workbook, name: string, ds: ReportDatasetResult, tz: string): void {
    const ws = wb.addWorksheet(name);
    if (ds.error) {
        ws.getCell('A1').value = 'This dataset failed';
        ws.getCell('A1').font = { bold: true };
        ws.getCell('A2').value = cleanText(ds.error.message);
        ws.getCell('B2').value = cleanText(ds.error.code);
        ws.getColumn(1).width = MAX_WIDTH;
        return;
    }
    const shown = ds.columns.map((column, index) => ({ column, index })).filter((c) => !c.column.hidden);
    const widths = shown.map(({ column }) => columnLabel(column).length + 2);
    const header = ws.addRow(shown.map(({ column }) => columnLabel(column)));
    header.font = { bold: true };
    header.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
    });
    ds.rows.forEach((r, rowIndex) => {
        const row = ws.addRow([]);
        shown.forEach(({ column, index }, c) => {
            const cell = typedCell(r[index], column, r, ds.columns, tz);
            if (cell.value === null) return;
            const target = row.getCell(c + 1);
            target.value = cell.value;
            if (cell.format && cell.format !== 'General') target.numFmt = cell.format;
            if (rowIndex < WIDTH_SAMPLE) {
                const text = cell.value instanceof Date || typeof cell.value === 'number' ? formatValue(r[index], undefined, column, tz) : String(cell.value);
                widths[c] = Math.max(widths[c], Math.min(text.length + 2, MAX_WIDTH));
            }
        });
    });
    widths.forEach((w, i) => {
        ws.getColumn(i + 1).width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, w));
    });
    if (shown.length > 0) {
        ws.views = [{ state: 'frozen', ySplit: 1 }];
        ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: shown.length } };
    }
}

function paramText(v: unknown, tz: string): string {
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) return v.join(', ');
    if (typeof v === 'object') {
        const r = v as { from?: string; to?: string };
        if (r.from && r.to) return `${formatValue(r.from, 'datetime', undefined, tz)} → ${formatValue(r.to, 'datetime', undefined, tz)}`;
        return JSON.stringify(v);
    }
    return String(v);
}

function addSummarySheet(wb: ExcelJS.Workbook, name: string, run: ReportRun, def: ReportDefinition): void {
    const tz = run.timeZone;
    const ws = wb.addWorksheet(name);
    ws.getColumn(1).width = 28;
    ws.getColumn(2).width = 36;
    ws.getColumn(3).width = 16;
    const heading = (text: string) => {
        ws.addRow([]);
        ws.addRow([text]).font = { bold: true, size: 12 };
    };

    const title = ws.addRow([cleanText(run.reportTitle)]);
    title.font = { bold: true, size: 16 };
    if (def.description) ws.addRow([cleanText(def.description)]).font = { color: { argb: 'FF6B7280' } };
    ws.addRow([]);
    const started = parseDate(run.startedAt, tz, false);
    const runTime = ws.addRow(['Run time', started ?? run.startedAt]);
    if (started) runTime.getCell(2).numFmt = 'yyyy-mm-dd hh:mm:ss';
    runTime.getCell(2).alignment = { horizontal: 'left' };
    ws.addRow(['Time zone', tz]);
    ws.addRow(['Status', run.status]);

    if (def.parameters.length > 0) {
        heading('Parameters');
        for (const p of def.parameters) ws.addRow([cleanText(p.label || p.key), cleanText(paramText(run.params[p.key], tz))]);
    }

    const stats = def.blocks.filter((b): b is Extract<ReportBlock, { type: 'stat' }> => b.type === 'stat');
    if (stats.length > 0) {
        heading('Stats');
        const head = ws.addRow(['Stat', 'Value', 'Change']);
        head.font = { bold: true };
        for (const b of stats) {
            const s = run.stats[b.id];
            const col = run.datasets[b.dataset]?.columns.find((c) => c.key === b.value) ?? def.datasets.find((d) => d.id === b.dataset)?.columns?.find((c) => c.key === b.value);
            const row = ws.addRow([cleanText(b.label ?? b.title ?? b.value)]);
            if (s && s.value !== null && s.value !== undefined) {
                const cell = row.getCell(2);
                cell.value = s.value;
                const result = run.datasets[b.dataset];
                const at = col?.currencyColumn && result ? result.columns.findIndex((c) => c.key === col.currencyColumn) : -1;
                const code = at >= 0 ? String(result!.rows[0]?.[at] ?? '') || undefined : undefined;
                const format = numberFormat({ ...(col ?? { type: 'number' as const }), ...(b.format ? { format: b.format } : {}) }, col?.currency ? undefined : code);
                if (format && format !== 'General') cell.numFmt = format;
                cell.alignment = { horizontal: 'left' };
            }
            if (s?.change !== undefined && s.change !== null) {
                const cell = row.getCell(3);
                cell.value = s.change;
                cell.numFmt = '+0.0%;-0.0%;0.0%';
            }
        }
    }

    const charts = def.blocks.filter((b) => b.type === 'chart');
    if (charts.length > 0) {
        heading('Charts');
        ws.addRow([`${charts.length === 1 ? 'The chart is' : 'The charts are'} not drawn in the workbook (use the HTML, PDF or PNG export): ${charts.map((b) => cleanText(b.title ?? b.id)).join(', ')}`]);
    }
}

/** Builds the workbook of a run. */
export async function buildWorkbook(run: ReportRun, definition: ReportDefinition): Promise<ExcelJS.Workbook> {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Qodalis CLI reports';
    wb.title = cleanText(run.reportTitle);
    wb.created = new Date(run.startedAt);
    const used = new Set<string>();
    addSummarySheet(wb, sheetName('Summary', used), run, definition);
    for (const [id, ds] of orderedDatasets(run, definition)) addDatasetSheet(wb, sheetName(id, used), ds, run.timeZone);
    return wb;
}

/** `xlsx`: the run as a workbook. */
export const xlsxExporter: IReportExporter = {
    format: 'xlsx',
    title: 'Excel',
    contentType: XLSX_CONTENT_TYPE,
    extension: 'xlsx',
    async export(run, definition) {
        const wb = await buildWorkbook(run, definition);
        return Buffer.from(await wb.xlsx.writeBuffer());
    },
};
