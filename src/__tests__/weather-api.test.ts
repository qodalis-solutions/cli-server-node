/**
 * The weather plugin's REST API (`/api/v1/qcli/weather/current`, `/forecast`), its mapping shared with the commands,
 * the cache, protection on a protected server and the Console's Weather page. wttr.in is never called: every test
 * injects the fetch (or stubs the global one for the entry point).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CliWeatherBuilder,
    WEATHER_CONSOLE_MODULE,
    WeatherCache,
    mapCurrentWeather,
    mapWeatherForecast,
    weatherPluginEntry,
    type WeatherFetch,
} from '@qodalis/cli-server-plugin-weather';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliUsersBuilder } from '../../plugins/users/index';
import { runCommand } from './command-test-helpers';

const V1 = '/api/v1/qcli';

const WTTR = {
    current_condition: [
        {
            weatherDesc: [{ value: 'Partly cloudy' }],
            temp_C: '12',
            FeelsLikeC: '10',
            humidity: '71',
            windspeedKmph: '14',
            winddir16Point: 'WSW',
            visibility: '10',
            pressure: '1016',
            localObsDateTime: '2026-12-03 11:15 AM',
        },
    ],
    nearest_area: [{ areaName: [{ value: 'Paris' }], country: [{ value: 'France' }] }],
    weather: [
        { date: '2026-12-03', mintempC: '6', maxtempC: '11', hourly: [{}, {}, {}, {}, { weatherDesc: [{ value: 'Light rain' }], chanceofrain: '80' }] },
        { date: '2026-12-04', mintempC: '5', maxtempC: '9', hourly: [{}, {}, {}, {}, { weatherDesc: [{ value: 'Sunny' }], chanceofrain: '0' }] },
        { date: '2026-12-05', mintempC: '', maxtempC: 'n/a', hourly: [] },
    ],
};

const disposables: Array<() => void> = [];
afterEach(() => {
    vi.unstubAllGlobals();
    while (disposables.length) disposables.pop()!();
});

/** A fetch answering `body` (or failing), recording the URLs. */
function fakeFetch(body: unknown = WTTR, status = 200) {
    const urls: string[] = [];
    const fn = vi.fn(async (url: string) => {
        urls.push(url);
        return { ok: status < 400, status, statusText: status < 400 ? 'OK' : 'Service Unavailable', json: async () => body };
    });
    return { fn: fn as unknown as WeatherFetch & typeof fn, urls };
}

function dispose(cli: CliServerResult) {
    disposables.push(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
}

function server(builder: CliWeatherBuilder): CliServerResult {
    const cli = createCliServer();
    dispose(cli);
    cli.mountPlugin(builder.setConsoleDir(false).build());
    return cli;
}

function build(js = 'export default { weather: true };'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-weather-'));
    if (js) fs.writeFileSync(path.join(dir, 'extension.js'), js);
    disposables.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

describe('weather mapping', () => {
    const answer = { data: WTTR, fetchedAt: new Date('2026-12-03T10:15:00.123Z') };

    it('current: numbers, the place, the fetch time in UTC', () => {
        expect(mapCurrentWeather(answer, 'paris')).toEqual({
            query: 'paris',
            location: 'Paris, France',
            condition: 'Partly cloudy',
            temperatureC: 12,
            feelsLikeC: 10,
            humidity: 71,
            windKmh: 14,
            windDirection: 'WSW',
            visibilityKm: 10,
            pressureHpa: 1016,
            observedAt: '2026-12-03T10:15:00Z',
        });
    });

    it('current: missing values are null', () => {
        const data = { ...WTTR, current_condition: [{ temp_C: '', humidity: 'x' }] };
        const current = mapCurrentWeather({ data, fetchedAt: answer.fetchedAt }, 'paris');
        expect(current).toMatchObject({ condition: null, temperatureC: null, humidity: null, windDirection: null, pressureHpa: null, observedAt: null });
        for (const localObsDateTime of ['', 'yesterday', '2026-13-03 11:15 AM', '2026-12-03 13:15 PM']) {
            const odd = { ...WTTR, current_condition: [{ ...WTTR.current_condition[0], localObsDateTime }] };
            expect(mapCurrentWeather({ data: odd, fetchedAt: answer.fetchedAt }, 'paris').observedAt).toBeNull();
        }
    });

    it('forecast: the noon condition and rain per day, null when unknown, limited to days', () => {
        expect(mapWeatherForecast(answer, 'paris')).toEqual({
            query: 'paris',
            location: 'Paris, France',
            days: [
                { date: '2026-12-03', condition: 'Light rain', minC: 6, maxC: 11, rain: 80 },
                { date: '2026-12-04', condition: 'Sunny', minC: 5, maxC: 9, rain: 0 },
                { date: '2026-12-05', condition: null, minC: null, maxC: null, rain: null },
            ],
        });
        expect(mapWeatherForecast(answer, 'paris', 1).days).toHaveLength(1);
    });

    it('the commands print the same mapped values', async () => {
        const { fn } = fakeFetch();
        const cli = createCliServer();
        dispose(cli);
        cli.mountPlugin(new CliWeatherBuilder().setFetch(fn).setConsoleDir(false).build());
        const res = await runCommand(cli, 'weather forecast Paris', undefined, { outputVersion: 2 });
        expect(JSON.stringify(res.body)).toContain('3-day forecast for Paris, France');
        expect(JSON.stringify(res.body)).toContain('Light rain');
        // The commands fetch live, without the API's cache
        await runCommand(cli, 'weather forecast Paris', undefined, { outputVersion: 2 });
        expect(fn).toHaveBeenCalledTimes(2);
    });
});

describe('weather API', () => {
    it('GET /current: 200 for the place asked for', async () => {
        const { fn, urls } = fakeFetch();
        const cli = server(new CliWeatherBuilder().setFetch(fn));
        const res = await request(cli.app).get(`${V1}/weather/current`).query({ location: '  paris ' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ query: 'paris', location: 'Paris, France', condition: 'Partly cloudy', temperatureC: 12, windDirection: 'WSW' });
        expect(res.body.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        expect(urls).toEqual(['https://wttr.in/paris?format=j1']);
    });

    it('a missing or blank location is the default place (read on every request)', async () => {
        const { fn, urls } = fakeFetch();
        let place = 'Berlin';
        const cli = server(new CliWeatherBuilder().setFetch(fn).setDefaultLocation(() => place));
        expect((await request(cli.app).get(`${V1}/weather/current`)).body.query).toBe('Berlin');
        place = 'New York';
        expect((await request(cli.app).get(`${V1}/weather/forecast`).query({ location: '   ' })).body.query).toBe('New York');
        expect(urls).toEqual(['https://wttr.in/Berlin?format=j1', 'https://wttr.in/New%20York?format=j1']);
    });

    it('GET /forecast: 3 days by default, days 1-3', async () => {
        const { fn } = fakeFetch();
        const cli = server(new CliWeatherBuilder().setFetch(fn));
        const all = await request(cli.app).get(`${V1}/weather/forecast`).query({ location: 'paris' });
        expect(all.status).toBe(200);
        expect(all.body.days).toHaveLength(3);
        expect(all.body.days[0]).toEqual({ date: '2026-12-03', condition: 'Light rain', minC: 6, maxC: 11, rain: 80 });
        const two = await request(cli.app).get(`${V1}/weather/forecast`).query({ location: 'paris', days: '2' });
        expect(two.body.days).toHaveLength(2);
    });

    it('400 for days not 1-3 and a location over 100 characters', async () => {
        const { fn } = fakeFetch();
        const cli = server(new CliWeatherBuilder().setFetch(fn));
        for (const days of ['0', '4', '1.5', 'two', '-1', '', ' ']) {
            const res = await request(cli.app).get(`${V1}/weather/forecast`).query({ location: 'paris', days });
            expect(res.status).toBe(400);
            expect(res.body).toEqual({ error: 'days must be a number from 1 to 3' });
        }
        const multi = await request(cli.app).get(`${V1}/weather/forecast?location=paris&days=1&days=2`);
        expect(multi.status).toBe(400);
        const long = 'x'.repeat(101);
        for (const route of ['current', 'forecast']) {
            const res = await request(cli.app).get(`${V1}/weather/${route}`).query({ location: long });
            expect(res.status).toBe(400);
            expect(res.body).toEqual({ error: 'location is too long (100 characters at most)' });
        }
        expect((await request(cli.app).get(`${V1}/weather/current`).query({ location: 'x'.repeat(100) })).status).toBe(200);
        expect(fn).toHaveBeenCalledTimes(1);
    });

    it('502 when wttr.in fails or answers something unusable; failures are not cached', async () => {
        const down = fakeFetch(WTTR, 503);
        const cli = server(new CliWeatherBuilder().setFetch(down.fn));
        const res = await request(cli.app).get(`${V1}/weather/current`).query({ location: 'paris' });
        expect(res.status).toBe(502);
        expect(res.body).toEqual({ error: 'failed to fetch weather data: HTTP 503: Service Unavailable' });
        await request(cli.app).get(`${V1}/weather/forecast`).query({ location: 'paris' }).expect(502);
        expect(down.fn).toHaveBeenCalledTimes(2);

        const junk = fakeFetch({ data: { error: [{ msg: 'Unable to find any matching weather location' }] } });
        const cli2 = server(new CliWeatherBuilder().setFetch(junk.fn));
        const bad = await request(cli2.app).get(`${V1}/weather/forecast`).query({ location: 'nowhere' });
        expect(bad.status).toBe(502);
        expect(bad.body).toEqual({ error: 'failed to fetch weather data: unexpected answer from wttr.in' });

        const thrown = vi.fn(async () => {
            throw new Error('getaddrinfo ENOTFOUND wttr.in');
        });
        const cli3 = server(new CliWeatherBuilder().setFetch(thrown as unknown as WeatherFetch));
        const offline = await request(cli3.app).get(`${V1}/weather/current`);
        expect(offline.status).toBe(502);
        expect(offline.body.error).toBe('failed to fetch weather data: getaddrinfo ENOTFOUND wttr.in');
    });

    it('one wttr.in call serves both routes for a place (case and spaces ignored)', async () => {
        const { fn } = fakeFetch();
        const cli = server(new CliWeatherBuilder().setFetch(fn));
        await request(cli.app).get(`${V1}/weather/current`).query({ location: 'Paris' }).expect(200);
        const fc = await request(cli.app).get(`${V1}/weather/forecast`).query({ location: ' paris ' }).expect(200);
        expect(fc.body.query).toBe('paris');
        await Promise.all([1, 2, 3].map(() => request(cli.app).get(`${V1}/weather/current`).query({ location: 'PARIS' }).expect(200)));
        expect(fn).toHaveBeenCalledTimes(1);
        // Concurrent first requests for a new place share one call too
        await Promise.all([1, 2].map(() => request(cli.app).get(`${V1}/weather/current`).query({ location: 'Rome' }).expect(200)));
        expect(fn).toHaveBeenCalledTimes(2);
    });
});

describe('weather cache', () => {
    it('keeps an answer 10 minutes and at most 100 places, the oldest dropped', async () => {
        const { fn } = fakeFetch();
        let now = 0;
        const cache = new WeatherCache({ fetch: fn, now: () => now });
        await cache.get('paris');
        now = 10 * 60 * 1000 - 1;
        await cache.get('Paris');
        expect(fn).toHaveBeenCalledTimes(1);
        now = 10 * 60 * 1000;
        await cache.get('paris');
        expect(fn).toHaveBeenCalledTimes(2);

        for (let i = 0; i < 100; i++) await cache.get(`place ${i}`);
        expect(cache.size).toBe(100);
        expect(fn).toHaveBeenCalledTimes(102);
        await cache.get('place 99');
        expect(fn).toHaveBeenCalledTimes(102);
        await cache.get('paris'); // dropped as the oldest
        expect(fn).toHaveBeenCalledTimes(103);
    });
});

describe('weather protection and the Console page', () => {
    it('a protected server answers 401 without a session and 200 to any signed-in user (no permission needed)', async () => {
        const { fn } = fakeFetch();
        const cli = createCliServer();
        dispose(cli);
        const users = new CliUsersBuilder()
            .setOptions({ defaultAdminPassword: 'root-pass-123', protectServer: true, minPasswordLength: 4 })
            .setUsersConsoleDir(false)
            .setConsoleDir(false)
            .build(cli.eventBus);
        await users.ready;
        disposables.push(() => users.dispose());
        cli.mountPlugin(users);
        cli.mountPlugin(new CliWeatherBuilder().setFetch(fn).setConsoleDir(false).build());

        expect((await request(cli.app).get(`${V1}/weather/current`)).status).toBe(401);
        expect((await request(cli.app).get(`${V1}/weather/forecast`)).status).toBe(401);
        expect(fn).not.toHaveBeenCalled();

        const root = await request(cli.app).post(`${V1}/sessions`).send({ username: 'root', password: 'root-pass-123' });
        const asRoot = { Authorization: `Bearer ${root.body.token}` };
        await request(cli.app).post(`${V1}/users`).set(asRoot).send({ name: 'alice', email: 'a@example.com', password: 'alicepw' }).expect(201);
        const alice = await request(cli.app).post(`${V1}/sessions`).send({ username: 'alice', password: 'alicepw' });
        const asAlice = { Authorization: `Bearer ${alice.body.token}` };
        expect((await request(cli.app).get(`${V1}/weather/current`).set(asAlice)).status).toBe(200);
        expect((await request(cli.app).get(`${V1}/weather/forecast`).set(asAlice)).status).toBe(200);
    });

    it('no build: no page; a build: the page at /qcli/modules/weather with its module info', async () => {
        const empty = build('');
        const without = createCliServer();
        dispose(without);
        without.mountPlugin(new CliWeatherBuilder().setConsoleDir(empty).build());
        expect(without.builder.consoleExtensions.map((e) => e.id)).not.toContain('weather');
        expect((await request(without.app).get('/qcli/modules/weather/extension.js')).status).toBe(404);
        expect(new CliWeatherBuilder().setConsoleDir(false).build().consolePages).toEqual([]);

        const cli = createCliServer();
        dispose(cli);
        cli.mountPlugin(new CliWeatherBuilder().setConsoleDir(build()).build());
        const js = await request(cli.app).get('/qcli/modules/weather/extension.js');
        expect(js.status).toBe(200);
        expect(js.text).toBe('export default { weather: true };');
        const weather = cli.builder.consoleExtensions.find((e) => e.id === 'weather') as Record<string, unknown> | undefined;
        expect(weather).toMatchObject({
            id: 'weather',
            title: 'Weather',
            titles: WEATHER_CONSOLE_MODULE.titles,
            icon: '🌤️',
            group: WEATHER_CONSOLE_MODULE.group,
            widgets: ['overview'],
            entry: expect.stringMatching(/^\/qcli\/modules\/weather\/extension\.js\?v=/),
        });
        expect(weather.permission).toBeUndefined();
    });

    it('the entry point (as the plugin store loads it) serves the API with the default place from its settings', async () => {
        const { fn, urls } = fakeFetch();
        vi.stubGlobal('fetch', fn);
        const cli = createCliServer({ configure: (b) => void b.addPlugin(weatherPluginEntry, { defaultLocation: 'Oslo' }) });
        dispose(cli);
        await cli.serverPlugins.ready();
        const res = await request(cli.app).get(`${V1}/weather/current`);
        expect(res.status).toBe(200);
        expect(res.body.query).toBe('Oslo');
        expect(urls).toEqual(['https://wttr.in/Oslo?format=j1']);
        expect(cli.registry.processors.map((p) => p.command)).toContain('weather');
    });
});
