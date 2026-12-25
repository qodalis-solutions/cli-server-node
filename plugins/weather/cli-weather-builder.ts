import { CLI_INSTALLED_PLUGIN, CliConsoleModulePage, CliInstalledPlugin, type ICliCache } from '@qodalis/cli-server-abstractions';
import { Router } from 'express';
import { weatherConsolePage } from './console-page';
import { DEFAULT_WEATHER_LOCATION } from './defaults';
import { weatherInstalledPlugin } from './package-info';
import { createWeatherController } from './weather-controller';
import { WeatherCache, WeatherCacheOptions, WeatherFetch } from './weather-data';
import { WeatherModule } from './weather-module';

export interface CliWeatherPluginResult {
    /** Default mount prefix for this plugin. */
    prefix: '/api/v1/qcli/weather';
    /** The weather API (`/current`, `/forecast`). */
    router: Router;
    /** The `weather` commands, registered by `mountPlugin`. */
    module: WeatherModule;
    /** This package, listed among the server's installed plugins by `mountPlugin`. */
    installedPlugin: CliInstalledPlugin;
    /** The Qodalis Console's Weather page and Overview card (`/qcli/modules/weather`), when a build is found. */
    consolePages: CliConsoleModulePage[];
    /** The API's cache (answers per place for 10 minutes). */
    cache: WeatherCache;
    /** Receives the server's cache when mounted: the answers are kept there (see `WeatherCache.useCache`). */
    setCache(cache: ICliCache): void;
    /** The package too, where the plugin loader reads a result's version and description (`installedPluginOf`). */
    [CLI_INSTALLED_PLUGIN]: CliInstalledPlugin;
}

/**
 * The weather plugin: the `weather` commands, the weather API (`/api/v1/qcli/weather`) and the Console's Weather page.
 *
 * @example
 * ```ts
 * const { mountPlugin } = createCliServer();
 * mountPlugin(new CliWeatherBuilder().setDefaultLocation('Paris').build());
 * ```
 */
export class CliWeatherBuilder {
    private _defaultLocation: () => string = () => DEFAULT_WEATHER_LOCATION;
    private _consoleDir?: string | false;
    private _cache: WeatherCacheOptions = {};

    /** The place when a command or request names none (a function is read on every use; default London). */
    setDefaultLocation(location: string | (() => string)): CliWeatherBuilder {
        this._defaultLocation = typeof location === 'function' ? location : () => location;
        return this;
    }

    /**
     * Where the Console's Weather page is (`@qodalis/console-module-weather`'s build); by default the copy next to
     * the plugin, else the installed package. `false` leaves the page out.
     */
    setConsoleDir(dir: string | false): CliWeatherBuilder {
        this._consoleDir = dir;
        return this;
    }

    /** The `fetch` the API calls Open-Meteo with (tests); the commands use it too. */
    setFetch(fetchFn: WeatherFetch): CliWeatherBuilder {
        this._cache = { ...this._cache, fetch: fetchFn };
        return this;
    }

    /** The API cache's lifetime and size (default 10 minutes, 100 places). */
    setCache(options: Omit<WeatherCacheOptions, 'fetch'>): CliWeatherBuilder {
        this._cache = { ...this._cache, ...options };
        return this;
    }

    build(): CliWeatherPluginResult {
        const defaultLocation = this._defaultLocation;
        const cache = new WeatherCache(this._cache);
        const page = weatherConsolePage(this._consoleDir);
        return {
            prefix: '/api/v1/qcli/weather',
            router: createWeatherController(cache, defaultLocation),
            module: new WeatherModule({ defaultLocation, fetch: this._cache.fetch }),
            installedPlugin: weatherInstalledPlugin,
            consolePages: page ? [page] : [],
            cache,
            // The server hands over its cache (the namespace `weather`) when the plugin is mounted
            setCache: (shared: ICliCache) => cache.useCache(shared),
            [CLI_INSTALLED_PLUGIN]: weatherInstalledPlugin,
        };
    }
}
