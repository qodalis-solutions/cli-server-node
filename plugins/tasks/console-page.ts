import { QdConsoleModuleInfo, QdConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/server-abstractions';

/** The Qodalis Console's Tasks page: `@qodalis/console-module-tasks`, served at `/qd/modules/tasks`. */
export const TASKS_CONSOLE_MODULE: QdConsoleModuleInfo = {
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

export function tasksConsolePage(dir?: string | false): QdConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-tasks', require), TASKS_CONSOLE_MODULE);
}
