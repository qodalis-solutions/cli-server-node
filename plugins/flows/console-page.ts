import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';

/** The Qodalis Console's Flows page: `@qodalis/console-module-flows`, served at `/qcli/modules/flows`. */
export const FLOWS_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'flows',
    title: 'Flows',
    titles: {
        es: 'Flujos',
        fr: 'Flux',
        de: 'Abläufe',
        pt: 'Fluxos',
        it: 'Flussi',
        ja: 'フロー',
        ko: '플로우',
        zh: '流程',
        ru: 'Потоки',
        ro: 'Fluxuri',
    },
    icon: '🔀',
    group: 'operations',
    order: 20,
    permission: 'flows:read',
    widgets: ['overview', 'palette'],
    search: '/?q=',
};

/**
 * The page from its build: `dir`, else the copy next to the package (`npm run copy-console`), else the installed
 * `@qodalis/console-module-flows`. `false` or no build leaves it out (the module is not published yet: the plugin works without it).
 */
export function flowsConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-flows', require), FLOWS_CONSOLE_MODULE);
}
