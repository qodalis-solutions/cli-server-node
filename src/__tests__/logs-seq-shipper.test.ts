/**
 * The logs-seq plugin's writing side (no network, no real Seq): the shipper's batching, retry with a growing delay, dropped 400s, bounded queue,
 * drain on stop and once-a-minute report to standard error; the console capture and the CLEF event with its redaction.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { SeqLogShipper } from '../../plugins/logs-seq/seq-log-shipper';
import { startSeqLogs, toClef } from '../../plugins/logs-seq/seq-logs';
import { captureConsole, type CapturedLog } from '../../plugins/logs-seq/console-capture';

const URL_ = 'http://seq.test:5341';

interface Sent {
    url: string;
    headers: Record<string, string>;
    body: string;
}

/** A fetch answering from a function (a status, or a thrown error) that records what it was sent. */
function fakeSeq(answer: (sent: Sent, call: number) => number | Error = () => 201) {
    const requests: Sent[] = [];
    const fetchFn = (async (input: string, init: RequestInit) => {
        const sent = { url: String(input), headers: init.headers as Record<string, string>, body: String(init.body) };
        requests.push(sent);
        const result = answer(sent, requests.length);
        if (result instanceof Error) throw result;
        return new Response(null, { status: result, statusText: result === 503 ? 'Service Unavailable' : result === 400 ? 'Bad Request' : 'Created' });
    }) as unknown as typeof fetch;
    return { fetch: fetchFn, requests };
}

function shipper(fetchFn: typeof fetch, over: Partial<ConstructorParameters<typeof SeqLogShipper>[0]> = {}) {
    const errors: string[] = [];
    const s = new SeqLogShipper({ serverUrl: URL_, apiKey: 'key', queueLimit: 10_000, batchSize: 500, flushIntervalMs: 0, requestTimeoutMs: 10_000, fetch: fetchFn, errors: (line) => errors.push(line), ...over });
    return { shipper: s, errors };
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
    vi.useRealTimers();
});

describe('SeqLogShipper', () => {
    it('sends batches to /ingest/clef with the key and the CLEF content type, one event per line', async () => {
        const seq = fakeSeq();
        const { shipper: s } = shipper(seq.fetch, { batchSize: 2 });

        s.enqueue('{"@m":"a"}');
        s.enqueue('{"@m":"b"}');
        s.enqueue('{"@m":"c"}');
        await vi.advanceTimersByTimeAsync(10);

        expect(seq.requests.map((r) => r.body)).toEqual(['{"@m":"a"}\n{"@m":"b"}', '{"@m":"c"}']);
        expect(seq.requests[0].url).toBe(`${URL_}/ingest/clef`);
        expect(seq.requests[0].headers).toEqual({ 'Content-Type': 'application/vnd.serilog.clef', 'X-Seq-ApiKey': 'key' });
        await s.stop();
    });

    it('waits the flush interval so a burst goes in one request', async () => {
        const seq = fakeSeq();
        const { shipper: s } = shipper(seq.fetch, { flushIntervalMs: 2000 });

        s.enqueue('1');
        s.enqueue('2');
        await vi.advanceTimersByTimeAsync(1999);
        expect(seq.requests).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(seq.requests.map((r) => r.body)).toEqual(['1\n2']);
        await s.stop();
    });

    it('retries a failed batch with a growing delay and reports it to standard error', async () => {
        const seq = fakeSeq((_, call) => (call < 3 ? 503 : 201));
        const { shipper: s, errors } = shipper(seq.fetch);

        s.enqueue('{"@m":"kept"}');
        await vi.advanceTimersByTimeAsync(1);
        expect(seq.requests).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1999); // the first retry, 2 s after the failure
        expect(seq.requests).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(3999);
        expect(seq.requests).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1); // the second retry waits 4 s
        expect(seq.requests).toHaveLength(3);

        expect(seq.requests.every((r) => r.body === '{"@m":"kept"}')).toBe(true);
        expect(errors).toEqual([`[qodalis] Could not send logs to Seq at ${URL_}: Seq answered 503 Service Unavailable; retrying`]);
        expect(s.pending).toBe(0);
        await s.stop();
    });

    it('caps the retry delay at a minute', async () => {
        const seq = fakeSeq(() => 503);
        const { shipper: s } = shipper(seq.fetch);

        s.enqueue('x');
        // Requests at 0, 2, 6, 14, 30 and 62 seconds, then every 60
        await vi.advanceTimersByTimeAsync(61_999);
        expect(seq.requests).toHaveLength(5);
        await vi.advanceTimersByTimeAsync(1);
        expect(seq.requests).toHaveLength(6);
        await vi.advanceTimersByTimeAsync(59_999);
        expect(seq.requests).toHaveLength(6);
        await vi.advanceTimersByTimeAsync(1);
        expect(seq.requests).toHaveLength(7);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(seq.requests).toHaveLength(8);
        await s.stop();
    });

    it('drops a batch Seq rejects with 400, so later events still go', async () => {
        const seq = fakeSeq((sent) => (sent.body.includes('bad') ? 400 : 201));
        const { shipper: s, errors } = shipper(seq.fetch, { batchSize: 1 });

        s.enqueue('{"@m":"bad"}');
        await vi.advanceTimersByTimeAsync(10);
        s.enqueue('{"@m":"good"}');
        await vi.advanceTimersByTimeAsync(10);

        expect(seq.requests.map((r) => r.body)).toEqual(['{"@m":"bad"}', '{"@m":"good"}']);
        expect(errors[0]).toContain('Seq answered 400 Bad Request; 1 events dropped');
        await s.stop();
    });

    it('keeps at most queueLimit events, dropping the oldest', async () => {
        const seq = fakeSeq();
        const { shipper: s } = shipper(seq.fetch, { queueLimit: 2, flushIntervalMs: 60_000 });

        for (const e of ['a', 'b', 'c', 'd']) s.enqueue(e);
        expect(s.pending).toBe(2);
        await s.stop();

        expect(seq.requests.map((r) => r.body)).toEqual(['c\nd']);
    });

    it('sends what is queued when it stops, in batches, and ignores events after that', async () => {
        const seq = fakeSeq();
        const { shipper: s } = shipper(seq.fetch, { flushIntervalMs: 300_000, batchSize: 2 });

        for (const e of ['1', '2', '3']) s.enqueue(e);
        await s.stop();
        s.enqueue('late');
        await s.stop();

        expect(seq.requests.map((r) => r.body)).toEqual(['1\n2', '3']);
    });

    it('stops during a retry wait and sends the batch it was holding once more', async () => {
        const seq = fakeSeq((_, call) => (call === 1 ? 503 : 201));
        const { shipper: s } = shipper(seq.fetch);

        s.enqueue('held');
        await vi.advanceTimersByTimeAsync(10);
        s.enqueue('queued');
        await s.stop();

        expect(seq.requests.map((r) => r.body)).toEqual(['held', 'held\nqueued']);
    });

    it('gives up draining after one failure instead of retrying', async () => {
        const seq = fakeSeq(() => 503);
        const { shipper: s } = shipper(seq.fetch, { flushIntervalMs: 300_000, batchSize: 1 });

        s.enqueue('1');
        s.enqueue('2');
        await s.stop();

        expect(seq.requests).toHaveLength(1);
    });

    it('reports at most once a minute, with the network error behind "fetch failed"', async () => {
        const refused = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:5341') });
        const seq = fakeSeq(() => refused);
        const { shipper: s, errors } = shipper(seq.fetch);

        s.enqueue('x');
        await vi.advanceTimersByTimeAsync(61_999);
        expect(seq.requests).toHaveLength(5);
        expect(errors).toEqual([`[qodalis] Could not send logs to Seq at ${URL_}: connect ECONNREFUSED 127.0.0.1:5341; retrying`]);

        await vi.advanceTimersByTimeAsync(1);
        expect(errors).toHaveLength(2);
        await s.stop();
    });

    it('never throws into the caller: a failing fetch, a failing error writer and a stopped shipper are all quiet', async () => {
        const seq = fakeSeq(() => new Error('boom'));
        const { shipper: s } = shipper(seq.fetch, { errors: () => { throw new Error('stderr closed'); } });

        expect(() => s.enqueue('x')).not.toThrow();
        await vi.advanceTimersByTimeAsync(10);
        await expect(s.stop()).resolves.toBeUndefined();
        expect(() => s.enqueue('y')).not.toThrow();
    });
});

describe('toClef', () => {
    const log = (over: Partial<CapturedLog> = {}): CapturedLog => ({ timestamp: new Date('2026-11-05T20:00:00Z'), level: 'WARN', message: 'slow', source: 'console', ...over });

    it('has @t, @m, @l, SourceContext and Service on one line, and @x for an error', () => {
        const event = toClef(log({ level: 'ERROR', exception: 'Error: boom\n    at x' }), 'ratebell-jobs');

        expect(JSON.parse(event)).toEqual({ '@t': '2026-11-05T20:00:00.000Z', '@m': 'slow', '@l': 'Error', '@x': 'Error: boom\n    at x', SourceContext: 'console', Service: 'ratebell-jobs' });
        expect(event).not.toContain('\n');
        expect(JSON.parse(toClef(log(), 's'))).not.toHaveProperty('@x');
    });

    it('names the levels as Seq does', () => {
        const level = (l: CapturedLog['level']) => JSON.parse(toClef(log({ level: l }), 's'))['@l'];

        expect([level('DEBUG'), level('INFO'), level('WARN'), level('ERROR')]).toEqual(['Debug', 'Information', 'Warning', 'Error']);
    });

    it('redacts secrets in the message and the stack as the admin buffer does', () => {
        const event = JSON.parse(toClef(log({ message: 'login password: hunter2 token=abc', exception: 'Error: token: s3cret' }), 's'));

        expect(event['@m']).toBe('login password: [REDACTED] token=[REDACTED]');
        expect(event['@x']).toBe('Error: token: [REDACTED]');
    });
});

describe('captureConsole', () => {
    let saved: { log: typeof console.log; warn: typeof console.warn; error: typeof console.error };
    let seen: { log: unknown[][]; warn: unknown[][]; error: unknown[][] };
    beforeEach(() => {
        saved = { log: console.log, warn: console.warn, error: console.error };
        seen = { log: [], warn: [], error: [] };
        console.log = (...a: unknown[]) => void seen.log.push(a);
        console.warn = (...a: unknown[]) => void seen.warn.push(a);
        console.error = (...a: unknown[]) => void seen.error.push(a);
    });
    afterEach(() => {
        Object.assign(console, saved);
    });

    it('captures log as INFO, warn as WARN and error as ERROR, passes every call on, and puts the console back', () => {
        const logs: CapturedLog[] = [];
        const installed = { log: console.log, warn: console.warn, error: console.error };
        const release = captureConsole((l) => logs.push(l));
        expect(console.log).not.toBe(installed.log);

        console.log('hello %s', 'world', 3);
        console.warn('careful');
        console.error('bad');
        release();

        expect(logs.map((l) => [l.level, l.message, l.source])).toEqual([['INFO', 'hello world 3', 'console'], ['WARN', 'careful', 'console'], ['ERROR', 'bad', 'console']]);
        expect(seen).toEqual({ log: [['hello %s', 'world', 3]], warn: [['careful']], error: [['bad']] });
        expect([console.log, console.warn, console.error]).toEqual([installed.log, installed.warn, installed.error]);
    });

    it("reports Node's own process warnings as WARN with source node, and an Error argument's stack", () => {
        const logs: CapturedLog[] = [];
        const release = captureConsole((l) => logs.push(l));
        const error = new Error('boom');

        console.error('(node:1234) [DEP0205] DeprecationWarning: x is deprecated');
        console.error('failed:', error);
        release();

        expect(logs[0]).toMatchObject({ level: 'WARN', source: 'node' });
        expect(logs[1]).toMatchObject({ level: 'ERROR', source: 'console', exception: error.stack });
    });

    it('stops capturing but stays out of the way when something else wrapped the console after it', () => {
        const logs: CapturedLog[] = [];
        const release = captureConsole((l) => logs.push(l));
        const ours = console.log;
        const other = (...a: unknown[]) => ours(...a);
        console.log = other;

        release();
        console.log('after');

        expect(console.log).toBe(other);
        expect(logs).toEqual([]);
        expect(seen.log).toEqual([['after']]);
    });

    it('never breaks the caller when the listener throws', () => {
        const release = captureConsole(() => {
            throw new Error('listener');
        });

        expect(() => console.log('still printed')).not.toThrow();
        release();
        expect(seen.log).toEqual([['still printed']]);
    });
});

describe('startSeqLogs', () => {
    let saved: { log: typeof console.log; warn: typeof console.warn; error: typeof console.error };
    beforeEach(() => {
        saved = { log: console.log, warn: console.warn, error: console.error };
        console.log = () => undefined;
        console.warn = () => undefined;
        console.error = () => undefined;
    });
    afterEach(() => {
        Object.assign(console, saved);
    });

    it('ships the console output of the minimum level and above, redacted, tagged with the service, and sends the rest when stopped', async () => {
        const seq = fakeSeq();
        const stub = { log: console.log, warn: console.warn };
        const handle = startSeqLogs({ serverUrl: URL_, apiKey: 'key', serviceName: 'ratebell-jobs', minimumLevel: 'warn', flushIntervalMs: 300_000, fetch: seq.fetch });

        console.log('skipped, below the minimum');
        console.warn('first password: hunter2');
        console.error('second', new Error('boom'));
        await handle.stop();

        const events = seq.requests.flatMap((r) => r.body.split('\n')).map((l) => JSON.parse(l));
        expect(events.map((e) => [e['@l'], e['@m'].split('\n')[0], e.Service, e.SourceContext])).toEqual([
            ['Warning', 'first password: [REDACTED]', 'ratebell-jobs', 'console'],
            ['Error', 'second Error: boom', 'ratebell-jobs', 'console'],
        ]);
        expect(events[1]['@x']).toContain('Error: boom');
        expect(JSON.stringify(events)).not.toContain('hunter2');
        expect(console.log).toBe(stub.log);
        expect(console.warn).toBe(stub.warn);
        expect(handle.store?.name).toBe('seq');
    });

    it('has no store when readHistory is off, and refuses a bad option before touching the console', () => {
        const before = console.log;

        expect(startSeqLogs({ serverUrl: URL_, readHistory: false, fetch: fakeSeq().fetch }).store).toBeUndefined();
        console.log = before;
        expect(() => startSeqLogs({ serverUrl: 'seq:5341' })).toThrow('serverUrl');
        expect(console.log).toBe(before);
    });
});
