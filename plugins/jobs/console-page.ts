import { QdConsoleModuleInfo, QdConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/server-abstractions';

/** The Qodalis Console's Jobs page (with its Overview cards and command palette entries): `@qodalis/console-module-jobs`, served at `/qd/modules/jobs`. */
export const JOBS_CONSOLE_MODULE: QdConsoleModuleInfo = {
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
 * `@qodalis/console-module-jobs`. `false` or no build leaves it out.
 */
export function jobsConsolePage(dir?: string | false): QdConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-jobs', require), JOBS_CONSOLE_MODULE);
}
