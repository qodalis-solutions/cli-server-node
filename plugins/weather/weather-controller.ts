import { Request, Response, Router } from 'express';
import { DEFAULT_WEATHER_LOCATION } from './defaults';
import { mapCurrentWeather, PlaceNotFoundError, mapWeatherForecast, WEATHER_FORECAST_DAYS, WeatherCache } from './weather-data';

/** The longest place the API accepts. */
export const MAX_WEATHER_LOCATION_LENGTH = 100;

/**
 * The weather API (mounted at `/api/v1/qcli/weather`): `GET /current?location=` and `GET /forecast?location=&days=`.
 * A missing or blank `location` is `defaultLocation()`. 400 for a place over 100 characters or `days` not 1-3, 404
 * for a place that is not found, 502 when Open-Meteo fails, as `{ error }`.
 */
export function createWeatherController(cache: WeatherCache, defaultLocation: () => string): Router {
    const router = Router();

    /** The place asked for, else the default; undefined after answering 400. */
    const placeOf = (req: Request, res: Response): string | undefined => {
        const raw = req.query.location;
        const asked = typeof raw === 'string' ? raw.trim() : '';
        if (asked.length > MAX_WEATHER_LOCATION_LENGTH) {
            res.status(400).json({ error: `location is too long (${MAX_WEATHER_LOCATION_LENGTH} characters at most)` });
            return undefined;
        }
        return asked || String(defaultLocation() ?? '').trim() || DEFAULT_WEATHER_LOCATION;
    };

    const failed = (res: Response, err: unknown) => {
        if (err instanceof PlaceNotFoundError) {
            res.status(404).json({ error: err.message });
            return;
        }
        const message = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: `failed to fetch weather data: ${message}` });
    };

    router.get('/current', async (req, res) => {
        const query = placeOf(req, res);
        if (query === undefined) return;
        try {
            res.json(mapCurrentWeather(await cache.get(query), query));
        } catch (err) {
            failed(res, err);
        }
    });

    router.get('/forecast', async (req, res) => {
        const query = placeOf(req, res);
        if (query === undefined) return;
        // Missing: 3; anything else must be 1 to 3 in digits (blank, `1.5` or a repeated `days` is 400)
        const raw = req.query.days;
        let days = WEATHER_FORECAST_DAYS;
        if (raw !== undefined) {
            const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
            if (!(n >= 1 && n <= WEATHER_FORECAST_DAYS)) {
                res.status(400).json({ error: `days must be a number from 1 to ${WEATHER_FORECAST_DAYS}` });
                return;
            }
            days = n;
        }
        try {
            res.json(mapWeatherForecast(await cache.get(query), query, days));
        } catch (err) {
            failed(res, err);
        }
    });

    return router;
}
