import { ReportError, type ReportColumn, type ReportRun } from '../model';
import { fileStamp } from '../time';

/** `<report-id>-<yyyy-MM-dd-HHmm>.<ext>` in the run's time zone (contract section 8); `part` adds a dataset or block id. */
export function exportFileName(run: Pick<ReportRun, 'reportId' | 'startedAt' | 'timeZone'>, extension: string, part?: string): string {
    return `${run.reportId}${part ? `-${part}` : ''}-${fileStamp(Date.parse(run.startedAt), run.timeZone)}.${extension}`;
}

/** The columns a table shows: not hidden, in the given order when `keys` is set. */
export function visibleColumns(columns: ReportColumn[], keys?: string[]): { column: ReportColumn; index: number }[] {
    if (keys && keys.length > 0) {
        return keys.flatMap((k) => {
            const index = columns.findIndex((c) => c.key === k);
            return index < 0 ? [] : [{ column: columns[index], index }];
        });
    }
    return columns.map((column, index) => ({ column, index })).filter((c) => !c.column.hidden);
}

export function requireDataset(run: ReportRun, id: string) {
    const ds = run.datasets[id];
    if (!ds) throw ReportError.of('not_found', `the dataset "${id}" is not in the run`);
    return ds;
}
