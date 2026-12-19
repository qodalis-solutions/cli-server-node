import { escapeXml, formatValue, htmlExporter, renderChartSvg, ReportError, type IReportExporter, type ReportBlock, type ReportDefinition, type ReportExportOptions, type ReportRun } from '@qodalis/cli-server-plugin-reports';
import { BrowserPool, DEFAULT_SETTINGS, PAGE_SIZES, type PdfSettings } from './browser';

const truthy = (v: unknown) => v === true || v === 'true' || v === '1';

/** Page size and orientation: the settings, overridden per export by `pageSize=` and `landscape=`. */
function pageOptions(settings: PdfSettings, options: ReportExportOptions): { format: PdfSettings['pageSize']; landscape: boolean } {
    let format = settings.pageSize;
    if (options.pageSize !== undefined) {
        const found = PAGE_SIZES.find((s) => s.toLowerCase() === String(options.pageSize).toLowerCase());
        if (!found) throw ReportError.of('invalid_parameter', `pageSize must be one of ${PAGE_SIZES.join(', ')}`, { parameter: 'pageSize' });
        format = found;
    }
    return { format, landscape: options.landscape !== undefined ? truthy(options.landscape) : settings.landscape };
}

function headerTemplate(title: string): string {
    return `<div style="width:100%;padding:0 12mm;font:8px system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#6b7280;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeXml(title)}</div>`;
}

function footerTemplate(run: ReportRun): string {
    const when = `${formatValue(run.startedAt, 'datetime', undefined, run.timeZone)} (${run.timeZone})`;
    return `<div style="width:100%;padding:0 12mm;font:8px system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#6b7280;display:flex;justify-content:space-between"><span>Run ${escapeXml(when)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
}

/** `pdf`: the HTML export printed by Chromium (page size, orientation, a header with the title, a footer with the run time and page numbers). */
export function createPdfExporter(pool: BrowserPool, settings: () => PdfSettings = () => DEFAULT_SETTINGS): IReportExporter {
    return {
        format: 'pdf',
        title: 'PDF',
        contentType: 'application/pdf',
        extension: 'pdf',
        async export(run, definition, options) {
            const page = pageOptions(settings(), options);
            const html = (await htmlExporter.export(run, definition, options)).toString('utf8');
            return pool.withPage(async (p) => {
                await p.setContent(html, { waitUntil: 'load' });
                return Buffer.from(
                    await p.pdf({
                        format: page.format,
                        landscape: page.landscape,
                        printBackground: true,
                        displayHeaderFooter: true,
                        headerTemplate: headerTemplate(run.reportTitle),
                        footerTemplate: footerTemplate(run),
                        margin: { top: '18mm', bottom: '16mm', left: '12mm', right: '12mm' },
                    }),
                );
            });
        },
    };
}

export const PNG_WIDTH = 800;
export const PNG_HEIGHT = 420;
/** The PNG is drawn at this device scale (a 1600 x 840 image of the 800 x 420 chart). */
export const PNG_SCALE = 2;

function chartBlock(definition: ReportDefinition, options: ReportExportOptions): Extract<ReportBlock, { type: 'chart' }> {
    const id = options.block ? String(options.block) : undefined;
    const chartBlocks = definition.blocks.filter((b) => b.type === 'chart');
    const block = id ? definition.blocks.find((b) => b.id === id) : chartBlocks.length === 1 ? chartBlocks[0] : undefined;
    if (!block || block.type !== 'chart') {
        throw ReportError.of(id ? 'not_found' : 'invalid_parameter', id ? `the chart block "${id}" does not exist` : 'block= is required: the report has several chart blocks', { parameter: 'block' });
    }
    return block;
}

/** `png`: one chart block (`block=`), its SVG screenshotted by Chromium. */
export function createPngExporter(pool: BrowserPool): IReportExporter {
    return {
        format: 'png',
        title: 'PNG',
        contentType: 'image/png',
        extension: 'png',
        async export(run, definition, options) {
            const block = chartBlock(definition, options);
            const data = run.charts[block.id];
            if (!data) throw ReportError.of('not_found', `the chart "${block.id}" has no data in this run`);
            const c = block.chart;
            const svg = renderChartSvg(data, { width: PNG_WIDTH, height: PNG_HEIGHT, title: block.title, format: c.yFormat, format2: c.y2Format, stacked: c.stacked, horizontal: c.horizontal, percent: c.percent, timeZone: run.timeZone });
            const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff}svg{display:block}</style></head><body>${svg}</body></html>`;
            return pool.withPage(
                async (p) => {
                    await p.setContent(html, { waitUntil: 'load' });
                    return Buffer.from(await p.screenshot({ type: 'png', omitBackground: false, clip: { x: 0, y: 0, width: PNG_WIDTH, height: PNG_HEIGHT } }));
                },
                { width: PNG_WIDTH, height: PNG_HEIGHT },
                PNG_SCALE,
            );
        },
    };
}
