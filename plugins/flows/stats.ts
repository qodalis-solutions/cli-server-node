import { FLOW_STATS_SAMPLE_LIMIT, type FlowStatsRows, type FlowsStore } from './store';

/** The ranges of `GET /flows/stats` (contract 25.1): the width of the range and of its buckets. */
export const FLOW_STATS_RANGES = {
    '1h': { ms: 3_600_000, bucketSeconds: 60 },
    '24h': { ms: 86_400_000, bucketSeconds: 3600 },
    '7d': { ms: 604_800_000, bucketSeconds: 3600 },
} as const;
export type FlowStatsRange = keyof typeof FLOW_STATS_RANGES;
export const DEFAULT_FLOW_STATS_RANGE: FlowStatsRange = '24h';

const TOP = 10;

export interface FlowStats {
    range: FlowStatsRange;
    from: string;
    to: string;
    bucketSeconds: number;
    flows: { total: number; enabled: number };
    now: { running: number; waiting: number; queued: number; waitingSince: string | null };
    runs: { total: number; completed: number; failed: number; timedOut: number; cancelled: number; active: number };
    durationMs: { avg: number | null; p95: number | null; max: number | null; sample: number };
    buckets: Array<{ at: string; started: number; completed: number; failed: number }>;
    topFlows: Array<{ flowId: string; flowName: string; runs: number; failed: number; avgMs: number | null; lastRunAt: string }>;
    failing: Array<{ flowId: string; flowName: string; failed: number; lastFailedAt: string; lastError: string | null }>;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Reads the grouped rows of the store into the answer; `now` is the clock's time. */
export async function flowStats(store: FlowsStore, range: FlowStatsRange, now: Date): Promise<FlowStats> {
    const { ms, bucketSeconds } = FLOW_STATS_RANGES[range];
    const width = bucketSeconds * 1000;
    // The next bucket boundary after now (a run created at this very millisecond is in the range)
    const toMs = (Math.floor(now.getTime() / width) + 1) * width;
    const fromMs = toMs - ms;
    const from = new Date(fromMs).toISOString();
    const to = new Date(toMs).toISOString();
    const rows = await store.runStats({ from, to, bucketSeconds, sampleLimit: FLOW_STATS_SAMPLE_LIMIT });
    return assemble(store, range, from, to, bucketSeconds, fromMs, toMs, rows);
}

async function assemble(store: FlowsStore, range: FlowStatsRange, from: string, to: string, bucketSeconds: number, fromMs: number, toMs: number, rows: FlowStatsRows): Promise<FlowStats> {
    const counts = { completed: 0, failed: 0, timedOut: 0, cancelled: 0, active: 0 };
    for (const r of rows.byFlow) {
        if (r.status === 'completed') counts.completed += r.runs;
        else if (r.status === 'failed') counts.failed += r.runs;
        else if (r.status === 'timed_out') counts.timedOut += r.runs;
        else if (r.status === 'cancelled') counts.cancelled += r.runs;
        else counts.active += r.runs;
    }

    const width = bucketSeconds * 1000;
    const buckets = new Map<string, { at: string; started: number; completed: number; failed: number }>();
    for (let t = fromMs; t < toMs; t += width) {
        const at = new Date(t).toISOString();
        buckets.set(at, { at, started: 0, completed: 0, failed: 0 });
    }
    for (const r of rows.byBucket) {
        const bucket = buckets.get(r.at);
        if (!bucket) continue;
        bucket.started += r.runs;
        if (r.status === 'completed') bucket.completed += r.runs;
        else if (r.status === 'failed' || r.status === 'timed_out') bucket.failed += r.runs;
    }

    const durations: number[] = [];
    const perFlow = new Map<string, { sum: number; n: number }>();
    for (const s of rows.sample) {
        const d = Math.max(0, Date.parse(s.completedAt) - Date.parse(s.startedAt));
        durations.push(d);
        const f = perFlow.get(s.flowId) ?? { sum: 0, n: 0 };
        f.sum += d;
        f.n += 1;
        perFlow.set(s.flowId, f);
    }
    durations.sort((a, b) => a - b);
    const n = durations.length;
    const durationMs = n === 0 ? { avg: null, p95: null, max: null, sample: 0 } : { avg: Math.round(durations.reduce((a, b) => a + b, 0) / n), p95: durations[Math.ceil(0.95 * n) - 1], max: durations[n - 1], sample: n };

    // One entry per flow id; the name is the one stored on its latest run in the range
    const flows = new Map<string, { flowId: string; flowName: string; nameAt: string; runs: number; failed: number; lastRunAt: string; lastFailedAt: string | null }>();
    for (const r of rows.byFlow) {
        let f = flows.get(r.flowId);
        if (!f) flows.set(r.flowId, (f = { flowId: r.flowId, flowName: r.flowName, nameAt: r.lastCreatedAt, runs: 0, failed: 0, lastRunAt: r.lastCreatedAt, lastFailedAt: null }));
        f.runs += r.runs;
        if (r.lastCreatedAt > f.lastRunAt) f.lastRunAt = r.lastCreatedAt;
        if (r.lastCreatedAt > f.nameAt || (r.lastCreatedAt === f.nameAt && r.flowName > f.flowName)) (f.flowName = r.flowName), (f.nameAt = r.lastCreatedAt);
        if (r.status === 'failed' || r.status === 'timed_out') {
            f.failed += r.runs;
            if (f.lastFailedAt === null || r.lastDoneAt > f.lastFailedAt) f.lastFailedAt = r.lastDoneAt;
        }
    }
    const all = [...flows.values()];
    const topFlows = all
        .sort((a, b) => b.runs - a.runs || byText(a.flowName, b.flowName) || byText(a.flowId, b.flowId))
        .slice(0, TOP)
        .map((f) => {
            const p = perFlow.get(f.flowId);
            return { flowId: f.flowId, flowName: f.flowName, runs: f.runs, failed: f.failed, avgMs: p ? Math.round(p.sum / p.n) : null, lastRunAt: f.lastRunAt };
        });
    const worst = all
        .filter((f) => f.failed > 0)
        .sort((a, b) => b.failed - a.failed || byText(b.lastFailedAt!, a.lastFailedAt!) || byText(a.flowId, b.flowId))
        .slice(0, TOP);
    const codes = await store.lastFailureCodes(worst.map((f) => f.flowId), from, to);
    const failing = worst.map((f) => ({ flowId: f.flowId, flowName: f.flowName, failed: f.failed, lastFailedAt: f.lastFailedAt!, lastError: codes.get(f.flowId) ?? null }));

    return {
        range,
        from,
        to,
        bucketSeconds,
        flows: rows.flows,
        now: { running: rows.now.running, waiting: rows.now.waiting, queued: rows.now.queued, waitingSince: rows.now.waitingSince },
        runs: { total: counts.completed + counts.failed + counts.timedOut + counts.cancelled + counts.active, ...counts },
        durationMs,
        buckets: [...buckets.values()],
        topFlows,
        failing,
    };
}
