/**
 * The logs-seq plugin's reading side (no network, no real Seq): the filter expression, paging and `hasMore`, the depth limit, the record
 * mapping, the services list and its cache, the histogram query and its rows, and Seq's errors. Ported case for case from the .NET plugin's tests.
 */
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { SEQ_MAX_DEPTH, SeqLogStore, seqFilter, seqHistogramQuery, seqLiteral, seqTime } from '../../plugins/logs-seq/seq-log-store';
import { FALLBACK_SERVICE_NAME, defaultServiceName, resolveOptions } from '../../plugins/logs-seq/options';

const URL_ = 'http://seq.test:5341';

interface Seen {
    url: string;
    headers: Record<string, string>;
}

/** A fetch that answers from a function and records the requests. */
function fakeSeq(answer: (url: string) => Response | Promise<Response>) {
    const requests: Seen[] = [];
    const fetchFn = (async (input: string, init?: RequestInit) => {
        requests.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
        return answer(String(input));
    }) as unknown as typeof fetch;
    return { fetch: fetchFn, requests };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, statusText: status === 400 ? 'Bad Request' : 'OK', headers: { 'Content-Type': 'application/json' } });

function store(fetchFn: typeof fetch, serviceName = 'ratebell-api') {
    return new SeqLogStore({ serverUrl: URL_, apiKey: 'key', requestTimeoutMs: 10_000, fetch: fetchFn }, serviceName);
}

const query = (o: Partial<Parameters<SeqLogStore['query']>[0]> = {}) => ({ levels: [], limit: 100, offset: 0, ...o });

describe('seqFilter', () => {
    it('combines levels, search and service, escaping quotes', () => {
        const filter = seqFilter({ levels: ['WARN', 'ERROR'], search: "it's 100%", service: 'ratebell-api' })!;

        expect(filter.startsWith("@Level in ['Warning', 'Warn', 'warning', 'warn', 'Error', 'Fatal',")).toBe(true);
        expect(filter).toContain("(Contains(@Message, 'it''s 100%') ci or Contains(SourceContext, 'it''s 100%') ci)");
        expect(filter.endsWith("Service = 'ratebell-api'")).toBe(true);
        expect(seqFilter({ levels: ['DEBUG', 'INFO', 'WARN', 'ERROR'] })).toBeUndefined();
        expect(seqFilter({ levels: [] })).toBeUndefined();
    });

    it('maps every level to the names Seq stores, accepts any spelling and ignores repeats and unknown names', () => {
        expect(seqFilter({ levels: ['debug'] })).toBe("@Level in ['Verbose', 'Debug', 'Trace', 'verbose', 'debug', 'trace']");
        expect(seqFilter({ levels: ['Information', 'INFO'] })).toBe("@Level in ['Information', 'Info', 'information', 'info']");
        expect(seqFilter({ levels: ['loud'] })).toBeUndefined();
    });

    it('writes literals with doubled single quotes', () => {
        expect(seqLiteral("a'b''c")).toBe("'a''b''''c'");
    });

    it('writes times as Seq does, with seven fraction digits', () => {
        expect(seqTime(new Date('2026-11-05T19:00:00Z'))).toBe('2026-11-05T19:00:00.0000000Z');
        expect(seqTime(new Date('2026-11-05T19:00:00.123Z'))).toBe('2026-11-05T19:00:00.1230000Z');
    });
});

const TWO_EVENTS = [
    {
        Id: 'event-2', Timestamp: '2026-11-05T20:07:13.0000000Z', Level: 'Error', RenderedMessage: "It's broken", Exception: 'System.Exception: boom',
        Properties: [{ Name: 'Service', Value: 'ratebell-api' }, { Name: 'SourceContext', Value: 'RateBell.Api' }],
    },
    {
        Id: 'event-1', Timestamp: '2026-11-05T20:07:12.0000000Z', Level: 'Information', RenderedMessage: 'Fetched ing: 5 rates',
        Properties: [{ Name: 'Service', Value: 'ratebell-jobs' }, { Name: 'Count', Value: 5 }],
    },
];

describe('SeqLogStore.query', () => {
    it('asks Seq for one more than the page, with the filters and the range, and maps the events', async () => {
        const seq = fakeSeq(() => json(TWO_EVENTS));

        const page = await store(seq.fetch).query(
            query({ limit: 1, service: 'ratebell-api', from: new Date('2026-11-05T19:00:00Z'), to: new Date('2026-11-05T21:00:00+01:00') }),
        );

        const url = decodeURIComponent(seq.requests[0].url);
        expect(url.startsWith(`${URL_}/api/events?count=2&render=true&filter=Service = 'ratebell-api'`)).toBe(true);
        expect(url).toContain('fromDateUtc=2026-11-05T19:00:00.0000000Z');
        expect(url).toContain('toDateUtc=2026-11-05T20:00:00.0000000Z');
        expect(seq.requests[0].headers['X-Seq-ApiKey']).toBe('key');
        expect(page.hasMore).toBe(true);
        expect(page.total).toBeNull();
        expect(page.entries).toEqual([
            { timestamp: '2026-11-05T20:07:13.000Z', level: 'ERROR', message: "It's broken", source: 'RateBell.Api', service: 'ratebell-api', exception: 'System.Exception: boom' },
        ]);
    });

    it('skips the offset and stops at the maximum depth', async () => {
        const seq = fakeSeq(() => json(TWO_EVENTS));
        const s = store(seq.fetch, 'api');

        const second = await s.query(query({ limit: 1, offset: 1 }));
        const tooDeep = await s.query(query({ offset: SEQ_MAX_DEPTH }));

        expect(second.entries.map((e) => e.message)).toEqual(['Fetched ing: 5 rates']);
        expect(second.hasMore).toBe(false);
        expect(tooDeep).toEqual({ entries: [], total: null, hasMore: false });
        expect(seq.requests).toHaveLength(1);
    });

    it('asks for at most the depth limit plus one, and has no more past it', async () => {
        const seq = fakeSeq(() => json([]));
        await store(seq.fetch).query(query({ limit: 500, offset: SEQ_MAX_DEPTH - 100 }));

        expect(seq.requests[0].url).toContain(`count=${SEQ_MAX_DEPTH + 1}&`);
    });

    it('maps a level Seq stores in any spelling, a missing message and properties of other types', async () => {
        const seq = fakeSeq(() => json([
            { Timestamp: '2026-11-05T20:07:13.5000000+01:00', Level: 'fatal', Properties: [{ Name: 'SourceContext', Value: 5 }] },
            { Timestamp: '2026-11-05T20:07:12Z', RenderedMessage: 'no level' },
        ]));

        const page = await store(seq.fetch).query(query());

        expect(page.entries).toEqual([
            { timestamp: '2026-11-05T19:07:13.500Z', level: 'ERROR', message: '', source: '5', service: null, exception: null },
            { timestamp: '2026-11-05T20:07:12.000Z', level: 'INFO', message: 'no level', source: '', service: null, exception: null },
        ]);
    });

    it("turns Seq's error body into the message", async () => {
        const seq = fakeSeq(() => json({ Error: 'The filter is invalid.' }, 400));

        await expect(store(seq.fetch).query(query())).rejects.toThrow('Seq answered 400 Bad Request: The filter is invalid.');
    });

    it('rejects with the status when the body is not Seq\'s JSON, and with the network error when Seq cannot be reached', async () => {
        await expect(store(fakeSeq(() => new Response('<html>', { status: 502, statusText: 'Bad Gateway' })).fetch).query(query())).rejects.toThrow('Seq answered 502 Bad Gateway');
        const refused = (async () => {
            throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:5341') });
        }) as unknown as typeof fetch;
        await expect(store(refused).query(query())).rejects.toThrow('connect ECONNREFUSED 127.0.0.1:5341');
    });
});

describe('SeqLogStore.services', () => {
    it('lists the services in Seq with this one, sorted, cached for a minute; only this one when Seq fails', async () => {
        const seq = fakeSeq(() => json({ Columns: ['service'], Rows: [['ratebell-jobs'], ['ratebell-api'], [null]] }));
        const s = store(seq.fetch, 'admin');
        const down = store((async () => { throw new TypeError('refused'); }) as unknown as typeof fetch, 'admin');

        expect(await s.services()).toEqual(['admin', 'ratebell-api', 'ratebell-jobs']);
        expect(await s.services()).toEqual(['admin', 'ratebell-api', 'ratebell-jobs']);
        expect(seq.requests).toHaveLength(1);
        expect(decodeURIComponent(seq.requests[0].url)).toBe(`${URL_}/api/data?q=select distinct(Service) as service from stream`);
        expect(await down.services()).toEqual(['admin']);
    });

    it('does not cache the fallback, so the next call asks Seq again', async () => {
        let up = false;
        const seq = fakeSeq(() => (up ? json({ Rows: [['other']] }) : json({ Error: 'down' }, 500)));
        const s = store(seq.fetch, 'me');

        expect(await s.services()).toEqual(['me']);
        up = true;
        expect(await s.services()).toEqual(['me', 'other']);
    });
});

const RANGE = { from: new Date('2026-11-04T00:00:00Z'), to: new Date('2026-11-05T00:00:00Z'), buckets: 24 };

describe('SeqLogStore.histogram', () => {
    it('asks Seq to count and maps the rows to levels and columns', async () => {
        const seq = fakeSeq(() => json({
            Columns: ['@Level', "(@Timestamp - (DateTime('2026-11-04T00:00:00.0000000Z')) - (@...", 'count'],
            Rows: [
                ['Information', 0, 120], ['info', 1e-9, 5], ['Warning', 1, 3], ['Error', 1, 1], ['Fatal', 1, 2],
                ['Debug', 23, 4], ['Error', 24, 9], ['Error', -1, 9],
            ],
        }));

        const { buckets } = await store(seq.fetch, 'api').histogram({ ...RANGE, levels: ['INFO', 'WARN', 'ERROR', 'DEBUG'], search: "it's", service: 'ratebell-api' });

        const url = decodeURIComponent(seq.requests[0].url);
        expect(url.startsWith(`${URL_}/api/data?q=select count(*) as count from stream where `)).toBe(true);
        expect(url).toContain("Contains(@Message, 'it''s') ci");
        expect(url).toContain("Service = 'ratebell-api'");
        expect(url).not.toContain('@Level in');
        const elapsed = "(@Timestamp - DateTime('2026-11-04T00:00:00.0000000Z'))";
        expect(url).toContain(`group by @Level, (${elapsed} - ${elapsed} % 36000000000) / 36000000000 limit 10000`);
        expect(url).toContain('rangeStartUtc=2026-11-04T00:00:00.0000000Z');
        expect(url).toContain('rangeEndUtc=2026-11-05T00:00:00.0000000Z');
        expect(seq.requests[0].headers['X-Seq-ApiKey']).toBe('key');
        expect(buckets).toHaveLength(24);
        expect(buckets[0].INFO).toBe(125);
        expect(buckets[1].WARN).toBe(3);
        expect(buckets[1].ERROR).toBe(3);
        expect(buckets[23].DEBUG).toBe(4);
        // Columns -1 and 24 are outside
        expect(buckets.reduce((sum, b) => sum + b.ERROR, 0)).toBe(3);
    });

    it('filters the levels and uses fractional widths', () => {
        const query = seqHistogramQuery({ from: new Date('2026-11-04T00:00:00Z'), to: new Date('2026-11-05T00:00:00Z'), buckets: 7, levels: ['ERROR'] });

        expect(query).toContain("where @Level in ['Error', 'Fatal'");
        expect(query).toContain('% 123428571428.571) / 123428571428.571 limit');
    });

    it('rejects when Seq is down, fails or answers an error with a 200', async () => {
        const down = store((async () => { throw new TypeError('fetch failed', { cause: new Error('refused') }); }) as unknown as typeof fetch);
        const failing = store(fakeSeq(() => json({ Error: 'Syntax error' }, 400)).fetch);
        const queryError = store(fakeSeq(() => json({ Error: 'The query is invalid' })).fetch);
        const garbage = store(fakeSeq(() => new Response('not json', { status: 200 })).fetch);

        await expect(down.histogram({ ...RANGE, levels: [] })).rejects.toThrow('refused');
        await expect(failing.histogram({ ...RANGE, levels: [] })).rejects.toThrow('Syntax error');
        await expect(queryError.histogram({ ...RANGE, levels: [] })).rejects.toThrow('Seq could not count the logs: The query is invalid');
        await expect(garbage.histogram({ ...RANGE, levels: [] })).rejects.toThrow('Seq answered an unexpected body');
    });

    it('answers empty columns when there are no rows, and reads the count from the last cell without a Columns list', async () => {
        const none = store(fakeSeq(() => json({ Columns: ['count'] })).fetch);
        const noColumns = store(fakeSeq(() => json({ Rows: [['Error', 2, 7], ['Error', 2, 'x'], []] })).fetch);

        expect((await none.histogram({ ...RANGE, levels: [] })).buckets.every((b) => b.ERROR === 0)).toBe(true);
        expect((await noColumns.histogram({ ...RANGE, levels: [] })).buckets[2].ERROR).toBe(7);
    });
});

describe('options', () => {
    it.each([[''], ['seq:5341'], ['ftp://seq'], ['not a url']])('refuses the server url %j', (url) => {
        expect(() => resolveOptions({ serverUrl: url })).toThrow('serverUrl must be an absolute http(s) URL');
    });

    it('fills the defaults and trims the slash of the url', () => {
        const options = resolveOptions({ serverUrl: 'https://seq.test/', serviceName: ' api ', apiKey: '  ' });

        expect(options).toMatchObject({
            serverUrl: 'https://seq.test', serviceName: 'api', apiKey: undefined, minimumLevel: 'INFO', readHistory: true,
            queueLimit: 10_000, batchSize: 500, flushIntervalMs: 2000, requestTimeoutMs: 10_000,
        });
        expect(resolveOptions({ serverUrl: URL_, minimumLevel: 'warning', readHistory: false }).minimumLevel).toBe('WARN');
    });

    it('refuses bad numbers and an unknown minimum level', () => {
        expect(() => resolveOptions({ serverUrl: URL_, minimumLevel: 'loud' })).toThrow('minimumLevel');
        expect(() => resolveOptions({ serverUrl: URL_, queueLimit: 0 })).toThrow('queueLimit');
        expect(() => resolveOptions({ serverUrl: URL_, batchSize: 0 })).toThrow('batchSize');
        expect(() => resolveOptions({ serverUrl: URL_, flushIntervalMs: -1 })).toThrow('flushIntervalMs');
        expect(() => resolveOptions({ serverUrl: URL_, requestTimeoutMs: 0 })).toThrow('requestTimeoutMs');
    });

    it("names the service after the host's package, from the main module's folder, else the working directory, else qodalis-server", () => {
        const base = join(resolve(__dirname, '..', '..'), 'node_modules', '.cache');
        mkdirSync(base, { recursive: true });
        const dir = mkdtempSync(join(base, 'qd-logs-seq-'));
        try {
            mkdirSync(join(dir, 'app', 'dist'), { recursive: true });
            mkdirSync(join(dir, 'empty'), { recursive: true });
            writeFileSync(join(dir, 'app', 'package.json'), JSON.stringify({ name: 'ratebell-api' }));
            writeFileSync(join(dir, 'empty', 'package.json'), '{ not json');

            expect(defaultServiceName(join(dir, 'app', 'dist', 'main.js'), '/')).toBe('ratebell-api');
            expect(defaultServiceName(undefined, join(dir, 'app'))).toBe('ratebell-api');
            expect(defaultServiceName('/nonexistent/main.js', '/')).toBe(FALLBACK_SERVICE_NAME);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
