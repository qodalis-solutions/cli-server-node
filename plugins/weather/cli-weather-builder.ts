import { CLI_INSTALLED_PLUGIN, CliConsoleModulePage, CliInstalledPlugin, registerPluginHealth, type CliPluginHealthHandle, type ICliCache } from '@qodalis/cli-server-abstractions';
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
    /** Receives the server's plugin services when mounted: Open-Meteo is listed in the health list as `weather`. */
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** Takes `weather` out of the health list when the plugin stops. */
    dispose(): void;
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
        // Open-Meteo is the outside service: `ok` when it answered, `failing` when it could not be reached or answered 5xx (a place it does not know is not a failure)
        let health: CliPluginHealthHandle | undefined;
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
            prefix: '/api/v1/qcli/weather',
            router: createWeatherController(cache, defaultLocation),
            module: new WeatherModule({ defaultLocation, fetch: watched }),
            installedPlugin: weatherInstalledPlugin,
            consolePages: page ? [page] : [],
            cache,
            // The server hands over its cache (the namespace `weather`) when the plugin is mounted
            setCache: (shared: ICliCache) => cache.useCache(shared),
            setServices: (services) => {
                health?.unregister();
                health = registerPluginHealth(services, 'weather', 'Weather', 'Open-Meteo');
            },
            dispose: () => {
                health?.unregister();
                health = undefined;
            },
            [CLI_INSTALLED_PLUGIN]: weatherInstalledPlugin,
        };
    }
}
