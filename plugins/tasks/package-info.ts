import { QdInstalledPlugin, readInstalledPlugin } from '@qodalis/server-abstractions';

/** This package's id (npm name). */
export const TASKS_PLUGIN_ID = '@qodalis/server-plugin-tasks';

/** This package, as listed among the server's installed plugins. */
export const tasksInstalledPlugin: QdInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, TASKS_PLUGIN_ID, 'Tasks') ?? { id: TASKS_PLUGIN_ID, name: 'Tasks' }),
    icon: '✅',
};
