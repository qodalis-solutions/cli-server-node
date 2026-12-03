import {
    CliCommandProcessor,
    CliCommandParameterDescriptor,
    CliModule,
    CliProcessCommand,
    col,
    getPositionalText,
    ICliCommandProcessor,
    ICliCommandParameterDescriptor,
    type ICliOutput,
} from '@qodalis/cli-server-abstractions';
import { CLI_INSTALLED_PLUGIN } from '@qodalis/cli-server-abstractions';
import { weatherInstalledPlugin } from './package-info';
import { DEFAULT_WEATHER_LOCATION } from './defaults';


/** Where to read the place when a command names none (the module's `defaultLocation`). */
type DefaultLocation = () => string;

/** Extract the location from a command's args or value, defaulting to `fallback()` (London). */
function getLocation(command: CliProcessCommand, fallback: DefaultLocation = () => DEFAULT_WEATHER_LOCATION): string {
    if (command.args?.location) return String(command.args.location);
    const location = getPositionalText(command);
    if (location) return location;
    return fallback().trim() || DEFAULT_WEATHER_LOCATION;
}

/** Fetch raw weather JSON from wttr.in for the given location. */
async function fetchWeatherData(location: string): Promise<any> {
    const url = `https://wttr.in/${encodeURIComponent(location)}?format=j1`;
    const res = await fetch(url, {
        headers: { 'User-Agent': 'qodalis-cli/1.0' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    return res.json();
}

/** A wttr.in number (sent as a string) as a number; null when it is not one. */
function num(value: unknown): number | null {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** `Paris, France`: the nearest area wttr.in found. */
function placeOf(data: any): string {
    const area = data.nearest_area[0];
    return `${area.areaName[0].value}, ${area.country[0].value}`;
}

/**
 * `weather` and `weather current`, output v2: a progress while fetching, a heading `Weather for <city>, <country>`
 * and a key-value Condition, Temperature (°C), Feels like (°C), Humidity (%), Wind (km/h) (numbers), Wind direction,
 * Visibility (km), Pressure (hPa) (numbers). A failed fetch: `Error: failed to fetch weather data: <message>`, exit 1.
 */
async function writeCurrentWeather(out: ICliOutput, location: string): Promise<number> {
    const progress = out.progress(`Fetching the weather for ${location}`);
    try {
        const data = await fetchWeatherData(location);
        const current = data.current_condition[0];
        const place = placeOf(data);
        progress.done();
        out.heading(`Weather for ${place}`, { level: 2 });
        out.keyValue([
            { key: 'Condition', value: current.weatherDesc[0].value },
            { key: 'Temperature (°C)', value: num(current.temp_C), type: 'number' },
            { key: 'Feels like (°C)', value: num(current.FeelsLikeC), type: 'number' },
            { key: 'Humidity (%)', value: num(current.humidity), type: 'number' },
            { key: 'Wind (km/h)', value: num(current.windspeedKmph), type: 'number' },
            { key: 'Wind direction', value: current.winddir16Point },
            { key: 'Visibility (km)', value: num(current.visibility), type: 'number' },
            { key: 'Pressure (hPa)', value: num(current.pressure), type: 'number' },
        ]);
        return 0;
    } catch (err: any) {
        progress.fail();
        out.error(`Error: failed to fetch weather data: ${err?.message ?? err}`);
        return 1;
    }
}

/**
 * `weather forecast`, output v2: a progress while fetching, a heading `3-day forecast for <city>, <country>` and a
 * table Date (text, `YYYY-MM-DD`), Condition (at noon), Min (°C), Max (°C), Rain (%) (numbers), one row per day.
 * A failed fetch: `Error: failed to fetch forecast data: <message>`, exit 1.
 */
async function writeForecast(out: ICliOutput, location: string): Promise<number> {
    const progress = out.progress(`Fetching the forecast for ${location}`);
    try {
        const data = await fetchWeatherData(location);
        const place = placeOf(data);
        const rows = (data.weather as any[]).map((day) => [
            day.date,
            day.hourly[4].weatherDesc[0].value,
            num(day.mintempC),
            num(day.maxtempC),
            num(day.hourly[4].chanceofrain),
        ]);
        progress.done();
        out.heading(`3-day forecast for ${place}`, { level: 2 });
        out.table(rows, [col.text('Date'), col.text('Condition'), col.number('Min (°C)', 'min'), col.number('Max (°C)', 'max'), col.number('Rain (%)', 'rain')]);
        return 0;
    } catch (err: any) {
        progress.fail();
        out.error(`Error: failed to fetch forecast data: ${err?.message ?? err}`);
        return 1;
    }
}

const locationParam: ICliCommandParameterDescriptor = new CliCommandParameterDescriptor(
    'location',
    'Location to get weather for (city name)',
    false,
    'string',
    ['-l'],
    'London',
    undefined,
    ['Paris', 'New York'],
);

/** Processor for the `weather current` sub-command. */
class WeatherCurrentProcessor extends CliCommandProcessor {
    command = 'current';
    description = 'Shows current weather conditions';
    examples = [
        { command: 'weather current Berlin', description: 'Current weather in Berlin' },
    ];
    parameters = [locationParam];
    acceptsValue = true;

    constructor(private readonly fallback?: DefaultLocation) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeCurrentWeather(out, getLocation(command, this.fallback));
    }
}

/** Processor for the `weather forecast` sub-command. */
class WeatherForecastProcessor extends CliCommandProcessor {
    command = 'forecast';
    description = 'Shows a 3-day weather forecast';
    aliases = ['fc'];
    examples = [
        { command: 'weather forecast Tokyo', description: 'Three-day forecast for Tokyo' },
    ];
    parameters = [locationParam];
    acceptsValue = true;

    constructor(private readonly fallback?: DefaultLocation) {
        super();
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeForecast(out, getLocation(command, this.fallback));
    }
}

/** Root processor for the `weather` command, delegating to current/forecast sub-commands. */
class CliWeatherCommandProcessor extends CliCommandProcessor {
    command = 'weather';
    description = 'Shows weather information for a location';
    module = 'weather';
    icon = '🌤';
    examples = [
        { command: 'weather London', description: 'Current weather in London' },
        { command: 'weather forecast --location Paris', description: 'Three-day forecast for Paris' },
    ];
    documentation =
        'Weather from wttr.in, fetched by the server. Give the place as the value or with --location; the default is London.';
    parameters = [locationParam];
    acceptsValue = true;
    processors: ICliCommandProcessor[];

    constructor(private readonly fallback?: DefaultLocation) {
        super();
        this.processors = [new WeatherCurrentProcessor(fallback), new WeatherForecastProcessor(fallback)];
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeCurrentWeather(out, getLocation(command, this.fallback));
    }
}

/** CLI module providing weather information commands (current conditions and forecast). */
export class WeatherModule extends CliModule {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = weatherInstalledPlugin;

    name = 'weather';
    version = '1.0.0';
    description = 'Provides weather information commands';
    icon = '🌤️';
    processors: ICliCommandProcessor[];

    /** `defaultLocation`: the place when a command names none (read on every command; default London). */
    constructor(options: { defaultLocation?: () => string } = {}) {
        super();
        this.processors = [new CliWeatherCommandProcessor(options.defaultLocation)];
    }
}
