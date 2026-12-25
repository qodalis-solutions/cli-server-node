/**
 * The history buffer of container stats and the counter of container events behind the Docker Overview
 * (`GET /stats/history`, `GET /events/summary`). Pure: no engine, no timer, no clock; the service feeds it and the
 * vectors in `fixtures/overview` drive it directly. The rules are in `fixtures/overview/CONTRACT.md`.
 */

/** `[t, cpuPercent, memBytes, memLimit, netRx, netTx, blkRead, blkWrite]`, `t` in whole epoch seconds. */
export type StatsPoint = [number, number, number, number, number, number, number, number];

/** What the buffer keeps of one container's stats (the fields of `DockerStats` it uses). */
export interface StatsSampleInput {
    id: string;
    name: string;
    cpuPercent: number;
    memoryBytes: number;
    memoryLimitBytes: number;
    netRxBytes: number;
    netTxBytes: number;
    blockReadBytes: number;
    blockWriteBytes: number;
}

export interface StatsSeries {
    id: string;
    name: string;
    points: StatsPoint[];
}

export interface StatsHistoryAnswer {
    enabled: boolean;
    intervalSeconds: number;
    from: number;
    to: number;
    step: number;
    series: StatsSeries[];
    totals: StatsPoint[];
}

/** A query of the history; values are numbers or the text of a query string (`from`, `to`, `step`). */
export interface StatsHistoryQuery {
    ids?: string[];
    from?: number | string;
    to?: number | string;
    step?: number | string;
}

/** A bad query value: the service answers it as a 400. */
export class StatsInputError extends Error {
    readonly status = 400;
}

export const MAX_SERIES = 500;
export const COMPACT_BUCKET_SECONDS = 300;
const COMPACT_AFTER_SECONDS = 3600;
const STEP_CANDIDATES = [60, 120, 300, 600, 900, 1800, 3600];
const MAX_POINTS_PER_SERIES = 240;

/** The interval the sampler really uses: 0 is off, 1-4 are used as 5. */
export function effectiveInterval(statsIntervalSeconds: number): number {
    const n = Math.floor(Number(statsIntervalSeconds));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n < 5 ? 5 : n;
}

const round2 = (x: number): number => Math.floor(x * 100 + 0.5) / 100;
const roundInt = (x: number): number => Math.floor(x + 0.5);

/** Folds points of one bucket into one: means of cpu and memory (rounded), the other values of the newest point. */
export function foldPoints(start: number, points: StatsPoint[]): StatsPoint {
    let cpu = 0;
    let mem = 0;
    let last = points[0];
    for (const p of points) {
        cpu += p[1];
        mem += p[2];
        if (p[0] >= last[0]) last = p;
    }
    return [start, round2(cpu / points.length), roundInt(mem / points.length), last[3], last[4], last[5], last[6], last[7]];
}

interface Stored {
    p: StatsPoint;
    /** False once the point is the result of a compaction (never folded again). */
    raw: boolean;
}

interface SeriesRecord {
    id: string;
    name: string;
    points: Stored[];
}

/** Whole seconds from a number or the text of a query value; undefined when absent. */
function wholeSeconds(value: number | string | undefined, name: string): number | undefined {
    if (value === undefined || value === '') return undefined;
    if (typeof value === 'number') {
        if (!Number.isInteger(value)) throw new StatsInputError(`${name} must be a whole number of seconds`);
        return value;
    }
    if (!/^-?\d+$/.test(value)) throw new StatsInputError(`${name} must be a whole number of seconds`);
    return Number(value);
}

/** The history of one host: one series per container id. */
export class StatsHistory {
    private readonly series = new Map<string, SeriesRecord>();

    constructor(private readonly historyHours: number) {}

    get seriesCount(): number {
        return this.series.size;
    }

    /** Adds one point per sample at `t` (a container beyond MAX_SERIES series is not tracked). */
    record(t: number, samples: StatsSampleInput[]): void {
        for (const s of samples) {
            let record = this.series.get(s.id);
            if (!record) {
                if (this.series.size >= MAX_SERIES) continue;
                record = { id: s.id, name: s.name, points: [] };
                this.series.set(s.id, record);
            }
            record.name = s.name;
            record.points.push({ p: [t, s.cpuPercent, s.memoryBytes, s.memoryLimitBytes, s.netRxBytes, s.netTxBytes, s.blockReadBytes, s.blockWriteBytes], raw: true });
        }
    }

    /** Folds the whole 300 s buckets that ended more than an hour before `now`, once. */
    compact(now: number): void {
        const limit = now - COMPACT_AFTER_SECONDS;
        for (const record of this.series.values()) {
            const out: Stored[] = [];
            let group: StatsPoint[] = [];
            let groupStart = 0;
            const flush = () => {
                if (group.length) out.push({ p: foldPoints(groupStart, group), raw: false });
                group = [];
            };
            for (const stored of record.points) {
                const start = Math.floor(stored.p[0] / COMPACT_BUCKET_SECONDS) * COMPACT_BUCKET_SECONDS;
                if (stored.raw && start + COMPACT_BUCKET_SECONDS <= limit) {
                    if (group.length && start !== groupStart) flush();
                    groupStart = start;
                    group.push(stored.p);
                } else {
                    flush();
                    out.push(stored);
                }
            }
            flush();
            record.points = out;
        }
    }

    /** Drops the points older than the history and the series left without points. */
    drop(now: number): void {
        const limit = now - this.historyHours * 3600;
        for (const [id, record] of this.series) {
            record.points = record.points.filter((s) => s.p[0] >= limit);
            if (!record.points.length) this.series.delete(id);
        }
    }

    /** One tick: record, then compact and drop with `now` = `t`. */
    tick(t: number, samples: StatsSampleInput[]): void {
        this.record(t, samples);
        this.compact(t);
        this.drop(t);
    }

    clear(): void {
        this.series.clear();
    }

    /** The answer of `GET /stats/history` (without `host`). */
    answer(query: StatsHistoryQuery, context: { now: number; intervalSeconds: number }): StatsHistoryAnswer {
        const intervalSeconds = effectiveInterval(context.intervalSeconds);
        const now = context.now;
        let to = wholeSeconds(query.to, 'to') ?? now;
        let from = wholeSeconds(query.from, 'from') ?? to - 3600;
        const explicitStep = wholeSeconds(query.step, 'step');
        if (explicitStep !== undefined && (explicitStep < 1 || explicitStep > 86400)) throw new StatsInputError('step must be a whole number of seconds from 1 to 86400');
        if (from >= to) throw new StatsInputError('from must be before to');
        from = Math.max(from, now - this.historyHours * 3600);
        const step = explicitStep ?? [intervalSeconds || 30, ...STEP_CANDIDATES].find((s) => (to - from) / s <= MAX_POINTS_PER_SERIES) ?? 3600;
        const base = { intervalSeconds, from, to, step };
        if (!intervalSeconds) return { enabled: false, ...base, series: [], totals: [] };

        const wanted = query.ids?.length ? query.ids : undefined;
        const matches = (record: SeriesRecord): boolean =>
            !wanted || wanted.some((ref) => record.id === ref || (ref.length >= 12 && record.id.startsWith(ref)) || record.name === ref);

        const series: StatsSeries[] = [];
        const totalsByBucket = new Map<number, StatsPoint[]>();
        for (const record of this.series.values()) {
            const folded = this.foldRange(record, from, to, step);
            if (!folded.length) continue;
            for (const p of folded) {
                const list = totalsByBucket.get(p[0]) ?? [];
                list.push(p);
                totalsByBucket.set(p[0], list);
            }
            if (matches(record)) series.push({ id: record.id, name: record.name, points: folded });
        }
        series.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const totals: StatsPoint[] = [];
        for (const t of Array.from(totalsByBucket.keys()).sort((a, b) => a - b)) {
            const sum: StatsPoint = [t, 0, 0, 0, 0, 0, 0, 0];
            for (const p of totalsByBucket.get(t)!) for (const i of [1, 2, 4, 5, 6, 7]) sum[i] += p[i];
            sum[1] = round2(sum[1]);
            totals.push(sum);
        }
        return { enabled: true, ...base, series, totals };
    }

    private foldRange(record: SeriesRecord, from: number, to: number, step: number): StatsPoint[] {
        const buckets = new Map<number, StatsPoint[]>();
        for (const { p } of record.points) {
            if (p[0] < from || p[0] > to) continue;
            const start = Math.floor(p[0] / step) * step;
            const list = buckets.get(start) ?? [];
            list.push(p);
            buckets.set(start, list);
        }
        return Array.from(buckets.keys())
            .sort((a, b) => a - b)
            .map((start) => foldPoints(start, buckets.get(start)!));
    }
}

// ---------------------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------------------

export const EVENT_ACTIONS = ['start', 'stop', 'die', 'oom', 'restart', 'health_status'] as const;
export type EventAction = (typeof EVENT_ACTIONS)[number];
export type EventCounts = Record<EventAction, number>;

export const MAX_SUMMARY_CONTAINERS = 20;

/** An event as the counter reads it (`time` in epoch seconds). */
export interface CountedEvent {
    time: number;
    type: string;
    action: string;
    id: string;
    attributes: Record<string, string>;
}

/** The counted action of an event's action text, or undefined when it is not counted. */
export function countedAction(action: string): EventAction | undefined {
    if (action === 'start' || action === 'stop' || action === 'die' || action === 'restart' || action === 'oom') return action;
    if (action.startsWith('health_status')) return 'health_status';
    return undefined;
}

const zero = (): EventCounts => ({ start: 0, stop: 0, die: 0, oom: 0, restart: 0, health_status: 0 });

interface HourRecord {
    total: EventCounts;
    containers: Map<string, EventCounts>;
}

export interface EventsSummary {
    hours: number;
    from: number;
    to: number;
    step: number;
    actions: string[];
    buckets: Array<{ t: number } & EventCounts>;
    containers: Array<{ id: string; name: string } & EventCounts>;
}

/** Per host and per hour (UTC), the container events by action, and per container the same counts. */
export class EventCounter {
    private readonly hoursMap = new Map<number, HourRecord>();
    private readonly names = new Map<string, string>();

    constructor(private readonly historyHours: number) {}

    /** Counts the container events that are of a counted action and not of a hidden container. */
    add(events: CountedEvent[], hidden: Iterable<string> = []): void {
        const hiddenIds = new Set(hidden);
        for (const e of events) {
            if (e.type !== 'container' || hiddenIds.has(e.id)) continue;
            const action = countedAction(e.action);
            if (!action) continue;
            const hour = Math.floor(e.time / 3600) * 3600;
            let record = this.hoursMap.get(hour);
            if (!record) {
                record = { total: zero(), containers: new Map() };
                this.hoursMap.set(hour, record);
            }
            record.total[action]++;
            const own = record.containers.get(e.id) ?? zero();
            own[action]++;
            record.containers.set(e.id, own);
            this.names.set(e.id, e.attributes?.name ?? '');
        }
    }

    /** Drops the hours older than the history (the window is `historyHours` hours ending with the hour of `now`). */
    drop(now: number): void {
        const oldest = Math.floor(now / 3600) * 3600 - (this.historyHours - 1) * 3600;
        for (const hour of this.hoursMap.keys()) if (hour < oldest) this.hoursMap.delete(hour);
        const alive = new Set<string>();
        for (const record of this.hoursMap.values()) for (const id of record.containers.keys()) alive.add(id);
        for (const id of this.names.keys()) if (!alive.has(id)) this.names.delete(id);
    }

    clear(): void {
        this.hoursMap.clear();
        this.names.clear();
    }

    /** The answer of `GET /events/summary` (without `host`) for the last `hours` hours. */
    summary(now: number, hours: number): EventsSummary {
        const currentHour = Math.floor(now / 3600) * 3600;
        const first = currentHour - (hours - 1) * 3600;
        const buckets: EventsSummary['buckets'] = [];
        const perContainer = new Map<string, EventCounts>();
        for (let hour = first; hour <= currentHour; hour += 3600) {
            const record = this.hoursMap.get(hour);
            buckets.push({ t: hour, ...(record ? { ...record.total } : zero()) });
            if (!record) continue;
            for (const [id, counts] of record.containers) {
                const sum = perContainer.get(id) ?? zero();
                for (const a of EVENT_ACTIONS) sum[a] += counts[a];
                perContainer.set(id, sum);
            }
        }
        const containers = Array.from(perContainer, ([id, counts]) => ({ id, name: this.names.get(id) ?? '', ...counts }));
        containers.sort((a, b) => b.oom - a.oom || b.die - a.die || b.restart - a.restart || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return { hours, from: first, to: currentHour + 3600, step: 3600, actions: [...EVENT_ACTIONS], buckets, containers: containers.slice(0, MAX_SUMMARY_CONTAINERS) };
    }
}

/** The upper bound of `hours` and the error text of `GET /events/summary`. */
export function parseSummaryHours(value: number | string | undefined, limit: number, defaultHours: number): number {
    if (value === undefined || value === '') return Math.min(defaultHours, limit);
    const fail = () => new StatsInputError(`hours must be a whole number from 1 to ${limit}`);
    let n: number;
    if (typeof value === 'number') n = value;
    else if (/^\d+$/.test(value)) n = Number(value);
    else throw fail();
    if (!Number.isInteger(n) || n < 1 || n > limit) throw fail();
    return n;
}
