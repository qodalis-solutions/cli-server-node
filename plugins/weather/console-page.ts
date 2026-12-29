import { QdConsoleModuleInfo, QdConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/server-abstractions';

/** The Qodalis Console's Weather page (with its Overview card): `@qodalis/console-module-weather`, served at `/qd/modules/weather`. */
export const WEATHER_CONSOLE_MODULE: QdConsoleModuleInfo = {
    id: 'weather',
    title: 'Weather',
    titles: {
        es: 'Tiempo',
        fr: 'Météo',
        de: 'Wetter',
        pt: 'Tempo',
        it: 'Meteo',
        ja: '天気',
        ko: '날씨',
        zh: '天气',
        ru: 'Погода',
        ro: 'Vremea',
    },
    icon: '🌤️',
    group: 'data',
    order: 30,
    widgets: ['overview'],
};

/**
 * The page from its build: `dir`, else the copy next to the package (`npm run copy-console`), else the installed
 * `@qodalis/console-module-weather`. `false` or no build leaves it out.
 */
export function weatherConsolePage(dir?: string | false): QdConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-weather', require), WEATHER_CONSOLE_MODULE);
}
