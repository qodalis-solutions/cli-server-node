/**
 * Plugs the data providers into the run engine: each dataset goes to the provider its `source.provider` names (the
 * plugin's own access, origin `reports`). A provider removed after a report was saved fails only that dataset
 * (`unknown_source`), not the run.
 */
import type { ExecutedDataset, ExecuteDataset } from './run-engine';
import { ReportError, type IReportDataProvider } from './model';

export interface DatasetExecutorOptions {
    providers: () => ReadonlyMap<string, IReportDataProvider>;
    services?: () => Record<string, unknown> | undefined;
    /** The clock for the time left of the run's timeout. */
    now?: () => number;
}

export function createDatasetExecutor(options: DatasetExecutorOptions, timeoutMs: number): ExecuteDataset {
    const started = (options.now ?? Date.now)();
    return async (dataset, bound, signal, context): Promise<ExecutedDataset> => {
        const src = dataset.source;
        const provider = options.providers().get(src.provider);
        if (!provider) throw ReportError.of('unknown_source', `the data provider "${src.provider}" is not available`);
        const left = Math.max(1, timeoutMs - ((options.now ?? Date.now)() - started));
        return provider.execute({
            source: src.source,
            ...(src.query !== undefined ? { query: src.query } : {}),
            ...(src.model !== undefined ? { model: src.model } : {}),
            ...(src.options !== undefined ? { options: src.options } : {}),
            parameters: bound,
            resolved: context.resolved,
            maxRows: context.maxRows,
            timeoutMs: left,
            signal,
            timeZone: context.timeZone,
            user: context.user,
            services: options.services?.(),
            origin: 'reports',
        });
    };
}
