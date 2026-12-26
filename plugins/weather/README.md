# @qodalis/cli-server-plugin-weather

Weather information plugin for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Provides current weather conditions and 3-day forecast commands using the Open-Meteo API (no key needed), the same data as a REST API (`/api/v1/qcli/weather`) and a page of the Qodalis Console.

## Install

```bash
npm install @qodalis/cli-server-plugin-weather
```

## Quick Start

```typescript
import { createCliServer } from '@qodalis/cli-server-node';
import { CliWeatherBuilder } from '@qodalis/cli-server-plugin-weather';

const { mountPlugin } = createCliServer();
// The commands, the REST API and the Console's Weather page
mountPlugin(new CliWeatherBuilder().setDefaultLocation('Paris').build());
```

Through its entry point, as the plugin store installs it (the default place becomes a setting of the Config page):
`builder.addPlugin(weatherPluginEntry, { defaultLocation: 'Paris' })`. The commands alone, without the API and the
page: `builder.addModule(new WeatherModule())`.

| Builder method | |
|---|---|
| `setDefaultLocation(place \| () => place)` | The place when a command or request names none (default London; a function is read on every use) |
| `setConsoleDir(dir \| false)` | Where the Console page's build is; `false` leaves the page out |
| `setFetch(fetch)` | What Open-Meteo is called with (tests) |
| `setCache({ ttlMs, maxEntries })` | The API's cache (default 10 minutes, 100 places) |

## Commands

| Command | Description |
|---------|-------------|
| `weather [location]` | Show current weather conditions (defaults to London) |
| `weather current [location]` | Show current weather conditions |
| `weather forecast [location]` | Show a 3-day weather forecast |

## Terminal commands

The commands are listed under [Commands](#commands); they need no permission beyond `commands:execute` on a protected
server.

## Parameters

| Parameter | Alias | Type | Default | Description |
|-----------|-------|------|---------|-------------|
| `--location` | `-l` | `string` | `London` | City name to get weather for |

The location can also be passed as the command value (e.g. `weather Paris`).

## Example Output

The web terminal shows a spinner while the server fetches, then a heading and a key-value (current) or a table
(forecast) with number columns. As plain text (MCP, older clients):

```
Fetching the weather for Paris
Weather for Paris, France
Condition: Partly cloudy
Temperature (°C): 18
Feels like (°C): 17
Humidity (%): 65
Wind (km/h): 15
Wind direction: SW
Visibility (km): 10
Pressure (hPa): 1015
```

`weather forecast Paris` prints a table Date, Condition, Min (°C), Max (°C), Rain (%). A failed fetch is an error
(`Error: failed to fetch weather data: <message>`), exit code 1.

## REST API

Mounted at `/api/v1/qcli/weather`. Data from Open-Meteo (the place is geocoded, then its forecast fetched), mapped by the same function the commands use. On a protected
server (users plugin, `protectServer`) the routes need a signed-in caller (session or API token) and no specific
permission, like the commands.

`GET /api/v1/qcli/weather/current?location=<place>`: `location` is optional (missing or blank: `defaultLocation`).

```json
{ "query": "paris", "location": "Paris, France", "condition": "Partly cloudy", "temperatureC": 12,
  "feelsLikeC": 10, "humidity": 71, "windKmh": 14, "windDirection": "WSW", "visibilityKm": 10,
  "pressureHpa": 1016, "observedAt": "2026-12-03T10:15:00Z" }
```

`query` is the place asked for (trimmed, after the default), `location` the place Open-Meteo's geocoder found
(`<name>, <country>`; a `<lat>,<lon>` place is not geocoded and is named as asked). Numbers are `null` (and texts
`null`) when Open-Meteo sent no usable value; temperatures, humidity, wind and pressure are whole numbers. `observedAt`
is Open-Meteo's observation time (`current.time`, local) converted to UTC with `utc_offset_seconds`, whole seconds;
`null` when it cannot be parsed. A place can be a name (`Paris`), a name with a country, region or country code
(`Paris, France`: the first result matching it is used) or coordinates (`51.5,-0.12`).

`GET /api/v1/qcli/weather/forecast?location=<place>&days=<1-3>`: `days` is optional (missing: 3; blank or anything but 1-3 is 400).

```json
{ "query": "paris", "location": "Paris, France",
  "days": [ { "date": "2026-12-03", "condition": "Light rain", "minC": 6, "maxC": 11, "rain": 80 } ] }
```

The condition is the WMO weather code of the day as text; `rain` is the day's highest chance of rain (%).

| Status | Body |
|---|---|
| 400 | `{ "error": "location is too long (100 characters at most)" }` |
| 400 | `{ "error": "days must be a number from 1 to 3" }` |
| 404 | `{ "error": "place not found: <place>" }` (the geocoder knows no such place) |
| 502 | `{ "error": "failed to fetch weather data: <message>" }` (Open-Meteo failed or answered something unusable) |

Answers are cached in memory per place (lower-cased, trimmed) for 10 minutes, at most 100 places (the oldest is
dropped), shared by both routes: one Open-Meteo lookup serves both, and concurrent requests for a place wait for the same
call. Failures are not cached. The commands always fetch live.

## Console page

The Qodalis Console's Weather page (`@qodalis/console-module-weather`, served at `/qcli/modules/weather`): a place
field, current conditions, the 3-day forecast and an Overview card for the default place. Module info: id `weather`,
group `data` (order 30, after the Filesystem, Data explorer and Databases pages), no permission, widgets `overview`.

The plugin serves the page when it finds a build: `setConsoleDir(dir)`, else the copy next to the package (`npm run
copy-console`, run by `prebuild` and `prepublishOnly`: the sibling `../qodalis-console/modules/weather/dist`, else the
installed npm package), else the installed `@qodalis/console-module-weather`. The published package carries the copy;
without a build the page is left out.

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install weather`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) returns the plugin (commands, REST API and the Console page it carries); the place used when a command or request names none is a setting, read on every use (no restart).

| Setting | Type | Default | |
|---|---|---|---|
| `defaultLocation` | string | `London` | The place when a command names none |

## License

MIT

## Health

Open-Meteo is listed in the server's health list at start as `weather` (name `Weather`): `unknown` until the first call, `ok` after an answer, `failing` when a call fails or Open-Meteo answers 5xx (an unknown place is not a failure).

## Attribution

Weather data by Open-Meteo.com (CC BY 4.0)
