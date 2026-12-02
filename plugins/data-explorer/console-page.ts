import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';

/** The Qodalis Console's Data explorer page: `@qodalis/console-module-data-explorer`, served at `/qcli/modules/data-explorer`. */
export const DATA_EXPLORER_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'data-explorer',
    title: 'Data explorer',
    titles: {
        es: 'Explorador de datos',
        fr: 'Explorateur de données',
        de: 'Daten-Explorer',
        pt: 'Explorador de dados',
        it: 'Esplora dati',
        ja: 'データエクスプローラー',
        ko: '데이터 탐색기',
        zh: '数据浏览器',
        ru: 'Обозреватель данных',
        ro: 'Explorator de date',
    },
    icon: '⛁',
    group: 'data',
    order: 15,
    permission: 'data:query',
};

/**
 * The page from its build: `dir`, else the copy next to the package (`npm run copy-console`), else the installed
 * `@qodalis/console-module-data-explorer` (or its old name `@qodalis/cli-dashboard-module-data-explorer`). `false` or no build leaves it out.
 */
export function dataExplorerConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-data-explorer', require), DATA_EXPLORER_CONSOLE_MODULE);
}

// Deprecated names (the admin UI was the "dashboard" before it became the Qodalis Console)

/** @deprecated Use {@link DATA_EXPLORER_CONSOLE_MODULE}. */
export const DATA_EXPLORER_DASHBOARD_MODULE = DATA_EXPLORER_CONSOLE_MODULE;
/** @deprecated Use {@link dataExplorerConsolePage}. */
export const dataExplorerDashboardPage = dataExplorerConsolePage;
