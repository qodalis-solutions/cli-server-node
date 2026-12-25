/**
 * The Docker Overview (qodalis-console#99): the pure history buffer and event counter against the vectors of
 * `plugins/docker/fixtures/overview`, and the sampler, `GET /stats/history` and `GET /events/summary` against the fake engine.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { EventCounter, foldPoints, StatsHistory, type StatsSampleInput } from '@qodalis/cli-server-plugin-docker';
import { mapStats } from '../../plugins/docker/shapes';
import { DOCKER, startDocker, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { ENGINE_FIXTURES, FIXTURE_NOW, FIXTURES_DIR } from './docker/fake-engine';
import { answerEvents, answerHistory, buildEventsVectors, buildHistoryVectors, type EventsVector, type HistoryVector } from './docker/overview-vectors';

const dir = join(FIXTURES_DIR, 'overview');
const read = (file: string): string => readFileSync(join(dir, file), 'utf8');

describe('overview vectors', () => {
    it('the committed vector files are what the code produces (npm run generate:docker-expected)', () => {
        expect(read('history-vectors.json')).toBe(buildHistoryVectors());
        expect(read('events-vectors.json')).toBe(buildEventsVectors());
    });

    it('the pure module answers every committed vector (as the ports do)', () => {
        const history = JSON.parse(read('history-vectors.json')) as HistoryVector[];
        const events = JSON.parse(read('events-vectors.json')) as EventsVector[];
        expect(history.length).toBeGreaterThanOrEqual(19);
        expect(events.length).toBeGreaterThanOrEqual(13);
        for (const v of history) expect(JSON.parse(JSON.stringify(answerHistory(v))), v.name).toEqual(v.expected);
        for (const v of events) expect(JSON.parse(JSON.stringify(answerEvents(v))), v.name).toEqual(v.expected);
    });

    const find = <T extends { name: string }>(all: T[], name: string): T => all.find((v) => v.name === name)!;
    const history = () => JSON.parse(read('history-vectors.json')) as Array<HistoryVector & { expected: any }>;
    const events = () => JSON.parse(read('events-vectors.json')) as Array<EventsVector & { expected: any }>;

    it('rounding is half up on exact halves (by hand: 0.375 -> 0.38, 1.5 -> 2, 0.1875 -> 0.19, 3.5 -> 4, total 0.38 + 0.19 -> 0.57)', () => {
        const e = find(history(), 'rounding-half-up').expected;
        const byName = Object.fromEntries(e.series.map((s: any) => [s.name, s.points]));
        expect(byName.web).toEqual([[1796382840, 0.38, 2, 1073741824, 200, 100, 8192, 1024]]);
        expect(byName.db).toEqual([[1796382840, 0.19, 4, 1073741824, 200, 100, 8192, 1024]]);
        expect(e.totals).toEqual([[1796382840, 0.57, 6, 0, 400, 200, 16384, 2048]]);
        expect(foldPoints(0, [[1, 0.25, 1, 9, 1, 1, 1, 1], [2, 0.5, 2, 7, 2, 2, 2, 2]])).toEqual([0, 0.38, 2, 7, 2, 2, 2, 2]);
    });

    it('compaction folds whole 300 s buckets older than an hour once, and keeps the straddling bucket raw (by hand)', () => {
        const e = find(history(), 'compaction-past-one-hour').expected;
        const web = e.series.find((s: any) => s.name === 'web').points;
        // ticks every 100 s from 1796378900 (cpu 1, 1.25, ...); now = 1796383000, so buckets starting up to 1796379100 are folded
        expect(web.map((p: number[]) => p[0])).toEqual([1796378700, 1796379000, 1796379300, 1796379400, 1796379500, 1796379600, 1796379700, 1796379800, 1796379900]);
        // 1796379000: ticks 9000, 9100, 9200 (cpu 1.25, 1.5, 1.75) -> mean 1.5, memory mean 1002000, counters of the newest (k = 3)
        expect(web[1]).toEqual([1796379000, 1.5, 1002000, 1073741824, 300, 150, 12288, 1536]);
        // 1796379300 and later: raw points, one per tick
        expect(web[2]).toEqual([1796379300, 2, 1004000, 1073741824, 400, 200, 16384, 2048]);
    });

    it('totals sum every series even when ids leaves some out (by hand: 1 + 2 + 0.5 = 3.5)', () => {
        const e = find(history(), 'totals-over-series-left-out').expected;
        expect(e.series.map((s: any) => s.name)).toEqual(['web']);
        expect(e.totals[0]).toEqual([1796382840, 3.5, 3300000, 0, 0, 0, 0, 0]);
    });

    it('events: the sort order, the cap of 20, the hour boundaries and the hidden container (by hand)', () => {
        const sort = find(events(), 'sort-order-with-ties').expected;
        expect(sort.containers.map((c: any) => c.name)).toEqual(['alpha', 'zeta', 'aaa', 'beta', 'mid', 'only-start']);
        expect(find(events(), 'more-than-20-containers').expected.containers).toHaveLength(20);
        const boundaries = find(events(), 'hour-boundaries-and-older-than-hours').expected;
        expect(boundaries.buckets.map((b: any) => b.die)).toEqual([2, 2, 1]);
        expect(find(events(), 'hidden-container').expected.containers.map((c: any) => c.name)).toEqual(['web']);
    });

    it('a series beyond 500 is not tracked, and a series without points is removed', () => {
        const h = new StatsHistory(24);
        const sample = (i: number): StatsSampleInput => ({ id: `id${i}`, name: `n${i}`, cpuPercent: 1, memoryBytes: 1, memoryLimitBytes: 1, netRxBytes: 0, netTxBytes: 0, blockReadBytes: 0, blockWriteBytes: 0 });
        h.tick(1000, Array.from({ length: 501 }, (_, i) => sample(i)));
        expect(h.seriesCount).toBe(500);
        h.tick(1000 + 25 * 3600, [sample(0)]);
        expect(h.seriesCount).toBe(1);
    });

    it('the counter drops hours older than the history', () => {
        const c = new EventCounter(2);
        c.add([{ time: 1796378400 - 7200, type: 'container', action: 'die', id: 'a', attributes: { name: 'a' } }, { time: 1796378400, type: 'container', action: 'die', id: 'b', attributes: { name: 'b' } }]);
        c.drop(1796378400 + 10);
        expect(c.summary(1796378400 + 10, 2).containers.map((x) => x.name)).toEqual(['b']);
    });
});

// ---------------------------------------------------------------------------------------------------------

const harnesses: DockerHarness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const T0 = Math.floor(FIXTURE_NOW.getTime() / 1000); // 1796379300

async function start(options: DockerHarnessOptions = {}) {
    let clock = FIXTURE_NOW.getTime();
    const h = await startDocker({ ...options, testing: { now: () => new Date(clock), ...options.testing } });
    harnesses.push(h);
    const get = (path: string) => request(h.cli.app).get(`${DOCKER}${path}`);
    return { h, get, service: h.plugin.service, setSeconds: (t: number) => void (clock = t * 1000) };
}

const sampleOf = (name: string, n: number) => JSON.parse(readFileSync(join(ENGINE_FIXTURES, `stats-${name}.json`), 'utf8'))[n];

describe('overview sampler', () => {
    it('points appear from the second tick, computed from the previous tick as `first`', async () => {
        const { h, get, service, setSeconds } = await start();
        setSeconds(T0);
        expect(await service.sampleTick()).toBe('ok');
        let answer = (await get('/stats/history?from=' + (T0 - 600) + '&to=' + T0)).body;
        expect(answer).toMatchObject({ host: 'local', enabled: true, intervalSeconds: 30, from: T0 - 600, to: T0, step: 30, series: [], totals: [] });
        setSeconds(T0 + 30);
        expect(await service.sampleTick()).toBe('ok');
        answer = (await get('/stats/history?from=' + (T0 - 600) + '&to=' + (T0 + 30))).body;
        const names = answer.series.map((s: any) => s.name);
        expect(names).toEqual(['db', 'internal-agent', 'postgres-prod', 'scheduler', 'toolbox', 'web']);
        expect(names).not.toContain('cache'); // paused
        expect(names).not.toContain('worker'); // exited
        const expectedWeb = mapStats('x', 'web', sampleOf('web', 0), sampleOf('web', 1));
        const web = answer.series.find((s: any) => s.name === 'web');
        expect(web.points).toEqual([[T0 + 30, expectedWeb.cpuPercent, expectedWeb.memoryBytes, expectedWeb.memoryLimitBytes, expectedWeb.netRxBytes, expectedWeb.netTxBytes, expectedWeb.blockReadBytes, expectedWeb.blockWriteBytes]]);
        expect(answer.totals).toHaveLength(1);
        expect(answer.totals[0][0]).toBe(T0 + 30);
        expect(answer.totals[0][3]).toBe(0);
        // one engine sample per container per tick (no second sample inside a tick)
        expect(h.engine.requests.filter((r) => /\/containers\/[^/]+\/stats$/.test(r.path) && r.query['one-shot'] === '1').length).toBe(12);
    });

    it('ids select series by name, id and 12-character prefix; totals keep every series', async () => {
        const { get, service, setSeconds } = await start();
        for (const dt of [0, 30, 60]) {
            setSeconds(T0 + dt);
            await service.sampleTick();
        }
        const range = `from=${T0 - 60}&to=${T0 + 60}`;
        const all = (await get(`/stats/history?${range}`)).body;
        const web = all.series.find((s: any) => s.name === 'web');
        expect(web.points).toHaveLength(2);
        const byName = (await get(`/stats/history?ids=web&${range}`)).body;
        expect(byName.series.map((s: any) => s.name)).toEqual(['web']);
        expect(byName.totals).toEqual(all.totals);
        const byPrefix = (await get(`/stats/history?ids=${web.id.slice(0, 12)},nope&${range}`)).body;
        expect(byPrefix.series.map((s: any) => s.id)).toEqual([web.id]);
        expect((await get(`/stats/history?ids=${web.id.slice(0, 11)}&${range}`)).body.series).toEqual([]);
    });

    it('a hidden container is never sampled, counted or listed', async () => {
        const { h, get, service, setSeconds } = await start({ settings: { hide: ['internal-*'] } });
        setSeconds(T0);
        await service.sampleTick();
        setSeconds(T0 + 30);
        await service.sampleTick();
        const answer = (await get('/stats/history?from=' + (T0 - 60) + '&to=' + (T0 + 30))).body;
        expect(answer.series.map((s: any) => s.name)).not.toContain('internal-agent');
        const hidden = JSON.parse(readFileSync(join(ENGINE_FIXTURES, 'containers.json'), 'utf8')).find((c: any) => c.Names[0] === '/internal-agent').Id;
        expect(h.engine.requests.some((r) => r.path.includes(hidden) && r.path.endsWith('/stats'))).toBe(false);
        const summary = (await get('/events/summary?hours=3')).body;
        expect(summary.containers.map((c: any) => c.name)).toEqual(['worker', 'scheduler']);
    });

    it('an unreachable host: failed ticks record nothing, never throw, and back off to once every 300 s after three', async () => {
        const { service, setSeconds, get } = await start({ settings: { hosts: { dead: { endpoint: 'tcp://127.0.0.1:1' } } } });
        const results: string[] = [];
        for (const dt of [0, 30, 60, 90, 120, 359, 360, 389, 390, 420, 659, 660]) {
            setSeconds(T0 + dt);
            results.push(await service.sampleTick('dead'));
        }
        // three failures (0, 30, 60); then one attempt every 300 s after the last attempt: 360 (fails, window to 660)
        expect(results).toEqual(['failed', 'failed', 'failed', 'skipped', 'skipped', 'skipped', 'failed', 'skipped', 'skipped', 'skipped', 'skipped', 'failed']);
        expect((await get('/stats/history?host=dead&from=' + (T0 - 60) + '&to=' + (T0 + 700))).body.series).toEqual([]);
    });

    it('a host that comes back resets the failures and samples again', async () => {
        const failRequests = [{ method: 'GET', path: /^\/containers\/json$/, message: 'engine is down' }];
        const { service, setSeconds } = await start({ engine: { failRequests } });
        const results: string[] = [];
        for (const dt of [0, 30, 60]) {
            setSeconds(T0 + dt);
            results.push(await service.sampleTick());
        }
        failRequests.length = 0;
        setSeconds(T0 + 100);
        results.push(await service.sampleTick()); // inside the back-off window
        setSeconds(T0 + 360);
        results.push(await service.sampleTick());
        setSeconds(T0 + 390);
        results.push(await service.sampleTick());
        expect(results).toEqual(['failed', 'failed', 'failed', 'skipped', 'ok', 'ok']);
    });

    it('a tick that is still running makes the next one skip', async () => {
        const { service, setSeconds } = await start({ engine: { statsDelayMs: 150 } });
        setSeconds(T0);
        const first = service.sampleTick();
        expect(await service.sampleTick()).toBe('skipped');
        expect(await first).toBe('ok');
    });

    it('statsIntervalSeconds 0: enabled false, empty answers, no ticks and no timers', async () => {
        const { h, get, service } = await start({ settings: { statsIntervalSeconds: 0 }, testing: { sampler: true } });
        expect(await service.sampleTick()).toBe('off');
        expect(service.samplerTimers()).toEqual([]);
        const answer = (await get('/stats/history')).body;
        expect(answer).toMatchObject({ host: 'local', enabled: false, intervalSeconds: 0, step: 30, series: [], totals: [] });
        expect(h.engine.requests.some((r) => r.path.endsWith('/stats'))).toBe(false);
    });

    it('1-4 seconds are used as 5; the answer says so', async () => {
        const { get } = await start({ settings: { statsIntervalSeconds: 2 } });
        expect((await get('/stats/history')).body).toMatchObject({ enabled: true, intervalSeconds: 5, step: 60 });
    });

    it('a change of the two settings empties the buffer; a timer runs per host with the plugin and stops on dispose', async () => {
        const { h, get, service, setSeconds } = await start({ settings: { hosts: { second: { endpoint: 'tcp://127.0.0.1:1' } } }, testing: { sampler: true } });
        expect(service.samplerTimers().sort()).toEqual(['local', 'second']);
        for (const dt of [0, 30]) {
            setSeconds(T0 + dt);
            await service.sampleTick();
        }
        const range = `from=${T0 - 60}&to=${T0 + 90}`;
        expect((await get(`/stats/history?${range}`)).body.series.length).toBeGreaterThan(0);
        h.settings.statsHistoryHours = 12;
        expect((await get(`/stats/history?${range}`)).body.series).toEqual([]);
        for (const dt of [60, 90]) {
            setSeconds(T0 + dt);
            await service.sampleTick();
        }
        expect((await get(`/stats/history?${range}`)).body.series.length).toBeGreaterThan(0);
        h.settings.statsIntervalSeconds = 60;
        expect((await get(`/stats/history?${range}`)).body.series).toEqual([]);
        h.settings.statsIntervalSeconds = 0;
        await get('/stats/history');
        expect(service.samplerTimers()).toEqual([]);
        h.settings.statsIntervalSeconds = 30;
        await get('/stats/history');
        expect(service.samplerTimers().sort()).toEqual(['local', 'second']);
        await h.plugin.dispose();
        expect(service.samplerTimers()).toEqual([]);
    });
});

describe('overview events', () => {
    // the fixture events: start internal-agent (1796376600), start worker (1796379000), die worker (1796379120), health_status: unhealthy scheduler (1796379240)
    const HOUR = Math.floor(T0 / 3600) * 3600;

    it('events are counted between ticks, once', async () => {
        const { get, service, setSeconds } = await start();
        setSeconds(1796379121); // reads up to 1796379120, the second of the `die`
        await service.sampleTick();
        let summary = (await get('/events/summary?hours=3')).body;
        expect(summary).toMatchObject({ host: 'local', hours: 3, from: HOUR - 7200, to: HOUR + 3600, step: 3600, actions: ['start', 'stop', 'die', 'oom', 'restart', 'health_status'] });
        expect(summary.buckets.map((b: any) => [b.t - HOUR, b.start, b.die, b.health_status])).toEqual([[-7200, 0, 0, 0], [-3600, 1, 0, 0], [0, 1, 1, 0]]);
        setSeconds(T0); // reads 1796379121 .. T0 - 1: the die is not read again; the health_status is new
        await service.sampleTick();
        summary = (await get('/events/summary?hours=3')).body;
        expect(summary.buckets.map((b: any) => [b.start, b.die, b.health_status])).toEqual([[0, 0, 0], [1, 0, 0], [1, 1, 1]]);
        expect(summary.containers.map((c: any) => [c.name, c.start, c.die, c.health_status])).toEqual([['worker', 1, 1, 0], ['internal-agent', 1, 0, 0], ['scheduler', 0, 0, 1]]);
        setSeconds(T0 + 30);
        await service.sampleTick();
        expect((await get('/events/summary?hours=3')).body.buckets).toEqual(summary.buckets);
    });

    it('with the sampler off the route counts on demand (24 hours at most)', async () => {
        const { h, get } = await start({ settings: { statsIntervalSeconds: 0 } });
        const summary = (await get('/events/summary?hours=3')).body;
        expect(summary.buckets.map((b: any) => [b.start, b.die, b.health_status])).toEqual([[0, 0, 0], [1, 0, 0], [1, 1, 1]]);
        expect(summary.containers.map((c: any) => c.name)).toEqual(['worker', 'internal-agent', 'scheduler']);
        const asked = h.engine.requests.filter((r) => r.path === '/events').at(-1)!;
        expect(asked.query).toMatchObject({ since: String(HOUR - 7200), until: String(T0) });
        expect((await get('/events/summary')).body.hours).toBe(24);
        const tooMany = await get('/events/summary?hours=25');
        expect(tooMany.status).toBe(400);
        expect(tooMany.body).toEqual({ error: 'hours must be a whole number from 1 to 24' });
    });

    it('hours is validated against the history: default 24 or the history when lower', async () => {
        const { get } = await start({ settings: { statsHistoryHours: 6 } });
        expect((await get('/events/summary')).body.hours).toBe(6);
        expect((await get('/events/summary?hours=7')).body).toEqual({ error: 'hours must be a whole number from 1 to 6' });
        for (const bad of ['0', '-1', '1.5', 'x']) expect((await get(`/events/summary?hours=${bad}`)).status, bad).toBe(400);
        const wide = await start({ settings: { statsHistoryHours: 48 } });
        expect((await wide.get('/events/summary?hours=48')).body.buckets).toHaveLength(48);
        expect((await wide.get('/events/summary')).body.hours).toBe(24);
    });
});

describe('overview robustness', () => {
    it('a settings read that throws never throws out of the sampler or its start; it starts once the setting is readable', async () => {
        const { h, service } = await start();
        let broken = false;
        const probe = new (service.constructor as any)({
            settings: () => {
                if (broken) throw new Error('bad configuration');
                return h.settings;
            },
        }) as typeof service;
        broken = true;
        expect(() => probe.startSampler()).not.toThrow();
        expect(probe.samplerTimers()).toEqual([]);
        expect(() => (probe as any).syncSampler()).not.toThrow();
        broken = false;
        (probe as any).syncSampler();
        expect(probe.samplerTimers()).toEqual(['local']);
        probe.stopSampler();
        expect(probe.samplerTimers()).toEqual([]);
    });

    it('an invalid hosts setting is ignored by the sampler and fixed later', async () => {
        const { h, get, service } = await start({ testing: { sampler: true } });
        h.settings.hosts = 'not an object' as any;
        expect((await get('/stats/history')).status).toBe(200);
        expect(service.samplerTimers()).toEqual(['local']);
    });
});

describe('overview routes', () => {
    it('answer 400 for bad values, 404 for an unknown host and 403 for an unsigned caller, like /stats', async () => {
        const { get } = await start();
        const bad: Array<[string, string]> = [
            ['/stats/history?from=abc', 'from must be a whole number of seconds'],
            ['/stats/history?to=1.5', 'to must be a whole number of seconds'],
            [`/stats/history?from=${T0}&to=${T0}`, 'from must be before to'],
            ['/stats/history?step=0', 'step must be a whole number of seconds from 1 to 86400'],
            ['/stats/history?step=86401', 'step must be a whole number of seconds from 1 to 86400'],
            ['/stats/history?step=x', 'step must be a whole number of seconds'],
            [`/stats/history?ids=${Array.from({ length: 101 }, (_, i) => `c${i}`).join(',')}`, 'too many ids (100 at most)'],
        ];
        for (const [path, error] of bad) {
            const res = await get(path);
            expect(res.status, path).toBe(400);
            expect(res.body, path).toEqual({ error });
        }
        expect((await get('/stats/history?host=nope')).status).toBe(404);
        expect((await get('/events/summary?host=nope')).status).toBe(404);
        const locked = await start({ settings: { allowUnprotected: false } });
        expect((await locked.get('/stats/history')).status).toBe(403);
        expect((await locked.get('/events/summary')).status).toBe(403);
    });

    it('a from older than the kept history is raised to it; the default range is the last hour', async () => {
        const { get } = await start({ settings: { statsHistoryHours: 2 } });
        const raised = (await get(`/stats/history?from=${T0 - 100000}&to=${T0}`)).body;
        expect(raised.from).toBe(T0 - 7200);
        const def = (await get('/stats/history')).body;
        expect(def).toMatchObject({ from: T0 - 3600, to: T0, step: 30 });
    });
});
