/**
 * The entry point of the Docker plugin (`qodalis.entry`, `builder.addPlugin`): containers, images, compose stacks,
 * volumes and networks of Docker hosts (the Engine API), in the Console's Docker page, the terminal (`docker`), over
 * MCP and at `/api/v1/qd/docker`, with an interactive exec WebSocket. The settings (config provider `docker`) are
 * read on every call; without an `endpoint` the plugin is `needs-configuration`: the socket is root-equivalent, so the
 * host says which one to use.
 */
import type { QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import { QdDockerBuilder } from './builder';
import { readDockerSettings, dockerSettings } from './settings';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: QdPluginEntryInfo = { id: 'docker', package: '@qodalis/server-plugin-docker', title: 'Docker', icon: '🐳' };

/** Its settings (also `qodalis.config` of its package.json; code options of the same keys are their defaults). */
export const settings = dockerSettings;

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const provider = await context.settings({ title: 'Docker', description: 'The Docker hosts the plugin manages', settings });
    if (!readDockerSettings((key) => provider.value('settings', key)).endpoint) return context.needsConfiguration(provider.missingRequired());
    return new QdDockerBuilder()
        .setSettings(() => readDockerSettings((key) => provider.value('settings', key)))
        .setAudit((entry) => context.audit(entry))
        .setLogger(context.logger)
        .setDataDirs(context.dataDir, context.serverDataDir)
        .build();
}
