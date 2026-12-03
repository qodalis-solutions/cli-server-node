# @qodalis/cli-server-plugin-weather

Weather information plugin for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Provides current weather conditions and 3-day forecast commands using the wttr.in API.

## Install

```bash
npm install @qodalis/cli-server-plugin-weather
```

## Quick Start

```typescript
import { createCliServer } from '@qodalis/cli-server-node';
import { WeatherModule } from '@qodalis/cli-server-plugin-weather';

const { app } = createCliServer({
    configure: (builder) => {
        builder.addModule(new WeatherModule());
    },
});
```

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

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install weather`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) returns the weather module; the place used when a command names none is a setting, read on every command (no restart).

| Setting | Type | Default | |
|---|---|---|---|
| `defaultLocation` | string | `London` | The place when a command names none |

## License

MIT
