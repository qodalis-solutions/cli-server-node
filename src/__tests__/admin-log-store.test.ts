/**
 * The Console's Logs page and `admin logs` read their history from the log store a plugin publishes (`logs.store`):
 * both routes answer from it with the JSON of the .NET server, a failing store is 502, and without one the buffer answers.
 */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
    LOGS_STORE_SERVICE,
    countLogHistogram,
    type QdLogHistogramOptions,
    type QdLogPage,
    type QdLogQueryOptions,
    type QdLogRecord,
    type QdLogStore,
} from '@qodalis/server-abstractions';
import { createQdServer, QdServerResult } from '../create-qd-server';
import { QdAdminBuilder, QdAdminPluginResult } from '../../plugins/admin/index';
import { createLogsController } from '../../plugins/admin/controllers/logs-controller';
import { LogRingBuffer } from '../../plugins/admin/services/log-ring-buffer';
import { runCommand } from './command-test-helpers';

const record = (minutes: number, level: QdLogRecord['level'], message: string, extra: Partial<QdLogRecord> = {}): QdLogRecord => ({
    timestamp: new Date(Date.UTC(2026, 10, 5, 20, 0) - minutes * 60_000).toISOString(),
    level,
    message,
    source: 'RateBell.Api',
    ...extra,
});

/** A store of a fixed list, newest first, that records the queries it gets. */
class FakeStore implements QdLogStore {
    readonly name = 'seq';
    readonly persistent = true;
    queries: QdLogQueryOptions[] = [];
    histograms: QdLogHistogramOptions[] = [];
    fail?: Error;
    constructor(public entries: QdLogRecord[], public total: number | null = null) {}
    async query(options: QdLogQueryOptions): Promise<QdLogPage> {
        this.queries.push(options);
        if (this.fail) throw this.fail;
        const page = this.entries.slice(options.offset, options.offset + options.limit);
        return { entries: page, total: this.total, hasMore: this.entries.length > options.offset + options.limit };
    }
    async services(): Promise<string[]> {
        if (this.fail) throw this.fail;
        return ['ratebell-api', 'ratebell-jobs'];
    }
}

function app(buffer: LogRingBuffer, store?: QdLogStore) {
    return express().use('/logs', createLogsController(buffer, () => store));
}

describe('GET /logs from a log store', () => {
    it('answers the .NET JSON: entries with service and exception, total null with hasMore, store, persistent, services', async () => {
        const store = new FakeStore([
            record(0, 'ERROR', "It's broken", { service: 'ratebell-api', exception: 'Error: boom\n    at x' }),
            record(1, 'INFO', 'Fetched', { service: 'ratebell-jobs' }),
            record(2, 'DEBUG', 'tick'),
        ]);

        const res = await request(app(new LogRingBuffer(), store)).get('/logs?limit=2&offset=0&level=error,warning&search=it&service=ratebell-api&from=2026-11-05T19:00:00Z').expect(200);

        expect(res.body).toEqual({
            entries: [
                { timestamp: '2026-11-05T20:00:00.000Z', level: 'ERROR', message: "It's broken", source: 'RateBell.Api', service: 'ratebell-api', exception: 'Error: boom\n    at x' },
                { timestamp: '2026-11-05T19:59:00.000Z', level: 'INFO', message: 'Fetched', source: 'RateBell.Api', service: 'ratebell-jobs', exception: null },
            ],
            total: null,
            limit: 2,
            offset: 0,
            hasMore: true,
            store: 'seq',
            persistent: true,
            services: ['ratebell-api', 'ratebell-jobs'],
        });
        expect(store.queries[0]).toMatchObject({ levels: ['ERROR', 'WARN'], search: 'it', service: 'ratebell-api', limit: 2, offset: 0 });
        expect(store.queries[0].from?.toISOString()).toBe('2026-11-05T19:00:00.000Z');
    });

    it('limits to 500 (100 when absent or not positive), skips a negative offset, and rejects an unknown level or bad time', async () => {
        const store = new FakeStore([]);
        const server = app(new LogRingBuffer(), store);

        await request(server).get('/logs?limit=9999').expect(200);
        await request(server).get('/logs?limit=0&offset=-5').expect(200);
        await request(server).get('/logs').expect(200);
        expect(store.queries.map((q) => [q.limit, q.offset])).toEqual([[500, 0], [100, 0], [100, 0]]);

        const level = await request(server).get('/logs?level=loud').expect(400);
        expect(level.body).toEqual({ error: "Unknown level 'loud': use DEBUG, INFO, WARN, ERROR." });
        await request(server).get('/logs?from=yesterday').expect(400);
        expect(store.queries).toHaveLength(3);
    });

    it('answers 502 { error } when the store fails', async () => {
        const store = new FakeStore([]);
        store.fail = new Error('connect ECONNREFUSED');

        const res = await request(app(new LogRingBuffer(), store)).get('/logs').expect(502);

        expect(res.body).toEqual({ error: 'The log store (seq) is unavailable: connect ECONNREFUSED' });
    });

    it('answers from the buffer exactly as before when there is no store', async () => {
        const buffer = new LogRingBuffer();
        buffer.push({ timestamp: '2026-11-05T20:00:00.000Z', level: 'WARN', message: 'slow', source: 'console' });

        const res = await request(app(buffer)).get('/logs').expect(200);

        expect(res.body).toEqual({
            entries: [{ timestamp: '2026-11-05T20:00:00.000Z', level: 'WARN', message: 'slow', source: 'console' }],
            total: 1,
            store: 'memory',
            persistent: false,
            limit: 100,
            offset: 0,
            hasMore: false,
            services: ['console'],
        });
    });

    it('looks the store up at each request, so one that appears later is used', async () => {
        let store: QdLogStore | undefined;
        const server = express().use('/logs', createLogsController(new LogRingBuffer(), () => store));

        expect((await request(server).get('/logs').expect(200)).body.store).toBe('memory');
        store = new FakeStore([]);
        expect((await request(server).get('/logs').expect(200)).body.store).toBe('seq');
    });
});

describe('GET /logs/histogram from a log store', () => {
    const range = '?from=2026-11-05T00:00:00Z&to=2026-11-05T04:00:00Z&buckets=4';

    it('counts by paging through query when the store has no histogram', async () => {
        const at = (hour: number, level: QdLogRecord['level']): QdLogRecord => ({ timestamp: `2026-11-05T0${hour}:30:00.000Z`, level, message: 'm', source: 's' });
        const store = new FakeStore([at(3, 'ERROR'), at(3, 'ERROR'), at(1, 'INFO'), at(0, 'WARN'), { ...at(0, 'INFO'), timestamp: '2026-11-04T23:59:00.000Z' }]);

        const res = await request(app(new LogRingBuffer(), store)).get(`/logs/histogram${range}&level=info,warn,error`).expect(200);

        expect(res.body).toEqual({
            from: '2026-11-05T00:00:00.000Z',
            to: '2026-11-05T04:00:00.000Z',
            bucketMs: 3_600_000,
            buckets: [
                { start: '2026-11-05T00:00:00.000Z', DEBUG: 0, INFO: 0, WARN: 1, ERROR: 0 },
                { start: '2026-11-05T01:00:00.000Z', DEBUG: 0, INFO: 1, WARN: 0, ERROR: 0 },
                { start: '2026-11-05T02:00:00.000Z', DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 },
                { start: '2026-11-05T03:00:00.000Z', DEBUG: 0, INFO: 0, WARN: 0, ERROR: 2 },
            ],
            totals: { DEBUG: 0, INFO: 1, WARN: 1, ERROR: 2 },
            store: 'seq',
        });
        // The entry before the range is not counted; the filters reach the store with the range
        expect(store.queries[0]).toMatchObject({ levels: ['INFO', 'WARN', 'ERROR'], limit: 500, offset: 0 });
    });

    it('asks a store that can count to do so', async () => {
        const store = new FakeStore([]);
        store.histogram = async (options) => {
            store.histograms.push(options);
            return { buckets: [{ DEBUG: 0, INFO: 5, WARN: 0, ERROR: 1 }, { DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 }] };
        };

        const res = await request(app(new LogRingBuffer(), store)).get('/logs/histogram?from=2026-11-05T00:00:00Z&to=2026-11-05T02:00:00Z&buckets=2&service=api&search=x').expect(200);

        expect(store.queries).toHaveLength(0);
        expect(store.histograms[0]).toMatchObject({ buckets: 2, service: 'api', search: 'x', levels: [] });
        expect(res.body.totals).toEqual({ DEBUG: 0, INFO: 5, WARN: 0, ERROR: 1 });
        expect(res.body.buckets[1].start).toBe('2026-11-05T01:00:00.000Z');
    });

    it('answers 400 for a bad range or level and 502 when the store fails', async () => {
        const store = new FakeStore([]);
        const server = app(new LogRingBuffer(), store);

        await request(server).get('/logs/histogram?from=2026-11-05T04:00:00Z&to=2026-11-05T00:00:00Z').expect(400);
        await request(server).get('/logs/histogram?level=loud').expect(400);
        store.fail = new Error('Seq answered 503');
        const res = await request(server).get(`/logs/histogram${range}`).expect(502);
        expect(res.body).toEqual({ error: 'The log store (seq) is unavailable: Seq answered 503' });
    });

    it('countLogHistogram stops when a page is empty or the store says there is no more', async () => {
        const store = new FakeStore([record(0, 'INFO', 'a'), record(1, 'INFO', 'b')], 2);
        const counted = await countLogHistogram(store, { levels: [], from: new Date('2026-11-05T19:00:00Z'), to: new Date('2026-11-05T21:00:00Z'), buckets: 2 });

        expect(counted.buckets.map((c) => c.INFO)).toEqual([1, 1]);
        expect(store.queries).toHaveLength(1);
    });
});

describe('admin logs from a log store', () => {
    const hosts: Array<{ cli: QdServerResult; admin: QdAdminPluginResult }> = [];
    afterEach(() => {
        for (const h of hosts.splice(0)) {
            h.admin.dispose();
            h.cli.eventSocketManager.dispose();
            h.cli.logSocketManager.dispose();
        }
    });

    function start() {
        const cli = createQdServer();
        const admin = new QdAdminBuilder().setCredentials('admin', 'pass').setJwtSecret('secret').build({
            registry: cli.registry,
            eventSocketManager: cli.eventSocketManager,
            builder: cli.builder,
            executor: cli.executor,
            broadcastFn: () => {},
        });
        admin.logBuffer.restoreConsole();
        admin.statusSampler.stop();
        cli.mountPlugin(admin);
        hosts.push({ cli, admin });
        return { cli, admin };
    }

    it('reads the history from the store, oldest first, and from the buffer without one', async () => {
        const { cli, admin } = start();
        admin.logBuffer.push({ timestamp: new Date().toISOString(), level: 'INFO', message: 'from the buffer', source: 'console' });
        expect((await runCommand(cli, 'admin logs')).text).toContain('from the buffer');

        const store = new FakeStore([record(0, 'ERROR', 'newest'), record(1, 'INFO', 'older')]);
        cli.builder.pluginServices.set(LOGS_STORE_SERVICE, store);
        const result = await runCommand(cli, 'admin logs --level warn,error');

        expect(result.text).toContain('older');
        expect(result.text.indexOf('older')).toBeLessThan(result.text.indexOf('newest'));
        expect(result.text).not.toContain('from the buffer');
        expect(store.queries[0]).toMatchObject({ levels: ['WARN', 'ERROR'], limit: 50, offset: 0 });
    });

    it('pages through the store for a limit above 500 and reports a failing store', async () => {
        const { cli } = start();
        const store = new FakeStore(Array.from({ length: 700 }, (_, i) => record(i, 'INFO', `entry ${i}`)));
        cli.builder.pluginServices.set(LOGS_STORE_SERVICE, store);

        const result = await runCommand(cli, 'admin logs --limit 600');
        expect(store.queries.map((q) => [q.limit, q.offset])).toEqual([[500, 0], [100, 500]]);
        expect(result.text).toContain('entry 599');
        expect(result.text).not.toContain('entry 600');

        store.fail = new Error('refused');
        const failed = await runCommand(cli, 'admin logs');
        expect(failed.exitCode).toBe(1);
        expect(failed.text).toContain('The log store (seq) is unavailable: refused');
    });
});
