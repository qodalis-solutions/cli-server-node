/**
 * The weather plugin's REST API (`/api/v1/qcli/weather/current`, `/forecast`), its mapping shared with the commands,
 * the cache, protection on a protected server and the Console's Weather page. Open-Meteo is never called: every test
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
    PlaceNotFoundError,
    WeatherCache,
    fetchWeatherAnswer,
    mapCurrentWeather,
    mapWeatherForecast,
    weatherPluginEntry,
    type WeatherFetch,
} from '@qodalis/cli-server-plugin-weather';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliUsersBuilder } from '../../plugins/users/index';
import { runCommand } from './command-test-helpers';

const V1 = '/api/v1/qcli';

const GEO = { results: [{ name: 'Paris', country: 'France', country_code: 'FR', admin1: 'Île-de-France Region', latitude: 48.85341, longitude: 2.3488 }] };

const WX = {
    utc_offset_seconds: 3600,
    current: {
        time: '2026-12-03T11:15',
        temperature_2m: 12.4,
        apparent_temperature: 9.5,
        relative_humidity_2m: 71,
        weather_code: 2,
        wind_speed_10m: 13.5,
        wind_direction_10m: 250,
        pressure_msl: 1016.2,
        visibility: 10040,
    },
    daily: {
        time: ['2026-12-03', '2026-12-04', '2026-12-05'],
        weather_code: [61, 0, 3],
        temperature_2m_max: [10.6, 9.4],
        temperature_2m_min: [5.5, 4.6],
        precipitation_probability_max: [80, 0],
    },
};

const disposables: Array<() => void> = [];
afterEach(() => {
    vi.unstubAllGlobals();
    while (disposables.length) disposables.pop()!();
});

/** A fetch answering the geocoder with `geo` and the forecast with `body` (or failing with `status`), recording the URLs. */
function fakeFetch(body: unknown = WX, status = 200, geo: unknown = GEO) {
    const urls: string[] = [];
    const fn = vi.fn(async (url: string) => {
        urls.push(url);
        const answer = new URL(url).hostname === 'geocoding-api.open-meteo.com' ? geo : body;
        return { ok: status < 400, status, statusText: status < 400 ? 'OK' : 'Service Unavailable', json: async () => answer };
    });
    return { fn: fn as unknown as WeatherFetch & typeof fn, urls };
}

/** The forecast URL for the coordinates. */
const forecastUrl = (lat: string, lon: string) =>
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,pressure_msl,visibility&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3&wind_speed_unit=kmh`;
const geocodingUrl = (name: string) => `https://geocoding-api.open-meteo.com/v1/search?name=${name}&count=10&language=en&format=json`;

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
    const answer = { place: { name: 'Paris', country: 'France' }, data: WX, fetchedAt: new Date('2026-12-03T10:15:00.123Z') };
    const withCurrent = (current: unknown, offset: unknown = 0) => ({ place: answer.place, data: { ...WX, utc_offset_seconds: offset, current }, fetchedAt: answer.fetchedAt });

    it('current: rounded numbers, the WMO condition, the compass name, the observation time in UTC', () => {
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

    it('current: rounding is half away from zero, visibility to one decimal', () => {
        const c = mapCurrentWeather(withCurrent({ temperature_2m: -0.5, apparent_temperature: 2.5, wind_speed_10m: -2.5, pressure_msl: 0.4, visibility: 24140 }), 'x');
        expect(c).toMatchObject({ temperatureC: -1, feelsLikeC: 3, windKmh: -3, pressureHpa: 0, visibilityKm: 24.1 });
        expect(mapCurrentWeather(withCurrent({ temperature_2m: -0.4 }), 'x').temperatureC).toBe(0);
        expect(Object.is(mapCurrentWeather(withCurrent({ temperature_2m: -0.4 }), 'x').temperatureC, -0)).toBe(false);
        expect(mapCurrentWeather(withCurrent({ visibility: 0 }), 'x').visibilityKm).toBe(0);
    });

    it('current: missing or non-numeric values are null; an unknown weather code is null', () => {
        const c = mapCurrentWeather(withCurrent({ temperature_2m: 'x', humidity: null, weather_code: 4, wind_direction_10m: undefined }), 'x');
        expect(c).toMatchObject({ condition: null, temperatureC: null, feelsLikeC: null, humidity: null, windKmh: null, windDirection: null, visibilityKm: null, pressureHpa: null, observedAt: null });
        for (const time of ['', 'yesterday', '2026-13-03T11:15', '2026-12-03T25:15', '2026-12-03 11:15', undefined]) {
            expect(mapCurrentWeather(withCurrent({ time }), 'x').observedAt).toBeNull();
        }
    });

    it('current: the 16-point compass, index = round(deg / 22.5) mod 16', () => {
        const dir = (deg: number) => mapCurrentWeather(withCurrent({ wind_direction_10m: deg }), 'x').windDirection;
        expect([0, 11.24, 11.25, 22.5, 45, 90, 180, 270, 348.75, 349, 359, 360, 382.5].map(dir)).toEqual(['N', 'N', 'NNE', 'NNE', 'NE', 'E', 'S', 'W', 'N', 'N', 'N', 'N', 'NNE']);
        expect(dir(337.5)).toBe('NNW');
        expect(dir(-22.5)).toBe('NNW');
    });

    it('current: observedAt subtracts the UTC offset (also negative, also across midnight)', () => {
        expect(mapCurrentWeather(withCurrent({ time: '2026-12-07T22:15' }, 32400), 'x').observedAt).toBe('2026-12-07T13:15:00Z');
        expect(mapCurrentWeather(withCurrent({ time: '2026-12-07T23:30' }, -10800), 'x').observedAt).toBe('2026-12-08T02:30:00Z');
        expect(mapCurrentWeather(withCurrent({ time: '2026-12-07T00:10' }, 3600), 'x').observedAt).toBe('2026-12-06T23:10:00Z');
    });

    it('location: <name>, <country>, or the name alone', () => {
        expect(mapCurrentWeather({ ...answer, place: { name: 'Oslo', country: null } }, 'x').location).toBe('Oslo');
    });

    it('forecast: the WMO condition and rounded min and max per day, null when unknown, limited to days', () => {
        expect(mapWeatherForecast(answer, 'paris')).toEqual({
            query: 'paris',
            location: 'Paris, France',
            days: [
                { date: '2026-12-03', condition: 'Light rain', minC: 6, maxC: 11, rain: 80 },
                { date: '2026-12-04', condition: 'Clear', minC: 5, maxC: 9, rain: 0 },
                { date: '2026-12-05', condition: 'Overcast', minC: null, maxC: null, rain: null },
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
        expect(JSON.stringify(res.body)).toContain('2026-12-03');
        // The commands fetch live (geocoding and forecast), without the API's cache
        await runCommand(cli, 'weather forecast Paris', undefined, { outputVersion: 2 });
        expect(fn).toHaveBeenCalledTimes(4);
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
        expect(urls).toEqual([geocodingUrl('paris'), forecastUrl('48.85341', '2.3488')]);
    });

    it('a missing or blank location is the default place (read on every request)', async () => {
        const { fn, urls } = fakeFetch();
        let place = 'Berlin';
        const cli = server(new CliWeatherBuilder().setFetch(fn).setDefaultLocation(() => place));
        expect((await request(cli.app).get(`${V1}/weather/current`)).body.query).toBe('Berlin');
        place = 'New York';
        expect((await request(cli.app).get(`${V1}/weather/forecast`).query({ location: '   ' })).body.query).toBe('New York');
        expect(urls.filter((u) => u.includes('geocoding'))).toEqual([geocodingUrl('Berlin'), geocodingUrl('New%20York')]);
    });

    it('GET /forecast: 3 days by default, days 1-3', async () => {
        const { fn } = fakeFetch();
        const cli = server(new CliWeatherBuilder().setFetch(fn));
        const all = await request(cli.app).get(`${V1}/weather/forecast`).query({ location: 'paris' });
        expect(all.status).toBe(200);
        expect(all.body.days).toHaveLength(3);
        expect(all.body.days[0]).toEqual({ date: '2026-12-03', condition: 'Light rain', minC: 6, maxC: 11, rain: 80 });
        expect(all.body.days[2]).toEqual({ date: '2026-12-05', condition: 'Overcast', minC: null, maxC: null, rain: null });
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
        expect(fn).toHaveBeenCalledTimes(2);
    });

    it('502 when Open-Meteo fails or answers something unusable; failures are not cached', async () => {
        const down = fakeFetch(WX, 503);
        const cli = server(new CliWeatherBuilder().setFetch(down.fn));
        const res = await request(cli.app).get(`${V1}/weather/current`).query({ location: 'paris' });
        expect(res.status).toBe(502);
        expect(res.body).toEqual({ error: 'failed to fetch weather data: HTTP 503: Service Unavailable' });
        await request(cli.app).get(`${V1}/weather/forecast`).query({ location: 'paris' }).expect(502);
        expect(down.fn).toHaveBeenCalledTimes(2);

        for (const junk of [{ error: true, reason: 'Parameter latitude is invalid' }, { current: { time: 'x' } }, { daily: { time: [] } }]) {
            const cli2 = server(new CliWeatherBuilder().setFetch(fakeFetch(junk).fn));
            const bad = await request(cli2.app).get(`${V1}/weather/forecast`).query({ location: 'nowhere' });
            expect(bad.status).toBe(502);
            expect(bad.body).toEqual({ error: 'failed to fetch weather data: unexpected answer from Open-Meteo' });
        }

        const thrown = vi.fn(async () => {
            throw new Error('getaddrinfo ENOTFOUND api.open-meteo.com');
        });
        const cli3 = server(new CliWeatherBuilder().setFetch(thrown as unknown as WeatherFetch));
        const offline = await request(cli3.app).get(`${V1}/weather/current`);
        expect(offline.status).toBe(502);
        expect(offline.body.error).toBe('failed to fetch weather data: getaddrinfo ENOTFOUND api.open-meteo.com');
    });

    it('404 for a place the geocoder does not know (no results, or an empty list); the forecast is not requested; not cached', async () => {
        for (const geo of [{ generationtime_ms: 0.1 }, { results: [] }]) {
            const { fn, urls } = fakeFetch(WX, 200, geo);
            const cli = server(new CliWeatherBuilder().setFetch(fn));
            for (const route of ['current', 'forecast']) {
                const res = await request(cli.app).get(`${V1}/weather/${route}`).query({ location: ' Qzxqzx ' });
                expect(res.status).toBe(404);
                expect(res.body).toEqual({ error: 'place not found: Qzxqzx' });
            }
            expect(urls).toEqual([geocodingUrl('Qzxqzx'), geocodingUrl('Qzxqzx')]);
        }
    });

    it('one Open-Meteo lookup serves both routes for a place (case and spaces ignored)', async () => {
        const { fn } = fakeFetch();
        const cli = server(new CliWeatherBuilder().setFetch(fn));
        await request(cli.app).get(`${V1}/weather/current`).query({ location: 'Paris' }).expect(200);
        const fc = await request(cli.app).get(`${V1}/weather/forecast`).query({ location: ' paris ' }).expect(200);
        expect(fc.body.query).toBe('paris');
        await Promise.all([1, 2, 3].map(() => request(cli.app).get(`${V1}/weather/current`).query({ location: 'PARIS' }).expect(200)));
        expect(fn).toHaveBeenCalledTimes(2);
        // Concurrent first requests for a new place share one lookup too
        await Promise.all([1, 2].map(() => request(cli.app).get(`${V1}/weather/current`).query({ location: 'Rome' }).expect(200)));
        expect(fn).toHaveBeenCalledTimes(4);
    });
});

describe('weather lookup', () => {
    const geo = {
        results: [
            { name: 'Paris', country: 'United States', country_code: 'US', admin1: 'Texas', latitude: 33.66094, longitude: -95.55551 },
            { name: 'Paris', country: 'France', country_code: 'FR', admin1: 'Île-de-France Region', latitude: 48.85341, longitude: 2.3488 },
        ],
    };
    const lookup = async (place: string, geocoding: unknown = geo) => {
        const { fn, urls } = fakeFetch(WX, 200, geocoding);
        const answer = await fetchWeatherAnswer(place, fn);
        return { answer, urls };
    };

    it('without a qualifier the first result is used', async () => {
        const { answer, urls } = await lookup('Paris');
        expect(answer.place).toEqual({ name: 'Paris', country: 'United States' });
        expect(urls[1]).toBe(forecastUrl('33.66094', '-95.55551'));
    });

    it('a qualifier matches the country, the country code or the region, case-insensitive', async () => {
        for (const q of ['France', 'france', 'FR', 'fr', 'Île-de-France Region']) {
            const { answer, urls } = await lookup(`Paris, ${q}`);
            expect(answer.place).toEqual({ name: 'Paris', country: 'France' });
            expect(urls[0]).toBe(geocodingUrl('Paris'));
        }
        expect((await lookup('Paris,Texas')).answer.place.country).toBe('United States');
        expect((await lookup('  Paris  ,  fr ')).answer.place.country).toBe('France');
    });

    it('a qualifier that matches nothing falls back to the first result; only the first comma splits', async () => {
        expect((await lookup('Paris, Atlantis')).answer.place.country).toBe('United States');
        const { urls } = await lookup('Paris, France, Europe');
        expect(urls[0]).toBe(geocodingUrl('Paris'));
    });

    it('the name is URL-encoded', async () => {
        const { urls } = await lookup('Sao Paulo, Brazil');
        expect(urls[0]).toBe(geocodingUrl('Sao%20Paulo'));
    });

    it('a place of two decimal numbers is not geocoded and is named as asked', async () => {
        const { answer, urls } = await lookup(' 51.5 , -0.12 ');
        expect(answer.place).toEqual({ name: '51.5 , -0.12', country: null });
        expect(urls).toEqual([forecastUrl('51.5', '-0.12')]);
        expect(mapCurrentWeather(answer, '51.5 , -0.12').location).toBe('51.5 , -0.12');
        // the bounds: lat in [-90, 90], lon in [-180, 180]; other shapes are names
        expect((await lookup('90,180')).urls).toHaveLength(1);
        expect((await lookup('-90,-180')).urls).toHaveLength(1);
        for (const odd of ['91,10', '10,181', '1,2,3', 'a,b']) expect((await lookup(odd)).urls[0]).toContain('geocoding');
    });

    it('not found: an error naming the place as asked', async () => {
        await expect(lookup('Qzxqzx', {})).rejects.toThrow(new PlaceNotFoundError('Qzxqzx'));
        await expect(lookup('Qzxqzx, Nowhere', { results: [] })).rejects.toThrow('place not found: Qzxqzx, Nowhere');
    });
});

describe('weather cache', () => {
    it('keeps an answer 10 minutes and at most 100 places, the oldest dropped', async () => {
        const { fn, urls } = fakeFetch();
        const lookups = () => urls.filter((u) => u.includes('geocoding')).length;
        let now = 0;
        const cache = new WeatherCache({ fetch: fn, now: () => now });
        await cache.get('paris');
        now = 10 * 60 * 1000 - 1;
        await cache.get('Paris');
        expect(lookups()).toBe(1);
        now = 10 * 60 * 1000;
        await cache.get('paris');
        expect(lookups()).toBe(2);

        for (let i = 0; i < 100; i++) await cache.get(`place ${i}`);
        expect(cache.size).toBe(100);
        expect(lookups()).toBe(102);
        await cache.get('place 99');
        expect(lookups()).toBe(102);
        await cache.get('paris'); // dropped as the oldest
        expect(lookups()).toBe(103);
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
        expect(urls).toEqual([geocodingUrl('Oslo'), forecastUrl('48.85341', '2.3488')]);
        expect(cli.registry.processors.map((p) => p.command)).toContain('weather');
    });
});

describe('weather in the server cache', () => {
    it('with the server\'s cache the answers live in the namespace weather, one fetch per place', async () => {
        const { fn, urls } = fakeFetch();
        const lookups = () => urls.filter((u) => u.includes('geocoding')).length;
        const cli = createCliServer();
        cli.mountPlugin(new CliWeatherBuilder().setFetch(fn).build());
        const [a, b] = await Promise.all([request(cli.app).get(`${V1}/weather/current?location=Paris`), request(cli.app).get(`${V1}/weather/current?location=paris`)]);
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        expect(lookups()).toBe(1);
        await request(cli.app).get(`${V1}/weather/current?location=PARIS`);
        expect(lookups()).toBe(1);
        expect((await cli.cache.keys('weather', '', 1, 10)).items.map((k) => k.key)).toEqual(['weather:place:paris']);
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
});
