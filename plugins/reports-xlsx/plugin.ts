import type { CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import type { ICliReports } from '@qodalis/cli-server-plugin-reports';
import { xlsxExporter } from './exporter';

export const plugin: CliPluginEntryInfo = { id: 'reports-xlsx', package: '@qodalis/cli-server-plugin-reports-xlsx', title: 'Reports: Excel', icon: '📗', requires: { reports: '*' } };

/** After the reports plugin (70). */
export const order = 71;

/** Adds the `xlsx` exporter to the reports plugin. */
export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const reports = context.services.get<ICliReports>('reports');
    if (!reports) throw new Error('the reports plugin is not loaded: add it (builder.addPlugin) before reports-xlsx');
    reports.addExporter(xlsxExporter);
}
