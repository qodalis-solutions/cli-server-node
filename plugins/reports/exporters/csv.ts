import { ReportError, type IReportExporter, type ReportColumn, type ReportDatasetResult, type ReportRun } from '../model';
import { exportFileName, orderedDatasets, requireDataset, visibleColumns } from './common';
import { zipStore } from './zip';

/** One CSV field (RFC 4180): quoted when it holds the separator, a quote, CR or LF; quotes doubled. */
export function csvField(v: unknown, separator = ','): string {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return s.includes(separator) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Formula injection guard: a value of a text column (not number, integer or boolean; never a JS number or boolean) whose
 * text starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'`, so a spreadsheet shows it as text.
 */
export function guardFormula(v: unknown, type: ReportColumn['type']): unknown {
    if (typeof v !== 'string' || type === 'number' || type === 'integer' || type === 'boolean') return v;
    return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

/** The CSV text of rows: a header of labels (or keys), CRLF line ends, no BOM. */
export function csvText(columns: ReportColumn[], rows: unknown[][], separator = ','): string {
    const shown = visibleColumns(columns);
    const lines = [shown.map((c) => csvField(c.column.label ?? c.column.key, separator)).join(separator)];
    for (const r of rows) lines.push(shown.map((c) => csvField(guardFormula(r[c.index], c.column.type), separator)).join(separator));
    return `${lines.join('\r\n')}\r\n`;
}

const BOM = '﻿';

function separatorOf(options: { separator?: unknown }): string {
    const s = options.separator;
    if (s === undefined || s === 'comma' || s === ',') return ',';
    if (s === 'semicolon' || s === ';') return ';';
    throw ReportError.of('invalid_parameter', 'separator is comma or semicolon', { parameter: 'separator' });
}

const usable = (ds: ReportDatasetResult) => !ds.error;

export const csvExporter: IReportExporter = {
    format: 'csv',
    title: 'CSV',
    contentType: 'text/csv; charset=utf-8',
    extension: 'csv',
    describe(run, options) {
        return options.dataset || Object.values(run.datasets).filter(usable).length === 1 ? { contentType: 'text/csv; charset=utf-8', extension: 'csv' } : { contentType: 'application/zip', extension: 'zip' };
    },
    export(run: ReportRun, definition, options) {
        const sep = separatorOf(options);
        const ids = orderedDatasets(run, definition).filter(([, d]) => usable(d)).map(([id]) => id);
        const one = options.dataset ? String(options.dataset) : ids.length === 1 ? ids[0] : undefined;
        if (one) {
            const ds = requireDataset(run, one);
            if (ds.error) throw ReportError.of('not_found', `the dataset "${one}" failed: ${ds.error.message}`);
            return Buffer.from(BOM + csvText(ds.columns, ds.rows, sep), 'utf8');
        }
        return zipStore(
            ids.map((id) => ({ name: `${id}.csv`, data: Buffer.from(BOM + csvText(run.datasets[id].columns, run.datasets[id].rows, sep), 'utf8') })),
            new Date(run.startedAt),
        );
    },
};

/** The file name of a CSV export (a zip when every dataset is exported). */
export function csvFileName(run: ReportRun, options: { dataset?: string }): string {
    const ext = csvExporter.describe!(run, options as never).extension;
    return exportFileName(run, ext, options.dataset);
}
