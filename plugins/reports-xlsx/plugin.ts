import type { QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import type { IQdReports } from '@qodalis/server-plugin-reports';
import { xlsxExporter } from './exporter';

export const plugin: QdPluginEntryInfo = { id: 'reports-xlsx', package: '@qodalis/server-plugin-reports-xlsx', title: 'Reports: Excel', icon: '📗', requires: { reports: '*' } };

/** After the reports plugin (70). */
export const order = 71;

/** Adds the `xlsx` exporter to the reports plugin. */
export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const reports = context.services.get<IQdReports>('reports');
    if (!reports) throw new Error('the reports plugin is not loaded: add it (builder.addPlugin) before reports-xlsx');
    reports.addExporter(xlsxExporter);
}
