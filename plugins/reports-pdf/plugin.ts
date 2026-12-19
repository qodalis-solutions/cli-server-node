import type { CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import type { ICliReports } from '@qodalis/cli-server-plugin-reports';
import { BrowserPool, DEFAULT_SETTINGS, PAGE_SIZES, type PdfSettings } from './browser';
import { createPdfExporter, createPngExporter } from './exporters';

export const plugin: CliPluginEntryInfo = { id: 'reports-pdf', package: '@qodalis/cli-server-plugin-reports-pdf', title: 'Reports: PDF', icon: '📕', requires: { reports: '*' } };

/** After the reports plugin (70). */
export const order = 71;

export const settings: CliConfigSettingDefinition[] = [
    { key: 'chromiumPath', label: 'Chromium path', description: "The Chromium or Chrome executable; empty: Playwright's managed Chromium (npx playwright install chromium)", type: 'string', default: '', validation: { max: 500 } },
    { key: 'pageSize', label: 'Page size', description: 'Paper size of the PDF', type: 'enum', default: 'A4', validation: { options: [...PAGE_SIZES] } },
    { key: 'landscape', label: 'Landscape', description: 'Print landscape instead of portrait', type: 'boolean', default: false },
    { key: 'maxConcurrent', label: 'Max concurrent', description: 'Pages rendered at once (PDF and PNG exports wait for a free slot)', type: 'number', default: 2, validation: { min: 1, max: 8 } },
];

/** Adds the `pdf` and `png` exporters to the reports plugin; the browser starts with the first export and closes on shutdown. */
export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const reports = context.services.get<ICliReports>('reports');
    if (!reports) throw new Error('the reports plugin is not loaded: add it (builder.addPlugin) before reports-pdf');
    const provider = await context.settings({ title: 'Reports: PDF', description: 'PDF and PNG export through headless Chromium', settings });
    // Read on every export: a changed setting applies to the next one
    const current = (): PdfSettings => {
        const size = String(provider.value('settings', 'pageSize') ?? '');
        const max = Number(provider.value('settings', 'maxConcurrent'));
        return {
            chromiumPath: String(provider.value('settings', 'chromiumPath') ?? '').trim(),
            pageSize: (PAGE_SIZES as readonly string[]).includes(size) ? (size as PdfSettings['pageSize']) : DEFAULT_SETTINGS.pageSize,
            landscape: provider.value('settings', 'landscape') === true,
            maxConcurrent: Number.isFinite(max) && max >= 1 ? Math.min(8, Math.floor(max)) : DEFAULT_SETTINGS.maxConcurrent,
        };
    };
    const pool = new BrowserPool(current);
    reports.addExporter(createPdfExporter(pool, current));
    reports.addExporter(createPngExporter(pool));
    (context.restart as { onShutdown?(name: string, fn: () => unknown, timeoutMs?: number): void }).onShutdown?.('reports-pdf', () => pool.close(), 10_000);
}
