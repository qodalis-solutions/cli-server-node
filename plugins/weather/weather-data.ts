import type { ICliCache } from '@qodalis/cli-server-abstractions';
/**
 * The weather data of the plugin: Open-Meteo's geocoding and forecast answers fetched and mapped to the objects the
 * commands print and the REST API returns (one mapping for both), and the API's in-memory cache.
 */

/** Current conditions (`GET /api/v1/qcli/weather/current`). Numbers are null when Open-Meteo sent no usable value. */
export interface WeatherCurrent {
    /** The place asked for (after the default was applied). */
    query: string;
    /** `<name>, <country>` of the geocoding result (`<name>` alone without a country; coordinates as asked). */
    location: string;
    condition: string | null;
    temperatureC: number | null;
    feelsLikeC: number | null;
    humidity: number | null;
    windKmh: number | null;
    windDirection: string | null;
    visibilityKm: number | null;
    pressureHpa: number | null;
    /**
     * The observation time (`current.time`, local, minus `utc_offset_seconds`), ISO 8601 UTC without fractions
     * (`2026-12-03T10:15:00Z`); null when Open-Meteo's time cannot be parsed.
     */
    observedAt: string | null;
}

/** One day of the forecast: the day's condition (WMO code), temperatures and highest chance of rain. */
export interface WeatherForecastDay {
    /** `YYYY-MM-DD`. */
    date: string;
    condition: string | null;
    minC: number | null;
    maxC: number | null;
    /** The chance of rain in percent. */
    rain: number | null;
}

/** The forecast (`GET /api/v1/qcli/weather/forecast`). */
export interface WeatherForecast {
    query: string;
    location: string;
    days: WeatherForecastDay[];
}

/** The `fetch` the plugin calls (tests inject one). */
export type WeatherFetch = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; statusText: string; json(): Promise<unknown> }>;

/** The place Open-Meteo's geocoder found (or the coordinates as asked), and the forecast for it, received at `fetchedAt`. */
export interface WeatherAnswer {
    /** `name` and `country` of the geocoding result; for a coordinate place the text as asked, without a country. */
    place: { name: string; country: string | null };
    /** Open-Meteo's forecast answer (`current`, `daily`, `utc_offset_seconds`). */
    data: any;
    fetchedAt: Date;
}

/** Days of the forecast the plugin asks for (and the API's maximum). */
export const WEATHER_FORECAST_DAYS = 3;

const GEOCODING_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const FORECAST_PARAMS =
    'current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,pressure_msl,visibility' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=auto&forecast_days=3&wind_speed_unit=kmh';

/** The place is unknown to the geocoder; the API answers 404 for it. */
export class PlaceNotFoundError extends Error {
    constructor(place: string) {
        super(`place not found: ${place}`);
        this.name = 'PlaceNotFoundError';
    }
}

/** WMO weather codes as text. */
const WMO_CONDITIONS: Record<number, string> = {
    0: 'Clear',
    1: 'Mainly clear',
    2: 'Partly cloudy',
    3: 'Overcast',
    45: 'Fog',
    48: 'Freezing fog',
    51: 'Light drizzle',
    53: 'Drizzle',
    55: 'Heavy drizzle',
    56: 'Light freezing drizzle',
    57: 'Freezing drizzle',
    61: 'Light rain',
    63: 'Rain',
    65: 'Heavy rain',
    66: 'Light freezing rain',
    67: 'Freezing rain',
    71: 'Light snow',
    73: 'Snow',
    75: 'Heavy snow',
    77: 'Snow grains',
    80: 'Light rain shower',
    81: 'Rain shower',
    82: 'Heavy rain shower',
    85: 'Light snow shower',
    86: 'Heavy snow shower',
    95: 'Thunderstorm',
    96: 'Thunderstorm with light hail',
    99: 'Thunderstorm with heavy hail',
};

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

const COORDINATES = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;

async function getJson(doFetch: WeatherFetch, url: string): Promise<any> {
    const res = await doFetch(url, { headers: { 'User-Agent': 'qodalis-cli/1.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    return res.json();
}

/** `<lat>,<lon>` (decimal numbers, lat in [-90, 90], lon in [-180, 180]) as numbers; null for any other place. */
export function parseCoordinates(place: string): { latitude: number; longitude: number } | null {
    const m = COORDINATES.exec(place);
    if (!m) return null;
    const latitude = Number(m[1]);
    const longitude = Number(m[2]);
    return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : null;
}

/**
 * Picks the geocoding result for `place`: split at the first comma into a name and a qualifier; without a qualifier the
 * first result, else the first whose `country`, `country_code` or `admin1` equals it (case-insensitive), else the first.
 */
function pickResult(results: any[], qualifier: string): any {
    if (qualifier) {
        const q = qualifier.toLowerCase();
        const match = results.find((r) => [r?.country, r?.country_code, r?.admin1].some((v) => typeof v === 'string' && v.toLowerCase() === q));
        if (match) return match;
    }
    return results[0];
}

/**
 * Geocodes `place` with Open-Meteo, then fetches the forecast; throws {@link PlaceNotFoundError} for an unknown place,
 * an Error for a failed request or an answer that cannot be mapped.
 */
export async function fetchWeatherAnswer(place: string, fetchFn?: WeatherFetch): Promise<WeatherAnswer> {
    const doFetch = fetchFn ?? (globalThis.fetch as unknown as WeatherFetch);
    const asked = place.trim();
    let latitude: number;
    let longitude: number;
    let found: { name: string; country: string | null };
    const coordinates = parseCoordinates(asked);
    if (coordinates) {
        ({ latitude, longitude } = coordinates);
        found = { name: asked, country: null };
    } else {
        const comma = asked.indexOf(',');
        const name = (comma < 0 ? asked : asked.slice(0, comma)).trim();
        const qualifier = comma < 0 ? '' : asked.slice(comma + 1).trim();
        const geo = await getJson(doFetch, `${GEOCODING_URL}?name=${encodeURIComponent(name)}&count=10&language=en&format=json`);
        const results = Array.isArray(geo?.results) ? geo.results.filter((r: any) => r && typeof r === 'object') : [];
        if (results.length === 0) throw new PlaceNotFoundError(asked);
        const hit = pickResult(results, qualifier);
        if (!Number.isFinite(hit.latitude) || !Number.isFinite(hit.longitude)) throw new Error('unexpected answer from Open-Meteo');
        latitude = hit.latitude;
        longitude = hit.longitude;
        found = { name: text(hit.name) ?? name, country: text(hit.country) };
    }
    const data = await getJson(doFetch, `${FORECAST_URL}?latitude=${latitude}&longitude=${longitude}&${FORECAST_PARAMS}`);
    checkWeatherData(data);
    return { place: found, data, fetchedAt: new Date() };
}

/** Throws when the JSON lacks what the mapping reads (the current conditions and the forecast days). */
export function checkWeatherData(data: any): void {
    if (!data || typeof data.current !== 'object' || data.current === null || !Array.isArray(data.daily?.time)) {
        throw new Error('unexpected answer from Open-Meteo');
    }
}

/** A finite number, else null (numbers sent as strings are not accepted). */
export function num(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** Rounded half away from zero to a whole number (or to `digits` decimals); null when `value` is not a finite number. */
function round(value: unknown, digits = 0): number | null {
    const n = num(value);
    if (n === null) return null;
    const f = 10 ** digits;
    const r = Math.sign(n) * Math.round(Math.abs(n) * f) / f;
    return r === 0 ? 0 : r;
}

/** `Paris, France` (`Paris` when the place has no country). */
export function weatherPlace(answer: WeatherAnswer): string {
    return answer.place.country ? `${answer.place.name}, ${answer.place.country}` : answer.place.name;
}

function conditionOf(code: unknown): string | null {
    const n = num(code);
    return n === null ? null : (WMO_CONDITIONS[n] ?? null);
}

function compass(degrees: unknown): string | null {
    const n = num(degrees);
    if (n === null) return null;
    const index = Math.floor(n / 22.5 + 0.5);
    return COMPASS[((index % 16) + 16) % 16];
}

/** `current.time` (local `YYYY-MM-DDTHH:MM`) minus the UTC offset, as ISO 8601 UTC with whole seconds; null when unparsable. */
function observedAt(time: unknown, offsetSeconds: unknown): string | null {
    const m = typeof time === 'string' ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(time.trim()) : null;
    if (!m) return null;
    const [year, month, day, hour, minute] = m.slice(1, 6).map(Number);
    const local = new Date(Date.UTC(year, month - 1, day, hour, minute));
    if (local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day || hour > 23 || minute > 59) return null;
    const offset = num(offsetSeconds) ?? 0;
    return new Date(local.getTime() - offset * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The current conditions of an answer. */
export function mapCurrentWeather(answer: WeatherAnswer, query: string): WeatherCurrent {
    const current = answer.data?.current ?? {};
    return {
        query,
        location: weatherPlace(answer),
        condition: conditionOf(current.weather_code),
        temperatureC: round(current.temperature_2m),
        feelsLikeC: round(current.apparent_temperature),
        humidity: round(current.relative_humidity_2m),
        windKmh: round(current.wind_speed_10m),
        windDirection: compass(current.wind_direction_10m),
        visibilityKm: num(current.visibility) === null ? null : round(current.visibility / 1000, 1),
        pressureHpa: round(current.pressure_msl),
        observedAt: observedAt(current.time, answer.data?.utc_offset_seconds),
    };
}

/** The first `days` days of an answer's forecast. */
export function mapWeatherForecast(answer: WeatherAnswer, query: string, days = WEATHER_FORECAST_DAYS): WeatherForecast {
    const daily = answer.data?.daily ?? {};
    const dates: unknown[] = Array.isArray(daily.time) ? daily.time : [];
    const at = (key: string, i: number) => (Array.isArray(daily[key]) ? daily[key][i] : undefined);
    return {
        query,
        location: weatherPlace(answer),
        days: dates.slice(0, days).map((date, i) => ({
            date: String(date ?? ''),
            condition: conditionOf(at('weather_code', i)),
            minC: round(at('temperature_2m_min', i)),
            maxC: round(at('temperature_2m_max', i)),
            rain: num(at('precipitation_probability_max', i)),
        })),
    };
}

/** Options of {@link WeatherCache}. */
export interface WeatherCacheOptions {
    fetch?: WeatherFetch;
    /** How long an answer is kept (default 10 minutes). */
    ttlMs?: number;
    /** Places kept at most (default 100; the oldest is dropped). */
    maxEntries?: number;
    /** The clock (tests). */
    now?: () => number;
}

/**
 * The API's answers per place (lower-cased, trimmed), for 10 minutes and at most 100 places, shared by both routes;
 * requests for a place being fetched wait for that fetch. Failures are not kept.
 */
export class WeatherCache {
    private readonly entries = new Map<string, { answer: WeatherAnswer; expires: number }>();
    private readonly pending = new Map<string, Promise<WeatherAnswer>>();
    private readonly ttlMs: number;
    private readonly maxEntries: number;
    private readonly now: () => number;

    constructor(private readonly options: WeatherCacheOptions = {}) {
        this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
        this.maxEntries = options.maxEntries ?? 100;
        this.now = options.now ?? Date.now;
    }

    /** Places kept now. */
    get size(): number {
        return this.entries.size;
    }

    /**
     * Keeps the answers in the server's cache instead (the namespace `weather`: key `place:<lower-cased place>`, the same lifetime,
     * one fetch at a time per place, failures not kept; the server's limits apply). Without it, the small cache below serves a
     * standalone use of the router.
     */
    useCache(cache: ICliCache | undefined): void {
        this.shared = cache;
    }

    private shared?: ICliCache;

    async get(location: string): Promise<WeatherAnswer> {
        const key = location.trim().toLowerCase();
        if (this.shared) {
            return this.shared.getOrCreate(`place:${encodeURIComponent(key)}`, () => fetchWeatherAnswer(location.trim(), this.options.fetch), {
                ttl: Math.max(1, Math.round(this.ttlMs / 1000)),
            });
        }
        const hit = this.entries.get(key);
        if (hit && hit.expires > this.now()) return hit.answer;
        if (hit) this.entries.delete(key);
        const running = this.pending.get(key);
        if (running) return running;
        const request = fetchWeatherAnswer(location.trim(), this.options.fetch)
            .then((answer) => {
                this.entries.delete(key);
                this.entries.set(key, { answer, expires: this.now() + this.ttlMs });
                while (this.entries.size > this.maxEntries) {
                    this.entries.delete(this.entries.keys().next().value as string);
                }
                return answer;
            })
            .finally(() => this.pending.delete(key));
        this.pending.set(key, request);
        return request;
    }
}
