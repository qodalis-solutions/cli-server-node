import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';

/** The Qodalis Console's Jobs page (with its Overview cards and command palette entries): `@qodalis/console-module-jobs`, served at `/qcli/modules/jobs`. */
export const JOBS_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'jobs',
    title: 'Jobs',
    titles: {
        es: 'Tareas',
        fr: 'Tâches',
        de: 'Jobs',
        pt: 'Tarefas',
        it: 'Job',
        ja: 'ジョブ',
        ko: '작업',
        zh: '任务',
        ru: 'Задания',
        ro: 'Joburi',
    },
    icon: '⏱',
    group: 'operations',
    order: 10,
    permission: 'jobs:read',
    widgets: ['overview', 'palette'],
    search: '/?q=',
};

/**
 * The page from its build: `dir`, else the copy next to the package (`npm run copy-console`), else the installed
 * `@qodalis/console-module-jobs` (or its old name `@qodalis/cli-dashboard-module-jobs`). `false` or no build leaves it out.
 */
export function jobsConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-jobs', require), JOBS_CONSOLE_MODULE);
}

// Deprecated names (the admin UI was the "dashboard" before it became the Qodalis Console)

/** @deprecated Use {@link JOBS_CONSOLE_MODULE}. */
export const JOBS_DASHBOARD_MODULE = JOBS_CONSOLE_MODULE;
/** @deprecated Use {@link jobsConsolePage}. */
export const jobsDashboardPage = jobsConsolePage;
