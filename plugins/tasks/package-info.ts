import { CliInstalledPlugin, readInstalledPlugin } from '@qodalis/cli-server-abstractions';

/** This package's id (npm name). */
export const TASKS_PLUGIN_ID = '@qodalis/cli-server-plugin-tasks';

/** This package, as listed among the server's installed plugins. */
export const tasksInstalledPlugin: CliInstalledPlugin & { icon?: string } = {
    ...(readInstalledPlugin(__dirname, TASKS_PLUGIN_ID, 'Tasks') ?? { id: TASKS_PLUGIN_ID, name: 'Tasks' }),
    icon: '✅',
};
