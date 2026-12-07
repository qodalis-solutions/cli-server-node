/**
 * The entry point of the weather plugin installed at runtime (`qodalis.entry`): the `weather` commands, the weather
 * API (`/api/v1/qcli/weather`) and the Console's Weather page, with the default place as a setting
 * (`config set weather.settings.defaultLocation Paris`), read on every command and request.
 */
import type { CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import { DEFAULT_WEATHER_LOCATION } from './defaults';
import { CliWeatherBuilder } from './cli-weather-builder';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: CliPluginEntryInfo = { id: 'weather', package: '@qodalis/cli-server-plugin-weather', title: 'Weather', icon: '🌤️' };

/** Its settings (also `qodalis.config` of its package.json; code options of the same keys are their defaults). */
export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'defaultLocation',
        label: 'Default location',
        description: 'The place when a command names none',
        type: 'string',
        default: DEFAULT_WEATHER_LOCATION,
        validation: { required: true, max: 100 },
    },
];

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({
        title: 'Weather',
        description: 'The weather commands (Open-Meteo)',
        settings,
    });
    return new CliWeatherBuilder().setDefaultLocation(() => String(provider.value('settings', 'defaultLocation') ?? DEFAULT_WEATHER_LOCATION)).build();
}
