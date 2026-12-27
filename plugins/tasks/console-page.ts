import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';

/** The Qodalis Console's Tasks page: `@qodalis/console-module-tasks`, served at `/qcli/modules/tasks`. */
export const TASKS_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'tasks',
    title: 'Tasks',
    titles: {
        es: 'Tareas',
        fr: 'Tâches',
        de: 'Aufgaben',
        pt: 'Tarefas',
        it: 'Attività',
        ja: 'タスク',
        ko: '작업',
        zh: '任务',
        ru: 'Задачи',
        ro: 'Sarcini',
    },
    icon: '✅',
    group: 'operations',
    order: 25,
    permission: 'tasks:use',
    widgets: ['menu'],
    search: '/list?q=',
};

export function tasksConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-tasks', require), TASKS_CONSOLE_MODULE);
}
