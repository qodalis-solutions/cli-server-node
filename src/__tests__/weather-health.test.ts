/** Open-Meteo is in the health list from the start (`weather`): unknown until a call was made, failing when it cannot be reached or answers 5xx (contract 37). */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { CliWeatherBuilder, type WeatherFetch } from '@qodalis/cli-server-plugin-weather';
import { createCliServer, type CliServerResult } from '../create-cli-server';

const GEO = { results: [{ name: 'Paris', country: 'France', country_code: 'FR', admin1: 'IdF', latitude: 48.85, longitude: 2.35 }] };
const WX = { utc_offset_seconds: 0, current: { time: '2026-12-03T11:15', temperature_2m: 12, apparent_temperature: 9, relative_humidity_2m: 70, weather_code: 2, wind_speed_10m: 10, wind_direction_10m: 250, pressure_msl: 1016, visibility: 10000 }, daily: { time: ['2026-12-03'], weather_code: [1], temperature_2m_max: [10], temperature_2m_min: [5], precipitation_probability_max: [0] } };

const open: CliServerResult[] = [];
afterEach(() => {
    for (const cli of open.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

function mount(fetchFn: WeatherFetch) {
    const cli = createCliServer();
    open.push(cli);
    cli.mountPlugin(new CliWeatherBuilder().setConsoleDir(false).setFetch(fetchFn).setCache({ ttlMs: 1 }).build());
    return cli;
}
const get = (cli: CliServerResult, place: string) => request(cli.app).get(`/api/v1/qcli/weather/current?location=${place}`);

describe('weather health', () => {
    it('is listed at start as unknown, ok after an answer, failing when the API cannot be reached, ok again after', async () => {
        let mode: 'ok' | 'down' | 'error' = 'ok';
        const fetchFn = vi.fn(async (url: string) => {
            if (mode === 'down') throw new Error('getaddrinfo ENOTFOUND api.open-meteo.com');
            if (mode === 'error') return { ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({}) };
            return { ok: true, status: 200, statusText: 'OK', json: async () => (new URL(url).hostname.startsWith('geocoding') ? GEO : WX) };
        }) as unknown as WeatherFetch;
        const cli = mount(fetchFn);
        expect(cli.serviceHealth.get('weather')).toMatchObject({ name: 'Weather', description: 'Open-Meteo', state: 'unknown' });
        await get(cli, 'paris');
        expect(cli.serviceHealth.get('weather')?.state).toBe('ok');
        mode = 'down';
        await get(cli, 'lyon');
        expect(cli.serviceHealth.get('weather')).toMatchObject({ state: 'failing' });
        expect((await cli.attention.collectAsync(true)).items.map((i) => i.id)).toContain('service:weather');
        mode = 'error';
        await get(cli, 'nice');
        expect(cli.serviceHealth.get('weather')?.state).toBe('failing');
        mode = 'ok';
        await get(cli, 'paris2');
        expect(cli.serviceHealth.get('weather')?.state).toBe('ok');
    });
});

describe('weather health when the plugin stops', () => {
    it('leaves the list on dispose, and a request still in flight does not bring it back', async () => {
        const fetchFn = vi.fn(async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({}) })) as unknown as WeatherFetch;
        const cli = createCliServer();
        open.push(cli);
        const plugin = new CliWeatherBuilder().setConsoleDir(false).setFetch(fetchFn).setCache({ ttlMs: 1 }).build();
        cli.mountPlugin(plugin);
        expect(cli.serviceHealth.get('weather')).toBeDefined();
        plugin.dispose();
        expect(cli.serviceHealth.get('weather')).toBeUndefined();
        await get(cli, 'paris');
        expect(cli.serviceHealth.get('weather')).toBeUndefined();
    });
});
