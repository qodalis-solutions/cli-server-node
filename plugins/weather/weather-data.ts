/**
 * The weather data of the plugin: wttr.in's JSON (`?format=j1`) fetched and mapped to the objects the commands print
 * and the REST API returns (one mapping for both), and the API's in-memory cache.
 */

/** Current conditions (`GET /api/v1/qcli/weather/current`). Numbers are null when wttr.in sent no usable value. */
export interface WeatherCurrent {
    /** The place asked for (after the default was applied). */
    query: string;
    /** `<area>, <country>`: the nearest area wttr.in found. */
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
     * When the answer was received, ISO 8601 UTC without fractions (`2026-12-03T10:15:00Z`); null when wttr.in gave no
     * observation time that can be parsed (`localObsDateTime`, `2026-12-03 11:15 AM`, has no zone: only its presence counts).
     */
    observedAt: string | null;
}

/** One day of the forecast: the condition and chance of rain at noon, as `weather forecast` shows them. */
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

/** wttr.in's answer, received at `fetchedAt`. */
export interface WeatherAnswer {
    data: any;
    fetchedAt: Date;
}

/** Days of the forecast wttr.in gives (and the API's maximum). */
export const WEATHER_FORECAST_DAYS = 3;
/** The hourly slot of a forecast day the commands and the API read the condition and rain from (12:00). */
const NOON = 4;

/** Fetches wttr.in's JSON for `location`; throws on a failed request or an answer that cannot be mapped. */
export async function fetchWeatherAnswer(location: string, fetchFn?: WeatherFetch): Promise<WeatherAnswer> {
    const doFetch = fetchFn ?? (globalThis.fetch as unknown as WeatherFetch);
    const res = await doFetch(`https://wttr.in/${encodeURIComponent(location)}?format=j1`, {
        headers: { 'User-Agent': 'qodalis-cli/1.0' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    const data = await res.json();
    checkWeatherData(data);
    return { data, fetchedAt: new Date() };
}

/** Throws when the JSON lacks what the mapping reads (the place, the current conditions, the forecast days). */
export function checkWeatherData(data: any): void {
    const area = first(data?.nearest_area);
    if (!area || !text(first(area.areaName)?.value) || !first(data?.current_condition) || !Array.isArray(data?.weather)) {
        throw new Error('unexpected answer from wttr.in');
    }
}

/** A wttr.in number (sent as a string) as a number; null when it is not one. */
export function num(value: unknown): number | null {
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function first(value: unknown): any {
    return Array.isArray(value) ? value[0] : undefined;
}

/** `Paris, France` (`Paris` when wttr.in names no country). */
export function weatherPlace(data: any): string {
    const area = first(data?.nearest_area);
    const name = text(first(area?.areaName)?.value) ?? '';
    const country = text(first(area?.country)?.value);
    return country ? `${name}, ${country}` : name;
}

/** ISO 8601 UTC, whole seconds. */
function isoSeconds(date: Date): string {
    return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** True for wttr.in's `localObsDateTime` (`2026-12-03 11:15 AM`) when it names a real date and time. */
function isObservationTime(value: unknown): boolean {
    const m = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2}) (\d{1,2}):(\d{2}) (AM|PM)$/i.exec(value.trim()) : null;
    if (!m) return false;
    const [year, month, day, hour, minute] = m.slice(1, 6).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && hour >= 1 && hour <= 12 && minute <= 59;
}

/** The current conditions of an answer. */
export function mapCurrentWeather(answer: WeatherAnswer, query: string): WeatherCurrent {
    const current = first(answer.data?.current_condition) ?? {};
    return {
        query,
        location: weatherPlace(answer.data),
        condition: text(first(current.weatherDesc)?.value),
        temperatureC: num(current.temp_C),
        feelsLikeC: num(current.FeelsLikeC),
        humidity: num(current.humidity),
        windKmh: num(current.windspeedKmph),
        windDirection: text(current.winddir16Point),
        visibilityKm: num(current.visibility),
        pressureHpa: num(current.pressure),
        observedAt: isObservationTime(current.localObsDateTime) ? isoSeconds(answer.fetchedAt) : null,
    };
}

/** The first `days` days of an answer's forecast. */
export function mapWeatherForecast(answer: WeatherAnswer, query: string, days = WEATHER_FORECAST_DAYS): WeatherForecast {
    const list: any[] = Array.isArray(answer.data?.weather) ? answer.data.weather : [];
    return {
        query,
        location: weatherPlace(answer.data),
        days: list.slice(0, days).map((day) => {
            const noon = Array.isArray(day?.hourly) ? day.hourly[NOON] : undefined;
            return {
                date: String(day?.date ?? ''),
                condition: text(first(noon?.weatherDesc)?.value),
                minC: num(day?.mintempC),
                maxC: num(day?.maxtempC),
                rain: num(noon?.chanceofrain),
            };
        }),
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

    async get(location: string): Promise<WeatherAnswer> {
        const key = location.trim().toLowerCase();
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
