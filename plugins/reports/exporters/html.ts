import { formatValue } from '../format';
import { toNumber } from '../chart-data';
import { renderMarkdown } from '../markdown';
import type { ColumnFormat, IReportExporter, ReportBlock, ReportColumn, ReportDatasetResult, ReportDefinition, ReportRun } from '../model';
import { escapeXml, renderChartSvg } from '../svg';
import { orderedDatasets, visibleColumns } from './common';
import { formatDateValue } from '../format';

const esc = escapeXml;

const CSS = `
*{box-sizing:border-box}body{margin:0;padding:24px;font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#111827;background:#fff}
h1{font-size:24px;margin:0 0 4px}h2{font-size:16px;margin:0 0 8px}.muted{color:#6b7280;font-size:12px}
.meta{margin:8px 0 20px;padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;font-size:12px}
.meta span{display:inline-block;margin-right:16px}.grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:16px}
.block{border:1px solid #e5e7eb;border-radius:8px;padding:12px;min-width:0;break-inside:avoid;overflow:auto}
.stat .value{font-size:28px;font-weight:600}.stat .change{font-size:12px}.up{color:#047857}.down{color:#b91c1c}
table{border-collapse:collapse;width:100%;font-size:12px}th,td{padding:4px 8px;border-bottom:1px solid #e5e7eb;text-align:left;white-space:nowrap}
th{background:#f9fafb;font-weight:600}td.n,th.n{text-align:right}tfoot td{font-weight:600;border-top:2px solid #d1d5db}
.err{color:#b91c1c}.badge{display:inline-block;padding:0 6px;border-radius:9999px;background:#e0e7ff;color:#3730a3}
svg{max-width:100%;height:auto}pre{background:#f3f4f6;padding:8px;border-radius:6px;overflow:auto}
@media (max-width:700px){.grid{grid-template-columns:1fr}.grid>.block{grid-column:auto!important}}
@media print{body{padding:0}.block{border-color:#d1d5db}table{font-size:10px}.grid{gap:10px}}
@page{margin:14mm}`;

function paramText(v: unknown, tz: string): string {
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) return v.join(', ');
    if (typeof v === 'object') {
        const r = v as { from?: string; to?: string };
        if (r.from && r.to) return `${formatDateValue(r.from, 'datetime', tz)} → ${formatDateValue(r.to, 'datetime', tz)}`;
        return JSON.stringify(v);
    }
    return String(v);
}

function cell(v: unknown, col: ReportColumn, row: unknown[], columns: ReportColumn[], tz: string): string {
    if (v === null || v === undefined) return '';
    const currency = col.currencyColumn ? String(row[columns.findIndex((c) => c.key === col.currencyColumn)] ?? '') || undefined : undefined;
    const text = esc(formatValue(v, undefined, col, tz, currency));
    return col.format === 'badge' ? `<span class="badge">${text}</span>` : text;
}

function table(ds: ReportDatasetResult, block: Extract<ReportBlock, { type: 'table' }>, tz: string): string {
    if (ds.error) return `<p class="err">${esc(ds.error.message)}</p>`;
    const shown = visibleColumns(ds.columns, block.columns);
    let rows = ds.rows;
    if (block.sort) {
        const i = ds.columns.findIndex((c) => c.key === block.sort!.column);
        if (i >= 0) {
            const dir = block.sort.desc ? -1 : 1;
            rows = [...rows].sort((a, b) => {
                const x = a[i];
                const y = b[i];
                if (x === y) return 0;
                if (x === null || x === undefined) return 1;
                if (y === null || y === undefined) return -1;
                const nx = toNumber(x);
                const ny = toNumber(y);
                return dir * (nx !== undefined && ny !== undefined ? nx - ny : String(x) < String(y) ? -1 : 1);
            });
        }
    }
    const numeric = (c: ReportColumn) => c.type === 'number' || c.type === 'integer' || c.type === 'duration';
    const head = shown.map(({ column }) => `<th${numeric(column) ? ' class="n"' : ''}>${esc(column.label ?? column.key)}</th>`).join('');
    const body = rows.map((r) => `<tr>${shown.map(({ column, index }) => `<td${numeric(column) ? ' class="n"' : ''}>${cell(r[index], column, r, ds.columns, tz)}</td>`).join('')}</tr>`).join('');
    let foot = '';
    if (block.totals?.length) {
        foot = `<tfoot><tr>${shown
            .map(({ column, index }, n) => {
                if (!block.totals!.includes(column.key)) return `<td>${n === 0 ? 'Total' : ''}</td>`;
                const sum = rows.reduce((a, r) => a + (toNumber(r[index]) ?? 0), 0);
                return `<td class="n">${esc(formatValue(sum, undefined, column, tz))}</td>`;
            })
            .join('')}</tr></tfoot>`;
    }
    const note = ds.truncated ? `<p class="muted">Showing the first ${ds.rowCount} rows.</p>` : '';
    return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table>${note}`;
}

function percent(n: number): string {
    return `${n >= 0 ? '+' : ''}${(Math.round(n * 1000) / 10).toString()}%`;
}

function block(b: ReportBlock, run: ReportRun, def: ReportDefinition): string {
    const tz = run.timeZone;
    const title = b.title ? `<h2>${esc(b.title)}</h2>` : '';
    const span = `style="grid-column:span ${b.width ?? 12}"`;
    switch (b.type) {
        case 'text':
            return `<section class="block" ${span}>${title}${renderMarkdown(run.texts[b.id] ?? b.markdown)}</section>`;
        case 'stat': {
            const s = run.stats[b.id];
            const ds = def.datasets.find((d) => d.id === b.dataset);
            const col = run.datasets[b.dataset]?.columns.find((c) => c.key === b.value) ?? ds?.columns?.find((c) => c.key === b.value);
            const value = s && s.value !== null ? formatValue(s.value, b.format, col, tz) : '–';
            const change = s?.change !== undefined && s.change !== null ? `<div class="change ${s.change >= 0 ? 'up' : 'down'}">${esc(percent(s.change))} vs previous period</div>` : '';
            const err = run.datasets[b.dataset]?.error ? `<div class="err">${esc(run.datasets[b.dataset].error!.message)}</div>` : '';
            return `<section class="block stat" ${span}>${title}<div class="muted">${esc(b.label ?? b.value)}</div><div class="value">${esc(value)}</div>${change}${err}</section>`;
        }
        case 'table':
            return `<section class="block" ${span}>${title}${table(run.datasets[b.dataset] ?? { columns: [], rows: [], rowCount: 0, truncated: false }, b, tz)}</section>`;
        default: {
            const data = run.charts[b.id];
            const err = run.datasets[b.dataset]?.error;
            const c = b.chart;
            const svg = data
                ? renderChartSvg(data, { width: 760, height: 340, format: c.yFormat as ColumnFormat | undefined, format2: c.y2Format, stacked: c.stacked, horizontal: c.horizontal, percent: c.percent, timeZone: tz }).replace(' xmlns="http://www.w3.org/2000/svg"', '')
                : '';
            return `<section class="block" ${span}>${title}${err ? `<p class="err">${esc(err.message)}</p>` : svg}</section>`;
        }
    }
}

/** One self-contained page: title, parameters, run time, blocks in a 12-column grid (stats, tables, inline SVG charts, text), print CSS. */
export const htmlExporter: IReportExporter = {
    format: 'html',
    title: 'HTML',
    contentType: 'text/html; charset=utf-8',
    extension: 'html',
    export(run, definition) {
        const tz = run.timeZone;
        const params = definition.parameters
            .map((p) => `<span><b>${esc(p.label || p.key)}:</b> ${esc(paramText(run.params[p.key], tz))}</span>`)
            .join('');
        const failed = orderedDatasets(run, definition).filter(([, d]) => d.error);
        const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(run.reportTitle)}</title>
<style>${CSS}</style></head>
<body>
<h1>${esc(run.reportTitle)}</h1>
${definition.description ? `<div class="muted">${esc(definition.description)}</div>` : ''}
<div class="meta"><span><b>Run:</b> ${esc(formatDateValue(run.startedAt, 'datetime', tz))} (${esc(tz)})</span><span><b>Status:</b> ${esc(run.status)}</span>${params}</div>
${failed.length ? `<p class="err">${failed.map(([id, d]) => `${esc(id)}: ${esc(d.error!.message)}`).join('<br>')}</p>` : ''}
<main class="grid">
${definition.blocks.map((b) => block(b, run, definition)).join('\n')}
</main>
</body></html>
`;
        return Buffer.from(html, 'utf8');
    },
};
