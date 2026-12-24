/**
 * The entry point of the flows plugin (`qodalis.entry`, `builder.addPlugin`): automations of one trigger and steps that
 * run commands, call HTTP APIs, publish events, notify, wait and branch, written in the Console's builder, as YAML, in
 * files or in code, and run durably. This slice has the step contract, the definition model, the expression language,
 * the step registry and validation; the store, engine, triggers, API and Console come with the next ones.
 */
import type { CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';

export const plugin: CliPluginEntryInfo = {
    id: 'flows',
    package: '@qodalis/cli-server-plugin-flows',
    title: 'Flows',
    icon: '🔀',
    optional: { jobs: '*', databases: '*', messaging: '*' },
    provides: ['flows'],
};

/** After the databases, jobs and messaging plugins whose database, scheduler and steps it uses. */
export const order = 60;

export const settings: CliConfigSettingDefinition[] = [
    { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps flows and runs; empty: in memory (lost on a restart)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } },
    { key: 'definitionFiles', label: 'Definition files', description: 'Paths or globs (*, **) of *.flow.yaml files, relative to the server data directory; flows are reloaded when the files change', type: 'string[]', default: [], validation: { max: 100 } },
    { key: 'definitionDirectory', label: 'Definition directory', description: 'A directory whose *.flow.yaml files are flows (relative to the server data directory); empty: none', type: 'string', default: '', validation: { max: 500 } },
    { key: 'definitionMode', label: 'Definition mode', description: 'code: the flows of these files are read-only and follow the file; seed: new flows are imported once as editable flows', type: 'enum', default: 'code', validation: { options: ['code', 'seed'] } },
    { key: 'httpAllowedHosts', label: 'HTTP allowed hosts', description: 'Host names the HTTP step may call (entries may start with *.); empty: any public host', type: 'string[]', default: [], validation: { max: 100 } },
    { key: 'maxRunSeconds', label: 'Max run seconds', description: 'A run older than this ends timed_out', type: 'number', default: 86400, validation: { min: 1, max: 31536000 } },
    { key: 'runRetentionDays', label: 'Run retention days', description: 'Finished runs older than this are deleted once a day', type: 'number', default: 30, validation: { min: 1, max: 3650 } },
    { key: 'workerIntervalMs', label: 'Worker interval (ms)', description: 'How often a server instance looks for runs to advance', type: 'number', default: 2000, validation: { min: 200, max: 60000 } },
    { key: 'maxParallelRuns', label: 'Parallel runs', description: 'Runs one server instance advances at a time', type: 'number', default: 10, validation: { min: 1, max: 100 } },
];

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    await context.settings({ title: 'Flows', description: 'Automations: triggers, commands, HTTP calls, events and notifications', settings });
    // Nothing is mounted yet: the store, engine, triggers and API follow
}
