/**
 * Runs a report: resolves the parameters, runs the datasets (at most 4 at once) through an injected executor, infers
 * column types, and computes stats, chart data and texts. It knows nothing about the data explorer, storage or HTTP.
 */
import { randomUUID } from 'crypto';
import { computeChartData, aggregate, toNumber } from './chart-data';
import {
    ReportError,
    type ReportBlock,
    type ReportColumn,
    type ReportChartData,
    type ReportDataset,
    type ReportDatasetResult,
    type ReportDefinition,
    type ReportRun,
    type ReportRunStatus,
    type ReportStat,
    type ReportTrigger,
    type ColumnType,
} from './model';
import { renderTemplate } from './template';
import { localParts, parseInstant, type TimeBucket } from './time';
import { resolveParams } from './validation';

/** What a dataset executor answers: rows as arrays (with `columns`) or objects; `truncated` when the source capped them. */
export interface ExecutedDataset {
    columns?: (string | Partial<ReportColumn> & { key: string })[];
    rows: unknown[][] | Record<string, unknown>[];
    truncated?: boolean;
}

export interface ExecuteContext {
    /** The resolved report parameters (dateRange as `{ from, to }`), for handlers. */
    resolved: Record<string, unknown>;
    timeZone: string;
    user?: string;
    maxRows: number;
}

/** `boundParams`: report parameters by name (dateRange `p` as `p_from`, `p_to`) plus the dataset's `params` mappings. */
export type ExecuteDataset = (dataset: ReportDataset, boundParams: Record<string, unknown>, signal: AbortSignal, context: ExecuteContext) => ExecutedDataset | Promise<ExecutedDataset>;

export interface RunReportOptions {
    definition: ReportDefinition;
    params?: Record<string, unknown>;
    timeZone?: string;
    user?: string;
    trigger?: ReportTrigger;
    /** The start of the run (default: the current time); presets resolve against it. */
    now?: Date | number;
    maxRows: number;
    timeoutMs: number;
    executeDataset: ExecuteDataset;
    /** An id for the run (default: a UUID). */
    runId?: string;
}

export const MAX_PARALLEL_DATASETS = 4;
const INFER_SAMPLE = 100;

const isRange = (v: unknown): v is { from: string; to: string } => !!v && typeof v === 'object' && typeof (v as { from?: unknown }).from === 'string' && typeof (v as { to?: unknown }).to === 'string';

/** Binds the report parameters for a dataset: by name (`p_from`/`p_to` for dateRange), then the dataset's `params` mappings. */
export function bindParams(def: Pick<ReportDefinition, 'parameters'>, dataset: Pick<ReportDataset, 'params'>, resolved: Record<string, unknown>): Record<string, unknown> {
    const bound: Record<string, unknown> = {};
    for (const p of def.parameters) {
        const v = resolved[p.key];
        if (p.type === 'dateRange') {
            bound[`${p.key}_from`] = isRange(v) ? v.from : null;
            bound[`${p.key}_to`] = isRange(v) ? v.to : null;
        } else bound[p.key] = v ?? null;
    }
    for (const [name, ref] of Object.entries(dataset.params ?? {})) {
        const [key, sub] = ref.split('.', 2);
        const v = resolved[key];
        bound[name] = sub && v && typeof v === 'object' ? (v as Record<string, unknown>)[sub] ?? null : v ?? null;
    }
    return bound;
}

/** The range shifted back by its own length. */
export function previousRange(range: { from: string; to: string }): { from: string; to: string } {
    const from = Date.parse(range.from);
    const to = Date.parse(range.to);
    return { from: new Date(from - (to - from)).toISOString(), to: new Date(from).toISOString() };
}

/** Cell values as they go on the wire: ISO dates, numbers (bigint above 2^53 as text), null for undefined. */
export function wireValue(v: unknown): unknown {
    if (v === undefined || v === null) return null;
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
    if (typeof v === 'bigint') return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (v instanceof Uint8Array) return Buffer.from(v).toString('base64');
    return v;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** The type of a column from its first non-null values (section 5). */
export function inferColumnType(values: unknown[]): ColumnType {
    const sample = values.filter((v) => v !== null && v !== undefined).slice(0, INFER_SAMPLE);
    if (sample.length === 0) return 'string';
    if (sample.every((v) => typeof v === 'boolean')) return 'boolean';
    if (sample.every((v) => typeof v === 'number')) return sample.every((v) => Number.isInteger(v)) ? 'integer' : 'number';
    if (sample.every((v) => typeof v === 'string' && ISO_DATE.test(v) && parseInstant(v, 'UTC') !== undefined)) return 'date';
    if (sample.every((v) => typeof v === 'string' && ISO_DATETIME.test(v) && parseInstant(v, 'UTC') !== undefined)) return 'datetime';
    return 'string';
}

/** Rows as arrays plus the final columns (the definition's types, labels and formats win; missing ones are inferred). */
export function normalizeDataset(ds: ReportDataset, executed: ExecutedDataset, maxRows: number): ReportDatasetResult {
    const rowsIn = executed.rows ?? [];
    let keys: string[];
    let partial = new Map<string, Partial<ReportColumn>>();
    if (executed.columns && executed.columns.length > 0) {
        keys = executed.columns.map((c) => (typeof c === 'string' ? c : c.key));
        for (const c of executed.columns) if (typeof c !== 'string') partial.set(c.key, c);
    } else if (rowsIn.length > 0 && !Array.isArray(rowsIn[0])) {
        keys = Object.keys(rowsIn[0] as Record<string, unknown>);
    } else if (ds.columns && ds.columns.length > 0) {
        keys = ds.columns.map((c) => c.key);
    } else keys = [];
    const arrays: unknown[][] = rowsIn.map((r) => {
        const row = Array.isArray(r) ? r : keys.map((k) => (r as Record<string, unknown>)[k]);
        return row.map(wireValue);
    });
    const truncated = !!executed.truncated || arrays.length > maxRows;
    const rows = arrays.length > maxRows ? arrays.slice(0, maxRows) : arrays;
    const declared = new Map((ds.columns ?? []).map((c) => [c.key, c]));
    const columns: ReportColumn[] = keys.map((key, i) => {
        const d = declared.get(key);
        const s = partial.get(key);
        const type = d?.type ?? (s?.type as ColumnType | undefined) ?? inferColumnType(rows.map((r) => r[i]));
        return { ...s, ...d, key, type };
    });
    return { columns, rows, rowCount: rows.length, truncated };
}

async function pool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
    const results: T[] = new Array(tasks.length);
    let next = 0;
    const worker = async () => {
        while (next < tasks.length) {
            const i = next++;
            results[i] = await tasks[i]();
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
    return results;
}

function errorOf(e: unknown): { code: string; message: string } {
    if (e instanceof ReportError) return { code: e.code, message: e.message };
    const code = typeof (e as { code?: unknown })?.code === 'string' ? ((e as { code: string }).code as string) : 'dataset_failed';
    return { code, message: e instanceof Error ? e.message : String(e) };
}

/** Runs one aggregate over a column of a dataset result. */
function statValue(result: ReportDatasetResult, column: string, kind: NonNullable<Extract<ReportBlock, { type: 'stat' }>['aggregate']>): number | null {
    const i = result.columns.findIndex((c) => c.key === column);
    if (i < 0) return null;
    const nums: number[] = [];
    for (const r of result.rows) {
        const v = r[i];
        if (kind === 'count') {
            if (v !== null && v !== undefined) nums.push(1);
        } else {
            const n = toNumber(v);
            if (n !== undefined) nums.push(n);
        }
    }
    return aggregate(nums, kind) ?? null;
}

export async function runReport(options: RunReportOptions): Promise<ReportRun> {
    const { definition: def, maxRows, executeDataset } = options;
    const timeZone = options.timeZone ?? 'UTC';
    const started = Date.now();
    const nowMs = options.now === undefined ? started : options.now instanceof Date ? options.now.getTime() : options.now;
    const resolved = resolveParams(def, options.params, timeZone, nowMs);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, options.timeoutMs);
    const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(ReportError.of('timeout', `the run took longer than ${Math.round(options.timeoutMs / 1000)} seconds`)), { once: true });
    });
    aborted.catch(() => undefined);
    const context: ExecuteContext = { resolved, timeZone, user: options.user, maxRows };

    const execute = async (ds: ReportDataset, bound: Record<string, unknown>): Promise<ReportDatasetResult> => {
        if (controller.signal.aborted) throw ReportError.of('timeout', 'the run timed out before this dataset started');
        const executed = await Promise.race([Promise.resolve(executeDataset(ds, bound, controller.signal, context)), aborted]);
        return normalizeDataset(ds, executed, maxRows);
    };

    const datasets: Record<string, ReportDatasetResult> = {};
    const finish = async (): Promise<ReportRun> => {
        const results = await pool(
            def.datasets.map((ds) => async (): Promise<ReportDatasetResult> => {
                try {
                    return await execute(ds, bindParams(def, ds, resolved));
                } catch (e) {
                    return { columns: [], rows: [], rowCount: 0, truncated: false, error: errorOf(e) };
                }
            }),
            MAX_PARALLEL_DATASETS,
        );
        // The definition's order, never the order the datasets finished in
        for (const [i, ds] of def.datasets.entries()) datasets[ds.id] = results[i];

        const ranges = def.parameters.filter((p) => p.type === 'dateRange');
        const range = ranges.length === 1 && isRange(resolved[ranges[0].key]) ? (resolved[ranges[0].key] as { from: string; to: string }) : undefined;
        const stats: Record<string, ReportStat> = {};
        const charts: Record<string, ReportChartData> = {};
        const previous = new Map<string, ReportDatasetResult | null>();

        // Previous-period datasets run again with the shifted range
        const compareDatasets = new Set<string>();
        for (const b of def.blocks) if (b.type === 'stat' && b.compare && range && !datasets[b.dataset]?.error) compareDatasets.add(b.dataset);
        await pool(
            [...compareDatasets].map((id) => async () => {
                const ds = def.datasets.find((d) => d.id === id)!;
                const shifted = { ...resolved, [ranges[0].key]: previousRange(range!) };
                try {
                    previous.set(id, await execute(ds, bindParams(def, ds, shifted)));
                } catch {
                    previous.set(id, null);
                }
            }),
            MAX_PARALLEL_DATASETS,
        );

        for (const b of def.blocks) {
            if (b.type === 'stat') {
                const result = datasets[b.dataset];
                if (!result || result.error) {
                    stats[b.id] = { value: null };
                    continue;
                }
                const kind = b.aggregate ?? 'first';
                const stat: ReportStat = { value: statValue(result, b.value, kind) };
                if (b.compare) {
                    const prev = previous.get(b.dataset);
                    const pv = prev ? statValue(prev, b.value, kind) : null;
                    stat.previous = pv;
                    stat.change = pv === null || stat.value === null || pv === 0 ? null : (stat.value - pv) / Math.abs(pv);
                }
                if (b.sparkline) {
                    const spark = computeChartData(
                        { kind: 'line', x: b.sparkline.x, bucket: (b.sparkline.bucket ?? 'day') as TimeBucket, series: [{ column: b.value, aggregate: kind === 'first' || kind === 'last' ? 'sum' : kind }] },
                        result,
                        timeZone,
                        range,
                    );
                    stat.sparkline = (spark.series[0]?.values ?? []).map((v) => v ?? 0);
                }
                stats[b.id] = stat;
            } else if (b.type === 'chart') {
                const result = datasets[b.dataset];
                if (result && !result.error) charts[b.id] = computeChartData(b.chart, result, timeZone, range);
            }
        }

        const failed = Object.values(datasets).filter((d) => d.error).length;
        const status: ReportRunStatus = failed === 0 ? 'completed' : failed === def.datasets.length ? 'failed' : 'partial';
        const startedAt = new Date(nowMs).toISOString();
        const id = options.runId ?? randomUUID();
        const p = localParts(nowMs, timeZone);
        const pad = (n: number, w = 2) => String(n).padStart(w, '0');
        const textData = {
            params: resolved,
            report: { id: def.id, title: def.title },
            run: { id, startedAt, date: `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`, timeZone, user: options.user ?? '', trigger: options.trigger ?? 'manual' },
            datasets: Object.fromEntries(Object.entries(datasets).map(([k, d]) => [k, { rowCount: d.rowCount, truncated: d.truncated, ...(d.error ? { error: d.error.message } : {}) }])),
        };
        const texts: Record<string, string> = {};
        for (const b of def.blocks) {
            if (b.type !== 'text') continue;
            try {
                texts[b.id] = renderTemplate(b.markdown, textData, 'text', { timeZone });
            } catch (e) {
                texts[b.id] = `[template error: ${e instanceof Error ? e.message : String(e)}]`;
            }
        }

        return {
            id,
            reportId: def.id,
            reportVersion: def.version,
            reportTitle: def.title,
            params: resolved,
            timeZone,
            status,
            startedAt,
            duration: Date.now() - started,
            ...(options.user !== undefined ? { user: options.user } : {}),
            trigger: options.trigger ?? 'manual',
            datasets,
            charts,
            stats,
            texts,
            files: [],
        };
    };

    try {
        return await finish();
    } finally {
        clearTimeout(timer);
        if (!timedOut) controller.abort();
    }
}
