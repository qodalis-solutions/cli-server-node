/**
 * The anonymous forecast of the weather plugin, for the block `weather:forecast` of the site plugin (and anything else on a public page):
 * `GET /api/qd/weather/public/forecast?city=&units=metric|imperial`. It reads the same cache as the API (answers per place for 10 minutes), so a page of visitors costs
 * Open-Meteo one request per place per cache lifetime; each address may ask 60 times a minute; the answer carries `Access-Control-Allow-Origin: *` (it has no credentials,
 * and a sandboxed page has no origin of its own).
 */
import { Router, type Request, type Response } from 'express';
import { mapWeatherForecast, PlaceNotFoundError, type WeatherCache } from './weather-data';

/** The address the route is mounted at (also the `publicRoutes` entry of the block pack). */
export const WEATHER_PUBLIC_PREFIX = '/api/qd/weather/public';
/** The longest city the public route accepts. */
export const MAX_PUBLIC_CITY_LENGTH = 100;
/** Requests per address and minute. */
export const PUBLIC_REQUESTS_PER_MINUTE = 60;
const MAX_TRACKED_ADDRESSES = 5000;

const toF = (c: number | null): number | null => (c === null ? null : Math.round((c * 9) / 5 + 32));

/** A city the route accepts: Unicode letters, marks, spaces and `- ' . ,` (no digits, no other punctuation). */
const CITY = /^[\p{L}\p{M}][\p{L}\p{M} .,'’-]*$/u;
/** What a city is looked up and cached by: trimmed, case folded, spaces collapsed. */
export const normalCity = (city: string): string => city.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en');

/** The address a limit counts: an IPv6 address by its /64, an IPv4-mapped one as IPv4. */
function addressKey(ip: string | undefined): string {
    if (!ip) return 'unknown';
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return mapped[1];
    if (!ip.includes(':')) return ip;
    const [left, right = ''] = ip.split('%')[0].split('::');
    const groups = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const full = ip.includes('::') ? [...groups, ...Array(Math.max(0, 8 - groups.length - tail.length)).fill('0'), ...tail] : groups;
    return full.slice(0, 4).join(':').toLowerCase();
}

/** The most upstream lookups (cache misses) the route makes a minute for everybody together. */
export const UPSTREAM_CALLS_PER_MINUTE = 30;
const CACHE_ENTRIES = 500;
const CACHE_MS = 10 * 60_000;

/** A sliding-minute limiter per key (in memory, capped). */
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

export interface PublicForecastOptions {
    limitPerMinute?: number;
    upstreamPerMinute?: number;
    now?: () => number;
    /** The route answers only while this is true (the block pack is registered: the site plugin is there). Default: always. */
    enabled?: () => boolean;
    /** Whether a page of the origin (`https://www.example.com`) may read the route (a site served on its own host name); no header is sent otherwise. */
    originAllowed?: (origin: string) => boolean | Promise<boolean>;
}

type Cached = { at: number; forecast: ReturnType<typeof mapWeatherForecast> } | { at: number; missing: true };

export function createWeatherPublicRouter(cache: WeatherCache, _defaultLocation: () => string, options: PublicForecastOptions = {}): Router {
    const router = Router();
    const now = options.now ?? Date.now;
    const allowed = createMinuteLimiter(options.limitPerMinute ?? PUBLIC_REQUESTS_PER_MINUTE, options.now);
    const upstream = createMinuteLimiter(options.upstreamPerMinute ?? UPSTREAM_CALLS_PER_MINUTE, options.now);
    const answers = new Map<string, Cached>();
    const remember = (key: string, value: Cached) => {
        answers.delete(key);
        answers.set(key, value);
        if (answers.size > CACHE_ENTRIES) answers.delete(answers.keys().next().value as string);
    };

    const json = async (req: Request, res: Response, status: number, body: unknown, cacheControl = 'no-store') => {
        res.status(status).set({ 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' });
        // No CORS by default: the block runs on the server's own origin. A site on its own host name may read it, and only that origin.
        const origin = req.get('origin');
        if (origin && options.originAllowed) {
            const ok = await Promise.resolve(options.originAllowed(origin)).catch(() => false);
            if (ok) res.set('Access-Control-Allow-Origin', origin);
        }
        res.json(body);
    };

    router.get('/forecast', async (req: Request, res: Response) => {
        if (options.enabled && !options.enabled()) return void res.status(404).json({ error: 'not found' });
        if (!allowed(addressKey(req.ip))) return json(req, res, 429, { error: 'too many requests' });
        const rawCity = req.query.city;
        const rawUnits = req.query.units;
        if (typeof rawCity !== 'string' || (rawUnits !== undefined && typeof rawUnits !== 'string')) return json(req, res, 400, { error: 'city is required; city and units are text' });
        const city = rawCity.trim().replace(/\s+/g, ' ');
        if (!city || city.length > MAX_PUBLIC_CITY_LENGTH || !CITY.test(city)) return json(req, res, 400, { error: `city is a place name of letters, spaces and - ' . , (${MAX_PUBLIC_CITY_LENGTH} characters at most)` });
        const units = rawUnits === undefined || rawUnits === '' ? 'metric' : rawUnits;
        if (units !== 'metric' && units !== 'imperial') return json(req, res, 400, { error: 'units is metric or imperial' });
        const key = normalCity(city);
        let hit = answers.get(key);
        if (hit && now() - hit.at >= CACHE_MS) hit = undefined;
        if (!hit) {
            if (!upstream('upstream')) {
                // over the cap for everybody together: an older answer is better than none
                const stale = answers.get(key);
                if (!stale) return json(req, res, 503, { error: 'the forecast is busy, try again in a minute' });
                hit = stale;
            } else {
                try {
                    hit = { at: now(), forecast: mapWeatherForecast(await cache.get(city), city) };
                } catch (err) {
                    // an unknown place is remembered too (as long as an answer), so a made-up name costs one lookup; a failure of the upstream is not
                    if (!(err instanceof PlaceNotFoundError)) return json(req, res, 502, { error: 'the forecast is not available now' });
                    hit = { at: now(), missing: true };
                }
                remember(key, hit);
            }
        }
        if ('missing' in hit) return json(req, res, 404, { error: 'place not found' }, 'public, max-age=300');
        const imperial = units === 'imperial';
        await json(req, res, 200, {
            location: hit.forecast.location,
            units,
            days: hit.forecast.days.map((d) => ({ date: d.date, condition: d.condition, min: imperial ? toF(d.minC) : d.minC, max: imperial ? toF(d.maxC) : d.maxC, rain: d.rain })),
        }, 'public, max-age=300');
    });

    return router;
}
