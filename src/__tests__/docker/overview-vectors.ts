/**
 * The vectors of the Docker Overview (`plugins/docker/fixtures/overview/history-vectors.json` and `events-vectors.json`,
 * contract in `CONTRACT.md`): the inputs are written here, the `expected` answers are what the pure module of
 * `plugins/docker/stats-history.ts` gives. `scripts/generate-docker-expected.ts` writes the files; `docker-overview.test.ts`
 * fails when a committed file differs and runs the module against the committed files as the Python and .NET ports do.
 */
import { EventCounter, parseSummaryHours, StatsHistory, StatsInputError, type CountedEvent, type StatsSampleInput } from '@qodalis/cli-server-plugin-docker';

export interface HistoryVector {
    name: string;
    intervalSeconds: number;
    historyHours: number;
    ticks: Array<{ t: number; stats: StatsSampleInput[] }>;
    now: number;
    query: { ids?: string[]; from?: number | string; to?: number | string; step?: number | string };
    expected?: unknown;
}

export interface EventsVector {
    name: string;
    historyHours: number;
    hidden: string[];
    events: Array<{ time: number; type: string; action: string; id: string; attributes: Record<string, string> }>;
    now: number;
    hours?: number | string;
    expected?: unknown;
}

/** The answer of the pure module to a history vector (`host` is not part of it). */
export function answerHistory(v: HistoryVector): unknown {
    const history = new StatsHistory(v.historyHours);
    for (const tick of v.ticks) history.tick(tick.t, tick.stats);
    try {
        return history.answer(v.query, { now: v.now, intervalSeconds: v.intervalSeconds });
    } catch (err) {
        if (err instanceof StatsInputError) return { status: err.status, error: err.message };
        throw err;
    }
}

/** The answer of the pure module to an events vector. */
export function answerEvents(v: EventsVector): unknown {
    try {
        const hours = parseSummaryHours(v.hours, v.historyHours, 24);
        const counter = new EventCounter(v.historyHours);
        counter.add(v.events as CountedEvent[], v.hidden);
        counter.drop(v.now);
        return counter.summary(v.now, hours);
    } catch (err) {
        if (err instanceof StatsInputError) return { status: err.status, error: err.message };
        throw err;
    }
}

const NOW = 1796382900; // a multiple of 300
const cid = (c: string): string => c.repeat(64);
const WEB = cid('a');
const DB = cid('b');
const CACHE = cid('c');

function stat(id: string, name: string, cpu: number, mem: number, k: number, limit = 1073741824): StatsSampleInput {
    return { id, name, cpuPercent: cpu, memoryBytes: mem, memoryLimitBytes: limit, netRxBytes: 100 * k, netTxBytes: 50 * k, blockReadBytes: 4096 * k, blockWriteBytes: 512 * k };
}

/** n ticks `every` seconds apart ending at `last`; each tick holds what `make(k, t)` returns. */
function run(last: number, n: number, every: number, make: (k: number, t: number) => StatsSampleInput[]): HistoryVector['ticks'] {
    return Array.from({ length: n }, (_, i) => ({ t: last - (n - 1 - i) * every, stats: make(i, last - (n - 1 - i) * every) }));
}

const webDb = (k: number): StatsSampleInput[] => [stat(WEB, 'web', 1 + 0.25 * k, 1000000 + 1000 * k, k), stat(DB, 'db', 2, 2000000, k * 10, 0)];

function history(name: string, over: Partial<HistoryVector> & Pick<HistoryVector, 'ticks' | 'now' | 'query'>): HistoryVector {
    return { name, intervalSeconds: 30, historyHours: 24, ...over };
}

export const HISTORY_CASES: HistoryVector[] = [
    // 1 hour of 30 s ticks needs no folding: step 30 (120 points)
    history('default-step', { ticks: run(NOW, 5, 30, webDb), now: NOW, query: {} }),
    // an explicit step that folds several points: 4 ticks into one 120 s bucket
    history('explicit-step-folds', { ticks: run(NOW, 9, 30, webDb), now: NOW, query: { step: 120 } }),
    // 24 h: the default step is the first candidate with at most 240 points: 600
    history('default-step-24h', { ticks: run(NOW, 4, 21600, webDb), now: NOW, query: { from: NOW - 86400, to: NOW } }),
    // compaction past one hour: now = 1796383000, the buckets before 1796379300 are folded into one point per 300 s, the bucket 1796379300 straddles the boundary (1796379400) and stays raw (a query with step 100 shows the difference)
    history('compaction-past-one-hour', {
        ticks: run(1796383000, 42, 100, (k) => [stat(WEB, 'web', 1 + k * 0.25, 1000000 + 1000 * k, k), stat(DB, 'db', 2, 2000000, k * 10, 0)]),
        now: 1796383000,
        query: { from: 1796378700, to: 1796379900, step: 100 },
    }),
    // points older than historyHours are dropped, a series left without points is removed, `from` is raised to the kept history
    history('dropped-past-history-hours', {
        historyHours: 2,
        ticks: [
            ...run(1796371217, 2, 900, (k) => [stat(cid('d'), 'old-job', 5, 5000000, k)]),
            ...run(1796382917, 13, 900, (k) => webDb(k)),
        ],
        now: 1796382917,
        query: { from: 1796382917 - 10800, to: 1796382917, step: 900 },
    }),
    // ids by exact id, by a 12-character id prefix, by name; an 11-character prefix and an unknown reference match nothing
    history('ids-by-id-prefix-name-unknown', {
        ticks: run(NOW, 3, 30, (k) => [stat(WEB, 'web', 1 + k, 1000000, k), stat(DB, 'db', 2, 2000000, k), stat(CACHE, 'cache', 0.5, 300000, k), stat(cid('d'), 'worker', 3, 400000, k)]),
        now: NOW,
        query: { ids: [WEB, 'bbbbbbbbbbbb', 'cache', 'ddddddddddd', 'nope'] },
    }),
    // totals count every series of the host even when ids leaves them out
    history('totals-over-series-left-out', {
        ticks: run(NOW, 3, 30, (k) => [stat(WEB, 'web', 1 + k, 1000000, k), stat(DB, 'db', 2, 2000000, k), stat(CACHE, 'cache', 0.5, 300000, k)]),
        now: NOW,
        query: { ids: ['web'] },
    }),
    history('ids-match-nothing', { ticks: run(NOW, 3, 30, webDb), now: NOW, query: { ids: ['nope'] } }),
    // a container that appears and disappears; one that is renamed (the name seen last)
    history('appears-and-disappears-and-renamed', {
        ticks: [
            ...run(NOW - 120, 2, 30, (k) => [stat(WEB, 'web', 1, 1000000, k)]),
            { t: NOW - 60, stats: [stat(WEB, 'web', 1, 1000000, 2), stat(cid('e'), 'batch-old', 7, 900000, 0)] },
            { t: NOW - 30, stats: [stat(WEB, 'web', 1, 1000000, 3), stat(cid('e'), 'batch-new', 9, 950000, 1)] },
            { t: NOW, stats: [stat(WEB, 'web', 1, 1000000, 4)] },
        ],
        now: NOW,
        query: {},
    }),
    // rounding: means that end in exactly half a unit (0.375 -> 0.38, 1.5 bytes -> 2, 3.5 -> 4, 0.1875 -> 0.19); totals rounded again
    history('rounding-half-up', {
        ticks: [
            { t: NOW - 30, stats: [stat(WEB, 'web', 0.25, 1, 1), stat(DB, 'db', 0.125, 3, 1)] },
            { t: NOW, stats: [stat(WEB, 'web', 0.5, 2, 2), stat(DB, 'db', 0.25, 4, 2)] },
        ],
        now: NOW,
        query: { step: 120 },
    }),
    history('sampler-off', { intervalSeconds: 0, ticks: run(NOW, 3, 30, webDb), now: NOW, query: {} }),
    // 1-4 are used as 5: the default step is then 60, not 5
    history('interval-3-used-as-5', { intervalSeconds: 3, ticks: run(NOW, 3, 5, webDb), now: NOW, query: {} }),
    history('error-from-not-before-to', { ticks: [], now: NOW, query: { from: NOW, to: NOW } }),
    history('error-from-after-to', { ticks: [], now: NOW, query: { from: NOW, to: NOW - 10 } }),
    history('error-from-not-whole', { ticks: [], now: NOW, query: { from: 'soon' } }),
    history('error-to-not-whole', { ticks: [], now: NOW, query: { to: 1.5 } }),
    history('error-step-zero', { ticks: [], now: NOW, query: { step: 0 } }),
    history('error-step-too-large', { ticks: [], now: NOW, query: { step: 86401 } }),
    history('error-step-not-whole', { ticks: [], now: NOW, query: { step: '30s' } }),
];

// ---------------------------------------------------------------------------------------------------------

const HOUR = 1796382000; // floor(now / 3600) * 3600 for the events below
const ENOW = HOUR + 1000;

function event(time: number, action: string, id: string, name: string, type = 'container'): EventsVector['events'][number] {
    return { time, type, action, id, attributes: { name, image: `${name}:1` } };
}

function events(name: string, over: Partial<EventsVector> & Pick<EventsVector, 'events'>): EventsVector {
    return { name, historyHours: 24, hidden: [], now: ENOW, hours: 3, ...over };
}

const MANY = Array.from({ length: 25 }, (_, i) => cid(String.fromCharCode(97 + i)));

export const EVENTS_CASES: EventsVector[] = [
    // every counted action, in two hours
    events('every-counted-action', {
        events: [
            event(HOUR - 3500, 'start', WEB, 'web'),
            event(HOUR - 3400, 'stop', WEB, 'web'),
            event(HOUR - 3300, 'die', WEB, 'web'),
            event(HOUR - 3200, 'restart', WEB, 'web'),
            event(HOUR - 3100, 'oom', DB, 'db'),
            event(HOUR + 10, 'start', WEB, 'web'),
            event(HOUR + 20, 'die', DB, 'db'),
            event(HOUR + 30, 'health_status', DB, 'db'),
        ],
    }),
    events('health-status-healthy-and-unhealthy', {
        events: [event(HOUR + 1, 'health_status: healthy', WEB, 'web'), event(HOUR + 2, 'health_status: unhealthy', WEB, 'web'), event(HOUR + 3, 'health_status: unhealthy', DB, 'db')],
    }),
    events('other-type-and-uncounted-actions', {
        events: [
            event(HOUR + 1, 'connect', WEB, 'bridge', 'network'),
            event(HOUR + 2, 'start', WEB, 'web', 'image'),
            event(HOUR + 3, 'create', WEB, 'web'),
            event(HOUR + 4, 'exec_start: sh', WEB, 'web'),
            event(HOUR + 5, 'exec_die', WEB, 'web'),
            event(HOUR + 6, 'kill', WEB, 'web'),
            event(HOUR + 7, 'destroy', WEB, 'web'),
            event(HOUR + 8, 'start', WEB, 'web'),
        ],
    }),
    events('hidden-container', { hidden: [DB], events: [event(HOUR + 1, 'die', DB, 'db'), event(HOUR + 2, 'oom', DB, 'db'), event(HOUR + 3, 'die', WEB, 'web')] }),
    // 3 hours: HOUR-7200 .. HOUR; an event exactly on a boundary belongs to the hour it starts; one second before to the previous one
    events('hour-boundaries-and-older-than-hours', {
        events: [event(HOUR - 7201, 'die', WEB, 'web'), event(HOUR - 7200, 'die', WEB, 'web'), event(HOUR - 3601, 'die', WEB, 'web'), event(HOUR - 3600, 'die', WEB, 'web'), event(HOUR - 1, 'die', WEB, 'web'), event(HOUR, 'die', WEB, 'web')],
    }),
    // 25 containers: the 20 first by the sort order are listed
    events('more-than-20-containers', { events: MANY.flatMap((id, i) => [event(HOUR + i, 'die', id, `c${String(i).padStart(2, '0')}`), ...(i % 5 === 0 ? [event(HOUR + 100 + i, 'oom', id, `c${String(i).padStart(2, '0')}`)] : [])]) }),
    // oom desc, then die, then restart, then name; a tie on everything is ordered by name
    events('sort-order-with-ties', {
        events: [
            event(HOUR + 1, 'oom', cid('a'), 'zeta'),
            event(HOUR + 2, 'oom', cid('b'), 'alpha'),
            event(HOUR + 3, 'die', cid('b'), 'alpha'),
            event(HOUR + 4, 'die', cid('c'), 'mid'),
            event(HOUR + 5, 'die', cid('c'), 'mid'),
            event(HOUR + 6, 'die', cid('d'), 'beta'),
            event(HOUR + 7, 'die', cid('d'), 'beta'),
            event(HOUR + 8, 'restart', cid('d'), 'beta'),
            event(HOUR + 9, 'die', cid('e'), 'aaa'),
            event(HOUR + 10, 'die', cid('e'), 'aaa'),
            event(HOUR + 11, 'restart', cid('e'), 'aaa'),
            event(HOUR + 12, 'start', cid('f'), 'only-start'),
        ],
    }),
    // the name is the one seen last
    events('name-seen-last', { events: [event(HOUR + 1, 'start', WEB, 'web-old'), event(HOUR + 2, 'start', WEB, 'web-new')] }),
    events('one-hour', { hours: 1, events: [event(HOUR - 1, 'die', WEB, 'web'), event(HOUR + 1, 'die', WEB, 'web')] }),
    events('default-hours-24', { hours: undefined, events: [event(HOUR - 86400 + 3600, 'die', WEB, 'web'), event(HOUR - 86400, 'die', WEB, 'web')] }),
    events('no-events', { events: [] }),
    events('error-hours-zero', { hours: 0, events: [] }),
    events('error-hours-above-history', { historyHours: 48, hours: 49, events: [] }),
    events('error-hours-not-whole', { hours: 'many', events: [] }),
];

export function buildHistoryVectors(): string {
    return JSON.stringify(HISTORY_CASES.map((v) => ({ ...v, expected: answerHistory(v) })), null, 2) + '\n';
}

export function buildEventsVectors(): string {
    return JSON.stringify(EVENTS_CASES.map((v) => ({ ...v, expected: answerEvents(v) })), null, 2) + '\n';
}
