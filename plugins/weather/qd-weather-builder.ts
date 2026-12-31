import { QD_INSTALLED_PLUGIN, QdConsoleModulePage, QdInstalledPlugin, registerPluginHealth, type QdPluginHealthHandle, type IQdCache } from '@qodalis/server-abstractions';
import { Router } from 'express';
import { weatherConsolePage } from './console-page';
import { DEFAULT_WEATHER_LOCATION } from './defaults';
import { weatherInstalledPlugin } from './package-info';
import { weatherBlockPack } from './weather-block-pack';
import { createWeatherController } from './weather-controller';
import { createWeatherPublicRouter, WEATHER_PUBLIC_PREFIX } from './weather-public';
import { WeatherCache, WeatherCacheOptions, WeatherFetch } from './weather-data';
import { WeatherModule } from './weather-module';

/** What the weather plugin uses of the site plugin's `site.blocks` (the plugin works without it). */
interface SiteBlocks {
    register(pack: ReturnType<typeof weatherBlockPack>, plugin?: string): { ok: boolean };
    unregister(id: string): boolean;
    /** Whether a page of this origin is served by a site on its own host name (the route then sends it a CORS header). */
    originAllowed?(origin: string): Promise<boolean>;
    /** Whether the pack is registered and not switched off in the site builder (Settings, Plugin blocks): a switched-off pack's public routes answer 404. */
    has?(id: string): boolean;
}

export interface QdWeatherPluginResult {
    /** Default mount prefix for this plugin. */
    prefix: '/api/v1/qd/weather';
    /** The weather API (`/current`, `/forecast`). */
    router: Router;
    /** The `weather` commands, registered by `mountPlugin`. */
    module: WeatherModule;
    /** The anonymous forecast (`GET /api/qd/weather/public/forecast?city=&units=`), mounted outside the authenticated API for the block `weather:forecast`. */
    assetRoutes: Array<{ prefix: string; handler: Router }>;
    publicRoutes: string[];
    /** This package, listed among the server's installed plugins by `mountPlugin`. */
    installedPlugin: QdInstalledPlugin;
    /** The Qodalis Console's Weather page and Overview card (`/qd/modules/weather`), when a build is found. */
    consolePages: QdConsoleModulePage[];
    /** The API's cache (answers per place for 10 minutes). */
    cache: WeatherCache;
    /** Receives the server's cache when mounted: the answers are kept there (see `WeatherCache.useCache`). */
    setCache(cache: IQdCache): void;
    /** Receives the server's plugin services when mounted: Open-Meteo is listed in the health list as `weather`. */
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** Takes `weather` out of the health list when the plugin stops. */
    dispose(): void;
    /** The package too, where the plugin loader reads a result's version and description (`installedPluginOf`). */
    [QD_INSTALLED_PLUGIN]: QdInstalledPlugin;
}

/**
 * The weather plugin: the `weather` commands, the weather API (`/api/v1/qd/weather`) and the Console's Weather page.
 *
 * @example
 * ```ts
 * const { mountPlugin } = createQdServer();
 * mountPlugin(new QdWeatherBuilder().setDefaultLocation('Paris').build());
 * ```
 */
export class QdWeatherBuilder {
    private _defaultLocation: () => string = () => DEFAULT_WEATHER_LOCATION;
    private _consoleDir?: string | false;
    private _cache: WeatherCacheOptions = {};

    /** The place when a command or request names none (a function is read on every use; default London). */
    setDefaultLocation(location: string | (() => string)): QdWeatherBuilder {
        this._defaultLocation = typeof location === 'function' ? location : () => location;
        return this;
    }

    /**
     * Where the Console's Weather page is (`@qodalis/console-module-weather`'s build); by default the copy next to
     * the plugin, else the installed package. `false` leaves the page out.
     */
    setConsoleDir(dir: string | false): QdWeatherBuilder {
        this._consoleDir = dir;
        return this;
    }

    /** The `fetch` the API calls Open-Meteo with (tests); the commands use it too. */
    setFetch(fetchFn: WeatherFetch): QdWeatherBuilder {
        this._cache = { ...this._cache, fetch: fetchFn };
        return this;
    }

    /** The API cache's lifetime and size (default 10 minutes, 100 places). */
    setCache(options: Omit<WeatherCacheOptions, 'fetch'>): QdWeatherBuilder {
        this._cache = { ...this._cache, ...options };
        return this;
    }

    build(): QdWeatherPluginResult {
        const defaultLocation = this._defaultLocation;
        // Open-Meteo is the outside service: `ok` when it answered, `failing` when it could not be reached or answered 5xx (a place it does not know is not a failure)
        let health: QdPluginHealthHandle | undefined;
        let blocks: SiteBlocks | undefined;
        const base = this._cache.fetch ?? (globalThis.fetch as unknown as WeatherFetch);
        const watched: WeatherFetch = async (url, init) => {
            try {
                const res = await base(url, init);
                if (res.status >= 500) health?.failing(`HTTP ${res.status}: ${res.statusText}`);
                else health?.ok();
                return res;
            } catch (err) {
                health?.failing(err);
                throw err;
            }
        };
        const cacheOptions = { ...this._cache, fetch: watched };
        const cache = new WeatherCache(cacheOptions);
        const page = weatherConsolePage(this._consoleDir);
        return {
            prefix: '/api/v1/qd/weather',
            router: createWeatherController(cache, defaultLocation),
            assetRoutes: [{ prefix: WEATHER_PUBLIC_PREFIX, handler: createWeatherPublicRouter(cache, defaultLocation, { enabled: () => !!blocks && (blocks.has ? blocks.has('weather') : true), originAllowed: (origin) => blocks?.originAllowed?.(origin) ?? false }) }],
            publicRoutes: [`GET ${WEATHER_PUBLIC_PREFIX}/*`],
            module: new WeatherModule({ defaultLocation, fetch: watched }),
            installedPlugin: weatherInstalledPlugin,
            consolePages: page ? [page] : [],
            cache,
            // The server hands over its cache (the namespace `weather`) when the plugin is mounted
            setCache: (shared: IQdCache) => cache.useCache(shared),
            setServices: (services) => {
                health?.unregister();
                health = registerPluginHealth(services, 'weather', 'Weather', 'Open-Meteo');
                // The site plugin is optional: with it the builder offers the block `weather:forecast` (mount this plugin after it)
                blocks?.unregister('weather');
                blocks = services.get<SiteBlocks>('site.blocks');
                const result = blocks?.register(weatherBlockPack(), 'weather');
                if (result && !result.ok) blocks = undefined;
            },
            dispose: () => {
                health?.unregister();
                health = undefined;
                blocks?.unregister('weather');
                blocks = undefined;
            },
            [QD_INSTALLED_PLUGIN]: weatherInstalledPlugin,
        };
    }
}
