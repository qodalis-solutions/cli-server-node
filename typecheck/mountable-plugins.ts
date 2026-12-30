/**
 * Type-only check that every plugin's build result mounts with `mountPlugin`, as an app compiles it. The tests
 * and the per-plugin builds never put a plugin's result next to the server's `MountablePlugin`, so a loosely typed
 * field (the admin plugin's `mcpProviders` returned `unknown[]` tools in 1.0.0-beta.34) only failed in apps.
 * Run by CI: `npx tsc -p tsconfig.typecheck.json`.
 */
import type { MountablePlugin } from '../src/create-qd-server';
import type { QdAdminPluginResult } from '../plugins/admin/qd-admin-builder';
import type { QdDatabasesPluginResult } from '../plugins/databases/builder';
import type { QdJobsPluginResult } from '../plugins/jobs/qd-jobs-builder';
import type { UsersPluginResult } from '../plugins/users/qd-users-builder';
import type { QdDockerPluginResult } from '../plugins/docker/builder';
import type { QdContentPluginResult } from '../plugins/content/builder';
import type { QdSitePluginResult } from '../plugins/site/builder';
import type { QdMessagingPluginResult } from '../plugins/messaging/builder';
import type { QdFlowsPluginResult } from '../plugins/flows/builder';
import type { QdTasksPluginResult } from '../plugins/tasks/builder';
import type { QdWeatherPluginResult } from '../plugins/weather/qd-weather-builder';

type Mountable<T extends MountablePlugin> = T;

export type Checked = [
    Mountable<QdAdminPluginResult>,
    Mountable<QdDatabasesPluginResult>,
    Mountable<QdJobsPluginResult>,
    Mountable<UsersPluginResult>,
    Mountable<QdWeatherPluginResult>,
    Mountable<QdDockerPluginResult>,
    Mountable<QdContentPluginResult>,
    Mountable<QdSitePluginResult>,
    Mountable<QdMessagingPluginResult>,
    Mountable<QdFlowsPluginResult>,
    Mountable<QdTasksPluginResult>,
];
