/**
 * Output v2 of the weather plugin (fetch mocked), the core `http` command (`http` alone on the output method; `get`
 * and `post` unchanged on /execute and /execute/stream) and the demo processors (echo, hash, base64, hello, time,
 * math, status, system): the v2 blocks, the v1 plain text, the errors with exit code 1.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliHttpCommandProcessor } from '../processors';
import { WeatherModule } from '@qodalis/cli-server-plugin-weather';
import { CliEchoCommandProcessor } from '../../demo/src/processors/cli-echo-command-processor';
import { CliHashCommandProcessor } from '../../demo/src/processors/cli-hash-command-processor';
import { CliBase64CommandProcessor } from '../../demo/src/processors/cli-base64-command-processor';
import { CliHelloCommandProcessor } from '../../demo/src/processors/cli-hello-command-processor';
import { CliTimeCommandProcessor } from '../../demo/src/processors/cli-time-command-processor';
import { CliMathCommandProcessor } from '../../demo/src/processors/cli-math-command-processor';
import { CliStatusCommandProcessor } from '../../demo/src/processors/cli-status-command-processor';
import { CliSystemCommandProcessor } from '../../demo/src/processors/cli-system-command-processor';
import { runCommand } from './command-test-helpers';

const disposables: Array<() => void> = [];
afterEach(() => {
    vi.unstubAllGlobals();
    while (disposables.length) disposables.pop()!();
});

function start(): CliServerResult {
    const cli = createCliServer({
        configure: (b) =>
            b
                .addModule(new WeatherModule())
                .addProcessor(new CliHttpCommandProcessor())
                .addProcessor(new CliEchoCommandProcessor())
                .addProcessor(new CliHashCommandProcessor())
                .addProcessor(new CliBase64CommandProcessor())
                .addProcessor(new CliHelloCommandProcessor())
                .addProcessor(new CliTimeCommandProcessor())
                .addProcessor(new CliMathCommandProcessor())
                .addProcessor(new CliStatusCommandProcessor())
                .addProcessor(new CliSystemCommandProcessor()),
    });
    disposables.push(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    return cli;
}

const v2 = (cli: CliServerResult, line: string) => runCommand(cli, line, undefined, { outputVersion: 2 });
const error = (value: string) => [{ type: 'text', value, style: 'error' }];

/** Reads a whole /execute/stream response as its SSE events. */
async function stream(cli: CliServerResult, body: Record<string, unknown>): Promise<Array<{ event: string; data: any }>> {
    const res = await request(cli.app)
        .post('/api/v1/qcli/execute/stream')
        .send(body)
        .buffer(true)
        .parse((r, cb) => {
            let data = '';
            r.on('data', (c: Buffer) => (data += c.toString()));
            r.on('end', () => cb(null, data));
        })
        .expect(200);
    return (res.body as string)
        .split('\n\n')
        .filter((b) => b.trim())
        .map((block) => {
            let event = 'message';
            let data = '';
            for (const line of block.split('\n')) {
                if (line.startsWith('event: ')) event = line.slice(7);
                else if (line.startsWith('data: ')) data = line.slice(6);
            }
            return { event, data: data ? JSON.parse(data) : null };
        });
}

// ------------------------------------------------------------------ weather

const GEO = { results: [{ name: 'Paris', country: 'France', country_code: 'FR', latitude: 48.85341, longitude: 2.3488 }] };

const WX = {
    utc_offset_seconds: 3600,
    current: {
        time: '2026-12-03T11:15',
        temperature_2m: 12.4,
        apparent_temperature: 9.6,
        relative_humidity_2m: 81,
        weather_code: 2,
        wind_speed_10m: 15.2,
        wind_direction_10m: 250,
        pressure_msl: 1014.6,
        visibility: 10000,
    },
    daily: {
        time: ['2026-12-03', '2026-12-04'],
        weather_code: [0, 61],
        temperature_2m_max: [8.6, 10.5],
        temperature_2m_min: [3.6, 5.4],
        precipitation_probability_max: [0, 85],
    },
};

/** Stubs the global fetch: the geocoder answers `geo`, the forecast `body` (or a failure). */
function mockFetch(response: { ok?: boolean; status?: number; statusText?: string; body?: unknown; geo?: unknown } = {}) {
    const fetch = vi.fn(async (url: string) => ({
        ok: response.ok ?? true,
        status: response.status ?? 200,
        statusText: response.statusText ?? 'OK',
        json: async () => (url.includes('geocoding-api') ? (response.geo ?? GEO) : (response.body ?? WX)),
    }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
}

const geocodingUrl = (name: string) => `https://geocoding-api.open-meteo.com/v1/search?name=${name}&count=10&language=en&format=json`;

describe('weather (output v2)', () => {
    it('weather current: a progress, a heading and a typed key-value', async () => {
        const fetch = mockFetch();
        const cli = start();
        const res = await v2(cli, 'weather current Paris');
        expect(fetch).toHaveBeenCalledWith(geocodingUrl('Paris'), expect.anything());
        expect(fetch).toHaveBeenCalledWith(expect.stringContaining('https://api.open-meteo.com/v1/forecast?latitude=48.85341&longitude=2.3488&'), expect.anything());
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs).toEqual([
            { type: 'progress', id: 'progress-1', label: 'Fetching the weather for Paris', done: true },
            { type: 'heading', text: 'Weather for Paris, France', level: 2 },
            {
                type: 'key-value',
                entries: [
                    { key: 'Condition', value: 'Partly cloudy' },
                    { key: 'Temperature (°C)', value: 12, type: 'number' },
                    { key: 'Feels like (°C)', value: 10, type: 'number' },
                    { key: 'Humidity (%)', value: 81, type: 'number' },
                    { key: 'Wind (km/h)', value: 15, type: 'number' },
                    { key: 'Wind direction', value: 'WSW' },
                    { key: 'Visibility (km)', value: 10, type: 'number' },
                    { key: 'Pressure (hPa)', value: 1015, type: 'number' },
                ],
            },
        ]);
    });

    it('weather (alone, default London) and weather current: the v1 text', async () => {
        const fetch = mockFetch();
        const cli = start();
        const expected = [
            'Fetching the weather for London',
            'Weather for Paris, France',
            'Condition: Partly cloudy',
            'Temperature (°C): 12',
            'Feels like (°C): 10',
            'Humidity (%): 81',
            'Wind (km/h): 15',
            'Wind direction: WSW',
            'Visibility (km): 10',
            'Pressure (hPa): 1015',
        ].join('\n');
        expect((await runCommand(cli, 'weather')).plain).toBe(expected);
        expect(fetch).toHaveBeenCalledWith(geocodingUrl('London'), expect.anything());
        expect((await runCommand(cli, 'weather current --location London')).plain).toBe(expected);
    });

    it('weather forecast: a heading and a table with number columns', async () => {
        mockFetch();
        const cli = start();
        const res = await v2(cli, 'weather forecast Paris');
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs.slice(1)).toEqual([
            { type: 'heading', text: '3-day forecast for Paris, France', level: 2 },
            {
                type: 'table',
                headers: ['Date', 'Condition', 'Min (°C)', 'Max (°C)', 'Rain (%)'],
                columns: [
                    { key: 'date', title: 'Date', type: 'text' },
                    { key: 'condition', title: 'Condition', type: 'text' },
                    { key: 'min', title: 'Min (°C)', type: 'number' },
                    { key: 'max', title: 'Max (°C)', type: 'number' },
                    { key: 'rain', title: 'Rain (%)', type: 'number' },
                ],
                rows: [
                    ['2026-12-03', 'Clear', 4, 9, 0],
                    ['2026-12-04', 'Light rain', 5, 11, 85],
                ],
            },
        ]);
        expect(res.body.outputs[0]).toMatchObject({ type: 'progress', label: 'Fetching the forecast for Paris', done: true });
        expect((await runCommand(cli, 'weather fc Paris')).plain).toBe(
            [
                'Fetching the forecast for Paris',
                '3-day forecast for Paris, France',
                'Date | Condition | Min (°C) | Max (°C) | Rain (%)',
                '2026-12-03 | Clear | 4 | 9 | 0',
                '2026-12-04 | Light rain | 5 | 11 | 85',
            ].join('\n'),
        );
    });

    it('a failed fetch: the progress fails, an error, exit code 1', async () => {
        mockFetch({ ok: false, status: 503, statusText: 'Service Unavailable' });
        const cli = start();
        const res = await v2(cli, 'weather current Paris');
        expect(res.exitCode).toBe(1);
        expect(res.body.outputs).toEqual([
            { type: 'progress', id: 'progress-1', label: 'Fetching the weather for Paris', done: true, tone: 'error' },
            { type: 'text', value: 'Error: failed to fetch weather data: HTTP 503: Service Unavailable', style: 'error' },
        ]);
        const fc = await runCommand(cli, 'weather forecast Paris');
        expect(fc.plain).toBe('Fetching the forecast for Paris\nError: failed to fetch forecast data: HTTP 503: Service Unavailable');
        expect(fc.exitCode).toBe(1);
        // an answer without the expected fields fails the same way
        mockFetch({ body: {} });
        const bad = await runCommand(cli, 'weather Paris');
        expect(bad.exitCode).toBe(1);
        expect(bad.body.outputs.at(-1).value).toBe('Error: failed to fetch weather data: unexpected answer from Open-Meteo');
    });

    it('a place that is not found is an error like any other failure (the forecast is not requested)', async () => {
        const fetch = mockFetch({ geo: { generationtime_ms: 0.1 } });
        const cli = start();
        const res = await v2(cli, 'weather current Qzxqzx');
        expect(res.exitCode).toBe(1);
        expect(res.body.outputs).toEqual([
            { type: 'progress', id: 'progress-1', label: 'Fetching the weather for Qzxqzx', done: true, tone: 'error' },
            { type: 'text', value: 'Error: failed to fetch weather data: place not found: Qzxqzx', style: 'error' },
        ]);
        const fc = await runCommand(cli, 'weather forecast Qzxqzx');
        expect(fc.exitCode).toBe(1);
        expect(fc.plain).toBe('Fetching the forecast for Qzxqzx\nError: failed to fetch forecast data: place not found: Qzxqzx');
        expect(fetch).toHaveBeenCalledTimes(2);
    });
});

// --------------------------------------------------------------------- http

describe('http (output v2)', () => {
    it('http alone: the usage as an error, exit code 1, on /execute and /execute/stream', async () => {
        const cli = start();
        const res = await v2(cli, 'http');
        expect(res.body.outputs).toEqual(error('Error: usage: http get|post <url> [--body <json>] [--headers]'));
        expect(res.exitCode).toBe(1);
        const events = await stream(cli, { command: 'http', chainCommands: [], rawCommand: 'http', args: {}, outputVersion: 2 });
        expect(events).toEqual([
            { event: 'output', data: { type: 'text', value: 'Error: usage: http get|post <url> [--body <json>] [--headers]', style: 'error' } },
            { event: 'done', data: { exitCode: 1 } },
        ]);
    });

    it('http get on /execute: one text as before (status, content type, body)', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('{"a":1}', { status: 200, headers: { 'content-type': 'application/json' } })),
        );
        const cli = start();
        const res = await v2(cli, 'http get https://example.com/x');
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs).toEqual([{ type: 'text', value: 'Status: 200\nContent-Type: application/json\n\n{\n  "a": 1\n}' }]);
        // without a URL: the usage as text, exit code 0 (unchanged)
        expect((await runCommand(cli, 'http get')).body).toMatchObject({ exitCode: 0, outputs: [{ type: 'text', value: 'Usage: http get <url>' }] });
    });

    it('http get on /execute/stream: still streams its texts (unchanged)', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('hi', { status: 201, headers: { 'content-type': 'text/plain' } })));
        const cli = start();
        const events = await stream(cli, {
            command: 'http',
            chainCommands: ['get'],
            rawCommand: 'http get https://example.com',
            value: 'https://example.com',
            positionals: ['https://example.com'],
            args: {},
            outputVersion: 2,
        });
        expect(events).toEqual([
            { event: 'output', data: { type: 'text', value: 'Fetching GET https://example.com...', style: 'info' } },
            { event: 'output', data: { type: 'text', value: 'Status: 201' } },
            { event: 'output', data: { type: 'text', value: 'Content-Type: text/plain' } },
            { event: 'output', data: { type: 'text', value: 'hi' } },
            { event: 'done', data: { exitCode: 0 } },
        ]);
    });
});

// ---------------------------------------------------------- demo processors

describe('demo processors (output v2)', () => {
    it('one-value commands: one plain text, the same as before', async () => {
        const cli = start();
        const cases: Array<[string, string]> = [
            ['echo "a  b" c', 'a  b c'],
            ['hash abc --algorithm md5', 'md5: 900150983cd24fb0d6963f7d28e17f72'],
            ['hash abc', 'sha256: ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
            ['base64 encode hello', 'aGVsbG8='],
            ['base64 dec aGVsbG8=', 'hello'],
            ['hello', 'Hello, World!'],
            ['hello Ana', 'Hello, Ana!'],
            ['hello --name Bob', 'Hello, Bob!'],
            ['math add --a 2 --b 3', '2 + 3 = 5'],
            ['math multiply --a 2 --b 3.5', '2 * 3.5 = 7'],
        ];
        for (const [line, value] of cases) {
            const res = await v2(cli, line);
            expect(res.body.outputs, line).toEqual([{ type: 'text', value }]);
            expect(res.exitCode, line).toBe(0);
            expect((await runCommand(cli, line)).plain, line).toBe(value);
        }
    });

    it('time: UTC: <ISO> with --utc, else Local: <locale>', async () => {
        const cli = start();
        expect((await v2(cli, 'time --utc')).body.outputs).toEqual([{ type: 'text', value: expect.stringMatching(/^UTC: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) }]);
        expect((await runCommand(cli, 'time')).plain).toMatch(/^Local: /);
    });

    it('usage and validation messages: errors with exit code 1', async () => {
        const cli = start();
        const cases: Array<[string, string]> = [
            ['hash', 'Error: usage: hash <text> [--algorithm sha256]'],
            ['hash abc --algorithm md4', 'Error: unsupported algorithm: md4. Supported: md5, sha1, sha256, sha512'],
            ['base64', 'Error: usage: base64 encode|decode <text>'],
            ['base64 encode', 'Error: usage: base64 encode <text>'],
            ['base64 decode', 'Error: usage: base64 decode <base64string>'],
            ['math', 'Error: usage: math add|multiply --a <number> --b <number>'],
            ['math add --a x --b 1', 'Error: --a and --b must be numbers'],
        ];
        for (const [line, value] of cases) {
            const res = await runCommand(cli, line);
            expect(res.body.outputs, line).toEqual(error(value));
            expect(res.exitCode, line).toBe(1);
        }
    });

    it('status: a typed key-value (Running, uptime in ms)', async () => {
        const cli = start();
        const res = await v2(cli, 'status');
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs).toHaveLength(1);
        const { type, entries } = res.body.outputs[0];
        expect(type).toBe('key-value');
        expect(entries.map((e: any) => [e.key, e.type])).toEqual([
            ['Server', 'status'],
            ['Uptime', 'duration'],
            ['OS', undefined],
            ['Node', undefined],
        ]);
        expect(entries[0]).toEqual({ key: 'Server', value: 'Running', type: 'status', tones: { Running: 'success' } });
        expect(Number.isInteger(entries[1].value) && entries[1].value > 0).toBe(true);
        expect(entries[3].value).toBe(process.version);
        const plain = (await runCommand(cli, 'status')).plain.split('\n');
        expect(plain[0]).toBe('Server: Running');
        expect(plain[1]).toMatch(/^Uptime: \d/);
        expect(plain[3]).toBe(`Node: ${process.version}`);
    });

    it('system: a typed key-value (cores a number, memory in bytes, uptime in ms)', async () => {
        const cli = start();
        const res = await v2(cli, 'system');
        expect(res.exitCode).toBe(0);
        const entries = res.body.outputs[0].entries;
        expect(entries.map((e: any) => [e.key, e.type])).toEqual([
            ['Hostname', undefined],
            ['OS', undefined],
            ['Architecture', undefined],
            ['CPU cores', 'number'],
            ['Memory free', 'bytes'],
            ['Memory total', 'bytes'],
            ['Node.js', undefined],
            ['Server uptime', 'duration'],
        ]);
        expect(typeof entries[3].value).toBe('number');
        expect(entries[5].value).toBeGreaterThan(entries[4].value);
        const plain = (await runCommand(cli, 'system')).plain;
        expect(plain).toMatch(/\nMemory total: \d+\.\d (KB|MB|GB|TB)\n/);
        expect(plain).toContain(`\nNode.js: ${process.version}\n`);
    });
});
