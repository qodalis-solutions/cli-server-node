/**
 * The anonymous forecast of the weather plugin, for the block `weather:forecast` of the site plugin (and anything else on a public page):
 * `GET /api/qd/weather/public/forecast?city=&units=metric|imperial`. It reads the same cache as the API (answers per place for 10 minutes), so a page of visitors costs
 * Open-Meteo one request per place per cache lifetime; each address may ask 60 times a minute; the answer carries `Access-Control-Allow-Origin: *` (it has no credentials,
 * and a sandboxed page has no origin of its own).
 */
import { Router, type Request, type Response } from 'express';
import { DEFAULT_WEATHER_LOCATION } from './defaults';
import { mapWeatherForecast, PlaceNotFoundError, type WeatherCache } from './weather-data';

/** The address the route is mounted at (also the `publicRoutes` entry of the block pack). */
export const WEATHER_PUBLIC_PREFIX = '/api/qd/weather/public';
/** The longest city the public route accepts. */
export const MAX_PUBLIC_CITY_LENGTH = 100;
/** Requests per address and minute. */
export const PUBLIC_REQUESTS_PER_MINUTE = 60;
const MAX_TRACKED_ADDRESSES = 5000;

const toF = (c: number | null): number | null => (c === null ? null : Math.round((c * 9) / 5 + 32));

/** A limiter of requests per address in a sliding minute, in memory; the map is capped so it cannot grow without end. */
export function createMinuteLimiter(limit: number, now: () => number = Date.now) {
    const hits = new Map<string, number[]>();
    return (key: string): boolean => {
        const t = now();
        const recent = (hits.get(key) ?? []).filter((at) => t - at < 60_000);
        if (recent.length >= limit) {
            hits.set(key, recent);
            return false;
        }
        recent.push(t);
        hits.delete(key);
        hits.set(key, recent);
        if (hits.size > MAX_TRACKED_ADDRESSES) hits.delete(hits.keys().next().value as string);
        return true;
    };
}

export function createWeatherPublicRouter(cache: WeatherCache, defaultLocation: () => string, options: { limitPerMinute?: number; now?: () => number } = {}): Router {
    const router = Router();
    const allowed = createMinuteLimiter(options.limitPerMinute ?? PUBLIC_REQUESTS_PER_MINUTE, options.now);
    const json = (res: Response, status: number, body: unknown, cacheControl = 'no-store') => {
        res.status(status).set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff' }).json(body);
    };

    router.get('/forecast', async (req: Request, res: Response) => {
        if (!allowed(req.ip ?? 'unknown')) return json(res, 429, { error: 'too many requests' });
        const rawCity = req.query.city;
        const rawUnits = req.query.units;
        if ((rawCity !== undefined && typeof rawCity !== 'string') || (rawUnits !== undefined && typeof rawUnits !== 'string')) return json(res, 400, { error: 'city and units are text' });
        const city = (rawCity ?? '').trim() || String(defaultLocation() ?? '').trim() || DEFAULT_WEATHER_LOCATION;
        if (city.length > MAX_PUBLIC_CITY_LENGTH) return json(res, 400, { error: `city is too long (${MAX_PUBLIC_CITY_LENGTH} characters at most)` });
        const units = rawUnits === undefined || rawUnits === '' ? 'metric' : rawUnits;
        if (units !== 'metric' && units !== 'imperial') return json(res, 400, { error: 'units is metric or imperial' });
        try {
            const forecast = mapWeatherForecast(await cache.get(city), city);
            const imperial = units === 'imperial';
            json(res, 200, {
                location: forecast.location,
                units,
                days: forecast.days.map((d) => ({ date: d.date, condition: d.condition, min: imperial ? toF(d.minC) : d.minC, max: imperial ? toF(d.maxC) : d.maxC, rain: d.rain })),
            }, 'public, max-age=300');
        } catch (err) {
            // nothing of the upstream error goes to an anonymous caller
            if (err instanceof PlaceNotFoundError) json(res, 404, { error: 'place not found' });
            else json(res, 502, { error: 'the forecast is not available now' });
        }
    });

    router.options('/forecast', (_req, res) => {
        res.status(204).set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' }).end();
    });
    return router;
}
