/**
 * The numbers the bus keeps (contract 27.1): counters per event type and per subscriber key, totals, a sampler's history. The pure parts
 * (history folding, rates, ordering) take plain values and no clock, so `fixtures/2026-12-26-event-stats-vectors.json` drives them for every port.
 */

/** Interval of the sampler, seconds. */
export const STATS_INTERVAL_SECONDS = 10;
/** Points at full resolution are kept for this long; older ones are folded into buckets. */
export const FULL_RESOLUTION_SECONDS = 3600;
export const BUCKET_SECONDS = 300;
export const HISTORY_SECONDS = 24 * 3600;
export const MAX_COUNTED_TYPES = 2000;
/** The types that are not declared (anyone with `events:publish` can invent them) share this many counters; the rest are counted together (contract 30). */
export const MAX_UNDECLARED_TYPES = 200;
export const OTHER_UNDECLARED_TYPE = '(other undeclared)';
export const MAX_COUNTED_SUBSCRIBERS = 2000;
/** Per interval, this many of the busiest types and subscriber keys get a point in their own series. */
export const BUSIEST_PER_INTERVAL = 50;
/** Series kept per kind (types, subscribers); the one that had no point for the longest leaves. */
export const MAX_SERIES = 200;
export const MAX_ERROR_CHARS = 300;
/** Intervals the rates look at: the last minute. */
export const RATE_INTERVALS = 6;

/** `[t, published, delivered, failed, pending, inFlight, dead]`: `t` in whole epoch seconds, the first three are counts since the previous point, the rest gauges. */
export type StatsPoint = [number, number, number, number, number, number, number];

const lastOf = <T>(list: T[]): T => list[list.length - 1];

/** Folds the points of one bucket into one at `start`: counts add up, gauges are the newest point's. */
export function foldPoints(start: number, points: StatsPoint[]): StatsPoint {
    let published = 0;
    let delivered = 0;
    let failed = 0;
    let newest = points[0];
    for (const p of points) {
        published += p[1];
        delivered += p[2];
        failed += p[3];
        if (p[0] >= newest[0]) newest = p;
    }
    return [start, published, delivered, failed, newest[4], newest[5], newest[6]];
}

/** The per-second rate over the last minute from the latest per-interval counts (oldest first); fewer intervals than a minute divide by the time they cover. */
export function rateOf(deltas: readonly number[], intervalSeconds = STATS_INTERVAL_SECONDS): number {
    const used = deltas.slice(-RATE_INTERVALS);
    if (used.length === 0) return 0;
    let sum = 0;
    for (const d of used) sum += d;
    return Math.round((sum / (used.length * intervalSeconds)) * 1000) / 1000;
}

interface Stored {
    p: StatsPoint;
    /** False once the point is the result of a fold (never folded again). */
    raw: boolean;
}

/** The points of one series: full resolution for the last hour, 5-minute buckets up to 24 hours. */
export class StatsSeries {
    private points: Stored[] = [];
    lastT = 0;

    add(p: StatsPoint): void {
        this.points.push({ p, raw: true });
        this.lastT = p[0];
    }

    get length(): number {
        return this.points.length;
    }

    /** Folds the whole buckets that ended more than an hour before `now`, once, and drops what is older than 24 hours. */
    compact(now: number): void {
        const limit = now - FULL_RESOLUTION_SECONDS;
        const oldest = now - HISTORY_SECONDS;
        const out: Stored[] = [];
        let group: StatsPoint[] = [];
        let groupStart = 0;
        const flush = () => {
            if (group.length) out.push({ p: foldPoints(groupStart, group), raw: false });
            group = [];
        };
        for (const stored of this.points) {
            if (stored.p[0] < oldest) continue;
            const start = Math.floor(stored.p[0] / BUCKET_SECONDS) * BUCKET_SECONDS;
            if (stored.raw && start + BUCKET_SECONDS <= limit) {
                if (group.length && start !== groupStart) flush();
                groupStart = start;
                group.push(stored.p);
            } else {
                flush();
                out.push(stored);
            }
        }
        flush();
        this.points = out;
    }

    /** The points from `from` to `to` (inclusive) folded into buckets of `step` seconds. */
    range(from: number, to: number, step: number): StatsPoint[] {
        const buckets = new Map<number, StatsPoint[]>();
        for (const { p } of this.points) {
            if (p[0] < from || p[0] > to) continue;
            const start = Math.floor(p[0] / step) * step;
            const list = buckets.get(start);
            if (list) list.push(p);
            else buckets.set(start, [p]);
        }
        return [...buckets.keys()].sort((a, b) => a - b).map((start) => foldPoints(start, buckets.get(start)!));
    }

    /** The newest point's `t`, or 0. */
    newest(): number {
        return this.points.length ? lastOf(this.points).p[0] : 0;
    }
}

export class StatsInputError extends Error {
    readonly status = 400;
    constructor(
        message: string,
        readonly field: string,
    ) {
        super(message);
    }
}

function whole(value: unknown, name: string): number | undefined {
    if (value === undefined || value === '') return undefined;
    if (typeof value === 'string' ? !/^-?\d+$/.test(value) : !Number.isInteger(value)) throw new StatsInputError(`${name} must be a whole number of seconds`, name);
    return Number(value);
}

/** The window and step of a history query (`from`, `to`, `step`, whole epoch seconds): the default is the last hour at 10 seconds; a window that starts earlier is 300. */
export function historyWindow(query: { from?: unknown; to?: unknown; step?: unknown }, now: number): { from: number; to: number; step: number } {
    const to = whole(query.to, 'to') ?? now;
    const fromGiven = whole(query.from, 'from');
    const from = Math.max(fromGiven ?? to - FULL_RESOLUTION_SECONDS, now - HISTORY_SECONDS);
    if (from >= to) throw new StatsInputError('from must be before to', 'from');
    const explicit = whole(query.step, 'step');
    if (explicit !== undefined && (explicit < STATS_INTERVAL_SECONDS || explicit > 86400)) throw new StatsInputError('step must be a whole number of seconds from 10 to 86400', 'step');
    const step = explicit ?? (from >= now - FULL_RESOLUTION_SECONDS ? STATS_INTERVAL_SECONDS : BUCKET_SECONDS);
    return { from, to, step };
}

/** What a type's row of `GET /events/stats` holds. */
export interface TypeStatsRow {
    type: string;
    published: number;
    delivered: number;
    rate: number;
    lastPublishedAt?: string;
    /** The type's declared audience is `internal` (heartbeats, forwarded logs, ...): traffic of the server itself. */
    internal?: true;
}

/** What a subscriber's row holds. */
export interface SubscriberStatsRow {
    key: string;
    kind: string;
    source: string;
    group?: string;
    id?: string;
    title?: string;
    delivered: number;
    failed: number;
    retried: number;
    deadLettered: number;
    pending: number;
    inFlight: number;
    dead: number;
    rate: number;
    lastDeliveredAt?: string;
    lastFailedAt?: string;
    lastError?: string;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Busiest first: the rate over the last minute, then everything published, then the type's name. */
export function orderTypes<T extends { type: string; rate: number; published: number }>(rows: readonly T[]): T[] {
    return [...rows].sort((a, b) => b.rate - a.rate || b.published - a.published || compare(a.type, b.type));
}

/** The ones with failures, dead letters or a backlog first, then the busiest (rate, then everything delivered), then the key. */
export function orderSubscribers<T extends { key: string; failed: number; dead: number; pending: number; rate: number; delivered: number }>(rows: readonly T[]): T[] {
    const attention = (r: T) => (r.failed > 0 || r.dead > 0 || r.pending > 0 ? 1 : 0);
    return [...rows].sort((a, b) => attention(b) - attention(a) || b.rate - a.rate || b.delivered - a.delivered || compare(a.key, b.key));
}

export interface StatsTotals {
    published: number;
    delivered: number;
    failed: number;
    pending: number;
    inFlight: number;
    dead: number;
    socketsSent: number;
    socketsDropped: number;
    connections: number;
    /** Delayed events waiting for their time (contract 28.1). */
    scheduled?: number;
    rates: { published: number; delivered: number; failed: number };
}

/** The `types` and `subscribers` of `GET /events/stats`: the first `n` of each order. */
export function statsAnswer(
    types: readonly TypeStatsRow[],
    subscribers: readonly SubscriberStatsRow[],
    limits: { types: number; subscribers: number; includeInternal?: boolean },
): { types: TypeStatsRow[]; subscribers: SubscriberStatsRow[] } {
    // `includeInternal: false` leaves the declared internal types out of the rows (the totals still count them)
    const rows = limits.includeInternal === false ? types.filter((t) => !t.internal) : types;
    return { types: orderTypes(rows).slice(0, limits.types), subscribers: orderSubscribers(subscribers).slice(0, limits.subscribers) };
}

/** The busiest keys of one interval (`BUSIEST_PER_INTERVAL`): activity first, then backlog, then the name; only those with something to show. */
export function busiest<T extends { name: string; activity: number; backlog: number }>(candidates: readonly T[], n = BUSIEST_PER_INTERVAL): T[] {
    return candidates
        .filter((c) => c.activity > 0 || c.backlog > 0)
        .sort((a, b) => b.activity - a.activity || b.backlog - a.backlog || compare(a.name, b.name))
        .slice(0, n);
}

/**
 * The busiest keys of one interval across tiers: the first tier takes what it can (its own busiest order, at most `n`), the next only what is left.
 * Types use declared non-internal, then declared internal, then undeclared (contract 27 and 30).
 */
export function busiestTiered<T extends { name: string; activity: number; backlog: number }>(tiers: ReadonlyArray<readonly T[]>, n = BUSIEST_PER_INTERVAL): T[] {
    const out: T[] = [];
    for (const tier of tiers) out.push(...busiest(tier, Math.max(0, n - out.length)));
    return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Counters
// ---------------------------------------------------------------------------------------------------------------------

export interface TypeCounter {
    type: string;
    published: number;
    delivered: number;
    lastPublishedAt: number;
    /** Counts at the previous sample, to get the interval's. */
    sp: number;
    sd: number;
    /** The published counts of the latest intervals (the rate). */
    ring: number[];
    used: number;
}

export interface SubscriberMeta {
    kind: string;
    source: string;
    pattern?: string;
    group?: string;
    id?: string;
}

export interface SubscriberCounter {
    key: string;
    meta: SubscriberMeta;
    delivered: number;
    failed: number;
    retried: number;
    deadLettered: number;
    lastDeliveredAt: number;
    lastFailedAt: number;
    lastError?: string;
    sd: number;
    sf: number;
    ring: number[];
    used: number;
}

const pushRing = (ring: number[], value: number): void => {
    ring.push(value);
    if (ring.length > RATE_INTERVALS) ring.shift();
};

/**
 * A Map of at most `limit` entries, the least recently used leaving. Every use stamps the entry with a counter (no allocation, no reordering on the
 * hot path); past the limit the oldest tenth leaves at once, so a flood of one-off keys costs one scan per 10% of the limit.
 */
class Lru<V extends { used: number }> {
    private readonly map = new Map<string, V>();
    private tick = 0;
    constructor(private readonly limit: number) {}
    /** Finds and stamps. */
    use(key: string): V | undefined {
        const v = this.map.get(key);
        if (v) v.used = ++this.tick;
        return v;
    }
    set(key: string, v: V): void {
        v.used = ++this.tick;
        this.map.set(key, v);
        if (this.map.size > this.limit) {
            const drop = this.map.size - this.limit + Math.ceil(this.limit / 10);
            const oldest = [...this.map.entries()].sort((a, b) => a[1].used - b[1].used).slice(0, drop);
            for (const [k] of oldest) this.map.delete(k);
        }
    }
    peek(key: string): V | undefined {
        return this.map.get(key);
    }
    values(): IterableIterator<V> {
        return this.map.values();
    }
    get size(): number {
        return this.map.size;
    }
    clear(): void {
        this.map.clear();
    }
}

export interface GroupGauges {
    pending: number;
    inFlight: number;
    dead: number;
}

/** What `sample` reads from outside the counters: the gauges per group and the sockets' totals. */
export interface SampleInput {
    now: number;
    /** pending, in flight and dead per subscriber key that is a group (its key is its encoded name). */
    gauges: ReadonlyMap<string, GroupGauges>;
}

export class CliEventStats {
    readonly since: number;
    private readonly types = new Lru<TypeCounter>(MAX_COUNTED_TYPES);
    private readonly subs = new Lru<SubscriberCounter>(MAX_COUNTED_SUBSCRIBERS);
    /** Says whether a type is declared (in the catalog). Without it every type counts as declared. Declared types are bounded by the catalog; a publisher's invented ones are not. */
    declared?: (type: string) => boolean;
    /** Says whether a type is declared with the audience `internal`. Without it no type is internal. */
    internal?: (type: string) => boolean;
    private readonly undeclared = new Map<string, TypeCounter>();
    private otherUndeclared?: TypeCounter;
    private published = 0;
    private delivered = 0;
    private failed = 0;
    private sp = 0;
    private sd = 0;
    private sf = 0;
    private readonly ringPublished: number[] = [];
    private readonly ringDelivered: number[] = [];
    private readonly ringFailed: number[] = [];
    socketsSent = 0;
    socketsDropped = 0;
    private totalGauges: GroupGauges = { pending: 0, inFlight: 0, dead: 0 };
    private readonly totalSeries = new StatsSeries();
    private readonly typeSeries = new Map<string, StatsSeries>();
    private readonly subSeries = new Map<string, StatsSeries>();
    private timer?: ReturnType<typeof setInterval>;

    constructor(now: number = Date.now()) {
        this.since = now;
    }

    // ---- counting (the hot paths: integer increments and one map lookup) -------------------------------------------

    /** The counter of a type, created on first use: declared types in the LRU, undeclared ones in a small set of their own, then one shared bucket (contract 30). */
    private counterOf(type: string): TypeCounter {
        const fresh = (name: string): TypeCounter => ({ type: name, published: 0, delivered: 0, lastPublishedAt: 0, sp: 0, sd: 0, ring: [], used: 0 });
        if (this.declared && !this.declared(type)) {
            const known = this.undeclared.get(type);
            if (known) return known;
            if (this.undeclared.size < MAX_UNDECLARED_TYPES) {
                const c = fresh(type);
                this.undeclared.set(type, c);
                return c;
            }
            return (this.otherUndeclared ??= fresh(OTHER_UNDECLARED_TYPE));
        }
        let c = this.types.use(type);
        if (!c) {
            // Created by a publish, or by a delivery of an event published on another copy
            c = fresh(type);
            this.types.set(type, c);
        }
        return c;
    }

    publish(type: string, now: number): void {
        this.published++;
        const c = this.counterOf(type);
        c.published++;
        c.lastPublishedAt = now;
    }

    /** An event of `type` was handed to a subscriber of this copy (a handler or a group). */
    typeDelivered(type: string): void {
        this.delivered++;
        this.counterOf(type).delivered++;
    }

    /** The counter of a subscriber key (created from `meta` the first time; `meta` is not copied). */
    subscriber(key: string, meta: SubscriberMeta): SubscriberCounter {
        let c = this.subs.use(key);
        if (!c) {
            c = { key, meta, delivered: 0, failed: 0, retried: 0, deadLettered: 0, lastDeliveredAt: 0, lastFailedAt: 0, sd: 0, sf: 0, ring: [], used: 0 };
            this.subs.set(key, c);
        }
        return c;
    }

    deliveredTo(counter: SubscriberCounter, now: number): void {
        counter.delivered++;
        counter.lastDeliveredAt = now;
    }

    failedFor(counter: SubscriberCounter, now: number, error?: string): void {
        counter.failed++;
        counter.lastFailedAt = now;
        this.failed++;
        if (error !== undefined) counter.lastError = error.length > MAX_ERROR_CHARS ? error.slice(0, MAX_ERROR_CHARS) : error;
    }

    retriedFor(counter: SubscriberCounter): void {
        counter.retried++;
    }

    deadFor(counter: SubscriberCounter): void {
        counter.deadLettered++;
    }

    // ---- reading ---------------------------------------------------------------------------------------------------

    get typeCount(): number {
        return this.types.size + this.undeclared.size + (this.otherUndeclared ? 1 : 0);
    }
    get subscriberCount(): number {
        return this.subs.size;
    }
    typeCounter(type: string): TypeCounter | undefined {
        if (type === OTHER_UNDECLARED_TYPE && this.otherUndeclared) return this.otherUndeclared;
        return this.types.peek(type) ?? this.undeclared.get(type);
    }
    subscriberCounter(key: string): SubscriberCounter | undefined {
        return this.subs.peek(key);
    }
    *allTypes(): IterableIterator<TypeCounter> {
        yield* this.types.values();
        yield* this.undeclared.values();
        if (this.otherUndeclared) yield this.otherUndeclared;
    }
    allSubscribers(): IterableIterator<SubscriberCounter> {
        return this.subs.values();
    }
    gauges(): GroupGauges {
        return this.totalGauges;
    }

    totalsOf(): { published: number; delivered: number; failed: number; rates: { published: number; delivered: number; failed: number } } {
        return {
            published: this.published,
            delivered: this.delivered,
            failed: this.failed,
            rates: { published: rateOf(this.ringPublished), delivered: rateOf(this.ringDelivered), failed: rateOf(this.ringFailed) },
        };
    }

    typeRow(c: TypeCounter): TypeStatsRow {
        return { type: c.type, published: c.published, delivered: c.delivered, rate: rateOf(c.ring), ...(c.lastPublishedAt ? { lastPublishedAt: new Date(c.lastPublishedAt).toISOString() } : {}) };
    }

    // ---- the sampler -----------------------------------------------------------------------------------------------

    start(sample: () => Promise<SampleInput>, intervalMs = STATS_INTERVAL_SECONDS * 1000): void {
        if (this.timer) return;
        this.timer = setInterval(() => {
            void sample().then((input) => this.sample(input), () => undefined);
        }, intervalMs);
        this.timer.unref?.();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    /** One tick: a point for the totals and for the busiest types and subscribers of the interval; counters keep what they had. */
    sample(input: SampleInput): void {
        const t = Math.floor(input.now / 1000);
        let pending = 0;
        let inFlight = 0;
        let dead = 0;
        for (const g of input.gauges.values()) {
            pending += g.pending;
            inFlight += g.inFlight;
            dead += g.dead;
        }
        this.totalGauges = { pending, inFlight, dead };
        const dp = this.published - this.sp;
        const dd = this.delivered - this.sd;
        const df = this.failed - this.sf;
        this.sp = this.published;
        this.sd = this.delivered;
        this.sf = this.failed;
        pushRing(this.ringPublished, dp);
        pushRing(this.ringDelivered, dd);
        pushRing(this.ringFailed, df);
        this.totalSeries.add([t, dp, dd, df, pending, inFlight, dead]);
        this.totalSeries.compact(t);

        type TypeCandidate = { name: string; activity: number; backlog: number; c: TypeCounter; dp: number; dd: number };
        const publicTypes: TypeCandidate[] = [];
        const internalTypes: TypeCandidate[] = [];
        const undeclaredTypes: TypeCandidate[] = [];
        for (const c of this.allTypes()) {
            const p = c.published - c.sp;
            const d = c.delivered - c.sd;
            c.sp = c.published;
            c.sd = c.delivered;
            pushRing(c.ring, p);
            if (!p && !d) continue;
            // Declared types come first in the busiest list, the server's own (internal) ones after them: invented ones only fill what is left (contract 27, 30)
            const isDeclared = this.types.peek(c.type) === c;
            (!isDeclared ? undeclaredTypes : this.internal?.(c.type) ? internalTypes : publicTypes).push({ name: c.type, activity: p + d, backlog: 0, c, dp: p, dd: d });
        }
        for (const b of busiestTiered([publicTypes, internalTypes, undeclaredTypes])) this.record(this.typeSeries, b.name, [t, b.dp, b.dd, 0, 0, 0, 0]);

        const subCandidates: Array<{ name: string; activity: number; backlog: number; c: SubscriberCounter; dd: number; df: number; g?: GroupGauges }> = [];
        for (const c of this.subs.values()) {
            const d = c.delivered - c.sd;
            const f = c.failed - c.sf;
            c.sd = c.delivered;
            c.sf = c.failed;
            pushRing(c.ring, d);
            const g = input.gauges.get(c.key);
            const backlog = g ? g.pending + g.inFlight + g.dead : 0;
            if (d || f || backlog) subCandidates.push({ name: c.key, activity: d + f, backlog, c, dd: d, df: f, ...(g ? { g } : {}) });
        }
        for (const b of busiest(subCandidates)) this.record(this.subSeries, b.name, [t, 0, b.dd, b.df, b.g?.pending ?? 0, b.g?.inFlight ?? 0, b.g?.dead ?? 0]);
        // Groups that never delivered anything but hold a backlog still get their gauges in the series
        this.trim(this.typeSeries, t);
        this.trim(this.subSeries, t);
    }

    private record(map: Map<string, StatsSeries>, name: string, p: StatsPoint): void {
        let s = map.get(name);
        if (!s) {
            s = new StatsSeries();
            map.set(name, s);
        }
        s.add(p);
    }

    /** Compacts every series, drops the empty ones, and keeps at most `MAX_SERIES` (the ones with the oldest newest point leave). */
    private trim(map: Map<string, StatsSeries>, t: number): void {
        for (const [name, s] of map) {
            s.compact(t);
            if (s.length === 0) map.delete(name);
        }
        if (map.size > MAX_SERIES) {
            const order = [...map.entries()].sort((a, b) => a[1].lastT - b[1].lastT || compare(a[0], b[0]));
            const excess = map.size - MAX_SERIES;
            for (let i = 0; i < excess; i++) map.delete(order[i][0]);
        }
    }

    // ---- history ---------------------------------------------------------------------------------------------------

    hasSeries(kind: 'type' | 'subscriber', name: string): boolean {
        return (kind === 'type' ? this.typeSeries : this.subSeries).has(name);
    }

    history(kind: 'total' | 'type' | 'subscriber', name: string | undefined, window: { from: number; to: number; step: number }): StatsPoint[] | undefined {
        const series = kind === 'total' ? this.totalSeries : (kind === 'type' ? this.typeSeries : this.subSeries).get(name ?? '');
        return series?.range(window.from, window.to, window.step);
    }

    reset(): void {
        this.types.clear();
        this.subs.clear();
        this.typeSeries.clear();
        this.subSeries.clear();
    }
}
