/** Display formatting of cell values (tables of the HTML export, axis labels). Locale-neutral: en-US digits. */
import type { ColumnFormat, ReportBlock, ReportColumn, ReportDefinition, ReportRun } from './model';
import { localParts } from './time';

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

export function formatNumber(n: number, decimals?: number): string {
    return new Intl.NumberFormat('en-US', decimals === undefined ? { maximumFractionDigits: 2 } : { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(n);
}

/** `1h 2m 3s` from milliseconds. */
export function formatDuration(ms: number): string {
    if (!Number.isFinite(ms)) return '';
    if (Math.abs(ms) < 1000) return `${Math.round(ms)}ms`;
    let s = Math.floor(Math.abs(ms) / 1000);
    const days = Math.floor(s / 86400);
    s -= days * 86400;
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    const parts = [days && `${days}d`, h && `${h}h`, m && `${m}m`, (s || (!days && !h && !m)) && `${s}s`].filter(Boolean);
    return `${ms < 0 ? '-' : ''}${parts.join(' ')}`;
}

export function formatBytes(n: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let v = Math.abs(n);
    let u = 0;
    while (v >= 1024 && u < units.length - 1) {
        v /= 1024;
        u++;
    }
    return `${n < 0 ? '-' : ''}${u === 0 ? Math.round(v) : formatNumber(v, 1)} ${units[u]}`;
}

/** A date or datetime (ISO text) as `yyyy-MM-dd` / `yyyy-MM-dd HH:mm` in the zone. */
export function formatDateValue(v: unknown, kind: 'date' | 'datetime', timeZone: string): string {
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    const ms = typeof v === 'string' ? Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(v) ? v : `${v.replace(' ', 'T')}Z`) : NaN;
    if (Number.isNaN(ms)) return String(v);
    const p = localParts(ms, timeZone);
    const day = `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
    return kind === 'date' ? day : `${day} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** Formats a value for display by a format (or the column's type). `percent` values are percentages already (25 = 25%). */
export function formatValue(v: unknown, format: ColumnFormat | undefined, column?: Partial<ReportColumn>, timeZone = 'UTC', currencyOf?: string): string {
    if (v === null || v === undefined) return '';
    const f = format ?? column?.format ?? (column?.type === 'date' ? 'date' : column?.type === 'datetime' ? 'datetime' : column?.type === 'duration' ? 'duration' : column?.type === 'number' || column?.type === 'integer' ? 'number' : undefined);
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined;
    switch (f) {
        case 'number':
            return n === undefined ? String(v) : formatNumber(n, column?.decimals ?? (column?.type === 'integer' ? 0 : undefined));
        case 'percent':
            return n === undefined ? String(v) : `${formatNumber(n, column?.decimals ?? 1)}%`;
        case 'currency': {
            if (n === undefined) return String(v);
            const cur = currencyOf ?? column?.currency;
            const d = column?.decimals ?? 2;
            return cur ? `${formatNumber(n, d)} ${cur}` : formatNumber(n, d);
        }
        case 'bytes':
            return n === undefined ? String(v) : formatBytes(n);
        case 'duration':
            return n === undefined ? String(v) : formatDuration(n);
        case 'date':
            return formatDateValue(v, 'date', timeZone);
        case 'datetime':
            return formatDateValue(v, 'datetime', timeZone);
        default:
            return typeof v === 'object' ? JSON.stringify(v) : String(v);
    }
}

/** A short axis label: 1.2k, 3.4M. */
export function compactNumber(n: number): string {
    const a = Math.abs(n);
    if (a >= 1e9) return `${formatNumber(n / 1e9, 1).replace(/\.0$/, '')}B`;
    if (a >= 1e6) return `${formatNumber(n / 1e6, 1).replace(/\.0$/, '')}M`;
    if (a >= 1e4) return `${formatNumber(n / 1e3, 1).replace(/\.0$/, '')}k`;
    return formatNumber(n);
}

/**
 * The display text of a stat block, as the Console shows it: the block's format over its column's, the column's decimals and
 * currency (else the first row's value of its `currencyColumn`). `–` without a value.
 */
export function formatStat(block: Extract<ReportBlock, { type: 'stat' }>, run: ReportRun, definition: ReportDefinition): string {
    const stat = run.stats[block.id];
    if (!stat || stat.value === null || stat.value === undefined) return '–';
    const result = run.datasets[block.dataset];
    const column = result?.columns.find((c) => c.key === block.value) ?? definition.datasets.find((d) => d.id === block.dataset)?.columns?.find((c) => c.key === block.value);
    let currency = column?.currency;
    if (!currency && column?.currencyColumn && result) {
        const at = result.columns.findIndex((c) => c.key === column.currencyColumn);
        const code = at >= 0 ? result.rows[0]?.[at] : undefined;
        if (code !== null && code !== undefined && String(code) !== '') currency = String(code);
    }
    return formatValue(stat.value, block.format, column, run.timeZone, currency);
}
