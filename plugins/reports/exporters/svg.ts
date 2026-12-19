import { ReportError, type IReportExporter } from '../model';
import { renderChartSvg } from '../svg';

/** One chart block (`block=`) as a standalone SVG file. */
export const svgExporter: IReportExporter = {
    format: 'svg',
    title: 'SVG',
    contentType: 'image/svg+xml; charset=utf-8',
    extension: 'svg',
    export(run, definition, options) {
        const id = options.block ? String(options.block) : undefined;
        const chartBlocks = definition.blocks.filter((b) => b.type === 'chart');
        const block = id ? definition.blocks.find((b) => b.id === id) : chartBlocks.length === 1 ? chartBlocks[0] : undefined;
        if (!block || block.type !== 'chart') throw ReportError.of(id ? 'not_found' : 'invalid_parameter', id ? `the chart block "${id}" does not exist` : 'block= is required: the report has several chart blocks', { parameter: 'block' });
        const data = run.charts[block.id];
        if (!data) throw ReportError.of('not_found', `the chart "${block.id}" has no data in this run`);
        const c = block.chart;
        const svg = renderChartSvg(data, { width: 800, height: 420, title: block.title, format: c.yFormat, format2: c.y2Format, stacked: c.stacked, horizontal: c.horizontal, percent: c.percent, timeZone: run.timeZone });
        return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n${svg}\n`, 'utf8');
    },
};
