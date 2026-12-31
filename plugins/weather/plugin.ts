/**
 * The entry point of the weather plugin installed at runtime (`qodalis.entry`): the `weather` commands, the weather
 * API (`/api/v1/qd/weather`) and the Console's Weather page, with the default place as a setting
 * (`config set weather.settings.defaultLocation Paris`), read on every command and request.
 */
import type { QdConfigSettingDefinition, QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import { DEFAULT_WEATHER_LOCATION } from './defaults';
import { QdWeatherBuilder } from './qd-weather-builder';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
/** After the site plugin (its order is 60), so `site.blocks` exists when the weather block is offered. */
export const order = 80;

export const plugin: QdPluginEntryInfo = { id: 'weather', package: '@qodalis/server-plugin-weather', title: 'Weather', icon: '🌤️', optional: { site: '*' }, capabilities: ['site-blocks', 'visitor-scripts', 'public-routes', 'outbound-http'] };

/** Its settings (also `qodalis.config` of its package.json; code options of the same keys are their defaults). */
export const settings: QdConfigSettingDefinition[] = [
    {
        key: 'defaultLocation',
        label: 'Default location',
        description: 'The place when a command names none',
        type: 'string',
        default: DEFAULT_WEATHER_LOCATION,
        validation: { required: true, max: 100 },
    },
];

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const provider = await context.settings({
        title: 'Weather',
        description: 'The weather commands (Open-Meteo)',
        settings,
    });
    return new QdWeatherBuilder().setDefaultLocation(() => String(provider.value('settings', 'defaultLocation') ?? DEFAULT_WEATHER_LOCATION)).build();
}
