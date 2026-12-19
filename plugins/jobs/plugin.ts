/**
 * The entry point of the jobs plugin installed at runtime (`qodalis.entry`): the job scheduler, its API
 * (`/api/v1/qcli/jobs`), the `jobs_*` MCP tools and the Console's Jobs page. Its settings are its own `jobs` config
 * provider (run history retention). Jobs come from other plugins and the host's code; in memory (runs are lost on a
 * restart: a storage provider needs the host's code).
 */
import type { CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import { CliJobsBuilder } from './cli-jobs-builder';
import { registerJobsReports, type ShippedReports } from './reports';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: CliPluginEntryInfo = { id: 'jobs', package: '@qodalis/cli-server-plugin-jobs', title: 'Jobs', icon: '⏱️' };

/** No settings of its own here: the `jobs` config provider (run history retention) is the scheduler's. */
export const settings: CliConfigSettingDefinition[] = [];

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const result = new CliJobsBuilder().build(context.eventBus);
    // Reports for the reports plugin: it calls this once it loads (it loads after this plugin); when it is already there, add them now
    const register = (reports: ShippedReports) => registerJobsReports(reports, result.scheduler);
    context.services.set('reports.definitions:jobs', register);
    const loaded = context.services.get<ShippedReports>('reports');
    if (loaded) register(loaded);
    return result;
}
