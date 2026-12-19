import type { IReportExporter } from '../model';

/** The run as JSON (datasets, charts, stats, texts). */
export const jsonExporter: IReportExporter = {
    format: 'json',
    title: 'JSON',
    contentType: 'application/json; charset=utf-8',
    extension: 'json',
    export(run) {
        return Buffer.from(JSON.stringify(run, null, 2), 'utf8');
    },
};
