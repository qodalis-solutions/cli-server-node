import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';
import { ReportsPermissions } from './records';

/** Where the Console loads the reports page from (outside the API, so its `import()` needs no token). */
export const REPORTS_CONSOLE_PREFIX = '/qcli/reports';

/** The Qodalis Console's Reports page (`@qodalis/console-module-reports`): reports, viewer, builder, schedules. */
export const REPORTS_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'reports',
    title: 'Reports',
    titles: {
        es: 'Informes',
        fr: 'Rapports',
        de: 'Berichte',
        pt: 'Relatórios',
        it: 'Report',
        ja: 'レポート',
        ko: '보고서',
        zh: '报表',
        ru: 'Отчёты',
        ro: 'Rapoarte',
    },
    icon: '📊',
    group: 'insights',
    order: 10,
    permission: ReportsPermissions.Read,
    /** The pinned stat and chart blocks card on the Console's Overview. */
    widgets: ['overview'],
};

/**
 * The page from its build: `dir`, else the copy next to the plugin (`npm run copy-console`), else the installed
 * `@qodalis/console-module-reports`. `false` or no build leaves it out.
 */
export function reportsConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-reports', require), REPORTS_CONSOLE_MODULE, REPORTS_CONSOLE_PREFIX);
}
